"""CPU unit tests for bbsplat_gsplat.parahuman_rig (125-bone Parahuman rig transfer,
inverse-LBS round-trip, chest/breast & glute & finger isolation, surgical armpit separation,
outward-wound UV-local caps, and full animated Selective Hybrid bundle export)."""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np
from PIL import Image

from bbsplat_gsplat.parahuman_rig import (
    _inverse_lbs_points,
    _retarget_clip_channel,
    _separate_fused_armpits,
    compute_pelvis_core_shift,
    export_parahuman_rigged_selective_hybrid,
    measure_meshy_rig_landmarks,
    transfer_parahuman_weights,
)
from bbsplat_gsplat.rig_hybrid import _read_accessor, _read_glb


def _make_box_mesh(cx: float, cy: float, cz: float, rx: float, ry: float, rz: float):
    """Return vertices and outward-wound triangles for a small axis-aligned box."""
    xs = [cx - rx, cx + rx]
    ys = [cy - ry, cy + ry]
    zs = [cz - rz, cz + rz]
    v = np.array([[x, y, z] for x in xs for y in ys for z in zs], dtype=np.float64)
    # 12 triangles covering all 6 faces
    f = np.array([
        [0, 1, 3], [0, 3, 2],  # -X
        [4, 6, 7], [4, 7, 5],  # +X
        [0, 4, 5], [0, 5, 1],  # -Y
        [2, 3, 7], [2, 7, 6],  # +Y
        [0, 2, 6], [0, 6, 4],  # -Z
        [1, 5, 7], [1, 7, 3],  # +Z
    ], dtype=np.uint32)
    return v, f


