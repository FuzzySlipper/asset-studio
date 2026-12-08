#!/usr/bin/env python3
"""strike_marks: where in a strike clip the swing coils and where it makes contact, as fractions of the clip.

The game plays an enemy's strike to its rhythm's beats (wind-up, hold, release, recovery: rusty-dagger #11473), so it
warps the clip: start to coil over the wind-up, a breath past the coil over the hold, coil to contact over the release, the
rest over the recovery (WorldRpg.Kit StrikePlayback). This finds the two marks from the clip's own motion. It poses every
joint at 120 Hz and smooths each joint's speed over 50 ms; the striking joint is the most impulsive (peak over mean speed)
of those that travel at least 30% as far as the one that travels furthest, so a hand or a jaw rather than a hip that sways
all clip long. Contact is where that joint slows to 35% of its peak after the peak, and the coil is the stillest point
before the peak, walking back while its speed keeps falling.

    strike_marks.py GLB              print a clip's marks as JSON
    strike_marks.py --payload        state the marks on every strike clip in the art pack's splatEnemies section (the
                                     shared ones and each own-rig creature's), from local/data/animations.rpak

splat-enemies.py states a strike clip's marks as it writes the clip; --payload remeasures them all after this changes.
"""
import json
import struct
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[5]
PAYLOAD = ROOT / 'content/worldrpg/packs/daggerfall.art-replacements/payload.json'
CONTAINER = ROOT / 'local/data/animations.rpak'
# The clips an enemy strikes in melee by (DaggerfallEnemySplatSwitch); a cast and a shot are not timed to a rhythm.
STRIKES = ('attack-sword', 'attack-sword-2', 'attack-melee', 'attack-melee-2')
RATE = 120
SMOOTH_SECONDS = .05
TRAVEL_SHARE = .3
CONTACT_SHARE = .35


def read_glb(data):
    length = struct.unpack_from('<I', data, 12)[0]
    gltf = json.loads(data[20:20 + length])
    at = 20 + length
    return gltf, data[at + 8:at + 8 + struct.unpack_from('<I', data, at)[0]]


def accessor(gltf, binary, index):
    a = gltf['accessors'][index]
    view = gltf['bufferViews'][a['bufferView']]
    width = {'SCALAR': 1, 'VEC3': 3, 'VEC4': 4}[a['type']]
    start = view.get('byteOffset', 0) + a.get('byteOffset', 0)
    values = np.frombuffer(binary, np.float32, a['count'] * width, start)
    return values.reshape(a['count'], width) if width > 1 else values


def quat_matrix(q):
    x, y, z, w = q[..., 0], q[..., 1], q[..., 2], q[..., 3]
    m = np.empty(q.shape[:-1] + (3, 3))
    m[..., 0, 0] = 1 - 2 * (y * y + z * z); m[..., 0, 1] = 2 * (x * y - z * w); m[..., 0, 2] = 2 * (x * z + y * w)
    m[..., 1, 0] = 2 * (x * y + z * w); m[..., 1, 1] = 1 - 2 * (x * x + z * z); m[..., 1, 2] = 2 * (y * z - x * w)
    m[..., 2, 0] = 2 * (x * z - y * w); m[..., 2, 1] = 2 * (y * z + x * w); m[..., 2, 2] = 1 - 2 * (x * x + y * y)
    return m


def sample(times, values, at, rotation):
    if len(times) == 1:
        return np.repeat(values[:1], len(at), 0)
    i = np.clip(np.searchsorted(times, at) - 1, 0, len(times) - 2)
    t0, t1 = times[i], times[i + 1]
    f = np.clip((at - t0) / np.maximum(t1 - t0, 1e-9), 0, 1)[:, None]
    a, b = values[i], values[i + 1]
    if rotation:
        b = np.where((np.sum(a * b, 1) < 0)[:, None], -b, b)
        q = a * (1 - f) + b * f
        return q / np.linalg.norm(q, axis=1, keepdims=True)
    return a * (1 - f) + b * f


