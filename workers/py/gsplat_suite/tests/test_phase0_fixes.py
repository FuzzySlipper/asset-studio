"""Unit tests for Phase 0 surgical fixes in gsplat_suite (asset-studio #11888)."""
import ast
import filecmp
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.spatial.transform import Rotation as Rot

SUITE = Path(__file__).resolve().parents[1]
REPO = SUITE.parents[2]
for sub in ('gsplat', 'scaffold', 'painted', 'hybrid', 'mesh-splat'):
    p = str(SUITE / sub)
    if p not in sys.path:
        sys.path.insert(0, p)

import bound_to_glb  # noqa: E402
import clean_bound  # noqa: E402
import loop_dataset  # noqa: E402
import make_skinned_vsplat  # noqa: E402
import orbit_views  # noqa: E402
import painted_views  # noqa: E402
import project_paint  # noqa: E402
import repaint_match  # noqa: E402
import splat_surface_normals  # noqa: E402
import vsplat_to_glb  # noqa: E402


class TestVsplatScaleQuantization(unittest.TestCase):
    def _dummy_body(self, scales, rng=None):
        rng = rng or np.random.default_rng(42)
        n = len(scales)
        means = rng.uniform(-0.4, 0.4, (n, 3))
        quats = rng.normal(size=(n, 4))
        quats /= np.linalg.norm(quats, axis=1, keepdims=True)
        opacities = rng.uniform(-2.0, 4.0, n)
        rgb = rng.uniform(0.1, 0.9, (n, 3))
        bones = np.zeros((n, 4), dtype=np.int64)
        infl = np.zeros((n, 4), dtype=np.float64)
        infl[:, 0] = 1.0
        palette = [0, 1]
        joint_pos = np.array([[0.0, 0.9, 0.0], [0.0, 1.5, 0.0]], dtype=np.float64)
        return means, quats, opacities, rgb, bones, infl, palette, joint_pos

    def test_needle_outlier_does_not_blow_out_scale_quantization(self):
        rng = np.random.default_rng(7)
        active = rng.uniform(-6.5, -3.5, (1000, 3))
        needles = np.array([[-20.4, -5.0, -5.0], [-5.0, -20.1, -19.8]])
        scales = np.vstack([active, needles])
        means, quats, opacities, rgb, bones, infl, palette, jpos = self._dummy_body(scales, rng)

        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / 'body.vsplat'
            make_skinned_vsplat.write_vsplat(out, means, scales, quats, opacities, rgb, bones, infl, palette, jpos)
            dec = vsplat_to_glb.read_vsplat(str(out))

        err_active = np.abs(dec['log_scale'][:1000] - active)
        # Span is clamped to 7.5 over 255 steps -> max half-step error <= 7.5 / 510 ~= 0.0147.
        self.assertLess(float(err_active.max()), 0.016)
        # Collapsed needle axes must clamp cleanly to the lower bound, never wrap around to max scale.
        self.assertLess(float(dec['log_scale'][1000, 0]), -10.5)
        self.assertLess(float(dec['log_scale'][1001, 1]), -10.5)
        self.assertLess(float(dec['log_scale'][1001, 2]), -10.5)

    def test_explicit_scale_bounds_clip_without_uint8_wrap(self):
        scales = np.array([[-15.0, -5.0, -1.0], [-6.0, -5.0, -4.0], [-4.5, -4.5, -4.5]])
        means, quats, opacities, rgb, bones, infl, palette, jpos = self._dummy_body(scales)
        lo = np.array([-7.0, -7.0, -7.0])
        hi = np.array([-3.0, -3.0, -3.0])

        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / 'clipped.vsplat'
            make_skinned_vsplat.write_vsplat(
                out, means, scales, quats, opacities, rgb, bones, infl, palette, jpos,
                scale_bounds=(lo, hi),
            )
            dec = vsplat_to_glb.read_vsplat(str(out))

        self.assertAlmostEqual(float(dec['log_scale'][0, 0]), -7.0, places=5)
        self.assertAlmostEqual(float(dec['log_scale'][0, 2]), -3.0, places=5)

    def test_bound_to_glb_apply_splat_npz_restores_float32_precision(self):
        rng = np.random.default_rng(11)
        n = 64
        pos_scaf = rng.uniform(-0.5, 0.5, (n, 3)).astype(np.float64)
        log_scale_scaf = rng.uniform(-7.0, -3.5, (n, 3)).astype(np.float64)
        q_scaf_xyzw = Rot.random(n, random_state=11).as_quat()
        q_scaf_wxyz = q_scaf_xyzw[:, [3, 0, 1, 2]]
        _, _, opacities, rgb, bones, infl, palette, jpos = self._dummy_body(log_scale_scaf, rng)

        # Build a non-trivial bake transform: p_bake = s * p_scaf @ R.T + t.
        s = 0.58
        R = Rot.from_euler('y', 23.0, degrees=True).as_matrix()
        t = np.array([0.04, -0.45, 0.02])
        pos_bake = (s * pos_scaf @ R.T + t).astype(np.float32)
        log_scale_bake = (log_scale_scaf + np.log(s)).astype(np.float32)
        q_bake_xyzw = (Rot.from_matrix(R) * Rot.from_quat(q_scaf_xyzw)).as_quat()
        q_bake_wxyz = q_bake_xyzw[:, [3, 0, 1, 2]].astype(np.float32)

        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            vs = td / 'body.vsplat'
            npz = td / 'splat.npz'
            tr = td / 'transform.json'
            make_skinned_vsplat.write_vsplat(
                vs, pos_scaf, log_scale_scaf, q_scaf_wxyz, opacities, rgb, bones, infl, palette, jpos
            )
            np.savez(npz, means=pos_bake, scales=log_scale_bake, quats=q_bake_wxyz,
                     opacities=opacities.astype(np.float32), rgb=rgb.astype(np.float32))
            tr.write_text(json.dumps({'scale': s, 'rotation': R.tolist(), 'translation': t.tolist()}))

            v = vsplat_to_glb.read_vsplat(str(vs))
            quant_scale_err = float(np.abs(v['log_scale'] - log_scale_scaf).max())
            self.assertGreater(quant_scale_err, 1e-3)  # confirm 8-bit quantization error was present

            pos_err = bound_to_glb.apply_splat_npz(v, npz, tr)
            self.assertLess(pos_err, 1e-4)
            self.assertLess(float(np.abs(v['log_scale'] - log_scale_scaf).max()), 1e-5)
            dots = np.abs(np.sum(v['quat_xyzw'] * q_scaf_xyzw, axis=1))
            self.assertGreater(float(dots.min()), 1.0 - 1e-6)

            # Wrong transform (omitted when npz is in bake space) must fail loudly.
            v_bad = vsplat_to_glb.read_vsplat(str(vs))
            with self.assertRaises(SystemExit):
                bound_to_glb.apply_splat_npz(v_bad, npz, transform=None)

    def test_train_loop_splat_scale_clamps_and_frozen_logf(self):
        src = (SUITE / 'gsplat/train_loop_splat.py').read_text()
        tree = ast.parse(src)
        self.assertIn('--min-log-scale', src)
        self.assertIn('--max-log-scale', src)
        self.assertIn("requires_grad=False", src)
        self.assertNotIn("pose.parameters()", src)
        self.assertNotIn("[pose['rot'], pose['trans'], pose['logf']]", src)
        self.assertIsNotNone(tree)


