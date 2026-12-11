#!/usr/bin/env python3
"""Procedural post-drape stylized cloth texture painter (zero API cost).

Reads a draped character proxy (`orbit/vdtm/proxy.glb` + `parametric_parts.json`),
analyzes one draped cloth garment (e.g. `garment.trousers`, `garment.tunic`,
`garment.breeches`, `garment.skirt`, `garment.cloak`) directly from its post-NeDO
3D geometry and canonical sewing-panel UVs:
  - Concave fold valleys & convex ridges (welded umbrella curvature)
  - Multi-layer cavity occlusion (inner thighs, knee hollows, under-hem shadow)
  - True sewing seams (UV-boundary / 3D-welded edges = inseam, outseam, crotch, side seams)
  - Garment rims (open 3D edges = hem, waistband, cuffs)
and paints an authored stylized cloth texture (hue-shifted shadow ramp, faint fold
crease lines, stitched inseam/outseam emphasis, woven fabric grain, and optional
Amiga/VGA stepped Bayer pixel-art crunch) into canonical [0, 1]^2 garment UVs.
"""
from __future__ import annotations

import argparse
import colorsys
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import distance_transform_edt, gaussian_filter

import orbit_guide


BAYER_4X4 = (
    np.array(
        [
            [0, 8, 2, 10],
            [12, 4, 14, 6],
            [3, 11, 1, 9],
            [15, 7, 13, 5],
        ],
        dtype=np.float32,
    )
    / 16.0
    - 0.5
)


def hex_to_rgb01(hex_color: str) -> tuple[float, float, float]:
    s = hex_color.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) != 6:
        raise ValueError(f"Invalid hex color: {hex_color}")
    return int(s[0:2], 16) / 255.0, int(s[2:4], 16) / 255.0, int(s[4:6], 16) / 255.0


def build_hue_shifted_ramp(base_hex: str, n_stops: int = 6) -> np.ndarray:
    """Build a Mark Ferrari / late-Amiga hue-shifted cloth ramp from dark cool shadow to warm highlight."""
    r, g, b = hex_to_rgb01(base_hex)
    h, s, v = colorsys.rgb_to_hsv(r, g, b)

    # Shift shadows subtly toward cool violet/blue (h ~ 0.68) and highlights slightly warmer
    def shift_hue(h0: float, target: float, amt: float) -> float:
        dh = ((target - h0 + 0.5) % 1.0) - 0.5
        return (h0 + dh * amt) % 1.0

    # 6 stops: [0]=deepest seam/crease line, [1]=deep fold shadow, [2]=shadow, [3]=base, [4]=lit, [5]=highlight
    specs = [
        (shift_hue(h, 0.70, 0.26), min(1.0, s * 1.15 + 0.04), max(0.08, v * 0.40)),
        (shift_hue(h, 0.68, 0.18), min(1.0, s * 1.12 + 0.02), max(0.11, v * 0.60)),
        (shift_hue(h, 0.66, 0.09), min(1.0, s * 1.05), max(0.15, v * 0.82)),
        (h, s, v),
        (shift_hue(h, 0.10, 0.07), max(0.0, s * 0.92), min(0.94, v * 1.18 + 0.02)),
        (shift_hue(h, 0.12, 0.14), max(0.0, s * 0.80), min(0.98, v * 1.38 + 0.05)),
    ]
    cols = [colorsys.hsv_to_rgb(hh, ss, vv) for hh, ss, vv in specs]
    ramp = np.asarray(cols, dtype=np.float32)
    if n_stops == len(ramp):
        return ramp
    t_old = np.linspace(0.0, 1.0, len(ramp))
    t_new = np.linspace(0.0, 1.0, n_stops)
    return np.stack([np.interp(t_new, t_old, ramp[:, c]) for c in range(3)], axis=1).astype(np.float32)


