"""Stage 3+ (v2): Alpha-Composited 3DGS-Reconciled Canonical-UV Multi-View Texture Baker.

Uses clean alpha-composited 3DGS renders (`orbit/splat/cuda_work/out/reconcile/`)
and 3DGS bundle-adjusted camera drift (`poses.npz - cameras.npz`) as a rainbow-free
3D geometric & radiometric reconciliation oracle while projecting crisp 1024px
multi-view orbit imagery onto the canonical UV atlas:

  1. Exact Pose-Corrected Ortho Projection (`guide_ortho + damping * delta_pose`):
     Locked strictly to `P_mesh` (zero facial warping, zero perspective foreshortening)
     while applying the pure 3DGS turnaround-drift correction across views 1..23.
  2. Rainbow-Free 3DGS Photometric Consensus (`||LP_3px(I_vi) - LP_3px(R_vi)||`):
     Compares lightly smoothed real 1024px H3 frames against their exact matching
     alpha-composited 3DGS renders (`matched/r_000..023.png`). Crisp 1px details
     (eyelashes, rivets, stitches) stay at 100% weight while multi-pixel single-view
     diffusion glitches (stray hair, rim bleed, drifting shadows) get suppressed.
  3. Cardinal-Crisp Views + Per-Part Multi-Band (Laplacian) Seam Reconciliation:
     Preserves 100% of crisp 1024px high-frequency detail (`C_views - LP(C_views)`)
     while steering transition-zone low frequencies smoothly toward `LP(C_splat_uv)`
     strictly within each UV part island (zero cross-part bleed).
  4. Novel-Elevation (`+36 deg` / `-26 deg`) 3DGS Hidden-Crevice Recovery:
     Projects alpha-composited novel-elevation 3DGS renders with expected-depth
     occlusion testing and per-part outlier clamping to recover hidden folds
     (under-chin, armpits, shoulder tops, inner thighs) before falling back to EDT.
"""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, maximum_filter, minimum_filter


def _srgb_to_linear(c: np.ndarray) -> np.ndarray:
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.04045, c / 12.92, np.power((c + 0.055) / 1.055, 2.4))


def _linear_to_srgb(c: np.ndarray) -> np.ndarray:
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * np.power(np.maximum(c, 1e-8), 1.0 / 2.4) - 0.055)


def _normalized_part_blur(
    arr: np.ndarray,
    mask: np.ndarray,
    part_map: np.ndarray,
    sigma: float,
) -> np.ndarray:
    """Normalized Gaussian filter strictly per UV part island (zero cross-part bleed)."""
    is_2d = arr.ndim == 2
    out = arr.copy()

    for pid in np.unique(part_map[mask]):
        if pid < 0:
            continue
        pm = part_map == pid
        p_valid = pm & mask
        if not np.any(p_valid):
            continue
        ry, rx = np.nonzero(pm)
        pad = int(np.ceil(sigma * 3.0)) + 1
        y0 = max(0, int(ry.min()) - pad)
        y1 = min(arr.shape[0], int(ry.max()) + 1 + pad)
        x0 = max(0, int(rx.min()) - pad)
        x1 = min(arr.shape[1], int(rx.max()) + 1 + pad)

        sub_w = p_valid[y0:y1, x0:x1].astype(np.float32)
        den = gaussian_filter(sub_w, sigma=sigma, mode="constant", cval=0.0)
        sub_pm = pm[y0:y1, x0:x1] & (den > 1e-5)
        if not np.any(sub_pm):
            continue

        if is_2d:
            num = gaussian_filter(arr[y0:y1, x0:x1] * sub_w, sigma=sigma, mode="constant", cval=0.0)
            out[y0:y1, x0:x1][sub_pm] = num[sub_pm] / den[sub_pm]
        else:
            sub_arr = arr[y0:y1, x0:x1]
            sub_out = out[y0:y1, x0:x1]
            for c in range(arr.shape[2]):
                num = gaussian_filter(sub_arr[:, :, c] * sub_w, sigma=sigma, mode="constant", cval=0.0)
                sub_out[:, :, c][sub_pm] = num[sub_pm] / den[sub_pm]
    return out


