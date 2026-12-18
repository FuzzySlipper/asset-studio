#!/usr/bin/env python3
"""Quantitative, geometric, structural, and temporal-stability metrics for the splat benchmark (#11889).

Designed to run cleanly on CPU (NumPy + SciPy + PIL) for local inspection and automatically
compute LPIPS + DINOv2 cosine similarity on GPU/Colab runtimes when torch/lpips/timm are installed.
"""
import json
import math
import re
import struct
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

SUITE = Path(__file__).resolve().parents[1]
if str(SUITE / 'gsplat') not in sys.path:
    sys.path.insert(0, str(SUITE / 'gsplat'))


def _read_glb_splats(path):
    """Read raw Gaussian attributes from an Engine skinned-splat GLB."""
    import vsplat_to_glb as V

    raw = Path(path).read_bytes()
    doc, acc = V.read_glb(raw)
    prim = doc['meshes'][0]['primitives'][0]
    at = prim['attributes']
    pos = acc(at['POSITION'])[1].astype(np.float64)
    scale = acc(at['_SCALE'])[1].astype(np.float64)
    log_scale = np.log(np.maximum(scale, 1e-12))
    color = acc(at['_COLOR'])[1].astype(np.float64) / 255.0
    alpha = color[:, 3]
    out = {
        'means': pos,
        'log_scale': log_scale,
        'alpha': alpha,
        'rgb': color[:, :3],
    }
    if '_NORMAL' in at:
        nrm = acc(at['_NORMAL'])[1].astype(np.float64)
        out['normal'] = nrm / np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-12)
    if 'JOINTS_0' in at and 'WEIGHTS_0' in at and doc.get('skins'):
        J = acc(at['JOINTS_0'])[1].astype(np.int64)
        W = acc(at['WEIGHTS_0'])[1].astype(np.float64)
        s = doc['skins'][0]
        ibm = acc(s['inverseBindMatrices'])[1].reshape(-1, 4, 4).transpose(0, 2, 1).astype(np.float64)
        joint_pos = np.linalg.inv(ibm)[:, :3, 3]
        heavy = J[np.arange(len(pos)), np.argmax(W, axis=1)]
        out['heavy_joint_pos'] = joint_pos[heavy]
    return out


def load_splat_artifact(path):
    """Load Gaussian arrays (means, log_scale, alpha, rgb, optional normal) from .npz, .vsplat, or .glb."""
    p = Path(path)
    suf = p.suffix.lower()
    if suf == '.npz':
        with np.load(p) as d:
            op = d['opacities'].reshape(-1).astype(np.float64)
            alpha = 1.0 / (1.0 + np.exp(-np.clip(op, -30.0, 30.0))) if (op.min() < 0 or op.max() > 1) else np.clip(op, 0.0, 1.0)
            sc = d['scales'].astype(np.float64)
            log_scale = sc if sc.min() < 0 else np.log(np.maximum(sc, 1e-12))
            rgb = d['rgb'].astype(np.float64)
            if rgb.max() > 1.5:
                rgb = rgb / 255.0
            return {'means': d['means'].astype(np.float64), 'log_scale': log_scale, 'alpha': alpha, 'rgb': rgb}
    if suf == '.vsplat':
        import vsplat_to_glb as V
        v = V.read_vsplat(str(p))
        alpha = 1.0 / (1.0 + np.exp(-np.clip(v['logit'], -30.0, 30.0)))
        return {
            'means': v['position'].astype(np.float64),
            'log_scale': v['log_scale'].astype(np.float64),
            'alpha': alpha,
            'rgb': v['color'].astype(np.float64) / 255.0,
        }
    if suf == '.glb':
        return _read_glb_splats(p)
    raise ValueError(f'unsupported splat artifact: {path}')


