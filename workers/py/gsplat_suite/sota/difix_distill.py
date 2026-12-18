#!/usr/bin/env python3
"""Trial S2 — Difix3D+ (`nvidia/difix_ref`, CVPR 2025 Oral, NVIDIA NC) 2D cleanup + 3D distillation (#11892).

Evaluates NVIDIA's single-step reference-guided 3DGS artifact remover in two stages:
  1. `render-views`: renders 24 structured novel orbit + tight face close-up views from an existing
     baseline splat (.vsplat or .npz) and matches each to its closest crisp canonical/training reference.
  2. `difix-clean`: runs `nvidia/difix_ref` (`num_inference_steps=1, timesteps=[199], guidance_scale=0.0`)
     in an isolated PYTHONPATH (so `diffusers==0.25.1` / `peft==0.9.0` / `transformers==4.38.0` never
     conflicts with the main gsplat venv) and saves a 2D before/after visual strip (`difix_2d_strip.png`).
  3. `distill`: runs 1,500-step 3DGS refinement starting from the baseline splat (same primitive budget!)
     mixing original alpha-matted training views (weight 1.0) with Difix3D+-cleaned novel + tight face
     views (weight 0.5, masked strictly inside the rendered silhouette so Difix background noise cannot
     introduce background floaters).

Usage:
  python3 difix_distill.py run ARTIFACT TRAIN_DATA OUT_DIR [--transform transform.json]
      [--portraits-dir portraits/] [--difix-pkgs /workspace/asset-gpu/difix_pkgs]
      [--difix-repo /workspace/asset-gpu/Difix3D] [--steps 1500] [--difix-size 512]
"""
import argparse
import json
import math
import os
import random
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

SOTA_DIR = Path(__file__).resolve().parent
SUITE = SOTA_DIR.parent
for p in (SOTA_DIR, SUITE / 'bench', SUITE / 'painted', SUITE / 'gsplat'):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import eval_splat as ES  # noqa: E402
import painted_views as PV  # noqa: E402
import ply_io as PIO  # noqa: E402

C0 = 0.28209479177387814


def _cam_pos(viewmat):
    R = viewmat[:3, :3]
    t = viewmat[:3, 3]
    return -R.T @ t


def _cam_dir(viewmat):
    p = _cam_pos(viewmat)
    return p / max(float(np.linalg.norm(p)), 1e-8)


def _novel_and_face_cameras(means, size=512):
    """Build 16 novel body orbit cameras (mid-angles + varied elevations) + 8 tight face cameras."""
    pts = np.asarray(means, dtype=np.float64)
    lo, hi = np.percentile(pts, 1, axis=0), np.percentile(pts, 99, axis=0)
    H = max(float(hi[1] - lo[1]), 0.2)
    body = [float((lo[0] + hi[0]) / 2.0), float((lo[1] + hi[1]) / 2.0), float((lo[2] + hi[2]) / 2.0)]
    top = pts[pts[:, 1] > hi[1] - 0.14 * H]
    head = [float(top[:, 0].mean()), float(hi[1] - 0.08 * H), float(top[:, 2].mean())] if len(top) else [0.0, hi[1] - 0.08 * H, 0.0]

    specs = []
    # 16 novel orbit cameras offset between canonical 22.5° intervals (11.25°, 33.75°, ...)
    for k in range(16):
        az = (11.25 + k * 22.5) % 360.0
        el = 10.0 if (k % 2 == 0) else -4.0
        specs.append((f'novel-orbit-{k:02d}', 'body', az, el, 2.55 * H, 27.0, body))

    # 8 tight face / head close-up cameras (critical for face coherence & identity)
    face_angles = [
        ('face-00', 0.0, 4.0),
        ('face-p15', 15.0, 4.0),
        ('face-m15', 345.0, 4.0),
        ('face-p35', 35.0, 6.0),
        ('face-m35', 325.0, 6.0),
        ('face-p60', 60.0, 5.0),
        ('face-m60', 300.0, 5.0),
        ('face-hi', 0.0, 18.0),
    ]
    for name, az, el in face_angles:
        specs.append((name, 'face', az, el, 0.62 * H, 27.0, head))

    out = []
    for name, kind, az, el, dist, fov, target in specs:
        vm, K = PV.camera(az, el, dist, fov, target, size=size)
        out.append({'name': name, 'kind': kind, 'az': az, 'el': el, 'viewmat': vm, 'K': K})
    return out


