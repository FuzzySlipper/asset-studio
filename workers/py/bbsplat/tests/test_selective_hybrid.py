"""Unit tests for Selective Hybrid body mesh baker, accent partitioner, and mipmapped renderer (#11893)."""
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

BBSPLAT_ROOT = Path(__file__).resolve().parents[1]
SUITE_ROOT = BBSPLAT_ROOT.parent / "gsplat_suite"
for p in (str(BBSPLAT_ROOT), str(SUITE_ROOT / "painted")):
    if p not in sys.path:
        sys.path.insert(0, p)

import painted_views as PV  # noqa: E402
from bbsplat_gsplat import body_mesh_bake as BMB  # noqa: E402

try:
    import open3d as o3d  # noqa: F401
    HAS_OPEN3D = True
except ImportError:
    HAS_OPEN3D = False


def _make_uv_sphere(radius: float = 0.45, lat: int = 20, lon: int = 40):
    verts, uvs = [], []
    for i in range(lat + 1):
        theta = np.pi * i / lat
        y = radius * np.cos(theta)
        r = radius * np.sin(theta)
        for j in range(lon + 1):
            phi = 2.0 * np.pi * j / lon
            x = r * np.sin(phi)
            z = r * np.cos(phi)
            verts.append([x, y, z])
            uvs.append([j / lon, i / lat])
    verts = np.asarray(verts, dtype=np.float32)
    uvs = np.asarray(uvs, dtype=np.float32)
    faces = []
    stride = lon + 1
    for i in range(lat):
        for j in range(lon):
            a = i * stride + j
            b = a + 1
            c = (i + 1) * stride + j
            d = c + 1
            if i > 0:
                faces.append([a, c, b])
            if i < lat - 1:
                faces.append([b, c, d])
    faces = np.asarray(faces, dtype=np.int64)
    return verts, faces, uvs


