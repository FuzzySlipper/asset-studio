#!/usr/bin/env python3
"""Keep a bound splat's arm weights off the torso and legs: no Gaussian (or base-mesh vertex) blends an arm with the body.

    arm_split.py BINDING.npz SCAFFOLD.glb OUT.npz     (report + write a split copy of an export_bound.py binding)
    from arm_split import split_arms; bones, weights, stats = split_arms(bones, weights, names)

The scaffolds' auto-rig weights bleed where a hanging hand meets the hip or a sleeve lies on the ribs, and the binding
carries that into the splats: a Gaussian weighted to a hand and to Hips or a thigh stretches between them when the arm
lifts (Patch 2026-12-11 on the npc-501..556 walkers: "looks like the model has this stretching bit in the animations where
its hand is extended that should be fixed"; rusty-dagger #11531). The hybrid base mesh, skinned from the nearest splats,
inherited the blend as dark spikes under the forearm.

Rule, per side: the arm is {Side}Arm, {Side}ForeArm, {Side}Hand and its fingers; its one allowed partner is {Side}Shoulder
(the clavicle, which joins the arm to Spine2 for the armpit). A Gaussian with weight on that arm and on any other bone
(Hips, Spine, Spine1, Spine2, Neck, the legs, skirt or breast bones, the other arm) follows the larger side: arm plus
shoulder against the rest. The losing side's weights are zeroed and the rest renormalised. Then hand_islands.py's rule on the
hands and forearms: a piece of a hand- or forearm-bound Gaussians that does not touch the limb's main piece (the pouch under a
resting hand) takes its nearest body Gaussian's binding, so it stays on the belt. Only a humanoid rig (Hips, Spine,
Head, both arms and both legs by their Mixamo names) is split: a creature's own rig is left as it is. Nothing is dropped, so the
splat, the binding and every array kept in the same order stay aligned. Names may carry the Engine's "mixamorig:" prefix.

Applied where weights are made and read: export_bound.py (every binding), clip_compare.py prep --bound (the Workbench
.vsplat, which bound_to_glb.py turns into the Engine GLB) and hybrid/base_mesh.py (the base mesh's weights from the
splats). ARM_SPLIT=0 in the environment turns it off for a comparison.
"""
import json
import os
import sys
from pathlib import Path

import numpy as np


HUMANOID = {'Hips', 'Spine', 'Head', 'LeftArm', 'LeftForeArm', 'LeftHand', 'RightArm', 'RightForeArm', 'RightHand',
            'LeftUpLeg', 'LeftLeg', 'RightUpLeg', 'RightLeg'}


def enabled():
    return os.environ.get('ARM_SPLIT', '1') != '0'


def _bare(n):
    return n.split(':', 1)[1] if ':' in n else n


def colour_vote(mixed, armled, bodyled, means, rgb, k=24, decisive=0.6):
    """For each mixed Gaussian: +1 arm, -1 body, 0 undecided, from its k nearest unmixed neighbours (any scale: k, not a radius).
    With at least 3 of each side among them, the side whose median colour is nearer wins when it is nearer by the factor
    `decisive` (a tabard's side beside a sleeve of another colour); otherwise the weights decide."""
    from scipy.spatial import cKDTree
    seeds = np.flatnonzero(armled | bodyled); out = np.zeros(len(mixed), np.int8)
    if len(seeds) < k or not mixed.any():
        return out
    lab = armled[seeds]; rgb = np.clip(np.asarray(rgb, np.float64), 0, 1)
    _, nn = cKDTree(means[seeds]).query(means[mixed], k=k, workers=-1)
    for row, i in zip(nn, np.flatnonzero(mixed)):
        la = lab[row]
        if la.sum() < 3 or (~la).sum() < 3:
            continue
        da = np.linalg.norm(rgb[i] - np.median(rgb[seeds[row[la]]], 0)); db = np.linalg.norm(rgb[i] - np.median(rgb[seeds[row[~la]]], 0))
        out[i] = 1 if da < decisive * db else (-1 if db < decisive * da else 0)
    return out


