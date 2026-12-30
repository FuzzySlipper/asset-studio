#!/usr/bin/env python3
"""
Unified motion I/O & finger re-composition helpers for the Step 3 Physics Lab.

Reads:
  - Kimodo SOMA-77 `.npz` (`posed_joints`, `local_rot_mats`, `global_rot_mats`, `foot_contacts`)
  - SOMA-77 / SOMA-30 `.bvh`
  - `soma-motion/1` `.soma.json`
  - Parahuman (`mpfb-123`) / Mixamo `.glb` (pure Python glTF parser + FK; zero Blender)

Writes:
  - `soma-motion/1` `.soma.json` (Y-up, ready for `studio motion retarget`)
  - Finger-preserving SOMA-77 `.bvh` (overlays 23 physics-simulated body joints onto a
    Kimodo SOMA-77 `.bvh` template so articulated finger poses survive 23-joint tracking)
"""
from __future__ import annotations

import json
import math
import re
import struct
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from scipy.spatial.transform import Rotation

# Canonical 23-body SOMA ordering (matches ProtoMotions `soma23_humanoid.xml`)
SOMA23_NAMES: list[str] = [
    "Hips",
    "Spine1",
    "Spine2",
    "Chest",
    "Neck1",
    "Neck2",
    "Head",
    "LeftShoulder",
    "LeftArm",
    "LeftForeArm",
    "LeftHand",
    "RightShoulder",
    "RightArm",
    "RightForeArm",
    "RightHand",
    "LeftLeg",
    "LeftShin",
    "LeftFoot",
    "LeftToeBase",
    "RightLeg",
    "RightShin",
    "RightFoot",
    "RightToeBase",
]

SOMA23_PARENTS: list[int] = [
    -1,  # 0  Hips
    0,   # 1  Spine1
    1,   # 2  Spine2
    2,   # 3  Chest
    3,   # 4  Neck1
    4,   # 5  Neck2
    5,   # 6  Head
    3,   # 7  LeftShoulder
    7,   # 8  LeftArm
    8,   # 9  LeftForeArm
    9,   # 10 LeftHand
    3,   # 11 RightShoulder
    11,  # 12 RightArm
    12,  # 13 RightForeArm
    13,  # 14 RightHand
    0,   # 15 LeftLeg
    15,  # 16 LeftShin
    16,  # 17 LeftFoot
    17,  # 18 LeftToeBase
    0,   # 19 RightLeg
    19,  # 20 RightShin
    20,  # 21 RightFoot
    21,  # 22 RightToeBase
]

# Full 77-joint Kimodo SOMA ordering (matches `kimodo/skeleton/definitions.py` & `SOMASKEL77_BONE_NAMES`)
SOMASKEL77_NAMES: list[str] = [
    "Hips", "Spine1", "Spine2", "Chest", "Neck1", "Neck2", "Head", "HeadEnd", "Jaw",
    "LeftEye", "RightEye",
    "LeftShoulder", "LeftArm", "LeftForeArm", "LeftHand",
    "LeftHandThumb1", "LeftHandThumb2", "LeftHandThumb3", "LeftHandThumbEnd",
    "LeftHandIndex1", "LeftHandIndex2", "LeftHandIndex3", "LeftHandIndex4", "LeftHandIndexEnd",
    "LeftHandMiddle1", "LeftHandMiddle2", "LeftHandMiddle3", "LeftHandMiddle4", "LeftHandMiddleEnd",
    "LeftHandRing1", "LeftHandRing2", "LeftHandRing3", "LeftHandRing4", "LeftHandRingEnd",
    "LeftHandPinky1", "LeftHandPinky2", "LeftHandPinky3", "LeftHandPinky4", "LeftHandPinkyEnd",
    "RightShoulder", "RightArm", "RightForeArm", "RightHand",
    "RightHandThumb1", "RightHandThumb2", "RightHandThumb3", "RightHandThumbEnd",
    "RightHandIndex1", "RightHandIndex2", "RightHandIndex3", "RightHandIndex4", "RightHandIndexEnd",
    "RightHandMiddle1", "RightHandMiddle2", "RightHandMiddle3", "RightHandMiddle4", "RightHandMiddleEnd",
    "RightHandRing1", "RightHandRing2", "RightHandRing3", "RightHandRing4", "RightHandRingEnd",
    "RightHandPinky1", "RightHandPinky2", "RightHandPinky3", "RightHandPinky4", "RightHandPinkyEnd",
    "LeftLeg", "LeftShin", "LeftFoot", "LeftToeBase", "LeftToeEnd",
    "RightLeg", "RightShin", "RightFoot", "RightToeBase", "RightToeEnd",
]

