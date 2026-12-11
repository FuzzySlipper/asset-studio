"""Stage 3: Universal canonical-UV multi-view texture baker, directional delighter, ORM packer & animated GLB assembler.

Inputs (inside `--asset-dir`):
  - `orbit/vdtm/proxy.glb` + `orbit/vdtm/parametric_parts.json` (canonical non-overlapping UVs, 14-bone skeleton)
  - `orbit/guide/guide.json` + `orbit/guide/depth16/d_*.png` (calibrated ortho cameras + 16-bit rest depth)
  - `orbit/bank/manifest.json` + `orbit/bank/views/v_*.png` (cutout H3 orbit views; `orbit/bank_restyle/`
    takes their place when present, see --bank-dir)

Outputs:
  - `orbit/vdtm/texture.png`       2048x2048 sRGB delighted albedo atlas (per-part inpainted + EDT gutter dilated)
  - `orbit/vdtm/orm.png`           1024x1024 glTF 2.0 ORM map (R=AO, G=Roughness, B=Metalness)
  - `orbit/vdtm/textured.glb`      Universal rigged & animated (idle/walk) PBR glTF 2.0 binary (COLOR_0 stripped)
  - `orbit/vdtm/texture_proof.png` Fast 5-panel visual audit sheet (atlas + 4 textured 3D turntable angles)

Also remains backwards-compatible with `--in` / `--out` for standalone RGBA UV atlas gutter dilation.
"""
from __future__ import annotations

import argparse
import io
import json
import math
import struct
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import binary_dilation, binary_erosion, binary_fill_holes, distance_transform_edt, gaussian_filter, maximum_filter

from orbit_guide import load_glb_full, make_ortho_camera
from standard_clips import DEFAULT_BONES, DEFAULT_PARENTS, retarget_standard_clips


# ── Color-space & dilation utilities ──────────────────────────────────────────

def srgb_to_linear(c: np.ndarray) -> np.ndarray:
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.04045, c / 12.92, np.power((c + 0.055) / 1.055, 2.4))


def linear_to_srgb(c: np.ndarray) -> np.ndarray:
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(np.maximum(c, 1e-8), 1.0 / 2.4) - 0.055)


def dilate_atlas_rgba(rgba: np.ndarray, max_radius: int = 32) -> tuple[np.ndarray, float]:
    """Fill transparent gutter pixels with nearest opaque texel color within max_radius."""
    alpha = rgba[:, :, 3]
    valid = alpha > 16
    coverage = float(valid.mean()) if valid.size else 0.0
    if not np.any(valid) or np.all(valid):
        return rgba.copy(), coverage

    dist, indices = distance_transform_edt(~valid, return_indices=True)
    out = rgba.copy()
    fill_mask = (~valid) & (dist <= float(max_radius))
    ny, nx = indices[0][fill_mask], indices[1][fill_mask]
    out[fill_mask, :3] = rgba[ny, nx, :3]
    out[fill_mask, 3] = 255
    return out, coverage


def dilate_rgb_with_mask(rgb: np.ndarray, valid: np.ndarray, max_radius: int = 40) -> np.ndarray:
    """Fill uncovered gutter pixels outside UV islands using exact EDT."""
    if not np.any(valid) or np.all(valid):
        return rgb.copy()
    dist, indices = distance_transform_edt(~valid, return_indices=True)
    out = rgb.copy()
    fill = (~valid) & (dist <= float(max_radius))
    out[fill] = rgb[indices[0][fill], indices[1][fill]]
    return out


# ── 1. UV-space G-buffer rasterizer ──────────────────────────────────────────

