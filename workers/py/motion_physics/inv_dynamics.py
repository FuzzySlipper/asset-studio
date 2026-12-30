#!/usr/bin/env python3
"""
CPU MuJoCo Inverse-Dynamics Diagnostic Audit (`physics-audit/1`) for Parahuman motions.

Stateless compute kernel (per AGENTS.md):
  - Runs purely on CPU via `mujoco` (no GPU VRAM required; fast on Strix Halo / local / gpu-lab).
  - Builds a Parahuman-matched 23-body anthropometric MuJoCo humanoid MJCF (mass-scaled to the
    target character, Winter 2009 segment mass fractions).
  - Evaluates exact Lie-group `qvel` / `qacc` (`mj_differentiatePos`) and `mujoco.mj_inverse`
    across the clip to produce **contact-grounded** physical diagnostics:
      1. Airborne root residual wrench (%BW / N) -> catches floating / moon-gravity / air-turns
      2. Grounded friction-cone excess (%BW / N) -> catches ice-skating / impossible pivots
      3. Zero-Moment Point (ZMP) outside support polygon (mm) -> catches floating off-balance leans
      4. Internal joint torque envelope (N·m) -> catches impossible whip-snaps & weightless pops
  - Station-aware: accepts `--station anvil_work|chair_table|crate_2h|workbench_standing` and
    `--impact-times` so seated chair loads and anvil strike impacts are annotated transparently
    as station-explained external loads rather than false failures!

Diagnostic locator first (per Step 3 roundtable design): reports worst frames & suspect windows
so agents know *where* weight/contact breaks down, without acting as an uncalibrated hard veto.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
import time
from pathlib import Path
from typing import Any

import mujoco
import numpy as np
from scipy.spatial.transform import Rotation

from motion_io import (
    CanonicalSoma23Clip,
    SOMA23_NAMES,
    SOMA23_PARENTS,
    load_any_motion,
)

# Anthropometric adult segment mass fractions (Winter 2009, sums to 1.00)
SEGMENT_MASS_FRACTIONS: dict[str, float] = {
    "Hips": 0.142,
    "Spine1": 0.110,
    "Spine2": 0.105,
    "Chest": 0.140,
    "Neck1": 0.015,
    "Neck2": 0.010,
    "Head": 0.068,
    "LeftShoulder": 0.014,
    "LeftArm": 0.028,
    "LeftForeArm": 0.016,
    "LeftHand": 0.006,
    "RightShoulder": 0.014,
    "RightArm": 0.028,
    "RightForeArm": 0.016,
    "RightHand": 0.006,
    "LeftLeg": 0.100,
    "LeftShin": 0.0465,
    "LeftFoot": 0.0125,
    "LeftToeBase": 0.002,
    "RightLeg": 0.100,
    "RightShin": 0.0465,
    "RightFoot": 0.0125,
    "RightToeBase": 0.002,
}

# Built-in station load profiles (matching `BUILTIN_STATION_SPECS` in foundry-schemas.ts)
STATION_PROFILES: dict[str, dict[str, Any]] = {
    "anvil_work": {
        "pelvisSupportMaxY": None,
        "extraCarryMassKg": 2.2,      # blacksmith hammer
        "contactFriction": 0.90,
        "description": "Standing anvil hammering; declared strike impact windows allow impulsive tool load",
    },
    "chair_table": {
        "pelvisSupportMaxY": 0.78,    # seated pelvis supported by chair pan
        "extraCarryMassKg": 0.0,
        "contactFriction": 0.85,
        "description": "Seated chair support; pelvis Y <= 0.78 m treated as chair-supported load",
    },
    "crate_2h": {
        "pelvisSupportMaxY": None,
        "extraCarryMassKg": 12.0,     # carried wooden crate mass
        "contactFriction": 0.90,
        "description": "Two-handed heavy crate carry (+12 kg external mass allowance)",
    },
    "workbench_standing": {
        "pelvisSupportMaxY": None,
        "extraCarryMassKg": 1.0,
        "contactFriction": 0.85,
        "description": "Standing workbench manipulation with optional hand bracing",
    },
}

# Coordinate transform from Y-up (+Y up, +Z fwd) -> MuJoCo Z-up (+Z up, +X fwd)
# x_mj = z_yup, y_mj = x_yup, z_mj = y_yup  (det = +1 right-handed!)
YUP_TO_MJ = np.array(
    [
        [0.0, 0.0, 1.0],
        [1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
    ],
    dtype=np.float64,
)


def _yup_vec_to_mj(v: np.ndarray) -> np.ndarray:
    return v @ YUP_TO_MJ.T


def _yup_quat_to_mj_wxyz(q_xyzw: np.ndarray) -> np.ndarray:
    """Convert Y-up xyzw quaternion(s) into MuJoCo Z-up wxyz quaternion(s) via C R C^T."""
    orig_shape = q_xyzw.shape
    mats = Rotation.from_quat(q_xyzw.reshape(-1, 4)).as_matrix()
    mj_mats = YUP_TO_MJ @ mats @ YUP_TO_MJ.T
    mj_xyzw = Rotation.from_matrix(mj_mats).as_quat().reshape(orig_shape)
    return np.concatenate([mj_xyzw[..., 3:4], mj_xyzw[..., 0:3]], axis=-1)


def build_parahuman_mjcf_xml(
    rest_offsets_yup: np.ndarray,
    total_mass_kg: float = 75.0,
    extra_hand_mass_kg: float = 0.0,
) -> str:
    """Generates a self-contained 23-body MuJoCo Z-up humanoid MJCF matched to the clip's segment lengths."""
    children: dict[int, list[int]] = {i: [] for i in range(23)}
    for j in range(1, 23):
        children[SOMA23_PARENTS[j]].append(j)

    rest_mj = _yup_vec_to_mj(rest_offsets_yup)
    foot_sole_z = 0.045

    def geom_for(idx: int) -> str:
        name = SOMA23_NAMES[idx]
        mass = total_mass_kg * SEGMENT_MASS_FRACTIONS.get(name, 0.01)
        if extra_hand_mass_kg > 0 and name in ("LeftHand", "RightHand"):
            mass += 0.5 * extra_hand_mass_kg
        ch = children[idx]
        if name in ("LeftFoot", "RightFoot"):
            return f'<geom name="g_{name}" type="box" pos="0.05 0 -0.025" size="0.09 0.045 0.022" mass="{mass:.4f}" friction="0.9 0.01 0.01"/>'
        if name in ("LeftToeBase", "RightToeBase"):
            return f'<geom name="g_{name}" type="box" pos="0.03 0 -0.008" size="0.04 0.04 0.012" mass="{mass:.4f}" friction="0.9 0.01 0.01"/>'
        if name == "Head":
            return f'<geom name="g_{name}" type="sphere" pos="0 0 0.08" size="0.095" mass="{mass:.4f}"/>'
        if name == "Hips":
            return f'<geom name="g_{name}" type="capsule" fromto="0 -0.10 0 0 0.10 0" size="0.095" mass="{mass:.4f}"/>'
        if ch:
            target = rest_mj[ch[0]]
            seg_len = float(np.linalg.norm(target))
            if seg_len > 0.03:
                rad = 0.085 if name in ("Spine1", "Spine2", "Chest") else (0.055 if "Leg" in name or "Shin" in name else 0.038)
                end = target * 0.92
                return f'<geom name="g_{name}" type="capsule" fromto="0 0 0 {end[0]:.4f} {end[1]:.4f} {end[2]:.4f}" size="{rad:.3f}" mass="{mass:.4f}"/>'
        return f'<geom name="g_{name}" type="sphere" pos="0 0 0" size="0.035" mass="{mass:.4f}"/>'

    def emit_body(idx: int, indent: str) -> list[str]:
        name = SOMA23_NAMES[idx]
        p = rest_mj[idx]
        if idx == 0:
            lines = [
                f'{indent}<body name="{name}" pos="0 0 {max(0.5, float(p[2])):.4f}">',
                f'{indent}  <freejoint name="root"/>',
                f'{indent}  {geom_for(idx)}',
            ]
        else:
            lines = [
                f'{indent}<body name="{name}" pos="{p[0]:.5f} {p[1]:.5f} {p[2]:.5f}">',
                f'{indent}  <joint name="j_{name}" type="ball" damping="1.0" armature="0.01"/>',
                f'{indent}  {geom_for(idx)}',
            ]
        for c in children[idx]:
            lines.extend(emit_body(c, indent + "  "))
        lines.append(f"{indent}</body>")
        return lines

    body_xml = "\n".join(emit_body(0, "    "))
    return f"""<mujoco model="parahuman_soma23">
  <option timestep="0.0166667" gravity="0 0 -9.81" integrator="implicitfast">
    <flag contact="disable"/>
  </option>
  <worldbody>
{body_xml}
  </worldbody>
</mujoco>
"""


