"""Unit tests for bbsplat_gsplat.hybrid_post (height scaling #12171 + full-skeleton eyelid blinking #12170)."""
from __future__ import annotations

import io
import json
import struct
from pathlib import Path

import numpy as np
from PIL import Image

from bbsplat_gsplat.attach_weapon import _read_acc, _read_glb, _write_glb
from bbsplat_gsplat.export_atlas import BBBIN_DTYPE
from bbsplat_gsplat.hybrid_post import (
    _compute_world_matrices,
    add_eyelid_blinks_to_bundle,
    check_mesh_hands,
    find_topological_digits,
    fit_and_skin_parahuman_fingers,
    retarget_mixamo_clips_to_bundle,
    scale_hybrid_bundle,
)


def _make_synthetic_bundle(tmp_path: Path, height_m: float = 1.90) -> Path:
    """Create a minimal valid Parahuman-like skinned `_core.glb` + `.bbbin` + `_atlas.png` + `.bbsplat.json`."""
    # Simple face-like grid around head + feet at y=0, crown at y=height_m
    us = np.linspace(-0.08, 0.08, 17, dtype=np.float32)
    vs = np.linspace(height_m - 0.24, height_m, 17, dtype=np.float32)
    gx, gy = np.meshgrid(us, vs)
    gz = 0.04 * np.cos(gx * 10.0) * np.cos((gy - (height_m - 0.12)) * 8.0)
    V_head = np.stack([gx.reshape(-1), gy.reshape(-1), gz.reshape(-1)], axis=1).astype(np.float32)
    # Add 4 foot vertices at y=0.0 so full bounding height == height_m
    V_feet = np.array([[-0.1, 0.0, 0.0], [0.1, 0.0, 0.0], [-0.1, 0.0, 0.1], [0.1, 0.0, 0.1]], dtype=np.float32)
    V = np.vstack([V_head, V_feet])
    N = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (len(V), 1))
    UV = np.zeros((len(V), 2), dtype=np.float32)
    UV[: len(V_head), 0] = (V_head[:, 0] + 0.08) / 0.16
    UV[: len(V_head), 1] = 1.0 - (V_head[:, 1] - (height_m - 0.24)) / 0.24

    tris = []
    for j in range(16):
        for i in range(16):
            a = j * 17 + i
            tris.append([a, a + 1, a + 17])
            tris.append([a + 1, a + 18, a + 17])
    n_h = len(V_head)
    tris.append([n_h, n_h + 1, n_h + 2])
    F = np.asarray(tris, dtype=np.uint16)

    # 4-bone skeleton: root (0) -> pelvis (1) -> head (2) -> eye.R (3), eye.L (4)
    J = np.zeros((len(V), 4), dtype=np.uint8)
    J[:n_h, 0] = 2
    W = np.zeros((len(V), 4), dtype=np.uint8)
    W[:, 0] = 255

    # Warm skin 64x64 texture
    tex_arr = np.full((64, 64, 3), [170, 115, 85], dtype=np.uint8)
    bio = io.BytesIO()
    Image.fromarray(tex_arr, "RGB").save(bio, format="PNG")
    tex_bytes = bio.getvalue()

    # Walk animation (1.0s cyclic pelvis bounce)
    t_walk = np.linspace(0.0, 1.0, 11, dtype=np.float32)
    pelvis_y = (0.50 * height_m) + 0.02 * np.sin(2.0 * np.pi * t_walk)
    pelvis_t = np.stack([np.zeros_like(t_walk), pelvis_y, np.zeros_like(t_walk)], axis=1).astype(np.float32)

    nodes = [
        {"name": "root", "children": [1], "translation": [0.0, 0.0, 0.0]},
        {"name": "pelvis", "children": [2], "translation": [0.0, 0.50 * height_m, 0.0]},
        {"name": "head", "children": [3, 4], "translation": [0.0, 0.36 * height_m, 0.0]},
        {"name": "eye.R", "translation": [-0.031, 0.05 * height_m, 0.03]},
        {"name": "eye.L", "translation": [0.031, 0.05 * height_m, 0.03]},
        {"name": "BodyMesh", "mesh": 0, "skin": 0},
    ]

    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0, 5]}],
        "nodes": nodes,
        "buffers": [{"byteLength": 0}],
        "bufferViews": [],
        "accessors": [],
        "materials": [{
            "name": "baked_2k_pbr",
            "doubleSided": True,
            "pbrMetallicRoughness": {
                "baseColorTexture": {"index": 0},
                "metallicFactor": 0.0,
                "roughnessFactor": 0.9,
            },
        }],
        "textures": [{"sampler": 0, "source": 0}],
        "samplers": [{"magFilter": 9729, "minFilter": 9987}],
        "images": [],
        "meshes": [],
        "skins": [],
        "animations": [],
    }
    buf = bytearray()

    def add_bv(data: bytes, target=None) -> int:
        while len(buf) % 4:
            buf.append(0)
        off = len(buf)
        buf.extend(data)
        idx = len(gltf["bufferViews"])
        bv = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        gltf["bufferViews"].append(bv)
        return idx

    def add_acc(arr: np.ndarray, ctype: int, atype: str, target=None, minmax=False, norm=False) -> int:
        a = np.ascontiguousarray(arr)
        bvi = add_bv(a.tobytes(), target=target)
        acc = {"bufferView": bvi, "componentType": ctype, "count": len(a), "type": atype}
        if norm:
            acc["normalized"] = True
        if minmax:
            acc["min"] = [float(x) for x in (a.min(axis=0) if a.ndim > 1 else [a.min()])]
            acc["max"] = [float(x) for x in (a.max(axis=0) if a.ndim > 1 else [a.max()])]
        idx = len(gltf["accessors"])
        gltf["accessors"].append(acc)
        return idx

    p_acc = add_acc(V, 5126, "VEC3", target=34962, minmax=True)
    n_acc = add_acc(N, 5126, "VEC3", target=34962)
    uv_acc = add_acc(UV, 5126, "VEC2", target=34962)
    j_acc = add_acc(J, 5121, "VEC4", target=34962)
    w_acc = add_acc(W, 5121, "VEC4", target=34962, norm=True)
    i_acc = add_acc(F.reshape(-1), 5123, "SCALAR", target=34963)
    img_bv = add_bv(tex_bytes)
    gltf["images"].append({"bufferView": img_bv, "mimeType": "image/png"})
    gltf["meshes"].append({
        "primitives": [{
            "attributes": {"POSITION": p_acc, "NORMAL": n_acc, "TEXCOORD_0": uv_acc, "JOINTS_0": j_acc, "WEIGHTS_0": w_acc},
            "indices": i_acc,
            "material": 0,
            "mode": 4,
        }]
    })

    worlds, _ = _compute_world_matrices(gltf)
    ibms = np.stack([np.linalg.inv(worlds[ni]).T.astype(np.float32) for ni in range(5)], axis=0)
    ibm_acc = add_acc(ibms.reshape(-1, 16), 5126, "MAT4")
    gltf["skins"].append({"joints": [0, 1, 2, 3, 4], "inverseBindMatrices": ibm_acc})

    tw_acc = add_acc(t_walk, 5126, "SCALAR", minmax=True)
    pt_acc = add_acc(pelvis_t, 5126, "VEC3")
    gltf["animations"].append({
        "name": "Meshy-Walk",
        "samplers": [{"input": tw_acc, "output": pt_acc, "interpolation": "LINEAR"}],
        "channels": [{"sampler": 0, "target": {"node": 1, "path": "translation"}}],
    })
    gltf["buffers"][0]["byteLength"] = len(buf)

    core_p = tmp_path / "test_core.glb"
    _write_glb(core_p, gltf, bytes(buf))

    # Minimal .bbbin with 4 cards
    recs = np.zeros(4, dtype=BBBIN_DTYPE)
    recs["xyz"] = np.array([[0.0, height_m, 0.0], [0.0, 0.5 * height_m, 0.0], [0.0, 0.0, 0.0], [0.05, 1.0, 0.02]], dtype=np.float32)
    recs["tu"] = np.array([[0.02, 0.0, 0.0]] * 4, dtype=np.float32)
    recs["tv"] = np.array([[0.0, 0.02, 0.0]] * 4, dtype=np.float32)
    recs["weights"][:, 0] = 255
    hdr = struct.pack("<4s7I", b"BBSP", 1, 4, 16, 64, 64, 0, 0)
    (tmp_path / "test.bbbin").write_bytes(hdr + recs.tobytes())
    Image.fromarray(np.zeros((64, 64, 4), dtype=np.uint8), "RGBA").save(tmp_path / "test_atlas.png")

    man_p = tmp_path / "test.bbsplat.json"
    man_p.write_text(json.dumps({
        "name": "test",
        "core": "test_core.glb",
        "body": "test.bbbin",
        "atlas": "test_atlas.png",
        "joints": 5,
        "clips": ["Meshy-Walk"],
    }))
    return man_p


