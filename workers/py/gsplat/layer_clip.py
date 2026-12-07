#!/usr/bin/env python3
"""A base clip with some bones taken from another clip, softly (experiment, npc-468 2026-11-25).

    layer_clip.py BASE LAYER OUT [--weights 'RightShoulder=0.6,RightArm=1,RightForeArm=1,RightHand*=1'] [--hold mean|FRAME|rest|rig --rig RIG.glb] [--swing 0.2]

Patch (2026-11-25): the staff walk's feet turn oddly and it does not loop; "just use a known walk and then override it on the arm
carrying the staff". This bakes rusty-engine's clip-layer Override (animation-pose layer_clips: each joint's local rotation moved
toward the layer's by the layer weight times the joint's weight) into one clip, so the Workbench and the Engine play it as is.

BASE and LAYER are both Mixamo X Bot clips with the same bone names and local frames, in one of two forms, and OUT takes that form:
- clip JSON (fbx_clip_dump.mjs): the splat previews and bakes (retarget_clip.py). Masked bones get a new `local`, and `world_q` /
  `world_p` recomputed down the chain from the first unmasked parent.
- Mixamo GLB: the Engine fit and playback. The masked bones' rotation channels are replaced; the rest of the file is copied.

--hold: the layer's arm is not played through; it is held. `mean` (default) is each bone's average rotation over the layer clip, a
steady carry; a number is that frame; `rest` holds the bones at their rest rotation (LAYER may then be -), so a retargeted clip
leaves them in the character's own painted pose - a staff painted in hand stays as painted while the body walks (npc-467,
2026-11-25). That holds X Bot's rest, which retarget_clip.py first swings onto X Bot's bind direction, so for a character's own
painted arm use `rig` (clip JSON only): the held bones get the X Bot rotations that retarget_clip.py turns into the chest's own
turn for that rig (RIG.glb, the scaffold the clip will drive), so after the retarget the arm rides the chest exactly as painted;
the weights blend it with the base (RightShoulder 0.6 gives the shoulder some of the walk). --swing adds that fraction of the base's own swing on the masked bones (about the base's
average), so a held arm still moves a little with the walk. Weights: NAME=W, NAME may end in * (RightHand* is the hand and fingers);
the last match wins. Translation and scale stay the base's.
"""
import argparse, fnmatch, json, struct
from pathlib import Path
import numpy as np
from scipy.spatial.transform import Rotation as R


def weights_of(spec, names):
    out = {}
    rules = [(k.strip(), float(v)) for k, v in (x.split('=') for x in spec.split(',') if x.strip())]
    for n in names:
        for pat, w in rules:
            if fnmatch.fnmatchcase(n, pat):
                out[n] = w
    return {n: w for n, w in out.items() if w > 0}


def layered(base_q, layer_q, w, hold, swing, rest_q=None):
    """base_q [F,4] and layer_q [G,4] local rotations (xyzw) -> [F,4]; hold 'rest' takes rest_q [4] instead of the layer."""
    B = R.from_quat(base_q)
    if hold == 'rest':
        held = R.from_quat(rest_q)
    else:
        L = R.from_quat(layer_q); held = L.mean() if hold == 'mean' else L[int(hold) % len(L)]
    target = held
    if swing:
        bm = B.mean(); target = held * R.from_rotvec((bm.inv() * B).as_rotvec() * swing)
    else:
        target = R.from_quat(np.tile(held.as_quat(), (len(B), 1)))
    # slerp per frame by w (the engine's Override)
    rel = (B.inv() * target).as_rotvec()
    out = (B * R.from_rotvec(rel * w)).as_quat()
    # keep the sign continuous for linear interpolation in players
    for i in range(1, len(out)):
        if out[i] @ out[i - 1] < 0:
            out[i] = -out[i]
    return out


