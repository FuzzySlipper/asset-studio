#!/usr/bin/env python3
"""Write a non-humanoid creature as the Engine's skinned splat GLB on its own skeleton, and its clips as clip packs.

    creature_to_glb.py FINAL_DIR OUT_DIR ID [--surface SURFACE.npz] [--joints JOINTS.json] [--shade SHADE.json]

FINAL_DIR is a creature's 09-game/bound/final/ as `static-npc ship` files it: the Workbench playable that asset-pipeline's
creature_playable.py writes (character.json naming the body .vsplat and scaffold.glb, the creature's rig in metres with its mesh
and clips). Those rigs are the creature's own (hand-placed chains, flyer and anymove rigs, Tripo's), not the 22 Mixamo bones
bound_to_glb.py maps, so this keeps them as they are (Patch 2026-12-01: test the creatures in game).

Writes into OUT_DIR:
- ID.glb: the body. Every rig joint under its own name, in the rig's depth-first order (the .vsplat joints block's order), its
  rest from the rig's nodes, inverse binds from those rests; the Gaussians in the .vsplat's space (the rig's bind space: +Y up,
  metres, the creature facing +Z as the Workbench plays it), moved level so the body's middle (the middle of its Gaussians'
  1st to 99th percentiles across and along) stands over the origin: the game draws a creature at its actor's place and turns it
  about there, so a long-necked one whose rig sits back would swing round its hips off its actor (Dragonling 040, #11348). Layout, encodings and the read-back checks are vsplat_to_glb.py's
  (posing the rest skin reproduces the .vsplat; per-joint weight totals). asset.extras.creature lists the clips.
- ID-CLIP.glb for each clip in character.json (a creature has one, `walking`): a clip pack as the art pack's and static_clips.py's
  are: the same joints, a skin over them and one animation named CLIP, no mesh. Rotation and translation channels are copied from
  the rig's animation as authored (the rig's own metres: no k or A fit); scale channels are dropped. The Engine binds it with
  AssociateAnimationClipPackByJointNames.
- ID.glb.json: the checks.

--joints (the creature's work/actions/joints.json, which `static-npc ship` passes when it is there) adds joints the rig lacks and
moves Gaussians' weights onto them or onto other joints, for a part the rig glued to the wrong bone (#11377: the centaur's spear
and arms rode its torso, the wraith's blade its head, the sabertooth's jaw its skull):

    {"about": "...",
     "joints": [{"name": "spear", "parent": "neck2", "at": [X, Y, Z]}, ...],      # after the rig's, its rest turned as its parent's
     "weights": [{"to": "spear", "boxes": [[[X0, Y0, Z0], [X1, Y1, Z1]], ...], "from": ["neck2"], "feather": 0.04}, ...]}

Places are the .vsplat's (the rig's bind space, before the body is moved level). A rule takes the Gaussians inside any of its
boxes whose strongest joint is one of `from` (any joint when it is absent), all the way within the box and easing to none
over `feather` metres inside its faces; each keeps the rest of its weights in proportion. A rule with `copy` (as
{"x": X}) moves copies instead, wholly onto `to` and placed at the coordinates it names, and leaves the Gaussians it took
alone; with `thinner` (as {"y": SIGMA}) only those whose spread along each axis it names is under SIGMA metres, and with
`lighter` only those whose red, green and blue sum above it. The centaur's spear takes a copy of the shaft the generation
painted on its flank and tail, set out on the shaft's line, and not the coat strokes or black hair that cross it (#11383).
The clips name the new joints like any other (creature_actions.py); a clip that does not leaves them at their rest under
their parent.

--shade (the creature's work/actions/shade.json, which `static-npc ship` passes too) darkens Gaussians a clip turns to the
camera that the generation left sparse and speckled, as the bear's belly when it rears (#11383): each rule takes Gaussians by
boxes, `from` and `feather` as a weights rule does and moves their colour `by` of the way to `toward`, less by the feather:

    {"about": "...", "shade": [{"boxes": [[[X0, Y0, Z0], [X1, Y1, Z1]], ...], "feather": 0.1, "toward": [R, G, B], "by": 0.8}, ...]}

`toward` "around" instead takes each Gaussian's colour from its `near` (8) nearest Gaussians the rule leaves alone whose
strongest joint is one of `donors` (`from` when absent), weighted by inverse square distance so the fill keeps the
gradient across it: for paint the generation laid on a surface where a part lay against it, as the spear shaft drawn along
the centaur's flank and tail, which stayed on the body once the spear thrust (#11383).

Refuses a rig whose joints or the nodes above them carry a scale away from 1 (the clip's translations would be in other units)
or a transform above the top joint, and a skin with more than one top joint or over 256 joints.
"""
import argparse
import json
import os
import struct
import sys
from pathlib import Path