# Map Parahuman (`mpfb-123`) and Mixamo bone names -> canonical SOMA23 name
BONE_ALIASES_TO_SOMA23: dict[str, str] = {
    # Exact SOMA
    **{n.lower(): n for n in SOMA23_NAMES},
    # MPFB2 / Parahuman (`mpfb-123`)
    "pelvis": "Hips",
    "spine_01": "Spine1",
    "spine_02": "Spine2",
    "spine_03": "Chest",
    "spine_04": "Chest",
    "neck_01": "Neck1",
    "neck_02": "Neck2",
    "head": "Head",
    "clavicle_l": "LeftShoulder",
    "upperarm_l": "LeftArm",
    "lowerarm_l": "LeftForeArm",
    "hand_l": "LeftHand",
    "clavicle_r": "RightShoulder",
    "upperarm_r": "RightArm",
    "lowerarm_r": "RightForeArm",
    "hand_r": "RightHand",
    "thigh_l": "LeftLeg",
    "calf_l": "LeftShin",
    "foot_l": "LeftFoot",
    "ball_l": "LeftToeBase",
    "thigh_r": "RightLeg",
    "calf_r": "RightShin",
    "foot_r": "RightFoot",
    "ball_r": "RightToeBase",
    # Mixamo
    "mixamorig:hips": "Hips",
    "mixamorig:spine": "Spine1",
    "mixamorig:spine1": "Spine2",
    "mixamorig:spine2": "Chest",
    "mixamorig:neck": "Neck1",
    "mixamorig:head": "Head",
    "mixamorig:leftshoulder": "LeftShoulder",
    "mixamorig:leftarm": "LeftArm",
    "mixamorig:leftforearm": "LeftForeArm",
    "mixamorig:lefthand": "LeftHand",
    "mixamorig:rightshoulder": "RightShoulder",
    "mixamorig:rightarm": "RightArm",
    "mixamorig:rightforearm": "RightForeArm",
    "mixamorig:righthand": "RightHand",
    "mixamorig:leftupleg": "LeftLeg",
    "mixamorig:leftleg": "LeftShin",
    "mixamorig:leftfoot": "LeftFoot",
    "mixamorig:lefttoebase": "LeftToeBase",
    "mixamorig:rightupleg": "RightLeg",
    "mixamorig:rightleg": "RightShin",
    "mixamorig:rightfoot": "RightFoot",
    "mixamorig:righttoebase": "RightToeBase",
    # MotionBricks SOMA-30 aliases
    "leftupleg": "LeftLeg",
    "rightupleg": "RightLeg",
}

# Reasonable default adult SOMA23 rest offsets in meters (Y-up, +Z forward) when unavailable
DEFAULT_SOMA23_REST_OFFSETS_YUP: np.ndarray = np.array(
    [
        [0.0, 0.96, 0.0],       # Hips
        [0.0, 0.10, 0.0],       # Spine1
        [0.0, 0.13, 0.0],       # Spine2
        [0.0, 0.15, 0.0],       # Chest
        [0.0, 0.16, 0.0],       # Neck1
        [0.0, 0.06, 0.0],       # Neck2
        [0.0, 0.07, 0.0],       # Head
        [0.06, 0.11, 0.0],      # LeftShoulder
        [0.12, 0.0, 0.0],       # LeftArm
        [0.28, 0.0, 0.0],       # LeftForeArm
        [0.25, 0.0, 0.0],       # LeftHand
        [-0.06, 0.11, 0.0],     # RightShoulder
        [-0.12, 0.0, 0.0],      # RightArm
        [-0.28, 0.0, 0.0],      # RightForeArm
        [-0.25, 0.0, 0.0],      # RightHand
        [0.10, -0.05, 0.0],     # LeftLeg
        [0.0, -0.43, 0.0],      # LeftShin
        [0.0, -0.40, 0.0],      # LeftFoot
        [0.0, -0.06, 0.13],     # LeftToeBase
        [-0.10, -0.05, 0.0],    # RightLeg
        [0.0, -0.43, 0.0],      # RightShin
        [0.0, -0.40, 0.0],      # RightFoot
        [0.0, -0.06, 0.13],     # RightToeBase
    ],
    dtype=np.float64,
)


@dataclass
class CanonicalSoma23Clip:
    """Unified Y-up (+Y up, meters) 23-body SOMA trajectory for physics audit & tracking."""

    name: str
    fps: float
    source_format: str
    joint_names: list[str]
    parents: list[int]
    rest_offsets: np.ndarray            # (23, 3) meters, Y-up
    global_pos: np.ndarray              # (T, 23, 3) meters, Y-up
    global_quats_xyzw: np.ndarray       # (T, 23, 4) scalar-last, Y-up
    local_quats_xyzw: np.ndarray        # (T, 23, 4) scalar-last, Y-up
    foot_contacts: np.ndarray | None = None  # (T, 4) [l_heel, l_toe, r_heel, r_toe]


