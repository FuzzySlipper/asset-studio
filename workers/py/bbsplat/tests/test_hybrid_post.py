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
