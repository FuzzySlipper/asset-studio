#!/usr/bin/env python3
"""2-tier cloth-sheet garment rigging (skirts, split long coats, and back cloaks) for
solid-mesh Selective Hybrid characters on the canonical 125-bone Parahuman skeleton.

Adds 2-tier skirt/coat columns (`Skirt0_U`/`Skirt0_L` .. `Skirt{N-1}_U`/`Skirt{N-1}_L`)
under `pelvis` matching WorldRpg.Kit's `SplatClothSkirt` (`Bell` / `Slit` / `Cloak` modes),
uses welded-mesh graph flood-fill to cleanly separate inner leg/boot tubes from outer
skirts/coats, isolates hanging back cloaks from arm bones without touching sleeves,
surgically severs hidden Meshy multi-limb false-weld bridging triangles (leg<->garment
ceiling rings and arm<->cloak/hip contact welds) so zero stretched polygon spikes appear
during animation, solves an XPBD leg-capsule cloth sheet per embedded animation clip,
self-verifies peak-stride triangle stretch, and writes `extras.skirt` so rusty-dagger's
live `SplatSkirt.cs` drives the exact same bones at runtime.
"""
from __future__ import annotations

import json
import math
import struct
from collections import deque
from pathlib import Path
from typing import Dict, List, Optional, Set, Tuple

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


def _build_welded_graph(V: np.ndarray, F: np.ndarray, tol: float = 1e-4) -> Tuple[np.ndarray, np.ndarray, List[Set[int]], np.ndarray]:
    """Weld coincident UV-split vertices into a manifold vertex graph."""
    keys = np.round(V / tol).astype(np.int64)
    uniq, inv = np.unique(keys, axis=0, return_inverse=True)
    n_u = len(uniq)
    u_pos = np.zeros((n_u, 3), dtype=np.float64)
    u_cnt = np.zeros(n_u, dtype=np.float64)
    np.add.at(u_pos, inv, V)
    np.add.at(u_cnt, inv, 1.0)
    u_pos /= np.maximum(u_cnt[:, None], 1.0)

    adj: List[Set[int]] = [set() for _ in range(n_u)]
    Fu = inv[F]
    for a, b, c in Fu:
        ia, ib, ic = int(a), int(b), int(c)
        adj[ia].add(ib); adj[ia].add(ic)
        adj[ib].add(ia); adj[ib].add(ic)
        adj[ic].add(ia); adj[ic].add(ib)
    return u_pos, inv, adj, Fu


