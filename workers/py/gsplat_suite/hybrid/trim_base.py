#!/usr/bin/env python3
"""Trim a hybrid's base mesh into a backdrop the splats always cover (rusty-dagger splat polish, 2026-11-28).

    trim_base.py ID.glb BASE_DIR OUT_DIR [--drop-joints LeftHand,RightHand] [--inset 0.004] [--cover 0.5] [--views 72] [--split-legs] [--keep-weapon 0.14 [--weapon-hand RightHand]]
                 [--paintings DATA_DIR TRANSFORM.json]

Patch, 2026-11-28: the splats' hands far outshine the mesh's even at a distance, so take the best of both. The splats
lead at every distance and the base mesh only fills what they leave open (see-through holes, odd angles) and casts the
shadow. Where the mesh stood outside the splats it showed as dark shards round the fingers and cuffs.

1. Triangles touching a vertex skinned more than --drop-weight to a --drop-joints joint go: the splats alone draw the hands.
   Mostly the hand: a skirt the hand hangs against takes some of the hand's weight from the splats round it. With
   --keep-weapon R only those of the --weapon-hand within R metres of its joint go (the fist: an open hand reaches 25-29 cm
   on these orcs, so the other hand goes whole): a weapon rigid_weapon.py bound wholly to the hand stays
   as mesh, painted from the paintings, for write_hybrid.py --hide-weapon to draw in place of its splats (its few, small
   Gaussians read fuzzy: the orc sergeant's mace, the warlord's axe, the daedroth's mace, Patch 2026-12-03).
2. Every vertex moves --inset metres in along its normal.
3. Silhouette test: the splats' coverage (1 - transmittance, each Gaussian a 2-sigma disc with Gaussian falloff) is drawn
   from --views directions round the figure, and its outline kept (coverage --cover or more, enclosed holes filled: a
   see-through hole is where the mesh is wanted), widened by --margin pixels. The triangles of a vertex outside it in
   --outside-views views or more go. Pulling such vertices toward the splats instead folded 383-A's skirt in on itself,
   and fewer than about 8 views took a skirt's front panel where it flares past its splats (2026-11-28).

   --paintings DATA TRANSFORM, for a bake from painted views (painted/painted_views.py), tests the paintings' own outlines
   as well: each view's alpha, widened by --paint-margin pixels, and a vertex that stands outside it in --paint-views views
   or more goes with its triangles. The splats' outline fills every enclosed gap, so a clay lump the painter drew as thin
   strands (454's hair by her neck: ringlets over a lump of the mesh) passed step 3 whole and showed between them, painted
   with whatever lay behind (rusty-dagger #11811; 3 views and 6 pixels left shreds of it, 2 and 3 took it whole). The paintings were rendered from the scaffold at TRANSFORM's own
   placement, so their outline is exact where the splats' is soft.

4. --split-legs, for bare legs that touch at rest (creature-010's thighs, painted touching from crotch to knee): the remesh
   is one solid between them, skinned to both legs, and stretched into a web as she walked ("her legs are attached to each
   other", Patch 2026-12-03). A triangle whose corners lead with opposite legs goes, and each vertex led by a leg gives the
   other leg's weight to its own leg's joint of the same name. Not for a robe or skirt, whose backdrop must stay whole
   between the legs.

The mesh standing in front of where thin or soft splats block half the light (452-B's hood brim over her cheek) is left
to the hybrid's close bias: deleting it opened npc-470's back plate, where its splats are thin (2026-11-28).

Reads and writes base.npz (V, N, F, UV, J, W, ao) and copies the textures beside it. Run with the Open3D python.
"""
import argparse
import shutil
import os
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage

sys.path.insert(0, os.environ.get('SPLAT_SCAFFOLD_TOOLS', str(Path(__file__).resolve().parent.parent / 'scaffold')))
from core_extract import scaffold_joints, splats_of, views  # noqa: E402


