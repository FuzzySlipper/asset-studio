#!/usr/bin/env python3
"""Multi-view source-stability toolkit for painted_views.py & splat datasets (asset-studio #11893).

Ports proven VDTM pre-bake stabilizers to perspective exact-camera multi-view rigs and adds
zero-UV 3D projective re-conditioning for Nano Banana 3:

  1. Rim decontamination (`clean_view_rim`):
     Erodes antialiased cutout rims and fills rim/exterior RGB from nearest interior donors
     (preserving original alpha) so grey cutout halos never bleed into projections or splats.
  2. Coarse-to-fine 3D projective re-conditioning (`project_views_onto_tile`, `project_views_onto_grid`):
     Raycasts target camera tiles onto the scaffold mesh (zero UVs required!), visibility-tests
     against already-painted anchor views (e.g. cardinal / diagonal), blends sharp cosine-weighted
     colors onto seen surfaces, and falls back smoothly to view-independent clay shading on unseen
     regions while emitting an unseen-region edit mask.
  3. Perspective overlap RGB gain calibration (`solve_perspective_overlap_gains`):
     Anchors the front view (yaw≈0) to gain 1.0, samples unoccluded overlapping 3D scaffold points
     across all views, and solves regularized log-space per-channel gains clamped to [0.84, 1.20].
  4. 3D-projected face feature TPS lock (`align_face_views_tps`, `fit_tps_warp_anchors`):
     Projects the canonical front face onto target head/face views via the scaffold mesh, estimates
     local eye/brow/nose/mouth patch shifts via normalized cross-correlation (NCC) with MAD outlier
     rejection, and fits a regularized Thin-Plate Spline (RBFInterpolator) pinned to zero outside
     the head. Also exposes direct anchor-pair TPS fitting compatible with Parahuman 26-anchor SAM3.
  5. R^2- and horizon-gated SH1 directional delighting (`delight_views_sh1`):
     Removes baked directional key-light gradients only when within-cluster normal regression
     explains >= 15% of luminance variance AND the estimated light lies above the horizon.
  6. Non-circular 3D surface multi-view consistency meter (`measure_multiview_consistency`):
     Quantifies cross-view RGB disagreement on the 3D scaffold body and front face before baking.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.interpolate import RBFInterpolator


GREY = 128


# ── Color space helpers ──────────────────────────────────────────────────────

def srgb_to_linear(x: np.ndarray) -> np.ndarray:
    x = np.clip(np.asarray(x, dtype=np.float32), 0.0, 1.0)
    return np.where(x <= 0.04045, x / 12.92, np.power((x + 0.055) / 1.055, 2.4)).astype(np.float32)


def linear_to_srgb(x: np.ndarray) -> np.ndarray:
    x = np.clip(np.asarray(x, dtype=np.float32), 0.0, 1.0)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(np.maximum(x, 1e-12), 1.0 / 2.4) - 0.055).astype(
        np.float32
    )


# ── 1. Rim decontamination (VDTM _clean_view_for_bake) ───────────────────────

def clean_view_rim(
    rgba: np.ndarray,
    erode_px: int = 2,
    alpha_thresh: int = 96,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Strip antialiased cutout grey halos before bilinear projection or splat training.

    Args:
        rgba: (H, W, 4) uint8 RGBA image.
        erode_px: inward erosion radius in pixels for clean interior RGB donors.
        alpha_thresh: alpha threshold defining opaque foreground.

    Returns:
        cleaned_rgba: (H, W, 4) uint8 RGBA with interior-donor RGB on rim/exterior, original alpha intact.
        lin_rgb:      (H, W, 3) float32 linear RGB of cleaned image.
        solid:        (H, W) bool mask (`alpha > alpha_thresh`).
        dist_in:      (H, W) float32 inward pixel distance from silhouette boundary.
    """
    arr = np.asarray(rgba, dtype=np.uint8)
    alpha = arr[..., 3]
    solid = alpha > int(alpha_thresh)
    if not np.any(solid):
        zeros_lin = np.zeros((arr.shape[0], arr.shape[1], 3), dtype=np.float32)
        return arr.copy(), zeros_lin, solid, np.zeros(alpha.shape, dtype=np.float32)

    H, W = solid.shape
    ys, xs = np.nonzero(solid)
    pad = max(int(erode_px) + 6, 8)
    y0, y1 = max(0, int(ys.min()) - pad), min(H, int(ys.max()) + pad + 1)
    x0, x1 = max(0, int(xs.min()) - pad), min(W, int(xs.max()) + pad + 1)

    sub_solid = solid[y0:y1, x0:x1]
    sub_clean = ndimage.binary_erosion(sub_solid, iterations=int(erode_px)) if erode_px > 0 else sub_solid
    if not np.any(sub_clean):
        sub_clean = sub_solid

    dist_in = np.zeros((H, W), dtype=np.float32)
    dist_in[y0:y1, x0:x1] = ndimage.distance_transform_edt(sub_solid).astype(np.float32)

    rgb = arr[..., :3].copy()
    sub_rep = ~sub_clean
    if np.any(sub_rep):
        _, donor_idx = ndimage.distance_transform_edt(~sub_clean, return_indices=True)
        sub_rgb = rgb[y0:y1, x0:x1]
        sub_src = arr[y0:y1, x0:x1, :3]
        sub_rgb[sub_rep] = sub_src[donor_idx[0][sub_rep], donor_idx[1][sub_rep]]

    cleaned_rgba = np.empty_like(arr)
    cleaned_rgba[..., :3] = rgb
    cleaned_rgba[..., 3] = alpha
    lin_rgb = srgb_to_linear(rgb.astype(np.float32) / 255.0)
    return cleaned_rgba, lin_rgb, solid, dist_in


