#!/usr/bin/env python3
"""TripoSplat + Iterative Difix3D+ Portrait-Only Hybrid (#11892 follow-up).

Tests whether pairing VAST-AI/TripoSplat's fast (38s), watertight 360° body geometry with
2-pass iterative NVIDIA Difix3D+ (`nvidia/difix_ref`) conditioned ONLY on canonical 2D portraits
(front.png + optional back/left/right.png — zero scaffold, zero VACE orbit, zero clay grids)
closes TripoSplat's tight-face softness and back-hallucination gap.

Key engineering details:
  1. Face-budget preparation: starts from dense TripoSplat (128k) pruned with strong head priority
     (`face_boost=6.0`) to runtime budget (e.g. 24k/32k), and optionally tangent-splits sparse head
     Gaussians so the face has >=4,500 Gaussians to encode crisp eyes, eyebrows, and mouth detail.
  2. Aspect-ratio-preserving studio matting & tight head cropping: mattes opaque-backdrop portraits
     onto exact studio grey [122,122,122] via border-seeded flood-fill and extracts 1:1 square body
     and tight head/shoulders references matching our camera framing without horizontal stretching.
  3. Silhouette-locked 2-pass iterative Difix3D+ distillation: preserves TripoSplat's watertight
     initial silhouette alpha (`alpha0`) while distilling sharpened RGB/scales/rotations from
     14 orbit + 12 tight face views (Pass 1) and 6 key orbit + 12 tight face views (Pass 2).

Usage:
  python3 tripo_difix_hybrid.py run TRIPOSPLAT.npz PORTRAITS_DIR OUT_DIR
      [--budget 32000] [--min-head-splats 4500] [--passes 2]
      [--difix-pkgs /workspace/asset-gpu/difix_pkgs] [--difix-repo /workspace/asset-gpu/Difix3D]
"""
import argparse
import json
import math
import os
import random
import shutil
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage
from scipy.spatial.transform import Rotation as Rot

SOTA_DIR = Path(__file__).resolve().parent
SUITE = SOTA_DIR.parent
for p in (SOTA_DIR, SUITE / 'bench', SUITE / 'painted', SUITE / 'gsplat'):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import eval_splat as ES  # noqa: E402
import painted_views as PV  # noqa: E402
import ply_io as PIO  # noqa: E402

C0 = 0.28209479177387814
STUDIO_GREY = (122, 122, 122)


def matte_portrait_to_rgba(img_path, bg_tol=26.0):
    """Extract clean foreground RGBA from a canonical portrait (uses real alpha if present, else border flood-fill)."""
    im = Image.open(img_path).convert('RGBA')
    arr = np.asarray(im, dtype=np.float32)
    rgb = arr[..., :3]
    a = arr[..., 3] / 255.0

    # If the portrait already carries a genuine transparency cutout, use it directly
    if float((a < 0.1).mean()) > 0.05:
        return arr.astype(np.uint8)

    H, W = rgb.shape[:2]
    border = np.concatenate([rgb[0, :], rgb[-1, :], rgb[:, 0], rgb[:, -1]], axis=0)
    bg_col = np.median(border, axis=0)
    dist = np.linalg.norm(rgb - bg_col[None, None, :], axis=-1)

    # Border-connected pixels within bg_tol of the backdrop color form the background mask
    cand_bg = dist <= bg_tol
    seeds = np.zeros((H, W), dtype=bool)
    seeds[0, :] = cand_bg[0, :]
    seeds[-1, :] = cand_bg[-1, :]
    seeds[:, 0] = cand_bg[:, 0]
    seeds[:, -1] = cand_bg[:, -1]

    labeled, _ = ndimage.label(cand_bg)
    border_labels = np.unique(labeled[seeds])
    border_labels = border_labels[border_labels > 0]
    is_bg = np.isin(labeled, border_labels)

    # Soft 1.5px anti-aliased edge transition
    fg = ~is_bg
    fg = ndimage.binary_closing(fg, iterations=1)
    # Remove tiny isolated specks outside the main body
    lab_fg, n_fg = ndimage.label(fg)
    if n_fg > 1:
        sizes = ndimage.sum(fg, lab_fg, range(1, n_fg + 1))
        max_sz = float(np.max(sizes))
        keep_ids = [i + 1 for i, sz in enumerate(sizes) if sz >= 0.015 * max_sz]
        fg = np.isin(lab_fg, keep_ids)

    dist_out = ndimage.distance_transform_edt(~fg)
    soft_a = np.clip(1.0 - dist_out / 1.5, 0.0, 1.0)
    # Also gently erode bright/dark halo rim pixels still very close to bg_col
    soft_a = np.where((dist < bg_tol * 0.85) & (dist_out > 0.0), 0.0, soft_a)

    out = np.concatenate([rgb, np.clip(soft_a * 255.0, 0, 255)[..., None]], axis=-1)
    return np.clip(out, 0, 255).round().astype(np.uint8)


