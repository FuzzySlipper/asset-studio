#!/usr/bin/env python3
"""Put a skinned splat body's hand joint at its wrist, where Meshy's auto-rig left it out on a held weapon.

    hand_wrist.py check BODY.glb [BODY.glb ...]          flag a hand joint far past the wrist (exit 1 when any is)
    hand_wrist.py propose BODY.glb SIDE                  a wrist to record for SIDE (Left or Right), from the body
    hand_wrist.py correct BODY.glb OUT.glb SIDE=X,Y,Z    move SIDE's hand joint to that wrist (bind space, metres)

Meshy's auto-rig puts a hand joint at the far end of what the hand holds when the figure keeps its own hands (no donor hand
transplant): the barbarian's RightHand sits on her axe head, 0.46 m from the elbow, not at her wrist 0.23 m from it
(rusty-dagger #11382; Patch on her guard idle, "that right arm weapon animation looks pretty rough"). The body bakes from that
rig (bound_to_glb.py aims each joint's frame at its child), so the forearm's frame points at the axe head: every clip swings
the real forearm about 60 degrees off its bone and turns the hand about the axe head.

A correction moves the hand joint to the recorded wrist and turns the forearm's bind frame by the least rotation that aims it
there (the hand's frame turns with it, keeping its turn from the forearm), rewriting both nodes and inverse binds. Then, for
every primitive on the skin (the splats, the core's or the hybrid's base mesh, the cards), the forearm's and hand's share of each
element's weight is split again by where it lies: within ARM of the forearm's segment it is the forearm's up to BAND short of the
wrist and the hand's BAND past it, blended between; what lies further from the segment past its middle (the held weapon) is the
hand's. The bake hard-split these on the old bone, so the hand owned the lower forearm and a forearm could own a hammer's shaft.
Other joints' weights stay. Running it again on its own output changes nothing.

The wrists are recorded per art pack character in wrists.json beside this file (propose suggests one: the other forearm's length
along the far end of this forearm's own Gaussians), and splat-people.py, splat-enemies.py and splat-hybrids.py apply them to
every body they write, so a rerun of any of them, or of the builds they take from, keeps the correction. check() runs there too:
a hand joint more than RATIO times the upper arm from the elbow, with no wrist recorded, stops the run.
"""
import argparse
import json
import struct
import sys
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation as Rot

WRISTS = Path(__file__).with_name('wrists.json')
PREFIX = 'mixamorig:'
# A forearm (elbow to hand joint) longer than this many mean upper arms holds its hand joint off the wrist. Every sound body on
# the Mixamo bones was at most 1.49 (townsperson 394's left); the four held-weapon figures 1.91 to 2.52 (rusty-dagger #11382).
RATIO = 1.6
ARM = 0.09     # metres from the forearm's segment that are the forearm's own (sleeves and bracers included)
BAND = 0.025   # metres either side of the wrist over which forearm and hand share the weight


def read(data):
    length = struct.unpack_from('<I', data, 12)[0]
    gltf = json.loads(data[20:20 + length])
    at = 20 + length
    return gltf, bytearray(data[at + 8:at + 8 + struct.unpack_from('<I', data, at)[0]])


def write(gltf, binary):
    text = json.dumps(gltf, separators=(',', ':')).encode()
    text += b' ' * (-len(text) % 4)
    binary = bytes(binary) + b'\0' * (-len(binary) % 4)
    return (struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(text) + 8 + len(binary))
            + struct.pack('<II', len(text), 0x4E4F534A) + text + struct.pack('<II', len(binary), 0x004E4942) + binary)


TYPES = {5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
WIDTH = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}


def view(gltf, binary, index):
    """An accessor as a writable array over the binary chunk (count x width), tightly packed or strided."""
    a = gltf['accessors'][index]
    v = gltf['bufferViews'][a['bufferView']]
    dtype, width = np.dtype(TYPES[a['componentType']]), WIDTH[a['type']]
    stride = v.get('byteStride') or dtype.itemsize * width
    return np.ndarray((a['count'], width), dtype, buffer=binary, offset=v.get('byteOffset', 0) + a.get('byteOffset', 0),
                      strides=(stride, dtype.itemsize))


