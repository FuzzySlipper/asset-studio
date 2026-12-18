#!/usr/bin/env python3
"""Unit tests for the license-unlocked SOTA splat trial harness (#11892)."""
import math
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation as Rot

SUITE = Path(__file__).resolve().parents[1]
for p in (SUITE / 'sota', SUITE / 'bench', SUITE / 'painted', SUITE / 'gsplat'):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import mesh2gs as M2G  # noqa: E402
import ply_io as PIO  # noqa: E402


def _write_test_3dgs_ply(path, means, log_scales, quats_wxyz, op_logit, rgb):
    n = len(means)
    fdc = (rgb - 0.5) / PIO.C0
    props = ['x', 'y', 'z', 'nx', 'ny', 'nz', 'f_dc_0', 'f_dc_1', 'f_dc_2',
             'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3']
    header = (
        'ply\nformat binary_little_endian 1.0\n'
        f'element vertex {n}\n'
        + ''.join(f'property float {p}\n' for p in props)
        + 'end_header\n'
    ).encode('ascii')
    mat = np.concatenate([
        means.astype(np.float32),
        np.zeros((n, 3), np.float32),
        fdc.astype(np.float32),
        op_logit.reshape(-1, 1).astype(np.float32),
        log_scales.astype(np.float32),
        quats_wxyz.astype(np.float32),
    ], axis=1)
    Path(path).write_bytes(header + mat.tobytes())


