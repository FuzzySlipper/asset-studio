#!/usr/bin/env python3
"""Make a perching flyer's floor rest, take-off and landing clip packs from its wing-beat clip pack (rusty-dagger #11353).

    creature_perch.py WALKING.glb SPEC.json OUT_DIR ID

The giant bat, the harpy and the imp fly in place in their `walking` clip (a wing beat) and, since Patch's go-ahead on
2026-12-02, land when they have rested a while with no target in sight and take off again to pursue. Their rigs carry
wings and legs, so on the floor they stand on their rest legs with their wings folded. SPEC.json says how, per creature:

    {"fold": [["shoulder_L", "z", -60], ["forewing_L", "y", 70], ...],   # turns about a world axis at a bone, degrees
     "breathe": [["chest", "x", 2]],                                    # optional waves on the folded pose
     "plant": [{"chain": ["thigh_L", "shin_L", "foot_L"], "like": ["thigh_R", "shin_R", "foot_R"], "lower": 0.05, "pole": "own"}],  # optional
     "perch_seconds": 4, "breaths": 2,                                  # the rest's length, and its breaths in it
     "take_off_seconds": 0.8, "landing_seconds": 1.0}

A fold or breath on a left bone (`_L`, `Left`) turns its right mirror too, mirrored across the body (an axis (x, y, z)
turns as (x, -y, -z) on the other side). Writes into OUT_DIR, as clip packs on the walking pack's joints (rests, skin and
inverse binds as creature_to_glb.py writes them):
- ID-perching.glb (`perching`): the folded pose on the rest, breathing, looping.
- ID-take-off.glb (`take-off`): from the folded pose into the beat, eased in over take_off_seconds as the beat runs.
- ID-landing.glb (`landing`): from the beat into the folded pose, eased out over landing_seconds.
and lists them in OUT_DIR's ID.glb.json clips, where ready.json takes a final's clips from. Run it again after
creature_to_glb.py rewrites a creature's GLB, since that writes the report anew and the packs follow its walk.
A world turn at a bone is put in its own frame through its parent's rest (creature_actions.py's way), so a bent chain turns the
same world way. A leg drawn raised in flight (the harpy's tucked left leg, the imp's bent right one) is planted to stand as
its other leg does, so both feet are on the floor (Patch, 2026-12-02); see plant().
"""
import argparse
import json
import math
import struct
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation as Rot, Slerp

FPS = 24
AXES = {'x': np.array([1.0, 0, 0]), 'y': np.array([0, 1.0, 0]), 'z': np.array([0, 0, 1.0])}


def read_glb(path):
    raw = Path(path).read_bytes()
    jl, = struct.unpack_from('<I', raw, 12)
    doc = json.loads(raw[20:20 + jl])
    return doc, raw[20 + jl + 8:]


def accessor(doc, blob, i):
    a = doc['accessors'][i]; v = doc['bufferViews'][a['bufferView']]
    width = {'SCALAR': 1, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}[a['type']]
    start = v.get('byteOffset', 0) + a.get('byteOffset', 0)
    return np.frombuffer(blob[start:start + a['count'] * width * 4], dtype=np.float32).reshape(a['count'], width)


def mirror(name):
    if name.endswith('_L'):
        return name[:-2] + '_R'
    return name.replace('Left', 'Right') if 'Left' in name else None


def mirrored(entries):
    out = list(entries)
    for bone, axis, degrees, *rest in entries:
        other = mirror(bone)
        if other:
            # x -> -x reflects an axial vector (x, y, z) to (x, -y, -z): a turn about y or z goes the other way.
            out.append([other, axis, degrees if axis == 'x' else -degrees, *rest])
    return out