def _crop_and_pad_square(rgba, x0, y0, x1, y1, out_size=512, bg=STUDIO_GREY):
    """Crop [x0:x1, y0:y1] (allowing out-of-bounds padding) with exact 1:1 aspect ratio on studio grey."""
    H, W = rgba.shape[:2]
    bw = max(int(round(x1 - x0)), 16)
    bh = max(int(round(y1 - y0)), 16)
    side = max(bw, bh)
    cx = 0.5 * (x0 + x1)
    cy = 0.5 * (y0 + y1)
    sx0 = int(round(cx - side / 2.0))
    sy0 = int(round(cy - side / 2.0))

    canvas = np.zeros((side, side, 4), dtype=np.uint8)
    dx0 = max(0, -sx0)
    dy0 = max(0, -sy0)
    src_x0 = max(0, sx0)
    src_y0 = max(0, sy0)
    src_x1 = min(W, sx0 + side)
    src_y1 = min(H, sy0 + side)
    cw = max(0, src_x1 - src_x0)
    ch = max(0, src_y1 - src_y0)
    if cw > 0 and ch > 0:
        canvas[dy0:dy0 + ch, dx0:dx0 + cw] = rgba[src_y0:src_y1, src_x0:src_x1]

    arr = canvas.astype(np.float32) / 255.0
    bg_a = np.asarray(bg, dtype=np.float32)[None, None, :] / 255.0
    comp = arr[..., :3] * arr[..., 3:4] + bg_a * (1.0 - arr[..., 3:4])
    im = Image.fromarray(np.clip(comp * 255.0, 0, 255).round().astype(np.uint8), 'RGB')
    if im.size != (out_size, out_size):
        im = im.resize((out_size, out_size), Image.Resampling.LANCZOS)
    return im


def prepare_portrait_refs(portraits_dir, out_dir, size=512):
    """Build aspect-preserved studio-grey body & tight head reference crops from canonical portraits."""
    pdir = Path(portraits_dir)
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    refs = {}

    for key in ('front', 'back', 'left', 'right'):
        src = next((pdir / f for f in (f'{key}.png', f'{key}-key.png') if (pdir / f).exists()), None)
        if src is None:
            continue
        rgba = matte_portrait_to_rgba(src)
        fg = rgba[..., 3] > 128
        if not fg.any():
            continue
        ys, xs = np.nonzero(fg)
        y0, y1 = int(ys.min()), int(ys.max())
        x0, x1 = int(xs.min()), int(xs.max())
        h_char = max(y1 - y0, 32)

        # Full-body square ref with ~11% vertical margin (matches dist=2.55*H, fov=27°)
        pad_y = 0.11 * h_char
        body_im = _crop_and_pad_square(rgba, x0, y0 - pad_y, x1, y1 + pad_y, out_size=size)
        body_p = out / f'body_{key}.png'
        body_im.save(body_p)
        refs[f'body_{key}'] = str(body_p)

        # Tight head/shoulders crop (matches Face Close-Up dist=0.58*H, target=hi - 0.08*H, fov=27° -> visible span ~0.28*H)
        top_mask = fg & (np.arange(rgba.shape[0])[:, None] <= y0 + int(0.15 * h_char))
        if top_mask.any():
            _, hxs = np.nonzero(top_mask)
            hcx = float(np.median(hxs))
        else:
            hcx = 0.5 * (x0 + x1)
        head_span = 0.28 * h_char
        head_cy = y0 + 0.095 * h_char
        head_im = _crop_and_pad_square(
            rgba,
            hcx - 0.5 * head_span, head_cy - 0.5 * head_span,
            hcx + 0.5 * head_span, head_cy + 0.5 * head_span,
            out_size=size,
        )
        head_p = out / f'head_{key}.png'
        head_im.save(head_p)
        refs[f'head_{key}'] = str(head_p)

    return refs


