"""Run with the worker interpreter and unittest discover -s workers/py/gnm_fit."""
import importlib.util
import json
import struct
import tempfile
import unittest
import zlib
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

    def test_single_view_depth_bounds_and_sleeve_ambiguity(self):
        def depth(waist, tissue):
            return fit.FrontBuild(0.22, 0.06, waist, 0.01, tissue).depth

        self.assertLess(depth(0.15, 0), depth(0.19, 0))
        self.assertLess(depth(0.15, 1.5), depth(None, 1.5))
        self.assertGreater(depth(0.15, -1.7), 0.09)
        self.assertLessEqual(depth(0.26, 1.8), 0.15)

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

    def test_vault_prior_softens_a_tall_crown_without_erasing_the_face(self):
        m = self.model
        template = m.V0.numpy()
        bind = template.copy()
        # Translate the whole head, exaggerate the vault and sculpt the nose.
        bind[m.head_mask_np, 1] += 0.012
        crown = np.argmax(bind[:, 1])
        bind[crown, 1] += 0.035
        nose = m.vertex_groups_np[m.vg_idx["nose_region"]] > 0.5
        bind[nose, 2] += 0.008
        args = (template, bind, np.zeros_like(bind), m.eye_mask_np, m.triangles_np, None)
        off, _ = fit.fitted_head_delta(*args, 0.0)
        np.testing.assert_array_equal(off, 0.0)
        delta, stats = fit.fitted_head_delta(*args)
        self.assertGreater(-delta[crown, 1], 0.020)
        self.assertLess(-delta[crown, 1], 0.035)
        self.assertLess(stats["after"]["eyeToCrownMm"], stats["before"]["eyeToCrownMm"])
        np.testing.assert_array_equal(delta[nose | m.eye_mask_np], 0.0)
        np.testing.assert_array_equal(delta[template[:, 1] < 1.40], 0.0)

    @unittest.skipUnless(fit.DEFAULT_GNM_HEAD_NPZ.is_file(), "requires cached GNM Head v4")
    def test_pack_preserves_gmr_surface_and_binds_canonical_skeleton(self):
        script = Path(__file__).resolve().parents[3] / "packages/parahuman/scripts/pack-gnm-body.py"
        spec = importlib.util.spec_from_file_location("pack_gnm", script)
        pack = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(pack)
        if not pack.DEFAULT_SKELETON.exists():
            self.skipTest("requires the local Parahuman skeleton pack")
        model = self.model
        body = np.zeros(352, np.float32)
        body[61:63] = [0.35, -1.5]
        head = np.zeros(253, np.float32)
        head[:3] = [1.0, 0.6, -0.5]
        xfer = fit.build_head_to_body_transfer(fit.DEFAULT_GNM_NPZ, fit.DEFAULT_GNM_HEAD_NPZ, head)
        template = model.V0.numpy()
        bf = np.einsum("i,ivc->vc", body, model.V_basis.numpy())
        delta, _ = fit.fitted_head_delta(
            template, template + bf, bf, model.eye_mask_np, model.triangles_np, xfer,
        )
        expected = template + bf + delta
        expected[:, 1] -= expected[:, 1].min()
        expected *= 1.70 / expected[:, 1].max()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "character.aspack"
            pack.pack_gnm_body(fit.DEFAULT_GNM_NPZ, path, identity_override=body, head_identity=head)
            data = path.read_bytes()
        size = struct.unpack_from("<I", data, 8)[0]
        header = json.loads(data[16:16 + size])
        raw = zlib.decompress(data[16 + size:])

        def chunk(key, dtype):
            ref = header["chunks"][key]
            start = ref["offset"]
            return np.frombuffer(raw[start:start + ref["length"]], dtype)

        ids = np.flatnonzero(model.skin_mask_np)
        # The model's "head" group extends into the shoulder blend. That
        # collar follows arm alignment. Check the whole skull above the chin
        # plus every transferred face and ear point, including the jaw.
        chin = model.vertex_groups_np[model.vg_idx["chin_region"]] > 0.5
        skull = template[:, 1] >= template[chin, 1].min()
        skull[xfer["b_face_idx"]] = True
        actual = chunk("basePositions", "<f4").reshape(-1, 3)
        np.testing.assert_allclose(actual[skull[ids]], expected[ids][skull[ids]], atol=2e-6)
        collar = model.head_mask_np[ids] & ~skull[ids]
        np.testing.assert_allclose(actual[collar], expected[ids][collar], atol=0.0003)
        bones = header["meta"]["bones"]
        self.assertEqual(len(bones), 125)
        self.assertTrue(header["meta"]["rigRules"]["twist_rule"])
        self.assertLess(chunk("skinIdx8", "<u2").max(), len(bones))
        np.testing.assert_allclose(chunk("skinW8", "<f4").reshape(-1, 8).sum(1), 1.0, atol=1e-6)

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
        arm, waist, chest, depth = model.measurement_base + model.measurement_basis @ delta
        self.assertTrue(0.07 < arm.item() < 0.12)
        self.assertTrue(0.25 < waist.item() < 0.35)
        for measure in (arm, chest, depth):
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
