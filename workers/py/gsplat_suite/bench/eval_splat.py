#!/usr/bin/env python3
"""Non-circular splat benchmark evaluator combining hard quantitative metrics and visual critic (#11889).

Evaluates any splat artifact (.npz in bake frame, or .vsplat / Engine .glb in scaffold metres) on:
  1. Structural health histograms (opacity, anisotropy, log-scale span, overdraw proxy, normals).
  2. Held-out calibrated views (never training anchors/rings): LPIPS, DINOv2 cosine, subject PSNR/SSIM,
     face-region PSNR/SSIM/edge sharpness, edge energy ratio, alpha hole rate, halo spill rate, plus
     exact depth MAE (mm) & normal error (deg) on synthetic-gt.
  3. Animated clip temporal flicker (when walk/idle clip renders exist).
  4. Standardized 8-panel critic inspection sheet (Ref + Front/3Q/Side/Back + Tight Face Front/3Q)
     graded by gemini-4-hydrogen (thinking_level=medium) via visual_critic.py.

Usage:
  python3 eval_splat.py eval SUBJECT_ID ARTIFACT OUT_DIR [--chars-root DIR] [--synthetic-root DIR]
      [--size 768] [--critic] [--cpu-ok] [--label baseline]
  python3 eval_splat.py summarize RUN_DIR [--out summary.md]
"""
import argparse
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.spatial.transform import Rotation as Rot

BENCH_DIR = Path(__file__).resolve().parent
SUITE = BENCH_DIR.parent
for p in (BENCH_DIR, SUITE / 'gsplat', SUITE / 'painted', SUITE / 'scaffold'):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import metrics as M  # noqa: E402
import panel as P  # noqa: E402
import painted_views as PV  # noqa: E402
import visual_critic as VC  # noqa: E402


def load_renderable_splat(path, transform_path=None):
    """Load Gaussians in bake camera space (means, log_scale, quats_wxyz, opacities_logit, rgb)."""
    p = Path(path)
    suf = p.suffix.lower()
    in_metres = suf in ('.vsplat', '.glb')

    if suf == '.npz':
        with np.load(p) as d:
            means = d['means'].astype(np.float64)
            scales = d['scales'].astype(np.float64)
            log_scale = scales if scales.min() < 0 else np.log(np.maximum(scales, 1e-12))
            quats = d['quats'].astype(np.float64)  # wxyz
            op = d['opacities'].reshape(-1).astype(np.float64)
            logit = op if (op.min() < 0 or op.max() > 1) else np.log(np.clip(op, 1e-5, 1 - 1e-5) / (1 - np.clip(op, 1e-5, 1 - 1e-5)))
            rgb = d['rgb'].astype(np.float64)
            if rgb.max() > 1.5:
                rgb = rgb / 255.0
    elif suf == '.vsplat':
        import vsplat_to_glb as V
        v = V.read_vsplat(str(p))
        means = v['position'].astype(np.float64)
        log_scale = v['log_scale'].astype(np.float64)
        q_xyzw = v['quat_xyzw'].astype(np.float64)
        quats = q_xyzw[:, [3, 0, 1, 2]]
        logit = v['logit'].astype(np.float64)
        rgb = v['color'].astype(np.float64) / 255.0
    elif suf == '.glb':
        import vsplat_to_glb as V
        raw = p.read_bytes()
        doc, acc = V.read_glb(raw)
        at = doc['meshes'][0]['primitives'][0]['attributes']
        means = acc(at['POSITION'])[1].astype(np.float64)
        log_scale = np.log(np.maximum(acc(at['_SCALE'])[1].astype(np.float64), 1e-12))
        q_xyzw = acc(at['_ROTATION'])[1].astype(np.float64)
        quats = q_xyzw[:, [3, 0, 1, 2]]
        col = acc(at['_COLOR'])[1].astype(np.float64) / 255.0
        rgb = col[:, :3]
        a = np.clip(col[:, 3], 1e-5, 1.0 - 1e-5)
        logit = np.log(a / (1.0 - a))
    else:
        raise ValueError(f'unsupported artifact: {path}')

    # Convert scaffold-metre .vsplat / .glb into bake frame if transform.json exists.
    if in_metres and transform_path and Path(transform_path).exists():
        T = json.loads(Path(transform_path).read_text())
        s = float(T['scale'])
        R = np.array(T['rotation'], dtype=np.float64)
        t = np.array(T['translation'], dtype=np.float64)
        means = s * means @ R.T + t
        log_scale = log_scale + math.log(s)
        q_xyzw = quats[:, [1, 2, 3, 0]]
        q_rot = (Rot.from_matrix(R) * Rot.from_quat(q_xyzw)).as_quat()
        quats = q_rot[:, [3, 0, 1, 2]]

    quats = quats / np.maximum(np.linalg.norm(quats, axis=1, keepdims=True), 1e-12)
    return {
        'means': means.astype(np.float32),
        'scales': log_scale.astype(np.float32),
        'quats': quats.astype(np.float32),
        'opacities': logit.astype(np.float32),
        'rgb': np.clip(rgb, 0.0, 1.0).astype(np.float32),
    }


