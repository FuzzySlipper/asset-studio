"""Small numerical checks that need neither weights nor a GPU."""
import unittest

import numpy as np
from scipy.spatial.transform import Rotation

from infer import body_features, joint_vectors


class TestHandPrior(unittest.TestCase):
    def test_body_clock_axes_and_normalization(self):
        unit = np.array([0., 0., 0., 1.])
        frames = [
            {"hipsCm": [210 + i, 85, -411], "local": [unit, unit]}
            for i in range(3)
        ]
        features = body_features(frames, np.array([[0, 85, 0], [11, 2, 0]]), [-1, 0], {
            "body_pos_mean": 0, "body_pos_std": 1, "body_vel_mean": 0, "body_vel_std": 1,
        }).numpy().reshape(3, 2, 10)
        np.testing.assert_allclose(features[0, 0], [0, 85, 0, 1, 0, 0, 1, 0, 0, 0])
        np.testing.assert_allclose(features[2, 1], [13, 87, 0, 1, 0, 0, 1, 0, 0, 0])

    def test_rotation_rows_side_order_and_bend_sign(self):
        vectors = np.zeros((4, 2, 19, 3))
        vectors[:, 0, 13, 2] = -.45
        vectors[:, 1, 16, 2] = .8
        matrices = Rotation.from_rotvec(vectors.reshape(-1, 3)).as_matrix()
        raw = matrices[:, :2, :].reshape(4, -1)
        np.testing.assert_allclose(joint_vectors(raw), vectors, atol=1e-6)


if __name__ == "__main__":
    unittest.main()
