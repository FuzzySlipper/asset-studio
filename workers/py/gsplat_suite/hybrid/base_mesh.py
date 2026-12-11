#!/usr/bin/env python3
"""A hybrid splat figure's base mesh: the scaffold wrapped just under where the character's splats turn opaque, skinned from
the splats, with a texture baked from them (rusty-engine #11211 visual round, experiment).

    base_mesh.py ID.glb SCAFFOLD.glb OUT_DIR [--voxel 0.006] [--tris 16000] [--beneath 0.004] [--tex 1024] [--px 0.004]

Run with an Open3D python (asset-pipeline/.runtime/tools/splat-mesh/bin/python). SCAFFOLD.glb is the scaffold in the Engine
GLB's bind frame (09-game/bound/final/scaffold.glb).

1. The scaffold's solid on a --voxel grid, carved where at least 15% of 96 views see it in front of the splats' first
   visible surface (core_extract's consensus: a see-through hole carves from few views, so it is kept and sealed).
2. Surface Nets, quadric decimation to --tris, Taubin smoothing.
3. Shrink-wrap: each vertex moves along its normal to --beneath metres behind the depth at which the splats over it turn
   opaque, as the median of the views that face it squarely (within 30 degrees), at most 3 cm, the move smoothed over
   neighbours; three rounds. The mesh so matches the splats' visible shape and silhouette, a few mm under them.
4. Skin weights from the 8 nearest opaque splats (hands and skirt joints included, unlike the core).
5. UV atlas (xatlas) and a --tex texture: each texel's point takes the albedo (_ALBEDO) of the nearest opaque splat in
   front of it in the views that face it, weighted by how square; texels no view sees take the nearest seen texel's.
   Also writes the same from _COLOR (baked colour) for comparison.

Writes OUT_DIR/base.npz (V, N, F, UV, joints, weights) and OUT_DIR/albedo.png, OUT_DIR/colour.png.
"""
import argparse
import os
import sys
from pathlib import Path

import numpy as np
import open3d as o3d
from PIL import Image
from scipy import ndimage
from scipy.spatial import cKDTree

sys.path.insert(0, os.environ.get('SPLAT_SCAFFOLD_TOOLS', str(Path(__file__).resolve().parent.parent / 'scaffold')))
from core_extract import (front_colour, mesh_of, opaque_depth, splats_of, surface_nets,  # noqa: E402
                          violations, views)


def neighbours(F, n):
    rows = np.concatenate([F[:, 0], F[:, 1], F[:, 2], F[:, 1], F[:, 2], F[:, 0]])
    cols = np.concatenate([F[:, 1], F[:, 2], F[:, 0], F[:, 0], F[:, 1], F[:, 2]])
    from scipy.sparse import coo_matrix
    A = coo_matrix((np.ones(len(rows)), (rows, cols)), shape=(n, n)).tocsr()
    A.data[:] = 1.0
    deg = np.asarray(A.sum(1)).ravel()
    return A, np.maximum(deg, 1)


def gaps(s, cv, cn, vs, px, cone=30.0, reduce=np.nanmedian):
    """Per vertex: the median over facing views of (opaque depth - vertex depth): positive when the vertex is behind the
    depth where the splats over it turn opaque. NaN where no view faces it."""
    import warnings; warnings.filterwarnings('ignore', 'All-NaN')
    c0 = np.cos(np.radians(cone)); rows = []
    for v in vs:
        f, r, u = v; w = cn @ f
        q = s['P'] @ np.stack([r, u], 1); lo = np.floor(q.min(0) / px) * px - 0.05; hi = q.max(0) + 0.05
        D = opaque_depth(s['P'], s['S'], s['A'], v, px, lo, hi)
        ix = ((cv @ r - lo[0]) / px).astype(int); iy = ((cv @ u - lo[1]) / px).astype(int)
        ok = (w > c0) & (ix >= 0) & (iy >= 0) & (ix < D.shape[1]) & (iy < D.shape[0])
        g = np.full(len(cv), np.nan); d = np.full(len(cv), -np.inf); d[ok] = D[iy[ok], ix[ok]]
        ok &= np.isfinite(d); g[ok] = d[ok] - cv[ok] @ f
        # a gap beyond 4 cm is another part (an arm over the torso) or a hole: this view says nothing here
        g[np.abs(g) > 0.04] = np.nan
        rows.append(g)
    return reduce(np.array(rows), 0)