import numpy as np
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation as Rot

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'gsplat'))
from retarget_clip import read_glb                                            # noqa: E402
import vsplat_to_glb as V                                                     # noqa: E402

ARRAY_BUFFER = 34962


def depth_first(doc, joints):
    at = {node: k for k, node in enumerate(joints)}; out = []

    def visit(n):
        if n in at:
            out.append(at[n])
        for c in doc['nodes'][n].get('children', []):
            visit(c)
    for r in doc['scenes'][doc.get('scene', 0)]['nodes']:
        visit(r)
    return out


def creature_skin(v, rig):
    doc, acc = read_glb(rig); sk = doc['skins'][0]; joints = sk['joints']
    if len(joints) > 256:
        raise SystemExit(f'{rig}: {len(joints)} joints; a splat primitive indexes at most 256')
    order = depth_first(doc, joints); jn = [joints[k] for k in order]
    names = [doc['nodes'][j]['name'] for j in jn]
    if len(set(names)) != len(names):
        raise SystemExit(f'{rig}: joint names repeat')
    if len(names) != len(v['joints']):
        raise SystemExit(f"{rig}: {len(names)} joints, the .vsplat's joints block {len(v['joints'])}")
    parent_of = {c: p for p, n in enumerate(doc['nodes']) for c in n.get('children', [])}
    for i, n in enumerate(doc['nodes']):
        s = n.get('scale', [1, 1, 1])
        if (i in jn or any(i == a for j in jn for a in ancestors(j, parent_of))) and np.abs(np.asarray(s) - 1).max() > 1e-3:
            raise SystemExit(f"{rig}: node {n.get('name')} has scale {s}")
        if 'matrix' in n:
            raise SystemExit(f"{rig}: node {n.get('name')} has a matrix")
    tops = [k for k, j in enumerate(jn) if parent_of.get(j) not in jn]
    if tops != [0]:
        raise SystemExit(f'{rig}: top joints {[names[k] for k in tops]}; one is needed')
    for a in ancestors(jn[0], parent_of):
        n = doc['nodes'][a]
        if any(not np.allclose(n.get(k, d), d, atol=1e-6) for k, d in (('translation', [0, 0, 0]), ('rotation', [0, 0, 0, 1]))):
            raise SystemExit(f"{rig}: {n.get('name')} above the top joint is not identity")
    parents = [jn.index(parent_of[j]) if k else -1 for k, j in enumerate(jn)]
    T = [np.asarray(doc['nodes'][j].get('translation', [0, 0, 0]), float) for j in jn]
    Q = [np.asarray(doc['nodes'][j].get('rotation', [0, 0, 0, 1]), float) for j in jn]
    Q = [q / np.linalg.norm(q) for q in Q]
    world = []
    for k in range(len(jn)):
        m = V.matrix(Q[k], T[k]); world.append(m if parents[k] < 0 else world[parents[k]] @ m)
    world = np.array(world)
    bind = np.linalg.inv(acc(sk['inverseBindMatrices']).reshape(-1, 4, 4).transpose(0, 2, 1))[order]
    err_bind = float(np.abs(world[:, :3, 3] - bind[:, :3, 3]).max())
    err_vs = float(np.abs(world[:, :3, 3] - v['joints']).max())
    if err_bind > 1e-4 or err_vs > 1e-4:
        raise SystemExit(f'{rig}: node rests differ from the inverse binds by {err_bind:.2e} m, from the .vsplat joints by {err_vs:.2e} m')
    return {'names': names, 'parents': parents, 'translation': T, 'rotation': Q, 'world': world,
            'character_rotation': np.array([0.0, 0.0, 0.0, 1.0]), 'bind_turn': Rot.identity(), 'feet': (), 'rig': 'creature',
            'bone_to_joint': {b: b for b in range(len(names))}, 'nodes': jn, 'doc': doc, 'acc': acc}


