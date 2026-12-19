"""Unit tests for the 6-character non-circular splat benchmark harness (#11889)."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

SUITE = Path(__file__).resolve().parents[1]
BENCH = SUITE / 'bench'
for p in (BENCH, SUITE / 'gsplat'):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import build_synthetic_gt as SGT  # noqa: E402
import eval_splat as ES  # noqa: E402
import make_skinned_vsplat as MSV  # noqa: E402
import metrics as M  # noqa: E402
import panel as P  # noqa: E402
import visual_critic as VC  # noqa: E402


class TestPanelManifest(unittest.TestCase):
    def test_core_panel_has_six_distinct_archetypes(self):
        doc, core = P.load_panel('core')
        self.assertEqual(doc['schema'], 'splat-bench-panel/1')
        self.assertEqual(len(core), 6)
        ids = [s['id'] for s in core]
        self.assertEqual(len(set(ids)), 6)
        self.assertEqual(ids[0], 'synthetic-gt')
        self.assertIn('454', ids)
        self.assertIn('npc-022', ids)
        self.assertIn('npc-553', ids)
        self.assertIn('npc-468', ids)
        self.assertIn('creature-015', ids)
        self.assertAlmostEqual(sum(doc['critic_weights'].values()), 1.0, places=6)

    def test_extended_and_all_suites(self):
        _, ext = P.load_panel('extended')
        _, all_s = P.load_panel('all')
        self.assertGreaterEqual(len(ext), 4)
        self.assertEqual(len(all_s), 6 + len(ext))
        with self.assertRaises(ValueError):
            P.load_panel('bogus')


class TestSyntheticGTUtilities(unittest.TestCase):
    def test_albedo_atlas_and_jitter_determinism(self):
        with tempfile.TemporaryDirectory() as td:
            alb = Path(td) / 'albedo.png'
            SGT.build_albedo_atlas(alb, size=512)
            im = np.asarray(Image.open(alb))
            self.assertEqual(im.shape, (512, 512, 3))
            # Head quadrant must have rich non-uniform detail (eyes/brows/hair/circlet).
            self.assertGreater(float(im[:256, :256].std()), 25.0)

        # Synthetic RGBA character silhouette for jitter test.
        rgba = np.zeros((128, 128, 4), dtype=np.uint8)
        rgba[24:104, 40:88, :3] = (140, 90, 60)
        rgba[30:40, 52:76, :3] = (230, 210, 180)
        rgba[24:104, 40:88, 3] = 255
        j1, m1 = SGT.apply_generative_jitter(rgba, view_idx=3, warp_px=3.0)
        j2, m2 = SGT.apply_generative_jitter(rgba, view_idx=3, warp_px=3.0)
        self.assertTrue(np.array_equal(j1, j2))
        self.assertEqual(m1, m2)
        # Jittered image should differ noticeably from clean input.
        self.assertGreater(float(np.abs(j1.astype(float) - rgba.astype(float)).mean()), 0.5)

    def test_parahuman_recipe_and_multi_material_sampling(self):
        recipe = json.loads((BENCH / 'parahuman_gt_recipe.json').read_text())
        self.assertEqual(recipe['schema'], 'parahuman/1')
        self.assertIn('hair', recipe['wardrobe'])
        self.assertIn('complexion', recipe['faceLayers'])

        # Verify sample_materials mixes embedded texture + solid factor materials + vertex colors cleanly.
        tex = np.zeros((8, 8, 3), dtype=np.float32)
        tex[:, :, 0] = 0.8
        tex[:, :, 1] = 0.4
        mats = [
            {'name': 'textured', 'tex': tex, 'factor': np.array([1.0, 1.0, 1.0], np.float32)},
            {'name': 'solid', 'tex': None, 'factor': np.array([0.2, 0.6, 0.9], np.float32)},
        ]
        mids = np.array([0, 1], dtype=np.int32)
        uvs = np.array([[0.5, 0.5], [0.0, 0.0]], dtype=np.float64)
        cols = SGT.sample_materials(mats, mids, uvs)
        self.assertAlmostEqual(float(cols[0, 0]), 0.8, places=4)
        self.assertAlmostEqual(float(cols[1, 2]), 0.9, places=4)


class TestMetrics(unittest.TestCase):
    def test_structural_health_npz_and_vsplat(self):
        rng = np.random.default_rng(5)
        n = 500
        means = rng.uniform(-0.3, 0.3, (n, 3)).astype(np.float32)
        scales = rng.uniform(-6.0, -3.5, (n, 3)).astype(np.float32)
        scales[0, 0] = -18.0  # one collapsed needle
        quats = np.tile([1.0, 0.0, 0.0, 0.0], (n, 1)).astype(np.float32)
        opacities = rng.uniform(0.5, 4.0, n).astype(np.float32)
        rgb = rng.uniform(0.1, 0.9, (n, 3)).astype(np.float32)
        bones = np.zeros((n, 4), dtype=np.int64)
        infl = np.zeros((n, 4), dtype=np.float64); infl[:, 0] = 1.0

        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            npz = td / 'splat.npz'
            np.savez(npz, means=means, scales=scales, quats=quats, opacities=opacities, rgb=rgb)
            h_npz = M.structural_health(npz)
            self.assertEqual(h_npz['primitive_count'], n)
            self.assertGreater(h_npz['op_med'], 0.8)
            self.assertGreater(h_npz['collapsed_needle_share'], 0.0)
            self.assertGreater(h_npz['overdraw_proxy'], 0.0)

            vs = td / 'body.vsplat'
            MSV.write_vsplat(vs, means, scales, quats, opacities, rgb, bones, infl, [0], np.zeros((1, 3)))
            h_vs = M.structural_health(vs)
            self.assertEqual(h_vs['primitive_count'], n)
            # Phase 0 scale span cap keeps .vsplat log_scale_span <= 7.5 even with -18 needle.
            self.assertLessEqual(h_vs['log_scale_span'], 7.51)

    def test_image_pair_detects_holes_halos_and_blur(self):
        H, W = 128, 128
        yy, xx = np.mgrid[0:H, 0:W]
        gt_a = ((xx >= 36) & (xx < 92) & (yy >= 16) & (yy < 112)).astype(np.float32)
        gt_rgb = np.zeros((H, W, 3), dtype=np.float32)
        # Crisp alternating vertical ink stripes inside subject
        gt_rgb[..., 0] = 0.7 * ((xx // 4) % 2) + 0.15
        gt_rgb[..., 1] = 0.45
        gt_rgb[..., 2] = 0.35

        # Perfect match
        perfect = M.score_image_pair(gt_rgb, gt_a, gt_rgb, gt_a)
        self.assertGreater(perfect['subject_psnr'], 50.0)
        self.assertAlmostEqual(perfect['subject_ssim'], 1.0, places=3)
        self.assertAlmostEqual(perfect['edge_energy_ratio'], 1.0, places=3)
        self.assertEqual(perfect['alpha_hole_rate'], 0.0)
        self.assertEqual(perfect['halo_spill_rate'], 0.0)
        self.assertIn('face_psnr', perfect)

        # Degraded: internal hole + halo outside + blurred RGB
        from scipy import ndimage
        pr_rgb = np.stack([ndimage.gaussian_filter(gt_rgb[..., c], 3.0) for c in range(3)], -1)
        pr_a = gt_a.copy()
        pr_a[40:60, 50:70] = 0.3  # internal see-through hole
        pr_a[10:20, 10:25] = 0.25  # external wispy floater halo
        bad = M.score_image_pair(pr_rgb, pr_a, gt_rgb, gt_a)
        self.assertGreater(bad['alpha_hole_rate'], 0.05)
        self.assertGreater(bad['halo_spill_rate'], 0.02)
        self.assertLess(bad['edge_energy_ratio'], 0.5)

    def test_geometry_pair_and_clip_flicker(self):
        gt_a = np.ones((64, 64), dtype=np.float32)
        gt_d = np.full((64, 64), 2.0, dtype=np.float32)
        pr_d = np.full((64, 64), 2.01, dtype=np.float32)  # 0.01 bake units = 20 mm at scale=0.5
        gt_n = np.broadcast_to([0.0, 0.0, 1.0], (64, 64, 3)).astype(np.float32).copy()
        # 10 deg rotated normal
        ang = np.radians(10.0)
        pr_n = np.broadcast_to([np.sin(ang), 0.0, np.cos(ang)], (64, 64, 3)).astype(np.float32).copy()
        g = M.score_geometry_pair(pr_d, pr_n, gt_a, gt_d, gt_n, gt_a, scale_units_per_m=0.5)
        self.assertAlmostEqual(g['depth_mae_mm'], 20.0, places=1)
        self.assertAlmostEqual(g['normal_err_med_deg'], 10.0, places=1)

        # Clip flicker: smooth ramp vs alternating strobe
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            smooth_p, strobe_p = [], []
            for t in range(5):
                bg = np.full((64, 64, 3), 120, dtype=np.uint8)
                s = bg.copy(); s[16:48, 16:48] = (100 + t * 5, 80, 70)
                st = bg.copy(); st[16:48, 16:48] = (140 if t % 2 == 0 else 80, 80, 70)
                p1, p2 = td / f'sm_{t:02d}.png', td / f'st_{t:02d}.png'
                Image.fromarray(s).save(p1); Image.fromarray(st).save(p2)
                smooth_p.append(p1); strobe_p.append(p2)
            r_sm = M.score_clip_sequence(smooth_p)
            r_st = M.score_clip_sequence(strobe_p)
            self.assertLess(r_sm['flicker_hf_energy'], 0.5)
            self.assertGreater(r_st['flicker_hf_energy'], 15.0)

            # Interleaved multi-camera frames (-v0 / -v1) must be grouped per camera before diffing.
            multi = []
            for t in range(4):
                v0 = np.full((64, 64, 3), 120, dtype=np.uint8); v0[16:48, 16:48] = (200, 50, 50)
                v1 = np.full((64, 64, 3), 120, dtype=np.uint8); v1[16:48, 16:48] = (50, 50, 200)
                p0, p1 = td / f'walking-f{t:03d}-v0.jpg', td / f'walking-f{t:03d}-v1.jpg'
                Image.fromarray(v0).save(p0); Image.fromarray(v1).save(p1)
                multi.extend([p0, p1])
            r_multi = M.score_clip_sequence(multi)
            self.assertEqual(r_multi['views'], 2)
            self.assertLess(r_multi['flicker_hf_energy'], 1.0)

    def test_normals_from_depth_matches_opencv_convention(self):
        # Tilted plane z(x, y) = 2.0 + 0.3 * x in camera space (viewmat = I, +Z into scene)
        # Normal facing camera: (+0.3, 0, -1) / sqrt(1.09)
        H, W = 64, 64
        K = np.array([[100.0, 0.0, 32.0], [0.0, 100.0, 32.0], [0.0, 0.0, 1.0]])
        yy, xx = np.mgrid[0:H, 0:W].astype(np.float64)
        # Exact intersection of ray ((u-cx)/fx, (v-cy)/fy, 1) * z with plane z - 0.3*x = 2.0
        denom = 1.0 - 0.3 * (xx - 32.0) / 100.0
        z = 2.0 / denom
        alpha = np.ones((H, W), dtype=np.float64)
        n_est = ES.normals_from_depth(z, alpha, K, np.eye(4), smooth=0.0)
        n_gt = np.array([0.3, 0.0, -1.0]); n_gt /= np.linalg.norm(n_gt)
        ang = np.degrees(np.arccos(np.clip((n_est[16:48, 16:48] * n_gt).sum(-1), -1.0, 1.0)))
        self.assertLess(float(np.median(ang)), 0.5)


class TestVisualCriticAndCpuEval(unittest.TestCase):
    def test_weighted_composite_prioritizes_face_and_coherence(self):
        # High face + coherence, weaker hands/multiview
        a = VC.weighted_composite({
            'face_identity_score': 9.0, 'coherence_sealed_score': 9.0,
            'art_style_shading_score': 7.0, 'multiview_consistency_score': 6.0, 'hands_silhouette_score': 5.0,
        })
        # Melted face + holes, crisp hands/multiview
        b = VC.weighted_composite({
            'face_identity_score': 5.0, 'coherence_sealed_score': 5.0,
            'art_style_shading_score': 7.0, 'multiview_consistency_score': 9.0, 'hands_silhouette_score': 9.0,
        })
        self.assertGreater(a, b + 15.0)

    def test_blind_compare_prompt_and_deterministic_swap(self):
        self.assertEqual(VC.DEFAULT_MODEL, 'gemini-4-helium')
        s1 = VC.deterministic_swap('454', '3dgs', '2dgs', seed=0)
        s2 = VC.deterministic_swap('454', '3dgs', '2dgs', seed=0)
        self.assertEqual(s1, s2)
        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            p1, p2 = td / 'a.png', td / 'b.png'
            Image.new('RGB', (64, 64), (100, 100, 100)).save(p1)
            Image.new('RGB', (64, 64), (150, 150, 150)).save(p2)
            pkt = VC.compare_candidates(p1, p2, '3dgs', '2dgs', '454', emit_prompt_only=True)
            self.assertEqual(pkt['mode'], 'prompt_only')
            self.assertEqual(set([pkt['left_label'], pkt['right_label']]), {'3dgs', '2dgs'})
            self.assertIn('CANDIDATE LEFT', pkt['prompt'])

    def test_cpu_eval_end_to_end_and_summarize(self):
        rng = np.random.default_rng(19)
        n = 300
        # Small sphere of Gaussians centered at origin
        pts = rng.normal(size=(n, 3))
        pts = (pts / np.linalg.norm(pts, axis=1, keepdims=True) * 0.25).astype(np.float32)
        scales = np.full((n, 3), -3.5, dtype=np.float32)
        quats = np.tile([1.0, 0.0, 0.0, 0.0], (n, 1)).astype(np.float32)
        opacities = np.full((n,), 3.0, dtype=np.float32)
        rgb = np.full((n, 3), [0.7, 0.3, 0.2], dtype=np.float32)

        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            npz = td / 'splat.npz'
            np.savez(npz, means=pts, scales=scales, quats=quats, opacities=opacities, rgb=rgb)
            # Minimal heldout dir with 1 view
            hdir = td / 'heldout'
            (hdir / 'images').mkdir(parents=True)
            import painted_views as PV
            vm, K = PV.camera(0, 5, 2.0, 27, [0.0, 0.0, 0.0], size=128)
            img = np.full((128, 128, 4), (122, 122, 122, 0), dtype=np.uint8)
            img[32:96, 32:96] = (178, 76, 51, 255)
            Image.fromarray(img, 'RGBA').save(hdir / 'images/000.png')
            np.savez(hdir / 'cameras.npz', viewmats=vm[None], Ks=K[None])
            (hdir / 'views.json').write_text(json.dumps({
                'views': [{'index': 0, 'name': 'check-0.png', 'role': 'heldout', 'background': [122, 122, 122]}]
            }))

            subj = {'id': 'unit-sphere', 'archetype': 'test', 'check_data': hdir, 'portraits': {}, 'clip_dirs': []}
            out_dir = td / 'run' / 'unit-sphere'
            res = ES.evaluate_subject(subj, npz, out_dir, label='cpu-test', render_size=128,
                                      turnaround_size=128, slide=0, run_critic=False, cpu_ok=True)
            self.assertEqual(res['renderer'], 'cpu-splat')
            self.assertEqual(res['heldout']['views_scored'], 1)
            self.assertTrue((out_dir / 'critic_sheet.png').exists())
            self.assertTrue((out_dir / 'heldout_sheet.png').exists())
            self.assertTrue((out_dir / 'benchmark_score.json').exists())

            md = ES.summarize_run(td / 'run')
            self.assertIn('unit-sphere', md)
            self.assertTrue((td / 'run/summary.json').exists())

    def test_colab_scripts_syntax_and_help(self):
        for s in ('hosts/colab/setup_bench.sh', 'hosts/colab/run_bench.sh'):
            subprocess.run(['bash', '-n', str(SUITE / s)], check=True)
        res = subprocess.run(['bash', str(SUITE / 'hosts/colab/run_bench.sh'), '--help'],
                             check=True, capture_output=True, text=True)
        self.assertIn('--gpu L4|T4', res.stdout)


if __name__ == '__main__':
    unittest.main()
