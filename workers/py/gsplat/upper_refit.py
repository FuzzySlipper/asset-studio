#!/usr/bin/env python3
"""Move a fitted rig's neck, head and shoulder joints to the figure's own and rebind the neck, head, hair and shoulder caps to them:
an edit of the rig and of binding.npz, no new bake. Experiment (2026-12-02).

    upper_refit.py rig  SCAFFOLD.glb OUT.glb --set Neck=0,1.475,-0.02 --set Head=0,1.555,-0.01 --set LeftArm=... [--set ...]
    upper_refit.py bind BODY_DIR OUT_DIR --rig OUT.glb --transform transform.json [--chin Y] [--hair-lum 0.2] [--plot SEL.png]

Patch (2026-12-02, creature-029 r04, with the Workbench's bone overlay): "029 is still shifting weirdly between chest and head.
Maybe its related to her head/neck/spine bones being so low?". They were: fit_rig.py sets the spine, neck and head at the template's
heights scaled to the figure (sole to crown), and 029's painting has a longer neck and higher shoulders than the template. The Head
joint sat at the halter ring (10 cm below her chin, 1.45 m against 1.55), the Neck at her cleavage (1.36 against the top of the sternum
at 1.475) and the shoulder joints mid upper arm at the armbands (1.305 m, 8 cm out). So her whole neck rode the Head bone and the
upper chest the Neck: every nod and turn of the head slid the top of her chest.

Landmarks, scaffold frame (y up, +z forward, her left +x, metres), from the body itself: the chin is where the front of the face
gives way to the neck (the front skin depth falls by half within 2 cm); the base of the neck where the skin half-width jumps from the
neck's to the trapezius's; a wide-A shoulder joint is on the line of the upper arm (elbow through the old arm joint) at a few cm below
where the shoulder's outline turns from the trapezius slope to the arm's.

rig    moves each --set joint to that world position. Every other joint keeps its world position (its local translation is
       recomputed under its moved parent); rotations are kept; every inverse bind matrix is rewritten. OUT.glb.json records the moves.
bind   for every Gaussian not on an arm (further than the arm's own radius plus 3 cm from both upper-arm axes):
         - face and head: above --chin (default the Head joint less 1 cm) all of the Head-and-Neck share is Head, fading over 3 cm;
         - neck: between the base of the neck (the Neck joint) and the chin, that share is Neck, fading into Head above;
         - below the base of the neck the Head-and-Neck share moves to Spine2 (chest_bones.py then sorts clavicle, ribcage and
           breasts);
         - hair (luminance under --hair-lum): follows the head down to the base of the neck, then rides Spine2 (a game rig's long
           hair on the upper spine), fading over 6 cm.
       For every Gaussian near an upper arm (within its radius plus 1 cm, fading out by plus 4 cm) and between the new shoulder
       joint and the elbow, the share of Shoulder, Spine2, Neck and Head moves to the Arm bone, fading in over the first 4 cm below
       the joint (the shoulder cap); ForeArm and Hand shares stay. Run chest_bones.py bind and wrist_move.py bind after it.
       OUT_DIR gets the new binding.npz, everything else copied, and upper_refit.json.
"""
import argparse
import json
import shutil
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from retarget_clip import load_rig          # noqa: E402
from cape_chain import glb_read, glb_write, trs   # noqa: E402


def smooth(x, a, b):
    t = np.clip((x - a) / np.maximum(b - a, 1e-6), 0, 1); return t * t * (3 - 2 * t)