def test_scale_hybrid_bundle_exact_height_and_ibms(tmp_path: Path) -> None:
    man_p = _make_synthetic_bundle(tmp_path, height_m=1.90)
    res = scale_hybrid_bundle(man_p, target_height_m=1.80)
    assert abs(res["new_height_m"] - 1.80) < 1e-4
    assert abs(res["y_min"]) < 1e-5
    assert abs(res["y_max"] - 1.80) < 1e-4

    # Verify M_world @ IBM == I for every joint after scaling
    gltf, blob = _read_glb(tmp_path / "test_core.glb")
    worlds, _ = _compute_world_matrices(gltf)
    ibms = _read_acc(gltf, blob, gltf["skins"][0]["inverseBindMatrices"]).reshape(-1, 4, 4)
    for ji, ni in enumerate(gltf["skins"][0]["joints"]):
        prod = worlds[ni] @ ibms[ji].T
        assert np.allclose(prod, np.eye(4), atol=1e-5)

    # Verify walk clip pelvis translation scaled proportionally
    anim = gltf["animations"][0]
    pt = _read_acc(gltf, blob, anim["samplers"][0]["output"])
    assert abs(float(pt[:, 1].mean()) - 0.90) < 1e-4


def test_add_eyelid_blinks_adds_joints_primitive_and_tiles_walk(tmp_path: Path) -> None:
    man_p = _make_synthetic_bundle(tmp_path, height_m=1.80)
    res = add_eyelid_blinks_to_bundle(
        man_p,
        eye_xy_override=((-0.031, 1.66), (0.031, 1.66)),
        blink_seed=156,
        add_blink_test_clip=True,
    )
    assert res["joints"] == 7  # 5 + Eyelid_R + Eyelid_L

    gltf, blob = _read_glb(tmp_path / "test_core.glb")
    jnames = [gltf["nodes"][ni]["name"] for ni in gltf["skins"][0]["joints"]]
    assert jnames[-2:] == ["Eyelid_R", "Eyelid_L"]
    assert len(gltf["meshes"][0]["primitives"]) == 2

    # Verify M_world @ IBM == I including the 2 new eyelid joints
    worlds, _ = _compute_world_matrices(gltf)
    ibms = _read_acc(gltf, blob, gltf["skins"][0]["inverseBindMatrices"]).reshape(-1, 4, 4)
    for ji, ni in enumerate(gltf["skins"][0]["joints"]):
        prod = worlds[ni] @ ibms[ji].T
        assert np.allclose(prod, np.eye(4), atol=1e-5)

    # Verify Meshy-Walk was seamlessly tiled 4x to 4.0s and got 1 natural blink
    walk_info = [c for c in res["clips"] if c["name"] == "Meshy-Walk"][0]
    assert walk_info["repeats"] == 4
    assert abs(walk_info["duration_s"] - 4.0) < 1e-3
    assert walk_info["blinks"] == 1