class TestFitShadingGates(unittest.TestCase):
    def _sphere_samples(self, n=1200, seed=0):
        rng = np.random.default_rng(seed)
        normals = rng.normal(size=(n, 3))
        normals /= np.linalg.norm(normals, axis=1, keepdims=True)
        materials = rng.integers(0, 4, size=n)
        base_colors = np.array([[0.45, 0.20, 0.15], [0.18, 0.35, 0.42], [0.50, 0.44, 0.32], [0.25, 0.25, 0.28]])
        return rng, normals, materials, base_colors[materials]

    def test_low_r2_flat_lit_skips_delighting(self):
        rng, normals, materials, base = self._sphere_samples(1200, seed=1)
        # Uncorrelated texture/brushstroke variation, zero directional lighting (like painted_views npc-022).
        jitter = np.exp(rng.normal(0.0, 0.12, size=(len(normals), 1)))
        rgb_lin = np.clip(base * jitter, 1e-3, 1.0)
        shading, rep = splat_surface_normals.fit_shading(
            rgb_lin, normals, np.zeros(len(normals)), materials, np.ones(len(normals), bool), (0.5, 1.6)
        )
        self.assertFalse(rep['shading_applied'])
        self.assertIn('r2_below_threshold', rep['skip_reason'])
        self.assertTrue(np.allclose(shading, 1.0))

    def test_underground_hallucinated_light_rejected(self):
        rng, normals, materials, base = self._sphere_samples(1200, seed=2)
        L_under = np.array([0.0, -0.95, 0.31225])
        L_under /= np.linalg.norm(L_under)
        true_shade = np.exp(0.45 * (normals @ L_under) + rng.normal(0.0, 0.03, len(normals)))
        rgb_lin = np.clip(base * true_shade[:, None], 1e-3, 1.0)
        shading, rep = splat_surface_normals.fit_shading(
            rgb_lin, normals, np.zeros(len(normals)), materials, np.ones(len(normals), bool), (0.5, 1.6)
        )
        self.assertGreater(rep['within_material_luminance_variance_explained'], 0.7)
        self.assertLess(rep['light_direction_source_frame'][1], -0.25)
        self.assertFalse(rep['shading_applied'])
        self.assertIn('light_below_horizon', rep['skip_reason'])
        self.assertTrue(np.allclose(shading, 1.0))

    def test_strong_physical_directional_light_applied(self):
        rng, normals, materials, base = self._sphere_samples(1200, seed=3)
        L_sky = np.array([0.4, 0.75, 0.5268])
        L_sky /= np.linalg.norm(L_sky)
        true_shade = np.exp(0.45 * (normals @ L_sky) + rng.normal(0.0, 0.03, len(normals)))
        rgb_lin = np.clip(base * true_shade[:, None], 1e-3, 1.0)
        shading, rep = splat_surface_normals.fit_shading(
            rgb_lin, normals, np.zeros(len(normals)), materials, np.ones(len(normals), bool), (0.5, 2.0)
        )
        self.assertTrue(rep['shading_applied'])
        self.assertIsNone(rep['skip_reason'])
        self.assertGreater(rep['within_material_luminance_variance_explained'], 0.8)
        fitted_dir = np.array(rep['light_direction_source_frame'])
        self.assertGreater(float(fitted_dir @ L_sky), 0.95)
        # De-lit luminance variance within material 0 drops dramatically.
        m0 = materials == 0
        raw_Y = rgb_lin[m0] @ np.array([0.2126, 0.7152, 0.0722])
        delit_Y = (rgb_lin[m0] / shading[m0, None]) @ np.array([0.2126, 0.7152, 0.0722])
        self.assertLess(float(np.std(np.log(delit_Y))), float(np.std(np.log(raw_Y))) * 0.25)

    def test_insufficient_fit_rows_skips_cleanly(self):
        _, normals, materials, base = self._sphere_samples(10, seed=4)
        shading, rep = splat_surface_normals.fit_shading(
            base, normals, np.zeros(10), materials, np.ones(10, bool), (0.5, 1.6)
        )
        self.assertFalse(rep['shading_applied'])
        self.assertIn('insufficient_fit_rows', rep['skip_reason'])
        self.assertTrue(np.allclose(shading, 1.0))