def prepare_face_boosted_splat(splat_path, *, budget=32000, min_head_splats=4500, head_frac=0.17, seed=42):
    """Prune dense TripoSplat to runtime budget with heavy head boost, splitting sparse head Gaussians if needed."""
    sp = ES.load_renderable_splat(splat_path)
    if len(sp['means']) > budget:
        sp = PIO.prune_to_budget(sp, budget, face_boost=6.0, head_frac=head_frac)

    pts = sp['means']
    lo, hi = np.percentile(pts, 1.0, axis=0), np.percentile(pts, 99.0, axis=0)
    H = max(float(hi[1] - lo[1]), 0.2)
    head_cut = float(hi[1]) - head_frac * H
    is_head = pts[:, 1] >= head_cut
    n_head = int(is_head.sum())

    if 0 < n_head < min_head_splats:
        rng = np.random.default_rng(seed)
        need = min(min_head_splats - n_head, max(0, budget - len(pts)) + n_head)
        # If at budget, free low-impact body splats so total stays <= budget
        extra_needed = max(0, len(pts) + need - budget)
        if extra_needed > 0:
            body_idx = np.nonzero(~is_head)[0]
            if len(body_idx) > extra_needed + 2048:
                alpha = 1.0 / (1.0 + np.exp(-np.clip(sp['opacities'][body_idx], -20, 20)))
                sig = np.exp(np.clip(sp['scales'][body_idx], -12, 2))
                sc = alpha * (sig.prod(axis=1) ** (1.0 / 3.0))
                drop_local = np.argpartition(sc, extra_needed)[:extra_needed]
                keep_mask = np.ones(len(pts), dtype=bool)
                keep_mask[body_idx[drop_local]] = False
                sp = PIO.filter_splat(sp, keep_mask)
                pts = sp['means']
                is_head = pts[:, 1] >= head_cut

        head_idx = np.nonzero(is_head)[0]
        if len(head_idx) > 0:
            pick = rng.choice(head_idx, size=need, replace=True)
            sig = np.exp(np.clip(sp['scales'][pick], -10.0, 0.0))
            q_xyzw = sp['quats'][pick][:, [1, 2, 3, 0]]
            R = Rot.from_quat(q_xyzw).as_matrix()
            # Jitter child centres slightly along the Gaussian's own principal axes and shrink scale by 0.72x
            local_off = rng.normal(0.0, 0.35, (need, 3)).astype(np.float32) * sig
            world_off = np.einsum('nij,nj->ni', R, local_off).astype(np.float32)
            child_means = sp['means'][pick] + world_off
            child_means[:, 1] = np.maximum(child_means[:, 1], head_cut + 1e-4)
            # Also shrink the parent head splats slightly so overlapping children stay crisp
            new_scales_orig = sp['scales'].copy()
            new_scales_orig[head_idx] -= math.log(1.22)
            sp = {
                'means': np.concatenate([sp['means'], child_means], axis=0).astype(np.float32),
                'scales': np.concatenate([new_scales_orig, sp['scales'][pick] - math.log(1.45)], axis=0).astype(np.float32),
                'quats': np.concatenate([sp['quats'], sp['quats'][pick]], axis=0).astype(np.float32),
                'opacities': np.concatenate([sp['opacities'], sp['opacities'][pick]], axis=0).astype(np.float32),
                'rgb': np.concatenate([sp['rgb'], sp['rgb'][pick]], axis=0).astype(np.float32),
            }

    final_head = int((sp['means'][:, 1] >= head_cut).sum())
    return sp, {'total_splats': int(len(sp['means'])), 'head_splats': final_head, 'head_share': round(final_head / max(len(sp['means']), 1), 3)}


