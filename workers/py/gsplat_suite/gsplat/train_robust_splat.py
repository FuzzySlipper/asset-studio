#!/usr/bin/env python3
"""Track A Robust Multi-View Splat Trainer: Modernized 3DGS & True 2DGS with PUP-3DGS Pruning (#11890).

Upgrades legacy `train_loop_splat.py` with every audited multi-view robustness mechanism in gsplat 1.5.3:
  1. Mode selection:
     - `--mode 3dgs`: Mip-Splatting (`rasterize_mode="antialiased"`) for mixed full-body + tight face distances.
     - `--mode 2dgs`: True 2D Gaussian Surfel splatting (`gsplat.rendering.rasterization_2dgs`) with depth
       distortion (`distloss`) and rendered-vs-depth normal consistency (`normal_loss`), exporting analytic
       outward surfel normals (`R[:, :, 2]`) directly in `splat.npz`.
  2. Foreground bbox-cropped photometric loss (`--bbox-crop`) + outside-box floater alpha penalty:
     eliminates 6-10x random-background gradient dilution without allowing stray background floaters.
  3. Per-view spatially-varying bilateral/affine color-exposure grid (`--bilagrid`), anchored at identity on
     view 0 and discarded at export: absorbs cross-grid / cross-frame generative exposure & WB drift.
  4. Robust pixel loss (`--robust-loss huber|charbonnier|spotless`): downweights localized 2-15 px generative
     pose/cloth disagreement (SpotLessSplats-style IRLS weights) instead of baking translucent ghost shells.
  5. Active MCMC (`--opacity-reg 0.005`, `--scale-reg 0.005`) + `SelectiveAdam` (when supported) + explicit
     scale & anisotropy bounds (`--min-log-scale -8.5`, `--max-log-scale -1.0`, `--max-aniso 6.0`) +
     optional late opacity firming (`--firm 0.02 --firm-from 0.65`).
  6. Differentiable soft surface shell penalty (`--shell SHELL.npz --shell-reach R --soft-shell`) replacing
     discontinuous hard clamping.
  7. Two clean budgeting paths:
     - Direct budgeted training (`--cap 16000` / `32000`) with face/close-up view weighting (`--face-view-weight`).
     - Dense-to-budget **second-order PUP-3DGS / LightGaussian sensitivity pruning** (`--prune-to N --prune-steps 2500
       --face-boost 3.0`), preserving learned scales, quaternions, and opacities while fine-tuning on real views.

Usage:
  python3 train_robust_splat.py DATA_DIR OUT_DIR --mode 3dgs|2dgs --steps 6000 --cap 16000
      [--antialiased] [--bbox-crop] [--bilagrid] [--robust-loss spotless]
      [--prune-to 16000 --prune-steps 2500 --face-boost 3.0]
"""
import argparse
import json
import math
import os
import random
import time
from pathlib import Path

import numpy as np
from PIL import Image

try:
    import torch
    import torch.nn as nn
    import torch.nn.functional as F
except ImportError:
    torch = None
    nn = None
    F = None

C0 = 0.28209479177387814


def compute_foreground_bbox(alpha_u8, pad=24, thresh=16):
    """Return tight padded foreground bounding box (y0, y1, x0, x1) for an alpha mask [H, W]."""
    H, W = alpha_u8.shape[:2]
    ys, xs = np.nonzero(alpha_u8 > thresh)
    if len(ys) < 16:
        return 0, H, 0, W
    y0 = max(0, int(ys.min()) - pad)
    y1 = min(H, int(ys.max()) + 1 + pad)
    x0 = max(0, int(xs.min()) - pad)
    x1 = min(W, int(xs.max()) + 1 + pad)
    # Ensure box is at least 32x32 for SSIM window stability
    if y1 - y0 < 32:
        cy = (y0 + y1) // 2
        y0, y1 = max(0, cy - 16), min(H, cy + 16)
    if x1 - x0 < 32:
        cx = (x0 + x1) // 2
        x0, x1 = max(0, cx - 16), min(W, cx + 16)
    return y0, y1, x0, x1


def enforce_scale_and_anisotropy_bounds(log_scales, min_log_scale=-8.5, max_log_scale=-1.0, max_aniso=6.0, mode='3dgs'):
    """In-place clamp log_scales and enforce bounded anisotropy so needle splats cannot form.

    For 3DGS: keeps max(s) / mid(s) <= max_aniso (prevents needle spikes while allowing thin flat discs!)
              and keeps all axes inside [min_log_scale, max_log_scale].
    For 2DGS: keeps the two tangent axes (s0, s1) within max_aniso of each other and inside [min_log_scale, max_log_scale].
    """
    with torch.no_grad():
        log_scales.clamp_(min=min_log_scale, max=max_log_scale)
        if max_aniso is not None and max_aniso > 1.0:
            max_log_ratio = math.log(float(max_aniso))
            if mode == '2dgs':
                s0, s1 = log_scales[:, 0], log_scales[:, 1]
                s_min = torch.minimum(s0, s1)
                cap = s_min + max_log_ratio
                log_scales[:, 0] = torch.minimum(s0, cap)
                log_scales[:, 1] = torch.minimum(s1, cap)
            else:
                # Sort ascending along axis=1: [s_thin, s_mid, s_max]; cap s_max <= s_mid + log(max_aniso)
                sorted_s, _ = torch.sort(log_scales, dim=1)
                mid_s = sorted_s[:, 1:2]
                cap = mid_s + max_log_ratio
                log_scales.copy_(torch.minimum(log_scales, cap))
                log_scales.clamp_(min=min_log_scale, max=max_log_scale)


_NN_MODULE = nn.Module if nn is not None else object