class TestPaintedViewsFixes(unittest.TestCase):
    def test_character_reads_loose_and_loose_factor(self):
        with tempfile.TemporaryDirectory() as td:
            ch = Path(td) / 'npc-999'
            (ch / '00-brief').mkdir(parents=True)
            (ch / '00-brief/npc.json').write_text(json.dumps({
                'shell_m': 0.03,
                'loose': 'Head,LeftHand,RightHand',
                'loose_factor': 2.4,
            }))
            old_loose, old_fac = os.environ.pop('LOOSE', None), os.environ.pop('LOOSE_FACTOR', None)
            try:
                c = painted_views.character(ch)
                self.assertEqual(c['shell_m'], 0.03)
                self.assertEqual(c['loose_bones'], ['Head', 'LeftHand', 'RightHand'])
                self.assertEqual(c['loose_factor'], 2.4)

                os.environ['LOOSE'] = 'Head'
                os.environ['LOOSE_FACTOR'] = '1.8'
                c2 = painted_views.character(ch)
                self.assertEqual(c2['loose_bones'], ['Head'])
                self.assertEqual(c2['loose_factor'], 1.8)
            finally:
                if old_loose is not None:
                    os.environ['LOOSE'] = old_loose
                else:
                    os.environ.pop('LOOSE', None)
                if old_fac is not None:
                    os.environ['LOOSE_FACTOR'] = old_fac
                else:
                    os.environ.pop('LOOSE_FACTOR', None)

    def test_compute_keep_mask_preserves_loose_bone_reach(self):
        gt = np.zeros((256, 256), dtype=bool)
        loose = np.zeros((256, 256), dtype=bool)
        # Head at top (loose), torso below (non-loose).
        loose[40:80, 108:148] = True
        gt[40:80, 108:148] = True
        gt[120:200, 108:148] = True

        keep = painted_views.compute_keep_mask(gt, reach_px=10.0, loose_mask=loose, loose_factor=2.4)
        # 18 px right of torso (x=147 + 18 = 165, y=160): beyond base 10 px reach -> cut.
        self.assertEqual(float(keep[160, 165]), 0.0)
        # 18 px right of head (x=147 + 18 = 165, y=60): inside 24 px loose reach -> preserved!
        self.assertEqual(float(keep[60, 165]), 1.0)
        # 30 px right of head (x=147 + 30 = 177, y=60): beyond 24 px loose reach -> cut.
        self.assertEqual(float(keep[60, 177]), 0.0)

    def test_select_prev_grid_chaining(self):
        log_all = {
            'cardinal': {'response_id': 'id-cardinal'},
            'upper': {'response_id': 'id-upper'},
            'face': {'response_id': 'id-face'},
        }
        self.assertIsNone(painted_views.select_prev_grid('cardinal', log_all))
        self.assertEqual(painted_views.select_prev_grid('diagonal', log_all), 'id-cardinal')
        self.assertEqual(painted_views.select_prev_grid('face', log_all), 'id-upper')
        self.assertEqual(painted_views.select_prev_grid('head', log_all), 'id-face')

        log_no_face = {'cardinal': {'response_id': 'id-cardinal'}, 'upper': {'response_id': 'id-upper'}}
        self.assertEqual(painted_views.select_prev_grid('head', log_no_face), 'id-upper')

        log_card_only = {'cardinal': {'response_id': 'id-cardinal'}}
        self.assertEqual(painted_views.select_prev_grid('face', log_card_only), 'id-cardinal')
        self.assertEqual(painted_views.select_prev_grid('head', log_card_only), 'id-cardinal')