def _detect_leg_tubes(
    u_pos: np.ndarray,
    adj: List[Set[int]],
    foot_y: float,
    pelvis_y: float,
) -> Tuple[np.ndarray, float]:
    """Automatically segment inner leg/boot tubes by sweeping a welded-graph flood upward
    from the soles until it spills downward into the hanging skirt/coat ceiling."""
    n_u = len(adj)
    seed_y = foot_y + 0.06
    prev_vis = np.zeros(n_u, dtype=bool)
    prev_cnt = 0
    best_vis = np.zeros(n_u, dtype=bool)
    best_y = seed_y

    for y_ceil in np.arange(seed_y + 0.02, pelvis_y - 0.08, 0.015):
        vis = np.zeros(n_u, dtype=bool)
        q: deque[int] = deque()
        for u in range(n_u):
            if u_pos[u, 1] <= seed_y:
                vis[u] = True
                q.append(u)
        while q:
            u = q.popleft()
            for nb in adj[u]:
                if not vis[nb] and u_pos[nb, 1] <= y_ceil:
                    vis[nb] = True
                    q.append(nb)
        cnt = int(vis.sum())
        new_u = vis & (~prev_vis)
        dropped = int(np.sum(u_pos[new_u, 1] < y_ceil - 0.06)) if np.any(new_u) else 0
        if prev_cnt > 0 and (dropped > 60 or (cnt - prev_cnt) > 550):
            return best_vis, best_y
        prev_vis = vis
        prev_cnt = cnt
        best_vis = vis
        best_y = float(y_ceil)
    return best_vis, best_y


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

    order: List[int] = []
    visited: Set[int] = set()

    def visit(u: int) -> None:
        if u in visited:
            return
        if parent[u] != -1:
            visit(parent[u])
        visited.add(u)
        order.append(u)

    for j in skin_joints:
        visit(j)

    def interp_vec(ts: np.ndarray, vals: np.ndarray, t: float) -> np.ndarray:
        if len(ts) == 1 or t <= ts[0]:
            return vals[0]
        if t >= ts[-1]:
            return vals[-1]
        hi = int(np.searchsorted(ts, t))
        lo = hi - 1
        a = (t - ts[lo]) / max(ts[hi] - ts[lo], 1e-9)
        return (1.0 - a) * vals[lo] + a * vals[hi]

    def interp_quat(ts: np.ndarray, vals: np.ndarray, t: float) -> np.ndarray:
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
    leg_frames_pelvis: np.ndarray,  # (T, 6, 3) [l_hip, l_knee, l_foot, r_hip, r_knee, r_foot]
    mode: str,  # "bell" | "slit" | "cloak"
    bone_cols: List[int],
    n_passes: int = 2,
    substeps: int = 6,
    thigh_r: Optional[float] = None,
    shin_r: Optional[float] = None,
) -> Tuple[np.ndarray, np.ndarray]:
    """Solve 2-tier XPBD cloth sheet in pelvis local space over T frames."""
    C, R, _ = rest_grid.shape
    T = len(leg_frames_pelvis)
    knee_row = R // 2
    closed = mode == "bell"
    if thigh_r is None:
        thigh_r = 0.188 if closed else 0.115
    if shin_r is None:
        shin_r = 0.168 if closed else 0.092
    home_k = 0.040 if closed else 0.13
    weft_hi = 1.28 if closed else 1.06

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
            d = float(np.linalg.norm(rest_grid[cn, r] - rest_grid[c, r]))
            weft_edges.append((c, r, cn, r, d))

    # Measure rest distance to rest leg capsules AND compute full-motion clearance radii:
    # At rest (leg_disp == 0), cap at d_rest * 0.96 so rest pose never pops outward;
    # as soon as a leg swings out of rest (leg_disp > 0), smoothly ramp up to full thigh_r/shin_r
    # so sculpted Meshy thighs, knees, and shins NEVER poke through the front of a bell skirt!
    rest_legs = leg_frames_pelvis[0]
    P_rest = rest_grid.reshape(-1, 3)
    d_lt, _ = _point_to_seg_dist(P_rest, rest_legs[0], rest_legs[1])
    d_ls, _ = _point_to_seg_dist(P_rest, rest_legs[1], rest_legs[2])
    d_rt, _ = _point_to_seg_dist(P_rest, rest_legs[3], rest_legs[4])
    d_rs, _ = _point_to_seg_dist(P_rest, rest_legs[4], rest_legs[5])
    r_lt_rest = np.minimum(thigh_r, d_lt * 0.96).reshape(C, R)
    r_ls_rest = np.minimum(shin_r, d_ls * 0.96).reshape(C, R)
    r_rt_rest = np.minimum(thigh_r, d_rt * 0.96).reshape(C, R)
    r_rs_rest = np.minimum(shin_r, d_rs * 0.96).reshape(C, R)
    r_lt_full = np.full((C, R), thigh_r, dtype=np.float64)
    r_ls_full = np.full((C, R), shin_r, dtype=np.float64)
    r_rt_full = np.full((C, R), thigh_r, dtype=np.float64)
    r_rs_full = np.full((C, R), shin_r, dtype=np.float64)

    pos = rest_grid.copy()
    prev = rest_grid.copy()
    saved_grids = np.zeros((T, C, R, 3), dtype=np.float64)

    for p_idx in range(n_passes):
        for fi in range(T):
            legs = leg_frames_pelvis[fi]
            legs_prev = leg_frames_pelvis[(fi - 1) % T]
            for s in range(substeps):
                a = (s + 1) / substeps
                lg = (1.0 - a) * legs_prev + a * legs
                vel = (pos - prev) * 0.72
                prev = pos.copy()
                pos = pos + vel + (rest_grid - pos) * home_k
                pos[:, 0, :] = rest_grid[:, 0, :]

                # Ramp capsule radii smoothly from rest-capped -> full clearance as each leg moves
                l_move = float(np.clip(max(np.linalg.norm(lg[1] - rest_legs[1]), np.linalg.norm(lg[2] - rest_legs[2])) / 0.08, 0.0, 1.0)) if closed else 0.0
                r_move = float(np.clip(max(np.linalg.norm(lg[4] - rest_legs[4]), np.linalg.norm(lg[5] - rest_legs[5])) / 0.08, 0.0, 1.0)) if closed else 0.0
                r_lt = (1.0 - l_move) * r_lt_rest + l_move * r_lt_full
                r_ls = (1.0 - l_move) * r_ls_rest + l_move * r_ls_full
                r_rt = (1.0 - r_move) * r_rt_rest + r_move * r_rt_full
                r_rs = (1.0 - r_move) * r_rs_rest + r_move * r_rs_full

                def _project_capsules(cur_pos: np.ndarray) -> None:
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
                        P_flat = cur_pos[:, 1:, :].reshape(-1, 3)
                        rad_flat = rad_grid[:, 1:].reshape(-1)
                        t_seg = np.clip(np.sum((P_flat - A) * ab, axis=1) / ab2, 0.0, 1.0)
                        closest = A + t_seg[:, None] * ab
                        diff = P_flat - closest
                        dist = np.linalg.norm(diff, axis=1)
                        inside = dist < rad_flat
                        if np.any(inside):
                            nrm = diff[inside] / np.maximum(dist[inside, None], 1e-6)
                            P_flat[inside] = closest[inside] + nrm * rad_flat[inside, None]
                            cur_pos[:, 1:, :] = P_flat.reshape(C, R - 1, 3)

                _project_capsules(pos)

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
                        if d > d0 * weft_hi or d < d0 * 0.92:
                            target_d = d0 * weft_hi if d > d0 else d0 * 0.92
                            corr = (d - target_d) / d * delta * 0.25
                            pos[c0, r0] += corr
                            pos[c1, r1] -= corr
                    _project_capsules(pos)
                pos[:, 0, :] = rest_grid[:, 0, :]

            if p_idx == n_passes - 1:
                saved_grids[fi] = pos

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
            cur_l_in_u = R_u.T @ cur_l
            R_l = _minimal_rot_from_dirs(rest_l, cur_l_in_u)
            upper_q[fi, ki] = Rotation.from_matrix(R_u).as_quat().astype(np.float32)
            lower_q[fi, ki] = Rotation.from_matrix(R_l).as_quat().astype(np.float32)
    return upper_q, lower_q


