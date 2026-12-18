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
__global__ void rasterize_bbsplat_fwd_kernel(
    const uint32_t C,
    const uint32_t N,
    const int32_t n_isects,
    const int32_t tex_size,
    const scalar_t* __restrict__ ray_transforms, // [C, N, 9]
    const scalar_t* __restrict__ base_colors,    // [C, N, 3]
    const scalar_t* __restrict__ normals,        // [C, N, 3]
    const scalar_t* __restrict__ tex_alpha,      // [N, T, T]
    const scalar_t* __restrict__ tex_color,      // [N, 3, T, T]
    const scalar_t* __restrict__ backgrounds,    // [C, 3] or nullptr
    const uint32_t image_width,
    const uint32_t image_height,
    const uint32_t tile_size,
    const uint32_t tile_width,
    const uint32_t tile_height,
    const int32_t* __restrict__ tile_offsets,    // [C, tile_h, tile_w]
    const int32_t* __restrict__ flatten_ids,     // [n_isects]
    const scalar_t near_plane,
    const scalar_t quad_bound,
    const bool clamp_rgb,
    // outputs
    scalar_t* __restrict__ render_colors,        // [C, H, W, 3]
    scalar_t* __restrict__ render_alphas,        // [C, H, W, 1]
    scalar_t* __restrict__ render_normals,       // [C, H, W, 3]
    scalar_t* __restrict__ render_depth,         // [C, H, W, 1]
    scalar_t* __restrict__ render_distort,       // [C, H, W, 1] or nullptr
    scalar_t* __restrict__ impact,               // [N] or nullptr
    int32_t* __restrict__ last_ids               // [C, H, W]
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
    bool done = !inside;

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

    // Shared memory layout: scalar_t arrays first (8-byte aligned for double), int32_t last.
    extern __shared__ unsigned char smem_raw[];
    Vec3<scalar_t>* u_Ms_batch = reinterpret_cast<Vec3<scalar_t>*>(smem_raw);
    Vec3<scalar_t>* v_Ms_batch = u_Ms_batch + block_size;
    Vec3<scalar_t>* w_Ms_batch = v_Ms_batch + block_size;
    int32_t* id_batch = reinterpret_cast<int32_t*>(w_Ms_batch + block_size);

    const uint32_t tr = block.thread_rank();
    const int32_t tex_stride_1ch = tex_size * tex_size;
    const int32_t tex_stride_3ch = 3 * tex_stride_1ch;

    scalar_t T = scalar_t(1.0);
    int32_t cur_idx = -1;
    scalar_t pix_out[3] = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
    scalar_t normal_out[3] = {scalar_t(0.0), scalar_t(0.0), scalar_t(0.0)};
    scalar_t accum_vis_depth = scalar_t(0.0);
    scalar_t distort = scalar_t(0.0);

    for (uint32_t b = 0; b < num_batches; ++b) {
        if (__syncthreads_count(done) >= static_cast<int>(block_size)) {
            break;
        }

        const int32_t batch_start = range_start + static_cast<int32_t>(block_size * b);
        const int32_t idx = batch_start + static_cast<int32_t>(tr);
        if (idx < range_end) {
            const int32_t g = flatten_ids[idx];
            id_batch[tr] = g;
            const scalar_t* rt = ray_transforms + static_cast<int64_t>(g) * 9;
            u_Ms_batch[tr] = {rt[0], rt[1], rt[2]};
            v_Ms_batch[tr] = {rt[3], rt[4], rt[5]};
            w_Ms_batch[tr] = {rt[6], rt[7], rt[8]};
        }
        block.sync();

        const uint32_t batch_size = min(block_size, static_cast<uint32_t>(range_end - batch_start));
        for (uint32_t t = 0; t < batch_size && !done; ++t) {
            const Vec3<scalar_t> u_M = u_Ms_batch[t];
            const Vec3<scalar_t> v_M = v_Ms_batch[t];
            const Vec3<scalar_t> w_M = w_Ms_batch[t];

            const Vec3<scalar_t> h_u = px * w_M - u_M;
            const Vec3<scalar_t> h_v = py * w_M - v_M;
            const Vec3<scalar_t> ray_cross = cross3(h_u, h_v);

            // Mandatory NaN / grazing guard before division and floor/cast (critical on ROCm gfx1151)
            if (!is_finite_val(ray_cross.z) || fabs(ray_cross.z) < scalar_t(1e-7)) {
                continue;
            }
            const scalar_t inv_pz = scalar_t(1.0) / ray_cross.z;
            const Vec2<scalar_t> s = {ray_cross.x * inv_pz, ray_cross.y * inv_pz};
            if (!(s.x >= -quad_bound && s.x <= quad_bound &&
                  s.y >= -quad_bound && s.y <= quad_bound)) {
                continue;
            }

            const scalar_t depth = s.x * w_M.x + s.y * w_M.y + w_M.z;
            if (!(depth >= near_plane && is_finite_val(depth))) {
                continue;
            }

            const int32_t g = id_batch[t];
            const int32_t gid = g % static_cast<int32_t>(N);

            const scalar_t sampled_a = bilinear_sample_1ch(
                tex_alpha + static_cast<int64_t>(gid) * tex_stride_1ch,
                s.x, s.y, tex_size
            );
            const scalar_t alpha = sampled_a < scalar_t(0.99) ? sampled_a : scalar_t(0.99);
            if (!(alpha >= scalar_t(1.0 / 255.0) && is_finite_val(alpha))) {
                continue;
            }

            const scalar_t next_T = T * (scalar_t(1.0) - alpha);
            if (next_T <= scalar_t(1e-4)) {
                done = true;
                break;
            }

            scalar_t c_pix[3];
            bilinear_sample_3ch(
                c_pix,
                tex_color + static_cast<int64_t>(gid) * tex_stride_3ch,
                s.x, s.y, tex_size
            );
            const scalar_t* bc_ptr = base_colors + static_cast<int64_t>(g) * 3;
#pragma unroll
            for (int k = 0; k < 3; ++k) {
                scalar_t ck = c_pix[k] + bc_ptr[k];
                if (clamp_rgb) {
                    if (ck < scalar_t(0.0)) ck = scalar_t(0.0);
                    if (ck > scalar_t(1.0)) ck = scalar_t(1.0);
                }
                c_pix[k] = ck;
            }

            const scalar_t vis = alpha * T;
#pragma unroll
            for (int k = 0; k < 3; ++k) {
                pix_out[k] += c_pix[k] * vis;
            }

            const scalar_t* n_ptr = normals + static_cast<int64_t>(g) * 3;
#pragma unroll
            for (int k = 0; k < 3; ++k) {
                normal_out[k] += n_ptr[k] * vis;
            }

            if (render_distort != nullptr) {
                const scalar_t distort_bi_0 = vis * depth * (scalar_t(1.0) - T);
                const scalar_t distort_bi_1 = vis * accum_vis_depth;
                distort += scalar_t(2.0) * (distort_bi_0 - distort_bi_1);
            }
            accum_vis_depth += vis * depth;

            if (impact != nullptr) {
                gpuAtomicAdd(impact + gid, vis);
            }

            cur_idx = batch_start + static_cast<int32_t>(t);
            T = next_T;
        }
    }

    if (inside) {
        const int64_t img_pix_offset =
            static_cast<int64_t>(image_id) * static_cast<int64_t>(image_height) * static_cast<int64_t>(image_width);
        const int64_t pix_id = img_pix_offset + static_cast<int64_t>(i) * static_cast<int64_t>(image_width) + static_cast<int64_t>(j);

        render_alphas[pix_id] = scalar_t(1.0) - T;
        const scalar_t* bg = backgrounds != nullptr ? (backgrounds + static_cast<int64_t>(image_id) * 3) : nullptr;
#pragma unroll
        for (int k = 0; k < 3; ++k) {
            render_colors[pix_id * 3 + k] =
                bg == nullptr ? pix_out[k] : (pix_out[k] + T * bg[k]);
        }
#pragma unroll
        for (int k = 0; k < 3; ++k) {
            render_normals[pix_id * 3 + k] = normal_out[k];
        }
        render_depth[pix_id] = accum_vis_depth;
        last_ids[pix_id] = cur_idx;
        if (render_distort != nullptr) {
            render_distort[pix_id] = distort;
        }
    }
}

