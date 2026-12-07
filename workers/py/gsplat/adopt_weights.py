#!/usr/bin/env python3
"""Rebind stray Gaussians to what lies around them: those that BONES lead inside a box take the averaged binding of their nearest
neighbours that BONES do not lead. An edit of binding.npz: no new bake. Experiment (2026-11-29).

    adopt_weights.py BODY_DIR OUT_DIR --rig SCAFFOLD.glb --transform transform.json --bones LeftForeArm,LeftHand
                     [--x-range A,B] [--y-range A,B] [--z-range A,B] [--share 0.3] [--k 8] [--to Bone,Bone] [--colour R,G,B --colour-dist D]
                     [--plot SEL.png]

Patch (2026-11-29): creature-031's left thigh guard "attached to hand": on the full bake the guard's outer edge, a hand's width from
the hanging left hand, was bound to the forearm and hand and swung with them. Box (scaffold frame: y up, metres, the right side at
-x) round the misbound piece, BONES the ones it should not follow; every Gaussian with more than --share of its weight on BONES in
the box (BONES: names or patterns such as 'Skirt*') adopts the mean weights of its --k nearest Gaussians whose share on BONES is under --share (with --to, only Gaussians that
those bones lead count as neighbours). --shin-dist LO,HI keeps only Gaussians at that horizontal distance from the nearer shin axis and --behind-shin only those behind
it: 028's cloak took the back of a boot (8.5-11 cm from the shin) and its legs kept cloak bits hanging 15-18 cm behind the calves, so
in the walk "legs attached to cloak" (Patch 2026-11-29). --colour/--colour-dist keep only Gaussians within that distance of an RGB colour (0-1).
--move-to BONE [--fraction F] instead moves F of each selected Gaussian's weight on BONES onto BONE (no neighbours): 031's pauldrons,
on the shoulder bones, moved 4-9 cm against the breastplate in the walk (the clip turns the clavicles with the arm swing; Patch
2026-11-29 "shoulders attached to arms so they shift during walk"), and --move-to Spine2 --fraction 0.75 makes them ride the chest.
BODY_DIR's other files are copied unchanged; OUT_DIR is written fresh. --plot draws the selection, front and side.
"""
import argparse
import fnmatch
import json
import shutil
import sys
from pathlib import Path

import numpy as np
from scipy.spatial import cKDTree

sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import load_rig   # noqa: E402

