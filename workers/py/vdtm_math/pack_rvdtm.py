"""Stateless `.rvdtm` v1 binary container packer (numpy + scipy + PIL).

Packs:
  - `orbit/vdtm/proxy.glb` + `orbit/vdtm/parametric_parts.json` (14-bone skeleton, weights, part IDs, sockets)
  - `orbit/guide/guide.json` + 16-bit rest depth maps (`depth16/d_*.png`)
  - `orbit/bank/manifest.json` + calibrated cutout RGBA orbit views
into a self-contained binary `orbit/vdtm/vdtm.rvdtm` matching `crates/rvdtm/src/format.rs`
with embedded procedural `idle` and `walk` Dual-Quaternion clips (plus optional cloth chains).
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import math
import struct
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image
from scipy.ndimage import binary_erosion, distance_transform_edt

from orbit_guide import load_glb_full
from standard_clips import default_clips_path, retarget_standard_clips

MAGIC = b"RVDTM\x00\x01\x00"
DEFAULT_BONES = (
    "pelvis",
    "spine1",
    "spine2",
    "head",
    "upperarm_r",
    "forearm_r",
    "upperarm_l",
    "forearm_l",
    "thigh_r",
    "shin_r",
    "foot_r",
    "thigh_l",
    "shin_l",
    "foot_l",
)
DEFAULT_PARENTS = (-1, 0, 1, 2, 2, 4, 2, 6, 0, 8, 9, 0, 11, 12)


def _rot_x(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    return np.array([[1.0, 0.0, 0.0], [0.0, c, -s], [0.0, s, c]], dtype=np.float64)


def _rot_y(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, 0.0, s], [0.0, 1.0, 0.0], [-s, 0.0, c]], dtype=np.float64)


def _rot_z(a: float) -> np.ndarray:
    c, s = math.cos(a), math.sin(a)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)


def _mat_to_quat(R: np.ndarray) -> np.ndarray:
    tr = float(R[0, 0] + R[1, 1] + R[2, 2])
    if tr > 0.0:
        s = math.sqrt(tr + 1.0) * 2.0
        q = np.array([0.25 * s, (R[2, 1] - R[1, 2]) / s, (R[0, 2] - R[2, 0]) / s, (R[1, 0] - R[0, 1]) / s])
    elif R[0, 0] > R[1, 1] and R[0, 0] > R[2, 2]:
        s = math.sqrt(max(1.0 + R[0, 0] - R[1, 1] - R[2, 2], 1e-12)) * 2.0
        q = np.array([(R[2, 1] - R[1, 2]) / s, 0.25 * s, (R[0, 1] + R[1, 0]) / s, (R[0, 2] + R[2, 0]) / s])
    elif R[1, 1] > R[2, 2]:
        s = math.sqrt(max(1.0 + R[1, 1] - R[0, 0] - R[2, 2], 1e-12)) * 2.0
        q = np.array([(R[0, 2] - R[2, 0]) / s, (R[0, 1] + R[1, 0]) / s, 0.25 * s, (R[1, 2] + R[2, 1]) / s])
    else:
        s = math.sqrt(max(1.0 + R[2, 2] - R[0, 0] - R[1, 1], 1e-12)) * 2.0
        q = np.array([(R[1, 0] - R[0, 1]) / s, (R[0, 2] + R[2, 0]) / s, (R[1, 2] + R[2, 1]) / s, 0.25 * s])
    return q / max(float(np.linalg.norm(q)), 1e-12)


def _rt_to_dual_quat(R: np.ndarray, t: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Convert rigid transform `p' = R @ p + t` to unit dual quaternion (qr=[w,x,y,z], qd=[dw,dx,dy,dz])."""
    qr = _mat_to_quat(R)
    tx, ty, tz = float(t[0]), float(t[1]), float(t[2])
    w, x, y, z = float(qr[0]), float(qr[1]), float(qr[2]), float(qr[3])
    # qd = 0.5 * (0, tx, ty, tz) * qr
    qd = 0.5 * np.array([
        -(tx * x + ty * y + tz * z),
        tx * w + ty * z - tz * y,
        ty * w + tz * x - tx * z,
        tz * w + tx * y - ty * x,
    ], dtype=np.float64)
    return qr, qd


