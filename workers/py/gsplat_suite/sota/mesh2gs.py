#!/usr/bin/env python3
"""Trial S3 — Analytic Mesh2GS / Mesh2Splat with face-weighted tangent surfel initialization + optional refinement (#11892).

Zero external model weights, 100% deterministic surface-aligned initialization:
  1. Reads any multi-material textured GLB (Parahuman `scaffold.glb`, Blender `scaffold.glb`, etc.).
  2. Allocates a configurable share of primitives (default 25%) to the Head/Face zone (`y > hi_y - 0.16*H`)
     and the remainder area-proportionally across the body, so eyes/mouth/brows get crisp density even at 16k.
  3. Places flat tangent-aligned surface Gaussians directly on triangles with exact orthonormal frame (T, B, N),
     local-density-derived tangent std `(s1, s2)`, thin normal std `s3 = thin_ratio * s1`, exact PBR albedo,
     and high opacity (`0.95`) — zero needle blowups, zero depth bloat, near-exact surface normals at step 0!
  4. Optionally runs short surface-preserving 3DGS refinement (default 1,500 steps) starting directly from the
     analytic surfels (preserving exact primitive count `N` without isotropic point-cloud drift).

Usage:
  # 0-step pure analytic Mesh2GS (CPU-only, <2 seconds!)
  python3 mesh2gs.py init SCAFFOLD.glb OUT/splat.npz [--transform transform.json] [--budget 16000] [--face-share 0.25]

  # Analytic Mesh2GS + short GPU refinement on clean or jittered dataset
  python3 mesh2gs.py refine INIT_SPLAT.npz TRAIN_DATA_DIR OUT_DIR [--steps 1500] [--flat-reg 0.05]
"""
import argparse
import json
import math
import random
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.spatial.transform import Rotation as Rot

SOTA_DIR = Path(__file__).resolve().parent
SUITE = SOTA_DIR.parent
for p in (SOTA_DIR, SUITE / 'bench'):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import build_synthetic_gt as BSG  # noqa: E402
import ply_io as PIO  # noqa: E402

C0 = 0.28209479177387814


def _orthonormal_tangent_quats(v0, v1, v2, smooth_n):
    """Build right-handed [T, B, N] rotation matrices and return unit quaternions (wxyz).

    Local Z axis aligns with the outward surface normal N; local X, Y span the tangent plane.
    """
    n = smooth_n / np.maximum(np.linalg.norm(smooth_n, axis=1, keepdims=True), 1e-12)
    e1 = v1 - v0
    # Project edge onto tangent plane perpendicular to N
    t = e1 - (np.sum(e1 * n, axis=1, keepdims=True)) * n
    t_norm = np.linalg.norm(t, axis=1, keepdims=True)
    # Fallback tangent if edge was collinear with normal
    up = np.where(np.abs(n[:, 1:2]) < 0.9, np.array([[0.0, 1.0, 0.0]]), np.array([[1.0, 0.0, 0.0]]))
    t_alt = np.cross(up, n)
    t_alt /= np.maximum(np.linalg.norm(t_alt, axis=1, keepdims=True), 1e-12)
    t = np.where(t_norm > 1e-7, t / np.maximum(t_norm, 1e-7), t_alt)
    b = np.cross(n, t)
    b /= np.maximum(np.linalg.norm(b, axis=1, keepdims=True), 1e-12)
    # Rotation matrix columns = [T, B, N] -> det = +1
    R = np.stack([t, b, n], axis=-1)  # [M, 3, 3]
    q_xyzw = Rot.from_matrix(R).as_quat()
    q_wxyz = q_xyzw[:, [3, 0, 1, 2]]
    return q_wxyz / np.maximum(np.linalg.norm(q_wxyz, axis=1, keepdims=True), 1e-12)