def edit_joints(v, skin, spec):
    """Adds spec's joints to the skin and moves weights onto them (see --joints); returns how many Gaussians each rule moved."""
    for j in spec.get('joints', []):
        if j['name'] in skin['names']:
            raise SystemExit(f"--joints: the rig already has {j['name']}")
        p = skin['names'].index(j['parent'])
        world_p = skin['world'][p]
        local = np.linalg.inv(world_p) @ np.append(np.asarray(j['at'], float), 1.0)
        k = len(skin['names'])
        skin['names'].append(j['name']); skin['parents'].append(p); skin['nodes'].append(None)
        skin['translation'].append(local[:3]); skin['rotation'].append(np.array([0.0, 0.0, 0.0, 1.0]))
        m = world_p.copy(); m[:3, 3] = j['at']
        skin['world'] = np.concatenate([skin['world'], m[None]])
        skin['bone_to_joint'][k] = k
        v['joints'] = np.vstack([v['joints'], np.asarray(j['at'], float)])
    bones, W = v['bones'].copy(), v['weights'].astype(np.float64)
    moved = {}
    for rule in spec.get('weights', []):
        k = skin['names'].index(rule['to'])
        share = box_share(v['position'], bones, W, skin, rule)
        hit = share > 0
        if 'copy' in rule:
            if 'thinner' in rule:
                turn = Rot.from_quat(v['quat_xyzw']).as_matrix()
                spread = np.einsum('nij,nj,nij->ni', turn, np.exp(2 * np.asarray(v['log_scale'])), turn) ** .5
                for axis, most in rule['thinner'].items():
                    hit &= spread[:, 'xyz'.index(axis)] < most
            if 'lighter' in rule:
                hit &= np.asarray(v['color'], np.int64)[:, :3].sum(1) > rule['lighter']
            rows, n = np.flatnonzero(hit), len(bones)
            for key, column in v.items():
                if key not in ('joints', 'bones', 'weights') and isinstance(column, np.ndarray) and len(column) == n:
                    v[key] = np.concatenate([column, column[rows]])
            for axis, at in rule['copy'].items():
                v['position'][n:, 'xyz'.index(axis)] = at
            bones = np.concatenate([bones, np.full((len(rows), bones.shape[1]), k)])
            W = np.concatenate([W, np.tile([255.0] + [0.0] * (W.shape[1] - 1), (len(rows), 1))])
            v['n'] = n + len(rows)
            moved[rule['to']] = moved.get(rule['to'], 0) + len(rows)
            continue
        W[hit] *= (1 - share[hit])[:, None]
        have = bones[hit] == k
        slot = np.where(have.any(1), have.argmax(1), W[hit].argmin(1))
        rows = np.flatnonzero(hit)
        # a slot taken for the new joint passes its weight to the strongest other slot first
        give = np.where(have.any(1), 0.0, W[rows, slot])
        W[rows, slot] -= give
        strongest = W[rows].argmax(1)
        W[rows, strongest] += give
        bones[rows, slot] = k
        W[rows, slot] += share[hit] * 255
        moved[rule['to']] = moved.get(rule['to'], 0) + int(hit.sum())
    W = np.rint(W).astype(np.int64)
    top = W.argmax(1)
    W[np.arange(len(W)), top] += 255 - W.sum(1)
    v['bones'], v['weights'] = bones, W
    return moved


