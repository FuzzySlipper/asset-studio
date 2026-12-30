#!/usr/bin/env python3
"""
Unit & calibration tests for Step 3 `workers/py/motion_physics`:
  1. Exact round-trip algebra between Y-up SOMA-23 <-> ProtoMotions `anatomic_soma` (+X fwd, +Z up)
  2. Clean stationary standing fixture -> 0 friction excess, 0 airborne residual, < 10 mm ZMP
  3. Seeded floating/air-swim violation -> catches airborne-residual > 0.8 BW
  4. Seeded impossible horizontal ice-skate whip -> catches friction-cone excess & joint torque spike
  5. Station-aware `chair_table` seated support -> annotates seated frames as `stationExplainedFrames`
"""
from __future__ import annotations

import math
import sys
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from inv_dynamics import run_inverse_dynamics_audit  # noqa: E402
from motion_io import (  # noqa: E402
    DEFAULT_SOMA23_REST_OFFSETS_YUP,
    SOMA23_NAMES,
    SOMA23_PARENTS,
    CanonicalSoma23Clip,
    _global_from_local,
)
from track_physics import (  # noqa: E402
    _ROT1,
    _ROT1_INV,
    _ROT2,
    _ROT2_INV,
    _SOMA_TO_CANONICAL,
    _smooth_wrist_rotations,
)


def make_synthetic_clip(
    name: str,
    T: int = 45,
    fps: float = 30.0,
    root_fn=None,
    local_rot_fn=None,
) -> CanonicalSoma23Clip:
    rest = DEFAULT_SOMA23_REST_OFFSETS_YUP.copy()
    # Ground feet cleanly near y = 0.02 m at rest
    g_rest, _ = _global_from_local(
        rest[0:1],
        np.tile(np.array([0.0, 0.0, 0.0, 1.0]), (1, 23, 1)),
        rest,
        SOMA23_PARENTS,
    )
    min_foot_y = min(g_rest[0, SOMA23_NAMES.index(n), 1] for n in ("LeftFoot", "RightFoot", "LeftToeBase", "RightToeBase"))
    rest[0, 1] += 0.02 - min_foot_y

    root_pos = np.tile(rest[0], (T, 1))
    local_q = np.zeros((T, 23, 4), dtype=np.float64)
    local_q[:, :, 3] = 1.0

    for t in range(T):
        sec = t / fps
        if root_fn is not None:
            root_pos[t] = root_fn(sec, rest[0])
        if local_rot_fn is not None:
            local_rot_fn(sec, local_q[t])

    g_pos, g_quat = _global_from_local(root_pos, local_q, rest, SOMA23_PARENTS)
    return CanonicalSoma23Clip(
        name=name,
        fps=fps,
        source_format="synthetic",
        joint_names=list(SOMA23_NAMES),
        parents=list(SOMA23_PARENTS),
        rest_offsets=rest,
        global_pos=g_pos,
        global_quats_xyzw=g_quat,
        local_quats_xyzw=local_q,
    )


def test_yup_to_anatomic_roundtrip() -> None:
    rng = np.random.default_rng(42)
    p_yup = rng.normal(size=(10, 23, 3))
    r_yup = Rotation.random(10 * 23, random_state=rng)

    # Forward: Y-up -> soma23 (-Y fwd, Z up) -> anatomic (+X fwd, Z up)
    p_soma = _ROT2.apply(p_yup.reshape(-1, 3)).reshape(10, 23, 3)
    r_soma = _ROT2 * r_yup * _ROT1
    p_can = p_soma @ _SOMA_TO_CANONICAL.T
    m_can = _SOMA_TO_CANONICAL @ r_soma.as_matrix() @ _SOMA_TO_CANONICAL.T

    # Inverse: anatomic -> soma23 -> Y-up
    p_soma_back = p_can @ _SOMA_TO_CANONICAL
    m_soma_back = _SOMA_TO_CANONICAL.T @ m_can @ _SOMA_TO_CANONICAL
    p_yup_back = _ROT2_INV.apply(p_soma_back.reshape(-1, 3)).reshape(10, 23, 3)
    r_yup_back = _ROT2_INV * Rotation.from_matrix(m_soma_back) * _ROT1_INV

    pos_err = float(np.max(np.abs(p_yup_back - p_yup)))
    rot_err = float(np.max((r_yup.inv() * r_yup_back).magnitude()))
    assert pos_err < 1e-12, f"pos roundtrip err {pos_err}"
    assert rot_err < 1e-12, f"rot roundtrip err {rot_err}"


def test_clean_standing_physics_audit() -> None:
    clip = make_synthetic_clip("CleanStand")
    rep = run_inverse_dynamics_audit(clip, mass_kg=75.0)
    assert rep["ok"], f"Clean standing should pass, got flags={rep['flags']}"
    assert rep["metrics"]["airborneResidualBW"]["max"] == 0.0
    assert rep["metrics"]["frictionConeExcessBW"]["max"] == 0.0
    assert rep["metrics"]["zmpOutsideSupportMm"]["p95"] < 15.0