def build_analytic_mesh2gs(glb_path, *, transform_path=None, budget=16000, face_share=0.25,
                           head_frac=0.16, scale_mul=0.62, thin_ratio=0.08, opacity=0.95,
                           min_log_scale=-9.0, seed=42):
    """Construct surface-aligned tangent Gaussians analytically from a textured GLB."""
    V_m, N_m, F, UV, VCOL, MAT_ID, MATERIALS = BSG.read_glb_textured(glb_path)

    if transform_path and Path(transform_path).exists():
        T = json.loads(Path(transform_path).read_text())
        s = float(T['scale'])
        R_tr = np.asarray(T['rotation'], dtype=np.float64)
        t_tr = np.asarray(T['translation'], dtype=np.float64)
        V = s * (V_m.astype(np.float64) @ R_tr.T) + t_tr[None, :]
        N = N_m.astype(np.float64) @ R_tr.T
    else:
        lo, hi = V_m.min(0), V_m.max(0)
        s = 1.0 / max(float(hi[1] - lo[1]), 1e-4)
        t_tr = -s * 0.5 * (lo + hi)
        V = s * V_m.astype(np.float64) + t_tr[None, :]
        N = N_m.astype(np.float64)
    N /= np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-12)

    a_v, b_v, c_v = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
    cross = np.cross(b_v - a_v, c_v - a_v)
    tri_area = 0.5 * np.linalg.norm(cross, axis=1)
    valid = tri_area > 1e-12
    F_v = F[valid]
    tri_area = tri_area[valid]
    mat_v = MAT_ID[valid]
    a_v, b_v, c_v = a_v[valid], b_v[valid], c_v[valid]

    tri_ctr = (a_v + b_v + c_v) / 3.0
    y_lo, y_hi = float(V[:, 1].min()), float(V[:, 1].max())
    head_cut = y_hi - head_frac * max(y_hi - y_lo, 1e-4)
    is_head = tri_ctr[:, 1] >= head_cut

    rng = np.random.default_rng(seed)
    n_head = int(round(budget * face_share)) if is_head.any() and (~is_head).any() else 0
    n_body = budget - n_head

    parts = []
    for mask, count in ((is_head, n_head), (~is_head, n_body)):
        if count <= 0:
            continue
        idxs = np.nonzero(mask)[0]
        areas = tri_area[idxs]
        total_area = float(areas.sum())
        p = areas / max(total_area, 1e-12)

        # Stratified-like deterministic counts per triangle + multinomial remainder for low discrepancy
        expected = p * count
        base_n = np.floor(expected).astype(np.int64)
        rem = count - int(base_n.sum())
        if rem > 0:
            frac = expected - base_n
            frac_sum = float(frac.sum())
            probs = frac / frac_sum if frac_sum > 1e-12 else p
            extra = rng.choice(len(idxs), size=rem, replace=False if rem <= len(idxs) else True, p=probs)
            np.add.at(base_n, extra, 1)
        ti = np.repeat(idxs, base_n)

        # Uniform area sampling inside each chosen triangle
        u_r = rng.random(len(ti))
        w_r = rng.random(len(ti))
        s_r = np.sqrt(u_r)
        b0, b1, b2 = 1.0 - s_r, s_r * (1.0 - w_r), s_r * w_r

        pts = a_v[ti] * b0[:, None] + b_v[ti] * b1[:, None] + c_v[ti] * b2[:, None]
        nrm = N[F_v[ti, 0]] * b0[:, None] + N[F_v[ti, 1]] * b1[:, None] + N[F_v[ti, 2]] * b2[:, None]
        # Ensure normal matches geometric face orientation if smooth normals are degenerate
        f_nrm = np.cross(b_v[ti] - a_v[ti], c_v[ti] - a_v[ti])
        f_nrm /= np.maximum(np.linalg.norm(f_nrm, axis=1, keepdims=True), 1e-12)
        n_len = np.linalg.norm(nrm, axis=1, keepdims=True)
        nrm = np.where(n_len > 1e-5, nrm / np.maximum(n_len, 1e-5), f_nrm)

        uv = UV[F_v[ti, 0]] * b0[:, None] + UV[F_v[ti, 1]] * b1[:, None] + UV[F_v[ti, 2]] * b2[:, None]
        vc = VCOL[F_v[ti, 0]] * b0[:, None] + VCOL[F_v[ti, 1]] * b1[:, None] + VCOL[F_v[ti, 2]] * b2[:, None]
        rgb = BSG.sample_materials(MATERIALS, mat_v[ti], uv, vc)

        quats = _orthonormal_tangent_quats(a_v[ti], b_v[ti], c_v[ti], nrm)

        # Exact region local spacing h = sqrt(total_area / count)
        h_reg = math.sqrt(total_area / max(count, 1))
        s_tan = max(scale_mul * h_reg, math.exp(min_log_scale))
        s_nrm = max(thin_ratio * s_tan, math.exp(min_log_scale))
        log_s = np.tile(np.array([math.log(s_tan), math.log(s_tan), math.log(s_nrm)], dtype=np.float64), (len(ti), 1))
        op_logit = np.full((len(ti),), math.log(opacity / (1.0 - opacity)), dtype=np.float64)
        parts.append((pts, log_s, quats, op_logit, rgb))

    means = np.concatenate([p[0] for p in parts], axis=0).astype(np.float32)
    scales = np.concatenate([p[1] for p in parts], axis=0).astype(np.float32)
    quats = np.concatenate([p[2] for p in parts], axis=0).astype(np.float32)
    opacities = np.concatenate([p[3] for p in parts], axis=0).astype(np.float32)
    rgb = np.concatenate([p[4] for p in parts], axis=0).astype(np.float32)

    meta = {
        'method': 'analytic_mesh2gs',
        'budget': int(len(means)),
        'n_head': int(n_head),
        'n_body': int(n_body),
        'face_share': float(face_share),
        'scale_mul': float(scale_mul),
        'thin_ratio': float(thin_ratio),
        'opacity': float(opacity),
    }
    return {'means': means, 'scales': scales, 'quats': quats, 'opacities': opacities, 'rgb': rgb}, meta


