#!/usr/bin/env python3
"""Re-bake a base mesh's texture from the splats as a renderer composites them (#11211 visual round, experiment).

    bake_texture.py ID.glb BASE_DIR [--tex N] [--px 0.003] [--key alb|rgb]

For each of 84 orthographic views the visible Gaussians (alpha > 0.02) are splatted as Gaussian discs and composited front
to back until 95% opaque, giving a colour and the depth where the view's surface turns opaque. A texel takes the colour of
the views that face it within 50 degrees and in which it lies at most 2.5 cm behind that depth (1 cm in front), weighted by
how square the view is. Unseen texels take the nearest seen texel's colour, and gutters are bled. Writes BASE_DIR/albedo.png
(from _ALBEDO) or colour.png (from _COLOR), replacing the earlier nearest-splat bake.
"""
import argparse
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.spatial import cKDTree

from base_mesh import rasterize, splats_of, views


def composite(P, S, A, C, view, px):
    f, r, u = view
    op = A > 0.02; p = P[op]; a = A[op]; c = C[op]; sg = S[op].max(1)
    t, x, y = p @ f, p @ r, p @ u
    q = P @ np.stack([r, u], 1); lo = np.floor(q.min(0) / px) * px - 0.05; hi = q.max(0) + 0.05
    W = int((hi[0] - lo[0]) / px) + 1; H = int((hi[1] - lo[1]) / px) + 1
    ix = ((x - lo[0]) / px).astype(int); iy = ((y - lo[1]) / px).astype(int)
    rc = np.clip(np.ceil(2 * sg / px).astype(int), 0, 6)
    pid, tt, aa, cc = [], [], [], []
    for k in range(7):
        m = np.flatnonzero(rc == k)
        if not len(m):
            continue
        for dy in range(-k, k + 1):
            for dx in range(-k, k + 1):
                if dx * dx + dy * dy > k * k:
                    continue
                d2 = (dx * dx + dy * dy) * px * px
                yy, xx = iy[m] + dy, ix[m] + dx; ok = (yy >= 0) & (xx >= 0) & (yy < H) & (xx < W)
                pid.append((yy * W + xx)[ok]); tt.append(t[m][ok])
                aa.append((a[m] * np.exp(-0.5 * d2 / np.maximum(sg[m], 1e-4) ** 2))[ok]); cc.append(c[m][ok])
    pid, tt, aa, cc = np.concatenate(pid), np.concatenate(tt), np.minimum(np.concatenate(aa), 0.99), np.concatenate(cc)
    o = np.lexsort((-tt, pid)); pid, tt, aa, cc = pid[o], tt[o], aa[o], cc[o]
    start = np.r_[0, np.flatnonzero(np.diff(pid)) + 1]; seg = np.diff(np.r_[start, len(pid)])
    lt = np.log1p(-aa); cs = np.cumsum(lt); base = np.repeat(np.r_[0, cs[start[1:] - 1]], seg)
    trans_after = np.exp(cs - base); trans_before = trans_after / (1 - aa)
    w = trans_before * aa
    col = np.zeros((H * W, 3)); np.add.at(col, pid, w[:, None] * cc)
    cov = np.zeros(H * W); np.add.at(cov, pid, w)
    done = trans_after < 0.05; idx = np.arange(len(pid))
    first = np.minimum.reduceat(np.where(done, idx, len(pid)), start); last = np.r_[start[1:] - 1, len(pid) - 1]
    D = np.full(H * W, -np.inf); D[pid[start]] = tt[np.where(first < len(pid), first, last)]
    col = np.where(cov[:, None] > 0.3, col / np.maximum(cov[:, None], 1e-6), 0.0)
    return col.reshape(H, W, 3), (cov > 0.6).reshape(H, W), D.reshape(H, W), lo


