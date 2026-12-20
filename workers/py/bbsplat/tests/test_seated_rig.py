"""CPU unit tests for bbsplat_gsplat.seated_rig (3/5-bone seated-idle rig + static mode)."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
from PIL import Image

from bbsplat_gsplat.rig_hybrid import _read_glb
from bbsplat_gsplat.seated_rig import (
    build_seated_idle_clips,
    compute_seated_rig_layout,
    compute_seated_weights,
    export_seated_selective_hybrid,
    generate_blink_curve,
    parse_eye_centers,
    subdivide_mesh_near_points,
)


def test_seated_weights_anchor_stool_rigidly_and_separate_head_from_shoulders():
    pts = np.array([
        [0.00, 0.00, 0.00],  # floor / stool base
        [0.18, 0.25, 0.05],  # stool / boot
        [0.00, 0.80, 0.02],  # mid torso / book
        [0.35, 1.05, 0.00],  # wide shoulder fur edge (high Y, wide X -> should stay on Torso!)
        [0.00, 1.25, 0.02],  # head crown (high Y, narrow X -> Head!)
    ], dtype=np.float64)
    layout = compute_seated_rig_layout(pts)
    j, w = compute_seated_weights(pts, layout)
    assert j.shape == (5, 4)
    assert np.allclose(w.sum(axis=1), 1.0, atol=1e-5)
    # Stool base & lower legs strictly Root (joint 0)
    assert w[0, 0] > 0.99 and w[1, 0] > 0.99
    # Mid torso & wide shoulder stay predominantly Torso (joint 1)
    assert w[2, 1] > 0.95
    assert w[3, 1] > 0.65
    # Head crown predominantly Head (joint 2)
    assert w[4, 2] > 0.95


def test_seated_idle_clips_loop_seamlessly():
    pts = np.array([[0.0, 0.0, 0.0], [0.0, 1.32, 0.0]], dtype=np.float64)
    layout = compute_seated_rig_layout(pts)
    clips = build_seated_idle_clips(layout, duration_s=8.0, fps=30)
    assert [c["name"] for c in clips] == ["Seated-Idle"]
    idle = clips[0]
    for ch in idle["channels"]:
        v = ch["values"]
        assert np.allclose(v[0], v[-1], atol=1e-4) or np.allclose(v[0], -v[-1], atol=1e-4)


def test_export_seated_and_static_bundles(tmp_path: Path):
    body_dir = tmp_path / "body"
    body_dir.mkdir()
    V = np.array([
        [-0.2, 0.0, -0.2], [0.2, 0.0, -0.2], [0.0, 1.30, 0.1], [0.0, 0.65, 0.2],
    ], dtype=np.float32)
    N = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (4, 1))
    F = np.array([[0, 1, 2], [0, 2, 3]], dtype=np.uint32)
    UV = np.array([[0.0, 0.0], [1.0, 0.0], [0.5, 1.0], [0.5, 0.5]], dtype=np.float32)
    np.savez(body_dir / "body_mesh.npz", body_V=V, body_N=N, body_F=F, body_UV=UV)
    Image.new("RGB", (16, 16), (120, 100, 80)).save(body_dir / "body_albedo.png")

    accent_npz = tmp_path / "accent.npz"
    n_bb = 8
    np.savez(
        accent_npz,
        xyz=np.tile(np.array([[0.0, 1.22, 0.05]], dtype=np.float32), (n_bb, 1)),
        quats=np.tile(np.array([[1.0, 0.0, 0.0, 0.0]], dtype=np.float32), (n_bb, 1)),
        scales=np.full((n_bb, 2), np.log(0.02), dtype=np.float32),
        f_dc=np.zeros((n_bb, 3), dtype=np.float32),
        normals=np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (n_bb, 1)),
        tex_color=np.zeros((n_bb, 3, 16, 16), dtype=np.float32),
        tex_alpha=np.full((n_bb, 16, 16), 2.0, dtype=np.float32),
    )

    out_idle = tmp_path / "out_idle"
    res = export_seated_selective_hybrid(
        body_dir=body_dir,
        accent_npz=accent_npz,
        transform_json=None,
        out_dir=out_idle,
        stem="npc-161-seated",
        display_name="npc-161 Seated",
        static_only=False,
    )
    assert res["skeleton"] == "seated-idle-3"
    assert res["joints"] == 3
    assert res["clips"] == ["Seated-Idle"]
    assert res["billboards"]["skinned"] is True
    doc, _ = _read_glb(out_idle / "npc-161-seated_core.glb")
    assert len(doc["skins"][0]["joints"]) == 3
    assert [a["name"] for a in doc["animations"]] == ["Seated-Idle"]

    out_static = tmp_path / "out_static"
    res_s = export_seated_selective_hybrid(
        body_dir=body_dir,
        accent_npz=accent_npz,
        transform_json=None,
        out_dir=out_static,
        stem="npc-161-static",
        display_name="npc-161 Static",
        static_only=True,
    )
    assert res_s["skeleton"] == "static"
    assert res_s["joints"] == 0
    assert res_s["billboards"]["skinned"] is False
    mf = json.loads((out_static / "npc-161-static.bbsplat.json").read_text())
    assert mf["rigged"] is False


def test_parse_eye_centers_and_blink_curve():
    eye_r, eye_l = parse_eye_centers("-0.03, 1.14, 0.06; 0.038, 1.14, 0.06")
    assert np.allclose(eye_r, [-0.03, 1.14, 0.06])
    assert np.allclose(eye_l, [0.038, 1.14, 0.06])
    assert parse_eye_centers(None) is None

    times = np.linspace(0.0, 12.0, 361, dtype=np.float32)
    blink = generate_blink_curve(times, 12.0, blink_seed=161)
    assert blink[0] == 0.0 and blink[-1] == 0.0
    assert float(blink.max()) == 1.0
    assert 0.02 < float(np.mean(blink > 0.5)) < 0.20


def test_local_eye_subdivision_is_watertight_and_preserves_uv():
    # Simple 2x2 planar grid (8 tris) around the right eye; subdivide only around (-0.03, 1.14, 0.06)
    xs = np.linspace(-0.06, 0.02, 5, dtype=np.float32)
    ys = np.linspace(1.10, 1.18, 5, dtype=np.float32)
    V, UV = [], []
    for iy, y in enumerate(ys):
        for ix, x in enumerate(xs):
            V.append([x, y, 0.06])
            UV.append([ix / 4.0, iy / 4.0])
    V = np.asarray(V, dtype=np.float32)
    N = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (len(V), 1))
    UV = np.asarray(UV, dtype=np.float32)
    F = []
    for iy in range(4):
        for ix in range(4):
            a = iy * 5 + ix
            b = a + 1
            c = a + 5
            d = c + 1
            F.append([a, b, d])
            F.append([a, d, c])
    F = np.asarray(F, dtype=np.uint32)

    V2, N2, UV2, F2 = subdivide_mesh_near_points(
        V, N, UV, F, centers=[np.array([-0.03, 1.14, 0.06])], radii=(0.018,)
    )
    assert len(F2) > len(F)
    assert len(V2) > len(V)
    # Every newly inserted vertex must still lie on the exact plane z=0.06 with linear UV
    assert np.allclose(V2[:, 2], 0.06, atol=1e-6)
    assert np.allclose(UV2[:, 0], (V2[:, 0] + 0.06) / 0.08, atol=1e-5)
    assert np.allclose(UV2[:, 1], (V2[:, 1] - 1.10) / 0.08, atol=1e-5)
    # Interior shared edges must have count 2 (no T-junctions)
    edge_counts = {}
    for a, b, c in F2.tolist():
        for u, v in ((a, b), (b, c), (c, a)):
            k = (u, v) if u < v else (v, u)
            edge_counts[k] = edge_counts.get(k, 0) + 1
    for (u, v), cnt in edge_counts.items():
        on_border = (
            (abs(V2[u, 0] - (-0.06)) < 1e-5 and abs(V2[v, 0] - (-0.06)) < 1e-5)
            or (abs(V2[u, 0] - 0.02) < 1e-5 and abs(V2[v, 0] - 0.02) < 1e-5)
            or (abs(V2[u, 1] - 1.10) < 1e-5 and abs(V2[v, 1] - 1.10) < 1e-5)
            or (abs(V2[u, 1] - 1.18) < 1e-5 and abs(V2[v, 1] - 1.18) < 1e-5)
        )
        assert cnt == (1 if on_border else 2)


def test_export_5_bone_eyelid_blink_bundle(tmp_path: Path):
    body_dir = tmp_path / "body"
    body_dir.mkdir()
    V = np.array([
        [-0.20, 0.00, -0.10],
        [+0.20, 0.00, -0.10],
        [0.00, 1.30, 0.00],
        [-0.030, 1.145, 0.063],  # right upper lid
        [-0.030, 1.140, 0.063],  # right iris (must stay Head!)
        [+0.038, 1.145, 0.063],  # left upper lid
        [+0.038, 1.158, 0.063],  # left brow (must stay Head!)
    ], dtype=np.float32)
    N = np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (len(V), 1))
    F = np.array([[0, 1, 2], [2, 3, 4], [2, 5, 6]], dtype=np.uint32)
    UV = np.linspace(0.0, 1.0, len(V) * 2, dtype=np.float32).reshape(-1, 2)
    np.savez(body_dir / "body_mesh.npz", body_V=V, body_N=N, body_F=F, body_UV=UV)
    Image.new("RGB", (16, 16), (120, 100, 80)).save(body_dir / "body_albedo.png")

    accent_npz = tmp_path / "accent.npz"
    n_bb = 6
    np.savez(
        accent_npz,
        xyz=np.tile(np.array([[0.0, 1.22, 0.05]], dtype=np.float32), (n_bb, 1)),
        quats=np.tile(np.array([[1.0, 0.0, 0.0, 0.0]], dtype=np.float32), (n_bb, 1)),
        scales=np.full((n_bb, 2), np.log(0.02), dtype=np.float32),
        f_dc=np.zeros((n_bb, 3), dtype=np.float32),
        normals=np.tile(np.array([[0.0, 0.0, 1.0]], dtype=np.float32), (n_bb, 1)),
        tex_color=np.zeros((n_bb, 3, 16, 16), dtype=np.float32),
        tex_alpha=np.full((n_bb, 16, 16), 2.0, dtype=np.float32),
    )

    eye_centers = parse_eye_centers("-0.030,1.141,0.063;0.038,1.141,0.063")
    layout = compute_seated_rig_layout(V, eye_centers=eye_centers)
    j_v, w_v = compute_seated_weights(V, layout, apply_eyelids=True)
    # Right upper lid (v3) -> Eyelid_R (3), right iris (v4) -> Head (2), left upper lid (v5) -> Eyelid_L (4), left brow (v6) -> Head (2)
    assert j_v[3, 3] == 3 and w_v[3, 3] > 0.7
    assert w_v[4, 3] < 0.05 and w_v[4, 2] > 0.90
    assert j_v[5, 3] == 4 and w_v[5, 3] > 0.7
    assert w_v[6, 3] < 0.05 and w_v[6, 2] > 0.90

    out_dir = tmp_path / "out_blink"
    res = export_seated_selective_hybrid(
        body_dir=body_dir,
        accent_npz=accent_npz,
        transform_json=None,
        out_dir=out_dir,
        stem="npc-161-blink",
        display_name="npc-161 Blink",
        eye_centers=eye_centers,
    )
    assert res["skeleton"] == "seated-idle-5"
    assert res["joints"] == 5
    assert res["triangles"] > len(F)
    doc, _ = _read_glb(out_dir / "npc-161-blink_core.glb")
    assert doc["skins"][0]["joints"] == [0, 1, 2, 3, 4]
    assert [doc["nodes"][i]["name"] for i in range(5)] == ["Root", "Torso", "Head", "Eyelid_R", "Eyelid_L"]
    assert doc["nodes"][2]["children"] == [3, 4]
    # Animation must include translation channels for Eyelid_R (3) and Eyelid_L (4)
    targets = {(ch["target"]["node"], ch["target"]["path"]) for ch in doc["animations"][0]["channels"]}
    assert (3, "translation") in targets and (4, "translation") in targets


def test_standing_stance_pivots_and_torso_scale():
    pts = np.array([
        [0.00, 0.00, 0.00],  # floor / shoes
        [0.00, 0.70, 0.00],  # lower skirt / knees -> Root
        [0.00, 1.15, 0.02],  # mid torso / bodice -> Torso
        [0.32, 1.35, 0.05],  # held tray at shoulder height -> Torso (not Head!)
        [0.00, 1.58, 0.02],  # head / face -> Head
    ], dtype=np.float64)
    layout = compute_seated_rig_layout(pts, stance="standing")
    j, w = compute_seated_weights(pts, layout)
    assert w[0, 0] > 0.99 and w[1, 0] > 0.90
    assert w[2, 1] > 0.90
    assert w[3, 1] > 0.85 and w[3, 2] < 0.15  # tray stays on Torso, never spins with Head!
    assert w[4, 2] > 0.95
    clips = build_seated_idle_clips(layout, duration_s=8.0, fps=30, torso_scale=0.0)
    assert [c["name"] for c in clips] == ["Standing-Idle"]
    torso_t = clips[0]["channels"][0]["values"]
    assert np.allclose(torso_t, torso_t[0:1], atol=1e-6)