def cmd_rig(a):
    rig = load_rig(a.scaffold); names = list(rig['names'])
    doc, binary = glb_read(a.scaffold); sk = doc['skins'][0]; joints = sk['joints']
    parent = {ch: i for i, n in enumerate(doc['nodes']) for ch in n.get('children', [])}

    def world(i):
        return trs(doc['nodes'][i]) if i not in parent else world(parent[i]) @ trs(doc['nodes'][i])
    want = {}
    for s in a.set:
        nm, xyz = s.split('='); want[joints[names.index(nm)]] = np.array([float(v) for v in xyz.split(',')])
    before = {i: world(i).copy() for i in range(len(doc['nodes']))}
    depth = lambda i: 0 if i not in parent else 1 + depth(parent[i])
    order = sorted(range(len(doc['nodes'])), key=depth)
    rep = {}
    for i in order:   # parents first: each node's world position is its wanted one or the one it had
        target = want.get(i, before[i][:3, 3])
        pw = world(parent[i]) if i in parent else np.eye(4)
        loc = np.linalg.inv(pw) @ np.r_[target, 1.0]
        nd = doc['nodes'][i]
        if 'matrix' in nd:
            m = np.array(nd['matrix'], float).reshape(4, 4).T; m[:3, 3] = loc[:3]; nd['matrix'] = m.T.reshape(-1).tolist()
        else:
            nd['translation'] = [float(v) for v in loc[:3]]
        if i in want:
            rep[names[joints.index(i)]] = {'old': [round(float(v), 4) for v in before[i][:3, 3]], 'new': [round(float(v), 4) for v in target],
                                           'moved_m': round(float(np.linalg.norm(target - before[i][:3, 3])), 3)}
    acc = doc['accessors'][sk['inverseBindMatrices']]
    ibm = np.stack([np.linalg.inv(world(j)).T.reshape(-1) for j in joints]).astype('<f4')
    data = ibm.tobytes(); binary += b'\0' * (-len(binary) % 4)
    doc['bufferViews'].append({'buffer': 0, 'byteOffset': len(binary), 'byteLength': len(data)}); binary += data
    doc['accessors'].append({'bufferView': len(doc['bufferViews']) - 1, 'componentType': 5126, 'count': len(joints), 'type': 'MAT4'})
    sk['inverseBindMatrices'] = len(doc['accessors']) - 1
    drift = max(float(np.abs(world(i)[:3, 3] - before[i][:3, 3]).max()) for i in range(len(doc['nodes'])) if i not in want)
    rep['others_moved_max_m'] = round(drift, 6)
    glb_write(a.out, doc, binary); Path(str(a.out) + '.json').write_text(json.dumps(rep, indent=1) + '\n'); print(json.dumps(rep))


