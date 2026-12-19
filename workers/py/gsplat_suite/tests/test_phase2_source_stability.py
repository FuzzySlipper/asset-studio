"""Unit tests for Phase 2 source-stability upgrades: Nano Banana 3 controls, 3D projective
re-conditioning, and perspective VDTM stabilizers (asset-studio #11893)."""
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

SUITE = Path(__file__).resolve().parents[1]
for sub in ("painted", "scaffold"):
    p = str(SUITE / sub)
    if p not in sys.path:
        sys.path.insert(0, p)

import painted_views as PV  # noqa: E402
import stabilize_views as SV  # noqa: E402

try:
    import open3d as o3d  # noqa: F401
    HAS_OPEN3D = True
except ImportError:
    HAS_OPEN3D = False


def _make_uv_sphere(radius: float = 0.45, lat: int = 32, lon: int = 64):
    """Build a watertight UV sphere centered at (0, 0, 0) with outward normals."""
    verts = []
    for i in range(lat + 1):
        theta = np.pi * i / lat
        y = radius * np.cos(theta)
        r = radius * np.sin(theta)
        for j in range(lon):
            phi = 2.0 * np.pi * j / lon
            x = r * np.sin(phi)
            z = r * np.cos(phi)
            verts.append([x, y, z])
    verts = np.asarray(verts, dtype=np.float32)
    faces = []
    for i in range(lat):
        for j in range(lon):
            jn = (j + 1) % lon
            a = i * lon + j
            b = i * lon + jn
            c = (i + 1) * lon + j
            d = (i + 1) * lon + jn
            if i > 0:
                faces.append([a, c, b])
            if i < lat - 1:
                faces.append([b, c, d])
    return verts, np.asarray(faces, dtype=np.int64)


def _render_procedural_sphere_view(scene, p, f, n, ao, vm, K, size, color_fn):
    """Ray-cast synthetic colored RGBA view of a mesh with exact perspective camera."""
    geom = SV.raycast_tile_geometry(scene, p, f, n, ao, vm, K, size)
    hit = geom["hit"]
    rgba = np.zeros((size, size, 4), dtype=np.uint8)
    if np.any(hit):
        hy, hx = np.nonzero(hit)
        cols = np.clip(color_fn(geom["pos_w"][hy, hx], geom["nrm_w"][hy, hx]), 0.0, 1.0)
        rgba[hy, hx, :3] = np.clip(np.rint(cols * 255.0), 0, 255).astype(np.uint8)
        rgba[hy, hx, 3] = 255
    return rgba