ISLAND_BONES = ('LeftHand', 'RightHand', 'LeftForeArm', 'RightForeArm')


def strip_islands(bones, w, names, means, units_per_metre, link_m=0.02, min_weight=0.05, on_body=0.5, max_share=0.25,
                  report=None):
    """hand_islands.py's rule (npc-468, 2026-11-25), for hands and forearms: the Gaussians with more than min_weight on one of
    ISLAND_BONES (a hand with its fingers) split into pieces that touch within link_m (or 2.5 times their median spacing, if more);
    the largest piece is that limb. The binding gives a resting hand the pouch or strap under it (its reach is 2.4 times the
    body's); with the arm split those pieces no longer stretch, they ride the lifted forearm as a clump (npc-501's pouch in the
    combat idle, rusty-dagger #11531). Such a piece takes the binding of its nearest Gaussian not on that bone.

    Only a piece that lies on the body moves: at least on_body of its Gaussians within the link of a Gaussian on no arm bone, and
    at most max_share of the limb's main piece. A held weapon is the hand's too, and its parts the bake left apart from the hand
    stand off the body or are large: npc-471's blade, the heads and feet of npc-458's and npc-468's staffs, npc-469's axe
    handle (500-1,650 Gaussians a fighter) would have been torn off the hand without this (2026-12-11). With report (a list),
    each moved piece's indices are appended to it."""
    from scipy.sparse.csgraph import connected_components
    from scipy.spatial import cKDTree
    bones = bones.copy(); w = w.copy(); P = np.asarray(means, np.float64); bare = [_bare(n) for n in names]; out = {}
    arm_ids = [i for i, n in enumerate(bare) if n.startswith(('LeftArm', 'LeftForeArm', 'LeftHand', 'RightArm', 'RightForeArm', 'RightHand'))]
    body = np.flatnonzero((w * np.isin(bones, arm_ids)).sum(1) <= min_weight)
    btree = cKDTree(P[body]) if len(body) else None
    for limb in ISLAND_BONES:
        hid = [i for i, n in enumerate(bare) if n.startswith(limb) and (limb.endswith('Hand') or n == limb)]
        hw = (w * np.isin(bones, hid)).sum(1)
        m = np.flatnonzero(hw > min_weight)
        if len(m) < 2 or btree is None:
            continue
        tr = cKDTree(P[m]); spacing = float(np.median(tr.query(P[m], 2)[0][:, 1])) / units_per_metre
        link = max(link_m, 2.5 * spacing)
        _, lab = connected_components(tr.sparse_distance_matrix(tr, link * units_per_metre), directed=False)
        sizes = np.bincount(lab); keep = sizes.argmax(); others = np.flatnonzero(hw <= min_weight)
        near = btree.query(P[m], distance_upper_bound=link * units_per_metre)[0] < np.inf
        moved = []
        for k in np.flatnonzero(sizes):
            if k == keep or sizes[k] > max_share * sizes[keep] or near[lab == k].mean() < on_body:
                continue
            moved.append(m[lab == k])
        stray = np.concatenate(moved) if moved else np.array([], int)
        if len(stray) and len(others):
            src = others[cKDTree(P[others]).query(P[stray])[1]]
            bones[stray] = bones[src]; w[stray] = w[src]
            if report is not None:
                report.extend(moved)
        out[limb] = int(len(stray))
    return bones, w, out