def _eval_fk_frame(
    parents: tuple[int, ...],
    rest_pivots: np.ndarray,
    local_rots: list[np.ndarray],
    root_offset: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    """Forward kinematics returning world (R_i, t_i) such that p_live = R_i @ p_rest + t_i."""
    n = len(parents)
    R_w = np.zeros((n, 3, 3), dtype=np.float64)
    t_w = np.zeros((n, 3), dtype=np.float64)
    for bi in range(n):
        par = parents[bi]
        p_rest = rest_pivots[bi]
        if par < 0:
            R_w[bi] = local_rots[bi]
            t_w[bi] = (p_rest + root_offset) - R_w[bi] @ p_rest
        else:
            p_live = R_w[par] @ p_rest + t_w[par]
            R_w[bi] = R_w[par] @ local_rots[bi]
            t_w[bi] = p_live - R_w[bi] @ p_rest
    return R_w, t_w


def _pack_clip_frames(R_frames: np.ndarray, t_frames: np.ndarray, parents: tuple[int, ...]) -> bytes:
    """Pack `(nf, nb, 3, 3)` and `(nf, nb, 3)` into hemisphere-aligned `f32` dual-quat frame bytes."""
    nf, nb = R_frames.shape[0], R_frames.shape[1]
    buf = bytearray()
    for fi in range(nf):
        qrs: list[np.ndarray] = []
        qds: list[np.ndarray] = []
        for bi in range(nb):
            qr, qd = _rt_to_dual_quat(R_frames[fi, bi], t_frames[fi, bi])
            par = parents[bi]
            if par >= 0 and float(np.dot(qrs[par], qr)) < 0.0:
                qr = -qr
                qd = -qd
            qrs.append(qr)
            qds.append(qd)
        for bi in range(nb):
            buf.extend(struct.pack("<8f", *qrs[bi].astype(np.float32), *qds[bi].astype(np.float32)))
    return bytes(buf)


def build_procedural_clips(
    rest_pivots: np.ndarray,
    parents: tuple[int, ...] = DEFAULT_PARENTS,
) -> list[dict[str, Any]]:
    """Build smooth procedural `idle` and `walk` 14-bone skeletal clips matching canonical bone order."""
    nb = len(parents)
    eye = np.eye(3, dtype=np.float64)
    clips: list[dict[str, Any]] = []

    # 1. Idle (gentle breathing & subtle weight shift)
    nf_idle = 16
    R_idle = np.zeros((nf_idle, nb, 3, 3), dtype=np.float64)
    t_idle = np.zeros((nf_idle, nb, 3), dtype=np.float64)
    for fi in range(nf_idle):
        ph = 2.0 * math.pi * fi / nf_idle
        s = math.sin(ph)
        rots = [eye.copy() for _ in range(nb)]
        rots[1] = _rot_x(0.02 * s)
        rots[2] = _rot_x(0.025 * s)
        rots[3] = _rot_x(-0.02 * s) @ _rot_y(0.03 * math.sin(ph * 0.5))
        rots[4] = _rot_z(-0.025 * s)
        rots[6] = _rot_z(+0.025 * s)
        R_idle[fi], t_idle[fi] = _eval_fk_frame(parents, rest_pivots, rots, np.array([0.0, 0.005 * s, 0.0]))
    clips.append({
        "name": "idle",
        "fps": 12.0,
        "looping": True,
        "frame_count": nf_idle,
        "has_weapon": False,
        "bytes": _pack_clip_frames(R_idle, t_idle, parents),
    })

    # 2. Walk (natural bipedal stride with counter-swinging arms & torso twist)
    nf_walk = 16
    R_walk = np.zeros((nf_walk, nb, 3, 3), dtype=np.float64)
    t_walk = np.zeros((nf_walk, nb, 3), dtype=np.float64)
    for fi in range(nf_walk):
        ph = 2.0 * math.pi * fi / nf_walk
        s = math.sin(ph)
        c = math.cos(ph)
        rots = [eye.copy() for _ in range(nb)]
        # Pelvis yaw + subtle double-frequency vertical bob
        rots[0] = _rot_y(0.08 * s) @ _rot_z(0.03 * s)
        rots[1] = _rot_y(-0.05 * s) @ _rot_x(0.04)
        rots[2] = _rot_y(-0.08 * s) @ _rot_x(0.03)
        rots[3] = _rot_y(0.05 * s) @ _rot_x(-0.05)
        # Right leg forward on +s -> negative X rotation swings thigh forward (+Z)
        r_thigh = -0.40 * s
        l_thigh = +0.40 * s
        r_knee = max(0.0, 0.55 * (-c)) + 0.08
        l_knee = max(0.0, 0.55 * (+c)) + 0.08
        rots[8] = _rot_x(r_thigh)
        rots[9] = _rot_x(r_knee)
        rots[10] = _rot_x(-0.35 * r_thigh - 0.5 * r_knee)
        rots[11] = _rot_x(l_thigh)
        rots[12] = _rot_x(l_knee)
        rots[13] = _rot_x(-0.35 * l_thigh - 0.5 * l_knee)
        # Counter-swing arms (right arm swings opposite right leg)
        rots[4] = _rot_x(+0.34 * s) @ _rot_z(-0.04)
        rots[5] = _rot_x(-0.22 - 0.14 * max(0.0, -s))
        rots[6] = _rot_x(-0.34 * s) @ _rot_z(+0.04)
        rots[7] = _rot_x(-0.22 - 0.14 * max(0.0, +s))
        bob = 0.022 * abs(s) - 0.01
        R_walk[fi], t_walk[fi] = _eval_fk_frame(parents, rest_pivots, rots, np.array([0.0, bob, 0.0]))
    clips.append({
        "name": "walk",
        "fps": 16.0,
        "looping": True,
        "frame_count": nf_walk,
        "has_weapon": False,
        "bytes": _pack_clip_frames(R_walk, t_walk, parents),
    })

    return clips


def dilate_with_margin_alpha(rgba: np.ndarray, max_radius: int = 20, erode_rim_px: int = 2) -> np.ndarray:
    """Strip 2px of antialiased background-bleed rim before EDT dilation, then fill both the stripped
    rim and exterior margin with clean interior foreground RGB (encoding margin distance in alpha 6..58)."""
    alpha = rgba[:, :, 3]
    solid = alpha > 96
    if not np.any(solid) or np.all(solid):
        return rgba.copy()

    # Erode source paint mask inward by `erode_rim_px` so grey flood-cutout halo pixels are NEVER
    # used as RGB donors for dilation or boundary edges.
    clean_donor = binary_erosion(solid, iterations=erode_rim_px) if erode_rim_px > 0 else solid
    if not np.any(clean_donor):
        clean_donor = solid

    _, donor_idx = distance_transform_edt(~clean_donor, return_indices=True)
    dist_out, _ = distance_transform_edt(~solid, return_indices=True)

    out = rgba.copy()
    # Replace stripped rim pixels AND exterior margin pixels with clean interior RGB
    replace_rgb = (~clean_donor) & (dist_out <= float(max_radius))
    ny, nx = donor_idx[0][replace_rgb], donor_idx[1][replace_rgb]
    out[replace_rgb, :3] = rgba[ny, nx, :3]

    # Preserve crisp solid interior alpha, encode margin [1..max_radius] -> alpha [6..58], zero beyond
    near = (~solid) & (dist_out <= float(max_radius))
    t = np.clip((dist_out[near] - 1.0) / max(float(max_radius - 1), 1.0), 0.0, 1.0)
    margin_a = np.rint(6.0 + t * 52.0).astype(np.uint8)
    out[near, 3] = np.where(alpha[near] > 64, alpha[near], margin_a)
    far = (~solid) & (dist_out > float(max_radius))
    out[far, 3] = 0
    return out


def encode_png_rgba(arr: np.ndarray) -> bytes:
    bio = io.BytesIO()
    Image.fromarray(arr, mode="RGBA").save(bio, format="PNG", optimize=False)
    return bio.getvalue()


def encode_png_luma16(arr: np.ndarray) -> bytes:
    bio = io.BytesIO()
    Image.fromarray(arr).save(bio, format="PNG", optimize=False)
    return bio.getvalue()


def compute_fallback_vertex_rgb(
    pos: np.ndarray,
    norm: np.ndarray,
    views: list[dict[str, Any]],
    view_rgbas: list[np.ndarray],
    view_depths: list[np.ndarray],
    z_min: float,
    z_max: float,
) -> np.ndarray:
    """Sample best normal-facing unoccluded orbit view per vertex for unseen-region fallback RGBA8."""
    nv = len(pos)
    acc_rgb = np.zeros((nv, 3), dtype=np.float64)
    acc_w = np.zeros((nv,), dtype=np.float64)
    z_span = max(z_max - z_min, 1e-4)

    for vmeta, rgba, d16 in zip(views, view_rgbas, view_depths):
        v_dir = np.asarray(vmeta["v_to_cam"], dtype=np.float64)
        right = np.asarray(vmeta["right"], dtype=np.float64)
        up = np.asarray(vmeta["up"], dtype=np.float64)
        loc = np.asarray(vmeta["location"], dtype=np.float64)
        tgt = np.asarray(vmeta["target"], dtype=np.float64)
        ortho = float(vmeta["ortho_scale"])
        umin, vmin = vmeta["uv_min"]
        umax, vmax = vmeta["uv_max"]

        facing = np.clip(norm @ v_dir, 0.0, 1.0)
        u_full = ((pos @ right) - float(loc @ right)) / ortho + 0.5
        v_full = 0.5 - ((pos @ up) - float(loc @ up)) / ortho
        u_c = (u_full - umin) / max(umax - umin, 1e-5)
        v_c = (v_full - vmin) / max(vmax - vmin, 1e-5)
        in_b = (u_c >= 0.0) & (u_c <= 1.0) & (v_c >= 0.0) & (v_c <= 1.0) & (facing > 0.05)

        th, tw = rgba.shape[0], rgba.shape[1]
        dh, dw = d16.shape[0], d16.shape[1]
        ix = np.clip(np.rint(u_c * (tw - 1)).astype(np.int32), 0, tw - 1)
        iy = np.clip(np.rint(v_c * (th - 1)).astype(np.int32), 0, th - 1)
        dx = np.clip(np.rint(u_c * (dw - 1)).astype(np.int32), 0, dw - 1)
        dy = np.clip(np.rint(v_c * (dh - 1)).astype(np.int32), 0, dh - 1)

        z_proj = (pos @ v_dir) - float(tgt @ v_dir)
        z_norm = d16[dy, dx].astype(np.float64) / 65535.0
        z_ref = z_min + z_norm * z_span - 0.045
        unocc = (z_norm <= 0.0) | (z_proj >= z_ref)

        pix = rgba[iy, ix]
        valid = in_b & unocc & (pix[:, 3] > 128)
        w = np.where(valid, facing ** 3, 0.0)
        acc_rgb += w[:, None] * pix[:, :3].astype(np.float64)
        acc_w += w

    out = np.full((nv, 4), 255, dtype=np.uint8)
    has = acc_w > 1e-6
    if np.any(has):
        avg = acc_rgb[has] / acc_w[has, None]
        out[has, :3] = np.clip(np.rint(avg), 0, 255).astype(np.uint8)
        mean_col = np.clip(np.rint(avg.mean(axis=0)), 0, 255).astype(np.uint8)
        out[~has, :3] = mean_col
    else:
        out[:, :3] = 140
    return out


def pack_rvdtm(
    asset_dir: Path,
    out_path: Path,
    tex_size: int = 768,
    depth_size: int = 256,
) -> dict[str, Any]:
    proxy_path = asset_dir / "orbit" / "vdtm" / "proxy.glb"
    parts_path = asset_dir / "orbit" / "vdtm" / "parametric_parts.json"
    guide_path = asset_dir / "orbit" / "guide" / "guide.json"
    bank_path = asset_dir / "orbit" / "bank" / "manifest.json"

    mesh = load_glb_full(proxy_path)
    pos = mesh["positions"].astype(np.float32)
    norm = mesh["normals"].astype(np.float32)
    faces = mesh["indices"].astype(np.int32)
    nv = len(pos)
    if nv > 65535:
        raise ValueError(f"Proxy mesh has {nv} vertices (> 65535 u16 limit for .rvdtm v1)")

    parts = json.loads(parts_path.read_text(encoding="utf-8"))
    guide = json.loads(guide_path.read_text(encoding="utf-8"))
    bank = json.loads(bank_path.read_text(encoding="utf-8"))

    bone_names = list(parts.get("bone_names") or DEFAULT_BONES)
    bone_parents = [int(p) for p in (parts.get("bone_parents") or DEFAULT_PARENTS)]
    rest_pivots = np.asarray(parts["rest_pivots"], dtype=np.float64)
    rest_joints = {k: [float(x) for x in v] for k, v in parts.get("joints", {}).items()}

    raw_ids = base64.b64decode(parts["vertex_bone_ids_b64"])
    raw_wts = base64.b64decode(parts["vertex_bone_weights_b64"])
    bids = np.frombuffer(raw_ids, dtype=np.uint8).reshape(nv, 4)
    bwts_f = np.frombuffer(raw_wts, dtype=np.float32).reshape(nv, 4)
    # Quantize normalized weights to uint8 summing to 255
    bwts_u8 = np.clip(np.rint(bwts_f * 255.0), 0, 255).astype(np.uint8)
    row_s = bwts_u8.sum(axis=1).astype(np.int32)
    fix = np.where(row_s == 0)[0]
    if len(fix):
        bwts_u8[fix, 0] = 255
        row_s = bwts_u8.sum(axis=1).astype(np.int32)
    diff = 255 - row_s
    top = np.argmax(bwts_u8, axis=1)
    bwts_u8[np.arange(nv), top] = np.clip(bwts_u8[np.arange(nv), top].astype(np.int32) + diff, 0, 255).astype(np.uint8)

    # Sort triangles into body-only / collar / head-only slices using tri_part_ids (1 = head)
    tri_parts = np.asarray(parts.get("tri_part_ids", [0] * len(faces)), dtype=np.int32)
    neck_y = float(rest_joints.get("neck", [0.0, float(pos[:, 1].max()) * 0.83, 0.0])[1])
    tri_cy = pos[faces, 1].mean(axis=1)
    is_head = tri_parts == 1
    is_collar = (~is_head) & (np.abs(tri_cy - neck_y) < 0.025)
    body_tris = faces[(~is_head) & (~is_collar)]
    collar_tris = faces[is_collar]
    head_tris = faces[is_head]
    sorted_faces = np.concatenate([body_tris, collar_tris, head_tris], axis=0).astype(np.uint16)
    body_only_indices = int(len(body_tris) * 3)
    collar_end_index = int((len(body_tris) + len(collar_tris)) * 3)

    # Load calibrated orbit bank views & matching 16-bit depth maps
    guide_cams_by_frame = {int(c["frame"]): c for c in guide["cameras"]}
    bank_views = bank["views"]
    if not bank_views or len(bank_views) > 32:
        raise ValueError(f"Expected 1..32 views in orbit bank, got {len(bank_views)}")

    z_min = float(guide["z_min"])
    z_max = float(guide["z_max"])
    guide_dir = guide_path.parent
    bank_dir = bank_path.parent

    # Compute union tight crop box across all bank cutouts + depth silhouettes
    u0, v0, u1, v1 = 1.0, 1.0, 0.0, 0.0
    loaded_pairs: list[tuple[dict[str, Any], Image.Image, Image.Image]] = []
    for bv in bank_views:
        fi = int(bv["frame"])
        gcam = guide_cams_by_frame[fi]
        rgba_im = Image.open(bank_dir / bv["file"]).convert("RGBA")
        d16_rel = gcam.get("depth16_file")
        if d16_rel and (guide_dir / d16_rel).is_file():
            d16_im = Image.open(guide_dir / d16_rel)
        else:
            d16_im = Image.fromarray(np.zeros((depth_size, depth_size), dtype=np.uint16), mode="I;16")

        a = np.asarray(rgba_im)[:, :, 3] > 32
        ys, xs = np.nonzero(a)
        if len(xs):
            w, h = rgba_im.size
            u0 = min(u0, float(xs.min()) / w)
            u1 = max(u1, float(xs.max() + 1) / w)
            v0 = min(v0, float(ys.min()) / h)
            v1 = max(v1, float(ys.max() + 1) / h)
        loaded_pairs.append((gcam, rgba_im, d16_im))

    if u1 <= u0 or v1 <= v0:
        u0, v0, u1, v1 = 0.0, 0.0, 1.0, 1.0
    else:
        pad = 0.03
        u0 = max(0.0, u0 - pad)
        v0 = max(0.0, v0 - pad)
        u1 = min(1.0, u1 + pad)
        v1 = min(1.0, v1 + pad)

    views_meta: list[dict[str, Any]] = []
    view_color_arrays: list[np.ndarray] = []
    view_depth_arrays: list[np.ndarray] = []
    view_color_pngs: list[bytes] = []
    view_depth_pngs: list[bytes] = []

    for gcam, rgba_im, d16_im in loaded_pairs:
        cw, ch = rgba_im.size
        cbox = (int(round(u0 * cw)), int(round(v0 * ch)), int(round(u1 * cw)), int(round(v1 * ch)))
        crop_c = rgba_im.crop(cbox).resize((tex_size, tex_size), Image.Resampling.LANCZOS)
        c_arr = dilate_with_margin_alpha(np.asarray(crop_c, dtype=np.uint8), max_radius=18)

        dw, dh = d16_im.size
        dbox = (int(round(u0 * dw)), int(round(v0 * dh)), int(round(u1 * dw)), int(round(v1 * dh)))
        crop_d = d16_im.crop(dbox).resize((depth_size, depth_size), Image.Resampling.NEAREST)
        d_arr = np.asarray(crop_d, dtype=np.uint16)

        vm = {
            "frame": int(gcam["frame"]),
            "yaw_deg": float(gcam["yaw_deg"]),
            "location": [float(x) for x in gcam["location"]],
            "target": [float(x) for x in gcam["target"]],
            "right": [float(x) for x in gcam["right"]],
            "up": [float(x) for x in gcam["up"]],
            "v_to_cam": [float(x) for x in gcam["v_to_cam"]],
            "ortho_scale": float(gcam["ortho_scale"]),
            "uv_min": [round(u0, 6), round(v0, 6)],
            "uv_max": [round(u1, 6), round(v1, 6)],
        }
        views_meta.append(vm)
        view_color_arrays.append(c_arr)
        view_depth_arrays.append(d_arr)
        view_color_pngs.append(encode_png_rgba(c_arr))
        view_depth_pngs.append(encode_png_luma16(d_arr))

    fallback_rgba = compute_fallback_vertex_rgb(pos, norm, views_meta, view_color_arrays, view_depth_arrays, z_min, z_max)

    # Pack 32-byte RvdtmVertex structs
    v_buf = bytearray(nv * 32)
    for i in range(nv):
        struct.pack_into(
            "<6f4B4B",
            v_buf,
            i * 32,
            float(pos[i, 0]),
            float(pos[i, 1]),
            float(pos[i, 2]),
            float(norm[i, 0]),
            float(norm[i, 1]),
            float(norm[i, 2]),
            int(bids[i, 0]),
            int(bids[i, 1]),
            int(bids[i, 2]),
            int(bids[i, 3]),
            int(bwts_u8[i, 0]),
            int(bwts_u8[i, 1]),
            int(bwts_u8[i, 2]),
            int(bwts_u8[i, 3]),
        )

    i_bytes = sorted_faces.astype("<u2").tobytes()
    fb_bytes = fallback_rgba.tobytes()

    # Sockets
    socket_bone_map = {"hand_r": 5, "hand_l": 7, "head": 3, "chest": 2, "back": 2, "waist": 0}
    sockets_meta = []
    for sname, spos in parts.get("sockets", {}).items():
        sockets_meta.append({
            "name": sname,
            "bone_index": int(socket_bone_map.get(sname, 0)),
            "rest_pos": [float(x) for x in spos],
            "rest_dir": [0.0, 0.0, 1.0],
        })

    if default_clips_path().is_file():
        retargeted = retarget_standard_clips(
            rest_pivots=rest_pivots[: len(DEFAULT_PARENTS)],
            joints=rest_joints,
            bone_names=bone_names[: len(DEFAULT_PARENTS)],
            parents=tuple(bone_parents[: len(DEFAULT_PARENTS)]),
            clip_names=("idle", "walk", "jog"),
        )
        clips = []
        for rc in retargeted:
            # Drop duplicate final loop-wrap frame for cyclic .rvdtm playback
            R_loop = rc["R_world"][:-1] if rc["frame_count"] > 2 else rc["R_world"]
            t_loop = rc["t_world"][:-1] if rc["frame_count"] > 2 else rc["t_world"]
            clips.append({
                "name": rc["name"],
                "fps": float(rc["fps"]),
                "looping": True,
                "frame_count": int(len(R_loop)),
                "has_weapon": False,
                "bytes": _pack_clip_frames(R_loop, t_loop, tuple(bone_parents[: len(DEFAULT_PARENTS)])),
            })
    else:
        clips = build_procedural_clips(rest_pivots[: len(DEFAULT_PARENTS)], tuple(bone_parents[: len(DEFAULT_PARENTS)]))

    # Assemble 4-byte aligned binary blob
    blob = bytearray()

    def push(data: bytes) -> dict[str, int]:
        while len(blob) % 4:
            blob.append(0)
        off = len(blob)
        blob.extend(data)
        return {"offset": off, "length": len(data)}

    v_ref = push(bytes(v_buf))
    i_ref = push(i_bytes)
    fb_ref = push(fb_bytes)
    c_refs = [push(b) for b in view_color_pngs]
    d_refs = [push(b) for b in view_depth_pngs]
    clip_metas = []
    for cl in clips:
        cref = push(cl["bytes"])
        clip_metas.append({
            "name": cl["name"],
            "fps": cl["fps"],
            "looping": cl["looping"],
            "frame_count": cl["frame_count"],
            "has_weapon": cl["has_weapon"],
            "chunk": cref,
        })

    header = {
        "version": 1,
        "name": asset_dir.name,
        "target": [float(x) for x in guide["target"]],
        "ortho_scale": float(guide["ortho_scale"]),
        "pitch_deg": float(guide["pitch_deg"]),
        "z_min": z_min,
        "z_max": z_max,
        "bone_names": bone_names,
        "bone_parents": bone_parents,
        "bone_rest_pivots": [[round(float(x), 5) for x in p] for p in rest_pivots],
        "rest_joints": rest_joints,
        "vertex_count": nv,
        "index_count": int(sorted_faces.size),
        "body_only_indices": body_only_indices,
        "collar_end_index": collar_end_index,
        "tex_width": tex_size,
        "tex_height": tex_size,
        "depth_width": depth_size,
        "depth_height": depth_size,
        "views": views_meta,
        "sockets": sockets_meta,
        "clips": clip_metas,
        "vertices_chunk": v_ref,
        "indices_chunk": i_ref,
        "fallback_rgb_chunk": fb_ref,
        "view_color_chunks": c_refs,
        "view_depth_chunks": d_refs,
    }
    header_bytes = json.dumps(header, separators=(",", ":")).encode("utf-8")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("wb") as f:
        f.write(MAGIC)
        f.write(struct.pack("<II", len(header_bytes), len(blob)))
        f.write(header_bytes)
        f.write(blob)

    return {
        "ok": True,
        "out": str(out_path),
        "bytes": out_path.stat().st_size,
        "vertices": nv,
        "triangles": int(sorted_faces.size // 3),
        "views": len(views_meta),
        "clips": [c["name"] for c in clip_metas],
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Stateless .rvdtm v1 container packer")
    ap.add_argument("--asset-dir", required=True)
    ap.add_argument("--out", help="Output .rvdtm path (default <asset-dir>/orbit/vdtm/vdtm.rvdtm)")
    ap.add_argument("--tex-size", type=int, default=768)
    ap.add_argument("--depth-size", type=int, default=256)
    args = ap.parse_args()

    asset_dir = Path(args.asset_dir).resolve()
    out_path = Path(args.out) if args.out else asset_dir / "orbit" / "vdtm" / "vdtm.rvdtm"
    rep = pack_rvdtm(asset_dir, out_path, tex_size=args.tex_size, depth_size=args.depth_size)
    try:
        from audit_sheets import run_closeup_proof
        cp = run_closeup_proof(asset_dir)
        if cp.get("ok"):
            rep["closeup_proof"] = cp["out"]
    except Exception:
        pass
    print(json.dumps(rep))


if __name__ == "__main__":
    main()