def poisson_mesh(s, a):
    """A watertight surface through the splats themselves: each visible Gaussian (alpha > 0.2) as its centre and four
    points at +-1 sigma along its two longest axes, oriented by _NORMAL; screened Poisson, low-density skirts trimmed."""
    from scipy.spatial.transform import Rotation as Rot
    vis = s['A'] > 0.2
    P = s['P'][vis]; S = s['S'][vis]; Nn = s['N'][vis]; Q = s['R'][vis]
    R = Rot.from_quat(Q[:, [1, 2, 3, 0]] if s.get('wxyz') else Q).as_matrix()
    order = np.argsort(-S, 1)
    pts = [P]; nrm = [Nn]
    for k in range(2):
        ax = R[np.arange(len(P)), :, order[:, k]] * S[np.arange(len(P)), order[:, k]][:, None]
        for sgn in (1, -1):
            pts.append(P + sgn * ax); nrm.append(Nn)
    pc = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(np.vstack(pts)))
    pc.normals = o3d.utility.Vector3dVector(np.vstack(nrm))
    mesh, dens = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(pc, depth=a.poisson_depth, scale=1.05)
    dens = np.asarray(dens)
    mesh.remove_vertices_by_mask(dens < np.quantile(dens, 0.06))
    lo = s['P'].min(0) - 0.02; hi = s['P'].max(0) + 0.02
    mesh = mesh.crop(o3d.geometry.AxisAlignedBoundingBox(lo, hi))
    tri, cnt, _ = mesh.cluster_connected_triangles(); tri = np.asarray(tri); cnt = np.asarray(cnt)
    mesh.remove_triangles_by_mask(cnt[tri] < 0.02 * cnt.max()); mesh.remove_unreferenced_vertices()
    mesh.remove_non_manifold_edges()
    mesh = mesh.simplify_quadric_decimation(target_number_of_triangles=a.tris)
    mesh.remove_unreferenced_vertices(); mesh.remove_degenerate_triangles()
    mesh = mesh.filter_smooth_taubin(number_of_iterations=4); mesh.compute_vertex_normals()
    return mesh