rng = lambda s: tuple(float(v) for v in s.split(','))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('body'); ap.add_argument('out')
    ap.add_argument('--rig', required=True); ap.add_argument('--transform', required=True); ap.add_argument('--bones', required=True)
    ap.add_argument('--x-range', type=rng, default=(-9, 9)); ap.add_argument('--y-range', type=rng, default=(-9, 9)); ap.add_argument('--z-range', type=rng, default=(-9, 9))
    ap.add_argument('--share', type=float, default=0.3); ap.add_argument('--k', type=int, default=8); ap.add_argument('--to')
    ap.add_argument('--colour', type=rng); ap.add_argument('--colour-dist', type=float, default=0.25)
    ap.add_argument('--shin-dist', type=rng, help='LO,HI: only Gaussians this far (m) from the nearer shin axis (knee to ankle, carried on to the floor)')
    ap.add_argument('--behind-shin', action='store_true', help='only Gaussians behind that shin axis (lower z than the axis at their height)')
    ap.add_argument('--move-to'); ap.add_argument('--fraction', type=float, default=0.75)
    ap.add_argument('--plot')
    a = ap.parse_args()
    B, O = Path(a.body), Path(a.out)
    rig = load_rig(a.rig); names = list(rig['names']); J = {nm: np.asarray(rig['bind'][i], float) for i, nm in enumerate(names)}
    T = json.loads(Path(a.transform).read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    sp = np.load(B / 'splat.npz'); bd = dict(np.load(B / 'binding.npz'))
    P = (sp['means'].astype(np.float64) - t) @ R / s; n = len(P)
    bones, wts = bd['bones'].astype(np.int64), bd['weights'].astype(np.float64); k4 = bones.shape[1]
    W = np.zeros((n, max(len(names), int(bones.max()) + 1))); np.add.at(W, (np.repeat(np.arange(n), k4), bones.ravel()), wts.ravel())
    pick = lambda spec: [i for i, nm in enumerate(names) if any(fnmatch.fnmatchcase(nm, p) for p in spec.split(','))]   # names or patterns (Skirt*)
    bl = pick(a.bones); share = W[:, bl].sum(1)
    box = np.ones(n, bool)
    for i, (lo, hi) in enumerate((a.x_range, a.y_range, a.z_range)):
        box &= (P[:, i] > lo) & (P[:, i] < hi)
    sel = box & (share > a.share)
    if a.shin_dist or a.behind_shin:
        best, bz = np.full(n, np.inf), np.zeros(n)
        for side in ('Left', 'Right'):
            k0, f = J[side + 'Leg'], J[side + 'Foot']; d = f - k0; tt = np.clip(((P - k0) @ d) / (d @ d), 0, None)   # past the ankle: on to the floor
            q = k0 + tt[:, None] * d; dist = np.linalg.norm((P - q)[:, [0, 2]], axis=1); m = dist < best; best[m] = dist[m]; bz[m] = q[m, 2]
        if a.shin_dist:
            sel &= (best > a.shin_dist[0]) & (best < a.shin_dist[1])
        if a.behind_shin:
            sel &= P[:, 2] < bz
    if a.colour:
        sel &= np.linalg.norm(np.clip(sp['rgb'].astype(float), 0, 1) - np.array(a.colour), axis=1) < a.colour_dist
    W2 = W.copy()
    if a.move_to:
        mv = W[sel][:, bl] * a.fraction; W2[np.ix_(sel, bl)] -= mv; W2[sel, names.index(a.move_to)] += mv.sum(1)
    else:
        src = share < a.share
        if a.to:
            src &= W[:, pick(a.to)].sum(1) > 0.5
        idx = np.where(src)[0]
        if sel.any() and len(idx):
            _, nb = cKDTree(P[idx]).query(P[sel], k=min(a.k, len(idx))); nb = idx[nb.reshape(int(sel.sum()), -1)]
            W2[sel] = W[nb].mean(1)
        else:
            sel[:] = False
    order = np.argsort(-W2, 1)[:, :k4]; tw = np.take_along_axis(W2, order, 1); tw /= np.maximum(tw.sum(1, keepdims=True), 1e-12)
    nb_, nw_ = bones.copy(), wts.copy(); nb_[sel] = order[sel]; nw_[sel] = tw[sel]
    if a.plot:
        import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
        op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1)))
        pad = 0.25; m = op > 0.2
        if sel.any():
            lo, hi = P[sel].min(0) - pad, P[sel].max(0) + pad; m &= ((P > lo) & (P < hi)).all(1)
        fig, ax = plt.subplots(1, 2, figsize=(12, 7), facecolor='k')
        for A, i, nm in ((ax[0], 0, 'front x-y'), (ax[1], 2, 'side z-y')):
            o = np.argsort(P[m, 2] if i == 0 else -P[m, 0]); c = np.clip(sp['rgb'][m], 0, 1).copy(); c[sel[m]] = [0.2, 1, 0.2]
            A.scatter(P[m, i][o], P[m, 1][o], c=c[o], s=2); A.set_facecolor('k'); A.set_aspect('equal'); A.tick_params(colors='w')
            A.set_title(f'{B.name} {nm}: green = adopts', color='w')
        plt.tight_layout(); plt.savefig(a.plot, dpi=55)
    if O.exists():
        shutil.rmtree(O)
    O.mkdir(parents=True)
    for p in B.iterdir():
        if p.name != 'binding.npz' and p.is_file():
            shutil.copy(p, O / p.name)
    np.savez(O / 'binding.npz', **{**bd, 'bones': nb_.astype(bd['bones'].dtype), 'weights': nw_.astype(bd['weights'].dtype)})
    top = {names[j]: round(float(W2[sel, j].mean()), 3) for j in np.argsort(-W2[sel].mean(0))[:4]} if sel.any() else {}
    rep = {'gaussians': int(sel.sum()), 'bones': a.bones, 'x_range': a.x_range, 'y_range': a.y_range, 'z_range': a.z_range,
           'share': a.share, 'shin_dist': a.shin_dist, 'behind_shin': a.behind_shin, 'k': a.k, 'to': a.to, 'move_to': a.move_to, 'fraction': a.fraction if a.move_to else None, 'colour': a.colour, 'now_on': top}
    (O / 'adopt_weights.json').write_text(json.dumps(rep, indent=1) + '\n')
    print('adopt_weights:', json.dumps(rep))


if __name__ == '__main__':
    main()