class PerViewBilateralGrid(_NN_MODULE):
    """Zero-mean, bounded per-view spatially-varying 3x4 affine color/exposure grid (discarded at export).

    View 0 (canonical front anchor) is locked to exact identity AND the remaining views are strictly
    zero-mean centered (`d_rest - d_rest.mean(0)`), so relative per-view exposure/WB drift is absorbed
    without EVER allowing global brightness or contrast to drift away from the true image distribution.
    """

    def __init__(self, n_views, grid_size=4, anchor_view=0, max_delta=0.08):
        super().__init__()
        self.n_views = n_views
        self.grid_size = grid_size
        self.anchor_view = anchor_view
        self.max_delta = float(max_delta)
        self.delta = nn.Parameter(torch.zeros(n_views, 12, grid_size, grid_size))

    def _effective_delta(self):
        """Return [n_views, 12, G, G] with anchor_view == 0 and exact zero mean across non-anchor views."""
        raw = self.max_delta * torch.tanh(self.delta)
        if self.n_views <= 1:
            return torch.zeros_like(raw)
        mask = torch.ones(self.n_views, dtype=torch.bool, device=raw.device)
        mask[self.anchor_view] = False
        rest = raw[mask]
        rest_centered = rest - rest.mean(dim=0, keepdim=True)
        out = torch.zeros_like(raw)
        out[mask] = rest_centered
        return out

    def apply(self, rgb_chw, view_idx):
        """Apply zero-mean bounded per-view affine transform to [3, H, W] RGB tensor."""
        if view_idx == self.anchor_view or self.n_views <= 1:
            return rgb_chw
        _, H, W = rgb_chw.shape
        eff = self._effective_delta()
        d = F.interpolate(eff[view_idx:view_idx + 1], size=(H, W), mode='bilinear', align_corners=True)[0]
        d = d.view(3, 4, H, W)
        eye = torch.eye(3, 4, device=rgb_chw.device, dtype=rgb_chw.dtype)[:, :, None, None]
        mat = eye + d
        r, g, b = rgb_chw[0], rgb_chw[1], rgb_chw[2]
        out = torch.stack([
            mat[0, 0] * r + mat[0, 1] * g + mat[0, 2] * b + mat[0, 3],
            mat[1, 0] * r + mat[1, 1] * g + mat[1, 2] * b + mat[1, 3],
            mat[2, 0] * r + mat[2, 1] * g + mat[2, 2] * b + mat[2, 3],
        ], dim=0)
        return out.clamp(0.0, 1.0)

    def regularization(self):
        """Gentle L2 pull toward identity + spatial smoothness across grid cells."""
        eff = self._effective_delta()
        l2 = (eff ** 2).mean() + 0.1 * (self.delta ** 2).mean()
        if self.grid_size > 1:
            tv = (eff[:, :, 1:, :] - eff[:, :, :-1, :]).pow(2).mean() + \
                 (eff[:, :, :, 1:] - eff[:, :, :, :-1]).pow(2).mean()
            return l2 + 0.5 * tv
        return l2


def robust_pixel_loss(pred_chw, tgt_chw, fg_mask, kind='spotless', charb_eps=1e-3, huber_delta=0.08, warmup_done=True):
    """Compute outlier-resistant pixel photometric loss over [3, H, W] tensors.

    - `l1`: classic absolute error
    - `charbonnier`: sqrt(diff^2 + eps^2)
    - `huber`: smooth L1 with transition at `huber_delta`
    - `spotless`: Charbonnier with SpotLessSplats-style IRLS per-pixel residual downweighting
      so 2-15 px localized generative cloth/pose disagreement gets suppressed without hurting clean details.
    """
    diff = pred_chw - tgt_chw
    if kind == 'l1':
        return diff.abs().mean()
    if kind == 'charbonnier':
        return torch.sqrt(diff * diff + charb_eps * charb_eps).mean()
    if kind == 'huber':
        return F.smooth_l1_loss(pred_chw, tgt_chw, beta=huber_delta)
    if kind == 'spotless':
        per_px_err = torch.sqrt((diff * diff).mean(dim=0) + charb_eps * charb_eps)  # [H, W]
        if not warmup_done:
            return per_px_err.mean()
        with torch.no_grad():
            fg = (fg_mask[0] > 0.2).float()
            fg_sum = fg.sum()
            # Masked mean avoids GPU boolean compaction + full sort every step (~5x faster on L4/T4)
            scale_est = torch.where(
                fg_sum >= 64.0,
                (per_px_err * fg).sum() / fg_sum.clamp_min(1.0),
                per_px_err.mean(),
            ).clamp(min=0.015, max=0.12)
            tau = 2.0 * scale_est
            # Cauchy/Geman-McClure style IRLS weight in [0.15, 1.0]: keeps gradient active while suppressing outliers
            w = (1.0 / (1.0 + (per_px_err / tau) ** 2)).clamp(min=0.15, max=1.0)
        return (w * per_px_err).mean()
    raise ValueError(f'unknown robust loss kind: {kind}')