def box_share(position, bones, W, skin, rule):
    """How far each Gaussian is inside rule's boxes (1 deeper than its feather, 0 outside), none whose strongest joint is not in its `from`."""
    position = np.asarray(position)
    share = np.zeros(len(position))
    feather = float(rule.get('feather', 0))
    for lo, hi in rule['boxes']:
        inside = np.minimum(position - np.asarray(lo, float), np.asarray(hi, float) - position).min(1)
        share = np.maximum(share, np.clip(inside / feather, 0, 1) if feather > 0 else (inside >= 0).astype(float))
    if 'from' in rule:
        strongest = bones[np.arange(len(bones)), W.argmax(1)]
        share *= np.isin(strongest, [skin['names'].index(n) for n in rule['from']])
    return share


def shade(v, skin, spec):
    """Recolours the Gaussians spec's rules take (see --shade); returns how many each rule touched."""
    colour = np.asarray(v['color'], np.float64)
    touched = []
    position = np.asarray(v['position'])
    for rule in spec['shade']:
        share = box_share(position, v['bones'], v['weights'], skin, rule)
        if rule['toward'] == 'around':
            strongest = v['bones'][np.arange(len(position)), v['weights'].argmax(1)]
            donors = (share == 0) & np.isin(strongest, [skin['names'].index(n) for n in rule.get('donors', rule['from'])])
            dist, near = cKDTree(position[donors]).query(position, range(1, int(rule.get('near', 8)) + 1))
            weight = 1 / np.maximum(dist, 1e-3) ** 2
            toward = (colour[donors][near] * weight[..., None]).sum(1) / weight.sum(1)[:, None]
        else:
            toward = np.asarray(rule['toward'], np.float64)
        colour += (share * float(rule['by']))[:, None] * (toward - colour)
        touched.append(int((share > 0).sum()))
    v['color'] = np.rint(colour).astype(np.asarray(v['color']).dtype)
    return touched


def recentre(v, skin):
    """Moves the body, its joints and the top joint's rest level so the middle of its Gaussians stands over the origin; returns
    the move (the clips' top-joint translations take it too)."""
    position = np.asarray(v['position'])
    middle = (np.percentile(position, 1, axis=0) + np.percentile(position, 99, axis=0)) / 2
    shift = np.array([-middle[0], 0.0, -middle[2]])
    v['position'] = position + shift
    v['joints'] = np.asarray(v['joints']) + shift
    skin['translation'][0] = skin['translation'][0] + shift
    skin['world'][:, :3, 3] += shift
    return shift


def ancestors(j, parent_of):
    out = []
    while j in parent_of:
        j = parent_of[j]; out.append(j)
    return out


