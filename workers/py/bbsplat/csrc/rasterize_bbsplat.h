#pragma once

#include <torch/extension.h>
#include <optional>
#include <tuple>

namespace bbsplat {

std::tuple<
    at::Tensor, // render_colors [C, H, W, 3]
    at::Tensor, // render_alphas [C, H, W, 1]
    at::Tensor, // render_normals [C, H, W, 3]
    at::Tensor, // render_depth [C, H, W, 1]
    at::Tensor, // render_distort [C, H, W, 1] (empty if !compute_distort)
    at::Tensor, // impact [N] (empty if !compute_impact)
    at::Tensor  // last_ids [C, H, W]
>
rasterize_bbsplat_fwd_tensor(
    const at::Tensor& ray_transforms, // [C, N, 3, 3]
    const at::Tensor& base_colors,    // [C, N, 3]
    const at::Tensor& normals,        // [C, N, 3]
    const at::Tensor& tex_alpha,      // [N, T, T]
    const at::Tensor& tex_color,      // [N, 3, T, T]
    const std::optional<at::Tensor>& backgrounds, // [C, 3]
    const at::Tensor& tile_offsets,   // [C, tile_h, tile_w]
    const at::Tensor& flatten_ids,    // [n_isects]
    uint32_t image_width,
    uint32_t image_height,
    uint32_t tile_size,
    double near_plane,
    double quad_bound,
    bool clamp_rgb,
    bool compute_distort,
    bool compute_impact
);

std::tuple<
    at::Tensor, // v_ray_transforms [C, N, 3, 3]
    at::Tensor, // v_base_colors [C, N, 3]
    at::Tensor, // v_normals [C, N, 3]
    at::Tensor, // v_tex_alpha [N, T, T]
    at::Tensor  // v_tex_color [N, 3, T, T]
>
rasterize_bbsplat_bwd_tensor(
    const at::Tensor& ray_transforms, // [C, N, 3, 3]
    const at::Tensor& base_colors,    // [C, N, 3]
    const at::Tensor& normals,        // [C, N, 3]
    const at::Tensor& tex_alpha,      // [N, T, T]
    const at::Tensor& tex_color,      // [N, 3, T, T]
    const std::optional<at::Tensor>& backgrounds, // [C, 3]
    const at::Tensor& tile_offsets,   // [C, tile_h, tile_w]
    const at::Tensor& flatten_ids,    // [n_isects]
    const at::Tensor& render_alphas,  // [C, H, W, 1]
    const at::Tensor& render_depth,   // [C, H, W, 1]
    const at::Tensor& last_ids,       // [C, H, W]
    const at::Tensor& v_render_colors, // [C, H, W, 3]
    const at::Tensor& v_render_alphas, // [C, H, W, 1]
    const at::Tensor& v_render_normals, // [C, H, W, 3]
    const std::optional<at::Tensor>& v_render_depth,   // [C, H, W, 1]
    const std::optional<at::Tensor>& v_render_distort, // [C, H, W, 1]
    uint32_t image_width,
    uint32_t image_height,
    uint32_t tile_size,
    double near_plane,
    double quad_bound,
    bool clamp_rgb
);

} // namespace bbsplat
