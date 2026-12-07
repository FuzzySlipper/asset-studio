#!/usr/bin/env python3
"""Shorten the long, thin Gaussians that lie along a limb across a bending joint: an edit of splat.npz scales only. Experiment (2026-12-02).

    joint_needles.py BODY_DIR OUT_DIR --rig SCAFFOLD.glb --transform transform.json [--joints LeftForeArm,RightForeArm,LeftHand,RightHand]
                     [--radius 0.05] [--max 0.012] [--along 0.6] [--plot SEL.png]

Patch (2026-12-02, creature-029 r03): "her arms are still very warped". With the elbows in their place, faint light streaks still
stood out from the outer elbows in the walk, in the full bake and the 16k body alike: needles of Gaussians baked along the straight
wide-A arm (in the 16k body most within 6 cm of an elbow are over 1 cm long, 40-50 over 2 cm), skinned by their centre, so one
on the upper arm reaching past the elbow keeps pointing down the old line when the forearm bends. For every Gaussian within --radius
of one of --joints (scaffold frame, metres) whose longest axis runs within acos(--along) of the limb there (the joint's bone and its
parent's, averaged), the longest axis is cut to --max (the scale is a standard deviation: 1.2 cm draws about 2.5 cm each side), the
others left. Positions, colours, opacities and the binding stay. OUT_DIR gets the new splat.npz, everything else copied, and
joint_needles.json.
"""
import argparse
import json
import shutil
import sys
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation as Rot

sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import load_rig   # noqa: E402


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('body'); ap.add_argument('out'); ap.add_argument('--rig', required=True); ap.add_argument('--transform', required=True)
    ap.add_argument('--joints', default='LeftForeArm,RightForeArm,LeftHand,RightHand'); ap.add_argument('--radius', type=float, default=0.05)
    ap.add_argument('--max', type=float, default=0.012); ap.add_argument('--along', type=float, default=0.6); ap.add_argument('--plot')
    a = ap.parse_args(); B, O = Path(a.body), Path(a.out)
    rig = load_rig(a.rig); names = list(rig['names']); par = rig['parents']; J = {n: np.asarray(rig['bind'][i], float) for i, n in enumerate(names)}
    T = json.loads(Path(a.transform).read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    sp = dict(np.load(B / 'splat.npz')); P = (sp['means'].astype(np.float64) - t) @ R / s; n = len(P)
    sc = sp['scales'].astype(np.float64); lin = np.exp(sc) / s                        # metres in the scaffold frame
    rot = Rot.from_quat(sp['quats'][:, [1, 2, 3, 0]]).as_matrix()                      # bake frame (w, x, y, z stored)
    axes = np.einsum('ij,njk->nik', R.T, rot)                                          # columns: the Gaussian's axes in the scaffold frame
    k = lin.argmax(1); long_dir = axes[np.arange(n), :, k]
    hit = np.zeros(n, bool); rep = {'body': str(B), 'gaussians': n, 'max_m': a.max}
    for jn in a.joints.split(','):
        j = names.index(jn); p = names[par[j]]; c = J[jn]
        kids = [i for i in range(len(names)) if par[i] == j]
        d_in = c - J[p]; d_in /= np.linalg.norm(d_in)
        d_out = (J[names[kids[0]]] - c) if kids else d_in
        d = d_in + d_out / max(np.linalg.norm(d_out), 1e-9); d /= np.linalg.norm(d)
        near = (np.linalg.norm(P - c, axis=1) < a.radius) & (np.abs(long_dir @ d) > a.along) & (lin.max(1) > a.max)
        hit |= near; rep[jn] = int(near.sum())
    new = sc.copy(); new[hit, k[hit]] = np.log(a.max * s)
    rep['shortened'] = int(hit.sum())
    if a.plot:
        import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
        op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1))); m = op > 0.2
        fig, A = plt.subplots(figsize=(14, 8), facecolor='k'); A.set_facecolor('k')
        A.scatter(P[m, 0], P[m, 1], c=np.clip(sp['rgb'][m], 0, 1) * 0.5, s=2); A.scatter(P[hit, 0], P[hit, 1], c='magenta', s=6)
        A.set_aspect('equal'); A.tick_params(colors='w'); plt.savefig(a.plot, dpi=55)
    if O.exists():
        shutil.rmtree(O)
    O.mkdir(parents=True)
    for p in B.iterdir():
        if p.is_file() and p.name != 'splat.npz':
            shutil.copy(p, O / p.name)
    sp['scales'] = new.astype(sp['scales'].dtype); np.savez(O / 'splat.npz', **sp)
    (O / 'joint_needles.json').write_text(json.dumps(rep, indent=1) + '\n'); print('joint_needles:', json.dumps(rep))


if __name__ == '__main__':
    main()