class Body:
    """A skinned GLB's skin: joint names, bind matrices (bind space, from the inverse binds) and its skinned primitives."""

    def __init__(self, data):
        self.gltf, self.binary = read(data)
        skin = self.gltf['skins'][0]
        self.joints = skin['joints']
        self.names = [self.gltf['nodes'][j].get('name', '') for j in self.joints]
        self.ibm = view(self.gltf, self.binary, skin['inverseBindMatrices'])
        self.parent = {c: p for p, n in enumerate(self.gltf['nodes']) for c in n.get('children', [])}

    def has(self, *names):
        return all(PREFIX + n in self.names for n in names)

    def index(self, name):
        return self.names.index(PREFIX + name)

    def bind(self, name):
        return np.linalg.inv(self.ibm[self.index(name)].reshape(4, 4).T.astype(float))

    def at(self, name):
        return self.bind(name)[:3, 3]

    def primitives(self):
        for node in self.gltf['nodes']:
            if 'mesh' in node and 'skin' in node:
                for primitive in self.gltf['meshes'][node['mesh']]['primitives']:
                    yield primitive['attributes']

    def ratio(self, side):
        """SIDE's elbow to hand joint over the mean upper arm (shoulder to elbow) of both sides: one short upper arm (Fire
        Daedra creature-026's right) does not read as a long forearm."""
        upper = np.mean([np.linalg.norm(self.at(f'{s}ForeArm') - self.at(f'{s}Arm')) for s in ('Left', 'Right')])
        return float(np.linalg.norm(self.at(f'{side}Hand') - self.at(f'{side}ForeArm')) / upper)


def check(data, name, wrists):
    """The sides of a body whose hand joint is off its wrist with no wrist recorded, as messages."""
    body = Body(data)
    out = []
    for side in ('Left', 'Right'):
        if side in wrists or not body.has(*(f'{s}{j}' for s in ('Left', 'Right') for j in ('Arm', 'ForeArm', 'Hand'))):
            continue
        if (r := body.ratio(side)) > RATIO:
            out.append(f'{name}: its {side}Hand joint is {r:.2f} upper arms from the elbow (over {RATIO}): a hand joint off the '
                       f'wrist, as on a held weapon, swings the forearm off its bone in every clip. Record its wrist in '
                       f'{WRISTS.name} (hand_wrist.py propose)')
    return out


def turn_between(a, b):
    """The least rotation turning direction a onto direction b."""
    a, b = a / np.linalg.norm(a), b / np.linalg.norm(b)
    axis = np.cross(a, b)
    s = np.linalg.norm(axis)
    if s < 1e-9:
        return np.eye(3)
    return Rot.from_rotvec(axis / s * np.arctan2(s, float(a @ b))).as_matrix()


def correct(data, wrists):
    """DATA with each side's hand joint moved to its wrist (side -> bind-space point), its forearm re-aimed and the forearm
    and hand weights split again on the new bone. DATA unchanged when there is nothing to move."""
    body = Body(data)
    gltf, binary, nodes = body.gltf, body.binary, body.gltf['nodes']
    for side, wrist in wrists.items():
        wrist = np.asarray(wrist, float)
        arm, fore, hand = body.bind(f'{side}Arm'), body.bind(f'{side}ForeArm'), body.bind(f'{side}Hand')
        if np.linalg.norm(hand[:3, 3] - wrist) < 1e-4:   # already corrected
            continue
        elbow = fore[:3, 3]
        turn = turn_between(hand[:3, 3] - elbow, wrist - elbow)
        new_fore, new_hand = fore.copy(), hand.copy()
        new_fore[:3, :3] = turn @ fore[:3, :3]
        new_hand[:3, :3] = turn @ hand[:3, :3]
        new_hand[:3, 3] = wrist
        for name, parent, world in ((f'{side}ForeArm', arm, new_fore), (f'{side}Hand', new_fore, new_hand)):
            k = body.index(name)
            node = nodes[body.joints[k]]
            if node.get('scale', [1, 1, 1]) != [1, 1, 1] or 'matrix' in node:
                raise SystemExit(f'{PREFIX}{name} carries a scale or matrix: only translation and rotation nodes are moved here')
            local = np.linalg.inv(parent) @ world
            node['translation'] = [float(x) for x in local[:3, 3]]
            q = Rot.from_matrix(local[:3, :3]).as_quat()
            node['rotation'] = [float(x) for x in (q if q[3] >= 0 else -q)]
            body.ibm[k] = np.linalg.inv(world).T.reshape(16).astype(body.ibm.dtype)
        reweight(body, side, elbow, wrist)
    return write(gltf, binary)