def _bilinear_sample_px(img: np.ndarray, x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Bilinear sample (H, W, C) float32 image at continuous pixel coordinates (x, y)."""
    h, w = img.shape[0], img.shape[1]
    fx = np.clip(x, 0.0, max(w - 1.001, 0.0))
    fy = np.clip(y, 0.0, max(h - 1.001, 0.0))
    x0 = fx.astype(np.int32)
    y0 = fy.astype(np.int32)
    x1 = np.minimum(x0 + 1, w - 1)
    y1 = np.minimum(y0 + 1, h - 1)
    tx = (fx - x0)[..., None]
    ty = (fy - y0)[..., None]
    c00 = img[y0, x0]
    c10 = img[y0, x1]
    c01 = img[y1, x0]
    c11 = img[y1, x1]
    return (c00 * (1.0 - tx) + c10 * tx) * (1.0 - ty) + (c01 * (1.0 - tx) + c11 * tx) * ty


# ── Open3D raycasting & geometry helpers ─────────────────────────────────────

def vertex_normals(p: np.ndarray, f: np.ndarray) -> np.ndarray:
    p64 = np.asarray(p, dtype=np.float64)
    f64 = np.asarray(f, dtype=np.int64)
    fn = np.cross(p64[f64[:, 1]] - p64[f64[:, 0]], p64[f64[:, 2]] - p64[f64[:, 0]])
    n = np.zeros_like(p64)
    for k in range(3):
        np.add.at(n, f64[:, k], fn)
    return (n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)).astype(np.float32)


def build_raycast_scene(p: np.ndarray, f: np.ndarray):
    import open3d as o3d

    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(
        o3d.core.Tensor(np.asarray(p, dtype=np.float32)),
        o3d.core.Tensor(np.asarray(f, dtype=np.uint32)),
    )
    return scene


def compute_vertex_ao(scene, p: np.ndarray, n: np.ndarray, rays: int = 64, reach: float = 0.3) -> np.ndarray:
    """View-independent per-vertex hemisphere ambient occlusion (matches painted_views.occlusion)."""
    import open3d as o3d

    p32 = np.asarray(p, dtype=np.float32)
    n32 = np.asarray(n, dtype=np.float32)
    rng = np.random.default_rng(7)
    open_ = np.zeros(len(p32), dtype=np.float32)
    for _ in range(rays):
        d = rng.normal(size=p32.shape).astype(np.float32)
        d /= np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-9)
        d = n32 + d
        d /= np.maximum(np.linalg.norm(d, axis=1, keepdims=True), 1e-9)
        r = np.concatenate([p32 + n32 * 2e-3, d], axis=1).astype(np.float32)
        t = scene.cast_rays(o3d.core.Tensor(r))["t_hit"].numpy()
        open_ += t > reach
    return open_ / float(rays)


def sample_mesh_surface_points(
    p: np.ndarray,
    f: np.ndarray,
    n: np.ndarray,
    count: int = 12000,
    seed: int = 42,
) -> Tuple[np.ndarray, np.ndarray]:
    """Area-weighted deterministic surface point + outward normal sampling on scaffold mesh."""
    p64 = np.asarray(p, dtype=np.float64)
    f64 = np.asarray(f, dtype=np.int64)
    n64 = np.asarray(n, dtype=np.float64)
    v0, v1, v2 = p64[f64[:, 0]], p64[f64[:, 1]], p64[f64[:, 2]]
    areas = 0.5 * np.linalg.norm(np.cross(v1 - v0, v2 - v0), axis=1)
    total = float(areas.sum())
    if total <= 1e-12:
        idx = np.arange(min(count, len(p64)))
        return p64[idx].astype(np.float32), n64[idx].astype(np.float32)
    probs = areas / total
    rng = np.random.default_rng(seed)
    tri_idx = rng.choice(len(f64), size=count, replace=True, p=probs)
    r1 = np.sqrt(rng.random(count))
    r2 = rng.random(count)
    b0 = 1.0 - r1
    b1 = r1 * (1.0 - r2)
    b2 = r1 * r2
    tri = f64[tri_idx]
    pts = b0[:, None] * p64[tri[:, 0]] + b1[:, None] * p64[tri[:, 1]] + b2[:, None] * p64[tri[:, 2]]
    nrm = b0[:, None] * n64[tri[:, 0]] + b1[:, None] * n64[tri[:, 1]] + b2[:, None] * n64[tri[:, 2]]
    nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-9)
    return pts.astype(np.float32), nrm.astype(np.float32)


def _project_points_visible(
    scene,
    pts_w: np.ndarray,
    nrm_w: np.ndarray,
    viewmat: np.ndarray,
    K: np.ndarray,
    width: int,
    height: int,
    *,
    min_cos: float = 0.15,
    height_scale: float = 1.0,
    vis_tol: float = 0.007,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Project 3D points into perspective OpenCV camera and test Open3D ray-cast visibility.

    Returns:
        valid_idx: (M,) int64 indices into pts_w passing facing, bounds, and ray-visibility checks.
        px_x:      (M,) float32 continuous pixel x coordinate (0..W-1).
        px_y:      (M,) float32 continuous pixel y coordinate (0..H-1).
        cos_ang:   (M,) float32 facing cosine dot(n, view_dir) > min_cos.
    """
    import open3d as o3d

    vm = np.asarray(viewmat, dtype=np.float64)
    Km = np.asarray(K, dtype=np.float64)
    R = vm[:3, :3]
    t = vm[:3, 3]
    cam_pos = (-R.T @ t).astype(np.float64)

    pts64 = np.asarray(pts_w, dtype=np.float64)
    nrm64 = np.asarray(nrm_w, dtype=np.float64)

    to_cam = cam_pos[None, :] - pts64
    dist = np.linalg.norm(to_cam, axis=1)
    v_dir = to_cam / np.maximum(dist[:, None], 1e-9)
    cos_all = (nrm64 * v_dir).sum(axis=1)

    p_cam = pts64 @ R.T + t[None, :]
    z = p_cam[:, 2]
    ok = (cos_all > min_cos) & (z > 1e-4)
    if not np.any(ok):
        empty_i = np.empty(0, dtype=np.int64)
        empty_f = np.empty(0, dtype=np.float32)
        return empty_i, empty_f, empty_f, empty_f

    idx = np.flatnonzero(ok)
    inv_z = 1.0 / z[idx]
    # painted_views.py pixel centers sit at (ix + 0.5, iy + 0.5)
    ux = Km[0, 0] * p_cam[idx, 0] * inv_z + Km[0, 2] - 0.5
    vy = Km[1, 1] * p_cam[idx, 1] * inv_z + Km[1, 2] - 0.5
    in_b = (ux >= 1.0) & (ux <= width - 2.0) & (vy >= 1.0) & (vy <= height - 2.0)
    if not np.any(in_b):
        empty_i = np.empty(0, dtype=np.int64)
        empty_f = np.empty(0, dtype=np.float32)
        return empty_i, empty_f, empty_f, empty_f

    idx = idx[in_b]
    ux = ux[in_b]
    vy = vy[in_b]
    cos_v = cos_all[idx]

    # Exact camera-to-surface visibility ray (avoids normal-offset self-hits on thin cloth)
    ray_dir = (pts64[idx] - cam_pos[None, :]) / np.maximum(dist[idx, None], 1e-9)
    origins = np.broadcast_to(cam_pos.astype(np.float32), (len(idx), 3))
    rays = np.concatenate([origins, ray_dir.astype(np.float32)], axis=1)
    t_hit = scene.cast_rays(o3d.core.Tensor(rays))["t_hit"].numpy()
    tol = float(vis_tol * height_scale)
    vis = np.isfinite(t_hit) & (t_hit >= dist[idx] - tol)
    if not np.any(vis):
        empty_i = np.empty(0, dtype=np.int64)
        empty_f = np.empty(0, dtype=np.float32)
        return empty_i, empty_f, empty_f, empty_f

    return (
        idx[vis],
        ux[vis].astype(np.float32),
        vy[vis].astype(np.float32),
        cos_v[vis].astype(np.float32),
    )


def raycast_tile_geometry(
    scene,
    p: np.ndarray,
    f: np.ndarray,
    n: np.ndarray,
    ao: np.ndarray,
    viewmat: np.ndarray,
    K: np.ndarray,
    size: int,
    bbox: Optional[Tuple[int, int, int, int]] = None,
) -> Dict[str, np.ndarray]:
    """Raycast a perspective tile camera (or sub-bbox y0, y1, x0, x1) onto the scaffold mesh."""
    import open3d as o3d

    vm = np.asarray(viewmat, dtype=np.float64)
    Km = np.asarray(K, dtype=np.float64)
    R = vm[:3, :3]
    t = vm[:3, 3]
    cam_pos = -R.T @ t

    if bbox is None:
        y0, y1, x0, x1 = 0, int(size), 0, int(size)
    else:
        y0, y1, x0, x1 = bbox
    H, W = y1 - y0, x1 - x0

    ux = np.arange(x0, x1, dtype=np.float64) + 0.5
    uy = np.arange(y0, y1, dtype=np.float64) + 0.5
    x = (ux - Km[0, 2]) / Km[0, 0]
    y = (uy - Km[1, 2]) / Km[1, 1]
    d = np.stack(np.broadcast_arrays(x[None, :], y[:, None], np.ones((H, W))), axis=-1) @ R
    d /= np.maximum(np.linalg.norm(d, axis=-1, keepdims=True), 1e-9)
    rays = np.concatenate([np.broadcast_to(cam_pos, d.shape), d], axis=-1).astype(np.float32)

    ans = scene.cast_rays(o3d.core.Tensor(rays))
    t_hit = ans["t_hit"].numpy()
    hit = np.isfinite(t_hit)
    pid = ans["primitive_ids"].numpy()
    uv = ans["primitive_uvs"].numpy()

    pos_w = np.zeros((H, W, 3), dtype=np.float32)
    nrm_w = np.zeros((H, W, 3), dtype=np.float32)
    clay_shade = np.full((H, W), GREY / 255.0, dtype=np.float32)

    if np.any(hit):
        hy, hx = np.nonzero(hit)
        tri = f[pid[hy, hx]]
        u0 = uv[hy, hx, 0]
        u1 = uv[hy, hx, 1]
        b = np.stack([1.0 - u0 - u1, u0, u1], axis=-1)
        pw = cam_pos.astype(np.float32)[None, :] + t_hit[hy, hx, None] * d[hy, hx].astype(np.float32)
        nn = (n[tri] * b[..., None]).sum(axis=1)
        nn /= np.maximum(np.linalg.norm(nn, axis=1, keepdims=True), 1e-9)
        # Flip thin back-facing cloth normals toward the viewing ray
        nn = np.where((nn * d[hy, hx]).sum(axis=1, keepdims=True) > 0.0, -nn, nn)
        a = (ao[tri] * b).sum(axis=1)
        shade = 0.80 * (0.30 + 0.70 * a) * (0.72 + 0.28 * (0.5 + 0.5 * nn[:, 1]))
        pos_w[hy, hx] = pw
        nrm_w[hy, hx] = nn.astype(np.float32)
        clay_shade[hy, hx] = np.clip(shade, 0.0, 1.0).astype(np.float32)

    return {
        "hit": hit,
        "pos_w": pos_w,
        "nrm_w": nrm_w,
        "clay_shade": clay_shade,
        "t_hit": t_hit,
    }


# ── 2. Coarse-to-fine 3D projective re-conditioning ──────────────────────────

def prepare_source_view(
    rgba: np.ndarray,
    viewmat: np.ndarray,
    K: np.ndarray,
    *,
    name: str = "",
    weight: float = 1.0,
    erode_px: int = 2,
) -> Dict[str, Any]:
    """Pre-clean a painted source view once for fast reuse across multiple target tiles."""
    cleaned_rgba, lin_rgb, solid, dist_in = clean_view_rim(rgba, erode_px=erode_px)
    h, w = cleaned_rgba.shape[:2]
    return {
        "name": name,
        "weight": float(weight),
        "viewmat": np.asarray(viewmat, dtype=np.float64),
        "K": np.asarray(K, dtype=np.float64),
        "width": int(w),
        "height": int(h),
        "cleaned_rgba": cleaned_rgba,
        "lin_rgb": lin_rgb,
        "solid": solid,
        "dist_in": dist_in,
    }


def project_views_onto_tile(
    scene,
    p: np.ndarray,
    f: np.ndarray,
    n: np.ndarray,
    ao: np.ndarray,
    source_views: Sequence[Dict[str, Any]],
    target_viewmat: np.ndarray,
    target_K: np.ndarray,
    size: int,
    *,
    blend_power: float = 6.0,
    min_cos: float = 0.16,
    min_dist_in: float = 1.5,
    unseen_conf_thresh: float = 0.35,
    mask_dilate_px: int = 8,
) -> Tuple[np.ndarray, np.ndarray, Dict[str, Any]]:
    """Project already-painted source views onto a target tile via exact 3D scaffold raycasting.

    Returns:
        rgb_u8:      (size, size, 3) uint8 3D-projected colored proxy (grey clay on unseen areas).
        unseen_u8:   (size, size) uint8 edit mask (255 = unseen/grazing scaffold region, 0 = locked).
        stats:       coverage metadata (`seen_frac`, `unseen_frac`, `hit_px`).
    """
    H_scaf = max(float(p[:, 1].max() - p[:, 1].min()), 1e-3)
    geom = raycast_tile_geometry(scene, p, f, n, ao, target_viewmat, target_K, size)
    hit = geom["hit"]
    clay_srgb = geom["clay_shade"]
    out_rgb = np.repeat(np.clip(clay_srgb * 255.0, 0, 255).round().astype(np.uint8)[..., None], 3, axis=-1)
    unseen = np.zeros((size, size), dtype=bool)

    if not np.any(hit):
        return out_rgb, np.zeros((size, size), dtype=np.uint8), {"hit_px": 0, "seen_frac": 0.0, "unseen_frac": 0.0}

    hy, hx = np.nonzero(hit)
    pts_hit = geom["pos_w"][hy, hx]
    nrm_hit = geom["nrm_w"][hy, hx]
    n_hit = len(hy)

    rgb_sum = np.zeros((n_hit, 3), dtype=np.float32)
    w_sum = np.zeros(n_hit, dtype=np.float32)
    max_cos = np.zeros(n_hit, dtype=np.float32)

    for sv in source_views:
        sv_K = sv["K"].copy()
        idx, ux, vy, cos_v = _project_points_visible(
            scene,
            pts_hit,
            nrm_hit,
            sv["viewmat"],
            sv_K,
            sv["width"],
            sv["height"],
            min_cos=min_cos,
            height_scale=H_scaf,
        )
        if len(idx) == 0:
            continue
        ix = np.clip(np.rint(ux).astype(np.int32), 0, sv["width"] - 1)
        iy = np.clip(np.rint(vy).astype(np.int32), 0, sv["height"] - 1)
        din = sv["dist_in"][iy, ix]
        ok = sv["solid"][iy, ix] & (din >= min_dist_in)
        if not np.any(ok):
            continue
        idx = idx[ok]
        ux = ux[ok]
        vy = vy[ok]
        cos_v = cos_v[ok]
        din = din[ok]

        col_lin = _bilinear_sample_px(sv["lin_rgb"], ux, vy)
        edge_fade = np.clip((din - min_dist_in) / 5.0, 0.15, 1.0)
        w = (float(sv["weight"]) * np.power(cos_v, blend_power) * edge_fade).astype(np.float32)
        rgb_sum[idx] += col_lin * w[:, None]
        w_sum[idx] += w
        max_cos[idx] = np.maximum(max_cos[idx], cos_v)

    seen_mask = w_sum > 1e-6
    proj_srgb = np.zeros((n_hit, 3), dtype=np.float32)
    if np.any(seen_mask):
        proj_lin = rgb_sum[seen_mask] / np.maximum(w_sum[seen_mask, None], 1e-6)
        proj_srgb[seen_mask] = linear_to_srgb(proj_lin)

    # Smooth confidence transition driven purely by best viewing angle & inward-edge distance
    # (never damped by blend_power exponent, so 45-deg overlap pixels receive 100% pure paint!)
    conf_ang = np.clip((max_cos - min_cos) / 0.18, 0.0, 1.0)
    conf = np.where(seen_mask, conf_ang, 0.0).astype(np.float32)

    clay_hit = np.repeat(clay_srgb[hy, hx, None], 3, axis=1)
    blended = conf[:, None] * proj_srgb + (1.0 - conf[:, None]) * clay_hit
    out_rgb[hy, hx] = np.clip(blended * 255.0, 0.0, 255.0).round().astype(np.uint8)

    unseen_hit = conf < float(unseen_conf_thresh)
    unseen[hy, hx] = unseen_hit
    if mask_dilate_px > 0 and np.any(unseen):
        unseen_dil = ndimage.binary_dilation(unseen, iterations=int(mask_dilate_px))
        # Constrain mask dilation to near the figure silhouette so background stays clean
        near_fig = ndimage.binary_dilation(hit, iterations=max(int(mask_dilate_px), 6))
        unseen = unseen_dil & near_fig

    stats = {
        "hit_px": int(n_hit),
        "seen_frac": round(float((conf >= unseen_conf_thresh).mean()), 4),
        "unseen_frac": round(float(unseen_hit.mean()), 4),
        "mean_conf": round(float(conf.mean()), 4),
    }
    return out_rgb, (unseen.astype(np.uint8) * 255), stats


def project_views_onto_grid(
    scene,
    p: np.ndarray,
    f: np.ndarray,
    n: np.ndarray,
    ao: np.ndarray,
    source_views: Sequence[Dict[str, Any]],
    grid: Dict[str, Any],
    size: int = 1920,
    *,
    blend_power: float = 6.0,
) -> Tuple[np.ndarray, np.ndarray, List[Dict[str, Any]]]:
    """Assemble a full 2x2 projected proxy grid + 2x2 unseen-region edit mask for Nano Banana 3."""
    sheet = np.full((size * 2, size * 2, 3), GREY, dtype=np.uint8)
    mask_sheet = np.zeros((size * 2, size * 2), dtype=np.uint8)
    tile_stats: List[Dict[str, Any]] = []
    for ti, t in enumerate(grid["tiles"]):
        tile_rgb, tile_mask, st = project_views_onto_tile(
            scene,
            p,
            f,
            n,
            ao,
            source_views,
            np.asarray(t["viewmat"], dtype=np.float64),
            np.asarray(t["K"], dtype=np.float64),
            size=size,
            blend_power=blend_power,
        )
        ox, oy = (ti % 2) * size, (ti // 2) * size
        sheet[oy : oy + size, ox : ox + size] = tile_rgb
        mask_sheet[oy : oy + size, ox : ox + size] = tile_mask
        st["tile"] = f"{grid['name']}-{ti}"
        st["az"] = t.get("az")
        st["el"] = t.get("el")
        tile_stats.append(st)
    return sheet, mask_sheet, tile_stats


# ── 3. Perspective overlap RGB gain calibration ──────────────────────────────

def _choose_anchor_view_index(views: Sequence[Dict[str, Any]]) -> int:
    """Pick canonical front anchor (cardinal-0 or smallest |az| + |el| full view)."""
    for i, v in enumerate(views):
        nm = str(v.get("name", "")).lower()
        if nm.startswith("cardinal-0"):
            return i
    best_i, best_score = 0, 1e9
    for i, v in enumerate(views):
        az = float(v.get("azimuth", v.get("az", 999.0)))
        el = float(v.get("elevation", v.get("el", 0.0)))
        yaw = abs(((az + 180.0) % 360.0) - 180.0)
        nm = str(v.get("name", "")).lower()
        pen = 20.0 if any(k in nm for k in ("face", "head", "upper", "lower", "check")) else 0.0
        score = yaw + 0.5 * abs(el) + pen
        if score < best_score:
            best_score = score
            best_i = i
    return best_i


def solve_perspective_overlap_gains(
    scene,
    p: np.ndarray,
    f: np.ndarray,
    n: np.ndarray,
    views: Sequence[Dict[str, Any]],
    *,
    n_samples: int = 12000,
    gain_clamp: Tuple[float, float] = (0.84, 1.20),
    anchor_index: Optional[int] = None,
    min_pair_overlap: int = 50,
    seed: int = 42,
) -> Tuple[np.ndarray, Dict[str, Any]]:
    """Solve per-view RGB multiplicative gains on unoccluded overlapping 3D scaffold samples.

    Each view dict must contain: `rgba` (uint8 HxWx4), `viewmat` (4x4), `K` (3x3), optional `name`, `azimuth`.
    Returns:
        gains: (N_views, 3) float32 linear-RGB multiplicative gain anchored to anchor_index = 1.0.
        info:  summary dict (`anchor_index`, `anchor_name`, `gain_min`, `gain_max`, `pairs_used`).
    """
    n_views = len(views)
    if n_views <= 1:
        return np.ones((n_views, 3), dtype=np.float32), {"anchor_index": 0, "pairs_used": 0}

    pts, nrm = sample_mesh_surface_points(p, f, n, count=n_samples, seed=seed)
    H_scaf = max(float(p[:, 1].max() - p[:, 1].min()), 1e-3)
    anchor_idx = _choose_anchor_view_index(views) if anchor_index is None else int(anchor_index)

    samples = np.zeros((n_views, len(pts), 3), dtype=np.float32)
    valid_v = np.zeros((n_views, len(pts)), dtype=bool)

    for vi, v in enumerate(views):
        _, lin_rgb, solid, dist_in = clean_view_rim(v["rgba"], erode_px=2)
        h, w = lin_rgb.shape[:2]
        idx, ux, vy, _ = _project_points_visible(
            scene, pts, nrm, v["viewmat"], v["K"], w, h, min_cos=0.35, height_scale=H_scaf
        )
        if len(idx) == 0:
            continue
        ix = np.clip(np.rint(ux).astype(np.int32), 0, w - 1)
        iy = np.clip(np.rint(vy).astype(np.int32), 0, h - 1)
        ok = solid[iy, ix] & (dist_in[iy, ix] > 4.0)
        if not np.any(ok):
            continue
        idx, ux, vy = idx[ok], ux[ok], vy[ok]
        rgb = _bilinear_sample_px(lin_rgb, ux, vy)
        non_dark = (rgb.min(axis=1) > 0.025) & (rgb.max(axis=1) < 0.96)
        idx, rgb = idx[non_dark], rgb[non_dark]
        samples[vi, idx] = rgb
        valid_v[vi, idx] = True

    gains = np.ones((n_views, 3), dtype=np.float64)
    pairs_used = 0
    for ch in range(3):
        A = np.eye(n_views, dtype=np.float64) * 0.08
        b = np.zeros(n_views, dtype=np.float64)
        A[anchor_idx, anchor_idx] += 100.0
        ch_pairs = 0
        for i in range(n_views):
            for j in range(i + 1, n_views):
                both = valid_v[i] & valid_v[j]
                cnt = int(both.sum())
                if cnt < min_pair_overlap:
                    continue
                ch_pairs += 1
                ratio = np.clip(samples[j, both, ch] / np.maximum(samples[i, both, ch], 1e-4), 0.5, 2.0)
                delta = float(np.median(np.log(ratio)))
                w_pair = min(cnt / 400.0, 2.5)
                A[i, i] += w_pair
                A[j, j] += w_pair
                A[i, j] -= w_pair
                A[j, i] -= w_pair
                b[i] += w_pair * delta
                b[j] -= w_pair * delta
        if ch == 0:
            pairs_used = ch_pairs
        log_g = np.linalg.solve(A, b)
        gains[:, ch] = np.clip(np.exp(log_g), float(gain_clamp[0]), float(gain_clamp[1]))

    gains[anchor_idx] = 1.0
    info = {
        "anchor_index": anchor_idx,
        "anchor_name": str(views[anchor_idx].get("name", f"view-{anchor_idx}")),
        "pairs_used": int(pairs_used),
        "gain_min": round(float(gains.min()), 4),
        "gain_max": round(float(gains.max()), 4),
        "gain_std": round(float(gains.std()), 4),
    }
    return gains.astype(np.float32), info


def apply_linear_gain_rgba(rgba: np.ndarray, gain_rgb: np.ndarray) -> np.ndarray:
    """Multiply RGB of an RGBA uint8 image by a linear-RGB gain vector while preserving alpha."""
    arr = np.asarray(rgba, dtype=np.uint8).copy()
    lin = srgb_to_linear(arr[..., :3].astype(np.float32) / 255.0)
    lin *= np.asarray(gain_rgb, dtype=np.float32)[None, None, :]
    srgb = linear_to_srgb(np.clip(lin, 0.0, 1.0))
    arr[..., :3] = np.clip(np.rint(srgb * 255.0), 0, 255).astype(np.uint8)
    return arr


# ── 4. 3D-projected face feature TPS lock ────────────────────────────────────

def fit_tps_warp_anchors(
    src_xy: np.ndarray,
    dst_xy: np.ndarray,
    center_xy: Tuple[float, float],
    radius_px: float,
    *,
    max_shift_px: float = 16.0,
    smoothing: float = 4.0,
) -> Optional[RBFInterpolator]:
    """Fit a regularized Thin-Plate Spline mapping output coords `src_xy` -> source sample coords `dst_xy`.

    Zero-displacement pins on a ring of radius `1.35 * radius_px` around `center_xy` ensure the warp
    decays smoothly to exact identity outside the head/face region.
    Compatible with both 3D-projected NCC correspondences AND Parahuman 26-anchor SAM3 pairs.
    """
    src = np.asarray(src_xy, dtype=np.float64)
    dst = np.asarray(dst_xy, dtype=np.float64)
    if len(src) < 3 or src.shape != dst.shape:
        return None
    disp = dst - src
    mag = np.linalg.norm(disp, axis=1)
    keep = mag <= float(max_shift_px)
    if int(keep.sum()) < 3:
        return None
    src = src[keep]
    disp = disp[keep]

    # Boundary zero-displacement pins at 1.35x and 1.85x radius around the face center
    cx, cy = float(center_xy[0]), float(center_xy[1])
    pins = []
    for mult, n_pins in ((1.35, 16), (1.85, 12)):
        rad = float(radius_px) * mult
        for k in range(n_pins):
            ang = 2.0 * math.pi * k / n_pins
            pins.append([cx + rad * math.cos(ang), cy + rad * math.sin(ang)])
    pins_arr = np.asarray(pins, dtype=np.float64)
    all_pts = np.vstack([src, pins_arr])
    all_disp = np.vstack([disp, np.zeros_like(pins_arr)])
    return RBFInterpolator(all_pts, all_disp, kernel="thin_plate_spline", smoothing=float(smoothing))


def _ncc_patch_shift(
    ref_gray: np.ndarray,
    tgt_gray: np.ndarray,
    cx: int,
    cy: int,
    half_patch: int,
    max_search: int,
) -> Tuple[float, float, float, float]:
    """Sub-pixel 2D normalized cross-correlation shift maximizing match of ref patch inside tgt."""
    H, W = ref_gray.shape
    if (
        cx - half_patch - max_search < 0
        or cx + half_patch + max_search >= W
        or cy - half_patch - max_search < 0
        or cy + half_patch + max_search >= H
    ):
        return 0.0, 0.0, 0.0, 0.0

    tpl = ref_gray[cy - half_patch : cy + half_patch + 1, cx - half_patch : cx + half_patch + 1].astype(np.float64)
    tpl_m = tpl - tpl.mean()
    tpl_norm = float(np.sqrt((tpl_m * tpl_m).sum()))
    if tpl_norm < 1e-4:
        return 0.0, 0.0, 0.0, 0.0

    ps = 2 * half_patch + 1
    scores = np.full((2 * max_search + 1, 2 * max_search + 1), -1.0, dtype=np.float64)
    for dy in range(-max_search, max_search + 1):
        y0 = cy + dy - half_patch
        for dx in range(-max_search, max_search + 1):
            x0 = cx + dx - half_patch
            win = tgt_gray[y0 : y0 + ps, x0 : x0 + ps].astype(np.float64)
            wm = win - win.mean()
            wn = float(np.sqrt((wm * wm).sum()))
            if wn > 1e-4:
                scores[dy + max_search, dx + max_search] = float((tpl_m * wm).sum() / (tpl_norm * wn))

    zero_ncc = float(scores[max_search, max_search])
    iy, ix = np.unravel_index(int(np.argmax(scores)), scores.shape)
    peak_ncc = float(scores[iy, ix])
    best_dx = float(ix - max_search)
    best_dy = float(iy - max_search)

    # Parabolic sub-pixel refinement when peak is strictly interior
    if 0 < ix < scores.shape[1] - 1:
        s_l, s_c, s_r = scores[iy, ix - 1], scores[iy, ix], scores[iy, ix + 1]
        den = s_l - 2.0 * s_c + s_r
        if abs(den) > 1e-8:
            best_dx += float(np.clip(0.5 * (s_l - s_r) / den, -0.5, 0.5))
    if 0 < iy < scores.shape[0] - 1:
        s_u, s_c, s_d = scores[iy - 1, ix], scores[iy, ix], scores[iy + 1, ix]
        den = s_u - 2.0 * s_c + s_d
        if abs(den) > 1e-8:
            best_dy += float(np.clip(0.5 * (s_u - s_d) / den, -0.5, 0.5))

    return best_dx, best_dy, peak_ncc, zero_ncc


def align_face_views_tps(
    scene,
    p: np.ndarray,
    f: np.ndarray,
    n: np.ndarray,
    ao: np.ndarray,
    views: List[Dict[str, Any]],
    *,
    min_ncc: float = 0.65,
    min_gain: float = 0.003,
    max_shift_frac: float = 0.036,
    smoothing: float = 6.0,
) -> Dict[str, Any]:
    """Align facial features across front/3Q/close-up views to the canonical front face via 3D-projected NCC + TPS.

    Modifies `v['rgba']` in-place ONLY on views where reliable facial feature shifts are detected.
    """
    if len(views) <= 1:
        return {"applied_views": 0, "anchor_name": None, "per_view": []}

    # Choose canonical face anchor: prefer high-res face-0 (az=0), else upper-0, else front anchor
    anchor_idx = None
    for prefix in ("face-0", "upper-0", "cardinal-0"):
        for i, v in enumerate(views):
            if str(v.get("name", "")).lower().startswith(prefix):
                anchor_idx = i
                break
        if anchor_idx is not None:
            break
    if anchor_idx is None:
        anchor_idx = _choose_anchor_view_index(views)

    lo, hi = p.min(axis=0), p.max(axis=0)
    H_scaf = max(float(hi[1] - lo[1]), 1e-3)
    head_y_cut = float(hi[1] - 0.16 * H_scaf)
    head_pts = p[p[:, 1] >= head_y_cut]
    if len(head_pts) < 16:
        return {"applied_views": 0, "anchor_name": str(views[anchor_idx].get("name")), "per_view": []}

    anchor_sv = prepare_source_view(
        views[anchor_idx]["rgba"], views[anchor_idx]["viewmat"], views[anchor_idx]["K"],
        name=str(views[anchor_idx].get("name", f"view-{anchor_idx}")),
    )

    per_view_log: List[Dict[str, Any]] = []
    applied = 0

    for vi, v in enumerate(views):
        if vi == anchor_idx:
            continue
        az = float(v.get("azimuth", v.get("az", 999.0)))
        yaw = abs(((az + 180.0) % 360.0) - 180.0)
        # Only align views where the front face is genuinely visible (|yaw| <= 55 deg)
        if yaw > 55.0:
            continue

        rgba = v["rgba"]
        H_im, W_im = rgba.shape[:2]
        vm = np.asarray(v["viewmat"], dtype=np.float64)
        Km = np.asarray(v["K"], dtype=np.float64)

        # Project scaffold head points to locate head bounding box in this view
        p_cam = head_pts.astype(np.float64) @ vm[:3, :3].T + vm[:3, 3][None, :]
        if not np.all(p_cam[:, 2] > 1e-4):
            continue
        ux = Km[0, 0] * p_cam[:, 0] / p_cam[:, 2] + Km[0, 2] - 0.5
        vy = Km[1, 1] * p_cam[:, 1] / p_cam[:, 2] + Km[1, 2] - 0.5
        hx0 = max(0, int(math.floor(ux.min())) - 12)
        hx1 = min(W_im, int(math.ceil(ux.max())) + 12)
        hy0 = max(0, int(math.floor(vy.min())) - 12)
        hy1 = min(H_im, int(math.ceil(vy.max())) + 12)
        bw, bh = hx1 - hx0, hy1 - hy0
        if bw < 64 or bh < 64:
            continue

        # Raycast ONLY the head bounding box -> super fast (~10-20 ms per view)!
        geom = raycast_tile_geometry(scene, p, f, n, ao, vm, Km, W_im, bbox=(hy0, hy1, hx0, hx1))
        hit = geom["hit"]
        # Restrict to front-facing facial surface (n_z > 0.25 and y in face band)
        face_hit = hit & (geom["pos_w"][..., 1] >= head_y_cut) & (geom["nrm_w"][..., 2] > 0.25)
        if int(face_hit.sum()) < 256:
            continue

        fy, fx = np.nonzero(face_hit)
        idx, ax, ay, cos_v = _project_points_visible(
            scene, geom["pos_w"][fy, fx], geom["nrm_w"][fy, fx],
            anchor_sv["viewmat"], anchor_sv["K"], anchor_sv["width"], anchor_sv["height"],
            min_cos=0.30, height_scale=H_scaf,
        )
        if len(idx) < 256:
            continue
        aix = np.clip(np.rint(ax).astype(np.int32), 0, anchor_sv["width"] - 1)
        aiy = np.clip(np.rint(ay).astype(np.int32), 0, anchor_sv["height"] - 1)
        ok = anchor_sv["solid"][aiy, aix] & (anchor_sv["dist_in"][aiy, aix] >= 3.0)
        if int(ok.sum()) < 256:
            continue
        idx, ax, ay = idx[ok], ax[ok], ay[ok]

        ref_crop = np.zeros((bh, bw, 3), dtype=np.float32)
        ref_mask = np.zeros((bh, bw), dtype=bool)
        col_lin = _bilinear_sample_px(anchor_sv["lin_rgb"], ax, ay)
        ref_crop[fy[idx], fx[idx]] = linear_to_srgb(col_lin)
        ref_mask[fy[idx], fx[idx]] = True

        tgt_crop = rgba[hy0:hy1, hx0:hx1, :3].astype(np.float32) / 255.0
        ref_gray = 0.299 * ref_crop[..., 0] + 0.587 * ref_crop[..., 1] + 0.114 * ref_crop[..., 2]
        tgt_gray = 0.299 * tgt_crop[..., 0] + 0.587 * tgt_crop[..., 1] + 0.114 * tgt_crop[..., 2]

        # Normalize head crop to <= 256px working resolution so NCC patch size spans real facial features
        # consistently across both 1920px face close-ups and full-body tiles!
        ds = max(1.0, float(max(bw, bh)) / 256.0)
        ws_w = max(32, int(round(bw / ds)))
        ws_h = max(32, int(round(bh / ds)))
        if ds > 1.05:
            ref_g_w = np.asarray(Image.fromarray(ref_gray).resize((ws_w, ws_h), Image.Resampling.BILINEAR), dtype=np.float32)
            tgt_g_w = np.asarray(Image.fromarray(tgt_gray).resize((ws_w, ws_h), Image.Resampling.BILINEAR), dtype=np.float32)
            ref_m_w = np.asarray(Image.fromarray(ref_mask.astype(np.uint8) * 255).resize((ws_w, ws_h), Image.Resampling.NEAREST)) > 128
        else:
            ds = 1.0
            ref_g_w, tgt_g_w, ref_m_w = ref_gray, tgt_gray, ref_mask

        # Build a 7x7 control grid over the visible facial overlap in normalized working space
        my, mx = np.nonzero(ref_m_w)
        if len(my) < 64:
            continue
        f_x0, f_x1 = int(mx.min()), int(mx.max())
        f_y0, f_y1 = int(my.min()), int(my.max())
        face_w = max(f_x1 - f_x0, 1)
        face_h = max(f_y1 - f_y0, 1)
        half_p = max(7, min(16, int(round(0.11 * min(face_w, face_h)))))
        max_search_w = max(4, min(14, int(round(max_shift_frac * max(face_w, face_h)))))
        max_search = float(max_search_w) * ds

        src_pts, dst_pts, shifts = [], [], []
        for gy in np.linspace(f_y0 + half_p + 2, f_y1 - half_p - 2, 7):
            for gx in np.linspace(f_x0 + half_p + 2, f_x1 - half_p - 2, 7):
                icx, icy = int(round(gx)), int(round(gy))
                if not ref_m_w[max(0, icy - half_p) : icy + half_p + 1, max(0, icx - half_p) : icx + half_p + 1].mean() > 0.80:
                    continue
                patch = ref_g_w[icy - half_p : icy + half_p + 1, icx - half_p : icx + half_p + 1]
                if float(patch.std()) < 0.030:
                    continue
                dx_w, dy_w, peak, z_ncc = _ncc_patch_shift(ref_g_w, tgt_g_w, icx, icy, half_p, max_search_w)
                if peak >= min_ncc and (peak - z_ncc) >= min_gain:
                    sx_f = icx * ds + hx0
                    sy_f = icy * ds + hy0
                    dx_f = dx_w * ds
                    dy_f = dy_w * ds
                    src_pts.append([sx_f, sy_f])
                    dst_pts.append([sx_f + dx_f, sy_f + dy_f])
                    shifts.append([dx_f, dy_f])

        if len(src_pts) < 4:
            per_view_log.append({
                "view": str(v.get("name", f"view-{vi}")),
                "applied": False,
                "reason": f"few_correspondences({len(src_pts)})",
            })
            continue

        # Robust MAD outlier rejection on patch displacement vectors
        sh_arr = np.asarray(shifts, dtype=np.float64)
        med_sh = np.median(sh_arr, axis=0)
        dev = np.linalg.norm(sh_arr - med_sh[None, :], axis=1)
        mad = max(float(np.median(dev)), 1.0)
        inlier = dev <= max(3.0 * mad, 3.5)
        if int(inlier.sum()) < 4:
            per_view_log.append({
                "view": str(v.get("name", f"view-{vi}")),
                "applied": False,
                "reason": "outlier_rejected",
            })
            continue

        src_in = np.asarray(src_pts, dtype=np.float64)[inlier]
        dst_in = np.asarray(dst_pts, dtype=np.float64)[inlier]
        mag_med = float(np.median(np.linalg.norm(dst_in - src_in, axis=1)))
        if mag_med < 0.45:
            per_view_log.append({
                "view": str(v.get("name", f"view-{vi}")),
                "applied": False,
                "reason": f"already_aligned({mag_med:.2f}px)",
                "median_shift_px": round(mag_med, 3),
            })
            continue

        center_xy = (0.5 * (hx0 + hx1), 0.5 * (hy0 + hy1))
        radius_px = 0.55 * max(bw, bh)
        rbf = fit_tps_warp_anchors(
            src_in, dst_in, center_xy, radius_px, max_shift_px=float(max_search + 1), smoothing=smoothing
        )
        if rbf is None:
            continue

        # Evaluate warp on expanded box around the head (clipped to image bounds)
        pad = int(round(0.45 * max(bw, bh)))
        wx0, wx1 = max(0, hx0 - pad), min(W_im, hx1 + pad)
        wy0, wy1 = max(0, hy0 - pad), min(H_im, hy1 + pad)
        yy, xx = np.mgrid[wy0:wy1, wx0:wx1].astype(np.float64)
        coords_flat = np.stack([xx.ravel(), yy.ravel()], axis=1)
        disp_flat = rbf(coords_flat)
        dx_map = np.clip(disp_flat[:, 0].reshape(yy.shape), -max_search, max_search)
        dy_map = np.clip(disp_flat[:, 1].reshape(yy.shape), -max_search, max_search)
        # Smooth radial envelope ensuring exact zero at the outer pad border
        rx = (xx - center_xy[0]) / max(radius_px * 1.45, 1.0)
        ry = (yy - center_xy[1]) / max(radius_px * 1.45, 1.0)
        r_norm = np.sqrt(rx * rx + ry * ry)
        env = np.clip((1.0 - r_norm) / 0.25, 0.0, 1.0)
        sx = np.clip(xx + dx_map * env, 0.0, W_im - 1.0)
        sy = np.clip(yy + dy_map * env, 0.0, H_im - 1.0)

        src_f = rgba.astype(np.float32)
        warped = rgba.copy()
        for c_i in range(4):
            w_ch = ndimage.map_coordinates(src_f[..., c_i], [sy, sx], order=1, mode="nearest")
            warped[wy0:wy1, wx0:wx1, c_i] = np.clip(np.rint(w_ch), 0, 255).astype(np.uint8)

        # Self-verifying acceptance gate: commit warp ONLY if it strictly lowers 3D-projected face RGB L1
        warped_crop = warped[hy0:hy1, hx0:hx1, :3].astype(np.float32) / 255.0
        l1_before = float(np.abs(tgt_crop[ref_mask] - ref_crop[ref_mask]).mean())
        l1_after = float(np.abs(warped_crop[ref_mask] - ref_crop[ref_mask]).mean())
        if l1_after >= l1_before - 0.0015:
            per_view_log.append({
                "view": str(v.get("name", f"view-{vi}")),
                "applied": False,
                "reason": f"no_l1_improvement({l1_before:.4f}->{l1_after:.4f})",
                "median_shift_px": round(mag_med, 3),
            })
            continue

        v["rgba"] = warped
        applied += 1
        per_view_log.append({
            "view": str(v.get("name", f"view-{vi}")),
            "applied": True,
            "inliers": int(inlier.sum()),
            "median_shift_px": round(mag_med, 3),
            "max_shift_px": round(float(np.linalg.norm(dst_in - src_in, axis=1).max()), 3),
            "l1_before": round(l1_before, 5),
            "l1_after": round(l1_after, 5),
        })

    return {
        "anchor_index": int(anchor_idx),
        "anchor_name": str(views[anchor_idx].get("name", f"view-{anchor_idx}")),
        "applied_views": int(applied),
        "per_view": per_view_log,
    }


# ── 5. R^2- and horizon-gated SH1 directional delighting ─────────────────────

def delight_views_sh1(
    scene,
    p: np.ndarray,
    f: np.ndarray,
    n: np.ndarray,
    ao: np.ndarray,
    views: List[Dict[str, Any]],
    *,
    r2_gate: float = 0.15,
    light_y_min: float = -0.15,
    min_strength: float = 0.08,
    strength: float = 0.72,
    n_samples: int = 12000,
    n_clusters: int = 6,
    seed: int = 42,
) -> Dict[str, Any]:
    """Fit global centered SH1 directional shading across scaffold normals and remove it ONLY if physical.

    Prevents corrupting flat-lit studio paintings (R^2 < 0.15) or hallucinated underground lights (L_y < -0.15).
    """
    pts, nrm = sample_mesh_surface_points(p, f, n, count=n_samples, seed=seed)
    H_scaf = max(float(p[:, 1].max() - p[:, 1].min()), 1e-3)

    # Accumulate consensus linear RGB per sampled 3D surface point across views
    rgb_sum = np.zeros((len(pts), 3), dtype=np.float64)
    w_sum = np.zeros(len(pts), dtype=np.float64)
    for v in views:
        _, lin_rgb, solid, dist_in = clean_view_rim(v["rgba"], erode_px=2)
        h, w = lin_rgb.shape[:2]
        idx, ux, vy, cos_v = _project_points_visible(
            scene, pts, nrm, v["viewmat"], v["K"], w, h, min_cos=0.30, height_scale=H_scaf
        )
        if len(idx) == 0:
            continue
        ix = np.clip(np.rint(ux).astype(np.int32), 0, w - 1)
        iy = np.clip(np.rint(vy).astype(np.int32), 0, h - 1)
        ok = solid[iy, ix] & (dist_in[iy, ix] > 3.0)
        if not np.any(ok):
            continue
        idx, ux, vy, cos_v = idx[ok], ux[ok], vy[ok], cos_v[ok]
        col = _bilinear_sample_px(lin_rgb, ux, vy)
        wt = np.power(cos_v, 2.0)
        rgb_sum[idx] += col * wt[:, None]
        w_sum[idx] += wt

    seen = w_sum > 1e-4
    if int(seen.sum()) < 512:
        return {"applied": False, "skip_reason": "insufficient_samples", "r2": 0.0}

    rgb_c = (rgb_sum[seen] / w_sum[seen, None]).astype(np.float64)
    nrm_c = nrm[seen].astype(np.float64)
    luma = 0.2126 * rgb_c[:, 0] + 0.7152 * rgb_c[:, 1] + 0.0722 * rgb_c[:, 2]
    ok_l = (luma > 0.02) & (luma < 0.94)
    if int(ok_l.sum()) < 512:
        return {"applied": False, "skip_reason": "insufficient_midtone_samples", "r2": 0.0}
    rgb_c, nrm_c, luma = rgb_c[ok_l], nrm_c[ok_l], luma[ok_l]

    # Simple deterministic chromaticity k-means (k=n_clusters) so albedo differences never bias SH1 fit
    chroma = rgb_c / np.maximum(rgb_c.sum(axis=1, keepdims=True), 1e-4)
    rng = np.random.default_rng(seed)
    k = min(int(n_clusters), max(1, len(chroma) // 100))
    centers = chroma[rng.choice(len(chroma), size=k, replace=False)].copy()
    labels = np.zeros(len(chroma), dtype=np.int32)
    for _ in range(12):
        d2 = ((chroma[:, None, :] - centers[None, :, :]) ** 2).sum(axis=2)
        labels = np.argmin(d2, axis=1)
        for ci in range(k):
            m = labels == ci
            if np.any(m):
                centers[ci] = chroma[m].mean(axis=0)

    log_y = np.log(luma + 0.04)
    centered = np.zeros_like(log_y)
    keep = np.zeros(len(log_y), dtype=bool)
    for ci in range(k):
        m = labels == ci
        if int(m.sum()) >= 64:
            centered[m] = log_y[m] - float(np.median(log_y[m]))
            keep |= m

    if int(keep.sum()) < 256:
        return {"applied": False, "skip_reason": "insufficient_clustered_samples", "r2": 0.0}

    y_fit = np.clip(centered[keep], -0.75, 0.75)
    N_fit = nrm_c[keep]
    A = np.concatenate([N_fit, np.ones((len(N_fit), 1), dtype=np.float64)], axis=1)
    sol, _, _, _ = np.linalg.lstsq(A, y_fit, rcond=None)
    coeffs = sol[:3]
    pred = A @ sol
    ss_res = float(((y_fit - pred) ** 2).sum())
    ss_tot = float(((y_fit - y_fit.mean()) ** 2).sum())
    r2 = 1.0 - ss_res / max(ss_tot, 1e-12)
    c_norm = float(np.linalg.norm(coeffs))
    light_dir = (coeffs / max(c_norm, 1e-9)).tolist()

    report: Dict[str, Any] = {
        "applied": False,
        "skip_reason": None,
        "r2": round(float(r2), 4),
        "coeff_norm": round(float(c_norm), 4),
        "sh1_coeffs": [round(float(x), 4) for x in coeffs],
        "light_dir": [round(float(x), 4) for x in light_dir],
    }

    if r2 < float(r2_gate):
        report["skip_reason"] = f"r2_below_threshold({r2:.3f}<{r2_gate})"
        return report
    if light_dir[1] < float(light_y_min):
        report["skip_reason"] = f"light_below_horizon(y={light_dir[1]:.3f}<{light_y_min})"
        return report
    if c_norm < float(min_strength):
        report["skip_reason"] = f"weak_directional_gradient({c_norm:.3f}<{min_strength})"
        return report

    # Apply smooth SH1 directional removal per view using exact scaffold surface normals
    for v in views:
        rgba = v["rgba"]
        H_im, W_im = rgba.shape[:2]
        geom = raycast_tile_geometry(scene, p, f, n, ao, v["viewmat"], v["K"], W_im)
        hit = geom["hit"]
        if not np.any(hit):
            continue
        nw = geom["nrm_w"]
        shade_log = (coeffs[0] * nw[..., 0] + coeffs[1] * nw[..., 1] + coeffs[2] * nw[..., 2]) * float(strength)
        shade = np.clip(np.exp(shade_log), 0.78, 1.28).astype(np.float32)
        lin = srgb_to_linear(rgba[..., :3].astype(np.float32) / 255.0)
        delit = lin.copy()
        delit[hit] = np.clip(lin[hit] / shade[hit, None], 0.0, 0.98)
        # Preserve median seen luminance per view
        l_pre = 0.2126 * lin[hit, 0] + 0.7152 * lin[hit, 1] + 0.0722 * lin[hit, 2]
        l_post = 0.2126 * delit[hit, 0] + 0.7152 * delit[hit, 1] + 0.0722 * delit[hit, 2]
        gain = float(np.clip(np.median(l_pre) / max(float(np.median(l_post)), 1e-4), 0.90, 1.12))
        delit[hit] = np.clip(delit[hit] * gain, 0.0, 0.98)
        out_arr = rgba.copy()
        out_arr[..., :3] = np.clip(np.rint(linear_to_srgb(delit) * 255.0), 0, 255).astype(np.uint8)
        v["rgba"] = out_arr

    report["applied"] = True
    return report


# ── 6. Non-circular 3D surface multi-view consistency metric ─────────────────

def measure_multiview_consistency(
    scene,
    p: np.ndarray,
    f: np.ndarray,
    n: np.ndarray,
    views: Sequence[Dict[str, Any]],
    *,
    n_samples: int = 10000,
    seed: int = 123,
) -> Dict[str, Any]:
    """Measure cross-view RGB disagreement directly on unoccluded 3D scaffold points (body + face)."""
    pts, nrm = sample_mesh_surface_points(p, f, n, count=n_samples, seed=seed)
    lo, hi = p.min(axis=0), p.max(axis=0)
    H_scaf = max(float(hi[1] - lo[1]), 1e-3)
    head_y_cut = float(hi[1] - 0.15 * H_scaf)
    is_face = (pts[:, 1] >= head_y_cut) & (nrm[:, 2] > 0.30)

    n_views = len(views)
    obs_srgb = np.zeros((n_views, len(pts), 3), dtype=np.float32)
    obs_valid = np.zeros((n_views, len(pts)), dtype=bool)

    for vi, v in enumerate(views):
        cleaned_rgba, _, solid, dist_in = clean_view_rim(v["rgba"], erode_px=2)
        srgb_f = cleaned_rgba[..., :3].astype(np.float32) / 255.0
        h, w = srgb_f.shape[:2]
        idx, ux, vy, _ = _project_points_visible(
            scene, pts, nrm, v["viewmat"], v["K"], w, h, min_cos=0.35, height_scale=H_scaf
        )
        if len(idx) == 0:
            continue
        ix = np.clip(np.rint(ux).astype(np.int32), 0, w - 1)
        iy = np.clip(np.rint(vy).astype(np.int32), 0, h - 1)
        ok = solid[iy, ix] & (dist_in[iy, ix] > 3.0)
        if not np.any(ok):
            continue
        idx, ux, vy = idx[ok], ux[ok], vy[ok]
        obs_srgb[vi, idx] = _bilinear_sample_px(srgb_f, ux, vy)
        obs_valid[vi, idx] = True

    counts = obs_valid.sum(axis=0)
    multi = counts >= 2

    def _agg(mask: np.ndarray) -> Tuple[Optional[float], Optional[float], int]:
        m = multi & mask
        cnt = int(m.sum())
        if cnt == 0:
            return None, None, 0
        sub_srgb = obs_srgb[:, m, :]    # [V, M, 3]
        sub_val = obs_valid[:, m]       # [V, M]
        c_m = sub_val.sum(axis=0).astype(np.float32)  # [M]
        mean_rgb = (sub_srgb * sub_val[:, :, None]).sum(axis=0) / c_m[:, None]  # [M, 3]
        diff = np.abs(sub_srgb - mean_rgb[None, :, :]) * sub_val[:, :, None]
        l1_per_pt = diff.sum(axis=(0, 2)) / (3.0 * c_m)
        var_per_pt = (((sub_srgb - mean_rgb[None, :, :]) ** 2) * sub_val[:, :, None]).sum(axis=0) / c_m[:, None]
        std_per_pt = np.sqrt(np.maximum(var_per_pt, 0.0)).mean(axis=1)
        return round(float(l1_per_pt.mean()), 5), round(float(std_per_pt.mean()), 5), cnt

    body_l1, body_std, body_n = _agg(np.ones(len(pts), dtype=bool))
    face_l1, face_std, face_n = _agg(is_face)

    # Pairwise overlapping exposure ratio drift across views
    luma_ratios = []
    view_rel_luma = []
    luma_all = 0.2126 * obs_srgb[..., 0] + 0.7152 * obs_srgb[..., 1] + 0.0722 * obs_srgb[..., 2]
    mean_luma = np.zeros(len(pts), dtype=np.float32)
    if np.any(multi):
        mean_luma[multi] = (luma_all[:, multi] * obs_valid[:, multi]).sum(axis=0) / counts[multi]
    for vi in range(n_views):
        m = multi & obs_valid[vi] & (mean_luma > 0.04)
        if int(m.sum()) >= 50:
            view_rel_luma.append(float(np.median(luma_all[vi, m] / mean_luma[m])))
    for i in range(n_views):
        for j in range(i + 1, n_views):
            both = obs_valid[i] & obs_valid[j] & (luma_all[i] > 0.04) & (luma_all[j] > 0.04)
            if int(both.sum()) >= 60:
                med_r = float(np.median(luma_all[j, both] / luma_all[i, both]))
                luma_ratios.append(abs(med_r - 1.0))

    exp_cv = float(np.std(view_rel_luma) / max(float(np.mean(view_rel_luma)), 1e-6)) if len(view_rel_luma) > 1 else 0.0

    return {
        "views_measured": int(n_views),
        "coverage_2plus_frac": round(float(multi.mean()), 4),
        "body_pts_2plus": body_n,
        "body_mv_l1": body_l1,
        "body_mv_std": body_std,
        "face_pts_2plus": face_n,
        "face_mv_l1": face_l1,
        "face_mv_std": face_std,
        "exposure_cv": round(exp_cv, 5),
        "mean_pair_luma_drift": round(float(np.mean(luma_ratios)), 5) if luma_ratios else 0.0,
    }


# ── End-to-end dataset stabilizer ────────────────────────────────────────────

def stabilize_views_in_memory(
    p: np.ndarray,
    f: np.ndarray,
    views: List[Dict[str, Any]],
    *,
    do_rim_clean: bool = True,
    do_overlap_gains: bool = True,
    do_face_tps: bool = True,
    do_sh1_delight: bool = True,
    erode_px: int = 2,
) -> Dict[str, Any]:
    """Run full VDTM pre-bake stabilization pipeline on an in-memory view list, returning before/after report."""
    scene = build_raycast_scene(p, f)
    n = vertex_normals(p, f)
    ao = compute_vertex_ao(scene, p, n, rays=48)

    # Only measure & calibrate training views (never fit gains/TPS/SH1 using heldout check views!)
    train_views = [v for v in views if v.get("role", "anchor") != "heldout"]
    if not train_views:
        train_views = views

    before_metrics = measure_multiview_consistency(scene, p, f, n, train_views)

    # Stage 1: Rim decontamination on ALL views (including heldout if present, safe single-image op)
    if do_rim_clean:
        for v in views:
            cleaned, _, _, _ = clean_view_rim(v["rgba"], erode_px=erode_px)
            v["rgba"] = cleaned

    # Stage 2: Perspective overlap RGB gain calibration (fit on train views, apply per view)
    gain_info: Dict[str, Any] = {"skipped": True}
    if do_overlap_gains and len(train_views) > 1:
        gains, gain_info = solve_perspective_overlap_gains(scene, p, f, n, train_views)
        per_view_gains = {}
        for vi, v in enumerate(train_views):
            v["rgba"] = apply_linear_gain_rgba(v["rgba"], gains[vi])
            per_view_gains[str(v.get("name", f"view-{vi}"))] = [round(float(x), 4) for x in gains[vi]]
        gain_info["per_view"] = per_view_gains

    # Stage 3: 3D-projected face TPS lock (on train views only)
    tps_info: Dict[str, Any] = {"skipped": True}
    if do_face_tps and len(train_views) > 1:
        tps_info = align_face_views_tps(scene, p, f, n, ao, train_views)

    # Stage 4: R^2- and horizon-gated SH1 directional delighting (on train views only)
    sh1_info: Dict[str, Any] = {"skipped": True}
    if do_sh1_delight and len(train_views) > 0:
        sh1_info = delight_views_sh1(scene, p, f, n, ao, train_views)

    after_metrics = measure_multiview_consistency(scene, p, f, n, train_views)

    return {
        "before": before_metrics,
        "after": after_metrics,
        "rim_clean": {"applied": bool(do_rim_clean), "erode_px": int(erode_px)},
        "overlap_gains": gain_info,
        "face_tps": tps_info,
        "sh1_delight": sh1_info,
    }


def load_scaffold_transformed(scaffold_glb: Path, transform_json: Path) -> Tuple[np.ndarray, np.ndarray]:
    """Load scaffold GLB into bake frame using transform.json (compatible with painted_views.scaffold)."""
    suite_dir = Path(__file__).resolve().parents[1]
    scaf_dir = str(suite_dir / "scaffold")
    if scaf_dir not in sys.path:
        sys.path.insert(0, scaf_dir)
    from score_outline import load_glb

    v, f = load_glb(scaffold_glb)
    T = json.loads(Path(transform_json).read_text())
    p = float(T["scale"]) * np.asarray(v, dtype=np.float64) @ np.asarray(T["rotation"], dtype=np.float64).T + np.asarray(
        T["translation"], dtype=np.float64
    )
    return p.astype(np.float32), np.asarray(f, dtype=np.int64)


def stabilize_dataset_dir(
    data_dir: Path,
    out_dir: Path,
    scaffold_glb: Path,
    transform_json: Path,
    *,
    do_rim_clean: bool = True,
    do_overlap_gains: bool = True,
    do_face_tps: bool = True,
    do_sh1_delight: bool = True,
) -> Dict[str, Any]:
    """Standalone CLI helper: stabilize any views.json + cameras.npz dataset into out_dir."""
    import shutil

    data_dir = Path(data_dir).resolve()
    out_dir = Path(out_dir).resolve()
    meta = json.loads((data_dir / "views.json").read_text())
    cams = np.load(data_dir / "cameras.npz")
    vms = cams["viewmats"]
    Ks = cams["Ks"]

    p, f = load_scaffold_transformed(scaffold_glb, transform_json)

    views: List[Dict[str, Any]] = []
    for idx, v in enumerate(meta["views"]):
        im_path = data_dir / "images" / f"{idx:03d}.png"
        im = Image.open(im_path).convert("RGBA")
        arr = np.asarray(im, dtype=np.uint8)
        views.append({
            "index": idx,
            "name": v.get("name", f"{idx:03d}.png"),
            "role": v.get("role", "anchor"),
            "azimuth": v.get("azimuth", 0.0),
            "elevation": v.get("elevation", 0.0),
            "viewmat": vms[idx],
            "K": Ks[idx],
            "rgba": arr,
        })

    report = stabilize_views_in_memory(
        p, f, views,
        do_rim_clean=do_rim_clean,
        do_overlap_gains=do_overlap_gains,
        do_face_tps=do_face_tps,
        do_sh1_delight=do_sh1_delight,
    )

    if out_dir != data_dir:
        out_dir.mkdir(parents=True, exist_ok=True)
        (out_dir / "images").mkdir(parents=True, exist_ok=True)
        for fname in ("cameras.npz", "init_points.npz"):
            if (data_dir / fname).exists():
                shutil.copy2(data_dir / fname, out_dir / fname)
        if (data_dir / "ignore").is_dir():
            if (out_dir / "ignore").exists():
                shutil.rmtree(out_dir / "ignore")
            shutil.copytree(data_dir / "ignore", out_dir / "ignore")
    else:
        (out_dir / "images").mkdir(parents=True, exist_ok=True)

    for idx, v in enumerate(views):
        Image.fromarray(v["rgba"], "RGBA").save(out_dir / "images" / f"{idx:03d}.png")

    meta_out = dict(meta)
    meta_out["stabilized"] = True
    (out_dir / "views.json").write_text(json.dumps(meta_out, indent=1) + "\n")
    (out_dir / "stabilize_report.json").write_text(json.dumps(report, indent=2) + "\n")
    return report


def main() -> None:
    ap = argparse.ArgumentParser(description="Run VDTM multi-view stabilizers on a splat dataset.")
    ap.add_argument("--data", type=Path, required=True, help="Input pv-data/dataset dir with views.json + cameras.npz")
    ap.add_argument("--out", type=Path, required=True, help="Output dataset dir (can equal --data for in-place)")
    ap.add_argument("--scaffold", type=Path, required=True, help="Scaffold GLB path")
    ap.add_argument("--transform", type=Path, required=True, help="Bake transform.json path")
    ap.add_argument("--no-rim-clean", dest="rim_clean", action="store_false", default=True)
    ap.add_argument("--no-overlap-gains", dest="overlap_gains", action="store_false", default=True)
    ap.add_argument("--no-face-tps", dest="face_tps", action="store_false", default=True)
    ap.add_argument("--no-delight", dest="sh1_delight", action="store_false", default=True)
    args = ap.parse_args()

    rep = stabilize_dataset_dir(
        args.data,
        args.out,
        args.scaffold,
        args.transform,
        do_rim_clean=args.rim_clean,
        do_overlap_gains=args.overlap_gains,
        do_face_tps=args.face_tps,
        do_sh1_delight=args.sh1_delight,
    )
    print("BEFORE:", json.dumps(rep["before"]))
    print("AFTER: ", json.dumps(rep["after"]))
    print(
        f"GAINS: min={rep['overlap_gains'].get('gain_min')} max={rep['overlap_gains'].get('gain_max')} "
        f"| TPS applied={rep['face_tps'].get('applied_views')} "
        f"| SH1 applied={rep['sh1_delight'].get('applied')} ({rep['sh1_delight'].get('skip_reason')})"
    )


if __name__ == "__main__":
    main()