def sampler_values(doc, blob, sampler, times):
    t = accessor(doc, blob, sampler['input']).ravel()
    v = accessor(doc, blob, sampler['output'])
    step = sampler.get('interpolation', 'LINEAR') == 'STEP'
    span = float(t[-1])
    out = []
    for at in times:
        at = at % span if span > 0 else 0.0
        i = int(np.clip(np.searchsorted(t, at, side='right') - 1, 0, len(t) - 1))
        if step or i == len(t) - 1 or t[i + 1] <= t[i]:
            out.append(v[i]); continue
        f = float(np.clip((at - t[i]) / (t[i + 1] - t[i]), 0, 1))
        if v.shape[1] == 4:
            out.append(Slerp([0, 1], Rot.from_quat([v[i], v[i + 1]]))([f]).as_quat()[0])
        else:
            out.append(v[i] * (1 - f) + v[i + 1] * f)
    return np.array(out)


def ease(x):
    x = np.clip(x, 0, 1)
    return x * x * (3 - 2 * x)


def plant(entries, nodes, parent, node, world):
    """
    Each planted leg's local rotations on the floor: its chain (hip, knee, ankle, then any foot bones) stands as the leg it
    is `like` does, mirrored across the body between their hips. A two-bone reach puts its ankle at the other ankle's
    mirror, the knee bending toward the other knee's mirror, keeping its own bone lengths (the farthest it reaches when
    the mirror is beyond them), and each bone after the ankle points as the other's mirror does. A bone's direction is
    towards its child joint, or its own +Y (the glTF armature's bone axis) for the last.
    """
    def matrix(n):
        m = np.eye(4)
        m[:3, :3] = Rot.from_quat(nodes[n].get('rotation', [0, 0, 0, 1])).as_matrix()
        m[:3, 3] = nodes[n].get('translation', [0, 0, 0])
        return matrix(parent[n]) @ m if n in parent else m

    def head(n):
        return matrix(n)[:3, 3]

    def directions(chain):
        out = [head(chain[i + 1]) - head(chain[i]) for i in range(len(chain) - 1)]
        return out + [world(chain[-1]).apply([0, 1, 0])]

    def align(a, b):
        a, b = a / np.linalg.norm(a), b / np.linalg.norm(b)
        axis = np.cross(a, b); s = np.linalg.norm(axis); c = float(np.clip(np.dot(a, b), -1, 1))
        return Rot.identity() if s < 1e-9 else Rot.from_rotvec(axis / s * math.atan2(s, c))

    out = {}
    for entry in entries:
        chain = [node(b) for b in entry['chain']]
        like = [node(b) for b in entry['like']]
        if len(chain) != len(like) or len(chain) < 3:
            raise SystemExit(f'plant {entry["chain"]}: a chain of hip, knee, ankle and any foot bones, as long as the leg it is like')
        x0 = (head(chain[0])[0] + head(like[0])[0]) / 2
        mirror = lambda p: np.array([2 * x0 - p[0], p[1], p[2]])          # noqa: E731
        flip = lambda d: np.array([-d[0], d[1], d[2]])                       # noqa: E731
        hip, a, b = head(chain[0]), np.linalg.norm(head(chain[1]) - head(chain[0])), np.linalg.norm(head(chain[2]) - head(chain[1]))
        # `lower` sets the ankle that much below the mirror, for a drawn leg whose foot hangs shorter than the other's.
        # The knee bends toward the other knee's mirror, or with `"pole": "own"` toward this leg's own drawn knee: a leg that
        # hangs near straight gives no plane to bend in, and the harpy's then bent backwards (Patch, 2026-12-02).
        ankle = mirror(head(like[2])) - [0, entry.get('lower', 0.0), 0]
        pole = head(chain[1]) if entry.get('pole') == 'own' else mirror(head(like[1]))
        reach = ankle - hip; d = min(np.linalg.norm(reach), (a + b) * 0.999)
        u = reach / np.linalg.norm(reach)
        v = (pole - hip) - np.dot(pole - hip, u) * u; v /= np.linalg.norm(v)
        cos_hip = np.clip((a * a + d * d - b * b) / (2 * a * d), -1, 1)
        knee = hip + a * (cos_hip * u + math.sqrt(1 - cos_hip * cos_hip) * v)
        ankle = hip + d * u
        wanted = [knee - hip, ankle - knee] + [flip(dd) for dd in directions(like)[2:]]
        rest = directions(chain)
        carried = Rot.identity()                      # the turn the chain above has given this bone
        up_new = world(parent[chain[0]])
        for n, r, w in zip(chain, rest, wanted):
            new_world = align(carried.apply(r), w) * carried * world(n)
            out[n] = (up_new.inv() * new_world).as_quat()
            carried = new_world * world(n).inv()
            up_new = new_world
    return out