def split_arms(bones, weights, names, means=None, rgb=None, units_per_metre=None):
    """bones (N, K) int, weights (N, K) float; names: bone index -> name. Returns bones, weights (float32) and stats
    {Left: {mixed, to_arm, to_body, by_colour}, Right: ..., islands: {...}}. The split leaves bones as they are and zeroes the
    losing side's weights. With means and rgb (the splat's centres and colours, any units), a decisive colour vote (colour_vote)
    overrides the weights; with units_per_metre too, strip_islands then hands stray pieces of hands and forearms to the body
    (those Gaussians take a neighbour's bones and weights)."""
    bones = np.asarray(bones).astype(np.int64); w = np.asarray(weights, np.float64).copy()
    bare = [_bare(n) for n in names]
    if not HUMANOID <= set(bare):   # a creature's own rig: its "arms" may be front legs or wings that do join the body
        return bones, w.astype(np.float32), {'skipped': 'not a humanoid rig'}
    nb = max(len(bare), int(bones.max()) + 1 if bones.size else 0)
    stats = {}
    for side in ('Left', 'Right'):
        arm = np.zeros(nb, bool); sh = np.zeros(nb, bool)
        for i, n in enumerate(bare):
            arm[i] = n.startswith(side + 'Arm') or n.startswith(side + 'ForeArm') or n.startswith(side + 'Hand')
            sh[i] = n == side + 'Shoulder'
        on_arm = arm[bones] & (w > 0); on_side = (arm | sh)[bones] & (w > 0); on_rest = ~(arm | sh)[bones] & (w > 0)
        am = (w * on_arm).sum(1); sm = (w * on_side).sum(1); rm = (w * on_rest).sum(1)
        mixed = (am > 0) & (rm > 0)
        to_arm = mixed & (sm >= rm)
        flips = 0
        if means is not None and rgb is not None:
            vote = colour_vote(mixed, (am > 0) & (rm == 0), am == 0, np.asarray(means, np.float64), rgb)
            new = np.where(vote > 0, True, np.where(vote < 0, False, to_arm)) & mixed
            flips = int((new != to_arm).sum()); to_arm = new
        w[to_arm] *= ~on_rest[to_arm]
        to_body = mixed & ~to_arm
        w[to_body] *= ~on_arm[to_body]
        stats[side] = {'mixed': int(mixed.sum()), 'to_arm': int(to_arm.sum()), 'to_body': int(to_body.sum()), 'by_colour': flips}
    tot = w.sum(1, keepdims=True)
    w = np.where(tot > 0, w / np.maximum(tot, 1e-12), w)
    if means is not None and units_per_metre:
        bones, w, stats['islands'] = strip_islands(bones, w, names, means, units_per_metre)
    return bones, w.astype(np.float32), stats


def count_mixed(bones, weights, names, eps=0.0):
    """Gaussians per side with more than eps on the arm and more than eps on a bone other than that arm and its shoulder."""
    bones = np.asarray(bones).astype(np.int64); w = np.asarray(weights, np.float64)
    bare = [_bare(n) for n in names]; nb = max(len(bare), int(bones.max()) + 1)
    out = {}
    for side in ('Left', 'Right'):
        arm = np.array([n.startswith(side + 'Arm') or n.startswith(side + 'ForeArm') or n.startswith(side + 'Hand') for n in bare] + [False] * (nb - len(bare)))
        sh = np.array([n == side + 'Shoulder' for n in bare] + [False] * (nb - len(bare)))
        am = (w * arm[bones]).sum(1); rm = (w * ~(arm | sh)[bones]).sum(1)
        out[side] = int(((am > eps) & (rm > eps)).sum())
    return out


def scaffold_names(glb):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from retarget_clip import load_rig
    return load_rig(str(glb))['names']


def main():
    import argparse
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('binding', type=Path); p.add_argument('scaffold', type=Path); p.add_argument('out', type=Path, nargs='?')
    p.add_argument('--eps', type=float, default=0.02, help='for the before/after count only (the split itself has no threshold)')
    a = p.parse_args()
    names = scaffold_names(a.scaffold); b = dict(np.load(a.binding))
    before = count_mixed(b['bones'], b['weights'], names, a.eps)
    bones, w, stats = split_arms(b['bones'], b['weights'], names)
    after = count_mixed(bones, w, names, 0.0)
    rep = {'gaussians': int(len(w)), 'mixed_before_eps': before, 'eps': a.eps, 'split': stats, 'mixed_after': after}
    if a.out:
        b['weights'] = w.astype(b['weights'].dtype)
        np.savez(a.out, **b)
    print(json.dumps(rep))


if __name__ == '__main__':
    main()
