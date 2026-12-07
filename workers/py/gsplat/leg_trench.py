#!/usr/bin/env python3
"""Recolour the dark crease on the inside of each leg to the leg's own skin: an edit of splat.npz colours only. Experiment (2026-12-02).

    leg_trench.py BODY_DIR OUT_DIR --rig SCAFFOLD.glb --transform transform.json [--dark 0.6] [--inner 0.35] [--amount 0.85] [--plot SEL.png]

Patch (2026-12-02, creature-010): "these deep trenches on the inside of both her legs could they be smoothed out so at least less
visible?". Where the thighs and knees touch at rest no camera saw the inside of the legs: the bake filled the contact with a column of
dark crease Gaussians, which open into a dark groove down each inner leg in the walk (leg_gap.py already dropped the see-through
ones standing in the gap). For each leg (Gaussians over half led by its UpLeg..Foot bones, between 12% and 98% of the way down from
hip to ankle) a Gaussian is in the trench when it lies on the inner side of the leg's axis by more than --inner of the leg's
radius there, and is darker than --dark times the leg's median skin brightness in its 4 cm slice (opaque Gaussians of that leg). It
takes --amount of the way to the median colour of the leg's bright-enough Gaussians in that slice. Greenish Gaussians (vines,
cloth: green over red) are left. OUT_DIR gets the new splat.npz, everything else copied, and leg_trench.json.
"""
import argparse
import json
import shutil
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import load_rig   # noqa: E402


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('body'); ap.add_argument('out'); ap.add_argument('--rig', required=True); ap.add_argument('--transform', required=True)
    ap.add_argument('--dark', type=float, default=0.6); ap.add_argument('--inner', type=float, default=0.35); ap.add_argument('--amount', type=float, default=0.85)
    ap.add_argument('--plot')
    a = ap.parse_args(); B, O = Path(a.body), Path(a.out)
    rig = load_rig(a.rig); names = list(rig['names']); J = {n: np.asarray(rig['bind'][i], float) for i, n in enumerate(names)}
    T = json.loads(Path(a.transform).read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    sp = dict(np.load(B / 'splat.npz')); bd = np.load(B / 'binding.npz'); P = (sp['means'].astype(np.float64) - t) @ R / s; n = len(P)
    W = np.zeros((n, max(len(names), int(bd['bones'].max()) + 1)))
    np.add.at(W, (np.repeat(np.arange(n), bd['bones'].shape[1]), bd['bones'].ravel()), bd['weights'].ravel().astype(float)); W /= np.maximum(W.sum(1, keepdims=True), 1e-9)
    op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1))); rgb = sp['rgb'].astype(np.float64); c = np.clip(rgb, 0, 1)
    lum = c @ [0.299, 0.587, 0.114]; green = c[:, 1] > c[:, 0]
    new = rgb.copy(); hit = np.zeros(n, bool); rep = {'body': str(B), 'gaussians': n}
    for side, sx in (('Left', 1), ('Right', -1)):
        bl = [i for i, nm in enumerate(names) if nm.startswith(side) and any(k in nm for k in ('UpLeg', 'Leg', 'Foot', 'Toe'))]
        on = W[:, bl].sum(1) > 0.5
        h, f = J[side + 'UpLeg'], J[side + 'Foot']; d = f - h; u = np.clip(((P - h) @ d) / (d @ d), 0, 1); q = h + u[:, None] * d
        off = P - q; dist = np.linalg.norm(off[:, [0, 2]], axis=1); inward = -off[:, 0] * sx   # towards the midline
        sel = on & (u > 0.12) & (u < 0.98); cnt = 0
        for y0 in np.arange(P[sel, 1].min(), P[sel, 1].max(), 0.04):
            m = sel & (P[:, 1] >= y0) & (P[:, 1] < y0 + 0.04)
            if m.sum() < 30:
                continue
            o = m & (op > 0.5) & ~green
            if o.sum() < 15:
                continue
            rad = np.percentile(dist[m], 75); med = np.median(lum[o]); skin = o & (lum > 0.8 * med)
            if skin.sum() < 8:
                continue
            ref = np.median(rgb[skin], 0)
            tr = m & (inward > a.inner * rad) & (lum < a.dark * med) & ~green
            new[tr] = rgb[tr] + a.amount * (ref - rgb[tr]); hit |= tr; cnt += int(tr.sum())
        rep[side] = cnt
    rep['recoloured'] = int(hit.sum())
    if a.plot:
        import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
        m = (op > 0.2) & (P[:, 1] < J['Hips'][1] + 0.05); fig, ax = plt.subplots(1, 3, figsize=(18, 9), facecolor='k')
        for A, (col, tt) in zip(ax, ((c, 'before'), (np.clip(new, 0, 1), 'after'), (None, 'recoloured'))):
            cc = col[m] if col is not None else np.where(hit[m, None], [1, 0.1, 1], c[m] * 0.4)
            o = np.argsort(-np.abs(P[m, 0]))   # the inner surfaces drawn last
            A.scatter(P[m, 0][o], P[m, 1][o], c=cc[o], s=3); A.set_facecolor('k'); A.set_aspect('equal'); A.set_title(tt + ' (front, inner last)', color='w'); A.tick_params(colors='w')
        plt.tight_layout(); plt.savefig(a.plot, dpi=55)
    if O.exists():
        shutil.rmtree(O)
    O.mkdir(parents=True)
    for p in B.iterdir():
        if p.is_file() and p.name != 'splat.npz':
            shutil.copy(p, O / p.name)
    sp['rgb'] = new.astype(sp['rgb'].dtype); np.savez(O / 'splat.npz', **sp)
    (O / 'leg_trench.json').write_text(json.dumps(rep, indent=1) + '\n'); print('leg_trench:', json.dumps(rep))


if __name__ == '__main__':
    main()
