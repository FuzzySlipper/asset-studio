#!/usr/bin/env python3
"""Offline unit tests for the GVHMR video-to-motion capture kernel (`motion_vid2mot`)."""
from __future__ import annotations

import json
import math
import tempfile
import unittest
from pathlib import Path

import numpy as np

from workers.py.motion_vid2mot import run_job as vid2mot


class TestMotionVid2Mot(unittest.TestCase):
    def test_rodrigues_quat_rotmat_roundtrip(self) -> None:
        rng = np.random.default_rng(42)
        axes = rng.normal(size=(32, 3))
        axes /= np.linalg.norm(axes, axis=-1, keepdims=True)
        angles = rng.uniform(0.0, math.pi * 0.98, size=(32, 1))
        aa = np.vstack([np.zeros((1, 3)), np.array([[1e-8, 0.0, 0.0]]), axes * angles])

        q = vid2mot.rodrigues_to_quat(aa)
        norms = np.linalg.norm(q, axis=-1)
        np.testing.assert_allclose(norms, 1.0, atol=1e-7)

        rm = vid2mot.quat_to_rotmat(q)
        # Orthonormality + det = +1
        ident = np.broadcast_to(np.eye(3), rm.shape)
        np.testing.assert_allclose(np.matmul(rm, np.swapaxes(rm, -1, -2)), ident, atol=1e-6)
        np.testing.assert_allclose(np.linalg.det(rm), 1.0, atol=1e-6)

        # Check explicit +90 deg rotation around +Y maps +Z -> +X
        q90 = vid2mot.rodrigues_to_quat(np.array([[0.0, math.pi / 2, 0.0]]))
        r90 = vid2mot.quat_to_rotmat(q90)[0]
        np.testing.assert_allclose(r90 @ np.array([0.0, 0.0, 1.0]), np.array([1.0, 0.0, 0.0]), atol=1e-6)

    def test_ensure_quat_continuity_eliminates_sign_flips(self) -> None:
        T = 20
        angles = np.linspace(0.0, 1.2, T)
        q = vid2mot.rodrigues_to_quat(np.stack([np.zeros(T), angles, np.zeros(T)], axis=-1))
        flipped = q.copy()
        flipped[1::2] *= -1.0
        fixed = vid2mot.ensure_quat_continuity(flipped)
        dots = np.sum(fixed[:-1] * fixed[1:], axis=-1)
        self.assertTrue(np.all(dots > 0.99), f"expected smooth positive dots, got min={dots.min()}")

    def test_lowpass_suppresses_hf_jitter_preserves_strike(self) -> None:
        fps = 30.0
        t = np.arange(90) / fps
        signal = np.sin(2.0 * math.pi * 1.5 * t)  # 1.5 Hz forging strike
        jitter = 0.25 * np.sin(2.0 * math.pi * 13.0 * t)  # 13 Hz monocular buzz
        noisy = (signal + jitter)[:, None]
        filtered = vid2mot.lowpass_filter_array(noisy, fps, cutoff_hz=6.0)[:, 0]
        # Interior frames should stay very close to clean 1.5 Hz strike
        err_before = float(np.sqrt(np.mean((noisy[10:-10, 0] - signal[10:-10]) ** 2)))
        err_after = float(np.sqrt(np.mean((filtered[10:-10] - signal[10:-10]) ** 2)))
        self.assertLess(err_after, err_before * 0.35)

    def test_smpl_to_soma_aligns_facing_grounds_floor_and_extracts_contacts(self) -> None:
        T = 45
        fps = 30.0
        t = np.arange(T) / fps

        # Subject starts rotated +125 deg around Y (facing away/sideways), displaced at (2.4, -0.35, -1.7)
        yaw0 = math.radians(125.0)
        global_orient = np.tile(np.array([0.0, yaw0, 0.0]), (T, 1))
        body_pose = np.zeros((T, 63), dtype=np.float64)

        # Swing right shoulder/elbow (joints 17 & 19 -> body_pose indices 16 & 18) in a rhythmic hammer arc
        swing = 0.7 * np.sin(2.0 * math.pi * (t / 1.5))
        body_pose[:, 16 * 3 + 0] = -0.5 + swing  # right_shoulder pitch
        body_pose[:, 18 * 3 + 0] = -0.8 - 0.3 * swing  # right_elbow bend

        # Lift right knee/hip briefly in middle third so right foot leaves the ground while left stays planted
        lift = np.exp(-0.5 * ((t - 0.75) / 0.14) ** 2)
        body_pose[:, 1 * 3 + 0] = -0.9 * lift  # right_hip (joint index 2 -> body_pose index 1)
        body_pose[:, 4 * 3 + 0] = 1.4 * lift   # right_knee (joint index 5 -> body_pose index 4)

        transl = np.tile(np.array([2.4, -0.35, -1.7]), (T, 1))
        transl[:, 1] += 0.02 * np.sin(2.0 * math.pi * (t / 1.5))

        soma, stats = vid2mot.smpl_params_to_soma_motion(
            global_orient,
            body_pose,
            transl,
            fps=fps,
            clip_name="Synthetic_Blacksmith",
            smooth_cutoff_hz=8.0,
            align_facing="+Z",
            ground_clearance_m=0.03,
        )

        self.assertEqual(soma["schema"], "soma-motion/1")
        self.assertEqual(soma["skeleton"], "smplx-22")
        self.assertEqual(len(soma["jointNames"]), 22)
        self.assertEqual(len(soma["frames"]), T)
        self.assertEqual(stats["travelMode"], "stationary")
        self.assertAlmostEqual(stats["appliedYawDeg"], -125.0, delta=3.0)

        # Verify FK on output soma frames: facing +Z, feet grounded near 0.03 m, stance centered at (0,0)
        out_root = np.array([fr["rootPos"] for fr in soma["frames"]], dtype=np.float64)
        out_quats = np.array([fr["localQuats"] for fr in soma["frames"]], dtype=np.float64)
        offsets = np.array(soma["restOffsets"], dtype=np.float64)
        wpos, _ = vid2mot.compute_fk(out_root, out_quats, offsets, vid2mot.SMPLX22_PARENTS)

        # Left shoulder should be +X, right shoulder -X (facing +Z!)
        sh_left_x = float(np.mean(wpos[:, 16, 0] - wpos[:, 17, 0]))
        self.assertGreater(sh_left_x, 0.25)
        sh_z_skew = abs(float(np.mean(wpos[:, 16, 2] - wpos[:, 17, 2])))
        self.assertLess(sh_z_skew, 0.03)

        # Grounded feet: lowest left_foot Y near 0.03 m
        left_min_y = float(np.percentile(wpos[:, 10, 1], 5))
        self.assertAlmostEqual(left_min_y, 0.03, delta=0.02)

        # Left foot stays planted (>0.85 contact ratio), right foot lifts in the middle (<0.80)
        self.assertGreater(stats["meanFootContactRatio"]["leftToe"], 0.85)
        self.assertLess(stats["meanFootContactRatio"]["rightToe"], 0.80)

    def test_cli_offline_npz_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            npz_path = root / "sample.smpl.npz"
            T = 30
            np.savez(
                str(npz_path),
                global_orient=np.zeros((T, 3), dtype=np.float64),
                body_pose=np.zeros((T, 63), dtype=np.float64),
                transl=np.tile(np.array([0.0, 0.9, 0.0]), (T, 1)),
            )
            man_path = root / "job.json"
            man_path.write_text(
                json.dumps(
                    {
                        "schema": "motion-capture-job/1",
                        "jobId": "test-job",
                        "clipName": "Offline_Idle",
                        "fps": 30,
                        "smoothCutoffHz": 6.0,
                    }
                ),
                encoding="utf-8",
            )
            out_dir = root / "out"
            rc = vid2mot.main(["--manifest", str(man_path), "--out-dir", str(out_dir), "--from-smpl-npz", str(npz_path)])
            self.assertEqual(rc, 0)
            res = json.loads((out_dir / "result.json").read_text(encoding="utf-8"))
            self.assertTrue(res["ok"])
            self.assertEqual(res["skeleton"], "smplx-22")
            soma_path = out_dir / res["somaJsonPath"]
            self.assertTrue(soma_path.is_file())
            soma = json.loads(soma_path.read_text(encoding="utf-8"))
            self.assertEqual(len(soma["frames"]), T)


if __name__ == "__main__":
    unittest.main()
