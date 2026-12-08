#!/usr/bin/env python3
"""Measure a bound splat body's binding over a clip, without a GPU: drift against one bone, or local stretch. (2026-12-02)

    bind_check.py drift   BODY_DIR RIG.glb TRANSFORM.json CLIP.json OUT.png [--ref Spine2] [--box x0,x1,y0,y1] [--vmax 4]
    bind_check.py stretch BODY_DIR RIG.glb TRANSFORM.json CLIP.json OUT.png [--ymin Y] [--vmax 2]

Patch's second and third looks at creature-029/010 (2026-12-02: "still shifting at the chest", "arms still very warped") were
answered by measuring, not by eye; these are those measurements (the scratch shift.py and warp.py of that work).

BODY_DIR holds splat.npz and binding.npz (a work body, a 09-game/bound/sizes/NAME folder); RIG the scaffold it is bound to
(02-guide/scaffold/scaffold.glb); TRANSFORM the bake-to-scaffold map (work/cNNN/A/bound/score/transform.json); CLIP a retarget clip
(09-game/bound/clips/walking.json). Every Gaussian is skinned as retarget_clip.retarget poses the rig, frame by frame.

drift: each Gaussian in --box (scaffold frame, metres, front view: x her left, y up; by default the upper chest, from the --ref
joint up to the Neck joint) is taken back through --ref's skinning matrix,
and its worst distance from its rest place over the clip is coloured (cm). Something bound to the chest should not move against
Spine2: what does is led by a bone the chest does not follow (a clavicle, the Neck or Head, an arm). Prints counts over 1 and 2 cm,
and per lead bone those with over 20 above 1 cm. For reference, with the default box on its 16k-graft-tidy body,
creature-036 had 2,035 / 1,367 (over 1 / over 2 cm, of 2,170) on the old rig and 79 / 48 after the neck refit and chest pass.

stretch: for each Gaussian the mean distance to its 8 nearest rest neighbours, posed over rest, worst frame (over 1 stretched,
under 1 squashed). A seam (a buttock led by the thigh, a cuff by the wrong bone) shows as a line over 2x; prints counts over
1.5x and 2x per lead bone.

Both draw front, side (her left) and back at rest and save OUT.png.npy (Gaussian index, value) beside the picture.
"""
import argparse
import json
import sys
from pathlib import Path

import numpy as np

RD = Path(__file__).resolve().parent
sys.path.insert(0, str(RD))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'gsplat_suite' / 'scaffold'))
from retarget_clip import load_rig, retarget   # noqa: E402

XBOT_BIND = RD / 'local/art/generated/people/dagger-characters/batches/xbot-bind.json'


def load(a):
    rig = load_rig(a.rig); names = list(rig['names'])
    skin, _, _ = retarget(rig, json.loads(Path(a.clip).read_text()), json.loads(XBOT_BIND.read_text()))
    sp = np.load(Path(a.body) / 'splat.npz'); bd = np.load(Path(a.body) / 'binding.npz'); T = json.loads(Path(a.transform).read_text())
    s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    X = (sp['means'].astype(np.float64) - t) @ R / s
    op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1)))
    B = bd['bones'].astype(int); W = bd['weights'].astype(float); W /= np.maximum(W.sum(1, keepdims=True), 1e-12)
    return names, skin, X, op, B, W, rig


def pose(M, W, B, Xh):
    return np.einsum('nij,nj->ni', np.einsum('nk,nkij->nij', W, M[B]), Xh)[:, :3]


def draw(X, val, out, vmin, vmax, label):
    import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
    fig, ax = plt.subplots(1, 3, figsize=(20, 8), facecolor='k')
    for A, (h, d, sg, tt) in zip(ax, ((0, 2, 1, 'front'), (2, 0, 1, 'side (her left)'), (0, 2, -1, 'back'))):
        o = np.argsort(sg * X[:, d])
        sc = A.scatter(X[o, h] * (-1 if tt == 'back' else 1), X[o, 1], c=val[o], cmap='inferno', vmin=vmin, vmax=vmax, s=2)
        A.set_facecolor('k'); A.set_aspect('equal'); A.set_title(tt, color='w'); A.tick_params(colors='w')
    cb = fig.colorbar(sc, ax=ax, fraction=0.02); cb.ax.tick_params(colors='w'); cb.set_label(label, color='w')
    plt.savefig(out, dpi=55); print('wrote', out)


