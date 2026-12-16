#!/usr/bin/env python3
"""Stateless compute kernel: fit, mirror, skin, and UV-pack reusable wardrobe library
pieces (`packages/parahuman-data/wardrobe/`) onto a Parahuman `orbit/vdtm/proxy.glb`.

Idempotent: preserves `orbit/vdtm/proxy_pre_wardrobe.glb` and
`orbit/vdtm/parametric_parts_pre_wardrobe.json` on first application (or refreshes them
whenever `proxy.glb` is newer than the backup after a fresh `parahuman-proxy` run).
"""
import argparse
import base64
import json
import math
import pathlib
import shutil
import struct
import sys
import numpy as np
from PIL import Image, ImageDraw
from scipy.spatial import cKDTree

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "vdtm_math"))
import orbit_guide


def smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / max(1e-6, edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def rot_x(deg: float) -> np.ndarray:
    r = math.radians(deg)
    c, s = math.cos(r), math.sin(r)
    return np.array([[1, 0, 0], [0, c, -s], [0, s, c]], dtype=np.float32)


def rot_y(deg: float) -> np.ndarray:
    r = math.radians(deg)
    c, s = math.cos(r), math.sin(r)
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]], dtype=np.float32)


def rot_z(deg: float) -> np.ndarray:
    r = math.radians(deg)
    c, s = math.cos(r), math.sin(r)
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]], dtype=np.float32)


def euler_xyz(rot_deg: list[float]) -> np.ndarray:
    rx, ry, rz = float(rot_deg[0]), float(rot_deg[1]), float(rot_deg[2])
    return rot_z(rz) @ rot_y(ry) @ rot_x(rx)


def recompute_normals(pos: np.ndarray, faces: np.ndarray) -> np.ndarray:
    v0 = pos[faces[:, 0]]
    v1 = pos[faces[:, 1]]
    v2 = pos[faces[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    vn = np.zeros_like(pos, dtype=np.float64)
    np.add.at(vn, faces[:, 0], fn)
    np.add.at(vn, faces[:, 1], fn)
    np.add.at(vn, faces[:, 2], fn)
    lens = np.linalg.norm(vn, axis=1, keepdims=True)
    return (vn / np.maximum(lens, 1e-9)).astype(np.float32)


def mirror_x(pos: np.ndarray, faces: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    mp = pos.copy()
    mp[:, 0] = -mp[:, 0]
    mf = faces[:, [0, 2, 1]].copy()
    return mp, mf


def map_uv_to_rect(uv: np.ndarray, rect: list[float], pad: float = 0.001) -> np.ndarray:
    u0, v0, u1, v1 = [float(x) for x in rect]
    u0 += pad
    v0 += pad
    u1 -= pad
    v1 -= pad
    out = np.empty_like(uv, dtype=np.float32)
    out[:, 0] = u0 + np.clip(uv[:, 0], 0.0, 1.0) * (u1 - u0)
    out[:, 1] = v0 + np.clip(uv[:, 1], 0.0, 1.0) * (v1 - v0)
    return out


def read_glb_with_skin(glb_path: pathlib.Path) -> dict:
    raw = glb_path.read_bytes()
    jlen = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + jlen].decode("utf-8"))
    bin_off = 20 + jlen + 8
    bin_len = struct.unpack_from("<I", raw, 20 + jlen)[0]
    bin_data = raw[bin_off : bin_off + bin_len]

    COMP = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
    CNT = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}

    def read_acc(idx):
        acc = doc["accessors"][idx]
        bv = doc["bufferViews"][acc["bufferView"]]
        off = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
        dt = COMP[acc["componentType"]]
        cnt = CNT[acc["type"]]
        n = acc["count"]
        arr = np.frombuffer(bin_data, dtype=dt, count=n * cnt, offset=off)
        return arr.reshape((n, cnt)).copy() if cnt > 1 else arr.copy()

    prim = doc["meshes"][0]["primitives"][0]
    attrs = prim["attributes"]
    return {
        "doc": doc,
        "bin": bin_data,
        "positions": read_acc(attrs["POSITION"]).astype(np.float32),
        "normals": read_acc(attrs["NORMAL"]).astype(np.float32),
        "uvs": read_acc(attrs["TEXCOORD_0"]).astype(np.float32),
        "colors": read_acc(attrs["COLOR_0"]).astype(np.float32) if "COLOR_0" in attrs else None,
        "joints": read_acc(attrs["JOINTS_0"]).astype(np.uint16),
        "weights": read_acc(attrs["WEIGHTS_0"]).astype(np.float32),
        "indices": read_acc(prim["indices"]).astype(np.uint32).reshape(-1, 3),
    }


def write_proxy_glb(template_doc, template_bin, pos, norm, uv, color, joints, weights, faces, out_path: pathlib.Path):
    doc = json.loads(json.dumps(template_doc))
    prim = doc["meshes"][0]["primitives"][0]
    attrs = prim["attributes"]
    mesh_acc_ids = {prim["indices"]}
    for k in ("POSITION", "NORMAL", "TEXCOORD_0", "COLOR_0", "JOINTS_0", "WEIGHTS_0"):
        if k in attrs:
            mesh_acc_ids.add(attrs[k])
    mesh_bv_ids = {doc["accessors"][ai]["bufferView"] for ai in mesh_acc_ids}

    new_bin = bytearray()

    def append_bytes(b: bytes) -> tuple[int, int]:
        rem = len(new_bin) % 4
        if rem:
            new_bin.extend(b"\x00" * (4 - rem))
        off = len(new_bin)
        new_bin.extend(b)
        return off, len(b)

    bv_remap = {}
    new_bvs = []
    for old_i, bv in enumerate(doc["bufferViews"]):
        if old_i in mesh_bv_ids:
            continue
        old_off = bv.get("byteOffset", 0)
        old_len = bv["byteLength"]
        new_off, new_len = append_bytes(template_bin[old_off : old_off + old_len])
        nbv = dict(bv)
        nbv["byteOffset"] = new_off
        nbv["byteLength"] = new_len
        bv_remap[old_i] = len(new_bvs)
        new_bvs.append(nbv)

    for ai, acc in enumerate(doc["accessors"]):
        if ai not in mesh_acc_ids:
            acc["bufferView"] = bv_remap[acc["bufferView"]]

    def put_acc(ai: int, arr: np.ndarray, comp_type: int, acc_type: str, target: int | None, with_minmax: bool = False):
        arr_c = np.ascontiguousarray(arr)
        off, blen = append_bytes(arr_c.tobytes())
        bv = {"buffer": 0, "byteOffset": off, "byteLength": blen}
        if target is not None:
            bv["target"] = target
        bv_idx = len(new_bvs)
        new_bvs.append(bv)
        acc = {"bufferView": bv_idx, "componentType": comp_type, "count": int(arr_c.shape[0]), "type": acc_type}
        if with_minmax:
            acc["min"] = [float(x) for x in arr_c.min(axis=0)]
            acc["max"] = [float(x) for x in arr_c.max(axis=0)]
        doc["accessors"][ai] = acc

    put_acc(prim["indices"], faces.reshape(-1).astype(np.uint32), 5125, "SCALAR", 34963, False)
    put_acc(attrs["POSITION"], pos.astype(np.float32), 5126, "VEC3", 34962, True)
    put_acc(attrs["NORMAL"], norm.astype(np.float32), 5126, "VEC3", 34962, False)
    put_acc(attrs["TEXCOORD_0"], uv.astype(np.float32), 5126, "VEC2", 34962, False)
    if "COLOR_0" in attrs and color is not None:
        ccnt = "VEC4" if color.shape[1] == 4 else "VEC3"
        put_acc(attrs["COLOR_0"], color.astype(np.float32), 5126, ccnt, 34962, False)
    orig_j_ct = template_doc["accessors"][attrs["JOINTS_0"]]["componentType"]
    if orig_j_ct == 5121:
        put_acc(attrs["JOINTS_0"], joints.astype(np.uint8), 5121, "VEC4", 34962, False)
    else:
        put_acc(attrs["JOINTS_0"], joints.astype(np.uint16), 5123, "VEC4", 34962, False)
    put_acc(attrs["WEIGHTS_0"], weights.astype(np.float32), 5126, "VEC4", 34962, False)

    while len(new_bin) % 4 != 0:
        new_bin.append(0)
    doc["bufferViews"] = new_bvs
    doc["buffers"] = [{"byteLength": len(new_bin)}]

    jbytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    while len(jbytes) % 4 != 0:
        jbytes += b" "
    total_len = 12 + 8 + len(jbytes) + 8 + len(new_bin)
    hdr = struct.pack("<3I", 0x46546C67, 2, total_len)
    jchk = struct.pack("<2I", len(jbytes), 0x4E4F534A)
    bchk = struct.pack("<2I", len(new_bin), 0x004E4942)
    out_path.write_bytes(hdr + jchk + jbytes + bchk + bytes(new_bin))


def measure_foot_yaw(proc_lboot: np.ndarray | None) -> float:
    if proc_lboot is None or len(proc_lboot) < 20:
        return 8.8
    sole = proc_lboot[proc_lboot[:, 1] < 0.06]
    if len(sole) < 10:
        return 8.8
    toe = sole[sole[:, 2] > np.percentile(sole[:, 2], 85)].mean(0)
    heel = sole[sole[:, 2] < np.percentile(sole[:, 2], 15)].mean(0)
    d = toe - heel
    return float(np.clip(np.degrees(np.arctan2(d[0], d[2])), -20.0, 25.0))


def measure_leg_ring_center(pts: np.ndarray | None, y_lo: float, y_hi: float) -> np.ndarray | None:
    if pts is None or len(pts) == 0:
        return None
    m = (pts[:, 1] >= y_lo) & (pts[:, 1] <= y_hi)
    if int(m.sum()) < 6:
        return None
    c = pts[m].mean(axis=0)
    return np.array([float(c[0]), float(c[2])], dtype=np.float32)