def _make_synthetic_mixamo_clip(tmp_path: Path, name: str = "attack-sword") -> Path:
    """Create a minimal Mixamo-prefixed 3-joint animated GLB (`Hips` -> `Head`, `LeftFoot` -> `LeftToeBase`)."""
    t = np.linspace(0.0, 0.5, 11, dtype=np.float32)
    # Hips rises slightly + rotates around Y; foot stays near ground
    hips_t = np.stack([np.zeros_like(t), 1.0 + 0.05 * np.sin(2.0 * np.pi * t), 0.1 * t], axis=1).astype(np.float32)
    ang = 0.4 * np.sin(2.0 * np.pi * t)
    hips_q = np.stack([np.zeros_like(t), np.sin(0.5 * ang), np.zeros_like(t), np.cos(0.5 * ang)], axis=1).astype(np.float32)

    nodes = [
        {"name": "Armature", "children": [1]},
        {"name": "mixamorig:Hips", "children": [2, 3], "translation": [0.0, 1.0, 0.0]},
        {"name": "mixamorig:Head", "translation": [0.0, 0.65, 0.0]},
        {"name": "mixamorig:LeftFoot", "children": [4], "translation": [0.1, -0.92, 0.0]},
        {"name": "mixamorig:LeftToeBase", "translation": [0.0, -0.08, 0.12]},
    ]
    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": nodes,
        "buffers": [{"byteLength": 0}],
        "bufferViews": [],
        "accessors": [],
        "animations": [],
    }
    buf = bytearray()

    def add_acc(arr: np.ndarray, atype: str, minmax: bool = False) -> int:
        while len(buf) % 4:
            buf.append(0)
        off = len(buf)
        raw = np.ascontiguousarray(arr, dtype=np.float32).tobytes()
        buf.extend(raw)
        bvi = len(gltf["bufferViews"])
        gltf["bufferViews"].append({"buffer": 0, "byteOffset": off, "byteLength": len(raw)})
        acc = {"bufferView": bvi, "componentType": 5126, "count": len(arr), "type": atype}
        if minmax:
            acc["min"] = [float(arr.min())]
            acc["max"] = [float(arr.max())]
        idx = len(gltf["accessors"])
        gltf["accessors"].append(acc)
        return idx

    t_acc = add_acc(t, "SCALAR", minmax=True)
    ht_acc = add_acc(hips_t, "VEC3")
    hq_acc = add_acc(hips_q, "VEC4")
    gltf["animations"].append({
        "name": name,
        "samplers": [
            {"input": t_acc, "output": ht_acc, "interpolation": "LINEAR"},
            {"input": t_acc, "output": hq_acc, "interpolation": "LINEAR"},
        ],
        "channels": [
            {"sampler": 0, "target": {"node": 1, "path": "translation"}},
            {"sampler": 1, "target": {"node": 1, "path": "rotation"}},
        ],
    })
    gltf["buffers"][0]["byteLength"] = len(buf)
    clip_p = tmp_path / f"{name}.glb"
    _write_glb(clip_p, gltf, bytes(buf))
    return clip_p


