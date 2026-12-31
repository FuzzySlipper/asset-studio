#!/usr/bin/env python3
"""
Stateless, typed-I/O Kimodo motion generation kernel (`motion-job/1` -> `motion-job-result/1`).

Runs identically on:
  - `gpu-lab` (RTX 5090 via SSH + rsync, caching HuggingFace weights on `/mnt/den-nas-dev`)
  - Local CUDA workstations
  - Google Colab (A100 / L4 / H100 bursts via `colab_runner.py`)

Inputs:
  --manifest <path/to/job.json>   (`motion-job/1` manifest with items, seeds, model, stations)
  --out-dir  <path/to/output>     (writes `candidates/*.bvh`, `candidates/*.npz`, `result.json`)

Strictly stateless compute kernel per AGENTS.md: no HTTP server, no CMS, no sibling-repo paths.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import struct
import sys
import time
from pathlib import Path
from typing import Any


# Map Parahuman / generic joint names used in `motion-choreo/1` & `station-spec/1` to SOMA-77 names
JOINT_TO_SOMA77 = {
    "pelvis": "Hips",
    "hips": "Hips",
    "spine_01": "Spine1",
    "spine_02": "Spine2",
    "spine_03": "Chest",
    "spine_04": "Chest",
    "neck_01": "Neck1",
    "head": "Head",
    "hand_l": "LeftHand",
    "left_hand": "LeftHand",
    "lefthand": "LeftHand",
    "hand_r": "RightHand",
    "right_hand": "RightHand",
    "righthand": "RightHand",
    "foot_l": "LeftFoot",
    "left_foot": "LeftFoot",
    "leftfoot": "LeftFoot",
    "foot_r": "RightFoot",
    "right_foot": "RightFoot",
    "rightfoot": "RightFoot",
    "ball_l": "LeftToeBase",
    "ball_r": "RightToeBase",
}

MODEL_ALIASES = {
    "kimodo-soma-rp": "Kimodo-SOMA-RP-v1.2",
    "kimodo-soma-rp-v1.2": "Kimodo-SOMA-RP-v1.2",
    "kimodo-soma-rp-v1.1": "Kimodo-SOMA-RP-v1.1",
    "kimodo-soma-rp-v1": "Kimodo-SOMA-RP-v1.2",
    "kimodo-soma-seed": "Kimodo-SOMA-SEED-v1.1",
    "kimodo-soma-seed-v1.1": "Kimodo-SOMA-SEED-v1.1",
    "kimodo-soma-seed-v1": "Kimodo-SOMA-SEED-v1.1",
    "kimodo-smplx-rp": "Kimodo-SMPLX-RP-v1",
}


def resolve_soma_joint(name: str) -> str:
    return JOINT_TO_SOMA77.get(name.strip().lower(), name.strip())


def configure_cache_env(cache_dir: str | None) -> str | None:
    # Preserve HuggingFace token from ~/.cache/huggingface/token when redirecting HF_HOME
    if not os.environ.get("HF_TOKEN") and not os.environ.get("HF_TOKEN_PATH"):
        default_tok = Path.home() / ".cache" / "huggingface" / "token"
        if default_tok.is_file():
            os.environ["HF_TOKEN_PATH"] = str(default_tok)

    if cache_dir:
        chosen = Path(cache_dir).expanduser().resolve()
    elif Path("/mnt/e/Dev/gpu-lab/outputs/kimodo/cache").is_dir():
        chosen = Path("/mnt/e/Dev/gpu-lab/outputs/kimodo/cache")
    elif Path("/mnt/den-nas-dev/gpu-lab").is_dir():
        chosen = Path("/mnt/den-nas-dev/gpu-lab/kimodo-cache")
    else:
        return None
    chosen.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("HF_HOME", str(chosen / "hf"))
    os.environ.setdefault("TORCH_HOME", str(chosen / "torch"))
    os.environ.setdefault("XDG_CACHE_HOME", str(chosen / "xdg"))
    return str(chosen)


def build_prompt_schedule(item: dict[str, Any], fps: int) -> tuple[list[str], list[int], float]:
    prompts_raw = item.get("prompts") or []
    duration = float(item.get("duration") or 3.0)
    if not prompts_raw:
        return [str(item.get("name") or "standing idle")], [max(15, round(duration * fps))], duration

    texts: list[str] = []
    frame_counts: list[int] = []
    for seg in prompts_raw:
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        seg_dur = max(0.2, float(seg.get("end", duration)) - float(seg.get("start", 0.0)))
        texts.append(text)
        frame_counts.append(max(6, round(seg_dur * fps)))
    if not texts:
        texts = [str(item.get("name") or "standing idle")]
        frame_counts = [max(15, round(duration * fps))]
    return texts, frame_counts, duration


def collect_constraints_summary(
    item: dict[str, Any],
    stations: dict[str, Any],
    fps: int,
) -> dict[str, Any]:
    """Extracts root waypoints and sparse end-effector pins (including station contacts)."""
    waypoints = []
    for wp in item.get("rootPath") or []:
        waypoints.append(
            {
                "frame": max(0, round(float(wp.get("t", 0.0)) * fps)),
                "x": float(wp.get("x", 0.0)),
                "z": float(wp.get("z", 0.0)),
                "yawDeg": wp.get("yawDeg"),
            }
        )

    ee_pins = []
    for pin in item.get("endEffectorPins") or []:
        pos = pin.get("position") or [0.0, 0.0, 0.0]
        ee_pins.append(
            {
                "frame": max(0, round(float(pin.get("t", 0.0)) * fps)),
                "joint": resolve_soma_joint(str(pin.get("joint", "RightHand"))),
                "position": [float(pos[0]), float(pos[1]), float(pos[2])],
                "weight": float(pin.get("weight", 1.0)),
            }
        )

    # Pull station contact pins if choreo references a station and has explicit impact/grab marks
    st_id = item.get("stationId")
    station = stations.get(st_id) if isinstance(st_id, str) else None
    marks = item.get("marks") or {}
    if isinstance(station, dict) and station.get("objectLocalContacts") and not ee_pins:
        for contact in station["objectLocalContacts"]:
            phase = str(contact.get("phase") or "")
            t_mark = marks.get(phase) or (marks.get("strike") if phase == "impact" else None)
            if isinstance(t_mark, (int, float)):
                pos = contact.get("position") or [0.0, 0.0, 0.0]
                ee_pins.append(
                    {
                        "frame": max(0, round(float(t_mark) * fps)),
                        "joint": resolve_soma_joint(str(contact.get("bodyPart", "hand_r"))),
                        "position": [float(pos[0]), float(pos[1]), float(pos[2])],
                        "weight": 1.0,
                        "fromStation": st_id,
                    }
                )

    pose_kfs = []
    if isinstance(item.get("startPoseFrom"), dict):
        pose_kfs.append({"at": "start", **item["startPoseFrom"]})
    if isinstance(item.get("endPoseFrom"), dict):
        pose_kfs.append({"at": "end", **item["endPoseFrom"]})
    for pk in item.get("poseKeyframes") or []:
        if isinstance(pk, dict):
            pose_kfs.append(dict(pk))

    return {
        "loop": bool(item.get("loop", False)),
        "pinStartPose": bool(item.get("pinStartPose", False)),
        "pinEndPose": bool(item.get("pinEndPose", False)),
        "hubIn": item.get("hubIn"),
        "hubOut": item.get("hubOut"),
        "waypoints": waypoints,
        "endEffectorPins": ee_pins,
        "poseKeyframes": pose_kfs,
    }


def interpolate_root_xz(waypoints: list[dict[str, Any]], frame_idx: int) -> tuple[float, float]:
    """Piecewise-linear interpolation of root (x, z) at `frame_idx` from rootPath waypoints."""
    if not waypoints:
        return (0.0, 0.0)
    ordered = sorted(waypoints, key=lambda w: int(w.get("frame", 0)))
    if frame_idx <= int(ordered[0]["frame"]):
        return (float(ordered[0]["x"]), float(ordered[0]["z"]))
    if frame_idx >= int(ordered[-1]["frame"]):
        return (float(ordered[-1]["x"]), float(ordered[-1]["z"]))
    for i in range(len(ordered) - 1):
        f0 = int(ordered[i]["frame"])
        f1 = int(ordered[i + 1]["frame"])
        if f0 <= frame_idx <= f1:
            if f1 == f0:
                return (float(ordered[i]["x"]), float(ordered[i]["z"]))
            u = (frame_idx - f0) / float(f1 - f0)
            x = float(ordered[i]["x"]) + u * (float(ordered[i + 1]["x"]) - float(ordered[i]["x"]))
            z = float(ordered[i]["z"]) + u * (float(ordered[i + 1]["z"]) - float(ordered[i]["z"]))
            return (x, z)
    return (0.0, 0.0)


_KIMODO_SUPPORTED_EE_JOINTS = ("LeftHand", "RightHand", "LeftFoot", "RightFoot", "Hips")


def solve_two_bone_ik_world(
    root_pos: Any,
    target_pos: Any,
    len_upper: float,
    len_lower: float,
    pole_hint: Any,
) -> tuple[Any, Any]:
    """Analytical 2-bone IK returning (mid_pos, reached_end_pos) with exact bone lengths."""
    import numpy as np

    r = np.asarray(root_pos, dtype=np.float64)
    t = np.asarray(target_pos, dtype=np.float64)
    pole = np.asarray(pole_hint, dtype=np.float64)
    to_t = t - r
    dist = float(np.linalg.norm(to_t))
    max_reach = max(1e-4, (len_upper + len_lower) * 0.995)
    min_reach = max(1e-4, abs(len_upper - len_lower) + 0.02)
    if dist < 1e-6:
        dir_t = np.array([0.0, -1.0, 0.0], dtype=np.float64)
        clamped_d = min_reach
    else:
        dir_t = to_t / dist
        clamped_d = min(max(dist, min_reach), max_reach)
    end_pos = r + dir_t * clamped_d

    # Project pole_hint orthogonal to root->target
    bend_dir = pole - np.dot(pole, dir_t) * dir_t
    bn = float(np.linalg.norm(bend_dir))
    if bn < 1e-6:
        fallback = np.array([0.0, -1.0, -0.5], dtype=np.float64)
        bend_dir = fallback - np.dot(fallback, dir_t) * dir_t
        bn = float(np.linalg.norm(bend_dir))
        if bn < 1e-6:
            bend_dir = np.array([0.0, 0.0, -1.0], dtype=np.float64)
            bn = 1.0
    bend_dir /= bn

    cos_a = (len_upper * len_upper + clamped_d * clamped_d - len_lower * len_lower) / max(1e-8, 2.0 * len_upper * clamped_d)
    cos_a = float(np.clip(cos_a, -1.0, 1.0))
    sin_a = math.sqrt(max(0.0, 1.0 - cos_a * cos_a))
    mid_pos = r + dir_t * (len_upper * cos_a) + bend_dir * (len_upper * sin_a)
    return mid_pos, end_pos


def build_ee_pin_pose_for_skeleton(
    pins_at_frame: dict[str, list[float]],
    root_xz: tuple[float, float],
    skeleton: Any,
    device: str,
) -> tuple[Any, Any, Any]:
    """Synthesize a kinematically exact Kimodo FK pose for one frame's endEffectorPins.

    Uses analytical 2-bone limb IK on `skeleton.neutral_joints` and passes the result through
    `skeleton.fk(...)` so both `posed_joints` and `global_rot_mats` are 100% consistent with
    Kimodo's native `EndEffectorConstraintSet` denoising and `MotionCorrection` post-processing.
    """
    import numpy as np
    import torch
    from kimodo.skeleton import global_rots_to_local_rots

    nbj = int(skeleton.nbjoints)
    bone_index: dict[str, int] = dict(skeleton.bone_index)
    raw_parents = getattr(skeleton, "joint_parents", getattr(skeleton, "parents", None))
    parents = raw_parents.detach().cpu().numpy() if torch.is_tensor(raw_parents) else np.asarray(raw_parents)
    neutral = skeleton.neutral_joints.detach().cpu().numpy()
    if neutral.ndim == 3:
        neutral = neutral[0]
    neutral = np.asarray(neutral, dtype=np.float64)

    root_idx = int(skeleton.root_idx)
    # SOMA neutral_joints is root-centered (Hips at Y=0, toes at Y=-0.9887 m).
    # Ground Hips Y so the lowest neutral joint rests on floor y=0.
    ground_hips_y = float(-np.min(neutral[:, 1])) if float(neutral[root_idx, 1]) < 0.25 else float(neutral[root_idx, 1])
    root_pos = np.array([float(root_xz[0]), ground_hips_y, float(root_xz[1])], dtype=np.float64)
    if "Hips" in pins_at_frame:
        hp = pins_at_frame["Hips"]
        root_pos = np.array([float(hp[0]), float(hp[1]), float(hp[2])], dtype=np.float64)
    delta_root = root_pos - neutral[root_idx]

    g_rots = np.broadcast_to(np.eye(3, dtype=np.float64), (nbj, 3, 3)).copy()
    assigned = np.zeros(nbj, dtype=bool)
    assigned[root_idx] = True

    limb_specs = {
        "RightHand": ("RightArm", "RightForeArm", "RightHand", np.array([-0.25, -0.85, -0.45])),
        "LeftHand": ("LeftArm", "LeftForeArm", "LeftHand", np.array([0.25, -0.85, -0.45])),
        "RightFoot": ("RightLeg", "RightShin", "RightFoot", np.array([0.0, 0.1, 1.0])),
        "LeftFoot": ("LeftLeg", "LeftShin", "LeftFoot", np.array([0.0, 0.1, 1.0])),
    }
    for ee_name, target_xyz in pins_at_frame.items():
        if ee_name not in limb_specs:
            continue
        u_nm, m_nm, e_nm, pole = limb_specs[ee_name]
        if u_nm not in bone_index or m_nm not in bone_index or e_nm not in bone_index:
            continue
        iu, im, ie = bone_index[u_nm], bone_index[m_nm], bone_index[e_nm]
        p_u = neutral[iu] + delta_root
        p_m0 = neutral[im] + delta_root
        p_e0 = neutral[ie] + delta_root
        l1 = float(np.linalg.norm(p_m0 - p_u))
        l2 = float(np.linalg.norm(p_e0 - p_m0))
        mid_p, end_p = solve_two_bone_ik_world(p_u, target_xyz, l1, l2, pole)
        r_u = _shortest_arc_mat(p_m0 - p_u, mid_p - p_u)
        r_m = _shortest_arc_mat(p_e0 - p_m0, end_p - mid_p)
        g_rots[iu] = r_u
        g_rots[im] = r_m
        g_rots[ie] = r_m  # Neutral zero-break wrist/ankle aligned with forearm/shin
        assigned[iu] = True
        assigned[im] = True
        assigned[ie] = True

    # Propagate parent global rotation to unassigned descendants (e.g., hand markers/toes)
    for j in range(nbj):
        if not assigned[j]:
            p = int(parents[j])
            if p >= 0:
                g_rots[j] = g_rots[p]

    g_t = torch.from_numpy(g_rots[None, :, :, :].astype(np.float32)).to(device)
    r_t = torch.from_numpy(root_pos[None, :].astype(np.float32)).to(device)
    loc_t = global_rots_to_local_rots(g_t, skeleton)
    glob_r, posed_j, _ = skeleton.fk(loc_t, r_t)
    smooth_2d = torch.tensor([[root_pos[0], root_pos[2]]], dtype=torch.float32, device=device)
    return posed_j[0], glob_r[0], smooth_2d[0]


# ── Pose-Seed Conversion (NPZ / MPFB-123 GLB -> SOMA-77 FK Tensors for FullBodyConstraintSet) ──

_MPFB_TO_SOMA_BODY: dict[str, tuple[str, str | None, str | None]] = {
    # soma_name: (mpfb_bone, mpfb_child_for_dir, soma_child_for_dir)
    "Hips": ("pelvis", "spine_01", "Spine1"),
    "Spine1": ("spine_01", "spine_02", "Spine2"),
    "Spine2": ("spine_02", "spine_03", "Chest"),
    "Chest": ("spine_03", "neck_01", "Neck1"),
    "Neck1": ("neck_01", "head", "Head"),
    "Neck2": ("neck_02", "head", "Head"),
    "Head": ("head", None, None),
    "LeftShoulder": ("clavicle_l", "upperarm_l", "LeftArm"),
    "LeftArm": ("upperarm_l", "lowerarm_l", "LeftForeArm"),
    "LeftForeArm": ("lowerarm_l", "hand_l", "LeftHand"),
    "LeftHand": ("hand_l", "middle_01_l", "LeftHandMiddle1"),
    "RightShoulder": ("clavicle_r", "upperarm_r", "RightArm"),
    "RightArm": ("upperarm_r", "lowerarm_r", "RightForeArm"),
    "RightForeArm": ("lowerarm_r", "hand_r", "RightHand"),
    "RightHand": ("hand_r", "middle_01_r", "RightHandMiddle1"),
    "LeftLeg": ("thigh_l", "calf_l", "LeftShin"),
    "LeftShin": ("calf_l", "foot_l", "LeftFoot"),
    "LeftFoot": ("foot_l", "ball_l", "LeftToeBase"),
    "LeftToeBase": ("ball_l", None, None),
    "RightLeg": ("thigh_r", "calf_r", "RightShin"),
    "RightShin": ("calf_r", "foot_r", "RightFoot"),
    "RightFoot": ("foot_r", "ball_r", "RightToeBase"),
    "RightToeBase": ("ball_r", None, None),
}

_GLTF_COMP_TYPES = {5120: ("b", 1), 5121: ("B", 1), 5122: ("h", 2), 5123: ("H", 2), 5125: ("I", 4), 5126: ("f", 4)}
_GLTF_TYPE_COUNTS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}


def _shortest_arc_mat(u: "Any", v: "Any") -> "Any":
    import numpy as np
    u = np.asarray(u, dtype=np.float64)
    v = np.asarray(v, dtype=np.float64)
    nu, nv = np.linalg.norm(u), np.linalg.norm(v)
    if nu < 1e-8 or nv < 1e-8:
        return np.eye(3, dtype=np.float64)
    u, v = u / nu, v / nv
    c = float(np.clip(np.dot(u, v), -1.0, 1.0))
    if c > 0.999999:
        return np.eye(3, dtype=np.float64)
    if c < -0.999999:
        ortho = np.array([1.0, 0.0, 0.0]) if abs(u[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
        axis = np.cross(u, ortho)
        axis /= np.linalg.norm(axis)
        K = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
        return np.eye(3) + 2.0 * (K @ K)
    axis = np.cross(u, v)
    s = np.linalg.norm(axis)
    K = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]]) / s
    return np.eye(3) + s * K + (1.0 - c) * (K @ K)


def _basis_from_two_dirs(primary: "Any", secondary: "Any") -> "Any":
    import numpy as np
    e1 = np.asarray(primary, dtype=np.float64)
    e1 /= max(1e-8, float(np.linalg.norm(e1)))
    s = np.asarray(secondary, dtype=np.float64)
    e2 = s - np.dot(s, e1) * e1
    n2 = float(np.linalg.norm(e2))
    if n2 < 1e-8:
        return np.eye(3, dtype=np.float64)
    e2 /= n2
    e3 = np.cross(e1, e2)
    return np.column_stack([e1, e2, e3])


def _read_glb_fk_world(glb_path: Path, fps: float = 30.0) -> tuple[dict[str, int], "Any", "Any", "Any", "Any"]:
    """Pure-Python glTF/GLB FK evaluator -> (name_to_idx, rest_pos, rest_rot, world_pos, world_rot)."""
    import numpy as np
    from scipy.spatial.transform import Rotation

    raw = glb_path.read_bytes()
    magic, _, _ = struct.unpack_from("<4sII", raw, 0)
    if magic != b"glTF":
        raise ValueError(f"Not a GLB file: {glb_path}")
    off = 12
    gltf: dict[str, Any] | None = None
    bin_chunk = b""
    while off + 8 <= len(raw):
        clen, ctype = struct.unpack_from("<II", raw, off)
        off += 8
        payload = raw[off : off + clen]
        off += clen
        if ctype == 0x4E4F534A:
            gltf = json.loads(payload.decode("utf-8"))
        elif ctype == 0x004E4942:
            bin_chunk = payload
    if gltf is None:
        raise ValueError(f"GLB missing JSON chunk: {glb_path}")

    def read_acc(acc_idx: int) -> Any:
        acc = gltf["accessors"][acc_idx]
        bv = gltf["bufferViews"][acc["bufferView"]]
        fmt, csz = _GLTF_COMP_TYPES[acc["componentType"]]
        nc = _GLTF_TYPE_COUNTS[acc["type"]]
        cnt = int(acc["count"])
        stride = int(bv.get("byteStride") or (csz * nc))
        base = int(bv.get("byteOffset") or 0) + int(acc.get("byteOffset") or 0)
        if stride == csz * nc:
            arr = np.frombuffer(bin_chunk, dtype=np.dtype("<" + fmt), count=cnt * nc, offset=base)
            arr = arr.reshape((cnt, nc)) if nc > 1 else arr
        else:
            arr = np.zeros((cnt, nc), dtype=np.float64)
            for i in range(cnt):
                arr[i] = struct.unpack_from("<" + fmt * nc, bin_chunk, base + i * stride)
            if nc == 1:
                arr = arr[:, 0]
        return arr.astype(np.float64)

    nodes = gltf.get("nodes") or []
    anims = gltf.get("animations") or []
    N = len(nodes)
    parent_of = [-1] * N
    for pi, nd in enumerate(nodes):
        for ch in nd.get("children") or []:
            parent_of[ch] = pi
    order: list[int] = []
    seen = [False] * N

    def dfs(u: int) -> None:
        if seen[u]:
            return
        if parent_of[u] >= 0:
            dfs(parent_of[u])
        seen[u] = True
        order.append(u)

    for i in range(N):
        dfs(i)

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
            rest_r[i] = Rotation.from_matrix(m[:3, :3] / rest_s[i]).as_quat()
        else:
            if "translation" in nd:
                rest_t[i] = nd["translation"]
            if "rotation" in nd:
                rest_r[i] = nd["rotation"]
            if "scale" in nd:
                rest_s[i] = nd["scale"]

    duration = 0.0
    anim = anims[0] if anims else None
    if anim:
        for smp in anim.get("samplers") or []:
            ta = read_acc(smp["input"])
            if len(ta):
                duration = max(duration, float(ta[-1]))
    T = max(1, int(round(duration * fps)) + 1) if duration > 1e-4 else 1
    t_grid = np.linspace(0.0, max(duration, 0.0), T)

    anim_t: dict[int, Any] = {}
    anim_r: dict[int, Any] = {}
    if anim:
        samplers = anim.get("samplers") or []
        for ch in anim.get("channels") or []:
            ni = (ch.get("target") or {}).get("node")
            prop = (ch.get("target") or {}).get("path")
            if ni is None or prop not in ("translation", "rotation"):
                continue
            smp = samplers[ch["sampler"]]
            ta = read_acc(smp["input"])
            va = read_acc(smp["output"])
            if smp.get("interpolation") == "CUBICSPLINE" and len(va) == len(ta) * 3:
                va = va[1::3]
            if prop == "translation":
                out_v = np.empty((T, 3), dtype=np.float64)
                for k in range(3):
                    out_v[:, k] = np.interp(t_grid, ta, va[:, k])
                anim_t[ni] = out_v
            else:
                va = va / np.maximum(1e-12, np.linalg.norm(va, axis=-1, keepdims=True))
                for i in range(1, len(va)):
                    if np.dot(va[i], va[i - 1]) < 0:
                        va[i] *= -1.0
                idx = np.clip(np.searchsorted(ta, t_grid, side="right") - 1, 0, max(0, len(ta) - 2))
                out_q = np.empty((T, 4), dtype=np.float64)
                for i, t in enumerate(t_grid):
                    if len(ta) == 1 or t <= ta[0]:
                        out_q[i] = va[0]
                    elif t >= ta[-1]:
                        out_q[i] = va[-1]
                    else:
                        k = int(idx[i])
                        a = 0.0 if ta[k + 1] <= ta[k] else (t - ta[k]) / (ta[k + 1] - ta[k])
                        q = (1.0 - a) * va[k] + a * va[k + 1]
                        out_q[i] = q / max(1e-12, float(np.linalg.norm(q)))
                anim_r[ni] = out_q

    rest_w_pos = np.zeros((N, 3), dtype=np.float64)
    rest_w_rot = np.repeat(np.eye(3, dtype=np.float64)[None, :, :], N, axis=0)
    rest_w_scl = np.ones((N, 3), dtype=np.float64)
    w_pos = np.zeros((T, N, 3), dtype=np.float64)
    w_rot = np.broadcast_to(np.eye(3, dtype=np.float64), (T, N, 3, 3)).copy()
    w_scl = np.ones((T, N, 3), dtype=np.float64)

    for ni in order:
        p = parent_of[ni]
        rm_rest = Rotation.from_quat(rest_r[ni]).as_matrix()
        lt = anim_t.get(ni, np.tile(rest_t[ni], (T, 1)))
        lr_q = anim_r.get(ni, np.tile(rest_r[ni], (T, 1)))
        lr_m = Rotation.from_quat(lr_q).as_matrix()
        if p < 0:
            rest_w_pos[ni] = rest_t[ni]
            rest_w_rot[ni] = rm_rest
            rest_w_scl[ni] = rest_s[ni]
            w_pos[:, ni] = lt
            w_rot[:, ni] = lr_m
            w_scl[:, ni] = rest_s[ni]
        else:
            rest_w_pos[ni] = rest_w_pos[p] + rest_w_rot[p] @ (rest_t[ni] * rest_w_scl[p])
            rest_w_rot[ni] = rest_w_rot[p] @ rm_rest
            rest_w_scl[ni] = rest_w_scl[p] * rest_s[ni]
            scaled_lt = lt * w_scl[:, p]
            w_pos[:, ni] = w_pos[:, p] + np.einsum("tij,tj->ti", w_rot[:, p], scaled_lt)
            w_rot[:, ni] = np.einsum("tij,tjk->tik", w_rot[:, p], lr_m)
            w_scl[:, ni] = w_scl[:, p] * rest_s[ni]

    name_to_idx = {str(nd.get("name") or "").lower(): i for i, nd in enumerate(nodes) if nd.get("name")}
    return name_to_idx, rest_w_pos, rest_w_rot, w_pos, w_rot


def _align_pose_tensors_to_skeleton(
    posed_j: Any, glob_r: Any, skeleton: Any, device: str
) -> tuple[Any, Any]:
    """Ensure (posed_joints, global_rot_mats) match `skeleton.nbjoints` (handles SOMA 77 -> 30)."""
    from kimodo.skeleton import SOMASkeleton30, global_rots_to_local_rots

    if skeleton is None or posed_j.shape[1] == skeleton.nbjoints:
        return posed_j, glob_r
    if posed_j.shape[1] == 77 and skeleton.nbjoints == 30 and isinstance(skeleton, SOMASkeleton30):
        skel77 = skeleton.somaskel77.to(device)
        loc77 = global_rots_to_local_rots(glob_r, skel77)
        loc30 = skeleton.from_SOMASkeleton77(loc77)
        root_p = posed_j[:, skel77.root_idx, :]
        glob_r, posed_j, _ = skeleton.fk(loc30, root_p)
    return posed_j, glob_r


def _load_pose_seed_for_kimodo(seed_path: Path, skeleton: Any, device: str, fps: float = 30.0) -> dict[str, Any]:
    """Loads a Kimodo `.npz` or MPFB-123 `.glb` into exact Kimodo skeleton tensors on `device`."""
    import numpy as np
    import torch
    from kimodo.skeleton import SOMASkeleton30, global_rots_to_local_rots

    low = seed_path.name.lower()
    if low.endswith(".npz"):
        z = np.load(seed_path, allow_pickle=True)
        posed_j = torch.from_numpy(np.asarray(z["posed_joints"], dtype=np.float32)).to(device)
        glob_r = torch.from_numpy(np.asarray(z["global_rot_mats"], dtype=np.float32)).to(device)
        smooth_r = (
            torch.from_numpy(np.asarray(z["smooth_root_pos"], dtype=np.float32)).to(device)
            if "smooth_root_pos" in z.files
            else None
        )
        # Convert 77 <-> 30 if model skeleton joint count differs
        if posed_j.shape[1] != skeleton.nbjoints:
            if "local_rot_mats" in z.files and "root_positions" in z.files:
                loc_r = torch.from_numpy(np.asarray(z["local_rot_mats"], dtype=np.float32)).to(device)
                root_p = torch.from_numpy(np.asarray(z["root_positions"], dtype=np.float32)).to(device)
                if loc_r.shape[1] == 77 and skeleton.nbjoints == 30 and isinstance(skeleton, SOMASkeleton30):
                    loc_r = skeleton.from_SOMASkeleton77(loc_r)
                glob_r, posed_j, _ = skeleton.fk(loc_r, root_p)
            else:
                posed_j, glob_r = _align_pose_tensors_to_skeleton(posed_j, glob_r, skeleton, device)
        return {"posed_joints": posed_j, "global_rot_mats": glob_r, "smooth_root_pos": smooth_r}

    if low.endswith(".glb"):
        name_to_idx, rest_pos, rest_rot, w_pos, w_rot = _read_glb_fk_world(seed_path, fps=fps)
        T = w_pos.shape[0]
        nbj = int(skeleton.nbjoints)
        bone_index: dict[str, int] = dict(skeleton.bone_index)
        raw_parents = getattr(skeleton, "joint_parents", getattr(skeleton, "parents", None))
        parents_t = raw_parents.detach().cpu().numpy() if torch.is_tensor(raw_parents) else np.asarray(raw_parents)
        neutral = skeleton.neutral_joints.detach().cpu().numpy()
        if neutral.ndim == 3:
            neutral = neutral[0]

        # Build exact per-bone rest alignment (SOMA T-pose -> MPFB A-pose) and full world rotations
        g_mats = np.broadcast_to(np.eye(3, dtype=np.float64), (T, nbj, 3, 3)).copy()
        assigned = np.zeros(nbj, dtype=bool)
        for soma_nm, (mpfb_nm, mpfb_ch, soma_ch) in _MPFB_TO_SOMA_BODY.items():
            if soma_nm not in bone_index or mpfb_nm not in name_to_idx:
                continue
            sj = bone_index[soma_nm]
            mi = name_to_idx[mpfb_nm]
            # Per-frame world pose delta from MPFB rest pose: R_delta = R_world @ R_rest^T
            r_delta = np.einsum("tij,kj->tik", w_rot[:, mi], rest_rot[mi])
            # Rest alignment from SOMA neutral bone direction -> MPFB rest bone direction
            r_a2t = np.eye(3, dtype=np.float64)
            if soma_nm in ("LeftHand", "RightHand"):
                side = "l" if soma_nm == "LeftHand" else "r"
                pref = "Left" if side == "l" else "Right"
                s_mid = next((k for k in (f"{pref}HandMiddle1", f"{pref}HandMiddleEnd") if k in bone_index), None)
                s_th = next((k for k in (f"{pref}HandIndex1", f"{pref}HandThumbEnd") if k in bone_index), None)
                if (
                    s_mid and s_th
                    and f"middle_01_{side}" in name_to_idx and f"thumb_01_{side}" in name_to_idx
                ):
                    b_soma = _basis_from_two_dirs(
                        neutral[bone_index[s_mid]] - neutral[sj],
                        neutral[bone_index[s_th]] - neutral[sj],
                    )
                    b_mpfb = _basis_from_two_dirs(
                        rest_pos[name_to_idx[f"middle_01_{side}"]] - rest_pos[mi],
                        rest_pos[name_to_idx[f"thumb_01_{side}"]] - rest_pos[mi],
                    )
                    r_a2t = b_mpfb @ b_soma.T
                elif s_mid and f"middle_01_{side}" in name_to_idx:
                    r_a2t = _shortest_arc_mat(
                        neutral[bone_index[s_mid]] - neutral[sj],
                        rest_pos[name_to_idx[f"middle_01_{side}"]] - rest_pos[mi],
                    )
            elif mpfb_ch and soma_ch and mpfb_ch in name_to_idx and soma_ch in bone_index:
                u_soma = neutral[bone_index[soma_ch]] - neutral[sj]
                u_mpfb = rest_pos[name_to_idx[mpfb_ch]] - rest_pos[mi]
                r_a2t = _shortest_arc_mat(u_soma, u_mpfb)
            g_mats[:, sj] = np.einsum("tij,jk->tik", r_delta, r_a2t)
            assigned[sj] = True

        # Propagate parent global rotation to unmapped finger/face/end-site joints (identity local rot)
        for j in range(nbj):
            if not assigned[j]:
                p = int(parents_t[j])
                if p >= 0:
                    g_mats[:, j] = g_mats[:, p]

        pelvis_mi = name_to_idx.get("pelvis", 0)
        root_pos_np = w_pos[:, pelvis_mi].copy()
        # Note: Kimodo `neutral_joints` has root at [0,0,0], so standing hip height = -min(foot/toe y)
        foot_names = [nm for nm in ("LeftFoot", "LeftToeBase", "RightFoot", "RightToeBase") if nm in bone_index]
        mpfb_hip_h = max(0.4, float(rest_pos[pelvis_mi, 1]))
        soma_hip_h = max(0.4, -float(np.min(neutral[[bone_index[n] for n in foot_names], 1]))) if foot_names else 0.96
        h_scale = soma_hip_h / mpfb_hip_h
        root_pos_np *= h_scale

        g_t = torch.from_numpy(g_mats.astype(np.float32)).to(device)
        rp_t = torch.from_numpy(root_pos_np.astype(np.float32)).to(device)
        loc_t = global_rots_to_local_rots(g_t, skeleton)
        fk_rots, fk_pos, _ = skeleton.fk(loc_t, rp_t)

        # Ground feet vertically so lowest foot/toe rests flush at y = 0.03 m (SOMA ankle/sole clearance)
        if foot_names:
            f_idx = [bone_index[nm] for nm in foot_names]
            min_per_f = fk_pos[:, f_idx, 1].amin(dim=1)
            dy = 0.03 - float(torch.quantile(min_per_f, 0.1).item())
            fk_pos = fk_pos.clone()
            fk_pos[:, :, 1] += dy

        return {"posed_joints": fk_pos, "global_rot_mats": fk_rots, "smooth_root_pos": None}

    raise ValueError(f"Unsupported pose seed format: {seed_path}")


def _topo_sort_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Orders manifest items so any `startPoseFrom` / `endPoseFrom` / `poseKeyframes` clipId dependencies run first."""
    by_id = {str(it.get("id") or f"clip_{i}"): it for i, it in enumerate(items)}
    deps: dict[str, set[str]] = {k: set() for k in by_id}
    for k, it in by_id.items():
        refs = []
        for field in ("startPoseFrom", "endPoseFrom"):
            if isinstance(it.get(field), dict):
                refs.append(it[field])
        for pk in it.get("poseKeyframes") or []:
            if isinstance(pk, dict):
                refs.append(pk)
        for r in refs:
            cid = r.get("clipId")
            if isinstance(cid, str) and cid in by_id and cid != k:
                deps[k].add(cid)

    ordered: list[dict[str, Any]] = []
    visited: set[str] = set()
    visiting: set[str] = set()

    def visit(k: str) -> None:
        if k in visited:
            return
        if k in visiting:
            return
        visiting.add(k)
        for d in sorted(deps[k]):
            visit(d)
        visiting.discard(k)
        visited.add(k)
        ordered.append(by_id[k])

    for k in by_id:
        visit(k)
    return ordered


