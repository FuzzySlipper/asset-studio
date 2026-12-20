"""CPU unit tests for bbsplat_gsplat.rig_hybrid (skin weight transfer, arm/torso bleed cleanup, GLB export)."""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np
from PIL import Image

from bbsplat_gsplat.rig_hybrid import (
    build_rigged_core_glb,
    clean_arm_torso_bleed,
    export_rigged_selective_hybrid,
)


def _make_synthetic_rig_glb(path: Path, with_walk: bool = False) -> None:
    """Create a minimal valid glTF 2.0 rigged humanoid GLB with 6 bones (Hips, Spine01, Head, LeftArm, LeftHand, RightArm, RightHand)."""
    joint_names = ["Hips", "Spine01", "Head", "LeftArm", "LeftHand", "RightArm", "RightHand"]
    # Rest world positions in metres
    joint_pos = {
        "Hips":      (0.0, 1.00, 0.0),
        "Spine01":   (0.0, 1.25, 0.0),
        "Head":      (0.0, 1.60, 0.0),
        "LeftArm":   (0.20, 1.40, 0.0),
        "LeftHand":  (0.26, 0.85, 0.0),
        "RightArm":  (-0.20, 1.40, 0.0),
        "RightHand": (-0.26, 0.85, 0.0),
    }

    # Build 3 disconnected boxes below armpit (torso, left arm, right arm) + head
    verts = []
    joints = []
    weights = []
    for name, j_idx in [(n, i) for i, n in enumerate(joint_names)]:
        cx, cy, cz = joint_pos[name]
        for dx in (-0.03, 0.03):
            for dy in (-0.03, 0.03):
                for dz in (-0.03, 0.03):
                    verts.append([cx + dx, cy + dy, cz + dz])
                    joints.append([j_idx, 0, 0, 0])
                    weights.append([1.0, 0.0, 0.0, 0.0])

    V = np.asarray(verts, dtype=np.float32)
    N = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (len(V), 1))
    J = np.asarray(joints, dtype=np.uint16)
    W = np.asarray(weights, dtype=np.float32)
    F = np.array([[0, 1, 2], [2, 1, 3]], dtype=np.uint32)

    # IBMs (column-major): inverse of translation to joint_pos (with 100x cm scale like Meshy!)
    ibms = []
    nodes = []
    for i, name in enumerate(joint_names):
        px, py, pz = joint_pos[name]
        M = np.eye(4, dtype=np.float32)
        M[0, 0] = M[1, 1] = M[2, 2] = 100.0
        M[0, 3] = -px * 100.0
        M[1, 3] = -py * 100.0
        M[2, 3] = -pz * 100.0
        ibms.append(M.T)  # column-major for glTF
        nodes.append({"name": name, "translation": [px * 100.0, py * 100.0, pz * 100.0], "rotation": [0.0, 0.0, 0.0, 1.0]})

    # Node 7: mesh, Node 8: Armature (scale 0.01) holding all joints + mesh
    nodes.append({"name": "char1", "mesh": 0, "skin": 0})
    nodes.append({"name": "Armature", "scale": [0.01, 0.01, 0.01], "children": list(range(8))})
    ibm_arr = np.stack(ibms, axis=0).astype(np.float32)

    parts, bvs, accs = [], [], []
    off = 0

    def add_acc(arr: np.ndarray, ct: int, ty: str, target=None, mm=False) -> int:
        nonlocal off
        raw = np.ascontiguousarray(arr).tobytes()
        pad = (4 - len(raw) % 4) % 4
        bvi = len(bvs)
        bv = {"buffer": 0, "byteOffset": off, "byteLength": len(raw)}
        if target:
            bv["target"] = target
        bvs.append(bv)
        parts.append(raw + b"\x00" * pad)
        off += len(raw) + pad
        ac = {"bufferView": bvi, "componentType": ct, "count": int(arr.shape[0]), "type": ty}
        if mm:
            ac["min"] = [float(arr.min())] if arr.ndim == 1 else [float(x) for x in arr.min(0)]
            ac["max"] = [float(arr.max())] if arr.ndim == 1 else [float(x) for x in arr.max(0)]
        aci = len(accs)
        accs.append(ac)
        return aci

    a_pos = add_acc(V, 5126, "VEC3", 34962, mm=True)
    a_nrm = add_acc(N, 5126, "VEC3", 34962)
    a_jnt = add_acc(J, 5123, "VEC4", 34962)
    a_wgt = add_acc(W, 5126, "VEC4", 34962)
    a_idx = add_acc(F.reshape(-1), 5125, "SCALAR", 34963)
    a_ibm = add_acc(ibm_arr, 5126, "MAT4")

    anims = []
    if with_walk:
        t = np.array([0.0, 0.5, 1.0], dtype=np.float32)
        r = np.array([[0, 0, 0, 1], [0, 0.1, 0, 0.995], [0, 0, 0, 1]], dtype=np.float32)
        at = add_acc(t, 5126, "SCALAR", mm=True)
        ar = add_acc(r, 5126, "VEC4")
        anims.append({
            "name": "Armature|walking_man|baselayer",
            "samplers": [{"input": at, "output": ar, "interpolation": "LINEAR"}],
            "channels": [{"sampler": 0, "target": {"node": 0, "path": "rotation"}}],
        })

    blob = b"".join(parts)
    doc = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [8]}],
        "nodes": nodes,
        "meshes": [{"primitives": [{"attributes": {"POSITION": a_pos, "NORMAL": a_nrm, "JOINTS_0": a_jnt, "WEIGHTS_0": a_wgt}, "indices": a_idx}]}],
        "skins": [{"joints": list(range(len(joint_names))), "inverseBindMatrices": a_ibm}],
        "accessors": accs,
        "bufferViews": bvs,
        "buffers": [{"byteLength": len(blob)}],
    }
    if anims:
        doc["animations"] = anims
    jb = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    glb = struct.pack("<III", 0x46546C67, 2, 12 + 8 + len(jb) + 8 + len(blob)) + struct.pack("<II", len(jb), 0x4E4F534A) + jb + struct.pack("<II", len(blob), 0x004E4942) + blob
    path.write_bytes(glb)