def by_bone(names, lead, val, cuts, floor):
    for j in np.unique(lead):
        k = lead == j
        if (val[k] > cuts[0]).sum() > floor:
            print(f'  {names[j]:14s} n {k.sum():6d}  ' + '  '.join(f'>{c:g} {int((val[k] > c).sum()):6d}' for c in cuts)
                  + f'  p90 {np.percentile(val[k], 90):.3g}')


def drift(a):
    names, skin, X, op, B, W, rig = load(a)
    J = {nm: np.asarray(rig['bind'][i], float) for i, nm in enumerate(names)}
    x0, x1, y0, y1 = ([float(v) for v in a.box.split(',')] if a.box else
                      (-0.25, 0.25, J[a.ref][1], J['Neck' if 'Neck' in J else 'neck'][1]))   # the upper chest
    print(f'box x {x0:.2f}..{x1:.2f}, y {y0:.2f}..{y1:.2f}')
    m = (op > 0.2) & (X[:, 0] > x0) & (X[:, 0] < x1) & (X[:, 1] > y0) & (X[:, 1] < y1)
    ri = names.index(a.ref); Xh = np.c_[X[m], np.ones(m.sum())]; dmax = np.zeros(m.sum())
    for M in skin:
        L = (np.linalg.inv(M[ri]) @ np.c_[pose(M, W[m], B[m], Xh), np.ones(m.sum())].T).T[:, :3]
        dmax = np.maximum(dmax, np.linalg.norm(L - X[m], axis=1))
    cm = dmax * 100
    print(a.ref, 'gaussians', int(m.sum()), 'over 1 cm', int((cm > 1).sum()), 'over 2 cm', int((cm > 2).sum()))
    by_bone(names, B[m][np.arange(m.sum()), W[m].argmax(1)], cm, (1, 2), 20)
    draw(X[m], cm, a.out, 0, a.vmax, f'drift against {a.ref}, cm')
    np.save(a.out + '.npy', np.c_[np.where(m)[0], cm])


def stretch(a):
    from scipy.spatial import cKDTree
    names, skin, X, op, B, W, _ = load(a)
    keep = (op > 0.25) & (X[:, 1] > a.ymin); X = X[keep]; B = B[keep]; W = W[keep]; n = len(X)
    d0, nb = cKDTree(X).query(X, 9); d0 = d0[:, 1:].mean(1); nb = nb[:, 1:]
    worst = np.ones(n); Xh = np.c_[X, np.ones(n)]
    for M in skin:
        P = pose(M, W, B, Xh)
        r = np.linalg.norm(P[nb] - P[:, None], axis=2).mean(1) / np.maximum(d0, 1e-5)
        worst = np.where(np.abs(np.log(r)) > np.abs(np.log(worst)), r, worst)
    print('gaussians', n, 'stretched >1.5x', int((worst > 1.5).sum()), '>2x', int((worst > 2).sum()))
    by_bone(names, B[np.arange(n), W.argmax(1)], worst, (1.5, 2), 15)
    draw(X, worst, a.out, 1, a.vmax, 'worst stretch over rest')
    np.save(a.out + '.npy', np.c_[np.where(keep)[0], worst])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    for name, fn in (('drift', drift), ('stretch', stretch)):
        p = sub.add_parser(name)
        for k in ('body', 'rig', 'transform', 'clip', 'out'):
            p.add_argument(k)
        p.set_defaults(fn=fn)
        if name == 'drift':
            p.add_argument('--ref', default='Spine2'); p.add_argument('--box', help='x0,x1,y0,y1 (default: the upper chest, from the --ref joint up to the Neck joint)')
            p.add_argument('--vmax', type=float, default=4)
        else:
            p.add_argument('--ymin', type=float, default=-9); p.add_argument('--vmax', type=float, default=2.0)
    a = ap.parse_args(); a.fn(a)


if __name__ == '__main__':
    main()
