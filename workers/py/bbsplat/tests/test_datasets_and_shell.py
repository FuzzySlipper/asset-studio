#!/usr/bin/env python3
"""Unit tests for dual dataset loader (NeRF + bound pipeline) and ShellClamp."""
from __future__ import annotations

import json
import math
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image
import torch

from bbsplat_gsplat.datasets import load_dataset
from bbsplat_gsplat.shell_clamp import ShellClamp


def test_bound_dataset_loader():
    """Verify views.json + cameras.npz + init_points.npz + ignore/ loader."""
    with tempfile.TemporaryDirectory() as td:
        d = Path(td)
        (d / "images").mkdir()
        (d / "ignore").mkdir()
        H, W = 32, 32
        img = np.zeros((H, W, 4), dtype=np.uint8)
        img[8:24, 8:24, :3] = 200
        img[8:24, 8:24, 3] = 255
        for i in range(4):
            Image.fromarray(img, "RGBA").save(d / "images" / f"{i:04d}.png")
        ign = np.zeros((H, W), dtype=np.uint8)
        ign[:4, :] = 255
        Image.fromarray(ign, "L").save(d / "ignore" / "0000.png")

        vms = np.repeat(np.eye(4, dtype=np.float32)[None], 4, axis=0)
        Ks = np.repeat(np.array([[[40.0, 0, 16.0], [0, 40.0, 16.0], [0, 0, 1.0]]], np.float32), 4, axis=0)
        np.savez_compressed(d / "cameras.npz", viewmats=vms, Ks=Ks)
        np.savez_compressed(
            d / "init_points.npz",
            points=np.random.randn(20, 3).astype(np.float32),
            colors=np.random.rand(20, 3).astype(np.float32),
            spacing=np.float32(0.02),
        )
        meta = {
            "views": [
                {"name": "0000.png", "role": "anchor", "weight": 2.0, "loss_scale": 1.0, "background": [122, 122, 122]},
                {"name": "0001.png", "role": "ring", "weight": 1.0, "loss_scale": 0.5, "background": [122, 122, 122]},
                {"name": "0002.png", "role": "exact", "background": [122, 122, 122]},
                {"name": "0003.png", "role": "heldout", "background": [122, 122, 122]},
            ]
        }
        (d / "views.json").write_text(json.dumps(meta))

        ds = load_dataset(d, anchor_weight=3.0)
        assert ds.format == "bound"
        assert len(ds.train_views) == 2
        assert len(ds.test_views) == 2
        assert ds.train_views[0].ignore_mask is not None and ds.train_views[0].ignore_mask[:4].all()
        assert ds.train_views[1].loss_scale == 0.5
        assert ds.init_points.shape == (20, 3)
        print("PASS bound dataset loader test")


def test_shell_clamp_inner_and_corners():
    """Verify inner core exclusion pushes centers and dipping corners outside a sphere core."""
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    with tempfile.TemporaryDirectory() as td:
        d = Path(td)
        # Analytic sphere core of radius R = 0.20 m centered at origin
        R = 0.20
        voxel = 0.01
        origin = np.array([-0.4, -0.4, -0.4], dtype=np.float32)
        n = 81
        lin = origin[0] + np.arange(n, dtype=np.float32) * voxel
        zz, yy, xx = np.meshgrid(lin, lin, lin, indexing="ij")
        sdf = np.sqrt(xx * xx + yy * yy + zz * zz) - R
        sdf_path = d / "core_sdf.npz"
        np.savez_compressed(sdf_path, sdf=sdf.astype(np.float32), origin=origin, voxel=np.float32(voxel))

        # Card 0: center deep inside sphere (r=0.10)
        # Card 1: center at r=0.205 (+5mm outside), wide flat tangent card whose corners extend outward (okay)
        # Card 2: center at r=0.205 (+5mm outside), rotated 90 deg so corners poke straight INWARD into sphere!
        s2 = math.sqrt(0.5)
        params = torch.nn.ParameterDict(
            {
                "means": torch.nn.Parameter(
                    torch.tensor([[0.0, 0.0, 0.10], [0.0, 0.0, 0.205], [0.0, 0.0, 0.205]], device=device)
                ),
                "quats": torch.nn.Parameter(
                    torch.tensor([[1.0, 0.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0], [s2, 0.0, s2, 0.0]], device=device)
                ),
                "scales": torch.nn.Parameter(
                    torch.log(torch.tensor([[0.05, 0.05, 1e-4], [0.05, 0.05, 1e-4], [0.15, 0.05, 1e-4]], device=device))
                ),
            }
        )

        clamper = ShellClamp(
            core_sdf_npz=sdf_path,
            core_margin=0.004,
            clamp_corners=True,
            corner_margin=0.001,
            max_scale=0.10,
            device=device,
        )
        clamper.apply_(params, passes=6)
        st = clamper.stats(params)

        # Max scale clamped to 0.10
        assert float(torch.exp(params["scales"].detach()[:, :2]).max()) <= 0.1001
        # All centers strictly >= +3.5 mm outside sphere (within 5mm voxel interp tolerance)
        assert st["core_center_sdf_mm"]["below_0"] == 0
        assert st["core_center_sdf_mm"]["min"] >= 3.5
        # Card 2 (poking radially inward) must have been pushed out so its corners clear the core
        assert st["core_corner_min_sdf_mm"]["below_0"] == 0, f"Corner still inside core: {st}"
        print(f"PASS shell_clamp test: {st}")


if __name__ == "__main__":
    test_bound_dataset_loader()
    test_shell_clamp_inner_and_corners()
    print("ALL DATASET & SHELL CLAMP TESTS PASSED")