def test_retarget_mixamo_clips_to_bundle_idempotent_and_preserves_eyelids(tmp_path: Path) -> None:
    man_p = _make_synthetic_bundle(tmp_path, height_m=1.80)
    add_eyelid_blinks_to_bundle(
        man_p,
        eye_xy_override=((-0.031, 1.66), (0.031, 1.66)),
        blink_seed=156,
    )
    clip_p = _make_synthetic_mixamo_clip(tmp_path, name="attack-sword")

    res1 = retarget_mixamo_clips_to_bundle(man_p, [("attack-sword", clip_p)])
    assert [c["name"] for c in res1["added_clips"]] == ["attack-sword"]
    assert res1["added_clips"][0]["mapped_bones"] >= 2

    # Second run with same clip name must replace cleanly without duplicating
    res2 = retarget_mixamo_clips_to_bundle(man_p, [("attack-sword", clip_p)])
    assert len(res2["added_clips"]) == 1

    gltf, _ = _read_glb(tmp_path / "test_core.glb")
    names = [a["name"] for a in gltf["animations"]]
    assert names.count("attack-sword") == 1
    assert "Meshy-Walk" in names

    # Attack clip holds Eyelid_R and Eyelid_L open via rotation channels
    attack = next(a for a in gltf["animations"] if a["name"] == "attack-sword")
    targeted_names = {gltf["nodes"][c["target"]["node"]]["name"] for c in attack["channels"]}
    assert "pelvis" in targeted_names
    assert "Eyelid_R" in targeted_names
    assert "Eyelid_L" in targeted_names


def _make_synthetic_hand_mesh(n_digits: int) -> tuple[np.ndarray, np.ndarray]:
    """Build a watertight palm box with `n_digits` protruding cylindrical finger tubes along -Y."""
    # Palm grid at y in [0.0, -0.06], x in [-0.05, 0.05], z in [-0.015, 0.015]
    # Use simple triangulated finger tubes emerging from a shared palm bar at y = -0.04
    verts = []
    faces = []
    # Shared wrist/palm spine vertices along x for each finger root
    xs = np.linspace(-0.045, 0.045, n_digits)
    # Build connected palm + fingers: each finger is a 6-sided tube of 5 rings extending 0.08m along -Y,
    # connected laterally to adjacent fingers at the wrist/palm rings (ring 0 and ring 1).
    ring_n = 6
    thetas = np.linspace(0.0, 2.0 * np.pi, ring_n, endpoint=False)
    r_f = 0.006
    ys = [0.0, -0.025, -0.055, -0.085, -0.115]
    base_rings = []
    for di, cx in enumerate(xs):
        v0 = len(verts)
        base_rings.append(v0)
        for ry in ys:
            for th in thetas:
                verts.append([cx + r_f * np.cos(th), ry, r_f * np.sin(th)])
        # Tube side quads
        for ri in range(len(ys) - 1):
            a0 = v0 + ri * ring_n
            b0 = v0 + (ri + 1) * ring_n
            for k in range(ring_n):
                kn = (k + 1) % ring_n
                faces.append([a0 + k, b0 + k, a0 + kn])
                faces.append([a0 + kn, b0 + k, b0 + kn])
        # Cap tip
        tip_c = len(verts)
        verts.append([cx, ys[-1] - 0.004, 0.0])
        last_r = v0 + (len(ys) - 1) * ring_n
        for k in range(ring_n):
            faces.append([last_r + k, tip_c, last_r + (k + 1) % ring_n])
    # Stitch adjacent fingers together at ring 0 (wrist) & ring 1 (palm) so they share one connected palm
    for di in range(n_digits - 1):
        a0 = base_rings[di]
        b0 = base_rings[di + 1]
        faces.append([a0 + 0, a0 + ring_n, b0 + 3])
        faces.append([b0 + 3, a0 + ring_n, b0 + ring_n + 3])
    return np.asarray(verts, dtype=np.float64), np.asarray(faces, dtype=np.int32)