def _compose_on_grey(rgba_path, size, bg=(122, 122, 122)):
    im = Image.open(rgba_path).convert('RGBA')
    if im.size != (size, size):
        im = im.resize((size, size), Image.Resampling.LANCZOS)
    arr = np.asarray(im, dtype=np.float32) / 255.0
    bg_a = np.asarray(bg, dtype=np.float32)[None, None, :] / 255.0
    comp = arr[..., :3] * arr[..., 3:4] + bg_a * (1.0 - arr[..., 3:4])
    return Image.fromarray(np.clip(comp * 255.0, 0, 255).round().astype(np.uint8), 'RGB')


def stage_render_views(artifact_path, train_data_dir, work_dir, *, transform_path=None, portraits_dir=None, size=512):
    """Render 24 novel + face views from the baseline splat and pair each with its nearest crisp reference."""
    work = Path(work_dir)
    for sub in ('renders', 'alphas', 'refs'):
        (work / sub).mkdir(parents=True, exist_ok=True)

    sp = ES.load_renderable_splat(artifact_path, transform_path=transform_path)
    ren = ES.SplatRenderer(sp, cpu_ok=False)

    td = Path(train_data_dir)
    meta = json.loads((td / 'views.json').read_text())
    cams = np.load(td / 'cameras.npz')
    tr_files = sorted((td / 'images').iterdir(), key=lambda f: (len(f.name), f.name))

    # Build pool of crisp training reference cameras (prefer anchors & non-heldout views)
    ref_pool = []
    for i, v in enumerate(meta['views']):
        if v.get('role') not in ('anchor', 'ring'):
            continue
        vm = cams['viewmats'][i]
        # Prefer close-up / face training views for face queries, body views for body queries
        is_close = float(np.linalg.norm(_cam_pos(vm))) < 1.3
        ref_pool.append({
            'idx': i, 'name': v.get('name', f'{i:03d}'), 'role': v.get('role'),
            'dir': _cam_dir(vm), 'is_close': is_close, 'path': tr_files[i],
        })

    # Optional canonical front/back portraits as fallback if no close-up training views exist
    front_p = Path(portraits_dir) / 'front.png' if portraits_dir and (Path(portraits_dir) / 'front.png').exists() else None

    novels = _novel_and_face_cameras(sp['means'], size=size)
    manifest = []
    vms, ks = [], []

    for idx, nv in enumerate(novels):
        rgb, alpha, _ = ren.render(nv['viewmat'], nv['K'], size, size, bg=(122 / 255.0, 122 / 255.0, 122 / 255.0))
        ren_p = work / 'renders' / f'{idx:03d}.png'
        alp_p = work / 'alphas' / f'{idx:03d}.png'
        Image.fromarray(np.clip(rgb * 255, 0, 255).round().astype(np.uint8), 'RGB').save(ren_p)
        Image.fromarray(np.clip(alpha * 255, 0, 255).round().astype(np.uint8), 'L').save(alp_p)

        # Nearest angular match in ref_pool (prefer matching scale kind: close-up vs full body)
        qdir = _cam_dir(nv['viewmat'])
        want_close = nv['kind'] == 'face'
        same_kind = [r for r in ref_pool if r['is_close'] == want_close]
        pool = same_kind if same_kind else ref_pool
        best_ref = max(pool, key=lambda r: float(np.dot(r['dir'], qdir)))

        ref_dst = work / 'refs' / f'{idx:03d}.png'
        if want_close and not same_kind and front_p is not None and abs(((nv['az'] + 180) % 360) - 180) <= 65:
            # Crop head region of canonical front portrait so Difix reference matches tight face framing!
            im = _compose_on_grey(front_p, size * 2)
            W2, H2 = im.size
            crop = im.crop((int(W2 * 0.25), int(H2 * 0.02), int(W2 * 0.75), int(H2 * 0.52))).resize((size, size), Image.Resampling.LANCZOS)
            crop.save(ref_dst)
            ref_name = 'canonical-front-head-crop'
        else:
            _compose_on_grey(best_ref['path'], size).save(ref_dst)
            ref_name = best_ref['name']

        vms.append(nv['viewmat'])
        ks.append(nv['K'])
        manifest.append({
            'index': idx, 'name': nv['name'], 'kind': nv['kind'],
            'az': nv['az'], 'el': nv['el'], 'ref_name': ref_name,
            'render': str(ren_p), 'alpha': str(alp_p), 'ref': str(ref_dst),
        })

    np.savez_compressed(work / 'novel_cameras.npz', viewmats=np.array(vms, np.float32), Ks=np.array(ks, np.float32))
    (work / 'novel_manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(f'rendered {len(manifest)} novel+face views into {work}', flush=True)
    return work / 'novel_manifest.json'


def stage_difix_clean_inproc(manifest_path, out_dir, *, model_id='nvidia/difix_ref', prompt='remove degradation'):
    """Run single-step Difix3D+ (`nvidia/difix_ref`) on every rendered novel view + build 2D strip.

    Must be invoked with PYTHONPATH pointing at the isolated diffusers==0.25.1 / Difix3D/src packages.
    """
    import torch
    from pipeline_difix import DifixPipeline

    manifest = json.loads(Path(manifest_path).read_text())
    out = Path(out_dir)
    clean_dir = out / 'cleaned'
    clean_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.time()
    pipe = DifixPipeline.from_pretrained(model_id, trust_remote_code=True)
    pipe.to('cuda')
    pipe.set_progress_bar_config(disable=True)

    deltas = []
    for item in manifest:
        in_im = Image.open(item['render']).convert('RGB')
        ref_im = Image.open(item['ref']).convert('RGB')
        with torch.no_grad():
            res = pipe(
                prompt,
                image=in_im,
                ref_image=ref_im,
                num_inference_steps=1,
                timesteps=[199],
                guidance_scale=0.0,
            ).images[0]
        if res.size != in_im.size:
            res = res.resize(in_im.size, Image.Resampling.LANCZOS)
        dst = clean_dir / f'{item["index"]:03d}.png'
        res.save(dst)
        item['cleaned'] = str(dst)

        # Measure 2D foreground edit magnitude (mean L1 delta inside splat silhouette)
        a = np.asarray(Image.open(item['alpha']).convert('L'), dtype=np.float32) / 255.0
        fg = a > 0.3
        r0 = np.asarray(in_im, dtype=np.float32) / 255.0
        r1 = np.asarray(res, dtype=np.float32) / 255.0
        l1_fg = float(np.abs(r1[fg] - r0[fg]).mean()) if fg.any() else 0.0
        item['l1_fg_delta'] = round(l1_fg, 4)
        deltas.append(l1_fg)

    elapsed = time.time() - t0
    Path(manifest_path).write_text(json.dumps(manifest, indent=2) + '\n')

    # Build 2D before/after contact strip (2 body + 2 tight face rows; cols: Raw | Ref | Difix3D+)
    bodies = [m for m in manifest if m.get('kind') == 'body']
    faces = [m for m in manifest if m.get('kind') == 'face']
    picked = []
    if bodies:
        picked.append(bodies[0])
        if len(bodies) > 1:
            picked.append(bodies[len(bodies) // 2])
    if faces:
        picked.append(faces[0])
        if len(faces) > 3:
            picked.append(faces[3])
        elif len(faces) > 1:
            picked.append(faces[-1])
    if len(picked) < 4:
        picked = manifest[:4]
    tw, th = 320, 320
    pad, hdr = 8, 28
    canvas = Image.new('RGB', (3 * tw + 4 * pad, len(picked) * (th + hdr + pad) + pad + 32), (24, 24, 28))
    draw = ImageDraw.Draw(canvas)
    draw.text((pad, 8), f'Difix3D+ 2D Cleanup ({model_id}) — Raw Splat | Nearest Ref | Difix3D+ Cleaned (avg fg L1={np.mean(deltas):.3f})', fill=(235, 235, 240))
    for r_i, item in enumerate(picked):
        y0 = 32 + pad + r_i * (th + hdr + pad)
        for c_i, (lbl, pth) in enumerate((
            (f'Raw: {item["name"]}', item['render']),
            (f'Ref: {item["ref_name"][:22]}', item['ref']),
            (f'Difix3D+ (dL1={item["l1_fg_delta"]:.3f})', item['cleaned']),
        )):
            x0 = pad + c_i * (tw + pad)
            draw.text((x0 + 4, y0 + 4), lbl, fill=(210, 215, 225))
            im = Image.open(pth).convert('RGB').resize((tw, th), Image.Resampling.LANCZOS)
            canvas.paste(im, (x0, y0 + hdr))
    strip_path = out / 'difix_2d_strip.png'
    canvas.save(strip_path)
    print(f'difix_ref cleaned {len(manifest)} views in {elapsed:.1f}s (mean fg L1 delta={np.mean(deltas):.4f}) -> {strip_path}', flush=True)


def stage_distill(artifact_path, train_data_dir, work_dir, out_dir, *, transform_path=None,
                  steps=1500, difix_weight=0.5, difix_share=0.45, face_weight_mul=2.0, seed=0,
                  min_log_scale=-9.0, max_log_scale=0.0):
    """Distill Difix3D+-cleaned novel + tight face views back into the 3DGS splat (fixed primitive budget)."""
    import torch
    import torch.nn.functional as F
    from gsplat import rasterization

    work = Path(work_dir)
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(seed)
    np.random.seed(seed)
    random.seed(seed)

    sp0 = ES.load_renderable_splat(artifact_path, transform_path=transform_path)

    # Load original training views (calibrated alpha + RGB anchors/rings)
    td = Path(train_data_dir)
    meta = json.loads((td / 'views.json').read_text())
    cams = np.load(td / 'cameras.npz')
    tr_files = sorted((td / 'images').iterdir(), key=lambda f: (len(f.name), f.name))
    tr_indices = [i for i, v in enumerate(meta['views']) if v.get('role') in ('anchor', 'ring')]

    # Resize training views to 768 max for crisp fast distillation on L4
    tr_views = []
    for i in tr_indices:
        im = Image.open(tr_files[i]).convert('RGBA')
        ow, oh = im.size
        tsz = min(768, ow)
        if ow != tsz or oh != tsz:
            im = im.resize((tsz, tsz), Image.Resampling.LANCZOS)
        K = cams['Ks'][i].astype(np.float32).copy()
        K[0, :] *= tsz / ow
        K[1, :] *= tsz / oh
        w = float(meta['views'][i].get('weight', 1.0)) * (2.5 if meta['views'][i].get('role') == 'anchor' else 1.0)
        tr_views.append({
            'kind': 'orig', 'weight': w,
            'vm': torch.from_numpy(cams['viewmats'][i]).float().cuda(),
            'K': torch.from_numpy(K).float().cuda(),
            'rgba': torch.from_numpy(np.asarray(im, np.uint8)),
        })

    # Load Difix3D+-cleaned novel + face views with rendered splat foreground mask
    nv_manifest = json.loads((work / 'novel_manifest.json').read_text())
    nv_cams = np.load(work / 'novel_cameras.npz')
    nv_views = []
    for idx, item in enumerate(nv_manifest):
        rgb_u8 = np.asarray(Image.open(item['cleaned']).convert('RGB'), np.uint8)
        alp_u8 = np.asarray(Image.open(item['alpha']).convert('L'), np.uint8)
        w = difix_weight * (face_weight_mul if item['kind'] == 'face' else 1.0)
        nv_views.append({
            'kind': 'difix', 'weight': w,
            'vm': torch.from_numpy(nv_cams['viewmats'][idx]).float().cuda(),
            'K': torch.from_numpy(nv_cams['Ks'][idx]).float().cuda(),
            'rgb': torch.from_numpy(rgb_u8),
            'alpha': torch.from_numpy(alp_u8),
        })

    # Balance sampling between calibrated original views and Difix3D+-cleaned novel + tight face views
    orig_share = max(0.2, 1.0 - float(difix_share))
    orig_w_sum = sum(v['weight'] for v in tr_views)
    difix_w_sum = sum(v['weight'] for v in nv_views)
    all_views = tr_views + nv_views
    sample_weights = (
        [orig_share * v['weight'] / max(orig_w_sum, 1e-6) for v in tr_views]
        + [float(difix_share) * v['weight'] / max(difix_w_sum, 1e-6) for v in nv_views]
    )

    params = torch.nn.ParameterDict({
        'means': torch.nn.Parameter(torch.from_numpy(sp0['means']).float().cuda()),
        'scales': torch.nn.Parameter(torch.from_numpy(sp0['scales']).float().cuda()),
        'quats': torch.nn.Parameter(torch.from_numpy(sp0['quats']).float().cuda()),
        'opacities': torch.nn.Parameter(torch.from_numpy(sp0['opacities']).float().cuda()),
        'sh0': torch.nn.Parameter(torch.from_numpy(((sp0['rgb'] - 0.5) / C0)[:, None, :]).float().cuda()),
    })
    means_init = params['means'].detach().clone()
    scene_scale = float((params['means'].max(0).values - params['means'].min(0).values).norm() / 2.0)

    opt = torch.optim.Adam([
        {'params': [params['means']], 'lr': 6e-5 * scene_scale},
        {'params': [params['scales']], 'lr': 2.5e-3},
        {'params': [params['quats']], 'lr': 8e-4},
        {'params': [params['opacities']], 'lr': 2e-2},
        {'params': [params['sh0']], 'lr': 3e-3},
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

    grey_bg = torch.tensor([122 / 255.0, 122 / 255.0, 122 / 255.0], dtype=torch.float32, device='cuda')
    t0 = time.time()
    for step in range(steps):
        v = random.choices(all_views, sample_weights)[0]
        sc = torch.exp(params['scales'])

        if v['kind'] == 'orig':
            bg = torch.rand(3, device='cuda')
            t_img = v['rgba'].cuda().float().div(255.0).permute(2, 0, 1)
            H, W = t_img.shape[1], t_img.shape[2]
            m = t_img[3:]
            tgt = t_img[:3] * m + bg[:, None, None] * (1.0 - m)
            out_r, alpha_r, _ = rasterization(
                params['means'], F.normalize(params['quats'], dim=-1), sc,
                torch.sigmoid(params['opacities']), params['sh0'],
                v['vm'][None], v['K'][None], W, H,
                sh_degree=0, packed=False, near_plane=0.01, far_plane=50.0,
                backgrounds=bg[None], render_mode='RGB',
            )
            ren = out_r[0].permute(2, 0, 1)
            a = alpha_r[0].permute(2, 0, 1)
            loss_view = 0.8 * F.l1_loss(ren, tgt) + 0.2 * (1.0 - _ssim(ren[None], tgt[None])) + 0.5 * F.l1_loss(a, m)
        else:
            # Difix3D+ cleaned view: supervise strictly inside the splat's own silhouette so background stays clean!
            tgt = v['rgb'].cuda().float().div(255.0).permute(2, 0, 1)
            fg = (v['alpha'].cuda().float().div(255.0)[None] > 0.25).float()
            H, W = tgt.shape[1], tgt.shape[2]
            out_r, _, _ = rasterization(
                params['means'], F.normalize(params['quats'], dim=-1), sc,
                torch.sigmoid(params['opacities']), params['sh0'],
                v['vm'][None], v['K'][None], W, H,
                sh_degree=0, packed=False, near_plane=0.01, far_plane=50.0,
                backgrounds=grey_bg[None], render_mode='RGB',
            )
            ren = out_r[0].permute(2, 0, 1)
            ren_m = ren * fg + tgt * (1.0 - fg)
            loss_view = 0.75 * F.l1_loss(ren_m, tgt) + 0.25 * (1.0 - _ssim(ren_m[None], tgt[None]))

        # Gentle positional anchor keeps 3D geometry locked to the calibrated rig
        loss_anchor = 4.0 * F.mse_loss(params['means'], means_init)
        loss = loss_view + loss_anchor
        opt.zero_grad()
        loss.backward()
        opt.step()
        sched.step()

        with torch.no_grad():
            params['scales'].clamp_(min_log_scale, max_log_scale)

        if (step + 1) % 500 == 0 or step == steps - 1:
            print(f'difix3d+ distill {step + 1}/{steps} loss={loss.item():.4f} ({time.time() - t0:.1f}s)', flush=True)

    with torch.no_grad():
        sp = {
            'means': params['means'].cpu().numpy(),
            'scales': params['scales'].cpu().numpy(),
            'quats': F.normalize(params['quats'], dim=-1).cpu().numpy(),
            'opacities': params['opacities'].cpu().numpy(),
            'rgb': (params['sh0'][:, 0, :] * C0 + 0.5).clamp(0, 1).cpu().numpy(),
        }
    PIO.save_splat_npz(sp, out / 'splat.npz')
    (out / 'difix_distill.json').write_text(json.dumps({
        'steps': steps, 'elapsed_s': round(time.time() - t0, 2),
        'n_gaussians': int(len(sp['means'])),
        'orig_views': len(tr_views), 'difix_views': len(nv_views),
    }, indent=2) + '\n')
    return out / 'splat.npz'


def run_full(artifact_path, train_data_dir, out_dir, *, transform_path=None, portraits_dir=None,
             difix_pkgs='/workspace/asset-gpu/difix_pkgs', difix_repo='/workspace/asset-gpu/Difix3D',
             model_id='nvidia/difix_ref', size=512, steps=1500):
    """End-to-end Difix3D+ 2D cleanup + 3D distillation with isolated PYTHONPATH for diffusers==0.25.1."""
    out = Path(out_dir)
    work = out / 'difix_work'
    work.mkdir(parents=True, exist_ok=True)

    manifest_path = stage_render_views(
        artifact_path, train_data_dir, work,
        transform_path=transform_path, portraits_dir=portraits_dir, size=size,
    )

    # Invoke difix-clean in a subprocess with isolated diffusers==0.25.1 packages ahead of venv site-packages
    env = os.environ.copy()
    prefix = [str(difix_pkgs), str(Path(difix_repo) / 'src')]
    old_pp = env.get('PYTHONPATH', '')
    env['PYTHONPATH'] = ':'.join(prefix + ([old_pp] if old_pp else []))
    cmd = [
        sys.executable, '-u', str(Path(__file__).resolve()), 'clean',
        str(manifest_path), str(work), '--model-id', model_id,
    ]
    subprocess.run(cmd, check=True, env=env)

    # Copy 2D comparison strip to out_dir for easy review
    strip_src = work / 'difix_2d_strip.png'
    if strip_src.exists():
        import shutil
        shutil.copy2(strip_src, out / 'difix_2d_strip.png')

    return stage_distill(
        artifact_path, train_data_dir, work, out,
        transform_path=transform_path, steps=steps,
    )


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)

    pr = sub.add_parser('run', help='Full end-to-end Difix3D+ 2D cleanup + 3D distillation')
    pr.add_argument('artifact', type=Path)
    pr.add_argument('train_data', type=Path)
    pr.add_argument('out_dir', type=Path)
    pr.add_argument('--transform', type=Path)
    pr.add_argument('--portraits-dir', type=Path)
    pr.add_argument('--difix-pkgs', default='/workspace/asset-gpu/difix_pkgs')
    pr.add_argument('--difix-repo', default='/workspace/asset-gpu/Difix3D')
    pr.add_argument('--model-id', default='nvidia/difix_ref')
    pr.add_argument('--size', type=int, default=512)
    pr.add_argument('--steps', type=int, default=1500)

    pc = sub.add_parser('clean', help='Subprocess stage: run nvidia/difix_ref on rendered views')
    pc.add_argument('manifest', type=Path)
    pc.add_argument('out_dir', type=Path)
    pc.add_argument('--model-id', default='nvidia/difix_ref')

    a = ap.parse_args()
    if a.cmd == 'clean':
        stage_difix_clean_inproc(a.manifest, a.out_dir, model_id=a.model_id)
    else:
        out_npz = run_full(
            a.artifact, a.train_data, a.out_dir,
            transform_path=a.transform, portraits_dir=a.portraits_dir,
            difix_pkgs=a.difix_pkgs, difix_repo=a.difix_repo,
            model_id=a.model_id, size=a.size, steps=a.steps,
        )
        print(f'wrote {out_npz}')


if __name__ == '__main__':
    main()