def build(a):
    g, s = splats_of(a.glb)
    if a.source == 'poisson':
        gg, _, acc = __import__('core_extract').read_glb(a.glb)
        pr = next(p for m_ in gg['meshes'] for p in m_['primitives'] if p.get('mode') == 0)
        s['N'] = acc(pr['attributes']['_NORMAL']).astype(np.float64)
        s['R'] = acc(pr['attributes']['_ROTATION']).astype(np.float64)
        mesh = poisson_mesh(s, a)
        return finish(a, g, s, mesh)
    if a.source == 'direct':
        # the scaffold's own surface (already in the GLB's bind frame), or a denser mesh aligned to it: no remesh
        SV, SF = mesh_of(a.dense or a.scaffold)
        if a.keep_uv:
            # keep the mesh's own atlas: wrap a welded copy, then carry the moves back to the seam-split vertices
            gg, _, acc = __import__('core_extract').read_glb(a.dense)
            a.uv_mesh = (SV, SF, acc(gg['meshes'][0]['primitives'][0]['attributes']['TEXCOORD_0']).astype(np.float64))
            _, weld, inv = np.unique(np.round(SV / 1e-6).astype(np.int64), axis=0, return_index=True, return_inverse=True)
            a.uv_weld = inv.ravel(); SV, SF = SV[weld], a.uv_weld[SF]
            SF = SF[(SF[:, 0] != SF[:, 1]) & (SF[:, 1] != SF[:, 2]) & (SF[:, 0] != SF[:, 2])]
            mesh = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(SV), o3d.utility.Vector3iVector(SF))
            mesh.compute_vertex_normals()
            return finish(a, g, s, mesh)
        mesh = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(SV), o3d.utility.Vector3iVector(SF))
        mesh.merge_close_vertices(1e-6); mesh.remove_degenerate_triangles(); mesh.remove_unreferenced_vertices()
        if a.tris and len(SF) > a.tris * 1.1:
            mesh = mesh.simplify_quadric_decimation(target_number_of_triangles=a.tris)
        mesh.compute_vertex_normals()
        return finish(a, g, s, mesh)
    SV, SF = mesh_of(a.scaffold)
    m = o3d.t.geometry.TriangleMesh(); m.vertex.positions = o3d.core.Tensor(SV.astype(np.float32))
    m.triangle.indices = o3d.core.Tensor(SF.astype(np.int32))
    scene = o3d.t.geometry.RaycastingScene(); scene.add_triangles(m)
    lo = np.minimum(SV.min(0), s['P'].min(0)) - 0.04; hi = np.maximum(SV.max(0), s['P'].max(0)) + 0.04
    dims = np.ceil((hi - lo) / a.voxel).astype(int) + 1
    axes = [lo[d] + np.arange(dims[d]) * a.voxel for d in range(3)]
    G = np.stack(np.meshgrid(*axes, indexing='ij'), -1).reshape(-1, 3)
    sdf = scene.compute_signed_distance(o3d.core.Tensor(G.astype(np.float32))).numpy()
    inside = (-sdf) >= 0
    vs = views(range(0, 360, 15), (-15, 0, 15, 45))
    idx = np.flatnonzero(inside)
    share = violations(s['P'], s['S'], s['A'], G[idx], vs, a.px, 0.0)
    keep = inside.copy(); keep[idx] = share < 0.15
    keep = keep.reshape(dims)
    lbl, n = ndimage.label(ndimage.binary_opening(keep, iterations=1))
    sizes = ndimage.sum(keep, lbl, range(1, n + 1))
    keep = ndimage.binary_fill_holes(lbl == int(np.argmax(sizes)) + 1)
    V, F = surface_nets(ndimage.gaussian_filter(keep.astype(float), 0.7) - 0.5, lo, a.voxel)
    mesh = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(V), o3d.utility.Vector3iVector(F))
    mesh.remove_non_manifold_edges()
    mesh = mesh.simplify_quadric_decimation(target_number_of_triangles=a.tris)
    mesh.remove_unreferenced_vertices(); mesh.remove_degenerate_triangles()
    mesh = mesh.filter_smooth_taubin(number_of_iterations=4); mesh.compute_vertex_normals()
    return finish(a, g, s, mesh)


def finish(a, g, s, mesh):
    cv = np.asarray(mesh.vertices).copy(); ct = np.asarray(mesh.triangles).copy()
    A, deg = neighbours(ct, len(cv))
    vs = views(range(0, 360, 15), (-15, 0, 15, 45))
    wrap_vs = views(range(0, 360, 10), (-30, -10, 0, 15, 35, 60))
    for round_ in range(a.wrap_rounds):
        mesh.vertices = o3d.utility.Vector3dVector(cv); mesh.compute_vertex_normals(); cn = np.asarray(mesh.vertex_normals)
        gp = gaps(s, cv, cn, wrap_vs, a.px)
        move = np.where(np.isfinite(gp), np.clip(gp - a.beneath, -a.wrap_clamp, a.wrap_clamp), 0.0)
        for _ in range(a.wrap_smooth):
            move = 0.5 * move + 0.5 * (A @ move) / deg
        cv = cv + move[:, None] * cn
        print(f'wrap round {round_}: median gap {1000 * np.nanmedian(gp):.1f} mm, '
              f'p10 {1000 * np.nanpercentile(gp, 10):.1f}, p90 {1000 * np.nanpercentile(gp, 90):.1f}, unseen {np.isnan(gp).mean():.3f}')
    mesh.vertices = o3d.utility.Vector3dVector(cv)
    if a.source != 'direct':
        mesh = mesh.filter_smooth_taubin(number_of_iterations=2)
    mesh.compute_vertex_normals()
    cv = np.asarray(mesh.vertices).copy(); cn = np.asarray(mesh.vertex_normals).copy()
    # safety: no vertex in front of the opaque splats in any view that faces it within 45 degrees
    for round_ in range(a.safety_rounds):
        low = gaps(s, cv, cn, wrap_vs, a.px, cone=45.0, reduce=lambda x, axis: np.nanpercentile(x, 20, axis=axis))
        back = np.where(np.isfinite(low) & (low < a.beneath * 0.5), np.minimum(a.beneath * 0.5 - low, 0.008), 0.0)
        for _ in range(2):
            back = np.maximum(back, 0.5 * back + 0.5 * (A @ back) / deg)
        cv = cv - back[:, None] * cn
        print(f'safety round {round_}: {int((back > 0).sum())} vertices stepped back, max {1000 * back.max():.1f} mm')
        if not (back > 0).any():
            break
    mesh.vertices = o3d.utility.Vector3dVector(cv); mesh.compute_vertex_normals(); cn = np.asarray(mesh.vertex_normals).copy()
    # weights from the nearest opaque splats
    op = s['A'] > 0.35; Po = s['P'][op]; Jo = s['J'][op]; Wo = s['W'][op]
    _, nn = cKDTree(Po).query(cv, k=8)
    nj = len(s['names']); acc_w = np.zeros((len(cv), nj))
    for k in range(8):
        np.add.at(acc_w, (np.repeat(np.arange(len(cv)), 4), Jo[nn[:, k]].ravel()), Wo[nn[:, k]].ravel() / (k + 1))
    top = np.argsort(-acc_w, 1)[:, :4]; tw = np.take_along_axis(acc_w, top, 1)
    tw = tw / np.maximum(tw.sum(1, keepdims=True), 1e-9)
    import arm_split   # the 8 nearest splats can mix a hanging hand with the hip: no vertex blends an arm with the body (rusty-dagger #11531)
    if arm_split.enabled():
        _, tw, st = arm_split.split_arms(top, tw, list(s['names']))
        print(f'arm_split: {st}')
    return g, s, cv, cn, ct, top, tw


