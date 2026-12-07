#!/usr/bin/env python3
"""Move a rig's wrist joints back to the body's wrists and rebind the hands to them: an edit of the rig and of binding.npz, no
new bake. Experiment (2026-12-02).

    wrist_move.py rig  SCAFFOLD.glb OUT.glb --body BODY_DIR --transform transform.json [--at L,R | --keep-wrist] [--elbow 0.53]
    wrist_move.py bind BODY_DIR OUT_DIR --rig OUT.glb --transform transform.json [--fade 0.012] [--elbow-fade 0.025]

Patch (2026-12-02, creature-029): "That arm is a bit weird". fit_rig.py puts the wrist where the traced arm's width across x drops
hardest; on 029's wide-A arms (running down at 45 degrees, fingers spread) that was past the thumb, 12 cm out from the wrist in the
middle of the palm. The thumb and the heel of the hand stayed on the forearm while the fingers followed the hand, so a turn of the
wrist in the walk pulled the hand into two smeared pieces.

rig    prints each forearm's radius profile (90th percentile distance of the opaque Gaussians from the elbow-to-wrist line, 2 cm
       slices from the elbow joint) and suggests the wrist: the last slice before the radius first rises 25% above the thinnest
       forearm slice so far (in from 6 cm past the elbow). --at L,R gives the wrists in metres from each elbow joint along that line
       instead. The Hand joint moves there (re-centred on its slice's Gaussians); its children keep their world positions.
       OUT.glb.json records old and new positions. --elbow F then moves the ForeArm joint to F of the way from the Arm joint to the
       wrist (re-centred the same way): on 029 the wrist move left the elbow 4.5 cm down the forearm and the arms bent below the
       elbow in the walk (Patch 2026-12-02: "her arms are still very warped"); 0.53 is a figure's own upper arm to forearm. --keep-wrist
       leaves the wrists where the rig has them (a second pass).
bind   for every Gaussian whose weight is mostly forearm and hand (over half) and within 12 cm of the forearm line, the
       forearm-and-hand share is shared again by its distance along the line from the new wrist: all forearm 1.2 cm inside it, all
       hand 1.2 cm past it (--fade); the upper arm and forearm likewise about the elbow (--elbow-fade). Other bones' shares stay, and so
       does a Gaussian with more than --keep-rigid of its weight on one bone (a weapon or shield made rigid: 015's axe and shield). OUT_DIR gets splat.npz unchanged, the new binding.npz, every other
       file copied, and wrist_move.json.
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
    t = np.clip((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t)


def frame(body, transform):
    sp = np.load(Path(body) / 'splat.npz'); T = json.loads(Path(transform).read_text())
    s, R, t = T['scale'], np.array(T['rotation']), np.array(T['translation'])
    return sp, (sp['means'].astype(np.float64) - t) @ R / s, 1 / (1 + np.exp(-sp['opacities'].reshape(-1)))


def cmd_rig(a):
    rig = load_rig(a.scaffold); names = list(rig['names']); J = {n: np.asarray(rig['bind'][i], float) for i, n in enumerate(names)}
    sp, P, op = frame(a.body, a.transform)
    doc, binary = glb_read(a.scaffold); sk = doc['skins'][0]; joints = sk['joints']
    parent = {ch: i for i, n in enumerate(doc['nodes']) for ch in n.get('children', [])}

    def world(i):
        return trs(doc['nodes'][i]) if i not in parent else world(parent[i]) @ trs(doc['nodes'][i])
    at = [float(x) for x in a.at.split(',')] if a.at else [None, None]
    acc = doc['accessors'][sk['inverseBindMatrices']]; view = doc['bufferViews'][acc['bufferView']]
    off = view.get('byteOffset', 0) + acc.get('byteOffset', 0)
    ibm = np.frombuffer(bytes(binary[off:off + 64 * acc['count']]), '<f4').reshape(-1, 16).copy()
    rep = {}
    for side, given in zip(('Left', 'Right'), at if not a.keep_wrist else []):
        e, h = J[side + 'ForeArm'], J[side + 'Hand']; d = h - e; L = float(np.linalg.norm(d)); d /= L
        u = (P - e) @ d; r = np.linalg.norm((P - e) - u[:, None] * d, axis=1); m = (op > 0.3) & (r < 0.1)
        prof = []
        for uu in np.arange(0.0, L + 0.08, 0.02):
            mm = m & (u >= uu) & (u < uu + 0.02)
            if mm.sum() > 8:
                prof.append((round(float(uu + 0.01), 3), round(float(np.percentile(r[mm], 90)), 4)))
        sug, low = None, np.inf
        for uu, rr in prof:
            if uu < 0.06:
                continue
            if rr > 1.25 * low:
                sug = round(uu - 0.02, 3); break
            low = min(low, rr)
        w = given if given is not None else sug
        if w is None:
            raise SystemExit(f'{side}: no wrist found in the profile {prof}; give --at')
        near = m & (np.abs(u - w) < 0.01) & (r < 0.05)
        pos = e + w * d
        if near.sum() > 10:
            c = P[near].mean(0); pos = c + ((e + w * d - c) @ d) * d   # the slice's centre, kept on the slice's plane
        hi = joints[names.index(side + 'Hand')]
        kids = {k: world(k) for k in doc['nodes'][hi].get('children', [])}
        local = np.linalg.inv(world(parent[hi])) @ np.r_[pos, 1.0]
        doc['nodes'][hi].pop('matrix', None); doc['nodes'][hi]['translation'] = [float(x) for x in local[:3]]
        for k, wk in kids.items():   # children stay where they were in the world
            nl = np.linalg.inv(world(hi)) @ wk; doc['nodes'][k].pop('matrix', None); doc['nodes'][k]['translation'] = [float(x) for x in nl[:3, 3]]
        rep[side] = {'profile_cm': [(uu, round(rr * 100, 1)) for uu, rr in prof], 'suggested_m': sug, 'used_m': w, 'old': [round(float(x), 4) for x in h],
                     'new': [round(float(x), 4) for x in pos], 'moved_m': round(float(np.linalg.norm(pos - h)), 3), 'forearm_m': round(L, 3)}
        print(side, json.dumps({k: v for k, v in rep[side].items() if k != 'profile_cm'}), 'profile', rep[side]['profile_cm'])
    if a.elbow:
        for side in ('Left', 'Right'):
            ai, fi, hi = (joints[names.index(side + b)] for b in ('Arm', 'ForeArm', 'Hand'))
            s0, w0 = world(ai)[:3, 3], world(hi)[:3, 3]; d = w0 - s0; L = float(np.linalg.norm(d)); d /= L; old = world(fi)[:3, 3].copy()
            pos = s0 + a.elbow * L * d; u = (P - s0) @ d; r = np.linalg.norm((P - s0) - u[:, None] * d, axis=1)
            near = (op > 0.3) & (np.abs(u - a.elbow * L) < 0.01) & (r < 0.06)
            if near.sum() > 10:
                c = P[near].mean(0); pos = c + ((pos - c) @ d) * d
            kids = {k: world(k) for k in doc['nodes'][fi].get('children', [])}
            local = np.linalg.inv(world(parent[fi])) @ np.r_[pos, 1.0]
            doc['nodes'][fi].pop('matrix', None); doc['nodes'][fi]['translation'] = [float(x) for x in local[:3]]
            for k, wk in kids.items():
                nl = np.linalg.inv(world(fi)) @ wk; doc['nodes'][k].pop('matrix', None); doc['nodes'][k]['translation'] = [float(x) for x in nl[:3, 3]]
            rep.setdefault(side, {})['elbow'] = {'fraction': a.elbow, 'old': [round(float(x), 4) for x in old], 'new': [round(float(x), 4) for x in pos],
                                                 'moved_m': round(float(np.linalg.norm(pos - old)), 3), 'shoulder_to_wrist_m': round(L, 3)}
            print(side, 'elbow', json.dumps(rep[side]['elbow']))
    for j, node in enumerate(joints):   # every joint's inverse bind from its (possibly moved) world matrix
        ibm[j] = np.linalg.inv(world(node)).T.reshape(-1)
    data = ibm.astype('<f4').tobytes(); binary += b'\0' * (-len(binary) % 4)
    doc['bufferViews'].append({'buffer': 0, 'byteOffset': len(binary), 'byteLength': len(data)}); binary += data
    doc['accessors'].append({'bufferView': len(doc['bufferViews']) - 1, 'componentType': 5126, 'count': len(joints), 'type': 'MAT4'})
    sk['inverseBindMatrices'] = len(doc['accessors']) - 1
    glb_write(a.out, doc, binary); Path(str(a.out) + '.json').write_text(json.dumps(rep, indent=1) + '\n')


def cmd_bind(a):
    B, O = Path(a.body), Path(a.out)
    rig = load_rig(a.rig); names = list(rig['names']); J = {n: np.asarray(rig['bind'][i], float) for i, n in enumerate(names)}
    sp, P, op = frame(B, a.transform); bd = dict(np.load(B / 'binding.npz')); n = len(P)
    nb = max(len(names), int(bd['bones'].max()) + 1)
    W = np.zeros((n, nb)); np.add.at(W, (np.repeat(np.arange(n), bd['bones'].shape[1]), bd['bones'].ravel()), bd['weights'].ravel().astype(float))
    W /= np.maximum(W.sum(1, keepdims=True), 1e-9); W0 = W.copy(); rep = {'body': str(B), 'gaussians': n}
    for side in ('Left', 'Right'):
        fa, ha = names.index(side + 'ForeArm'), names.index(side + 'Hand')
        e, h = J[side + 'ForeArm'], J[side + 'Hand']; d = (h - e) / np.linalg.norm(h - e)
        s = (P - h) @ d; r = np.linalg.norm((P - e) - ((P - e) @ d)[:, None] * d, axis=1)
        rigid = W0.max(1) > a.keep_rigid   # a weapon or shield bound wholly to one bone (rigid_weapon.py) keeps it
        both = W[:, fa] + W[:, ha]; sel = (both > 0.5) & (r < 0.12) & ~rigid
        hand = smooth(s, -a.fade, a.fade)
        W[sel, ha] = both[sel] * hand[sel]; W[sel, fa] = both[sel] * (1 - hand[sel])
        lead0, lead1 = W0[:, ha] > W0[:, fa], W[:, ha] > W[:, fa]
        rep[side] = {'rebound': int(sel.sum()), 'to_hand': int((sel & lead1 & ~lead0).sum()), 'to_forearm': int((sel & lead0 & ~lead1).sum())}
        ua = names.index(side + 'Arm'); s0 = J[side + 'Arm']; d1 = (e - s0) / np.linalg.norm(e - s0); db = d1 + d; db /= np.linalg.norm(db)
        se = (P - e) @ db; ra = np.minimum(np.linalg.norm((P - s0) - ((P - s0) @ d1)[:, None] * d1, axis=1), r)
        both = W[:, ua] + W[:, fa]; sel = (both > 0.5) & (ra < 0.12) & ~rigid
        fore = smooth(se, -a.elbow_fade, a.elbow_fade); l0 = W[:, fa] > W[:, ua]
        W[sel, fa] = both[sel] * fore[sel]; W[sel, ua] = both[sel] * (1 - fore[sel])
        rep[side]['elbow_rebound'] = int(sel.sum()); rep[side]['to_upper_arm'] = int((sel & l0 & ~(W[:, fa] > W[:, ua])).sum())
    k = bd['bones'].shape[1]; top = np.argsort(-W, axis=1)[:, :k]; wt = np.take_along_axis(W, top, 1); wt /= np.maximum(wt.sum(1, keepdims=True), 1e-9)
    if O.exists():
        shutil.rmtree(O)
    O.mkdir(parents=True)
    for p in B.iterdir():
        if p.is_file() and p.name != 'binding.npz':
            shutil.copy(p, O / p.name)
    bd['bones'] = top.astype(bd['bones'].dtype); bd['weights'] = wt.astype(bd['weights'].dtype); np.savez(O / 'binding.npz', **bd)
    (O / 'wrist_move.json').write_text(json.dumps(rep, indent=1) + '\n'); print('wrist_move:', json.dumps(rep))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter); sub = ap.add_subparsers(dest='cmd', required=True)
    r = sub.add_parser('rig'); r.add_argument('scaffold'); r.add_argument('out'); r.add_argument('--body', required=True); r.add_argument('--transform', required=True)
    r.add_argument('--at'); r.add_argument('--elbow', type=float); r.add_argument('--keep-wrist', action='store_true')
    b = sub.add_parser('bind'); b.add_argument('body'); b.add_argument('out'); b.add_argument('--rig', required=True); b.add_argument('--transform', required=True)
    b.add_argument('--fade', type=float, default=0.012); b.add_argument('--elbow-fade', type=float, default=0.025); b.add_argument('--keep-rigid', type=float, default=0.98)
    a = ap.parse_args(); (cmd_rig if a.cmd == 'rig' else cmd_bind)(a)


if __name__ == '__main__':
    main()