def rasterize_uv_gbuffer(
    pos: np.ndarray,
    norm: np.ndarray,
    uv: np.ndarray,
    faces: np.ndarray,
    tri_part_idx: np.ndarray,
    size: int = 2048,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Rasterize mesh triangles into UV atlas space (glTF v=0 top-left).

    Returns:
      world_pos: (size, size, 3) float32
      world_nrm: (size, size, 3) float32 (unit normals)
      part_map:  (size, size) int16 (-1 = gutter)
      valid:     (size, size) bool
    """
    world_pos = np.zeros((size, size, 3), dtype=np.float32)
    world_nrm = np.zeros((size, size, 3), dtype=np.float32)
    part_map = np.full((size, size), -1, dtype=np.int16)
    strict_mask = np.zeros((size, size), dtype=bool)
    valid = np.zeros((size, size), dtype=bool)

    px = uv[:, 0] * (size - 1.0)
    py = uv[:, 1] * (size - 1.0)

    i0, i1, i2 = faces[:, 0], faces[:, 1], faces[:, 2]
    x0, y0 = px[i0], py[i0]
    x1, y1 = px[i1], py[i1]
    x2, y2 = px[i2], py[i2]

    area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
    ok = np.abs(area) > 1e-4

    # Expand bboxes by 1px to guarantee zero 1px cracks along UV island borders
    min_x = np.maximum(0, np.floor(np.minimum(np.minimum(x0, x1), x2)).astype(np.int32) - 1)
    max_x = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(x0, x1), x2)).astype(np.int32) + 1)
    min_y = np.maximum(0, np.floor(np.minimum(np.minimum(y0, y1), y2)).astype(np.int32) - 1)
    max_y = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(y0, y1), y2)).astype(np.int32) + 1)

    p0, p1, p2 = pos[i0], pos[i1], pos[i2]
    n0, n1, n2 = norm[i0], norm[i1], norm[i2]

    tris = np.nonzero(ok & (min_x <= max_x) & (min_y <= max_y))[0]
    for t in tris:
        mx0, mx1 = int(min_x[t]), int(max_x[t])
        my0, my1 = int(min_y[t]), int(max_y[t])
        xs = np.arange(mx0, mx1 + 1, dtype=np.float32)[None, :]
        ys = np.arange(my0, my1 + 1, dtype=np.float32)[:, None]

        ia = float(1.0 / area[t])
        w0 = ((x1[t] - xs) * (y2[t] - ys) - (y1[t] - ys) * (x2[t] - xs)) * ia
        w1 = ((x2[t] - xs) * (y0[t] - ys) - (y2[t] - ys) * (x0[t] - xs)) * ia
        w2 = 1.0 - w0 - w1

        ins_strict = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
        ins_pad = (w0 >= -0.08) & (w1 >= -0.08) & (w2 >= -0.08)
        sub_strict = strict_mask[my0 : my1 + 1, mx0 : mx1 + 1]
        # First-write wins on strict pixels so solidified plate inner shells (emitted after outer shells
        # with matching UVs) NEVER overwrite the visible outer shell's world_pos / outward normals!
        upd_strict = ins_strict & (~sub_strict)
        upd = upd_strict | (ins_pad & (~sub_strict) & (~valid[my0 : my1 + 1, mx0 : mx1 + 1]))
        if not np.any(upd):
            continue

        # Clamp weights for edge-padded pixels so interpolated positions stay on the triangle
        cw0 = np.clip(w0[upd], 0.0, 1.0)
        cw1 = np.clip(w1[upd], 0.0, 1.0)
        cw2 = np.clip(w2[upd], 0.0, 1.0)
        csum = np.maximum(cw0 + cw1 + cw2, 1e-6)
        cw0 = (cw0 / csum)[:, None]
        cw1 = (cw1 / csum)[:, None]
        cw2 = (cw2 / csum)[:, None]

        sub_p = world_pos[my0 : my1 + 1, mx0 : mx1 + 1]
        sub_n = world_nrm[my0 : my1 + 1, mx0 : mx1 + 1]
        sub_part = part_map[my0 : my1 + 1, mx0 : mx1 + 1]
        sub_v = valid[my0 : my1 + 1, mx0 : mx1 + 1]

        sub_p[upd] = cw0 * p0[t] + cw1 * p1[t] + cw2 * p2[t]
        nn = cw0 * n0[t] + cw1 * n1[t] + cw2 * n2[t]
        nlen = np.maximum(np.linalg.norm(nn, axis=1, keepdims=True), 1e-6)
        sub_n[upd] = nn / nlen
        sub_part[upd] = int(tri_part_idx[t])
        sub_v[upd] = True
        sub_strict[upd_strict] = True

    return world_pos, world_nrm, part_map, valid


# ── 2. Calibrated multi-view projection & visibility accumulation ────────────

def _clean_view_for_bake(rgba: np.ndarray, erode_px: int = 2) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Strip antialiased cutout grey halos before bilinear UV projection.

    Returns:
      lin_rgb: (H, W, 3) float32 linear RGB with clean interior donors on rim
      solid:   (H, W) bool opaque foreground mask
      dist_in: (H, W) float32 distance in pixels inward from silhouette edge
    """
    alpha = rgba[:, :, 3]
    solid = alpha > 96
    if not np.any(solid):
        return np.zeros((rgba.shape[0], rgba.shape[1], 3), dtype=np.float32), solid, np.zeros_like(alpha, dtype=np.float32)

    clean = binary_erosion(solid, iterations=erode_px) if erode_px > 0 else solid
    if not np.any(clean):
        clean = solid
    dist_in = distance_transform_edt(solid).astype(np.float32)

    rgb = rgba[:, :, :3].copy()
    _, donor_idx = distance_transform_edt(~clean, return_indices=True)
    replace = ~clean
    rgb[replace] = rgba[donor_idx[0][replace], donor_idx[1][replace], :3]
    lin_rgb = srgb_to_linear(rgb.astype(np.float32) / 255.0).astype(np.float32)
    return lin_rgb, solid, dist_in


def _bilinear_sample(img: np.ndarray, u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """Bilinear sample (H, W, C) float32 image at normalized coords u, v in [0, 1]."""
    h, w = img.shape[0], img.shape[1]
    fx = np.clip(u * (w - 1.0), 0.0, w - 1.001)
    fy = np.clip(v * (h - 1.0), 0.0, h - 1.001)
    x0 = fx.astype(np.int32)
    y0 = fy.astype(np.int32)
    x1 = np.minimum(x0 + 1, w - 1)
    y1 = np.minimum(y0 + 1, h - 1)
    tx = (fx - x0)[:, None]
    ty = (fy - y0)[:, None]
    c00 = img[y0, x0]
    c10 = img[y0, x1]
    c01 = img[y1, x0]
    c11 = img[y1, x1]
    return (c00 * (1.0 - tx) + c10 * tx) * (1.0 - ty) + (c01 * (1.0 - tx) + c11 * tx) * ty


def _solve_overlap_view_gains(
    P_sub: np.ndarray,
    N_sub: np.ndarray,
    is_ear_sub: np.ndarray | None,
    loaded_views: list[dict[str, Any]],
    depth_tol: float = 0.022,
) -> dict[int, np.ndarray]:
    """Solve per-view RGB multiplicative gain (anchored to yaw≈0 front view = 1.0) on overlapping 3D texels."""
    n_views = len(loaded_views)
    if n_views <= 1 or len(P_sub) == 0:
        return {v["fi"]: np.ones(3, dtype=np.float32) for v in loaded_views}

    S = len(P_sub)
    samples = np.zeros((n_views, S, 3), dtype=np.float32)
    valid_v = np.zeros((n_views, S), dtype=bool)
    anchor_idx = 0
    best_yaw = 999.0

    for vi, vd in enumerate(loaded_views):
        yaw = abs(((float(vd["yaw"]) + 180.0) % 360.0) - 180.0)
        if yaw < best_yaw:
            best_yaw = yaw
            anchor_idx = vi

        facing = N_sub @ vd["v_dir"]
        keep = facing > 0.35
        if not np.any(keep):
            continue
        idx_k = np.nonzero(keep)[0]
        Pk = P_sub[idx_k]
        u_full = ((Pk @ vd["right"]) - vd["loc_r"]) / vd["ortho"] + 0.5
        v_full = 0.5 - ((Pk @ vd["up"]) - vd["loc_u"]) / vd["ortho"]
        in_b = (u_full >= 0.005) & (u_full <= 0.995) & (v_full >= 0.005) & (v_full <= 0.995)
        if not np.any(in_b):
            continue
        idx_k, Pk, u_full, v_full = idx_k[in_b], Pk[in_b], u_full[in_b], v_full[in_b]

        dh, dw = vd["z_map"].shape
        dx = np.clip(np.rint(u_full * (dw - 1.0)).astype(np.int32), 0, dw - 1)
        dy = np.clip(np.rint(v_full * (dh - 1.0)).astype(np.int32), 0, dh - 1)
        z_proj = (Pk @ vd["v_dir"]) - vd["tgt_v"]
        z_ref = vd["z_map"][dy, dx]
        z_nb = vd["z_max3"][dy, dx]
        unocc = (z_ref > -1e5) & (z_proj >= z_ref - depth_tol) & ((z_nb - z_proj) <= 0.055)
        if not np.any(unocc):
            continue
        idx_k, u_full, v_full = idx_k[unocc], u_full[unocc], v_full[unocc]

        warp = vd["warp"]
        if warp is not None and warp.active:
            u_s, v_s = u_full.copy(), v_full.copy()
            hm = (u_full > 0.30) & (u_full < 0.70) & (v_full < 0.32)
            if np.any(hm):
                u_s[hm], v_s[hm] = warp.warp_uv(u_full[hm], v_full[hm], max_shift_px=20.0)
        else:
            u_s, v_s = u_full, v_full

        vh, vw = vd["lin_img"].shape[:2]
        vx = np.clip(np.rint(u_s * (vw - 1.0)).astype(np.int32), 0, vw - 1)
        vy = np.clip(np.rint(v_s * (vh - 1.0)).astype(np.int32), 0, vh - 1)
        ok = vd["solid_mask"][vy, vx] & (vd["dist_in"][vy, vx] > 5.0)
        if is_ear_sub is not None and vd["ear_exclude"] is not None:
            ok &= (~is_ear_sub[idx_k]) & (~vd["ear_exclude"][vy, vx])
        if not np.any(ok):
            continue
        idx_k, u_s, v_s = idx_k[ok], u_s[ok], v_s[ok]
        rgb = _bilinear_sample(vd["lin_img"], u_s, v_s).astype(np.float32)
        non_dark = rgb.min(axis=1) > 0.03
        idx_k, rgb = idx_k[non_dark], rgb[non_dark]
        samples[vi, idx_k] = rgb
        valid_v[vi, idx_k] = True

    # Build tiny regularized least-squares system per RGB channel: log(g_i) - log(g_j) ≈ median(log(rgb_j / rgb_i))
    gains = np.ones((n_views, 3), dtype=np.float64)
    for ch in range(3):
        A = np.eye(n_views, dtype=np.float64) * 0.08
        b = np.zeros(n_views, dtype=np.float64)
        # Strong anchor on front view (log_g[anchor_idx] = 0)
        A[anchor_idx, anchor_idx] += 100.0
        for i in range(n_views):
            for j in range(i + 1, n_views):
                both = valid_v[i] & valid_v[j]
                cnt = int(both.sum())
                if cnt < 60:
                    continue
                ratio = np.clip(samples[j, both, ch] / np.maximum(samples[i, both, ch], 1e-4), 0.5, 2.0)
                delta = float(np.median(np.log(ratio)))
                w_pair = min(cnt / 400.0, 2.5)
                A[i, i] += w_pair
                A[j, j] += w_pair
                A[i, j] -= w_pair
                A[j, i] -= w_pair
                b[i] += w_pair * delta
                b[j] -= w_pair * delta
        log_g = np.linalg.solve(A, b)
        gains[:, ch] = np.clip(np.exp(log_g), 0.84, 1.20)

    return {loaded_views[i]["fi"]: gains[i].astype(np.float32) for i in range(n_views)}


# View weight = facing ** power. For small angles that is a Gaussian over the angle between the surface
# normal and the view with sigma ~ 1/sqrt(power) radians: 7 -> 22 deg (3-5 views of a 15-degree bank
# averaged per texel, which smears the brushwork), 40 -> 9 deg, 300 -> 3.3 deg (the nearest view,
# feathered into the next). BLEND_POWER_DEFAULT is the reference weighting that decides which texels
# count as seen; it is also the old single blend power.
BLEND_POWER_DEFAULT = 7.0
# Measured on the bald adventurer (2026-12-09): cloth keeps getting crisper up to ~400 and starts to
# split into light and dark view patches past that; skin on the face and neck shows the views'
# differing light as patches from ~160, so the head blends softer. The two meet over the 8 cm
# below the head joint.
BODY_BLEND_POWER = 300.0
FACE_BLEND_POWER = 40.0
HEAD_BLEND_RAMP_M = (0.12, 0.04)  # below the head joint: body power at the first, face power from the second


def texel_blend_power(y: np.ndarray, body_power: float, face_power: float, head_y: float | None) -> np.ndarray:
    """Per-texel blend power from the texel's height: face_power on the head, body_power below the neck."""
    if head_y is None or body_power == face_power:
        return np.full(y.shape, float(body_power), dtype=np.float64)
    lo, hi = head_y - HEAD_BLEND_RAMP_M[0], head_y - HEAD_BLEND_RAMP_M[1]
    t = np.clip((y.astype(np.float64) - lo) / (hi - lo), 0.0, 1.0)
    t = t * t * (3.0 - 2.0 * t)
    return body_power + (face_power - body_power) * t


def accumulate_multiview_albedo(
    world_pos: np.ndarray,
    world_nrm: np.ndarray,
    valid: np.ndarray,
    guide: dict[str, Any],
    bank: dict[str, Any],
    guide_dir: Path,
    bank_dir: Path,
    depth_tol: float = 0.022,
    erode_px: int = 2,
    landmark_warps: dict[int, Any] | None = None,
    ear_texel_mask: np.ndarray | None = None,
    ear_masks_2d: dict[int, np.ndarray] | None = None,
    calibrate_views: bool = True,
    blend_power: float = BODY_BLEND_POWER,
    face_blend_power: float = FACE_BLEND_POWER,
    head_y: float | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Project all valid UV texels into all calibrated orbit views and smoothly blend calibrated linear RGB.

    When `ear_texel_mask` and `ear_masks_2d` are provided, enforces a two-way airbrush ear stencil:
      - Non-ear skull/cheek texels reject any 2D pixel inside dilated SAM 3.1 ear masks (zero ghost ear on skull).
      - 3D ear texels only sample inside SAM 3.1 ear masks on ear-visible views (isolated ear paint).

    Returns:
      lin_atlas: (H, W, 3) float32 accumulated linear albedo (0 where unseen)
      seen_mask: (H, W) bool (True where at least one unoccluded view observed the texel)
    """
    ys, xs = np.nonzero(valid)
    P = world_pos[ys, xs]  # (M, 3)
    N = world_nrm[ys, xs]  # (M, 3)
    M = len(P)
    texel_power = texel_blend_power(P[:, 1], blend_power, face_blend_power, head_y)
    is_ear_all = ear_texel_mask[ys, xs] if (ear_texel_mask is not None and ear_masks_2d) else None

    # Weights are kept relative to each texel's strongest view so far (streaming log-sum-exp): a sharp
    # blend_power would otherwise underflow every view of a texel that no view sees face-on.
    sum_rgb = np.zeros((M, 3), dtype=np.float64)
    sum_w = np.zeros((M,), dtype=np.float64)
    log_max = np.full((M,), -np.inf, dtype=np.float64)
    # Whether a texel counts as seen does not depend on blend_power: it uses the reference weighting.
    seen_ref = np.zeros((M,), dtype=np.float64)
    ear_blocked = np.zeros((M,), dtype=bool)

    cams_by_frame = {int(c["frame"]): c for c in guide["cameras"]}
    z_min = float(guide["z_min"])
    z_max = float(guide["z_max"])
    z_span = max(z_max - z_min, 1e-4)

    loaded_views: list[dict[str, Any]] = []
    for bv in bank["views"]:
        fi = int(bv["frame"])
        cam = cams_by_frame.get(fi)
        if cam is None:
            continue
        v_path = bank_dir / bv["file"]
        d_rel = cam.get("depth16_file") or cam.get("depth16") or f"depth16/d_{fi:03d}.png"
        d_path = guide_dir / d_rel
        if not v_path.is_file() or not d_path.is_file():
            continue

        rgba = np.asarray(Image.open(v_path).convert("RGBA"), dtype=np.uint8)
        lin_img, solid_mask, dist_in = _clean_view_for_bake(rgba, erode_px=erode_px)
        d16 = np.asarray(Image.open(d_path), dtype=np.uint16)
        z_map = np.where(d16 > 0, z_min + (d16.astype(np.float32) / 65535.0) * z_span, -1e6)
        z_max3 = maximum_filter(z_map, size=3)

        right = np.asarray(cam["right"], dtype=np.float32)
        up = np.asarray(cam["up"], dtype=np.float32)
        v_dir = np.asarray(cam["v_to_cam"], dtype=np.float32)
        loc = np.asarray(cam["location"], dtype=np.float32)
        tgt = np.asarray(cam["target"], dtype=np.float32)

        em_raw = ear_masks_2d.get(fi) if ear_masks_2d else None
        ear_excl = binary_dilation(em_raw, iterations=6) if em_raw is not None else None
        # Erode 1px on ear include so the 2D dark outline outside the ear silhouette never paints onto the ear rim
        ear_incl = binary_erosion(em_raw, iterations=1) if em_raw is not None else None
        if ear_incl is not None and not np.any(ear_incl):
            ear_incl = em_raw

        loaded_views.append({
            "fi": fi,
            "yaw": float(cam.get("yaw_deg", 0.0)),
            "lin_img": lin_img,
            "solid_mask": solid_mask,
            "dist_in": dist_in,
            "z_map": z_map,
            "z_max3": z_max3,
            "right": right,
            "up": up,
            "v_dir": v_dir,
            "loc_r": float(loc @ right),
            "loc_u": float(loc @ up),
            "tgt_v": float(tgt @ v_dir),
            "ortho": float(cam["ortho_scale"]),
            "warp": landmark_warps.get(fi) if landmark_warps else None,
            "ear_exclude": ear_excl,
            "ear_include": ear_incl,
        })

    if calibrate_views and len(loaded_views) > 1:
        step = max(1, M // 32000)
        sub_ear = is_ear_all[::step] if is_ear_all is not None else None
        view_gains = _solve_overlap_view_gains(P[::step], N[::step], sub_ear, loaded_views, depth_tol=depth_tol)
    else:
        view_gains = {vd["fi"]: np.ones(3, dtype=np.float32) for vd in loaded_views}

    chunk = 262144
    for vd in loaded_views:
        fi = vd["fi"]
        lin_img = vd["lin_img"]
        solid_mask = vd["solid_mask"]
        dist_in = vd["dist_in"]
        z_map = vd["z_map"]
        z_max3 = vd["z_max3"]
        dh, dw = z_map.shape
        vh, vw = lin_img.shape[:2]
        right, up, v_dir = vd["right"], vd["up"], vd["v_dir"]
        loc_r, loc_u, tgt_v, ortho = vd["loc_r"], vd["loc_u"], vd["tgt_v"], vd["ortho"]
        yaw = vd["yaw"]
        warp = vd["warp"]
        ear_excl = vd["ear_exclude"]
        ear_incl = vd["ear_include"]
        gain = view_gains[fi]
        front_boost = 1.45 if (abs(yaw) < 1.0 or abs(yaw - 360.0) < 1.0) else 1.0
        # Avoid edge-on front view overriding side views on 3D ears
        yaw_s = ((yaw + 180.0) % 360.0) - 180.0
        ear_view_ok = (ear_incl is not None) and (abs(yaw_s) >= 20.0)

        for start in range(0, M, chunk):
            end = min(start + chunk, M)
            Pc = P[start:end]
            Nc = N[start:end]

            facing = Nc @ v_dir
            keep = facing > 0.16
            if not np.any(keep):
                continue

            idx_k = np.nonzero(keep)[0]
            Pk = Pc[idx_k]
            fk = facing[idx_k]

            u_full = ((Pk @ right) - loc_r) / ortho + 0.5
            v_full = 0.5 - ((Pk @ up) - loc_u) / ortho
            in_b = (u_full >= 0.002) & (u_full <= 0.998) & (v_full >= 0.002) & (v_full <= 0.998)
            if not np.any(in_b):
                continue

            idx_k = idx_k[in_b]
            Pk = Pk[in_b]
            fk = fk[in_b]
            u_full = u_full[in_b]
            v_full = v_full[in_b]

            dx = np.clip(np.rint(u_full * (dw - 1.0)).astype(np.int32), 0, dw - 1)
            dy = np.clip(np.rint(v_full * (dh - 1.0)).astype(np.int32), 0, dh - 1)
            z_proj = (Pk @ v_dir) - tgt_v
            z_ref = z_map[dy, dx]
            z_nb = z_max3[dy, dx]

            # Unoccluded AND not immediately behind a foreground occluder edge (> 5.5 cm closer)
            unocc = (z_ref > -1e5) & (z_proj >= z_ref - depth_tol) & ((z_nb - z_proj) <= 0.055)
            if not np.any(unocc):
                continue

            idx_k = idx_k[unocc]
            fk = fk[unocc]
            u_full = u_full[unocc]
            v_full = v_full[unocc]

            if warp is not None and warp.active:
                u_s = u_full.copy()
                v_s = v_full.copy()
                hm = (u_full > 0.30) & (u_full < 0.70) & (v_full < 0.32)
                if np.any(hm):
                    u_s[hm], v_s[hm] = warp.warp_uv(u_full[hm], v_full[hm], max_shift_px=20.0)
            else:
                u_s, v_s = u_full, v_full

            vx = np.clip(np.rint(u_s * (vw - 1.0)).astype(np.int32), 0, vw - 1)
            vy = np.clip(np.rint(v_s * (vh - 1.0)).astype(np.int32), 0, vh - 1)
            in_sil = solid_mask[vy, vx]

            # Two-way isolated ear airbrush stencil:
            # 1) Non-ear skull/cheek skin NEVER samples inside 2D SAM ear mask (eliminates ghost ear on skull).
            #    Also track skull texels whose primary side view (fk > 0.45) was blocked by the 2D ear so they
            #    do not fall back to dark grazing front/back rim pixels — harmonic skull fill blends them cleanly!
            # 2) 3D ear mesh ONLY samples inside 2D SAM ear mask on non-grazing ear-visible views.
            if is_ear_all is not None:
                ear_k = is_ear_all[start + idx_k]
                if ear_excl is not None:
                    hit_ear = (~ear_k) & ear_excl[vy, vx]
                    if np.any(hit_ear):
                        blk = hit_ear & (fk > 0.45)
                        if np.any(blk):
                            ear_blocked[start + idx_k[blk]] = True
                    in_sil = in_sil & (~hit_ear)
                if ear_view_ok and ear_incl is not None:
                    in_sil = in_sil & ((~ear_k) | ear_incl[vy, vx])
                else:
                    in_sil = in_sil & (~ear_k)

            if not np.any(in_sil):
                continue

            idx_k = idx_k[in_sil]
            fk = fk[in_sil]
            u_s = u_s[in_sil]
            v_s = v_s[in_sil]
            vx = vx[in_sil]
            vy = vy[in_sil]

            # Smooth C-infinity view blending (no discontinuous cutoff steps on nose/lips/jaw/neck)
            edge_w = np.clip((dist_in[vy, vx] - 1.0) / 8.0, 0.0, 1.0) ** 2
            ew = edge_w.astype(np.float64) * front_boost
            fk64 = fk.astype(np.float64)
            gi = start + idx_k
            seen_ref[gi] += (fk64 ** BLEND_POWER_DEFAULT) * ew
            pos = ew > 0.0
            if not np.any(pos):
                continue
            gi = gi[pos]
            rgb_s = _bilinear_sample(lin_img, u_s[pos], v_s[pos]).astype(np.float64) * gain[None, :].astype(np.float64)
            lw = texel_power[gi] * np.log(fk64[pos]) + np.log(ew[pos])
            new_max = np.maximum(log_max[gi], lw)
            scale = np.exp(log_max[gi] - new_max)
            w = np.exp(lw - new_max)
            sum_w[gi] = sum_w[gi] * scale + w
            sum_rgb[gi] = sum_rgb[gi] * scale[:, None] + rgb_s * w[:, None]
            log_max[gi] = new_max

    H, W = valid.shape
    lin_atlas = np.zeros((H, W, 3), dtype=np.float32)
    seen_mask = np.zeros((H, W), dtype=bool)
    # Clear skull texels whose primary side view was blocked by the 2D ear stencil so harmonic skull fill
    # smoothly interpolates clean skull skin instead of dark grazing rim pixels from front/back views.
    has = (seen_ref > 1e-10) & (sum_w > 0.0) & (~ear_blocked)
    if np.any(has):
        avg = (sum_rgb[has] / sum_w[has, None]).astype(np.float32)
        lin_atlas[ys[has], xs[has]] = avg
        seen_mask[ys[has], xs[has]] = True
    return lin_atlas, seen_mask


# ── 3. Per-part unseen inpainting + SH1 directional delighting ───────────────

def inpaint_unseen_per_part(
    lin_atlas: np.ndarray,
    seen_mask: np.ndarray,
    valid: np.ndarray,
    part_map: np.ndarray,
    part_ranges: list[dict[str, Any]],
    vertex_colors: np.ndarray,
    ear_texel_mask: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Fill unseen texels strictly from their own part using EDT init + harmonic Laplace diffusion.

    When `ear_texel_mask` is supplied, splits 3D ear texels into their own isolated inpaint zone
    so skull crevices behind the ear never pull donor pixels from the ear (and vice versa).
    """
    out = lin_atlas.copy()
    ao_map = np.ones(valid.shape, dtype=np.float32)
    unseen_valid = valid & (~seen_mask)
    ao_map[unseen_valid] = 0.76

    # Build per-zone masks (isolating 3D ears from skull skin when ear_texel_mask is active)
    zones: list[tuple[np.ndarray, dict[str, Any]]] = []
    for pid, pr in enumerate(part_ranges):
        p_valid = part_map == pid
        if not np.any(p_valid):
            continue
        if ear_texel_mask is not None and pr.get("name") == "body.skin":
            skin_no_ear = p_valid & (~ear_texel_mask)
            skin_ear = p_valid & ear_texel_mask
            if np.any(skin_no_ear):
                zones.append((skin_no_ear, pr))
            if np.any(skin_ear):
                zones.append((skin_ear, pr))
        else:
            zones.append((p_valid, pr))

    for p_valid, pr in zones:
        p_unseen = p_valid & (~seen_mask)
        if not np.any(p_unseen):
            continue
        p_seen = p_valid & seen_mask
        if np.any(p_seen):
            ry, rx = np.nonzero(p_valid)
            y0, y1 = max(0, int(ry.min()) - 1), min(valid.shape[0], int(ry.max()) + 2)
            x0, x1 = max(0, int(rx.min()) - 1), min(valid.shape[1], int(rx.max()) + 2)
            sub_valid = p_valid[y0:y1, x0:x1]
            sub_seen = p_seen[y0:y1, x0:x1]
            sub_unseen = p_unseen[y0:y1, x0:x1]
            dist, idx = distance_transform_edt(~sub_seen, return_indices=True)
            sub_out = out[y0:y1, x0:x1]
            # Multi-scale harmonic Laplace fill: fast coarse pass eliminates wide hole seams, fine pass sharpens boundary
            work = sub_out.copy()
            work[sub_unseen] = sub_out[idx[0][sub_unseen], idx[1][sub_unseen]]
            # Coarse Gaussian pre-smooth blended into interior of wide holes (dist > 4px)
            blur_wide = np.stack([gaussian_filter(work[:, :, c], sigma=12.0) for c in range(3)], axis=-1)
            w_wide = np.clip((dist[sub_unseen] - 2.0) / 10.0, 0.0, 1.0)[:, None].astype(np.float32)
            work[sub_unseen] = work[sub_unseen] * (1.0 - w_wide) + blur_wide[sub_unseen] * w_wide
            uy, ux = np.nonzero(sub_unseen)
            sh_h, sh_w = sub_valid.shape
            for _ in range(80):
                acc = np.zeros((len(uy), 3), dtype=np.float32)
                cnt = np.zeros((len(uy), 1), dtype=np.float32)
                for dy_n, dx_n in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                    ny = np.clip(uy + dy_n, 0, sh_h - 1)
                    nx = np.clip(ux + dx_n, 0, sh_w - 1)
                    ok_n = sub_valid[ny, nx]
                    acc[ok_n] += work[ny[ok_n], nx[ok_n]]
                    cnt[ok_n] += 1.0
                has_n = cnt[:, 0] > 0
                work[uy[has_n], ux[has_n]] = acc[has_n] / cnt[has_n]
            # Only gently darken truly deep unseen crevices (dist > 24px, e.g. armpits); keep ear-stencil skull clean
            shade = np.clip(1.0 - 0.12 * np.clip((dist[sub_unseen] - 24.0) / 30.0, 0.0, 1.0), 0.88, 1.0)[:, None]
            sub_out[sub_unseen] = work[sub_unseen] * shade.astype(np.float32)
        else:
            vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
            mean_col = vertex_colors[vs : vs + vc].mean(axis=0) if vc > 0 else np.array([0.25, 0.25, 0.25])
            out[p_unseen] = srgb_to_linear(mean_col).astype(np.float32) * 0.65

    return out, ao_map


def delight_sh1_per_part(
    lin_atlas: np.ndarray,
    world_nrm: np.ndarray,
    seen_mask: np.ndarray,
    valid: np.ndarray,
    part_map: np.ndarray,
    strength: float = 0.78,
) -> tuple[np.ndarray, dict[str, float]]:
    """Remove low-frequency directional key-light gradients via per-part centered SH1 regression.

    Because each part's median log-luminance is subtracted before fitting `(nx, ny, nz)`, material albedo
    differences (e.g., dark boots at bottom vs. bright skin at top) never bias the estimated light vector,
    and high-frequency brushwork / rivets / eyes / AO crevices remain 100% crisp.
    """
    luma = 0.2126 * lin_atlas[:, :, 0] + 0.7152 * lin_atlas[:, :, 1] + 0.0722 * lin_atlas[:, :, 2]
    log_y = np.log(np.maximum(luma, 0.0) + 0.04)

    # Build per-part centered log-luminance observations on seen texels
    centered = np.zeros_like(log_y, dtype=np.float32)
    fit_mask = np.zeros_like(seen_mask, dtype=bool)
    for pid in np.unique(part_map[seen_mask]):
        if pid < 0:
            continue
        pm = seen_mask & (part_map == pid)
        if int(pm.sum()) < 256:
            continue
        med = float(np.median(log_y[pm]))
        centered[pm] = log_y[pm] - med
        fit_mask |= pm

    coeffs = np.zeros(3, dtype=np.float64)
    if int(fit_mask.sum()) >= 1024:
        # Subsample every 4th texel for instant (< 10 ms) robust least squares
        N_fit = world_nrm[fit_mask][::4].astype(np.float64)
        y_fit = centered[fit_mask][::4].astype(np.float64)
        # Huber-like clip on extreme specular/crevice outliers so fit captures smooth directional light
        y_fit = np.clip(y_fit, -0.75, 0.75)
        A = np.concatenate([N_fit, np.ones((len(N_fit), 1), dtype=np.float64)], axis=1)
        sol, _, _, _ = np.linalg.lstsq(A, y_fit, rcond=None)
        coeffs = sol[:3]

    # Compute smooth directional shading factor across all valid texels
    shade_log = (
        coeffs[0] * world_nrm[:, :, 0]
        + coeffs[1] * world_nrm[:, :, 1]
        + coeffs[2] * world_nrm[:, :, 2]
    ) * float(strength)
    shade = np.clip(np.exp(shade_log), 0.72, 1.38).astype(np.float32)

    out = lin_atlas.copy()
    out[valid] = out[valid] / shade[valid, None]

    # Gentle soft-knee headroom protection so PBR lighting in 3D engines never clips highlights or crushes blacks
    out[valid] = np.clip(out[valid], 0.0, 1.25)
    high = out > 0.88
    out[high] = 0.88 + (out[high] - 0.88) / (1.0 + (out[high] - 0.88) * 3.0)
    out = np.clip(out, 0.0, 0.98)

    # Preserve overall median exposure of seen pixels so delighting doesn't brighten or darken the whole character
    luma_before = float(np.median(luma[seen_mask])) if np.any(seen_mask) else 0.25
    luma_after_map = 0.2126 * out[:, :, 0] + 0.7152 * out[:, :, 1] + 0.0722 * out[:, :, 2]
    luma_after = float(np.median(luma_after_map[seen_mask])) if np.any(seen_mask) else 0.25
    gain = float(np.clip(luma_before / max(luma_after, 1e-4), 0.88, 1.14))
    out[valid] = np.clip(out[valid] * gain, 0.0, 0.98)

    meta = {
        "sh1_x": round(float(coeffs[0]), 4),
        "sh1_y": round(float(coeffs[1]), 4),
        "sh1_z": round(float(coeffs[2]), 4),
        "exposure_gain": round(gain, 4),
    }
    return out, meta


# ── 4. Per-part stylized ORM map (R=AO, G=Roughness, B=Metalness) ────────────

def build_orm_atlas(
    part_map: np.ndarray,
    valid: np.ndarray,
    ao_map: np.ndarray,
    part_ranges: list[dict[str, Any]],
    out_size: int = 1024,
) -> np.ndarray:
    """Build glTF 2.0 ORM texture (R=AO, G=Roughness, B=Metalness) per semantic garment part."""
    H, W = valid.shape
    rough = np.full((H, W), 0.84, dtype=np.float32)
    metal = np.full((H, W), 0.02, dtype=np.float32)

    pbr_table: dict[str, tuple[float, float]] = {
        "armor": (0.46, 0.48),
        "eyes": (0.22, 0.02),
        "boots": (0.64, 0.04),
        "belt": (0.62, 0.08),
        "skin_head": (0.72, 0.0),
        "skin_body": (0.72, 0.0),
        "skin_hand_l": (0.72, 0.0),
        "skin_hand_r": (0.72, 0.0),
        "hair": (0.78, 0.0),
        "top": (0.88, 0.0),
        "bottom": (0.88, 0.0),
        "cloak": (0.90, 0.0),
        "tabard": (0.88, 0.0),
        "garment_cap": (0.92, 0.0),
    }
    for pid, pr in enumerate(part_ranges):
        gname = str(pr.get("garmentName", ""))
        r_val, m_val = pbr_table.get(gname, (0.84, 0.02))
        pm = part_map == pid
        if np.any(pm):
            rough[pm] = r_val
            metal[pm] = m_val

    ao_smooth = gaussian_filter(ao_map, sigma=2.5)
    orm_f = np.stack([np.clip(ao_smooth, 0.55, 1.0), rough, metal], axis=-1)
    orm_dil = dilate_rgb_with_mask(orm_f, valid, max_radius=32)
    orm_u8 = np.clip(np.rint(orm_dil * 255.0), 0, 255).astype(np.uint8)
    if out_size != H:
        return np.asarray(Image.fromarray(orm_u8, mode="RGB").resize((out_size, out_size), Image.Resampling.BILINEAR))
    return orm_u8


# ── 5. Standard UAL mocap glTF 2.0 animation tracks (idle, walk, jog) ───────

def _build_gltf_clips(
    parts_doc: dict[str, Any],
    bone_names: list[str],
    joint_node_indices: list[int],
) -> list[dict[str, Any]]:
    """Retarget standard UAL mocap clips (`idle`, `walk`, `jog`) onto the 14-bone skeleton."""
    nb = len(joint_node_indices)
    rest_pivots = np.asarray(parts_doc.get("rest_pivots", [[0.0, 0.9, 0.0]] * nb), dtype=np.float64)
    parents = [int(p) for p in (parts_doc.get("bone_parents") or DEFAULT_PARENTS[:nb])]
    retargeted = retarget_standard_clips(
        rest_pivots=rest_pivots,
        joints=parts_doc.get("joints"),
        bone_names=bone_names,
        parents=parents,
        clip_names=("idle", "walk", "jog"),
    )
    return [
        {
            "name": c["name"],
            "times": c["times"],
            "quats": c["local_quats_xyzw"],
            "pelvis_trans": c["pelvis_trans"],
        }
        for c in retargeted
    ]


# ── 6. Self-contained rigged & animated GLB assembler ────────────────────────

def assemble_textured_glb(
    proxy_glb_path: Path,
    albedo_png_bytes: bytes,
    orm_png_bytes: bytes,
    out_glb_path: Path,
    parts_doc: dict[str, Any],
    keep_faces: np.ndarray | None = None,
) -> int:
    """Clone `proxy.glb` skeleton/skinning, strip COLOR_0, embed albedo+ORM PBR material and idle/walk clips."""
    raw = proxy_glb_path.read_bytes()
    if len(raw) < 20 or raw[:4] != b"glTF":
        raise ValueError(f"Invalid proxy GLB: {proxy_glb_path}")
    json_len = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    bin_off = 20 + json_len
    bin_len = struct.unpack_from("<I", raw, bin_off)[0] if bin_off + 8 <= len(raw) else 0
    bin_buf = bytearray(raw[bin_off + 8 : bin_off + 8 + bin_len])

    def pad4(buf: bytearray) -> None:
        rem = len(buf) % 4
        if rem:
            buf.extend(b"\x00" * (4 - rem))

    def append_bv(data: bytes, target: int | None = None) -> int:
        pad4(bin_buf)
        off = len(bin_buf)
        bin_buf.extend(data)
        bv: dict[str, Any] = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        bvs = doc.setdefault("bufferViews", [])
        bvs.append(bv)
        return len(bvs) - 1

    def append_accessor(arr: np.ndarray, acc_type: str, comp_type: int, include_minmax: bool = False) -> int:
        raw_bytes = np.ascontiguousarray(arr).tobytes()
        bv_idx = append_bv(raw_bytes)
        acc: dict[str, Any] = {
            "bufferView": bv_idx,
            "componentType": comp_type,
            "count": int(len(arr)),
            "type": acc_type,
        }
        if include_minmax and len(arr) > 0:
            if arr.ndim == 1:
                acc["min"] = [float(arr.min())]
                acc["max"] = [float(arr.max())]
            else:
                acc["min"] = [float(x) for x in arr.min(axis=0)]
                acc["max"] = [float(x) for x in arr.max(axis=0)]
        accs = doc.setdefault("accessors", [])
        accs.append(acc)
        return len(accs) - 1

    # Embed albedo & ORM PNG images
    albedo_bv = append_bv(albedo_png_bytes)
    orm_bv = append_bv(orm_png_bytes)

    doc["samplers"] = [
        {
            "magFilter": 9729,  # LINEAR
            "minFilter": 9987,  # LINEAR_MIPMAP_LINEAR
            "wrapS": 33071,     # CLAMP_TO_EDGE
            "wrapT": 33071,
        }
    ]
    doc["images"] = [
        {"name": "albedo", "mimeType": "image/png", "bufferView": albedo_bv},
        {"name": "orm", "mimeType": "image/png", "bufferView": orm_bv},
    ]
    doc["textures"] = [
        {"sampler": 0, "source": 0},
        {"sampler": 0, "source": 1},
    ]
    doc["materials"] = [
        {
            "name": "BakedStylizedPBR",
            "pbrMetallicRoughness": {
                "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
                "baseColorTexture": {"index": 0},
                "metallicFactor": 1.0,
                "roughnessFactor": 1.0,
                "metallicRoughnessTexture": {"index": 1},
            },
            "occlusionTexture": {"index": 1, "strength": 0.42},
            "doubleSided": False,
        }
    ]

    # Strip COLOR_0 on every mesh primitive so dark mannequin vertex colors never darken baseColorTexture.
    # If `keep_faces` is supplied (e.g. --drop-parts hair.eyebrows), rewrite primitive indices cleanly.
    filtered_idx_acc: int | None = None
    if keep_faces is not None and len(keep_faces) > 0:
        flat_idx = np.ascontiguousarray(keep_faces.reshape(-1), dtype=np.uint32)
        bv_idx = append_bv(flat_idx.tobytes(), target=34963)  # ELEMENT_ARRAY_BUFFER
        acc_list = doc.setdefault("accessors", [])
        acc_list.append({
            "bufferView": bv_idx,
            "componentType": 5125,  # UNSIGNED_INT
            "count": int(len(flat_idx)),
            "type": "SCALAR",
            "min": [int(flat_idx.min())],
            "max": [int(flat_idx.max())],
        })
        filtered_idx_acc = len(acc_list) - 1

    for mi, mesh in enumerate(doc.get("meshes", [])):
        for pi, prim in enumerate(mesh.get("primitives", [])):
            prim.get("attributes", {}).pop("COLOR_0", None)
            prim["material"] = 0
            if filtered_idx_acc is not None and mi == 0 and pi == 0:
                prim["indices"] = filtered_idx_acc

    # Embed procedural idle & walk glTF 2.0 skeletal animations if skin joints are present
    skins = doc.get("skins", [])
    if skins and skins[0].get("joints"):
        joint_nodes = [int(j) for j in skins[0]["joints"]]
        nodes = doc.get("nodes", [])
        bone_names = [
            str(nodes[j].get("name", DEFAULT_BONES[i] if i < len(DEFAULT_BONES) else f"bone_{i}"))
            for i, j in enumerate(joint_nodes)
        ]
        clips = _build_gltf_clips(parts_doc, bone_names, joint_nodes)

        gltf_anims: list[dict[str, Any]] = []
        for clip in clips:
            t_acc = append_accessor(clip["times"], "SCALAR", 5126, include_minmax=True)
            samplers: list[dict[str, Any]] = []
            channels: list[dict[str, Any]] = []

            # Pelvis translation track
            tr_acc = append_accessor(clip["pelvis_trans"], "VEC3", 5126)
            samplers.append({"input": t_acc, "interpolation": "LINEAR", "output": tr_acc})
            channels.append({"sampler": len(samplers) - 1, "target": {"node": joint_nodes[0], "path": "translation"}})

            # Per-bone local rotation quaternion tracks
            for bi, node_idx in enumerate(joint_nodes):
                q_acc = append_accessor(clip["quats"][bi], "VEC4", 5126)
                samplers.append({"input": t_acc, "interpolation": "LINEAR", "output": q_acc})
                channels.append({"sampler": len(samplers) - 1, "target": {"node": node_idx, "path": "rotation"}})

            gltf_anims.append({"name": clip["name"], "channels": channels, "samplers": samplers})
        doc["animations"] = gltf_anims

    pad4(bin_buf)
    doc["buffers"] = [{"byteLength": len(bin_buf)}]
    doc.setdefault("asset", {})["generator"] = "asset-studio/uv_texture_bake"

    json_bytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    j_pad = (4 - (len(json_bytes) % 4)) % 4
    if j_pad:
        json_bytes += b" " * j_pad

    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_buf)
    out = bytearray()
    out.extend(struct.pack("<III", 0x46546C67, 2, total_len))
    out.extend(struct.pack("<II", len(json_bytes), 0x4E4F534A))
    out.extend(json_bytes)
    out.extend(struct.pack("<II", len(bin_buf), 0x004E4942))
    out.extend(bin_buf)

    out_glb_path.parent.mkdir(parents=True, exist_ok=True)
    out_glb_path.write_bytes(out)
    return len(out)


# ── 7. Fast 5-panel textured proof rasterizer (< 1s) ─────────────────────────

def _rasterize_textured_ortho(
    pos: np.ndarray,
    norm: np.ndarray,
    uv: np.ndarray,
    idx: np.ndarray,
    tex_srgb: np.ndarray,
    cam: dict[str, Any],
    size: int,
    bg_rgb: tuple[int, int, int] = (34, 40, 50),
) -> np.ndarray:
    """Software textured 3D ortho render with gentle neutral studio PBR lighting for proof sheets."""
    loc = np.asarray(cam["location"], dtype=np.float32)
    target = np.asarray(cam["target"], dtype=np.float32)
    right = np.asarray(cam["right"], dtype=np.float32)
    up = np.asarray(cam["up"], dtype=np.float32)
    v_to_cam = np.asarray(cam["v_to_cam"], dtype=np.float32)
    ortho = float(cam["ortho_scale"])

    u = ((pos @ right) - float(loc @ right)) / ortho + 0.5
    v = 0.5 - ((pos @ up) - float(loc @ up)) / ortho
    z = (pos @ v_to_cam) - float(target @ v_to_cam)
    px = u * size - 0.5
    py = v * size - 0.5

    key_dir = 0.65 * v_to_cam + 0.45 * up - 0.35 * right
    key_dir /= max(float(np.linalg.norm(key_dir)), 1e-8)
    fill_dir = 0.55 * v_to_cam + 0.20 * up + 0.55 * right
    fill_dir /= max(float(np.linalg.norm(fill_dir)), 1e-8)
    lit_v = (
        0.52
        + 0.36 * np.clip(norm @ key_dir, 0.0, 1.0)
        + 0.16 * np.clip(norm @ fill_dir, 0.0, 1.0)
    ).astype(np.float32)

    i0, i1, i2 = idx[:, 0], idx[:, 1], idx[:, 2]
    x0, y0, z0 = px[i0], py[i0], z[i0]
    x1, y1, z1 = px[i1], py[i1], z[i1]
    x2, y2, z2 = px[i2], py[i2], z[i2]
    area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
    fn = np.cross(pos[i1] - pos[i0], pos[i2] - pos[i0])
    # Single-sided backface culling matching glTF doubleSided: false
    front = (np.abs(area) > 1e-4) & ((fn @ v_to_cam) > 0.0)

    min_x = np.maximum(0, np.floor(np.minimum(np.minimum(x0, x1), x2)).astype(np.int32))
    max_x = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(x0, x1), x2)).astype(np.int32))
    min_y = np.maximum(0, np.floor(np.minimum(np.minimum(y0, y1), y2)).astype(np.int32))
    max_y = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(y0, y1), y2)).astype(np.int32))
    tris = np.nonzero(front & (min_x <= max_x) & (min_y <= max_y))[0]

    th, tw = tex_srgb.shape[0], tex_srgb.shape[1]
    tex_f = tex_srgb.astype(np.float32)
    zbuf = np.full((size, size), -1e9, dtype=np.float32)
    cbuf = np.empty((size, size, 3), dtype=np.float32)
    cbuf[:, :, 0], cbuf[:, :, 1], cbuf[:, :, 2] = bg_rgb

    u0, v0 = uv[i0, 0], uv[i0, 1]
    u1, v1 = uv[i1, 0], uv[i1, 1]
    u2, v2 = uv[i2, 0], uv[i2, 1]
    l0, l1, l2 = lit_v[i0], lit_v[i1], lit_v[i2]

    for t in tris:
        mx0, mx1 = int(min_x[t]), int(max_x[t])
        my0, my1 = int(min_y[t]), int(max_y[t])
        xs = np.arange(mx0, mx1 + 1, dtype=np.float32)[None, :]
        ys = np.arange(my0, my1 + 1, dtype=np.float32)[:, None]
        ia = float(1.0 / area[t])
        w0 = ((x1[t] - xs) * (y2[t] - ys) - (y1[t] - ys) * (x2[t] - xs)) * ia
        w1 = ((x2[t] - xs) * (y0[t] - ys) - (y2[t] - ys) * (x0[t] - xs)) * ia
        w2 = 1.0 - w0 - w1
        ins = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
        if not np.any(ins):
            continue
        zt = w0 * z0[t] + w1 * z1[t] + w2 * z2[t]
        sub_z = zbuf[my0 : my1 + 1, mx0 : mx1 + 1]
        upd = ins & (zt > sub_z)
        if not np.any(upd):
            continue
        sub_z[upd] = zt[upd]
        w0u, w1u, w2u = w0[upd], w1[upd], w2[upd]
        tu = np.clip(np.rint((w0u * u0[t] + w1u * u1[t] + w2u * u2[t]) * (tw - 1.0)).astype(np.int32), 0, tw - 1)
        tv = np.clip(np.rint((w0u * v0[t] + w1u * v1[t] + w2u * v2[t]) * (th - 1.0)).astype(np.int32), 0, th - 1)
        lu = (w0u * l0[t] + w1u * l1[t] + w2u * l2[t])[:, None]
        cbuf[my0 : my1 + 1, mx0 : mx1 + 1][upd] = tex_f[tv, tu] * lu

    return np.clip(np.rint(cbuf), 0, 255).astype(np.uint8)