def test_clean_arm_torso_bleed_strips_hand_weights_from_skirt():
    joint_names = ["Hips", "LeftArm", "LeftHand", "RightArm", "RightHand"]
    pos = [(0.0, 0.95, 0.0), (0.22, 1.42, 0.0), (0.28, 0.85, 0.0), (-0.22, 1.42, 0.0), (-0.28, 0.85, 0.0)]
    ibms = []
    for px, py, pz in pos:
        M = np.eye(4, dtype=np.float32)
        M[:3, 3] = [-px, -py, -pz]
        ibms.append(M.T)
    ibm_gltf = np.stack(ibms, axis=0)

    # 3 disconnected triangles below y_cut (~1.32m): torso skirt (0..2), left hand (3..5), right hand (6..8) + head (9)
    V = np.array([
        [-0.14, 0.85, 0.0], [0.14, 0.85, 0.0], [0.0, 1.05, 0.0],    # torso/skirt
        [0.25, 0.82, 0.0],  [0.31, 0.82, 0.0], [0.28, 0.95, 0.0],   # left hand
        [-0.25, 0.82, 0.0], [-0.31, 0.82, 0.0], [-0.28, 0.95, 0.0], # right hand
        [0.0, 1.78, 0.0],                                            # crown for height
    ], dtype=np.float32)
    F = np.array([[0, 1, 2], [3, 4, 5], [6, 7, 8]], dtype=np.uint32)

    # Contaminate torso vertex 0 with 40% RightHand weight, and right-hand vertex 6 with 30% Hips weight!
    J = np.zeros((len(V), 4), dtype=np.uint16)
    W = np.zeros((len(V), 4), dtype=np.float32)
    J[:, 0] = [0, 0, 0, 2, 2, 2, 4, 4, 4, 0]
    W[:, 0] = 1.0
    J[0, 1] = 4; W[0, 0] = 0.6; W[0, 1] = 0.4  # skirt contaminated by RightHand
    J[6, 1] = 0; W[6, 0] = 0.7; W[6, 1] = 0.3  # right hand contaminated by Hips

    cj, cw, rep = clean_arm_torso_bleed(V, F, J, W, joint_names, ibm_gltf)
    assert rep["applied"] is True
    assert rep["torso_verts_cleaned"] == 1
    assert rep["arm_verts_cleaned"] == 1
    assert cw[0, 1] == 0.0 and np.isclose(cw[0, 0], 1.0)
    assert cw[6, 1] == 0.0 and np.isclose(cw[6, 0], 1.0)