class SplatRenderer:
    """Renders Gaussians with gsplat-cuda when available, or a clean vectorized CPU fallback."""

    def __init__(self, sp, cpu_ok=False):
        self.sp = sp
        self.backend = None
        try:
            import torch
            if torch.cuda.is_available():
                from gsplat import rasterization
                self._torch = torch
                self._raster = rasterization
                self._gpu = {
                    'means': torch.from_numpy(sp['means']).float().cuda(),
                    'quats': torch.nn.functional.normalize(torch.from_numpy(sp['quats']).float().cuda(), dim=-1),
                    'scales': torch.from_numpy(sp['scales']).float().cuda().exp(),
                    'opacities': torch.from_numpy(sp['opacities']).float().cuda().sigmoid(),
                    'rgb': torch.from_numpy(sp['rgb']).float().cuda(),
                }
                self.backend = 'gsplat-cuda'
                return
        except Exception:
            pass
        if not cpu_ok:
            raise RuntimeError('CUDA + gsplat unavailable; run on Colab L4/T4 or pass --cpu-ok for CPU fallback rendering')
        self.backend = 'cpu-splat'

    def render(self, viewmat, K, width, height, bg=(122 / 255.0, 122 / 255.0, 122 / 255.0), with_depth=False):
        """Return (rgb_float01 [H,W,3], alpha_float01 [H,W], depth_float [H,W] or None)."""
        if self.backend == 'gsplat-cuda':
            torch = self._torch
            vm = torch.from_numpy(np.asarray(viewmat, np.float32))[None].cuda()
            km = torch.from_numpy(np.asarray(K, np.float32))[None].cuda()
            bg_t = torch.tensor(bg, dtype=torch.float32, device='cuda')[None]
            mode = 'RGB+ED' if with_depth else 'RGB'
            with torch.no_grad():
                out, alpha, _ = self._raster(
                    self._gpu['means'], self._gpu['quats'], self._gpu['scales'],
                    self._gpu['opacities'], self._gpu['rgb'],
                    vm, km, width, height,
                    sh_degree=None, packed=False, near_plane=0.01, far_plane=50.0,
                    backgrounds=bg_t if not with_depth else None,
                    render_mode=mode,
                )
            a = alpha[0, ..., 0].clamp(0, 1).cpu().numpy()
            if with_depth:
                rgb_pre = out[0, ..., :3].clamp(0, 1).cpu().numpy()
                depth = out[0, ..., 3].cpu().numpy()
                bg_arr = np.asarray(bg, dtype=np.float32)[None, None, :]
                # gsplat RGB+ED returns premultiplied RGB without background when backgrounds=None
                rgb = np.clip(rgb_pre + bg_arr * (1.0 - a[..., None]), 0.0, 1.0)
                return rgb, a, depth
            rgb = out[0].clamp(0, 1).cpu().numpy()
            return rgb, a, None

        return self._render_cpu(viewmat, K, width, height, bg=bg, with_depth=with_depth)

    def _render_cpu(self, viewmat, K, width, height, bg=(122 / 255.0, 122 / 255.0, 122 / 255.0), with_depth=False):
        """Fast front-to-back / back-to-front soft-disc CPU splat rasterizer for offline testing & previews."""
        vm = np.asarray(viewmat, dtype=np.float64)
        km = np.asarray(K, dtype=np.float64)
        means = self.sp['means'].astype(np.float64)
        cam = means @ vm[:3, :3].T + vm[:3, 3]
        z = cam[:, 2]
        alpha_all = 1.0 / (1.0 + np.exp(-np.clip(self.sp['opacities'].astype(np.float64), -20, 20)))
        vis = (z > 0.05) & (alpha_all > 0.02)
        if not vis.any():
            rgb = np.broadcast_to(np.asarray(bg, np.float32), (height, width, 3)).copy()
            return rgb, np.zeros((height, width), np.float32), (np.zeros((height, width), np.float32) if with_depth else None)

        cam_v = cam[vis]
        z_v = z[vis]
        u = km[0, 0] * cam_v[:, 0] / z_v + km[0, 2]
        v = km[1, 1] * cam_v[:, 1] / z_v + km[1, 2]
        sigma = np.exp(np.clip(self.sp['scales'][vis].astype(np.float64), -12.0, 1.0))
        s_sorted = np.sort(sigma, axis=1)
        # Effective 2D radius (1.5 sigma geometric mean of the two largest axes)
        rad = np.clip(1.5 * np.sqrt(s_sorted[:, 1] * s_sorted[:, 2]) * km[0, 0] / z_v, 0.75, max(width, height) * 0.06)
        in_view = (u + rad >= 0) & (u - rad < width) & (v + rad >= 0) & (v - rad < height)
        u, v, z_v, rad = u[in_view], v[in_view], z_v[in_view], rad[in_view]
        al = alpha_all[vis][in_view]
        col = self.sp['rgb'][vis][in_view].astype(np.float32)

        # Back-to-front painter's sort (descending Z)
        order = np.argsort(-z_v)
        # Cap huge 400k clouds on CPU by keeping the top 64k most opaque/visible splats for responsive preview
        if len(order) > 64000:
            top = np.argpartition(-al, 64000)[:64000]
            order = top[np.argsort(-z_v[top])]

        canvas_rgb = np.zeros((height, width, 3), dtype=np.float32)
        canvas_a = np.zeros((height, width), dtype=np.float32)
        canvas_d = np.zeros((height, width), dtype=np.float32) if with_depth else None

        for idx in order:
            cx, cy, r = float(u[idx]), float(v[idx]), float(rad[idx])
            x0, x1 = max(0, int(math.floor(cx - r))), min(width, int(math.ceil(cx + r)) + 1)
            y0, y1 = max(0, int(math.floor(cy - r))), min(height, int(math.ceil(cy + r)) + 1)
            if x0 >= x1 or y0 >= y1:
                continue
            xs = np.arange(x0, x1, dtype=np.float32) - cx
            ys = np.arange(y0, y1, dtype=np.float32) - cy
            d2 = (xs[None, :] ** 2 + ys[:, None] ** 2) / max((r * 0.65) ** 2, 0.25)
            w = np.exp(-0.5 * d2) * float(al[idx])
            w = np.where(d2 <= 4.0, w, 0.0)
            one_m = 1.0 - w
            canvas_rgb[y0:y1, x0:x1] = canvas_rgb[y0:y1, x0:x1] * one_m[..., None] + col[idx][None, None, :] * w[..., None]
            canvas_a[y0:y1, x0:x1] = canvas_a[y0:y1, x0:x1] * one_m + w
            if with_depth:
                canvas_d[y0:y1, x0:x1] = canvas_d[y0:y1, x0:x1] * one_m + float(z_v[idx]) * w

        bg_arr = np.asarray(bg, dtype=np.float32)[None, None, :]
        rgb_out = np.clip(canvas_rgb + bg_arr * (1.0 - np.clip(canvas_a, 0, 1))[..., None], 0.0, 1.0)
        depth_out = (canvas_d / np.maximum(canvas_a, 1e-4)) * (canvas_a > 0.5) if with_depth else None
        return rgb_out, np.clip(canvas_a, 0.0, 1.0), depth_out


