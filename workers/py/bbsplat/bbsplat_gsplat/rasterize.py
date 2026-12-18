"""PyTorch autograd bridge combining unmodified gsplat 1.5.3 projection/tile-binning
with the clean-room textured-billboard rasterizer (_C).
"""
from __future__ import annotations

import math
from typing import Any, Dict, Optional, Tuple

import torch
from torch import Tensor

from gsplat.cuda._wrapper import (
    fully_fused_projection_2dgs,
    isect_offset_encode,
    isect_tiles,
)
from gsplat.utils import depth_to_normal

from . import _C


class _RasterizeBillboards(torch.autograd.Function):
    @staticmethod
    def forward(
        ctx,
        ray_transforms: Tensor,   # [C, N, 3, 3]
        base_colors: Tensor,      # [C, N, 3]
        normals: Tensor,          # [C, N, 3]
        tex_alpha: Tensor,        # [N, T, T]
        tex_color: Tensor,        # [N, 3, T, T]
        backgrounds: Optional[Tensor],  # [C, 3] or None
        tile_offsets: Tensor,     # [C, tile_h, tile_w]
        flatten_ids: Tensor,      # [n_isects]
        image_width: int,
        image_height: int,
        tile_size: int,
        near_plane: float,
        quad_bound: float,
        clamp_rgb: bool,
        compute_distort: bool,
        compute_impact: bool,
    ):
        (
            render_colors,
            render_alphas,
            render_normals,
            render_depth,
            render_distort,
            impact,
            last_ids,
        ) = _C.rasterize_bbsplat_fwd(
            ray_transforms,
            base_colors,
            normals,
            tex_alpha,
            tex_color,
            backgrounds,
            tile_offsets,
            flatten_ids,
            image_width,
            image_height,
            tile_size,
            near_plane,
            quad_bound,
            clamp_rgb,
            compute_distort,
            compute_impact,
        )
        ctx.save_for_backward(
            ray_transforms,
            base_colors,
            normals,
            tex_alpha,
            tex_color,
            backgrounds if backgrounds is not None else torch.empty(0, device=ray_transforms.device),
            tile_offsets,
            flatten_ids,
            render_alphas,
            render_depth,
            last_ids,
        )
        ctx.has_bg = backgrounds is not None
        ctx.image_width = image_width
        ctx.image_height = image_height
        ctx.tile_size = tile_size
        ctx.near_plane = near_plane
        ctx.quad_bound = quad_bound
        ctx.clamp_rgb = clamp_rgb
        ctx.compute_distort = compute_distort
        ctx.mark_non_differentiable(impact, last_ids)
        if not compute_distort:
            ctx.mark_non_differentiable(render_distort)
        return (
            render_colors,
            render_alphas,
            render_normals,
            render_depth,
            render_distort,
            impact,
            last_ids,
        )

    @staticmethod
    def backward(
        ctx,
        v_render_colors: Tensor,
        v_render_alphas: Tensor,
        v_render_normals: Tensor,
        v_render_depth: Optional[Tensor],
        v_render_distort: Optional[Tensor],
        _v_impact: Optional[Tensor],
        _v_last_ids: Optional[Tensor],
    ):
        (
            ray_transforms,
            base_colors,
            normals,
            tex_alpha,
            tex_color,
            bg_saved,
            tile_offsets,
            flatten_ids,
            render_alphas,
            render_depth,
            last_ids,
        ) = ctx.saved_tensors
        backgrounds = bg_saved if ctx.has_bg else None

        if v_render_colors is None:
            v_render_colors = torch.zeros(
                (ray_transforms.shape[0], ctx.image_height, ctx.image_width, 3),
                dtype=ray_transforms.dtype,
                device=ray_transforms.device,
            )
        if v_render_alphas is None:
            v_render_alphas = torch.zeros(
                (ray_transforms.shape[0], ctx.image_height, ctx.image_width, 1),
                dtype=ray_transforms.dtype,
                device=ray_transforms.device,
            )
        if v_render_normals is None:
            v_render_normals = torch.zeros(
                (ray_transforms.shape[0], ctx.image_height, ctx.image_width, 3),
                dtype=ray_transforms.dtype,
                device=ray_transforms.device,
            )
        if not ctx.compute_distort:
            v_render_distort = None

        v_rt, v_bc, v_nrm, v_ta, v_tc = _C.rasterize_bbsplat_bwd(
            ray_transforms,
            base_colors,
            normals,
            tex_alpha,
            tex_color,
            backgrounds,
            tile_offsets,
            flatten_ids,
            render_alphas,
            render_depth,
            last_ids,
            v_render_colors,
            v_render_alphas,
            v_render_normals,
            v_render_depth,
            v_render_distort,
            ctx.image_width,
            ctx.image_height,
            ctx.tile_size,
            ctx.near_plane,
            ctx.quad_bound,
            ctx.clamp_rgb,
        )
        return (
            v_rt,
            v_bc,
            v_nrm,
            v_ta,
            v_tc,
            None,  # backgrounds
            None,  # tile_offsets
            None,  # flatten_ids
            None,  # image_width
            None,  # image_height
            None,  # tile_size
            None,  # near_plane
            None,  # quad_bound
            None,  # clamp_rgb
            None,  # compute_distort
            None,  # compute_impact
        )


