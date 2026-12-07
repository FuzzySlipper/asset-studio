#!/usr/bin/env python3
"""Blend the pelvis smoothly from the hips into each thigh, the buttocks mostly on the hips: an edit of binding.npz, no new bake.
Experiment (2026-12-02).

    hip_blend.py BODY_DIR OUT_DIR --rig SCAFFOLD.glb --transform transform.json [--down 0.14] [--back 0.05] [--min-share 0.6] [--plot SEL.png]

Patch (2026-12-02, creature-010): "there's weird shifting around her butt too, maybe bones back there would stabilize it too?".
The fitted rig's bone-heat weights switch from Hips to the thigh in a narrow band: each buttock was led wholly by its UpLeg, so it
swung with the leg (11 cm against the hips over the walk) and a seam opened along the hip crease, front and back, and round the
cheek (the stretch map, 2x and more). Bones rigid on the hips would hold the cheek still and tear it from the thigh at the fold; a
game rig's glute helper turns about half as far as the thigh, which is what a blend of Hips and UpLeg does. So, per side, for every
Gaussian whose Hips-and-that-UpLeg share is over --min-share and that lies on that side of the midline, that share is split again by
its distance u down the thigh's axis from the hip joint (scaffold frame, metres): all Hips above u0, all thigh below u1, smooth
between, with u0 = -0.03 and u1 = --down in front, both moved --back further down behind the axis (the buttock), fading in over the
5 cm behind it. Other bones' shares stay. OUT_DIR gets the new binding.npz, everything else copied, and hip_blend.json.
"""
import argparse
import json
import shutil
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import load_rig   # noqa: E402


def smooth(x, a, b):
    t = np.clip((x - a) / np.maximum(b - a, 1e-6), 0, 1); return t * t * (3 - 2 * t)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('body'); ap.add_argument('out'); ap.add_argument('--rig', required=True); ap.add_argument('--transform', required=True)
    ap.add_argument('--down', type=float, default=0.14); ap.add_argument('--back', type=float, default=0.05)
    ap.add_argument('--min-share', type=float, default=0.6); ap.add_argument('--plot')
    a = ap.parse_args(); B, O = Path(a.body), Path(a.out)
    rig = load_rig(a.rig); names = list(rig['names']); J = {n: np.asarray(rig['bind'][i], float) for i, n in enumerate(names)}
    T = json.loads(Path(a.transform).read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    sp = np.load(B / 'splat.npz'); bd = dict(np.load(B / 'binding.npz')); P = (sp['means'].astype(np.float64) - t) @ R / s; n = len(P)
    nb = max(len(names), int(bd['bones'].max()) + 1)
    W = np.zeros((n, nb)); np.add.at(W, (np.repeat(np.arange(n), bd['bones'].shape[1]), bd['bones'].ravel()), bd['weights'].ravel().astype(float))
    W /= np.maximum(W.sum(1, keepdims=True), 1e-9); W0 = W.copy(); hips = names.index('Hips'); rep = {'body': str(B), 'gaussians': n}
    for side, sx in (('Left', 1), ('Right', -1)):
        ul = names.index(side + 'UpLeg'); h, k = J[side + 'UpLeg'], J[side + 'Leg']; d = (k - h) / np.linalg.norm(k - h)
        u = (P - h) @ d; off = (P - h) - u[:, None] * d
        behind = smooth(-off[:, 2], 0.0, 0.05)
        u0 = -0.03 + a.back * behind; u1 = a.down + a.back * behind
        tot = W[:, hips] + W[:, ul]
        sel = (tot > a.min_share) & (P[:, 0] * sx > -0.005) & (u > -0.2) & (u < u1 + 0.03)
        leg = smooth(u, u0, u1)
        W[sel, ul] = tot[sel] * leg[sel]; W[sel, hips] = tot[sel] * (1 - leg[sel])
        rep[side] = {'rebound': int(sel.sum()), 'buttock': int((sel & (behind > 0.5)).sum()),
                     'hips_share_before': round(float(W0[sel, hips].mean()), 3) if sel.any() else None,
                     'hips_share_after': round(float(W[sel, hips].mean()), 3) if sel.any() else None}
    kk = bd['bones'].shape[1]; top = np.argsort(-W, axis=1)[:, :kk]; wt = np.take_along_axis(W, top, 1); wt /= np.maximum(wt.sum(1, keepdims=True), 1e-9)
    if a.plot:
        import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
        op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1))); m = (op > 0.25) & (P[:, 1] > J['Hips'][1] - 0.35) & (P[:, 1] < J['Hips'][1] + 0.15)
        fig, ax = plt.subplots(1, 4, figsize=(20, 6), facecolor='k')
        for c, (WW, tag) in enumerate(((W0, 'before'), (W, 'after'))):
            for j, (hh, dd, tt) in enumerate(((0, 2, 'back'), (2, 0, 'side'))):
                A = ax[2 * c + j]; o = np.argsort((-P[m, 2]) if tt == 'back' else P[m, 0])
                A.scatter(P[m, hh][o] * (-1 if tt == 'back' else 1), P[m, 1][o], c=WW[m, hips][o], cmap='viridis', vmin=0, vmax=1, s=3)
                A.set_facecolor('k'); A.set_aspect('equal'); A.set_title(f'{tag} {tt}: Hips share', color='w'); A.tick_params(colors='w')
        plt.tight_layout(); plt.savefig(a.plot, dpi=55)
    if O.exists():
        shutil.rmtree(O)
    O.mkdir(parents=True)
    for p in B.iterdir():
        if p.is_file() and p.name != 'binding.npz':
            shutil.copy(p, O / p.name)
    bd['bones'] = top.astype(bd['bones'].dtype); bd['weights'] = wt.astype(bd['weights'].dtype); np.savez(O / 'binding.npz', **bd)
    (O / 'hip_blend.json').write_text(json.dumps(rep, indent=1) + '\n'); print('hip_blend:', json.dumps(rep))


if __name__ == '__main__':
    main()
