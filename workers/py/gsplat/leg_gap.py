#!/usr/bin/env python3
"""Drop the Gaussians that fill the gap between a bound character's legs (an edit of the body: no new bake). Experiment (2026-12-01).

    leg_gap.py BODY_DIR OUT_DIR --rig SCAFFOLD.glb --transform transform.json [--margin 0.012] [--max-hips W] [--plot SEL.png] [--dry-run]

Patch (2026-12-01, creature-010): "those leg issues come from left leg remnants getting attached to right leg". The binding was clean
(no Gaussian on the left of the midline led by a right-leg bone, fewer split between the legs than 007 or npc-468); the remnants are
mostly see-through Gaussians standing in the narrow gap between the legs at rest. In the orbit views they helped draw the other leg seen
through that gap; they bind to the nearer leg, and when the stride opens the gap they ride it as a ghost of the other leg (the smear
behind 010's calf). Thighs and calves that touch in the painting leave the most.

A leg Gaussian (over half its weight on one leg's UpLeg..Toe bones) is in the gap when, measured from that leg's hip-to-ankle axis in
the scaffold frame (y up, metres; transform.json maps the bake there): it lies on the inner side (towards the midline, inside the
axis), between 15% and 98% of the way down, and further from the axis than --margin beyond the leg's own radius at that height (the
70th percentile distance of its opaque Gaussians in 5 cm slices). OUT_DIR gets splat.npz and binding.npz without them (every other
file copied) and leg_gap.json with the counts; --max-hips W spares Gaussians with more than W of their weight on Hips (cloth that
panel_weights.py hung from the hips between the legs, 029's front flap and sheer panel, 2026-12-02); --plot draws them in magenta, front and side; --dry-run writes only the report.
"""
import argparse
import json
import shutil
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import load_rig   # noqa: E402


def gap_mask(P, W, op, names, J, margin, max_hips=None):
    gap = np.zeros(len(P), bool); info = {}
    hung = W[:, names.index('Hips')] > max_hips if max_hips is not None else np.zeros(len(P), bool)
    for side, sx in (('Left', 1), ('Right', -1)):
        bl = [i for i, nm in enumerate(names) if nm.startswith(side) and any(k in nm for k in ('UpLeg', 'Leg', 'Foot', 'Toe'))]
        on = W[:, bl].sum(1) > 0.5
        a, b = J[side + 'UpLeg'], J[side + 'Foot']; d = b - a; u = np.clip(((P - a) @ d) / (d @ d), 0, 1); q = a + u[:, None] * d
        off = P - q; dist = np.linalg.norm(off[:, [0, 2]], axis=1); inner = off[:, 0] * sx < 0
        sel = on & (u > 0.15) & (u < 0.98); rad = np.full(len(P), np.inf)
        for y0 in np.arange(P[:, 1].min(), P[:, 1].max(), 0.05):
            m = sel & (P[:, 1] >= y0) & (P[:, 1] < y0 + 0.05)
            if m.sum() > 20:
                o = m & (op > 0.5)
                rad[m] = np.percentile(dist[o], 70) if o.sum() > 10 else np.percentile(dist[m], 70)
        g = sel & inner & ~hung & (dist > rad + margin) & (np.abs(P[:, 0] - J['Hips'][0]) < np.abs(q[:, 0] - J['Hips'][0]))
        gap |= g; info[side] = {'gap': int(g.sum()), 'visible': int((g & (op > 0.3)).sum()),
                                'mean_opacity': round(float(op[g].mean()), 3) if g.any() else None}
    return gap, info


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('body'); ap.add_argument('out'); ap.add_argument('--rig', required=True); ap.add_argument('--transform', required=True)
    ap.add_argument('--margin', type=float, default=0.012); ap.add_argument('--max-hips', type=float); ap.add_argument('--plot'); ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args(); B, O = Path(a.body), Path(a.out)
    rig = load_rig(a.rig); names = list(rig['names']); J = {nm: np.asarray(rig['bind'][i], float) for i, nm in enumerate(names)}
    T = json.loads(Path(a.transform).read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    sp = dict(np.load(B / 'splat.npz')); bd = dict(np.load(B / 'binding.npz')); P = (sp['means'].astype(np.float64) - t) @ R / s; n = len(P)
    W = np.zeros((n, max(len(names), int(bd['bones'].max()) + 1)))
    np.add.at(W, (np.repeat(np.arange(n), bd['bones'].shape[1]), bd['bones'].ravel()), bd['weights'].ravel().astype(float))
    W /= np.maximum(W.sum(1, keepdims=True), 1e-9)
    op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1)))
    gap, info = gap_mask(P, W, op, names, J, a.margin, a.max_hips)
    rep = {'body': str(B), 'gaussians': n, 'dropped': int(gap.sum()), 'margin_m': a.margin, **info}
    if a.plot:
        import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
        m = (P[:, 1] < J['Hips'][1] + 0.05) & (op > 0.2); fig, ax = plt.subplots(1, 2, figsize=(12, 8), facecolor='k')
        for A, i in ((ax[0], 0), (ax[1], 2)):
            c = np.clip(sp['rgb'][m], 0, 1).copy(); c[gap[m]] = [1, 0.1, 1]; o = np.argsort(gap[m])
            A.scatter(P[m, i][o], P[m, 1][o], c=c[o], s=2); A.set_facecolor('k'); A.set_aspect('equal'); A.tick_params(colors='w')
        plt.tight_layout(); plt.savefig(a.plot, dpi=55)
    if not a.dry_run:
        if O.exists():
            shutil.rmtree(O)
        O.mkdir(parents=True)
        for p in B.iterdir():
            if p.is_file() and p.name not in ('splat.npz', 'binding.npz'):
                shutil.copy(p, O / p.name)
        keep = ~gap
        np.savez(O / 'splat.npz', **{k: (v[keep] if getattr(v, 'shape', ()) and v.shape[0] == n else v) for k, v in sp.items()})
        np.savez(O / 'binding.npz', **{k: (v[keep] if getattr(v, 'shape', ()) and v.shape[0] == n else v) for k, v in bd.items()})
        (O / 'leg_gap.json').write_text(json.dumps(rep, indent=1) + '\n')
    print('leg_gap:', json.dumps(rep))


if __name__ == '__main__':
    main()