def _make_synthetic_parahuman_donor_glb(path: Path, arm_angle_deg: float = 0.0) -> None:
    """Create a synthetic Parahuman donor GLB with canonical MPFB bone names including
    breast_l/r, h_glute_l/r, h_armpit_l/r, upperarm/hand/index_01_l/r, and posed arms."""
    joint_names = [
        "pelvis", "spine_03", "clavicle_l", "clavicle_r", "head",
        "breast_l", "breast_r", "h_glute_l", "h_glute_r", "h_armpit_l", "h_armpit_r",
        "upperarm_l", "hand_l", "index_01_l",
        "upperarm_r", "hand_r", "index_01_r",
    ]
    jpos = {
        "pelvis":      (0.00, 0.98, -0.10),
        "spine_03":    (0.00, 1.28, -0.10),
        "clavicle_l":  (0.03, 1.48, -0.09),
        "clavicle_r":  (-0.03, 1.48, -0.09),
        "head":        (0.00, 1.62, -0.08),
        "breast_l":    (0.09, 1.29, -0.02),
        "breast_r":    (-0.09, 1.29, -0.02),
        "h_glute_l":   (0.09, 0.94, -0.18),
        "h_glute_r":   (-0.09, 0.94, -0.18),
        "h_armpit_l":  (0.13, 1.37, -0.11),
        "h_armpit_r":  (-0.13, 1.37, -0.11),
        "upperarm_l":  (0.17, 1.43, -0.11),
        "hand_l":      (0.25, 0.96, -0.08),
        "index_01_l":  (0.26, 0.87, -0.07),
        "upperarm_r":  (-0.17, 1.43, -0.11),
        "hand_r":      (-0.25, 0.96, -0.08),
        "index_01_r":  (-0.26, 0.87, -0.07),
    }

    # Build bind-pose donor skin vertices clustered around each bone
    verts, j0_list, w0_list = [], [], []
    for ji, jn in enumerate(joint_names):
        bx, by, bz = jpos[jn]
        v_box, _ = _make_box_mesh(bx, by, bz, 0.025, 0.035, 0.025)
        for p in v_box:
            verts.append(p)
            j0_list.append([ji, 0, 0, 0])
            w0_list.append([1.0, 0.0, 0.0, 0.0])

    V = np.asarray(verts, dtype=np.float32)
    N = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (len(V), 1))
    J0 = np.asarray(j0_list, dtype=np.uint16)
    W0 = np.asarray(w0_list, dtype=np.float32)
    F = np.array([[0, 1, 2], [2, 1, 3]], dtype=np.uint32)

    # Rest IBMs (column-major)
    ibms = []
    nodes = []
    ang = np.radians(arm_angle_deg)
    q_l = [0.0, 0.0, float(np.sin(ang * 0.5)), float(np.cos(ang * 0.5))]
    q_r = [0.0, 0.0, float(np.sin(-ang * 0.5)), float(np.cos(-ang * 0.5))]

    # Simple parent hierarchy so upperarm rotates hand & index_01 cleanly
    parent_map = {
        "hand_l": "upperarm_l",
        "index_01_l": "hand_l",
        "hand_r": "upperarm_r",
        "index_01_r": "hand_r",
    }
    name_to_i = {n: i for i, n in enumerate(joint_names)}
    children_map: dict[int, list[int]] = {i: [] for i in range(len(joint_names))}
    roots = []
    for i, n in enumerate(joint_names):
        if n in parent_map:
            children_map[name_to_i[parent_map[n]]].append(i)
        else:
            roots.append(i)

    for i, n in enumerate(joint_names):
        px, py, pz = jpos[n]
        M = np.eye(4, dtype=np.float32)
        M[0, 3], M[1, 3], M[2, 3] = -px, -py, -pz
        ibms.append(M.T)
        if n in parent_map:
            ppx, ppy, ppz = jpos[parent_map[n]]
            tr = [px - ppx, py - ppy, pz - ppz]
        else:
            tr = [px, py, pz]
        rot = q_l if n == "upperarm_l" else (q_r if n == "upperarm_r" else [0.0, 0.0, 0.0, 1.0])
        nd = {"name": n, "translation": tr, "rotation": rot}
        if children_map[i]:
            nd["children"] = children_map[i]
        nodes.append(nd)

    mesh_node_i = len(nodes)
    nodes.append({"name": "body.skin", "mesh": 0, "skin": 0})
    root_i = len(nodes)
    nodes.append({"name": "Root", "children": roots + [mesh_node_i]})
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
    a_jnt = add_acc(J0, 5123, "VEC4", 34962)
    a_wgt = add_acc(W0, 5126, "VEC4", 34962)
    a_idx = add_acc(F.reshape(-1), 5125, "SCALAR", 34963)
    a_ibm = add_acc(ibm_arr, 5126, "MAT4")
    blob = b"".join(parts)

    doc = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [root_i]}],
        "nodes": nodes,
        "meshes": [{"primitives": [{"attributes": {"POSITION": a_pos, "NORMAL": a_nrm, "JOINTS_0": a_jnt, "WEIGHTS_0": a_wgt}, "indices": a_idx}]}],
        "skins": [{"joints": list(range(len(joint_names))), "inverseBindMatrices": a_ibm}],
        "accessors": accs,
        "bufferViews": bvs,
        "buffers": [{"byteLength": len(blob)}],
    }
    jb = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    jb += b" " * ((4 - len(jb) % 4) % 4)
    total = 12 + 8 + len(jb) + 8 + len(blob)
    glb = (
        struct.pack("<III", 0x46546C67, 2, total)
        + struct.pack("<II", len(jb), 0x4E4F534A) + jb
        + struct.pack("<II", len(blob), 0x004E4942) + blob
    )
    path.write_bytes(glb)


def test_inverse_lbs_exact_roundtrip():
    rng = np.random.default_rng(7)
    n = 32
    pts = rng.normal(size=(n, 3))
    nrms = rng.normal(size=(n, 3))
    nrms /= np.linalg.norm(nrms, axis=1, keepdims=True)

    # Two rigid bone transforms (identity + 30 deg Z rotation with translation)
    t_pose = np.zeros((2, 4, 4), dtype=np.float64)
    t_pose[0] = np.eye(4)
    a = np.radians(30.0)
    t_pose[1] = np.array([
        [np.cos(a), -np.sin(a), 0.0, 0.15],
        [np.sin(a),  np.cos(a), 0.0, -0.05],
        [0.0,        0.0,       1.0, 0.02],
        [0.0,        0.0,       0.0, 1.0],
    ])
    jnt = np.tile(np.array([[0, 1, 0, 0]], dtype=np.uint16), (n, 1))
    wgt = np.zeros((n, 4), dtype=np.float32)
    wgt[:, 0] = rng.uniform(0.2, 0.8, size=n)
    wgt[:, 1] = 1.0 - wgt[:, 0]

    pts_bind, _ = _inverse_lbs_points(pts, nrms, jnt, wgt, t_pose)
    # Forward LBS must recover exact `pts`!
    M = wgt[:, 0:1, None] * t_pose[0] + wgt[:, 1:2, None] * t_pose[1]
    pts_h = np.concatenate([pts_bind.astype(np.float64), np.ones((n, 1))], axis=1)
    pts_rec = np.einsum("nij,nj->ni", M[:, :3, :], pts_h)
    assert np.allclose(pts_rec, pts, atol=1e-5)