def clip_pack(skin, clip, rig_raw, shift):
    """A GLB with the body's joints (names, rests, inverse binds), a skin, and the rig's animation CLIP's rotation and translation
    channels on those joints; no mesh."""
    doc = skin['doc']; an = next((a for a in doc['animations'] if a['name'] == clip), None)
    if an is None:
        raise SystemExit(f"no animation {clip} in the rig ({[a['name'] for a in doc['animations']]})")
    jl, = struct.unpack_from('<I', rig_raw, 12); blob_in = rig_raw[20 + jl + 8:]
    out = {'asset': {'version': '2.0', 'generator': 'rusty-dagger creature_to_glb.py', 'extras': {'clip': clip}},
           'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [], 'skins': [], 'animations': [],
           'accessors': [], 'bufferViews': [], 'buffers': []}
    blob = bytearray()

    def put(raw, target=None):
        while len(blob) % 4:
            blob.append(0)
        e = {'buffer': 0, 'byteOffset': len(blob), 'byteLength': len(raw)}
        if target:
            e['target'] = target
        out['bufferViews'].append(e); blob.extend(raw); return len(out['bufferViews']) - 1

    def copy_acc(i, offset=None):
        a = dict(doc['accessors'][i]); v = doc['bufferViews'][a['bufferView']]
        width = {'SCALAR': 1, 'VEC3': 3, 'VEC4': 4}[a['type']]
        if a['componentType'] != 5126 or v.get('byteStride') not in (None, 4 * width):
            raise SystemExit(f'animation accessor {i}: only tightly packed floats are copied')
        start = v.get('byteOffset', 0) + a.get('byteOffset', 0)
        raw = bytes(blob_in[start:start + a['count'] * width * 4])
        if offset is not None:
            values = np.frombuffer(raw, np.float32).reshape(-1, 3) + np.asarray(offset, np.float32)
            raw = values.astype(np.float32).tobytes()
            a['min'], a['max'] = [float(x) for x in values.min(0)], [float(x) for x in values.max(0)]
        a['bufferView'] = put(raw); a.pop('byteOffset', None)
        out['accessors'].append(a); return len(out['accessors']) - 1

    first = 1
    out['nodes'].append({'name': 'character', 'children': [first]})
    kids = [[] for _ in skin['names']]
    for i, p in enumerate(skin['parents']):
        if p >= 0:
            kids[p].append(first + i)
    for i, name in enumerate(skin['names']):
        n = {'name': name, 'translation': [float(x) for x in skin['translation'][i]], 'rotation': [float(x) for x in skin['rotation'][i]]}
        if kids[i]:
            n['children'] = kids[i]
        out['nodes'].append(n)
    ibm = np.array([np.linalg.inv(w) for w in skin['world']]).transpose(0, 2, 1).reshape(-1, 16).astype(np.float32)
    out['accessors'].append({'bufferView': put(ibm.tobytes()), 'componentType': 5126, 'count': len(ibm), 'type': 'MAT4'})
    out['skins'].append({'name': 'body', 'joints': [first + i for i in range(len(skin['names']))], 'skeleton': first,
                         'inverseBindMatrices': len(out['accessors']) - 1})
    to_new = {j: first + k for k, j in enumerate(skin['nodes'])}
    samplers, channels, seen = [], [], {}
    for ch in an['channels']:
        node, path = ch['target'].get('node'), ch['target']['path']
        if node not in to_new or path not in ('rotation', 'translation'):
            continue
        s = an['samplers'][ch['sampler']]
        # The top joint's translations carry the body: they move with it.
        moved = path == 'translation' and node == skin['nodes'][0]
        key = (s['input'], s['output'], s.get('interpolation', 'LINEAR'), moved)
        if key not in seen:
            samplers.append({'input': copy_acc(s['input']), 'output': copy_acc(s['output'], shift if moved else None),
                             'interpolation': key[2]}); seen[key] = len(samplers) - 1
        channels.append({'sampler': seen[key], 'target': {'node': to_new[node], 'path': path}})
    out['animations'].append({'name': clip, 'samplers': samplers, 'channels': channels})
    while len(blob) % 4:
        blob.append(0)
    out['buffers'].append({'byteLength': len(blob)})
    text = json.dumps(out, separators=(',', ':')).encode(); text += b' ' * ((-len(text)) % 4)
    total = 12 + 8 + len(text) + 8 + len(blob)
    data = (b'glTF' + struct.pack('<II', 2, total) + struct.pack('<I', len(text)) + b'JSON' + text
            + struct.pack('<I', len(blob)) + b'BIN\0' + bytes(blob))
    times = [doc['accessors'][s_['input']].get('max', [0])[0] for s_ in an['samplers']]
    rep = {'clip': clip, 'channels': len(channels), 'rotation': sum(c['target']['path'] == 'rotation' for c in channels),
           'translation': sum(c['target']['path'] == 'translation' for c in channels), 'seconds': round(float(max(times)), 3),
           'animated_joints': len({c['target']['node'] for c in channels}), 'bytes': len(data)}
    return data, rep


