"""hand_wrist.py on a small skinned body whose right hand joint sits out on a held weapon, as Meshy rigs one (rusty-dagger #11382).

    python3 -m unittest discover -s workers/py/gsplat_suite/scaffold -p 'test_*.py'
"""
import json
import unittest

import numpy as np
from scipy.spatial.transform import Rotation as Rot

import hand_wrist

# Hips, then each side's shoulder, elbow and hand joint, in bind space (metres). The right hand joint is 0.5 m past an elbow
# whose real wrist is 0.25 m straight below it: the weapon held forward from the wrist puts it 0.43 m ahead of the wrist.
ELBOW = np.array([-0.3, 1.1, 0.0])
WRIST = ELBOW + [0.0, -0.25, 0.0]
JOINTS = [('Hips', None, [0.0, 1.0, 0.0]),
          ('LeftArm', 'Hips', [0.2, 1.35, 0.0]), ('LeftForeArm', 'LeftArm', [0.3, 1.1, 0.0]), ('LeftHand', 'LeftForeArm', [0.3, 0.85, 0.0]),
          ('RightArm', 'Hips', [-0.2, 1.35, 0.0]), ('RightForeArm', 'RightArm', list(ELBOW)),
          ('RightHand', 'RightForeArm', list(WRIST + [0.0, 0.0, 0.43]))]
# Splats: (position, {joint: weight}), the weights as the bake hard-split them on the old bone.
SPLATS = [(ELBOW + [0.0, -0.1, 0.0], {'RightForeArm': 1.0}),            # mid forearm
          (ELBOW + [0.0, -0.21, 0.0], {'RightHand': 1.0}),              # low forearm the hand owned
          (WRIST + [0.0, -0.06, 0.0], {'RightHand': 1.0}),              # the hand
          (WRIST + [0.0, 0.0, 0.4], {'RightForeArm': 1.0}),             # the weapon's head, which the forearm owned
          (ELBOW + [0.0, 0.05, 0.0], {'RightForeArm': 0.5, 'RightArm': 0.5}),   # above the elbow: left alone
          (np.array([0.0, 1.2, 0.0]), {'Hips': 1.0})]


def body():
    """The GLB: one node per joint (translation from its parent, no rotation), a 'body' node with the skinned splats."""
    names = [n for n, _, _ in JOINTS]
    at = {n: np.array(p) for n, _, p in JOINTS}
    nodes = []
    for name, parent, _ in JOINTS:
        nodes.append({'name': f'mixamorig:{name}', 'translation': list(at[name] - (at[parent] if parent else 0)),
                      'children': [k for k, (_, p, _) in enumerate(JOINTS) if p == name]})
    nodes.append({'name': 'body', 'mesh': 0, 'skin': 0})
    positions = np.array([p for p, _ in SPLATS], np.float32)
    joints = np.zeros((len(SPLATS), 4), np.uint8)
    weights = np.zeros((len(SPLATS), 4), np.uint8)
    for e, (_, mix) in enumerate(SPLATS):
        for slot, (name, w) in enumerate(mix.items()):
            joints[e, slot], weights[e, slot] = names.index(name), round(w * 255)
    ibm = np.stack([np.linalg.inv(np.block([[np.eye(3), at[n][:, None]], [np.zeros((1, 3)), np.ones((1, 1))]])).T.reshape(16)
                    for n in names]).astype(np.float32)
    blobs = [positions.tobytes(), joints.tobytes(), weights.tobytes(), ibm.tobytes()]
    views, offset = [], 0
    for blob in blobs:
        views.append({'buffer': 0, 'byteOffset': offset, 'byteLength': len(blob)})
        offset += len(blob)
    gltf = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0, len(nodes) - 1]}], 'nodes': nodes,
            'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'JOINTS_0': 1, 'WEIGHTS_0': 2}, 'mode': 0}]}],
            'skins': [{'joints': list(range(len(names))), 'inverseBindMatrices': 3}], 'buffers': [{'byteLength': offset}],
            'bufferViews': views,
            'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(SPLATS), 'type': 'VEC3'},
                          {'bufferView': 1, 'componentType': 5121, 'count': len(SPLATS), 'type': 'VEC4'},
                          {'bufferView': 2, 'componentType': 5121, 'normalized': True, 'count': len(SPLATS), 'type': 'VEC4'},
                          {'bufferView': 3, 'componentType': 5126, 'count': len(names), 'type': 'MAT4'}]}
    return hand_wrist.write(gltf, bytearray(b''.join(blobs)))


def shares(data, element):
    """An element's weight by joint name."""
    b = hand_wrist.Body(data)
    a = next(b.primitives())
    j, w = hand_wrist.view(b.gltf, b.binary, a['JOINTS_0']), hand_wrist.view(b.gltf, b.binary, a['WEIGHTS_0'])
    return {b.names[int(k)].split(':')[1]: int(v) / 255 for k, v in zip(j[element], w[element]) if v}


class HandWristTest(unittest.TestCase):
    def test_check_flags_a_hand_joint_off_the_wrist_until_one_is_recorded(self):
        problems = hand_wrist.check(body(), 'npc-test', {})
        self.assertEqual(1, len(problems))
        self.assertIn('RightHand', problems[0])
        self.assertEqual([], hand_wrist.check(body(), 'npc-test', {'Right': list(WRIST)}))

    def test_correction_puts_the_hand_at_the_wrist_on_a_forearm_aimed_at_it(self):
        fixed = hand_wrist.correct(body(), {'Right': list(WRIST)})
        b = hand_wrist.Body(fixed)
        np.testing.assert_allclose(b.at('RightHand'), WRIST, atol=1e-6)
        down = b.bind('RightForeArm')[:3, :3] @ b.bind('RightForeArm')[:3, :3].T
        np.testing.assert_allclose(down, np.eye(3), atol=1e-6)
        self.assertEqual([], hand_wrist.check(fixed, 'npc-test', {}))
        # The nodes agree with the inverse binds: each joint's bind is its parent's times its own translation and rotation.
        nodes = b.gltf['nodes']
        for name, parent in (('RightForeArm', 'RightArm'), ('RightHand', 'RightForeArm')):
            node = nodes[b.joints[b.index(name)]]
            local = np.eye(4)
            local[:3, :3] = Rot.from_quat(node['rotation']).as_matrix()
            local[:3, 3] = node['translation']
            np.testing.assert_allclose(b.bind(parent) @ local, b.bind(name), atol=1e-6)
        # A pose turning the forearm keeps the hand joint on the forearm's line, 0.25 m from the elbow.
        self.assertAlmostEqual(0.25, float(np.linalg.norm(nodes[b.joints[b.index('RightHand')]]['translation'])), places=5)

    def test_weights_split_again_on_the_new_bone(self):
        fixed = hand_wrist.correct(body(), {'Right': list(WRIST)})
        self.assertEqual({'RightForeArm': 1.0}, shares(fixed, 0))
        self.assertEqual({'RightForeArm': 1.0}, shares(fixed, 1))
        self.assertEqual({'RightHand': 1.0}, shares(fixed, 2))
        self.assertEqual({'RightHand': 1.0}, shares(fixed, 3))
        self.assertEqual(shares(body(), 4), shares(fixed, 4))
        self.assertEqual({'Hips': 1.0}, shares(fixed, 5))

    def test_a_second_correction_changes_nothing(self):
        once = hand_wrist.correct(body(), {'Right': list(WRIST)})
        self.assertEqual(once, hand_wrist.correct(once, {'Right': list(WRIST)}))


if __name__ == '__main__':
    unittest.main()
