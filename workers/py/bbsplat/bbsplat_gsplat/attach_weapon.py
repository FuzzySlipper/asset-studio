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
    weapon-gripping fist around the knuckle hinge line (MCP + PIP curl + thumb wrap), preserving
    100% of their painted skin texture, knuckles, nails, and bracer/wrist join!

    Returns `(grip_center_world, shaft_axis_world)` through the clenched fist hollow.
    """
    sfx = "_r" if hand.endswith("_r") else "_l"
    sgn = 1.0 if sfx == "_r" else -1.0
    hand_ji = jnames.index(hand)
    fore_ji = jnames.index(f"lowerarm{sfx}")
    idx_ji = jnames.index(f"index_01{sfx}")
    mid_ji = jnames.index(f"middle_01{sfx}")
    pnk_ji = jnames.index(f"pinky_01{sfx}")
    th1_ji = jnames.index(f"thumb_01{sfx}")
    th2_ji = jnames.index(f"thumb_02{sfx}")

    hp = W[skin["joints"][hand_ji]][:3, 3]
    fp = W[skin["joints"][fore_ji]][:3, 3]
    p_idx = W[skin["joints"][idx_ji]][:3, 3]
    p_mid = W[skin["joints"][mid_ji]][:3, 3]
    p_pnk = W[skin["joints"][pnk_ji]][:3, 3]
    p_th1 = W[skin["joints"][th1_ji]][:3, 3]
    p_th2 = W[skin["joints"][th2_ji]][:3, 3]

    # Compute hand frame directly from the character's ACTUAL sculpted Meshy hand vertices past
    # the wrist (not the donor finger bones, which can sit 25-35 deg off a Meshy A-pose hand and
    # strand outer fingertips!).
    prim0 = j["meshes"][0]["primitives"][0]
    b_ro = bytes(bb)
    pos_i = prim0["attributes"]["POSITION"]
    nrm_i = prim0["attributes"]["NORMAL"]
    V = _read_acc(j, b_ro, pos_i).astype(np.float64)
    N = _read_acc(j, b_ro, nrm_i).astype(np.float64)
    J0 = _read_acc(j, b_ro, prim0["attributes"]["JOINTS_0"])

    # Forearm -> wrist direction used only to select vertices distal to the wrist cuff
    u_fore = hp - fp
    u_fore /= max(float(np.linalg.norm(u_fore)), 1e-6)
    rel_all = V - hp[None, :]
    along_fore = rel_all @ u_fore
    dist_hp = np.linalg.norm(rel_all, axis=1)
    # Grab EVERY vertex owned by hand_r/hand_l distal to the wrist (generous envelope so zero
    # fingertips can ever be left uncurled sticking out behind the fist!).
    on_hand = (J0[:, 0] == hand_ji) & (along_fore > 0.008) & (dist_hp < 0.25)
    idx_h = np.where(on_hand)[0]

    # Actual Meshy hand forward axis: wrist -> distal hand centroid
    if len(idx_h) >= 20:
        u_f = V[idx_h].mean(axis=0) - hp
        u_f /= max(float(np.linalg.norm(u_f)), 1e-6)
    else:
        u_f = p_mid - hp
        u_f /= max(float(np.linalg.norm(u_f)), 1e-6)

    # Knuckle/shaft axis across palm: pinky -> index projected orthogonal to u_f
    u_k = p_idx - p_pnk
    u_k = u_k - np.dot(u_k, u_f) * u_f
    u_k /= max(float(np.linalg.norm(u_k)), 1e-6)
    # Ensure +u_k points forward (+Z) toward thumb/index side!
    if u_k[2] < 0.0:
        u_k = -u_k
    u_p = np.cross(u_f, u_k)
    u_p /= max(float(np.linalg.norm(u_p)), 1e-6)
    # Ensure u_p points medially (into the palm hollow: +X for hand_r, -X for hand_l)
    if u_p[0] * sgn < 0.0:
        u_p = -u_p
    # Right-handed curl axis: rotating u_f by +angle around curl_axis swings fingertips toward +u_p!
    curl_axis = np.cross(u_f, u_p)
    curl_axis /= max(float(np.linalg.norm(curl_axis)), 1e-6)

    if len(idx_h) > 0:
        vh = V[idx_h].copy()
        nh = N[idx_h].copy()
        a = (vh - hp[None, :]) @ u_f
        a_max = float(np.percentile(a, 98))
        # Derive anatomical knuckle/PIP/DIP hinge lines from actual Meshy hand length!
        a_mcp = max(0.055, 0.44 * a_max)
        a_pip = a_mcp + 0.22 * a_max
        a_dip = a_mcp + 0.38 * a_max
        p_palm_mid = hp + a_mcp * u_f
        s_k = (vh - p_palm_mid[None, :]) @ u_k  # + toward thumb/index, - toward pinky

        def sm(lo, hi, x):
            t = np.clip((x - lo) / max(hi - lo, 1e-6), 0.0, 1.0)
            return t * t * (3.0 - 2.0 * t)

        # Thumb mask: vertices on the forward/thumb (+u_k) side in the proximal/mid hand zone
        s_hi = float(np.percentile(s_k, 92))
        thumb_side_cut = max(0.024, 0.55 * s_hi)
        w_thumb = sm(thumb_side_cut - 0.008, thumb_side_cut + 0.008, s_k) * (1.0 - sm(a_mcp + 0.025, a_mcp + 0.055, a))
        w_four = 1.0 - w_thumb

        # 1. Four-finger MCP bend around knuckle line
        p_mcp = p_palm_mid
        ang1 = np.radians(84.0) * sm(a_mcp - 0.014, a_mcp + 0.014, a) * w_four
        vh = p_mcp[None, :] + _rodrigues_batch(vh - p_mcp[None, :], curl_axis, ang1)
        nh = _rodrigues_batch(nh, curl_axis, ang1)

        # 2. Four-finger PIP bend around rotated mid-finger line
        p_pip_rot = p_mcp + _rodrigues_batch(np.array([(a_pip - a_mcp) * u_f]), curl_axis, np.array([np.radians(84.0)]))[0]
        ang2 = np.radians(88.0) * sm(a_pip - 0.012, a_pip + 0.014, a) * w_four
        vh = p_pip_rot[None, :] + _rodrigues_batch(vh - p_pip_rot[None, :], curl_axis, ang2)
        nh = _rodrigues_batch(nh, curl_axis, ang2)

        # 3. Four-finger DIP tip tuck so fingertips seat snugly against palm
        p_dip_rot = p_pip_rot + _rodrigues_batch(np.array([(a_dip - a_pip) * u_f]), curl_axis, np.array([np.radians(172.0)]))[0]
        ang3 = np.radians(44.0) * sm(a_dip - 0.010, a_dip + 0.014, a) * w_four
        vh = p_dip_rot[None, :] + _rodrigues_batch(vh - p_dip_rot[None, :], curl_axis, ang3)
        nh = _rodrigues_batch(nh, curl_axis, ang3)

        # 4. Thumb wrap over the front/top of the curled fingers & shaft!
        th_pivot = hp + (0.28 * a_max) * u_f + (0.45 * s_hi) * u_k + 0.008 * u_p
        th_dist = np.linalg.norm(vh - th_pivot[None, :], axis=1)
        th_axis = -0.75 * u_f + 0.55 * u_k - 0.35 * u_p
        th_axis /= max(float(np.linalg.norm(th_axis)), 1e-6)
        ang_th = np.radians(58.0) * sm(0.006, 0.032, th_dist) * w_thumb
        vh = th_pivot[None, :] + _rodrigues_batch(vh - th_pivot[None, :], th_axis, ang_th)
        nh = _rodrigues_batch(nh, th_axis, ang_th)

        # Compute exact hollow center of the clenched fist & push any inner finger verts cleanly
        # outside the grip cylinder (r >= 15.5 mm) so skin wraps tight without slicing the shaft!
        grip_center = p_mcp + 0.018 * u_f + 0.028 * u_p
        d_gc = vh - grip_center[None, :]
        proj_k = d_gc @ u_k
        rad_v = d_gc - proj_k[:, None] * u_k[None, :]
        rad_len = np.linalg.norm(rad_v, axis=1)
        r_min = 0.0155
        inside = (rad_len < r_min) & (np.abs(proj_k) < 0.065) & (a > a_mcp - 0.010)
        if np.any(inside):
            r_dir = rad_v[inside] / np.maximum(rad_len[inside, None], 1e-6)
            tiny = rad_len[inside] < 1e-4
            if np.any(tiny):
                r_dir[tiny] = -u_p[None, :]
            vh[inside] = grip_center[None, :] + proj_k[inside, None] * u_k[None, :] + r_dir * r_min

        nh /= np.maximum(np.linalg.norm(nh, axis=1, keepdims=True), 1e-9)
        V[idx_h] = vh
        N[idx_h] = nh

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
        print(f"Curled {len(idx_h)} native painted vertices on {hand} into clenched grip fist (a_max={a_max*100:.1f}cm, a_mcp={a_mcp*100:.1f}cm)")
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
