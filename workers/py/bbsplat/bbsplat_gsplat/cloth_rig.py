#!/usr/bin/env python3
"""2-tier cloth-sheet garment rigging (skirts, split long coats, and back cloaks) for
solid-mesh Selective Hybrid characters on the canonical 125-bone Parahuman skeleton.

Adds 2-tier skirt/coat columns (`Skirt0_U`/`Skirt0_L` .. `Skirt{N-1}_U`/`Skirt{N-1}_L`)
under `pelvis` matching WorldRpg.Kit's `SplatClothSkirt` (`Bell` / `Slit` / `Cloak` modes),
isolates hanging back cloaks from arm/leg bones so arms never tear capes, smoothly weights
the solid garment triangle mesh + hem accent billboards onto the cloth sheet, solves an
XPBD leg-capsule cloth sheet per embedded animation clip so previews flow smoothly around
stepping legs with zero ripping, and writes `extras.skirt` so rusty-dagger's live
`SplatSkirt.cs` drives the exact same bones at runtime.
"""
from __future__ import annotations

import json
import math
import struct
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation

from bbsplat_gsplat.export_atlas import BBBIN_DTYPE, BBBIN_MAGIC, write_billboard_bin
from bbsplat_gsplat.rig_hybrid import _read_accessor, _read_glb


