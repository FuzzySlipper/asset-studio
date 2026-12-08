#!/usr/bin/env python3
"""Ambient occlusion of a hybrid base mesh, by casting rays at the mesh itself (rusty-engine #11211 visual round, experiment).

    ambient_occlusion.py BASE_DIR [--rays 96] [--reach 0.30] [--tex 1024] [--floor 0.25]

Adds 'ao' (per vertex, 1 open .. 0 enclosed) to BASE_DIR/base.npz and writes BASE_DIR/occlusion.png (glTF occlusion in R,
per texel through the same atlas). Rays leave each point 2 mm out along its normal over a cosine-weighted hemisphere; a hit
within --reach counts, weighted by (1 - distance / reach) so a far wall occludes less than a fold. The result is kept above
--floor so a deep fold does not go black.
"""
import argparse
from pathlib import Path

import numpy as np
import open3d as o3d
from PIL import Image
from scipy import ndimage

from base_mesh import rasterize


def occlusion(scene, pts, nrm, rays, reach, rng):
    out = np.zeros(len(pts))
    t = np.cross(nrm, np.where(np.abs(nrm[:, 1:2]) < 0.9, [[0, 1, 0]], [[1, 0, 0]]))
    t /= np.linalg.norm(t, axis=1, keepdims=True); b = np.cross(nrm, t)
    for start in range(0, len(pts), 20000):
        sl = slice(start, start + 20000); n_ = len(pts[sl])
        u1 = rng.random((n_, rays)); u2 = rng.random((n_, rays))
        r = np.sqrt(u1); phi = 2 * np.pi * u2
        d = (r * np.cos(phi))[..., None] * t[sl, None] + (r * np.sin(phi))[..., None] * b[sl, None] + np.sqrt(1 - u1)[..., None] * nrm[sl, None]
        o = np.repeat((pts[sl] + 0.002 * nrm[sl])[:, None], rays, 1)
        R = np.concatenate([o, d], -1).reshape(-1, 6).astype(np.float32)
        hit = scene.cast_rays(o3d.core.Tensor(R))['t_hit'].numpy().reshape(n_, rays)
        occ = np.where(hit < reach, 1 - hit / reach, 0.0)
        out[sl] = 1 - occ.mean(1)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('base', type=Path); ap.add_argument('--rays', type=int, default=96)
    ap.add_argument('--reach', type=float, default=0.30); ap.add_argument('--tex', type=int, default=1024)
    ap.add_argument('--floor', type=float, default=0.25)
    a = ap.parse_args(); rng = np.random.default_rng(0)
    B = dict(np.load(a.base / 'base.npz'))
    V, N, F, UV = B['V'].astype(np.float64), B['N'].astype(np.float64), B['F'].astype(np.int64), B['UV']
    m = o3d.t.geometry.TriangleMesh(); m.vertex.positions = o3d.core.Tensor(V.astype(np.float32))
    m.triangle.indices = o3d.core.Tensor(F.astype(np.int32))
    scene = o3d.t.geometry.RaycastingScene(); scene.add_triangles(m)
    B['ao'] = np.maximum(occlusion(scene, V, N, a.rays, a.reach, rng), a.floor).astype(np.float32)
    tri, bary = rasterize(UV, F, a.tex); hit = tri >= 0
    T, Bc = tri[hit], bary[hit]
    pts = (Bc[:, :, None] * V[F[T]]).sum(1); nrm = (Bc[:, :, None] * N[F[T]]).sum(1); nrm /= np.linalg.norm(nrm, axis=1, keepdims=True)
    ao = np.maximum(occlusion(scene, pts, nrm, a.rays // 2, a.reach, rng), a.floor)
    img = np.ones((a.tex, a.tex)); img[hit] = np.nan_to_num(ao, nan=1.0)
    img = np.where(hit, img, ndimage.grey_erosion(np.where(hit, img, 1.0), size=5))
    img = ndimage.gaussian_filter(img, 0.7)
    rgba = np.stack([img, np.ones_like(img), np.ones_like(img), np.ones_like(img)], -1)
    Image.fromarray(np.clip(rgba * 255, 0, 255).astype(np.uint8), 'RGBA').save(a.base / 'occlusion.png')
    np.savez(a.base / 'base.npz', **B)
    print(f'ao: vertex mean {B["ao"].mean():.3f}, p5 {np.percentile(B["ao"], 5):.3f}; texel mean {ao.mean():.3f}')


if __name__ == '__main__':
    main()