def _build_camera_rig(means, *, pass_idx=1, size=512):
    """Build orbit + dense tight-face cameras matched to canonical portrait references."""
    pts = np.asarray(means, dtype=np.float64)
    lo, hi = np.percentile(pts, 1, axis=0), np.percentile(pts, 99, axis=0)
    H = max(float(hi[1] - lo[1]), 0.2)
    body = [float((lo[0] + hi[0]) / 2.0), float((lo[1] + hi[1]) / 2.0), float((lo[2] + hi[2]) / 2.0)]
    top = pts[pts[:, 1] > hi[1] - 0.14 * H]
    head = [float(top[:, 0].mean()), float(hi[1] - 0.08 * H), float(top[:, 2].mean())] if len(top) else [0.0, hi[1] - 0.08 * H, 0.0]

    specs = []
    if pass_idx == 1:
        # 14 full-body orbit views covering 360° (incl. exact Front, 3/4, Side, Back)
        for k in range(14):
            az = (k * (360.0 / 14.0)) % 360.0
            el = 3.0 if (k % 2 == 0) else 8.0
            specs.append((f'body-{k:02d}', 'body', az, el, 2.55 * H, 27.0, body))
    else:
        # Pass 2 focuses on 6 key body angles + all 12 tight face angles
        for k, (az, el) in enumerate(((0, 3), (40, 4), (90, 3), (180, 4), (270, 3), (320, 4))):
            specs.append((f'body-p2-{k:02d}', 'body', float(az), float(el), 2.55 * H, 27.0, body))

    # 12 tight face/head close-ups across front hemisphere & mild elevation shifts
    face_angles = [
        ('face-00', 0.0, 4.0),
        ('face-p12', 12.0, 4.0),
        ('face-m12', 348.0, 4.0),
        ('face-p25', 25.0, 5.0),
        ('face-m25', 335.0, 5.0),
        ('face-p40', 40.0, 5.0),
        ('face-m40', 320.0, 5.0),
        ('face-p55', 55.0, 4.0),
        ('face-m55', 305.0, 4.0),
        ('face-hi', 0.0, 14.0),
        ('face-lo', 0.0, -5.0),
        ('face-p20-hi', 20.0, 12.0),
    ]
    for name, az, el in face_angles:
        specs.append((name, 'face', az, el, 0.58 * H, 27.0, head))

    out = []
    for name, kind, az, el, dist, fov, target in specs:
        vm, K = PV.camera(az, el, dist, fov, target, size=size)
        out.append({'name': name, 'kind': kind, 'az': az, 'el': el, 'viewmat': vm, 'K': K})
    return out


def _pick_portrait_ref(kind, az, refs):
    """Choose the nearest canonical body or head portrait reference by azimuth."""
    az_s = ((az + 180.0) % 360.0) - 180.0  # [-180, +180], 0=front, +90=left, -90=right, +-180=back
    prefix = 'head' if kind == 'face' else 'body'
    if kind == 'face':
        # Prefer front head ref for frontal/3Q views; use left/right head ref only at steep side angles if available
        if abs(az_s) <= 50.0 or (f'{prefix}_left' not in refs and f'{prefix}_right' not in refs):
            return refs[f'{prefix}_front'], f'{prefix}_front'
        if az_s > 50.0 and f'{prefix}_left' in refs:
            return refs[f'{prefix}_left'], f'{prefix}_left'
        if az_s < -50.0 and f'{prefix}_right' in refs:
            return refs[f'{prefix}_right'], f'{prefix}_right'
        return refs[f'{prefix}_front'], f'{prefix}_front'

    # Body views: pick angularly closest among available canonical portraits
    anchors = [('front', 0.0), ('left', 90.0), ('right', -90.0), ('back', 180.0)]
    avail = [(k, ang) for k, ang in anchors if f'body_{k}' in refs]
    best_k = min(avail, key=lambda ka: abs(((az_s - ka[1] + 180.0) % 360.0) - 180.0))[0]
    return refs[f'body_{best_k}'], f'body_{best_k}'