def packs(walking, spec):
    doc, blob = read_glb(walking)
    if len(doc.get('skins', [])) != 1 or 'meshes' in doc or len(doc.get('animations', [])) != 1:
        raise SystemExit(f'{walking}: not a clip pack (one skin, one animation, no mesh)')
    nodes = doc['nodes']
    parent = {c: n for n, node in enumerate(nodes) for c in node.get('children', [])}
    by_name = {node.get('name'): n for n, node in enumerate(nodes)}

    def node(bone):
        found = by_name.get(bone, by_name.get(f'mixamorig:{bone}'))
        if found is None:
            raise SystemExit(f'{walking}: no joint {bone}')
        return found

    def world(n):
        r = Rot.from_quat(nodes[n].get('rotation', [0, 0, 0, 1]))
        return world(parent[n]) * r if n in parent else r

    def local_turn(n, turn):
        """A world turn at node n, put in its own frame: parent^-1 * turn * parent * rest."""
        up = world(parent[n]) if n in parent else Rot.identity()
        return up.inv() * turn * up * Rot.from_quat(nodes[n].get('rotation', [0, 0, 0, 1]))

    walk = doc['animations'][0]
    walk_seconds = max(float(accessor(doc, blob, s['input']).max()) for s in walk['samplers'])
    beat = {}
    for ch in walk['channels']:
        beat[(ch['target']['node'], ch['target']['path'])] = walk['samplers'][ch['sampler']]
    folds = {}
    for bone, axis, degrees in mirrored(spec['fold']):
        folds.setdefault(node(bone), []).append(Rot.from_rotvec(AXES[axis] * math.radians(degrees)))
    breaths = mirrored(spec.get('breathe', []))
    planted = plant(spec.get('plant', []), nodes, parent, node, world)

    def perch(n, t):
        """Node n's rotation in the folded pose at times t (breathing), as quaternions."""
        if n in planted:
            return np.repeat([planted[n]], len(t), 0)
        turn = Rot.identity()
        for r in folds.get(n, []):
            turn = r * turn
        q = []
        for at in t:
            extra = Rot.identity()
            for bone, axis, degrees in breaths:
                if node(bone) == n:
                    extra = Rot.from_rotvec(AXES[axis] * math.radians(degrees) * math.sin(2 * math.pi * spec.get('breaths', 2) * at
                                                                                         / spec['perch_seconds'])) * extra
            q.append(local_turn(n, extra * turn).as_quat())
        return np.array(q)

    moved = sorted({n for n, _ in beat} | set(folds) | {node(b) for b, *_ in breaths} | set(planted))
    rest_t = {n: np.array(nodes[n].get('translation', [0, 0, 0]), float) for n in moved}

    def clip(name, seconds, weight, beat_time):
        frames = int(round(seconds * FPS)) + 1
        t = np.arange(frames) / FPS
        w = weight(t)
        tracks = {}
        for n in moved:
            folded = perch(n, t if name == 'perching' else np.zeros(frames))
            if name == 'perching':
                tracks[(n, 'rotation')] = folded
                continue
            flying = sampler_values(doc, blob, beat[(n, 'rotation')], beat_time(t)) if (n, 'rotation') in beat \
                else np.repeat([nodes[n].get('rotation', [0, 0, 0, 1])], frames, 0)
            q = np.array([Slerp([0, 1], Rot.from_quat([a, b]))([k]).as_quat()[0] for a, b, k in zip(folded, flying, w)])
            tracks[(n, 'rotation')] = q
            if (n, 'translation') in beat:
                fly_t = sampler_values(doc, blob, beat[(n, 'translation')], beat_time(t))
                tracks[(n, 'translation')] = rest_t[n] * (1 - w[:, None]) + fly_t * w[:, None]
        if name == 'perching':
            for key, q in tracks.items():
                q[-1] = q[0]
        return write(doc, blob, name, t, tracks, walking)

    return {
        'perching': clip('perching', spec['perch_seconds'], lambda t: np.zeros(len(t)), lambda t: t),
        'take-off': clip('take-off', spec['take_off_seconds'], lambda t: ease(t / spec['take_off_seconds']), lambda t: t),
        # landing runs the beat on from where its take-off would end, and folds out of it
        'landing': clip('landing', spec['landing_seconds'], lambda t: 1 - ease(t / spec['landing_seconds']), lambda t: t),
    }