def collect_heldout_views(subj, max_views=12):
    """Gather held-out (never trained!) view specs: [{name, role, image_path, viewmat, K, depth_path, normal_path}]."""
    out = []
    # 1) Explicit check-data folder (synthetic-gt or painted_views check-data)
    if subj.get('check_data') and (subj['check_data'] / 'views.json').exists():
        cd = subj['check_data']
        meta = json.loads((cd / 'views.json').read_text())
        cams = np.load(cd / 'cameras.npz')
        for i, v in enumerate(meta['views']):
            dp = cd / 'depth' / f'{i:03d}.npy'
            np_ = cd / 'normals' / f'{i:03d}.npy'
            out.append({
                'name': v['name'], 'role': v.get('role', 'heldout'),
                'image_path': cd / 'images' / f'{i:03d}.png',
                'viewmat': cams['viewmats'][i], 'K': cams['Ks'][i],
                'background': v.get('background', [122, 122, 122]),
                'depth_path': dp if dp.exists() else None,
                'normal_path': np_ if np_.exists() else None,
            })
        return out

    # 2) Unpacked painted_views check tiles in painted/views/check-*.png + clay/plan.json
    if subj.get('painted_dir'):
        pd = subj['painted_dir']
        plan_f = pd / 'clay/plan.json'
        if plan_f.exists():
            grids = json.loads(plan_f.read_text())['grids']
            for g in grids:
                if g['name'] != 'check':
                    continue
                for ti, t in enumerate(g['tiles']):
                    img_p = pd / 'views' / f'check-{ti}.png'
                    if img_p.exists():
                        out.append({
                            'name': f'check-{ti}.png', 'role': 'heldout',
                            'image_path': img_p,
                            'viewmat': np.array(t['viewmat'], np.float32),
                            'K': np.array(t['K'], np.float32),
                            'background': [122, 122, 122],
                            'depth_path': None, 'normal_path': None,
                        })
            if out:
                return out

    # 3) Heldout / exact views inside train_data (pv-data or r1-data)
    td = subj.get('train_data')
    if td and (td / 'views.json').exists():
        meta = json.loads((td / 'views.json').read_text())
        cams = np.load(td / 'cameras.npz')
        held = [i for i, v in enumerate(meta['views']) if v.get('role') == 'heldout']
        exact = [i for i, v in enumerate(meta['views']) if v.get('role') == 'exact']
        chosen = held[:]
        if exact:
            # Evenly subsample exact views so total stays bounded and fast
            rem = max(0, max_views - len(chosen))
            if rem > 0:
                idxs = np.linspace(0, len(exact) - 1, min(rem, len(exact))).round().astype(int)
                chosen += [exact[k] for k in idxs]
        elif len(chosen) > max_views:
            idxs = np.linspace(0, len(chosen) - 1, max_views).round().astype(int)
            chosen = [chosen[k] for k in idxs]
        for i in chosen:
            v = meta['views'][i]
            out.append({
                'name': v['name'], 'role': v['role'],
                'image_path': td / 'images' / f'{i:03d}.png',
                'viewmat': cams['viewmats'][i], 'K': cams['Ks'][i],
                'background': v.get('background', [122, 122, 122]),
                'depth_path': None, 'normal_path': None,
            })
    return out