def structural_health(path, surface_json=None):
    """Compute structural health histograms, quantization span, overdraw proxy, and surface/normal checks."""
    sp = load_splat_artifact(path)
    n = len(sp['means'])
    alpha = sp['alpha']
    log_scale = sp['log_scale']
    sigma = np.exp(np.clip(log_scale, -25.0, 5.0))
    active = alpha > 0.5
    s_act = sigma[active] if active.any() else sigma

    s_sorted = np.sort(s_act, axis=1)
    aniso = s_sorted[:, 2] / np.maximum(s_sorted[:, 0], 1e-12)

    # Bounding-box surface area normalized overdraw proxy: sum(pi * s_max * s_mid * alpha) / bbox_surface_area
    pts = sp['means'][active] if active.any() else sp['means']
    ext = np.maximum(pts.max(0) - pts.min(0), 1e-4)
    bbox_area = float(2.0 * (ext[0] * ext[1] + ext[1] * ext[2] + ext[2] * ext[0]))
    s_all_sorted = np.sort(sigma, axis=1)
    splat_area = float(np.sum(math.pi * s_all_sorted[:, 2] * s_all_sorted[:, 1] * alpha))

    rep = {
        'artifact': str(path),
        'primitive_count': int(n),
        'op_p10': round(float(np.percentile(alpha, 10)), 4),
        'op_med': round(float(np.median(alpha)), 4),
        'op_p90': round(float(np.percentile(alpha, 90)), 4),
        'active_share': round(float(active.mean()), 4),
        'ghost_share': round(float(((alpha > 0.02) & (alpha < 0.30)).mean()), 4),
        'aniso_p50': round(float(np.percentile(aniso, 50)), 2),
        'aniso_p95': round(float(np.percentile(aniso, 95)), 2),
        'aniso_p99': round(float(np.percentile(aniso, 99)), 2),
        'log_scale_min': round(float(log_scale.min()), 4),
        'log_scale_max': round(float(log_scale.max()), 4),
        'log_scale_span': round(float(log_scale.max() - log_scale.min()), 4),
        'collapsed_needle_share': round(float((log_scale.min(axis=1) < -12.0).mean()), 4),
        'vram_est_kb': round(float(n * 64.0 / 1024.0), 1),
        'overdraw_proxy': round(splat_area / max(bbox_area, 1e-6), 3),
    }
    if 'normal' in sp and 'heavy_joint_pos' in sp:
        away = ((sp['means'] - sp['heavy_joint_pos']) * sp['normal']).sum(1) > 0
        rep['normal_away_from_joint_share'] = round(float(away.mean()), 4)
    if surface_json and Path(surface_json).exists():
        sj = json.loads(Path(surface_json).read_text())
        if 'not_behind_surface_share' in sj:
            rep['not_behind_surface_share'] = sj['not_behind_surface_share']
        alb = sj.get('albedo') or {}
        if 'within_material_luminance_variance_explained' in alb:
            rep['delighting_r2'] = alb['within_material_luminance_variance_explained']
        if 'shading_applied' in alb:
            rep['shading_applied'] = alb['shading_applied']
        if 'lit_to_unlit_side_ratio' in alb:
            rep['lit_to_unlit_side_ratio'] = alb['lit_to_unlit_side_ratio']
    return rep


def _luminance(rgb):
    return 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]


def masked_ssim(x, y, mask=None, sigma=1.5):
    """Gaussian-window SSIM on [0,1] RGB images (H, W, 3), averaged over mask if given."""
    C1, C2 = 0.01 ** 2, 0.03 ** 2
    vals = []
    for c in range(3):
        xc, yc = x[..., c].astype(np.float64), y[..., c].astype(np.float64)
        mx = ndimage.gaussian_filter(xc, sigma)
        my = ndimage.gaussian_filter(yc, sigma)
        sx = np.maximum(ndimage.gaussian_filter(xc * xc, sigma) - mx * mx, 0.0)
        sy = np.maximum(ndimage.gaussian_filter(yc * yc, sigma) - my * my, 0.0)
        sxy = ndimage.gaussian_filter(xc * yc, sigma) - mx * my
        smap = ((2 * mx * my + C1) * (2 * sxy + C2)) / ((mx * mx + my * my + C1) * (sx + sy + C2))
        if mask is not None and mask.any():
            vals.append(float(smap[mask].mean()))
        else:
            vals.append(float(smap.mean()))
    return float(np.mean(vals))


