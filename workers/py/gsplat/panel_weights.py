#!/usr/bin/env python3
"""Rebind a cloth panel hanging in front between the legs (a tabard, a loincloth's front flap) so it hangs from the hips and
stretches between the legs instead of tearing down the middle. An edit of binding.npz: no new bake. Experiment (2026-11-29).

    panel_weights.py BODY_DIR OUT_DIR --rig SCAFFOLD.glb --transform transform.json [--top Y] [--hem Y] [--width 1.0]
                     [--front 0.0] [--clear 0.0] [--hips-top 1.0] [--hips-hem 0.3] [--plot SEL.png]

Patch (2026-11-28, creature exports): "028 broken bits on legs"; 024 "a lot of broken pieces in motion"; 029 breaks even at idle.
All three have a front panel between the legs. A mesher's rig gives each half of it to the leg behind it, so it splits down the
middle in a stride, and the half on the back leg trails behind the front leg. skirt_weights.py --cloak only takes cloth behind the
hips; this is the same treatment as its plain (no skirt bones) mode, for the front: every Gaussian a leg or the hips lead that lies

  - between --hem and --top (scaffold frame, y up, metres; --top defaults to the hip joints, --hem to 10 cm above the ankles),
  - in front of the two leg axes (their mean depth at its height, plus --front),
  - between those axes across (within --width of half the gap: 1.0 = axis to axis),
  - and more than --clear outside the thigh and shin capsules (8.5 and 6.5 cm), so the inner thighs stay on their legs,

keeps its own split between thigh and shin, takes a share of each leg running smoothly from the right axis to the left, and moves a
share of its leg weight onto Hips: --hips-top at the top, --hips-hem at the hem. BODY_DIR's other files are copied unchanged; OUT_DIR
is written fresh (never in place: the body may be hard-linked into a character folder). --plot draws the selection, front and side.
"""
import argparse
import json
import shutil
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import load_rig   # noqa: E402

RAD = {'UpLeg': 0.085, 'Leg': 0.065}


def smooth(x):
    x = np.clip(x, 0, 1); return x * x * (3 - 2 * x)