class TestNB3ControlsAndPrompting(unittest.TestCase):
    def test_build_gemini_cmd_flags_and_validation(self):
        cmd = PV.build_gemini_cmd(
            "test prompt",
            ["ref.png", "grid.png"],
            "out.png",
            previous="prev_123",
            input_resolution="ultra_high",
            thinking_level="high",
            output_mime_type="image/png",
            mask="mask.png",
            image_size="4K",
        )
        self.assertIn("--input-resolution", cmd)
        self.assertEqual(cmd[cmd.index("--input-resolution") + 1], "ultra_high")
        self.assertIn("--thinking-level", cmd)
        self.assertEqual(cmd[cmd.index("--thinking-level") + 1], "high")
        self.assertIn("--output-mime-type", cmd)
        self.assertEqual(cmd[cmd.index("--output-mime-type") + 1], "image/png")
        self.assertIn("--mask", cmd)
        self.assertEqual(cmd[cmd.index("--mask") + 1], "mask.png")
        self.assertIn("--previous-interaction-id", cmd)

        # CLI rejects --input-resolution when no --input is passed -> must omit it cleanly
        cmd_no_in = PV.build_gemini_cmd("text only", [], "out.png", input_resolution="high", thinking_level="medium")
        self.assertNotIn("--input-resolution", cmd_no_in)
        self.assertIn("--thinking-level", cmd_no_in)

        # Invalid thinking level ("low" fails HTTP 400 on gemini-nano-banana-3) must fail fast
        with self.assertRaises(ValueError):
            PV.build_gemini_cmd("bad", ["a.png"], "out.png", thinking_level="low")

        with self.assertRaises(ValueError):
            PV.build_gemini_cmd("bad", ["a.png"], "out.png", input_resolution="mega")

    def test_select_projection_sources_coarse_to_fine(self):
        with tempfile.TemporaryDirectory() as td:
            pdir = Path(td)
            self.assertEqual(PV.select_projection_sources("cardinal", pdir), [])
            self.assertEqual(PV.select_projection_sources("diagonal", pdir), [])

            (pdir / "grid-cardinal.png").write_bytes(b"png")
            self.assertEqual(PV.select_projection_sources("diagonal", pdir), ["cardinal"])
            self.assertEqual(PV.select_projection_sources("upper", pdir), ["cardinal"])

            (pdir / "grid-diagonal.png").write_bytes(b"png")
            self.assertEqual(PV.select_projection_sources("diagonal", pdir), ["cardinal"])
            self.assertEqual(PV.select_projection_sources("between-a", pdir), ["cardinal", "diagonal"])
            self.assertEqual(PV.select_projection_sources("face", pdir), ["cardinal", "diagonal"])

            (pdir / "grid-upper.png").write_bytes(b"png")
            self.assertEqual(PV.select_projection_sources("face", pdir), ["cardinal", "diagonal", "upper"])
            self.assertEqual(PV.select_projection_sources("head", pdir), ["cardinal", "diagonal", "upper"])

            (pdir / "grid-face.png").write_bytes(b"png")
            self.assertEqual(PV.select_projection_sources("head", pdir), ["cardinal", "diagonal", "upper", "face"])

    def test_clean_view_rim_removes_halo_and_preserves_alpha(self):
        rgba = np.zeros((48, 48, 4), dtype=np.uint8)
        # Solid red square [12:36, 12:36]
        rgba[12:36, 12:36, :3] = (200, 40, 30)
        rgba[12:36, 12:36, 3] = 255
        # Grey halo rim on outer 2px border of square + soft alpha edge at border
        rgba[12:14, 12:36, :3] = (128, 128, 128)
        rgba[12, 12:36, 3] = 140
        rgba[11, 12:36, :3] = (128, 128, 128)
        rgba[11, 12:36, 3] = 60

        cleaned, _, solid, _ = SV.clean_view_rim(rgba, erode_px=2)
        # Alpha must be preserved byte-for-byte
        self.assertTrue(np.array_equal(cleaned[..., 3], rgba[..., 3]))
        # Halo rim pixels must now have interior red color, NOT grey (128, 128, 128)
        self.assertEqual(tuple(cleaned[12, 24, :3]), (200, 40, 30))
        self.assertEqual(tuple(cleaned[11, 24, :3]), (200, 40, 30))
        self.assertTrue(bool(solid[24, 24]))
        self.assertFalse(bool(solid[11, 24]))