def hold_rig(base, W, a):
    """--hold rig: X Bot world rotations for the masked bones such that retarget_clip.py turns each into the turn of the rig's
    chest (the parent of the held side's shoulder), blended with the base by the weight; locals and world_p again after."""
    import sys
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from retarget_clip import load_rig, turns, REPO as RREPO
    rig = load_rig(a.rig); xbot = json.loads((RREPO / 'local/art/generated/people/dagger-characters/batches/xbot-bind.json').read_text())
    X, xr, xp, idx, source, S, order = turns(rig, xbot)
    short = lambda b: b['name'].split(':')[-1]
    bn = [short(b) for b in base['bones']]; par = [b['parent'] for b in base['bones']]
    held = [n for n in bn if n in W]
    side = 'Right' if any(n.startswith('Right') for n in held) else 'Left'
    chest_j = rig['parents'][idx[side + 'Shoulder']]; csrc = source[chest_j]
    rj = {source[j]: j for j in range(len(rig['names'])) if source[j] in W and rig['names'][j] == source[j]}
    for s_ in base['samples']:
        Wq = {n: R.from_quat(s_[i]['world_q']) for i, n in enumerate(bn)}
        Gc = Wq[csrc].as_matrix() @ xr[csrc].T @ S[chest_j]
        for i, n in enumerate(bn):
            if n not in W or n not in rj:
                continue
            tgt = R.from_matrix(Gc @ S[rj[n]].T @ xr[n])
            w = W[n]; mix = R.from_rotvec((Wq[n].inv() * tgt).as_rotvec() * w)
            s_[i]['world_q'] = (Wq[n] * mix).as_quat().tolist()
        for i, n in enumerate(bn):   # locals of the held bones from their (new) parents' worlds
            if n in W and par[i] >= 0:
                s_[i]['local'] = (R.from_quat(s_[par[i]]['world_q']).inv() * R.from_quat(s_[i]['world_q'])).as_quat().tolist()
    return {'held': sorted(rj), 'chest': csrc}


def do_json(a):
    base = json.loads(Path(a.base).read_text()); lay = base if a.hold in ('rest', 'rig') else json.loads(Path(a.layer).read_text())
    short = lambda b: b['name'].split(':')[-1]
    bn = [short(b) for b in base['bones']]; par = [b['parent'] for b in base['bones']]
    li = {}
    for i, b in enumerate(lay['bones']):
        li.setdefault(short(b), i)
    W = weights_of(a.weights, [n for n in bn if n in li])
    F = len(base['samples'])
    rigrep = None
    for j, n in enumerate(bn):
        if a.hold == 'rig':
            break
        if n not in W:
            continue
        bq = np.array([s[j]['local'] for s in base['samples']]); lq = np.array([s[li[n]]['local'] for s in lay['samples']])
        q = layered(bq, lq, W[n], a.hold, a.swing, base['bones'][j].get('rest_q'))
        for f in range(F):
            base['samples'][f][j]['local'] = q[f].tolist()
    if a.hold == 'rig':
        rigrep = hold_rig(base, W, a)
    # world_q / world_p again, parents first, for every bone under a masked one
    dirty = [False] * len(bn)
    for j in range(len(bn)):
        dirty[j] = bn[j] in W or (par[j] >= 0 and dirty[par[j]])
    s0 = base['samples'][0]
    off = {}   # each dirty bone's offset in its parent's world frame (rigid), from frame 0 of the original
    orig = json.loads(Path(a.base).read_text())['samples'][0]
    for j in range(len(bn)):
        if dirty[j] and par[j] >= 0:
            p = par[j]
            off[j] = R.from_quat(orig[p]['world_q']).inv().apply(np.subtract(orig[j]['world_p'], orig[p]['world_p']))
    for s in base['samples']:
        for j in range(len(bn)):
            if not dirty[j] or par[j] < 0:
                continue
            p = par[j]; Rp = R.from_quat(s[p]['world_q'])
            s[j]['world_q'] = (Rp * R.from_quat(s[j]['local'])).as_quat().tolist()
            s[j]['world_p'] = (np.asarray(s[p]['world_p']) + Rp.apply(off[j])).tolist()
    base['layered'] = {'base': str(a.base), 'layer': str(a.layer), 'weights': W, 'hold': a.hold, 'swing': a.swing, 'rig': a.rig, 'rig_hold': rigrep,
                       'note': 'layer_clip.py: the base with these bones held at the layer\'s pose (rusty-engine clip-layer Override, baked)'}
    Path(a.out).write_text(json.dumps(base))
    return {'form': 'json', 'frames': F, 'weights': W}