def _normalize_quats(q: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(q, axis=-1, keepdims=True)
    norms = np.where(norms < 1e-12, 1.0, norms)
    out = q / norms
    # Ensure hemisphere continuity along time axis when 3D (T, J, 4)
    if out.ndim == 3 and out.shape[0] > 1:
        for t in range(1, out.shape[0]):
            dots = np.sum(out[t] * out[t - 1], axis=-1)
            flip = dots < 0.0
            if np.any(flip):
                out[t, flip] *= -1.0
    return out


def _local_from_global(global_quats_xyzw: np.ndarray, parents: list[int]) -> np.ndarray:
    T, J, _ = global_quats_xyzw.shape
    local = np.zeros_like(global_quats_xyzw)
    for j in range(J):
        p = parents[j]
        if p < 0:
            local[:, j] = global_quats_xyzw[:, j]
        else:
            r_p = Rotation.from_quat(global_quats_xyzw[:, p])
            r_c = Rotation.from_quat(global_quats_xyzw[:, j])
            local[:, j] = (r_p.inv() * r_c).as_quat()
    return _normalize_quats(local)


def _global_from_local(
    root_pos: np.ndarray,
    local_quats_xyzw: np.ndarray,
    rest_offsets: np.ndarray,
    parents: list[int],
) -> tuple[np.ndarray, np.ndarray]:
    T, J, _ = local_quats_xyzw.shape
    g_pos = np.zeros((T, J, 3), dtype=np.float64)
    g_quat = np.zeros((T, J, 4), dtype=np.float64)
    for j in range(J):
        p = parents[j]
        if p < 0:
            g_pos[:, j] = root_pos
            g_quat[:, j] = local_quats_xyzw[:, j]
        else:
            r_p = Rotation.from_quat(g_quat[:, p])
            r_l = Rotation.from_quat(local_quats_xyzw[:, j])
            g_quat[:, j] = (r_p * r_l).as_quat()
            g_pos[:, j] = g_pos[:, p] + r_p.apply(rest_offsets[j])
    return g_pos, _normalize_quats(g_quat)


# ── BVH Parser & Finger-Preserving Writer ────────────────────────────────────────────────────

@dataclass
class BvhJoint:
    name: str
    parent: int
    offset: np.ndarray  # raw units
    channels: list[str]
    channel_start: int


@dataclass
class ParsedBvh:
    joints: list[BvhJoint]
    fps: float
    frames: np.ndarray  # (T, C)
    unit_scale: float   # 0.01 if cm else 1.0
    header_lines: list[str]


def parse_bvh(path: Path) -> ParsedBvh:
    lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    joints: list[BvhJoint] = []
    stack: list[int] = []
    chan_cursor = 0
    in_end_site = False
    motion_idx = -1

    for idx, raw in enumerate(lines):
        tok = raw.strip()
        if not tok:
            continue
        if tok == "MOTION":
            motion_idx = idx
            break
        parts = tok.split()
        head = parts[0]
        if head in ("ROOT", "JOINT"):
            parent = stack[-1] if stack else -1
            joints.append(
                BvhJoint(
                    name=parts[1],
                    parent=parent,
                    offset=np.zeros(3, dtype=np.float64),
                    channels=[],
                    channel_start=chan_cursor,
                )
            )
            stack.append(len(joints) - 1)
            in_end_site = False
        elif head == "End" and len(parts) > 1 and parts[1] == "Site":
            in_end_site = True
            stack.append(-999)
        elif head == "OFFSET" and not in_end_site and stack and stack[-1] >= 0:
            joints[stack[-1]].offset = np.array([float(parts[1]), float(parts[2]), float(parts[3])], dtype=np.float64)
        elif head == "CHANNELS" and not in_end_site and stack and stack[-1] >= 0:
            n_ch = int(parts[1])
            chans = parts[2 : 2 + n_ch]
            joints[stack[-1]].channels = chans
            joints[stack[-1]].channel_start = chan_cursor
            chan_cursor += n_ch
        elif head == "}":
            if stack:
                popped = stack.pop()
                if popped == -999:
                    in_end_site = False

    if motion_idx < 0:
        raise ValueError(f"BVH missing MOTION section: {path}")

    header_lines = lines[: motion_idx + 1]
    frame_time = 1.0 / 30.0
    data_start = motion_idx + 1
    for i in range(motion_idx + 1, min(len(lines), motion_idx + 8)):
        s = lines[i].strip()
        if s.startswith("Frame Time:"):
            frame_time = float(s.split(":", 1)[1].strip())
            data_start = i + 1
            break
        if s.startswith("Frames:"):
            data_start = i + 1

    rows = []
    for raw in lines[data_start:]:
        s = raw.strip()
        if not s:
            continue
        vals = [float(x) for x in s.split()]
        if len(vals) >= chan_cursor:
            rows.append(vals[:chan_cursor])

    frames = np.asarray(rows, dtype=np.float64)
    if frames.ndim != 2 or frames.shape[0] == 0:
        raise ValueError(f"BVH has no motion frames: {path}")

    # Auto-detect cm vs m from any joint offset magnitude or root/Hips Y translation
    # (Kimodo SOMA-77 BVH has a dummy `ROOT Root` with 0 offset and `JOINT Hips` at Y=100 cm!)
    max_y = max((abs(float(j.offset[1])) for j in joints), default=0.0)
    for j in joints:
        if "Yposition" in j.channels:
            yi = j.channel_start + j.channels.index("Yposition")
            max_y = max(max_y, float(np.median(np.abs(frames[:, yi]))))
    unit_scale = 0.01 if max_y > 5.0 else 1.0
    fps = round(1.0 / max(1e-6, frame_time), 3)
    return ParsedBvh(joints=joints, fps=fps, frames=frames, unit_scale=unit_scale, header_lines=header_lines)


def _bvh_rot_seq(channels: list[str]) -> tuple[str, list[int]]:
    axes = ""
    idxs = []
    for ci, ch in enumerate(channels):
        if ch.endswith("rotation"):
            axes += ch[0].upper()
            idxs.append(ci)
    return axes, idxs


def _eval_bvh_fk(bvh: ParsedBvh) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    T = bvh.frames.shape[0]
    J = len(bvh.joints)
    scale = bvh.unit_scale
    l_quat = np.zeros((T, J, 4), dtype=np.float64)
    l_quat[:, :, 3] = 1.0
    g_pos = np.zeros((T, J, 3), dtype=np.float64)
    g_quat = np.zeros((T, J, 4), dtype=np.float64)
    g_quat[:, :, 3] = 1.0

    for j, jnt in enumerate(bvh.joints):
        axes, idxs = _bvh_rot_seq(jnt.channels)
        if axes:
            ang = bvh.frames[:, [jnt.channel_start + ci for ci in idxs]]
            # BVH intrinsic Euler order matches scipy uppercase axes!
            l_quat[:, j] = Rotation.from_euler(axes, ang, degrees=True).as_quat()
        if jnt.parent < 0:
            pos = np.tile(jnt.offset * scale, (T, 1))
            for ax_i, name in enumerate(("Xposition", "Yposition", "Zposition")):
                if name in jnt.channels:
                    ci = jnt.channel_start + jnt.channels.index(name)
                    pos[:, ax_i] = bvh.frames[:, ci] * scale
            g_pos[:, j] = pos
            g_quat[:, j] = l_quat[:, j]
        else:
            p = jnt.parent
            rp = Rotation.from_quat(g_quat[:, p])
            rl = Rotation.from_quat(l_quat[:, j])
            g_quat[:, j] = (rp * rl).as_quat()
            local_t = np.tile(jnt.offset * scale, (T, 1))
            for ax_i, name in enumerate(("Xposition", "Yposition", "Zposition")):
                if name in jnt.channels:
                    ci = jnt.channel_start + jnt.channels.index(name)
                    local_t[:, ax_i] = bvh.frames[:, ci] * scale
            g_pos[:, j] = g_pos[:, p] + rp.apply(local_t)

    return g_pos, _normalize_quats(g_quat), _normalize_quats(l_quat)


def load_bvh_as_soma23(path: Path) -> CanonicalSoma23Clip:
    bvh = parse_bvh(path)
    g_pos_all, g_quat_all, _ = _eval_bvh_fk(bvh)
    T = g_pos_all.shape[0]
    name_to_idx: dict[str, int] = {}
    for i, jnt in enumerate(bvh.joints):
        canon = BONE_ALIASES_TO_SOMA23.get(jnt.name.lower())
        if canon and canon not in name_to_idx:
            name_to_idx[canon] = i

    g_pos = np.zeros((T, 23, 3), dtype=np.float64)
    g_quat = np.zeros((T, 23, 4), dtype=np.float64)
    g_quat[:, :, 3] = 1.0
    rest_offsets = DEFAULT_SOMA23_REST_OFFSETS_YUP.copy()

    # Compute world rest positions of BVH joints to derive accurate SOMA23 parent offsets
    bvh_rest_w = np.zeros((len(bvh.joints), 3), dtype=np.float64)
    for i, jnt in enumerate(bvh.joints):
        if jnt.parent < 0:
            bvh_rest_w[i] = jnt.offset * bvh.unit_scale
        else:
            bvh_rest_w[i] = bvh_rest_w[jnt.parent] + jnt.offset * bvh.unit_scale

    for j, name in enumerate(SOMA23_NAMES):
        src_i = name_to_idx.get(name)
        if src_i is not None:
            g_pos[:, j] = g_pos_all[:, src_i]
            g_quat[:, j] = g_quat_all[:, src_i]
            p = SOMA23_PARENTS[j]
            if p < 0:
                rest_offsets[j] = bvh_rest_w[src_i]
            elif SOMA23_NAMES[p] in name_to_idx:
                rest_offsets[j] = bvh_rest_w[src_i] - bvh_rest_w[name_to_idx[SOMA23_NAMES[p]]]
        else:
            p = SOMA23_PARENTS[j]
            if p >= 0:
                rp = Rotation.from_quat(g_quat[:, p])
                g_pos[:, j] = g_pos[:, p] + rp.apply(rest_offsets[j])
                g_quat[:, j] = g_quat[:, p]

    g_quat = _normalize_quats(g_quat)
    l_quat = _local_from_global(g_quat, SOMA23_PARENTS)
    return CanonicalSoma23Clip(
        name=path.stem,
        fps=bvh.fps,
        source_format="bvh",
        joint_names=list(SOMA23_NAMES),
        parents=list(SOMA23_PARENTS),
        rest_offsets=rest_offsets,
        global_pos=g_pos,
        global_quats_xyzw=g_quat,
        local_quats_xyzw=l_quat,
    )


def write_bvh_with_preserved_fingers(
    template_bvh_path: Path,
    tracked_clip: CanonicalSoma23Clip,
    out_bvh_path: Path,
    tpose_global_offsets_77: np.ndarray | None = None,
) -> dict[str, Any]:
    """
    Overlays the 23 physics-simulated SOMA body joints from `tracked_clip` onto a full
    77-joint Kimodo SOMA `.bvh` template while keeping all articulated finger, thumb,
    and face joint local rotations untouched!

    If `tpose_global_offsets_77` (`(77, 3, 3)` from ProtoMotions `standard_t_pose_global_offsets_rots.p`)
    is provided, converts `tracked_clip`'s T-pose global orientations back into the BVH template's
    native bone-axis zero-pose convention via `R_bvh = R_tpose @ offsets`.
    """
    bvh = parse_bvh(template_bvh_path)
    T_src = bvh.frames.shape[0]
    T_trk = tracked_clip.global_pos.shape[0]
    T = min(T_src, T_trk) if T_src > 0 else T_trk
    frames_out = bvh.frames[:T].copy()
    inv_scale = 1.0 / bvh.unit_scale

    # Build lookup from canonical SOMA23 name -> tracked global quats & root pos
    soma_idx = {name: i for i, name in enumerate(SOMA23_NAMES)}
    soma77_idx = {name: i for i, name in enumerate(SOMASKEL77_NAMES)}

    # Also precompute source BVH global quats for non-body joints (e.g. if a parent is skipped)
    _, src_g_quat, _ = _eval_bvh_fk(bvh)
    src_g_quat = src_g_quat[:T]

    # Walk BVH hierarchy in topological order so every tracked body joint's local rotation
    # is computed relative to its actual BVH parent's updated global rotation!
    updated_g_quat = src_g_quat.copy()
    overwritten_joints: list[str] = []
    preserved_finger_joints: list[str] = []

    for j, jnt in enumerate(bvh.joints):
        canon = BONE_ALIASES_TO_SOMA23.get(jnt.name.lower())
        if canon in soma_idx:
            si = soma_idx[canon]
            g_q = tracked_clip.global_quats_xyzw[:T, si]
            if tpose_global_offsets_77 is not None and canon in soma77_idx:
                off_mat = tpose_global_offsets_77[soma77_idx[canon]]
                # Inverse of `new_global = old_global @ offsets^T` -> `old_global = new_global @ offsets`
                g_mats = Rotation.from_quat(g_q).as_matrix() @ off_mat
                g_q = Rotation.from_matrix(g_mats).as_quat()
            updated_g_quat[:, j] = g_q
            if canon == "Hips":
                # Write root translation on Hips whether Hips is ROOT or child of a dummy `Root` node
                root_p = tracked_clip.global_pos[:T, 0] * inv_scale
                if jnt.parent >= 0:
                    r_p_root = Rotation.from_quat(updated_g_quat[:, jnt.parent])
                    root_p = r_p_root.inv().apply(root_p)
                for ax_i, ch_name in enumerate(("Xposition", "Yposition", "Zposition")):
                    if ch_name in jnt.channels:
                        ci = jnt.channel_start + jnt.channels.index(ch_name)
                        frames_out[:, ci] = root_p[:, ax_i]
            if jnt.parent < 0:
                l_q = g_q
            else:
                r_p = Rotation.from_quat(updated_g_quat[:, jnt.parent])
                l_q = (r_p.inv() * Rotation.from_quat(g_q)).as_quat()

            axes, idxs = _bvh_rot_seq(jnt.channels)
            if axes:
                eul = Rotation.from_quat(l_q).as_euler(axes, degrees=True)
                for k, ci in enumerate(idxs):
                    frames_out[:, jnt.channel_start + ci] = eul[:, k]
            overwritten_joints.append(jnt.name)
        else:
            # Keep original local Euler channels intact (fingers, metacarpals, eyes, jaw)!
            if jnt.parent >= 0:
                axes, idxs = _bvh_rot_seq(jnt.channels)
                if axes:
                    ang = frames_out[:, [jnt.channel_start + ci for ci in idxs]]
                    rl = Rotation.from_euler(axes, ang, degrees=True)
                    updated_g_quat[:, j] = (Rotation.from_quat(updated_g_quat[:, jnt.parent]) * rl).as_quat()
                else:
                    updated_g_quat[:, j] = updated_g_quat[:, jnt.parent]
            if any(tok in jnt.name.lower() for tok in ("thumb", "index", "middle", "ring", "pinky")):
                preserved_finger_joints.append(jnt.name)

    frame_time = 1.0 / max(1.0, float(tracked_clip.fps))
    out_lines = list(bvh.header_lines)
    out_lines.append(f"Frames: {T}")
    out_lines.append(f"Frame Time: {frame_time:.6f}")
    for row in frames_out:
        out_lines.append(" ".join(f"{v:.6f}" for v in row))

    out_bvh_path.parent.mkdir(parents=True, exist_ok=True)
    out_bvh_path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")
    return {
        "frames": T,
        "overwrittenBodyJoints": len(overwritten_joints),
        "preservedFingerJoints": len(preserved_finger_joints),
    }


# ── Kimodo NPZ Loader ────────────────────────────────────────────────────────────────────────

def load_kimodo_npz_as_soma23(path: Path, fps: float = 30.0) -> CanonicalSoma23Clip:
    data = np.load(path, allow_pickle=True)
    posed = np.asarray(data["posed_joints"], dtype=np.float64)
    if posed.ndim == 4:
        posed = posed[0]
    g_mats = np.asarray(data["global_rot_mats"], dtype=np.float64) if "global_rot_mats" in data else None
    if g_mats is not None and g_mats.ndim == 5:
        g_mats = g_mats[0]
    T, J, _ = posed.shape

    if J == 77:
        idx_map = {name: i for i, name in enumerate(SOMASKEL77_NAMES)}
        sel = [idx_map[n] for n in SOMA23_NAMES]
    elif J == 23:
        sel = list(range(23))
    else:
        raise ValueError(f"Unsupported Kimodo NPZ joint count {J} in {path} (expected 77 or 23)")

    g_pos = posed[:, sel, :]
    if g_mats is not None:
        g_sel = g_mats[:, sel, :, :]
        g_quat = Rotation.from_matrix(g_sel.reshape(-1, 3, 3)).as_quat().reshape(T, 23, 4)
        g_quat = _normalize_quats(g_quat)
        l_quat = _local_from_global(g_quat, SOMA23_PARENTS)
    else:
        l_mats = np.asarray(data["local_rot_mats"], dtype=np.float64)
        if l_mats.ndim == 5:
            l_mats = l_mats[0]
        l_sel = l_mats[:, sel, :, :]
        l_quat = Rotation.from_matrix(l_sel.reshape(-1, 3, 3)).as_quat().reshape(T, 23, 4)
        l_quat = _normalize_quats(l_quat)
        _, g_quat = _global_from_local(g_pos[:, 0], l_quat, DEFAULT_SOMA23_REST_OFFSETS_YUP, SOMA23_PARENTS)

    # Estimate rest offsets from frame-0 bone lengths along neutral direction
    rest_offsets = DEFAULT_SOMA23_REST_OFFSETS_YUP.copy()
    for j in range(23):
        p = SOMA23_PARENTS[j]
        if p >= 0:
            r_p0 = Rotation.from_quat(g_quat[0, p])
            rest_offsets[j] = r_p0.inv().apply(g_pos[0, j] - g_pos[0, p])
        else:
            rest_offsets[j] = g_pos[0, 0]

    fc = None
    if "foot_contacts" in data:
        raw_fc = np.asarray(data["foot_contacts"], dtype=np.float64)
        if raw_fc.ndim == 3:
            raw_fc = raw_fc[0]
        if raw_fc.shape == (T, 4):
            fc = raw_fc

    return CanonicalSoma23Clip(
        name=path.stem,
        fps=float(data["fps"]) if "fps" in data else fps,
        source_format="kimodo-npz",
        joint_names=list(SOMA23_NAMES),
        parents=list(SOMA23_PARENTS),
        rest_offsets=rest_offsets,
        global_pos=g_pos,
        global_quats_xyzw=g_quat,
        local_quats_xyzw=l_quat,
        foot_contacts=fc,
    )


# ── `soma-motion/1` Loader & Writer ──────────────────────────────────────────────────────────

def load_soma_json_as_soma23(path: Path) -> CanonicalSoma23Clip:
    doc = json.loads(path.read_text(encoding="utf-8"))
    if doc.get("schema") != "soma-motion/1":
        raise ValueError(f"Expected soma-motion/1 in {path}, got {doc.get('schema')!r}")
    fps = float(doc.get("fps") or 30.0)
    names = list(doc.get("jointNames") or [])
    frames = doc.get("frames") or []
    T = len(frames)
    if T == 0:
        raise ValueError(f"Empty frames in {path}")

    rest_raw = np.asarray(doc.get("restOffsets") or [], dtype=np.float64)
    parents_raw = list(doc.get("parentIndices") or doc.get("parents") or [])

    name_to_src: dict[str, int] = {}
    for i, n in enumerate(names):
        canon = BONE_ALIASES_TO_SOMA23.get(str(n).lower())
        if canon and canon not in name_to_src:
            name_to_src[canon] = i

    g_quat = np.zeros((T, 23, 4), dtype=np.float64)
    g_quat[:, :, 3] = 1.0
    root_pos = np.zeros((T, 3), dtype=np.float64)
    fc = np.zeros((T, 4), dtype=np.float64)
    has_fc = False

    for t, fr in enumerate(frames):
        rp = fr.get("rootPos") or [0.0, 0.95, 0.0]
        root_pos[t] = [float(rp[0]), float(rp[1]), float(rp[2])]
        gqs = fr.get("globalQuats") or []
        for j, cname in enumerate(SOMA23_NAMES):
            si = name_to_src.get(cname)
            if si is not None and si < len(gqs):
                g_quat[t, j] = gqs[si]
        if isinstance(fr.get("contacts"), list) and len(fr["contacts"]) == 4:
            fc[t] = [float(x) for x in fr["contacts"]]
            has_fc = True

    g_quat = _normalize_quats(g_quat)
    l_quat = _local_from_global(g_quat, SOMA23_PARENTS)
    rest_offsets = DEFAULT_SOMA23_REST_OFFSETS_YUP.copy()
    if rest_raw.shape == (len(names), 3) and len(parents_raw) == len(names):
        # Compute rest offsets directly if names match
        for j, cname in enumerate(SOMA23_NAMES):
            si = name_to_src.get(cname)
            if si is not None:
                rest_offsets[j] = rest_raw[si]

    g_pos, _ = _global_from_local(root_pos, l_quat, rest_offsets, SOMA23_PARENTS)
    return CanonicalSoma23Clip(
        name=str(doc.get("name") or path.stem),
        fps=fps,
        source_format="soma-motion/1",
        joint_names=list(SOMA23_NAMES),
        parents=list(SOMA23_PARENTS),
        rest_offsets=rest_offsets,
        global_pos=g_pos,
        global_quats_xyzw=g_quat,
        local_quats_xyzw=l_quat,
        foot_contacts=fc if has_fc else None,
    )


def write_soma23_as_soma_json(clip: CanonicalSoma23Clip, out_path: Path, source_meta: str = "protomotions-mujoco") -> None:
    T = clip.global_pos.shape[0]
    frames = []
    for t in range(T):
        fr: dict[str, Any] = {
            "rootPos": [round(float(x), 6) for x in clip.global_pos[t, 0]],
            "globalQuats": [[round(float(v), 6) for v in clip.global_quats_xyzw[t, j]] for j in range(23)],
        }
        if clip.foot_contacts is not None:
            fr["contacts"] = [round(float(x), 3) for x in clip.foot_contacts[t]]
        frames.append(fr)

    doc = {
        "schema": "soma-motion/1",
        "name": clip.name,
        "skeleton": "soma-23",
        "source": source_meta,
        "fps": round(float(clip.fps), 3),
        "jointNames": list(clip.joint_names),
        "parentIndices": list(clip.parents),
        "restOffsets": [[round(float(x), 6) for x in row] for row in clip.rest_offsets],
        "frames": frames,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")


# ── Pure-Python GLB Loader (Parahuman / Mixamo -> SOMA23) ───────────────────────────────────

_COMP_TYPES = {5120: ("b", 1), 5121: ("B", 1), 5122: ("h", 2), 5123: ("H", 2), 5125: ("I", 4), 5126: ("f", 4)}
_TYPE_COUNTS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def _read_glb_chunks(path: Path) -> tuple[dict[str, Any], bytes]:
    raw = path.read_bytes()
    magic, version, length = struct.unpack_from("<4sII", raw, 0)
    if magic != b"glTF":
        raise ValueError(f"Not a GLB file: {path}")
    off = 12
    gltf: dict[str, Any] | None = None
    bin_chunk = b""
    while off + 8 <= len(raw):
        clen, ctype = struct.unpack_from("<II", raw, off)
        off += 8
        payload = raw[off : off + clen]
        off += clen
        if ctype == 0x4E4F534A:  # JSON
            gltf = json.loads(payload.decode("utf-8"))
        elif ctype == 0x004E4942:  # BIN
            bin_chunk = payload
    if gltf is None:
        raise ValueError(f"GLB missing JSON chunk: {path}")
    return gltf, bin_chunk


def _read_accessor(gltf: dict[str, Any], bin_chunk: bytes, acc_idx: int) -> np.ndarray:
    acc = gltf["accessors"][acc_idx]
    bv = gltf["bufferViews"][acc["bufferView"]]
    comp_fmt, comp_sz = _COMP_TYPES[acc["componentType"]]
    num_comp = _TYPE_COUNTS[acc["type"]]
    count = int(acc["count"])
    stride = int(bv.get("byteStride") or (comp_sz * num_comp))
    base = int(bv.get("byteOffset") or 0) + int(acc.get("byteOffset") or 0)
    dtype = np.dtype("<" + comp_fmt)
    if stride == comp_sz * num_comp:
        arr = np.frombuffer(bin_chunk, dtype=dtype, count=count * num_comp, offset=base)
        arr = arr.reshape((count, num_comp)) if num_comp > 1 else arr
    else:
        arr = np.zeros((count, num_comp), dtype=dtype)
        for i in range(count):
            arr[i] = struct.unpack_from("<" + comp_fmt * num_comp, bin_chunk, base + i * stride)
        if num_comp == 1:
            arr = arr[:, 0]
    return arr.astype(np.float64)


def _sample_vec3(times: np.ndarray, vals: np.ndarray, t_grid: np.ndarray) -> np.ndarray:
    out = np.empty((len(t_grid), 3), dtype=np.float64)
    for k in range(3):
        out[:, k] = np.interp(t_grid, times, vals[:, k])
    return out


def _sample_quat(times: np.ndarray, vals: np.ndarray, t_grid: np.ndarray) -> np.ndarray:
    vals = _normalize_quats(vals.copy())
    # Make consecutive keyframes shortest-arc consistent
    for i in range(1, len(vals)):
        if np.dot(vals[i], vals[i - 1]) < 0:
            vals[i] *= -1.0
    out = np.empty((len(t_grid), 4), dtype=np.float64)
    idx = np.searchsorted(times, t_grid, side="right") - 1
    idx = np.clip(idx, 0, max(0, len(times) - 2))
    for i, t in enumerate(t_grid):
        if len(times) == 1 or t <= times[0]:
            out[i] = vals[0]
        elif t >= times[-1]:
            out[i] = vals[-1]
        else:
            k = int(idx[i])
            t0, t1 = times[k], times[k + 1]
            alpha = 0.0 if t1 <= t0 else (t - t0) / (t1 - t0)
            q = (1.0 - alpha) * vals[k] + alpha * vals[k + 1]
            n = np.linalg.norm(q)
            out[i] = q / n if n > 1e-12 else vals[k]
    return _normalize_quats(out)


def load_glb_as_soma23(path: Path, clip_name: str = "", fps: float = 30.0) -> CanonicalSoma23Clip:
    gltf, bin_chunk = _read_glb_chunks(path)
    nodes = gltf.get("nodes") or []
    anims = gltf.get("animations") or []
    if not anims:
        raise ValueError(f"GLB has no animations: {path}")

    anim = anims[0]
    if clip_name:
        for a in anims:
            if a.get("name") == clip_name:
                anim = a
                break

    # Build parent links and topological order across glTF nodes
    N = len(nodes)
    parent_of = [-1] * N
    for pi, nd in enumerate(nodes):
        for ch in nd.get("children") or []:
            parent_of[ch] = pi

    order: list[int] = []
    visited = [False] * N

    def dfs(u: int) -> None:
        if visited[u]:
            return
        if parent_of[u] >= 0:
            dfs(parent_of[u])
        visited[u] = True
        order.append(u)

    for i in range(N):
        dfs(i)

    # Determine clip duration
    duration = 0.0
    for smp in anim.get("samplers") or []:
        t_arr = _read_accessor(gltf, bin_chunk, smp["input"])
        if len(t_arr):
            duration = max(duration, float(t_arr[-1]))
    frame_count = max(4, int(round(duration * fps)) + 1) if duration > 1e-4 else 4
    t_grid = np.linspace(0.0, max(duration, 1e-3), frame_count)

    # Default rest TRS per node
    rest_t = np.zeros((N, 3), dtype=np.float64)
    rest_r = np.zeros((N, 4), dtype=np.float64)
    rest_r[:, 3] = 1.0
    rest_s = np.ones((N, 3), dtype=np.float64)
    for i, nd in enumerate(nodes):
        if "matrix" in nd:
            m = np.asarray(nd["matrix"], dtype=np.float64).reshape(4, 4).T
            rest_t[i] = m[:3, 3]
            sx, sy, sz = np.linalg.norm(m[:3, 0]), np.linalg.norm(m[:3, 1]), np.linalg.norm(m[:3, 2])
            rest_s[i] = [sx or 1.0, sy or 1.0, sz or 1.0]
            rot_m = m[:3, :3] / rest_s[i]
            rest_r[i] = Rotation.from_matrix(rot_m).as_quat()
        else:
            if "translation" in nd:
                rest_t[i] = nd["translation"]
            if "rotation" in nd:
                rest_r[i] = nd["rotation"]
            if "scale" in nd:
                rest_s[i] = nd["scale"]

    anim_t: dict[int, np.ndarray] = {}
    anim_r: dict[int, np.ndarray] = {}
    anim_s: dict[int, np.ndarray] = {}
    samplers = anim.get("samplers") or []
    for ch in anim.get("channels") or []:
        tgt = ch.get("target") or {}
        ni = tgt.get("node")
        prop = tgt.get("path")
        if ni is None or prop not in ("translation", "rotation", "scale"):
            continue
        smp = samplers[ch["sampler"]]
        t_arr = _read_accessor(gltf, bin_chunk, smp["input"])
        v_arr = _read_accessor(gltf, bin_chunk, smp["output"])
        if smp.get("interpolation") == "CUBICSPLINE" and len(v_arr) == len(t_arr) * 3:
            v_arr = v_arr[1::3]
        if prop == "translation":
            anim_t[ni] = _sample_vec3(t_arr, v_arr, t_grid)
        elif prop == "rotation":
            anim_r[ni] = _sample_quat(t_arr, v_arr, t_grid)
        elif prop == "scale":
            anim_s[ni] = _sample_vec3(t_arr, v_arr, t_grid)

    # Evaluate FK across all nodes at every sampled time step
    world_pos = np.zeros((frame_count, N, 3), dtype=np.float64)
    world_quat = np.zeros((frame_count, N, 4), dtype=np.float64)
    world_quat[:, :, 3] = 1.0
    world_scale = np.ones((frame_count, N, 3), dtype=np.float64)

    for ni in order:
        lt = anim_t.get(ni)
        if lt is None:
            lt = np.tile(rest_t[ni], (frame_count, 1))
        lr = anim_r.get(ni)
        if lr is None:
            lr = np.tile(rest_r[ni], (frame_count, 1))
        ls = anim_s.get(ni)
        if ls is None:
            ls = np.tile(rest_s[ni], (frame_count, 1))
        p = parent_of[ni]
        if p < 0:
            world_pos[:, ni] = lt
            world_quat[:, ni] = lr
            world_scale[:, ni] = ls
        else:
            rp = Rotation.from_quat(world_quat[:, p])
            world_pos[:, ni] = world_pos[:, p] + rp.apply(lt * world_scale[:, p])
            world_quat[:, ni] = (rp * Rotation.from_quat(lr)).as_quat()
            world_scale[:, ni] = world_scale[:, p] * ls

    # Compute rest world positions too for rest offsets
    rest_w_pos = np.zeros((N, 3), dtype=np.float64)
    rest_w_quat = np.zeros((N, 4), dtype=np.float64)
    rest_w_quat[:, 3] = 1.0
    rest_w_scale = np.ones((N, 3), dtype=np.float64)
    for ni in order:
        p = parent_of[ni]
        if p < 0:
            rest_w_pos[ni] = rest_t[ni]
            rest_w_quat[ni] = rest_r[ni]
            rest_w_scale[ni] = rest_s[ni]
        else:
            rp = Rotation.from_quat(rest_w_quat[p])
            rest_w_pos[ni] = rest_w_pos[p] + rp.apply(rest_t[ni] * rest_w_scale[p])
            rest_w_quat[ni] = (rp * Rotation.from_quat(rest_r[ni])).as_quat()
            rest_w_scale[ni] = rest_w_scale[p] * rest_s[ni]

    # Map GLB nodes -> canonical SOMA23 joints
    canon_to_node: dict[str, int] = {}
    for ni, nd in enumerate(nodes):
        raw_name = str(nd.get("name") or "")
        key = raw_name.lower()
        canon = BONE_ALIASES_TO_SOMA23.get(key)
        if canon and canon not in canon_to_node:
            canon_to_node[canon] = ni

    # Remove rest-pose bind orientation from each mapped node so the canonical SOMA23
    # rotations express pure world-space pose delta from upright Y-up rest!
    g_pos = np.zeros((frame_count, 23, 3), dtype=np.float64)
    g_quat = np.zeros((frame_count, 23, 4), dtype=np.float64)
    g_quat[:, :, 3] = 1.0
    rest_offsets = DEFAULT_SOMA23_REST_OFFSETS_YUP.copy()

    for j, cname in enumerate(SOMA23_NAMES):
        ni = canon_to_node.get(cname)
        if ni is not None:
            g_pos[:, j] = world_pos[:, ni]
            r_rest_inv = Rotation.from_quat(rest_w_quat[ni]).inv()
            g_quat[:, j] = (Rotation.from_quat(world_quat[:, ni]) * r_rest_inv).as_quat()
            p = SOMA23_PARENTS[j]
            if p < 0:
                rest_offsets[j] = rest_w_pos[ni]
            elif SOMA23_NAMES[p] in canon_to_node:
                rest_offsets[j] = rest_w_pos[ni] - rest_w_pos[canon_to_node[SOMA23_NAMES[p]]]
        else:
            p = SOMA23_PARENTS[j]
            if p >= 0:
                rp = Rotation.from_quat(g_quat[:, p])
                g_pos[:, j] = g_pos[:, p] + rp.apply(rest_offsets[j])
                g_quat[:, j] = g_quat[:, p]

    g_quat = _normalize_quats(g_quat)
    l_quat = _local_from_global(g_quat, SOMA23_PARENTS)
    return CanonicalSoma23Clip(
        name=str(anim.get("name") or path.stem),
        fps=fps,
        source_format="glb",
        joint_names=list(SOMA23_NAMES),
        parents=list(SOMA23_PARENTS),
        rest_offsets=rest_offsets,
        global_pos=g_pos,
        global_quats_xyzw=g_quat,
        local_quats_xyzw=l_quat,
    )


def load_any_motion(path: Path, clip_name: str = "", fps: float = 30.0) -> CanonicalSoma23Clip:
    low = path.name.lower()
    if low.endswith(".npz"):
        return load_kimodo_npz_as_soma23(path, fps=fps)
    if low.endswith(".bvh"):
        return load_bvh_as_soma23(path)
    if low.endswith(".json"):
        return load_soma_json_as_soma23(path)
    if low.endswith(".glb"):
        return load_glb_as_soma23(path, clip_name=clip_name, fps=fps)
    raise ValueError(f"Unsupported motion format: {path}")