std::tuple<
    at::Tensor,
    at::Tensor,
    at::Tensor,
    at::Tensor,
    at::Tensor,
    at::Tensor,
    at::Tensor
>
rasterize_bbsplat_fwd_tensor(
    const at::Tensor& ray_transforms,
    const at::Tensor& base_colors,
    const at::Tensor& normals,
    const at::Tensor& tex_alpha,
    const at::Tensor& tex_color,
    const std::optional<at::Tensor>& backgrounds,
    const at::Tensor& tile_offsets,
    const at::Tensor& flatten_ids,
    uint32_t image_width,
    uint32_t image_height,
    uint32_t tile_size,
    double near_plane,
    double quad_bound,
    bool clamp_rgb,
    bool compute_distort,
    bool compute_impact
) {
    TORCH_CHECK(ray_transforms.is_cuda(), "ray_transforms must be on CUDA/ROCm device");
    TORCH_CHECK(ray_transforms.dim() == 4 && ray_transforms.size(2) == 3 && ray_transforms.size(3) == 3,
                "ray_transforms must have shape [C, N, 3, 3]");
    TORCH_CHECK(tex_alpha.dim() == 3 && tex_alpha.size(1) == tex_alpha.size(2),
                "tex_alpha must have shape [N, T, T]");
    TORCH_CHECK(tex_color.dim() == 4 && tex_color.size(1) == 3 &&
                tex_color.size(2) == tex_alpha.size(1) && tex_color.size(3) == tex_alpha.size(2),
                "tex_color must have shape [N, 3, T, T]");

    const at::cuda::OptionalCUDAGuard device_guard(device_of(ray_transforms));

    auto rt = ray_transforms.contiguous();
    auto bc = base_colors.contiguous();
    auto nrm = normals.contiguous();
    auto ta = tex_alpha.contiguous();
    auto tc = tex_color.contiguous();
    auto toff = tile_offsets.contiguous();
    auto fids = flatten_ids.contiguous();
    std::optional<at::Tensor> bg_contig = std::nullopt;
    if (backgrounds.has_value()) {
        bg_contig = backgrounds.value().contiguous();
    }

    const uint32_t C = static_cast<uint32_t>(rt.size(0));
    const uint32_t N = static_cast<uint32_t>(rt.size(1));
    const int32_t T = static_cast<int32_t>(ta.size(1));
    const uint32_t tile_height = static_cast<uint32_t>(toff.size(1));
    const uint32_t tile_width = static_cast<uint32_t>(toff.size(2));
    const int32_t n_isects = static_cast<int32_t>(fids.size(0));

    auto opts = rt.options();
    auto render_colors = at::zeros({C, image_height, image_width, 3}, opts);
    auto render_alphas = at::zeros({C, image_height, image_width, 1}, opts);
    auto render_normals = at::zeros({C, image_height, image_width, 3}, opts);
    auto render_depth = at::zeros({C, image_height, image_width, 1}, opts);
    auto render_distort = compute_distort
        ? at::zeros({C, image_height, image_width, 1}, opts)
        : at::empty({0}, opts);
    auto impact = compute_impact
        ? at::zeros({N}, opts)
        : at::empty({0}, opts);
    auto last_ids = at::full({C, image_height, image_width}, -1, opts.dtype(at::kInt));

    if (C == 0 || image_width == 0 || image_height == 0) {
        return {render_colors, render_alphas, render_normals, render_depth, render_distort, impact, last_ids};
    }
    if (N == 0) {
        if (bg_contig.has_value()) {
            render_colors.copy_(bg_contig.value().view({C, 1, 1, 3}).expand_as(render_colors));
        }
        return {render_colors, render_alphas, render_normals, render_depth, render_distort, impact, last_ids};
    }

    const dim3 threads(tile_size, tile_size, 1);
    const dim3 grid(C, tile_height, tile_width);
    const uint32_t block_size = tile_size * tile_size;

    AT_DISPATCH_FLOATING_TYPES(rt.scalar_type(), "rasterize_bbsplat_fwd", [&] {
        const size_t shmem_size =
            block_size * (3 * sizeof(Vec3<scalar_t>) + sizeof(int32_t));
        cudaFuncSetAttribute(
            (const void*)rasterize_bbsplat_fwd_kernel<scalar_t>,
            cudaFuncAttributeMaxDynamicSharedMemorySize,
            static_cast<int>(shmem_size)
        );
        rasterize_bbsplat_fwd_kernel<scalar_t>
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
                bg_contig.has_value() ? bg_contig.value().data_ptr<scalar_t>() : nullptr,
                image_width,
                image_height,
                tile_size,
                tile_width,
                tile_height,
                toff.data_ptr<int32_t>(),
                fids.data_ptr<int32_t>(),
                static_cast<scalar_t>(near_plane),
                static_cast<scalar_t>(quad_bound),
                clamp_rgb,
                render_colors.data_ptr<scalar_t>(),
                render_alphas.data_ptr<scalar_t>(),
                render_normals.data_ptr<scalar_t>(),
                render_depth.data_ptr<scalar_t>(),
                compute_distort ? render_distort.data_ptr<scalar_t>() : nullptr,
                compute_impact ? impact.data_ptr<scalar_t>() : nullptr,
                last_ids.data_ptr<int32_t>()
            );
        C10_CUDA_KERNEL_LAUNCH_CHECK();
    });

    return {render_colors, render_alphas, render_normals, render_depth, render_distort, impact, last_ids};
}

} // namespace bbsplat
