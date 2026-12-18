#!/usr/bin/env python3
"""Unit tests for Track A robust 3DGS / True 2DGS trainer and dynamic torch relighting proof (#11890)."""
import math
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation as Rot

try:
    import torch
    HAS_TORCH = True
except ImportError:
    torch = None
    HAS_TORCH = False

SUITE = Path(__file__).resolve().parents[1]
for p in (SUITE / 'gsplat', SUITE / 'bench', SUITE / 'painted', SUITE / 'sota'):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import relight_proof as RP  # noqa: E402
import train_robust_splat as TRS  # noqa: E402


class TrackATests(unittest.TestCase):
    def test_foreground_bbox_crops_tightly_with_padding(self):
        alpha = np.zeros((512, 512), dtype=np.uint8)
        alpha[120:360, 200:310] = 255
        y0, y1, x0, x1 = TRS.compute_foreground_bbox(alpha, pad=24)
        self.assertEqual((y0, y1, x0, x1), (96, 384, 176, 334))

        # Empty mask falls back to full frame
        empty = np.zeros((256, 256), dtype=np.uint8)
        self.assertEqual(TRS.compute_foreground_bbox(empty, pad=16), (0, 256, 0, 256))

    @unittest.skipUnless(HAS_TORCH, 'torch not installed locally')
    def test_scale_and_anisotropy_bounds_prevent_needles(self):
        # 3DGS: needle with s_max / s_mid = e^5 ≈ 148 must be capped to <= 6.0 while preserving thin disc axis
        ls = torch.tensor([[-8.0, -5.0, 0.0], [-12.0, -4.0, -3.5]], dtype=torch.float32)
        TRS.enforce_scale_and_anisotropy_bounds(ls, min_log_scale=-8.5, max_log_scale=-1.0, max_aniso=6.0, mode='3dgs')
        self.assertGreaterEqual(float(ls.min()), -8.5 - 1e-6)
        self.assertLessEqual(float(ls.max()), -1.0 + 1e-6)
        s_sorted = torch.sort(torch.exp(ls), dim=1).values
        ratios = s_sorted[:, 2] / s_sorted[:, 1]
        self.assertLessEqual(float(ratios.max()), 6.0 + 1e-4)

        # 2DGS: tangent axes (s0, s1) ratio capped <= 6.0
        ls2 = torch.tensor([[-7.0, -2.0, -8.5]], dtype=torch.float32)
        TRS.enforce_scale_and_anisotropy_bounds(ls2, min_log_scale=-8.5, max_log_scale=-1.0, max_aniso=6.0, mode='2dgs')
        self.assertLessEqual(float(torch.exp(ls2[0, 1] - ls2[0, 0])), 6.0 + 1e-4)

    @unittest.skipUnless(HAS_TORCH, 'torch not installed locally')
    def test_bilateral_grid_anchors_view0_to_exact_identity(self):
        bila = TRS.PerViewBilateralGrid(n_views=4, grid_size=4, anchor_view=0)
        img = torch.rand(3, 64, 64)
        # Uniform shift across all views must cancel to exact identity (zero global exposure drift)
        with torch.no_grad():
            bila.delta.fill_(0.4)
        torch.testing.assert_close(bila.apply(img, 0), img)
        torch.testing.assert_close(bila.apply(img, 1), img)
        # Opposite per-view shifts adjust individual non-anchor views while keeping anchor=0 and mean=0
        with torch.no_grad():
            bila.delta.zero_()
            bila.delta[1] = 0.6
            bila.delta[2] = -0.6
        torch.testing.assert_close(bila.apply(img, 0), img)
        shifted = bila.apply(img, 1)
        self.assertGreater(float((shifted - img).abs().mean()), 0.01)
        self.assertLess(float(bila._effective_delta().mean().abs()), 1e-6)
        self.assertGreater(float(bila.regularization()), 0.0)

    @unittest.skipUnless(HAS_TORCH, 'torch not installed locally')
    def test_spotless_loss_downweights_large_outliers(self):
        tgt = torch.full((3, 64, 64), 0.5)
        pred_clean = torch.full((3, 64, 64), 0.52)
        pred_outlier = pred_clean.clone()
        # Inject 5% severe 0.5-amplitude localized generative cloth mismatch
        pred_outlier[:, :14, :14] = 1.0
        fg = torch.ones((1, 64, 64))

        l1_jump = float(TRS.robust_pixel_loss(pred_outlier, tgt, fg, kind='l1') -
                        TRS.robust_pixel_loss(pred_clean, tgt, fg, kind='l1'))
        sp_jump = float(TRS.robust_pixel_loss(pred_outlier, tgt, fg, kind='spotless', warmup_done=True) -
                        TRS.robust_pixel_loss(pred_clean, tgt, fg, kind='spotless', warmup_done=True))
        # SpotLess IRLS downweighting must dampen the outlier jump dramatically relative to raw L1
        self.assertLess(sp_jump, 0.35 * l1_jump)

    def test_relight_shading_and_analytic_normals_precedence(self):
        means = np.array([[0.0, 0.0, 0.1], [0.0, 0.0, -0.1]], dtype=np.float32)
        normals = np.array([[0.0, 0.0, 1.0], [0.0, 0.0, -1.0]], dtype=np.float32)
        albedo = np.array([[0.7, 0.7, 0.7], [0.7, 0.7, 0.7]], dtype=np.float32)
        lit = RP.shade_with_torch(means, normals, albedo, np.array([0.0, 0.0, 1.0], np.float32), np.array([0.0, 0.0, 2.0], np.float32))
        self.assertGreater(float(lit[0].mean()), float(lit[1].mean()) * 1.5)

        with tempfile.TemporaryDirectory() as td:
            npz_p = Path(td) / 's.npz'
            np.savez_compressed(
                npz_p, means=means, scales=np.full((2, 3), -4.0, np.float32),
                quats=np.tile([1.0, 0.0, 0.0, 0.0], (2, 1)).astype(np.float32),
                opacities=np.full((2,), 2.0, np.float32), rgb=albedo, normals=normals,
            )
            sp = {'means': means, 'scales': np.full((2, 3), -4.0, np.float32),
                  'quats': np.tile([1.0, 0.0, 0.0, 0.0], (2, 1)).astype(np.float32),
                  'opacities': np.full((2,), 2.0, np.float32), 'rgb': albedo}
            n_out, src = RP.extract_splat_normals(npz_p, sp)
            self.assertEqual(src, 'analytic_2dgs')
            np.testing.assert_allclose(n_out, normals, atol=1e-5)

    @unittest.skipUnless(HAS_TORCH, 'torch not installed locally')
    def test_quat_to_normal_z_torch(self):
        q_xyzw = Rot.from_euler('x', 90.0, degrees=True).as_quat()
        q_wxyz = torch.tensor([[q_xyzw[3], q_xyzw[0], q_xyzw[1], q_xyzw[2]]], dtype=torch.float32)
        n = TRS._quat_wxyz_to_normal_z(q_wxyz)[0].numpy()
        np.testing.assert_allclose(n, [0.0, -1.0, 0.0], atol=1e-5)

    def test_track_a_scripts_parse_cleanly(self):
        for rel in ('gsplat/train_robust_splat.py', 'bench/relight_proof.py'):
            r = subprocess.run([sys.executable, '-m', 'py_compile', str(SUITE / rel)], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, f'{rel} syntax error: {r.stderr}')
        sh_p = SUITE / 'hosts/colab/run_track_a.sh'
        if sh_p.exists():
            r = subprocess.run(['bash', '-n', str(sh_p)], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, f'run_track_a.sh bash -n error: {r.stderr}')


if __name__ == '__main__':
    unittest.main()