def _blur_rgb_image(rgb_srgb: np.ndarray, sigma: float = 2.5) -> np.ndarray:
    """Fast per-channel Gaussian blur on (H, W, 3) sRGB float32 image."""
    out = np.empty_like(rgb_srgb)
    for c in range(3):
        out[:, :, c] = gaussian_filter(rgb_srgb[:, :, c], sigma=sigma)
    return out


def _project_persp_uv(pts: np.ndarray, V: np.ndarray, K: np.ndarray, w: int, h: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    pc = (pts @ V[:3, :3].T) + V[:3, 3]
    zc = np.maximum(pc[:, 2], 1e-4)
    u = (pc[:, 0] / zc * K[0, 0] + K[0, 2]) / float(w)
    v = (pc[:, 1] / zc * K[1, 1] + K[1, 2]) / float(h)
    return u, v, pc[:, 2]


def accumulate_splat_reconciled_albedo(
    world_pos: np.ndarray,
    world_nrm: np.ndarray,
    part_map: np.ndarray,
    valid: np.ndarray,
    guide: dict[str, Any],
    bank: dict[str, Any],
    guide_dir: Path,
    bank_dir: Path,
    splat_dir: Path,
    clean_view_fn: Any,
    bilinear_sample_fn: Any,
    sigma_color: float = 0.10,
    lf_sigma_uv: float = 16.0,
    pose_delta_weight: float = 0.0,
    depth_tol: float = 0.022,
) -> tuple[np.ndarray, np.ndarray, dict[str, Any]]:
    """Stage 3+ v2 Alpha-Composited 3DGS-Reconciled Multi-View UV Bake."""
    t0 = time.perf_counter()
    cuda_work = splat_dir / "cuda_work"
    reconcile_dir = cuda_work / "out" / "reconcile"
    matched_dir = reconcile_dir / "matched"
    novel_dir = reconcile_dir / "novel"
    cams_init_path = cuda_work / "data" / "cameras.npz"
    poses_opt_path = cuda_work / "out" / "poses.npz"

    has_pose_delta = cams_init_path.is_file() and poses_opt_path.is_file()
    if has_pose_delta:
        ci = np.load(cams_init_path, allow_pickle=False)
        po = np.load(poses_opt_path, allow_pickle=False)
        V_init, K_init = ci["viewmats"].astype(np.float32), ci["Ks"].astype(np.float32)
        V_opt, K_opt = po["viewmats"].astype(np.float32), po["Ks"].astype(np.float32)
    else:
        V_init = K_init = V_opt = K_opt = None

    cams_by_frame = {int(c["frame"]): c for c in guide["cameras"]}
    z_min = float(guide["z_min"])
    z_max = float(guide["z_max"])
    z_span = max(z_max - z_min, 1e-4)

    ys, xs = np.nonzero(valid)
    P = world_pos[ys, xs]
    N = world_nrm[ys, xs]
    M = len(P)

    # Crisp real-view top-2 buffers (splat-consensus weighted)
    b1_rgb = np.zeros((M, 3), dtype=np.float32)
    b1_w = np.zeros((M,), dtype=np.float64)
    b2_rgb = np.zeros((M, 3), dtype=np.float32)
    b2_w = np.zeros((M,), dtype=np.float64)
    max_facing = np.zeros((M,), dtype=np.float32)
    best_agree = np.zeros((M,), dtype=np.float32)

    # Clean alpha-composited 3DGS smooth consensus accumulation (wide facing^4 cone)
    sp_rgb_sum = np.zeros((M, 3), dtype=np.float64)
    sp_w_sum = np.zeros((M,), dtype=np.float64)

    inv_2sc2 = 0.5 / (sigma_color * sigma_color)
    chunk = 262144
    views_used = 0
    matched_renders_used = 0
    pose_delta_views = 0

    for vi, bv in enumerate(bank["views"]):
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
        lin_img, solid_mask, dist_in = clean_view_fn(rgba, erode_px=2)
        vh, vw = rgba.shape[0], rgba.shape[1]

        # Load matching alpha-composited 3DGS render if present
        r_path = matched_dir / f"r_{vi:03d}.png"
        has_matched = r_path.is_file()
        if has_matched:
            r_rgba = np.asarray(Image.open(r_path).convert("RGBA"), dtype=np.uint8)
            r_lin, r_solid, _ = clean_view_fn(r_rgba, erode_px=1)
            # Pre-compute 2.5px low-pass sRGB agreement map on the exact 1024px pixel grid
            i_lp = _blur_rgb_image(_linear_to_srgb(lin_img), sigma=2.5)
            r_lp = _blur_rgb_image(_linear_to_srgb(r_lin), sigma=2.5)
            diff_img = i_lp - r_lp
            dist2_img = np.sum(diff_img * diff_img, axis=2)
            # Where 3DGS render is opaque, score agreement; outside keep neutral 0.5
            agree_img = np.where(r_solid, np.exp(-(dist2_img * inv_2sc2)), 0.5).astype(np.float32)
            matched_renders_used += 1
        else:
            r_lin = None
            agree_img = None

        d16 = np.asarray(Image.open(d_path), dtype=np.uint16)
        dh, dw = d16.shape[0], d16.shape[1]
        z_map = np.where(d16 > 0, z_min + (d16.astype(np.float32) / 65535.0) * z_span, -1e6)
        z_max3 = maximum_filter(z_map, size=3)

        right = np.asarray(cam["right"], dtype=np.float32)
        up = np.asarray(cam["up"], dtype=np.float32)
        v_dir = np.asarray(cam["v_to_cam"], dtype=np.float32)
        loc = np.asarray(cam["location"], dtype=np.float32)
        tgt = np.asarray(cam["target"], dtype=np.float32)
        ortho = float(cam["ortho_scale"])
        yaw = float(cam.get("yaw_deg", 0.0))
        yaw_abs = abs(((yaw + 180.0) % 360.0) - 180.0)
        front_boost = 1.40 if yaw_abs < 1.5 else (1.10 if yaw_abs > 178.5 else 1.0)

        loc_r = float(loc @ right)
        loc_u = float(loc @ up)
        tgt_v = float(tgt @ v_dir)
        use_pd = has_pose_delta and V_init is not None and vi < len(V_init) and pose_delta_weight > 0.0
        if use_pd:
            pose_delta_views += 1
        views_used += 1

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

            # Exact orthographic guide projection for depth16 occlusion testing
            u_g = ((Pk @ right) - loc_r) / ortho + 0.5
            v_g = 0.5 - ((Pk @ up) - loc_u) / ortho
            in_b = (u_g >= 0.002) & (u_g <= 0.998) & (v_g >= 0.002) & (v_g <= 0.998)
            if not np.any(in_b):
                continue

            idx_k = idx_k[in_b]
            Pk = Pk[in_b]
            fk = fk[in_b]
            u_g = u_g[in_b]
            v_g = v_g[in_b]

            dx = np.clip(np.rint(u_g * (dw - 1.0)).astype(np.int32), 0, dw - 1)
            dy = np.clip(np.rint(v_g * (dh - 1.0)).astype(np.int32), 0, dh - 1)
            z_proj = (Pk @ v_dir) - tgt_v
            z_ref = z_map[dy, dx]
            z_nb = z_max3[dy, dx]

            unocc = (z_ref > -1e5) & (z_proj >= z_ref - depth_tol) & ((z_nb - z_proj) <= 0.055)
            if not np.any(unocc):
                continue

            idx_k = idx_k[unocc]
            Pk = Pk[unocc]
            fk = fk[unocc]
            u_g = u_g[unocc]
            v_g = v_g[unocc]

            # Apply pure 3DGS turnaround-drift delta (0.00px on anchor view 00, removes 1-7px orbit drift!)
            if use_pd:
                u0, v0, _ = _project_persp_uv(Pk, V_init[vi], K_init[vi], vw, vh)
                u1, v1, _ = _project_persp_uv(Pk, V_opt[vi], K_opt[vi], vw, vh)
                max_du = 10.0 / float(vw)
                max_dv = 10.0 / float(vh)
                du = np.clip(u1 - u0, -max_du, max_du) * pose_delta_weight
                dv = np.clip(v1 - v0, -max_dv, max_dv) * pose_delta_weight
                u_s = np.clip(u_g + du, 0.001, 0.999)
                v_s = np.clip(v_g + dv, 0.001, 0.999)
            else:
                u_s = u_g
                v_s = v_g

            vx = np.clip(np.rint(u_s * (vw - 1.0)).astype(np.int32), 0, vw - 1)
            vy = np.clip(np.rint(v_s * (vh - 1.0)).astype(np.int32), 0, vh - 1)
            in_sil = solid_mask[vy, vx]
            if not np.any(in_sil):
                continue

            idx_k = idx_k[in_sil]
            fk = fk[in_sil]
            u_s = u_s[in_sil]
            v_s = v_s[in_sil]
            vx = vx[in_sil]
            vy = vy[in_sil]

            edge_w = np.clip((dist_in[vy, vx] - 1.0) / 3.0, 0.04, 1.0)
            rgb_s = bilinear_sample_fn(lin_img, u_s, v_s).astype(np.float32)

            if has_matched and agree_img is not None and r_lin is not None:
                agree = agree_img[vy, vx]
                agree_w = 0.06 + 0.94 * agree
                r_rgb_s = bilinear_sample_fn(r_lin, u_s, v_s).astype(np.float32)
            else:
                agree = np.ones(len(idx_k), dtype=np.float32)
                agree_w = agree
                r_rgb_s = None

            w = (fk.astype(np.float64) ** 12) * edge_w.astype(np.float64) * agree_w.astype(np.float64) * front_boost
            gi = start + idx_k

            np.maximum.at(max_facing, gi, fk)
            np.maximum.at(best_agree, gi, agree)

            # Accumulate clean alpha-composited 3DGS consensus atlas in parallel
            if r_rgb_s is not None:
                w_sp = (fk.astype(np.float64) ** 4) * edge_w.astype(np.float64)
                sp_rgb_sum[gi] += w_sp[:, None] * r_rgb_s.astype(np.float64)
                sp_w_sum[gi] += w_sp

            # Top-2 sharp-cone accumulation for crisp 1024px views
            gt1 = w > b1_w[gi]
            if np.any(gt1):
                g1 = gi[gt1]
                b2_w[g1] = b1_w[g1]
                b2_rgb[g1] = b1_rgb[g1]
                b1_w[g1] = w[gt1]
                b1_rgb[g1] = rgb_s[gt1]
            rem = ~gt1
            if np.any(rem):
                gr = gi[rem]
                wr = w[rem]
                gt2 = wr > b2_w[gr]
                if np.any(gt2):
                    g2 = gr[gt2]
                    b2_w[g2] = wr[gt2]
                    b2_rgb[g2] = rgb_s[rem][gt2]

    t_ring = time.perf_counter() - t0

    H, W = valid.shape
    c_views = np.zeros((H, W, 3), dtype=np.float32)
    c_splat_uv = np.zeros((H, W, 3), dtype=np.float32)
    seen_views = np.zeros((H, W), dtype=bool)
    seen_splat_ring = np.zeros((H, W), dtype=bool)
    max_facing_map = np.zeros((H, W), dtype=np.float32)
    best_agree_map = np.zeros((H, W), dtype=np.float32)

    has = b1_w > 1e-12
    if np.any(has):
        w1 = b1_w[has]
        w2 = np.where(b2_w[has] >= 0.25 * w1, b2_w[has], 0.0)
        wsum = np.maximum(w1 + w2, 1e-12)
        avg = (
            (w1[:, None] * b1_rgb[has].astype(np.float64) + w2[:, None] * b2_rgb[has].astype(np.float64))
            / wsum[:, None]
        ).astype(np.float32)
        hy, hx = ys[has], xs[has]
        c_views[hy, hx] = avg
        seen_views[hy, hx] = True
        max_facing_map[hy, hx] = max_facing[has]
        best_agree_map[hy, hx] = best_agree[has]

    has_sp = sp_w_sum > 1e-12
    if np.any(has_sp):
        hy_s, hx_s = ys[has_sp], xs[has_sp]
        c_splat_uv[hy_s, hx_s] = (sp_rgb_sum[has_sp] / sp_w_sum[has_sp, None]).astype(np.float32)
        seen_splat_ring[hy_s, hx_s] = True

    # 3. Per-part frequency-split (multi-band) low-frequency reconciliation
    # Keeps 100% of 1024px high-frequency sharpness while smoothing grazing view-switch seams
    c_reconciled = c_views.copy()
    if matched_renders_used > 0 and lf_sigma_uv > 0.0 and np.any(seen_views & seen_splat_ring):
        lf_views = _normalized_part_blur(c_views, seen_views, part_map, sigma=lf_sigma_uv)
        lf_splat = _normalized_part_blur(c_splat_uv, seen_splat_ring, part_map, sigma=lf_sigma_uv)
        # Keep dead-on front face ~92% pure real view; blend seams up to 50% at grazing transitions
        beta = np.clip(0.08 + 0.45 * ((1.0 - max_facing_map) ** 2), 0.08, 0.52)
        both_m = seen_views & seen_splat_ring
        c_reconciled[both_m] = np.clip(
            c_views[both_m] + beta[both_m, None] * (lf_splat[both_m] - lf_views[both_m]),
            0.0,
            1.25,
        )

    # 4. Novel-elevation (+36 / -26 deg) 3DGS hidden-crevice recovery (ONLY for unseen texels!)
    novel_recovered_mask = np.zeros((H, W), dtype=bool)
    c_novel = np.zeros((H, W, 3), dtype=np.float32)
    novel_views_used = 0
    novel_cams_path = reconcile_dir / "novel_cameras.npz"
    novel_meta_path = reconcile_dir / "novel_views.json"

    unseen_mask = valid & (~seen_views)
    if novel_cams_path.is_file() and novel_meta_path.is_file() and np.any(unseen_mask):
        nc = np.load(novel_cams_path, allow_pickle=False)
        nV = nc["viewmats"].astype(np.float32)
        nK = nc["Ks"].astype(np.float32)
        nD = nc["depths"].astype(np.float32)
        n_meta = json.loads(novel_meta_path.read_text(encoding="utf-8")).get("views", [])

        # Compute per-part median seen sRGB so extreme unseen underside floaters (e.g. boot soles) are rejected
        part_med_srgb: dict[int, np.ndarray] = {}
        c_views_srgb = _linear_to_srgb(c_reconciled)
        for pid in np.unique(part_map[seen_views]):
            if pid < 0:
                continue
            pm_s = seen_views & (part_map == pid)
            if int(pm_s.sum()) >= 64:
                part_med_srgb[int(pid)] = np.median(c_views_srgb[pm_s], axis=0).astype(np.float32)

        uy, ux = np.nonzero(unseen_mask)
        Pu = world_pos[uy, ux]
        Nu = world_nrm[uy, ux]
        Pids_u = part_map[uy, ux]
        Mu = len(Pu)
        nov_sum = np.zeros((Mu, 3), dtype=np.float64)
        nov_w = np.zeros((Mu,), dtype=np.float64)

        for ni, nm in enumerate(n_meta):
            if ni >= len(nV):
                break
            n_path = reconcile_dir / nm["file"]
            if not n_path.is_file():
                continue
            n_rgba = np.asarray(Image.open(n_path).convert("RGBA"), dtype=np.uint8)
            n_lin, n_solid, n_dist = clean_view_fn(n_rgba, erode_px=2)
            nh, nw = n_rgba.shape[0], n_rgba.shape[1]
            V = nV[ni]
            K = nK[ni]
            v_dir = (-V[2, :3]).astype(np.float32)
            v_dir /= max(float(np.linalg.norm(v_dir)), 1e-6)

            d_map = nD[ni]
            dh_n, dw_n = d_map.shape
            d_valid = np.where(d_map > 0.1, d_map, np.inf)
            d_min3 = minimum_filter(d_valid, size=3)
            novel_views_used += 1

            facing = Nu @ v_dir
            keep = facing > 0.22
            if not np.any(keep):
                continue
            idx_k = np.nonzero(keep)[0]
            fk = facing[idx_k]
            Pk = Pu[idx_k]

            u_n, v_n, zc = _project_persp_uv(Pk, V, K, nw, nh)
            in_b = (zc > 0.1) & (u_n >= 0.005) & (u_n <= 0.995) & (v_n >= 0.005) & (v_n <= 0.995)
            if not np.any(in_b):
                continue
            idx_k = idx_k[in_b]
            fk = fk[in_b]
            u_n = u_n[in_b]
            v_n = v_n[in_b]
            zc = zc[in_b]

            dx = np.clip(np.rint(u_n * (dw_n - 1.0)).astype(np.int32), 0, dw_n - 1)
            dy = np.clip(np.rint(v_n * (dh_n - 1.0)).astype(np.int32), 0, dh_n - 1)
            zr = d_valid[dy, dx]
            zm3 = d_min3[dy, dx]
            unocc = np.isfinite(zr) & (zc <= zr + 0.035) & ((zc - zm3) <= 0.065)
            if not np.any(unocc):
                continue
            idx_k = idx_k[unocc]
            fk = fk[unocc]
            u_n = u_n[unocc]
            v_n = v_n[unocc]

            vx = np.clip(np.rint(u_n * (nw - 1.0)).astype(np.int32), 0, nw - 1)
            vy = np.clip(np.rint(v_n * (nh - 1.0)).astype(np.int32), 0, nh - 1)
            in_s = n_solid[vy, vx]
            if not np.any(in_s):
                continue
            idx_k = idx_k[in_s]
            fk = fk[in_s]
            u_n = u_n[in_s]
            v_n = v_n[in_s]
            vx = vx[in_s]
            vy = vy[in_s]

            rgb_n_lin = bilinear_sample_fn(n_lin, u_n, v_n).astype(np.float32)
            rgb_n_srgb = _linear_to_srgb(rgb_n_lin)

            # Per-part outlier guard: reject wild floater colors (e.g., green/white specular speck on dark boots)
            pids_k = Pids_u[idx_k]
            ok_col = np.ones(len(idx_k), dtype=bool)
            for pid, med in part_med_srgb.items():
                pm_k = pids_k == pid
                if np.any(pm_k):
                    cdist = np.linalg.norm(rgb_n_srgb[pm_k] - med[None, :], axis=1)
                    # Also reject bright white/green floater specks far from part color
                    ok_col[pm_k] = cdist <= 0.38
            if not np.any(ok_col):
                continue

            idx_k = idx_k[ok_col]
            fk = fk[ok_col]
            vx = vx[ok_col]
            vy = vy[ok_col]
            rgb_n_lin = rgb_n_lin[ok_col]

            edge_w = np.clip((n_dist[vy, vx] - 1.5) / 4.0, 0.05, 1.0)
            w_n = (fk.astype(np.float64) ** 4) * edge_w.astype(np.float64)
            nov_sum[idx_k] += w_n[:, None] * rgb_n_lin.astype(np.float64)
            nov_w[idx_k] += w_n

        has_n = nov_w > 1e-8
        if np.any(has_n):
            ny, nx = uy[has_n], ux[has_n]
            c_novel[ny, nx] = (nov_sum[has_n] / nov_w[has_n, None]).astype(np.float32)
            novel_recovered_mask[ny, nx] = True

    # Combine crisp reconciled views + novel 3DGS hidden-crevice fill cleanly
    lin_atlas = c_reconciled.copy()
    if np.any(novel_recovered_mask):
        # Gently blur the novel-filled region by 1.5px inside each part so it blends seamlessly with real views
        combined_raw = lin_atlas.copy()
        combined_raw[novel_recovered_mask] = c_novel[novel_recovered_mask]
        seen_total = seen_views | novel_recovered_mask
        smooth_comb = _normalized_part_blur(combined_raw, seen_total, part_map, sigma=1.5)
        # Keep 100% crisp c_reconciled on seen_views, use softly blended novel fill on recovered crevices
        lin_atlas[novel_recovered_mask] = smooth_comb[novel_recovered_mask]
    else:
        seen_total = seen_views

    valid_cnt = max(int(valid.sum()), 1)
    t_total = time.perf_counter() - t0
    meta = {
        "mode": "splat-reconciled-v2",
        "poses_refined": bool(pose_delta_views > 0),
        "pose_delta_weight": pose_delta_weight,
        "views_used": int(views_used),
        "matched_renders_used": int(matched_renders_used),
        "novel_views_used": int(novel_views_used),
        "view_seen_coverage": round(float(seen_views.sum()) / float(valid_cnt), 4),
        "novel_crevice_recovered": round(float(novel_recovered_mask.sum()) / float(valid_cnt), 4),
        "total_seen_coverage": round(float(seen_total.sum()) / float(valid_cnt), 4),
        "ring_s": round(t_ring, 2),
        "total_s": round(t_total, 2),
    }
    return lin_atlas, seen_total, meta