def turnaround_cameras(means, size=512):
    """Build 7 standardized critic views (Front, 3/4L, SideL, Back, 3/4R, Tight Face Front, Tight Face 3/4)."""
    pts = np.asarray(means, dtype=np.float64)
    lo, hi = np.percentile(pts, 1, axis=0), np.percentile(pts, 99, axis=0)
    H = max(float(hi[1] - lo[1]), 0.2)
    yc = float((hi[1] + lo[1]) / 2.0)
    top = pts[pts[:, 1] > hi[1] - 0.14 * H]
    head = [float(top[:, 0].mean()), float(hi[1] - 0.08 * H), float(top[:, 2].mean())] if len(top) else [0.0, hi[1] - 0.08 * H, 0.0]
    body = [float((lo[0] + hi[0]) / 2.0), yc, float((lo[2] + hi[2]) / 2.0)]

    specs = [
        ('Front (0°)', dict(az=0, el=3, dist=2.55 * H, fov=27, target=body)),
        ('3/4 Left (40°)', dict(az=40, el=4, dist=2.55 * H, fov=27, target=body)),
        ('Side Left (90°)', dict(az=90, el=3, dist=2.55 * H, fov=27, target=body)),
        ('Back (180°)', dict(az=180, el=4, dist=2.55 * H, fov=27, target=body)),
        ('3/4 Right (320°)', dict(az=320, el=4, dist=2.55 * H, fov=27, target=body)),
        ('Face Close-Up (0°)', dict(az=0, el=4, dist=0.58 * H, fov=27, target=head)),
        ('Face Close-Up 3/4 (35°)', dict(az=35, el=5, dist=0.58 * H, fov=27, target=head)),
    ]
    out = []
    for label, s in specs:
        vm, K = PV.camera(s['az'], s['el'], s['dist'], s['fov'], s['target'], size=size)
        out.append((label, vm, K))
    return out