def _measure_peak_stretch(
    V: np.ndarray,
    F: np.ndarray,
    J: np.ndarray,
    W: np.ndarray,
    ibms: np.ndarray,
    worlds_list: List[np.ndarray],
) -> Tuple[np.ndarray, np.ndarray]:
    """Compute per-triangle worst edge stretch ratio and absolute delta (m) across posed clips."""
    e0_r = np.linalg.norm(V[F[:, 1]] - V[F[:, 0]], axis=1)
    e1_r = np.linalg.norm(V[F[:, 2]] - V[F[:, 1]], axis=1)
    e2_r = np.linalg.norm(V[F[:, 0]] - V[F[:, 2]], axis=1)
    rest_e = np.stack([e0_r, e1_r, e2_r], axis=1)
    V_h = np.concatenate([V, np.ones((len(V), 1))], axis=1)

    worst_ratio = np.ones(len(F), dtype=np.float64)
    worst_abs = np.zeros(len(F), dtype=np.float64)
    for worlds in worlds_list:
        step = max(1, len(worlds) // 16)
        for fi in range(0, len(worlds), step):
            M = worlds[fi] @ ibms
            Vp = np.zeros((len(V), 3), dtype=np.float64)
            for k in range(4):
                w = W[:, k]
                nz = w > 1e-6
                if np.any(nz):
                    Vp[nz] += w[nz, None] * np.einsum("nij,nj->ni", M[J[nz, k], :3, :], V_h[nz])
            cur_e = np.stack(
                [
                    np.linalg.norm(Vp[F[:, 1]] - Vp[F[:, 0]], axis=1),
                    np.linalg.norm(Vp[F[:, 2]] - Vp[F[:, 1]], axis=1),
                    np.linalg.norm(Vp[F[:, 0]] - Vp[F[:, 2]], axis=1),
                ],
                axis=1,
            )
            worst_ratio = np.maximum(worst_ratio, (cur_e / np.maximum(rest_e, 2e-3)).max(axis=1))
            worst_abs = np.maximum(worst_abs, (cur_e - rest_e).max(axis=1))
    return worst_ratio, worst_abs


def apply_cloth_rig(
    bundle_dir: Path,
    stem: str,
    mode: str = "bell",  # "bell" | "slit"
    n_bone_cols: int = 8,
    cloak_isolate: bool = False,
    y_top_offset: float = 0.05,
    slit_half_angle_deg: Optional[float] = None,
    sever_false_welds: bool = True,
    layered_uv_parts: bool = False,
) -> dict:
    """Upgrade an existing Parahuman 125-bone bundle in-place with 2-tier skirt/coat bones,
    welded-graph leg-tube isolation, optional back-cloak arm isolation, surgical Meshy
    false-weld seam severing, XPBD cloth-sheet animation tracks, and Engine `extras.skirt`."""
    core_glb = bundle_dir / f"{stem}_core.glb"
    bbbin_path = bundle_dir / f"{stem}.bbbin"
    gltf, blob = _read_glb(core_glb)
    bin_buf = bytearray(blob)

    skin = gltf["skins"][0]
    joints: List[int] = list(skin["joints"])
    jnames = [gltf["nodes"][j].get("name", f"joint_{i}") for i, j in enumerate(joints)]
    name_to_ji = {n: i for i, n in enumerate(jnames)}

    ibms = _read_accessor(gltf, blob, skin["inverseBindMatrices"]).reshape(-1, 4, 4).transpose(0, 2, 1)
    world_rest = np.linalg.inv(ibms)

    pelvis_ji = name_to_ji["pelvis"]
    pelvis_node = joints[pelvis_ji]
    pelvis_w = world_rest[pelvis_ji]
    pelvis_w_inv = np.linalg.inv(pelvis_w)
    pelvis_pos = pelvis_w[:3, 3]

    leg_names = ["thigh_l", "calf_l", "foot_l", "thigh_r", "calf_r", "foot_r"]
    leg_jis = [name_to_ji[n] for n in leg_names]
    leg_rest_pos = np.array([world_rest[ji, :3, 3] for ji in leg_jis], dtype=np.float64)
    foot_y = float(0.5 * (leg_rest_pos[2, 1] + leg_rest_pos[5, 1]))

    arm_jis = {
        i for i, n in enumerate(jnames)
        if any(k in n for k in ("upperarm", "lowerarm", "hand", "thumb", "index", "middle", "ring", "pinky", "clavicle"))
    }
    leg_l_jis = {
        i for i, n in enumerate(jnames)
        if any(k in n for k in ("thigh", "calf", "foot", "ball", "toe")) and n.endswith("_l")
    }
    leg_r_jis = {
        i for i, n in enumerate(jnames)
        if any(k in n for k in ("thigh", "calf", "foot", "ball", "toe")) and n.endswith("_r")
    }
    leg_all_jis = leg_l_jis | leg_r_jis
    spine_pelvis_jis = {
        i for i, n in enumerate(jnames)
        if n in ("pelvis", "spine_01", "spine_02", "spine_03", "spine_04", "spine_05")
    }

    prim = gltf["meshes"][0]["primitives"][0]
    V = _read_accessor(gltf, blob, prim["attributes"]["POSITION"]).astype(np.float64)
    UV = _read_accessor(gltf, blob, prim["attributes"]["TEXCOORD_0"]).astype(np.float64) if "TEXCOORD_0" in prim["attributes"] else None
    F = _read_accessor(gltf, blob, prim["indices"]).reshape(-1, 3).astype(np.int32)
    J_raw = _read_accessor(gltf, blob, prim["attributes"]["JOINTS_0"]).astype(np.int32)
    W_raw = _read_accessor(gltf, blob, prim["attributes"]["WEIGHTS_0"])
    W = W_raw.astype(np.float64) / 255.0 if W_raw.dtype == np.uint8 else W_raw.astype(np.float64)
    W /= np.maximum(W.sum(axis=1, keepdims=True), 1e-8)

    sh_l = world_rest[name_to_ji["upperarm_l"], :3, 3]
    el_l = world_rest[name_to_ji["lowerarm_l"], :3, 3]
    wr_l = world_rest[name_to_ji["hand_l"], :3, 3]
    sh_r = world_rest[name_to_ji["upperarm_r"], :3, 3]
    el_r = world_rest[name_to_ji["lowerarm_r"], :3, 3]
    wr_r = world_rest[name_to_ji["hand_r"], :3, 3]
    sh_y = float(0.5 * (sh_l[1] + sh_r[1]))
    spine2_p = world_rest[name_to_ji["spine_02"], :3, 3]
    el_z = float(0.5 * (el_l[2] + el_r[2]))

    d_al1, _ = _point_to_seg_dist(V, sh_l, el_l)
    d_al2, _ = _point_to_seg_dist(V, el_l, wr_l)
    d_ar1, _ = _point_to_seg_dist(V, sh_r, el_r)
    d_ar2, _ = _point_to_seg_dist(V, el_r, wr_r)
    min_arm_d = np.minimum(np.minimum(d_al1, d_al2), np.minimum(d_ar1, d_ar2))

    centre_xz = np.array(
        [0.5 * (leg_rest_pos[0, 0] + leg_rest_pos[3, 0]), 0.5 * (leg_rest_pos[0, 2] + leg_rest_pos[3, 2])],
        dtype=np.float64,
    )

    cloak_isolated_verts = 0
    cloak_mask = np.zeros(len(V), dtype=bool)
    layered_cloak_lower = np.zeros(len(V), dtype=bool)

    if layered_uv_parts:
        # Automatic topological connected-component detection for unwelded layered meshes
        # (Meshy fitted body + separately draped Parahuman skirt/coat/cloak — ZERO UV hardcoding!)
        u_pos, inv, adj, Fu = _build_welded_graph(V, F, tol=1e-4)
        n_u = len(adj)
        comp = -np.ones(n_u, dtype=np.int32)
        cid = 0
        for s in range(n_u):
            if comp[s] != -1:
                continue
            q_cc: deque[int] = deque([s])
            comp[s] = cid
            while q_cc:
                u = q_cc.popleft()
                for nb in adj[u]:
                    if comp[nb] == -1:
                        comp[nb] = cid
                        q_cc.append(nb)
            cid += 1

        # Classify major shells (verts >= 800):
        #   body_shell  = spans ground to head (y_min < 0.08 and y_max > sh_y)
        #   skirt_shell = non-body shell below shoulder/chest (y_max < pelvis_y + 0.25)
        #   cloak_shell = non-body shell reaching upper back/shoulders (y_max >= pelvis_y + 0.25)
        v_comp = comp[inv]
        body_cids: Set[int] = set()
        skirt_cids: Set[int] = set()
        cloak_cids: Set[int] = set()
        major_mask = np.zeros(len(V), dtype=bool)
        v_role = np.full(len(V), -1, dtype=np.int8)  # 0=body, 1=skirt, 2=cloak

        for c in range(cid):
            m = v_comp == c
            cnt = int(m.sum())
            if cnt < 800:
                continue
            ymin, ymax = float(V[m, 1].min()), float(V[m, 1].max())
            if ymin < 0.08 and ymax > sh_y:
                body_cids.add(c); v_role[m] = 0; major_mask |= m
            elif ymax < float(pelvis_pos[1]) + 0.25:
                skirt_cids.add(c); v_role[m] = 1; major_mask |= m
            else:
                cloak_cids.add(c); v_role[m] = 2; major_mask |= m

        # Assign each tiny recessed accent-split fragment (<800 verts) as a whole component to its nearest major shell
        if np.any(~major_mask) and np.any(major_mask):
            maj_idx = np.where(major_mask)[0]
            maj_tree = cKDTree(V[maj_idx])
            for c in range(cid):
                if c in body_cids or c in skirt_cids or c in cloak_cids:
                    continue
                m = v_comp == c
                if not np.any(m):
                    continue
                _, nn_c = maj_tree.query(V[m].mean(axis=0))
                v_role[m] = v_role[maj_idx[nn_c]]

        body_uv = v_role == 0
        skirt_uv = v_role == 1
        cloak_uv = v_role == 2
        if not np.any(skirt_uv) and not np.any(cloak_uv):
            raise RuntimeError("No separate draped skirt or cloak component found for --layered-uv-parts")

        leg_mask = body_uv & (V[:, 1] < float(pelvis_pos[1]) - 0.08)
        leg_u = np.zeros(n_u, dtype=bool)
        leg_u[inv[leg_mask]] = True
        y_merge = float(pelvis_pos[1])

        y_top = float(V[skirt_uv, 1].max()) if np.any(skirt_uv) else float(pelvis_pos[1] + y_top_offset)
        cloak_upper = cloak_uv & (V[:, 1] >= y_top)
        layered_cloak_lower = cloak_uv & (V[:, 1] < y_top)
        cloak_mask = cloak_uv

        if np.any(cloak_upper):
            sp3_ji = name_to_ji["spine_03"]
            sp2_ji = name_to_ji["spine_02"]
            sp1_ji = name_to_ji["spine_01"]
            ys = V[cloak_upper, 1]
            t_up = np.clip((ys - y_top) / max(sh_y - y_top, 0.18), 0.0, 1.0)
            w_s3 = np.clip((t_up - 0.55) / 0.45, 0.0, 1.0)
            w_s2 = np.clip(1.0 - np.abs(t_up - 0.55) * 2.4, 0.0, 1.0)
            w_pel = np.clip((0.55 - t_up) / 0.55, 0.0, 1.0)
            ws = np.stack([w_pel, w_s2, w_s3, np.zeros_like(w_pel)], axis=1)
            ws /= np.maximum(ws.sum(axis=1, keepdims=True), 1e-8)
            J_raw[cloak_upper] = np.array([pelvis_ji, sp2_ji, sp3_ji, sp1_ji], dtype=np.int32)
            W[cloak_upper] = ws
            cloak_isolated_verts = int(cloak_uv.sum())

        # In closed bell-skirt layered mode, smoothly taper the completely occluded upper-thigh/knee
        # tube (between boot cuffs and pelvis) radially inward toward each leg bone axis so extreme
        # strides (Run/Jump/turn) can NEVER poke dark thighs/knees through the outer bell skirt,
        # while keeping the visible lower calves & boots below the hem 100% full-sized!
        if mode == "bell":
            y_hem_est = float(np.percentile(V[skirt_uv, 1], 1.5)) if np.any(skirt_uv) else (foot_y + 0.12)
            y_cuff = max(foot_y + 0.16, y_hem_est + 0.08)
            y_hip_top = float(pelvis_pos[1]) - 0.04
            hidden_leg = body_uv & (V[:, 1] > y_cuff) & (V[:, 1] < y_hip_top)
            if np.any(hidden_leg):
                hl_idx = np.where(hidden_leg)[0]
                pts_hl = V[hl_idx]
                ys_hl = pts_hl[:, 1]
                # Smooth fade-in above boot cuff (6cm) and fade-out below hip (6cm)
                t_lo = np.clip((ys_hl - y_cuff) / 0.06, 0.0, 1.0)
                t_hi = np.clip((y_hip_top - ys_hl) / 0.06, 0.0, 1.0)
                t_sh = t_lo * t_lo * (3.0 - 2.0 * t_lo) * t_hi * t_hi * (3.0 - 2.0 * t_hi)
                # Project each vertex onto its nearest left/right leg bone segment (thigh->calf or calf->foot)
                segs = [
                    (leg_rest_pos[0], leg_rest_pos[1]),
                    (leg_rest_pos[1], leg_rest_pos[2]),
                    (leg_rest_pos[3], leg_rest_pos[4]),
                    (leg_rest_pos[4], leg_rest_pos[5]),
                ]
                best_d = np.full(len(pts_hl), 1e9, dtype=np.float64)
                best_c = np.zeros_like(pts_hl)
                for A, B in segs:
                    ab = B - A
                    ab2 = max(float(np.dot(ab, ab)), 1e-10)
                    ts = np.clip(np.sum((pts_hl - A) * ab, axis=1) / ab2, 0.0, 1.0)
                    cl = A + ts[:, None] * ab
                    dd = np.linalg.norm(pts_hl - cl, axis=1)
                    better = dd < best_d
                    best_d[better] = dd[better]
                    best_c[better] = cl[better]
                # Shrink radially inward by up to 34% toward leg bone axis
                shrink = 0.34 * t_sh[:, None]
                V[hl_idx] = pts_hl + (best_c - pts_hl) * shrink
                prim["attributes"]["POSITION"] = _append_accessor(gltf, bin_buf, V.astype(np.float32), 5126, "VEC3", with_bounds=True)

        garment_mask = skirt_uv | layered_cloak_lower
        is_arm_vert = np.zeros(len(V), dtype=bool)
        sever_false_welds = False
    else:
        # 1. Build manifold welded vertex graph and automatically detect inner leg/boot tubes
        u_pos, inv, adj, Fu = _build_welded_graph(V, F, tol=1e-4)
        leg_u, y_merge = _detect_leg_tubes(u_pos, adj, foot_y=foot_y, pelvis_y=float(pelvis_pos[1]))
        leg_mask = leg_u[inv]

        # Clean left/right leg cross-contamination inside leg_u (left tube gets only left+pelvis, right gets right+pelvis)
        l_leg_x = float(leg_rest_pos[2, 0])
        r_leg_x = float(leg_rest_pos[5, 0])
        for vi in np.where(leg_mask)[0]:
            is_left = abs(V[vi, 0] - l_leg_x) < abs(V[vi, 0] - r_leg_x)
            bad_set = (leg_r_jis | arm_jis) if is_left else (leg_l_jis | arm_jis)
            changed = False
            for k in range(4):
                if J_raw[vi, k] in bad_set and W[vi, k] > 0.0:
                    W[vi, k] = 0.0
                    changed = True
            if changed:
                s = float(W[vi].sum())
                if s > 1e-5:
                    W[vi] /= s
                else:
                    fallback = name_to_ji["calf_l" if is_left else "calf_r"] if V[vi, 1] > foot_y + 0.08 else name_to_ji["foot_l" if is_left else "foot_r"]
                    J_raw[vi] = [fallback, pelvis_ji, 0, 0]
                    W[vi] = [1.0, 0.0, 0.0, 0.0]

        # 2. Optional back-cloak isolation (strictly posterior behind spine & elbows — NEVER invades puffed sleeves!)
        if cloak_isolate:
            u_ad = np.zeros(len(u_pos), dtype=np.float64)
            u_cnt = np.zeros(len(u_pos), dtype=np.float64)
            np.add.at(u_ad, inv, min_arm_d)
            np.add.at(u_cnt, inv, 1.0)
            u_ad /= np.maximum(u_cnt, 1.0)

            z_ref = min(float(spine2_p[2]), el_z)
            cvis = np.zeros(len(u_pos), dtype=bool)
            q_c: deque[int] = deque()
            for u in range(len(u_pos)):
                if u_pos[u, 2] < z_ref - 0.10 and 0.35 < u_pos[u, 1] < sh_y - 0.08 and u_ad[u] > 0.12:
                    cvis[u] = True
                    q_c.append(u)
            while q_c:
                u = q_c.popleft()
                for nb in adj[u]:
                    if (
                        not cvis[nb]
                        and u_pos[nb, 2] < z_ref - 0.065
                        and u_ad[nb] > 0.105
                        and 0.32 < u_pos[nb, 1] < sh_y - 0.06
                    ):
                        cvis[nb] = True
                        q_c.append(nb)

            cloak_mask = cvis[inv]
            has_arm_w = np.sum(W * np.isin(J_raw, list(arm_jis)), axis=1) > 0.02
            reweight_cloak = cloak_mask & has_arm_w
            if np.any(reweight_cloak):
                sp3_ji = name_to_ji["spine_03"]
                sp2_ji = name_to_ji["spine_02"]
                sp1_ji = name_to_ji["spine_01"]
                ys = V[reweight_cloak, 1]
                t_up = np.clip((ys - (pelvis_pos[1] - 0.25)) / max(sh_y - (pelvis_pos[1] - 0.25), 0.2), 0.0, 1.0)
                w_s3 = np.clip((t_up - 0.5) * 2.0, 0.0, 1.0)
                w_s2 = np.clip(1.0 - np.abs(t_up - 0.55) * 2.5, 0.0, 1.0)
                w_pel = np.clip((0.55 - t_up) * 1.8, 0.0, 1.0)
                ws = np.stack([w_pel, w_s2, w_s3, np.zeros_like(w_pel)], axis=1)
                ws /= np.maximum(ws.sum(axis=1, keepdims=True), 1e-8)
                J_raw[reweight_cloak] = np.array([pelvis_ji, sp2_ji, sp3_ji, sp1_ji], dtype=np.int32)
                W[reweight_cloak] = ws
                cloak_isolated_verts = int(reweight_cloak.sum())

        # 3. Exact outer garment shell (everything below belt, NOT in welded leg tubes, NOT arms/hands)
        y_top = float(pelvis_pos[1] + y_top_offset)
        arm_w_total = np.sum(W * np.isin(J_raw, list(arm_jis)), axis=1)
        is_arm_vert = (arm_w_total > 0.35) | (min_arm_d < 0.065)

        dx = V[:, 0] - centre_xz[0]
        dz = V[:, 2] - centre_xz[1]
        rad_xz = np.hypot(dx, dz)

        garment_mask = (V[:, 1] <= y_top) & (~leg_mask) & (~is_arm_vert) & (rad_xz < 0.48)
    gv = V[garment_mask]
    if len(gv) < 100:
        raise RuntimeError(f"Too few garment vertices detected ({len(gv)}) for mode={mode}")

    y_hem = float(np.percentile(gv[:, 1], 1.5))
    n_rows = 7
    n_cols = n_bone_cols * 2
    bone_cols = [2 * k for k in range(n_bone_cols)]

    # Auto-measure open front slit angle in slit mode from the hanging lower coat below y_merge
    if mode == "slit":
        if slit_half_angle_deg is None:
            low_coat = garment_mask & (V[:, 1] < y_merge - 0.04) & (V[:, 1] > y_hem + 0.03)
            if np.sum(low_coat) >= 50:
                th_low = np.degrees(np.arctan2(V[low_coat, 0] - centre_xz[0], V[low_coat, 2] - centre_xz[1]))
                pos_th = th_low[th_low > 0]
                neg_th = -th_low[th_low < 0]
                left_edge = float(np.percentile(pos_th, 3.0)) if len(pos_th) >= 10 else 20.0
                right_edge = float(np.percentile(neg_th, 3.0)) if len(neg_th) >= 10 else 20.0
                slit_deg = float(np.clip(min(left_edge, right_edge), 10.0, 42.0))
            else:
                slit_deg = 18.0
        else:
            slit_deg = float(slit_half_angle_deg)
        s_rad = math.radians(slit_deg)
        col_thetas = np.linspace(s_rad, 2.0 * math.pi - s_rad, n_cols, endpoint=True)
    else:
        slit_deg = 0.0
        s_rad = 0.0
        col_thetas = np.linspace(0.0, 2.0 * math.pi, n_cols, endpoint=False)

    row_ys = np.linspace(y_top, y_hem, n_rows)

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

    rg_h = np.concatenate([rest_grid_world, np.ones((n_cols, n_rows, 1))], axis=-1)
    rest_grid_pelvis = np.einsum("ij,crj->cri", pelvis_w_inv, rg_h)[..., :3]

    # 4. Append 2-tier skirt/coat joints to glTF skeleton under `pelvis`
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

        W_u = pelvis_w.copy(); W_u[:3, 3] = p_u_world
        W_l = pelvis_w.copy(); W_l[:3, 3] = p_l_world

        u_ji = len(joints); joints.append(u_node_idx); new_ibms_list.append(np.linalg.inv(W_u))
        l_ji = len(joints); joints.append(l_node_idx); new_ibms_list.append(np.linalg.inv(W_l))
        upper_jis.append(u_ji); lower_jis.append(l_ji)
        upper_nodes.append(u_node_idx); lower_nodes.append(l_node_idx)

    gltf["nodes"][pelvis_node]["children"] = pelvis_children
    skin["joints"] = joints
    all_ibms = np.stack(new_ibms_list, axis=0)
    ibms_col = np.stack([m.T for m in new_ibms_list], axis=0).astype(np.float32)
    skin["inverseBindMatrices"] = _append_accessor(gltf, bin_buf, ibms_col, 5126, "MAT4")
    skirt_all_jis = set(upper_jis) | set(lower_jis)

    # 5. Reweight garment mesh vertices smoothly onto 2-tier skirt bones (C0 continuous across waist & front apron!)
    bone_thetas = col_thetas[bone_cols]
    y_knee = float(row_ys[knee_row])
    fade_top = 0.13  # smooth blend into pelvis below belt so waist/hip never stretches

    def compute_cloth_weights(pts: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        th_signed = np.arctan2(pts[:, 0] - centre_xz[0], pts[:, 2] - centre_xz[1])
        th_2pi = np.mod(th_signed, 2.0 * math.pi)
        ys = pts[:, 1]
        N = len(pts)
        out_j = np.zeros((N, 4), dtype=np.int32)
        out_w = np.zeros((N, 4), dtype=np.float64)

        for i in range(N):
            th = th_2pi[i]
            t_front_pelvis = 0.0
            if mode == "bell":
                idx0 = int(np.searchsorted(bone_thetas, th, side="right") - 1) % n_bone_cols
                idx1 = (idx0 + 1) % n_bone_cols
                t0 = bone_thetas[idx0]
                t1 = bone_thetas[idx1] + (2.0 * math.pi if idx1 == 0 else 0.0)
                th_adj = th + (2.0 * math.pi if (idx1 == 0 and th < t0) else 0.0)
                alpha_c = float(np.clip((th_adj - t0) / max(t1 - t0, 1e-6), 0.0, 1.0))
            else:
                # Slit mode: clamp to open arc [bone_thetas[0], bone_thetas[-1]], AND smoothly blend
                # any closed front-apron vertices (|theta| < s_rad, e.g. buttoned front above slit) into pelvis
                # so x=0+ and x=0- are 100% continuous (both 100% pelvis at theta=0)!
                abs_th = abs(float(th_signed[i]))
                if abs_th < s_rad:
                    t_front_pelvis = 1.0 - abs_th / max(s_rad, 1e-4)
                    t_front_pelvis = t_front_pelvis * t_front_pelvis * (3.0 - 2.0 * t_front_pelvis)
                if th <= bone_thetas[0]:
                    idx0, idx1, alpha_c = 0, 0, 0.0
                elif th >= bone_thetas[-1]:
                    idx0, idx1, alpha_c = n_bone_cols - 1, n_bone_cols - 1, 0.0
                else:
                    idx0 = int(np.searchsorted(bone_thetas, th, side="right") - 1)
                    idx1 = min(idx0 + 1, n_bone_cols - 1)
                    alpha_c = float(np.clip((th - bone_thetas[idx0]) / max(bone_thetas[idx1] - bone_thetas[idx0], 1e-6), 0.0, 1.0))

            y = ys[i]
            if y >= y_knee:
                t_top = float(np.clip((y - (y_top - fade_top)) / max(fade_top, 1e-4), 0.0, 1.0))
                t_top = t_top * t_top * (3.0 - 2.0 * t_top)
                w_p = max(t_top, t_front_pelvis)
                w_u = 1.0 - w_p
                if idx0 == idx1:
                    out_j[i] = [upper_jis[idx0], pelvis_ji, 0, 0]
                    out_w[i] = [w_u, w_p, 0.0, 0.0]
                else:
                    out_j[i] = [upper_jis[idx0], upper_jis[idx1], pelvis_ji, 0]
                    out_w[i] = [w_u * (1.0 - alpha_c), w_u * alpha_c, w_p, 0.0]
            else:
                t_low = float(np.clip((y_knee - y) / max(y_knee - y_hem, 0.08), 0.0, 1.0))
                t_low = t_low * t_low * (3.0 - 2.0 * t_low)
                w_p = t_front_pelvis
                w_cloth = 1.0 - w_p
                w_u = w_cloth * (1.0 - t_low)
                w_l = w_cloth * t_low
                if w_p > 1e-4 and idx0 == idx1:
                    out_j[i] = [upper_jis[idx0], lower_jis[idx0], pelvis_ji, 0]
                    out_w[i] = [w_u, w_l, w_p, 0.0]
                elif idx0 == idx1:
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

    # Waist-anchor lockstep for layered draped dresses/skirts:
    # At the top waistband (y >= y_top - fade_top), the corset/belt on body_uv is typically
    # skinned to a spine_01/pelvis blend rather than 100% pelvis. Matching the anchor weight
    # (w_pelvis) to the nearest body_uv vertex's exact (J, W) keeps the skirt rim locked in
    # mathematical lockstep with the belt during torso twists/leans (zero waist-gap lurching!).
    if layered_uv_parts and np.any(body_uv):
        body_idx = np.where(body_uv)[0]
        body_tree = cKDTree(V[body_idx])
        g_idx = np.where(garment_mask)[0]
        waist_sel = V[g_idx, 1] >= (y_top - fade_top)
        if np.any(waist_sel):
            w_vis = g_idx[waist_sel]
            _, nn_b = body_tree.query(V[w_vis])
            b_vis = body_idx[nn_b]
            for vi, bi in zip(w_vis, b_vis):
                # Find pelvis anchor portion currently in W[vi]
                p_slots = np.where(J_raw[vi] == pelvis_ji)[0]
                if not len(p_slots):
                    continue
                w_anchor = float(W[vi, p_slots].sum())
                if w_anchor < 1e-4:
                    continue
                # Accumulate non-pelvis skirt weights + w_anchor * nearest body weights (excluding legs/arms)
                acc: Dict[int, float] = {}
                for k in range(4):
                    ji, wk = int(J_raw[vi, k]), float(W[vi, k])
                    if wk > 1e-6 and ji != pelvis_ji:
                        acc[ji] = acc.get(ji, 0.0) + wk
                b_sum = 0.0
                b_parts: List[Tuple[int, float]] = []
                for k in range(4):
                    ji, wk = int(J_raw[bi, k]), float(W[bi, k])
                    if wk > 1e-6 and ji not in arm_jis and ji not in leg_all_jis:
                        b_parts.append((ji, wk))
                        b_sum += wk
                if b_sum > 1e-4:
                    for ji, wk in b_parts:
                        acc[ji] = acc.get(ji, 0.0) + w_anchor * (wk / b_sum)
                else:
                    acc[pelvis_ji] = acc.get(pelvis_ji, 0.0) + w_anchor
                top4 = sorted(acc.items(), key=lambda kv: -kv[1])[:4]
                while len(top4) < 4:
                    top4.append((0, 0.0))
                J_raw[vi] = [t[0] for t in top4]
                W[vi] = [t[1] for t in top4]
                W[vi] /= max(float(W[vi].sum()), 1e-8)

    # In layered_uv_parts mode, belt/body vertices keep 100% of their clean Parahuman body skinning!
    if not layered_uv_parts:
        # Smoothly strip residual thigh/hip-twist weights from the belt/waist band right above y_top
        belt_band = (~garment_mask) & (~leg_mask) & (~is_arm_vert) & (V[:, 1] > y_top) & (V[:, 1] <= y_top + 0.09)
        for vi in np.where(belt_band)[0]:
            leg_w_sum = 0.0
            for k in range(4):
                if J_raw[vi, k] in leg_all_jis and W[vi, k] > 0.0:
                    leg_w_sum += float(W[vi, k])
                    W[vi, k] = 0.0
            if leg_w_sum > 1e-5:
                pel_slots = np.where(J_raw[vi] == pelvis_ji)[0]
                if len(pel_slots):
                    W[vi, pel_slots[0]] += leg_w_sum
                else:
                    min_k = int(np.argmin(W[vi]))
                    J_raw[vi, min_k] = pelvis_ji
                    W[vi, min_k] = leg_w_sum
                W[vi] /= max(float(W[vi].sum()), 1e-8)

    # Sort (J, W) descending per vertex so J[:, 0] is always the dominant joint before uint8 quantization
    W_norm = np.clip(W, 0.0, 1.0)
    W_norm /= np.maximum(W_norm.sum(axis=1, keepdims=True), 1e-8)
    order_w = np.argsort(-W_norm, axis=1)
    rows_idx = np.arange(len(V))[:, None]
    J_raw = J_raw[rows_idx, order_w]
    W_norm = W_norm[rows_idx, order_w]
    W_u8 = np.floor(W_norm * 255.0).astype(np.int32)
    rem = 255 - W_u8.sum(axis=1)
    W_u8[:, 0] += rem
    W_u8 = np.clip(W_u8, 0, 255).astype(np.uint8)
    W_eval = W_u8.astype(np.float64) / 255.0

    # 6. Solve XPBD cloth sheet for EVERY animation clip in _core.glb and append SkirtK_U / SkirtK_L channels!
    anims = gltf.get("animations") or []
    old_joints_for_fk = joints[: len(jnames)]
    clips_simulated: List[str] = []
    for anim in anims:
        n_frames = 36
        times, worlds = _sample_clip_joint_worlds(gltf, blob, anim, old_joints_for_fk, n_frames)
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

    # 7. Surgical seam severing (single-shell Meshy meshes only; layered_uv_parts has 0 bridges by construction!):
    blob_now = bytes(bin_buf)
    worlds_walk: List[np.ndarray] = []
    for anim in anims:
        aname = (anim.get("name") or "").lower()
        if "walk" in aname:
            _, w_full = _sample_clip_joint_worlds(gltf, blob_now, anim, joints, 16)
            worlds_walk.append(w_full)
    if not worlds_walk and anims:
        _, w_full = _sample_clip_joint_worlds(gltf, blob_now, anims[0], joints, 16)
        worlds_walk.append(w_full)

    if layered_uv_parts:
        drop_leg_garment = np.zeros(len(F), dtype=bool)
        drop_leg_ceiling = np.zeros(len(F), dtype=bool)
        drop_false_weld = np.zeros(len(F), dtype=bool)
    else:
        t_leg = leg_u[Fu]
        t_garm = garment_mask[F]
        drop_leg_garment = np.any(t_leg, axis=1) & np.any(t_garm, axis=1)
        drop_leg_ceiling = np.any(t_leg, axis=1) & np.any(~t_leg, axis=1)
        drop_false_weld = np.zeros(len(F), dtype=bool)
        if sever_false_welds and worlds_walk:
            w_ratio, w_abs = _measure_peak_stretch(V, F, J_raw, W_eval, all_ibms, worlds_walk)
            tri_y = V[F].mean(axis=1)[:, 1]
            v_arm_w = np.sum(W_eval * np.isin(J_raw, list(arm_jis)), axis=1)
            v_leg_w = np.sum(W_eval * np.isin(J_raw, list(leg_all_jis)), axis=1)
            v_skirt_w = np.sum(W_eval * np.isin(J_raw, list(skirt_all_jis)), axis=1)
            v_torso_w = np.sum(W_eval * np.isin(J_raw, list(spine_pelvis_jis)), axis=1)

            arm_bridge = (
                np.any(v_arm_w[F] > 0.35, axis=1)
                & np.any((v_torso_w[F] + v_skirt_w[F] + v_leg_w[F]) > 0.45, axis=1)
                & (tri_y < sh_y - 0.14)
            )
            leg_skirt_bridge = np.any(v_leg_w[F] > 0.35, axis=1) & np.any(v_skirt_w[F] > 0.35, axis=1)
            lr_leg_bridge = (
                np.any(np.sum(W_eval * np.isin(J_raw, list(leg_l_jis)), axis=1)[F] > 0.35, axis=1)
                & np.any(np.sum(W_eval * np.isin(J_raw, list(leg_r_jis)), axis=1)[F] > 0.35, axis=1)
                & (tri_y < float(pelvis_pos[1]) - 0.14)
            )
            cross_part = arm_bridge | leg_skirt_bridge | lr_leg_bridge
            drop_false_weld = cross_part & (w_ratio > 2.5) & (w_abs > 0.040)

    drop_mask = drop_leg_garment | drop_leg_ceiling | drop_false_weld
    F_clean = F[~drop_mask]

    rem_leg_garm = int(np.sum(np.any(leg_u[inv[F_clean]], axis=1) & np.any(garment_mask[F_clean], axis=1)))
    assert rem_leg_garm == 0, f"Expected 0 remaining leg<->garment bridge tris, got {rem_leg_garm}"

    post_max_ratio, post_max_delta, post_bad = 1.0, 0.0, 0
    if worlds_walk:
        pr, pa = _measure_peak_stretch(V, F_clean, J_raw, W_eval, all_ibms, worlds_walk)
        post_max_ratio = float(pr.max())
        post_max_delta = float(pa.max())
        post_bad = int(np.sum((pr > 2.5) & (pa > 0.030)))

    # Write updated indices & skinning attributes
    if len(V) <= 65535:
        prim["indices"] = _append_accessor(gltf, bin_buf, F_clean.reshape(-1).astype(np.uint16), 5123, "SCALAR")
    else:
        prim["indices"] = _append_accessor(gltf, bin_buf, F_clean.reshape(-1).astype(np.uint32), 5125, "SCALAR")
    prim["attributes"]["JOINTS_0"] = _append_accessor(gltf, bin_buf, J_raw.astype(np.uint8), 5121, "VEC4")
    prim["attributes"]["WEIGHTS_0"] = _append_accessor(gltf, bin_buf, W_u8, 5121, "VEC4", normalized=True)

    # 8. Update .bbbin accent billboard weights from nearest surviving base-mesh vertex!
    new_jnames = [gltf["nodes"][j].get("name", f"joint_{i}") for i, j in enumerate(joints)]
    if bbbin_path.is_file():
        raw_bb = bbbin_path.read_bytes()
        magic, version, count, tile_px, atlas_w, atlas_h, flags, names_len = struct.unpack_from("<4s7I", raw_bb, 0)
        assert magic == BBBIN_MAGIC
        off = 32 + names_len
        recs = np.frombuffer(raw_bb, dtype=BBBIN_DTYPE, count=count, offset=off).copy()
        xyz_bb = np.asarray(recs["xyz"], dtype=np.float64)
        used_vi = np.unique(F_clean.reshape(-1))
        # Exclude the severed upper cuff rim of leg/boot tubes tucked inside the skirt/coat hem
        # so skirt-hem accent cards never hitchhike onto a stepping boot top!
        if mode == "bell":
            cuff_ban = leg_mask & (V[:, 1] > y_hem - 0.03)
        else:
            cuff_ban = leg_mask & (V[:, 1] > y_merge - 0.05)
        keep_for_bb = used_vi[~cuff_ban[used_vi]]
        if len(keep_for_bb) < 100:
            keep_for_bb = used_vi
        _, nn_u = cKDTree(V[keep_for_bb]).query(xyz_bb)
        nn = keep_for_bb[nn_u]
        write_billboard_bin(
            bbbin_path,
            xyz=recs["xyz"],
            tu=recs["tu"],
            tv=recs["tv"],
            tile_origins=recs["tile_xy"],
            tile_px=tile_px,
            atlas_wh=(atlas_w, atlas_h),
            bones=J_raw[nn],
            weights=W_norm[nn],
            joint_names=new_jnames,
        )

    # 9. Store SplatClothSkirt metadata in asset.extras.skirt (matches WorldRpg.Kit SplatSkirt.cs!)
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
        "leg_verts": int(leg_mask.sum()),
        "y_merge": round(float(y_merge), 3),
        "garment_verts": int(garment_mask.sum()),
        "cloak_isolated_verts": cloak_isolated_verts,
        "slit_deg": round(slit_deg, 1),
        "y_top": round(y_top, 3),
        "y_hem": round(y_hem, 3),
        "dropped_leg_ceiling_tris": int((drop_leg_garment | drop_leg_ceiling).sum()),
        "dropped_false_weld_tris": int((drop_false_weld & (~(drop_leg_garment | drop_leg_ceiling))).sum()),
        "total_dropped_tris": int(drop_mask.sum()),
        "remaining_tris": int(len(F_clean)),
        "remaining_leg_garment_bridges": rem_leg_garm,
        "post_max_stretch_ratio": round(post_max_ratio, 2),
        "post_max_stretch_cm": round(post_max_delta * 100.0, 2),
        "post_bad_tris_gt25x_3cm": post_bad,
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
    ap.add_argument("--slit-half-deg", type=float, default=None)
    ap.add_argument("--no-sever-false-welds", action="store_true")
    ap.add_argument("--layered-uv-parts", action="store_true")
    args = ap.parse_args()

    res = apply_cloth_rig(
        args.bundle_dir,
        args.stem,
        mode=args.mode,
        n_bone_cols=args.columns,
        cloak_isolate=args.cloak_isolate,
        slit_half_angle_deg=args.slit_half_deg,
        sever_false_welds=not args.no_sever_false_welds,
        layered_uv_parts=args.layered_uv_parts,
    )
    print(json.dumps(res, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