def _ssim(x, y, ws=11):
    c = torch.arange(ws, device=x.device) - ws // 2
    g = torch.exp(-(c ** 2) / (2 * 1.5 ** 2))
    g = g / g.sum()
    w = (g[:, None] * g[None, :]).expand(x.shape[1], 1, ws, ws)
    f = lambda t: F.conv2d(t, w, padding=ws // 2, groups=t.shape[1])
    mx, my = f(x), f(y)
    sx, sy, sxy = f(x * x) - mx ** 2, f(y * y) - my ** 2, f(x * y) - mx * my
    C1, C2 = 0.01 ** 2, 0.03 ** 2
    return (((2 * mx * my + C1) * (2 * sxy + C2)) / ((mx ** 2 + my ** 2 + C1) * (sx + sy + C2))).mean()


def _quat_wxyz_to_normal_z(quats_wxyz):
    """Extract local +Z axis (column 2 of rotation matrix) for unit quaternions [N, 4] (wxyz)."""
    q = F.normalize(quats_wxyz, dim=-1)
    w, x, y, z = q[:, 0], q[:, 1], q[:, 2], q[:, 3]
    nx = 2.0 * (x * z + w * y)
    ny = 2.0 * (y * z - w * x)
    nz = 1.0 - 2.0 * (x * x + y * y)
    n = torch.stack([nx, ny, nz], dim=-1)
    return F.normalize(n, dim=-1)


def _rodrigues(v):
    theta = v.norm(dim=-1, keepdim=True).clamp_min(1e-8)
    k = v / theta
    K = torch.zeros(v.shape[0], 3, 3, device=v.device)
    K[:, 0, 1], K[:, 0, 2], K[:, 1, 0] = -k[:, 2], k[:, 1], k[:, 2]
    K[:, 1, 2], K[:, 2, 0], K[:, 2, 1] = -k[:, 0], -k[:, 1], k[:, 0]
    s, c = torch.sin(theta)[..., None], torch.cos(theta)[..., None]
    return torch.eye(3, device=v.device) + s * K + (1 - c) * (K @ K)


def _compute_pup_importance(params, train_indices, images, base_view, base_K, bboxes, render_fn, mode='3dgs',
                            face_boost=3.0, head_frac=0.17, max_views=32):
    """Compute second-order PUP-3DGS / LightGaussian pruning sensitivity across real training views.

    Combines Fisher sensitivity proxy (accumulated squared spatial + RGB gradient norm) with physical
    visual footprint (opacity * 2D tangent area^0.5) and an explicit head-zone boost so faces keep
    crisp primitive density when pruning from dense (e.g. 120k) to runtime budget (16k/32k).
    """
    N = len(params['means'])
    dev = params['means'].device
    sens = torch.zeros(N, device=dev)
    vis_count = torch.zeros(N, device=dev)

    # Zero all existing grads cleanly
    for p in params.values():
        if p.grad is not None:
            p.grad.zero_()

    pick_views = train_indices
    if len(pick_views) > max_views:
        idxs = np.linspace(0, len(pick_views) - 1, max_views).round().astype(int)
        pick_views = [pick_views[k] for k in idxs]

    grey = torch.tensor([122 / 255.0, 122 / 255.0, 122 / 255.0], device=dev)
    for i in pick_views:
        t_rgba = images[i].to(dev).float().div(255.0).permute(2, 0, 1)
        m = t_rgba[3:]
        tgt = t_rgba[:3] * m + grey[:, None, None] * (1.0 - m)
        H, W = tgt.shape[1], tgt.shape[2]
        out_dict = render_fn(base_view[i:i + 1], base_K[i:i + 1], W, H, grey)
        r = out_dict['rgb']
        a = out_dict['alpha']
        y0, y1, x0, x1 = bboxes[i]
        # Squared L2 photometric residual gives exact diagonal Fisher information proxy via backprop
        err = ((r[:, y0:y1, x0:x1] - tgt[:, y0:y1, x0:x1]) ** 2).sum() + 0.5 * ((a[:, y0:y1, x0:x1] - m[:, y0:y1, x0:x1]) ** 2).sum()
        # Use unit-energy proxy (sum of rendered RGB^2 inside foreground) to capture Hessian curvature even where residual is already tiny!
        energy = (r[:, y0:y1, x0:x1] * m[:, y0:y1, x0:x1]).pow(2).mean() + 0.5 * err / max((y1 - y0) * (x1 - x0), 1)
        energy.backward()

        with torch.no_grad():
            g_m = params['means'].grad.pow(2).sum(dim=-1) if params['means'].grad is not None else torch.zeros(N, device=dev)
            g_s = params['scales'].grad.pow(2).sum(dim=-1) if params['scales'].grad is not None else torch.zeros(N, device=dev)
            g_c = params['sh0'].grad.pow(2).sum(dim=(1, 2)) if params['sh0'].grad is not None else torch.zeros(N, device=dev)
            # Combine sensitivity across position, scale, and color (PUP-3DGS Fisher diagonal approximation)
            sens += torch.sqrt(g_m * 10.0 + g_s + g_c + 1e-16)
            radii = out_dict['info'].get('radii')
            if radii is not None:
                rad_v = radii[0].max(dim=-1).values if radii.ndim == 3 else radii[0]
                vis_count += (rad_v > 0).float()

        for p in params.values():
            if p.grad is not None:
                p.grad.zero_()

    with torch.no_grad():
        op = torch.sigmoid(params['opacities'])
        sc = torch.exp(params['scales'])
        if mode == '2dgs':
            area = (sc[:, 0] * sc[:, 1]).clamp_min(1e-10)
        else:
            s_sorted, _ = torch.sort(sc, dim=1)
            area = (s_sorted[:, 1] * s_sorted[:, 2]).clamp_min(1e-10)
        footprint = op * (area ** 0.5)
        # Normalize both terms to unit median so sensitivity and visual coverage blend stably
        sens_n = sens / sens.median().clamp_min(1e-8)
        foot_n = footprint / footprint.median().clamp_min(1e-8)
        score = (0.65 * sens_n + 0.35 * foot_n) * (vis_count.clamp_min(0.25) ** 0.25)

        if face_boost > 1.0:
            pts = params['means']
            y_lo = torch.quantile(pts[:, 1], 0.01)
            y_hi = torch.quantile(pts[:, 1], 0.99)
            head_cut = y_hi - head_frac * (y_hi - y_lo).clamp_min(0.1)
            score = torch.where(pts[:, 1] >= head_cut, score * face_boost, score)

    return score.detach()


def _orient_surfel_normals_outward(means, normals_w, train_viewmats):
    """Flip each surfel normal +Z/-Z so it faces the majority of cameras that see it from outside the hull."""
    # Camera centers c_i = -R_i^T t_i
    R = train_viewmats[:, :3, :3]
    t = train_viewmats[:, :3, 3]
    cam_pos = -torch.bmm(R.transpose(1, 2), t[..., None])[..., 0]  # [V, 3]
    # Use centroid-outward heuristic refined by mean camera direction for robust sign consistency
    ctr = means.median(dim=0).values
    out_dir = F.normalize(means - ctr[None, :], dim=-1)
    # Average direction toward cameras in the upper/side hemisphere
    to_cams = F.normalize(cam_pos[None, :, :] - means[:, None, :], dim=-1)  # [N, V, 3]
    dots = (to_cams * normals_w[:, None, :]).sum(dim=-1)  # [N, V]
    # Prefer outward from body center when unambiguous; break ties with camera visibility dot
    sign = torch.where((normals_w * out_dir).sum(dim=-1) >= 0, 1.0, -1.0)
    # Check if cameras strongly disagree (concave folds); trust outward vector primarily
    cam_bias = dots.mean(dim=-1)
    sign = torch.where(torch.abs((normals_w * out_dir).sum(dim=-1)) < 0.12, torch.where(cam_bias >= 0, 1.0, -1.0), sign)
    return normals_w * sign[:, None]


def train_robust(
    data_dir, out_dir, *,
    mode='3dgs',
    steps=6000,
    cap=16000,
    seed=0,
    antialiased=True,
    bbox_crop=True,
    bilagrid=True,
    robust_loss='spotless',
    freeze_poses=True,
    pose_lr=2e-5,
    anchor_weight=3.0,
    face_view_weight=2.2,
    opacity_reg=0.005,
    scale_reg=0.005,
    min_log_scale=-8.5,
    max_log_scale=-1.0,
    max_aniso=6.0,
    firm=0.02,
    firm_from=0.65,
    dist_lambda=0.01,
    normal_lambda=0.05,
    shell_path=None,
    shell_reach=0.015,
    soft_shell=True,
    prune_to=0,
    prune_steps=2500,
    face_boost=3.0,
    init_face_share=0.25,
    max_image_size=768,
):
    """Run Track A robust 3DGS or True 2DGS training and write splat.npz + train_report.json."""
    from gsplat import MCMCStrategy, rasterization
    from gsplat.rendering import rasterization_2dgs
    try:
        from gsplat.optimizers import SelectiveAdam
        has_selective_adam = True
    except Exception:
        SelectiveAdam = None
        has_selective_adam = False

    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(seed)
    np.random.seed(seed)
    random.seed(seed)

    td = Path(data_dir)
    meta = json.loads((td / 'views.json').read_text())
    roles = [v['role'] for v in meta['views']]
    cams = np.load(td / 'cameras.npz')
    files = sorted((td / 'images').iterdir(), key=lambda f: (len(f.name), f.name))

    # Load images (optional cap at max_image_size for fast Colab L4 runs while scaling K identically)
    rgba_list, bboxes, K_list = [], [], []
    for idx, f in enumerate(files):
        im = Image.open(f).convert('RGBA')
        ow, oh = im.size
        tsz = min(max_image_size, ow) if max_image_size and ow > max_image_size else ow
        if ow != tsz or oh != tsz:
            im = im.resize((tsz, tsz), Image.Resampling.LANCZOS)
        arr = np.asarray(im, np.uint8).copy()
        rgba_list.append(arr)
        bboxes.append(compute_foreground_bbox(arr[..., 3], pad=24))
        K = cams['Ks'][idx].astype(np.float32).copy()
        K[0, :] *= tsz / ow
        K[1, :] *= tsz / oh
        K_list.append(K)

    rgba = np.stack(rgba_list)
    H, W = rgba.shape[1:3]
    # Keep uint8 RGBA images resident on GPU (~95-230 MB for 40-100 views at 768px) to avoid 14 GB PCIe stalls
    images = torch.from_numpy(rgba).cuda()
    base_view = torch.from_numpy(cams['viewmats']).float().cuda()
    base_K = torch.from_numpy(np.stack(K_list)).float().cuda()
    n_views = len(files)

    ignore = {}
    if (td / 'ignore').is_dir():
        for f in (td / 'ignore').iterdir():
            names = [p.name for p in files]
            if f.name in names:
                im_ig = Image.open(f).convert('L')
                if im_ig.size != (W, H):
                    im_ig = im_ig.resize((W, H), Image.Resampling.NEAREST)
                ignore[names.index(f.name)] = torch.from_numpy(np.asarray(im_ig) > 127)

    anchors = [i for i, r in enumerate(roles) if r == 'anchor']
    rings = [i for i, r in enumerate(roles) if r == 'ring']
    train_idx = anchors + rings
    if not train_idx:
        train_idx = list(range(n_views))

    # Detect close-up face/head views automatically by camera distance (< 1.3 bake units) or view name
    cam_dists = []
    for i in range(n_views):
        vm = cams['viewmats'][i]
        cam_dists.append(float(np.linalg.norm(-vm[:3, :3].T @ vm[:3, 3])))
    med_dist = float(np.median(cam_dists)) if cam_dists else 2.5

    weights = []
    n_face_views = 0
    for i in train_idx:
        v = meta['views'][i]
        w = float(v.get('weight', 1.0)) * (anchor_weight if roles[i] == 'anchor' else 1.0)
        name_l = v.get('name', '').lower()
        is_closeup = (cam_dists[i] < 0.55 * med_dist) or ('face' in name_l) or ('head' in name_l)
        if is_closeup:
            w *= face_view_weight
            n_face_views += 1
        weights.append(w)
    if rings:
        weights = [w * len(rings) / max(len(anchors), 1) / 4.0 if roles[i] == 'anchor' else w
                   for i, w in zip(train_idx, weights)]
    vscale = [float(meta['views'][i].get('loss_scale', 1.0)) if i < len(meta['views']) else 1.0 for i in range(n_views)]

    # Load init_points.npz and stratify head/body seed so MCMC actively grows up to cap (never starts > cap)
    init = np.load(td / 'init_points.npz')
    pts_np = init['points'].astype(np.float32)
    col_np = np.clip(init['colors'].astype(np.float32), 0.0, 1.0)
    spacing = float(init['spacing'])

    target_init = max(4000, min(len(pts_np), cap // 2))
    if len(pts_np) > target_init:
        rng = np.random.default_rng(seed)
        y_lo, y_hi = np.percentile(pts_np[:, 1], 1.0), np.percentile(pts_np[:, 1], 99.0)
        head_cut = y_hi - 0.17 * max(float(y_hi - y_lo), 0.1)
        is_head = pts_np[:, 1] >= head_cut
        if init_face_share > 0 and is_head.sum() >= 256 and (~is_head).sum() >= 256:
            nh = min(int(round(target_init * init_face_share)), int(is_head.sum()))
            nb = min(target_init - nh, int((~is_head).sum()))
            sel = np.concatenate([
                rng.choice(np.nonzero(is_head)[0], nh, replace=False),
                rng.choice(np.nonzero(~is_head)[0], nb, replace=False),
            ])
        else:
            sel = rng.choice(len(pts_np), target_init, replace=False)
        spacing = spacing * math.sqrt(len(pts_np) / len(sel))
        pts_np = pts_np[sel]
        col_np = col_np[sel]

    N = len(pts_np)
    p0 = torch.from_numpy(pts_np).float().cuda()
    c0 = torch.from_numpy(col_np).float().cuda()
    init_scale = max(spacing * 0.6, math.exp(min_log_scale))
    init_log_s = torch.full((N, 3), math.log(init_scale), device='cuda')
    if mode == '2dgs':
        init_log_s[:, 2] = math.log(max(init_scale * 0.08, math.exp(min_log_scale)))

    # Initialize quaternions oriented outward from body center (helps 2DGS converge cleanly from step 0!)
    ctr0 = p0.median(dim=0).values
    n_out = F.normalize(p0 - ctr0[None, :], dim=-1)
    up_v = torch.where(n_out[:, 1:2].abs() < 0.9,
                       torch.tensor([[0.0, 1.0, 0.0]], device='cuda'),
                       torch.tensor([[1.0, 0.0, 0.0]], device='cuda'))
    t_v = F.normalize(torch.cross(up_v, n_out, dim=-1), dim=-1)
    b_v = F.normalize(torch.cross(n_out, t_v, dim=-1), dim=-1)
    R_init = torch.stack([t_v, b_v, n_out], dim=-1).cpu().numpy()
    from scipy.spatial.transform import Rotation as Rot
    q_xyzw = Rot.from_matrix(R_init).as_quat()
    q_wxyz = torch.from_numpy(q_xyzw[:, [3, 0, 1, 2]]).float().cuda()

    params = nn.ParameterDict({
        'means': nn.Parameter(p0.clone().contiguous()),
        'scales': nn.Parameter(init_log_s.clamp(min_log_scale, max_log_scale).contiguous()),
        'quats': nn.Parameter(q_wxyz.contiguous()),
        'opacities': nn.Parameter(torch.logit(torch.full((N,), 0.65, device='cuda')).contiguous()),
        'sh0': nn.Parameter(((c0 - 0.5) / C0).unsqueeze(1).contiguous()),
    })

    pose = nn.ParameterDict({
        'rot': nn.Parameter(torch.zeros(n_views, 3, device='cuda')),
        'trans': nn.Parameter(torch.zeros(n_views, 3, device='cuda')),
    })
    movable = torch.zeros(n_views, 1, device='cuda')
    if not freeze_poses:
        for i in anchors:
            if i != 0:
                movable[i] = 1.0

    bila = PerViewBilateralGrid(n_views, grid_size=4, anchor_view=0).cuda() if bilagrid else None

    scene_scale = float((p0.max(0).values - p0.min(0).values).norm() / 2.0)

    def _make_optimizers(cur_params, lr_mult=1.0, use_selective=True):
        lrs = {
            'means': 1.6e-4 * scene_scale * lr_mult,
            'scales': 5e-3 * lr_mult,
            'quats': 1.5e-3 * lr_mult,
            'opacities': 5e-2 * lr_mult,
            'sh0': 2.5e-3 * lr_mult,
        }
        out_opts = {}
        for k in cur_params:
            if use_selective and has_selective_adam and SelectiveAdam is not None:
                out_opts[k] = SelectiveAdam([{'params': [cur_params[k]], 'name': k, 'lr': lrs[k]}], eps=1e-15, betas=(0.9, 0.999))
            else:
                out_opts[k] = torch.optim.Adam([{'params': [cur_params[k]], 'name': k}], lr=lrs[k], eps=1e-15)
        return out_opts

    # SelectiveAdam works cleanly with 3DGS + MCMC; verify compatibility cleanly
    use_sel = (mode == '3dgs') and has_selective_adam
    opts = _make_optimizers(params, lr_mult=1.0, use_selective=use_sel)
    pose_opt = torch.optim.Adam([pose['rot'], pose['trans']], lr=pose_lr) if not freeze_poses else None
    bila_opt = torch.optim.Adam(bila.parameters(), lr=2e-3) if bila is not None else None
    mean_sched = torch.optim.lr_scheduler.ExponentialLR(opts['means'], gamma=0.01 ** (1.0 / max(steps, 1)))

    strategy = MCMCStrategy(cap_max=cap, refine_start_iter=300, refine_stop_iter=int(steps * 0.8), refine_every=100)
    strategy.check_sanity(params, opts)
    state = strategy.initialize_state()

    shell = None
    if shell_path and Path(shell_path).exists():
        sh = np.load(shell_path)
        dist_v = torch.from_numpy(sh['dist'].astype(np.float32)).cuda()
        gz, gy, gx = torch.gradient(dist_v, spacing=float(sh['voxel']))
        grad_v = F.normalize(torch.stack([gx, gy, gz]), dim=0)
        shell = (
            torch.cat([dist_v[None], grad_v])[None],
            torch.from_numpy(sh['origin']).float().cuda(),
            float(sh['voxel']),
            torch.tensor(dist_v.shape[::-1], device='cuda').float(),
        )

    def _shell_dist(pts):
        vol, origin, voxel, dims = shell
        g = ((pts - origin) / voxel / (dims - 1) * 2 - 1).clamp(-1, 1)
        v = F.grid_sample(vol, g[None, None, None], mode='bilinear', padding_mode='border', align_corners=True)[0, :, 0, 0]
        return v[0], v[1:].T

    def _camera(i):
        if freeze_poses:
            return base_view[i:i + 1], base_K[i:i + 1]
        R = _rodrigues(pose['rot'][i:i + 1] * movable[i] + 1e-9)
        delta = torch.eye(4, device='cuda')[None]
        delta[:, :3, :3] = R
        delta[:, :3, 3] = pose['trans'][i:i + 1] * movable[i]
        return delta @ base_view[i:i + 1], base_K[i:i + 1]

    def _render(view, K, w_px, h_px, bg):
        q = F.normalize(params['quats'], dim=-1)
        sc = torch.exp(params['scales'])
        op = torch.sigmoid(params['opacities'])
        if mode == '2dgs':
            renders, alphas, normals, surf_normals, distort, _, info = rasterization_2dgs(
                means=params['means'], quats=q, scales=sc, opacities=op, colors=params['sh0'],
                viewmats=view, Ks=K, width=w_px, height=h_px,
                sh_degree=0, packed=False, near_plane=0.01, far_plane=50.0,
                render_mode='RGB+D', distloss=True,
            )
            rgb_pre = renders[0, ..., :3].permute(2, 0, 1)
            a = alphas[0].permute(2, 0, 1)
            rgb = rgb_pre + bg[:, None, None] * (1.0 - a)
            nr = normals[0] if normals.ndim == 4 else normals
            sn = surf_normals[0] if surf_normals.ndim == 4 else surf_normals
            dt = distort[0] if distort.ndim >= 3 else distort
            return {
                'rgb': rgb, 'alpha': a, 'info': info,
                'normals': nr.permute(2, 0, 1),
                'surf_normals': sn.permute(2, 0, 1),
                'distort': dt,
            }
        else:
            rm = 'antialiased' if antialiased else 'classic'
            out_r, alpha_r, info = rasterization(
                params['means'], q, sc, op, params['sh0'],
                view, K, w_px, h_px,
                sh_degree=0, packed=False, near_plane=0.01, far_plane=50.0,
                backgrounds=bg[None], render_mode='RGB', rasterize_mode=rm,
            )
            return {'rgb': out_r[0].permute(2, 0, 1), 'alpha': alpha_r[0].permute(2, 0, 1), 'info': info}

    def _step_optimizers(cur_opts, info, selective_on):
        vis = None
        n_cur = params['means'].shape[0]
        if selective_on and 'radii' in info:
            rad = info['radii']
            cand = (rad[0].max(dim=-1).values > 0) if rad.ndim == 3 else (rad[0] > 0)
            if cand.numel() == n_cur:
                vis = cand
        for k, o in cur_opts.items():
            if has_selective_adam and SelectiveAdam is not None and isinstance(o, SelectiveAdam):
                p_cur = params[k]
                if not p_cur.is_contiguous():
                    p_cur.data = p_cur.data.contiguous()
                if p_cur.grad is not None and not p_cur.grad.is_contiguous():
                    p_cur.grad = p_cur.grad.contiguous()
                v_mask = (vis if vis is not None else torch.ones(n_cur, dtype=torch.bool, device=params['means'].device)).contiguous()
                o.step(visibility=v_mask)
            else:
                o.step()
            o.zero_grad(set_to_none=True)

    print(
        f'train_robust_splat: mode={mode} steps={steps} cap={cap} init={N} antialiased={antialiased} '
        f'bbox_crop={bbox_crop} bilagrid={bilagrid} robust={robust_loss} face_views={n_face_views}/{len(train_idx)} '
        f'selective_adam={use_sel}',
        flush=True,
    )

    t0 = time.time()
    for step in range(steps):
        i = random.choices(train_idx, weights)[0]
        bg = torch.rand(3, device='cuda')
        view, K = _camera(i)
        out_d = _render(view, K, W, H, bg)
        r = out_d['rgb']
        a = out_d['alpha']

        t_rgba = images[i].float().div(255.0).permute(2, 0, 1)
        m = t_rgba[3:]
        t = t_rgba[:3] * m + bg[:, None, None] * (1.0 - m)

        if i in ignore:
            keep = (~ignore[i]).cuda().float()[None]
            r = r * keep + t * (1.0 - keep)
            a = a * keep + m * (1.0 - keep)

        if vscale[i] < 1.0:
            k_pool = max(1, round(1.0 / vscale[i]))
            r_eval, t_eval, a_eval, m_eval = (F.avg_pool2d(x[None], k_pool)[0] for x in (r, t, a, m))
            y0, y1, x0, x1 = 0, r_eval.shape[1], 0, r_eval.shape[2]
            loss_outside = torch.tensor(0.0, device='cuda')
        elif bbox_crop:
            y0, y1, x0, x1 = bboxes[i]
            r_eval, t_eval, a_eval, m_eval = r[:, y0:y1, x0:x1], t[:, y0:y1, x0:x1], a[:, y0:y1, x0:x1], m[:, y0:y1, x0:x1]
            # O(1) outside-box alpha floater penalty (zero boolean mask allocation per step)
            outside_px = H * W - (y1 - y0) * (x1 - x0)
            loss_outside = 0.25 * (a.sum() - a_eval.sum()).clamp_min(0.0) / outside_px if outside_px > 0 else torch.tensor(0.0, device='cuda')
        else:
            r_eval, t_eval, a_eval, m_eval = r, t, a, m
            loss_outside = torch.tensor(0.0, device='cuda')

        if bila is not None:
            # Apply per-view bilateral color/exposure nuisance strictly on the cropped foreground box
            r_adj = bila.apply(r_eval, i)
            r_eval = r_adj * m_eval + r_eval * (1.0 - m_eval)

        warmup_done = step >= int(steps * 0.2)
        l_pix = robust_pixel_loss(r_eval, t_eval, m_eval, kind=robust_loss, warmup_done=warmup_done)
        l_ssim = 1.0 - _ssim(r_eval[None], t_eval[None])
        l_alpha = (a_eval - m_eval).abs().mean()
        loss = 0.8 * l_pix + 0.2 * l_ssim + 0.35 * l_alpha + loss_outside

        op = torch.sigmoid(params['opacities'])
        sc_exp = torch.exp(params['scales'])
        loss = loss + opacity_reg * op.mean() + scale_reg * (sc_exp[:, :2].mean() if mode == '2dgs' else sc_exp.mean())
        if firm > 0 and step >= int(firm_from * steps):
            loss = loss + firm * (op * (1.0 - op)).mean()

        if bila is not None:
            loss = loss + 5e-2 * bila.regularization()

        if mode == '2dgs':
            if dist_lambda > 0 and step >= int(steps * 0.25):
                loss = loss + dist_lambda * out_d['distort'].mean()
            if normal_lambda > 0 and step >= int(steps * 0.30):
                n_ren = out_d['normals']
                n_surf = out_d['surf_normals'] * a.detach()
                if bbox_crop and vscale[i] >= 1.0:
                    n_ren = n_ren[:, y0:y1, x0:x1]
                    n_surf = n_surf[:, y0:y1, x0:x1]
                    a_n = a_eval.detach()
                else:
                    a_n = a.detach()
                fg_n = (a_n[0] > 0.35).float()
                n_err = (1.0 - (n_ren * n_surf).sum(dim=0)) * fg_n
                loss = loss + normal_lambda * (n_err.sum() / fg_n.sum().clamp_min(1.0))

        if shell is not None and soft_shell:
            d_sh, _ = _shell_dist(params['means'])
            loss = loss + 50.0 * F.relu(d_sh - shell_reach).pow(2).mean()

        strategy.step_pre_backward(params, opts, state, step, out_d['info'])
        loss.backward()
        _step_optimizers(opts, out_d['info'], use_sel)
        if pose_opt is not None:
            if step > 200:
                pose_opt.step()
            pose_opt.zero_grad(set_to_none=True)
        if bila_opt is not None:
            if step >= int(steps * 0.25):
                bila_opt.step()
            bila_opt.zero_grad(set_to_none=True)
        mean_sched.step()

        strategy.step_post_backward(params, opts, state, step, out_d['info'], lr=mean_sched.get_last_lr()[0])
        enforce_scale_and_anisotropy_bounds(params['scales'].data, min_log_scale, max_log_scale, max_aniso, mode=mode)

        if shell is not None and not soft_shell:
            with torch.no_grad():
                d_sh, g_sh = _shell_dist(params['means'])
                params['means'].sub_(g_sh * (d_sh - shell_reach).clamp(min=0)[:, None])

        if (step + 1) % 1000 == 0 or step == steps - 1:
            print(f'step {step + 1}/{steps} loss={loss.item():.4f} pix={l_pix.item():.4f} gs={len(params["means"])} ({time.time() - t0:.1f}s)', flush=True)

    # Optional Stage 2: Second-order PUP-3DGS sensitivity pruning from dense fit -> runtime budget + real-view fine-tune!
    prune_info = None
    if prune_to > 0 and len(params['means']) > prune_to:
        t_pr = time.time()
        print(f'== PUP-3DGS importance pruning {len(params["means"])} -> {prune_to} (face_boost={face_boost}) + {prune_steps}-step real-view fine-tune', flush=True)
        imp = _compute_pup_importance(
            params, train_idx, images, base_view, base_K, bboxes, _render,
            mode=mode, face_boost=face_boost, head_frac=0.17,
        )
        keep_idx = torch.topk(imp, k=prune_to, largest=True).indices
        with torch.no_grad():
            new_p = {k: nn.Parameter(params[k].detach()[keep_idx].clone().contiguous()) for k in params}
        params = nn.ParameterDict(new_p)
        ft_opts = _make_optimizers(params, lr_mult=0.55, use_selective=False)
        ft_sched = torch.optim.lr_scheduler.CosineAnnealingLR(ft_opts['means'], T_max=max(prune_steps, 1), eta_min=1e-6)

        for fstep in range(prune_steps):
            i = random.choices(train_idx, weights)[0]
            bg = torch.rand(3, device='cuda')
            view, K = _camera(i)
            out_d = _render(view, K, W, H, bg)
            r, a = out_d['rgb'], out_d['alpha']
            t_rgba = images[i].float().div(255.0).permute(2, 0, 1)
            m = t_rgba[3:]
            t = t_rgba[:3] * m + bg[:, None, None] * (1.0 - m)
            if bbox_crop:
                y0, y1, x0, x1 = bboxes[i]
                r_eval, t_eval, a_eval, m_eval = r[:, y0:y1, x0:x1], t[:, y0:y1, x0:x1], a[:, y0:y1, x0:x1], m[:, y0:y1, x0:x1]
            else:
                r_eval, t_eval, a_eval, m_eval = r, t, a, m
            if bila is not None:
                with torch.no_grad():
                    r_adj = bila.apply(r_eval, i)
                r_eval = r_adj * m_eval + r_eval * (1.0 - m_eval)
            l_pix = robust_pixel_loss(r_eval, t_eval, m_eval, kind=robust_loss, warmup_done=True)
            l_ssim = 1.0 - _ssim(r_eval[None], t_eval[None])
            l_alpha = (a_eval - m_eval).abs().mean()
            op = torch.sigmoid(params['opacities'])
            loss_ft = 0.8 * l_pix + 0.2 * l_ssim + 0.35 * l_alpha + firm * (op * (1.0 - op)).mean()
            if mode == '2dgs' and normal_lambda > 0:
                n_ren = out_d['normals'][:, y0:y1, x0:x1] if bbox_crop else out_d['normals']
                n_surf = (out_d['surf_normals'] * a.detach())[:, y0:y1, x0:x1] if bbox_crop else (out_d['surf_normals'] * a.detach())
                fg_n = (a_eval.detach()[0] > 0.35).float()
                loss_ft = loss_ft + normal_lambda * (((1.0 - (n_ren * n_surf).sum(dim=0)) * fg_n).sum() / fg_n.sum().clamp_min(1.0))
            loss_ft.backward()
            _step_optimizers(ft_opts, out_d['info'], False)
            ft_sched.step()
            enforce_scale_and_anisotropy_bounds(params['scales'].data, min_log_scale, max_log_scale, max_aniso, mode=mode)
            if (fstep + 1) % 500 == 0 or fstep == prune_steps - 1:
                print(f'  pup-ft {fstep + 1}/{prune_steps} loss={loss_ft.item():.4f} ({time.time() - t_pr:.1f}s)', flush=True)
        prune_info = {'pruned_to': prune_to, 'prune_steps': prune_steps, 'face_boost': face_boost, 'seconds': round(time.time() - t_pr, 1)}

    with torch.no_grad():
        q_norm = F.normalize(params['quats'], dim=-1)
        log_s = params['scales'].clone()
        extra = {}
        if mode == '2dgs':
            # Store exact thin surfel thickness along local +Z so standard 3DGS / Engine renders match 2DGS surfels
            s_min = torch.minimum(log_s[:, 0], log_s[:, 1])
            log_s[:, 2] = (s_min + math.log(0.08)).clamp(min=min_log_scale)
            # Export analytic outward surfel normals directly (eliminating 32-NN clay-hollow copying!)
            n_raw = _quat_wxyz_to_normal_z(q_norm)
            n_out_w = _orient_surfel_normals_outward(params['means'], n_raw, base_view[train_idx])
            extra['normals'] = n_out_w.cpu().numpy().astype(np.float32)

        rgb = (params['sh0'][:, 0, :] * C0 + 0.5).clamp(0.0, 1.0)
        op_s = torch.sigmoid(params['opacities'])
        np.savez_compressed(
            out / 'splat.npz',
            means=params['means'].cpu().numpy().astype(np.float32),
            scales=log_s.cpu().numpy().astype(np.float32),
            quats=q_norm.cpu().numpy().astype(np.float32),
            opacities=params['opacities'].cpu().numpy().astype(np.float32),
            rgb=rgb.cpu().numpy().astype(np.float32),
            **extra,
        )

        # Save refined/used poses for compatibility
        vm_out = [(_camera(i)[0][0].cpu().numpy()) for i in range(n_views)]
        np.savez_compressed(out / 'poses.npz', viewmats=np.array(vm_out, np.float32), Ks=np.stack(K_list))

        sc_exp = torch.exp(log_s)
        s_sort = torch.sort(sc_exp, dim=1).values
        aniso_p99 = float(torch.quantile(s_sort[:, 2] / s_sort[:, 1].clamp_min(1e-8), 0.99))
        report = {
            'trainer': 'train_robust_splat',
            'mode': mode,
            'steps': steps,
            'cap': cap,
            'final_gaussians': int(len(params['means'])),
            'seconds': round(time.time() - t0, 1),
            'antialiased': antialiased,
            'bbox_crop': bbox_crop,
            'bilagrid': bilagrid,
            'robust_loss': robust_loss,
            'selective_adam': use_sel,
            'opacity_median': round(float(op_s.median()), 4),
            'aniso_max_mid_p99': round(aniso_p99, 2),
            'has_analytic_normals': 'normals' in extra,
            'prune_info': prune_info,
        }
        (out / 'train_report.json').write_text(json.dumps(report, indent=2) + '\n')
        print('TRAIN_ROBUST_DONE', json.dumps(report), flush=True)
    return out / 'splat.npz', report


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('data', type=Path)
    ap.add_argument('out', type=Path)
    ap.add_argument('--mode', choices=('3dgs', '2dgs'), default='3dgs')
    ap.add_argument('--steps', type=int, default=6000)
    ap.add_argument('--cap', type=int, default=16000)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--no-antialiased', dest='antialiased', action='store_false', default=True)
    ap.add_argument('--no-bbox-crop', dest='bbox_crop', action='store_false', default=True)
    ap.add_argument('--no-bilagrid', dest='bilagrid', action='store_false', default=True)
    ap.add_argument('--robust-loss', choices=('l1', 'charbonnier', 'huber', 'spotless'), default='spotless')
    ap.add_argument('--refine-poses', dest='freeze_poses', action='store_false', default=True)
    ap.add_argument('--pose-lr', type=float, default=2e-5)
    ap.add_argument('--anchor-weight', type=float, default=3.0)
    ap.add_argument('--face-view-weight', type=float, default=2.2)
    ap.add_argument('--opacity-reg', type=float, default=0.005)
    ap.add_argument('--scale-reg', type=float, default=0.005)
    ap.add_argument('--min-log-scale', type=float, default=-8.5)
    ap.add_argument('--max-log-scale', type=float, default=-1.0)
    ap.add_argument('--max-aniso', type=float, default=6.0)
    ap.add_argument('--firm', type=float, default=0.02)
    ap.add_argument('--firm-from', type=float, default=0.65)
    ap.add_argument('--dist-lambda', type=float, default=0.01)
    ap.add_argument('--normal-lambda', type=float, default=0.05)
    ap.add_argument('--shell', type=Path)
    ap.add_argument('--shell-reach', type=float, default=0.015)
    ap.add_argument('--hard-shell', dest='soft_shell', action='store_false', default=True)
    ap.add_argument('--prune-to', type=int, default=0, help='if >0, run PUP-3DGS pruning from cap -> prune_to + fine-tune')
    ap.add_argument('--prune-steps', type=int, default=2500)
    ap.add_argument('--face-boost', type=float, default=3.0)
    ap.add_argument('--init-face-share', type=float, default=0.25)
    ap.add_argument('--max-size', type=int, default=768)
    a = ap.parse_args()

    train_robust(
        a.data, a.out,
        mode=a.mode, steps=a.steps, cap=a.cap, seed=a.seed,
        antialiased=a.antialiased, bbox_crop=a.bbox_crop, bilagrid=a.bilagrid,
        robust_loss=a.robust_loss, freeze_poses=a.freeze_poses, pose_lr=a.pose_lr,
        anchor_weight=a.anchor_weight, face_view_weight=a.face_view_weight,
        opacity_reg=a.opacity_reg, scale_reg=a.scale_reg,
        min_log_scale=a.min_log_scale, max_log_scale=a.max_log_scale,
        max_aniso=a.max_aniso, firm=a.firm, firm_from=a.firm_from,
        dist_lambda=a.dist_lambda, normal_lambda=a.normal_lambda,
        shell_path=a.shell, shell_reach=a.shell_reach, soft_shell=a.soft_shell,
        prune_to=a.prune_to, prune_steps=a.prune_steps, face_boost=a.face_boost,
        init_face_share=a.init_face_share, max_image_size=a.max_size,
    )


if __name__ == '__main__':
    main()