def rd(p):
    d = Path(p).read_bytes(); n = struct.unpack_from('<I', d, 12)[0]
    j = json.loads(d[20:20 + n]); bl = bytearray(d[28 + n:28 + n + struct.unpack_from('<I', d, 20 + n)[0]])
    return j, bl


def acc(g, bl, i):
    x = g['accessors'][i]; v = g['bufferViews'][x['bufferView']]
    k = {'SCALAR': 1, 'VEC3': 3, 'VEC4': 4}[x['type']]
    assert x['componentType'] == 5126
    o = v.get('byteOffset', 0) + x.get('byteOffset', 0); st = v.get('byteStride', 4 * k)
    raw = np.frombuffer(bytes(bl[o:o + st * (x['count'] - 1) + 4 * k]), np.uint8)
    return np.stack([np.frombuffer(raw[r * st:r * st + 4 * k].tobytes(), '<f4') for r in range(x['count'])]) if st != 4 * k else \
        np.frombuffer(bytes(bl[o:o + 4 * k * x['count']]), '<f4').reshape(-1, k)


def do_glb(a):
    g, bl = rd(a.base); h, hb = (g, bl) if a.hold == 'rest' else rd(a.layer)
    short = lambda n: (n or '').split(':')[-1]
    def rot_channels(doc, blob):
        an = doc['animations'][0]; out = {}
        for c in an['channels']:
            if c['target']['path'] == 'rotation':
                s = an['samplers'][c['sampler']]; nd = doc['nodes'][c['target']['node']]
                out[short(nd.get('name'))] = (s, acc(doc, blob, s['output']), nd.get('rotation', [0, 0, 0, 1]))
        return out
    bc, lc = rot_channels(g, bl), rot_channels(h, hb)
    W = weights_of(a.weights, [n for n in bc if n in lc])
    for n, w in W.items():
        s, bq, rq = bc[n]; q = layered(bq, lc[n][1], w, a.hold, a.swing, rq).astype('<f4')
        while len(bl) % 4:
            bl.append(0)
        g['bufferViews'].append({'buffer': 0, 'byteOffset': len(bl), 'byteLength': q.nbytes}); bl.extend(q.tobytes())
        g['accessors'].append({'bufferView': len(g['bufferViews']) - 1, 'componentType': 5126, 'count': len(q), 'type': 'VEC4'})
        s['output'] = len(g['accessors']) - 1
    while len(bl) % 4:
        bl.append(0)
    g['buffers'][0]['byteLength'] = len(bl)
    g.setdefault('asset', {}).setdefault('extras', {})['layered'] = {'base': Path(a.base).name, 'layer': Path(a.layer).name, 'weights': W,
                                                                      'hold': a.hold, 'swing': a.swing}
    t = json.dumps(g, separators=(',', ':')).encode(); t += b' ' * ((-len(t)) % 4)
    Path(a.out).write_bytes(b'glTF' + struct.pack('<II', 2, 28 + len(t) + len(bl)) + struct.pack('<I', len(t)) + b'JSON' + t +
                            struct.pack('<I', len(bl)) + b'BIN\0' + bytes(bl))
    return {'form': 'glb', 'weights': W}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('base'); ap.add_argument('layer'); ap.add_argument('out')
    ap.add_argument('--weights', default='RightShoulder=0.6,RightArm=1,RightForeArm=1,RightHand*=1')
    ap.add_argument('--hold', default='mean'); ap.add_argument('--swing', type=float, default=0.2); ap.add_argument('--rig')
    a = ap.parse_args()
    rep = do_glb(a) if a.base.endswith('.glb') else do_json(a)
    print(json.dumps({'out': a.out, **rep}))


if __name__ == '__main__':
    main()
