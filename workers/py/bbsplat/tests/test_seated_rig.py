"""CPU unit tests for bbsplat_gsplat.seated_rig (3-bone seated-idle rig + static mode)."""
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
