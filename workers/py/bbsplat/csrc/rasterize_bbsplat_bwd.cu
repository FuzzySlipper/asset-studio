#include <ATen/Dispatch.h>
#include <ATen/cuda/Atomic.cuh>
#include <c10/cuda/CUDAGuard.h>
#include <c10/cuda/CUDAStream.h>
#include <c10/cuda/CUDAException.h>

#include "rasterize_bbsplat.h"
#include "vec_math.cuh"
#include "grid_sample.cuh"

namespace bbsplat {

template <typename scalar_t>
__global__ void rasterize_bbsplat_bwd_kernel(
    const uint32_t C,
    const uint32_t N,
    const int32_t n_isects,
    const int32_t tex_size,
    const scalar_t* __restrict__ ray_transforms,   // [C, N, 9]
    const scalar_t* __restrict__ base_colors,      // [C, N, 3]
    const scalar_t* __restrict__ normals,          // [C, N, 3]
    const scalar_t* __restrict__ tex_alpha,        // [N, T, T]
    const scalar_t* __restrict__ tex_color,        // [N, 3, T, T]
    const scalar_t* __restrict__ backgrounds,      // [C, 3] or nullptr
    const uint32_t image_width,
    const uint32_t image_height,
    const uint32_t tile_size,
    const uint32_t tile_width,
    const uint32_t tile_height,
    const int32_t* __restrict__ tile_offsets,      // [C, tile_h, tile_w]
    const int32_t* __restrict__ flatten_ids,       // [n_isects]
    const scalar_t* __restrict__ render_alphas,    // [C, H, W, 1]
    const scalar_t* __restrict__ render_depth,     // [C, H, W, 1]
    const int32_t* __restrict__ last_ids,          // [C, H, W]
    const scalar_t* __restrict__ v_render_colors,  // [C, H, W, 3]
    const scalar_t* __restrict__ v_render_alphas,  // [C, H, W, 1]
    const scalar_t* __restrict__ v_render_normals, // [C, H, W, 3]
    const scalar_t* __restrict__ v_render_depth,   // [C, H, W, 1] or nullptr
    const scalar_t* __restrict__ v_render_distort, // [C, H, W, 1] or nullptr
    const scalar_t near_plane,
    const scalar_t quad_bound,
    const bool clamp_rgb,
    // grad outputs
    scalar_t* __restrict__ v_ray_transforms,       // [C, N, 9]
    scalar_t* __restrict__ v_base_colors,          // [C, N, 3]
    scalar_t* __restrict__ v_normals,              // [C, N, 3]
    scalar_t* __restrict__ v_tex_alpha,            // [N, T, T]
    scalar_t* __restrict__ v_tex_color             // [N, 3, T, T]
) {
    auto block = cg::this_thread_block();
    const uint32_t image_id = block.group_index().x;
    const uint32_t tile_y = block.group_index().y;
    const uint32_t tile_x = block.group_index().z;
    const uint32_t tile_id = tile_y * tile_width + tile_x;

    const uint32_t i = tile_y * tile_size + block.thread_index().y;
    const uint32_t j = tile_x * tile_size + block.thread_index().x;

    const scalar_t px = static_cast<scalar_t>(j) + scalar_t(0.5);
    const scalar_t py = static_cast<scalar_t>(i) + scalar_t(0.5);
    const bool inside = (i < image_height && j < image_width);

    const uint32_t num_tiles_per_img = tile_height * tile_width;
    const uint32_t global_tile_id = image_id * num_tiles_per_img + tile_id;
    const int32_t range_start = tile_offsets[global_tile_id];
    const int32_t range_end =
        (global_tile_id + 1 == C * num_tiles_per_img)
            ? n_isects
            : tile_offsets[global_tile_id + 1];

    const uint32_t block_size = block.size();
    const uint32_t num_batches =
        (range_end > range_start)
            ? static_cast<uint32_t>((range_end - range_start + static_cast<int32_t>(block_size) - 1) / static_cast<int32_t>(block_size))
            : 0u;

    // Shared memory layout: scalar_t arrays first (8-byte aligned), int32_t last.
    extern __shared__ unsigned char smem_raw[];
    Vec3<scalar_t>* u_Ms_batch = reinterpret_cast<Vec3<scalar_t>*>(smem_raw);
    Vec3<scalar_t>* v_Ms_batch = u_Ms_batch + block_size;
    Vec3<scalar_t>* w_Ms_batch = v_Ms_batch + block_size;
    scalar_t* bc_batch = reinterpret_cast<scalar_t*>(w_Ms_batch + block_size); // [block_size * 3]
    scalar_t* nrm_batch = bc_batch + block_size * 3;                         // [block_size * 3]
    int32_t* id_batch = reinterpret_cast<int32_t*>(nrm_batch + block_size * 3);

    const int64_t img_pix_offset =
        static_cast<int64_t>(image_id) * static_cast<int64_t>(image_height) * static_cast<int64_t>(image_width);
    const int64_t pix_id = inside
        ? (img_pix_offset + static_cast<int64_t>(i) * static_cast<int64_t>(image_width) + static_cast<int64_t>(j))
        : 0;

    const int32_t bin_final = inside ? last_ids[pix_id] : -1;

    scalar_t T_final = inside ? (scalar_t(1.0) - render_alphas[pix_id]) : scalar_t(1.0);
    scalar_t T = T_final;

    scalar_t v_render_c[3] = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
    scalar_t v_render_n[3] = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
    scalar_t v_render_a = scalar_t(0.0);
    scalar_t v_render_d = scalar_t(0.0);
    scalar_t v_distort = scalar_t(0.0);
    scalar_t accum_d = scalar_t(0.0);
    scalar_t accum_w = scalar_t(0.0);
    scalar_t accum_d_buffer = scalar_t(0.0);
    scalar_t accum_w_buffer = scalar_t(0.0);
    scalar_t distort_buffer = scalar_t(0.0);
    scalar_t bg_dot_vc = scalar_t(0.0);

    if (inside) {
#pragma unroll
        for (int k = 0; k < 3; ++k) {
            v_render_c[k] = v_render_colors[pix_id * 3 + k];
            v_render_n[k] = v_render_normals[pix_id * 3 + k];
        }
        v_render_a = v_render_alphas[pix_id];
        if (v_render_depth != nullptr) {
            v_render_d = v_render_depth[pix_id];
        }
        if (v_render_distort != nullptr) {
            v_distort = v_render_distort[pix_id];
            accum_d = render_depth[pix_id];
            accum_d_buffer = accum_d;
            accum_w = render_alphas[pix_id];
            accum_w_buffer = accum_w;
        }
        if (backgrounds != nullptr) {
            const scalar_t* bg = backgrounds + static_cast<int64_t>(image_id) * 3;
#pragma unroll
            for (int k = 0; k < 3; ++k) {
                bg_dot_vc += bg[k] * v_render_c[k];
            }
        }
    }

    scalar_t buffer_c[3] = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
    scalar_t buffer_n[3] = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
    scalar_t buffer_d = scalar_t(0.0);

    const uint32_t tr = block.thread_rank();
    cg::thread_block_tile<32> warp = cg::tiled_partition<32>(block);
    const int32_t warp_bin_final = warp_reduce_max_i32(warp, bin_final);

    const int32_t tex_stride_1ch = tex_size * tex_size;
    const int32_t tex_stride_3ch = 3 * tex_stride_1ch;

    for (uint32_t b = 0; b < num_batches; ++b) {
        block.sync();

        const int32_t batch_end = range_end - 1 - static_cast<int32_t>(block_size * b);
        const int32_t batch_size = min(static_cast<int32_t>(block_size), batch_end + 1 - range_start);
        const int32_t idx = batch_end - static_cast<int32_t>(tr);

        if (idx >= range_start) {
            const int32_t g = flatten_ids[idx];
            id_batch[tr] = g;
            const scalar_t* rt = ray_transforms + static_cast<int64_t>(g) * 9;
            u_Ms_batch[tr] = {rt[0], rt[1], rt[2]};
            v_Ms_batch[tr] = {rt[3], rt[4], rt[5]};
            w_Ms_batch[tr] = {rt[6], rt[7], rt[8]};
            const scalar_t* bc_ptr = base_colors + static_cast<int64_t>(g) * 3;
            const scalar_t* n_ptr = normals + static_cast<int64_t>(g) * 3;
#pragma unroll
            for (int k = 0; k < 3; ++k) {
                bc_batch[tr * 3 + k] = bc_ptr[k];
                nrm_batch[tr * 3 + k] = n_ptr[k];
            }
        }
        block.sync();

        if (warp_bin_final < range_start) {
            continue;
        }
        const int32_t t_start = max(0, batch_end - warp_bin_final);
        for (int32_t t = t_start; t < batch_size; ++t) {
            bool valid = inside && ((batch_end - t) <= bin_final);

            Vec3<scalar_t> u_M{}, v_M{}, w_M{}, h_u{}, h_v{}, ray_cross{};
            Vec2<scalar_t> s{};
            scalar_t inv_pz = scalar_t(0.0);
            scalar_t depth = scalar_t(0.0);
            scalar_t sampled_a = scalar_t(0.0);
            scalar_t alpha = scalar_t(0.0);
            const int32_t g = id_batch[t];
            const int32_t gid = g % static_cast<int32_t>(N);

            if (valid) {
                u_M = u_Ms_batch[t];
                v_M = v_Ms_batch[t];
                w_M = w_Ms_batch[t];

                h_u = px * w_M - u_M;
                h_v = py * w_M - v_M;
                ray_cross = cross3(h_u, h_v);
                if (!is_finite_val(ray_cross.z) || fabs(ray_cross.z) < scalar_t(1e-7)) {
                    valid = false;
                }
            }

            if (valid) {
                inv_pz = scalar_t(1.0) / ray_cross.z;
                s = {ray_cross.x * inv_pz, ray_cross.y * inv_pz};
                if (!(s.x >= -quad_bound && s.x <= quad_bound &&
                      s.y >= -quad_bound && s.y <= quad_bound)) {
                    valid = false;
                }
            }

            if (valid) {
                depth = s.x * w_M.x + s.y * w_M.y + w_M.z;
                if (!(depth >= near_plane && is_finite_val(depth))) {
                    valid = false;
                }
            }

            if (valid) {
                sampled_a = bilinear_sample_1ch(
                    tex_alpha + static_cast<int64_t>(gid) * tex_stride_1ch,
                    s.x, s.y, tex_size
                );
                alpha = sampled_a < scalar_t(0.99) ? sampled_a : scalar_t(0.99);
                if (!(alpha >= scalar_t(1.0 / 255.0) && is_finite_val(alpha))) {
                    valid = false;
                }
            }

            scalar_t v_bc_local[3] = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
            scalar_t v_n_local[3] = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
            Vec3<scalar_t> v_u_M_local = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
            Vec3<scalar_t> v_v_M_local = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
            Vec3<scalar_t> v_w_M_local = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};

            if (valid) {
                scalar_t c_pix[3];
                bool unclamped[3];
                bilinear_sample_3ch(
                    c_pix,
                    tex_color + static_cast<int64_t>(gid) * tex_stride_3ch,
                    s.x, s.y, tex_size
                );
#pragma unroll
                for (int k = 0; k < 3; ++k) {
                    scalar_t raw = c_pix[k] + bc_batch[t * 3 + k];
                    if (clamp_rgb) {
                        unclamped[k] = (raw > scalar_t(0.0) && raw < scalar_t(1.0));
                        if (raw < scalar_t(0.0)) raw = scalar_t(0.0);
                        if (raw > scalar_t(1.0)) raw = scalar_t(1.0);
                    } else {
                        unclamped[k] = true;
                    }
                    c_pix[k] = raw;
                }

                const scalar_t ra = scalar_t(1.0) / (scalar_t(1.0) - alpha);
                T *= ra;
                const scalar_t fac = alpha * T;

                scalar_t v_alpha = scalar_t(0.0);
                scalar_t g_c[3];
#pragma unroll
                for (int k = 0; k < 3; ++k) {
                    const scalar_t gc = unclamped[k] ? (fac * v_render_c[k]) : scalar_t(0.0);
                    g_c[k] = gc;
                    v_bc_local[k] = gc;
                    v_alpha += (c_pix[k] * T - buffer_c[k] * ra) * v_render_c[k];
                }

#pragma unroll
                for (int k = 0; k < 3; ++k) {
                    const scalar_t nk = nrm_batch[t * 3 + k];
                    v_n_local[k] = fac * v_render_n[k];
                    v_alpha += (nk * T - buffer_n[k] * ra) * v_render_n[k];
                }

                v_alpha += T_final * ra * v_render_a;
                if (backgrounds != nullptr) {
                    v_alpha += -T_final * ra * bg_dot_vc;
                }

                scalar_t v_depth = scalar_t(0.0);
                if (v_render_depth != nullptr) {
                    v_depth += fac * v_render_d;
                    v_alpha += (depth * T - buffer_d * ra) * v_render_d;
                }

                if (v_render_distort != nullptr) {
                    const scalar_t dl_dw = scalar_t(2.0) * (
                        scalar_t(2.0) * (depth * accum_w_buffer - accum_d_buffer) +
                        (accum_d - depth * accum_w)
                    );
                    v_alpha += (dl_dw * T - distort_buffer * ra) * v_distort;
                    accum_d_buffer -= fac * depth;
                    accum_w_buffer -= fac;
                    distort_buffer += dl_dw * fac;
                    v_depth += scalar_t(2.0) * fac *
                        (scalar_t(2.0) - scalar_t(2.0) * T - accum_w + fac) * v_distort;
                }

                // Backprop through bilinear texture samplers
                Vec2<scalar_t> v_s = {v_depth * w_M.x, v_depth * w_M.y};
                const Vec2<scalar_t> v_s_col = bilinear_bwd_3ch(
                    tex_color + static_cast<int64_t>(gid) * tex_stride_3ch,
                    v_tex_color + static_cast<int64_t>(gid) * tex_stride_3ch,
                    s.x, s.y, tex_size, g_c
                );
                v_s.x += v_s_col.x;
                v_s.y += v_s_col.y;

                if (sampled_a < scalar_t(0.99)) {
                    const Vec2<scalar_t> v_s_alp = bilinear_bwd_1ch(
                        tex_alpha + static_cast<int64_t>(gid) * tex_stride_1ch,
                        v_tex_alpha + static_cast<int64_t>(gid) * tex_stride_1ch,
                        s.x, s.y, tex_size, v_alpha
                    );
                    v_s.x += v_s_alp.x;
                    v_s.y += v_s_alp.y;
                }

                // Projective chain rule into (u_M, v_M, w_M)
                const scalar_t v_sx_pz = v_s.x * inv_pz;
                const scalar_t v_sy_pz = v_s.y * inv_pz;
                const Vec3<scalar_t> v_ray_cross = {
                    v_sx_pz,
                    v_sy_pz,
                    -(v_sx_pz * s.x + v_sy_pz * s.y)
                };
                const Vec3<scalar_t> v_h_u = cross3(h_v, v_ray_cross);
                const Vec3<scalar_t> v_h_v = cross3(v_ray_cross, h_u);

                v_u_M_local = {-v_h_u.x, -v_h_u.y, -v_h_u.z};
                v_v_M_local = {-v_h_v.x, -v_h_v.y, -v_h_v.z};
                v_w_M_local = {
                    px * v_h_u.x + py * v_h_v.x + v_depth * s.x,
                    px * v_h_u.y + py * v_h_v.y + v_depth * s.y,
                    px * v_h_u.z + py * v_h_v.z + v_depth
                };

                // Guard warp reduction against non-finite grazing spikes
                if (!(is_finite_val(v_u_M_local.x) && is_finite_val(v_u_M_local.y) && is_finite_val(v_u_M_local.z) &&
                      is_finite_val(v_v_M_local.x) && is_finite_val(v_v_M_local.y) && is_finite_val(v_v_M_local.z) &&
                      is_finite_val(v_w_M_local.x) && is_finite_val(v_w_M_local.y) && is_finite_val(v_w_M_local.z))) {
                    v_u_M_local = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
                    v_v_M_local = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
                    v_w_M_local = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
                }

                // Update trailing buffers for earlier primitives in front-to-back order
#pragma unroll
                for (int k = 0; k < 3; ++k) {
                    buffer_c[k] += c_pix[k] * fac;
                    buffer_n[k] += nrm_batch[t * 3 + k] * fac;
                }
                buffer_d += depth * fac;
            }

            // Warp-level reduction across all 32 lanes
            warp_sum_arr(v_bc_local, warp);
            warp_sum_arr(v_n_local, warp);
            warp_sum_vec3(v_u_M_local, warp);
            warp_sum_vec3(v_v_M_local, warp);
            warp_sum_vec3(v_w_M_local, warp);

            if (warp.thread_rank() == 0) {
                scalar_t* v_bc_ptr = v_base_colors + static_cast<int64_t>(g) * 3;
                scalar_t* v_n_ptr = v_normals + static_cast<int64_t>(g) * 3;
                scalar_t* v_rt_ptr = v_ray_transforms + static_cast<int64_t>(g) * 9;
#pragma unroll
                for (int k = 0; k < 3; ++k) {
                    if (v_bc_local[k] != scalar_t(0.0)) gpuAtomicAdd(v_bc_ptr + k, v_bc_local[k]);
                    if (v_n_local[k] != scalar_t(0.0)) gpuAtomicAdd(v_n_ptr + k, v_n_local[k]);
                }
                if (v_u_M_local.x != scalar_t(0.0)) gpuAtomicAdd(v_rt_ptr + 0, v_u_M_local.x);
                if (v_u_M_local.y != scalar_t(0.0)) gpuAtomicAdd(v_rt_ptr + 1, v_u_M_local.y);
                if (v_u_M_local.z != scalar_t(0.0)) gpuAtomicAdd(v_rt_ptr + 2, v_u_M_local.z);
                if (v_v_M_local.x != scalar_t(0.0)) gpuAtomicAdd(v_rt_ptr + 3, v_v_M_local.x);
                if (v_v_M_local.y != scalar_t(0.0)) gpuAtomicAdd(v_rt_ptr + 4, v_v_M_local.y);
                if (v_v_M_local.z != scalar_t(0.0)) gpuAtomicAdd(v_rt_ptr + 5, v_v_M_local.z);
                if (v_w_M_local.x != scalar_t(0.0)) gpuAtomicAdd(v_rt_ptr + 6, v_w_M_local.x);
                if (v_w_M_local.y != scalar_t(0.0)) gpuAtomicAdd(v_rt_ptr + 7, v_w_M_local.y);
                if (v_w_M_local.z != scalar_t(0.0)) gpuAtomicAdd(v_rt_ptr + 8, v_w_M_local.z);
            }
        }
    }
}

