#!/usr/bin/env python3
"""Breast bones on the chest, and a chest that moves as one piece: an edit of the rig and of binding.npz, no new bake. Experiment
(2026-12-02).

    chest_bones.py rig  SCAFFOLD.glb OUT.glb --body BODY_DIR --transform transform.json --under Y --top Y --wall Z [--width X]
    chest_bones.py bind BODY_DIR OUT_DIR --rig OUT.glb --transform transform.json [--clavicle-keep 0.5] [--plot SEL.png]
    chest_bones.py bind BODY_DIR OUT_DIR --rig RIG.glb --transform transform.json --no-breasts [--under Y]   (steps 1 and 2 only)

Patch (2026-12-02, creature-029 and creature-010): "both of these will need breast bones so their splats can be assigned to them and
then have those bones attached to the regular rig so there's less weird movement since both suffer from splats shifting hard in
their torsos based on where the splats are attached". The mesher's rig leaves a chest blended over Hips, three spine bones and both
clavicles: on 029 the shoulder bones led the whole upper chest, breasts included, so the arm swing slid it; on 010 the breasts
straddled the Spine1/Spine2 boundary and sheared as the spine turned.

rig    adds LeftBreast and RightBreast, children of the chest bone (Spine2), after the skin's own joints (existing bindings keep their
       meaning; the clips leave them at rest, so they ride the chest rigidly: retarget_clip.py gives a joint the clip does not have its
       nearest animated ancestor's turn). Each sits on the chest wall (--wall, depth z of the chest under the breasts, scaffold frame:
       y up, +z forward, her left +x, metres) behind the centre of its breast: BODY_DIR's opaque Gaussians between --under and --top,
       in front of --wall, within --width of the midline, on its side. OUT.glb.json keeps the region for bind.
bind   in the scaffold frame, for every Gaussian that is torso (further from both upper-arm axes than the arm's own radius plus 2 cm,
       fading over 3 cm; closer to the midline than the arm joint), between Hips height and the clavicles:
         1. the clavicle and arm bones' share moves to Spine2: all of it below the clavicle joints, and above them all but
            --clavicle-keep of it (default 0.5) from 6 cm up (the top of the shoulder still half follows the clavicle); near the
            midline (inside 45% of the arm joints' width, fading out by 65%) all of it up to 4 cm above the clavicles (the upper chest
            and the back between the shoulder blades: 029's high breasts reached the clavicle joints). The Mixamo walk holds the
            left clavicle turned 13-28 degrees and the right 6-13 against the chest throughout, so what a clavicle leads slides:
            029's upper outer chest moved 7.5 cm against it while the clavicle still led it below its joint (2026-12-02, Patch:
            "029 is still shifting at the chest");
         2. above --under (fading in over the 4 cm below it) the spine bones' share (Hips, Spine, Spine1) moves to Spine2: the
            ribcage is one rigid piece and the bend happens in the belly;
         3. in front of --wall (fading over 3 cm) and between --under and --top, Spine2's share moves to the breast bone on its side
            (crossing over 3 cm at the midline).
       Head, neck and leg weights are left as they are (hair over the chest keeps following the head). OUT_DIR gets splat.npz
       unchanged, the new binding.npz, every other file copied, and chest_bones.json with the counts; --plot draws the torso
       coloured by bone, front and side, before and after.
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

BREASTS = ('LeftBreast', 'RightBreast')


def smooth(x, a, b):
    t = np.clip((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t)


def to_frame(sp, T):
    s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    return (sp['means'].astype(np.float64) - t) @ R / s


def cmd_rig(a):
    rig = load_rig(a.scaffold); names = list(rig['names']); J = {n: np.asarray(rig['bind'][i], float) for i, n in enumerate(names)}
    if any(b in names for b in BREASTS):
        raise SystemExit(f'{a.scaffold} already has breast bones')
    sp = np.load(Path(a.body) / 'splat.npz'); P = to_frame(sp, json.loads(Path(a.transform).read_text()))
    op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1)))
    region = (op > 0.3) & (P[:, 1] > a.under) & (P[:, 1] < a.top) & (P[:, 2] > a.wall) & (np.abs(P[:, 0]) < a.width)
    doc, binary = glb_read(a.scaffold); sk = doc['skins'][0]; joints = sk['joints']
    parent = {ch: i for i, n in enumerate(doc['nodes']) for ch in n.get('children', [])}

    def world(i):
        return trs(doc['nodes'][i]) if i not in parent else world(parent[i]) @ trs(doc['nodes'][i])
    chest = joints[names.index('Spine2')]
    acc = doc['accessors'][sk['inverseBindMatrices']]; view = doc['bufferViews'][acc['bufferView']]
    off = view.get('byteOffset', 0) + acc.get('byteOffset', 0)
    ibm = np.frombuffer(bytes(binary[off:off + 64 * acc['count']]), '<f4').reshape(-1, 16)
    new_ibm, rep = [], {'under': a.under, 'top': a.top, 'wall': a.wall, 'width': a.width, 'joints': {}}
    for name, sx in zip(BREASTS, (1, -1)):
        side = region & (P[:, 0] * sx > 0)
        if side.sum() < 50:
            raise SystemExit(f'{name}: only {int(side.sum())} Gaussians in the region; check --under/--top/--wall')
        c = np.median(P[side], 0); pos = np.array([c[0], c[1], a.wall])
        # the rig's own space: load_rig's bind positions are the skin's world positions (the scaffold frame)
        local = np.linalg.inv(world(chest)) @ np.r_[pos, 1.0]
        doc['nodes'].append({'name': name, 'translation': [float(x) for x in local[:3]]})
        idx = len(doc['nodes']) - 1; doc['nodes'][chest].setdefault('children', []).append(idx); parent[idx] = chest
        new_ibm.append(np.linalg.inv(world(idx)).T.reshape(-1).astype('<f4')); joints.append(idx)
        rep['joints'][name] = {'index': len(joints) - 1, 'position': [round(float(x), 4) for x in pos], 'gaussians': int(side.sum()),
                               'front_m': round(float(np.percentile(P[side, 2], 97)), 3)}
    data = np.concatenate([ibm.reshape(-1), np.concatenate(new_ibm)]).astype('<f4').tobytes()
    binary += b'\0' * (-len(binary) % 4)
    doc['bufferViews'].append({'buffer': 0, 'byteOffset': len(binary), 'byteLength': len(data)}); binary += data
    doc['accessors'].append({'bufferView': len(doc['bufferViews']) - 1, 'componentType': 5126, 'count': len(joints), 'type': 'MAT4'})
    sk['inverseBindMatrices'] = len(doc['accessors']) - 1
    out = Path(a.out); glb_write(out, doc, binary)
    Path(str(out) + '.json').write_text(json.dumps(rep, indent=1) + '\n'); print(json.dumps(rep))


def cmd_bind(a):
    B, O = Path(a.body), Path(a.out)
    pj = Path(str(a.rig) + '.json')
    prm = json.loads(pj.read_text()) if not a.no_breasts else {}
    rig = load_rig(a.rig); names = list(rig['names']); J = {n: np.asarray(rig['bind'][i], float) for i, n in enumerate(names)}
    ix = {n: i for i, n in enumerate(names)}
    sp = np.load(B / 'splat.npz'); bd = dict(np.load(B / 'binding.npz')); P = to_frame(sp, json.loads(Path(a.transform).read_text())); n = len(P)
    nb = max(len(names), int(bd['bones'].max()) + 1)
    W = np.zeros((n, nb)); np.add.at(W, (np.repeat(np.arange(n), bd['bones'].shape[1]), bd['bones'].ravel()), bd['weights'].ravel().astype(float))
    W /= np.maximum(W.sum(1, keepdims=True), 1e-9); W0 = W.copy()
    op = 1 / (1 + np.exp(-sp['opacities'].reshape(-1)))
    # arm-ness: distance to each upper arm's axis against that arm's own radius
    armish = np.zeros(n)
    radius = {}
    for s in ('Left', 'Right'):
        p0, p1 = J[s + 'Arm'], J[s + 'ForeArm']; d = p1 - p0; u = np.clip(((P - p0) @ d) / (d @ d), 0, 1)
        dist = np.linalg.norm(P - (p0 + u[:, None] * d), axis=1)
        own = (W[:, ix[s + 'Arm']] > 0.5) & (u > 0.3) & (u < 0.9) & (op > 0.3)
        r = float(np.percentile(dist[own], 80)) if own.sum() > 30 else 0.045; radius[s] = round(r, 4)
        armish = np.maximum(armish, 1 - smooth(dist, r + 0.02, r + 0.05))
    if a.no_breasts:   # a chest without breast bones (2026-12-02, the seven refitted walkers): the ribcage rigid above Spine2 or --under
        prm = {'under': a.under if a.under is not None else float(J['Spine2'][1]), 'top': 0.0, 'wall': 9.0, 'width': 0.0}
    xs = (abs(J['LeftArm'][0]) + abs(J['RightArm'][0])) / 2
    cl = (J['LeftShoulder'][1] + J['RightShoulder'][1]) / 2
    torso = (1 - armish) * (np.abs(P[:, 0]) < xs) * (P[:, 1] > J['Hips'][1]) * (P[:, 1] < cl + 0.08)
    sa = [ix[s + b] for s in ('Left', 'Right') for b in ('Shoulder', 'Arm', 'ForeArm', 'Hand')]
    sp2 = ix['Spine2']
    # 1. clavicles and arms off the chest
    move = torso * np.maximum(1 - a.clavicle_keep * smooth(P[:, 1], cl, cl + 0.06), (1 - smooth(np.abs(P[:, 0]), 0.45 * xs, 0.65 * xs)) * (1 - smooth(P[:, 1], cl + 0.04, cl + 0.08)))
    m1 = W[:, sa] * move[:, None]; W[:, sa] -= m1; W[:, sp2] += m1.sum(1)
    # 2. the ribcage rigid on Spine2 above --under
    spine = [ix[b] for b in ('Hips', 'Spine', 'Spine1')]
    rib = torso * smooth(P[:, 1], prm['under'] - 0.04, prm['under'])
    m2 = W[:, spine] * rib[:, None]; W[:, spine] -= m2; W[:, sp2] += m2.sum(1)
    # 3. the breasts on their bones
    br = torso * smooth(P[:, 2], prm['wall'], prm['wall'] + 0.03) * smooth(P[:, 1], prm['under'] - 0.02, prm['under'] + 0.01) \
        * (1 - smooth(P[:, 1], prm['top'] - 0.01, prm['top'] + 0.02)) * (np.abs(P[:, 0]) < prm['width'] + 0.02)
    left = smooth(P[:, 0], -0.015, 0.015)
    m3 = W[:, sp2] * br
    if not a.no_breasts:
        W[:, sp2] -= m3; W[:, ix['LeftBreast']] += m3 * left; W[:, ix['RightBreast']] += m3 * (1 - left)
    # back to four bones a Gaussian
    k = bd['bones'].shape[1]; top = np.argsort(-W, axis=1)[:, :k]; wt = np.take_along_axis(W, top, 1); wt /= np.maximum(wt.sum(1, keepdims=True), 1e-9)
    changed = np.abs(W - W0).sum(1) > 1e-4
    rep = {'body': str(B), 'gaussians': n, 'changed': int(changed.sum()), 'arm_radius_m': radius,
           'clavicle_to_chest': int((m1.sum(1) > 0.05).sum()), 'ribcage_to_chest': int((m2.sum(1) > 0.05).sum()),
           'on_breasts': int((m3 > 0.5).sum()), 'shoulder_arm_share_on_torso_before': round(float((W0[:, sa].sum(1) * torso).sum()), 1),
           'after': round(float((W[:, sa].sum(1) * torso).sum()), 1)}
    if a.plot:
        import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as plt
        pal = np.full((nb, 3), 0.85); pal[ix['Hips']] = [.5, .5, .5]; pal[ix['Spine']] = [.6, .35, .15]; pal[ix['Spine1']] = [1, .6, .1]
        pal[sp2] = [.6, .3, .9]; pal[ix['LeftBreast']] = [1, .3, .7]; pal[ix['RightBreast']] = [1, .55, .85]
        for i in sa:
            pal[i] = [.1, .55, .2] if 'Shoulder' in names[i] else [.3, .95, .4]
        for i, nm in enumerate(names):
            if 'Leg' in nm or 'Foot' in nm or 'Toe' in nm:
                pal[i] = [.9, .15, .15] if nm.startswith('Left') else [.2, .35, .95]
            if nm.startswith('Skirt'):
                pal[i] = [.95, .85, .1]
        m = (op > 0.25) & (P[:, 1] > J['Hips'][1] - 0.1) & (P[:, 1] < cl + 0.12) & (np.abs(P[:, 0]) < xs + 0.12)
        fig, ax = plt.subplots(1, 4, figsize=(20, 7), facecolor='k')
        for col, (WW, tag) in enumerate(((W0, 'before'), (W, 'after'))):
            c = np.clip(WW @ pal, 0, 1)
            for j, (h, dpt, flip) in enumerate(((0, 2, 1), (2, 0, 1))):
                A = ax[2 * col + j]; o = np.argsort(P[m, dpt] * flip)
                A.scatter(P[m, h][o], P[m, 1][o], c=c[m][o], s=3); A.set_facecolor('k'); A.set_aspect('equal'); A.set_title(f'{tag} {"front" if j == 0 else "side"}', color='w')
                A.tick_params(colors='w')
        plt.tight_layout(); plt.savefig(a.plot, dpi=60)
    if O.exists():
        shutil.rmtree(O)
    O.mkdir(parents=True)
    for p in B.iterdir():
        if p.is_file() and p.name != 'binding.npz':
            shutil.copy(p, O / p.name)
    bd['bones'] = top.astype(bd['bones'].dtype); bd['weights'] = wt.astype(bd['weights'].dtype)
    np.savez(O / 'binding.npz', **bd)
    (O / 'chest_bones.json').write_text(json.dumps(rep, indent=1) + '\n'); print('chest_bones:', json.dumps(rep))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter); sub = ap.add_subparsers(dest='cmd', required=True)
    r = sub.add_parser('rig'); r.add_argument('scaffold'); r.add_argument('out'); r.add_argument('--body', required=True); r.add_argument('--transform', required=True)
    r.add_argument('--under', type=float, required=True); r.add_argument('--top', type=float, required=True); r.add_argument('--wall', type=float, required=True)
    r.add_argument('--width', type=float, default=0.2)
    b = sub.add_parser('bind'); b.add_argument('body'); b.add_argument('out'); b.add_argument('--rig', required=True); b.add_argument('--transform', required=True)
    b.add_argument('--plot'); b.add_argument('--clavicle-keep', type=float, default=0.5)
    b.add_argument('--no-breasts', action='store_true'); b.add_argument('--under', type=float)
    a = ap.parse_args(); (cmd_rig if a.cmd == 'rig' else cmd_bind)(a)


if __name__ == '__main__':
    main()