def main():
    ap = argparse.ArgumentParser(); ap.add_argument('glb'); ap.add_argument('base', type=Path)
    ap.add_argument('--tex', type=int, default=0); ap.add_argument('--px', type=float, default=0.003)
    ap.add_argument('--key', default='alb')
    ap.add_argument('--per-vertex', action='store_true', help='bake one colour per vertex into base.npz vcol instead of a texture')
    a = ap.parse_args()
    _, s = splats_of(a.glb); B = np.load(a.base / 'base.npz')
    V, N, F, UV = B['V'].astype(np.float64), B['N'].astype(np.float64), B['F'].astype(np.int64), B['UV']
    name = 'albedo' if a.key == 'alb' else 'colour'
    if a.per_vertex:
        # welded positions, so a vertex split at a seam takes one colour
        key = np.round(V / 1e-5).astype(np.int64); _, weld, inv = np.unique(key, axis=0, return_index=True, return_inverse=True)
        pts = V[weld].copy(); nrm = np.zeros_like(pts); np.add.at(nrm, inv.ravel(), N)
    else:
        size = a.tex or Image.open(a.base / f'{name}.png').width
        tri, bary = rasterize(UV, F, size); hit = tri >= 0; T, Bc = tri[hit], bary[hit]
        pts = (Bc[:, :, None] * V[F[T]]).sum(1); nrm = (Bc[:, :, None] * N[F[T]]).sum(1)
    nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-9)
    good = np.isfinite(pts).all(1) & np.isfinite(nrm).all(1); pts[~good] = 0; nrm[~good] = [0, 1, 0]
    col = np.zeros((len(pts), 3)); wsum = np.zeros(len(pts)); c0 = np.cos(np.radians(50))
    for v in views(range(0, 360, 30), (-50, -25, 0, 20, 40, 65, 88)):
        f, r, u = v; w = nrm @ f; m = w > c0
        if not m.any():
            continue
        Cm, ok_m, D, lo = composite(s['P'], s['S'], s['A'], s[a.key], v, a.px)
        ix = ((pts @ r - lo[0]) / a.px).astype(int); iy = ((pts @ u - lo[1]) / a.px).astype(int)
        ok = m & (ix >= 0) & (iy >= 0) & (ix < D.shape[1]) & (iy < D.shape[0])
        d = np.full(len(pts), -np.inf); d[ok] = D[iy[ok], ix[ok]]; gap = d - pts @ f
        ok &= (gap >= -0.01) & (gap <= 0.025)
        ok[ok] &= ok_m[iy[ok], ix[ok]]
        ww = (w ** 3)[ok]
        col[ok] += ww[:, None] * Cm[iy[ok], ix[ok]]; wsum[ok] += ww
    have = wsum > 0; col[have] /= wsum[have, None]
    if (~have).any() and have.any():
        _, j = cKDTree(pts[have]).query(pts[~have]); col[~have] = col[have][j]
    if a.per_vertex:
        D = dict(np.load(a.base / 'base.npz')); D['vcol'] = np.nan_to_num(col)[inv.ravel()].astype(np.float32)
        np.savez(a.base / 'base.npz', **D); print(f'vertex colour: {len(pts)} welded vertices, seen {have.mean():.3f}'); return
    img = np.zeros((size, size, 3)); img[hit] = np.nan_to_num(col); filled = hit.copy()
    for _ in range(8):
        cnt = ndimage.uniform_filter(filled.astype(float), 3) * 9
        sm = np.stack([ndimage.uniform_filter(np.where(filled, img[..., c], 0), 3) * 9 for c in range(3)], -1)
        newly = ~filled & (cnt > 0); img[newly] = sm[newly] / cnt[newly, None]; filled |= newly
    rgba = np.concatenate([np.clip(img * 255, 0, 255), np.full((size, size, 1), 255)], -1).astype(np.uint8)
    Image.fromarray(rgba, 'RGBA').save(a.base / f'{name}.png')
    print(f'{name}: {size}px, texels {int(hit.sum())}, seen {have.mean():.3f}')


if __name__ == '__main__':
    main()