def unwrap(cv, ct, size):
    import xatlas
    atlas = xatlas.Atlas(); atlas.add_mesh(cv.astype(np.float32), ct.astype(np.uint32))
    po = xatlas.PackOptions(); po.resolution = size; po.padding = 4; po.bilinear = True
    atlas.generate(pack_options=po)
    vmap, F, UV = atlas[0]
    return vmap, F, UV


def rasterize(UV, F, size):
    """For every texel inside a triangle: its triangle and barycentrics."""
    tri = np.full((size, size), -1, np.int64); bary = np.zeros((size, size, 3))
    P = UV * size - 0.5
    for t, (a, b, c) in enumerate(F):
        pa, pb, pc = P[a], P[b], P[c]
        x0, y0 = np.floor(np.minimum(np.minimum(pa, pb), pc)).astype(int)
        x1, y1 = np.ceil(np.maximum(np.maximum(pa, pb), pc)).astype(int)
        x0, y0 = max(x0, 0), max(y0, 0); x1, y1 = min(x1, size - 1), min(y1, size - 1)
        if x1 < x0 or y1 < y0:
            continue
        yy, xx = np.mgrid[y0:y1 + 1, x0:x1 + 1]
        q = np.stack([xx, yy], -1).astype(float)
        v0, v1, v2 = pb - pa, pc - pa, q - pa
        d00, d01, d11 = v0 @ v0, v0 @ v1, v1 @ v1
        d20, d21 = v2 @ v0, v2 @ v1
        den = d00 * d11 - d01 * d01
        if abs(den) < 1e-12:
            continue
        if abs(den) < 1e-6:   # a sliver in UV: its texels belong to its neighbours
            continue
        w1 = (d11 * d20 - d01 * d21) / den; w2 = (d00 * d21 - d01 * d20) / den; w0 = 1 - w1 - w2
        inside = (w0 >= -0.02) & (w1 >= -0.02) & (w2 >= -0.02)
        tri[yy[inside], xx[inside]] = t
        bary[yy[inside], xx[inside]] = np.stack([w0, w1, w2], -1)[inside]
    return tri, bary