def test_separate_fused_armpits_caps_outward_and_severs_bridge(tmp_path: Path):
    donor_glb = tmp_path / "donor.glb"
    _make_synthetic_parahuman_donor_glb(donor_glb, arm_angle_deg=0.0)
    from bbsplat_gsplat.parahuman_rig import _read_parahuman_donor
    donor = _read_parahuman_donor(donor_glb)

    # Build torso + L arm + R arm all below y=1.32 with fused bridge triangles at y=1.28 spanning x=±0.11..±0.19!
    vt, ft = _make_box_mesh(0.0, 1.08, -0.10, 0.11, 0.22, 0.06)   # y in [0.86, 1.30]
    vl, fl = _make_box_mesh(0.23, 1.08, -0.10, 0.04, 0.22, 0.04)  # y in [0.86, 1.30], x in [0.19, 0.27]
    vr, fr = _make_box_mesh(-0.23, 1.08, -0.10, 0.04, 0.22, 0.04) # y in [0.86, 1.30], x in [-0.27, -0.19]
    v_all = np.concatenate([vt, vl, vr], axis=0)
    f_all = np.concatenate([
        ft,
        fl + len(vt),
        fr + len(vt) + len(vl),
        # Fused bridge triangles crossing x = +0.15 and x = -0.15 at y = 1.30 (below y_top - 0.025 = 1.325)
        np.array([
            [6, len(vt) + 2, len(vt) + 3],
            [6, len(vt) + 3, 7],
            [2, len(vt) + len(vl) + 6, len(vt) + len(vl) + 7],
            [2, len(vt) + len(vl) + 7, 3],
        ], dtype=np.uint32),
    ], axis=0)
    n_all = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (len(v_all), 1))
    uv_all = np.tile(np.array([[0.25, 0.75]], dtype=np.float32), (len(v_all), 1))

    v2, n2, uv2, f2, rep = _separate_fused_armpits(v_all, n_all, uv_all, f_all, donor)
    assert rep["armpit_slit"] is True
    assert rep["removed_bridge_tris"] >= 4
    assert len(f2) >= len(f_all) - rep["removed_bridge_tris"]