class TestPartitionAndUVPacking(unittest.TestCase):
    def test_material_partition_selects_hair_drop_mode(self):
        V, F, UV = _make_uv_sphere()
        N = BMB.vertex_normals(V, F)
        mat_ids = np.zeros(len(F), dtype=np.int32)
        # Assign top hemisphere triangles to hair material 1
        centers_y = V[F].mean(axis=1)[:, 1]
        mat_ids[centers_y > 0.25] = 1
        mat_names = ["skin", "hair/braid-crown-auburn"]

        acc_mask, mode, info = BMB.partition_body_and_accent(V, F, N, mat_ids, mat_names, preset="auto")
        self.assertEqual(mode, "drop")
        self.assertEqual(info["mode"], "material")
        self.assertEqual(info["matched_materials"], ["hair/braid-crown-auburn"])
        self.assertTrue(np.array_equal(acc_mask, mat_ids == 1))

    def test_accent_parts_mixed_drops_hair_and_recesses_fur_and_coat_trim(self):
        V, F, _ = _make_uv_sphere(radius=0.5, lat=24, lon=48)
        N = BMB.vertex_normals(V, F)
        centers = V[F].mean(axis=1)
        # Partition sphere vertically: skin (0), hair (1), beard (2), wardrobe.neck (3), garment.waistcoat (4), wardrobe_hat (5)
        mat_ids = np.zeros(len(F), dtype=np.int32)
        mat_ids[centers[:, 1] > 0.42] = 5                               # wardrobe_hat (must NEVER match "robe"!)
        mat_ids[(centers[:, 1] > 0.35) & (centers[:, 1] <= 0.42)] = 1   # hair
        mat_ids[(centers[:, 1] > 0.25) & (centers[:, 1] <= 0.35) & (centers[:, 2] > 0.0)] = 2  # beard
        mat_ids[(centers[:, 1] > 0.10) & (centers[:, 1] <= 0.25)] = 3   # wardrobe.neck (fur capelet)
        mat_ids[centers[:, 1] <= 0.10] = 4                              # garment.waistcoat (coat)
        mat_names = ["skin", "hair/long", "beard/full", "wardrobe.neck", "garment.waistcoat", "wardrobe_hat_adventurer"]

        acc_mask, mode, info = BMB.partition_body_and_accent(
            V, F, N, mat_ids, mat_names,
            accent_parts=["hair", "beard", "neck", "coat-trim"],
        )
        self.assertEqual(mode, "mixed")
        self.assertEqual(info["mode"], "accent_parts")
        self.assertIn("wardrobe.neck", info["matched_materials"])
        self.assertIn("coat-trim", info["matched_zones"])

        drop_mask = info["_drop_mask"]
        recess_mask = info["_recess_mask"]
        # Hair & beard must be dropped from body mesh; fur neck & coat trim must be recessed; wardrobe_hat untouched!
        self.assertTrue(np.array_equal(drop_mask, (mat_ids == 1) | (mat_ids == 2)))
        self.assertFalse(bool((drop_mask & recess_mask).any()))
        self.assertFalse(bool(acc_mask[mat_ids == 5].any()))
        self.assertTrue(bool(recess_mask[mat_ids == 3].all()))
        # Only a subset of garment.waistcoat (bottom hem + front center slit) should be recessed
        coat_recessed = recess_mask[mat_ids == 4]
        self.assertTrue(bool(coat_recessed.any()))
        self.assertFalse(bool(coat_recessed.all()))
        self.assertTrue(np.array_equal(acc_mask, drop_mask | recess_mask))
        # Body retains everything except dropped hair/beard -> zero alpha holes under fur & coat trim
        self.assertEqual(info["body_tris"], int((~drop_mask).sum()))

    def test_zone_partition_preserves_front_face_on_body_mesh(self):
        V, F, _ = _make_uv_sphere(radius=0.5, lat=28, lon=56)
        N = BMB.vertex_normals(V, F)
        mat_ids = np.zeros(len(F), dtype=np.int32)

        acc_mask, mode, info = BMB.partition_body_and_accent(V, F, N, mat_ids, ["monolith"], preset="knight-fur-cloak")
        self.assertEqual(mode, "recess")
        self.assertEqual(info["preset"], "knight-fur-cloak")
        self.assertGreater(info["accent_tris"], 50)
        self.assertGreater(info["body_tris"], 200)

        # Face front center (y_norm ~ 0.90, z > 0.2, x ~ 0) must stay on opaque body mesh (not accent!)
        centers = V[F].mean(axis=1)
        yn = (centers[:, 1] - V[:, 1].min()) / (V[:, 1].max() - V[:, 1].min())
        face_mid = (yn > 0.87) & (yn < 0.92) & (centers[:, 2] > 0.20) & (np.abs(centers[:, 0]) < 0.04)
        self.assertTrue(face_mid.any())
        self.assertFalse(acc_mask[face_mid].any())

    def test_pack_multimaterial_uvs_and_box_atlas(self):
        V, F, UV = _make_uv_sphere(lat=12, lon=24)
        N = BMB.vertex_normals(V, F)
        mat_ids = (np.arange(len(F)) % 3).astype(np.int32)
        bV, bN, bF, bUV = BMB.pack_multimaterial_uvs(V, N, F, UV, mat_ids)
        self.assertEqual(len(bF), len(F))
        self.assertGreaterEqual(float(bUV.min()), 0.0)
        self.assertLessEqual(float(bUV.max()), 1.0)

        xV, xF, xUV = BMB.build_box_atlas_uvs(V, F)
        self.assertEqual(len(xF), len(F))
        self.assertGreaterEqual(float(xUV.min()), 0.0)
        self.assertLessEqual(float(xUV.max()), 1.0)

    def test_pack_multimaterial_uvs_gives_skin_dedicated_quadrant(self):
        V, F, UV = _make_uv_sphere(lat=10, lon=20)
        N = BMB.vertex_normals(V, F)
        mat_names = ["skin", "eye/sclera", "eye/iris", "garment/tunic", "boots/leather"]
        mat_ids = (np.arange(len(F)) % len(mat_names)).astype(np.int32)
        bV, bN, bF, bUV = BMB.pack_multimaterial_uvs(V, N, F, UV, mat_ids, mat_names=mat_names)

        # Skin faces come first in sorted unique mat_ids -> must sit inside [0, 0.5] x [0, 0.5]
        # spanning nearly the full 0.5 x 0.5 (2x2 quadrant) rather than a 1/3 x 1/3 or 1/4 x 1/4 cell.
        n_skin_f = int((mat_ids == 0).sum())
        skin_verts = np.unique(bF[:n_skin_f].reshape(-1))
        other_verts = np.unique(bF[n_skin_f:].reshape(-1))
        skin_uv = bUV[skin_verts]
        other_uv = bUV[other_verts]

        self.assertGreater(float(skin_uv[:, 0].max() - skin_uv[:, 0].min()), 0.42)
        self.assertGreater(float(skin_uv[:, 1].max() - skin_uv[:, 1].min()), 0.42)
        self.assertLessEqual(float(skin_uv[:, 0].max()), 0.5)
        self.assertLessEqual(float(skin_uv[:, 1].max()), 0.5)
        # Zero overlap: no non-skin vertex may lie inside the skin 2x2 quadrant [0, 0.5) x [0, 0.5)
        in_skin_quad = (other_uv[:, 0] < 0.5) & (other_uv[:, 1] < 0.5)
        self.assertFalse(bool(in_skin_quad.any()))

    def test_pack_multimaterial_uvs_occluded_separation_and_area_fill(self):
        V, F, UV = _make_uv_sphere(lat=12, lon=24)
        N = BMB.vertex_normals(V, F)
        mat_names = ["skin", "garment/coat", "garment/trousers", "garment/boots", "hat"]
        mat_ids = (np.arange(len(F)) % len(mat_names)).astype(np.int32)
        # Mark half of all triangles as permanently occluded interior triangles
        vis_mask = np.ones(len(F), dtype=bool)
        vis_mask[::2] = False
        bV, bN, bF, bUV, bMID = BMB.pack_multimaterial_uvs(
            V, N, F, UV, mat_ids, mat_names=mat_names, visible_tri_mask=vis_mask, tight_crop_uv=True,
            return_tri_mat_ids=True,
        )
        self.assertEqual(len(bF), len(F))
        self.assertEqual(len(bMID), len(F))
        # Every reordered triangle must retain its true original material count
        for m in range(len(mat_names)):
            self.assertEqual(int((bMID == m).sum()), int((mat_ids == m).sum()))
        self.assertGreaterEqual(float(bUV.min()), 0.0)
        self.assertLessEqual(float(bUV.max()), 1.0)
        # Occluded triangles are appended last (highest mat_id) and must stay compact (<=12% of atlas area)
        n_occ = int((~vis_mask).sum())
        occ_v = np.unique(bF[-n_occ:].reshape(-1))
        occ_uv = bUV[occ_v]
        occ_area = float((occ_uv[:, 0].max() - occ_uv[:, 0].min()) * (occ_uv[:, 1].max() - occ_uv[:, 1].min()))
        self.assertLess(occ_area, 0.12)