def test_find_topological_digits_distinguishes_5_vs_6_fingers() -> None:
    v5, f5 = _make_synthetic_hand_mesh(5)
    d5, _, _, _ = find_topological_digits(v5, f5, np.array([0.0, 0.0, 0.0]), np.array([0.0, -1.0, 0.0]), min_prominence_m=0.022)
    assert len(d5) == 5

    v6, f6 = _make_synthetic_hand_mesh(6)
    d6, _, _, _ = find_topological_digits(v6, f6, np.array([0.0, 0.0, 0.0]), np.array([0.0, -1.0, 0.0]), min_prominence_m=0.022)
    assert len(d6) == 6


def _write_hand_gate_test_glb(
    out_path: Path,
    *,
    detach_right_hand: bool = False,
    add_weapon_and_hook_spike: bool = False,
    add_unindexed_points_prim: bool = False,
) -> Path:
    """Build a minimal rigged GLB with a torso + two 5-finger hands for `check_mesh_hands` tests."""
    # Closed torso + arms prism (> hand vertex count so it is the dominant body connected component)
    verts_list: list[np.ndarray] = []
    faces_list: list[np.ndarray] = []
    joints_list: list[np.ndarray] = []

    def add_part(v: np.ndarray, f: np.ndarray, j: int) -> int:
        off = sum(len(x) for x in verts_list)
        verts_list.append(v.astype(np.float32))
        faces_list.append((f + off).astype(np.uint32))
        jj = np.zeros((len(v), 4), dtype=np.uint8)
        jj[:, 0] = j
        joints_list.append(jj)
        return off

    # Build a dense closed torso grid (14x14 tube + caps) centered at (0, 1.15, 0)
    ring_n, h_n = 16, 14
    th = np.linspace(0.0, 2.0 * np.pi, ring_n, endpoint=False)
    ys = np.linspace(0.7, 1.5, h_n)
    tv = []
    for y in ys:
        for a in th:
            tv.append([0.16 * np.cos(a), y, 0.10 * np.sin(a)])
    tv.append([0.0, ys[0], 0.0])
    tv.append([0.0, ys[-1], 0.0])
    tf = []
    for ri in range(h_n - 1):
        for k in range(ring_n):
            kn = (k + 1) % ring_n
            a0, b0 = ri * ring_n, (ri + 1) * ring_n
            tf.append([a0 + k, a0 + kn, b0 + k])
            tf.append([a0 + kn, b0 + kn, b0 + k])
    c_bot, c_top = h_n * ring_n, h_n * ring_n + 1
    for k in range(ring_n):
        kn = (k + 1) % ring_n
        tf.append([c_bot, kn, k])
        top0 = (h_n - 1) * ring_n
        tf.append([c_top, top0 + k, top0 + kn])
    torso_off = add_part(np.asarray(tv), np.asarray(tf), 0)

    # Helper to build a closed 5-finger hand (watertight wrist cap so exposed_open_edges == 0)
    def make_closed_hand(wrist_xyz: np.ndarray, hook_finger: bool = False) -> tuple[np.ndarray, np.ndarray]:
        vh, fh = _make_synthetic_hand_mesh(5)
        # Close each finger's wrist ring (ring 0) onto a local wrist hub so the hand is watertight
        vl = vh.tolist()
        fl = fh.tolist()
        hub = len(vl)
        vl.append([0.0, 0.005, 0.0])
        ring_n_f = 6
        verts_per_finger = 5 * ring_n_f + 1
        for di in range(5):
            r0 = di * verts_per_finger
            for k in range(ring_n_f):
                fl.append([hub, r0 + (k + 1) % ring_n_f, r0 + k])
        va = np.asarray(vl, dtype=np.float64)
        if hook_finger:
            # Bend finger 0's distal half sharply upward (+Y) and backward (-u) while staying
            # distal to the wrist (al ~ 6..10 cm, matching a real over-curled index fingertip)
            f0_start = 0
            ring_targets = [
                (-0.045, -0.115, 0.022),
                (-0.035, -0.095, 0.038),
                (-0.025, -0.072, 0.040),
            ]
            for idx_r, (dx, dy, dz) in enumerate(ring_targets, start=2):
                for k in range(ring_n_f):
                    vi = f0_start + idx_r * ring_n_f + k
                    va[vi, 0] += dx
                    va[vi, 1] = dy
                    va[vi, 2] += dz
            tip_i = f0_start + 5 * ring_n_f
            va[tip_i, 0] += -0.018
            va[tip_i, 1] = -0.056
            va[tip_i, 2] = 0.040
        return va + wrist_xyz[None, :], np.asarray(fl, dtype=np.int64)

    wrist_r = np.array([-0.45, 1.05, 0.0])
    wrist_l = np.array([0.45, 1.05, 0.0])

    vr, fr = make_closed_hand(wrist_r, hook_finger=add_weapon_and_hook_spike)
    r_off = add_part(vr, fr, 2)
    vl, fl = make_closed_hand(wrist_l, hook_finger=False)
    l_off = add_part(vl, fl, 4)

    # Topologically stitch hands to torso via a closed 2-triangle bridge unless detached
    if not detach_right_hand:
        faces_list.append(np.array([[torso_off, torso_off + 1, r_off]], dtype=np.uint32))
    faces_list.append(np.array([[torso_off + 2, torso_off + 3, l_off]], dtype=np.uint32))

    V = np.vstack(verts_list).astype(np.float32)
    F = np.vstack(faces_list).astype(np.uint32)
    J = np.vstack(joints_list).astype(np.uint8)
    W = np.zeros((len(V), 4), dtype=np.uint8)
    W[:, 0] = 255

    # Build GLB buffer views & accessors
    buf = bytearray()
    bvs = []
    accs = []

    def push_acc(arr: np.ndarray, comp_type: int, acc_type: str, with_minmax: bool = False) -> int:
        while len(buf) % 4:
            buf.append(0)
        off = len(buf)
        raw = arr.tobytes()
        buf.extend(raw)
        bv_i = len(bvs)
        bvs.append({"buffer": 0, "byteOffset": off, "byteLength": len(raw)})
        acc: dict = {"bufferView": bv_i, "componentType": comp_type, "count": len(arr), "type": acc_type}
        if with_minmax:
            acc["min"] = [float(x) for x in arr.min(axis=0)]
            acc["max"] = [float(x) for x in arr.max(axis=0)]
        accs.append(acc)
        return len(accs) - 1

    pos_a = push_acc(V, 5126, "VEC3", with_minmax=True)
    j_a = push_acc(J, 5121, "VEC4")
    w_a = push_acc(W, 5121, "VEC4")
    idx_a = push_acc(F.reshape(-1), 5125, "SCALAR")

    prims: list[dict] = [
        {"attributes": {"POSITION": pos_a, "JOINTS_0": j_a, "WEIGHTS_0": w_a}, "indices": idx_a, "material": 0}
    ]
    mats = [{"name": "baked_2k_pbr"}]

    if add_weapon_and_hook_spike:
        # Add a rigid weapon handle cylinder seated in the right palm
        w_pts = []
        w_f = []
        for zi in np.linspace(-0.08, 0.08, 6):
            for a in np.linspace(0.0, 2.0 * np.pi, 8, endpoint=False):
                w_pts.append([wrist_r[0] + 0.012 * np.cos(a), wrist_r[1] - 0.045 + 0.012 * np.sin(a), wrist_r[2] + zi])
        w_arr = np.asarray(w_pts, dtype=np.float32)
        for ri in range(5):
            for k in range(8):
                kn = (k + 1) % 8
                w_f.append([ri * 8 + k, ri * 8 + kn, (ri + 1) * 8 + k])
        wf_arr = np.asarray(w_f, dtype=np.uint32)
        wj = np.zeros((len(w_arr), 4), dtype=np.uint8)
        wj[:, 0] = 2
        ww = np.zeros((len(w_arr), 4), dtype=np.uint8)
        ww[:, 0] = 255
        mats.append({"name": "weapon_steel"})
        prims.append(
            {
                "attributes": {
                    "POSITION": push_acc(w_arr, 5126, "VEC3", with_minmax=True),
                    "JOINTS_0": push_acc(wj, 5121, "VEC4"),
                    "WEIGHTS_0": push_acc(ww, 5121, "VEC4"),
                },
                "indices": push_acc(wf_arr.reshape(-1), 5125, "SCALAR"),
                "material": len(mats) - 1,
            }
        )

    if add_unindexed_points_prim:
        # Mimic a packed splat POINTS primitive with no indices
        p_arr = np.array([[0.0, 1.0, 0.0], [0.01, 1.0, 0.0]], dtype=np.float32)
        prims.append({"attributes": {"POSITION": push_acc(p_arr, 5126, "VEC3", with_minmax=True)}, "mode": 0, "material": 0})

    # 5-joint skeleton: root (0), lowerarm_r (1), hand_r (2), lowerarm_l (3), hand_l (4)
    nodes = [
        {"name": "root", "children": [1, 3]},
        {"name": "lowerarm_r", "translation": [-0.30, 1.18, 0.0], "children": [2]},
        {"name": "hand_r", "translation": [-0.15, -0.13, 0.0]},
        {"name": "lowerarm_l", "translation": [0.30, 1.18, 0.0], "children": [4]},
        {"name": "hand_l", "translation": [0.15, -0.13, 0.0]},
        {"name": "mesh", "mesh": 0, "skin": 0},
    ]
    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0, 5]}],
        "nodes": nodes,
        "skins": [{"joints": [0, 1, 2, 3, 4]}],
        "materials": mats,
        "meshes": [{"primitives": prims}],
        "accessors": accs,
        "bufferViews": bvs,
        "buffers": [{"byteLength": len(buf)}],
    }
    _write_glb(out_path, gltf, bytes(buf))
    return out_path


