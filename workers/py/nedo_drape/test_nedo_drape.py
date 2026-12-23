import unittest

import numpy as np

from nedo_drape import cloth_rest_faces, relax_coat_folds, seat_coat_shoulders


class RestGeometryTests(unittest.TestCase):
    def test_long_fold_relaxes_but_preserves_split_uv_copies_and_the_free_hem(self):
        points = np.array([[.1, 1.41, -.08], [.1, 1.4, .09], [.13, 1.39, .08],
                           [.1, 1.4, .09], [.13, 1.34, .09], [.18, .38, .10]], np.float32)
        before = points.copy()
        relax_coat_folds(points, np.array([[0, 1, 2], [2, 3, 4], [2, 4, 5]]), 1.7)
        self.assertLess(np.linalg.norm(points[0] - points[1]), 0.06)
        np.testing.assert_array_equal(points[1], points[3])
        np.testing.assert_array_equal(points[5], before[5])

    def test_inverted_shoulder_is_lifted_before_pinning_without_lifting_neck_or_cuff(self):
        shirt = np.array([[0.17, 1.40, 0], [-0.17, 1.40, 0], [0, 1.45, 0]], np.float32)
        coat = np.array([[0.17, 1.38, 0], [-0.17, 1.42, 0], [0, 1.43, 0], [0.30, 1.10, 0]], np.float32)
        before = coat.copy()
        seat_coat_shoulders(coat, shirt, 1.7)
        self.assertGreater(coat[0, 1], 1.405)
        np.testing.assert_array_equal(coat[1:], before[1:])

    def test_folded_panel_keeps_render_vertices_but_excludes_singular_rest_faces(self):
        # Opposing seam normals can give coincident points distinct indices.
        points = np.array([[0, 0, 0], [0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 0.01, 0]], np.float32)
        render = np.array([[0, 0, 2], [0, 1, 4], [0, 2, 3], [1, 2, 4]])
        sim = cloth_rest_faces(points, render)
        np.testing.assert_array_equal(sim, [[1, 2, 4]])
        self.assertEqual(len(render), 4)