def render_texture_proof(
    pos: np.ndarray,
    norm: np.ndarray,
    uv: np.ndarray,
    idx: np.ndarray,
    albedo_u8: np.ndarray,
    out_path: Path,
    stats_line: str,
    joints: dict[str, Any] | None = None,
) -> None:
    mins, maxs = pos.min(axis=0), pos.max(axis=0)
    center = (mins + maxs) * 0.5
    h_m = float(max(maxs[1] - mins[1], 0.5))
    ortho = h_m * 1.12
    joints = joints or {}

    def jpt(name: str, fallback: list[float]) -> np.ndarray:
        return np.asarray(joints.get(name, fallback), dtype=np.float64)

    head = jpt("head", [0.0, mins[1] + h_m * 0.89, 0.0])
    sh_l = jpt("l_shoulder", [0.18, mins[1] + h_m * 0.80, 0.0])
    el_l = jpt("l_elbow", [0.28, mins[1] + h_m * 0.64, 0.0])
    wr_l = jpt("l_wrist", [0.34, mins[1] + h_m * 0.50, 0.0])
    boots_ctr = np.array([0.0, mins[1] + h_m * 0.19, 0.0], dtype=np.float64)

    cell = 340
    hdr_h = 28
    lbl_h = 24
    row1 = [
        ("Delighted UV Atlas", None),
        ("Baked GLB Front (0 deg)", (center, ortho, 0.0, 4.0)),
        ("Baked GLB 3/4 (40 deg)", (center, ortho, 40.0, 6.0)),
        ("Baked GLB Back-3/4 (140 deg)", (center, ortho, 140.0, 6.0)),
        ("Baked GLB Back (180 deg)", (center, ortho, 180.0, 4.0)),
    ]
    row2 = [
        ("Face Front (1:1 GLB)", (head + np.array([0.0, 0.02, 0.0]), 0.42, 0.0, 4.0)),
        ("Face 3/4 (1:1 GLB)", (head + np.array([0.0, 0.02, 0.0]), 0.42, 32.0, 4.0)),
        ("Pauldron / Chest (1:1 GLB)", (sh_l + np.array([-0.06, -0.02, 0.0]), 0.50, 18.0, 6.0)),
        ("Arm / Bracer (1:1 GLB)", (0.5 * (el_l + wr_l), 0.42, 18.0, 4.0)),
        ("Boots / Legs (1:1 GLB)", (boots_ctr, 0.68, 16.0, 6.0)),
    ]
    row_h = lbl_h + cell
    sheet = Image.new("RGB", (cell * len(row1), hdr_h + row_h * 2), (24, 26, 32))
    draw = ImageDraw.Draw(sheet)
    draw.text((10, 7), stats_line, fill=(180, 235, 255))

    for ri, row in enumerate((row1, row2)):
        y_off = hdr_h + ri * row_h
        for ci, (label, spec) in enumerate(row):
            draw.text((ci * cell + 8, y_off + 4), label, fill=(240, 230, 200))
            if spec is None:
                thumb = Image.fromarray(albedo_u8, mode="RGB").resize((cell, cell), Image.Resampling.LANCZOS)
                sheet.paste(thumb, (ci * cell, y_off + lbl_h))
            else:
                tgt, o_scale, yaw, pitch = spec
                cam = make_ortho_camera(tgt, o_scale, yaw, pitch)
                img_u8 = _rasterize_textured_ortho(pos, norm, uv, idx, albedo_u8, cam, cell)
                sheet.paste(Image.fromarray(img_u8, mode="RGB"), (ci * cell, y_off + lbl_h))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path)