def cmd_bind(a):
    B, O = Path(a.body), Path(a.out)
    rig = load_rig(a.rig); names = list(rig['names']); J = {n: np.asarray(rig['bind'][i], float) for i, n in enumerate(names)}; ix = {n: i for i, n in enumerate(names)}
    T = json.loads(Path(a.transform).read_text()); s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    sp = np.load(B / 'splat.npz'); bd = dict(np.load(B / 'binding.npz')); P = (sp['means'].astype(np.float64) - t) @ R / s; n = len(P)
    nb = max(len(names), int(bd['bones'].max()) + 1)
    W = np.zeros((n, nb)); np.add.at(W, (np.repeat(np.arange(n), bd['bones'].shape[1]), bd['bones'].ravel()), bd['weights'].ravel().astype(float))
    W /= np.maximum(W.sum(1, keepdims=True), 1e-9); W0 = W.copy()
    op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1))); lum = np.clip(sp['rgb'], 0, 1) @ [0.299, 0.587, 0.114]
    hd, nk, s2 = ix['Head'], ix['Neck'], ix['Spine2']
    chin = a.chin if a.chin is not None else J['Head'][1] - 0.01; base = J['Neck'][1]
    # arms: distance to each new upper-arm axis against that arm's radius (measured on its own Gaussians mid-arm)
    armish = np.zeros(n); ua = {}
    for side in ('Left', 'Right'):
        p0, p1 = J[side + 'Arm'], J[side + 'ForeArm']; d = p1 - p0; L = np.linalg.norm(d); d /= L
        u = (P - p0) @ d; dist = np.linalg.norm((P - p0) - np.clip(u, 0, L)[:, None] * d, axis=1)
        own = (W[:, ix[side + 'Arm']] > 0.5) & (u > 0.4 * L) & (u < 0.9 * L) & (op > 0.3)
        r = float(np.percentile(dist[own], 80)) if own.sum() > 30 else 0.045
        a_s = (1 - smooth(dist, r + 0.01, r + 0.04)) * (u > -0.03) * (u < L)
        armish = np.maximum(armish, a_s); ua[side] = (u, a_s, r)
    body = 1 - np.clip(armish * 1.5, 0, 1)
    # neck and head: the Head-and-Neck share (plus, above the base of the neck, the Spine2 share of non-hair Gaussians: the old rig
    # gave 029's lower neck to the chest) is split again by height into Head, Neck and the chest (Spine2)
    hair = lum < a.hair_lum
    head = np.where(hair, smooth(P[:, 1], base - 0.03, base + 0.03), smooth(P[:, 1], chin - 0.015, chin + 0.015))
    neck = np.where(hair, 0.0, (1 - head) * smooth(P[:, 1], base - 0.015, base + 0.015))
    extra = np.where(~hair, W[:, s2] * smooth(P[:, 1], base, base + 0.03), 0.0)
    pool = W[:, hd] + W[:, nk] + extra
    sel = (pool > 1e-6) & (body > 0) & (P[:, 1] > J['Spine2'][1])
    th, tn = pool * head, pool * neck; tb = pool - th - tn
    g = np.where(sel, body, 0.0)
    W[:, hd] += g * (th - W[:, hd]); W[:, nk] += g * (tn - W[:, nk]); W[:, s2] += g * (tb - extra)
    # the shoulder caps onto the arm bones
    caps = {}
    for side in ('Left', 'Right'):
        u, a_s, r = ua[side]; ab = ix[side + 'Arm']
        movers = [ix[b] for b in (side + 'Shoulder', 'Spine2', 'Neck', 'Head') if b in ix]
        f = a_s * smooth(u, -0.02, 0.04) * (P[:, 1] > J['Spine2'][1] - 0.1)
        m = W[:, movers] * f[:, None]; W[:, movers] -= m; W[:, ab] += m.sum(1); caps[side] = {'radius_m': round(r, 4), 'to_arm': int((m.sum(1) > 0.05).sum())}
    W = np.maximum(W, 0); W /= np.maximum(W.sum(1, keepdims=True), 1e-9)
    lead0 = W0.argmax(1); lead1 = W.argmax(1)
    rep = {'body': str(B), 'gaussians': n, 'chin': round(chin, 3), 'neck_base': round(base, 3),
           'lead_changed': {nm: int(((lead0 != lead1) & (lead1 == ix[nm])).sum()) for nm in ('Head', 'Neck', 'Spine2', 'LeftArm', 'RightArm')},
           'caps': caps}
    k = bd['bones'].shape[1]; top = np.argsort(-W, axis=1)[:, :k]; wt = np.take_along_axis(W, top, 1); wt /= np.maximum(wt.sum(1, keepdims=True), 1e-9)
    if a.plot:
        import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
        pal = np.full((nb, 3), 0.8); pal[hd] = [1, 1, 1]; pal[nk] = [0.2, 0.8, 0.9]; pal[s2] = [0.6, 0.3, 0.9]
        for nm, c in (('LeftShoulder', [.1, .5, .2]), ('RightShoulder', [.1, .5, .2]), ('LeftArm', [.3, .95, .4]), ('RightArm', [.3, .95, .4]),
                      ('LeftBreast', [1, .35, .75]), ('RightBreast', [1, .35, .75]), ('Spine1', [1, .6, .1]), ('Spine', [.6, .35, .15])):
            if nm in ix:
                pal[ix[nm]] = c
        m = (op > 0.25) & (P[:, 1] > 1.1)
        fig, ax = plt.subplots(1, 4, figsize=(22, 8), facecolor='k')
        for c_, (WW, tag) in enumerate(((W0, 'before'), (W, 'after'))):
            for j, (h, d_, tt) in enumerate(((0, 2, 'front'), (2, 0, 'side'))):
                A = ax[2 * c_ + j]; o = np.argsort(P[m, d_]); A.scatter(P[m, h][o], P[m, 1][o], c=np.clip(WW[m] @ pal, 0, 1)[o], s=3)
                for nm in ('Neck', 'Head', 'LeftArm', 'RightArm', 'LeftShoulder', 'RightShoulder', 'Spine2'):
                    A.plot(J[nm][h], J[nm][1], 'o', ms=8, mfc='none', mec='red', mew=2)
                A.set_facecolor('k'); A.set_aspect('equal'); A.set_title(f'{tag} {tt}', color='w'); A.tick_params(colors='w')
        plt.tight_layout(); plt.savefig(a.plot, dpi=55)
    if O.exists():
        shutil.rmtree(O)
    O.mkdir(parents=True)
    for p in B.iterdir():
        if p.is_file() and p.name != 'binding.npz':
            shutil.copy(p, O / p.name)
    bd['bones'] = top.astype(bd['bones'].dtype); bd['weights'] = wt.astype(bd['weights'].dtype); np.savez(O / 'binding.npz', **bd)
    (O / 'upper_refit.json').write_text(json.dumps(rep, indent=1) + '\n'); print('upper_refit:', json.dumps(rep))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter); sub = ap.add_subparsers(dest='cmd', required=True)
    r = sub.add_parser('rig'); r.add_argument('scaffold'); r.add_argument('out'); r.add_argument('--set', action='append', required=True)
    b = sub.add_parser('bind'); b.add_argument('body'); b.add_argument('out'); b.add_argument('--rig', required=True); b.add_argument('--transform', required=True)
    b.add_argument('--chin', type=float); b.add_argument('--hair-lum', type=float, default=0.2); b.add_argument('--plot')
    a = ap.parse_args(); (cmd_rig if a.cmd == 'rig' else cmd_bind)(a)


if __name__ == '__main__':
    main()