def _write_glb(path: Path, gltf: dict, bin_bytes: bytes) -> None:
    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    while len(json_bytes) % 4:
        json_bytes += b" "
    bin_pad = bytearray(bin_bytes)
    while len(bin_pad) % 4:
        bin_pad.append(0)
    total = 12 + 8 + len(json_bytes) + 8 + len(bin_pad)
    with Path(path).open("wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total))
        f.write(struct.pack("<I4s", len(json_bytes), b"JSON"))
        f.write(json_bytes)
        f.write(struct.pack("<I4s", len(bin_pad), b"BIN\x00"))
        f.write(bin_pad)


def _append_accessor(
    gltf: dict,
    bin_buf: bytearray,
    arr: np.ndarray,
    component_type: int,
    acc_type: str,
    normalized: bool = False,
    with_bounds: bool = False,
) -> int:
    while len(bin_buf) % 4:
        bin_buf.append(0)
    raw = np.ascontiguousarray(arr).tobytes()
    bv_idx = len(gltf["bufferViews"])
    gltf["bufferViews"].append({"buffer": 0, "byteOffset": len(bin_buf), "byteLength": len(raw)})
    bin_buf.extend(raw)
    acc: dict = {
        "bufferView": bv_idx,
        "componentType": component_type,
        "count": int(arr.shape[0]),
        "type": acc_type,
    }
    if normalized:
        acc["normalized"] = True
    if with_bounds:
        acc["min"] = [float(x) for x in np.atleast_1d(arr.min(axis=0))]
        acc["max"] = [float(x) for x in np.atleast_1d(arr.max(axis=0))]
    idx = len(gltf["accessors"])
    gltf["accessors"].append(acc)
    return idx


def _point_to_seg_dist(P: np.ndarray, A: np.ndarray, B: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """Distance from points P (N,3) to segment AB, and parameter t in [0,1]."""
    ab = B - A
    ab2 = float(np.dot(ab, ab))
    if ab2 < 1e-10:
        return np.linalg.norm(P - A, axis=1), np.zeros(len(P), dtype=np.float64)
    t = np.clip(np.sum((P - A) * ab, axis=1) / ab2, 0.0, 1.0)
    closest = A + t[:, None] * ab
    return np.linalg.norm(P - closest, axis=1), t


def _push_out_capsule(P: np.ndarray, A: np.ndarray, B: np.ndarray, radius: float) -> np.ndarray:
    """Push points P outside capsule (A, B, radius) in-place-compatible return."""
    ab = B - A
    ab2 = float(np.dot(ab, ab))
    if ab2 < 1e-10:
        return P
    t = np.clip(np.sum((P - A) * ab, axis=1) / ab2, 0.0, 1.0)
    closest = A + t[:, None] * ab
    diff = P - closest
    dist = np.linalg.norm(diff, axis=1)
    inside = dist < radius
    if np.any(inside):
        nrm = diff[inside] / np.maximum(dist[inside, None], 1e-6)
        P = P.copy()
        P[inside] = closest[inside] + nrm * radius
    return P


def _sample_clip_joint_worlds(
    gltf: dict,
    blob: bytes,
    anim: dict,
    skin_joints: List[int],
    n_frames: int,
) -> Tuple[np.ndarray, np.ndarray]:
    """Sample world transforms (T, J, 4, 4) of all skin joints over an animation clip."""
    nodes = gltf["nodes"]
    n_nodes = len(nodes)
    parent = [-1] * n_nodes
    for ni, nd in enumerate(nodes):
        for ch in nd.get("children", []):
            parent[ch] = ni

    # Base local TRS
    base_t = np.zeros((n_nodes, 3), dtype=np.float64)
    base_r = np.zeros((n_nodes, 4), dtype=np.float64)
    base_r[:, 3] = 1.0
    base_s = np.ones((n_nodes, 3), dtype=np.float64)
    for ni, nd in enumerate(nodes):
        if "translation" in nd:
            base_t[ni] = nd["translation"]
        if "rotation" in nd:
            base_r[ni] = nd["rotation"]
        if "scale" in nd:
            base_s[ni] = nd["scale"]

    # Decode animation channels
    channels_by_node: Dict[Tuple[int, str], Tuple[np.ndarray, np.ndarray]] = {}
    duration = 0.0
    for ch in anim.get("channels", []):
        tgt = ch.get("target", {})
        if "node" not in tgt or "path" not in tgt:
            continue
        samp = anim["samplers"][ch["sampler"]]
        ts = _read_accessor(gltf, blob, samp["input"]).reshape(-1).astype(np.float64)
        vals = _read_accessor(gltf, blob, samp["output"]).astype(np.float64)
        if len(ts):
            duration = max(duration, float(ts[-1]))
        channels_by_node[(tgt["node"], tgt["path"])] = (ts, vals)

    if duration <= 1e-5:
        duration = 1.0
    times = np.linspace(0.0, duration, n_frames, endpoint=True)

    # Topological order for FK
    order: List[int] = []
    visited = set()
    def visit(u: int):
        if u in visited:
            return
        if parent[u] != -1:
            visit(parent[u])
        visited.add(u)
        order.append(u)
    for j in skin_joints:
        visit(j)

    def interp_vec(ts, vals, t):
        if len(ts) == 1 or t <= ts[0]:
            return vals[0]
        if t >= ts[-1]:
            return vals[-1]
        hi = int(np.searchsorted(ts, t))
        lo = hi - 1
        a = (t - ts[lo]) / max(ts[hi] - ts[lo], 1e-9)
        return (1.0 - a) * vals[lo] + a * vals[hi]

    def interp_quat(ts, vals, t):
        if len(ts) == 1 or t <= ts[0]:
            q = vals[0]
        elif t >= ts[-1]:
            q = vals[-1]
        else:
            hi = int(np.searchsorted(ts, t))
            lo = hi - 1
            a = (t - ts[lo]) / max(ts[hi] - ts[lo], 1e-9)
            q0, q1 = vals[lo], vals[hi]
            if float(np.dot(q0, q1)) < 0.0:
                q1 = -q1
            q = (1.0 - a) * q0 + a * q1
        return q / max(float(np.linalg.norm(q)), 1e-9)

    worlds = np.zeros((n_frames, len(skin_joints), 4, 4), dtype=np.float64)
    node_world = [np.eye(4, dtype=np.float64) for _ in range(n_nodes)]
    for fi, t in enumerate(times):
        for u in order:
            tr = base_t[u]
            rt = base_r[u]
            sc = base_s[u]
            if (u, "translation") in channels_by_node:
                tr = interp_vec(*channels_by_node[(u, "translation")], t)
            if (u, "rotation") in channels_by_node:
                rt = interp_quat(*channels_by_node[(u, "rotation")], t)
            if (u, "scale") in channels_by_node:
                sc = interp_vec(*channels_by_node[(u, "scale")], t)
            M = np.eye(4, dtype=np.float64)
            M[:3, :3] = Rotation.from_quat(rt).as_matrix() * sc[None, :]
            M[:3, 3] = tr
            node_world[u] = node_world[parent[u]] @ M if parent[u] != -1 else M
        for ji, jnode in enumerate(skin_joints):
            worlds[fi, ji] = node_world[jnode]
    return times, worlds


def _minimal_rot_from_dirs(v0: np.ndarray, v1: np.ndarray) -> np.ndarray:
    """3x3 minimal rotation taking unit vector v0 onto unit vector v1."""
    a = v0 / max(float(np.linalg.norm(v0)), 1e-9)
    b = v1 / max(float(np.linalg.norm(v1)), 1e-9)
    c = float(np.clip(np.dot(a, b), -1.0, 1.0))
    if c > 0.999999:
        return np.eye(3, dtype=np.float64)
    if c < -0.999999:
        orth = np.array([1.0, 0.0, 0.0]) if abs(a[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
        axis = np.cross(a, orth)
        axis /= max(float(np.linalg.norm(axis)), 1e-9)
        return Rotation.from_rotvec(axis * math.pi).as_matrix()
    axis = np.cross(a, b)
    s = float(np.linalg.norm(axis))
    axis /= max(s, 1e-9)
    angle = math.atan2(s, c)
    return Rotation.from_rotvec(axis * angle).as_matrix()


def _solve_xpbd_cloth_sheet(
    rest_grid: np.ndarray,  # (C, R, 3) in pelvis local space
    leg_frames_pelvis: np.ndarray,  # (T, 6, 3) [l_hip, l_knee, l_foot, r_hip, r_knee, r_foot] in pelvis local space
    mode: str,  # "bell" | "slit" | "cloak"
    bone_cols: List[int],
    n_passes: int = 2,
    substeps: int = 6,
    thigh_r: float = 0.095,
    shin_r: float = 0.075,
) -> Tuple[np.ndarray, np.ndarray]:
    """Solve 2-tier XPBD cloth sheet in pelvis local space over T frames.
    Returns (upper_quats (T, K, 4), lower_quats (T, K, 4)) local xyzw rotations for each bone column."""
    C, R, _ = rest_grid.shape
    T = len(leg_frames_pelvis)
    knee_row = R // 2
    closed = mode == "bell"

    # Build structural constraints: warp (vertical), weft (horizontal), shear (diagonal)
    warp_edges: List[Tuple[int, int, int, int, float]] = []
    weft_edges: List[Tuple[int, int, int, int, float]] = []
    for c in range(C):
        for r in range(R - 1):
            d = float(np.linalg.norm(rest_grid[c, r + 1] - rest_grid[c, r]))
            warp_edges.append((c, r, c, r + 1, d))
    for c in range(C):
        cn = (c + 1) % C
        if not closed and cn == 0:
            continue
        for r in range(1, R):
            # In slit mode, keep top two rows coupled or open below row 1
            d = float(np.linalg.norm(rest_grid[cn, r] - rest_grid[c, r]))
            weft_edges.append((c, r, cn, r, d))

    # Measure rest clearance to rest leg capsules so rest pose doesn't flare
    rest_legs = leg_frames_pelvis[0]
    P_rest = rest_grid.reshape(-1, 3)
    d_lt, _ = _point_to_seg_dist(P_rest, rest_legs[0], rest_legs[1])
    d_ls, _ = _point_to_seg_dist(P_rest, rest_legs[1], rest_legs[2])
    d_rt, _ = _point_to_seg_dist(P_rest, rest_legs[3], rest_legs[4])
    d_rs, _ = _point_to_seg_dist(P_rest, rest_legs[4], rest_legs[5])
    # Effective per-point capsule radius capped at rest distance so at rest cloth stays put
    r_lt = np.minimum(thigh_r, d_lt * 0.96).reshape(C, R)
    r_ls = np.minimum(shin_r, d_ls * 0.96).reshape(C, R)
    r_rt = np.minimum(thigh_r, d_rt * 0.96).reshape(C, R)
    r_rs = np.minimum(shin_r, d_rs * 0.96).reshape(C, R)

    pos = rest_grid.copy()
    prev = rest_grid.copy()
    saved_grids = np.zeros((T, C, R, 3), dtype=np.float64)

    for p_idx in range(n_passes):
        for fi in range(T):
            legs = leg_frames_pelvis[fi]
            # Interpolate leg motion across substeps from previous frame
            legs_prev = leg_frames_pelvis[(fi - 1) % T]
            for s in range(substeps):
                a = (s + 1) / substeps
                lg = (1.0 - a) * legs_prev + a * legs
                vel = (pos - prev) * 0.72
                prev = pos.copy()
                # Gentle home spring toward rest shape so cloth settles smoothly
                pos = pos + vel + (rest_grid - pos) * 0.14
                pos[:, 0, :] = rest_grid[:, 0, :]  # top row pinned to pelvis

                # Push outside thigh & shin capsules (per-point rest-capped radii)
                for (i0, i1, rad_grid) in [
                    (0, 1, r_lt),
                    (1, 2, r_ls),
                    (3, 4, r_rt),
                    (4, 5, r_rs),
                ]:
                    A, B = lg[i0], lg[i1]
                    ab = B - A
                    ab2 = float(np.dot(ab, ab))
                    if ab2 < 1e-10:
                        continue
                    P_flat = pos[:, 1:, :].reshape(-1, 3)
                    rad_flat = rad_grid[:, 1:].reshape(-1)
                    t_seg = np.clip(np.sum((P_flat - A) * ab, axis=1) / ab2, 0.0, 1.0)
                    closest = A + t_seg[:, None] * ab
                    diff = P_flat - closest
                    dist = np.linalg.norm(diff, axis=1)
                    inside = dist < rad_flat
                    if np.any(inside):
                        nrm = diff[inside] / np.maximum(dist[inside, None], 1e-6)
                        P_flat[inside] = closest[inside] + nrm * rad_flat[inside, None]
                        pos[:, 1:, :] = P_flat.reshape(C, R - 1, 3)

                # XPBD distance constraints (3 iterations: stiff warp, softer weft)
                for _ in range(3):
                    for c0, r0, c1, r1, d0 in warp_edges:
                        delta = pos[c1, r1] - pos[c0, r0]
                        d = float(np.linalg.norm(delta))
                        if d < 1e-8:
                            continue
                        corr = (d - d0) / d * delta
                        if r0 == 0:
                            pos[c1, r1] -= corr * 0.92
                        else:
                            pos[c0, r0] += corr * 0.46
                            pos[c1, r1] -= corr * 0.46
                    for c0, r0, c1, r1, d0 in weft_edges:
                        delta = pos[c1, r1] - pos[c0, r0]
                        d = float(np.linalg.norm(delta))
                        if d < 1e-8:
                            continue
                        # Allow modest weft stretch so front knee push doesn't pinch sides inward
                        if d > d0 * 1.06 or d < d0 * 0.94:
                            target_d = d0 * 1.06 if d > d0 else d0 * 0.94
                            corr = (d - target_d) / d * delta * 0.30
                            pos[c0, r0] += corr
                            pos[c1, r1] -= corr
                pos[:, 0, :] = rest_grid[:, 0, :]

            if p_idx == n_passes - 1:
                saved_grids[fi] = pos

    # Convert solved sheet columns into 2-tier upper & lower joint local rotations
    K = len(bone_cols)
    upper_q = np.zeros((T, K, 4), dtype=np.float32)
    lower_q = np.zeros((T, K, 4), dtype=np.float32)
    for ki, col in enumerate(bone_cols):
        rest_u = rest_grid[col, knee_row] - rest_grid[col, 0]
        rest_l = rest_grid[col, R - 1] - rest_grid[col, knee_row]
        for fi in range(T):
            cur_u = saved_grids[fi, col, knee_row] - saved_grids[fi, col, 0]
            cur_l = saved_grids[fi, col, R - 1] - saved_grids[fi, col, knee_row]
            R_u = _minimal_rot_from_dirs(rest_u, cur_u)
            # Lower joint is child of upper joint, so express cur_l in upper joint's rotated frame
            cur_l_in_u = R_u.T @ cur_l
            R_l = _minimal_rot_from_dirs(rest_l, cur_l_in_u)
            upper_q[fi, ki] = Rotation.from_matrix(R_u).as_quat().astype(np.float32)
            lower_q[fi, ki] = Rotation.from_matrix(R_l).as_quat().astype(np.float32)
    return upper_q, lower_q


def apply_cloth_rig(
    bundle_dir: Path,
    stem: str,
    mode: str = "bell",  # "bell" | "slit"
    n_bone_cols: int = 8,
    cloak_isolate: bool = False,
    y_hem_min: float = 0.22,
    y_top_offset: float = -0.02,
    slit_half_angle_deg: float = 14.0,
) -> dict:
    """Upgrade an existing Parahuman 125-bone bundle in-place with 2-tier skirt/coat bones,
    optional back-cloak arm/leg isolation, XPBD cloth-sheet animation tracks, and Engine
    `extras.skirt` metadata."""
    core_glb = bundle_dir / f"{stem}_core.glb"
    bbbin_path = bundle_dir / f"{stem}.bbbin"
    gltf, blob = _read_glb(core_glb)
    bin_buf = bytearray(blob)

    skin = gltf["skins"][0]
    joints: List[int] = list(skin["joints"])
    jnames = [gltf["nodes"][j].get("name", f"joint_{i}") for i, j in enumerate(joints)]
    name_to_ji = {n: i for i, n in enumerate(jnames)}

    ibms = _read_accessor(gltf, blob, skin["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)
    world_rest = np.linalg.inv(ibms)  # (J, 4, 4)

    pelvis_ji = name_to_ji["pelvis"]
    pelvis_node = joints[pelvis_ji]
    pelvis_w = world_rest[pelvis_ji]
    pelvis_w_inv = np.linalg.inv(pelvis_w)
    pelvis_pos = pelvis_w[:3, 3]

    leg_names = ["thigh_l", "calf_l", "foot_l", "thigh_r", "calf_r", "foot_r"]
    leg_jis = [name_to_ji[n] for n in leg_names]
    leg_rest_pos = np.array([world_rest[ji, :3, 3] for ji in leg_jis], dtype=np.float64)

    arm_names = {
        n for n in jnames
        if any(k in n for k in ("upperarm", "lowerarm", "hand", "thumb", "index", "middle", "ring", "pinky", "clavicle"))
    }
    arm_jis = {name_to_ji[n] for n in arm_names}
    leg_all_jis = {
        name_to_ji[n] for n in jnames
        if any(k in n for k in ("thigh", "calf", "foot", "ball", "toe"))
    }

    # Read base mesh vertices, joints, weights
    prim = gltf["meshes"][0]["primitives"][0]
    V = _read_accessor(gltf, blob, prim["attributes"]["POSITION"]).astype(np.float64)
    J_raw = _read_accessor(gltf, blob, prim["attributes"]["JOINTS_0"]).astype(np.int32)
    W_raw = _read_accessor(gltf, blob, prim["attributes"]["WEIGHTS_0"])
    if W_raw.dtype == np.uint8:
        W = W_raw.astype(np.float64) / 255.0
    else:
        W = W_raw.astype(np.float64)

    # 1. Optional back-cloak isolation (strip arm & leg weights from hanging cloak behind arms/torso!)
    cloak_isolated_verts = 0
    cloak_mask = np.zeros(len(V), dtype=bool)
    if cloak_isolate:
        # Arm bone segments in world rest
        sh_l, el_l, wr_l = world_rest[name_to_ji["upperarm_l"], :3, 3], world_rest[name_to_ji["lowerarm_l"], :3, 3], world_rest[name_to_ji["hand_l"], :3, 3]
        sh_r, el_r, wr_r = world_rest[name_to_ji["upperarm_r"], :3, 3], world_rest[name_to_ji["lowerarm_r"], :3, 3], world_rest[name_to_ji["hand_r"], :3, 3]
        spine2_p = world_rest[name_to_ji["spine_02"], :3, 3]
        spine3_p = world_rest[name_to_ji["spine_03"], :3, 3]
        d_al1, _ = _point_to_seg_dist(V, sh_l, el_l)
        d_al2, _ = _point_to_seg_dist(V, el_l, wr_l)
        d_ar1, _ = _point_to_seg_dist(V, sh_r, el_r)
        d_ar2, _ = _point_to_seg_dist(V, el_r, wr_r)
        min_arm_d = np.minimum(np.minimum(d_al1, d_al2), np.minimum(d_ar1, d_ar2))
        # Cloak hangs behind torso/arms (z clearly posterior to spine/arm line) and below neck
        arm_z = float(0.5 * (el_l[2] + el_r[2]))
        behind_torso = V[:, 2] < (min(spine2_p[2], arm_z) - 0.045)
        not_on_arm = min_arm_d > 0.075
        below_shoulders = V[:, 1] < float(0.5 * (sh_l[1] + sh_r[1])) + 0.04
        above_cloak_hem = V[:, 1] > 0.35
        # Any vertex behind torso outside arm tubes that currently has arm weight OR sits in back cloak zone
        has_arm_w = np.any(np.isin(J_raw, list(arm_jis)) & (W > 0.02), axis=1)
        cloak_mask = behind_torso & not_on_arm & below_shoulders & above_cloak_hem & (has_arm_w | (V[:, 1] > pelvis_pos[1] - 0.35))
        # Also catch lower cloak wings behind hips/legs that picked up arm weights
        cloak_mask |= (V[:, 2] < pelvis_pos[2] - 0.03) & (V[:, 1] < float(sh_l[1])) & (V[:, 1] > 0.30) & not_on_arm & has_arm_w
        if np.any(cloak_mask):
            sp3_ji = name_to_ji["spine_03"]
            sp2_ji = name_to_ji["spine_02"]
            sp1_ji = name_to_ji["spine_01"]
            # Smooth vertical blend from spine_03 (shoulders) -> spine_02 -> spine_01 -> pelvis (lower cloak)
            ys = V[cloak_mask, 1]
            y_sh = float(0.5 * (sh_l[1] + sh_r[1]))
            t_up = np.clip((ys - (pelvis_pos[1] - 0.25)) / max(y_sh - (pelvis_pos[1] - 0.25), 0.2), 0.0, 1.0)
            w_s3 = np.clip((t_up - 0.5) * 2.0, 0.0, 1.0)
            w_s2 = np.clip(1.0 - np.abs(t_up - 0.55) * 2.5, 0.0, 1.0)
            w_pel = np.clip((0.55 - t_up) * 1.8, 0.0, 1.0)
            ws = np.stack([w_pel, w_s2, w_s3, np.zeros_like(w_pel)], axis=1)
            ws /= np.maximum(ws.sum(axis=1, keepdims=True), 1e-8)
            J_raw[cloak_mask] = np.array([pelvis_ji, sp2_ji, sp3_ji, sp1_ji], dtype=np.int32)
            W[cloak_mask] = ws
            cloak_isolated_verts = int(cloak_mask.sum())

    # 2. Detect lower skirt / long coat vertices to drive with 2-tier cloth sheet
    y_top = float(pelvis_pos[1] + y_top_offset)
    centre_xz = np.array([0.5 * (leg_rest_pos[0, 0] + leg_rest_pos[3, 0]), 0.5 * (leg_rest_pos[0, 2] + leg_rest_pos[3, 2])], dtype=np.float64)
    # Exclude arms/hands completely from skirt detection
    has_arm_dominant = np.isin(J_raw[:, 0], list(arm_jis))
    d_lt, _ = _point_to_seg_dist(V, leg_rest_pos[0], leg_rest_pos[1])
    d_ls, _ = _point_to_seg_dist(V, leg_rest_pos[1], leg_rest_pos[2])
    d_rt, _ = _point_to_seg_dist(V, leg_rest_pos[3], leg_rest_pos[4])
    d_rs, _ = _point_to_seg_dist(V, leg_rest_pos[4], leg_rest_pos[5])
    min_leg_d = np.minimum(np.minimum(d_lt, d_ls), np.minimum(d_rt, d_rs))

    dx = V[:, 0] - centre_xz[0]
    dz = V[:, 2] - centre_xz[1]
    rad_xz = np.hypot(dx, dz)
    theta = np.arctan2(dx, dz)  # 0 = +Z (front), +pi/2 = +X (left), pi = -Z (back), -pi/2 = -X (right)

    in_height = (V[:, 1] <= y_top) & (V[:, 1] >= y_hem_min)
    if mode == "bell":
        # Closed skirt: everything below belt and above boots, excluding hands/arms
        garment_mask = in_height & (~has_arm_dominant) & (rad_xz < 0.42)
    else:
        # Open front slit coat (e.g. npc-553): exclude inner trousers/boot shafts near legs, keep coat shell
        # Notice trousers/boots sit inside the front opening (|theta| < slit_half_angle) or tightly around shin bones below coat hem
        not_front_gap = np.abs(np.degrees(theta)) >= slit_half_angle_deg
        # Outside inner leg cylinders OR above knee where coat wraps around hips
        coat_shell = (min_leg_d > 0.088) | ((V[:, 1] > leg_rest_pos[1, 1] + 0.05) & (rad_xz > 0.115))
        # Also include outer side & back coat flaps down to hem
        garment_mask = in_height & (~has_arm_dominant) & (~cloak_mask) & not_front_gap & coat_shell & (rad_xz < 0.42)

    gv = V[garment_mask]
    if len(gv) < 100:
        raise RuntimeError(f"Too few garment vertices detected ({len(gv)}) for mode={mode}")

    y_hem = float(np.percentile(gv[:, 1], 2.0))
    n_rows = 7
    n_cols = n_bone_cols * 2  # 2N sheet columns for smooth XPBD grid (matches skirt_bones.py!)
    bone_cols = [2 * k for k in range(n_bone_cols)]

    if mode == "bell":
        col_thetas = np.linspace(0.0, 2.0 * math.pi, n_cols, endpoint=False)
    else:
        # Slit mode: start just past +slit_half_angle on left front, wrap all the way around back to -slit_half_angle on right front
        s_rad = math.radians(slit_half_angle_deg)
        col_thetas = np.linspace(s_rad, 2.0 * math.pi - s_rad, n_cols, endpoint=True)
        # Normalize to [-pi, pi] for clean angular distance
    row_ys = np.linspace(y_top, y_hem, n_rows)

    # Measure garment outer contour (88th percentile radius) at each (col, row)
    g_theta_2pi = np.mod(np.arctan2(gv[:, 0] - centre_xz[0], gv[:, 2] - centre_xz[1]), 2.0 * math.pi)
    g_rad = np.hypot(gv[:, 0] - centre_xz[0], gv[:, 2] - centre_xz[1])
    rest_grid_world = np.zeros((n_cols, n_rows, 3), dtype=np.float64)
    sector_half = math.pi / n_cols * 1.45
    row_half = (y_top - y_hem) / max(n_rows - 1, 1) * 0.85

    for ci, th in enumerate(col_thetas):
        dth = np.abs(((g_theta_2pi - th + math.pi) % (2.0 * math.pi)) - math.pi)
        for ri, ry in enumerate(row_ys):
            sel = (dth < sector_half) & (np.abs(gv[:, 1] - ry) < row_half)
            if np.sum(sel) >= 5:
                r_val = float(np.percentile(g_rad[sel], 88.0))
            else:
                r_val = float(np.median(g_rad[dth < sector_half * 2.5])) if np.any(dth < sector_half * 2.5) else 0.20
            rest_grid_world[ci, ri] = [
                centre_xz[0] + r_val * math.sin(th),
                ry,
                centre_xz[1] + r_val * math.cos(th),
            ]

    # Convert rest grid to pelvis local space for XPBD simulation
    rg_h = np.concatenate([rest_grid_world, np.ones((n_cols, n_rows, 1))], axis=-1)
    rest_grid_pelvis = np.einsum("ij,crj->cri", pelvis_w_inv, rg_h)[..., :3]

    # 3. Add 2-tier skirt/coat joints to glTF skeleton under `pelvis`
    knee_row = n_rows // 2
    upper_names: List[str] = []
    lower_names: List[str] = []
    upper_jis: List[int] = []
    lower_jis: List[int] = []
    upper_nodes: List[int] = []
    lower_nodes: List[int] = []
    new_ibms_list = list(ibms)

    pelvis_children = list(gltf["nodes"][pelvis_node].get("children", []))
    for ki, col in enumerate(bone_cols):
        u_name = f"Skirt{ki}_U"
        l_name = f"Skirt{ki}_L"
        upper_names.append(u_name)
        lower_names.append(l_name)

        p_u_local = rest_grid_pelvis[col, 0]
        p_l_local = rest_grid_pelvis[col, knee_row] - rest_grid_pelvis[col, 0]
        p_u_world = rest_grid_world[col, 0]
        p_l_world = rest_grid_world[col, knee_row]

        u_node_idx = len(gltf["nodes"])
        l_node_idx = u_node_idx + 1
        gltf["nodes"].append({
            "name": u_name,
            "translation": [float(x) for x in p_u_local],
            "rotation": [0.0, 0.0, 0.0, 1.0],
            "children": [l_node_idx],
        })
        gltf["nodes"].append({
            "name": l_name,
            "translation": [float(x) for x in p_l_local],
            "rotation": [0.0, 0.0, 0.0, 1.0],
        })
        pelvis_children.append(u_node_idx)

        # World bind matrix of each new joint = pelvis rotation translated to p_u_world / p_l_world
        W_u = pelvis_w.copy(); W_u[:3, 3] = p_u_world
        W_l = pelvis_w.copy(); W_l[:3, 3] = p_l_world

        u_ji = len(joints); joints.append(u_node_idx); new_ibms_list.append(np.linalg.inv(W_u))
        l_ji = len(joints); joints.append(l_node_idx); new_ibms_list.append(np.linalg.inv(W_l))
        upper_jis.append(u_ji); lower_jis.append(l_ji)
        upper_nodes.append(u_node_idx); lower_nodes.append(l_node_idx)

    gltf["nodes"][pelvis_node]["children"] = pelvis_children
    skin["joints"] = joints
    ibms_col = np.stack([m.T for m in new_ibms_list], axis=0).astype(np.float32)
    skin["inverseBindMatrices"] = _append_accessor(gltf, bin_buf, ibms_col, 5126, "MAT4")

    # 4. Reweight garment mesh vertices smoothly onto the 2-tier skirt bones!
    bone_thetas = col_thetas[bone_cols]
    y_knee = float(row_ys[knee_row])
    fade_top = 0.06  # smoothly blend into pelvis at the belt

    def compute_cloth_weights(pts: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        th_2pi = np.mod(np.arctan2(pts[:, 0] - centre_xz[0], pts[:, 2] - centre_xz[1]), 2.0 * math.pi)
        ys = pts[:, 1]
        N = len(pts)
        out_j = np.zeros((N, 4), dtype=np.int32)
        out_w = np.zeros((N, 4), dtype=np.float64)

        for i in range(N):
            th = th_2pi[i]
            if mode == "bell":
                # Find bracketing bone columns cyclically
                idx0 = int(np.searchsorted(bone_thetas, th, side="right") - 1) % n_bone_cols
                idx1 = (idx0 + 1) % n_bone_cols
                t0 = bone_thetas[idx0]
                t1 = bone_thetas[idx1] + (2.0 * math.pi if idx1 == 0 else 0.0)
                th_adj = th + (2.0 * math.pi if (idx1 == 0 and th < t0) else 0.0)
                alpha_c = float(np.clip((th_adj - t0) / max(t1 - t0, 1e-6), 0.0, 1.0))
            else:
                # Slit mode: clamp to open arc [bone_thetas[0], bone_thetas[-1]], NEVER wrap across front slit!
                if th <= bone_thetas[0]:
                    idx0, idx1, alpha_c = 0, 0, 0.0
                elif th >= bone_thetas[-1]:
                    idx0, idx1, alpha_c = n_bone_cols - 1, n_bone_cols - 1, 0.0
                else:
                    idx0 = int(np.searchsorted(bone_thetas, th, side="right") - 1)
                    idx1 = min(idx0 + 1, n_bone_cols - 1)
                    alpha_c = float(np.clip((th - bone_thetas[idx0]) / max(bone_thetas[idx1] - bone_thetas[idx0], 1e-6), 0.0, 1.0))

            # Vertical weight: smoothly transition pelvis -> upper -> lower
            y = ys[i]
            if y >= y_knee:
                # Upper half: blend upper (1 at knee) with pelvis (at top fade)
                t_top = float(np.clip((y - (y_top - fade_top)) / max(fade_top, 1e-4), 0.0, 1.0))
                w_l = 0.0
                w_u = 1.0 - t_top
                w_p = t_top
                if idx0 == idx1:
                    out_j[i] = [upper_jis[idx0], pelvis_ji, 0, 0]
                    out_w[i] = [w_u, w_p, 0.0, 0.0]
                else:
                    out_j[i] = [upper_jis[idx0], upper_jis[idx1], pelvis_ji, 0]
                    out_w[i] = [w_u * (1.0 - alpha_c), w_u * alpha_c, w_p, 0.0]
            else:
                # Lower half: smooth blend from upper (at knee) to lower (toward hem)
                t_low = float(np.clip((y_knee - y) / max(y_knee - y_hem, 0.08), 0.0, 1.0))
                # Smoothstep so knee bend is gentle
                t_low = t_low * t_low * (3.0 - 2.0 * t_low)
                w_u = 1.0 - t_low
                w_l = t_low
                if idx0 == idx1:
                    out_j[i] = [upper_jis[idx0], lower_jis[idx0], 0, 0]
                    out_w[i] = [w_u, w_l, 0.0, 0.0]
                else:
                    out_j[i] = [upper_jis[idx0], upper_jis[idx1], lower_jis[idx0], lower_jis[idx1]]
                    out_w[i] = [w_u * (1.0 - alpha_c), w_u * alpha_c, w_l * (1.0 - alpha_c), w_l * alpha_c]

        out_w /= np.maximum(out_w.sum(axis=1, keepdims=True), 1e-8)
        return out_j, out_w

    gj, gw = compute_cloth_weights(V[garment_mask])
    J_raw[garment_mask] = gj
    W[garment_mask] = gw

    # Quantize base mesh weights cleanly to uint8 summing to 255
    W_norm = np.clip(W, 0.0, 1.0)
    W_norm /= np.maximum(W_norm.sum(axis=1, keepdims=True), 1e-8)
    W_u8 = np.floor(W_norm * 255.0).astype(np.int32)
    rem = 255 - W_u8.sum(axis=1)
    W_u8[:, 0] += rem
    W_u8 = np.clip(W_u8, 0, 255).astype(np.uint8)

    prim["attributes"]["JOINTS_0"] = _append_accessor(gltf, bin_buf, J_raw.astype(np.uint8), 5121, "VEC4")
    prim["attributes"]["WEIGHTS_0"] = _append_accessor(gltf, bin_buf, W_u8, 5121, "VEC4", normalized=True)

    # 5. Also update .bbbin accent billboard weights from nearest updated base-mesh vertex!
    new_jnames = [gltf["nodes"][j].get("name", f"joint_{i}") for i, j in enumerate(joints)]
    if bbbin_path.is_file():
        raw_bb = bbbin_path.read_bytes()
        magic, version, count, tile_px, atlas_w, atlas_h, flags, names_len = struct.unpack_from("<4s7I", raw_bb, 0)
        assert magic == BBBIN_MAGIC
        off = 32 + names_len
        recs = np.frombuffer(raw_bb, dtype=BBBIN_DTYPE, count=count, offset=off).copy()
        xyz_bb = np.asarray(recs["xyz"], dtype=np.float64)
        _, nn = cKDTree(V).query(xyz_bb)
        bb_bones = J_raw[nn]
        bb_weights = W_norm[nn]
        write_billboard_bin(
            bbbin_path,
            xyz=recs["xyz"],
            tu=recs["tu"],
            tv=recs["tv"],
            tile_origins=recs["tile_xy"],
            tile_px=tile_px,
            atlas_wh=(atlas_w, atlas_h),
            bones=bb_bones,
            weights=bb_weights,
            joint_names=new_jnames,
        )

    # 6. Solve XPBD cloth sheet for EVERY animation clip in _core.glb and append SkirtK_U / SkirtK_L channels!
    anims = gltf.get("animations") or []
    old_joints_for_fk = joints[: len(jnames)]  # original 125 joints
    clips_simulated = []
    for anim in anims:
        n_frames = 36
        times, worlds = _sample_clip_joint_worlds(gltf, blob, anim, old_joints_for_fk, n_frames)
        # Transform 6 leg joints into pelvis local space per frame
        leg_pelvis = np.zeros((n_frames, 6, 3), dtype=np.float64)
        for fi in range(n_frames):
            pw_inv = np.linalg.inv(worlds[fi, pelvis_ji])
            for li, lji in enumerate(leg_jis):
                lp = worlds[fi, lji, :3, 3]
                leg_pelvis[fi, li] = (pw_inv @ np.array([lp[0], lp[1], lp[2], 1.0]))[:3]
        upper_q, lower_q = _solve_xpbd_cloth_sheet(
            rest_grid_pelvis,
            leg_pelvis,
            mode=mode,
            bone_cols=bone_cols,
        )
        t_acc = _append_accessor(gltf, bin_buf, times.astype(np.float32), 5126, "SCALAR", with_bounds=True)
        for ki in range(n_bone_cols):
            uq_acc = _append_accessor(gltf, bin_buf, upper_q[:, ki, :].astype(np.float32), 5126, "VEC4")
            lq_acc = _append_accessor(gltf, bin_buf, lower_q[:, ki, :].astype(np.float32), 5126, "VEC4")
            s_u = len(anim["samplers"])
            anim["samplers"].append({"input": t_acc, "output": uq_acc, "interpolation": "LINEAR"})
            anim["channels"].append({"sampler": s_u, "target": {"node": upper_nodes[ki], "path": "rotation"}})
            s_l = len(anim["samplers"])
            anim["samplers"].append({"input": t_acc, "output": lq_acc, "interpolation": "LINEAR"})
            anim["channels"].append({"sampler": s_l, "target": {"node": lower_nodes[ki], "path": "rotation"}})
        clips_simulated.append(anim.get("name", ""))

    # 7. Store SplatClothSkirt metadata in asset.extras.skirt (matches WorldRpg.Kit SplatSkirt.cs!)
    skirt_meta = {
        "tiers": 2,
        "mode": mode,
        "hips": "pelvis",
        "legs": {
            "left": ["thigh_l", "calf_l", "foot_l"],
            "right": ["thigh_r", "calf_r", "foot_r"],
        },
        "centre": [round(float(centre_xz[0]), 5), round(float(centre_xz[1]), 5)],
        "columns": n_cols,
        "rows": n_rows,
        "boneColumns": bone_cols,
        "upper": upper_names,
        "lower": lower_names,
        "grid": [[round(float(x), 5) for x in rest_grid_world[c, r]] for c in range(n_cols) for r in range(n_rows)],
    }
    gltf.setdefault("asset", {}).setdefault("extras", {})["skirt"] = skirt_meta
    gltf["buffers"][0]["byteLength"] = len(bin_buf)
    _write_glb(core_glb, gltf, bytes(bin_buf))

    return {
        "mode": mode,
        "total_joints": len(joints),
        "skirt_bones": n_bone_cols * 2,
        "garment_verts": int(garment_mask.sum()),
        "cloak_isolated_verts": cloak_isolated_verts,
        "y_top": round(y_top, 3),
        "y_hem": round(y_hem, 3),
        "clips_simulated": clips_simulated,
    }


def main() -> int:
    import argparse
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("bundle_dir", type=Path)
    ap.add_argument("stem")
    ap.add_argument("--mode", choices=["bell", "slit"], default="bell")
    ap.add_argument("--columns", type=int, default=8)
    ap.add_argument("--cloak-isolate", action="store_true")
    ap.add_argument("--y-hem-min", type=float, default=0.22)
    ap.add_argument("--slit-half-deg", type=float, default=14.0)
    args = ap.parse_args()

    res = apply_cloth_rig(
        args.bundle_dir,
        args.stem,
        mode=args.mode,
        n_bone_cols=args.columns,
        cloak_isolate=args.cloak_isolate,
        y_hem_min=args.y_hem_min,
        slit_half_angle_deg=args.slit_half_deg,
    )
    print(json.dumps(res, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