def write(doc, blob, name, t, tracks, walking, by='creature_perch.py'):
    out_blob = bytearray()
    views, accessors = [], []

    def put(array, kind, minmax=False):
        while len(out_blob) % 4:
            out_blob.append(0)
        array = np.ascontiguousarray(array, dtype=np.float32)
        raw = array.tobytes()
        views.append({'buffer': 0, 'byteOffset': len(out_blob), 'byteLength': len(raw)})
        out_blob.extend(raw)
        a = {'bufferView': len(views) - 1, 'componentType': 5126, 'count': len(array), 'type': kind}
        if minmax:
            flat = array.reshape(len(array), -1)
            a |= {'min': [float(x) for x in flat.min(0)], 'max': [float(x) for x in flat.max(0)]}
        accessors.append(a)
        return len(accessors) - 1

    skin = dict(doc['skins'][0])
    skin['inverseBindMatrices'] = put(accessor(doc, blob, skin['inverseBindMatrices']), 'MAT4')
    times = put(t, 'SCALAR', minmax=True)
    samplers, channels = [], []
    for (n, path), values in sorted(tracks.items()):
        if path == 'rotation':
            values = values.copy(); values[values[:, 3] < 0] *= -1
        samplers.append({'input': times, 'output': put(values, 'VEC4' if path == 'rotation' else 'VEC3', minmax=path == 'translation'),
                         'interpolation': 'LINEAR'})
        channels.append({'sampler': len(samplers) - 1, 'target': {'node': n, 'path': path}})
    out = {'asset': {'version': '2.0', 'generator': f'rusty-dagger {by}', 'extras': {'clip': name, 'from': Path(walking).name}},
           'scene': doc.get('scene', 0), 'scenes': doc['scenes'], 'nodes': doc['nodes'], 'skins': [skin],
           'animations': [{'name': name, 'samplers': samplers, 'channels': channels}],
           'accessors': accessors, 'bufferViews': views, 'buffers': [{'byteLength': 0}]}
    while len(out_blob) % 4:
        out_blob.append(0)
    out['buffers'][0]['byteLength'] = len(out_blob)
    text = json.dumps(out, separators=(',', ':')).encode(); text += b' ' * ((-len(text)) % 4)
    total = 12 + 8 + len(text) + 8 + len(out_blob)
    return (b'glTF' + struct.pack('<II', 2, total) + struct.pack('<I', len(text)) + b'JSON' + text
            + struct.pack('<I', len(out_blob)) + b'BIN\0' + bytes(out_blob))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('walking', type=Path); ap.add_argument('spec', type=Path); ap.add_argument('out', type=Path); ap.add_argument('id')
    a = ap.parse_args()
    spec = json.loads(a.spec.read_text())
    a.out.mkdir(parents=True, exist_ok=True)
    made = packs(a.walking, spec)
    for name, data in made.items():
        path = a.out / f'{a.id}-{name}.glb'
        path.write_bytes(data)
        print(f'{path}: {name}, {len(data)} bytes')
    # The final's clips are the ones its GLB report lists (character/page.py builds ready.json's `clips` from it).
    report = a.out / f'{a.id}.glb.json'
    if report.exists():
        rep = json.loads(report.read_text())
        rep.setdefault('clips', {}).update({name: {'clip': name, 'file': f'{a.id}-{name}.glb', 'bytes': len(data), 'by': 'creature_perch.py'}
                                            for name, data in made.items()})
        report.write_text(json.dumps(rep, indent=1) + '\n')


if __name__ == '__main__':
    main()
