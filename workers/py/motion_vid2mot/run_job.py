#!/usr/bin/env python3
"""
Stateless, typed-I/O video-to-motion capture kernel (`motion-capture-job/1` -> `soma-motion/1`).

Uses GVHMR (`zju3dv/GVHMR`) to recover world-grounded SMPL/SMPL-X motion from monocular video
(static camera or moving camera via SimpleVO), applies zero-phase Butterworth denoising,
horizontal +Z facing alignment, robust floor grounding, and debounced foot-contact detection,
and emits a canonical `soma-motion/1` (`skeleton: "smplx-22"`) clip ready for
`studio motion retarget` -> `studio motion finish` -> `studio motion critique`.

Strictly stateless compute kernel per AGENTS.md: no HTTP server, no CMS, no sibling-repo paths.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import time
import types
from pathlib import Path
from typing import Any

import numpy as np

# Canonical SMPL / SMPL-X 22-joint body topology (matches `MPFB_CANONICAL_RULES` in soma-retarget.ts).
SMPLX22_JOINT_NAMES: list[str] = [
    "pelvis",         # 0
    "left_hip",       # 1
    "right_hip",      # 2
    "spine1",         # 3
    "left_knee",      # 4
    "right_knee",     # 5
    "spine2",         # 6
    "left_ankle",     # 7
    "right_ankle",    # 8
    "spine3",         # 9
    "left_foot",      # 10
    "right_foot",     # 11
    "neck",           # 12
    "left_collar",    # 13
    "right_collar",   # 14
    "head",           # 15
    "left_shoulder",  # 16
    "right_shoulder", # 17
    "left_elbow",     # 18
    "right_elbow",    # 19
    "left_wrist",     # 20
    "right_wrist",    # 21
]

SMPLX22_PARENTS: list[int] = [
    -1,  # 0  pelvis
    0,   # 1  left_hip
    0,   # 2  right_hip
    0,   # 3  spine1
    1,   # 4  left_knee
    2,   # 5  right_knee
    3,   # 6  spine2
    4,   # 7  left_ankle
    5,   # 8  right_ankle
    6,   # 9  spine3
    7,   # 10 left_foot
    8,   # 11 right_foot
    9,   # 12 neck
    9,   # 13 left_collar
    9,   # 14 right_collar
    12,  # 15 head
    13,  # 16 left_shoulder
    14,  # 17 right_shoulder
    16,  # 18 left_elbow
    17,  # 19 right_elbow
    18,  # 20 left_wrist
    19,  # 21 right_wrist
]

# Neutral 1.72 m SMPL-X T-pose parent-relative rest bone offsets (metres, Y-up, +Z forward, +X left).
# Root pelvis offset places standing feet at y = 0.03 m (ankle/toe clearance above y = 0 floor).
SMPLX22_NEUTRAL_REST_OFFSETS: list[list[float]] = [
    [0.000, 0.945, 0.000],   # 0  pelvis
    [0.072, -0.092, -0.006], # 1  left_hip
    [-0.072, -0.092, -0.006],# 2  right_hip
    [0.000, 0.108, -0.014],  # 3  spine1
    [0.024, -0.398, -0.008], # 4  left_knee
    [-0.024, -0.398, -0.008],# 5  right_knee
    [0.000, 0.135, 0.004],   # 6  spine2
    [-0.012, -0.392, -0.024],# 7  left_ankle
    [0.012, -0.392, -0.024], # 8  right_ankle
    [0.000, 0.092, 0.006],   # 9  spine3
    [0.018, -0.056, 0.126],  # 10 left_foot (toe/ball)
    [-0.018, -0.056, 0.126], # 11 right_foot (toe/ball)
    [0.000, 0.154, -0.012],  # 12 neck
    [0.078, 0.095, -0.018],  # 13 left_collar
    [-0.078, 0.095, -0.018], # 14 right_collar
    [0.000, 0.088, 0.022],   # 15 head
    [0.102, -0.018, -0.012], # 16 left_shoulder
    [-0.102, -0.018, -0.012],# 17 right_shoulder
    [0.258, -0.012, -0.016], # 18 left_elbow
    [-0.258, -0.012, -0.016],# 19 right_elbow
    [0.254, 0.004, 0.006],   # 20 left_wrist
    [-0.254, 0.004, 0.006],  # 21 right_wrist
]


# ── Pure-NumPy Quaternion / Rotation / FK Math ────────────────────────────────────────────


def rodrigues_to_quat(aa: np.ndarray) -> np.ndarray:
    """Convert axis-angle (..., 3) in radians to unit quaternions (..., 4) in [x, y, z, w]."""
    aa = np.asarray(aa, dtype=np.float64)
    theta = np.linalg.norm(aa, axis=-1, keepdims=True)
    half = 0.5 * theta
    # Exact Taylor series near theta = 0: sin(theta/2)/theta = 0.5 - theta^2/48 + theta^4/3840
    small = theta < 1e-6
    safe_theta = np.where(small, 1.0, theta)
    scale = np.where(small, 0.5 - (theta * theta) / 48.0, np.sin(half) / safe_theta)
    xyz = aa * scale
    w = np.cos(half)
    q = np.concatenate([xyz, w], axis=-1)
    n = np.linalg.norm(q, axis=-1, keepdims=True)
    return q / np.where(n > 1e-12, n, 1.0)


def quat_mul(q1: np.ndarray, q2: np.ndarray) -> np.ndarray:
    """Hamilton product for [x, y, z, w] quaternions (broadcastable)."""
    x1, y1, z1, w1 = q1[..., 0], q1[..., 1], q1[..., 2], q1[..., 3]
    x2, y2, z2, w2 = q2[..., 0], q2[..., 1], q2[..., 2], q2[..., 3]
    return np.stack(
        [
            w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
            w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
            w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2,
            w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
        ],
        axis=-1,
    )


def quat_to_rotmat(q: np.ndarray) -> np.ndarray:
    """Convert unit [x, y, z, w] quaternions (..., 4) to rotation matrices (..., 3, 3)."""
    q = np.asarray(q, dtype=np.float64)
    n = np.linalg.norm(q, axis=-1, keepdims=True)
    q = q / np.where(n > 1e-12, n, 1.0)
    x, y, z, w = q[..., 0], q[..., 1], q[..., 2], q[..., 3]
    xx, yy, zz = x * x, y * y, z * z
    xy, xz, yz = x * y, x * z, y * z
    wx, wy, wz = w * x, w * y, w * z
    r00 = 1.0 - 2.0 * (yy + zz)
    r01 = 2.0 * (xy - wz)
    r02 = 2.0 * (xz + wy)
    r10 = 2.0 * (xy + wz)
    r11 = 1.0 - 2.0 * (xx + zz)
    r12 = 2.0 * (yz - wx)
    r20 = 2.0 * (xz - wy)
    r21 = 2.0 * (yz + wx)
    r22 = 1.0 - 2.0 * (xx + yy)
    return np.stack(
        [
            np.stack([r00, r01, r02], axis=-1),
            np.stack([r10, r11, r12], axis=-1),
            np.stack([r20, r21, r22], axis=-1),
        ],
        axis=-2,
    )


def yaw_quat(yaw_rad: float) -> np.ndarray:
    """Unit [x, y, z, w] quaternion rotating around +Y by yaw_rad."""
    half = 0.5 * float(yaw_rad)
    return np.array([0.0, math.sin(half), 0.0, math.cos(half)], dtype=np.float64)


def ensure_quat_continuity(quats: np.ndarray) -> np.ndarray:
    """Enforce antipodal hemisphere continuity along axis 0 for (T, ..., 4) quaternions."""
    out = np.array(quats, dtype=np.float64, copy=True)
    if out.shape[0] <= 1:
        return out
    for t in range(1, out.shape[0]):
        dots = np.sum(out[t - 1] * out[t], axis=-1, keepdims=True)
        out[t] = np.where(dots < 0.0, -out[t], out[t])
    return out


def lowpass_filter_array(arr: np.ndarray, fps: float, cutoff_hz: float) -> np.ndarray:
    """Zero-phase Butterworth low-pass filter along axis 0 (graceful fallback if short or no scipy)."""
    if cutoff_hz <= 0.0 or arr.shape[0] < 9 or fps <= 0.0:
        return np.array(arr, dtype=np.float64, copy=True)
    nyq = 0.5 * float(fps)
    wn = float(cutoff_hz) / nyq
    if wn >= 0.98:
        return np.array(arr, dtype=np.float64, copy=True)
    wn = max(0.02, wn)
    try:
        from scipy.signal import butter, filtfilt

        b, a = butter(2, wn, btype="low", analog=False)
        padlen = min(3 * max(len(a), len(b)), arr.shape[0] - 1)
        if padlen < 1:
            return np.array(arr, dtype=np.float64, copy=True)
        return filtfilt(b, a, arr, axis=0, padlen=padlen)
    except Exception:
        # Pure-NumPy zero-phase 3-tap binomial smoothing fallback when scipy is absent.
        out = np.array(arr, dtype=np.float64, copy=True)
        if out.shape[0] >= 3:
            out[1:-1] = 0.25 * arr[:-2] + 0.5 * arr[1:-1] + 0.25 * arr[2:]
        return out


def compute_fk(
    root_pos: np.ndarray,
    local_quats: np.ndarray,
    rest_offsets: np.ndarray,
    parents: list[int],
) -> tuple[np.ndarray, np.ndarray]:
    """
    Forward kinematics for a (T, J) skeleton.
      root_pos:     (T, 3) world root joint positions
      local_quats:  (T, J, 4) unit [x, y, z, w] local rotations
      rest_offsets: (J, 3) parent-relative offsets (index 0 ignored in favor of root_pos)
    Returns (world_pos (T, J, 3), world_rot (T, J, 3, 3)).
    """
    T, J, _ = local_quats.shape
    local_mats = quat_to_rotmat(local_quats)
    world_pos = np.zeros((T, J, 3), dtype=np.float64)
    world_rot = np.zeros((T, J, 3, 3), dtype=np.float64)

    for j in range(J):
        p = parents[j]
        if p < 0:
            world_pos[:, j, :] = root_pos
            world_rot[:, j, :, :] = local_mats[:, j, :, :]
        else:
            world_rot[:, j, :, :] = np.matmul(world_rot[:, p, :, :], local_mats[:, j, :, :])
            off = rest_offsets[j]
            world_pos[:, j, :] = world_pos[:, p, :] + np.einsum("tij,j->ti", world_rot[:, p, :, :], off)
    return world_pos, world_rot


def extract_smplx_rest_offsets(smplx_npz_path: Path, betas: np.ndarray | None = None) -> np.ndarray | None:
    """Compute exact 22-joint parent-relative rest offsets from SMPLX_NEUTRAL.npz and optional betas."""
    if not smplx_npz_path.is_file():
        return None
    try:
        data = np.load(str(smplx_npz_path), allow_pickle=True)
        v_template = np.asarray(data["v_template"], dtype=np.float64)
        j_reg = np.asarray(data["J_regressor"], dtype=np.float64)
        verts = v_template
        if betas is not None and "shapedirs" in data:
            sd = np.asarray(data["shapedirs"], dtype=np.float64)
            b = np.asarray(betas, dtype=np.float64).reshape(-1)
            nb = min(b.shape[0], sd.shape[-1])
            verts = v_template + np.tensordot(sd[:, :, :nb], b[:nb], axes=([-1], [0]))
        joints = j_reg[:22] @ verts  # (22, 3)
        offsets = np.zeros((22, 3), dtype=np.float64)
        for j in range(1, 22):
            offsets[j] = joints[j] - joints[SMPLX22_PARENTS[j]]
        # Place bind pelvis so lowest foot joint rests at y = 0.03 m
        foot_min_y = min(joints[7, 1], joints[8, 1], joints[10, 1], joints[11, 1])
        offsets[0] = np.array([0.0, float(joints[0, 1] - foot_min_y + 0.03), 0.0], dtype=np.float64)
        return offsets
    except Exception:
        return None


def _debounce_binary(arr: np.ndarray) -> np.ndarray:
    """3-frame majority debounce to suppress 1-frame contact flicker."""
    n = len(arr)
    if n < 3:
        return arr.copy()
    out = arr.copy()
    for i in range(1, n - 1):
        out[i] = 1.0 if (arr[i - 1] + arr[i] + arr[i + 1]) >= 2.0 else 0.0
    return out


def smpl_params_to_soma_motion(
    global_orient: np.ndarray,
    body_pose: np.ndarray,
    transl: np.ndarray,
    *,
    fps: float = 30.0,
    clip_name: str = "Captured_Motion",
    rest_offsets: np.ndarray | None = None,
    smooth_cutoff_hz: float = 8.0,
    align_facing: str = "+Z",
    yaw_offset_deg: float = 0.0,
    ground_clearance_m: float = 0.03,
    contact_height_m: float = 0.08,
    contact_speed_mps: float = 0.18,
    center_mode: str = "auto",
) -> tuple[dict[str, Any], dict[str, Any]]:
    """
    Convert world-grounded SMPL/SMPL-X pose parameters into canonical `soma-motion/1` (`smplx-22`).

    Args:
      global_orient: (T, 3) root axis-angle in radians (Y-up world space)
      body_pose:     (T, 63) or (T, 21, 3) local joint axis-angles in radians
      transl:        (T, 3) pelvis world translation in metres (Y-up)
    """
    go = np.asarray(global_orient, dtype=np.float64)
    bp = np.asarray(body_pose, dtype=np.float64)
    tr = np.asarray(transl, dtype=np.float64)
    if go.ndim != 2 or go.shape[1] != 3:
        raise ValueError(f"global_orient must have shape (T, 3), got {go.shape}")
    T = go.shape[0]
    if T == 0:
        raise ValueError("empty capture sequence (0 frames)")
    if bp.ndim == 2 and bp.shape[1] >= 63:
        bp = bp[:, :63].reshape(T, 21, 3)
    elif bp.ndim == 3 and bp.shape[1] >= 21 and bp.shape[2] == 3:
        bp = bp[:, :21, :]
    else:
        raise ValueError(f"body_pose must have shape (T, 63) or (T, 21, 3), got {bp.shape}")
    if tr.shape != (T, 3):
        raise ValueError(f"transl must have shape ({T}, 3), got {tr.shape}")

    offsets = (
        np.asarray(rest_offsets, dtype=np.float64)
        if rest_offsets is not None
        else np.asarray(SMPLX22_NEUTRAL_REST_OFFSETS, dtype=np.float64)
    )
    if offsets.shape != (22, 3):
        raise ValueError(f"rest_offsets must have shape (22, 3), got {offsets.shape}")

    # 1. Axis-angle -> continuous unit quaternions [x, y, z, w]
    all_aa = np.concatenate([go[:, None, :], bp], axis=1)  # (T, 22, 3)
    local_quats = ensure_quat_continuity(rodrigues_to_quat(all_aa))

    # 2. Optional zero-phase Butterworth denoising
    root_pos = tr.copy()
    if smooth_cutoff_hz > 0.0 and T >= 9:
        root_pos = lowpass_filter_array(root_pos, fps, smooth_cutoff_hz)
        local_quats = lowpass_filter_array(local_quats, fps, smooth_cutoff_hz)
        norms = np.linalg.norm(local_quats, axis=-1, keepdims=True)
        local_quats = ensure_quat_continuity(local_quats / np.where(norms > 1e-12, norms, 1.0))

    # 3. Initial FK pass to estimate torso facing direction & foot floor contact
    world_pos, _ = compute_fk(root_pos, local_quats, offsets, SMPLX22_PARENTS)

    applied_yaw_rad = 0.0
    if align_facing.strip().upper() == "+Z":
        # Left shoulder (16) - right shoulder (17) and left hip (1) - right hip (2) point along +X (char left).
        # Cross(char_left, +Y) = char_forward!
        l_sh = world_pos[:, 16, :] - world_pos[:, 17, :]
        l_hip = world_pos[:, 1, :] - world_pos[:, 2, :]
        char_left = 0.5 * l_sh + 0.5 * l_hip
        char_left[:, 1] = 0.0
        mean_left = np.mean(char_left, axis=0)
        # forward = mean_left x [0, 1, 0] = (-mean_left_z, 0, mean_left_x)
        fwd_x = -float(mean_left[2])
        fwd_z = float(mean_left[0])
        if math.hypot(fwd_x, fwd_z) > 1e-5:
            cur_yaw = math.atan2(fwd_x, fwd_z)  # angle from +Z toward +X
            applied_yaw_rad = -cur_yaw

    applied_yaw_rad += math.radians(float(yaw_offset_deg))
    if abs(applied_yaw_rad) > 1e-7:
        q_yaw = yaw_quat(applied_yaw_rad)
        r_yaw = quat_to_rotmat(q_yaw)
        pivot = np.array([root_pos[0, 0], 0.0, root_pos[0, 2]], dtype=np.float64)
        root_pos = (root_pos - pivot) @ r_yaw.T + pivot
        local_quats[:, 0, :] = ensure_quat_continuity(quat_mul(q_yaw[None, :], local_quats[:, 0, :]))
        world_pos, _ = compute_fk(root_pos, local_quats, offsets, SMPLX22_PARENTS)

    # 4. Robust floor grounding (5th-percentile lowest foot joint -> ground_clearance_m)
    foot_indices = [7, 8, 10, 11]  # left_ankle, right_ankle, left_foot, right_foot
    min_foot_per_frame = np.min(world_pos[:, foot_indices, 1], axis=1)
    floor_ref_y = float(np.percentile(min_foot_per_frame, 5))
    ground_shift_y = float(ground_clearance_m) - floor_ref_y
    root_pos[:, 1] += ground_shift_y
    world_pos[:, :, 1] += ground_shift_y

    # 5. Horizontal XZ centering (stationary craft clips center stance midpoint; locomotion starts at (0,0))
    pelvis_xz_disp = float(np.linalg.norm(root_pos[-1, [0, 2]] - root_pos[0, [0, 2]]))
    pelvis_xz_span = float(
        np.hypot(
            np.ptp(root_pos[:, 0]),
            np.ptp(root_pos[:, 2]),
        )
    )
    travel_mode = "stationary" if max(pelvis_xz_disp, pelvis_xz_span) < 0.45 else "locomotion"
    mode = center_mode.strip().lower()
    if mode == "mean" or (mode == "auto" and travel_mode == "stationary"):
        anchor_xz = 0.5 * (np.mean(world_pos[:, 7, [0, 2]], axis=0) + np.mean(world_pos[:, 8, [0, 2]], axis=0))
    elif mode == "none":
        anchor_xz = np.zeros(2, dtype=np.float64)
    else:
        anchor_xz = root_pos[0, [0, 2]].copy()

    root_pos[:, 0] -= float(anchor_xz[0])
    root_pos[:, 2] -= float(anchor_xz[1])
    world_pos[:, :, 0] -= float(anchor_xz[0])
    world_pos[:, :, 2] -= float(anchor_xz[1])

    # 6. 4-channel foot contact extraction: [L_heel (left_ankle), L_toe (left_foot), R_heel, R_toe]
    dt = 1.0 / max(float(fps), 1.0)
    contact_joints = [7, 10, 8, 11]
    contacts = np.zeros((T, 4), dtype=np.float64)
    for ch, j_idx in enumerate(contact_joints):
        pos_j = world_pos[:, j_idx, :]  # (T, 3)
        vel_xz = np.zeros(T, dtype=np.float64)
        if T >= 2:
            diffs = np.linalg.norm(pos_j[1:, [0, 2]] - pos_j[:-1, [0, 2]], axis=-1) / dt
            vel_xz[0] = diffs[0]
            vel_xz[-1] = diffs[-1]
            if T >= 3:
                vel_xz[1:-1] = 0.5 * (diffs[:-1] + diffs[1:])
        # Ankle joint naturally sits ~5.5 cm higher than toe joint at floor contact
        h_thresh = float(contact_height_m) + (0.055 if j_idx in (7, 8) else 0.0)
        raw = ((pos_j[:, 1] <= h_thresh) & (vel_xz <= float(contact_speed_mps))).astype(np.float64)
        contacts[:, ch] = _debounce_binary(raw)

    # 7. Serialize canonical `soma-motion/1` JSON (rounded to 6 decimals for compact deterministic files)
    def r6(vals: np.ndarray) -> list[float]:
        return [round(float(v), 6) for v in vals]

    frames: list[dict[str, Any]] = []
    for t in range(T):
        frames.append(
            {
                "rootPos": r6(root_pos[t]),
                "localQuats": [r6(local_quats[t, j]) for j in range(22)],
                "contacts": [round(float(contacts[t, c]), 3) for c in range(4)],
            }
        )

    soma_doc: dict[str, Any] = {
        "schema": "soma-motion/1",
        "skeleton": "smplx-22",
        "name": clip_name,
        "fps": round(float(fps), 3),
        "jointNames": list(SMPLX22_JOINT_NAMES),
        "parentIndices": list(SMPLX22_PARENTS),
        "restOffsets": [r6(offsets[j]) for j in range(22)],
        "frames": frames,
    }

    duration_sec = round((T - 1) / max(float(fps), 1.0), 4) if T > 1 else 0.0
    stats: dict[str, Any] = {
        "frameCount": T,
        "fps": round(float(fps), 3),
        "durationSec": duration_sec,
        "appliedYawDeg": round(math.degrees(applied_yaw_rad), 2),
        "groundShiftM": round(ground_shift_y, 4),
        "travelMode": travel_mode,
        "pelvisXZSpanM": round(pelvis_xz_span, 4),
        "minPelvisYM": round(float(np.min(root_pos[:, 1])), 4),
        "maxPelvisYM": round(float(np.max(root_pos[:, 1])), 4),
        "meanFootContactRatio": {
            "leftHeel": round(float(np.mean(contacts[:, 0])), 3),
            "leftToe": round(float(np.mean(contacts[:, 1])), 3),
            "rightHeel": round(float(np.mean(contacts[:, 2])), 3),
            "rightToe": round(float(np.mean(contacts[:, 3])), 3),
        },
    }
    return soma_doc, stats


# ── Pure-PyTorch Compatibility Shims (Zero C++/CUDA Build on Colab / Blackwell) ──────────


def install_runtime_shims() -> None:
    """
    Provide pure-PyTorch `pytorch3d.transforms`, `pytorch3d.ops.knn`, `wis3d`, and `chumpy` shims
    ONLY when those optional packages are not installed. Keeps GVHMR running cleanly on any
    Python 3.10–3.13 + PyTorch 2.x CUDA environment without building C++ extensions.
    """
    try:
        import pytorch3d.transforms  # noqa: F401
        has_p3d = True
    except Exception:
        has_p3d = False

    if not has_p3d:
        import torch
        import torch.nn.functional as F

        def _sqrt_positive_part(x: torch.Tensor) -> torch.Tensor:
            ret = torch.zeros_like(x)
            pos = x > 0
            ret[pos] = torch.sqrt(x[pos])
            return ret

        def quaternion_to_matrix(quaternions: torch.Tensor) -> torch.Tensor:
            """Convert [w, x, y, z] quaternions (PyTorch3D convention) to (..., 3, 3) matrices."""
            r, i, j, k = torch.unbind(quaternions, -1)
            two_s = 2.0 / (quaternions * quaternions).sum(-1).clamp(min=1e-12)
            o = torch.stack(
                (
                    1 - two_s * (j * j + k * k),
                    two_s * (i * j - k * r),
                    two_s * (i * k + j * r),
                    two_s * (i * j + k * r),
                    1 - two_s * (i * i + k * k),
                    two_s * (j * k - i * r),
                    two_s * (i * k - j * r),
                    two_s * (j * k + i * r),
                    1 - two_s * (i * i + j * j),
                ),
                -1,
            )
            return o.reshape(quaternions.shape[:-1] + (3, 3))

        def standardize_quaternion(quaternions: torch.Tensor) -> torch.Tensor:
            return torch.where(quaternions[..., 0:1] < 0, -quaternions, quaternions)

        def matrix_to_quaternion(matrix: torch.Tensor) -> torch.Tensor:
            """Convert (..., 3, 3) rotation matrices to [w, x, y, z] quaternions."""
            batch_dim = matrix.shape[:-2]
            m00, m01, m02, m10, m11, m12, m20, m21, m22 = torch.unbind(
                matrix.reshape(batch_dim + (9,)), dim=-1
            )
            q_abs = _sqrt_positive_part(
                torch.stack(
                    [
                        1.0 + m00 + m11 + m22,
                        1.0 + m00 - m11 - m22,
                        1.0 - m00 + m11 - m22,
                        1.0 - m00 - m11 + m22,
                    ],
                    dim=-1,
                )
            )
            quat_by_rijk = torch.stack(
                [
                    torch.stack([q_abs[..., 0] ** 2, m21 - m12, m02 - m20, m10 - m01], dim=-1),
                    torch.stack([m21 - m12, q_abs[..., 1] ** 2, m10 + m01, m02 + m20], dim=-1),
                    torch.stack([m02 - m20, m10 + m01, q_abs[..., 2] ** 2, m12 + m21], dim=-1),
                    torch.stack([m10 - m01, m20 + m02, m21 + m12, q_abs[..., 3] ** 2], dim=-1),
                ],
                dim=-2,
            )
            flr = torch.tensor(0.1, dtype=q_abs.dtype, device=q_abs.device)
            quat_candidates = quat_by_rijk / (2.0 * q_abs[..., None].max(flr))
            out = quat_candidates[
                F.one_hot(q_abs.argmax(dim=-1), num_classes=4) > 0.5, :
            ].reshape(batch_dim + (4,))
            return standardize_quaternion(out)

        def axis_angle_to_quaternion(axis_angle: torch.Tensor) -> torch.Tensor:
            angles = torch.norm(axis_angle, p=2, dim=-1, keepdim=True)
            half_angles = angles * 0.5
            eps = 1e-6
            small = angles.abs() < eps
            sin_half_over_angles = torch.where(
                small,
                0.5 - (angles * angles) / 48.0,
                torch.sin(half_angles) / torch.where(small, torch.ones_like(angles), angles),
            )
            return torch.cat([torch.cos(half_angles), axis_angle * sin_half_over_angles], dim=-1)

        def axis_angle_to_matrix(axis_angle: torch.Tensor) -> torch.Tensor:
            return quaternion_to_matrix(axis_angle_to_quaternion(axis_angle))

        def quaternion_to_axis_angle(quaternions: torch.Tensor) -> torch.Tensor:
            norms = torch.norm(quaternions[..., 1:], p=2, dim=-1, keepdim=True)
            half_angles = torch.atan2(norms, quaternions[..., :1])
            angles = 2.0 * half_angles
            eps = 1e-6
            small = angles.abs() < eps
            sin_half_over_angles = torch.where(
                small,
                0.5 + angles * angles / 48.0,
                torch.sin(half_angles) / torch.where(small, torch.ones_like(angles), angles),
            )
            return quaternions[..., 1:] / sin_half_over_angles

        def matrix_to_axis_angle(matrix: torch.Tensor) -> torch.Tensor:
            return quaternion_to_axis_angle(matrix_to_quaternion(matrix))

        def rotation_6d_to_matrix(d6: torch.Tensor) -> torch.Tensor:
            a1, a2 = d6[..., :3], d6[..., 3:]
            b1 = F.normalize(a1, dim=-1)
            b2 = a2 - (b1 * a2).sum(-1, keepdim=True) * b1
            b2 = F.normalize(b2, dim=-1)
            b3 = torch.cross(b1, b2, dim=-1)
            return torch.stack((b1, b2, b3), dim=-2)

        def matrix_to_rotation_6d(matrix: torch.Tensor) -> torch.Tensor:
            return matrix[..., :2, :].clone().reshape(matrix.size()[:-2] + (6,))

        def _axis_rot(axis: str, angle: torch.Tensor) -> torch.Tensor:
            cos, sin = torch.cos(angle), torch.sin(angle)
            one, zero = torch.ones_like(angle), torch.zeros_like(angle)
            if axis == "X":
                flat = (one, zero, zero, zero, cos, -sin, zero, sin, cos)
            elif axis == "Y":
                flat = (cos, zero, sin, zero, one, zero, -sin, zero, cos)
            else:
                flat = (cos, -sin, zero, sin, cos, zero, zero, zero, one)
            return torch.stack(flat, -1).reshape(angle.shape + (3, 3))

        def euler_angles_to_matrix(euler_angles: torch.Tensor, convention: str) -> torch.Tensor:
            mats = [_axis_rot(c, euler_angles[..., i]) for i, c in enumerate(convention)]
            return torch.matmul(torch.matmul(mats[0], mats[1]), mats[2])

        def so3_exp_map(log_rot: torch.Tensor, eps: float = 0.0001) -> torch.Tensor:
            return axis_angle_to_matrix(log_rot)

        def so3_log_map(R: torch.Tensor, eps: float = 0.0001, cos_bound: float = 1e-4) -> torch.Tensor:
            return matrix_to_axis_angle(R)

        def quaternion_multiply(a: torch.Tensor, b: torch.Tensor) -> torch.Tensor:
            aw, ax, ay, az = torch.unbind(a, -1)
            bw, bx, by, bz = torch.unbind(b, -1)
            return torch.stack(
                (
                    aw * bw - ax * bx - ay * by - az * bz,
                    aw * bx + ax * bw + ay * bz - az * by,
                    aw * by - ax * bz + ay * bw + az * bx,
                    aw * bz + ax * by - ay * bx + az * bw,
                ),
                -1,
            )

        def quaternion_invert(quaternion: torch.Tensor) -> torch.Tensor:
            scaling = torch.tensor([1, -1, -1, -1], device=quaternion.device, dtype=quaternion.dtype)
            return quaternion * scaling

        def quaternion_apply(quaternion: torch.Tensor, point: torch.Tensor) -> torch.Tensor:
            real_parts = point.new_zeros(point.shape[:-1] + (1,))
            point_as_quat = torch.cat((real_parts, point), -1)
            out = quaternion_multiply(quaternion_multiply(quaternion, point_as_quat), quaternion_invert(quaternion))
            return out[..., 1:]

        def knn_points(p1: torch.Tensor, p2: torch.Tensor, K: int = 1, **_kwargs: Any) -> Any:
            dists = torch.cdist(p1, p2) ** 2
            vals, idx = torch.topk(dists, k=K, dim=-1, largest=False)
            return types.SimpleNamespace(dists=vals, idx=idx, knn=None)

        p3d = types.ModuleType("pytorch3d")
        p3d.__path__ = []  # mark as package so submodule imports resolve
        p3d_tf = types.ModuleType("pytorch3d.transforms")
        for fn in (
            quaternion_to_matrix,
            matrix_to_quaternion,
            standardize_quaternion,
            axis_angle_to_quaternion,
            axis_angle_to_matrix,
            quaternion_to_axis_angle,
            matrix_to_axis_angle,
            rotation_6d_to_matrix,
            matrix_to_rotation_6d,
            euler_angles_to_matrix,
            so3_exp_map,
            so3_log_map,
            quaternion_multiply,
            quaternion_invert,
            quaternion_apply,
        ):
            setattr(p3d_tf, fn.__name__, fn)
        p3d_ops = types.ModuleType("pytorch3d.ops")
        p3d_ops.__path__ = []
        p3d_knn = types.ModuleType("pytorch3d.ops.knn")
        p3d_knn.knn_points = knn_points  # type: ignore[attr-defined]
        p3d_ops.knn = p3d_knn  # type: ignore[attr-defined]
        p3d.transforms = p3d_tf  # type: ignore[attr-defined]
        p3d.ops = p3d_ops  # type: ignore[attr-defined]
        sys.modules["pytorch3d"] = p3d
        sys.modules["pytorch3d.transforms"] = p3d_tf
        sys.modules["pytorch3d.ops"] = p3d_ops
        sys.modules["pytorch3d.ops.knn"] = p3d_knn

        # Dynamic meta-path finder for non-inference pytorch3d.* submodules (renderer, structures, utils, ...)
        import importlib.abc
        import importlib.machinery

        def _noop_getattr(name: str) -> Any:
            if name.startswith("__") and name.endswith("__"):
                raise AttributeError(name)
            return type(name, (), {})

        class _P3DStubLoader(importlib.abc.Loader):
            def create_module(self, spec: Any) -> Any:
                mod = types.ModuleType(spec.name)
                mod.__path__ = []
                mod.__getattr__ = _noop_getattr  # type: ignore[attr-defined]
                return mod

            def exec_module(self, module: Any) -> None:
                pass

        class _P3DStubFinder(importlib.abc.MetaPathFinder):
            def find_spec(self, fullname: str, path: Any = None, target: Any = None) -> Any:
                if fullname.startswith("pytorch3d.") and fullname not in sys.modules:
                    return importlib.machinery.ModuleSpec(fullname, _P3DStubLoader(), is_package=True)
                return None

        sys.meta_path.append(_P3DStubFinder())

    # PyTorch 2.6+ defaults torch.load(..., weights_only=True), which breaks legacy GVHMR/ViTPose/YOLO checkpoints.
    try:
        import torch

        if not getattr(torch.load, "_vid2mot_patched", False):
            _orig_load = torch.load

            def _compat_load(*args: Any, **kwargs: Any) -> Any:
                kwargs.setdefault("weights_only", False)
                return _orig_load(*args, **kwargs)

            _compat_load._vid2mot_patched = True  # type: ignore[attr-defined]
            torch.load = _compat_load  # type: ignore[assignment]
    except Exception:
        pass

    # Optional wis3d / pycolmap stubs (only needed for debug viz or moving-cam SimpleVO)
    try:
        import wis3d  # noqa: F401
    except Exception:
        w = types.ModuleType("wis3d")

        class _NoopWis3D:
            def __init__(self, *args: Any, **kwargs: Any) -> None:
                pass

            def __getattr__(self, _name: str) -> Any:
                return lambda *a, **kw: None

        w.Wis3D = _NoopWis3D  # type: ignore[attr-defined]
        sys.modules["wis3d"] = w

    try:
        import pycolmap  # noqa: F401
    except Exception:
        pc = types.ModuleType("pycolmap")

        def _pc_getattr(name: str) -> Any:
            if name.startswith("__") and name.endswith("__"):
                raise AttributeError(name)
            return None

        pc.__getattr__ = _pc_getattr  # type: ignore[attr-defined]
        sys.modules["pycolmap"] = pc


# ── Video Trimming & GVHMR Inference ──────────────────────────────────────────────────────


def prepare_video_clip(
    video_path: Path,
    out_mp4: Path,
    *,
    start_sec: float = 0.0,
    end_sec: float | None = None,
    fps: float = 30.0,
) -> Path:
    """Trim and normalize input video to clean CFR H.264 MP4 at target FPS via ffmpeg."""
    cmd = ["ffmpeg", "-y", "-v", "error"]
    if start_sec > 0.0:
        cmd += ["-ss", f"{start_sec:.3f}"]
    cmd += ["-i", str(video_path)]
    if end_sec is not None and end_sec > start_sec:
        cmd += ["-t", f"{(end_sec - start_sec):.3f}"]
    cmd += [
        "-vf",
        f"fps={fps:.3f},scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "18",
        "-an",
        str(out_mp4),
    ]
    subprocess.run(cmd, check=True)
    return out_mp4


def resolve_gvhmr_repo(explicit_root: str | None) -> Path:
    candidates = []
    if explicit_root:
        candidates.append(Path(explicit_root).expanduser())
        candidates.append(Path(explicit_root).expanduser() / "repo")
    env_root = os.environ.get("VID2MOT_ROOT", "").strip()
    if env_root:
        candidates.append(Path(env_root).expanduser() / "repo")
        candidates.append(Path(env_root).expanduser())
    candidates += [
        Path("/mnt/den-nas-dev/gpu-lab/gvhmr/repo"),
        Path.home() / ".cache/asset-studio/gvhmr/repo",
    ]
    for c in candidates:
        if (c / "hmr4d").is_dir():
            return c.resolve()
    raise FileNotFoundError(
        "GVHMR repo not found. Run workers/py/motion_vid2mot/setup.sh or pass --gvhmr-root."
    )


def run_gvhmr_inference(
    video_mp4: Path,
    work_dir: Path,
    gvhmr_repo: Path,
    *,
    static_cam: bool = True,
    f_mm: int | None = None,
    render_overlay: bool = False,
) -> tuple[dict[str, np.ndarray], Path | None]:
    """Run GVHMR preprocess + DemoPL prediction directly in Python (zero pytorch3d renderer needed)."""
    install_runtime_shims()
    if str(gvhmr_repo) not in sys.path:
        sys.path.insert(0, str(gvhmr_repo))

    orig_cwd = os.getcwd()
    os.chdir(str(gvhmr_repo))
    try:
        import hydra
        import torch
        from hydra import compose, initialize_config_module
        from hmr4d.configs import register_store_gvhmr
        from hmr4d.model.gvhmr.gvhmr_pl_demo import DemoPL
        from hmr4d.utils.geo.hmr_cam import create_camera_sensor, estimate_K, get_bbx_xys_from_xyxy
        from hmr4d.utils.geo_transform import compute_cam_angvel
        from hmr4d.utils.net_utils import detach_to_cpu
        from hmr4d.utils.preproc import Extractor, SimpleVO, Tracker, VitPoseExtractor
        from hmr4d.utils.video_io_utils import get_video_lwh, read_video_np, save_video
        from hmr4d.utils.vis.cv2_utils import draw_coco17_skeleton_batch

        video_str = str(video_mp4)
        length, width, height = get_video_lwh(video_str)
        if length < 2:
            raise RuntimeError(f"Video {video_mp4} has fewer than 2 frames ({length})")

        with initialize_config_module(version_base="1.3", config_module="hmr4d.configs"):
            overrides = [
                f"video_name={video_mp4.stem}",
                f"static_cam={str(static_cam).lower()}",
                "verbose=false",
                "use_dpvo=false",
                f"output_root={work_dir}",
            ]
            if f_mm is not None:
                overrides.append(f"f_mm={int(f_mm)}")
            register_store_gvhmr()
            cfg = compose(config_name="demo", overrides=overrides)

        Path(cfg.output_dir).mkdir(parents=True, exist_ok=True)
        Path(cfg.preprocess_dir).mkdir(parents=True, exist_ok=True)

        # 1. Person tracking (YOLOv8x)
        tracker = Tracker()
        bbx_xyxy = tracker.get_one_track(video_str).float()
        bbx_xys = get_bbx_xys_from_xyxy(bbx_xyxy, base_enlarge=1.2).float()
        del tracker
        torch.cuda.empty_cache()

        # 2. 2D keypoints (ViTPose-H)
        vitpose_extractor = VitPoseExtractor()
        vitpose = vitpose_extractor.extract(video_str, bbx_xys)
        del vitpose_extractor
        torch.cuda.empty_cache()

        overlay_path: Path | None = None
        if render_overlay:
            vid_np = read_video_np(video_str)
            ov = draw_coco17_skeleton_batch(vid_np, vitpose, 0.4)
            overlay_path = work_dir / "vitpose_overlay.mp4"
            save_video(ov, str(overlay_path))

        # 3. HMR2 image features
        extractor = Extractor()
        vit_features = extractor.extract_video_features(video_str, bbx_xys)
        del extractor
        torch.cuda.empty_cache()

        # 4. Camera rotation (identity for static camera, else SimpleVO)
        if static_cam:
            R_w2c = torch.eye(3).repeat(length, 1, 1)
        else:
            simple_vo = SimpleVO(video_str, scale=0.5, step=8, method="sift", f_mm=f_mm)
            vo_results = simple_vo.compute()
            R_w2c = torch.from_numpy(vo_results[:, :3, :3])

        if f_mm is not None:
            K_fullimg = create_camera_sensor(width, height, f_mm)[2].repeat(length, 1, 1)
        else:
            K_fullimg = estimate_K(width, height).repeat(length, 1, 1)

        data = {
            "length": torch.tensor(length),
            "bbx_xys": bbx_xys,
            "kp2d": vitpose,
            "K_fullimg": K_fullimg,
            "cam_angvel": compute_cam_angvel(R_w2c),
            "f_imgseq": vit_features,
        }

        # 5. GVHMR world-grounded 3D motion prediction
        model: DemoPL = hydra.utils.instantiate(cfg.model, _recursive_=False)
        model.load_pretrained_model(cfg.ckpt_path)
        model = model.eval().cuda()
        with torch.no_grad():
            pred = model.predict(data, static_cam=static_cam)
        pred = detach_to_cpu(pred)
        torch.save(pred, work_dir / "hmr4d_results.pt")

        g = pred["smpl_params_global"]
        smpl_np = {
            "global_orient": g["global_orient"].detach().cpu().numpy().astype(np.float64),
            "body_pose": g["body_pose"].detach().cpu().numpy().astype(np.float64),
            "transl": g["transl"].detach().cpu().numpy().astype(np.float64),
            "betas": g["betas"].detach().cpu().numpy().astype(np.float64),
        }
        return smpl_np, overlay_path
    finally:
        os.chdir(orig_cwd)


def load_smpl_archive(path: Path) -> dict[str, np.ndarray]:
    """Load precomputed `smpl_params.npz` or GVHMR `hmr4d_results.pt`."""
    low = path.suffix.lower()
    if low == ".npz":
        z = np.load(str(path), allow_pickle=True)
        out = {
            "global_orient": np.asarray(z["global_orient"], dtype=np.float64),
            "body_pose": np.asarray(z["body_pose"], dtype=np.float64),
            "transl": np.asarray(z["transl"], dtype=np.float64),
        }
        if "betas" in z:
            out["betas"] = np.asarray(z["betas"], dtype=np.float64)
        return out
    import torch

    pred = torch.load(str(path), map_location="cpu", weights_only=False)
    g = pred["smpl_params_global"] if "smpl_params_global" in pred else pred
    out = {
        "global_orient": np.asarray(g["global_orient"], dtype=np.float64),
        "body_pose": np.asarray(g["body_pose"], dtype=np.float64),
        "transl": np.asarray(g["transl"], dtype=np.float64),
    }
    if "betas" in g:
        out["betas"] = np.asarray(g["betas"], dtype=np.float64)
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="GVHMR video-to-motion capture kernel")
    parser.add_argument("--manifest", required=True, help="Path to motion-capture-job/1 JSON")
    parser.add_argument("--out-dir", required=True, help="Output directory")
    parser.add_argument("--gvhmr-root", default=None, help="Path to GVHMR root or repo dir")
    parser.add_argument(
        "--from-smpl-npz",
        default=None,
        help="Offline/conversion mode: load precomputed smpl_params.npz or hmr4d_results.pt",
    )
    args = parser.parse_args(argv)

    t0 = time.time()
    manifest_path = Path(args.manifest).resolve()
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    with open(manifest_path, "r", encoding="utf-8") as f:
        job = json.load(f)

    clip_name = str(job.get("clipName") or "Captured_Motion").strip()
    safe_stem = "".join(c if (c.isalnum() or c in "-_") else "_" for c in clip_name) or "captured"
    fps = float(job.get("fps") or 30.0)
    static_cam = bool(job.get("staticCamera", True))
    start_sec = float(job.get("startSec") or 0.0)
    end_sec_raw = job.get("endSec")
    end_sec = float(end_sec_raw) if end_sec_raw is not None else None
    smooth_hz = float(job.get("smoothCutoffHz", 8.0))
    align_facing = str(job.get("alignFacing", "+Z"))
    yaw_offset_deg = float(job.get("yawOffsetDeg", 0.0))
    ground_clearance = float(job.get("groundClearanceM", 0.03))
    contact_height = float(job.get("contactHeightM", 0.08))
    contact_speed = float(job.get("contactSpeedMps", 0.18))
    center_mode = str(job.get("centerMode", "auto"))
    f_mm_raw = job.get("focalLengthMm")
    f_mm = int(f_mm_raw) if f_mm_raw is not None else None
    render_overlay = bool(job.get("renderOverlay", False))

    overlay_path: Path | None = None
    smplx_npz_path: Path | None = None

    if args.from_smpl_npz:
        smpl_np = load_smpl_archive(Path(args.from_smpl_npz).resolve())
        total_frames = smpl_np["global_orient"].shape[0]
        i0 = max(0, min(total_frames - 1, round(start_sec * fps))) if start_sec > 0.0 else 0
        i1 = max(i0 + 2, min(total_frames, round(end_sec * fps) + 1)) if (end_sec is not None and end_sec > start_sec) else total_frames
        if i0 > 0 or i1 < total_frames:
            for k in ("global_orient", "body_pose", "transl"):
                smpl_np[k] = smpl_np[k][i0:i1]
            if "betas" in smpl_np and smpl_np["betas"].ndim == 2 and smpl_np["betas"].shape[0] == total_frames:
                smpl_np["betas"] = smpl_np["betas"][i0:i1]
    else:
        video_raw = str(job.get("videoPath") or "").strip()
        if not video_raw:
            raise ValueError("manifest missing videoPath")
        video_path = Path(video_raw)
        if not video_path.is_absolute():
            video_path = (manifest_path.parent / video_path).resolve()
        if not video_path.is_file():
            raise FileNotFoundError(f"video not found: {video_path}")

        gvhmr_repo = resolve_gvhmr_repo(args.gvhmr_root)
        cand_smplx = gvhmr_repo / "inputs/checkpoints/body_models/smplx/SMPLX_NEUTRAL.npz"
        if cand_smplx.is_file():
            smplx_npz_path = cand_smplx

        trimmed_mp4 = out_dir / f"{safe_stem}_input.mp4"
        prepare_video_clip(video_path, trimmed_mp4, start_sec=start_sec, end_sec=end_sec, fps=fps)
        smpl_np, overlay_path = run_gvhmr_inference(
            trimmed_mp4,
            out_dir / "gvhmr_work",
            gvhmr_repo,
            static_cam=static_cam,
            f_mm=f_mm,
            render_overlay=render_overlay,
        )

    # Save portable NumPy SMPL archive
    smpl_npz_out = out_dir / f"{safe_stem}.smpl.npz"
    np.savez_compressed(str(smpl_npz_out), **smpl_np)

    rest_offsets = None
    if smplx_npz_path is not None:
        betas_arr = smpl_np.get("betas")
        mean_betas = np.mean(betas_arr, axis=0) if (betas_arr is not None and betas_arr.ndim == 2) else betas_arr
        rest_offsets = extract_smplx_rest_offsets(smplx_npz_path, mean_betas)

    soma_doc, stats = smpl_params_to_soma_motion(
        smpl_np["global_orient"],
        smpl_np["body_pose"],
        smpl_np["transl"],
        fps=fps,
        clip_name=clip_name,
        rest_offsets=rest_offsets,
        smooth_cutoff_hz=smooth_hz,
        align_facing=align_facing,
        yaw_offset_deg=yaw_offset_deg,
        ground_clearance_m=ground_clearance,
        contact_height_m=contact_height,
        contact_speed_mps=contact_speed,
        center_mode=center_mode,
    )

    soma_out = out_dir / f"{safe_stem}.soma.json"
    with open(soma_out, "w", encoding="utf-8") as f:
        json.dump(soma_doc, f)

    result_doc: dict[str, Any] = {
        "schema": "motion-capture-result/1",
        "jobId": job.get("jobId") or safe_stem,
        "backend": "gvhmr",
        "skeleton": "smplx-22",
        "clipName": clip_name,
        "ok": True,
        "somaJsonPath": soma_out.name,
        "smplNpzPath": smpl_npz_out.name,
        "elapsedSec": round(time.time() - t0, 2),
        "stats": stats,
    }
    if overlay_path is not None and overlay_path.is_file():
        dst_ov = out_dir / f"{safe_stem}_overlay.mp4"
        if overlay_path.resolve() != dst_ov.resolve():
            shutil.copy2(overlay_path, dst_ov)
        result_doc["overlayVideoPath"] = dst_ov.name

    result_path = out_dir / "result.json"
    with open(result_path, "w", encoding="utf-8") as f:
        json.dump(result_doc, f, indent=2)

    print(json.dumps(result_doc))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