std::tuple<
    at::Tensor,
    at::Tensor,
    at::Tensor,
    at::Tensor,
    at::Tensor
>
rasterize_bbsplat_bwd_tensor(
    const at::Tensor& ray_transforms,
    const at::Tensor& base_colors,
    const at::Tensor& normals,
    const at::Tensor& tex_alpha,
    const at::Tensor& tex_color,
    const std::optional<at::Tensor>& backgrounds,
    const at::Tensor& tile_offsets,
    const at::Tensor& flatten_ids,
    const at::Tensor& render_alphas,
    const at::Tensor& render_depth,
    const at::Tensor& last_ids,
    const at::Tensor& v_render_colors,
    const at::Tensor& v_render_alphas,
    const at::Tensor& v_render_normals,
    const std::optional<at::Tensor>& v_render_depth,
    const std::optional<at::Tensor>& v_render_distort,
    uint32_t image_width,
    uint32_t image_height,
    uint32_t tile_size,
    double near_plane,
    double quad_bound,
    bool clamp_rgb
) {
    const at::cuda::OptionalCUDAGuard device_guard(device_of(ray_transforms));

    auto rt = ray_transforms.contiguous();
    auto bc = base_colors.contiguous();
    auto nrm = normals.contiguous();
    auto ta = tex_alpha.contiguous();
    auto tc = tex_color.contiguous();
    auto toff = tile_offsets.contiguous();
    auto fids = flatten_ids.contiguous();
    auto r_a = render_alphas.contiguous();
    auto r_d = render_depth.contiguous();
    auto lids = last_ids.contiguous();
    auto v_rc = v_render_colors.contiguous();
    auto v_ra = v_render_alphas.contiguous();
    auto v_rn = v_render_normals.contiguous();

    std::optional<at::Tensor> bg_c = backgrounds.has_value() ? std::make_optional(backgrounds.value().contiguous()) : std::nullopt;
    std::optional<at::Tensor> v_rd_c = (v_render_depth.has_value() && v_render_depth.value().numel() > 0)
        ? std::make_optional(v_render_depth.value().contiguous()) : std::nullopt;
    std::optional<at::Tensor> v_rdist_c = (v_render_distort.has_value() && v_render_distort.value().numel() > 0)
        ? std::make_optional(v_render_distort.value().contiguous()) : std::nullopt;

    auto v_rt = at::zeros_like(rt);
    auto v_bc = at::zeros_like(bc);
    auto v_nrm = at::zeros_like(nrm);
    auto v_ta = at::zeros_like(ta);
    auto v_tc = at::zeros_like(tc);

    const uint32_t C = static_cast<uint32_t>(rt.size(0));
    const uint32_t N = static_cast<uint32_t>(rt.size(1));
    const int32_t T = static_cast<int32_t>(ta.size(1));
    const uint32_t tile_height = static_cast<uint32_t>(toff.size(1));
    const uint32_t tile_width = static_cast<uint32_t>(toff.size(2));
    const int32_t n_isects = static_cast<int32_t>(fids.size(0));

    if (C == 0 || N == 0 || image_width == 0 || image_height == 0 || n_isects == 0) {
        return {v_rt, v_bc, v_nrm, v_ta, v_tc};
    }

    const dim3 threads(tile_size, tile_size, 1);
    const dim3 grid(C, tile_height, tile_width);
    const uint32_t block_size = tile_size * tile_size;

    AT_DISPATCH_FLOATING_TYPES(rt.scalar_type(), "rasterize_bbsplat_bwd", [&] {
        const size_t shmem_size =
            block_size * (3 * sizeof(Vec3<scalar_t>) + 6 * sizeof(scalar_t) + sizeof(int32_t));
        cudaFuncSetAttribute(
            (const void*)rasterize_bbsplat_bwd_kernel<scalar_t>,
            cudaFuncAttributeMaxDynamicSharedMemorySize,
            static_cast<int>(shmem_size)
        );
        rasterize_bbsplat_bwd_kernel<scalar_t>
            <<<grid, threads, shmem_size, at::cuda::getCurrentCUDAStream()>>>(
                C,
                N,
                n_isects,
                T,
                rt.data_ptr<scalar_t>(),
                bc.data_ptr<scalar_t>(),
                nrm.data_ptr<scalar_t>(),
                ta.data_ptr<scalar_t>(),
                tc.data_ptr<scalar_t>(),
                bg_c.has_value() ? bg_c.value().data_ptr<scalar_t>() : nullptr,
                image_width,
                image_height,
                tile_size,
                tile_width,
                tile_height,
                toff.data_ptr<int32_t>(),
                fids.data_ptr<int32_t>(),
                r_a.data_ptr<scalar_t>(),
                r_d.data_ptr<scalar_t>(),
                lids.data_ptr<int32_t>(),
                v_rc.data_ptr<scalar_t>(),
                v_ra.data_ptr<scalar_t>(),
                v_rn.data_ptr<scalar_t>(),
                v_rd_c.has_value() ? v_rd_c.value().data_ptr<scalar_t>() : nullptr,
                v_rdist_c.has_value() ? v_rdist_c.value().data_ptr<scalar_t>() : nullptr,
                static_cast<scalar_t>(near_plane),
                static_cast<scalar_t>(quad_bound),
                clamp_rgb,
                v_rt.data_ptr<scalar_t>(),
                v_bc.data_ptr<scalar_t>(),
                v_nrm.data_ptr<scalar_t>(),
                v_ta.data_ptr<scalar_t>(),
                v_tc.data_ptr<scalar_t>()
            );
        C10_CUDA_KERNEL_LAUNCH_CHECK();
    });

    return {v_rt, v_bc, v_nrm, v_ta, v_tc};
}

} // namespace bbsplat