def normals_from_depth(depth, alpha, K, viewmat, smooth=1.5):
    """Compute world-space outward unit normals from camera-space Z depth in OpenCV convention (+X right, +Y down, +Z forward)."""
    from scipy import ndimage
    H, W = depth.shape
    m = ((alpha > 0.5) & (depth > 1e-4)).astype(np.float64)
    z = np.where(m > 0.5, depth.astype(np.float64), 0.0)
    if smooth > 0:
        z = ndimage.gaussian_filter(z, smooth) / np.maximum(ndimage.gaussian_filter(m, smooth), 1e-6)
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float64)
    fx, fy, cx, cy = float(K[0, 0]), float(K[1, 1]), float(K[0, 2]), float(K[1, 2])
    P = np.stack([(xx - cx) * z / fx, (yy - cy) * z / fy, z], -1)
    # OpenCV +X right, +Y down, +Z into scene -> cross(dP/dv, dP/du) points toward camera (-Z).
    dP_dv, dP_du = np.gradient(P, axis=(0, 1))
    nc = np.cross(dP_dv, dP_du)
    nc /= np.maximum(np.linalg.norm(nc, axis=-1, keepdims=True), 1e-12)
    # Ensure front-facing hemisphere toward camera (-Z)
    nc = np.where(nc[..., 2:3] > 0, -nc, nc)
    # Camera -> world via R^T (since p_c = p_w @ R^T + t, n_w = n_c @ R)
    nw = nc @ np.asarray(viewmat[:3, :3], dtype=np.float64)
    return nw / np.maximum(np.linalg.norm(nw, axis=-1, keepdims=True), 1e-12)


def _slide_best(pred_rgb, pred_alpha, gt_rgb, gt_alpha, bg, max_shift=6):
    """Best whole-pixel shift (dx, dy) within +-max_shift maximizing masked subject PSNR."""
    best = None
    for step in (3, 1):
        cx, cy = (0, 0) if best is None else (best[1], best[2])
        rng = max_shift if step == 3 else 2
        for dy in range(cy - rng, cy + rng + 1, step):
            for dx in range(cx - rng, cx + rng + 1, step):
                g_rgb = np.roll(gt_rgb, (dy, dx), axis=(0, 1))
                g_a = np.roll(gt_alpha, (dy, dx), axis=(0, 1))
                bg_a = np.asarray(bg)[None, None, :]
                pc = pred_rgb * pred_alpha[..., None] + bg_a * (1.0 - pred_alpha[..., None])
                gc = g_rgb * g_a[..., None] + bg_a * (1.0 - g_a[..., None])
                union = (pred_alpha > 0.1) | (g_a > 0.1)
                mse = float(np.mean((pc[union] - gc[union]) ** 2)) if union.any() else 1.0
                if best is None or mse < best[0]:
                    best = (mse, dx, dy)
    _, dx, dy = best
    return dx, dy


