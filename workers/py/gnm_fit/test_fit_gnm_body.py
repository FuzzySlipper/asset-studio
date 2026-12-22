"""Run with the worker interpreter and unittest discover -s workers/py/gnm_fit."""
import tempfile
import unittest
from pathlib import Path

import numpy as np
import torch
from PIL import Image

import fit_gnm_body as fit


class SilhouetteTests(unittest.TestCase):
    def test_profile_is_invariant_to_vertex_density_and_skips_empty_slices(self):
        for count in (1, 100):
            x = torch.tensor([-0.15, 0.15] * count, requires_grad=True)
            y = torch.full_like(x, 0.75)
            loss = fit.profile_loss(
                x, y, torch.tensor([0.75, 0.20]),
                torch.tensor([-0.16, -0.05]), torch.tensor([0.16, 0.05]), torch.ones(2),
            )
            self.assertAlmostEqual(loss.item(), 2 * 0.01 ** 2)
            loss.backward()
            self.assertAlmostEqual(x.grad[::2].sum().item(), 0.02)
            self.assertAlmostEqual(x.grad[1::2].sum().item(), -0.02)

    def test_diagnostic_covers_triangle_interiors_without_bridging_the_arm_gap(self):
        u = torch.tensor([2., 12., 12., 15., 15., 25.])
        v = torch.tensor([2., 2., 26., 2., 26., 2.])
        target = dict(res=32, x_ctr_256=0, y_bot_256=32, h_256=1)
        mask = fit.rasterize_silhouette(u, v, np.array([[0, 1, 2], [3, 4, 5]]), target)
        self.assertTrue(mask[20, 9] and mask[20, 17])
        self.assertFalse(mask[:, 13].any())

    @staticmethod
    def figure(shoulders=140, hem=180):
        mask = np.zeros((501, 320), dtype=bool)
        mask[:80, 138:182] = True
        mask[78:158, 160 - shoulders // 2:160 + shoulders // 2] = True
        mask[150:210, 120:200] = True
        mask[150:210, 80:110] = mask[150:210, 210:240] = True
        mask[200:460, 160 - hem // 2:160 + hem // 2] = True
        mask[450:, 120:200] = True
        return mask

    def test_enclosed_sleeve_gaps_survive_on_solid_backdrop(self):
        fig = self.figure()
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "figure.png"
            Image.fromarray(fig.astype(np.uint8) * 255).save(source)
            mask, _, detail = fit.read_concept(source)
        self.assertTrue(mask[180, 115])
        self.assertFalse(detail[180, 115])
        build = fit.front_build_targets(mask, detail, "neutral", "skirt", 0.008)
        self.assertAlmostEqual(build.waist, 80 / 500)
        hidden = fit.front_build_targets(mask, mask, "neutral", "skirt", 0.008)
        self.assertIsNone(hidden.waist)

    def test_wider_shoulders_affect_the_frame_but_a_wider_skirt_does_not(self):
        def build(**kwargs):
            mask = self.figure(**kwargs)
            return fit.front_build_targets(mask, mask, "neutral", "skirt", 0.008)

        self.assertGreater(build(shoulders=160).shoulders, build(shoulders=120).shoulders)
        self.assertEqual(build(), build(hem=280))


@unittest.skipUnless(fit.DEFAULT_GNM_NPZ.is_file(), "requires cached GNM Body v4")
class GnmTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.model = fit.GnmBodyModel(fit.DEFAULT_GNM_NPZ, torch.device("cpu"))

    def test_spine_adjustment_preserves_shoulder_span_and_body_gradients(self):
        model = self.model
        ident = model.make_identity(
            torch.zeros(61), -model.spine, torch.zeros(100), torch.zeros(100), torch.zeros(8),
        )
        joints = model.J0 + torch.einsum("i,ijc->jc", ident, model.J_basis)
        l, r, hips = (model.joint_idx[name] for name in ("left_arm", "right_arm", "hips"))
        self.assertLess(joints[l, 1] - joints[hips, 1], model.J0[l, 1] - model.J0[hips, 1])
        torch.testing.assert_close(joints[l] - joints[r], model.J0[l] - model.J0[r])
        # A wider upper arm and more chest projection must both provide a
        # gradient on the body coefficients even without a profile image.
        delta = torch.zeros(352, requires_grad=True)
        arm, waist, chest = model.measurement_base + model.measurement_basis @ delta
        self.assertTrue(0.07 < arm.item() < 0.12)
        self.assertTrue(0.25 < waist.item() < 0.35)
        for measure in (arm, chest):
            grad = torch.autograd.grad(measure, delta, retain_graph=True)[0]
            self.assertGreater(grad[61:161].abs().max().item(), 0.001)

    def test_wider_outline_survives_pose_optimization_and_identity_export(self):
        spans = []
        model = self.model
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "front.png"
            for shoulders in (120, 160):
                fig = SilhouetteTests.figure(shoulders=shoulders)
                Image.fromarray(fig.astype(np.uint8) * 255).save(source)
                result = fit.fit_gnm_to_concept(
                    model, source, garment_slack="skirt", target_height_m=1.7,
                    fit_face=False, steps_stage1=35, steps_stage2=30,
                )
                ident = torch.tensor(result["identity"])
                self.assertEqual(len(ident), 352)
                self.assertAlmostEqual(float(np.ptp(result["V_apose"][:, 1])), 1.7, places=5)
                joints = model.J0 + torch.einsum("i,ijc->jc", ident, model.J_basis)
                left, right = (joints[model.joint_idx[name]] for name in ("left_arm", "right_arm"))
                spans.append(torch.linalg.norm(left - right).item())
        self.assertGreater(spans[1] - spans[0], 0.02)
