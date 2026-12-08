"""creature_to_glb.py's copy weights rules and "around" shade rules on a few Gaussians (#11383)."""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from creature_to_glb import edit_joints, shade  # noqa: E402


def body():
    """Five Gaussians on 'flank' along x = -0.4 at y 0, 1, 2, 3, 4 and one on 'spear'; the one at y 2 is long in z, thin in y."""
    n = 6
    position = np.array([[-0.4, y, 0.0] for y in range(5)] + [[-0.6, 2.0, 0.0]])
    log_scale = np.log(np.full((n, 3), 0.05))
    log_scale[2] = np.log([0.01, 0.005, 0.2])
    colour = np.array([[200, 100, 50], [200, 100, 50], [90, 60, 40], [100, 50, 25], [100, 50, 25], [80, 60, 40]], np.uint8)
    bones = np.zeros((n, 4), np.int64); bones[5, 0] = 1
    weights = np.zeros((n, 4), np.int64); weights[:, 0] = 255
    v = {'n': n, 'position': position, 'log_scale': log_scale, 'quat_xyzw': np.tile([0.0, 0.0, 0.0, 1.0], (n, 1)), 'color': colour,
         'logit': np.zeros(n), 'bones': bones, 'weights': weights, 'joints': np.zeros((2, 3))}
    return v, {'names': ['flank', 'spear']}


class CopyTest(unittest.TestCase):
    def test_a_copy_rule_copies_what_it_takes_wholly_onto_its_joint_at_the_coordinates_it_names(self):
        v, skin = body()
        moved = edit_joints(v, skin, {'weights': [
            {'to': 'spear', 'boxes': [[[-0.5, 1.5, -1], [-0.3, 3.5, 1]]], 'from': ['flank'], 'thinner': {'y': 0.01}, 'copy': {'x': -0.6}}]})
        self.assertEqual(moved, {'spear': 1})
        self.assertEqual(v['n'], 7)
        self.assertEqual(len(v['position']), 7); self.assertEqual(len(v['color']), 7); self.assertEqual(len(v['logit']), 7)
        np.testing.assert_allclose(v['position'][6], [-0.6, 2.0, 0.0])
        np.testing.assert_array_equal(v['color'][6], [90, 60, 40])
        self.assertEqual((v['bones'][6, 0], v['weights'][6, 0], v['weights'][6, 1:].sum()), (1, 255, 0))
        # the Gaussian it copied stays where it was, on its own joint
        np.testing.assert_allclose(v['position'][2], [-0.4, 2.0, 0.0])
        self.assertEqual((v['bones'][2, 0], v['weights'][2, 0]), (0, 255))

    def test_lighter_leaves_out_dark_gaussians(self):
        v, skin = body()
        moved = edit_joints(v, skin, {'weights': [
            {'to': 'spear', 'boxes': [[[-0.5, -0.5, -1], [-0.3, 4.5, 1]]], 'from': ['flank'], 'lighter': 200, 'copy': {'x': -0.6}}]})
        self.assertEqual(moved, {'spear': 2})  # the two at 350 of the five; 190 and 175 stay uncopied
        np.testing.assert_array_equal(v['color'][5:7, 0], [80, 200])


class AroundTest(unittest.TestCase):
    def test_around_fills_from_the_nearest_donors_weighted_by_inverse_square_distance(self):
        v, skin = body()
        touched = shade(v, skin, {'shade': [
            {'boxes': [[[-0.5, 1.5, -1], [-0.3, 2.5, 1]]], 'from': ['flank'], 'toward': 'around', 'near': 2, 'by': 1}]})
        self.assertEqual(touched, [1])
        # its two nearest flank donors, at y 1 and 3, one metre off each: the spear Gaussian beside it gives nothing
        np.testing.assert_array_equal(v['color'][2], [150, 75, 38])
        np.testing.assert_array_equal(v['color'][5], [80, 60, 40])

    def test_donors_name_the_joints_filled_from(self):
        v, skin = body()
        shade(v, skin, {'shade': [
            {'boxes': [[[-0.5, 1.5, -1], [-0.3, 2.5, 1]]], 'from': ['flank'], 'donors': ['spear'], 'toward': 'around', 'near': 1, 'by': 1}]})
        np.testing.assert_array_equal(v['color'][2], [80, 60, 40])


if __name__ == '__main__':
    unittest.main()