class TestRepaintMatchAndLoopDataset(unittest.TestCase):
    def test_repaint_match_single_blob_extends_into_raw(self):
        seeds = np.zeros((64, 64), dtype=bool)
        raw = np.zeros((64, 64), dtype=bool)
        # Single opened seed blob at (10:18, 10:18), connected via thin 1px bridge to (14, 18:45).
        seeds[10:18, 10:18] = True
        raw[10:18, 10:18] = True
        raw[14, 18:45] = True
        # Disconnected noise component in raw that no seed touches.
        raw[50:55, 50:55] = True

        ext = repaint_match.extend_ignore_seeds(seeds, raw)
        # Entire connected streak must be included (previously dropped by [1:]!).
        self.assertTrue(ext[14, 18:45].all())
        # Untouched raw island must NOT be included.
        self.assertFalse(ext[50:55, 50:55].any())

    def test_repaint_match_multiple_blobs_all_extended(self):
        seeds = np.zeros((64, 64), dtype=bool)
        raw = np.zeros((64, 64), dtype=bool)
        seeds[5:10, 5:10] = True
        raw[5:10, 5:20] = True
        seeds[40:45, 40:45] = True
        raw[40:45, 30:45] = True

        ext = repaint_match.extend_ignore_seeds(seeds, raw)
        self.assertTrue(ext[5:10, 5:20].all())
        self.assertTrue(ext[40:45, 30:45].all())

    def test_loop_dataset_emits_loss_scale_and_unique_ring_names(self):
        self.assertEqual(loop_dataset.ring_label('/tmp/r0/ring'), 'r0')
        self.assertEqual(loop_dataset.ring_label('/tmp/r0/ring/'), 'r0')
        self.assertEqual(loop_dataset.ring_label('/tmp/rings-1920/body'), 'body')
        self.assertEqual(loop_dataset.ring_label('/tmp/rings-1920/legs/'), 'legs')

        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            anchors = td / 'anchors'
            (anchors / 'images').mkdir(parents=True)
            img64 = np.full((64, 64, 4), (122, 122, 122, 255), dtype=np.uint8)
            Image.fromarray(img64, 'RGBA').save(anchors / 'images/000.png')
            (anchors / 'views.json').write_text(json.dumps({
                'views': [{'index': 0, 'name': 'front.png', 'role': 'anchor', 'background': [122, 122, 122]}]
            }))
            np.savez(anchors / 'init_points.npz', points=np.zeros((4, 3), np.float32),
                     colors=np.full((4, 3), 0.5, np.float32), spacing=0.02)
            poses = td / 'poses.npz'
            np.savez(poses, viewmats=np.eye(4, dtype=np.float32)[None], Ks=np.eye(3, dtype=np.float32)[None])
            init = td / 'splat.npz'
            np.savez(init, means=np.zeros((4, 3), np.float32), rgb=np.full((4, 3), 0.5, np.float32),
                     opacities=np.full((4,), 2.0, np.float32))

            ring_specs = []
            for rname in ('body', 'legs'):
                rdir = td / 'rings-1920' / rname
                vdir = td / 'vace' / rname
                (rdir / 'alpha').mkdir(parents=True)
                (vdir / 'frames').mkdir(parents=True)
                alpha64 = np.zeros((64, 64), dtype=np.uint8)
                alpha64[16:48, 16:48] = 255
                Image.fromarray(alpha64, 'L').save(rdir / 'alpha/000.png')
                np.savez(rdir / 'cameras.npz', viewmats=np.eye(4, dtype=np.float32)[None],
                         Ks=np.eye(3, dtype=np.float32)[None])
                # Native VACE frame is 32x32 -> upscaled 2x to 64x64 -> loss_scale = 0.5.
                vace32 = np.full((32, 32, 3), (122, 122, 122), dtype=np.uint8)
                vace32[8:24, 8:24] = (200, 60, 40)
                Image.fromarray(vace32, 'RGB').save(vdir / 'frames/000.png')
                ring_specs.append(f'{rdir}:{vdir}')

            out = td / 'r1-data'
            cmd = [
                sys.executable, str(SUITE / 'gsplat/loop_dataset.py'), str(out),
                '--anchors', str(anchors), '--poses', str(poses), '--init', str(init),
                '--ring', ring_specs[0], '--ring', ring_specs[1],
            ]
            subprocess.run(cmd, check=True, capture_output=True, text=True)
            views = json.loads((out / 'views.json').read_text())['views']
            self.assertEqual(len(views), 3)
            self.assertEqual([v['name'] for v in views[1:]], ['body-ring-000', 'legs-ring-000'])
            self.assertEqual(views[1]['loss_scale'], 0.5)
            self.assertEqual(views[2]['loss_scale'], 0.5)

            out_noscale = td / 'r1-data-noscale'
            subprocess.run(cmd[:2] + [str(out_noscale)] + cmd[3:] + ['--no-loss-scale'],
                           check=True, capture_output=True, text=True)
            views_ns = json.loads((out_noscale / 'views.json').read_text())['views']
            self.assertNotIn('loss_scale', views_ns[1])