@unittest.skipUnless(HAS_OPEN3D, "open3d not available")
class TestBodyBakeAndMipmapRenderer(unittest.TestCase):
    def test_bake_and_mipmapped_render_roundtrip(self):
        import open3d as o3d

        V, F, UV = _make_uv_sphere(radius=0.45, lat=24, lon=48)
        N = BMB.vertex_normals(V, F)

        scene = o3d.t.geometry.RaycastingScene()
        scene.add_triangles(o3d.core.Tensor(V), o3d.core.Tensor(F.astype(np.uint32)))

        # Synthesize 14 clean views (8 equatorial + 3 high + 3 low, matching painted_views coverage)
        sz = 192
        cam_specs = [(float(az), 8.0) for az in range(0, 360, 45)]
        cam_specs += [(float(az), 55.0) for az in (0, 120, 240)]
        cam_specs += [(float(az), -55.0) for az in (60, 180, 300)]
        views = []
        for idx, (az, el) in enumerate(cam_specs):
            vm, K = PV.camera(az, el, 2.3, 27.0, [0.0, 0.0, 0.0], size=sz)
            R, t = vm[:3, :3].astype(np.float64), vm[:3, 3].astype(np.float64)
            cam_pos = -R.T @ t
            u = np.arange(sz, dtype=np.float64) + 0.5
            x = (u - K[0, 2]) / K[0, 0]
            y = (u - K[1, 2]) / K[1, 1]
            d = np.stack(np.broadcast_arrays(x[None, :], y[:, None], np.ones((sz, sz))), axis=-1) @ R
            d /= np.maximum(np.linalg.norm(d, axis=-1, keepdims=True), 1e-9)
            ans = scene.cast_rays(o3d.core.Tensor(np.concatenate([np.broadcast_to(cam_pos, d.shape), d], -1).astype(np.float32)))
            th = ans["t_hit"].numpy()
            hit = np.isfinite(th)
            rgba = np.zeros((sz, sz, 4), dtype=np.uint8)
            if np.any(hit):
                hy, hx = np.nonzero(hit)
                pw = cam_pos[None, :] + th[hy, hx, None] * d[hy, hx]
                r = 0.5 + 0.38 * np.sin(9.0 * pw[:, 0])
                g = 0.5 + 0.38 * np.cos(9.0 * pw[:, 1])
                b = 0.5 + 0.38 * np.sin(9.0 * pw[:, 2])
                col = np.stack([r, g, b], axis=-1)
                rgba[hy, hx, :3] = np.clip(np.rint(col * 255.0), 0, 255).astype(np.uint8)
                rgba[hy, hx, 3] = 255
            views.append({"name": f"v-{idx}", "viewmat": vm, "K": K, "rgba": rgba})

        atlas_u8, stats = BMB.bake_body_albedo_atlas(V, F, N, UV, V, F, views, tex_size=512)
        self.assertGreater(stats["seen_frac"], 0.85)

        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            alb_p = td_p / "body_albedo.png"
            npz_p = td_p / "body_mesh.npz"
            Image.fromarray(atlas_u8, "RGB").save(alb_p)
            np.savez_compressed(
                npz_p,
                body_V=V, body_N=N, body_F=F.astype(np.int32), body_UV=UV,
                accent_V=np.zeros((0, 3), np.float32), accent_N=np.zeros((0, 3), np.float32),
                accent_F=np.zeros((0, 3), np.int32),
                accent_init_pts=np.zeros((0, 3), np.float32), accent_init_cols=np.zeros((0, 3), np.float32),
            )
            ren = BMB.MipmappedBodyRenderer(npz_p, alb_p)
            vm0, K0 = views[0]["viewmat"], views[0]["K"]
            out = ren.render(vm0, K0, sz, sz)
            fg = views[0]["rgba"][..., 3] > 200
            err = np.abs(out["rgb"][fg] - views[0]["rgba"][fg, :3].astype(np.float32) / 255.0).mean()
            self.assertLess(float(err), 0.03)
            # Depth should be finite ~1.85..2.3 on foreground
            self.assertGreater(float(out["depth"][fg].min()), 1.5)
            self.assertLess(float(out["depth"][fg].max()), 2.6)