def reweight(body, side, elbow, wrist):
    """Splits each element's forearm-and-hand weight again on the bone from ELBOW to WRIST (see the module doc)."""
    fore, hand = body.index(f'{side}ForeArm'), body.index(f'{side}Hand')
    gltf, binary = body.gltf, body.binary
    length = np.linalg.norm(wrist - elbow)
    axis = (wrist - elbow) / length
    for attributes in body.primitives():
        if 'JOINTS_0' not in attributes or 'WEIGHTS_0' not in attributes:
            continue
        joints, weights = view(gltf, binary, attributes['JOINTS_0']), view(gltf, binary, attributes['WEIGHTS_0'])
        accessor = gltf['accessors'][attributes['WEIGHTS_0']]
        scale = float(np.iinfo(weights.dtype).max) if accessor.get('normalized') else 1.0
        w = weights.astype(float) / scale
        j = joints.astype(int)
        share = (w * ((j == fore) | (j == hand))).sum(1)
        p = view(gltf, binary, attributes['POSITION']).astype(float)
        t = (p - elbow) @ axis
        radius = np.linalg.norm(p - elbow - np.outer(t, axis), axis=1)
        near = radius <= ARM
        moved = (share > 0) & (t > 0) & (near | (t > length / 2))
        fore_part = np.where(near, np.clip((length + BAND - t) / (2 * BAND), 0, 1), 0.0)
        for e in np.flatnonzero(moved):
            mix = {int(a): float(b) for a, b in zip(j[e], w[e]) if b > 0 and a not in (fore, hand)}
            mix[fore] = share[e] * fore_part[e]
            mix[hand] = share[e] * (1 - fore_part[e])
            top = sorted(((b, a) for a, b in mix.items() if b > 0), reverse=True)[:4]
            total = sum(b for b, _ in top)
            slots = [(a, b / total) for b, a in top] + [(0, 0.0)] * (4 - len(top))
            if scale == 1.0:
                weights[e] = [b for _, b in slots]
            else:
                q = np.floor(np.array([b for _, b in slots]) * scale + 0.5).astype(int)
                q[0] += int(scale) - q.sum()
                weights[e] = q
            joints[e] = [a for a, _ in slots]


def recorded(name):
    """The wrists recorded for art pack character NAME: side -> bind-space point."""
    return {side: point for side, point in json.loads(WRISTS.read_text()).get(name, {}).get('wrists', {}).items()}


def apply(path, name):
    """Corrects the body at PATH in place by NAME's recorded wrists, then checks it: the step the ship tools run on every body."""
    wrists = recorded(name)
    data = path.read_bytes()
    if wrists:
        data = correct(data, wrists)
        path.write_bytes(data)
    if problems := check(data, name, wrists):
        raise SystemExit('\n'.join(problems))


def propose(data, side):
    """A wrist for SIDE: the other forearm's length along the far end of this forearm's own Gaussians within 0.22 m of the elbow."""
    body = Body(data)
    other = 'Left' if side == 'Right' else 'Right'
    attributes = next(body.primitives())
    p = view(body.gltf, body.binary, attributes['POSITION']).astype(float)
    j = view(body.gltf, body.binary, attributes['JOINTS_0']).astype(int)
    w = view(body.gltf, body.binary, attributes['WEIGHTS_0']).astype(float)
    elbow = body.at(f'{side}ForeArm')
    heaviest = j[np.arange(len(j)), w.argmax(1)]
    d = np.linalg.norm(p - elbow, axis=1)
    own = (heaviest == body.index(f'{side}ForeArm')) & (d < 0.22)
    far = p[own][d[own] >= np.percentile(d[own], 85)].mean(0)
    length = np.linalg.norm(body.at(f'{other}Hand') - body.at(f'{other}ForeArm'))
    return elbow + length * (far - elbow) / np.linalg.norm(far - elbow)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='command', required=True)
    c = sub.add_parser('check'); c.add_argument('bodies', nargs='+', type=Path)
    p = sub.add_parser('propose'); p.add_argument('body', type=Path); p.add_argument('side', choices=('Left', 'Right'))
    k = sub.add_parser('correct'); k.add_argument('body', type=Path); k.add_argument('out', type=Path); k.add_argument('wrists', nargs='+')
    a = ap.parse_args()
    if a.command == 'check':
        problems = [m for body in a.bodies for m in check(body.read_bytes(), body.name, {})]
        print('\n'.join(problems) or f'{len(a.bodies)} bodies: every hand joint within {RATIO} upper arms of its elbow')
        sys.exit(1 if problems else 0)
    if a.command == 'propose':
        print(json.dumps([round(float(x), 3) for x in propose(a.body.read_bytes(), a.side)]))
        return
    wrists = {side: [float(x) for x in point.split(',')] for side, point in (w.split('=') for w in a.wrists)}
    a.out.write_bytes(correct(a.body.read_bytes(), wrists))


if __name__ == '__main__':
    main()