def fit_left_boot(
    boot_pos: np.ndarray,
    fit: dict,
    height_scale: float,
    l_ankle: np.ndarray,
    l_knee: np.ndarray,
    foot_yaw_deg: float,
    leg_cuff_xz: np.ndarray | None = None,
    leg_ankle_xz: np.ndarray | None = None,
) -> tuple[np.ndarray, dict]:
    """2-anchor geometry-measured boot alignment: aligns actual boot ankle & top-cuff centroids
    directly onto the body/trouser leg centerline (~0 mm cuff & ankle offset)."""
    p = boot_pos.copy().astype(np.float32)
    rot_deg = fit.get("rotDeg", [0.0, 0.0, 0.0])
    if any(abs(v) > 1e-4 for v in rot_deg):
        p = p @ euler_xyz(rot_deg).T
    if str(fit.get("sourceSide", "L")).upper() == "R":
        p[:, 0] = -p[:, 0]
    bmin, bmax = p.min(0), p.max(0)
    ext = bmax - bmin
    p[:, 1] -= float(bmin[1])
    p /= max(float(ext[1]), 1e-4)

    target_h = float(fit.get("targetHeightM", 0.375)) * height_scale
    target_w = float(fit.get("targetWidthM", 0.168)) * height_scale
    target_l = float(fit.get("targetLengthM", 0.300)) * height_scale
    cur_w = float(p[:, 0].max() - p[:, 0].min())
    cur_l = float(p[:, 2].max() - p[:, 2].min())
    p[:, 0] *= target_w / max(cur_w, 1e-4)
    p[:, 1] *= target_h
    p[:, 2] *= target_l / max(cur_l, 1e-4)

    # Rotate outward foot yaw around Y
    p = p @ rot_y(foot_yaw_deg).T

    # Determine footwear mode ("low-shoe", "ankle-boot", or "boot")
    footwear_mode = str(fit.get("footwearMode", "")).strip().lower()
    if footwear_mode not in ("boot", "ankle-boot", "low-shoe"):
        if target_h <= 0.155 * height_scale:
            footwear_mode = "low-shoe"
        elif target_h <= 0.255 * height_scale:
            footwear_mode = "ankle-boot"
        else:
            footwear_mode = "boot"

    # Measure the shoe/boot's OWN actual ankle and top-cuff centroids
    y_ankle = (0.72 if footwear_mode == "low-shoe" else 0.24) * target_h
    y_cuff = 0.90 * target_h
    if footwear_mode == "low-shoe":
        m_ankle = (p[:, 1] >= 0.55 * target_h) & (p[:, 1] <= 0.98 * target_h)
        m_cuff = m_ankle
    elif footwear_mode == "ankle-boot":
        m_ankle = (p[:, 1] >= 0.22 * target_h) & (p[:, 1] <= 0.42 * target_h)
        m_cuff = (p[:, 1] >= 0.78 * target_h) & (p[:, 1] <= 1.00 * target_h)
    else:
        m_ankle = (p[:, 1] >= 0.16 * target_h) & (p[:, 1] <= 0.30 * target_h)
        m_cuff = (p[:, 1] >= 0.80 * target_h) & (p[:, 1] <= 1.00 * target_h)
    boot_ankle_xz = p[m_ankle][:, [0, 2]].mean(axis=0) if m_ankle.sum() >= 6 else p[:, [0, 2]].mean(axis=0)
    boot_cuff_xz = p[m_cuff][:, [0, 2]].mean(axis=0) if m_cuff.sum() >= 6 else boot_ankle_xz

    # Target ankle & cuff XZ from actual leg/trouser geometry (with bone-interpolated fallback)
    if leg_ankle_xz is not None:
        tgt_ankle_xz = leg_ankle_xz.astype(np.float32)
    else:
        tgt_ankle_xz = np.array([float(l_ankle[0]) + 0.008 * height_scale, float(l_ankle[2]) + 0.005 * height_scale], dtype=np.float32)
    if footwear_mode == "low-shoe":
        tgt_cuff_xz = tgt_ankle_xz.copy()
    elif leg_cuff_xz is not None:
        tgt_cuff_xz = leg_cuff_xz.astype(np.float32)
    else:
        t_y = np.clip((y_cuff - float(l_ankle[1])) / max(float(l_knee[1] - l_ankle[1]), 1e-4), 0.0, 1.0)
        tgt_cuff_xz = np.array([
            float(l_ankle[0]) + t_y * float(l_knee[0] - l_ankle[0]),
            float(l_ankle[2]) + t_y * float(l_knee[2] - l_ankle[2]) - 0.022 * height_scale,
        ], dtype=np.float32)

    off = fit.get("offsetM", [0.0, 0.0005, 0.0])
    ox, oy, oz = float(off[0]) * height_scale, float(off[1]), float(off[2]) * height_scale
    tgt_ankle_xz = tgt_ankle_xz + np.array([ox, oz], dtype=np.float32)
    tgt_cuff_xz = tgt_cuff_xz + np.array([ox, oz], dtype=np.float32)

    # 1) Translate entire shoe/boot so ankle/collar sits dead-on target ankle and sole sits on ground
    delta_ankle = tgt_ankle_xz - boot_ankle_xz
    p[:, 0] += float(delta_ankle[0])
    p[:, 2] += float(delta_ankle[1])
    p[:, 1] += oy

    # 2) Smoothly shear upper shaft so boot top-cuff sits dead-on target cuff centerline (skip for low shoes)
    if footwear_mode != "low-shoe":
        delta_cuff = tgt_cuff_xz - (boot_cuff_xz + delta_ankle)
        w_shear = smoothstep(0.18 * target_h, 0.90 * target_h, p[:, 1])
        p[:, 0] += w_shear * float(delta_cuff[0])
        p[:, 2] += w_shear * float(delta_cuff[1])
    else:
        w_shear = np.zeros(len(p), dtype=np.float32)

    # 3) Subtle cuff flare above 55% height for natural boot opening over tucked trousers
    default_flare = 0.0 if footwear_mode == "low-shoe" else 0.14
    cuff_flare = float(fit.get("cuffFlare", default_flare))
    if cuff_flare != 0.0:
        w_cuff = smoothstep(0.54 * target_h, 0.96 * target_h, p[:, 1])
        ax = float(tgt_ankle_xz[0]) + w_shear * float(tgt_cuff_xz[0] - tgt_ankle_xz[0])
        az = float(tgt_ankle_xz[1]) + w_shear * float(tgt_cuff_xz[1] - tgt_ankle_xz[1])
        p[:, 0] = ax + (p[:, 0] - ax) * (1.0 + cuff_flare * w_cuff)
        p[:, 2] = az + (p[:, 2] - az) * (1.0 + cuff_flare * w_cuff)

    # Measure final achieved alignment error
    final_cuff_xz = p[m_cuff][:, [0, 2]].mean(axis=0) if m_cuff.sum() >= 6 else tgt_cuff_xz
    final_ankle_xz = p[m_ankle][:, [0, 2]].mean(axis=0) if m_ankle.sum() >= 6 else tgt_ankle_xz
    info = {
        "footwearMode": footwear_mode,
        "targetAnkleXZ": [round(float(tgt_ankle_xz[0]), 4), round(float(tgt_ankle_xz[1]), 4)],
        "targetCuffXZ": [round(float(tgt_cuff_xz[0]), 4), round(float(tgt_cuff_xz[1]), 4)],
        "cuffOffsetMm": round(float(np.linalg.norm(final_cuff_xz - tgt_cuff_xz) * 1000.0), 2),
        "ankleOffsetMm": round(float(np.linalg.norm(final_ankle_xz - tgt_ankle_xz) * 1000.0), 2),
        "soleMinYMm": round(float(p[:, 1].min() * 1000.0), 2),
        "targetHeightM": round(float(target_h), 4),
    }
    return p, info


def _measure_boot_inner_profile(
    boot_l_pos: np.ndarray,
    top_y: float,
    ax0: float,
    az0: float,
    cx1: float,
    cz1: float,
    y_ankle: float,
    y_cuff: float,
    height_scale: float,
    n_bins: int = 12,
    footwear_mode: str = "boot",
) -> tuple[np.ndarray, np.ndarray]:
    """Measure the fitted left shoe/boot's actual usable opening radius per height slice.

    Uses the 35th-percentile radial distance of collar/shaft vertices around the centerline (instead of
    an extreme low percentile that over-pinches ankles into twigs) and respects a natural ankle floor
    at the top opening so trousers fill the shoe/wrap cuff cleanly with zero pinch or gap.
    """
    ys = np.linspace(0.15 * top_y, 0.98 * top_y, n_bins, dtype=np.float32)
    half_band = max(0.012 * height_scale, 0.55 * (ys[1] - ys[0]))
    rads = np.full(n_bins, 0.042 * height_scale, dtype=np.float32)
    clearance = (0.003 if footwear_mode in ("low-shoe", "ankle-boot") else 0.005) * height_scale
    pct = 35 if footwear_mode in ("low-shoe", "ankle-boot") else 25
    for i, yv in enumerate(ys):
        m = np.abs(boot_l_pos[:, 1] - yv) <= half_band
        if m.sum() >= 8:
            t = float(np.clip((yv - y_ankle) / max(y_cuff - y_ankle, 1e-4), 0.0, 1.0))
            cx = ax0 + t * (cx1 - ax0)
            cz = az0 + t * (cz1 - az0)
            pts = boot_l_pos[m]
            r = np.hypot(pts[:, 0] - cx, pts[:, 2] - cz)
            r_wall = float(np.percentile(r, pct)) - clearance
            rads[i] = max(0.024 * height_scale, r_wall)
        elif i > 0:
            rads[i] = rads[i - 1]
    return ys, rads


def tuck_inside_boots(
    pts_all: np.ndarray,
    fit: dict,
    height_scale: float,
    tgt_ankle_l: np.ndarray,
    tgt_cuff_l: np.ndarray,
    boot_l_pos: np.ndarray | None = None,
    footwear_mode: str = "boot",
) -> np.ndarray:
    """Taper trouser fabric cleanly inside the fitted shoe/boot without pinching above the rim."""
    out = pts_all.copy().astype(np.float32)
    top_y = float(fit.get("targetHeightM", 0.375)) * height_scale
    default_rad = 0.042 if footwear_mode in ("ankle-boot", "low-shoe") else 0.038
    max_rad = float(fit.get("tuckMaxRadM", default_rad)) * height_scale
    y_ankle = (0.55 if footwear_mode == "low-shoe" else 0.24) * top_y
    y_cuff = 0.90 * top_y

    # Keep trousers full and natural right down to the shoe/cuff rim — NEVER pinch sharply above the rim!
    # Only tuck strictly below top_y + a tiny 8mm smooth entry lip so the trouser fills the collar cleanly.
    if footwear_mode == "low-shoe":
        ramp_above = 0.008 * height_scale
        ramp_below = 0.024 * height_scale
    elif footwear_mode == "ankle-boot":
        ramp_above = 0.010 * height_scale
        ramp_below = 0.032 * height_scale
    else:
        ramp_above = 0.012 * height_scale
        ramp_below = 0.045 * height_scale

    prof_ys = prof_rads = None
    if boot_l_pos is not None and len(boot_l_pos) >= 24:
        prof_ys, prof_rads = _measure_boot_inner_profile(
            boot_l_pos, top_y,
            float(tgt_ankle_l[0]), float(tgt_ankle_l[1]),
            float(tgt_cuff_l[0]), float(tgt_cuff_l[1]),
            y_ankle, y_cuff, height_scale,
            footwear_mode=footwear_mode,
        )

    for is_left in (True, False):
        sgn = 1.0 if is_left else -1.0
        ax0, az0 = float(tgt_ankle_l[0]) * sgn, float(tgt_ankle_l[1])
        cx1, cz1 = float(tgt_cuff_l[0]) * sgn, float(tgt_cuff_l[1])
        side_mask = (out[:, 0] > 0) if is_left else (out[:, 0] <= 0)
        m = side_mask & (out[:, 1] < top_y + ramp_above)
        if not np.any(m):
            continue
        pts = out[m]
        t_y = np.clip((pts[:, 1] - y_ankle) / max(y_cuff - y_ankle, 1e-4), 0.0, 1.0)
        cx = ax0 + t_y * (cx1 - ax0)
        cz = az0 + t_y * (cz1 - az0)
        w_tuck = 1.0 - smoothstep(top_y - ramp_below, top_y + ramp_above, pts[:, 1])
        dx, dz = pts[:, 0] - cx, pts[:, 2] - cz
        rad = np.hypot(dx, dz)
        inner_min = (0.026 if footwear_mode in ("low-shoe", "ankle-boot") else 0.020) * height_scale
        rad_limit = inner_min + (max_rad - inner_min) * smoothstep(0.25 * top_y, 0.90 * top_y, pts[:, 1])
        if prof_ys is not None and prof_rads is not None:
            measured_limit = np.interp(pts[:, 1], prof_ys, prof_rads).astype(np.float32)
            rad_limit = np.minimum(rad_limit, measured_limit)
        scale = np.where(rad > rad_limit, rad_limit / np.maximum(rad, 1e-5), 1.0)
        eff = 1.0 - w_tuck * (1.0 - scale)
        out[m, 0] = cx + dx * eff
        out[m, 2] = cz + dz * eff
    return out


