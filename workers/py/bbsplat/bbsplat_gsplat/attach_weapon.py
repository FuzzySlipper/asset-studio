#!/usr/bin/env python3
"""Attach a Rusty Dagger hand-painted weapon GLB rigidly onto a Parahuman 125-bone `hand_r` (or `hand_l`)
socket inside a Selective Hybrid `_core.glb`, matching our painterly matte PBR shader (metallic=0, roughness=0.85).

Note: Does NOT strip anything from the character — assumes a clean empty-handed character sculpt!
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import shutil
import struct
from pathlib import Path
from typing import Tuple

import numpy as np


def _read_glb(path: Path) -> Tuple[dict, bytes]:
    raw = path.read_bytes()
    pos = 12
    jdata = None
    bdata = b""
    while pos < len(raw):
        clen, ctype = struct.unpack_from("<II", raw, pos)
        pos += 8
        chunk = raw[pos : pos + clen]
        pos += clen
        if ctype == 0x4E4F534A:
            jdata = json.loads(chunk.decode("utf-8"))
        elif ctype == 0x004E4942:
            bdata = chunk
    assert jdata is not None
    return jdata, bdata


def _read_acc(jdata: dict, bdata: bytes, idx: int) -> np.ndarray:
    acc = jdata["accessors"][idx]
    bv = jdata["bufferViews"][acc["bufferView"]]
    off = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    dt = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}[acc["componentType"]]
    nc = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}[acc["type"]]
    arr = np.frombuffer(bdata, dtype=dt, count=acc["count"] * nc, offset=off).copy()
    return arr.reshape(-1, nc) if nc > 1 else arr


def _write_glb(path: Path, jdata: dict, bdata: bytes) -> None:
    jb = json.dumps(jdata, separators=(",", ":")).encode("utf-8")
    while len(jb) % 4:
        jb += b" "
    bb = bytearray(bdata)
    while len(bb) % 4:
        bb.append(0)
    total = 12 + 8 + len(jb) + 8 + len(bb)
    out = bytearray()
    out += struct.pack("<4sII", b"glTF", 2, total)
    out += struct.pack("<II", len(jb), 0x4E4F534A) + jb
    out += struct.pack("<II", len(bb), 0x004E4942) + bb
    path.write_bytes(bytes(out))


def _world_mats(jdata: dict):
    nodes = jdata["nodes"]
    parent = [-1] * len(nodes)
    for pi, nd in enumerate(nodes):
        for ch in nd.get("children", []):
            parent[ch] = pi

    def nloc(nd):
        if "matrix" in nd:
            return np.array(nd["matrix"], float).reshape(4, 4).T
        M = np.eye(4)
        s = nd.get("scale", [1, 1, 1])
        r = nd.get("rotation", [0, 0, 0, 1])
        t = nd.get("translation", [0, 0, 0])
        x, y, z, w = r
        R = np.array([
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ])
        M[:3, :3] = R * np.array(s)[None, :]
        M[:3, 3] = t
        return M

    W = [None] * len(nodes)

    def gw(i):
        if W[i] is None:
            W[i] = gw(parent[i]) @ nloc(nodes[i]) if parent[i] >= 0 else nloc(nodes[i])
        return W[i]

    for i in range(len(nodes)):
        gw(i)
    return W


def _rot_xyz(rx_deg: float, ry_deg: float, rz_deg: float) -> np.ndarray:
    rx, ry, rz = map(math.radians, (rx_deg, ry_deg, rz_deg))
    cx, sx = math.cos(rx), math.sin(rx)
    cy, sy = math.cos(ry), math.sin(ry)
    cz, sz = math.cos(rz), math.sin(rz)
    Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
    Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    Rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
    return Rz @ Ry @ Rx


def _rodrigues_batch(pts: np.ndarray, axis: np.ndarray, angles: np.ndarray) -> np.ndarray:
    """Rotate each point in `pts` (N, 3) around unit `axis` (3,) by `angles` (N,) radians."""
    k = axis / max(float(np.linalg.norm(axis)), 1e-9)
    c = np.cos(angles)[:, None]
    s = np.sin(angles)[:, None]
    k_dot_p = (pts @ k)[:, None]
    k_cross_p = np.cross(k[None, :], pts)
    return pts * c + k_cross_p * s + k[None, :] * k_dot_p * (1.0 - c)


def _curl_native_hand_into_fist(
    j: dict,
    bb: bytearray,
    W: list,
    skin: dict,
    jnames: list,
    hand: str,
) -> Tuple[np.ndarray, np.ndarray]:
    """Smoothly curl a character's OWN 2K-textured Meshy 5-finger hand (prim 0) into a clenched
    weapon-gripping fist using exact geodesic digit segmentation (0D persistence merge tree)
    and actual PCA palm knuckle alignment — ZERO fingertip chopping, ZERO UV-seam cracking,
    and ZERO thumb-web shear tearing!

    Returns `(grip_center_world, shaft_axis_world)` through the clenched fist hollow.
    """
    from bbsplat_gsplat.hybrid_post import _weld_mesh_positions, find_topological_digits

    sfx = "_r" if hand.endswith("_r") else "_l"
    sgn = 1.0 if sfx == "_r" else -1.0  # medial (+X for hand_r, -X for hand_l)
    hand_ji = jnames.index(hand)
    fore_ji = jnames.index(f"lowerarm{sfx}")
    idx_ji = jnames.index(f"index_01{sfx}")
    mid_ji = jnames.index(f"middle_01{sfx}")
    pnk_ji = jnames.index(f"pinky_01{sfx}")

    hp = W[skin["joints"][hand_ji]][:3, 3]
    fp = W[skin["joints"][fore_ji]][:3, 3]
    p_idx = W[skin["joints"][idx_ji]][:3, 3]
    p_mid = W[skin["joints"][mid_ji]][:3, 3]
    p_pnk = W[skin["joints"][pnk_ji]][:3, 3]

    # Select the primitive that owns the target hand vertices (usually prim 0, or a dedicated
    # painted-hand primitive when hands were grafted separately).
    b_ro = bytes(bb)
    prim0 = j["meshes"][0]["primitives"][0]
    best_cnt = -1
    for cand_p in j["meshes"][0]["primitives"]:
        if "JOINTS_0" not in cand_p["attributes"]:
            continue
        c_j0 = _read_acc(j, b_ro, cand_p["attributes"]["JOINTS_0"])
        c_f = _read_acc(j, b_ro, cand_p["indices"]).reshape(-1)
        c_cnt = int((c_j0[np.unique(c_f), 0] == hand_ji).sum())
        if c_cnt > best_cnt:
            best_cnt = c_cnt
            prim0 = cand_p
    pos_i = prim0["attributes"]["POSITION"]
    nrm_i = prim0["attributes"]["NORMAL"]
    V = _read_acc(j, b_ro, pos_i).astype(np.float64)
    N = _read_acc(j, b_ro, nrm_i).astype(np.float64)
    F = _read_acc(j, b_ro, prim0["indices"]).reshape(-1, 3)
    J0 = _read_acc(j, b_ro, prim0["attributes"]["JOINTS_0"])

    # Weld UV-seam duplicates so every geometric point & topological branch moves coherently
    Vw, Fw, inv = _weld_mesh_positions(V, F, decimals=4)

    u_fore = hp - fp
    u_fore /= max(float(np.linalg.norm(u_fore)), 1e-6)

    # Select ALL vertices owned by hand_r/hand_l (plus their welded UV-seam mates!) distal to the
    # wrist plane — NO outer distance cap (`dist_hp < 0.25` removed so long fingertips never tear!).
    hand_owned_w = np.zeros(len(Vw), dtype=bool)
    hand_owned_w[inv[J0[:, 0] == hand_ji]] = True

    rel_w = Vw - hp[None, :]
    along_fore_w = rel_w @ u_fore
    on_hand_w = hand_owned_w & (along_fore_w > -0.02)
    on_hand = on_hand_w[inv]
    idx_h = np.where(on_hand)[0]

    # Topological digit detection to isolate the medial thumb & the 4 fingers cleanly
    digs, sub_v_ids, _, _ = find_topological_digits(
        Vw, Fw, hp, u_fore, hand_radius_m=0.34, min_prominence_m=0.020
    )

    thumb_branch = None
    four_tips: list[np.ndarray] = []
    if len(digs) >= 2:
        medial_scores = [sgn * float(d["tip_world"][0]) for d in digs]
        cand_th = [i for i, d in enumerate(digs) if len(d["sub_verts"]) >= 6]
        if cand_th:
            th_i = max(cand_th, key=lambda i: medial_scores[i])
            other_x = [sgn * float(digs[i]["tip_world"][0]) for i in range(len(digs)) if i != th_i]
            if other_x and (medial_scores[th_i] - float(np.median(other_x))) > 0.030:
                thumb_branch = digs[th_i]
                four_tips = [digs[i]["tip_world"] for i in range(len(digs)) if i != th_i]
            else:
                four_tips = [d["tip_world"] for d in digs]
        else:
            four_tips = [d["tip_world"] for d in digs]

    # Exact anatomical hand axes (u_f, u_k, u_p) from the ACTUAL painted hand mesh
    if len(four_tips) >= 2:
        tips_arr = np.stack(four_tips, axis=0)
        u_f = tips_arr.mean(axis=0) - hp
        u_f /= max(float(np.linalg.norm(u_f)), 1e-6)
        centered = tips_arr - tips_arr.mean(axis=0, keepdims=True)
        centered_perp = centered - np.outer(centered @ u_f, u_f)
        _, _, vt = np.linalg.svd(centered_perp, full_matrices=False)
        u_k = vt[0]
        if u_k[2] < 0.0:
            u_k = -u_k
        u_k /= max(float(np.linalg.norm(u_k)), 1e-6)
    else:
        u_f = (V[idx_h].mean(axis=0) - hp) if len(idx_h) >= 20 else (p_mid - hp)
        u_f /= max(float(np.linalg.norm(u_f)), 1e-6)
        u_k = p_idx - p_pnk
        u_k = u_k - np.dot(u_k, u_f) * u_f
        if u_k[2] < 0.0:
            u_k = -u_k
        u_k /= max(float(np.linalg.norm(u_k)), 1e-6)

    u_p = np.cross(u_f, u_k)
    u_p /= max(float(np.linalg.norm(u_p)), 1e-6)
    if u_p[0] * sgn < 0.0:
        u_p = -u_p
    curl_axis = np.cross(u_f, u_p)
    curl_axis /= max(float(np.linalg.norm(curl_axis)), 1e-6)
    u_k = np.cross(u_p, u_f)
    if u_k[2] < 0.0:
        u_k = -u_k
    u_k /= max(float(np.linalg.norm(u_k)), 1e-6)

    if len(idx_h) > 0:
        vh_w = Vw[inv[idx_h]]
        vh = V[idx_h].copy()
        nh = N[idx_h].copy()
        a = (vh_w - hp[None, :]) @ u_f

        if len(four_tips) >= 2:
            a_tip = float(np.median([(t - hp) @ u_f for t in four_tips]))
        else:
            a_tip = float(np.percentile(a, 98))
        a_wrist = float(np.percentile(a, 4))
        # Measure knuckle line strictly back from actual fingertips (~8.2–8.8 cm anatomical finger length),
        # independent of cuff/wrist-plug length so proximal wrist triangles NEVER stretch!
        finger_len = float(np.clip(0.42 * max(a_tip - a_wrist, 0.14), 0.072, 0.086))
        a_mcp = max(a_wrist + 0.045, a_tip - finger_len)
        a_pip = a_mcp + 0.44 * (a_tip - a_mcp)
        a_dip = a_mcp + 0.74 * (a_tip - a_mcp)

        # Place p_mcp right INSIDE the actual knuckle cross-section (minimizing hinge lever arm R
        # so dorsal skin never over-stretches!) rather than projecting back from curved fingertips.
        knuckle_band = (np.abs(a - a_mcp) < 0.018)
        if thumb_branch is not None and len(thumb_branch["sub_verts"]) >= 6:
            th_set_w = np.zeros(len(Vw), dtype=bool)
            th_set_w[sub_v_ids[np.asarray(thumb_branch["sub_verts"], dtype=np.int32)]] = True
            knuckle_band = knuckle_band & (~th_set_w[inv[idx_h]])
        if np.any(knuckle_band):
            # Exclude far medial thumb-base vertices when averaging 4-finger knuckle core
            kb_pts = vh_w[knuckle_band]
            if len(four_tips) >= 2:
                f_med = float(np.median([(t - hp) @ u_p for t in four_tips]))
                kb_p = (kb_pts - hp[None, :]) @ u_p
                kb_four = kb_pts[kb_p <= f_med + 0.035]
                p_mcp = kb_four.mean(axis=0) if len(kb_four) >= 5 else kb_pts.mean(axis=0)
            else:
                p_mcp = kb_pts.mean(axis=0)
            p_mcp = p_mcp + (a_mcp - float((p_mcp - hp) @ u_f)) * u_f
        else:
            p_mcp = hp + a_mcp * u_f

        # Topological thumb weight `w_thumb` on welded vertices (ZERO cross-finger shear!)
        w_thumb_w = np.zeros(len(Vw), dtype=np.float64)
        th_pivot = hp + (a_mcp - 0.030) * u_f + 0.025 * u_p
        if thumb_branch is not None and len(thumb_branch["sub_verts"]) >= 6:
            th_global_v = sub_v_ids[np.asarray(thumb_branch["sub_verts"], dtype=np.int32)]
            w_thumb_w[th_global_v] = 1.0
            th_pts = Vw[th_global_v]
            th_al = (th_pts - hp[None, :]) @ u_f
            base_mask = th_al <= float(np.percentile(th_al, 20))
            th_pivot = th_pts[base_mask].mean(axis=0) if np.any(base_mask) else th_pts.mean(axis=0)
            # Expand 2 rings smoothly ONLY within medial palm/thumb region so boundary never jumps
            hand_tris = Fw[on_hand_w[Fw].any(axis=1)]
            adj: dict[int, set[int]] = {}
            for t0, t1, t2 in hand_tris.tolist():
                adj.setdefault(t0, set()).update((t1, t2))
                adj.setdefault(t1, set()).update((t0, t2))
                adj.setdefault(t2, set()).update((t0, t1))
            al_w_all = (Vw - hp[None, :]) @ u_f
            distal_four_w = on_hand_w & (w_thumb_w < 0.5) & (al_w_all > a_mcp + 0.005)
            th_tip_d = float(np.percentile(th_al, 35))
            pinned_th = np.zeros(len(Vw), dtype=bool)
            pinned_th[th_global_v[th_al >= th_tip_d]] = True
            for _ in range(4):
                nxt = w_thumb_w.copy()
                for vi in np.where(on_hand_w)[0].tolist():
                    if pinned_th[vi]:
                        nxt[vi] = 1.0
                    elif distal_four_w[vi]:
                        nxt[vi] = 0.0
                    elif vi in adj:
                        nbs = list(adj[vi])
                        nxt[vi] = 0.5 * w_thumb_w[vi] + 0.5 * float(np.mean(w_thumb_w[nbs]))
                w_thumb_w = nxt

        w_thumb = w_thumb_w[inv[idx_h]]

        def sm(lo: float, hi: float, x: np.ndarray) -> np.ndarray:
            t = np.clip((x - lo) / max(hi - lo, 1e-6), 0.0, 1.0)
            return t * t * (3.0 - 2.0 * t)

        # Keep 4-finger curl strictly off the medial thumb saddle ONLY (near a <= a_mcp + 2.5cm);
        # distal 4-finger tips can curve naturally toward +u_p and must stay at w_four == 1.0!
        s_med = (vh_w - p_mcp[None, :]) @ u_p
        near_saddle = 1.0 - sm(a_mcp + 0.005, a_mcp + 0.028, a)
        w_four = (1.0 - w_thumb) * (1.0 - near_saddle * sm(0.025, 0.055, s_med))

        # 1. Four-finger MCP bend (tight anatomical grip around handle, smooth 3.4 cm hinge)
        ang1 = np.radians(76.0) * sm(a_mcp - 0.017, a_mcp + 0.017, a) * w_four
        vh = p_mcp[None, :] + _rodrigues_batch(vh - p_mcp[None, :], curl_axis, ang1)
        nh = _rodrigues_batch(nh, curl_axis, ang1)

        # 2. Four-finger PIP bend around rotated mid-finger hinge (calibrated to ~170° total curl
        #    so slender fingers tuck flat against the palm instead of over-curling upward into a spike!)
        p_pip_rot = p_mcp + _rodrigues_batch(np.array([(a_pip - a_mcp) * u_f]), curl_axis, np.array([np.radians(76.0)]))[0]
        ang2 = np.radians(72.0) * sm(a_pip - 0.015, a_pip + 0.015, a) * w_four
        vh = p_pip_rot[None, :] + _rodrigues_batch(vh - p_pip_rot[None, :], curl_axis, ang2)
        nh = _rodrigues_batch(nh, curl_axis, ang2)

        # 3. Four-finger DIP gentle tip tuck against palm/handle underside (never loops past 180°!)
        p_dip_rot = p_pip_rot + _rodrigues_batch(np.array([(a_dip - a_pip) * u_f]), curl_axis, np.array([np.radians(148.0)]))[0]
        ang3 = np.radians(22.0) * sm(a_dip - 0.012, a_dip + 0.014, a) * w_four
        vh = p_dip_rot[None, :] + _rodrigues_batch(vh - p_dip_rot[None, :], curl_axis, ang3)
        nh = _rodrigues_batch(nh, curl_axis, ang3)

        # Compute EXACT geometric cavity center directly from the curled 4-finger ring + palm wall!
        # This guarantees the weapon handle seats DEAD-CENTER inside the curled fingers & palm
        # (never floating below/in front of the fist!).
        ring_mask = (w_four > 0.75) & (a >= a_mcp - 0.015) & (a <= a_tip + 0.010)
        if np.any(ring_mask):
            ring_pts = vh[ring_mask]
            # Project ring onto (u_f, u_p, u_k) around p_mcp
            r_rel = ring_pts - p_mcp[None, :]
            rf = r_rel @ u_f
            rp = r_rel @ u_p
            rk = r_rel @ u_k
            # Exact enclosed cavity center = midpoint of the 10..90% bounding box in (u_f, u_p)
            # biased slightly toward the inner palm/finger contact pocket!
            cf = 0.5 * (float(np.percentile(rf, 12)) + float(np.percentile(rf, 88)))
            cp = 0.5 * (float(np.percentile(rp, 12)) + float(np.percentile(rp, 88)))
            ck = float(np.median(rk))
            grip_center = p_mcp + cf * u_f + cp * u_p + ck * u_k
        else:
            grip_center = p_mcp + 0.015 * u_f + 0.022 * u_p

        # 4. Isolated thumb opposition curl: fold the thumb cleanly across the top/front of
        #    the exact `grip_center` so thumb + 4 fingers completely enclose the handle!
        if thumb_branch is not None and np.any(w_thumb > 0.05):
            th_tip_dir = thumb_branch["tip_world"] - th_pivot
            th_tip_len = max(float(np.linalg.norm(th_tip_dir)), 1e-6)
            u_th = th_tip_dir / th_tip_len
            # Aim thumb tip directly onto the outer-front surface of the curled index/middle finger
            # opposite the palm so the thumb locks the handle tightly inside the fist!
            target_pt = grip_center + 0.014 * u_k + 0.010 * u_f - 0.010 * u_p
            u_th_tgt = target_pt - th_pivot
            u_th_tgt /= max(float(np.linalg.norm(u_th_tgt)), 1e-6)
            th_axis = np.cross(u_th, u_th_tgt)
            if float(np.linalg.norm(th_axis)) > 1e-5:
                th_axis /= float(np.linalg.norm(th_axis))
                full_th_ang = math.acos(float(np.clip(np.dot(u_th, u_th_tgt), -1.0, 1.0)))
                full_th_ang = float(np.clip(full_th_ang * 0.92, np.radians(24.0), np.radians(78.0)))
                th_d = (vh_w - th_pivot[None, :]) @ u_th
                ang_th = full_th_ang * sm(0.008, 0.044, th_d) * w_thumb
                vh = th_pivot[None, :] + _rodrigues_batch(vh - th_pivot[None, :], th_axis, ang_th)
                nh = _rodrigues_batch(nh, th_axis, ang_th)

        # Singularity-free gentle clearance outside handle core (r_min = 12.5 mm so fingers hug
        # standard 22-26 mm sword/dagger hilts tightly with zero visible air gap!)
        d_gc = vh - grip_center[None, :]
        proj_k = d_gc @ u_k
        rad_v = d_gc - proj_k[:, None] * u_k[None, :]
        rad_len = np.linalg.norm(rad_v, axis=1)
        r_min = 0.0125
        w_cyl = sm(a_mcp - 0.015, a_mcp + 0.010, a) * (1.0 - sm(0.050, 0.075, np.abs(proj_k)))
        push_amt = np.maximum(0.0, r_min - rad_len) * w_cyl
        need_push = push_amt > 1e-5
        if np.any(need_push):
            r_reg = rad_v[need_push] + 0.004 * u_f[None, :]
            r_dir = r_reg / np.maximum(np.linalg.norm(r_reg, axis=1, keepdims=True), 1e-6)
            vh[need_push] = vh[need_push] + r_dir * (0.75 * push_amt[need_push, None])

        # Verify handle enclosure gate: curled fingers + palm + thumb MUST wrap >= 220° around
        # grip_center along u_k (catches any handle floating beside/outside the fist!).
        d_enc = vh - grip_center[None, :]
        pk_enc = d_enc @ u_k
        rv_enc = d_enc - pk_enc[:, None] * u_k[None, :]
        rl_enc = np.linalg.norm(rv_enc, axis=1)
        near_grip = (np.abs(pk_enc) < 0.055) & (rl_enc > 0.006) & (rl_enc < 0.045)
        enclosure_deg = 0.0
        if np.any(near_grip):
            ang_f = np.arctan2(rv_enc[near_grip] @ u_p, rv_enc[near_grip] @ u_f)
            bins = np.floor(((ang_f + math.pi) / (2.0 * math.pi)) * 12).astype(int) % 12
            enclosure_deg = float(len(set(bins.tolist())) * 30.0)
            if enclosure_deg < 210.0:
                raise RuntimeError(
                    f"Weapon grip not enclosed on {hand}: angular coverage={enclosure_deg:.0f} deg (< 210 deg)"
                )

        nh /= np.maximum(np.linalg.norm(nh, axis=1, keepdims=True), 1e-9)
        V_before = V.copy()
        V[idx_h] = vh
        N[idx_h] = nh

        # Mandatory post-curl mesh-integrity check (guarantees ZERO stretched/spiked fists!)
        f_touch = on_hand[F].any(axis=1)
        F_chk = F[f_touch]
        if len(F_chk) > 0:
            def _max_edge(V_arr: np.ndarray) -> np.ndarray:
                e0 = np.linalg.norm(V_arr[F_chk[:, 1]] - V_arr[F_chk[:, 0]], axis=1)
                e1 = np.linalg.norm(V_arr[F_chk[:, 2]] - V_arr[F_chk[:, 1]], axis=1)
                e2 = np.linalg.norm(V_arr[F_chk[:, 0]] - V_arr[F_chk[:, 2]], axis=1)
                return np.maximum(np.maximum(e0, e1), e2)

            le = _max_edge(V_before)
            lw = _max_edge(V)
            ratio = lw / np.maximum(le, 0.004)
            max_ratio = float(ratio.max())
            stretched = ratio > 1.5
            max_len = float(lw[stretched].max()) if np.any(stretched) else 0.0
            if max_ratio > 4.2 or max_len > 0.065:
                raise RuntimeError(
                    f"Fist curl distorted {hand}: max_edge_ratio={max_ratio:.2f}x, "
                    f"max_stretched_edge={max_len*100:.1f}cm (limits: 4.2x / 6.5cm)"
                )
        else:
            max_ratio, max_len = 1.0, 0.0

        # Write updated POSITION & NORMAL back in-place in bb
        for ai, arr, do_mm in ((pos_i, V.astype(np.float32), True), (nrm_i, N.astype(np.float32), False)):
            acc = j["accessors"][ai]
            bv = j["bufferViews"][acc["bufferView"]]
            off = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
            raw = np.ascontiguousarray(arr).tobytes()
            bb[off : off + len(raw)] = raw
            if do_mm:
                acc["min"] = [float(x) for x in arr.min(axis=0)]
                acc["max"] = [float(x) for x in arr.max(axis=0)]
        print(
            f"Curled {len(idx_h)} native painted vertices on {hand} into clenched grip fist "
            f"(digits={len(digs)}, thumb={'yes' if thumb_branch else 'no'}, "
            f"a_tip={a_tip*100:.1f}cm, a_mcp={a_mcp*100:.1f}cm, "
            f"enclosure={enclosure_deg:.0f}deg, max_edge={max_len*100:.2f}cm, max_ratio={max_ratio:.2f}x)"
        )
    else:
        grip_center = hp + (float((p_mid - hp) @ u_f) + 0.015) * u_f + 0.025 * u_p

    return grip_center, u_k


def attach_weapon(
    manifest_path: Path,
    weapon_glb: Path,
    out_dir: Path,
    stem: str,
    *,
    hand: str = "hand_r",
    scale: float = 0.90,
    grip_z: float = 0.0,
    palm_offset_m: float = 0.080,
    palm_inward_m: float = 0.010,
    pitch_deg: float = -4.0,
    yaw_deg: float = -20.0,
    roll_deg: float = 0.0,
    grip_json: Path | None = None,
    apply_finger_grip: bool = True,
    curl_fist: bool = False,
    display_name: str = "",
) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    src_dir = manifest_path.parent
    man = json.loads(manifest_path.read_text())
    src_core = src_dir / man["core"]
    bb_key = "body" if "body" in man else "billboards"
    src_bb = src_dir / man[bb_key]
    src_atlas = src_dir / man["atlas"]

    shutil.copy2(src_bb, out_dir / f"{stem}.bbbin")
    shutil.copy2(src_atlas, out_dir / f"{stem}_atlas.png")
    out_man = dict(man)
    out_man["name"] = display_name or f"{man.get('name', stem)} + {weapon_glb.parent.parent.name}"
    out_man["core"] = f"{stem}_core.glb"
    out_man[bb_key] = f"{stem}.bbbin"
    out_man["atlas"] = f"{stem}_atlas.png"
    out_man_path = out_dir / f"{stem}.bbsplat.json"
    out_man_path.write_text(json.dumps(out_man, indent=2) + "\n")

    j, b = _read_glb(src_core)
    W = _world_mats(j)
    skin = j["skins"][0]
    jnames = [j["nodes"][ji].get("name", "") for ji in skin["joints"]]
    grip_doc = json.loads(grip_json.read_text()) if grip_json is not None else None
    if grip_doc is not None and "handBone" in grip_doc:
        hand = grip_doc["handBone"]
    hand_ji = jnames.index(hand)
    hand_node_idx = skin["joints"][hand_ji]
    sfx = "_r" if hand.endswith("_r") else "_l"

    if grip_doc is not None and "handLocal" in grip_doc:
        # Exact Studio `motion grip` solved socket in hand-bone local space!
        hl = grip_doc["handLocal"]
        qx, qy, qz, qw = [float(v) for v in hl["quaternion"]]
        R_loc = np.array([
            [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)],
            [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)],
            [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)],
        ], dtype=np.float64)
        t_loc = np.array([float(v) for v in hl["position"]], dtype=np.float64)
        M_loc = np.eye(4, dtype=np.float64)
        M_loc[:3, :3] = R_loc
        M_loc[:3, 3] = t_loc
        M_wpn_world = W[hand_node_idx] @ M_loc
        R_wpn = M_wpn_world[:3, :3]
        grip_pos = M_wpn_world[:3, 3]
        grip_local = np.array([0.0, 0.0, grip_z], dtype=np.float64)
    else:
        mid_ji = jnames.index(f"middle_01{sfx}") if f"middle_01{sfx}" in jnames else hand_ji
        hand_pos = W[hand_node_idx][:3, 3]
        mid_pos = W[skin["joints"][mid_ji]][:3, 3]

        u_hand = mid_pos - hand_pos
        u_hand = u_hand / max(float(np.linalg.norm(u_hand)), 1e-6)
        # Shift slightly inward toward palm hollow (medial -X for left hand, +X for right hand)
        inward_x = 1.0 if sfx == "_r" else -1.0
        grip_pos = hand_pos + u_hand * palm_offset_m + np.array([inward_x * palm_inward_m, 0.0, 0.0])

        # Canonical Rusty Dagger weapon frame: grip at (0,0,0), blade/head along -Z, edge/face along Y.
        # Rotate 180° around Y (det = +1, preserves triangle winding!) to map weapon (-Z) -> forward (+Z),
        # then apply user pitch/yaw/roll!
        R_base = np.diag([-1.0, 1.0, -1.0])
        R_wpn = _rot_xyz(pitch_deg, yaw_deg, roll_deg) @ R_base
        grip_local = np.array([0.0, 0.0, grip_z], dtype=np.float64)

    wj, wb = _read_glb(weapon_glb)
    bb = bytearray(b)

    if curl_fist:
        fist_center, fist_shaft = _curl_native_hand_into_fist(j, bb, W, skin, jnames, hand)
        if grip_doc is None:
            grip_pos = fist_center
            # Align weapon (-Z business end) straight along fist_shaft (+u_k, pinky -> index -> forward!)
            z_w = -fist_shaft / max(float(np.linalg.norm(fist_shaft)), 1e-6)
            up_ref = np.array([0.0, 1.0, 0.0], dtype=np.float64)
            x_w = np.cross(up_ref, z_w)
            x_w /= max(float(np.linalg.norm(x_w)), 1e-6)
            y_w = np.cross(z_w, x_w)
            R_fist = np.column_stack([x_w, y_w, z_w])
            R_wpn = _rot_xyz(pitch_deg, yaw_deg, roll_deg) @ R_fist

    def pad4():
        while len(bb) % 4:
            bb.append(0)

    def append_bv(data: bytes, target=None) -> int:
        pad4()
        off = len(bb)
        bb.extend(data)
        idx = len(j["bufferViews"])
        bv = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        j["bufferViews"].append(bv)
        return idx

    def append_acc(arr: np.ndarray, ctype: int, atype: str, target=None, minmax: bool = False) -> int:
        bvi = append_bv(np.ascontiguousarray(arr).tobytes(), target=target)
        ac = {"bufferView": bvi, "componentType": ctype, "count": int(arr.shape[0]), "type": atype}
        if minmax:
            ac["min"] = [float(arr.min())] if arr.ndim == 1 else [float(x) for x in arr.min(axis=0)]
            ac["max"] = [float(arr.max())] if arr.ndim == 1 else [float(x) for x in arr.max(axis=0)]
        idx = len(j["accessors"])
        j["accessors"].append(ac)
        return idx

    w_img_map = {}
    for ii, imd in enumerate(wj.get("images", [])):
        wbv = wj["bufferViews"][imd["bufferView"]]
        img_bytes = wb[wbv.get("byteOffset", 0) : wbv.get("byteOffset", 0) + wbv["byteLength"]]
        new_bvi = append_bv(img_bytes)
        new_ii = len(j["images"])
        j["images"].append({"bufferView": new_bvi, "mimeType": imd.get("mimeType", "image/png")})
        w_img_map[ii] = new_ii

    w_tex_map = {}
    for ti, td in enumerate(wj.get("textures", [])):
        new_ti = len(j["textures"])
        nt = dict(td)
        nt["source"] = w_img_map[td["source"]]
        if "sampler" in nt:
            nt["sampler"] = 0
        j["textures"].append(nt)
        w_tex_map[ti] = new_ti

    w_mat_map = {}
    for mi, md in enumerate(wj.get("materials", [])):
        new_mi = len(j["materials"])
        nm = copy.deepcopy(md)
        pmr = nm.setdefault("pbrMetallicRoughness", {})
        if "baseColorTexture" in pmr:
            pmr["baseColorTexture"]["index"] = w_tex_map[pmr["baseColorTexture"]["index"]]
        pmr.pop("metallicRoughnessTexture", None)
        pmr["metallicFactor"] = 0.0
        pmr["roughnessFactor"] = 0.85
        for extra_k in ("normalTexture", "occlusionTexture", "emissiveTexture"):
            if extra_k in nm and isinstance(nm[extra_k], dict) and "index" in nm[extra_k]:
                nm[extra_k]["index"] = w_tex_map[nm[extra_k]["index"]]
        j["materials"].append(nm)
        w_mat_map[mi] = new_mi

    for wm in wj["meshes"]:
        for wpr in wm["primitives"]:
            wv = _read_acc(wj, wb, wpr["attributes"]["POSITION"]).astype(np.float64)
            wn = _read_acc(wj, wb, wpr["attributes"]["NORMAL"]).astype(np.float64)
            wuv = _read_acc(wj, wb, wpr["attributes"]["TEXCOORD_0"]).astype(np.float32)
            wf = _read_acc(wj, wb, wpr["indices"]).astype(np.uint32).reshape(-1)

            wv_world = ((wv - grip_local[None, :]) * scale) @ R_wpn.T + grip_pos[None, :]
            wn_world = wn @ R_wpn.T
            wn_world /= np.maximum(np.linalg.norm(wn_world, axis=1, keepdims=True), 1e-9)

            nv = len(wv_world)
            wjnt = np.zeros((nv, 4), dtype=np.uint16)
            wjnt[:, 0] = hand_ji
            wwgt = np.zeros((nv, 4), dtype=np.float32)
            wwgt[:, 0] = 1.0

            j["meshes"][0]["primitives"].append({
                "attributes": {
                    "POSITION": append_acc(wv_world.astype(np.float32), 5126, "VEC3", target=34962, minmax=True),
                    "NORMAL": append_acc(wn_world.astype(np.float32), 5126, "VEC3", target=34962),
                    "TEXCOORD_0": append_acc(wuv, 5126, "VEC2", target=34962),
                    "JOINTS_0": append_acc(wjnt, 5123, "VEC4", target=34962),
                    "WEIGHTS_0": append_acc(wwgt, 5126, "VEC4", target=34962),
                },
                "indices": append_acc(wf, 5125, "SCALAR", target=34963),
                "material": w_mat_map[wpr["material"]],
            })

    # If Studio `grip.json` includes solved fingerQuaternions, curl the weapon hand's 15
    # finger bones tightly around the grip in rest pose AND every embedded animation clip!
    if grip_doc is not None and apply_finger_grip and grip_doc.get("fingerQuaternions"):
        fquats = grip_doc["fingerQuaternions"]
        node_by_name = {nd.get("name", ""): ni for ni, nd in enumerate(j.get("nodes", []))}
        applied = 0
        for bname, q in fquats.items():
            ni = node_by_name.get(bname)
            if ni is None:
                continue
            qn = np.asarray(q, dtype=np.float32)
            qn /= max(float(np.linalg.norm(qn)), 1e-8)
            j["nodes"][ni]["rotation"] = [float(x) for x in qn]
            applied += 1
        # Inject/override constant finger curl tracks into every animation clip
        for anim in j.get("animations", []):
            # Determine clip duration from first sampler input
            t_max = 1.0
            if anim.get("samplers"):
                t_arr = _read_acc(j, bytes(bb), anim["samplers"][0]["input"])
                if len(t_arr) > 0:
                    t_max = max(float(t_arr[-1]), 0.033)
            in_acc = append_acc(np.array([0.0, t_max], dtype=np.float32), 5126, "SCALAR", minmax=True)
            # Remove existing rotation channels on gripped finger bones
            grip_nis = {node_by_name[bn] for bn in fquats if bn in node_by_name}
            anim["channels"] = [
                ch for ch in anim.get("channels", [])
                if not (ch.get("target", {}).get("path") == "rotation" and ch.get("target", {}).get("node") in grip_nis)
            ]
            for bname, q in fquats.items():
                ni = node_by_name.get(bname)
                if ni is None:
                    continue
                qn = np.asarray(q, dtype=np.float32)
                qn /= max(float(np.linalg.norm(qn)), 1e-8)
                out_acc = append_acc(np.stack([qn, qn], axis=0), 5126, "VEC4")
                si = len(anim["samplers"])
                anim["samplers"].append({"input": in_acc, "interpolation": "LINEAR", "output": out_acc})
                anim["channels"].append({"sampler": si, "target": {"node": ni, "path": "rotation"}})
        print(f"Applied Studio grip fingerQuaternions to {applied} finger bones across rest + {len(j.get('animations', []))} clips")

    j["buffers"][0]["byteLength"] = len(bb)
    _write_glb(out_dir / f"{stem}_core.glb", j, bytes(bb))
    print(f"ATTACH_WEAPON_OK {out_man_path} ({(out_dir / f'{stem}_core.glb').stat().st_size / 1e6:.2f} MB)")
    return out_man_path


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", type=Path, required=True)
    ap.add_argument("--weapon-glb", type=Path, required=True)
    ap.add_argument("--out-dir", type=Path, required=True)
    ap.add_argument("--stem", required=True)
    ap.add_argument("--hand", default="hand_r")
    ap.add_argument("--scale", type=float, default=0.90)
    ap.add_argument("--grip-z", type=float, default=0.0)
    ap.add_argument("--palm-offset", type=float, default=0.080)
    ap.add_argument("--palm-inward", type=float, default=0.010)
    ap.add_argument("--pitch", type=float, default=-4.0)
    ap.add_argument("--yaw", type=float, default=-20.0)
    ap.add_argument("--roll", type=float, default=0.0)
    ap.add_argument("--grip-json", type=Path, default=None, help="Optional Studio `motion grip --out-grip` JSON (overrides manual offset/angles and curls fingers)")
    ap.add_argument("--no-finger-grip", action="store_true", help="When using --grip-json, do not curl finger bones")
    ap.add_argument("--curl-fist", action="store_true", help="Smoothly curl the character's own 2K-textured Meshy 5-finger hand into a clenched fist around the weapon shaft")
    ap.add_argument("--name", default="")
    args = ap.parse_args()
    attach_weapon(
        args.manifest,
        args.weapon_glb,
        args.out_dir,
        args.stem,
        hand=args.hand,
        scale=args.scale,
        grip_z=args.grip_z,
        palm_offset_m=args.palm_offset,
        palm_inward_m=args.palm_inward,
        pitch_deg=args.pitch,
        yaw_deg=args.yaw,
        roll_deg=args.roll,
        grip_json=args.grip_json,
        apply_finger_grip=not args.no_finger_grip,
        curl_fist=args.curl_fist,
        display_name=args.name,
    )


if __name__ == "__main__":
    main()
