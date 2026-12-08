"""creature_actions.py's chains: a flail hung from the posed hand swings and settles (rusty-dagger #11378).

    python3 -m unittest discover -s workers/py/gsplat_suite/scaffold -p 'test_*.py'
"""
import json
import struct
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation as Rot

sys.path.insert(0, str(Path(__file__).resolve().parent))
import creature_actions   # noqa: E402
from creature_perch import accessor, read_glb   # noqa: E402

# A hand a metre up, and a flail drawn pointing up out of it: the chain must hang it down.
NODES = [{'name': 'mixamorig:Hips', 'translation': [0, 1, 0], 'children': [1]},
         {'name': 'mixamorig:RightHand', 'translation': [0.3, 0, 0], 'children': [2]},
         {'name': 'Flail_0', 'translation': [0, 0.1, 0], 'children': [3]},
         {'name': 'Flail_1', 'translation': [0, 0.25, 0]}]
CHAIN = {'links': ['Flail_0', 'Flail_1'], 'weight': 0.2, 'damping': 1.5}


def walking_pack(folder):
    """A clip pack of NODES holding still: one skin, one clip, no mesh."""
    blob = np.concatenate([np.tile(np.eye(4, dtype=np.float32).ravel(), 4), [0, 1], [0, 0, 0, 1, 0, 0, 0, 1]]).astype('<f4').tobytes()
    doc = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': NODES,
           'skins': [{'joints': [0, 1, 2, 3], 'inverseBindMatrices': 0}],
           'animations': [{'name': 'walking', 'samplers': [{'input': 1, 'output': 2}], 'channels': [{'sampler': 0, 'target': {'node': 0, 'path': 'rotation'}}]}],
           'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': 4, 'type': 'MAT4'},
                         {'bufferView': 1, 'componentType': 5126, 'count': 2, 'type': 'SCALAR', 'min': [0], 'max': [1]},
                         {'bufferView': 2, 'componentType': 5126, 'count': 2, 'type': 'VEC4'}],
           'bufferViews': [{'buffer': 0, 'byteOffset': 0, 'byteLength': 256}, {'buffer': 0, 'byteOffset': 256, 'byteLength': 8},
                           {'buffer': 0, 'byteOffset': 264, 'byteLength': 32}],
           'buffers': [{'byteLength': len(blob)}]}
    text = json.dumps(doc).encode(); text += b' ' * (-len(text) % 4)
    path = folder / 'walking.glb'
    path.write_bytes(b'glTF' + struct.pack('<II', 2, 28 + len(text) + len(blob)) + struct.pack('<I', len(text)) + b'JSON' + text
                     + struct.pack('<I', len(blob)) + b'BIN\0' + blob)
    return path


def rods(data):
    """Per frame, the world direction from Flail_0 to Flail_1 in a made clip, and the clip's Flail_0 keys."""
    import tempfile
    with tempfile.NamedTemporaryFile(suffix='.glb') as f:
        f.write(data); f.flush()
        doc, blob = read_glb(f.name)
    clip = doc['animations'][0]
    keyed = {(c['target']['node'], c['target']['path']): accessor(doc, blob, clip['samplers'][c['sampler']]['output']) for c in clip['channels']}
    frames = len(keyed[(2, 'rotation')])

    def turn(n):
        return Rot.from_quat(keyed[(n, 'rotation')]) if (n, 'rotation') in keyed else Rot.from_quat(np.repeat([[0, 0, 0, 1.0]], frames, 0))

    up = turn(0) * turn(1) * turn(2)
    return up.apply([0, 1.0, 0]), keyed[(2, 'rotation')]


def from_down(direction):
    return np.degrees(np.arccos(np.clip(-direction[:, 1], -1, 1)))


class ChainTests(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.folder = Path(tempfile.mkdtemp())
        self.walking = walking_pack(self.folder)

    def test_a_flail_hangs_from_the_hand_trails_a_strike_and_settles(self):
        spec = {'base': 'rest', 'chains': [CHAIN],
                'attack': {'seconds': 1.5, 'moves': [['Hips', 'x', [[0.25, 0.6], [0.5, -0.4]]]]}}
        data, _ = creature_actions.packs(self.walking, spec)['attack']
        angle = from_down(rods(data)[0])
        self.assertLess(angle[0], 2, 'drawn pointing up, it starts hanging down')
        self.assertGreater(angle.max(), 15, 'it trails the hand as the strike moves it')
        self.assertLess(angle[-1], 2, 'it eases back to hanging still')

    def test_a_looping_clip_swings_it_without_a_seam(self):
        spec = {'base': 'rest', 'chains': [CHAIN],
                'idle': {'seconds': 2, 'loop': True, 'waves': [['Hips', 'y', 25, 1, 0]]}}
        data, _ = creature_actions.packs(self.walking, spec)['idle']
        direction, keys = rods(data)
        self.assertGreater(from_down(direction).max(), 2, 'turning the body swings it')
        self.assertTrue(np.allclose(keys[0], keys[-1], atol=1e-6))

    def test_a_wave_on_a_link_sways_it_about_where_it_hangs(self):
        still = {'base': 'rest', 'chains': [CHAIN], 'idle': {'seconds': 2, 'loop': True, 'waves': []}}
        swayed = {'base': 'rest', 'chains': [CHAIN], 'idle': {'seconds': 2, 'loop': True, 'waves': [['Flail_0', 'x', 10, 1, 0.25]]}}
        hanging = from_down(rods(creature_actions.packs(self.walking, still)['idle'][0])[0])
        swaying = from_down(rods(creature_actions.packs(self.walking, swayed)['idle'][0])[0])
        self.assertLess(hanging.max(), 1)
        self.assertAlmostEqual(swaying.max(), 10, delta=1)

    def test_a_link_must_hang_from_the_one_before(self):
        spec = {'base': 'rest', 'chains': [dict(CHAIN, links=['Flail_1', 'Flail_0'])], 'hurt': {'seconds': 1, 'keys': []}}
        with self.assertRaises(SystemExit):
            creature_actions.packs(self.walking, spec)


if __name__ == '__main__':
    unittest.main()