def check_pack(data, skin):
    """Read the pack back: the same joint names, parents and rests as the body; its IBMs the inverses of those rests."""
    mj, = struct.unpack_from('<I', data, 12); doc = json.loads(data[20:20 + mj])
    assert 'meshes' not in doc and len(doc['skins']) == 1 and len(doc['animations']) == 1
    names = [doc['nodes'][j]['name'] for j in doc['skins'][0]['joints']]
    assert names == skin['names'], 'pack joints differ from the body'
    for k, j in enumerate(doc['skins'][0]['joints']):
        n = doc['nodes'][j]
        assert np.allclose(n['translation'], skin['translation'][k], atol=1e-6) and np.allclose(n['rotation'], skin['rotation'][k], atol=1e-6)
    return True


def write(path, data):
    tmp = str(path) + '.part'
    with open(tmp, 'wb') as f:
        f.write(data)
    os.replace(tmp, path)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('final', type=Path); ap.add_argument('out', type=Path); ap.add_argument('id')
    ap.add_argument('--surface', help="splat_surface_normals.py's npz for this .vsplat: adds _NORMAL and _ALBEDO")
    ap.add_argument('--joints', type=Path, help='joints to add and weights to move (see above): the creature\'s work/actions/joints.json')
    ap.add_argument('--shade', type=Path, help='Gaussians to recolour (see above): the creature\'s work/actions/shade.json')
    a = ap.parse_args()
    man = json.loads((a.final / 'character.json').read_text())
    vs = a.final / man['body']; rig = a.final / man['rig']
    v = V.read_vsplat(str(vs))
    if a.surface:
        V.read_surface(a.surface, v)
    skin = creature_skin(v, rig)
    moved = edit_joints(v, skin, json.loads(a.joints.read_text())) if a.joints else {}
    shaded = shade(v, skin, json.loads(a.shade.read_text())) if a.shade else []
    shift = recentre(v, skin)
    clips = {name: c.get('animation', name) for name, c in man.get('clips', {}).items()}
    extras = {'source': vs.name, 'rig': 'creature', 'from_rig': f'the creature\'s own rig ({len(skin["names"])} joints: {", ".join(skin["names"][:6])}...)',
              'splats': int(v['n']), 'spec': 'rusty-engine docs/splat-characters.md (a skinned splat GLB names its rig: its skin\'s joints)',
              'creature': {'clips': {name: f'{a.id}-{name}.glb' for name in clips}, 'note': 'play these clip packs (by joint names); Mixamo clips do not fit this rig'}}
    data = V.build_glb(skin, V.splat_attributes(v, skin), extras)
    report = V.check(data, v, skin, len(skin['names']))
    a.out.mkdir(parents=True, exist_ok=True)
    write(a.out / f'{a.id}.glb', data)
    report.update({'out': str(a.out / f'{a.id}.glb'), 'bytes': len(data), 'rig': 'creature', 'joint_names': skin['names'], 'clips': {},
                   'recentred_m': [round(float(x), 4) for x in shift]})
    if a.joints:
        report['joints_edited'] = {'from': str(a.joints), 'added': [j['name'] for j in json.loads(a.joints.read_text()).get('joints', [])],
                                   'moved_gaussians': moved}
    if a.shade:
        report['shaded'] = {'from': str(a.shade), 'gaussians': shaded}
    raw = rig.read_bytes()
    for name, anim in clips.items():
        pdata, prep = clip_pack(skin, anim, raw, shift)
        check_pack(pdata, skin)
        write(a.out / f'{a.id}-{name}.glb', pdata)
        report['clips'][name] = dict(prep, file=f'{a.id}-{name}.glb')
    (a.out / f'{a.id}.glb.json').write_text(json.dumps(report, indent=1) + '\n')
    print(json.dumps({k: report[k] for k in ('joints', 'splats', 'bytes', 'sole_y', 'rest_position_max_error_m', 'ibm_identity_max_error', 'recentred_m',
                                             'clips')}, indent=1))


if __name__ == '__main__':
    main()