class TestSliceHybrid(unittest.TestCase):
    def test_slice_hybrid_excludes_hat_and_selects_requested_parts(self):
        from bbsplat_gsplat import slice_hybrid as SH
        from unittest.mock import patch

        V, F, UV = _make_uv_sphere(radius=0.5, lat=20, lon=40)
        N = BMB.vertex_normals(V, F)
        centers = V[F].mean(axis=1)
        mat_ids = np.zeros(len(F), dtype=np.int32)
        mat_ids[centers[:, 1] > 0.35] = 1                               # wardrobe_hat
        mat_ids[(centers[:, 1] > 0.20) & (centers[:, 1] <= 0.35)] = 2   # hair/long
        mat_ids[(centers[:, 1] > 0.05) & (centers[:, 1] <= 0.20)] = 3   # wardrobe.neck
        mat_names = ["skin", "wardrobe_hat_brim", "hair/long", "wardrobe.neck"]

        # Place synthetic BBSplat cards on hat (y=0.45), hair (y=0.28), neck (y=0.12), and lower body (y=-0.35)
        n_c = 40
        xyz = np.zeros((n_c, 3), dtype=np.float32)
        for i in range(10):
            ang = 2.0 * np.pi * i / 10.0
            r_hat = np.sqrt(max(0.25 - 0.45 * 0.45, 0.001))
            r_hair = np.sqrt(0.25 - 0.28 * 0.28)
            r_neck = np.sqrt(0.25 - 0.12 * 0.12)
            r_body = np.sqrt(0.25 - 0.35 * 0.35)
            xyz[i] = [r_hat * np.cos(ang), 0.45, r_hat * np.sin(ang)]
            xyz[10 + i] = [r_hair * np.cos(ang), 0.28, r_hair * np.sin(ang)]
            xyz[20 + i] = [r_neck * np.cos(ang), 0.12, r_neck * np.sin(ang)]
            xyz[30 + i] = [r_body * np.cos(ang), -0.35, r_body * np.sin(ang)]

        with tempfile.TemporaryDirectory() as td:
            src_npz = Path(td) / "model_exact.npz"
            np.savez_compressed(
                src_npz,
                xyz=xyz,
                f_dc=np.zeros((n_c, 3), np.float32),
                scales=np.full((n_c, 2), -4.0, np.float32),
                quats=np.tile(np.array([[1.0, 0.0, 0.0, 0.0]], np.float32), (n_c, 1)),
                normals=xyz / np.maximum(np.linalg.norm(xyz, axis=1, keepdims=True), 1e-6),
                tex_alpha=np.full((n_c, 16, 16), 2.0, np.float32),
                tex_color=np.zeros((n_c, 3, 16, 16), np.float32),
            )
            fake_geom = {"V": V, "N": N, "F": F, "UV": UV, "mat_ids": mat_ids, "mat_names": mat_names, "has_uv": True}
            with patch.object(BMB, "read_glb_geometry", return_value=fake_geom):
                sliced, stats = SH.slice_bbsplat_accents(
                    src_npz,
                    Path(td) / "dummy.glb",
                    accent_parts=["hair", "neck"],
                    margin_m=0.05,
                    seam_overlap_m=0.01,
                )
        kept_y = sliced["xyz"][:, 1]
        # Must keep hair (0.28) and neck (0.12), and exclude BOTH hat (0.45) and lower body (-0.35)!
        self.assertEqual(stats["final_cards"], 20)
        self.assertTrue(bool(((kept_y > 0.05) & (kept_y < 0.35)).all()))


if __name__ == "__main__":
    unittest.main()