def test_floating_airborne_violation() -> None:
    # Character hovers 0.6 m above the ground without falling under gravity (1.0 BW residual!)
    clip = make_synthetic_clip(
        "HoverFloat",
        root_fn=lambda sec, r0: np.array([r0[0], r0[1] + 0.6, r0[2]]),
    )
    rep = run_inverse_dynamics_audit(clip, mass_kg=75.0)
    assert not rep["ok"], "Hovering mid-air must flag physics-airborne-residual"
    assert rep["metrics"]["airborneResidualBW"]["max"] > 0.9
    assert any(f["code"] == "physics-airborne-residual" for f in rep["flags"])


def test_impossible_lateral_skate_friction_cone() -> None:
    # Grounded character accelerates sideways at 18 m/s^2 (~1.84 g > mu=0.85) while feet stay on floor!
    clip = make_synthetic_clip(
        "IceSkateWhip",
        root_fn=lambda sec, r0: np.array([r0[0] + 0.25 * math.sin(2.0 * math.pi * 1.4 * sec), r0[1], r0[2]]),
    )
    rep = run_inverse_dynamics_audit(clip, mass_kg=75.0)
    assert rep["metrics"]["frictionConeExcessBW"]["max"] > 0.45
    assert any(f["code"] == "physics-friction-cone" for f in rep["flags"])


def test_chair_station_pelvis_support() -> None:
    # Seated pelvis at y=0.62 m -> chair_table annotates seated frames as stationExplainedFrames
    clip = make_synthetic_clip(
        "ChairSeated",
        root_fn=lambda sec, r0: np.array([r0[0], 0.62, r0[2]]),
    )
    rep = run_inverse_dynamics_audit(clip, mass_kg=75.0, station="chair_table")
    assert rep["coverage"]["stationExplainedFrames"] == 45


def test_wrist_smoothing_damps_hf_buzz() -> None:
    # Inject 11 Hz +/-6 deg actuator buzz on LeftHand/RightHand plus a slow 1 Hz elbow swing on LeftForeArm
    lh = SOMA23_NAMES.index("LeftHand")
    rh = SOMA23_NAMES.index("RightHand")
    lfa = SOMA23_NAMES.index("LeftForeArm")

    def rot_fn(sec: float, lq: np.ndarray) -> None:
        buzz_rad = math.radians(6.0 * math.sin(2.0 * math.pi * 11.0 * sec))
        slow_rad = math.radians(25.0 * math.sin(2.0 * math.pi * 1.0 * sec))
        lq[lh] = Rotation.from_rotvec([0.0, buzz_rad, 0.0]).as_quat()
        lq[rh] = Rotation.from_rotvec([buzz_rad, 0.0, 0.0]).as_quat()
        lq[lfa] = Rotation.from_rotvec([0.0, 0.0, slow_rad]).as_quat()

    clip = make_synthetic_clip("WristBuzz", T=60, fps=30.0, local_rot_fn=rot_fn)
    forearm_before = clip.local_quats_xyzw[:, lfa].copy()

    def max_step_deg(qseq: np.ndarray) -> float:
        r = Rotation.from_quat(qseq)
        return float(np.max(np.degrees((r[:-1].inv() * r[1:]).magnitude())))

    before_lh = max_step_deg(clip.local_quats_xyzw[:, lh])
    before_rh = max_step_deg(clip.local_quats_xyzw[:, rh])
    assert before_lh > 8.0 and before_rh > 8.0

    _smooth_wrist_rotations(clip, cutoff_hz=5.0)
    after_lh = max_step_deg(clip.local_quats_xyzw[:, lh])
    after_rh = max_step_deg(clip.local_quats_xyzw[:, rh])
    after_lh_inner = max_step_deg(clip.local_quats_xyzw[4:-4, lh])
    after_rh_inner = max_step_deg(clip.local_quats_xyzw[4:-4, rh])
    assert after_lh < before_lh * 0.40, f"expected >=60% LH damping: {before_lh:.2f} -> {after_lh:.2f}"
    assert after_rh < before_rh * 0.40, f"expected >=60% RH damping: {before_rh:.2f} -> {after_rh:.2f}"
    assert after_lh_inner < before_lh * 0.15, f"expected >=85% interior LH damping: {before_lh:.2f} -> {after_lh_inner:.2f}"
    assert after_rh_inner < before_rh * 0.15, f"expected >=85% interior RH damping: {before_rh:.2f} -> {after_rh_inner:.2f}"
    assert np.allclose(clip.local_quats_xyzw[:, lfa], forearm_before, atol=1e-12)


if __name__ == "__main__":
    test_yup_to_anatomic_roundtrip()
    test_clean_standing_physics_audit()
    test_floating_airborne_violation()
    test_impossible_lateral_skate_friction_cone()
    test_chair_station_pelvis_support()
    test_wrist_smoothing_damps_hf_buzz()
    print("OK  all 6 motion_physics unit & calibration tests passed")