def test_export_parahuman_rigged_selective_hybrid_end_to_end(tmp_path: Path):
    donor_posed = tmp_path / "donor_posed.glb"
    donor_rest = tmp_path / "donor_rest.glb"
    _make_synthetic_parahuman_donor_glb(donor_posed, arm_angle_deg=-15.0)
    _make_synthetic_parahuman_donor_glb(donor_rest, arm_angle_deg=0.0)

    # Synthetic 50K-style body mesh (torso + breasts + glutes + L/R arms/hands + head)
    parts_v, parts_f = [], []
    off = 0
    for box in (
        (0.00, 1.10, -0.10, 0.09, 0.22, 0.05),   # torso/pelvis
        (0.09, 1.29, -0.02, 0.04, 0.04, 0.04),   # breast_l
        (-0.09, 1.29, -0.02, 0.04, 0.04, 0.04),  # breast_r
        (0.09, 0.94, -0.18, 0.04, 0.04, 0.04),   # glute_l
        (-0.09, 0.94, -0.18, 0.04, 0.04, 0.04),  # glute_r
        (0.00, 1.62, -0.08, 0.06, 0.07, 0.06),   # head
        (0.24, 0.92, -0.08, 0.03, 0.14, 0.03),   # left arm + hand/fingers
        (-0.24, 0.92, -0.08, 0.03, 0.14, 0.03),  # right arm + hand/fingers
    ):
        vb, fb = _make_box_mesh(*box)
        parts_v.append(vb)
        parts_f.append(fb + off)
        off += len(vb)

    V = np.concatenate(parts_v, axis=0).astype(np.float32)
    N = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (len(V), 1))
    F = np.concatenate(parts_f, axis=0).astype(np.uint32)
    UV = np.tile(np.array([[0.5, 0.5]], dtype=np.float32), (len(V), 1))

    body_dir = tmp_path / "body"
    body_dir.mkdir()
    np.savez(body_dir / "body_mesh.npz", body_V=V, body_N=N, body_F=F, body_UV=UV)
    Image.new("RGB", (16, 16), (180, 130, 100)).save(body_dir / "body_albedo.png")

    # Minimal 8-card accent_model_exact.npz around head (hair cards)
    n_bb = 8
    accent_npz = tmp_path / "accent.npz"
    np.savez(
        accent_npz,
        xyz=np.tile(np.array([[0.0, 1.64, -0.10]], dtype=np.float32), (n_bb, 1)),
        quats=np.tile(np.array([[1.0, 0.0, 0.0, 0.0]], dtype=np.float32), (n_bb, 1)),
        scales=np.full((n_bb, 2), np.log(0.02), dtype=np.float32),
        f_dc=np.zeros((n_bb, 3), dtype=np.float32),
        normals=np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (n_bb, 1)),
        tex_color=np.zeros((n_bb, 3, 16, 16), dtype=np.float32),
        tex_alpha=np.full((n_bb, 16, 16), 2.0, dtype=np.float32),
    )

    out_dir = tmp_path / "out"
    res = export_parahuman_rigged_selective_hybrid(
        body_dir=body_dir,
        accent_npz=accent_npz,
        donor_posed_glb=donor_posed,
        donor_rest_glb=donor_rest,
        transform_json=None,
        out_dir=out_dir,
        stem="test-hero-125",
        display_name="Test Hero 125",
    )

    assert res["joints"] == 17
    assert "Concept-Pose" in res["clips"]
    assert res["billboards"]["num_billboards"] == n_bb
    assert res["billboards"]["skinned"] is True
    assert res["transfer"]["breast_verts"] > 0
    assert res["transfer"]["glute_verts"] > 0
    # Default rigid_hands=True keeps distal hands cleanly on hand_l/hand_r without cross-finger tearing
    assert res["transfer"]["finger_verts"] == 0

    # Opt-in articulated_fingers (rigid_hands=False) still transfers per-finger weights on matched donors
    res_art = export_parahuman_rigged_selective_hybrid(
        body_dir=body_dir,
        accent_npz=accent_npz,
        donor_posed_glb=donor_posed,
        donor_rest_glb=donor_rest,
        transform_json=None,
        out_dir=tmp_path / "out_art",
        stem="test-hero-125-art",
        display_name="Test Hero 125 Art",
        rigid_hands=False,
    )
    assert res_art["transfer"]["finger_verts"] > 0

    mf = json.loads((out_dir / "test-hero-125.bbsplat.json").read_text())
    assert mf["skeleton"] == "parahuman-mpfb-125"
    assert mf["rigged"] is True
    doc, _ = _read_glb(out_dir / mf["core"])
    assert doc["materials"][0]["doubleSided"] is True
    assert len(doc["skins"][0]["joints"]) == 17


def test_retarget_clip_channel_preserves_world_delta_across_different_bone_bases():
    """Retargeting MPFB-123 clips onto UE MetaHuman-84 (120-deg rotated bone frames)
    must preserve exact world-space bone deltas and root translation direction, while
    remaining an exact identity when source and target bone bases match."""
    from scipy.spatial.transform import Rotation

    W_src_p = Rotation.from_euler("xyz", [12.0, -25.0, 40.0], degrees=True).as_matrix()
    W_src_j = Rotation.from_euler("xyz", [-18.0, 30.0, 75.0], degrees=True).as_matrix()
    # Target skeleton has completely different local axes (~120 deg rotated, like MetaHuman vs MPFB2)
    W_dst_p = Rotation.from_euler("xyz", [90.0, -90.0, 20.0], degrees=True).as_matrix()
    W_dst_j = Rotation.from_euler("xyz", [-95.0, 45.0, -110.0], degrees=True).as_matrix()

    R_src_rest = W_src_p.T @ W_src_j
    R_dst_rest = W_dst_p.T @ W_dst_j

    # 3 animation frames: rest, +35 deg pitch around world X, -50 deg yaw around world Y
    world_deltas = [
        np.eye(3),
        Rotation.from_euler("x", 35.0, degrees=True).as_matrix(),
        Rotation.from_euler("y", -50.0, degrees=True).as_matrix(),
    ]
    src_locals = [W_src_p.T @ D @ W_src_j for D in world_deltas]
    src_quats = np.stack([Rotation.from_matrix(R).as_quat() for R in src_locals], axis=0).astype(np.float32)

    # 1. Different bases -> retargeted local rotations must yield the EXACT same world_deltas!
    dst_quats = _retarget_clip_channel(
        "rotation",
        src_quats,
        np.zeros(3),
        np.zeros(3),
        W_src_p,
        W_src_j,
        W_dst_p,
        W_dst_j,
        1.0,
    )
    for k, D_expected in enumerate(world_deltas):
        R_dst_k = Rotation.from_quat(dst_quats[k]).as_matrix()
        D_actual = W_dst_p @ R_dst_k @ W_dst_j.T
        assert np.allclose(D_actual, D_expected, atol=1e-5)
        if k == 0:
            assert np.allclose(R_dst_k, R_dst_rest, atol=1e-5)

    # 2. Identical bases -> exact identity pass-through
    same_quats = _retarget_clip_channel(
        "rotation",
        src_quats,
        np.zeros(3),
        np.zeros(3),
        W_src_p,
        W_src_j,
        W_src_p,
        W_src_j,
        1.0,
    )
    assert np.allclose(same_quats, src_quats, atol=1e-6)

    # 3. Translation delta in world space must map into dst parent's local axes scaled by height_ratio
    src_t_rest = np.array([0.0, 0.90, -0.10], dtype=np.float64)
    dst_t_rest = np.array([0.0, 0.95, 0.02], dtype=np.float64)
    world_shift = np.array([0.0, 0.12, 0.05], dtype=np.float64)
    src_t_anim = np.stack([src_t_rest, src_t_rest + W_src_p.T @ world_shift], axis=0).astype(np.float32)
    dst_t_anim = _retarget_clip_channel(
        "translation",
        src_t_anim,
        src_t_rest,
        dst_t_rest,
        W_src_p,
        W_src_j,
        W_dst_p,
        W_dst_j,
        1.1,
    )
    actual_world_shift = W_dst_p @ (dst_t_anim[1] - dst_t_rest)
    assert np.allclose(actual_world_shift, world_shift * 1.1, atol=1e-5)


