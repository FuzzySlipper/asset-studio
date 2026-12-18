#!/usr/bin/env python3
"""Texture a hybrid base mesh by projecting the paintings the splats were trained on (rusty-engine #11211 visual round, experiment).

    project_paint.py BASE_DIR DATA_DIR TRANSFORM.json [--tex 2048] [--match ID.glb] [--sharp 4] [--placement after_icp|final]

BASE_DIR/base.npz is the base mesh in the Engine GLB's bind frame with a usable atlas (base_mesh.py --keep-uv on the Meshy
rigged GLB). DATA_DIR is the bake's training data (images/NNN.png RGBA cut-outs, cameras.npz viewmats and Ks in OpenCV
convention, optional ignore/NNN.png), TRANSFORM.json the scaffold's placement in that frame (02-guide/scaffold/transform.json,
after_icp). Every texel takes the weighted mean of the paintings that see it: facing within 80 degrees, not hidden by the
mesh itself (a ray from the camera), inside the cut-out away from its fringe, outside the ignore mask; weight cos^sharp times
the view's pixels per metre squared, so square, close views (the rings) lead. Unseen texels take the nearest seen one;
BASE_DIR/seen.png marks the texels some painting saw (255) and the rest (0), which write_hybrid.py --unseen-dark darkens
by the mesh's own occlusion.

--placement final places the mesh by TRANSFORM's own scale and translation, not its after_icp ones: painted views
(painted/painted_views.py) are rendered from the scaffold at exactly that placement, so nothing else lines up with them.

--match GLB keeps the paintings' detail but takes the splats' low-frequency colour: the paintings carry painted light, the
splats' _ALBEDO does not, so the mesh would otherwise read brighter or darker than its own splats at the fade.
Writes BASE_DIR/paint.png (and paint-raw.png before matching).
"""
import argparse
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.spatial import cKDTree