def test_check_mesh_hands_rejects_detached_hand_component(tmp_path: Path) -> None:
    good_glb = _write_hand_gate_test_glb(tmp_path / "good.glb", detach_right_hand=False)
    res_good = check_mesh_hands(good_glb)
    assert res_good["passed"] is True
    assert res_good["hands"]["hand_r"]["body_connected_frac"] == 1.0
    assert res_good["hands"]["hand_l"]["body_connected_frac"] == 1.0

    bad_glb = _write_hand_gate_test_glb(tmp_path / "detached.glb", detach_right_hand=True)
    res_bad = check_mesh_hands(bad_glb)
    assert res_bad["passed"] is False
    assert res_bad["hands"]["hand_r"]["passed"] is False
    assert res_bad["hands"]["hand_r"]["body_connected_frac"] == 0.0
    assert res_bad["hands"]["hand_l"]["passed"] is True


def test_check_mesh_hands_rejects_overcurled_spike_and_skips_unindexed_prims(tmp_path: Path) -> None:
    spike_glb = _write_hand_gate_test_glb(
        tmp_path / "spike.glb",
        detach_right_hand=False,
        add_weapon_and_hook_spike=True,
        add_unindexed_points_prim=True,
    )
    res = check_mesh_hands(spike_glb)
    assert res["passed"] is False
    assert res["hands"]["hand_r"]["overcurl_spike"] is True
    assert res["hands"]["hand_r"]["max_hook_up_dot"] > 0.72
    assert res["hands"]["hand_r"]["passed"] is False
    assert res["hands"]["hand_l"]["passed"] is True