def cull_part_faces_below_y(v_pos: np.ndarray, local_faces: np.ndarray, y_cut: float) -> tuple[np.ndarray, int]:
    """Remove triangles whose centroid lies strictly inside a solid boot (y < y_cut)."""
    cy = (v_pos[local_faces[:, 0], 1] + v_pos[local_faces[:, 1], 1] + v_pos[local_faces[:, 2], 1]) / 3.0
    keep = cy >= y_cut
    dropped = int((~keep).sum())
    return local_faces[keep], dropped


def measure_forearm_axis(
    skin_pts: np.ndarray | None,
    l_elbow: np.ndarray,
    l_wrist: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, float, float]:
    """Measure true left-forearm skin centerline (proximal & distal ring centers) and p90 radii."""
    bone_vec = l_wrist - l_elbow
    bone_len = float(np.linalg.norm(bone_vec))
    u_ew = bone_vec / max(bone_len, 1e-5)

    p_prox = l_elbow + 0.28 * bone_vec
    p_dist = l_elbow + 0.82 * bone_vec
    r_prox = 0.056
    r_dist = 0.039

    if skin_pts is not None and len(skin_pts) > 20:
        rel = skin_pts - l_elbow
        t = (rel @ u_ew) / max(bone_len, 1e-5)
        rad_v = rel - np.outer(rel @ u_ew, u_ew)
        rad = np.linalg.norm(rad_v, axis=1)
        m_p = (t >= 0.22) & (t <= 0.42) & (rad < 0.085)
        m_d = (t >= 0.72) & (t <= 0.90) & (rad < 0.075)
        if int(m_p.sum()) >= 8:
            pts_p = skin_pts[m_p]
            p_prox = pts_p.mean(axis=0).astype(np.float32)
            # Re-project mean along u_ew so t_prox stays cleanly near 0.30
            d_p = pts_p - p_prox
            rp = np.linalg.norm(d_p - np.outer(d_p @ u_ew, u_ew), axis=1)
            r_prox = float(np.percentile(rp, 90))
        if int(m_d.sum()) >= 8:
            pts_d = skin_pts[m_d]
            p_dist = pts_d.mean(axis=0).astype(np.float32)
            d_d = pts_d - p_dist
            rd = np.linalg.norm(d_d - np.outer(d_d @ u_ew, u_ew), axis=1)
            r_dist = float(np.percentile(rd, 90))

    return p_prox.astype(np.float32), p_dist.astype(np.float32), float(r_prox), float(r_dist)


def fit_left_bracer(
    bracer_pos: np.ndarray,
    fit: dict,
    height_scale: float,
    l_elbow: np.ndarray,
    l_wrist: np.ndarray,
    skin_pts: np.ndarray | None = None,
) -> tuple[np.ndarray, dict]:
    """Forearm-axis aligned bracer fitter: orients canonical Y-up (+Y=elbow, -Y=wrist, +Z=outer plates)
    directly along the measured bare-forearm skin centerline with guaranteed radial clearance."""
    p = bracer_pos.copy().astype(np.float32)
    rot_deg = fit.get("rotDeg", [0.0, 0.0, 0.0])
    if any(abs(v) > 1e-4 for v in rot_deg):
        p = p @ euler_xyz(rot_deg).T
    if str(fit.get("sourceSide", "L")).upper() == "R":
        p[:, 0] = -p[:, 0]

    # Normalize local Y to [-0.5, +0.5] and align proximal/distal ring centroids onto local (0, y, 0)
    y0, y1 = float(p[:, 1].min()), float(p[:, 1].max())
    yh = max(y1 - y0, 1e-4)
    p[:, 1] = (p[:, 1] - 0.5 * (y0 + y1)) / yh
    p[:, 0] /= yh
    p[:, 2] /= yh

    # Measure true closed-tube ring centroids (exclude slanted top cuff lip above +0.30)
    m_lo = (p[:, 1] >= -0.44) & (p[:, 1] <= -0.14)
    m_hi = (p[:, 1] >= 0.06) & (p[:, 1] <= 0.30)
    c_lo = p[m_lo][:, [0, 2]].mean(axis=0) if int(m_lo.sum()) >= 6 else p[:, [0, 2]].mean(axis=0)
    c_hi = p[m_hi][:, [0, 2]].mean(axis=0) if int(m_hi.sum()) >= 6 else c_lo
    t_ring = smoothstep(-0.32, 0.22, p[:, 1])
    cx_line = float(c_lo[0]) + t_ring * float(c_hi[0] - c_lo[0])
    cz_line = float(c_lo[1]) + t_ring * float(c_hi[1] - c_lo[1])
    p[:, 0] -= cx_line
    p[:, 2] -= cz_line

    # Measure bracer's own outer-shell radial radius at closed-tube proximal/distal bands
    r_loc = np.hypot(p[:, 0], p[:, 2])
    r_br_prox = float(np.percentile(r_loc[m_hi], 75)) if int(m_hi.sum()) >= 6 else float(np.percentile(r_loc, 75))
    r_br_dist = float(np.percentile(r_loc[m_lo], 75)) if int(m_lo.sum()) >= 6 else r_br_prox

    # Measure true left forearm axis & skin radii
    p_prox, p_dist, r_skin_prox, r_skin_dist = measure_forearm_axis(skin_pts, l_elbow, l_wrist)
    axis_vec = p_prox - p_dist  # wrist -> elbow (+Y of bracer)
    seg_len = float(np.linalg.norm(axis_vec))
    ey = axis_vec / max(seg_len, 1e-5)

    # Dorsal/outer plate face (+Z of bracer): outward + slightly upward on left forearm
    out_hint = np.array([0.85, 0.45, 0.25], dtype=np.float32)
    ez = out_hint - float(np.dot(out_hint, ey)) * ey
    ez /= max(float(np.linalg.norm(ez)), 1e-5)
    ex = np.cross(ey, ez).astype(np.float32)
    ex /= max(float(np.linalg.norm(ex)), 1e-5)
    R_frame = np.stack([ex, ey, ez], axis=1)  # columns = local X, Y, Z in world coords

    bone_len = float(np.linalg.norm(l_wrist - l_elbow))
    target_len = float(fit.get("targetLengthM", min(0.185 * height_scale, bone_len * 0.68)))
    clearance_m = float(fit.get("radialClearanceM", 0.008)) * height_scale
    sm = fit.get("scaleMult", [1.0, 1.0, 1.0])

    # Choose uniform radial scale so BOTH proximal & distal bands clear bare forearm skin cleanly
    req_scale_prox = (r_skin_prox + clearance_m) / max(r_br_prox, 1e-4)
    req_scale_dist = (r_skin_dist + clearance_m) / max(r_br_dist, 1e-4)
    rad_scale = max(req_scale_prox, req_scale_dist)

    p[:, 0] *= rad_scale * float(sm[0])
    p[:, 1] *= target_len * float(sm[1])
    p[:, 2] *= rad_scale * float(sm[2])

    # Anchor centered midway between measured proximal & distal forearm centroids
    mid_ctr = 0.5 * (p_prox + p_dist)
    off = np.asarray(fit.get("offsetM", [0.0, 0.0, 0.0]), dtype=np.float32) * height_scale
    world_p = (p @ R_frame.T) + mid_ctr + off

    # Measure final closed-tube centerline alignment error & radial clearance against forearm skin
    rel_w = world_p - mid_ctr
    loc_y = rel_w @ ey
    loc_x = rel_w @ ex
    loc_z = rel_w @ ez
    wm_hi = (loc_y >= 0.06 * target_len) & (loc_y <= 0.30 * target_len)
    wm_lo = (loc_y >= -0.44 * target_len) & (loc_y <= -0.14 * target_len)
    prox_off_mm = float(np.hypot(loc_x[wm_hi].mean(), loc_z[wm_hi].mean()) * 1000.0) if int(wm_hi.sum()) >= 6 else 0.0
    dist_off_mm = float(np.hypot(loc_x[wm_lo].mean(), loc_z[wm_lo].mean()) * 1000.0) if int(wm_lo.sum()) >= 6 else 0.0
    fin_r_prox = float(np.percentile(np.hypot(loc_x[wm_hi], loc_z[wm_hi]), 75)) if int(wm_hi.sum()) >= 6 else r_skin_prox
    fin_r_dist = float(np.percentile(np.hypot(loc_x[wm_lo], loc_z[wm_lo]), 75)) if int(wm_lo.sum()) >= 6 else r_skin_dist
    min_clear_mm = min((fin_r_prox - r_skin_prox), (fin_r_dist - r_skin_dist)) * 1000.0

    info = {
        "proxOffsetMm": round(prox_off_mm, 2),
        "distOffsetMm": round(dist_off_mm, 2),
        "radialClearanceMm": round(min_clear_mm, 2),
        "targetLengthM": round(target_len, 4),
        "innerRadProxM": round(float(fin_r_prox * 0.78), 4),
        "innerRadDistM": round(float(fin_r_dist * 0.74), 4),
        "forearmCenter": [round(float(v), 4) for v in mid_ctr],
        "frameX": [round(float(v), 4) for v in ex],
        "frameY": [round(float(v), 4) for v in ey],
        "frameZ": [round(float(v), 4) for v in ez],
    }
    return world_p.astype(np.float32), info