def joint_positions(gltf, binary):
    """The clip's sample times and every skin joint's world position at each."""
    anim = gltf['animations'][0]
    end = max(accessor(gltf, binary, s['input']).max() for s in anim['samplers'])
    at = np.linspace(0, end, max(2, int(end * RATE) + 1))
    nodes = gltf['nodes']
    local_r = {i: np.repeat(np.array([n.get('rotation', [0, 0, 0, 1])], float), len(at), 0) for i, n in enumerate(nodes)}
    local_t = {i: np.repeat(np.array([n.get('translation', [0, 0, 0])], float), len(at), 0) for i, n in enumerate(nodes)}
    for channel in anim['channels']:
        sampler = anim['samplers'][channel['sampler']]
        node, path = channel['target'].get('node'), channel['target']['path']
        if node is None or path not in ('rotation', 'translation'):
            continue
        values = accessor(gltf, binary, sampler['output']).astype(float)
        (local_r if path == 'rotation' else local_t)[node] = sample(accessor(gltf, binary, sampler['input']), values, at, path == 'rotation')
    parent = {c: i for i, n in enumerate(nodes) for c in n.get('children', [])}
    world = {}

    def solve(i):
        if i not in world:
            r, t = quat_matrix(local_r[i]), local_t[i]
            if i in parent:
                pr, pt = solve(parent[i])
                r, t = pr @ r, pt + np.einsum('nij,nj->ni', pr, t)
            world[i] = (r, t)
        return world[i]
    joints = gltf['skins'][0]['joints'] if gltf.get('skins') else list(range(len(nodes)))
    return at, np.stack([solve(j)[1] for j in joints], 1)


def marks(glb):
    """The clip's coil and contact, as fractions of it, from its GLB bytes."""
    at, positions = joint_positions(*read_glb(glb))
    scale = np.ptp(positions[0], axis=0).max() or 1
    speed = np.linalg.norm(np.diff(positions, axis=0), axis=2) / np.diff(at)[:, None] / scale
    window = max(1, int(round(SMOOTH_SECONDS / np.diff(at).mean())))
    smooth = np.apply_along_axis(lambda column: np.convolve(column, np.ones(window) / window, 'same'), 0, speed)
    travel = smooth.sum(0)
    impulse = np.where(travel >= TRAVEL_SHARE * travel.max(), smooth.max(0) / np.maximum(smooth.mean(0), 1e-9), 0)
    lead = smooth[:, int(impulse.argmax())]
    peak = int(lead.argmax())
    coil = peak
    while coil > 0 and lead[coil - 1] <= lead[coil]:
        coil -= 1
    contact = peak
    while contact < len(lead) - 1 and lead[contact] > CONTACT_SHARE * lead[peak]:
        contact += 1
    if coil >= contact:
        raise ValueError(f'the clip coils at sample {coil} but makes contact at {contact}')
    return {'coil': round(coil / len(lead), 3), 'contact': round(contact / len(lead), 3)}


def state_payload():
    data = CONTAINER.read_bytes()
    held = {e['path']: data[e['offset']:e['offset'] + e['byteLength']] for e in json.loads(data[data.rindex(b'{"entries"'):])['entries']}
    payload = json.loads(PAYLOAD.read_text())
    section = payload['artReplacements']['splatEnemies']
    owners = [('shared', section['clips'])] + [(cid, character.get('clips', {})) for cid, character in section['characters'].items()]
    for owner, clips in owners:
        for name in STRIKES:
            if name in clips:
                clips[name]['strike'] = marks(held[clips[name]['path']])
                print(f'{owner} {name}: coil {clips[name]["strike"]["coil"]:.3f} contact {clips[name]["strike"]["contact"]:.3f}')
    PAYLOAD.write_text(json.dumps(payload, indent=1, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    if sys.argv[1:] == ['--payload']:
        state_payload()
    elif len(sys.argv) == 2:
        print(json.dumps(marks(Path(sys.argv[1]).read_bytes())))
    else:
        raise SystemExit(__doc__)