def test_fit_and_skin_parahuman_fingers_populates_all_15_finger_bones(tmp_path: Path) -> None:
    """Verify `fit_and_skin_parahuman_fingers` places all 15 finger joints onto the 5 painted
    digits, updates their IBMs, and skins every phalanx (`lead_counts > 0`) with weights summing to 1."""
    # Build a synthetic right hand with 1 medial thumb + 4 fingers along +Z..-Z
    vh, fh = _make_synthetic_hand_mesh(5)
    # _make_synthetic_hand_mesh lays 5 digits along X in [-0.045..+0.045], extending along -Y.
    # Rotate into Parahuman right-hand A-pose: fingers spread along Z, thumb medial (+X)
    wrist_r = np.array([-0.45, 1.05, 0.0], dtype=np.float64)
    v_rot = np.stack([vh[:, 2], vh[:, 1], vh[:, 0]], axis=1)
    ring_n_f = 6
    verts_per_f = 5 * ring_n_f + 1
    # Push digit 4 (+Z) medially (+X by +5.5 cm) and slightly shorter so it is clearly the medial thumb
    th_slice = slice(4 * verts_per_f, 5 * verts_per_f)
    v_rot[th_slice, 0] += 0.055
    v_rot[th_slice, 1] *= 0.85
    V = (v_rot + wrist_r[None, :]).astype(np.float32)
    F = fh.astype(np.uint32)

    # Skeleton: root(0) -> lowerarm_r(1) -> hand_r(2) -> 5 fingers x 3 phalanges (3..17)
    nodes: list[dict] = [
        {"name": "root", "children": [1]},
        {"name": "lowerarm_r", "translation": [-0.45, 1.25, 0.0], "children": [2]},
        {"name": "hand_r", "translation": [0.0, -0.20, 0.0], "children": []},
    ]
    finger_names = ("thumb", "index", "middle", "ring", "pinky")
    for fn in finger_names:
        p_idx = 2
        for k in (1, 2, 3):
            ni = len(nodes)
            nodes[p_idx].setdefault("children", []).append(ni)
            nodes.append({"name": f"{fn}_0{k}_r", "translation": [0.0, -0.02, 0.0], "rotation": [0.0, 0.0, 0.0, 1.0]})
            p_idx = ni
    mesh_ni = len(nodes)
    nodes.append({"name": "mesh", "mesh": 0, "skin": 0})
    n_joints = mesh_ni

    # Initially 100% of vertices are weighted to hand_r (joint 2), matching raw Meshy->Parahuman transfer
    J = np.zeros((len(V), 4), dtype=np.uint8)
    J[:, 0] = 2
    W = np.zeros((len(V), 4), dtype=np.uint8)
    W[:, 0] = 255
    ibms = np.tile(np.eye(4, dtype=np.float32)[None, :, :], (n_joints, 1, 1))

    buf = bytearray()
    bvs, accs = [], []

    def push_acc(arr: np.ndarray, ctype: int, atype: str, minmax: bool = False) -> int:
        while len(buf) % 4:
            buf.append(0)
        off = len(buf)
        raw = np.ascontiguousarray(arr).tobytes()
        buf.extend(raw)
        bvs.append({"buffer": 0, "byteOffset": off, "byteLength": len(raw)})
        acc: dict = {"bufferView": len(bvs) - 1, "componentType": ctype, "count": len(arr), "type": atype}
        if minmax:
            acc["min"] = [float(x) for x in arr.min(axis=0)]
            acc["max"] = [float(x) for x in arr.max(axis=0)]
        accs.append(acc)
        return len(accs) - 1

    gltf = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0, mesh_ni]}],
        "nodes": nodes,
        "skins": [{"joints": list(range(n_joints)), "inverseBindMatrices": push_acc(ibms.reshape(-1, 16), 5126, "MAT4")}],
        "materials": [{"name": "baked_2k_pbr"}],
        "meshes": [
            {
                "primitives": [
                    {
                        "attributes": {
                            "POSITION": push_acc(V, 5126, "VEC3", minmax=True),
                            "JOINTS_0": push_acc(J, 5121, "VEC4"),
                            "WEIGHTS_0": push_acc(W, 5121, "VEC4"),
                        },
                        "indices": push_acc(F.reshape(-1), 5125, "SCALAR"),
                        "material": 0,
                    }
                ]
            }
        ],
        "accessors": accs,
        "bufferViews": bvs,
        "buffers": [{"byteLength": len(buf)}],
    }
    in_glb = tmp_path / "unskinned_fingers.glb"
    out_glb = tmp_path / "skinned_fingers.glb"
    _write_glb(in_glb, gltf, bytes(buf))

    res = fit_and_skin_parahuman_fingers(in_glb, out_glb)
    hr = res["hands"]["hand_r"]
    assert hr["skinned"] is True
    assert hr["digits"] == 5
    # Every single one of the 15 finger phalanges + hand_r must own vertices (required for grip-surface L-BFGS!)
    for fn in finger_names:
        for k in (1, 2, 3):
            assert hr["lead_counts"][f"{fn}_0{k}_r"] > 0, f"missing vertices on {fn}_0{k}_r"

    # Verify written weights sum to 255 and updated IBMs invert rest world matrices
    g_out, b_out = _read_glb(out_glb)
    w_out = _read_acc(g_out, b_out, g_out["meshes"][0]["primitives"][0]["attributes"]["WEIGHTS_0"])
    assert np.all(w_out.sum(axis=1) == 255)
    worlds, _ = _compute_world_matrices(g_out)
    ibms_out = _read_acc(g_out, b_out, g_out["skins"][0]["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)
    for ji in range(3, n_joints):
        assert np.allclose(worlds[ji] @ ibms_out[ji], np.eye(4), atol=1e-4)

    # Also verify stale MPFB2 finger rotation channels in embedded clips are stripped,
    # while non-finger channels (e.g. hand_r) survive intact.
    t_arr = np.array([0.0, 1.0], dtype=np.float32)
    q_wild = np.array([[0.7071, 0.0, 0.0, 0.7071], [0.7071, 0.0, 0.0, 0.7071]], dtype=np.float32)
    t_acc = push_acc(t_arr, 5126, "SCALAR")
    gltf["accessors"][t_acc]["min"] = [0.0]
    gltf["accessors"][t_acc]["max"] = [1.0]
    q_acc = push_acc(q_wild, 5126, "VEC4")
    gltf["animations"] = [
        {
            "name": "Standing-Idle",
            "samplers": [{"input": t_acc, "output": q_acc, "interpolation": "LINEAR"}],
            "channels": [
                {"sampler": 0, "target": {"node": 2, "path": "rotation"}},  # hand_r (must stay)
                {"sampler": 0, "target": {"node": 3, "path": "rotation"}},  # thumb_01_r (stale, must be stripped!)
            ],
        }
    ]
    gltf["buffers"][0]["byteLength"] = len(buf)
    in_stale = tmp_path / "stale_clips.glb"
    out_clean = tmp_path / "clean_clips.glb"
    _write_glb(in_stale, gltf, bytes(buf))
    fit_and_skin_parahuman_fingers(in_stale, out_clean)
    g_cl, _ = _read_glb(out_clean)
    ch_nodes = [ch["target"]["node"] for ch in g_cl["animations"][0]["channels"]]
    assert 2 in ch_nodes
    assert 3 not in ch_nodes