def tuck_inside_bracers(
    pts_all: np.ndarray,
    bracer_info: dict,
    height_scale: float,
) -> np.ndarray:
    """Smoothly tuck long-sleeve garment vertices inside both forearm bracers so draped cuffs never clip through."""
    out = pts_all.copy().astype(np.float32)
    ctr_l = np.asarray(bracer_info["forearmCenter"], dtype=np.float32)
    ex_l = np.asarray(bracer_info["frameX"], dtype=np.float32)
    ey_l = np.asarray(bracer_info["frameY"], dtype=np.float32)
    ez_l = np.asarray(bracer_info["frameZ"], dtype=np.float32)
    t_len = float(bracer_info["targetLengthM"])
    r_hi = float(bracer_info.get("innerRadProxM", 0.044))
    r_lo = float(bracer_info.get("innerRadDistM", 0.032))
    half_len = 0.5 * t_len
    pad_top = 0.035 * height_scale
    max_catch_r = 0.14 * height_scale

    for is_left in (True, False):
        if is_left:
            ctr, ex, ey, ez = ctr_l, ex_l, ey_l, ez_l
            side_mask = out[:, 0] > 0.12 * height_scale
        else:
            mx = np.array([-1.0, 1.0, 1.0], dtype=np.float32)
            ctr, ex, ey, ez = ctr_l * mx, ex_l * mx, ey_l * mx, ez_l * mx
            side_mask = out[:, 0] < -0.12 * height_scale
        if not np.any(side_mask):
            continue
        idx = np.where(side_mask)[0]
        rel = out[idx] - ctr
        ly = rel @ ey
        lx = rel @ ex
        lz = rel @ ez
        rad = np.hypot(lx, lz)
        in_zone = (ly >= -half_len - 0.04 * height_scale) & (ly <= half_len + pad_top) & (rad < max_catch_r)
        if not np.any(in_zone):
            continue
        sub = idx[in_zone]
        ly_s, lx_s, lz_s, rad_s = ly[in_zone], lx[in_zone], lz[in_zone], rad[in_zone]
        # Full tuck inside the bracer tube, smooth flare right above the proximal cuff rim
        w_tuck = 1.0 - smoothstep(half_len - 0.020 * height_scale, half_len + pad_top, ly_s)
        t_rad = smoothstep(-half_len * 0.75, half_len * 0.85, ly_s)
        rad_lim = r_lo + (r_hi - r_lo) * t_rad
        scale = np.where(rad_s > rad_lim, rad_lim / np.maximum(rad_s, 1e-5), 1.0)
        eff = 1.0 - w_tuck * (1.0 - scale)
        new_lx = lx_s * eff
        new_lz = lz_s * eff
        out[sub] = (
            ctr[None, :]
            + np.outer(new_lx, ex)
            + np.outer(ly_s, ey)
            + np.outer(new_lz, ez)
        )
    return out


def fit_to_target_bounds(src_pos: np.ndarray, fit: dict, target_min: np.ndarray, target_max: np.ndarray, height_scale: float) -> np.ndarray:
    p = src_pos.copy().astype(np.float32)
    p -= p.mean(0)
    rot_deg = fit.get("rotDeg", [0.0, 0.0, 0.0])
    if any(abs(v) > 1e-4 for v in rot_deg):
        p = p @ euler_xyz(rot_deg).T
    if str(fit.get("sourceSide", "L")).upper() == "R":
        p[:, 0] = -p[:, 0]
    p_ext = p.max(0) - p.min(0)
    t_ext = target_max - target_min
    sm = fit.get("scaleMult", [1.05, 1.05, 1.05])
    scale = np.array([
        (float(t_ext[i]) * float(sm[i])) / max(float(p_ext[i]), 1e-4)
        for i in range(3)
    ], dtype=np.float32)
    p *= scale
    t_center = 0.5 * (target_min + target_max)
    p_center = 0.5 * (p.min(0) + p.max(0))
    off = np.asarray(fit.get("offsetM", [0.0, 0.0, 0.0]), dtype=np.float32) * height_scale
    p += (t_center - p_center) + off
    return p


def transfer_skin(dst_pos: np.ndarray, ref_pos: np.ndarray, ref_j: np.ndarray, ref_w: np.ndarray):
    tree = cKDTree(ref_pos)
    _, nn = tree.query(dst_pos, k=1)
    return ref_j[nn].copy(), ref_w[nn].copy()


def rigid_skin(n: int, bone_id: int):
    j = np.zeros((n, 4), dtype=np.uint16)
    w = np.zeros((n, 4), dtype=np.float32)
    j[:, 0] = bone_id
    w[:, 0] = 1.0
    return j, w


def render_fit_proof(pos, norm, faces, part_ranges, replaced_names: set[str], out_path: pathlib.Path):
    n_f = len(faces)
    f_col = np.full((n_f, 3), [0.68, 0.70, 0.74], dtype=np.float32)
    for pr in part_ranges:
        ts, tc = pr["triStart"], pr["triCount"]
        nm = pr["name"]
        if nm in replaced_names:
            f_col[ts : ts + tc] = [0.78, 0.45, 0.22] if "boot" in nm else [0.42, 0.62, 0.85]
        elif "trousers" in nm:
            f_col[ts : ts + tc] = [0.42, 0.40, 0.38]
        elif "jerkin" in nm or "tunic" in nm:
            f_col[ts : ts + tc] = [0.38, 0.52, 0.40]
        elif "body.skin" in nm:
            f_col[ts : ts + tc] = [0.80, 0.68, 0.58]

    def render_cam(yaw_deg, pitch_deg, center, half_h, res=380):
        R = rot_x(pitch_deg) @ rot_y(yaw_deg)
        P = (pos - center) @ R.T
        N = norm @ R.T
        scale = (res * 0.46) / max(half_h, 1e-4)
        v0, v1, v2 = P[faces[:, 0]], P[faces[:, 1]], P[faces[:, 2]]
        fn = np.cross(v1 - v0, v2 - v0)
        keep = fn[:, 2] > 0
        fk = faces[keep]; fc = f_col[keep]; v0, v1, v2 = v0[keep], v1[keep], v2[keep]
        order = np.argsort((v0[:, 2] + v1[:, 2] + v2[:, 2]) / 3.0)
        nv = (N[fk[:, 0]] + N[fk[:, 1]] + N[fk[:, 2]]) / 3.0
        nv /= np.maximum(np.linalg.norm(nv, axis=1, keepdims=True), 1e-6)
        L1 = np.array([0.4, 0.6, 0.68], np.float32); L1 /= np.linalg.norm(L1)
        L2 = np.array([-0.5, 0.2, 0.5], np.float32); L2 /= np.linalg.norm(L2)
        lit = fc * (0.34 + 0.62 * np.clip((nv * L1).sum(1), 0, 1) + 0.20 * np.clip((nv * L2).sum(1), 0, 1))[:, None]
        rgb = np.clip(lit * 255.0, 0, 255).astype(np.uint8)
        sx, sy = P[:, 0] * scale + res * 0.5, -P[:, 1] * scale + res * 0.5
        x0, y0, x1, y1, x2, y2 = sx[fk[:, 0]], sy[fk[:, 0]], sx[fk[:, 1]], sy[fk[:, 1]], sx[fk[:, 2]], sy[fk[:, 2]]
        img = Image.new("RGB", (res, res), (28, 31, 38))
        d = ImageDraw.Draw(img)
        for i in order:
            d.polygon([(float(x0[i]), float(y0[i])), (float(x1[i]), float(y1[i])), (float(x2[i]), float(y2[i]))],
                      fill=(int(rgb[i, 0]), int(rgb[i, 1]), int(rgb[i, 2])))
        return img

    res = 380
    h_m = float(pos[:, 1].max() - pos[:, 1].min())
    mid_y = float(0.5 * (pos[:, 1].max() + pos[:, 1].min()))
    panels = [
        ("Front", 0, -5, np.array([0.0, mid_y, 0.0], np.float32), h_m * 0.54),
        ("3/4", 35, -8, np.array([0.0, mid_y, 0.0], np.float32), h_m * 0.54),
        ("Back", 180, -5, np.array([0.0, mid_y, 0.0], np.float32), h_m * 0.54),
    ]
    sheet = Image.new("RGB", (res * 3, res + 24), (20, 22, 28))
    draw = ImageDraw.Draw(sheet)
    for i, (lbl, yaw, pitch, ctr, hh) in enumerate(panels):
        sheet.paste(render_cam(yaw, pitch, ctr, hh, res), (i * res, 24))
        draw.text((i * res + 8, 5), lbl, fill=(235, 240, 248))
    sheet.save(out_path)


DEFAULT_SLOT_ATTACH_PRESETS: dict[str, dict] = {
    "hat": {
        "bone": "head",
        "joint": "head",
        "boxMinM": [-0.145, 0.075, -0.155],
        "boxMaxM": [0.145, 0.245, 0.155],
        "hairPolicy": "tuck-crown",
    },
    "neck": {
        "bone": "neck_01",
        "joint": "neck",
        "boxMinM": [-0.11, -0.095, -0.095],
        "boxMaxM": [0.11, 0.045, 0.115],
    },
    "pack": {
        "bone": "spine_03",
        "joint": "chest",
        "boxMinM": [-0.16, -0.22, -0.26],
        "boxMaxM": [0.16, 0.14, -0.07],
    },
    "satchel": {
        "bone": "pelvis",
        "joint": "hips",
        "boxMinM": [0.11, -0.18, -0.11],
        "boxMaxM": [0.27, 0.04, 0.11],
    },
    "bandolier": {
        "bone": "spine_03",
        "joint": "chest",
        "boxMinM": [-0.18, -0.22, -0.15],
        "boxMaxM": [0.18, 0.18, 0.16],
    },
    "eyewear": {
        "bone": "head",
        "joint": "head",
        "boxMinM": [-0.078, 0.068, -0.022],
        "boxMaxM": [0.078, 0.114, 0.110],
    },
    "horns": {
        "bone": "head",
        "joint": "head",
        "boxMinM": [-0.22, 0.085, -0.14],
        "boxMaxM": [0.22, 0.34, 0.14],
        "hairPolicy": "keep",
    },
    "wings": {
        "bone": "spine_03",
        "joint": "chest",
        "boxMinM": [-0.68, -0.34, -0.46],
        "boxMaxM": [0.68, 0.44, -0.08],
    },
    "tail": {
        "bone": "pelvis",
        "joint": "hips",
        "boxMinM": [-0.14, -0.52, -0.62],
        "boxMaxM": [0.14, 0.08, -0.07],
    },
}

