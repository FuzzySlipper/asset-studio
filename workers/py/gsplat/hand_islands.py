#!/usr/bin/env python3
"""Unbind what rides a hand but is not the hand (experiment, npc-468 2026-11-25).

    hand_islands.py BODY_DIR RIG.glb TRANSFORM.json [--link 0.02] [--hands LeftHand,RightHand] [--min-weight 0.05] [--dry-run]

Patch (2026-11-25), npc-468 r02 in the Workbench: "this bit of what I think is the bag attached to his hand". The relaxed rest pose
(arms down, palms to the thighs) puts each hand beside the belt and its pouches, and the binding gave the right hand a strip of
the pouch (208 of 1,906 hand-bound Gaussians in the 16k body, 8-15 cm in from the hand). Here the Gaussians bound to a hand
(weight on the hand or its fingers above --min-weight) are split into pieces that touch within --link metres (or 2.5 times their
median spacing, if more: a sparse body); the piece with the
most Gaussians is the hand. Every other piece takes the binding of its nearest Gaussian not bound to that hand, so it stays with
the belt.

BODY_DIR holds splat.npz and binding.npz (bake units); RIG.glb names the bones in the binding's order (the scaffold, or the
skirt rig, whose extra bones come after); TRANSFORM.json gives the bake's scale (bake units per metre). binding.npz is rewritten
(a new file moved into place, so a hard link elsewhere keeps the old one); the first run keeps binding.pre-islands.npz beside it.
"""
import argparse, json, os, shutil, sys
from pathlib import Path
import numpy as np
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import load_rig   # noqa: E402


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('body', type=Path); ap.add_argument('rig'); ap.add_argument('transform')
    ap.add_argument('--link', type=float, default=0.02); ap.add_argument('--hands', default='LeftHand,RightHand')
    ap.add_argument('--min-weight', type=float, default=0.05); ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()
    names = [str(x).split(':')[-1] for x in load_rig(a.rig)['names']]
    sc = float(json.load(open(a.transform))['scale'])
    P = np.load(a.body / 'splat.npz')['means'].astype(float)
    b = dict(np.load(a.body / 'binding.npz')); bones, w = b['bones'], b['weights']
    rep = {'body': str(a.body), 'link_m': a.link, 'hands': {}}
    for hand in a.hands.split(','):
        hid = [i for i, n in enumerate(names) if n.startswith(hand)]
        hw = sum(np.where(np.isin(bones[:, k], hid), w[:, k], 0) for k in range(bones.shape[1]))
        m = np.where(hw > a.min_weight)[0]
        if len(m) == 0:
            continue
        # a sparse body (186 hand Gaussians in npc-468's 16k-tidy) is linked at 2.5x its own median spacing, so fingertips stay on
        tr = cKDTree(P[m]); sp = float(np.median(tr.query(P[m], 2)[0][:, 1])) / sc if len(m) > 1 else 0.0
        link = max(a.link, 2.5 * sp)
        G = tr.sparse_distance_matrix(tr, link * sc)
        _, lab = connected_components(G, directed=False)
        keep = np.bincount(lab).argmax()
        stray = m[lab != keep]
        others = np.where(hw <= a.min_weight)[0]
        if len(stray):
            _, nn = cKDTree(P[others]).query(P[stray])
            src = others[nn]
            bones[stray] = bones[src]; w[stray] = w[src]
        rep['hands'][hand] = {'link_m': round(link, 4), 'bound': int(len(m)), 'hand_piece': int((lab == keep).sum()), 'rebound': int(len(stray)),
                              'pieces': int(lab.max() + 1)}
    print(json.dumps(rep))
    if a.dry_run:
        return
    pre = a.body / 'binding.pre-islands.npz'
    if not pre.exists():
        shutil.copy2(a.body / 'binding.npz', pre)
    tmp = a.body / 'binding.islands-tmp.npz'
    np.savez_compressed(tmp, **{**b, 'bones': bones, 'weights': w})
    os.replace(tmp, a.body / 'binding.npz')
    (a.body / 'hand-islands.json').write_text(json.dumps(rep, indent=1) + '\n')


if __name__ == '__main__':
    main()