def evaluate_subject(subj, artifact_path, out_dir, *, label='candidate', render_size=768,
                     turnaround_size=512, max_heldout=12, slide=6, run_critic=False,
                     critic_model=VC.DEFAULT_MODEL, critic_thinking=VC.DEFAULT_THINKING,
                     cpu_ok=False):
    """Run complete benchmark evaluation for one subject and write benchmark_score.json + sheets."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    sp = load_renderable_splat(artifact_path, transform_path=subj.get('transform'))
    health = M.structural_health(artifact_path, surface_json=subj.get('surface_json'))
    renderer = SplatRenderer(sp, cpu_ok=cpu_ok)
    perceptual = M.PerceptualModels()

    # 1) Held-out view quantitative evaluation
    held_specs = collect_heldout_views(subj, max_views=max_heldout)
    held_rows, held_tiles, geom_rows = [], [], []
    scale_u = 1.0
    if subj.get('transform') and Path(subj['transform']).exists():
        scale_u = float(json.loads(Path(subj['transform']).read_text())['scale'])

    for v in held_specs:
        gt_im = Image.open(v['image_path']).convert('RGBA')
        orig_w, orig_h = gt_im.size
        target_sz = min(render_size, orig_w) if renderer.backend == 'gsplat-cuda' else min(512, render_size, orig_w)
        if orig_w != target_sz or orig_h != target_sz:
            gt_im = gt_im.resize((target_sz, target_sz), Image.Resampling.LANCZOS)
        gt_arr = np.asarray(gt_im, dtype=np.float32) / 255.0
        gt_rgb, gt_a = gt_arr[..., :3], gt_arr[..., 3]
        K = v['K'].astype(np.float64).copy()
        K[0, :] *= target_sz / orig_w
        K[1, :] *= target_sz / orig_h
        bg = tuple(float(c) / 255.0 for c in v.get('background', [122, 122, 122]))

        want_depth = v.get('depth_path') is not None
        pr_rgb, pr_a, pr_d = renderer.render(v['viewmat'], K, target_sz, target_sz, bg=bg, with_depth=want_depth)
        row = {'name': v['name'], 'role': v['role'], 'size': target_sz}
        row.update(M.score_image_pair(pr_rgb, pr_a, gt_rgb, gt_a, bg=bg, perceptual=perceptual))
        if slide > 0:
            dx, dy = _slide_best(pr_rgb, pr_a, gt_rgb, gt_a, bg, max_shift=slide)
            slid = M.score_image_pair(pr_rgb, pr_a, np.roll(gt_rgb, (dy, dx), axis=(0, 1)),
                                      np.roll(gt_a, (dy, dx), axis=(0, 1)), bg=bg, perceptual=None)
            row['slid'] = {'dx': dx, 'dy': dy, 'subject_psnr': slid['subject_psnr'], 'subject_ssim': slid['subject_ssim']}
        held_rows.append(row)

        if want_depth and pr_d is not None:
            gt_d = np.load(v['depth_path']).astype(np.float32)
            gt_n = np.load(v['normal_path']).astype(np.float32) if v.get('normal_path') else None
            if gt_d.shape != (target_sz, target_sz):
                gt_d = np.asarray(Image.fromarray(gt_d).resize((target_sz, target_sz), Image.Resampling.NEAREST))
                if gt_n is not None:
                    gt_n = np.stack([np.asarray(Image.fromarray(gt_n[..., c]).resize((target_sz, target_sz), Image.Resampling.NEAREST)) for c in range(3)], -1)
            # Compute world-space outward normals from smoothed 3D unprojected depth map
            pr_n = normals_from_depth(pr_d, pr_a, K, v['viewmat'], smooth=1.5)
            grow = M.score_geometry_pair(pr_d, pr_n, pr_a, gt_d, gt_n, gt_a, scale_units_per_m=scale_u)
            grow['name'] = v['name']
            geom_rows.append(grow)

        # Save GT | Render visual tile (first 4 held-out views)
        if len(held_tiles) < 4:
            bg_a = np.asarray(bg, np.float32)[None, None, :]
            gt_c = np.clip(gt_rgb * gt_a[..., None] + bg_a * (1 - gt_a[..., None]), 0, 1)
            pair = np.concatenate([gt_c, pr_rgb], axis=1)
            held_tiles.append((f'GT | Render: {v["name"]}', Image.fromarray((pair * 255).round().astype(np.uint8), 'RGB')))

    heldout_sheet = None
    if held_tiles:
        heldout_sheet = VC.build_critic_sheet(
            held_tiles, out / 'heldout_sheet.png',
            title=f'{subj["id"]} ({label}) — Held-Out GT vs Render ({renderer.backend})',
            cols=2, tile_size=(512, 256),
        )

    def _mean(rows, key):
        vals = [r[key] for r in rows if key in r and r[key] is not None]
        return round(float(np.mean(vals)), 4) if vals else None

    held_summary = {
        'views_scored': len(held_rows),
        'subject_psnr': _mean(held_rows, 'subject_psnr'),
        'subject_ssim': _mean(held_rows, 'subject_ssim'),
        'lpips': _mean(held_rows, 'lpips'),
        'dinov2_cos': _mean(held_rows, 'dinov2_cos'),
        'face_psnr': _mean(held_rows, 'face_psnr'),
        'face_ssim': _mean(held_rows, 'face_ssim'),
        'face_lpips': _mean(held_rows, 'face_lpips'),
        'face_dinov2_cos': _mean(held_rows, 'face_dinov2_cos'),
        'face_edge_ratio': _mean(held_rows, 'face_edge_ratio'),
        'face_alpha_hole_rate': _mean(held_rows, 'face_alpha_hole_rate'),
        'edge_energy_ratio': _mean(held_rows, 'edge_energy_ratio'),
        'silhouette_iou': _mean(held_rows, 'silhouette_iou'),
        'alpha_hole_rate': _mean(held_rows, 'alpha_hole_rate'),
        'halo_spill_rate': _mean(held_rows, 'halo_spill_rate'),
    }
    if any('slid' in r for r in held_rows):
        held_summary['slid_subject_psnr'] = round(float(np.mean([r['slid']['subject_psnr'] for r in held_rows if 'slid' in r])), 3)

    geom_summary = None
    if geom_rows:
        geom_summary = {
            'depth_mae_mm': _mean(geom_rows, 'depth_mae_mm'),
            'depth_p90_mm': _mean(geom_rows, 'depth_p90_mm'),
            'normal_err_med_deg': _mean(geom_rows, 'normal_err_med_deg'),
            'normal_err_p90_deg': _mean(geom_rows, 'normal_err_p90_deg'),
            'per_view': geom_rows,
        }

    # 2) Standardized 8-panel critic inspection sheet (Ref + 5 body angles + 2 tight face close-ups)
    t_sz = turnaround_size if renderer.backend == 'gsplat-cuda' else min(384, turnaround_size)
    critic_tiles = []
    front_ref = subj.get('portraits', {}).get('front')
    if front_ref and Path(front_ref).exists():
        critic_tiles.append(('Canonical Ref (Front)', front_ref))
    for tlabel, vm, K in turnaround_cameras(sp['means'], size=t_sz):
        rgb, _, _ = renderer.render(vm, K, t_sz, t_sz)
        critic_tiles.append((tlabel, Image.fromarray((rgb * 255).round().astype(np.uint8), 'RGB')))

    critic_sheet = VC.build_critic_sheet(
        critic_tiles, out / 'critic_sheet.png',
        title=f'{subj["id"]} ({label}) | {health["primitive_count"]} splats | {renderer.backend}',
        cols=4, tile_size=(384, 420),
    )

    # 3) Animated clip temporal stability (when rendered clip frames exist)
    clip_report = {}
    motion_strip = None
    for cdir in subj.get('clip_dirs', []):
        frames = sorted(list(cdir.glob('*.jpg')) + list(cdir.glob('*.png')))
        if len(frames) >= 3:
            cname = cdir.name
            clip_report[cname] = M.score_clip_sequence(frames)
            if motion_strip is None:
                motion_strip = M.make_motion_strip(frames, out / f'motion_{cname}.png')

    # 4) Optional gemini-4-hydrogen (medium) perceptual visual critic
    critic_report = None
    if run_critic:
        refs = [p for k, p in subj.get('portraits', {}).items() if k in ('front', 'back') and p]
        critic_report = VC.score_candidate(
            critic_sheet, subj['id'],
            archetype=subj.get('archetype', ''),
            focus_notes=subj.get('focus_notes', ''),
            ref_paths=refs,
            model=critic_model,
            thinking_level=critic_thinking,
        )

    result = {
        'schema': 'splat-bench-score/1',
        'subject_id': subj['id'],
        'label': label,
        'archetype': subj.get('archetype', ''),
        'artifact': str(artifact_path),
        'renderer': renderer.backend,
        'structural_health': health,
        'heldout': held_summary,
        'heldout_per_view': held_rows,
        'geometry_gt': geom_summary,
        'clip_stability': clip_report or None,
        'visual_critic': critic_report,
        'sheets': {
            'critic_sheet': str(critic_sheet),
            'heldout_sheet': str(heldout_sheet) if heldout_sheet else None,
            'motion_strip': str(motion_strip) if motion_strip else None,
        },
    }
    (out / 'benchmark_score.json').write_text(json.dumps(result, indent=2) + '\n')
    return result


def summarize_run(run_dir, out_md=None):
    """Aggregate all */benchmark_score.json files under run_dir into summary.json and Markdown table."""
    rdir = Path(run_dir)
    scores = [json.loads(p.read_text()) for p in sorted(rdir.glob('**/benchmark_score.json'))]
    lines = [
        '# Splat Benchmark Summary',
        '',
        '| Subject | Label | Splats | OpMed | Aniso99 | Held PSNR | LPIPS | DINOv2 | Face PSNR | EdgeRat | Hole% | Flicker | Critic Face | Critic Coh | Critic /100 | Top Defect |',
        '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|',
    ]
    fmt = lambda v, d=2: '-' if v is None else (f'{v:.{d}f}' if isinstance(v, float) else str(v))
    for s in scores:
        h = s.get('structural_health') or {}
        ho = s.get('heldout') or {}
        vc = s.get('visual_critic') or {}
        cl = s.get('clip_stability') or {}
        flick = next((v.get('flicker_hf_energy') for v in cl.values() if isinstance(v, dict)), None)
        hole_pct = None if ho.get('alpha_hole_rate') is None else ho['alpha_hole_rate'] * 100.0
        defect = (vc.get('top_3_defects') or [''])[0][:48].replace('|', '/')
        lines.append(
            f'| `{s["subject_id"]}` | {s.get("label","")} | {h.get("primitive_count","-")} '
            f'| {fmt(h.get("op_med"),2)} | {fmt(h.get("aniso_p99"),1)} '
            f'| {fmt(ho.get("subject_psnr"),2)} | {fmt(ho.get("lpips"),3)} | {fmt(ho.get("dinov2_cos"),3)} '
            f'| {fmt(ho.get("face_psnr"),2)} | {fmt(ho.get("edge_energy_ratio"),2)} | {fmt(hole_pct,1)} '
            f'| {fmt(flick,2)} | {fmt(vc.get("face_identity_score"),1)} | {fmt(vc.get("coherence_sealed_score"),1)} '
            f'| {fmt(vc.get("weighted_composite_100"),1)} | {defect} |'
        )
    md = '\n'.join(lines) + '\n'
    (rdir / 'summary.json').write_text(json.dumps(scores, indent=2) + '\n')
    target_md = Path(out_md) if out_md else (rdir / 'summary.md')
    target_md.write_text(md)
    return md


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)

    pe = sub.add_parser('eval', help='Evaluate one subject splat artifact')
    pe.add_argument('subject_id')
    pe.add_argument('artifact', type=Path)
    pe.add_argument('out', type=Path)
    pe.add_argument('--suite', choices=('core', 'extended', 'all'), default='all')
    pe.add_argument('--chars-root', type=Path)
    pe.add_argument('--synthetic-root', type=Path)
    pe.add_argument('--label', default='baseline')
    pe.add_argument('--size', type=int, default=768)
    pe.add_argument('--turnaround-size', type=int, default=512)
    pe.add_argument('--max-heldout', type=int, default=12)
    pe.add_argument('--slide', type=int, default=6)
    pe.add_argument('--critic', action='store_true', help='run gemini-4-hydrogen (medium) visual critic on critic_sheet.png')
    pe.add_argument('--critic-model', default=VC.DEFAULT_MODEL)
    pe.add_argument('--critic-thinking', default=VC.DEFAULT_THINKING)
    pe.add_argument('--cpu-ok', action='store_true', help='allow CPU fallback renderer when CUDA+gsplat is absent')

    ps = sub.add_parser('summarize', help='Aggregate benchmark_score.json results into Markdown + JSON')
    ps.add_argument('run_dir', type=Path)
    ps.add_argument('--out', type=Path)

    a = ap.parse_args()
    if a.cmd == 'summarize':
        print(summarize_run(a.run_dir, a.out))
        return

    _, subjects = P.load_panel(a.suite)
    entry = next((s for s in subjects if s['id'] == a.subject_id), None)
    if entry is None:
        raise SystemExit(f'unknown subject_id {a.subject_id!r}')
    subj = P.resolve_subject(entry, a.chars_root, a.synthetic_root)
    res = evaluate_subject(
        subj, a.artifact, a.out,
        label=a.label, render_size=a.size, turnaround_size=a.turnaround_size,
        max_heldout=a.max_heldout, slide=a.slide, run_critic=a.critic,
        critic_model=a.critic_model, critic_thinking=a.critic_thinking, cpu_ok=a.cpu_ok,
    )
    print(json.dumps({
        'subject_id': res['subject_id'], 'renderer': res['renderer'],
        'structural_health': res['structural_health'],
        'heldout': res['heldout'], 'geometry_gt': res['geometry_gt'],
        'visual_critic': (None if not res['visual_critic'] else {
            k: res['visual_critic'][k] for k in (
                'face_identity_score', 'coherence_sealed_score', 'art_style_shading_score',
                'overall_game_ready_score', 'weighted_composite_100', 'top_3_defects',
            )
        }),
    }, indent=2))


if __name__ == '__main__':
    main()