PUBLIC_BONE_TO_PROXY_BONE: dict[str, str] = {
    "hips": "pelvis",
    "spine": "spine_01",
    "chest": "spine_03",
    "neck": "neck_01",
    "head": "head",
    "upperarm.L": "upperarm_l",
    "upperarm.R": "upperarm_r",
    "forearm.L": "lowerarm_l",
    "forearm.R": "lowerarm_r",
    "hand.L": "hand_l",
    "hand.R": "hand_r",
    "thigh.L": "thigh_l",
    "thigh.R": "thigh_r",
    "shin.L": "calf_l",
    "shin.R": "calf_r",
    "foot.L": "foot_l",
    "foot.R": "foot_r",
}

PUBLIC_BONE_TO_JOINT_KEY: dict[str, str] = {
    "hips": "hips",
    "pelvis": "hips",
    "spine": "spine",
    "spine_01": "spine",
    "chest": "chest",
    "spine_03": "chest",
    "neck": "neck",
    "neck_01": "neck",
    "head": "head",
    "upperarm.L": "l_shoulder",
    "upperarm_l": "l_shoulder",
    "upperarm.R": "r_shoulder",
    "upperarm_r": "r_shoulder",
    "forearm.L": "l_elbow",
    "lowerarm_l": "l_elbow",
    "forearm.R": "r_elbow",
    "lowerarm_r": "r_elbow",
}


def resolve_piece_paths(wardrobe_dirs: pathlib.Path | list[pathlib.Path], slot: str, piece_id: str) -> tuple[pathlib.Path, pathlib.Path, pathlib.Path]:
    dirs = [wardrobe_dirs] if isinstance(wardrobe_dirs, pathlib.Path) else list(wardrobe_dirs)
    for d in reversed(dirs):
        glb_path = d / slot / f"{piece_id}.glb"
        if glb_path.exists():
            return d, glb_path, d / slot / f"{piece_id}.json"
    raise FileNotFoundError(f"Wardrobe piece {slot}/{piece_id}.glb not found in {[str(x) for x in dirs]}")


def load_piece(wardrobe_dir: pathlib.Path | list[pathlib.Path], slot: str, piece_id: str) -> tuple[dict, dict]:
    _, glb_path, meta_path = resolve_piece_paths(wardrobe_dir, slot, piece_id)
    meta = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.exists() else {}
    mesh = orbit_guide.load_glb_full(glb_path)
    return meta, mesh


def resolve_hair_policy(slot: str, meta: dict) -> str:
    pol = (meta.get("attach") or {}).get("hairPolicy") or (meta.get("fit") or {}).get("hairPolicy")
    if pol in ("hide", "keep", "tuck-crown"):
        return str(pol)
    if slot == "helmet":
        return "hide"
    if slot == "hat":
        return "tuck-crown"
    return "keep"