class SotaHarnessTests(unittest.TestCase):
    def test_ply_roundtrip_and_sim3_transform(self):
        rng = np.random.default_rng(7)
        n = 64
        means = rng.normal(0, 0.3, (n, 3)).astype(np.float32)
        scales = rng.uniform(-6.0, -3.0, (n, 3)).astype(np.float32)
        q_xyzw = Rot.random(n, random_state=7).as_quat()
        quats = q_xyzw[:, [3, 0, 1, 2]].astype(np.float32)
        op = rng.uniform(-1.0, 3.0, (n,)).astype(np.float32)
        rgb = rng.uniform(0.05, 0.95, (n, 3)).astype(np.float32)

        with tempfile.TemporaryDirectory() as td:
            ply_p = Path(td) / 'test.ply'
            _write_test_3dgs_ply(ply_p, means, scales, quats, op, rgb)
            sp = PIO.read_3dgs_ply(ply_p)

        np.testing.assert_allclose(sp['means'], means, atol=1e-5)
        np.testing.assert_allclose(sp['scales'], scales, atol=1e-5)
        np.testing.assert_allclose(sp['opacities'], op, atol=1e-5)
        np.testing.assert_allclose(sp['rgb'], rgb, atol=1e-4)

        R = Rot.from_euler('xyz', [35.0, -70.0, 15.0], degrees=True).as_matrix()
        sp_t = PIO.transform_splat(sp, R, scale=2.0, translation=[0.5, -0.2, 0.1])
        expected_means = 2.0 * (means @ R.T) + np.array([0.5, -0.2, 0.1])
        np.testing.assert_allclose(sp_t['means'], expected_means, atol=1e-4)
        np.testing.assert_allclose(sp_t['scales'], scales + math.log(2.0), atol=1e-5)

        # Improper reflection (det = -1) must be rejected
        with self.assertRaises(ValueError):
            PIO.transform_splat(sp, np.diag([-1.0, 1.0, 1.0]))

    def test_umeyama_camera_alignment_exact(self):
        rng = np.random.default_rng(11)
        gt_c2w = []
        for k in range(12):
            ang = 2.0 * math.pi * k / 12.0
            pos = np.array([2.5 * math.sin(ang), 0.2 * math.sin(2 * ang), 2.5 * math.cos(ang)])
            fwd = -pos / np.linalg.norm(pos)
            right = np.cross(fwd, [0.0, 1.0, 0.0])
            right /= np.linalg.norm(right)
            down = np.cross(fwd, right)
            M = np.eye(4)
            M[:3, 0], M[:3, 1], M[:3, 2], M[:3, 3] = right, down, fwd, pos
            gt_c2w.append(M)
        gt_c2w = np.array(gt_c2w)

        R_true = Rot.from_euler('yxz', [48.0, -19.0, 12.0], degrees=True).as_matrix()
        s_true = 0.42
        t_true = np.array([0.7, -0.35, 1.1])
        pred_c2w = np.zeros_like(gt_c2w)
        for i in range(len(gt_c2w)):
            pred_c2w[i] = np.eye(4)
            # Invert gt = s * R * pred + t -> pred = (R^T (gt - t)) / s
            pred_c2w[i, :3, :3] = R_true.T @ gt_c2w[i, :3, :3]
            pred_c2w[i, :3, 3] = (R_true.T @ (gt_c2w[i, :3, 3] - t_true)) / s_true

        pts_gt = rng.normal(0, 0.25, (200, 3)).astype(np.float32)
        pts_pred = ((pts_gt - t_true) @ R_true) / s_true
        sp_pred = {
            'means': pts_pred.astype(np.float32),
            'scales': np.full((200, 3), -4.0, np.float32),
            'quats': np.tile([1.0, 0.0, 0.0, 0.0], (200, 1)).astype(np.float32),
            'opacities': np.full((200,), 2.0, np.float32),
            'rgb': np.full((200, 3), 0.5, np.float32),
        }
        aligned, info = PIO.align_by_camera_centers(sp_pred, pred_c2w, gt_c2w)
        self.assertLess(info['cam_center_err'], 1e-4)
        np.testing.assert_allclose(aligned['means'], pts_gt, atol=1e-4)

    def test_prune_to_budget_prioritizes_head(self):
        rng = np.random.default_rng(5)
        n = 1000
        means = np.zeros((n, 3), np.float32)
        means[:100, 1] = 0.45  # head region
        means[100:, 1] = rng.uniform(-0.5, 0.2, 900)
        sp = {
            'means': means,
            'scales': np.full((n, 3), -4.5, np.float32),
            'quats': np.tile([1.0, 0.0, 0.0, 0.0], (n, 1)).astype(np.float32),
            'opacities': np.full((n,), 2.0, np.float32),
            'rgb': np.full((n, 3), 0.5, np.float32),
        }
        pruned = PIO.prune_to_budget(sp, 300, face_boost=2.5, head_frac=0.18)
        self.assertEqual(len(pruned['means']), 300)
        # All 100 head Gaussians should survive when boosted 2.5x over equal-area body Gaussians
        self.assertEqual(int((pruned['means'][:, 1] > 0.4).sum()), 100)

    def test_orthonormal_tangent_quats_align_normal_to_local_z(self):
        v0 = np.array([[0.0, 0.0, 0.0], [1.0, 0.0, 0.0]], dtype=np.float64)
        v1 = np.array([[1.0, 0.0, 0.0], [1.0, 1.0, 0.0]], dtype=np.float64)
        v2 = np.array([[0.0, 1.0, 0.0], [1.0, 0.0, 1.0]], dtype=np.float64)
        nrm = np.array([[0.0, 0.0, 1.0], [-1.0, 0.0, 0.0]], dtype=np.float64)
        q_wxyz = M2G._orthonormal_tangent_quats(v0, v1, v2, nrm)
        R = Rot.from_quat(q_wxyz[:, [1, 2, 3, 0]]).as_matrix()
        # Local +Z column (R[:, :, 2]) must equal the surface normal
        np.testing.assert_allclose(R[:, :, 2], nrm, atol=1e-6)
        # Every matrix must be proper orthonormal (det = +1)
        for i in range(len(R)):
            self.assertAlmostEqual(float(np.linalg.det(R[i])), 1.0, places=5)

    def test_scripts_parse_cleanly(self):
        for rel in (
            'sota/ply_io.py', 'sota/mesh2gs.py', 'sota/difix_distill.py',
            'sota/triposplat_eval.py', 'sota/worldmirror_eval.py', 'sota/tripo_difix_hybrid.py',
        ):
            r = subprocess.run([sys.executable, '-m', 'py_compile', str(SUITE / rel)], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, f'{rel} syntax error: {r.stderr}')
        r = subprocess.run(['bash', '-n', str(SUITE / 'hosts/colab/run_sota.sh')], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, f'run_sota.sh bash -n error: {r.stderr}')

    def test_hybrid_portrait_matting_and_head_split(self):
        from PIL import Image
        import tripo_difix_hybrid as TDH

        # Synthetic portrait: dark blue backdrop with bright centered character silhouette
        arr = np.full((300, 200, 3), [30, 40, 50], dtype=np.uint8)
        arr[40:260, 75:125] = [210, 140, 110]
        arr[40:90, 82:118] = [235, 195, 165]
        with tempfile.TemporaryDirectory() as td:
            pdir = Path(td) / 'portraits'
            pdir.mkdir()
            Image.fromarray(arr, 'RGB').save(pdir / 'front.png')
            refs = TDH.prepare_portrait_refs(pdir, Path(td) / 'out', size=128)
            self.assertIn('body_front', refs)
            self.assertIn('head_front', refs)
            # Corners of matted square body ref must be neutral studio grey [122,122,122]
            b_arr = np.asarray(Image.open(refs['body_front']))
            self.assertEqual(b_arr.shape, (128, 128, 3))
            np.testing.assert_allclose(b_arr[0, 0], [122, 122, 122], atol=2)

            # Face-boosted head split guarantees >= min_head_splats while respecting budget
            rng = np.random.default_rng(3)
            n = 2000
            means = np.column_stack([rng.uniform(-0.2, 0.2, n), rng.uniform(-0.5, 0.5, n), rng.uniform(-0.15, 0.15, n)]).astype(np.float32)
            npz_p = Path(td) / 'init.npz'
            PIO.save_splat_npz({
                'means': means,
                'scales': np.full((n, 3), -4.5, np.float32),
                'quats': np.tile([1.0, 0.0, 0.0, 0.0], (n, 1)).astype(np.float32),
                'opacities': np.full((n,), 2.0, np.float32),
                'rgb': np.full((n, 3), 0.6, np.float32),
            }, npz_p)
            sp_out, meta = TDH.prepare_face_boosted_splat(npz_p, budget=2500, min_head_splats=600)
            self.assertLessEqual(len(sp_out['means']), 2500)
            self.assertGreaterEqual(meta['head_splats'], 600)

    def test_triposplat_deterministic_rotation_maps_up_and_front(self):
        import triposplat_eval as TE
        R = TE.TRIPOSPLAT_TO_BAKE_R
        self.assertAlmostEqual(float(np.linalg.det(R)), 1.0, places=6)
        # TripoSplat default .ply has UP along -Y and FRONT along +X -> bake +Y up, +Z front
        np.testing.assert_allclose(R @ np.array([0.0, -1.0, 0.0]), np.array([0.0, 1.0, 0.0]), atol=1e-6)
        np.testing.assert_allclose(R @ np.array([1.0, 0.0, 0.0]), np.array([0.0, 0.0, 1.0]), atol=1e-6)


if __name__ == '__main__':
    unittest.main()
