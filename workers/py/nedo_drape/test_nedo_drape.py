import unittest

import numpy as np

from nedo_drape import (clear_boot_cuffs, cloth_rest_faces, contact_surface, ease_shoulder_gap,
                        relax_coat_folds, seat_coat_shoulders)


class RestGeometryTests(unittest.TestCase):
    def test_tailored_ease_respects_neck_sleeve_and_existing_contact(self):
        shirt = np.array([[.17, 1.40, 0], [0, 1.40, 0], [.32, 1.40, 0], [-.17, 1.40, 0]], np.float32)
        normals = np.array([[0, 1, 0]] * 3 + [[0, -1, 0]], np.float32)
        before = np.array([[.17, 1.425, 0], [0, 1.425, 0], [.32, 1.425, 0],
                           [-.17, 1.375, 0], [.17, 1.407, 0], [.17, 1.395, 0]], np.float32)
        for sleeveless, expected in [(True, 1.409), (False, 1.412)]:
            panel = before.copy()
            ease_shoulder_gap(panel, shirt, normals, 1.7, .007, sleeveless=sleeveless)
            self.assertAlmostEqual(panel[0, 1], expected, places=6)
            np.testing.assert_array_equal(panel[1:], before[1:])

    def test_tucked_orphan_cannot_mask_a_real_trouser_surface(self):
        vertices = np.array([[0, 0, 0], [0, 1, 0], [0, 0, 1], [.01, .4, .5]], np.float32)
        points, normals = contact_surface(vertices, np.array([[0, 1, 2]]))
        np.testing.assert_array_equal(points, vertices[:3])
        np.testing.assert_allclose(normals, [[1, 0, 0]] * 3)

    def test_both_boot_rims_clear_the_hem_but_leave_the_front_opening_alone(self):
        boots = np.array([[x + dx, y, z] for x in [-.2, .2] for dx in [-.04, .04]
                          for y in [.30, .31, .32] for z in [-.08, .08]], np.float32)
        panel = np.array([[-.239, .31, 0], [.239, .31, 0], [0, .31, 0], [.22, .36, 0]], np.float32)
        before = panel.copy()
        clear_boot_cuffs(panel, boots)
        np.testing.assert_allclose(panel[:2, 0], [-.246, .246], atol=.001)
        np.testing.assert_array_equal(panel[2:], before[2:])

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

    def test_waistcoat_settles_onto_shirt_without_lowering_a_coat_or_moving_its_opening(self):
        shirt = np.array([[.17, 1.40, 0], [-.17, 1.40, 0], [0, 1.45, 0]], np.float32)
        vest = np.array([[.17, 1.44, 0], [-.17, 1.39, 0], [0, 1.48, 0]], np.float32)
        coat = vest.copy()
        seat_coat_shoulders(vest, shirt, 1.7, sleeveless=True)
        seat_coat_shoulders(coat, shirt, 1.7)
        self.assertLess(vest[0, 1], 1.42)
        self.assertGreater(vest[0, 1], 1.40)
        self.assertGreater(vest[1, 1], 1.405)
        self.assertAlmostEqual(coat[0, 1], 1.44, places=6)
        np.testing.assert_array_equal(vest[2], coat[2])

    def test_folded_panel_keeps_render_vertices_but_excludes_singular_rest_faces(self):
        # Opposing seam normals can give coincident points distinct indices.
        points = np.array([[0, 0, 0], [0, 0, 0], [1, 0, 0], [2, 0, 0], [0, 0.01, 0]], np.float32)
        render = np.array([[0, 0, 2], [0, 1, 4], [0, 2, 3], [1, 2, 4]])
        sim = cloth_rest_faces(points, render)
        np.testing.assert_array_equal(sim, [[1, 2, 4]])
        self.assertEqual(len(render), 4)