def select(rig, P, W, a):
    """The panel mask and the leg axes' x at each Gaussian's height (scaffold frame)."""
    names = list(rig['names']); J = {nm: np.asarray(rig['bind'][i], float) for i, nm in enumerate(names)}
    idx = {k: names.index(k) for k in ('Hips', 'LeftUpLeg', 'RightUpLeg', 'LeftLeg', 'RightLeg', 'LeftFoot', 'RightFoot')}
    top = a.top if a.top is not None else float((J['LeftUpLeg'][1] + J['RightUpLeg'][1]) / 2)
    hem = a.hem if a.hem is not None else float(max(J['LeftFoot'][1], J['RightFoot'][1]) + 0.10)
    y = P[:, 1]

    def axis(side, c):   # the leg's axis (hip joint, knee, ankle) at height y, coordinate c
        h, k, f = J[side + 'UpLeg'], J[side + 'Leg'], J[side + 'Foot']
        up = h[c] + (k[c] - h[c]) * np.clip((h[1] - y) / (h[1] - k[1]), 0, 1)
        lo = k[c] + (f[c] - k[c]) * np.clip((k[1] - y) / (k[1] - f[1]), 0, 1)
        return np.where(y > k[1], up, lo)
    xl, xr = axis('Left', 0), axis('Right', 0); zl, zr = axis('Left', 2), axis('Right', 2)
    mid, half = (xl + xr) / 2, np.maximum(np.abs(xl - xr) / 2, 1e-6)
    dcap = np.full(len(P), np.inf)
    for side in ('Left', 'Right'):
        for j0, j1, r in ((side + 'UpLeg', side + 'Leg', RAD['UpLeg']), (side + 'Leg', side + 'Foot', RAD['Leg'])):
            k0, d = J[j0], J[j1] - J[j0]; t = np.clip(((P - k0) @ d) / (d @ d), 0, 1)
            dcap = np.minimum(dcap, np.linalg.norm(P - (k0 + t[:, None] * d), axis=1) - r)
    legs = [idx[k] for k in ('LeftUpLeg', 'RightUpLeg', 'LeftLeg', 'RightLeg')]
    led = np.isin(W.argmax(1), legs + [idx['Hips']]) & (W[:, legs].sum(1) > 0.05)
    sel = (led & (y < top) & (y > hem) & (P[:, 2] > (zl + zr) / 2 + a.front)
           & (np.abs(P[:, 0] - mid) < half * a.width) & (dcap > a.clear))
    return dict(sel=sel, mid=mid, half=half, idx=idx, legs=legs, top=top, hem=hem)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('body'); ap.add_argument('out')
    ap.add_argument('--rig', required=True); ap.add_argument('--transform', required=True)
    ap.add_argument('--top', type=float); ap.add_argument('--hem', type=float)
    ap.add_argument('--width', type=float, default=1.0); ap.add_argument('--front', type=float, default=0.0)
    ap.add_argument('--clear', type=float, default=0.0)
    ap.add_argument('--hips-top', type=float, default=1.0); ap.add_argument('--hips-hem', type=float, default=0.3)
    ap.add_argument('--plot'); ap.add_argument('--mask', help='save the selection as a .npy bool mask (for a preview)')
    a = ap.parse_args()
    B, O = Path(a.body), Path(a.out)
    rig = load_rig(a.rig); nb = len(rig['names'])
    T = json.loads(Path(a.transform).read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    sp = np.load(B / 'splat.npz'); bd = dict(np.load(B / 'binding.npz'))
    P = (sp['means'].astype(np.float64) - t) @ R / s; n = len(P)
    bones, wts = bd['bones'].astype(np.int64), bd['weights'].astype(np.float64)
    W = np.zeros((n, max(nb, int(bones.max()) + 1))); np.add.at(W, (np.repeat(np.arange(n), bones.shape[1]), bones.ravel()), wts.ravel())
    G = select(rig, P, W, a); sel, idx, legs = G['sel'], G['idx'], G['legs']
    wl = smooth(0.5 + 0.5 * (P[:, 0] - G['mid']) / G['half'])   # share of the left leg: 0 on the right axis, 1 on the left
    thigh = W[:, idx['LeftUpLeg']] + W[:, idx['RightUpLeg']]; shin = W[:, idx['LeftLeg']] + W[:, idx['RightLeg']]
    W2 = W.copy()
    W2[sel, idx['LeftUpLeg']] = (thigh * wl)[sel]; W2[sel, idx['RightUpLeg']] = (thigh * (1 - wl))[sel]
    W2[sel, idx['LeftLeg']] = (shin * wl)[sel]; W2[sel, idx['RightLeg']] = (shin * (1 - wl))[sel]
    u = smooth((G['top'] - P[:, 1]) / max(G['top'] - G['hem'], 1e-6))   # 0 at the top, 1 at the hem
    f = (a.hips_top + (a.hips_hem - a.hips_top) * u) * sel
    lw = W2[:, legs].sum(1); W2[:, legs] *= (1 - f)[:, None]; W2[:, idx['Hips']] += f * lw
    k = bones.shape[1]; order = np.argsort(-W2, 1)[:, :k]; tw = np.take_along_axis(W2, order, 1); tw /= np.maximum(tw.sum(1, keepdims=True), 1e-12)
    nb_, nw_ = bones.copy(), wts.copy(); nb_[sel] = order[sel]; nw_[sel] = tw[sel]
    if a.plot:
        import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
        op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1))); m = (op > 0.2) & (P[:, 1] < G['top'] + 0.15)
        fig, ax = plt.subplots(1, 2, figsize=(12, 7), facecolor='k')
        for A, i, nm in ((ax[0], 0, 'front x-y'), (ax[1], 2, 'side z-y')):
            o = np.argsort(P[m, 2] if i == 0 else -P[m, 0])
            c = np.clip(sp['rgb'][m], 0, 1).copy(); c[sel[m]] = [0.2, 1, 0.2]
            A.scatter(P[m, i][o], P[m, 1][o], c=c[o], s=2)
            A.set_facecolor('k'); A.set_aspect('equal'); A.tick_params(colors='w'); A.set_title(f'{B.name} {nm}: green = panel', color='w')
        plt.tight_layout(); plt.savefig(a.plot, dpi=55)
    if a.mask:
        np.save(a.mask, sel)
    if O.exists():
        shutil.rmtree(O)
    O.mkdir(parents=True)
    for p in B.iterdir():
        if p.name != 'binding.npz' and p.is_file():
            shutil.copy(p, O / p.name)
    np.savez(O / 'binding.npz', **{**bd, 'bones': nb_.astype(bd['bones'].dtype), 'weights': nw_.astype(bd['weights'].dtype)})
    rep = {'gaussians': int(sel.sum()), 'top': round(G['top'], 3), 'hem': round(G['hem'], 3), 'width': a.width, 'front': a.front,
           'clear': a.clear, 'hips_top': a.hips_top, 'hips_hem': a.hips_hem}
    (O / 'panel_weights.json').write_text(json.dumps(rep, indent=1) + '\n')
    print('panel_weights:', json.dumps(rep))


if __name__ == '__main__':
    main()