def coverage(P, S, A, view, px, lo, hi):
    """Per pixel, 1 - the transmittance through every splat over it (orthographic along the view)."""
    f, r, u = view
    op = A > 0.02; p = P[op]; a = np.minimum(A[op], 0.99); sg = S[op].max(1)
    x, y = p @ r, p @ u
    W = int((hi[0] - lo[0]) / px) + 1; H = int((hi[1] - lo[1]) / px) + 1
    ix = ((x - lo[0]) / px).astype(int); iy = ((y - lo[1]) / px).astype(int)
    rc = np.clip(np.ceil(2 * sg / px).astype(int), 0, 6)
    L = np.zeros(H * W)
    for k in range(7):
        m = np.flatnonzero(rc == k)
        for dy in range(-k, k + 1):
            for dx in range(-k, k + 1):
                if dx * dx + dy * dy > k * k:
                    continue
                yy, xx = iy[m] + dy, ix[m] + dx; ok = (yy >= 0) & (xx >= 0) & (yy < H) & (xx < W)
                g = a[m][ok] * np.exp(-0.5 * (dx * dx + dy * dy) * px * px / np.maximum(sg[m][ok], 1e-4) ** 2)
                np.add.at(L, (yy * W + xx)[ok], -np.log1p(-np.minimum(g, 0.99)))
    return (1 - np.exp(-L)).reshape(H, W)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('glb'); ap.add_argument('base', type=Path); ap.add_argument('out', type=Path)
    ap.add_argument('--drop-joints', default='LeftHand,RightHand')
    ap.add_argument('--drop-weight', type=float, default=0.6)
    ap.add_argument('--inset', type=float, default=0.004)
    ap.add_argument('--cover', type=float, default=0.5)
    ap.add_argument('--views', type=int, default=72)
    ap.add_argument('--px', type=float, default=0.004)
    ap.add_argument('--margin', type=int, default=3, help='outline widening, in --px pixels')
    ap.add_argument('--outside-views', type=int, default=8)
    ap.add_argument('--split-legs', action='store_true', help='cut the mesh between legs that touch at rest (step 4)')
    ap.add_argument('--keep-weapon', type=float, default=0.0, help='drop the weapon hand only within this many metres of its joint (step 1)')
    ap.add_argument('--weapon-hand', default='RightHand')
    ap.add_argument('--paintings', nargs=2, metavar=('DATA', 'TRANSFORM'), help='painted views and the scaffold placement they were rendered at (step 3)')
    ap.add_argument('--paint-views', type=int, default=2); ap.add_argument('--paint-margin', type=int, default=3, help='in the paintings\' pixels')
    a = ap.parse_args()
    _, s = splats_of(a.glb)
    B = dict(np.load(a.base / 'base.npz'))
    V, N, F = B['V'].astype(np.float64), B['N'].astype(np.float64), B['F'].astype(np.int64)
    N /= np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-9)
    n0 = len(F)

    # 1. No hands: the splats draw them.
    drop = [s['names'].index(j) for j in a.drop_joints.split(',') if j and j in s['names']]
    hand = np.zeros(len(V), bool)
    joints = scaffold_joints(a.glb)
    for j in drop:
        on = np.where(B['J'] == j, B['W'], 0).sum(1) > a.drop_weight
        fist = a.keep_weapon > 0 and s['names'][j] == a.weapon_hand
        hand |= on & (np.linalg.norm(V - joints[j][1][:3, 3], axis=1) <= a.keep_weapon) if fist else on
    F = F[~hand[F].any(1)]
    n_hands = n0 - len(F)

    # 2. Inset.
    V = V - N * a.inset

    # 3. What lies clearly outside the splats' outline goes.
    el = [-35, -12, 10, 35, 65]; az = np.linspace(0, 360, max(a.views // len(el), 4), endpoint=False)
    outside = np.zeros(len(V), int)
    used = np.zeros(len(V), bool); used[F.ravel()] = True
    for v in views(az, el):
        f, r, u = v
        q = s['P'] @ np.stack([r, u], 1); lo = q.min(0) - 0.05; hi = q.max(0) + 0.05
        # The outer outline only (a see-through hole inside it is where the mesh is wanted), widened by the margin.
        C = ndimage.binary_fill_holes(ndimage.binary_closing(coverage(s['P'], s['S'], s['A'], v, a.px, lo, hi) >= a.cover, iterations=2))
        C = ndimage.binary_dilation(C, iterations=a.margin)
        ix = ((V @ r - lo[0]) / a.px).astype(int); iy = ((V @ u - lo[1]) / a.px).astype(int)
        ok = (ix >= 0) & (iy >= 0) & (ix < C.shape[1]) & (iy < C.shape[0])
        inside = np.zeros(len(V), bool); inside[ok] = C[iy[ok], ix[ok]]
        outside += ~inside
    gone = (outside >= a.outside_views) & used
    n_paint = 0
    if a.paintings:
        import json
        from PIL import Image
        data = Path(a.paintings[0]); T = json.load(open(a.paintings[1])); cams = np.load(data / 'cameras.npz')
        X = T['scale'] * V @ np.array(T['rotation']).T + np.array(T['translation'])
        roles = [v.get('role') for v in json.load(open(data / 'views.json'))['views']]
        beyond = np.zeros(len(V), int)
        for i, (vm, K) in enumerate(zip(cams['viewmats'].astype(np.float64), cams['Ks'].astype(np.float64))):
            if roles[i] != 'anchor':   # a held-back check view was never trained on, and may disagree with the rest
                continue
            A = ndimage.binary_dilation(np.asarray(Image.open(data / 'images' / f'{i:03d}.png').convert('RGBA'))[..., 3] > 24, iterations=a.paint_margin)
            c = X @ vm[:3, :3].T + vm[:3, 3]; z = np.maximum(c[:, 2], 1e-6)
            ix = np.round(K[0, 0] * c[:, 0] / z + K[0, 2]).astype(int); iy = np.round(K[1, 1] * c[:, 1] / z + K[1, 2]).astype(int)
            ok = (c[:, 2] > 0) & (ix >= 0) & (iy >= 0) & (ix < A.shape[1]) & (iy < A.shape[0])   # outside the frame: a close view that does not show it
            beyond[ok] += ~A[iy[ok], ix[ok]]
        painted_out = (beyond >= a.paint_views) & used & ~gone
        n_paint = int(painted_out.sum()); gone |= painted_out
    F = F[~gone[F].any(1)]

    # 4. Legs apart.
    split = ''
    if a.split_legs:
        J, W = B['J'].astype(np.int64), B['W'].astype(np.float64)
        side = np.array([1 if n.startswith('Left') and any(k in n for k in ('Leg', 'Foot', 'Toe'))
                         else -1 if n.startswith('Right') and any(k in n for k in ('Leg', 'Foot', 'Toe')) else 0
                         for n in s['names']])
        mirror = {i: s['names'].index(n.replace('Left', 'Right') if side[i] == 1 else n.replace('Right', 'Left'))
                  for i, n in enumerate(s['names']) if side[i] and (n.replace('Left', 'Right') if side[i] == 1 else n.replace('Right', 'Left')) in s['names']}
        lead = side[J[np.arange(len(J)), W.argmax(1)]]
        corners = lead[F]
        apart = (corners == 1).any(1) & (corners == -1).any(1)
        F = F[~apart]
        moved = 0
        for k in range(J.shape[1]):
            other = (side[J[:, k]] == -lead) & (lead != 0) & (W[:, k] > 0)
            for v in np.flatnonzero(other):
                to = mirror.get(int(J[v, k]))
                if to is None:
                    continue
                at = np.flatnonzero(J[v] == to)
                if len(at):
                    W[v, at[0]] += W[v, k]; W[v, k] = 0
                else:
                    J[v, k] = to
                moved += 1
        B['J'] = J.astype(B['J'].dtype); B['W'] = W.astype(B['W'].dtype)
        split = f', legs apart: {int(apart.sum())} triangles between them, {moved} weights to the leading leg'

    a.out.mkdir(parents=True, exist_ok=True)
    B['V'] = V.astype(np.float32); B['F'] = F.astype(B['F'].dtype)
    np.savez(a.out / 'base.npz', **B)
    for t in a.base.glob('*.png'):
        if t.parent.resolve() != a.out.resolve():
            shutil.copy(t, a.out / t.name)
    print(f"triangles {n0} -> {len(F)}: hands {n_hands}, {int(gone.sum()) - n_paint} vertices outside the outline in {a.outside_views}+ views"
          + (f', {n_paint} outside the paintings in {a.paint_views}+ views' if a.paintings else '') + split)


if __name__ == '__main__':
    main()