# ── Main Stage 3 pipeline entry point ────────────────────────────────────────

def bake_stage3_textured_glb(
    asset_dir: Path,
    tex_size: int = 2048,
    orm_size: int = 1024,
    delight_strength: float = 0.78,
    splat_reconcile: bool = False,
    layer_isolated: bool = False,
    seethrough_dirs: dict[int, Path] | None = None,
    landmark_anchor: bool = False,
    landmark_masks_dir: Path | None = None,
    landmark_crop: tuple[int, int, int, int] = (384, 16, 640, 272),
    isolate_ears: bool = True,
    drop_parts: list[str] | None = None,
    facepaint_image: Path | None = None,
    facepaint_masks_dir: Path | None = None,
    skip_edits: bool = False,
    erode_px: int = 2,
    out_dir: Path | None = None,
    blend_power: float = BODY_BLEND_POWER,
    face_blend_power: float = FACE_BLEND_POWER,
    facepaint_feather: float = 120.0,
    facepaint_views: list[tuple[float, Path, Path]] | None = None,
    facepaint_view_power: float = 20.0,
    facepaint_yaw_search: float = 20.0,
    facepaint_neck_fade: float = 0.12,
    facepaint_body_fade: float = 0.6,
    facepaint_body_floor: float = 0.6,
    bank_dir: Path | None = None,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    vdtm_dir = asset_dir / "orbit" / "vdtm"
    target_dir = out_dir if out_dir is not None else vdtm_dir
    target_dir.mkdir(parents=True, exist_ok=True)
    proxy_path = vdtm_dir / "proxy.glb"
    parts_path = vdtm_dir / "parametric_parts.json"
    guide_path = asset_dir / "orbit" / "guide" / "guide.json"
    bank_path = (bank_dir if bank_dir is not None else asset_dir / "orbit" / "bank") / "manifest.json"
    splat_dir = asset_dir / "orbit" / "splat"

    for req in (proxy_path, parts_path, guide_path, bank_path):
        if not req.is_file():
            raise FileNotFoundError(f"Stage 3 prerequisite missing: {req}")

    mesh = load_glb_full(proxy_path)
    pos = mesh["positions"].astype(np.float32)
    norm = mesh["normals"].astype(np.float32)
    col = mesh["colors"].astype(np.float32)
    faces = mesh["indices"].astype(np.int32)
    uv = mesh.get("uvs")
    if uv is None or len(uv) != len(pos):
        raise ValueError("proxy.glb is missing canonical TEXCOORD_0 UVs; re-run parahuman-proxy")

    parts_doc = json.loads(parts_path.read_text(encoding="utf-8"))
    head_joint = (parts_doc.get("joints") or {}).get("head")
    head_y = float(head_joint[1]) if head_joint and len(head_joint) >= 2 else None
    guide = json.loads(guide_path.read_text(encoding="utf-8"))
    bank = json.loads(bank_path.read_text(encoding="utf-8"))
    part_ranges = parts_doc.get("part_ranges", [])

    # Map every triangle to its part_ranges index for zero-bleed per-part inpainting & ORM assignment
    tri_part_idx = np.full(len(faces), -1, dtype=np.int32)
    for pid, pr in enumerate(part_ranges):
        ts, tc = int(pr["triStart"]), int(pr["triCount"])
        if tc > 0:
            tri_part_idx[ts : ts + tc] = pid

    world_pos, world_nrm, part_map, valid = rasterize_uv_gbuffer(pos, norm, uv, faces, tri_part_idx, size=tex_size)

    landmark_warps: dict[int, Any] | None = None
    landmark_meta: dict[str, Any] | None = None
    ear_texel_mask: np.ndarray | None = None
    ear_masks_2d: dict[int, np.ndarray] | None = None
    lm_dir = landmark_masks_dir
    if lm_dir is None and landmark_anchor:
        cand = asset_dir / "orbit" / "landmarks"
        if cand.is_dir():
            lm_dir = cand
    if lm_dir is not None and lm_dir.is_dir():
        from landmark_anchor import (
            extract_parahuman_ear_tris,
            load_view_ear_masks,
            load_view_landmark_warps,
        )

        landmark_warps, landmark_meta = load_view_landmark_warps(
            masks_dir=lm_dir,
            pos=pos,
            parts_doc=parts_doc,
            guide=guide,
            bank=bank,
            crop_box=landmark_crop,
        )
        if isolate_ears:
            ear_masks_2d = load_view_ear_masks(lm_dir, guide, bank, crop_box=landmark_crop)
            ear_tris = extract_parahuman_ear_tris(pos, faces, parts_doc)
            if ear_masks_2d and np.any(ear_tris):
                ear_faces = faces[ear_tris]
                _, _, _, ear_valid = rasterize_uv_gbuffer(
                    pos, norm, uv, ear_faces, np.zeros(len(ear_faces), dtype=np.int32), size=tex_size
                )
                ear_texel_mask = binary_fill_holes(ear_valid) & valid
                landmark_meta["ear_isolation"] = {
                    "ear_tris": int(ear_tris.sum()),
                    "ear_texels": int(ear_texel_mask.sum()),
                    "ear_mask_views": len(ear_masks_2d),
                }

    reconcile_meta: dict[str, Any] | None = None
    if layer_isolated:
        from layer_uv_bake import accumulate_layer_isolated_albedo

        st_map = dict(seethrough_dirs or {})
        st_default_root = asset_dir / "orbit" / "seethrough"
        if not st_map and st_default_root.is_dir():
            for sub in sorted(st_default_root.iterdir()):
                if sub.is_dir() and sub.name.startswith("v"):
                    try:
                        vi = int(sub.name[1:])
                        st_map[vi] = sub
                    except ValueError:
                        pass
        lin_raw, seen_mask, reconcile_meta = accumulate_layer_isolated_albedo(
            pos=pos,
            faces=faces,
            world_pos=world_pos,
            world_nrm=world_nrm,
            part_map=part_map,
            valid=valid,
            part_ranges=part_ranges,
            joints=parts_doc.get("joints", {}),
            guide=guide,
            bank=bank,
            bank_dir=bank_path.parent,
            seethrough_dirs_by_view=st_map,
            bilinear_sample_fn=_bilinear_sample,
        )
    elif splat_reconcile and (splat_dir / "splat_baked.npz").is_file():
        from splat_uv_reconcile import accumulate_splat_reconciled_albedo

        lin_raw, seen_mask, reconcile_meta = accumulate_splat_reconciled_albedo(
            world_pos=world_pos,
            world_nrm=world_nrm,
            part_map=part_map,
            valid=valid,
            guide=guide,
            bank=bank,
            guide_dir=guide_path.parent,
            bank_dir=bank_path.parent,
            splat_dir=splat_dir,
            clean_view_fn=_clean_view_for_bake,
            bilinear_sample_fn=_bilinear_sample,
        )
    else:
        lin_raw, seen_mask = accumulate_multiview_albedo(
            world_pos,
            world_nrm,
            valid,
            guide,
            bank,
            guide_path.parent,
            bank_path.parent,
            erode_px=erode_px,
            landmark_warps=landmark_warps,
            ear_texel_mask=ear_texel_mask,
            ear_masks_2d=ear_masks_2d,
            blend_power=blend_power,
            face_blend_power=face_blend_power,
            head_y=head_y,
        )

    valid_count = max(int(valid.sum()), 1)
    seen_ratio = float(seen_mask.sum()) / float(valid_count)
    atlas_fill = float(valid.mean())

    lin_filled, ao_map = inpaint_unseen_per_part(
        lin_raw, seen_mask, valid, part_map, part_ranges, col, ear_texel_mask=ear_texel_mask
    )
    # Soft 3px feather strictly along the ear-to-skull UV attachment seam so the isolated ear blends seamlessly
    if ear_texel_mask is not None and np.any(ear_texel_mask):
        ear_edge = ear_texel_mask ^ binary_erosion(ear_texel_mask, iterations=1)
        seam_band = binary_dilation(ear_edge, iterations=3) & valid
        if np.any(seam_band):
            sm_dist = distance_transform_edt(~ear_edge)
            w_seam = np.clip(1.0 - sm_dist[seam_band] / 4.0, 0.0, 1.0)[:, None].astype(np.float32) * 0.75
            blurred = np.stack([gaussian_filter(lin_filled[:, :, c], sigma=2.2) for c in range(3)], axis=-1)
            lin_filled[seam_band] = lin_filled[seam_band] * (1.0 - w_seam) + blurred[seam_band] * w_seam
    lin_delighted, delight_meta = delight_sh1_per_part(
        lin_filled, world_nrm, seen_mask, valid, part_map, strength=delight_strength
    )

    facepaint_meta: dict[str, Any] | None = None
    has_front = facepaint_image is not None and facepaint_image.is_file()
    if has_front or facepaint_views:
        fp_masks = facepaint_masks_dir if facepaint_masks_dir is not None else (facepaint_image.parent if has_front else None)
        from landmark_anchor import composite_facepaint_onto_atlas

        lin_delighted, facepaint_meta = composite_facepaint_onto_atlas(
            lin_atlas=lin_delighted,
            world_pos=world_pos,
            world_nrm=world_nrm,
            valid=valid,
            pos=pos,
            parts_doc=parts_doc,
            guide=guide,
            guide_dir=guide_path.parent,
            facepaint_image=facepaint_image if has_front else None,
            facepaint_masks_dir=fp_masks,
            srgb_to_linear_fn=srgb_to_linear,
            bilinear_sample_fn=_bilinear_sample,
            edge_feather_px=facepaint_feather,
            extra_views=facepaint_views,
            view_power=facepaint_view_power,
            yaw_search_deg=facepaint_yaw_search,
            neck_fade_m=facepaint_neck_fade,
            skin_mask=np.isin(part_map, [i for i, pr in enumerate(part_ranges) if pr.get("name") == "body.skin"]),
            body_grade_fade_m=facepaint_body_fade,
            body_grade_floor=facepaint_body_floor,
        )

    # Save pristine pre-edit base atlas so `studio texture edits apply/pop/toggle` stay non-destructive
    base_dil = dilate_rgb_with_mask(lin_delighted, valid, max_radius=40)
    base_srgb_u8 = np.clip(np.rint(linear_to_srgb(base_dil) * 255.0), 0, 255).astype(np.uint8)
    base_tex_path = target_dir / "texture_base.png"
    Image.fromarray(base_srgb_u8, mode="RGB").save(base_tex_path, format="PNG", optimize=True)

    # Replay non-destructive `texture_edits.json` edit stack automatically on regeneration
    edits_meta: dict[str, Any] | None = None
    if not skip_edits and (target_dir / "texture_edits.json").is_file():
        from texture_edits import apply_texture_edits

        lin_delighted, edits_meta = apply_texture_edits(
            lin_atlas=lin_delighted,
            world_pos=world_pos,
            world_nrm=world_nrm,
            part_map=part_map,
            valid=valid,
            pos=pos,
            faces=faces,
            uv=uv,
            parts_doc=parts_doc,
            vdtm_dir=target_dir,
        )

    albedo_dil = dilate_rgb_with_mask(lin_delighted, valid, max_radius=40)
    albedo_srgb_u8 = np.clip(np.rint(linear_to_srgb(albedo_dil) * 255.0), 0, 255).astype(np.uint8)
    orm_u8 = build_orm_atlas(part_map, valid, ao_map, part_ranges, out_size=orm_size)

    tex_path = target_dir / "texture.png"
    orm_path = target_dir / "orm.png"
    glb_path = target_dir / "textured.glb"
    proof_path = target_dir / "texture_proof.png"

    albedo_bio = io.BytesIO()
    Image.fromarray(albedo_srgb_u8, mode="RGB").save(albedo_bio, format="PNG", optimize=True)
    albedo_png_bytes = albedo_bio.getvalue()
    tex_path.write_bytes(albedo_png_bytes)

    orm_bio = io.BytesIO()
    Image.fromarray(orm_u8, mode="RGB").save(orm_bio, format="PNG", optimize=True)
    orm_png_bytes = orm_bio.getvalue()
    orm_path.write_bytes(orm_png_bytes)

    # Optionally strip floating mesh cards (e.g. hair.eyebrows) from the output GLB & proof while preserving proxy.glb
    drop_set = {s.strip() for s in (drop_parts or []) if s.strip()}
    export_faces = faces
    dropped_names: list[str] = []
    if drop_set:
        keep_tri = np.ones(len(faces), dtype=bool)
        for pr in part_ranges:
            pname = str(pr.get("name", ""))
            if pname in drop_set:
                ts, tc = int(pr["triStart"]), int(pr["triCount"])
                if tc > 0:
                    keep_tri[ts : ts + tc] = False
                    dropped_names.append(pname)
        if dropped_names:
            export_faces = faces[keep_tri]

    glb_bytes = assemble_textured_glb(
        proxy_path,
        albedo_png_bytes,
        orm_png_bytes,
        glb_path,
        parts_doc,
        keep_faces=export_faces if dropped_names else None,
    )

    elapsed = time.perf_counter() - t0
    if reconcile_meta and reconcile_meta.get("mode") == "layer-isolated-airbrush":
        tag = "Stage 3 Layer-Isolated Airbrush GLB"
    elif reconcile_meta:
        tag = "Stage 3+ Splat-Reconciled GLB"
    elif landmark_meta and landmark_meta.get("views_warped", 0) > 0:
        tag = f"Stage 3 Landmark-Anchored GLB (TPS {landmark_meta['views_warped']}v)"
    else:
        tag = "Stage 3 Baked PBR GLB"
    stats_line = (
        f"{tag} | {tex_size}px atlas | seen={seen_ratio * 100:.1f}% | "
        f"delight SH1=({delight_meta['sh1_x']:+.2f},{delight_meta['sh1_y']:+.2f},{delight_meta['sh1_z']:+.2f}) | "
        f"glb={glb_bytes / (1024 * 1024):.2f}MB | {elapsed:.1f}s"
    )
    render_texture_proof(pos, norm, uv, export_faces, albedo_srgb_u8, proof_path, stats_line, parts_doc.get("joints"))

    res: dict[str, Any] = {
        "ok": True,
        "textured_glb": str(glb_path),
        "texture_png": str(tex_path),
        "orm_png": str(orm_path),
        "texture_proof": str(proof_path),
        "glb_bytes": glb_bytes,
        "tex_size": tex_size,
        "bank_dir": str(bank_path.parent),
        "atlas_fill": round(atlas_fill, 4),
        "seen_coverage": round(seen_ratio, 4),
        "delight": delight_meta,
        "clips": ["idle", "walk", "jog"],
        "elapsed_s": round(elapsed, 2),
        "blend_power": {"body": blend_power, "face": face_blend_power, "head_y": head_y},
    }
    if dropped_names:
        res["dropped_parts"] = dropped_names
    if reconcile_meta is not None:
        res["reconcile"] = reconcile_meta
    if landmark_meta is not None:
        res["landmarks"] = landmark_meta
    if facepaint_meta is not None:
        res["facepaint"] = facepaint_meta
    if edits_meta is not None:
        res["edits"] = edits_meta
    return res


def main() -> None:
    p = argparse.ArgumentParser(description="Stage 3 canonical-UV texture baker, delighter, and animated GLB packager")
    p.add_argument("--in", dest="in_path", help="Legacy standalone mode: input RGBA UV atlas PNG to dilate")
    p.add_argument("--out", dest="out_path", help="Legacy standalone mode: output dilated PNG")
    p.add_argument("--asset-dir", help="Asset directory containing orbit/vdtm/proxy.glb + orbit/guide + orbit/bank")
    p.add_argument("--out-dir", help="Optional output directory override (defaults to <asset-dir>/orbit/vdtm)")
    p.add_argument("--size", type=int, default=2048, help="Albedo UV atlas resolution (default 2048)")
    p.add_argument("--orm-size", type=int, default=1024, help="ORM PBR map resolution (default 1024)")
    p.add_argument("--delight", type=float, default=0.78, help="SH1 directional delighting strength [0..1]")
    p.add_argument("--erode-px", type=int, default=2, help="Silhouette rim erosion pixels before sampling (default 2; use 4 for video turnarounds)")
    p.add_argument("--splat-reconcile", action="store_true", help="Enable Stage 3+ 3DGS-reconciled UV baking")
    p.add_argument("--layer-isolated", action="store_true", help="Enable layer-isolated airbrush stencil + SeeThrough UV baking")
    p.add_argument("--seethrough-root", help="Directory containing v000/, v002/, ... SeeThrough decomposed layer folders")
    p.add_argument("--landmark-anchor", action="store_true", help="Enable SAM 3.1 + Parahuman 3D TPS landmark locking (reads <asset-dir>/orbit/landmarks by default; on automatically when the face-landmarks stage has written landmarks.json there)")
    p.add_argument("--no-landmark-anchor", action="store_true", help="Bake without landmark locking even when <asset-dir>/orbit/landmarks/landmarks.json exists")
    p.add_argument("--landmark-masks-dir", help="Directory containing v{vi:03d}_{eyes,eyebrows,nose,mouth,ears}.png SAM 3.1 masks")
    p.add_argument("--landmark-crop", default=None, help="Head crop box x0,y0,x1,y1 on 1024px views used for SAM 3.1 masks (default: the crop recorded in orbit/landmarks/landmarks.json, else 384,16,640,272)")
    p.add_argument("--no-isolate-ears", action="store_true", help="Disable two-way 3D<->2D SAM 3.1 ear airbrush stencil when landmark anchoring")
    p.add_argument("--drop-parts", default="", help="Comma-separated mesh part names to strip from output GLB (e.g. hair.eyebrows)")
    p.add_argument("--facepaint-image", help="Optional arbitrary front face-paint portrait PNG to transfer via Similarity-TPS")
    p.add_argument("--facepaint-feather", type=float, default=120.0, help="Fade the face-paint portrait in over this many portrait pixels inside its own outline (default %(default)s; the old fade was 12, a hard seam on the temples)")
    p.add_argument("--facepaint-view", nargs=3, action="append", metavar=("YAW", "IMAGE", "MASKS_DIR"), help="Extra face-paint portrait painted from another angle (repeatable). YAW is approximate, positive shows the character's left side (nose toward image left); it is pinned from the best-fitting guide camera within --facepaint-yaw-search degrees")
    p.add_argument("--facepaint-yaw-search", type=float, default=20.0, help="Search guide cameras within this many degrees of each --facepaint-view YAW for the best landmark fit; 0 pins from YAW as given (default %(default)s)")
    p.add_argument("--facepaint-neck-fade", type=float, default=0.12, help="Metres below the chin line over which face paint fades out down the neck (default %(default)s)")
    p.add_argument("--facepaint-body-fade", type=float, default=0.6, help="Pull the baked skin's tone toward the face paint's skin (fine detail kept, cloth-coloured skin left alone): full within 0.2 m of the neck, fading over this many metres down the body (0 = off, default %(default)s)")
    p.add_argument("--facepaint-body-floor", type=float, default=0.6, help="Share of that skin grade kept beyond the fade, e.g. on hands and legs (default %(default)s)")
    p.add_argument("--facepaint-view-power", type=float, default=20.0, help="Where face-paint portraits overlap, weight each by facing**power toward its camera (default %(default)s)")
    p.add_argument("--facepaint-masks-dir", help="Directory of SAM 3.1 masks for --facepaint-image (defaults to image directory)")
    p.add_argument("--bank-dir", help="Orbit view bank to bake from (manifest.json + views/), absolute or relative to --asset-dir. Default: orbit/bank_nb3_clay -> orbit/bank_restyle -> orbit/bank; pass orbit/bank to bake from the original H3 views")
    p.add_argument("--blend-power", type=float, default=None, help=f"View blend sharpness below the neck: weight = facing ** N (default {BODY_BLEND_POWER:g} for 24-view banks, 24 for 8-view NB3 clay banks)")
    p.add_argument("--face-blend-power", type=float, default=None, help=f"View blend sharpness on the head (default {FACE_BLEND_POWER:g} for 24-view banks, 16 for 8-view NB3 clay banks)")
    p.add_argument("--skip-edits", action="store_true", help="Skip replaying orbit/vdtm/texture_edits.json after baking")
    p.add_argument("--radius", type=int, default=32, help="Legacy dilation radius")
    args = p.parse_args()

    # Legacy standalone RGBA gutter dilation mode
    if args.in_path:
        in_path = Path(args.in_path)
        out_path = Path(args.out_path) if args.out_path else in_path.with_name("baked.png")
        img = Image.open(in_path).convert("RGBA")
        dilated, coverage = dilate_atlas_rgba(np.asarray(img, dtype=np.uint8), max_radius=args.radius)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        Image.fromarray(dilated, mode="RGBA").save(out_path)
        print(json.dumps({"in": str(in_path), "out": str(out_path), "coverage": round(coverage, 4)}))
        return

    asset_dir = Path(args.asset_dir) if args.asset_dir else Path(".")
    st_dirs: dict[int, Path] | None = None
    if args.seethrough_root:
        st_dirs = {}
        root = Path(args.seethrough_root)
        if root.is_dir():
            for sub in sorted(root.iterdir()):
                if sub.is_dir():
                    name = sub.name
                    if name.startswith("seethrough_v"):
                        name = name[len("seethrough_"):]
                    if name.startswith("v"):
                        try:
                            st_dirs[int(name[1:])] = sub
                        except ValueError:
                            pass
    # The face-landmarks stage records the crop its masks were cut with; anchoring turns on by itself when it has run.
    lm_report: dict[str, Any] = {}
    lm_report_path = asset_dir / "orbit" / "landmarks" / "landmarks.json"
    if lm_report_path.is_file():
        lm_report = json.loads(lm_report_path.read_text())
    landmark_anchor = (args.landmark_anchor or bool(args.landmark_masks_dir) or bool(lm_report)) and not args.no_landmark_anchor
    if args.landmark_crop:
        crop_parts = [int(v.strip()) for v in args.landmark_crop.split(",")]
    elif not args.landmark_masks_dir and len(lm_report.get("crop", [])) == 4:
        crop_parts = [int(v) for v in lm_report["crop"]]
    else:
        crop_parts = [384, 16, 640, 272]
    crop_box = (crop_parts[0], crop_parts[1], crop_parts[2], crop_parts[3]) if len(crop_parts) == 4 else (384, 16, 640, 272)
    drop_list = [s.strip() for s in args.drop_parts.split(",") if s.strip()]
    if args.bank_dir:
        bank_dir = Path(args.bank_dir)
        bank_dir = bank_dir if bank_dir.is_absolute() else asset_dir / bank_dir
    elif (asset_dir / "orbit" / "bank_nb3_clay" / "manifest.json").is_file():
        bank_dir = asset_dir / "orbit" / "bank_nb3_clay"
    elif (asset_dir / "orbit" / "bank_restyle" / "manifest.json").is_file():
        bank_dir = asset_dir / "orbit" / "bank_restyle"
    else:
        bank_dir = asset_dir / "orbit" / "bank"

    # Pixel-locked NB3 clay banks already align to proxy.glb (~0.1-1px) and use 8-12 views:
    # skip stale H3 SAM3 landmarks unless --landmark-anchor was explicitly passed, and use
    # 45°/30°-appropriate blend powers unless explicitly overridden.
    bank_manifest: dict[str, Any] = {}
    if (bank_dir / "manifest.json").is_file():
        bank_manifest = json.loads((bank_dir / "manifest.json").read_text())
    is_nb3_clay = str(bank_manifest.get("generator", "")).startswith("gemini-nano-banana-3-clay")
    n_bank_views = len(bank_manifest.get("views", []))
    if is_nb3_clay and not args.landmark_anchor and not args.landmark_masks_dir:
        landmark_anchor = False
    blend_power = args.blend_power
    if blend_power is None:
        blend_power = (24.0 if n_bank_views <= 8 else 40.0) if is_nb3_clay else BODY_BLEND_POWER
    face_blend_power = args.face_blend_power
    if face_blend_power is None:
        face_blend_power = (16.0 if n_bank_views <= 8 else 24.0) if is_nb3_clay else FACE_BLEND_POWER

    res = bake_stage3_textured_glb(
        asset_dir=asset_dir,
        tex_size=args.size,
        orm_size=args.orm_size,
        delight_strength=args.delight,
        splat_reconcile=args.splat_reconcile,
        layer_isolated=args.layer_isolated,
        seethrough_dirs=st_dirs,
        landmark_anchor=landmark_anchor,
        landmark_masks_dir=Path(args.landmark_masks_dir) if args.landmark_masks_dir else None,
        landmark_crop=crop_box,
        isolate_ears=not args.no_isolate_ears,
        drop_parts=drop_list,
        facepaint_image=Path(args.facepaint_image) if args.facepaint_image else None,
        facepaint_masks_dir=Path(args.facepaint_masks_dir) if args.facepaint_masks_dir else None,
        skip_edits=args.skip_edits,
        erode_px=args.erode_px,
        out_dir=Path(args.out_dir) if args.out_dir else None,
        blend_power=blend_power,
        face_blend_power=face_blend_power,
        facepaint_feather=args.facepaint_feather,
        facepaint_views=[(float(y), Path(i), Path(m)) for y, i, m in (args.facepaint_view or [])] or None,
        facepaint_view_power=args.facepaint_view_power,
        facepaint_yaw_search=args.facepaint_yaw_search,
        facepaint_neck_fade=args.facepaint_neck_fade,
        facepaint_body_fade=args.facepaint_body_fade,
        facepaint_body_floor=args.facepaint_body_floor,
        bank_dir=bank_dir,
    )
    print(json.dumps(res))


if __name__ == "__main__":
    main()