def refine_from_splat(init_splat_path, train_data_dir, out_dir, *, steps=1500, seed=0,
                      flat_reg=0.05, min_log_scale=-9.0, max_log_scale=-1.0,
                      pos_lr_scale=0.35, scale_reg=0.002, opacity_floor_weight=0.01):
    """Refine an analytic Mesh2GS initialization on calibrated training views without breaking surface surfels.

    Unlike train_loop_splat.py (which resets scales/quats isotropically from init_points.npz and runs MCMC
    split/relocate), this keeps the exact face-weighted surface surfel topology while letting RGB, tangent
    scales, quaternions, opacities, and small surface displacements adapt to the training views (including
    AO/shading and fine texture gradients).
    """
    import torch
    import torch.nn.functional as F
    from gsplat import rasterization

    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(seed)
    np.random.seed(seed)
    random.seed(seed)

    with np.load(init_splat_path) as d:
        means0 = d['means'].astype(np.float32)
        scales0 = d['scales'].astype(np.float32)
        quats0 = d['quats'].astype(np.float32)
        op0 = d['opacities'].reshape(-1).astype(np.float32)
        rgb0 = np.clip(d['rgb'].astype(np.float32), 0.0, 1.0)

    td = Path(train_data_dir)
    meta = json.loads((td / 'views.json').read_text())
    cams = np.load(td / 'cameras.npz')
    viewmats = torch.from_numpy(cams['viewmats']).float().cuda()
    Ks = torch.from_numpy(cams['Ks']).float().cuda()

    files = sorted((td / 'images').iterdir(), key=lambda f: (len(f.name), f.name))
    rgba = np.stack([np.asarray(Image.open(f).convert('RGBA'), np.uint8) for f in files])
    H, W = rgba.shape[1:3]
    images = torch.from_numpy(rgba)

    train_idx = [i for i, v in enumerate(meta['views']) if v.get('role') in ('anchor', 'ring')]
    weights = [float(meta['views'][i].get('weight', 1.0)) * (3.0 if meta['views'][i].get('role') == 'anchor' else 1.0)
               for i in train_idx]

    params = torch.nn.ParameterDict({
        'means': torch.nn.Parameter(torch.from_numpy(means0).cuda()),
        'scales': torch.nn.Parameter(torch.from_numpy(scales0).cuda()),
        'quats': torch.nn.Parameter(torch.from_numpy(quats0).cuda()),
        'opacities': torch.nn.Parameter(torch.from_numpy(op0).cuda()),
        'sh0': torch.nn.Parameter(torch.from_numpy(((rgb0 - 0.5) / C0)[:, None, :]).cuda()),
    })
    means_anchor = params['means'].detach().clone()
    scene_scale = float((params['means'].max(0).values - params['means'].min(0).values).norm() / 2.0)

    opt = torch.optim.Adam([
        {'params': [params['means']], 'lr': 1.2e-4 * scene_scale * pos_lr_scale},
        {'params': [params['scales']], 'lr': 4e-3},
        {'params': [params['quats']], 'lr': 1e-3},
        {'params': [params['opacities']], 'lr': 2e-2},
        {'params': [params['sh0']], 'lr': 4e-3},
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

    t0 = time.time()
    for step in range(steps):
        i = random.choices(train_idx, weights)[0]
        bg = torch.rand(3, device='cuda')
        t_img = images[i].cuda().float().div(255.0).permute(2, 0, 1)
        m = t_img[3:]
        tgt = t_img[:3] * m + bg[:, None, None] * (1.0 - m)

        sc = torch.exp(params['scales'])
        out_r, alpha_r, _ = rasterization(
            params['means'], F.normalize(params['quats'], dim=-1), sc,
            torch.sigmoid(params['opacities']), params['sh0'],
            viewmats[i:i + 1], Ks[i:i + 1], W, H,
            sh_degree=0, packed=False, near_plane=0.01, far_plane=50.0,
            backgrounds=bg[None], render_mode='RGB',
        )
        ren = out_r[0].permute(2, 0, 1)
        a = alpha_r[0].permute(2, 0, 1)

        loss_rgb = 0.8 * F.l1_loss(ren, tgt) + 0.2 * (1.0 - _ssim(ren[None], tgt[None]))
        loss_alpha = 0.5 * F.l1_loss(a, m)
        # Keep surfels thin along local Z (s3) and softly anchored to the mesh surface
        loss_flat = flat_reg * sc[:, 2].mean()
        loss_anchor = 2.0 * F.mse_loss(params['means'], means_anchor)
        loss_scale = scale_reg * sc[:, :2].mean()
        # Keep Gaussians firm (penalize hazy translucent mid-opacities)
        op_s = torch.sigmoid(params['opacities'])
        loss_firm = opacity_floor_weight * (op_s * (1.0 - op_s)).mean()

        loss = loss_rgb + loss_alpha + loss_flat + loss_anchor + loss_scale + loss_firm
        opt.zero_grad()
        loss.backward()
        opt.step()
        sched.step()

        with torch.no_grad():
            params['scales'].clamp_(min_log_scale, max_log_scale)
            # Keep tangent axis ratio sane (avoid extreme needles) and normal axis <= tangent
            s_tan_min = torch.minimum(params['scales'][:, 0], params['scales'][:, 1])
            params['scales'][:, 2].clamp_(max=(s_tan_min - 0.5))

        if (step + 1) % 500 == 0 or step == steps - 1:
            print(f'mesh2gs refine {step + 1}/{steps} loss={loss.item():.4f} rgb={loss_rgb.item():.4f} ({time.time() - t0:.1f}s)', flush=True)

    with torch.no_grad():
        q = F.normalize(params['quats'], dim=-1).cpu().numpy()
        rgb = (params['sh0'][:, 0, :] * C0 + 0.5).clamp(0, 1).cpu().numpy()
        sp = {
            'means': params['means'].cpu().numpy(),
            'scales': params['scales'].cpu().numpy(),
            'quats': q,
            'opacities': params['opacities'].cpu().numpy(),
            'rgb': rgb,
        }
    PIO.save_splat_npz(sp, out / 'splat.npz')
    (out / 'mesh2gs_refine.json').write_text(json.dumps({
        'steps': steps, 'elapsed_s': round(time.time() - t0, 2),
        'n_gaussians': int(len(sp['means'])), 'flat_reg': flat_reg,
    }, indent=2) + '\n')
    return out / 'splat.npz'


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)

    pi = sub.add_parser('init', help='Build 0-step analytic Mesh2GS splat.npz from textured GLB')
    pi.add_argument('glb', type=Path)
    pi.add_argument('out_npz', type=Path)
    pi.add_argument('--transform', type=Path)
    pi.add_argument('--budget', type=int, default=16000)
    pi.add_argument('--face-share', type=float, default=0.25)
    pi.add_argument('--scale-mul', type=float, default=0.62)
    pi.add_argument('--thin-ratio', type=float, default=0.08)
    pi.add_argument('--opacity', type=float, default=0.95)
    pi.add_argument('--seed', type=int, default=42)

    pr = sub.add_parser('refine', help='Refine analytic Mesh2GS splat on training dataset (CUDA gsplat)')
    pr.add_argument('init_npz', type=Path)
    pr.add_argument('train_data', type=Path)
    pr.add_argument('out_dir', type=Path)
    pr.add_argument('--steps', type=int, default=1500)
    pr.add_argument('--flat-reg', type=float, default=0.05)
    pr.add_argument('--pos-lr-scale', type=float, default=0.35)
    pr.add_argument('--seed', type=int, default=0)

    a = ap.parse_args()
    if a.cmd == 'init':
        sp, meta = build_analytic_mesh2gs(
            a.glb, transform_path=a.transform, budget=a.budget,
            face_share=a.face_share, scale_mul=a.scale_mul,
            thin_ratio=a.thin_ratio, opacity=a.opacity, seed=a.seed,
        )
        PIO.save_splat_npz(sp, a.out_npz)
        a.out_npz.with_suffix('.json').write_text(json.dumps(meta, indent=2) + '\n')
        print(json.dumps(meta))
    else:
        out_npz = refine_from_splat(
            a.init_npz, a.train_data, a.out_dir,
            steps=a.steps, flat_reg=a.flat_reg, pos_lr_scale=a.pos_lr_scale, seed=a.seed,
        )
        print(f'wrote {out_npz}')


if __name__ == '__main__':
    main()