def test_pelvis_core_shift_ignores_hood_and_landmarks_recover_boot_yaw_and_hands():
    """Pelvis-band Z-anchor must stay immune to a bulky hood/cape behind the upper back,
    and measure_meshy_rig_landmarks must recover foot yaw and hand wrist/tip centers."""
    rng = np.random.default_rng(42)
    # Build synthetic standing humanoid (height 1.80 m) centered at Z = 0.0 (torso above crotch)
    torso = np.column_stack([
        rng.uniform(-0.14, 0.14, 600),
        rng.uniform(0.70, 1.80, 600),
        rng.uniform(-0.10, 0.10, 600),
    ])
    # Add a huge bulky hood/cowl hanging -0.26 m behind the upper back (y in 1.20..1.72)
    hood = np.column_stack([
        rng.uniform(-0.12, 0.12, 300),
        rng.uniform(1.20, 1.72, 300),
        rng.uniform(-0.36, -0.10, 300),
    ])
    # Add two angled boots turned out by +18 deg (heel at z=-0.06, toe at z=+0.18)
    boots = []
    yaw_rad = np.radians(18.0)
    for sign in (1.0, -1.0):
        t = rng.uniform(0.0, 0.24, 150)
        bx = sign * (0.15 + t * np.sin(yaw_rad)) + rng.uniform(-0.02, 0.02, 150)
        by = rng.uniform(0.0, 0.12, 150)
        bz = -0.06 + t * np.cos(yaw_rad)
        boots.append(np.column_stack([bx, by, bz]))
    # Add two hanging hands at |x|=0.46, y in [0.85..1.03], z=+0.05
    hands = []
    for sign in (1.0, -1.0):
        hx = sign * rng.uniform(0.43, 0.49, 120)
        hy = rng.uniform(0.85, 1.03, 120)
        hz = rng.uniform(0.03, 0.07, 120)
        hands.append(np.column_stack([hx, hy, hz]))

    v_meshy = np.vstack([torso, hood] + boots + hands)
    # Donor centered at Z = -0.13 (no hood, same standing height [0.0..1.80])
    v_donor = np.vstack([torso] + boots) + np.array([0.0, 0.0, -0.13])

    shift = compute_pelvis_core_shift(v_donor, v_meshy)
    assert abs(shift[2] - (-0.13)) < 0.015

    lm = measure_meshy_rig_landmarks(v_meshy)
    assert abs(lm["foot_yaw_deg"] - 18.0) < 3.0
    assert abs(lm["wrist_l"][0] - 0.46) < 0.03
    assert abs(lm["wrist_l"][1] - 1.01) < 0.03
    assert abs(lm["tips_l"][1] - 0.87) < 0.03