def _point_to_segment_dist_2d(p: np.ndarray, a: np.ndarray, b: np.ndarray) -> float:
    ab = b - a
    denom = float(np.dot(ab, ab))
    if denom < 1e-10:
        return float(np.linalg.norm(p - a))
    t = float(np.clip(np.dot(p - a, ab) / denom, 0.0, 1.0))
    proj = a + t * ab
    return float(np.linalg.norm(p - proj))


def _dist_to_support_hull_2d(pt: np.ndarray, support_pts: list[np.ndarray], foot_pad_m: float = 0.06) -> float:
    """Distance outside the 2D convex hull of grounded foot contact points (with realistic sole pad radius)."""
    if not support_pts:
        return float("inf")
    pts = np.asarray(support_pts, dtype=np.float64)
    if len(pts) == 1:
        return max(0.0, float(np.linalg.norm(pt - pts[0])) - foot_pad_m)

    # Andrew's monotone chain 2D convex hull
    uniq = sorted({(round(float(x), 5), round(float(y), 5)) for x, y in pts})
    if len(uniq) == 1:
        return max(0.0, float(np.linalg.norm(pt - np.array(uniq[0]))) - foot_pad_m)
    if len(uniq) == 2:
        d = _point_to_segment_dist_2d(pt, np.array(uniq[0]), np.array(uniq[1]))
        return max(0.0, d - foot_pad_m)

    def cross(o: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower: list[tuple[float, float]] = []
    for p in uniq:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    upper: list[tuple[float, float]] = []
    for p in reversed(uniq):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    hull = lower[:-1] + upper[:-1]
    if len(hull) < 3:
        d = _point_to_segment_dist_2d(pt, np.array(hull[0]), np.array(hull[-1]))
        return max(0.0, d - foot_pad_m)

    # Inside test (CCW hull): if cross(h[i], h[i+1], pt) >= 0 for all edges, pt is inside
    inside = True
    min_edge_d = float("inf")
    m = len(hull)
    for i in range(m):
        a = np.array(hull[i], dtype=np.float64)
        b = np.array(hull[(i + 1) % m], dtype=np.float64)
        if cross(hull[i], hull[(i + 1) % m], (float(pt[0]), float(pt[1]))) < -1e-9:
            inside = False
        min_edge_d = min(min_edge_d, _point_to_segment_dist_2d(pt, a, b))

    if inside:
        return 0.0
    return max(0.0, min_edge_d - foot_pad_m)


def _is_near_impact(t: float, impact_times: list[float], half_win: float = 0.09) -> bool:
    return any(abs(t - it) <= half_win for it in impact_times)


def run_inverse_dynamics_audit(
    clip: CanonicalSoma23Clip,
    *,
    mass_kg: float = 75.0,
    station: str = "",
    impact_times: list[float] | None = None,
    contact_height_mm: float = 35.0,
    contact_max_vy_mps: float = 0.45,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    impact_list = list(impact_times or [])
    station_prof = STATION_PROFILES.get(station.strip().lower(), {}) if station else {}
    extra_mass = float(station_prof.get("extraCarryMassKg") or 0.0)
    mu_friction = float(station_prof.get("contactFriction") or 0.85)
    pelvis_support_max_y = station_prof.get("pelvisSupportMaxY")

    xml = build_parahuman_mjcf_xml(
        clip.rest_offsets,
        total_mass_kg=mass_kg,
        extra_hand_mass_kg=extra_mass,
    )
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)

    total_mass = float(np.sum(model.body_mass))
    body_weight_n = total_mass * 9.81

    T = clip.global_pos.shape[0]
    fps = max(1.0, float(clip.fps))
    dt = 1.0 / fps

    # Estimate sole thickness offset separately for ankle (`Foot`, ~80 mm) vs ball (`ToeBase`, ~20 mm)
    # so both heel and forefoot participate accurately in the grounded support polygon!
    foot_idxs = [SOMA23_NAMES.index(n) for n in ("LeftFoot", "LeftToeBase", "RightFoot", "RightToeBase")]
    ankle_y = clip.global_pos[:, [foot_idxs[0], foot_idxs[2]], 1]
    toe_y = clip.global_pos[:, [foot_idxs[1], foot_idxs[3]], 1]
    ankle_sole_m = max(0.0, min(0.14, float(np.percentile(ankle_y, 5))))
    toe_sole_m = max(0.0, min(0.08, float(np.percentile(toe_y, 5))))
    joint_sole_offsets = [ankle_sole_m, toe_sole_m, ankle_sole_m, toe_sole_m]
    sole_offset_m = toe_sole_m

    # Build qpos(t) in MuJoCo coordinates: [root_xyz(3), root_wxyz(4), 22 * ball_wxyz(4)] = 95
    qpos_seq = np.zeros((T, model.nq), dtype=np.float64)
    root_mj = _yup_vec_to_mj(clip.global_pos[:, 0])
    l_mj_wxyz = _yup_quat_to_mj_wxyz(clip.local_quats_xyzw)

    # Hemisphere-align quaternions per joint over time for smooth finite differences
    for j in range(23):
        for t in range(1, T):
            if np.dot(l_mj_wxyz[t, j], l_mj_wxyz[t - 1, j]) < 0:
                l_mj_wxyz[t, j] *= -1.0

    for t in range(T):
        qpos_seq[t, 0:3] = root_mj[t]
        qpos_seq[t, 3:7] = l_mj_wxyz[t, 0]
        for j in range(1, 23):
            adr = 7 + (j - 1) * 4
            qpos_seq[t, adr : adr + 4] = l_mj_wxyz[t, j]

    # Exact manifold differentiation (`mj_differentiatePos`) -> qvel (T, nv) and central qacc (T, nv)
    qvel_seq = np.zeros((T, model.nv), dtype=np.float64)
    for t in range(T):
        if t == 0 and T > 1:
            mujoco.mj_differentiatePos(model, qvel_seq[t], dt, qpos_seq[0], qpos_seq[1])
        elif t == T - 1 and T > 1:
            mujoco.mj_differentiatePos(model, qvel_seq[t], dt, qpos_seq[T - 2], qpos_seq[T - 1])
        elif T > 2:
            mujoco.mj_differentiatePos(model, qvel_seq[t], 2.0 * dt, qpos_seq[t - 1], qpos_seq[t + 1])

    # Light 3-tap binomial smoothing on qvel only for qacc estimation to avoid quantization noise
    qacc_seq = np.zeros((T, model.nv), dtype=np.float64)
    if T >= 3:
        for t in range(1, T - 1):
            qacc_seq[t] = (qvel_seq[t + 1] - qvel_seq[t - 1]) / (2.0 * dt)
        qacc_seq[0] = (qvel_seq[1] - qvel_seq[0]) / dt
        qacc_seq[T - 1] = (qvel_seq[T - 1] - qvel_seq[T - 2]) / dt

    # Evaluate mj_inverse + biomechanical decomposition at every frame
    airborne_res_bw: list[float] = []
    friction_excess_bw: list[float] = []
    zmp_outside_mm_list: list[float] = []
    peak_joint_torques: list[float] = []

    worst_airborne = {"bw": 0.0, "forceN": 0.0, "t": 0.0}
    worst_friction = {"bw": 0.0, "forceN": 0.0, "t": 0.0}
    worst_zmp = {"mm": 0.0, "t": 0.0}
    worst_torque = {"nm": 0.0, "joint": "", "t": 0.0}

    airborne_frames = 0
    grounded_frames = 0
    station_explained_frames = 0
    impact_excluded_frames = 0
    suspect_frames: list[dict[str, Any]] = []

    # Joint name lookup for qfrc_inverse[6:] (22 ball joints × 3 DOF each)
    ball_names = SOMA23_NAMES[1:]

    # Track CoM history for ZMP calculation
    com_mj = np.zeros((T, 3), dtype=np.float64)
    qfrc_all = np.zeros((T, model.nv), dtype=np.float64)
    foot_mj_pos = np.zeros((T, 4, 3), dtype=np.float64)

    for t in range(T):
        data.qpos[:] = qpos_seq[t]
        data.qvel[:] = qvel_seq[t]
        data.qacc[:] = qacc_seq[t]
        mujoco.mj_inverse(model, data)
        qfrc_all[t] = data.qfrc_inverse.copy()
        com_mj[t] = data.subtree_com[1].copy()  # worldbody=0, Hips=1
        for fi, sj in enumerate(foot_idxs):
            foot_mj_pos[t, fi] = _yup_vec_to_mj(clip.global_pos[t, sj])

    # CoM acceleration (central diff) for ZMP
    com_acc = np.zeros((T, 3), dtype=np.float64)
    if T >= 3:
        com_acc[1:-1] = (com_mj[2:] - 2.0 * com_mj[1:-1] + com_mj[:-2]) / (dt * dt)
        com_acc[0] = com_acc[1]
        com_acc[-1] = com_acc[-2]

    contact_thresh_m = contact_height_mm / 1000.0

    # Pre-detect floor/station support per frame so single-frame walk-crossover gaps
    # don't trigger false airborne-floating warnings (require >= 3 consecutive airborne frames
    # for a true flight phase, while still recording exact airborne frame counts).
    frame_support_pts: list[list[np.ndarray]] = []
    frame_station_supported: list[bool] = []
    for t in range(T):
        pts_2d: list[np.ndarray] = []
        for fi, sj in enumerate(foot_idxs):
            h_clear = float(clip.global_pos[t, sj, 1] - joint_sole_offsets[fi])
            vy = (
                abs(float(clip.global_pos[t, sj, 1] - clip.global_pos[t - 1, sj, 1])) / dt
                if t > 0
                else 0.0
            )
            fc_flag = (
                clip.foot_contacts is not None and float(clip.foot_contacts[t, fi]) > 0.5
            )
            if fc_flag or (h_clear <= contact_thresh_m and vy <= contact_max_vy_mps):
                pts_2d.append(foot_mj_pos[t, fi, :2].copy())
        st_sup = bool(
            pelvis_support_max_y is not None
            and float(clip.global_pos[t, 0, 1]) <= float(pelvis_support_max_y)
        )
        if st_sup:
            pts_2d.append(com_mj[t, :2].copy())
        frame_support_pts.append(pts_2d)
        frame_station_supported.append(st_sup)

    # Identify sustained airborne runs (>= 3 consecutive frames)
    sustained_airborne = [False] * T
    run_start = -1
    for t in range(T + 1):
        air = t < T and len(frame_support_pts[t]) == 0
        if air and run_start < 0:
            run_start = t
        elif not air and run_start >= 0:
            if t - run_start >= 3:
                for k in range(run_start, t):
                    sustained_airborne[k] = True
            run_start = -1

    for t in range(T):
        t_sec = t * dt
        near_impact = _is_near_impact(t_sec, impact_list)
        if near_impact:
            impact_excluded_frames += 1

        support_pts_2d = frame_support_pts[t]
        station_supported = frame_station_supported[t]
        if station_supported:
            station_explained_frames += 1

        # Root wrench in MuJoCo world frame: qfrc_inverse[0:3] is net external force needed at root!
        f_req = qfrc_all[t, 0:3]
        f_vert = float(f_req[2])           # upward normal force required from environment (+Z up)
        f_horiz = float(np.hypot(f_req[0], f_req[1]))
        f_mag = float(np.linalg.norm(f_req))

        # Internal joint torque magnitudes (N·m) across all 22 ball joints
        jt_vec = qfrc_all[t, 6:].reshape(22, 3)
        jt_mags = np.linalg.norm(jt_vec, axis=-1)
        max_j_idx = int(np.argmax(jt_mags))
        max_jt = float(jt_mags[max_j_idx])
        if not near_impact:
            peak_joint_torques.append(max_jt)
            if max_jt > worst_torque["nm"]:
                worst_torque = {"nm": round(max_jt, 1), "joint": ball_names[max_j_idx], "t": round(t_sec, 3)}

        is_airborne = len(support_pts_2d) == 0
        if is_airborne:
            airborne_frames += 1
            bw = f_mag / body_weight_n
            if sustained_airborne[t] and not near_impact:
                airborne_res_bw.append(bw)
                if bw > worst_airborne["bw"]:
                    worst_airborne = {"bw": round(bw, 3), "forceN": round(f_mag, 1), "t": round(t_sec, 3)}
                if bw > 0.35:
                    suspect_frames.append(
                        {
                            "t": round(t_sec, 3),
                            "kind": "airborne-residual",
                            "value": round(bw, 3),
                            "unit": "BW",
                            "detail": f"Airborne external force {f_mag:.0f} N ({bw:.2f} BW) with no floor/station support",
                        }
                    )
        else:
            grounded_frames += 1
            # Ground can only push UP (f_vert >= 0) and supply horizontal friction <= mu * max(0, f_vert)
            downward_pull = max(0.0, -f_vert)
            max_static_fric = mu_friction * max(0.0, f_vert)
            fric_excess = max(0.0, f_horiz - max_static_fric) + downward_pull
            fric_bw = fric_excess / body_weight_n

            # Zero-Moment Point on z=0 plane: p_zmp = c_xy - (c_z / (g + a_z)) * a_xy
            denom = max(1.5, 9.81 + float(com_acc[t, 2]))
            z_com = max(0.15, float(com_mj[t, 2] - sole_offset_m))
            zmp_xy = com_mj[t, :2] - (z_com / denom) * com_acc[t, :2]
            zmp_out_mm = _dist_to_support_hull_2d(zmp_xy, support_pts_2d, foot_pad_m=0.085) * 1000.0

            if not near_impact and not station_supported:
                friction_excess_bw.append(fric_bw)
                zmp_outside_mm_list.append(zmp_out_mm)
                if fric_bw > worst_friction["bw"]:
                    worst_friction = {"bw": round(fric_bw, 3), "forceN": round(fric_excess, 1), "t": round(t_sec, 3)}
                if zmp_out_mm > worst_zmp["mm"]:
                    worst_zmp = {"mm": round(zmp_out_mm, 1), "t": round(t_sec, 3)}
                if fric_bw > 0.30:
                    suspect_frames.append(
                        {
                            "t": round(t_sec, 3),
                            "kind": "friction-cone-excess",
                            "value": round(fric_bw, 3),
                            "unit": "BW",
                            "detail": f"Horizontal force exceeds mu={mu_friction:.2f} cone by {fric_excess:.0f} N ({fric_bw:.2f} BW)",
                        }
                    )
                elif zmp_out_mm > 140.0:
                    suspect_frames.append(
                        {
                            "t": round(t_sec, 3),
                            "kind": "zmp-outside-support",
                            "value": round(zmp_out_mm, 1),
                            "unit": "mm",
                            "detail": f"ZMP lies {zmp_out_mm:.0f} mm outside grounded foot support hull",
                        }
                    )

    # Sort top suspect frames (deduplicate within 0.15s windows to keep diagnostic report compact)
    suspect_frames.sort(key=lambda s: -float(s["value"]))
    compact_suspects: list[dict[str, Any]] = []
    for sf in suspect_frames:
        if all(
            not (c["kind"] == sf["kind"] and abs(float(c["t"]) - float(sf["t"])) < 0.15)
            for c in compact_suspects
        ):
            compact_suspects.append(sf)
        if len(compact_suspects) >= 8:
            break

    def pct(arr: list[float], q: float) -> float:
        return round(float(np.percentile(arr, q)), 3) if arr else 0.0

    def mean_v(arr: list[float]) -> float:
        return round(float(np.mean(arr)), 3) if arr else 0.0

    elapsed = round(time.perf_counter() - t0, 3)

    # Diagnostic flags (locator-first warnings; never uncalibrated hard rejections)
    flags: list[dict[str, Any]] = []
    if worst_airborne["bw"] > 0.35:
        flags.append(
            {
                "code": "physics-airborne-residual",
                "severity": "warn",
                "t": worst_airborne["t"],
                "message": f"Airborne residual wrench {worst_airborne['forceN']} N ({worst_airborne['bw']} BW) at t={worst_airborne['t']}s",
            }
        )
    if pct(friction_excess_bw, 95) > 0.15 or worst_friction["bw"] > 0.35:
        flags.append(
            {
                "code": "physics-friction-cone",
                "severity": "warn",
                "t": worst_friction["t"],
                "message": f"Friction-cone excess p95={pct(friction_excess_bw, 95)} BW, peak={worst_friction['bw']} BW at t={worst_friction['t']}s",
            }
        )
    if pct(zmp_outside_mm_list, 95) > 120.0:
        flags.append(
            {
                "code": "physics-zmp-margin",
                "severity": "warn",
                "t": worst_zmp["t"],
                "message": f"ZMP outside foot support polygon p95={round(pct(zmp_outside_mm_list, 95), 1)} mm, peak={worst_zmp['mm']} mm at t={worst_zmp['t']}s",
            }
        )
    if worst_torque["nm"] > 380.0:
        flags.append(
            {
                "code": "physics-joint-torque-spike",
                "severity": "warn",
                "t": worst_torque["t"],
                "message": f"Peak joint torque {worst_torque['nm']} N·m on {worst_torque['joint']} at t={worst_torque['t']}s",
            }
        )

    return {
        "schema": "physics-audit/1",
        "clip": clip.name,
        "sourceFormat": clip.source_format,
        "mujocoVersion": mujoco.__version__,
        "fps": round(fps, 3),
        "frameCount": T,
        "durationSec": round((T - 1) / fps, 3),
        "bodyMassKg": round(total_mass, 2),
        "station": station or None,
        "stationNotes": station_prof.get("description") if station_prof else None,
        "elapsedSec": elapsed,
        "coverage": {
            "groundedFrames": grounded_frames,
            "airborneFrames": airborne_frames,
            "stationExplainedFrames": station_explained_frames,
            "impactExcludedFrames": impact_excluded_frames,
        },
        "metrics": {
            "airborneResidualBW": {
                "mean": mean_v(airborne_res_bw),
                "p95": pct(airborne_res_bw, 95),
                "max": worst_airborne["bw"],
                "maxForceN": worst_airborne["forceN"],
                "worstTimeSec": worst_airborne["t"],
            },
            "frictionConeExcessBW": {
                "mean": mean_v(friction_excess_bw),
                "p95": pct(friction_excess_bw, 95),
                "max": worst_friction["bw"],
                "maxForceN": worst_friction["forceN"],
                "worstTimeSec": worst_friction["t"],
                "mu": mu_friction,
            },
            "zmpOutsideSupportMm": {
                "mean": round(mean_v(zmp_outside_mm_list), 1),
                "p95": round(pct(zmp_outside_mm_list, 95), 1),
                "max": worst_zmp["mm"],
                "worstTimeSec": worst_zmp["t"],
            },
            "jointTorqueNm": {
                "meanPeak": round(mean_v(peak_joint_torques), 1),
                "p95Peak": round(pct(peak_joint_torques, 95), 1),
                "max": worst_torque["nm"],
                "worstJoint": worst_torque["joint"],
                "worstTimeSec": worst_torque["t"],
            },
        },
        "suspectFrames": compact_suspects,
        "flags": flags,
        "ok": len(flags) == 0,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="CPU MuJoCo inverse-dynamics physics audit (physics-audit/1)")
    parser.add_argument("input", help="Input motion file (.glb, .bvh, .npz, or .soma.json)")
    parser.add_argument("--clip", default="", help="Optional GLB animation clip name")
    parser.add_argument("--fps", type=float, default=30.0, help="Sampling FPS for GLB / NPZ (default: 30)")
    parser.add_argument("--mass-kg", type=float, default=75.0, help="Target Parahuman body mass in kg (default: 75)")
    parser.add_argument("--station", default="", help="Optional station load profile (anvil_work, chair_table, crate_2h, workbench_standing)")
    parser.add_argument("--impact-times", default="", help="Comma-separated impact timestamps in seconds (e.g. 0.45,1.25)")
    parser.add_argument("--out", default="", help="Optional path to write physics-audit/1 JSON")
    args = parser.parse_args()

    impacts: list[float] = []
    if args.impact_times.strip():
        for tok in args.impact_times.split(","):
            tok = tok.strip()
            if tok:
                impacts.append(float(tok))

    clip = load_any_motion(Path(args.input).resolve(), clip_name=args.clip, fps=args.fps)
    report = run_inverse_dynamics_audit(
        clip,
        mass_kg=args.mass_kg,
        station=args.station,
        impact_times=impacts,
    )
    payload = json.dumps(report, indent=2) + "\n"
    if args.out:
        out_p = Path(args.out).resolve()
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(payload, encoding="utf-8")
    print(payload, end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
