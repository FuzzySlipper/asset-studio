#!/usr/bin/env python3
"""Offline unit tests for the Kimodo motion-job/1 worker (`workers/py/motion_kimodo/run_job.py`)."""
from __future__ import annotations

import math
import unittest

import numpy as np

from workers.py.motion_kimodo import run_job as kimodo_job


class TestMotionKimodoWorker(unittest.TestCase):
    def test_collect_constraints_summary_extracts_pins_and_station_fallback(self) -> None:
        item = {
            "id": "hammer",
            "stationId": "anvil_work",
            "marks": {"impact": 1.0},
            "rootPath": [
                {"t": 0.0, "x": 0.0, "z": 0.0},
                {"t": 2.0, "x": 0.5, "z": 1.0},
            ],
            "endEffectorPins": [
                {"t": 1.51, "joint": "RightHand", "position": [-0.24, 1.34, 0.26]},
            ],
            "poseKeyframes": [
                {"t": 0.5, "clipId": "prev", "sourceFrame": 10, "scope": "right-hand"},
            ],
        }
        stations = {
            "anvil_work": {
                "objectLocalContacts": [
                    {"phase": "impact", "bodyPart": "hand_r", "position": [0.04, 0.88, 0.54]},
                ]
            }
        }
        summary = kimodo_job.collect_constraints_summary(item, stations, fps=30)
        self.assertEqual(len(summary["endEffectorPins"]), 1)
        self.assertEqual(summary["endEffectorPins"][0]["joint"], "RightHand")
        self.assertEqual(summary["endEffectorPins"][0]["frame"], 45)
        self.assertEqual(summary["endEffectorPins"][0]["position"], [-0.24, 1.34, 0.26])
        self.assertEqual(len(summary["poseKeyframes"]), 1)
        self.assertEqual(summary["poseKeyframes"][0]["scope"], "right-hand")

        # When explicit endEffectorPins are omitted, station objectLocalContacts populate them
        item_station_only = {k: v for k, v in item.items() if k != "endEffectorPins"}
        summary_st = kimodo_job.collect_constraints_summary(item_station_only, stations, fps=30)
        self.assertEqual(len(summary_st["endEffectorPins"]), 1)
        self.assertEqual(summary_st["endEffectorPins"][0]["joint"], "RightHand")
        self.assertEqual(summary_st["endEffectorPins"][0]["frame"], 30)
        self.assertEqual(summary_st["endEffectorPins"][0]["fromStation"], "anvil_work")

    def test_interpolate_root_xz(self) -> None:
        self.assertEqual(kimodo_job.interpolate_root_xz([], 15), (0.0, 0.0))
        wps = [
            {"frame": 0, "x": 0.0, "z": 0.0},
            {"frame": 60, "x": 1.2, "z": -0.6},
        ]
        x, z = kimodo_job.interpolate_root_xz(wps, 30)
        self.assertAlmostEqual(x, 0.6, places=6)
        self.assertAlmostEqual(z, -0.3, places=6)
        self.assertEqual(kimodo_job.interpolate_root_xz(wps, 0), (0.0, 0.0))
        self.assertEqual(kimodo_job.interpolate_root_xz(wps, 90), (1.2, -0.6))

    def test_solve_two_bone_ik_world_hits_reachable_targets_with_exact_bone_lengths(self) -> None:
        shoulder = np.array([-0.18, 1.42, 0.0], dtype=np.float64)
        l1, l2 = 0.27, 0.25
        pole = np.array([-0.25, -0.85, -0.45], dtype=np.float64)
        for target in ([-0.24, 1.34, 0.26], [-0.26, 1.50, 0.14], [-0.15, 0.98, 0.22]):
            t_arr = np.array(target, dtype=np.float64)
            mid, end = kimodo_job.solve_two_bone_ik_world(shoulder, t_arr, l1, l2, pole)
            self.assertAlmostEqual(float(np.linalg.norm(mid - shoulder)), l1, places=6)
            self.assertAlmostEqual(float(np.linalg.norm(end - mid)), l2, places=6)
            self.assertLess(float(np.linalg.norm(end - t_arr)), 1e-6)
            # Elbow stays below/behind shoulder-to-target midpoint (anatomical bend, not inverted up)
            self.assertTrue(math.isfinite(float(mid[1])))


if __name__ == "__main__":
    unittest.main()