class TestHybridPlacementAndScript(unittest.TestCase):
    def test_resolve_placement_uses_after_icp_rotation(self):
        R_icp = np.eye(3)
        R_final = Rot.from_euler('y', 15.0, degrees=True).as_matrix()
        T = {
            'scale': 0.60,
            'rotation': R_final.tolist(),
            'translation': [0.1, 0.2, 0.3],
            'after_icp': {'scale': 0.58, 'rotation': R_icp.tolist(), 'translation': [0.0, 0.0, 0.0]},
        }
        s_icp, r_icp, t_icp = project_paint.resolve_placement(T, 'after_icp')
        self.assertAlmostEqual(s_icp, 0.58)
        self.assertTrue(np.allclose(r_icp, R_icp))
        self.assertTrue(np.allclose(t_icp, [0.0, 0.0, 0.0]))

        s_fin, r_fin, t_fin = project_paint.resolve_placement(T, 'final')
        self.assertAlmostEqual(s_fin, 0.60)
        self.assertTrue(np.allclose(r_fin, R_final))
        self.assertTrue(np.allclose(t_fin, [0.1, 0.2, 0.3]))

        # Legacy transform.json without after_icp.rotation falls back to top-level rotation.
        del T['after_icp']['rotation']
        _, r_legacy, _ = project_paint.resolve_placement(T, 'after_icp')
        self.assertTrue(np.allclose(r_legacy, R_final))

    def test_score_outline_writes_after_icp_rotation(self):
        src = (SUITE / 'scaffold/score_outline.py').read_text()
        self.assertIn('"rotation": rot.tolist()', src)

    def test_build_hybrid_supports_match_flag(self):
        script = SUITE / 'hybrid/build_hybrid.sh'
        res = subprocess.run(['bash', str(script), '--help'], check=True, capture_output=True, text=True)
        self.assertIn('--match', res.stdout)


