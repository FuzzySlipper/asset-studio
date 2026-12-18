#!/usr/bin/env python3
"""Unit tests for Track B direct multi-view BBSplat upgrades (#11891).

Runs CPU-only tests locally (bbox crop, close-up face detection, init subsampling,
outward quat init, motion/shimmer metric math) and PyTorch tests (bilagrid view-0
identity lock, SpotLess IRLS downweighting, card scale/anisotropy clamp) when torch is present.
"""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

try:
    import torch
    HAS_TORCH = True
except ImportError:
    torch = None
    HAS_TORCH = False

from bbsplat_gsplat.datasets import compute_foreground_bbox, load_bound_dataset


class TestDirectBBSplatCPU(unittest.TestCase):
    def test_foreground_bbox(self):
        alpha = np.zeros((128, 128), dtype=np.uint8)
        alpha[40:90, 50:78] = 255
        y0, y1, x0, x1 = compute_foreground_bbox(alpha, pad=10)
        self.assertEqual((y0, y1, x0, x1), (30, 100, 40, 88))

    def test_closeup_face_view_detection(self):
        with tempfile.TemporaryDirectory() as td:
            d = Path(td)
            (d / "images").mkdir()
            img = np.zeros((32, 32, 4), dtype=np.uint8)
            img[8:24, 8:24] = 255
            for i in range(4):
                Image.fromarray(img, "RGBA").save(d / "images" / f"{i:03d}.png")
            # 3 body cameras at dist=2.5, 1 close-up face camera at dist=0.6
            vms = np.repeat(np.eye(4, dtype=np.float32)[None], 4, axis=0)
            vms[0, 2, 3] = 2.5
            vms[1, 2, 3] = 2.5
            vms[2, 2, 3] = 2.5
            vms[3, 2, 3] = 0.6
            Ks = np.repeat(np.array([[[40.0, 0, 16.0], [0, 40.0, 16.0], [0, 0, 1.0]]], np.float32), 4, axis=0)
            np.savez_compressed(d / "cameras.npz", viewmats=vms, Ks=Ks)
            np.savez_compressed(
                d / "init_points.npz",
                points=np.random.randn(40, 3).astype(np.float32),
                colors=np.random.rand(40, 3).astype(np.float32),
                spacing=np.float32(0.02),
            )
            meta = {
                "views": [
                    {"name": "front.png", "role": "anchor", "weight": 1.0},
                    {"name": "ring_01.png", "role": "ring", "weight": 1.0},
                    {"name": "ring_02.png", "role": "ring", "weight": 1.0},
                    {"name": "face_close.png", "role": "anchor", "weight": 1.0},
                ]
            }
            (d / "views.json").write_text(json.dumps(meta))
            ds = load_bound_dataset(d, anchor_weight=3.0, face_view_weight=2.5)
            self.assertEqual(len(ds.train_views), 4)
            self.assertFalse(ds.train_views[0].is_closeup)
            self.assertTrue(ds.train_views[3].is_closeup)
            self.assertGreater(ds.train_views[3].weight, ds.train_views[0].weight * 2.0)


@unittest.skipUnless(HAS_TORCH, "PyTorch required")
class TestDirectBBSplatTorch(unittest.TestCase):
    def test_bilagrid_view0_identity_and_zero_mean(self):
        from bbsplat_gsplat.losses import PerViewBilateralGrid
        bg = PerViewBilateralGrid(n_views=4, grid_size=4, anchor_view=0)
        img = torch.rand(3, 32, 32)
        # Uniform shift across all views must cancel to exact identity (zero global exposure drift!)
        with torch.no_grad():
            bg.delta.fill_(0.5)
        self.assertTrue(torch.allclose(bg.apply(img, 0), img, atol=1e-6))
        self.assertTrue(torch.allclose(bg.apply(img, 1), img, atol=1e-6))
        # Relative per-view shift must adjust non-anchor views while keeping view 0 locked & mean zero
        with torch.no_grad():
            bg.delta.zero_()
            bg.delta[1] = 0.6
            bg.delta[2] = -0.6
        self.assertTrue(torch.allclose(bg.apply(img, 0), img, atol=1e-6))
        self.assertFalse(torch.allclose(bg.apply(img, 1), img))
        self.assertLess(float(bg._effective_delta().mean().abs()), 1e-6)

    def test_spotless_outlier_suppression(self):
        from bbsplat_gsplat.losses import robust_pixel_loss
        tgt = torch.full((3, 64, 64), 0.5)
        pred = tgt.clone()
        pred[:, :8, :8] = 1.0  # localized outlier patch
        fg = torch.ones((1, 64, 64))
        l_l1 = robust_pixel_loss(pred, tgt, fg, kind="l1")
        l_sp = robust_pixel_loss(pred, tgt, fg, kind="spotless", warmup_done=True)
        self.assertLess(float(l_sp), float(l_l1))

    def test_outward_quats_and_scale_bounds(self):
        from bbsplat_gsplat.model import enforce_card_scale_bounds, init_outward_quats
        pts = np.array([[1.0, 0.5, 0.0], [-1.0, 0.5, 0.0], [0.0, 0.5, 1.0], [0.0, 0.5, -1.0]], dtype=np.float32)
        q = init_outward_quats(pts)
        self.assertEqual(q.shape, (4, 4))
        self.assertTrue(np.allclose(np.linalg.norm(q, axis=1), 1.0, atol=1e-5))
        ls = torch.log(torch.tensor([[0.5, 0.001, 1e-4], [0.02, 0.25, 1e-4]], dtype=torch.float32))
        enforce_card_scale_bounds(ls, min_scale=0.004, max_scale=0.14, max_aniso=6.0)
        sc = torch.exp(ls[:, :2])
        self.assertLessEqual(float(sc.max()), 0.1401)
        self.assertGreaterEqual(float(sc.min()), 0.0039)
        ratio = torch.maximum(sc[:, 0], sc[:, 1]) / torch.minimum(sc[:, 0], sc[:, 1])
        self.assertLessEqual(float(ratio.max()), 6.01)

    def test_motion_shimmer_metrics(self):
        from bbsplat_gsplat.eval_bbsplat import compute_motion_shimmer_metrics
        H, W = 32, 32
        a = np.ones((H, W), dtype=np.float32)
        # Smooth linear ramp should have ~0 second-order acceleration
        smooth_seq = [(np.full((H, W, 3), t / 20.0, dtype=np.float32), a) for t in range(10)]
        # Alternating pop sequence should have high second-order acceleration & spike pct
        pop_seq = [(np.full((H, W, 3), 0.2 if t % 2 == 0 else 0.8, dtype=np.float32), a) for t in range(10)]
        s_clean = compute_motion_shimmer_metrics(smooth_seq, smooth_seq)
        s_pop = compute_motion_shimmer_metrics(pop_seq, pop_seq)
        self.assertLess(s_clean["orbit_sort_pop_accel_mean"], 1e-4)
        self.assertGreater(s_pop["orbit_sort_pop_accel_mean"], 0.5)
        self.assertGreater(s_pop["orbit_pop_spike_pct"], 90.0)


if __name__ == "__main__":
    unittest.main()