def main():
    p = argparse.ArgumentParser(description="Fit reusable wardrobe pieces onto orbit/vdtm/proxy.glb")
    p.add_argument("--asset-dir", required=True)
    p.add_argument("--wardrobe-dir", required=True)
    p.add_argument("--overlay-dir", action="append", default=[], help="Optional product overlay wardrobe directory (repeatable, later wins)")
    p.add_argument("--wardrobe-json", default="", help="JSON object mapping slot->piece_id (overrides parahuman.json)")
    p.add_argument("--proof", action="store_true", help="Render orbit/vdtm/wardrobe_fit_proof.png")
    args = p.parse_args()

    asset_dir = pathlib.Path(args.asset_dir).resolve()
    wardrobe_dir = pathlib.Path(args.wardrobe_dir).resolve()
    wardrobe_dirs = [wardrobe_dir] + [pathlib.Path(d).resolve() for d in args.overlay_dir if d.strip()]
    vdtm_dir = asset_dir / "orbit/vdtm"
    proxy_glb = vdtm_dir / "proxy.glb"
    parts_json = vdtm_dir / "parametric_parts.json"
    if not proxy_glb.exists() or not parts_json.exists():
        raise FileNotFoundError(f"Missing proxy.glb or parametric_parts.json in {vdtm_dir}")

    # Resolve wardrobe slot map
    if args.wardrobe_json.strip():
        wardrobe_map = json.loads(args.wardrobe_json)
    else:
        ph_path = asset_dir / "parahuman.json"
        ph_doc = json.loads(ph_path.read_text(encoding="utf-8")) if ph_path.exists() else {}
        wardrobe_map = ph_doc.get("wardrobe") or {}
    wardrobe_map = {str(k): str(v).strip() for k, v in wardrobe_map.items() if v and str(v).strip().lower() not in ("none", "procedural")}

    if not wardrobe_map:
        print(json.dumps({"ok": True, "applied": {}, "skipped": True}))
        return

    # Idempotent backup: if proxy.glb has NOT been tagged with wardrobe yet, refresh backup;
    # if it HAS been tagged, start cleanly from the pre-wardrobe backup so re-running never compounds deformations!
    backup_glb = vdtm_dir / "proxy_pre_wardrobe.glb"
    backup_parts = vdtm_dir / "parametric_parts_pre_wardrobe.json"
    cur_doc = json.loads(parts_json.read_text(encoding="utf-8"))
    if cur_doc.get("wardrobe_applied") and backup_glb.exists() and backup_parts.exists():
        src_glb_path, src_parts_path = backup_glb, backup_parts
    else:
        shutil.copy2(proxy_glb, backup_glb)
        shutil.copy2(parts_json, backup_parts)
        src_glb_path, src_parts_path = backup_glb, backup_parts

    src_mesh = read_glb_with_skin(src_glb_path)
    doc = json.loads(src_parts_path.read_text(encoding="utf-8"))

    pos = src_mesh["positions"].copy()
    norm = src_mesh["normals"].copy()
    uv = src_mesh["uvs"].copy()
    col = src_mesh["colors"]
    joints = src_mesh["joints"].copy()
    weights = src_mesh["weights"].copy()
    faces = src_mesh["indices"].copy()
    col_dim = col.shape[1] if col is not None else 0

    parts = doc["part_ranges"]
    by_name = {pr["name"]: pr for pr in parts}
    bone_idx = {n: i for i, n in enumerate(doc["bone_names"])}
    height_m = float(doc.get("height_m", 1.68))
    height_scale = height_m / 1.68

    l_ankle = np.asarray(doc["joints"]["l_ankle"], dtype=np.float32)
    l_knee = np.asarray(doc["joints"]["l_knee"], dtype=np.float32)
    r_ankle = np.asarray(doc["joints"]["r_ankle"], dtype=np.float32)
    r_knee = np.asarray(doc["joints"]["r_knee"], dtype=np.float32)
    l_shoulder = np.asarray(doc["joints"]["l_shoulder"], dtype=np.float32)

    replacements: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, list[float]]] = {}
    dropped_names: set[str] = set()
    applied_summary: dict[str, dict] = {}
    occupied_uv_rects: list[list[float]] = [
        list(pr["uvRect"]) for pr in parts if isinstance(pr.get("uvRect"), list) and len(pr["uvRect"]) == 4
    ]

    def alloc_free_uv_rect(width: float, height: float, pad: float = 0.008) -> list[float]:
        grid = 100
        occ = np.zeros((grid, grid), dtype=bool)
        for r in occupied_uv_rects:
            u0 = max(0, int(np.floor((r[0] - pad) * grid)))
            v0 = max(0, int(np.floor((r[1] - pad) * grid)))
            u1 = min(grid, int(np.ceil((r[2] + pad) * grid)))
            v1 = min(grid, int(np.ceil((r[3] + pad) * grid)))
            occ[v0:v1, u0:u1] = True
        for scale in (1.0, 0.85, 0.7, 0.55):
            gw = max(4, int(np.ceil(width * scale * grid)))
            gh = max(4, int(np.ceil(height * scale * grid)))
            for v in range(1, grid - gh):
                for u in range(1, grid - gw):
                    if not occ[v : v + gh, u : u + gw].any():
                        rect = [u / grid, v / grid, (u + gw) / grid, (v + gh) / grid]
                        occupied_uv_rects.append(rect)
                        return rect
        rect = [0.85, 0.85, 0.99, 0.99]
        occupied_uv_rects.append(rect)
        return rect

    def part_slice(name: str):
        pr = by_name.get(name)
        if not pr:
            return None
        vs, vc = pr["vertStart"], pr["vertCount"]
        return pr, pos[vs : vs + vc], joints[vs : vs + vc], weights[vs : vs + vc]

    # --- BOOTS ---
    boot_skin_cull_y = None
    if "boots" in wardrobe_map:
        pid = wardrobe_map["boots"]
        meta, bm = load_piece(wardrobe_dirs, "boots", pid)
        fit = meta.get("fit", {})
        proc_b = part_slice("garment.boots")
        proc_l = proc_b[1][proc_b[1][:, 0] > 0] if proc_b else None
        foot_yaw = measure_foot_yaw(proc_l)
        # Measure actual left trouser / body.skin leg centerline at cuff height & ankle height
        target_h = float(fit.get("targetHeightM", 0.375)) * height_scale
        tr_slice = part_slice("garment.trousers")
        sk_slice = part_slice("body.skin")
        tr_l = tr_slice[1][tr_slice[1][:, 0] > 0.02] if tr_slice else None
        sk_l = sk_slice[1][sk_slice[1][:, 0] > 0.02] if sk_slice else None
        leg_cuff_xz = (
            measure_leg_ring_center(tr_l, target_h - 0.03 * height_scale, target_h + 0.04 * height_scale)
            if tr_l is not None
            else None
        )
        if leg_cuff_xz is None:
            leg_cuff_xz = measure_leg_ring_center(sk_l, target_h - 0.03 * height_scale, target_h + 0.04 * height_scale)
        leg_ankle_xz = measure_leg_ring_center(sk_l, 0.065 * height_scale, 0.11 * height_scale)
        if leg_ankle_xz is None and tr_l is not None:
            leg_ankle_xz = measure_leg_ring_center(tr_l, 0.08 * height_scale, 0.14 * height_scale)

        src_pos = bm["positions"]
        src_faces = bm["indices"].reshape(-1, 3).astype(np.uint32)
        if str(fit.get("sourceSide", "L")).upper() == "R":
            src_faces = src_faces[:, [0, 2, 1]].copy()
        boot_l_pos, boot_fit_info = fit_left_boot(
            src_pos, fit, height_scale, l_ankle, l_knee, foot_yaw,
            leg_cuff_xz=leg_cuff_xz, leg_ankle_xz=leg_ankle_xz,
        )
        boot_l_faces = src_faces
        boot_l_norm = recompute_normals(boot_l_pos, boot_l_faces)
        boot_r_pos, boot_r_faces = mirror_x(boot_l_pos, boot_l_faces)
        boot_r_norm = recompute_normals(boot_r_pos, boot_r_faces)

        def skin_boot(bpos: np.ndarray, is_left: bool):
            n = len(bpos)
            j = np.zeros((n, 4), dtype=np.uint16)
            w = np.zeros((n, 4), dtype=np.float32)
            b_foot = bone_idx["foot_l" if is_left else "foot_r"]
            b_shin = bone_idx["shin_l" if is_left else "shin_r"]
            t_shin = smoothstep(0.055 * height_scale, 0.135 * height_scale, bpos[:, 1])
            j[:, 0], j[:, 1] = b_foot, b_shin
            w[:, 0], w[:, 1] = 1.0 - t_shin, t_shin
            return j, w

        blj, blw = skin_boot(boot_l_pos, True)
        brj, brw = skin_boot(boot_r_pos, False)

        rect = proc_b[0]["uvRect"] if proc_b else [0.006, 0.3615, 0.2862, 0.6446]
        mid_u = 0.5 * (rect[0] + rect[2])
        bl_uv = map_uv_to_rect(bm["uvs"], [rect[0], rect[1], mid_u - 0.002, rect[3]])
        br_uv = map_uv_to_rect(bm["uvs"], [mid_u + 0.002, rect[1], rect[2], rect[3]])

        bp = np.concatenate([boot_l_pos, boot_r_pos], axis=0)
        bn = np.concatenate([boot_l_norm, boot_r_norm], axis=0)
        bu = np.concatenate([bl_uv, br_uv], axis=0)
        bj = np.concatenate([blj, brj], axis=0)
        bw = np.concatenate([blw, brw], axis=0)
        bf = np.concatenate([boot_l_faces, boot_r_faces + len(boot_l_pos)], axis=0)
        replacements["garment.boots"] = (bp, bn, bu, bj, bw, bf, [0.35, 0.22, 0.14, 1.0])
        dropped_names.add("garment.boots.cap")

        # Tuck trousers cleanly inside the shoe/boot's measured inner wall envelope, and cull occluded foot/shin skin!
        tgt_ankle_arr = np.asarray(boot_fit_info["targetAnkleXZ"], dtype=np.float32)
        tgt_cuff_arr = np.asarray(boot_fit_info["targetCuffXZ"], dtype=np.float32)
        fw_mode = boot_fit_info.get("footwearMode", "boot")
        for tname in ("garment.trousers", "garment.trousers.cap"):
            if tname in by_name:
                tp = by_name[tname]
                vs, vc = tp["vertStart"], tp["vertCount"]
                pos[vs : vs + vc] = tuck_inside_boots(
                    pos[vs : vs + vc], fit, height_scale, tgt_ankle_arr, tgt_cuff_arr,
                    boot_l_pos=boot_l_pos, footwear_mode=fw_mode,
                )
        # Cull occluded foot/lower-shin body.skin tris: when trousers cover the leg above the shoe/boot,
        # extend skin cull slightly past the rim so tapered trouser hems never expose a bare shin sliver.
        has_trousers = "garment.trousers" in by_name
        if fw_mode == "low-shoe":
            boot_skin_cull_y = (target_h + 0.030 * height_scale) if has_trousers else min(target_h * 0.78, target_h - 0.018 * height_scale)
        else:
            boot_skin_cull_y = (target_h + 0.035 * height_scale) if has_trousers else (target_h - 0.025 * height_scale)

        applied_summary["boots"] = {"id": pid, "tris": int(len(bf)), "verts": int(len(bp)), **boot_fit_info}

    # --- PAULDRONS ---
    if "pauldrons" in wardrobe_map:
        pid = wardrobe_map["pauldrons"]
        meta, pm = load_piece(wardrobe_dirs, "pauldrons", pid)
        fit = meta.get("fit", {})
        proc_pl = part_slice("armor.pauldron.L")
        proc_pr = part_slice("armor.pauldron.R")
        if proc_pl:
            tmin, tmax = proc_pl[1].min(0), proc_pl[1].max(0)
        else:
            # Fallback box centered over l_shoulder if preset had outfit.armor == none
            tmin = l_shoulder + np.array([-0.095, -0.040, -0.095], np.float32) * height_scale
            tmax = l_shoulder + np.array([+0.105, +0.085, +0.095], np.float32) * height_scale

        src_p_pos = pm["positions"]
        src_p_faces = pm["indices"].reshape(-1, 3).astype(np.uint32)
        if str(fit.get("sourceSide", "L")).upper() == "R":
            src_p_faces = src_p_faces[:, [0, 2, 1]].copy()
        pl_pos = fit_to_target_bounds(src_p_pos, fit, tmin, tmax, height_scale)
        pl_faces = src_p_faces
        pl_norm = recompute_normals(pl_pos, pl_faces)
        pr_pos, pr_faces = mirror_x(pl_pos, pl_faces)
        pr_norm = recompute_normals(pr_pos, pr_faces)

        if proc_pl:
            pl_j, pl_w = transfer_skin(pl_pos, proc_pl[1], proc_pl[2], proc_pl[3])
        else:
            pl_j, pl_w = rigid_skin(len(pl_pos), bone_idx["upperarm_l"])
        if proc_pr:
            pr_j, pr_w = transfer_skin(pr_pos, proc_pr[1], proc_pr[2], proc_pr[3])
        else:
            pr_j, pr_w = rigid_skin(len(pr_pos), bone_idx["upperarm_r"])

        do_mirror = bool(meta.get("mirror", True))
        single_side = str(fit.get("side", "L")).upper()
        emit_l = do_mirror or single_side == "L"
        emit_r = do_mirror or single_side == "R"
        p_tris = 0
        p_verts = 0
        if emit_l:
            pl_rect = proc_pl[0]["uvRect"] if proc_pl else alloc_free_uv_rect(0.12, 0.12)
            pl_uv = map_uv_to_rect(pm["uvs"], pl_rect)
            replacements["armor.pauldron.L"] = (pl_pos, pl_norm, pl_uv, pl_j, pl_w, pl_faces, [0.42, 0.44, 0.48, 1.0])
            p_tris += int(len(pl_faces))
            p_verts += int(len(pl_pos))
        if emit_r:
            pr_rect = proc_pr[0]["uvRect"] if proc_pr else alloc_free_uv_rect(0.12, 0.12)
            pr_uv = map_uv_to_rect(pm["uvs"], pr_rect)
            replacements["armor.pauldron.R"] = (pr_pos, pr_norm, pr_uv, pr_j, pr_w, pr_faces, [0.42, 0.44, 0.48, 1.0])
            p_tris += int(len(pr_faces))
            p_verts += int(len(pr_pos))
        applied_summary["pauldrons"] = {"id": pid, "tris": p_tris, "verts": p_verts, "mirror": do_mirror, "side": "both" if do_mirror else single_side}

    # --- BRACERS ---
    if "bracers" in wardrobe_map:
        pid = wardrobe_map["bracers"]
        meta, bm = load_piece(wardrobe_dirs, "bracers", pid)
        fit = meta.get("fit", {})
        proc_bl = part_slice("armor.bracer.L")
        proc_br = part_slice("armor.bracer.R")
        l_elbow = np.asarray(doc["joints"]["l_elbow"], dtype=np.float32)
        l_wrist = np.asarray(doc["joints"]["l_wrist"], dtype=np.float32)
        sk_slice = part_slice("body.skin")
        sk_pts = sk_slice[1] if sk_slice else None

        src_b_pos = bm["positions"]
        src_b_faces = bm["indices"].reshape(-1, 3).astype(np.uint32)
        if str(fit.get("sourceSide", "L")).upper() == "R":
            src_b_faces = src_b_faces[:, [0, 2, 1]].copy()
        bl_pos, bracer_info = fit_left_bracer(src_b_pos, fit, height_scale, l_elbow, l_wrist, skin_pts=sk_pts)
        bl_faces = src_b_faces
        bl_norm = recompute_normals(bl_pos, bl_faces)
        br_pos, br_faces = mirror_x(bl_pos, bl_faces)
        br_norm = recompute_normals(br_pos, br_faces)

        if proc_bl:
            bl_j, bl_w = transfer_skin(bl_pos, proc_bl[1], proc_bl[2], proc_bl[3])
        else:
            bl_j, bl_w = rigid_skin(len(bl_pos), bone_idx["forearm_l"])
        if proc_br:
            br_j, br_w = transfer_skin(br_pos, proc_br[1], proc_br[2], proc_br[3])
        else:
            br_j, br_w = rigid_skin(len(br_pos), bone_idx["forearm_r"])

        bl_rect = proc_bl[0]["uvRect"] if proc_bl else alloc_free_uv_rect(0.12, 0.12)
        br_rect = proc_br[0]["uvRect"] if proc_br else alloc_free_uv_rect(0.12, 0.12)
        bl_uv = map_uv_to_rect(bm["uvs"], bl_rect)
        br_uv = map_uv_to_rect(bm["uvs"], br_rect)
        replacements["armor.bracer.L"] = (bl_pos, bl_norm, bl_uv, bl_j, bl_w, bl_faces, [0.42, 0.36, 0.30, 1.0])
        replacements["armor.bracer.R"] = (br_pos, br_norm, br_uv, br_j, br_w, br_faces, [0.42, 0.36, 0.30, 1.0])
        # Tuck any long sleeves cleanly inside the bracer cuff so draped cuffs never clip through
        for gname in (
            "garment.shirt", "garment.shirt.cap",
            "garment.tunic", "garment.tunic.cap",
            "garment.robe", "garment.robe.cap",
            "garment.jerkin", "garment.jerkin.cap",
        ):
            if gname in by_name:
                gp = by_name[gname]
                vs, vc = gp["vertStart"], gp["vertCount"]
                pos[vs : vs + vc] = tuck_inside_bracers(pos[vs : vs + vc], bracer_info, height_scale)
        applied_summary["bracers"] = {"id": pid, "tris": int(len(bl_faces) + len(br_faces)), "verts": int(len(bl_pos) + len(br_pos)), **bracer_info}

    # --- BELT ---
    if "belt" in wardrobe_map:
        pid = wardrobe_map["belt"]
        meta, bm = load_piece(wardrobe_dirs, "belt", pid)
        fit = meta.get("fit", {})
        proc_belt = part_slice("garment.belt")
        if proc_belt:
            tmin = proc_belt[1].min(0).copy()
            tmax = proc_belt[1].max(0).copy()
            # Measure actual worn top/bottom cloth ring at belt Y so simple belts hug the waist snugly
            # without floating on slimmer bodies or clipping on broader bodies.
            # Filter out long-sleeve/arm vertices at waist Y using the procedural belt's horizontal envelope.
            trunk_max_x = max(abs(float(tmin[0])), abs(float(tmax[0]))) + 0.045 * height_scale
            cloth_waist_pts = []
            for cname in ("armor.cuirass", "garment.tunic", "garment.jerkin", "garment.shirt", "garment.robe", "garment.trousers", "body.skin"):
                cs = part_slice(cname)
                if cs is None:
                    continue
                pts = cs[1]
                band = (
                    (pts[:, 1] >= tmin[1] - 0.015)
                    & (pts[:, 1] <= tmax[1] + 0.015)
                    & (np.abs(pts[:, 0]) <= trunk_max_x)
                )
                if band.sum() >= 12:
                    cloth_waist_pts.append(pts[band])
                    if cname != "body.skin":
                        break
            if cloth_waist_pts:
                cw = np.concatenate(cloth_waist_pts, axis=0)
                cmin = np.percentile(cw, 2, axis=0)
                cmax = np.percentile(cw, 98, axis=0)
                # Keep belt Y from proc_belt, tighten X/Z around actual cloth + 4mm snug margin
                margin = 0.004 * height_scale
                tmin[0] = float(cmin[0] - margin)
                tmax[0] = float(cmax[0] + margin)
                tmin[2] = float(cmin[2] - margin)
                tmax[2] = float(cmax[2] + margin)
            b_pos = fit_to_target_bounds(bm["positions"], fit, tmin, tmax, height_scale)
            b_faces = bm["indices"].reshape(-1, 3).astype(np.uint32)
            b_norm = recompute_normals(b_pos, b_faces)
            b_j, b_w = transfer_skin(b_pos, proc_belt[1], proc_belt[2], proc_belt[3])
            b_uv = map_uv_to_rect(bm["uvs"], proc_belt[0]["uvRect"])
            replacements["garment.belt"] = (b_pos, b_norm, b_uv, b_j, b_w, b_faces, [0.45, 0.32, 0.20, 1.0])
            applied_summary["belt"] = {"id": pid, "tris": int(len(b_faces)), "verts": int(len(b_pos))}

    def measure_skull_bounds(head_j: np.ndarray) -> dict:
        skin_slice = part_slice("body.skin")
        skin_pts = skin_slice[1] if skin_slice is not None else pos
        hs_pts = skin_pts[
            (skin_pts[:, 1] >= head_j[1] - 0.14 * height_scale)
            & (skin_pts[:, 1] <= head_j[1] + 0.30 * height_scale)
            & (np.abs(skin_pts[:, 0] - head_j[0]) <= 0.18 * height_scale)
        ]
        crown_y = float(hs_pts[:, 1].max()) if len(hs_pts) else float(head_j[1] + 0.185 * height_scale)
        iris_l, iris_r = part_slice("iris.L"), part_slice("iris.R")
        if iris_l is not None and iris_r is not None:
            el_c, er_c = iris_l[1].mean(axis=0), iris_r[1].mean(axis=0)
            eye_y = float(0.5 * (el_c[1] + er_c[1]))
            eye_z = float(0.5 * (el_c[2] + er_c[2]))
        else:
            eye_y = float(crown_y - 0.104 * height_scale)
            eye_z = float(head_j[2] + 0.085 * height_scale)
        chin = hs_pts[(np.abs(hs_pts[:, 0] - head_j[0]) < 0.025) & (hs_pts[:, 1] < eye_y - 0.055) & (hs_pts[:, 2] > eye_z - 0.035)]
        jaw_y = float(chin[:, 1].min()) if len(chin) else float(eye_y - 0.115 * height_scale)
        head_h = max(0.15, min(0.30, crown_y - jaw_y))
        cran = hs_pts[hs_pts[:, 1] >= eye_y - 0.015 * height_scale]
        brow = hs_pts[hs_pts[:, 1] >= eye_y + 0.015 * height_scale]
        skull_scale = head_h / 0.226
        if len(cran) >= 12:
            skull_cx = float(np.median(cran[:, 0]))
            skull_hx = float(np.clip(np.percentile(np.abs(cran[:, 0] - skull_cx), 98), 0.055, 0.130))
            skull_bz = float(np.percentile(cran[:, 2], 1))
        else:
            skull_cx, skull_hx, skull_bz = float(head_j[0]), float(0.084 * skull_scale), float(head_j[2] - 0.091 * skull_scale)
        skull_fz = float(np.percentile(brow[:, 2], 99)) if len(brow) >= 8 else float(head_j[2] + 0.102 * skull_scale)
        skull_hz = max(0.070, 0.5 * (skull_fz - skull_bz))
        skull_cz = 0.5 * (skull_bz + skull_fz)
        return {
            "crownY": crown_y, "jawY": jaw_y, "eyeY": eye_y, "eyeZ": eye_z, "headH": head_h, "skullScale": skull_scale,
            "skullCx": skull_cx, "skullHalfX": skull_hx, "skullBackZ": skull_bz, "skullFrontZ": skull_fz,
            "skullHalfZ": skull_hz, "skullCz": skull_cz, "skullOrigin": np.array([skull_cx, crown_y - 0.855 * head_h, skull_cz], np.float32),
        }

    # --- HELMET ---
    if "helmet" in wardrobe_map:
        pid = wardrobe_map["helmet"]
        meta, hm = load_piece(wardrobe_dirs, "helmet", pid)
        fit = meta.get("fit", {})
        # Fit around measured body.skin skull bounds so helmets never float on varying proportions/headSize
        head_j = np.asarray(doc["joints"].get("head", [0.0, height_m * 0.89, 0.0]), dtype=np.float32)
        sk = measure_skull_bounds(head_j)
        tmin = np.array([sk["skullCx"] - sk["skullHalfX"] * 1.25, sk["jawY"] - 0.030 * sk["headH"], sk["skullBackZ"] - 0.26 * sk["skullHalfZ"]], np.float32)
        tmax = np.array([sk["skullCx"] + sk["skullHalfX"] * 1.25, sk["crownY"] - 0.015 * sk["headH"], sk["skullFrontZ"] + 0.14 * sk["skullHalfZ"]], np.float32)
        h_pos = fit_to_target_bounds(hm["positions"], fit, tmin, tmax, sk["skullScale"])
        h_faces = hm["indices"].reshape(-1, 3).astype(np.uint32)
        h_norm = recompute_normals(h_pos, h_faces)
        h_j, h_w = rigid_skin(len(h_pos), bone_idx["head"])
        wig_part = part_slice("wig")
        h_rect = wig_part[0]["uvRect"] if wig_part else alloc_free_uv_rect(0.14, 0.14)
        h_uv = map_uv_to_rect(hm["uvs"], h_rect)
        replacements["armor.helmet"] = (h_pos, h_norm, h_uv, h_j, h_w, h_faces, [0.46, 0.48, 0.52, 1.0])
        if resolve_hair_policy("helmet", meta) == "hide":
            dropped_names.update({"wig", "hair", "hair.main"})
            for pr in parts:
                pn = pr["name"]
                if pn.startswith("hair.") and pn != "hair.eyebrows":
                    dropped_names.add(pn)
        applied_summary["helmet"] = {"id": pid, "tris": int(len(h_faces)), "verts": int(len(h_pos)), "hairPolicy": resolve_hair_policy("helmet", meta)}

    # --- EYEWEAR (face-landmark anchored: eye midpoint Y, nose-bridge Z, bony temple width X, ear-back Z) ---
    if "eyewear" in wardrobe_map:
        pid = wardrobe_map["eyewear"]
        meta, em = load_piece(wardrobe_dirs, "eyewear", pid)
        fit = meta.get("fit", {})
        head_j = np.asarray(doc["joints"].get("head", [0.0, height_m * 0.89, 0.0]), dtype=np.float32)
        sk = measure_skull_bounds(head_j)
        s_sc = sk["skullScale"]
        iris_l, iris_r = part_slice("iris.L"), part_slice("iris.R")
        if iris_l is not None and iris_r is not None:
            eye_mid = 0.5 * (iris_l[1].mean(axis=0) + iris_r[1].mean(axis=0))
        else:
            eye_mid = np.array([sk["skullCx"], sk["eyeY"], sk["eyeZ"]], dtype=np.float32)

        sk_slice = part_slice("body.skin")
        skin_pts = sk_slice[1] if sk_slice else np.zeros((0, 3), dtype=np.float32)
        band_y = 0.018 * s_sc
        bridge_band_y = 0.006 * s_sc
        nose_bridge_z = float(eye_mid[2] + 0.018 * s_sc)
        temple_hx = float(np.clip(sk["skullHalfX"] * 0.90, 0.062, 0.092))
        if len(skin_pts):
            m_y = np.abs(skin_pts[:, 1] - eye_mid[1]) <= band_y
            ax = np.abs(skin_pts[:, 0] - eye_mid[0])
            # Strictly measure the upper nose bridge (nasion) right at eye level, NOT the lower nose tip!
            m_bridge = (np.abs(skin_pts[:, 1] - eye_mid[1]) <= bridge_band_y) & (ax < 0.011 * s_sc) & (skin_pts[:, 2] > head_j[2])
            if np.any(m_bridge):
                cand_z = float(skin_pts[m_bridge, 2].max())
                if cand_z > eye_mid[2] + 0.002 * s_sc:
                    nose_bridge_z = cand_z
            m_temple = m_y & (skin_pts[:, 2] >= head_j[2] + 0.015 * s_sc) & (skin_pts[:, 2] <= eye_mid[2] - 0.010 * s_sc) & (ax < 0.14 * s_sc)
            if int(m_temple.sum()) >= 16:
                temple_hx = float(np.clip(np.percentile(ax[m_temple], 98), 0.060, 0.098))
        ear_back_z = float(sk["skullCz"] - 0.038 * s_sc)
        front_bridge_z = float(nose_bridge_z + 0.005 * s_sc)

        ep = em["positions"].copy().astype(np.float32)
        e_faces = em["indices"].reshape(-1, 3).astype(np.uint32)
        rot_deg = fit.get("rotDeg", [0.0, 0.0, 0.0])
        if any(abs(v) > 1e-4 for v in rot_deg):
            ep = ep @ euler_xyz(rot_deg).T
        if str(fit.get("sourceSide", "L")).upper() == "R":
            ep[:, 0] = -ep[:, 0]
            e_faces = e_faces[:, [0, 2, 1]].copy()

        pmin, pmax = ep.min(0), ep.max(0)
        pext = pmax - pmin
        pctr = 0.5 * (pmin + pmax)
        z_front_cut = float(pmax[2] - max(float(pext[2]) * 0.25, 1e-4))
        fm = ep[:, 2] >= z_front_cut
        front_rim_mid_y = float(0.5 * (ep[fm, 1].min() + ep[fm, 1].max())) if np.any(fm) else float(pctr[1])

        sm = fit.get("scaleMult", [1.0, 1.0, 1.0])
        sm0, sm1, sm2 = float(sm[0]), float(sm[1]), float(sm[2])
        target_w = 2.0 * temple_hx * 1.04
        target_d = max(0.085 * s_sc, front_bridge_z - ear_back_z)
        sx = (target_w * sm0) / max(float(pext[0]), 1e-4)
        sy = sx * (sm1 / max(sm0, 1e-4))
        sz = (target_d * sm2) / max(float(pext[2]), 1e-4)
        off = np.asarray(fit.get("offsetM", [0.0, 0.0, 0.0]), dtype=np.float32) * s_sc

        e_pos = np.empty_like(ep)
        e_pos[:, 0] = eye_mid[0] + (ep[:, 0] - pctr[0]) * sx + off[0]
        e_pos[:, 1] = eye_mid[1] + (ep[:, 1] - front_rim_mid_y) * sy + off[1]
        e_pos[:, 2] = front_bridge_z + (ep[:, 2] - pmax[2]) * sz + off[2]
        e_norm = recompute_normals(e_pos, e_faces)
        e_j, e_w = rigid_skin(len(e_pos), bone_idx["head"])
        e_rect = alloc_free_uv_rect(0.10, 0.10)
        e_uv = map_uv_to_rect(em["uvs"], e_rect)
        replacements["wardrobe.eyewear"] = (e_pos, e_norm, e_uv, e_j, e_w, e_faces, [0.68, 0.56, 0.32, 1.0])
        applied_summary["eyewear"] = {
            "id": pid,
            "bone": "head",
            "tris": int(len(e_faces)),
            "verts": int(len(e_pos)),
            "templeHalfXMm": round(temple_hx * 1000.0, 1),
            "depthMm": round(target_d * 1000.0, 1),
        }

    # --- GENERIC BONE-BOX SLOTS (hat, neck, pack, satchel, bandolier, or any custom product slot) ---
    handled_slots = {"boots", "pauldrons", "bracers", "belt", "helmet", "hair", "beard", "eyewear"}
    for slot_name, pid in sorted(wardrobe_map.items()):
        if slot_name in handled_slots:
            continue
        meta, gm = load_piece(wardrobe_dirs, slot_name, pid)
        fit = meta.get("fit", {})
        attach = meta.get("attach") or {}
        preset = DEFAULT_SLOT_ATTACH_PRESETS.get(slot_name, {})
        raw_bone = str(attach.get("bone") or preset.get("bone") or "spine_03")
        proxy_bone = PUBLIC_BONE_TO_PROXY_BONE.get(raw_bone, raw_bone)
        if proxy_bone not in bone_idx:
            proxy_bone = "spine_03" if "spine_03" in bone_idx else doc["bone_names"][0]
        joint_key = PUBLIC_BONE_TO_JOINT_KEY.get(raw_bone) or preset.get("joint") or "chest"
        anchor = np.asarray(doc["joints"].get(joint_key, [0.0, height_m * 0.72, 0.0]), dtype=np.float32)
        bmin = np.asarray(attach.get("boxMinM") or preset.get("boxMinM") or [-0.14, -0.14, -0.14], dtype=np.float32)
        bmax = np.asarray(attach.get("boxMaxM") or preset.get("boxMaxM") or [0.14, 0.14, 0.14], dtype=np.float32)
        if joint_key == "head":
            sk = measure_skull_bounds(anchor)
            tmin = sk["skullOrigin"] + bmin * sk["skullScale"]
            tmax = sk["skullOrigin"] + bmax * sk["skullScale"]
            g_pos = fit_to_target_bounds(gm["positions"], fit, tmin, tmax, sk["skullScale"])
        else:
            tmin = anchor + bmin * height_scale
            tmax = anchor + bmax * height_scale
            g_pos = fit_to_target_bounds(gm["positions"], fit, tmin, tmax, height_scale)
        g_faces = gm["indices"].reshape(-1, 3).astype(np.uint32)
        g_norm = recompute_normals(g_pos, g_faces)
        g_j, g_w = rigid_skin(len(g_pos), bone_idx[proxy_bone])
        g_rect = alloc_free_uv_rect(0.14, 0.14)
        g_uv = map_uv_to_rect(gm["uvs"], g_rect)
        part_name = f"wardrobe.{slot_name}"
        replacements[part_name] = (g_pos, g_norm, g_uv, g_j, g_w, g_faces, [0.52, 0.46, 0.40, 1.0])
        for proc_drop in attach.get("hideProcedural") or []:
            dropped_names.add(str(proc_drop))
        if resolve_hair_policy(slot_name, meta) == "hide":
            dropped_names.update({"wig", "hair", "hair.main"})
        applied_summary[slot_name] = {
            "id": pid,
            "bone": proxy_bone,
            "tris": int(len(g_faces)),
            "verts": int(len(g_pos)),
            "hairPolicy": resolve_hair_policy(slot_name, meta),
        }

    # Rebuild unified mesh buffers
    new_pos, new_norm, new_uv, new_col, new_j, new_w, new_faces = [], [], [], [], [], [], []
    new_part_ranges, new_tri_part_ids, new_tri_garment_ids = [], [], []
    v_cursor = 0
    t_cursor = 0

    def const_color(n, rgba):
        if col_dim == 4:
            return np.tile(np.array(rgba, dtype=np.float32), (n, 1))
        return np.tile(np.array(rgba[:3], dtype=np.float32), (n, 1))

    def push_part(pr_meta: dict, pp, pn, pu, pc, pj, pw, pf, part_id: int):
        nonlocal v_cursor, t_cursor
        nv, nt = len(pp), len(pf)
        new_pos.append(pp.astype(np.float32))
        new_norm.append(pn.astype(np.float32))
        new_uv.append(pu.astype(np.float32))
        if col is not None:
            new_col.append(pc.astype(np.float32))
        new_j.append(pj.astype(np.uint16))
        new_w.append(pw.astype(np.float32))
        new_faces.append(pf.astype(np.uint32) + v_cursor)
        meta = dict(pr_meta)
        meta["vertStart"] = v_cursor
        meta["vertCount"] = nv
        meta["triStart"] = t_cursor
        meta["triCount"] = nt
        new_part_ranges.append(meta)
        new_tri_part_ids.extend([part_id] * nt)
        new_tri_garment_ids.extend([int(meta.get("garmentId", 0))] * nt)
        v_cursor += nv
        t_cursor += nt

    consumed_replacements: set[str] = set()
    part_idx = 0
    for pr in parts:
        nm = pr["name"]
        if nm in dropped_names:
            continue
        if nm in replacements:
            pp, pn, pu, pj, pw, pf, rgba = replacements[nm]
            pc = const_color(len(pp), rgba) if col is not None else None
            push_part(pr, pp, pn, pu, pc, pj, pw, pf, part_idx)
            consumed_replacements.add(nm)
            part_idx += 1
        else:
            vs, vc = pr["vertStart"], pr["vertCount"]
            ts, tc = pr["triStart"], pr["triCount"]
            pf_local = faces[ts : ts + tc] - vs
            if nm == "body.skin" and boot_skin_cull_y is not None:
                pf_local, culled_n = cull_part_faces_below_y(pos[vs : vs + vc], pf_local, boot_skin_cull_y)
                if "boots" in applied_summary:
                    applied_summary["boots"]["culledSkinTris"] = culled_n
            push_part(
                pr,
                pos[vs : vs + vc],
                norm[vs : vs + vc],
                uv[vs : vs + vc],
                col[vs : vs + vc] if col is not None else None,
                joints[vs : vs + vc],
                weights[vs : vs + vc],
                pf_local,
                part_idx,
            )
            part_idx += 1

    # Append any newly introduced parts not previously present in proxy (e.g. armor.pauldron.L/R when outfit.armor was none, or armor.helmet)
    extra_garment_ids = {"garment.boots": 9, "armor.pauldron.L": 12, "armor.pauldron.R": 12, "armor.bracer.L": 12, "armor.bracer.R": 12, "armor.helmet": 12}
    extra_garment_names = {"garment.boots": "boots", "armor.pauldron.L": "armor", "armor.pauldron.R": "armor", "armor.bracer.L": "armor", "armor.bracer.R": "armor", "armor.helmet": "armor"}
    for nm, (pp, pn, pu, pj, pw, pf, rgba) in replacements.items():
        if nm in consumed_replacements:
            continue
        pc = const_color(len(pp), rgba) if col is not None else None
        pr_meta = {
            "name": nm,
            "garmentId": extra_garment_ids.get(nm, 12),
            "garmentName": extra_garment_names.get(nm, "armor"),
            "uvRect": [float(pu[:, 0].min()), float(pu[:, 1].min()), float(pu[:, 0].max()), float(pu[:, 1].max())],
            "uvSource": [0.0, 0.0, 1.0, 1.0],
        }
        push_part(pr_meta, pp, pn, pu, pc, pj, pw, pf, part_idx)
        part_idx += 1

    all_pos = np.concatenate(new_pos, axis=0)
    all_norm = np.concatenate(new_norm, axis=0)
    all_uv = np.concatenate(new_uv, axis=0)
    all_col = np.concatenate(new_col, axis=0) if col is not None else None
    all_j = np.concatenate(new_j, axis=0)
    all_w = np.concatenate(new_w, axis=0)
    all_faces = np.concatenate(new_faces, axis=0)

    write_proxy_glb(src_mesh["doc"], src_mesh["bin"], all_pos, all_norm, all_uv, all_col, all_j, all_w, all_faces, proxy_glb)

    new_doc = dict(doc)
    new_doc["part_ranges"] = new_part_ranges
    new_doc["tri_part_ids"] = new_tri_part_ids
    new_doc["tri_garment_ids"] = new_tri_garment_ids
    new_doc["vertex_bone_ids_b64"] = base64.b64encode(all_j.astype(np.uint8).tobytes()).decode("ascii")
    new_doc["vertex_bone_weights_b64"] = base64.b64encode(all_w.astype(np.float32).tobytes()).decode("ascii")
    new_doc["wardrobe_applied"] = wardrobe_map
    if "stats" in new_doc:
        new_doc["stats"]["vertices"] = int(len(all_pos))
        new_doc["stats"]["triangles"] = int(len(all_faces))
    parts_json.write_text(json.dumps(new_doc), encoding="utf-8")

    proof_out = ""
    if args.proof:
        proof_path = vdtm_dir / "wardrobe_fit_proof.png"
        render_fit_proof(all_pos, all_norm, all_faces, new_part_ranges, set(replacements.keys()), proof_path)
        proof_out = str(proof_path)

    print(json.dumps({
        "ok": True,
        "applied": applied_summary,
        "wardrobe": wardrobe_map,
        "verts": int(len(all_pos)),
        "tris": int(len(all_faces)),
        "glbBytes": int(proxy_glb.stat().st_size),
        "proofOut": proof_out,
    }))


if __name__ == "__main__":
    main()