def high_freq_edge_energy(rgb, mask, sigma=2.0):
    """Mean |L - blur2px(L)| inside foreground mask: captures ink/brushstroke crispness vs over-smoothing."""
    if not mask.any():
        return 0.0
    lum = _luminance(rgb.astype(np.float64))
    # Normalized convolution inside mask so silhouette boundary step does not dominate interior edge energy.
    m = mask.astype(np.float64)
    blur = ndimage.gaussian_filter(lum * m, sigma) / np.maximum(ndimage.gaussian_filter(m, sigma), 1e-6)
    inner = ndimage.binary_erosion(mask, iterations=2)
    use = inner if inner.sum() >= 32 else mask
    return float(np.abs(lum[use] - blur[use]).mean())


def detect_face_box(gt_alpha, top_frac=0.22):
    """Estimate head/face bounding box (x0, y0, x1, y1) from the upper portion of a full-body silhouette."""
    ys, xs = np.nonzero(gt_alpha > 0.5)
    if len(ys) < 64:
        return None
    y0, y1 = int(ys.min()), int(ys.max())
    h = max(1, y1 - y0)
    fy1 = min(gt_alpha.shape[0], y0 + max(32, int(h * top_frac)))
    top_ys, top_xs = np.nonzero((gt_alpha > 0.5) & (np.arange(gt_alpha.shape[0])[:, None] <= fy1))
    if len(top_xs) < 16:
        return None
    pad = max(8, int((fy1 - y0) * 0.15))
    x0 = max(0, int(top_xs.min()) - pad)
    x1 = min(gt_alpha.shape[1], int(top_xs.max()) + pad)
    y0_p = max(0, y0 - pad // 2)
    y1_p = min(gt_alpha.shape[0], fy1 + pad // 2)
    return (x0, y0_p, x1, y1_p)


def tight_bbox(mask, pad=16):
    ys, xs = np.nonzero(mask)
    if len(ys) == 0:
        return (0, 0, mask.shape[1], mask.shape[0])
    H, W = mask.shape
    return (max(0, int(xs.min()) - pad), max(0, int(ys.min()) - pad),
            min(W, int(xs.max()) + pad), min(H, int(ys.max()) + pad))


class PerceptualModels:
    """Lazy loader for LPIPS and DINOv2 on GPU/CPU when torch + lpips / timm are installed."""

    def __init__(self, device=None):
        self.device = device
        self._lpips = None
        self._dino = None
        self._tried_lpips = False
        self._tried_dino = False

    def _dev(self):
        import torch
        if self.device:
            return torch.device(self.device)
        return torch.device('cuda' if torch.cuda.is_available() else 'cpu')

    def lpips_score(self, pred_rgb, gt_rgb):
        try:
            import torch
            if not self._tried_lpips:
                self._tried_lpips = True
                import lpips
                self._lpips = lpips.LPIPS(net='alex').to(self._dev()).eval()
            if self._lpips is None:
                return None
            dev = self._dev()
            p = torch.from_numpy(np.ascontiguousarray(pred_rgb)).float().to(dev).permute(2, 0, 1)[None] * 2.0 - 1.0
            g = torch.from_numpy(np.ascontiguousarray(gt_rgb)).float().to(dev).permute(2, 0, 1)[None] * 2.0 - 1.0
            if max(p.shape[2], p.shape[3]) > 512:
                import torch.nn.functional as F
                s = 512.0 / max(p.shape[2], p.shape[3])
                nh, nw = max(64, int(p.shape[2] * s)), max(64, int(p.shape[3] * s))
                p = F.interpolate(p, (nh, nw), mode='bilinear', align_corners=False)
                g = F.interpolate(g, (nh, nw), mode='bilinear', align_corners=False)
            with torch.no_grad():
                return float(self._lpips(p, g).item())
        except Exception:
            return None

    def dinov2_cosine(self, pred_rgb, gt_rgb):
        try:
            import torch
            import torch.nn.functional as F
            if not self._tried_dino:
                self._tried_dino = True
                try:
                    import timm
                    self._dino = timm.create_model('vit_small_patch14_dinov2.lvd142m', pretrained=True, num_classes=0).to(self._dev()).eval()
                except Exception:
                    self._dino = torch.hub.load('facebookresearch/dinov2', 'dinov2_vits14', verbose=False).to(self._dev()).eval()
            if self._dino is None:
                return None
            dev = self._dev()
            mean = torch.tensor([0.485, 0.456, 0.406], device=dev)[None, :, None, None]
            std = torch.tensor([0.229, 0.224, 0.225], device=dev)[None, :, None, None]

            def prep(arr):
                t = torch.from_numpy(np.ascontiguousarray(arr)).float().to(dev).permute(2, 0, 1)[None]
                t = F.interpolate(t, (518, 518), mode='bilinear', align_corners=False)
                return (t - mean) / std

            with torch.no_grad():
                fp = F.normalize(self._dino(prep(pred_rgb)), dim=-1)
                fg = F.normalize(self._dino(prep(gt_rgb)), dim=-1)
                return float((fp * fg).sum().item())
        except Exception:
            return None


def score_image_pair(pred_rgb, pred_alpha, gt_rgb, gt_alpha, *, bg=(122 / 255.0, 122 / 255.0, 122 / 255.0),
                     face_box=None, auto_face=True, perceptual=None):
    """Score one rendered view against its held-out / GT view.

    All RGB inputs are float arrays in [0, 1] of shape (H, W, 3); alphas are float arrays in [0, 1] of shape (H, W).
    """
    bg_arr = np.asarray(bg, dtype=np.float64)[None, None, :]
    pr = np.clip(pred_rgb.astype(np.float64), 0.0, 1.0)
    gt = np.clip(gt_rgb.astype(np.float64), 0.0, 1.0)
    pa = np.clip(pred_alpha.astype(np.float64), 0.0, 1.0)
    ga = np.clip(gt_alpha.astype(np.float64), 0.0, 1.0)

    pr_comp = pr * pa[..., None] + bg_arr * (1.0 - pa[..., None])
    gt_comp = gt * ga[..., None] + bg_arr * (1.0 - ga[..., None])

    union = (pa > 0.1) | (ga > 0.1)
    gt_in = ga > 0.5
    pr_in = pa > 0.5

    def psnr(a, b, mask):
        if mask is None or not mask.any():
            mse = float(np.mean((a - b) ** 2))
        else:
            mse = float(np.mean((a[mask] - b[mask]) ** 2))
        return round(float(-10.0 * math.log10(mse + 1e-12)), 3)

    iou = float((pr_in & gt_in).sum() / max(1, (pr_in | gt_in).sum()))
    gt_inner = ndimage.binary_erosion(gt_in, iterations=2)
    alpha_hole_rate = float((pa[gt_inner] < 0.85).mean()) if gt_inner.any() else 0.0
    gt_outer = ~ndimage.binary_dilation(gt_in, iterations=2)
    halo_spill_rate = float((pa[gt_outer] > 0.05).sum() / max(1, gt_in.sum()))

    e_pred = high_freq_edge_energy(pr_comp, gt_in)
    e_gt = high_freq_edge_energy(gt_comp, gt_in)
    edge_ratio = e_pred / max(e_gt, 1e-6)

    out = {
        'subject_psnr': psnr(pr_comp, gt_comp, union),
        'subject_ssim': round(masked_ssim(pr_comp, gt_comp, union), 4),
        'silhouette_iou': round(iou, 4),
        'alpha_hole_rate': round(alpha_hole_rate, 4),
        'halo_spill_rate': round(halo_spill_rate, 4),
        'edge_energy_pred': round(e_pred, 5),
        'edge_energy_gt': round(e_gt, 5),
        'edge_energy_ratio': round(edge_ratio, 4),
    }

    if perceptual is not None:
        x0, y0, x1, y1 = tight_bbox(union, pad=16)
        lp = perceptual.lpips_score(pr_comp[y0:y1, x0:x1], gt_comp[y0:y1, x0:x1])
        dn = perceptual.dinov2_cosine(pr_comp[y0:y1, x0:x1], gt_comp[y0:y1, x0:x1])
        if lp is not None:
            out['lpips'] = round(lp, 4)
        if dn is not None:
            out['dinov2_cos'] = round(dn, 4)

    fb = face_box if face_box is not None else (detect_face_box(ga) if auto_face else None)
    if fb is not None:
        fx0, fy0, fx1, fy1 = fb
        if (fx1 - fx0) >= 16 and (fy1 - fy0) >= 16:
            f_pr, f_gt = pr_comp[fy0:fy1, fx0:fx1], gt_comp[fy0:fy1, fx0:fx1]
            f_pa, f_ga = pa[fy0:fy1, fx0:fx1], ga[fy0:fy1, fx0:fx1]
            f_union = (f_pa > 0.1) | (f_ga > 0.1)
            f_in = f_ga > 0.5
            f_inner = ndimage.binary_erosion(f_in, iterations=2)
            out['face_psnr'] = psnr(f_pr, f_gt, f_union)
            out['face_ssim'] = round(masked_ssim(f_pr, f_gt, f_union), 4)
            out['face_edge_ratio'] = round(high_freq_edge_energy(f_pr, f_in) / max(high_freq_edge_energy(f_gt, f_in), 1e-6), 4)
            out['face_alpha_hole_rate'] = round(float((f_pa[f_inner] < 0.85).mean()) if f_inner.any() else 0.0, 4)
            if perceptual is not None:
                flp = perceptual.lpips_score(f_pr, f_gt)
                fdn = perceptual.dinov2_cosine(f_pr, f_gt)
                if flp is not None:
                    out['face_lpips'] = round(flp, 4)
                if fdn is not None:
                    out['face_dinov2_cos'] = round(fdn, 4)
    return out


def score_geometry_pair(pred_depth, pred_normals, pred_alpha, gt_depth, gt_normals, gt_alpha, scale_units_per_m=1.0):
    """Exact depth MAE (mm) and outward normal angular error (deg) on synthetic-gt views."""
    valid = (gt_alpha > 0.5) & (pred_alpha > 0.5) & (gt_depth > 1e-4) & (pred_depth > 1e-4)
    out = {'valid_pixels': int(valid.sum())}
    if not valid.any():
        return out
    d_err_mm = np.abs(pred_depth[valid].astype(np.float64) - gt_depth[valid].astype(np.float64)) / max(scale_units_per_m, 1e-6) * 1000.0
    out['depth_mae_mm'] = round(float(d_err_mm.mean()), 2)
    out['depth_p90_mm'] = round(float(np.percentile(d_err_mm, 90)), 2)

    if pred_normals is not None and gt_normals is not None:
        pn = pred_normals[valid].astype(np.float64)
        gn = gt_normals[valid].astype(np.float64)
        pn_len = np.linalg.norm(pn, axis=-1, keepdims=True)
        gn_len = np.linalg.norm(gn, axis=-1, keepdims=True)
        ok = (pn_len[:, 0] > 1e-3) & (gn_len[:, 0] > 1e-3)
        if ok.any():
            pn = pn[ok] / pn_len[ok]
            gn = gn[ok] / gn_len[ok]
            ang = np.degrees(np.arccos(np.clip((pn * gn).sum(-1), -1.0, 1.0)))
            out['normal_err_med_deg'] = round(float(np.median(ang)), 2)
            out['normal_err_p90_deg'] = round(float(np.percentile(ang, 90)), 2)
    return out


def group_clip_views(frame_paths):
    """Group multi-camera clip renders (e.g. walking-f000-v0.jpg .. -v3.jpg) into per-camera frame sequences."""
    groups = {}
    for p in sorted(Path(x) for x in frame_paths):
        m = re.search(r'-v(\d+)\.[^.]+$', p.name)
        key = f'v{m.group(1)}' if m else 'default'
        groups.setdefault(key, []).append(p)
    return groups


def _score_single_view_sequence(paths, max_frames=60):
    if len(paths) < 3:
        return None
    if len(paths) > max_frames:
        step = max(1, len(paths) // max_frames)
        paths = paths[::step][:max_frames]

    frames = [np.asarray(Image.open(p).convert('RGB'), dtype=np.float32) for p in paths]
    # Estimate flat background from border pixels of frame 0 so flicker is measured on the moving character.
    f0 = frames[0]
    border = np.concatenate([f0[:6].reshape(-1, 3), f0[-6:].reshape(-1, 3), f0[:, :6].reshape(-1, 3), f0[:, -6:].reshape(-1, 3)])
    bg = np.median(border, axis=0)
    masks = [np.abs(f - bg[None, None, :]).max(-1) > 10.0 for f in frames]

    d1_means, d1_p95s, d2_means = [], [], []
    for i in range(1, len(frames)):
        m = masks[i] | masks[i - 1]
        if not m.any():
            continue
        diff = np.abs(frames[i] - frames[i - 1]).mean(-1)
        d1_means.append(float(diff[m].mean()))
        d1_p95s.append(float(np.percentile(diff[m], 95)))
    for i in range(1, len(frames) - 1):
        m = masks[i - 1] | masks[i] | masks[i + 1]
        if not m.any():
            continue
        # Temporal second difference isolates sort-popping / shimmer from smooth linear motion.
        d2 = np.abs(frames[i + 1] - 2.0 * frames[i] + frames[i - 1]).mean(-1) * 0.5
        d2_means.append(float(d2[m].mean()))

    return {
        'frames_scored': len(frames),
        'mean_frame_diff': float(np.mean(d1_means)) if d1_means else None,
        'p95_frame_diff': float(np.mean(d1_p95s)) if d1_p95s else None,
        'flicker_hf_energy': float(np.mean(d2_means)) if d2_means else None,
    }


def score_clip_sequence(frame_paths, max_frames=60):
    """Measure inter-frame residual and high-frequency temporal flicker (2nd-order diff) per camera view."""
    groups = group_clip_views(frame_paths)
    per_view = {}
    for key, paths in sorted(groups.items()):
        r = _score_single_view_sequence(paths, max_frames=max_frames)
        if r is not None:
            per_view[key] = r
    if not per_view:
        return {'frames_scored': 0, 'views': 0}

    def avg(k):
        vals = [v[k] for v in per_view.values() if v.get(k) is not None]
        return round(float(np.mean(vals)), 3) if vals else None

    return {
        'views': len(per_view),
        'frames_scored': sum(v['frames_scored'] for v in per_view.values()),
        'mean_frame_diff': avg('mean_frame_diff'),
        'p95_frame_diff': avg('p95_frame_diff'),
        'flicker_hf_energy': avg('flicker_hf_energy'),
    }


def make_motion_strip(frame_paths, out_path, count=6, tile_w=256):
    """Assemble an evenly-spaced horizontal motion strip PNG from the first camera view."""
    groups = group_clip_views(frame_paths)
    if not groups:
        return None
    paths = groups.get('v0') or next(iter(groups.values()))
    if not paths:
        return None
    idx = np.linspace(0, len(paths) - 1, min(count, len(paths))).round().astype(int)
    imgs = []
    for i in idx:
        im = Image.open(paths[i]).convert('RGB')
        th = max(1, round(tile_w * im.height / im.width))
        imgs.append(im.resize((tile_w, th), Image.Resampling.LANCZOS))
    strip = Image.new('RGB', (tile_w * len(imgs), imgs[0].height))
    for k, im in enumerate(imgs):
        strip.paste(im, (k * tile_w, 0))
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    strip.save(out_path)
    return Path(out_path)