def _distill_silhouette_locked(sp_cur, sp_alpha_ref_views, difix_views, *, steps=1200, face_weight=2.6,
                               lr_scale=1.0, alpha_lock_w=0.45, anchor_w=2.5, seed=0):
    """Distill Difix3D+ cleaned views into splat while locking silhouette alpha to TripoSplat's watertight alpha."""
    import torch
    import torch.nn.functional as F
    from gsplat import rasterization

    torch.manual_seed(seed)
    np.random.seed(seed)
    random.seed(seed)

    params = torch.nn.ParameterDict({
        'means': torch.nn.Parameter(torch.from_numpy(sp_cur['means']).float().cuda()),
        'scales': torch.nn.Parameter(torch.from_numpy(sp_cur['scales']).float().cuda()),
        'quats': torch.nn.Parameter(torch.from_numpy(sp_cur['quats']).float().cuda()),
        'opacities': torch.nn.Parameter(torch.from_numpy(sp_cur['opacities']).float().cuda()),
        'sh0': torch.nn.Parameter(torch.from_numpy(((sp_cur['rgb'] - 0.5) / C0)[:, None, :]).float().cuda()),
    })
    means_anchor = params['means'].detach().clone()
    scene_scale = float((params['means'].detach().max(0).values - params['means'].detach().min(0).values).norm() / 2.0)

    opt = torch.optim.Adam([
        {'params': [params['means']], 'lr': 8e-5 * scene_scale * lr_scale},
        {'params': [params['scales']], 'lr': 3.5e-3 * lr_scale},
        {'params': [params['quats']], 'lr': 1.2e-3 * lr_scale},
        {'params': [params['opacities']], 'lr': 2.5e-2 * lr_scale},
        {'params': [params['sh0']], 'lr': 4.5e-3 * lr_scale},
    ], eps=1e-15)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=steps, eta_min=1e-5)

    def _ssim(x, y, ws=11):
        c = torch.arange(ws, device=x.device) - ws // 2
        g = torch.exp(-(c ** 2) / (2 * 1.5 ** 2))
        g = g / g.sum()
        w = (g[:, None] * g[None, :]).expand(x.shape[1], 1, ws, ws)
        f = lambda t: F.conv2d(t, w, padding=ws // 2, groups=t.shape[1])
        mx, my = f(x), f(y)
        sx, sy, sxy = f(x * x) - mx ** 2, f(y * y) - my ** 2, f(x * y) - mx * my
        return (((2 * mx * my + 1e-4) * (2 * sxy + 9e-4)) / ((mx ** 2 + my ** 2 + 1e-4) * (sx + sy + 9e-4))).mean()

    weights = [face_weight if v['kind'] == 'face' else 1.0 for v in difix_views]
    grey_bg = torch.tensor([122 / 255.0, 122 / 255.0, 122 / 255.0], dtype=torch.float32, device='cuda')

    t0 = time.time()
    for step in range(steps):
        idx = random.choices(range(len(difix_views)), weights)[0]
        v = difix_views[idx]
        a0 = sp_alpha_ref_views[idx]
        tgt = v['rgb'].cuda().float().div(255.0).permute(2, 0, 1)
        alpha_tgt = a0.cuda().float().div(255.0)[None]
        fg = (alpha_tgt > 0.25).float()
        H, W = tgt.shape[1], tgt.shape[2]

        sc = torch.exp(params['scales'])
        out_r, alpha_r, _ = rasterization(
            params['means'], F.normalize(params['quats'], dim=-1), sc,
            torch.sigmoid(params['opacities']), params['sh0'],
            v['vm'][None], v['K'][None], W, H,
            sh_degree=0, packed=False, near_plane=0.01, far_plane=50.0,
            backgrounds=grey_bg[None], render_mode='RGB',
        )
        ren = out_r[0].permute(2, 0, 1)
        a_pr = alpha_r[0].permute(2, 0, 1)

        ren_m = ren * fg + tgt * (1.0 - fg)
        loss_rgb = 0.72 * F.l1_loss(ren_m, tgt) + 0.28 * (1.0 - _ssim(ren_m[None], tgt[None]))
        loss_alpha = alpha_lock_w * F.l1_loss(a_pr, alpha_tgt)
        loss_anchor = anchor_w * F.mse_loss(params['means'], means_anchor)
        loss = loss_rgb + loss_alpha + loss_anchor

        opt.zero_grad()
        loss.backward()
        opt.step()
        sched.step()

        with torch.no_grad():
            params['scales'].clamp_(-9.0, -1.0)

        if (step + 1) % 500 == 0 or step == steps - 1:
            print(f'  hybrid distill {step + 1}/{steps} loss={loss.item():.4f} rgb={loss_rgb.item():.4f} ({time.time() - t0:.1f}s)', flush=True)

    with torch.no_grad():
        return {
            'means': params['means'].cpu().numpy().astype(np.float32),
            'scales': params['scales'].cpu().numpy().astype(np.float32),
            'quats': F.normalize(params['quats'], dim=-1).cpu().numpy().astype(np.float32),
            'opacities': params['opacities'].cpu().numpy().astype(np.float32),
            'rgb': (params['sh0'][:, 0, :] * C0 + 0.5).clamp(0, 1).cpu().numpy().astype(np.float32),
        }


def run_hybrid(splat_path, portraits_dir, out_dir, *, budget=32000, min_head_splats=4500,
               passes=2, size=512, difix_pkgs='/workspace/asset-gpu/difix_pkgs',
               difix_repo='/workspace/asset-gpu/Difix3D', model_id='nvidia/difix_ref'):
    """Run portrait-only TripoSplat -> face-boost -> iterative Difix3D+ 3D distillation."""
    import torch

    out = Path(out_dir)
    work = out / 'hybrid_work'
    work.mkdir(parents=True, exist_ok=True)
    t_total = time.time()

    refs = prepare_portrait_refs(portraits_dir, work / 'portrait_refs', size=size)
    if 'body_front' not in refs or 'head_front' not in refs:
        raise RuntimeError(f'missing usable front portrait in {portraits_dir}')

    sp_cur, prep_meta = prepare_face_boosted_splat(splat_path, budget=budget, min_head_splats=min_head_splats)
    print(f'prepared TripoSplat face-boosted init: {prep_meta}', flush=True)

    # Invoke difix_distill.py `clean` subprocess with isolated diffusers==0.25.1 PYTHONPATH
    difix_script = SOTA_DIR / 'difix_distill.py'
    env = os.environ.copy()
    old_pp = env.get('PYTHONPATH', '')
    env['PYTHONPATH'] = ':'.join([str(difix_pkgs), str(Path(difix_repo) / 'src')] + ([old_pp] if old_pp else []))

    for p_idx in range(1, passes + 1):
        p_work = work / f'pass{p_idx}'
        for sub in ('renders', 'alphas'):
            (p_work / sub).mkdir(parents=True, exist_ok=True)

        ren = ES.SplatRenderer(sp_cur, cpu_ok=False)
        cams = _build_camera_rig(sp_cur['means'], pass_idx=p_idx, size=size)
        manifest = []
        alpha_tensors = []

        for idx, cv in enumerate(cams):
            rgb, alpha, _ = ren.render(cv['viewmat'], cv['K'], size, size, bg=(122 / 255.0,) * 3)
            ren_p = p_work / 'renders' / f'{idx:03d}.png'
            alp_p = p_work / 'alphas' / f'{idx:03d}.png'
            Image.fromarray(np.clip(rgb * 255.0, 0, 255).round().astype(np.uint8), 'RGB').save(ren_p)
            a_u8 = np.clip(alpha * 255.0, 0, 255).round().astype(np.uint8)
            Image.fromarray(a_u8, 'L').save(alp_p)
            alpha_tensors.append(torch.from_numpy(a_u8.copy()))

            ref_path, ref_name = _pick_portrait_ref(cv['kind'], cv['az'], refs)
            manifest.append({
                'index': idx, 'name': cv['name'], 'kind': cv['kind'],
                'az': cv['az'], 'el': cv['el'], 'ref_name': ref_name,
                'render': str(ren_p), 'alpha': str(alp_p), 'ref': ref_path,
            })

        man_p = p_work / 'manifest.json'
        man_p.write_text(json.dumps(manifest, indent=2) + '\n')

        print(f'== Pass {p_idx}/{passes}: running nvidia/difix_ref on {len(manifest)} portrait-conditioned views ...', flush=True)
        subprocess.run([sys.executable, '-u', str(difix_script), 'clean', str(man_p), str(p_work), '--model-id', model_id], check=True, env=env)

        strip_src = p_work / 'difix_2d_strip.png'
        if strip_src.exists():
            shutil.copy2(strip_src, out / f'hybrid_pass{p_idx}_2d_strip.png')

        cleaned_man = json.loads(man_p.read_text())
        difix_views = []
        for idx, item in enumerate(cleaned_man):
            rgb_u8 = np.asarray(Image.open(item['cleaned']).convert('RGB'), np.uint8).copy()
            difix_views.append({
                'kind': item['kind'],
                'vm': torch.from_numpy(cams[idx]['viewmat']).float().cuda(),
                'K': torch.from_numpy(cams[idx]['K']).float().cuda(),
                'rgb': torch.from_numpy(rgb_u8),
            })

        steps = 1200 if p_idx == 1 else 1000
        lr_scale = 1.0 if p_idx == 1 else 0.55
        anchor_w = 2.5 if p_idx == 1 else 4.0
        sp_cur = _distill_silhouette_locked(
            sp_cur, alpha_tensors, difix_views,
            steps=steps, face_weight=2.6, lr_scale=lr_scale, alpha_lock_w=0.45, anchor_w=anchor_w, seed=p_idx,
        )

    out_npz = PIO.save_splat_npz(sp_cur, out / 'splat.npz')
    meta = {
        'method': 'TripoSplat+Difix3D+Hybrid',
        'model': f'VAST-AI/TripoSplat + {model_id}',
        'passes': passes,
        'total_seconds': round(time.time() - t_total, 2),
        'portrait_refs': sorted(refs.keys()),
        **prep_meta,
    }
    (out / 'hybrid_meta.json').write_text(json.dumps(meta, indent=2) + '\n')
    print(f'hybrid complete in {meta["total_seconds"]}s -> {out_npz}', flush=True)
    return out_npz, meta


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)

    pp = sub.add_parser('prep-refs', help='Test portrait matting & tight head crop extraction locally')
    pp.add_argument('portraits_dir', type=Path)
    pp.add_argument('out_dir', type=Path)
    pp.add_argument('--size', type=int, default=512)

    pr = sub.add_parser('run', help='Run full TripoSplat + Iterative Difix3D+ hybrid on GPU')
    pr.add_argument('splat_npz', type=Path)
    pr.add_argument('portraits_dir', type=Path)
    pr.add_argument('out_dir', type=Path)
    pr.add_argument('--budget', type=int, default=32000)
    pr.add_argument('--min-head-splats', type=int, default=4500)
    pr.add_argument('--passes', type=int, default=2)
    pr.add_argument('--size', type=int, default=512)
    pr.add_argument('--difix-pkgs', default='/workspace/asset-gpu/difix_pkgs')
    pr.add_argument('--difix-repo', default='/workspace/asset-gpu/Difix3D')

    a = ap.parse_args()
    if a.cmd == 'prep-refs':
        refs = prepare_portrait_refs(a.portraits_dir, a.out_dir, size=a.size)
        print(json.dumps(refs, indent=2))
    else:
        run_hybrid(
            a.splat_npz, a.portraits_dir, a.out_dir,
            budget=a.budget, min_head_splats=a.min_head_splats,
            passes=a.passes, size=a.size,
            difix_pkgs=a.difix_pkgs, difix_repo=a.difix_repo,
        )


if __name__ == '__main__':
    main()