def rasterize_billboards(
    ray_transforms: Tensor,
    base_colors: Tensor,
    normals: Tensor,
    tex_alpha: Tensor,
    tex_color: Tensor,
    tile_offsets: Tensor,
    flatten_ids: Tensor,
    image_width: int,
    image_height: int,
    tile_size: int = 16,
    backgrounds: Optional[Tensor] = None,
    near_plane: float = 0.01,
    quad_bound: float = 1.15,
    clamp_rgb: bool = False,
    compute_distort: bool = False,
    compute_impact: bool = False,
) -> Tuple[Tensor, Tensor, Tensor, Tensor, Tensor, Tensor, Tensor]:
    """Low-level differentiable textured-billboard rasterizer (supports float32 and float64)."""
    return _RasterizeBillboards.apply(
        ray_transforms,
        base_colors,
        normals,
        tex_alpha,
        tex_color,
        backgrounds,
        tile_offsets,
        flatten_ids,
        int(image_width),
        int(image_height),
        int(tile_size),
        float(near_plane),
        float(quad_bound),
        bool(clamp_rgb),
        bool(compute_distort),
        bool(compute_impact),
    )


def render_billboards(
    means: Tensor,            # [N, 3]
    quats: Tensor,            # [N, 4] (w, x, y, z)
    scales: Tensor,           # [N, 2] or [N, 3] (linear)
    base_colors: Tensor,      # [N, 3] or [C, N, 3] (activated base RGB)
    tex_alpha: Tensor,        # [N, T, T] (post-sigmoid in [0, 1])
    tex_color: Tensor,        # [N, 3, T, T] (post-sigmoid in [0, 1])
    viewmats: Tensor,         # [C, 4, 4] world-to-camera (OpenCV)
    Ks: Tensor,               # [C, 3, 3]
    width: int,
    height: int,
    backgrounds: Optional[Tensor] = None,  # [C, 3]
    tile_size: int = 16,
    near_plane: float = 0.01,
    far_plane: float = 1e10,
    radius_clip: float = 0.0,
    quad_bound: float = 1.15,
    clamp_rgb: bool = False,
    distloss: bool = False,
    compute_normals: bool = False,
    compute_impact: bool = True,
    tight_aabb: bool = True,
) -> Dict[str, Any]:
    """End-to-end differentiable rendering of textured 2D billboards using unmodified gsplat 1.5.3."""
    N = means.shape[0]
    C = viewmats.shape[0]

    if scales.shape[-1] == 2:
        dummy_z = torch.full((N, 1), 1e-4, dtype=scales.dtype, device=scales.device)
        scales3 = torch.cat([scales, dummy_z], dim=-1)
    else:
        scales3 = scales

    # Tight conservative AABB shrink: gsplat's 2DGS projection bins a disk of radius 3.33,
    # whereas our quad spans [-quad_bound, +quad_bound]^2 (corner radius = quad_bound * sqrt(2)).
    aabb_shrink = min(1.0, max(0.50, (quad_bound * math.sqrt(2.0) * 1.15) / 3.33)) if tight_aabb else 1.0
    if aabb_shrink < 1.0:
        scales_proj = torch.cat([scales3[:, :2] * aabb_shrink, scales3[:, 2:3]], dim=-1)
    else:
        scales_proj = scales3

    radii, means2d, depths, ray_transforms, normals_cam = fully_fused_projection_2dgs(
        means,
        quats,
        scales_proj,
        viewmats,
        Ks,
        width,
        height,
        eps2d=0.3,
        near_plane=near_plane,
        far_plane=far_plane,
        radius_clip=radius_clip,
        packed=False,
        sparse_grad=False,
    )

    if aabb_shrink < 1.0:
        inv_shrink = 1.0 / aabb_shrink
        ray_transforms = torch.cat(
            [ray_transforms[..., :2] * inv_shrink, ray_transforms[..., 2:3]], dim=-1
        ).contiguous()

    tile_width = math.ceil(width / float(tile_size))
    tile_height = math.ceil(height / float(tile_size))
    tiles_per_gauss, isect_ids, flatten_ids = isect_tiles(
        means2d,
        radii,
        depths,
        tile_size,
        tile_width,
        tile_height,
        sort=True,
        packed=False,
        n_images=C,
    )
    tile_offsets = isect_offset_encode(isect_ids, C, tile_width, tile_height)
    tile_offsets = tile_offsets.reshape(C, tile_height, tile_width)

    if base_colors.dim() == 2:
        bc_views = base_colors.unsqueeze(0).expand(C, N, 3).contiguous()
    else:
        bc_views = base_colors.contiguous()

    (
        render_colors,
        render_alphas,
        render_normals_cam,
        render_depth_accum,
        render_distort,
        impact,
        last_ids,
    ) = rasterize_billboards(
        ray_transforms,
        bc_views,
        normals_cam,
        tex_alpha,
        tex_color,
        tile_offsets,
        flatten_ids,
        width,
        height,
        tile_size=tile_size,
        backgrounds=backgrounds,
        near_plane=near_plane,
        quad_bound=quad_bound,
        clamp_rgb=clamp_rgb,
        compute_distort=distloss,
        compute_impact=compute_impact,
    )

    expected_depth = render_depth_accum / render_alphas.clamp_min(1e-6)
    render_normals_world = None
    surf_normals_world = None
    if compute_normals:
        c2w = torch.linalg.inv(viewmats)
        render_normals_world = torch.einsum("cij,chwj->chwi", c2w[:, :3, :3], render_normals_cam)
        sn = depth_to_normal(expected_depth, c2w, Ks)
        if sn.ndim == 3:
            sn = sn.unsqueeze(0)
        surf_normals_world = sn

    return {
        "colors": render_colors,          # [C, H, W, 3]
        "alphas": render_alphas,          # [C, H, W, 1]
        "normals_cam": render_normals_cam,  # [C, H, W, 3]
        "normals_world": render_normals_world,  # [C, H, W, 3] or None
        "surf_normals": surf_normals_world,     # [C, H, W, 3] or None
        "depth_accum": render_depth_accum,      # [C, H, W, 1]
        "depth": expected_depth,                # [C, H, W, 1]
        "distort": render_distort,              # [C, H, W, 1] or empty
        "impact": impact,                       # [N] or empty
        "radii": radii,
        "means2d": means2d,
        "depths": depths,
        "tiles_per_gauss": tiles_per_gauss,
        "last_ids": last_ids,
    }