def bake(s, pts, nrm, vs, px, key, cone=45.0, depth=0.025):
    col = np.zeros((len(pts), 3)); wsum = np.zeros(len(pts)); c0 = np.cos(np.radians(cone))
    for v in vs:
        f, r, u = v; w = nrm @ f; m = w > c0
        if not m.any():
            continue
        D, Cm, lo = front_colour(s['P'], s['S'], s['A'], s[key], v, px)
        ix = ((pts @ r - lo[0]) / px).astype(int); iy = ((pts @ u - lo[1]) / px).astype(int)
        ok = m & (ix >= 0) & (iy >= 0) & (ix < D.shape[1]) & (iy < D.shape[0])
        d = np.full(len(pts), -np.inf); d[ok] = D[iy[ok], ix[ok]]; gap = d - pts @ f
        ok &= (gap >= -0.01) & (gap <= depth)
        ww = (w ** 2)[ok]
        col[ok] += ww[:, None] * Cm[iy[ok], ix[ok]]; wsum[ok] += ww
    have = wsum > 0
    col[have] /= wsum[have, None]
    if (~have).any() and have.any():
        _, j = cKDTree(pts[have]).query(pts[~have]); col[~have] = col[have][j]
    return col, have


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('glb'); ap.add_argument('scaffold'); ap.add_argument('out')
    ap.add_argument('--voxel', type=float, default=0.006); ap.add_argument('--tris', type=int, default=16000, help='0 keeps every triangle (direct)')
    ap.add_argument('--beneath', type=float, default=0.004); ap.add_argument('--tex', type=int, default=1024)
    ap.add_argument('--px', type=float, default=0.004)
    ap.add_argument('--source', default='scaffold', choices=('scaffold', 'poisson', 'direct'))
    ap.add_argument('--dense', help='direct: a denser mesh in the GLB frame to use instead of the scaffold')
    ap.add_argument('--keep-uv', action='store_true', help='direct with --dense: keep that mesh\'s TEXCOORD_0 atlas (no xatlas)')
    ap.add_argument('--no-bake', action='store_true', help='skip the splat texture bake (project_paint.py textures it)')
    ap.add_argument('--wrap-clamp', type=float, default=0.03); ap.add_argument('--wrap-smooth', type=int, default=4)
    ap.add_argument('--wrap-rounds', type=int, default=3); ap.add_argument('--safety-rounds', type=int, default=3)
    ap.add_argument('--poisson-depth', type=int, default=9)
    a = ap.parse_args(); out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
    a.keep_uv = a.keep_uv and a.source == 'direct' and bool(a.dense)
    g, s, cv, cn, ct, top, tw = build(a)
    if a.keep_uv:
        _, F, UV = a.uv_mesh; vmap = a.uv_weld; F = F.astype(np.int64)
    else:
        vmap, F, UV = unwrap(cv, ct, a.tex)
    V = cv[vmap]; N = cn[vmap]; J = top[vmap]; W = tw[vmap]
    tri, bary = rasterize(UV, F, a.tex)
    hit = tri >= 0
    T = tri[hit]; B = bary[hit]
    pts = (B[:, :, None] * V[F[T]]).sum(1)
    nrm = (B[:, :, None] * N[F[T]]).sum(1); nrm /= np.linalg.norm(nrm, axis=1, keepdims=True)
    bvs = views(range(0, 360, 12), (-35, -15, 0, 15, 35, 60, 85))
    for key, name in (() if a.no_bake else (('alb', 'albedo'), ('rgb', 'colour'))):
        col, have = bake(s, pts, nrm, bvs, a.px * 0.75, key)
        img = np.zeros((a.tex, a.tex, 3)); img[hit] = np.nan_to_num(col)
        # bleed into the gutters so bilinear sampling at seams stays on colour
        filled = hit.copy()
        for _ in range(8):
            grown = ndimage.grey_dilation(np.where(filled[..., None], img, 0), size=(3, 3, 1))
            cnt = ndimage.uniform_filter(filled.astype(float), 3) * 9
            sm = np.stack([ndimage.uniform_filter(np.where(filled, img[..., c], 0), 3) * 9 for c in range(3)], -1)
            newly = ~filled & (cnt > 0)
            img[newly] = sm[newly] / cnt[newly, None]; filled |= newly
        rgba = np.concatenate([np.clip(img * 255, 0, 255), np.full((a.tex, a.tex, 1), 255)], -1).astype(np.uint8)
        Image.fromarray(rgba, 'RGBA').save(out / f'{name}.png')
        print(f'{name}: texels {hit.sum()}, seen {have.mean():.3f}')
    np.savez(out / 'base.npz', V=V.astype(np.float32), N=N.astype(np.float32), F=F.astype(np.uint32),
             UV=UV.astype(np.float32), J=J.astype(np.uint8), W=W.astype(np.float32))
    print(f'base mesh: {len(V)} vertices, {len(F)} triangles')


if __name__ == '__main__':
    main()
