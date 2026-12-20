"""Unit tests for automatic UV overlap / tiling detection in body_mesh_bake."""
import numpy as np
from bbsplat_gsplat.body_mesh_bake import inspect_uv_quality


def _grid_uv_mesh(nx: int, ny: int, u_offset: float = 0.0, u_scale: float = 1.0):
    us = np.linspace(u_offset, u_offset + u_scale, nx + 1)
    vs = np.linspace(0.0, 1.0, ny + 1)
    uu, vv = np.meshgrid(us, vs)
    uv = np.stack([uu.ravel(), vv.ravel()], axis=1).astype(np.float32)
    faces = []
    for j in range(ny):
        for i in range(nx):
            a = j * (nx + 1) + i
            b = a + 1
            c = a + (nx + 1)
            d = c + 1
            faces.append([a, b, d])
            faces.append([a, d, c])
    return uv, np.asarray(faces, dtype=np.int64)


def test_clean_non_overlapping_uv_passes():
    uv, f = _grid_uv_mesh(8, 8, u_offset=0.05, u_scale=0.85)
    audit = inspect_uv_quality(uv, f)
    assert not audit["needs_unwrap"], audit
    assert audit["reason"] == "ok"


def test_overlapping_joined_garments_detected():
    uv1, f1 = _grid_uv_mesh(8, 8, u_offset=0.0, u_scale=0.9)
    uv2, f2 = _grid_uv_mesh(8, 8, u_offset=0.0, u_scale=0.9)
    uv = np.concatenate([uv1, uv2], axis=0)
    f = np.concatenate([f1, f2 + len(uv1)], axis=0)
    audit = inspect_uv_quality(uv, f, np.zeros(len(f), dtype=np.int32))
    assert audit["needs_unwrap"], audit
    assert "uv_area_overflow" in audit["reason"] or "uv_overlap" in audit["reason"]


def test_separate_materials_with_own_uv_tiles_pass():
    uv1, f1 = _grid_uv_mesh(8, 8, u_offset=0.05, u_scale=0.85)
    uv2, f2 = _grid_uv_mesh(8, 8, u_offset=0.05, u_scale=0.85)
    uv = np.concatenate([uv1, uv2], axis=0)
    f = np.concatenate([f1, f2 + len(uv1)], axis=0)
    mids = np.concatenate([np.zeros(len(f1), dtype=np.int32), np.ones(len(f2), dtype=np.int32)])
    audit = inspect_uv_quality(uv, f, mids)
    assert not audit["needs_unwrap"], audit


def test_tiled_out_of_range_uv_detected():
    uv, f = _grid_uv_mesh(8, 8, u_offset=0.0, u_scale=3.0)
    audit = inspect_uv_quality(uv, f)
    assert audit["needs_unwrap"], audit
    assert "tiled_or_oob" in audit["reason"]