class TestMattingAndCleanupFixes(unittest.TestCase):
    def _make_keyed_patch(self, border_rgb, edge_rgb):
        img = np.zeros((64, 64, 3), dtype=np.uint8)
        img[:, :] = border_rgb
        alpha = np.zeros((64, 64), dtype=np.float32)
        alpha[16:48, 16:48] = 1.0
        img[16:48, 16:48] = (90, 90, 90)
        # Spill along the subject rim.
        img[16:18, 16:48] = edge_rgb
        return Image.fromarray(img, 'RGB'), alpha

    def test_despill_works_on_dim_and_bright_magenta_keys(self):
        # 1) Dim magenta vignette (108, 66, 87) — previously all channels <= 128 -> silent no-op!
        im_dim, alpha = self._make_keyed_patch((108, 66, 87), (150, 80, 140))
        out_dim = np.asarray(orbit_views.despill(im_dim, alpha, width=4))
        self.assertEqual(tuple(out_dim[16, 30]), (90, 80, 80))

        # 2) Bright pastel pink (250, 180, 240) — previously all channels > 128 -> silent no-op!
        im_hi, alpha = self._make_keyed_patch((250, 180, 240), (230, 140, 220))
        out_hi = np.asarray(orbit_views.despill(im_hi, alpha, width=4))
        self.assertEqual(tuple(out_hi[16, 30]), (150, 140, 140))

        # 3) Neutral grey (128, 128, 128) — must stay untouched (range < 20).
        im_grey, alpha = self._make_keyed_patch((128, 128, 128), (150, 80, 140))
        out_grey = np.asarray(orbit_views.despill(im_grey, alpha, width=4))
        self.assertEqual(tuple(out_grey[16, 30]), (150, 80, 140))

    def test_clean_bound_key_channels(self):
        hi, lo = clean_bound.key_channels([108, 66, 87])
        self.assertEqual(hi.tolist(), [True, False, True])
        self.assertEqual(lo.tolist(), [False, True, False])

        hi, lo = clean_bound.key_channels([250, 180, 240])
        self.assertEqual(hi.tolist(), [True, False, True])

        hi, lo = clean_bound.key_channels([0, 255, 0])
        self.assertEqual(hi.tolist(), [False, True, False])

        hi, lo = clean_bound.key_channels([128, 128, 128])
        self.assertIsNone(hi)
        self.assertIsNone(lo)

    def test_orbit_inputs_preserves_soft_alpha_by_default(self):
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            views = td / 'views'
            views.mkdir()
            rgba = np.zeros((32, 32, 4), dtype=np.uint8)
            rgba[8:24, 8:24, :3] = (180, 120, 80)
            rgba[10:22, 10:22, 3] = 255
            rgba[9, 10:22, 3] = 140   # soft anti-aliased edge
            rgba[8, 10:22, 3] = 64
            Image.fromarray(rgba, 'RGBA').save(views / '000.png')

            out_soft = td / 'out-soft'
            subprocess.run([sys.executable, str(SUITE / 'mesh-splat/orbit_inputs.py'), str(views), str(out_soft)],
                           check=True, capture_output=True, text=True)
            mask_soft = np.asarray(Image.open(out_soft / 'masks/capture_0000.png'))
            self.assertEqual(int(mask_soft[9, 15]), 140)
            self.assertEqual(int(mask_soft[8, 15]), 64)

            out_hard = td / 'out-hard'
            subprocess.run([sys.executable, str(SUITE / 'mesh-splat/orbit_inputs.py'), str(views), str(out_hard), '--hard-mask'],
                           check=True, capture_output=True, text=True)
            mask_hard = np.asarray(Image.open(out_hard / 'masks/capture_0000.png'))
            self.assertEqual(int(mask_hard[9, 15]), 255)
            self.assertEqual(int(mask_hard[8, 15]), 0)

    def test_bound_run_dist_data_typo_fixed(self):
        src = (SUITE / 'scaffold/bound_run.sh').read_text()
        self.assertNotIn('ls dist-data/images', src)
        self.assertIn('ls $DD/images', src)