def compute_welded_curvature_and_ao(
    g_pos: np.ndarray,
    g_nrm: np.ndarray,
    g_faces: np.ndarray,
    occluder_pts: np.ndarray | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Return per-vertex (valley, ridge, form_light, ao, weld_ids) on the draped garment."""
    nv = len(g_pos)
    # Weld coincident 3D vertices across UV seams so curvature never hallucinates seam cliffs
    remap: dict[tuple[int, int, int], int] = {}
    weld_id = np.empty(nv, dtype=np.int32)
    w_pos_list: list[np.ndarray] = []
    for i in range(nv):
        p = g_pos[i]
        k = (int(round(float(p[0]) * 4000)), int(round(float(p[1]) * 4000)), int(round(float(p[2]) * 4000)))
        wid = remap.get(k)
        if wid is None:
            wid = len(w_pos_list)
            remap[k] = wid
            w_pos_list.append(p)
        weld_id[i] = wid
    nw = len(w_pos_list)
    w_pos = np.asarray(w_pos_list, dtype=np.float32)

    # Welded smooth normals & umbrella Laplacian
    wf = weld_id[g_faces]
    w_nrm = np.zeros((nw, 3), dtype=np.float32)
    fn = np.cross(w_pos[wf[:, 1]] - w_pos[wf[:, 0]], w_pos[wf[:, 2]] - w_pos[wf[:, 0]])
    np.add.at(w_nrm, wf[:, 0], fn)
    np.add.at(w_nrm, wf[:, 1], fn)
    np.add.at(w_nrm, wf[:, 2], fn)
    w_nrm /= np.maximum(np.linalg.norm(w_nrm, axis=1, keepdims=True), 1e-8)

    # Multi-scale curvature: 1-ring (crisp fold lines) + 3-ring smoothed (broad drape folds)
    def laplacian_smooth(pts: np.ndarray, iters: int) -> np.ndarray:
        cur = pts.copy()
        for _ in range(iters):
            acc = np.zeros_like(cur)
            cnt = np.zeros(nw, dtype=np.float32)
            for a, b in ((0, 1), (1, 2), (2, 0)):
                np.add.at(acc, wf[:, a], cur[wf[:, b]])
                np.add.at(cnt, wf[:, a], 1.0)
                np.add.at(acc, wf[:, b], cur[wf[:, a]])
                np.add.at(cnt, wf[:, b], 1.0)
            cur = acc / np.maximum(cnt[:, None], 1.0)
        return cur

    s1 = laplacian_smooth(w_pos, 1)
    s4 = laplacian_smooth(w_pos, 4)
    # Positive dot((smooth - pos), normal) => vertex sits inside a concave fold valley!
    c_fine = ((s1 - w_pos) * w_nrm).sum(axis=1)
    c_broad = ((s4 - w_pos) * w_nrm).sum(axis=1)
    curv = c_fine * 0.55 + c_broad * 0.45

    pos_vals = np.maximum(curv, 0.0)
    neg_vals = np.maximum(-curv, 0.0)
    p90_v = float(np.percentile(pos_vals, 92)) if np.any(pos_vals > 0) else 1e-4
    p90_r = float(np.percentile(neg_vals, 92)) if np.any(neg_vals > 0) else 1e-4
    w_valley = np.clip(pos_vals / max(p90_v, 1e-4), 0.0, 1.5)
    w_ridge = np.clip(neg_vals / max(p90_r, 1e-4), 0.0, 1.5)

    # Symmetric front/back studio form light (top-lit + gentle side roll-off)
    w_light = np.clip(0.50 + 0.34 * w_nrm[:, 1] + 0.20 * np.abs(w_nrm[:, 2]) - 0.08 * np.abs(w_nrm[:, 0]), 0.0, 1.0)

    # Fast geometric cavity AO: inner-leg proximity + overlying upper-garment shadow (e.g. tunic hem over trousers)
    w_ao = np.ones(nw, dtype=np.float32)
    # Self-proximity across opposite sides (inner thighs, crotch, armpit folds)
    # Downsample to <= 1200 reference points for fast exact vectorized distance
    stride = max(1, nw // 900)
    ref_p = w_pos[::stride]
    ref_n = w_nrm[::stride]
    for start in range(0, nw, 512):
        end = min(nw, start + 512)
        diff = ref_p[None, :, :] - w_pos[start:end, None, :]  # (B, R, 3)
        d2 = (diff * diff).sum(axis=2)
        # Only count facing/opposing surfaces in front of vertex normal within 14cm (e.g. opposite inner thigh)
        dot_f = (diff * w_nrm[start:end, None, :]).sum(axis=2)
        dot_n = (ref_n[None, :, :] * w_nrm[start:end, None, :]).sum(axis=2)
        near_opp = (d2 > 0.0004) & (d2 < 0.14 * 0.14) & (dot_f > 0.01) & (dot_n < 0.2)
        dist = np.sqrt(np.maximum(d2, 1e-6))
        occ = np.where(near_opp, (1.0 - dist / 0.14) * np.clip(dot_f / dist, 0.0, 1.0), 0.0)
        w_ao[start:end] -= np.clip(occ.mean(axis=1) * 2.8, 0.0, 0.45)

    if occluder_pts is not None and len(occluder_pts) > 0:
        occ_stride = max(1, len(occluder_pts) // 1200)
        op = occluder_pts[::occ_stride]
        for start in range(0, nw, 512):
            end = min(nw, start + 512)
            diff = op[None, :, :] - w_pos[start:end, None, :]
            d2 = (diff * diff).sum(axis=2)
            # Shadow cast by overlying garment above or outside this surface (e.g. tunic hem over trousers)
            above_or_out = (diff[:, :, 1] > -0.015) & (d2 < 0.065 * 0.065)
            if np.any(above_or_out):
                min_d = np.sqrt(np.where(above_or_out, d2, 1.0).min(axis=1))
                shad = np.clip((0.065 - min_d) / 0.055, 0.0, 1.0) * 0.36
                w_ao[start:end] -= shad

    w_ao = np.clip(w_ao, 0.28, 1.0)
    return w_valley[weld_id], w_ridge[weld_id], w_light[weld_id], w_ao[weld_id], weld_id


def detect_uv_seams_and_rims(g_faces: np.ndarray, weld_id: np.ndarray) -> tuple[list[tuple[int, int]], list[tuple[int, int]]]:
    """Split UV-boundary edges into true sewing seams (welded in 3D) vs open rims (open in 3D)."""
    uv_edge_cnt: dict[tuple[int, int], int] = {}
    w3_edge_cnt: dict[tuple[int, int], int] = {}
    for f in g_faces:
        a, b, c = int(f[0]), int(f[1]), int(f[2])
        for u, v in ((a, b), (b, c), (c, a)):
            ek = (u, v) if u < v else (v, u)
            uv_edge_cnt[ek] = uv_edge_cnt.get(ek, 0) + 1
            wa, wb = int(weld_id[u]), int(weld_id[v])
            wk = (wa, wb) if wa < wb else (wb, wa)
            w3_edge_cnt[wk] = w3_edge_cnt.get(wk, 0) + 1

    seams: list[tuple[int, int]] = []
    rims: list[tuple[int, int]] = []
    for (u, v), cnt in uv_edge_cnt.items():
        if cnt != 1:
            continue
        wa, wb = int(weld_id[u]), int(weld_id[v])
        wk = (wa, wb) if wa < wb else (wb, wa)
        if w3_edge_cnt.get(wk, 0) >= 2:
            seams.append((u, v))
        else:
            rims.append((u, v))
    return seams, rims


def rasterize_uv_fields(
    g_uv: np.ndarray,
    g_faces: np.ndarray,
    fields: np.ndarray,
    size: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Rasterize per-vertex float fields (N, C) into a (size, size, C) UV image + valid mask."""
    c_dim = fields.shape[1]
    out = np.zeros((size, size, c_dim), dtype=np.float32)
    mask = np.zeros((size, size), dtype=bool)

    px = g_uv[:, 0] * (size - 1)
    py = g_uv[:, 1] * (size - 1)

    for f in g_faces:
        i0, i1, i2 = int(f[0]), int(f[1]), int(f[2])
        x0, y0 = px[i0], py[i0]
        x1, y1 = px[i1], py[i1]
        x2, y2 = px[i2], py[i2]
        area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
        if abs(area) < 1e-4:
            continue
        mx0 = max(0, int(np.floor(min(x0, x1, x2))))
        mx1 = min(size - 1, int(np.ceil(max(x0, x1, x2))))
        my0 = max(0, int(np.floor(min(y0, y1, y2))))
        my1 = min(size - 1, int(np.ceil(max(y0, y1, y2))))
        if mx1 < mx0 or my1 < my0:
            continue
        xs = np.arange(mx0, mx1 + 1, dtype=np.float32)[None, :]
        ys = np.arange(my0, my1 + 1, dtype=np.float32)[:, None]
        inv_a = 1.0 / area
        w0 = ((x1 - xs) * (y2 - ys) - (y1 - ys) * (x2 - xs)) * inv_a
        w1 = ((x2 - xs) * (y0 - ys) - (y2 - ys) * (x0 - xs)) * inv_a
        w2 = 1.0 - w0 - w1
        ins = (w0 >= -1e-3) & (w1 >= -1e-3) & (w2 >= -1e-3)
        if not np.any(ins):
            continue
        vals = (
            w0[ins, None] * fields[i0][None, :]
            + w1[ins, None] * fields[i1][None, :]
            + w2[ins, None] * fields[i2][None, :]
        )
        sub_out = out[my0 : my1 + 1, mx0 : mx1 + 1]
        sub_mask = mask[my0 : my1 + 1, mx0 : mx1 + 1]
        sub_out[ins] = vals
        sub_mask[ins] = True
    return out, mask


def dilate_rgb_bleed(rgb: np.ndarray, mask: np.ndarray, radius: int = 12) -> np.ndarray:
    """Nearest-neighbor UV gutter dilation so mipmaps & UV seams never bleed black."""
    if mask.all() or not mask.any():
        return rgb
    dist, indices = distance_transform_edt(~mask, return_indices=True)
    filled = rgb[indices[0], indices[1]]
    out = np.where(mask[:, :, None], rgb, filled)
    return out


def paint_draped_garment(
    asset_dir: Path,
    part_name: str,
    base_color: str,
    style: str = "amiga-pixel",
    size: int = 1024,
    pixel_grid: int = 384,
    seed: int = 42,
    out_canonical: Path | None = None,
    out_atlas_patch: Path | None = None,
) -> dict:
    parts_doc = json.loads((asset_dir / "orbit" / "vdtm" / "parametric_parts.json").read_text(encoding="utf-8"))
    proxy_glb = asset_dir / "orbit" / "vdtm" / "proxy.glb"
    mesh = orbit_guide.load_glb_full(proxy_glb)
    pos = mesh["positions"]
    nrm = mesh["normals"]
    uv = mesh["uvs"]
    faces = mesh["indices"]

    pr = next((p for p in parts_doc["part_ranges"] if p["name"] == part_name), None)
    if pr is None:
        raise ValueError(f"Part {part_name!r} not found in parametric_parts.json")

    vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
    ts, tc = int(pr["triStart"]), int(pr["triCount"])
    g_pos = pos[vs : vs + vc]
    g_nrm = nrm[vs : vs + vc]
    g_uv_atlas = uv[vs : vs + vc]
    g_faces = faces[ts : ts + tc] - vs

    # Unpack packed atlas UVs back to canonical garment [0, 1]^2 sewing-panel layout!
    uv_rect = pr.get("uvRect", [0.0, 0.0, 1.0, 1.0])
    uv_src = pr.get("uvSource", [0.0, 0.0, 1.0, 1.0])
    u0, v0, u1, v1 = [float(x) for x in uv_rect]
    su0, sv0, su1, sv1 = [float(x) for x in uv_src]
    g_uv_canon = np.empty_like(g_uv_atlas, dtype=np.float32)
    g_uv_canon[:, 0] = np.clip((g_uv_atlas[:, 0] - u0) / max(u1 - u0, 1e-6), 0.0, 1.0) * (su1 - su0) + su0
    g_uv_canon[:, 1] = np.clip((g_uv_atlas[:, 1] - v0) / max(v1 - v0, 1e-6), 0.0, 1.0) * (sv1 - sv0) + sv0

    # Collect overlying garments (e.g. tunic/belt over trousers) as AO occluders
    occ_list = []
    if pr.get("garmentName") == "bottom":
        for other in parts_doc["part_ranges"]:
            if other.get("garmentName") in ("top", "belt", "cloak", "tabard"):
                ovs, ovc = int(other["vertStart"]), int(other["vertCount"])
                if ovc > 0:
                    occ_list.append(pos[ovs : ovs + ovc])
    occluders = np.concatenate(occ_list, axis=0) if occ_list else None

    valley, ridge, form_light, ao, weld_id = compute_welded_curvature_and_ao(g_pos, g_nrm, g_faces, occluders)
    seams, rims = detect_uv_seams_and_rims(g_faces, weld_id)

    # Render at crisp pixel grid when style == amiga-pixel, then nearest-upscale to final size
    work_sz = pixel_grid if style == "amiga-pixel" else size
    vert_fields = np.stack([valley, ridge, form_light, ao], axis=1).astype(np.float32)
    f_img, mask = rasterize_uv_fields(g_uv_canon, g_faces, vert_fields, work_sz)

    # Rasterize true sewing seams (inseam / outseam / crotch) & open rims (hem / waistband)
    seam_im = Image.new("L", (work_sz, work_sz), 0)
    rim_im = Image.new("L", (work_sz, work_sz), 0)
    sd = ImageDraw.Draw(seam_im)
    rd = ImageDraw.Draw(rim_im)
    for u_i, v_i in seams:
        p0 = (float(g_uv_canon[u_i, 0] * (work_sz - 1)), float(g_uv_canon[u_i, 1] * (work_sz - 1)))
        p1 = (float(g_uv_canon[v_i, 0] * (work_sz - 1)), float(g_uv_canon[v_i, 1] * (work_sz - 1)))
        sd.line([p0, p1], fill=255, width=1)
    for u_i, v_i in rims:
        p0 = (float(g_uv_canon[u_i, 0] * (work_sz - 1)), float(g_uv_canon[u_i, 1] * (work_sz - 1)))
        p1 = (float(g_uv_canon[v_i, 0] * (work_sz - 1)), float(g_uv_canon[v_i, 1] * (work_sz - 1)))
        rd.line([p0, p1], fill=255, width=1)

    seam_dist = distance_transform_edt(np.asarray(seam_im) == 0)
    rim_dist = distance_transform_edt(np.asarray(rim_im) == 0)

    # Authored seam shadow + crisp double-stitch accent along inseams/outseams
    seam_shadow = np.exp(-((seam_dist / max(1.8, work_sz * 0.0085)) ** 2)).astype(np.float32)
    seam_line = (seam_dist <= max(1.0, work_sz * 0.0032)).astype(np.float32)
    stitch_offset = max(2.2, work_sz * 0.0075)
    stitch_band = np.exp(-(((seam_dist - stitch_offset) / 0.85) ** 2)).astype(np.float32)
    # Dashed stitch pattern along UV axis
    yy, xx = np.mgrid[0:work_sz, 0:work_sz]
    stitch_dash = (((xx + yy) // max(1, work_sz // 192)) % 2 == 0).astype(np.float32)
    rim_line = np.exp(-((rim_dist / max(1.6, work_sz * 0.006)) ** 2)).astype(np.float32)

    # Gently relax curvature fields in UV space so draped folds read as graceful painterly strokes
    # rather than jagged per-triangle blobs.
    sig_curv = max(1.2, work_sz * 0.0055)
    mask_f = mask.astype(np.float32)
    den = np.maximum(gaussian_filter(mask_f, sigma=sig_curv), 1e-4)
    val_m = np.clip(gaussian_filter(f_img[:, :, 0] * mask_f, sigma=sig_curv) / den, 0.0, 1.4)
    rid_m = np.clip(gaussian_filter(f_img[:, :, 1] * mask_f, sigma=sig_curv) / den, 0.0, 1.4)
    lit_m = np.clip(gaussian_filter(f_img[:, :, 2] * mask_f, sigma=sig_curv) / den, 0.0, 1.0)
    ao_m = np.clip(gaussian_filter(f_img[:, :, 3] * mask_f, sigma=sig_curv) / den, 0.25, 1.0)

    # Subtle woven cloth micro-grain (cross-hatch twill) + gentle painterly value drift
    rng = np.random.default_rng(seed)
    weave = (((xx % 2 == 0) ^ (yy % 2 == 0)).astype(np.float32) - 0.5) * 0.04
    drift = gaussian_filter(rng.normal(0.0, 1.0, (work_sz, work_sz)).astype(np.float32), sigma=max(2.0, work_sz * 0.022))
    drift = (drift / max(float(np.std(drift)), 1e-5)) * 0.028

    # Combine fields into unified tonal shade scalar in [0, 1]
    # Emphasizes draped fold shadows, cavity AO, and delicate authored inseam/outseam lines
    shade = (
        0.56
        + (lit_m - 0.52) * 0.42
        + rid_m * 0.14
        - val_m * 0.22
        - (1.0 - ao_m) * 0.42
        - seam_shadow * 0.14
        - seam_line * 0.11
        + stitch_band * stitch_dash * 0.07
        - rim_line * 0.09
        + weave
        + drift
    )
    # Faint authored crease-line emphasis inside deeper fold valleys
    sharp_crease = np.clip((val_m - 0.65) / 0.50, 0.0, 1.0)
    shade = np.clip(shade - sharp_crease * 0.12, 0.0, 1.0)

    ramp = build_hue_shifted_ramp(base_color, n_stops=6)
    if style == "amiga-pixel":
        # Ordered Bayer 4x4 dithering across the 6-stop hue-shifted Ferrari ramp!
        bayer = np.tile(BAYER_4X4, (work_sz // 4 + 1, work_sz // 4 + 1))[:work_sz, :work_sz]
        scaled = np.clip(shade * (len(ramp) - 1) + bayer * 0.72, 0.0, len(ramp) - 1 - 1e-4)
        idx = np.round(scaled).astype(np.int32)
        rgb = ramp[idx]
    elif style == "crisp-vga":
        bayer = np.tile(BAYER_4X4, (work_sz // 4 + 1, work_sz // 4 + 1))[:work_sz, :work_sz]
        scaled = np.clip(shade * (len(ramp) - 1) + bayer * 0.45, 0.0, len(ramp) - 1 - 1e-4)
        lo = np.floor(scaled).astype(np.int32)
        hi = np.minimum(lo + 1, len(ramp) - 1)
        frac = (scaled - lo)[:, :, None]
        rgb = ramp[lo] * (1.0 - frac) + ramp[hi] * frac
    else:
        # Smooth painterly ramp interpolation
        scaled = np.clip(shade * (len(ramp) - 1), 0.0, len(ramp) - 1 - 1e-4)
        lo = np.floor(scaled).astype(np.int32)
        hi = np.minimum(lo + 1, len(ramp) - 1)
        frac = (scaled - lo)[:, :, None]
        rgb = ramp[lo] * (1.0 - frac) + ramp[hi] * frac

    rgb = dilate_rgb_bleed(rgb, mask)
    rgb_u8 = np.clip(np.round(rgb * 255.0), 0, 255).astype(np.uint8)
    im = Image.fromarray(rgb_u8, "RGB")
    if work_sz != size:
        im = im.resize((size, size), Image.NEAREST if style == "amiga-pixel" else Image.LANCZOS)

    if out_canonical is not None:
        out_canonical.parent.mkdir(parents=True, exist_ok=True)
        im.save(out_canonical)

    # Optionally composite directly into an existing character atlas PNG on this part's exact uvRect!
    if out_atlas_patch is not None and out_atlas_patch.is_file():
        atlas = Image.open(out_atlas_patch).convert("RGB")
        aw, ah = atlas.size
        # Crop canonical source bounds [su0..su1, sv0..sv1] and place into [u0..u1, v0..v1]
        cx0 = int(round(su0 * im.width))
        cy0 = int(round(sv0 * im.height))
        cx1 = max(cx0 + 1, int(round(su1 * im.width)))
        cy1 = max(cy0 + 1, int(round(sv1 * im.height)))
        cropped = im.crop((cx0, cy0, cx1, cy1))
        px0 = int(round(u0 * aw))
        py0 = int(round(v0 * ah))
        px1 = max(px0 + 1, int(round(u1 * aw)))
        py1 = max(py0 + 1, int(round(v1 * ah)))
        tile = cropped.resize((px1 - px0, py1 - py0), Image.NEAREST if style == "amiga-pixel" else Image.LANCZOS)
        atlas.paste(tile, (px0, py0))
        atlas.save(out_atlas_patch)

    return {
        "ok": True,
        "part": part_name,
        "baseColor": base_color,
        "style": style,
        "size": size,
        "workSize": work_sz,
        "seamsDetected": len(seams),
        "rimsDetected": len(rims),
        "coveragePct": round(float(mask.mean() * 100.0), 2),
        "outCanonical": str(out_canonical) if out_canonical else "",
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Procedural post-drape stylized cloth texture painter")
    p.add_argument("--asset-dir", required=True)
    p.add_argument("--part", default="garment.trousers")
    p.add_argument("--color", default="#562d47")
    p.add_argument("--style", default="amiga-pixel", choices=["amiga-pixel", "crisp-vga", "painterly"])
    p.add_argument("--size", type=int, default=1024)
    p.add_argument("--pixel-grid", type=int, default=384)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--out", required=True, help="Output canonical garment texture PNG")
    p.add_argument("--patch-atlas", default="", help="Optional character texture.png to patch this garment tile into")
    args = p.parse_args()
    res = paint_draped_garment(
        asset_dir=Path(args.asset_dir).resolve(),
        part_name=args.part,
        base_color=args.color,
        style=args.style,
        size=args.size,
        pixel_grid=args.pixel_grid,
        seed=args.seed,
        out_canonical=Path(args.out).resolve(),
        out_atlas_patch=Path(args.patch_atlas).resolve() if args.patch_atlas else None,
    )
    print(json.dumps(res))


if __name__ == "__main__":
    main()
