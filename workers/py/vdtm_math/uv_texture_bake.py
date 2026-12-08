"""Stage 3: Universal canonical-UV multi-view texture baker, directional delighter, ORM packer & animated GLB assembler.

Inputs (inside `--asset-dir`):
  - `orbit/vdtm/proxy.glb` + `orbit/vdtm/parametric_parts.json` (canonical non-overlapping UVs, 14-bone skeleton)
  - `orbit/guide/guide.json` + `orbit/guide/depth16/d_*.png` (calibrated ortho cameras + 16-bit rest depth)
  - `orbit/bank/manifest.json` + `orbit/bank/views/v_*.png` (cutout H3 orbit views)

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
from scipy.ndimage import binary_erosion, distance_transform_edt, gaussian_filter, maximum_filter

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


def accumulate_multiview_albedo(
    world_pos: np.ndarray,
    world_nrm: np.ndarray,
    valid: np.ndarray,
    guide: dict[str, Any],
    bank: dict[str, Any],
    guide_dir: Path,
    bank_dir: Path,
    depth_tol: float = 0.022,
) -> tuple[np.ndarray, np.ndarray]:
    """Project all valid UV texels into all calibrated orbit views and blend linear RGB.

    Returns:
      lin_atlas: (H, W, 3) float32 accumulated linear albedo (0 where unseen)
      seen_mask: (H, W) bool (True where at least one unoccluded view observed the texel)
    """
    ys, xs = np.nonzero(valid)
    P = world_pos[ys, xs]  # (M, 3)
    N = world_nrm[ys, xs]  # (M, 3)
    M = len(P)

    best1_rgb = np.zeros((M, 3), dtype=np.float32)
    best1_w = np.zeros((M,), dtype=np.float64)
    best2_rgb = np.zeros((M, 3), dtype=np.float32)
    best2_w = np.zeros((M,), dtype=np.float64)

    cams_by_frame = {int(c["frame"]): c for c in guide["cameras"]}
    z_min = float(guide["z_min"])
    z_max = float(guide["z_max"])
    z_span = max(z_max - z_min, 1e-4)

    chunk = 262144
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
        lin_img, solid_mask, dist_in = _clean_view_for_bake(rgba, erode_px=2)
        d16 = np.asarray(Image.open(d_path), dtype=np.uint16)
        dh, dw = d16.shape[0], d16.shape[1]
        vh, vw = rgba.shape[0], rgba.shape[1]

        # Rest depth map in world z_proj units; maximum_filter catches foreground occluder silhouettes (1px guard)
        z_map = np.where(d16 > 0, z_min + (d16.astype(np.float32) / 65535.0) * z_span, -1e6)
        z_max3 = maximum_filter(z_map, size=3)

        right = np.asarray(cam["right"], dtype=np.float32)
        up = np.asarray(cam["up"], dtype=np.float32)
        v_dir = np.asarray(cam["v_to_cam"], dtype=np.float32)
        loc = np.asarray(cam["location"], dtype=np.float32)
        tgt = np.asarray(cam["target"], dtype=np.float32)
        ortho = float(cam["ortho_scale"])
        yaw = float(cam.get("yaw_deg", 0.0))
        front_boost = 1.35 if (abs(yaw) < 1.0 or abs(yaw - 360.0) < 1.0) else 1.0

        loc_r = float(loc @ right)
        loc_u = float(loc @ up)
        tgt_v = float(tgt @ v_dir)

        for start in range(0, M, chunk):
            end = min(start + chunk, M)
            Pc = P[start:end]
            Nc = N[start:end]

            facing = Nc @ v_dir
            keep = facing > 0.18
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

            vx = np.clip(np.rint(u_full * (vw - 1.0)).astype(np.int32), 0, vw - 1)
            vy = np.clip(np.rint(v_full * (vh - 1.0)).astype(np.int32), 0, vh - 1)
            in_sil = solid_mask[vy, vx]
            if not np.any(in_sil):
                continue

            idx_k = idx_k[in_sil]
            fk = fk[in_sil]
            u_full = u_full[in_sil]
            v_full = v_full[in_sil]
            vx = vx[in_sil]
            vy = vy[in_sil]

            # Downweight grazing silhouette edge pixels (within 3px of cutout rim) so interior views win cleanly.
            # Top-2 sharp-cone selection (facing^12) prevents 5-6 view averaging blur across slight per-angle drift.
            edge_w = np.clip((dist_in[vy, vx] - 1.0) / 3.0, 0.04, 1.0)
            w = (fk.astype(np.float64) ** 12) * edge_w.astype(np.float64) * front_boost
            rgb_s = _bilinear_sample(lin_img, u_full, v_full).astype(np.float32)

            gi = start + idx_k
            gt1 = w > best1_w[gi]
            if np.any(gt1):
                g1 = gi[gt1]
                best2_w[g1] = best1_w[g1]
                best2_rgb[g1] = best1_rgb[g1]
                best1_w[g1] = w[gt1]
                best1_rgb[g1] = rgb_s[gt1]
            rem = ~gt1
            if np.any(rem):
                gr = gi[rem]
                wr = w[rem]
                gt2 = wr > best2_w[gr]
                if np.any(gt2):
                    g2 = gr[gt2]
                    best2_w[g2] = wr[gt2]
                    best2_rgb[g2] = rgb_s[rem][gt2]

    H, W = valid.shape
    lin_atlas = np.zeros((H, W, 3), dtype=np.float32)
    seen_mask = np.zeros((H, W), dtype=bool)
    has = best1_w > 1e-12
    if np.any(has):
        w1 = best1_w[has]
        # Only blend the 2nd-best view when it is genuinely competitive (within 4x of best1), keeping head-on features crisp
        w2 = np.where(best2_w[has] >= 0.25 * w1, best2_w[has], 0.0)
        wsum = np.maximum(w1 + w2, 1e-12)
        avg = (
            (w1[:, None] * best1_rgb[has].astype(np.float64) + w2[:, None] * best2_rgb[has].astype(np.float64))
            / wsum[:, None]
        ).astype(np.float32)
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
) -> tuple[np.ndarray, np.ndarray]:
    """Fill unseen texels strictly from their own part's nearest seen texels (zero cross-part bleed).

    Returns:
      filled_lin: (H, W, 3) float32 linear albedo with all valid texels populated
      ao_map:     (H, W) float32 subtle geometric cavity AO (1.0 exposed, ~0.72 unseen crevice)
    """
    out = lin_atlas.copy()
    ao_map = np.ones(valid.shape, dtype=np.float32)
    unseen_valid = valid & (~seen_mask)
    ao_map[unseen_valid] = 0.72

    for pid, pr in enumerate(part_ranges):
        p_valid = part_map == pid
        if not np.any(p_valid):
            continue
        p_unseen = p_valid & (~seen_mask)
        if not np.any(p_unseen):
            continue
        p_seen = p_valid & seen_mask
        if np.any(p_seen):
            # Restrict EDT to the part's tight bounding box for speed (< 15ms per part!)
            ry, rx = np.nonzero(p_valid)
            y0, y1 = int(ry.min()), int(ry.max()) + 1
            x0, x1 = int(rx.min()), int(rx.max()) + 1
            sub_seen = p_seen[y0:y1, x0:x1]
            sub_unseen = p_unseen[y0:y1, x0:x1]
            dist, idx = distance_transform_edt(~sub_seen, return_indices=True)
            sub_out = out[y0:y1, x0:x1]
            donor_rgb = sub_out[idx[0][sub_unseen], idx[1][sub_unseen]]
            # Subtle cavity darkening proportional to distance into unseen fold (armpits, inner armor walls)
            shade = np.clip(1.0 - 0.18 * np.minimum(dist[sub_unseen] / 18.0, 1.0), 0.76, 1.0)[:, None]
            sub_out[sub_unseen] = donor_rgb * shade.astype(np.float32)
        else:
            # Fallback to part's proxy vertex color darkened for hidden interior cap/pocket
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

    # Strip COLOR_0 on every mesh primitive so dark mannequin vertex colors never darken baseColorTexture
    for mesh in doc.get("meshes", []):
        for prim in mesh.get("primitives", []):
            prim.get("attributes", {}).pop("COLOR_0", None)
            prim["material"] = 0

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
    out_dir: Path | None = None,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    vdtm_dir = asset_dir / "orbit" / "vdtm"
    target_dir = out_dir if out_dir is not None else vdtm_dir
    target_dir.mkdir(parents=True, exist_ok=True)
    proxy_path = vdtm_dir / "proxy.glb"
    parts_path = vdtm_dir / "parametric_parts.json"
    guide_path = asset_dir / "orbit" / "guide" / "guide.json"
    bank_path = asset_dir / "orbit" / "bank" / "manifest.json"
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
            world_pos, world_nrm, valid, guide, bank, guide_path.parent, bank_path.parent
        )

    valid_count = max(int(valid.sum()), 1)
    seen_ratio = float(seen_mask.sum()) / float(valid_count)
    atlas_fill = float(valid.mean())

    lin_filled, ao_map = inpaint_unseen_per_part(lin_raw, seen_mask, valid, part_map, part_ranges, col)
    lin_delighted, delight_meta = delight_sh1_per_part(
        lin_filled, world_nrm, seen_mask, valid, part_map, strength=delight_strength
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

    glb_bytes = assemble_textured_glb(proxy_path, albedo_png_bytes, orm_png_bytes, glb_path, parts_doc)

    elapsed = time.perf_counter() - t0
    if reconcile_meta and reconcile_meta.get("mode") == "layer-isolated-airbrush":
        tag = "Stage 3 Layer-Isolated Airbrush GLB"
    elif reconcile_meta:
        tag = "Stage 3+ Splat-Reconciled GLB"
    else:
        tag = "Stage 3 Baked PBR GLB"
    stats_line = (
        f"{tag} | {tex_size}px atlas | seen={seen_ratio * 100:.1f}% | "
        f"delight SH1=({delight_meta['sh1_x']:+.2f},{delight_meta['sh1_y']:+.2f},{delight_meta['sh1_z']:+.2f}) | "
        f"glb={glb_bytes / (1024 * 1024):.2f}MB | {elapsed:.1f}s"
    )
    render_texture_proof(pos, norm, uv, faces, albedo_srgb_u8, proof_path, stats_line, parts_doc.get("joints"))

    res: dict[str, Any] = {
        "ok": True,
        "textured_glb": str(glb_path),
        "texture_png": str(tex_path),
        "orm_png": str(orm_path),
        "texture_proof": str(proof_path),
        "glb_bytes": glb_bytes,
        "tex_size": tex_size,
        "atlas_fill": round(atlas_fill, 4),
        "seen_coverage": round(seen_ratio, 4),
        "delight": delight_meta,
        "clips": ["idle", "walk", "jog"],
        "elapsed_s": round(elapsed, 2),
    }
    if reconcile_meta is not None:
        res["reconcile"] = reconcile_meta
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
    p.add_argument("--splat-reconcile", action="store_true", help="Enable Stage 3+ 3DGS-reconciled UV baking")
    p.add_argument("--layer-isolated", action="store_true", help="Enable layer-isolated airbrush stencil + SeeThrough UV baking")
    p.add_argument("--seethrough-root", help="Directory containing v000/, v002/, ... SeeThrough decomposed layer folders")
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
    res = bake_stage3_textured_glb(
        asset_dir=asset_dir,
        tex_size=args.size,
        orm_size=args.orm_size,
        delight_strength=args.delight,
        splat_reconcile=args.splat_reconcile,
        layer_isolated=args.layer_isolated,
        seethrough_dirs=st_dirs,
        out_dir=Path(args.out_dir) if args.out_dir else None,
    )
    print(json.dumps(res))


if __name__ == "__main__":
    main()