class TestMirrorSync(unittest.TestCase):
    def test_shared_gsplat_mirrors_are_in_sync(self):
        pairs = [
            ('workers/py/gsplat/train_loop_splat.py', 'workers/py/gsplat_suite/gsplat/train_loop_splat.py'),
            ('workers/py/gsplat/make_skinned_vsplat.py', 'workers/py/gsplat_suite/gsplat/make_skinned_vsplat.py'),
            ('workers/py/gsplat/bound_surface.py', 'workers/py/gsplat_suite/scaffold/bound_surface.py'),
            ('workers/py/gsplat/bound_to_glb.py', 'workers/py/gsplat_suite/scaffold/bound_to_glb.py'),
            ('workers/py/gsplat/loop_dataset.py', 'workers/py/gsplat_suite/gsplat/loop_dataset.py'),
            ('workers/py/gsplat/score_outline.py', 'workers/py/gsplat_suite/scaffold/score_outline.py'),
            ('workers/py/gsplat/clean_bound.py', 'workers/py/gsplat_suite/scaffold/clean_bound.py'),
        ]
        for a, b in pairs:
            self.assertTrue(filecmp.cmp(REPO / a, REPO / b, shallow=False), f'{a} diverged from {b}')


if __name__ == '__main__':
    unittest.main()