def srgb_to_lin(c):
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def lin_to_srgb(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


def bilinear(img, x, y):
    h, w = img.shape[:2]
    x0 = np.clip(np.floor(x).astype(int), 0, w - 2); y0 = np.clip(np.floor(y).astype(int), 0, h - 2)
    fx = (x - x0)[:, None]; fy = (y - y0)[:, None]
    return ((img[y0, x0] * (1 - fx) + img[y0, x0 + 1] * fx) * (1 - fy) + (img[y0 + 1, x0] * (1 - fx) + img[y0 + 1, x0 + 1] * fx) * fy)


def resolve_placement(T, placement):
    """Return (scale, rotation_3x3, translation_3) for --placement final|after_icp."""
    P = T if placement == 'final' else T['after_icp']
    R = np.array(P.get('rotation', T['rotation']), dtype=np.float64)
    return float(P['scale']), R, np.array(P['translation'], dtype=np.float64)


def main():
    import open3d as o3d
    from base_mesh import rasterize, splats_of
    ap = argparse.ArgumentParser()
    ap.add_argument('base', type=Path); ap.add_argument('data', type=Path); ap.add_argument('transform', type=Path)
    ap.add_argument('--tex', type=int, default=2048); ap.add_argument('--sharp', type=float, default=4.0)
    ap.add_argument('--match'); ap.add_argument('--fringe', type=int, default=4, help='cut-out pixels to skip at its edge')
    ap.add_argument('--tol', type=float, default=0.006, help='visibility tolerance, GLB metres')
    ap.add_argument('--views', help='only these view indices, a:b')
    ap.add_argument('--placement', choices=['after_icp', 'final'], default='after_icp')
    a = ap.parse_args()
    B = np.load(a.base / 'base.npz'); V, N, F, UV = B['V'].astype(np.float64), B['N'].astype(np.float64), B['F'].astype(np.int64), B['UV']
    T = json.load(open(a.transform))
    s, R, t = resolve_placement(T, a.placement)
    tri, bary = rasterize(UV, F, a.tex); hit = tri >= 0; Ti, Bc = tri[hit], bary[hit]
    pts = (Bc[:, :, None] * V[F[Ti]]).sum(1); nrm = (Bc[:, :, None] * N[F[Ti]]).sum(1)
    nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-9)
    X = s * pts @ R.T + t; Xn = nrm @ R.T
    m = o3d.t.geometry.TriangleMesh(); m.vertex.positions = o3d.core.Tensor((s * V @ R.T + t).astype(np.float32))
    m.triangle.indices = o3d.core.Tensor(F.astype(np.int32)); scene = o3d.t.geometry.RaycastingScene(); scene.add_triangles(m)
    cams = np.load(a.data / 'cameras.npz'); VM, K = cams['viewmats'].astype(np.float64), cams['Ks'].astype(np.float64)
    idx = range(len(VM)) if not a.views else range(*map(int, a.views.split(':')))
    col = np.zeros((len(X), 3)); wsum = np.zeros(len(X)); tol = a.tol * s
    for i in idx:
        img = np.asarray(Image.open(a.data / 'images' / f'{i:03d}.png').convert('RGBA'), np.float64) / 255.0
        ok_px = ndimage.binary_erosion(img[..., 3] > 0.95, iterations=a.fringe)
        ign = a.data / 'ignore' / f'{i:03d}.png'
        if ign.exists():
            ok_px &= np.asarray(Image.open(ign)) < 128
        Rv, tv = VM[i][:3, :3], VM[i][:3, 3]; C = -Rv.T @ tv
        d = C - X; dist = np.linalg.norm(d, axis=1); d /= dist[:, None]
        cos = (Xn * d).sum(1); sel = np.flatnonzero(cos > 0.17)
        c = X[sel] @ Rv.T + tv; z = c[:, 2]; p = c @ K[i].T; u = p[:, 0] / p[:, 2]; v = p[:, 1] / p[:, 2]
        h, w = ok_px.shape; inside = (z > 0) & (u >= 1) & (v >= 1) & (u < w - 2) & (v < h - 2)
        sel, u, v, z = sel[inside], u[inside], v[inside], z[inside]
        sel_ok = ok_px[v.astype(int), u.astype(int)]; sel, u, v, z = sel[sel_ok], u[sel_ok], v[sel_ok], z[sel_ok]
        rays = np.c_[np.repeat(C[None], len(sel), 0), -d[sel]].astype(np.float32)
        th = scene.cast_rays(o3d.core.Tensor(rays))['t_hit'].numpy()
        vis = th >= dist[sel] - tol; sel, u, v, z = sel[vis], u[vis], v[vis], z[vis]
        rgb = srgb_to_lin(bilinear(img[..., :3], u, v))
        ww = cos[sel] ** a.sharp * (K[i][0, 0] / z) ** 2
        col[sel] += ww[:, None] * rgb; wsum[sel] += ww
        if i % 25 == 0:
            print(f'view {i}: {len(sel)} texels', flush=True)
    have = wsum > 0; col[have] /= wsum[have, None]
    print(f'seen {have.mean():.3f} of {len(X)} texels')
    if (~have).any():
        _, j = cKDTree(pts[have]).query(pts[~have]); col[~have] = col[have][j]
    seen = np.zeros((a.tex, a.tex), np.uint8); seen[hit] = np.where(have, 255, 0)
    Image.fromarray(seen, 'L').save(a.base / 'seen.png')

    def save(lin, name):
        img = np.zeros((a.tex, a.tex, 3)); img[hit] = lin_to_srgb(lin); filled = hit.copy()
        for _ in range(12):
            cnt = ndimage.uniform_filter(filled.astype(float), 3) * 9
            sm = np.stack([ndimage.uniform_filter(np.where(filled, img[..., k], 0), 3) * 9 for k in range(3)], -1)
            newly = ~filled & (cnt > 0); img[newly] = sm[newly] / cnt[newly, None]; filled |= newly
        img[~filled] = img[filled].mean(0)
        rgba = np.concatenate([np.clip(img * 255, 0, 255), np.full((a.tex, a.tex, 1), 255)], -1).astype(np.uint8)
        Image.fromarray(rgba, 'RGBA').save(a.base / name)

    save(col, 'paint-raw.png')
    if a.match:
        # low-frequency gain toward the splats' albedo, measured on a subsample and spread back by inverse distance
        _, sp = splats_of(a.match); op = sp['A'] > 0.35; tree = cKDTree(sp['P'][op]); alb = srgb_to_lin(sp['alb'][op])
        rng = np.random.default_rng(0); sub = rng.choice(len(pts), min(60000, len(pts)), replace=False)
        dd, nn = tree.query(pts[sub], k=12); wk = 1 / (dd + 0.004); sa = (alb[nn] * wk[..., None]).sum(1) / wk.sum(1)[:, None]
        st = cKDTree(pts[sub]); _, nb = st.query(pts[sub], k=160)
        gain = np.clip(sa[nb].mean(1) / np.maximum(col[sub][nb].mean(1), 1e-4), 0.4, 2.5)
        dd, nn = st.query(pts, k=8); wk = 1 / (dd + 1e-3); g = (gain[nn] * wk[..., None]).sum(1) / wk.sum(1)[:, None]
        print(f'gain median {np.median(gain, 0).round(3)}, p10 {np.percentile(gain, 10, 0).round(3)}, p90 {np.percentile(gain, 90, 0).round(3)}')
        col = col * g
    save(col, 'paint.png')


if __name__ == '__main__':
    main()