def test_export_rigged_selective_hybrid_roundtrip(tmp_path: Path):
    rig_glb = tmp_path / "rigged.glb"
    walk_glb = tmp_path / "walk.glb"
    _make_synthetic_rig_glb(rig_glb, with_walk=False)
    _make_synthetic_rig_glb(walk_glb, with_walk=True)

    # Synthetic 2K-style body bundle in bake space (scale=0.5, t=[0, -0.5, 0])
    body_dir = tmp_path / "hybrid-body"
    body_dir.mkdir()
    V_m = np.array([
        [-0.1, 0.0, 0.0], [0.1, 0.0, 0.0], [0.0, 1.78, 0.0],
        [0.25, 0.85, 0.0], [0.28, 0.85, 0.0], [0.26, 0.92, 0.0],
        [-0.25, 0.85, 0.0], [-0.28, 0.85, 0.0], [-0.26, 0.92, 0.0],
    ], dtype=np.float32)
    scale, t = 0.5, np.array([0.0, -0.5, 0.0], dtype=np.float32)
    V_bake = V_m * scale + t
    N_bake = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (len(V_m), 1))
    F = np.array([[0, 1, 2], [3, 4, 5], [6, 7, 8]], dtype=np.uint32)
    UV = np.zeros((len(V_m), 2), dtype=np.float32)
    np.savez(body_dir / "body_mesh.npz", body_V=V_bake, body_N=N_bake, body_F=F, body_UV=UV)
    Image.new("RGB", (16, 16), (180, 120, 90)).save(body_dir / "body_albedo.png")

    tr_path = tmp_path / "transform.json"
    tr_path.write_text(json.dumps({"scale": scale, "rotation": np.eye(3).tolist(), "translation": t.tolist()}))

    # Synthetic accent BBSplat model (16 cards in bake space)
    acc_npz = tmp_path / "accent_model_exact.npz"
    n_bb = 16
    xyz = np.tile(np.array([[0.0, 1.60, 0.0]], dtype=np.float32), (n_bb, 1)) * scale + t
    quats = np.tile(np.array([[1.0, 0.0, 0.0, 0.0]], dtype=np.float32), (n_bb, 1))
    scales = np.full((n_bb, 2), np.log(0.02), dtype=np.float32)
    f_dc = np.zeros((n_bb, 3), dtype=np.float32)
    normals = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (n_bb, 1))
    tex_color = np.zeros((n_bb, 3, 16, 16), dtype=np.float32)
    tex_alpha = np.full((n_bb, 16, 16), 2.0, dtype=np.float32)
    np.savez(acc_npz, xyz=xyz, quats=quats, scales=scales, f_dc=f_dc, normals=normals, tex_color=tex_color, tex_alpha=tex_alpha)

    out_dir = tmp_path / "bundle"
    res = export_rigged_selective_hybrid(
        body_dir=body_dir,
        accent_npz=acc_npz,
        rig_glb=rig_glb,
        transform_json=tr_path,
        out_dir=out_dir,
        stem="hero-anim",
        display_name="Hero Animated",
        clip_specs=[("Walk", walk_glb)],
        add_idle=True,
    )
    assert res["core"]["joints"] == 7
    assert set(res["core"]["clips"]) == {"Idle", "Walk"}
    assert abs(res["core"]["height_m"] - 1.78) < 1e-3
    assert (out_dir / "hero-anim.bbsplat.json").exists()
    assert (out_dir / "hero-anim.bbbin").exists()
    assert (out_dir / "hero-anim_atlas.png").exists()
    assert (out_dir / "hero-anim_core.glb").exists()
    mf = json.loads((out_dir / "hero-anim.bbsplat.json").read_text())
    assert mf["format"] == "bbsplat-preview-v1"
    assert mf["rigged"] is True
    assert mf["clips"] == ["Idle", "Walk"]