@unittest.skipUnless(HAS_OPEN3D, "open3d not available in this Python environment")
class Test3DStabilizersOpen3D(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.p, cls.f = _make_uv_sphere(radius=0.45, lat=28, lon=56)
        cls.scene = SV.build_raycast_scene(cls.p, cls.f)
        cls.n = SV.vertex_normals(cls.p, cls.f)
        cls.ao = np.ones(len(cls.p), dtype=np.float32)

    @staticmethod
    def _pattern_color(pos_w, nrm_w):
        # Rich spatially-varying albedo with distinct quadrants so projection & occlusion are unmistakable
        r = 0.45 + 0.35 * np.sin(8.0 * pos_w[:, 0] + 4.0 * pos_w[:, 1])
        g = 0.45 + 0.35 * np.cos(7.0 * pos_w[:, 1] - 5.0 * pos_w[:, 2])
        b = 0.45 + 0.35 * np.sin(6.0 * pos_w[:, 2] + 5.0 * pos_w[:, 0])
        return np.stack([r, g, b], axis=-1)

    def test_project_views_onto_tile_accurate_and_occlusion_safe(self):
        sz = 192
        vm0, K0 = PV.camera(0.0, 0.0, 2.4, 27.0, [0.0, 0.0, 0.0], size=sz)
        vm90, K90 = PV.camera(90.0, 0.0, 2.4, 27.0, [0.0, 0.0, 0.0], size=sz)
        vm45, K45 = PV.camera(45.0, 0.0, 2.4, 27.0, [0.0, 0.0, 0.0], size=sz)
        vm180, K180 = PV.camera(180.0, 0.0, 2.4, 27.0, [0.0, 0.0, 0.0], size=sz)

        im0 = _render_procedural_sphere_view(self.scene, self.p, self.f, self.n, self.ao, vm0, K0, sz, self._pattern_color)
        im90 = _render_procedural_sphere_view(self.scene, self.p, self.f, self.n, self.ao, vm90, K90, sz, self._pattern_color)
        gt45 = _render_procedural_sphere_view(self.scene, self.p, self.f, self.n, self.ao, vm45, K45, sz, self._pattern_color)

        sources = [
            SV.prepare_source_view(im0, vm0, K0, name="cardinal-0"),
            SV.prepare_source_view(im90, vm90, K90, name="cardinal-1"),
        ]

        # 45-deg view lies directly between 0 and 90 -> almost fully seen & pixel-accurate!
        proj45, mask45, st45 = SV.project_views_onto_tile(
            self.scene, self.p, self.f, self.n, self.ao, sources, vm45, K45, size=sz
        )
        self.assertGreater(st45["seen_frac"], 0.85)
        core45 = (gt45[..., 3] > 200) & (mask45 == 0)
        err45 = np.abs(proj45[core45].astype(np.float32) - gt45[core45, :3].astype(np.float32)).mean()
        self.assertLess(err45, 3.5)

        # 180-deg back view is occluded from 0-deg front and grazing/unseen -> mostly clay & unseen_mask=255!
        _, mask180, st180 = SV.project_views_onto_tile(
            self.scene, self.p, self.f, self.n, self.ao, [sources[0]], vm180, K180, size=sz
        )
        self.assertLess(st180["seen_frac"], 0.05)
        self.assertGreater(st180["unseen_frac"], 0.95)
        self.assertGreater(int((mask180 > 128).sum()), 1000)

    def test_overlap_gain_calibration_recovers_synthetic_exposure_wb_drift(self):
        sz = 192
        azs = [0.0, 45.0, 90.0, 135.0, 180.0, 225.0, 270.0, 315.0]
        true_mults = [
            np.array([1.00, 1.00, 1.00], np.float32),
            np.array([1.14, 0.96, 1.06], np.float32),
            np.array([0.88, 1.08, 0.93], np.float32),
            np.array([1.10, 1.12, 0.92], np.float32),
            np.array([0.90, 0.91, 1.09], np.float32),
            np.array([1.12, 0.97, 0.95], np.float32),
            np.array([0.91, 1.06, 1.10], np.float32),
            np.array([1.07, 0.93, 1.04], np.float32),
        ]
        views = []
        for idx, (az, mult) in enumerate(zip(azs, true_mults)):
            vm, K = PV.camera(az, 0.0, 2.4, 27.0, [0.0, 0.0, 0.0], size=sz)
            rgba = _render_procedural_sphere_view(self.scene, self.p, self.f, self.n, self.ao, vm, K, sz, self._pattern_color)
            drifted = SV.apply_linear_gain_rgba(rgba, mult)
            views.append({"name": f"cardinal-{idx}" if idx == 0 else f"v-{idx}", "azimuth": az, "elevation": 0.0,
                          "viewmat": vm, "K": K, "rgba": drifted})

        before = SV.measure_multiview_consistency(self.scene, self.p, self.f, self.n, views, n_samples=4000)
        gains, info = SV.solve_perspective_overlap_gains(self.scene, self.p, self.f, self.n, views, n_samples=4000)
        self.assertEqual(info["anchor_index"], 0)
        self.assertTrue(np.allclose(gains[0], 1.0))

        # Product gains[i] * true_mults[i] should be close to 1.0 across all views & channels
        residual = np.abs(gains * np.stack(true_mults) - 1.0)
        self.assertLess(float(residual.mean()), 0.025)

        for i, v in enumerate(views):
            v["rgba"] = SV.apply_linear_gain_rgba(v["rgba"], gains[i])
        after = SV.measure_multiview_consistency(self.scene, self.p, self.f, self.n, views, n_samples=4000)
        self.assertLess(after["exposure_cv"], before["exposure_cv"] * 0.35)
        self.assertLess(after["body_mv_l1"], before["body_mv_l1"] * 0.40)

    def test_face_tps_alignment_corrects_shifted_3q_face(self):
        sz = 256
        # Place distinct high-contrast facial eyes/brows/mouth pattern in upper sphere band (y > 0.30)
        def face_color(pos_w, nrm_w):
            base = np.full((len(pos_w), 3), [0.80, 0.64, 0.52], dtype=np.float32)
            # High-contrast facial blobs on front top cap (y in [0.30, 0.44], z > 0)
            y = pos_w[:, 1]
            x = pos_w[:, 0]
            z = pos_w[:, 2]
            front = z > 0.02
            eye_l = front & (((x - 0.06) / 0.03) ** 2 + ((y - 0.38) / 0.018) ** 2 < 1.0)
            eye_r = front & (((x + 0.06) / 0.03) ** 2 + ((y - 0.38) / 0.018) ** 2 < 1.0)
            brow_l = front & (np.abs(x - 0.06) < 0.045) & (np.abs(y - 0.405) < 0.009)
            brow_r = front & (np.abs(x + 0.06) < 0.045) & (np.abs(y - 0.405) < 0.009)
            nose = front & (np.abs(x) < 0.016) & (y > 0.335) & (y < 0.38)
            mouth = front & (np.abs(x) < 0.045) & (np.abs(y - 0.325) < 0.010)
            base[eye_l | eye_r] = [0.10, 0.14, 0.22]
            base[brow_l | brow_r] = [0.22, 0.14, 0.10]
            base[nose] = [0.60, 0.42, 0.34]
            base[mouth] = [0.58, 0.22, 0.22]
            # Add subtle freckle/skin texture everywhere on face so NCC grid has crisp signal
            base[:, 0] += 0.06 * np.sin(55.0 * x) * np.cos(55.0 * y)
            base[:, 1] += 0.05 * np.cos(48.0 * x + 35.0 * y)
            return np.clip(base, 0.0, 1.0)

        head_target = [0.0, 0.37, 0.0]
        vm0, K0 = PV.camera(0.0, 4.0, 0.60, 27.0, head_target, size=sz)
        vm1, K1 = PV.camera(28.0, 4.0, 0.60, 27.0, head_target, size=sz)
        im0 = _render_procedural_sphere_view(self.scene, self.p, self.f, self.n, self.ao, vm0, K0, sz, face_color)
        im1_gt = _render_procedural_sphere_view(self.scene, self.p, self.f, self.n, self.ao, vm1, K1, sz, face_color)
        # Shift im1_gt by (+4px x, -3px y) to simulate cross-grid generative facial drift!
        im1_shifted = np.roll(im1_gt, shift=(-3, 4), axis=(0, 1))

        views = [
            {"name": "face-0.png", "azimuth": 0.0, "elevation": 4.0, "viewmat": vm0, "K": K0, "rgba": im0.copy()},
            {"name": "face-1.png", "azimuth": 28.0, "elevation": 4.0, "viewmat": vm1, "K": K1, "rgba": im1_shifted.copy()},
        ]
        before = SV.measure_multiview_consistency(self.scene, self.p, self.f, self.n, views, n_samples=5000)
        rep = SV.align_face_views_tps(self.scene, self.p, self.f, self.n, self.ao, views)
        after = SV.measure_multiview_consistency(self.scene, self.p, self.f, self.n, views, n_samples=5000)

        self.assertEqual(rep["applied_views"], 1)
        self.assertIsNotNone(before["face_mv_l1"])
        self.assertIsNotNone(after["face_mv_l1"])
        self.assertLess(after["face_mv_l1"], before["face_mv_l1"] * 0.70)

    def test_sh1_delight_gates_flat_underground_and_overhead(self):
        sz = 160
        azs = [0.0, 90.0, 180.0, 270.0]

        def build_views(color_fn):
            vs = []
            for i, az in enumerate(azs):
                vm, K = PV.camera(az, 15.0, 2.4, 27.0, [0.0, 0.0, 0.0], size=sz)
                rgba = _render_procedural_sphere_view(self.scene, self.p, self.f, self.n, self.ao, vm, K, sz, color_fn)
                vs.append({"name": f"cardinal-{i}", "azimuth": az, "elevation": 15.0, "viewmat": vm, "K": K, "rgba": rgba})
            return vs

        # 1) Flat-lit studio painting -> must SKIP (r2_below_threshold)
        v_flat = build_views(lambda pos, nrm: np.full((len(pos), 3), [0.55, 0.42, 0.38], np.float32))
        rep_flat = SV.delight_views_sh1(self.scene, self.p, self.f, self.n, self.ao, v_flat, n_samples=4000)
        self.assertFalse(rep_flat["applied"])

        # 2) Underground hallucinated light (L_y = -0.95) -> must SKIP (light_below_horizon)
        L_under = np.array([0.0, -0.95, 0.31225], np.float32)
        L_under /= np.linalg.norm(L_under)
        v_under = build_views(
            lambda pos, nrm: SV.linear_to_srgb(
                np.clip(np.array([0.35, 0.28, 0.22], np.float32)[None, :] * np.exp(0.45 * (nrm @ L_under))[:, None], 0.01, 0.99)
            )
        )
        rep_under = SV.delight_views_sh1(self.scene, self.p, self.f, self.n, self.ao, v_under, n_samples=4000)
        self.assertFalse(rep_under["applied"])
        self.assertIn("light_below_horizon", rep_under["skip_reason"])

        # 3) Strong physical overhead sun/key light -> MUST APPLY & reduce directional shading variance
        L_sky = np.array([0.35, 0.80, 0.4873], np.float32)
        L_sky /= np.linalg.norm(L_sky)
        v_sky = build_views(
            lambda pos, nrm: SV.linear_to_srgb(
                np.clip(np.array([0.35, 0.28, 0.22], np.float32)[None, :] * np.exp(0.42 * (nrm @ L_sky))[:, None], 0.01, 0.99)
            )
        )
        rep_sky = SV.delight_views_sh1(self.scene, self.p, self.f, self.n, self.ao, v_sky, n_samples=4000)
        self.assertTrue(rep_sky["applied"])
        self.assertGreater(rep_sky["r2"], 0.70)
        self.assertGreater(float(np.dot(rep_sky["light_dir"], L_sky)), 0.92)


class TestScaffoldConceptFitGate(unittest.TestCase):
    def test_evaluate_scaffold_vs_concept_pass_and_fail(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            # Synthesize a slim standing silhouette (concept) and matching vs overly boxy clay masks
            ref = np.zeros((256, 256, 4), dtype=np.uint8)
            ref[20:236, 96:160] = (140, 110, 80, 255)  # slim torso/legs
            ref[60:140, 76:180] = (140, 110, 80, 255)  # A-pose arms
            ref_p = td / "front.png"
            Image.fromarray(ref, "RGBA").save(ref_p)

            good_mask = (ref[..., 3] > 20).astype(np.uint8) * 255
            good_p = td / "good_mask.png"
            Image.fromarray(good_mask, "L").save(good_p)
            proof_p = td / "gate_pass.png"
            rep_ok = PV.evaluate_scaffold_vs_concept(ref_p, good_p, out_png=proof_p)
            self.assertTrue(rep_ok["passed"])
            self.assertGreater(rep_ok["front"]["iou"], 0.98)
            self.assertTrue(proof_p.exists())

            # Boxy / wider clay silhouette -> MUST FAIL gate with explicit aspect & IoU reasons
            boxy = np.zeros((256, 256), dtype=np.uint8)
            boxy[20:236, 68:188] = 255
            boxy_p = td / "boxy_mask.png"
            Image.fromarray(boxy, "L").save(boxy_p)
            rep_bad = PV.evaluate_scaffold_vs_concept(ref_p, boxy_p, out_png=td / "gate_fail.png")
            self.assertFalse(rep_bad["passed"])
            self.assertTrue(any("IoU" in r for r in rep_bad["reasons"]))
            self.assertTrue(any("aspect ratio" in r for r in rep_bad["reasons"]))


if __name__ == "__main__":
    unittest.main()
