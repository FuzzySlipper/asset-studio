import unittest

import numpy as np

from nedo_drape import cloth_rest_faces


class RestGeometryTests(unittest.TestCase):
    def test_folded_panel_keeps_render_vertices_but_excludes_singular_rest_faces(self):
        # Opposing seam normals can give coincident points distinct indices.
        points = np.array([[0, 0, 0], [0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 0.01, 0]], np.float32)
        render = np.array([[0, 0, 2], [0, 1, 4], [0, 2, 3], [1, 2, 4]])
        sim = cloth_rest_faces(points, render)
        np.testing.assert_array_equal(sim, [[1, 2, 4]])
        self.assertEqual(len(render), 4)