def run_kimodo_inference(
    manifest: dict[str, Any],
    out_dir: Path,
    model_name: str,
    text_encoder_device: str,
    demo_bvh_dir: Path | None = None,
) -> dict[str, Any]:
    cand_dir = out_dir / "candidates"
    cand_dir.mkdir(parents=True, exist_ok=True)

    fps = int(manifest.get("fps") or 30)
    seeds = [int(s) for s in (manifest.get("seeds") or [1, 2, 3, 4])]
    items = manifest.get("items") or []
    stations = manifest.get("stations") or {}
    resolved_model = MODEL_ALIASES.get(model_name.strip().lower(), model_name.strip())

    # Offline deterministic smoke/fixture mode (`--demo-bvh-dir`) for CI and pipeline wiring verification
    if demo_bvh_dir is not None:
        bvh_files = sorted(demo_bvh_dir.glob("*.bvh"))
        if not bvh_files:
            raise RuntimeError(f"--demo-bvh-dir {demo_bvh_dir} contains no .bvh files")
        candidates = []
        for item in items:
            item_id = str(item.get("id") or "clip")
            _, _, dur = build_prompt_schedule(item, fps)
            for idx, seed in enumerate(seeds):
                src_bvh = bvh_files[idx % len(bvh_files)]
                dst_bvh = cand_dir / f"{item_id}_seed{seed}.bvh"
                shutil.copy2(src_bvh, dst_bvh)
                candidates.append(
                    {
                        "itemId": item_id,
                        "seed": seed,
                        "bvhPath": str(dst_bvh.relative_to(out_dir)),
                        "durationSec": dur,
                        "elapsedSec": 0.01,
                        "model": f"{resolved_model} (demo-bvh)",
                    }
                )
        return {
            "schema": "motion-job-result/1",
            "jobId": str(manifest.get("jobId") or "demo"),
            "backend": "kimodo",
            "model": resolved_model,
            "host": os.uname().nodename,
            "ok": True,
            "candidates": candidates,
        }

    # Live NVIDIA Kimodo inference (matches upstream nv-tlabs/kimodo v1.2 API)
    os.environ["TEXT_ENCODER_DEVICE"] = text_encoder_device
    for cand_repo in (
        Path("/mnt/e/Dev/gpu-lab/outputs/kimodo/repo"),
        Path("/mnt/den-nas-dev/gpu-lab/kimodo/repo"),
        Path.home() / ".cache" / "asset-studio" / "kimodo" / "repo",
    ):
        if (cand_repo / "kimodo").is_dir() and str(cand_repo) not in sys.path:
            sys.path.insert(0, str(cand_repo))
        mc_py = cand_repo / "MotionCorrection" / "python"
        if (mc_py / "motion_correction").is_dir() and str(mc_py) not in sys.path:
            sys.path.insert(0, str(mc_py))
    try:
        import numpy as np
        import torch

        # PyTorch >= 2.16 removed `torch.jit.script`; shim as eager decorator so Kimodo's
        # `@torch.jit.script` kinematics helpers run cleanly on Blackwell cu132 / Torch 2.16+.
        if not hasattr(torch.jit, "script"):
            def _eager_jit_script(obj=None, *args, **kwargs):
                if obj is None:
                    return lambda f: f
                return obj
            torch.jit.script = _eager_jit_script  # type: ignore[attr-defined]
        if not hasattr(torch.jit, "ScriptModule"):
            torch.jit.ScriptModule = torch.nn.Module  # type: ignore[attr-defined]
        if not hasattr(torch.jit, "script_method"):
            torch.jit.script_method = lambda fn: fn  # type: ignore[attr-defined]

        from kimodo import load_model
        from kimodo.constraints import (
            EndEffectorConstraintSet,
            FullBodyConstraintSet,
            LeftFootConstraintSet,
            LeftHandConstraintSet,
            RightFootConstraintSet,
            RightHandConstraintSet,
            Root2DConstraintSet,
        )
        from kimodo.exports.bvh import save_motion_bvh
        from kimodo.exports.motion_io import save_kimodo_npz
        from kimodo.skeleton import SOMASkeleton30, global_rots_to_local_rots
        from kimodo.tools import seed_everything

        # Upstream Kimodo EndEffectorConstraintSet.__init__ allocates pos_indices/rot_indices on CPU
        # without matching frame_indices.device, causing CPU/CUDA mismatch inside update_constraints
        # (including on fresh instances created by crop_move during multi_prompt=True).
        if not getattr(EndEffectorConstraintSet, "_asset_studio_device_safe", False):
            _orig_ee_init = EndEffectorConstraintSet.__init__

            def _device_safe_ee_init(self: Any, *args: Any, **kwargs: Any) -> None:
                _orig_ee_init(self, *args, **kwargs)
                dev = self.frame_indices.device
                if hasattr(self, "pos_indices") and self.pos_indices.device != dev:
                    self.pos_indices = self.pos_indices.to(dev)
                if hasattr(self, "rot_indices") and self.rot_indices.device != dev:
                    self.rot_indices = self.rot_indices.to(dev)

            EndEffectorConstraintSet.__init__ = _device_safe_ee_init  # type: ignore[method-assign]
            EndEffectorConstraintSet._asset_studio_device_safe = True  # type: ignore[attr-defined]
    except Exception as exc:
        raise RuntimeError(
            f"Kimodo Python package not available in current environment ({exc}). "
            "Run `bash workers/py/motion_kimodo/setup.sh` on gpu-lab or Colab first."
        ) from exc

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    model, loaded_model_name = load_model(
        resolved_model,
        device=device,
        default_family="Kimodo",
        return_resolved_name=True,
    )
    skeleton = getattr(model, "skeleton", None)
    model_fps = int(round(float(getattr(model, "fps", fps))))
    diffusion_steps = int(manifest.get("diffusionSteps") or 50)

    candidates: list[dict[str, Any]] = []
    errors: list[str] = []
    ordered_items = _topo_sort_items(items)
    # Cache external pose seeds by resolved path and generated clips by (item_id, seed)
    seed_cache: dict[str, dict[str, Any]] = {}
    generated_cache: dict[tuple[str, int], dict[str, Any]] = {}
    generated_default: dict[str, dict[str, Any]] = {}
    manifest_dir = Path(str(manifest.get("_manifestDir") or out_dir)).resolve()

    def resolve_pose_source(ref: dict[str, Any], cur_seed: int) -> dict[str, Any] | None:
        cid = ref.get("clipId")
        if isinstance(cid, str) and cid:
            return generated_cache.get((cid, cur_seed)) or generated_default.get(cid)
        raw_p = ref.get("path")
        if isinstance(raw_p, str) and raw_p.strip():
            p = Path(raw_p.strip())
            if not p.is_absolute():
                for base in (manifest_dir, out_dir, Path.cwd()):
                    cand = (base / p).resolve()
                    if cand.is_file():
                        p = cand
                        break
            key = str(p)
            if key not in seed_cache:
                seed_cache[key] = _load_pose_seed_for_kimodo(p, skeleton, device, fps=float(model_fps))
            return seed_cache[key]
        return None

    def pick_frame_index(src_T: int, spec_frame: Any, fps_val: float) -> int:
        if spec_frame == "first" or spec_frame is None:
            return 0
        if spec_frame == "last":
            return max(0, src_T - 1)
        if isinstance(spec_frame, int):
            return max(0, min(src_T - 1, spec_frame if spec_frame >= 0 else src_T + spec_frame))
        if isinstance(spec_frame, float):
            return max(0, min(src_T - 1, int(round(spec_frame * fps_val))))
        s = str(spec_frame).strip().lower()
        if s == "first":
            return 0
        if s == "last":
            return max(0, src_T - 1)
        if s.endswith("s"):
            return max(0, min(src_T - 1, int(round(float(s[:-1]) * fps_val))))
        return max(0, min(src_T - 1, int(float(s))))

    has_motion_correction = False
    try:
        import motion_correction  # noqa: F401
        has_motion_correction = True
    except Exception:
        has_motion_correction = False

    for item in ordered_items:
        item_id = str(item.get("id") or "clip")
        texts, frame_counts, duration = build_prompt_schedule(item, model_fps)
        constraints_info = collect_constraints_summary(item, stations, model_fps)
        total_frames = sum(frame_counts)

        for seed in seeds:
            t0 = time.perf_counter()
            try:
                constraint_lst: list[Any] = []
                fb_frames: list[int] = []
                fb_pos: list[Any] = []
                fb_rot: list[Any] = []
                fb_smooth: list[Any] = []
                use_smooth_all = True
                hand_kfs: dict[str, tuple[list[int], list[Any], list[Any]]] = {}

                # Build FullBodyConstraintSet / EndEffectorConstraintSet from poseKeyframes & start/endPoseFrom
                if constraints_info["poseKeyframes"] and skeleton is not None:
                    for pk in constraints_info["poseKeyframes"]:
                        src = resolve_pose_source(pk, seed)
                        if src is None:
                            raise ValueError(f"{item_id}: poseKeyframe source missing ({pk})")
                        src_T = int(src["posed_joints"].shape[0])
                        if pk.get("at") == "start":
                            dst_f = 0
                        elif pk.get("at") == "end":
                            dst_f = total_frames - 1
                        elif "frame" in pk and isinstance(pk["frame"], int) and "t" not in pk:
                            dst_f = max(0, min(total_frames - 1, pk["frame"]))
                        else:
                            dst_f = max(0, min(total_frames - 1, int(round(float(pk.get("t", 0.0)) * model_fps))))

                        sf_raw = pk.get("sourceTimeSec") if "sourceTimeSec" in pk else pk.get("sourceFrame", pk.get("frame", "first"))
                        if pk.get("at") in ("start", "end") and "sourceFrame" not in pk and "sourceTimeSec" not in pk:
                            sf_raw = pk.get("frame", "first")
                        src_f = pick_frame_index(src_T, sf_raw, float(model_fps))

                        # Optional multi-frame boundary window (`windowFrames: 2..5`) locks BOTH C0 pose
                        # and C1 velocity/momentum across In -> Loop -> Out clip joins!
                        win_n = max(1, min(8, int(pk.get("windowFrames") or 1)))
                        frame_pairs: list[tuple[int, int]] = []
                        if pk.get("at") == "end" and win_n > 1:
                            # Align final `win_n` frames of this clip to `src_f .. src_f + win_n - 1`
                            for k in range(win_n):
                                df = max(0, min(total_frames - 1, total_frames - win_n + k))
                                sf = max(0, min(src_T - 1, src_f + k))
                                frame_pairs.append((df, sf))
                        elif pk.get("at") == "start" and win_n > 1:
                            # Align first `win_n` frames of this clip to `src_f - (win_n - 1) .. src_f`
                            for k in range(win_n):
                                df = max(0, min(total_frames - 1, k))
                                sf = max(0, min(src_T - 1, src_f - (win_n - 1) + k))
                                frame_pairs.append((df, sf))
                        else:
                            for k in range(win_n):
                                df = max(0, min(total_frames - 1, dst_f + k))
                                sf = max(0, min(src_T - 1, src_f + k))
                                frame_pairs.append((df, sf))

                        off_xz = pk.get("offsetXZ")
                        scope = str(pk.get("scope") or "fullbody").strip().lower()
                        for df_k, sf_k in frame_pairs:
                            pj = src["posed_joints"][sf_k].clone()
                            gr = src["global_rot_mats"][sf_k].clone()
                            sr = src["smooth_root_pos"][sf_k].clone() if src.get("smooth_root_pos") is not None else None

                            # Optional XZ root shift (e.g. align start/end boundary to rootPath waypoint)
                            if isinstance(off_xz, (list, tuple)) and len(off_xz) == 2:
                                dx, dz = float(off_xz[0]), float(off_xz[1])
                                pj[:, 0] += dx
                                pj[:, 2] += dz
                                if sr is not None:
                                    sr[0] += dx
                                    sr[2] += dz

                            if scope == "fullbody":
                                if df_k not in fb_frames:
                                    fb_frames.append(df_k)
                                    fb_pos.append(pj)
                                    fb_rot.append(gr)
                                    if sr is not None:
                                        fb_smooth.append(sr[[0, 2]])
                                    else:
                                        use_smooth_all = False
                            elif scope in ("right-hand", "left-hand", "both-hands", "hands"):
                                bucket = hand_kfs.setdefault(scope, ([], [], []))
                                if df_k not in bucket[0]:
                                    bucket[0].append(df_k)
                                    bucket[1].append(pj)
                                    bucket[2].append(gr)

                if fb_frames and skeleton is not None:
                    order_fb = sorted(range(len(fb_frames)), key=lambda i: fb_frames[i])
                    f_idx_t = torch.tensor([fb_frames[i] for i in order_fb], dtype=torch.long, device=device)
                    g_pos_t = torch.stack([fb_pos[i] for i in order_fb], dim=0).to(device=device, dtype=torch.float32)
                    g_rot_t = torch.stack([fb_rot[i] for i in order_fb], dim=0).to(device=device, dtype=torch.float32)
                    sm_t = (
                        torch.stack([fb_smooth[i] for i in order_fb], dim=0).to(device=device, dtype=torch.float32)
                        if use_smooth_all and len(fb_smooth) == len(fb_frames)
                        else None
                    )
                    constraint_lst.append(
                        FullBodyConstraintSet(skeleton, f_idx_t, g_pos_t, g_rot_t, smooth_root_2d=sm_t).to(device=device)
                    )

                hand_constrained_frames: set[int] = set()
                for scope, (h_frames, h_pos, h_rot) in hand_kfs.items():
                    if not h_frames or skeleton is None:
                        continue
                    hand_constrained_frames.update(h_frames)
                    ord_h = sorted(range(len(h_frames)), key=lambda i: h_frames[i])
                    f_t = torch.tensor([h_frames[i] for i in ord_h], dtype=torch.long, device=device)
                    gp_t = torch.stack([h_pos[i] for i in ord_h], dim=0).to(device=device, dtype=torch.float32)
                    gr_t = torch.stack([h_rot[i] for i in ord_h], dim=0).to(device=device, dtype=torch.float32)
                    if scope == "right-hand":
                        c_hand = RightHandConstraintSet(skeleton, f_t, gp_t, gr_t, smooth_root_2d=None)
                    elif scope == "left-hand":
                        c_hand = LeftHandConstraintSet(skeleton, f_t, gp_t, gr_t, smooth_root_2d=None)
                    else:
                        c_hand = EndEffectorConstraintSet(
                            skeleton, f_t, gp_t, gr_t, smooth_root_2d=None, joint_names=["LeftHand", "RightHand"]
                        )
                    constraint_lst.append(c_hand.to(device=device))

                # Attach native Kimodo EndEffectorConstraintSet(s) for sparse endEffectorPins / station contacts.
                # Group pins by joint name so each EE uses Kimodo's in-distribution constraint class
                # (RightHandConstraintSet / LeftHandConstraintSet / LeftFootConstraintSet / RightFootConstraintSet)
                # and receives MotionCorrection post-process IK enforcement.
                applied_ee_pins = 0
                ee_constrained_frames: set[int] = set()
                if constraints_info["endEffectorPins"] and skeleton is not None:
                    pins_by_joint: dict[str, dict[int, list[float]]] = {}
                    for pin in constraints_info["endEffectorPins"]:
                        jname = str(pin.get("joint") or "")
                        if jname not in _KIMODO_SUPPORTED_EE_JOINTS:
                            raise ValueError(
                                f"{item_id}: endEffectorPin joint {jname!r} is not supported by Kimodo "
                                f"(supported: {', '.join(_KIMODO_SUPPORTED_EE_JOINTS)})"
                            )
                        f_clamped = max(0, min(total_frames - 1, int(pin["frame"])))
                        pos3 = pin["position"]
                        pins_by_joint.setdefault(jname, {})[f_clamped] = [
                            float(pos3[0]),
                            float(pos3[1]),
                            float(pos3[2]),
                        ]

                    ee_cls_map = {
                        "RightHand": RightHandConstraintSet,
                        "LeftHand": LeftHandConstraintSet,
                        "LeftFoot": LeftFootConstraintSet,
                        "RightFoot": RightFootConstraintSet,
                    }
                    for jname, frame_map in pins_by_joint.items():
                        frames_sorted = sorted(frame_map.keys())
                        ee_pos_list: list[Any] = []
                        ee_rot_list: list[Any] = []
                        ee_sm_list: list[Any] = []
                        for f_idx in frames_sorted:
                            rxz = interpolate_root_xz(constraints_info["waypoints"], f_idx)
                            pj_f, gr_f, sm_f = build_ee_pin_pose_for_skeleton(
                                {jname: frame_map[f_idx]}, rxz, skeleton, device
                            )
                            ee_pos_list.append(pj_f)
                            ee_rot_list.append(gr_f)
                            ee_sm_list.append(sm_f)
                        f_t = torch.tensor(frames_sorted, dtype=torch.long, device=device)
                        gp_t = torch.stack(ee_pos_list, dim=0).to(device=device, dtype=torch.float32)
                        gr_t = torch.stack(ee_rot_list, dim=0).to(device=device, dtype=torch.float32)
                        sm_t = torch.stack(ee_sm_list, dim=0).to(device=device, dtype=torch.float32)
                        if jname in ee_cls_map:
                            c_ee = ee_cls_map[jname](skeleton, f_t, gp_t, gr_t, smooth_root_2d=sm_t)
                        else:
                            c_ee = EndEffectorConstraintSet(
                                skeleton, f_t, gp_t, gr_t, smooth_root_2d=sm_t, joint_names=[jname]
                            )
                        constraint_lst.append(c_ee.to(device=device))
                        ee_constrained_frames.update(frames_sorted)
                        applied_ee_pins += len(frames_sorted)

                # Attach Root2D waypoints on frames NOT already constrained by FullBody/Hand/EE constraints
                root_constrained_frames: set[int] = set(fb_frames) | hand_constrained_frames | ee_constrained_frames
                if constraints_info["waypoints"] and skeleton is not None:
                    wp_filtered = [
                        w for w in constraints_info["waypoints"]
                        if min(total_frames - 1, w["frame"]) not in root_constrained_frames
                    ]
                    if wp_filtered:
                        wp_frame_list = [min(total_frames - 1, w["frame"]) for w in wp_filtered]
                        root_constrained_frames.update(wp_frame_list)
                        wp_frames = torch.tensor(wp_frame_list, dtype=torch.long, device=device)
                        wp_xz = torch.tensor(
                            [[w["x"], w["z"]] for w in wp_filtered],
                            dtype=torch.float32,
                            device=device,
                        )
                        constraint_lst.append(Root2DConstraintSet(skeleton, wp_frames, wp_xz).to(device=device))

                seed_everything(seed)
                output = model(
                    texts,
                    frame_counts,
                    constraint_lst=constraint_lst,
                    num_denoising_steps=diffusion_steps,
                    num_samples=1,
                    multi_prompt=True,
                    num_transition_frames=5,
                    post_processing=has_motion_correction,
                    return_numpy=True,
                )

                dst_bvh = cand_dir / f"{item_id}_seed{seed}.bvh"
                dst_npz = cand_dir / f"{item_id}_seed{seed}.npz"

                # Save Kimodo NPZ (exact format expected by ProtoMotions convert_soma23_npz_to_proto.py!)
                n_samples = int(output["posed_joints"].shape[0])
                single = {
                    k: (v[0] if hasattr(v, "shape") and len(v.shape) > 0 and v.shape[0] == n_samples else v)
                    for k, v in output.items()
                }
                save_kimodo_npz(str(dst_npz), single)

                # Cache generated tensors aligned to model skeleton (handles SOMA-77 -> SOMA-30) for downstream pose-locked clips!
                cached_pj = torch.from_numpy(np.asarray(single["posed_joints"], dtype=np.float32)).to(device)
                cached_gr = torch.from_numpy(np.asarray(single["global_rot_mats"], dtype=np.float32)).to(device)
                cached_pj, cached_gr = _align_pose_tensors_to_skeleton(cached_pj, cached_gr, skeleton, device)
                cached_entry = {
                    "posed_joints": cached_pj,
                    "global_rot_mats": cached_gr,
                    "smooth_root_pos": (
                        torch.from_numpy(np.asarray(single["smooth_root_pos"], dtype=np.float32)).to(device)
                        if "smooth_root_pos" in single
                        else None
                    ),
                }
                generated_cache[(item_id, seed)] = cached_entry
                if item_id not in generated_default:
                    generated_default[item_id] = cached_entry

                # Export SOMA-77 BVH (primary handoff to `@asset-studio/motion` canonical bridge)
                skel_out = skeleton
                if isinstance(skel_out, SOMASkeleton30):
                    skel_out = skel_out.somaskel77.to(device)
                joints_pos = torch.from_numpy(np.asarray(output["posed_joints"][0])).to(device)
                joints_rot = torch.from_numpy(np.asarray(output["global_rot_mats"][0])).to(device)
                local_rot_mats = global_rots_to_local_rots(joints_rot, skel_out)
                root_positions = joints_pos[:, skel_out.root_idx, :]
                save_motion_bvh(
                    str(dst_bvh),
                    local_rot_mats,
                    root_positions,
                    skeleton=skel_out,
                    fps=model_fps,
                    standard_tpose=True,
                )

                elapsed = round(time.perf_counter() - t0, 3)
                cand_entry: dict[str, Any] = {
                    "itemId": item_id,
                    "seed": seed,
                    "bvhPath": str(dst_bvh.relative_to(out_dir)),
                    "npzPath": str(dst_npz.relative_to(out_dir)),
                    "durationSec": round(total_frames / model_fps, 3),
                    "elapsedSec": elapsed,
                    "model": loaded_model_name,
                    "fullBodyKeyframes": fb_frames,
                    "endEffectorPinsApplied": applied_ee_pins,
                }
                candidates.append(cand_entry)
            except Exception as run_exc:
                msg = f"{item_id} seed={seed}: {run_exc}"
                print(f"[kimodo] ERROR {msg}", file=sys.stderr, flush=True)
                errors.append(msg)
                candidates.append(
                    {
                        "itemId": item_id,
                        "seed": seed,
                        "durationSec": duration,
                        "elapsedSec": round(time.perf_counter() - t0, 3),
                        "model": loaded_model_name,
                        "error": str(run_exc),
                    }
                )

    expected_item_ids = [str(it.get("id") or "clip") for it in ordered_items]
    ok = len(expected_item_ids) > 0 and all(
        any(c.get("itemId") == iid and not c.get("error") for c in candidates)
        for iid in expected_item_ids
    )
    return {
        "schema": "motion-job-result/1",
        "jobId": str(manifest.get("jobId") or "kimodo-job"),
        "backend": "kimodo",
        "model": loaded_model_name,
        "host": os.uname().nodename,
        "ok": ok,
        "candidates": candidates,
        **({"errors": errors} if errors else {}),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Stateless Kimodo motion-job/1 worker")
    parser.add_argument("--manifest", required=True, help="Path to motion-job/1 JSON manifest")
    parser.add_argument("--out-dir", required=True, help="Output directory for candidates and result.json")
    parser.add_argument("--model", default="", help="Override model checkpoint (kimodo-soma-rp | kimodo-soma-seed)")
    parser.add_argument(
        "--text-encoder-device",
        default=os.environ.get("TEXT_ENCODER_DEVICE", "cpu"),
        choices=["cpu", "cuda"],
        help="Device for Llama-3 text encoder (default: cpu to conserve VRAM)",
    )
    parser.add_argument("--cache-dir", default="", help="HF/Torch cache root (defaults to /mnt/den-nas-dev/gpu-lab/kimodo-cache if present)")
    parser.add_argument("--demo-bvh-dir", default="", help="Optional directory of SOMA-77 .bvh files for offline pipeline verification")
    parser.add_argument("--dry-run", action="store_true", help="Validate manifest and print constraint summary without GPU inference")
    args = parser.parse_args()

    manifest_path = Path(args.manifest).resolve()
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schema") != "motion-job/1":
        print(f"ERROR: expected schema motion-job/1, got {manifest.get('schema')!r}", file=sys.stderr)
        return 2
    manifest["_manifestDir"] = str(manifest_path.parent)

    cache_used = configure_cache_env(args.cache_dir or None)
    model_name = args.model or str(manifest.get("model") or "kimodo-soma-rp")
    fps = int(manifest.get("fps") or 30)
    stations = manifest.get("stations") or {}

    if args.dry_run:
        plan = []
        for item in manifest.get("items") or []:
            texts, frames, dur = build_prompt_schedule(item, fps)
            plan.append(
                {
                    "id": item.get("id"),
                    "prompts": texts,
                    "frameCounts": frames,
                    "durationSec": dur,
                    "constraints": collect_constraints_summary(item, stations, fps),
                }
            )
        summary = {
            "schema": "motion-job-dryrun/1",
            "ok": True,
            "model": MODEL_ALIASES.get(model_name.lower(), model_name),
            "textEncoderDevice": args.text_encoder_device,
            "cacheDir": cache_used,
            "seeds": manifest.get("seeds") or [1, 2, 3, 4],
            "items": plan,
        }
        print(json.dumps(summary, indent=2))
        return 0

    demo_dir = Path(args.demo_bvh_dir).resolve() if args.demo_bvh_dir else None
    result = run_kimodo_inference(
        manifest=manifest,
        out_dir=out_dir,
        model_name=model_name,
        text_encoder_device=args.text_encoder_device,
        demo_bvh_dir=demo_dir,
    )
    res_path = out_dir / "result.json"
    res_path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
