#pragma once

#include <ATen/cuda/Atomic.cuh>
#include "vec_math.cuh"

namespace bbsplat {

__device__ __forceinline__ bool within_bounds_2d(int iy, int ix, int H, int W) {
    return iy >= 0 && iy < H && ix >= 0 && ix < W;
}

// Bilinear 1-channel sampler on a [T, T] tile with zero-padding outside [0, T-1].
// Maps u, v in [-1, 1] -> [0, T-1] (exact half-texel alignment with OpenGL/WebGL atlas UVs).
// Caller MUST verify u, v are finite and bounded before calling.
template <typename scalar_t>
__device__ __forceinline__ scalar_t bilinear_sample_1ch(
    const scalar_t* __restrict__ tex,
    scalar_t u,
    scalar_t v,
    int T
) {
    const scalar_t scale_uv = scalar_t(0.5) * static_cast<scalar_t>(T - 1);
    const scalar_t gx = (u + scalar_t(1.0)) * scale_uv;
    const scalar_t gy = (v + scalar_t(1.0)) * scale_uv;

    const int ix_nw = static_cast<int>(floor(gx));
    const int iy_nw = static_cast<int>(floor(gy));
    const int ix_ne = ix_nw + 1;
    const int iy_ne = iy_nw;
    const int ix_sw = ix_nw;
    const int iy_sw = iy_nw + 1;
    const int ix_se = ix_nw + 1;
    const int iy_se = iy_nw + 1;

    const scalar_t fx = gx - static_cast<scalar_t>(ix_nw);
    const scalar_t fy = gy - static_cast<scalar_t>(iy_nw);
    const scalar_t nw = (scalar_t(1.0) - fx) * (scalar_t(1.0) - fy);
    const scalar_t ne = fx * (scalar_t(1.0) - fy);
    const scalar_t sw = (scalar_t(1.0) - fx) * fy;
    const scalar_t se = fx * fy;

    scalar_t out = scalar_t(0.0);
    if (within_bounds_2d(iy_nw, ix_nw, T, T)) out += tex[iy_nw * T + ix_nw] * nw;
    if (within_bounds_2d(iy_ne, ix_ne, T, T)) out += tex[iy_ne * T + ix_ne] * ne;
    if (within_bounds_2d(iy_sw, ix_sw, T, T)) out += tex[iy_sw * T + ix_sw] * sw;
    if (within_bounds_2d(iy_se, ix_se, T, T)) out += tex[iy_se * T + ix_se] * se;
    return out;
}

// Bilinear 3-channel sampler on a [3, T, T] planar tile (CHW) with zero-padding.
template <typename scalar_t>
__device__ __forceinline__ void bilinear_sample_3ch(
    scalar_t (&out)[3],
    const scalar_t* __restrict__ tex,
    scalar_t u,
    scalar_t v,
    int T
) {
    const scalar_t scale_uv = scalar_t(0.5) * static_cast<scalar_t>(T - 1);
    const scalar_t gx = (u + scalar_t(1.0)) * scale_uv;
    const scalar_t gy = (v + scalar_t(1.0)) * scale_uv;

    const int ix_nw = static_cast<int>(floor(gx));
    const int iy_nw = static_cast<int>(floor(gy));
    const int ix_ne = ix_nw + 1;
    const int iy_ne = iy_nw;
    const int ix_sw = ix_nw;
    const int iy_sw = iy_nw + 1;
    const int ix_se = ix_nw + 1;
    const int iy_se = iy_nw + 1;

    const scalar_t fx = gx - static_cast<scalar_t>(ix_nw);
    const scalar_t fy = gy - static_cast<scalar_t>(iy_nw);
    const scalar_t nw = (scalar_t(1.0) - fx) * (scalar_t(1.0) - fy);
    const scalar_t ne = fx * (scalar_t(1.0) - fy);
    const scalar_t sw = (scalar_t(1.0) - fx) * fy;
    const scalar_t se = fx * fy;

    const bool b_nw = within_bounds_2d(iy_nw, ix_nw, T, T);
    const bool b_ne = within_bounds_2d(iy_ne, ix_ne, T, T);
    const bool b_sw = within_bounds_2d(iy_sw, ix_sw, T, T);
    const bool b_se = within_bounds_2d(iy_se, ix_se, T, T);

    const int plane = T * T;
#pragma unroll
    for (int c = 0; c < 3; ++c) {
        const scalar_t* ch = tex + c * plane;
        scalar_t val = scalar_t(0.0);
        if (b_nw) val += ch[iy_nw * T + ix_nw] * nw;
        if (b_ne) val += ch[iy_ne * T + ix_ne] * ne;
        if (b_sw) val += ch[iy_sw * T + ix_sw] * sw;
        if (b_se) val += ch[iy_se * T + ix_se] * se;
        out[c] = val;
    }
}

// Backward pass for 1-channel bilinear sampler.
// Accumulates texture gradients into grad_tex via gpuAtomicAdd and returns dL/d(u, v).
template <typename scalar_t>
__device__ __forceinline__ Vec2<scalar_t> bilinear_bwd_1ch(
    const scalar_t* __restrict__ tex,
    scalar_t* __restrict__ grad_tex,
    scalar_t u,
    scalar_t v,
    int T,
    scalar_t g_out
) {
    if (!is_finite_val(g_out) || g_out == scalar_t(0.0)) {
        return {scalar_t(0.0), scalar_t(0.0)};
    }

    const scalar_t scale_uv = scalar_t(0.5) * static_cast<scalar_t>(T - 1);
    const scalar_t gx = (u + scalar_t(1.0)) * scale_uv;
    const scalar_t gy = (v + scalar_t(1.0)) * scale_uv;

    const int ix_nw = static_cast<int>(floor(gx));
    const int iy_nw = static_cast<int>(floor(gy));
    const int ix_ne = ix_nw + 1;
    const int iy_ne = iy_nw;
    const int ix_sw = ix_nw;
    const int iy_sw = iy_nw + 1;
    const int ix_se = ix_nw + 1;
    const int iy_se = iy_nw + 1;

    const scalar_t fx = gx - static_cast<scalar_t>(ix_nw);
    const scalar_t fy = gy - static_cast<scalar_t>(iy_nw);
    const scalar_t nw = (scalar_t(1.0) - fx) * (scalar_t(1.0) - fy);
    const scalar_t ne = fx * (scalar_t(1.0) - fy);
    const scalar_t sw = (scalar_t(1.0) - fx) * fy;
    const scalar_t se = fx * fy;

    scalar_t v_nw = scalar_t(0.0);
    scalar_t v_ne = scalar_t(0.0);
    scalar_t v_sw = scalar_t(0.0);
    scalar_t v_se = scalar_t(0.0);

    if (within_bounds_2d(iy_nw, ix_nw, T, T)) {
        v_nw = tex[iy_nw * T + ix_nw];
        if (grad_tex != nullptr) gpuAtomicAdd(grad_tex + iy_nw * T + ix_nw, g_out * nw);
    }
    if (within_bounds_2d(iy_ne, ix_ne, T, T)) {
        v_ne = tex[iy_ne * T + ix_ne];
        if (grad_tex != nullptr) gpuAtomicAdd(grad_tex + iy_ne * T + ix_ne, g_out * ne);
    }
    if (within_bounds_2d(iy_sw, ix_sw, T, T)) {
        v_sw = tex[iy_sw * T + ix_sw];
        if (grad_tex != nullptr) gpuAtomicAdd(grad_tex + iy_sw * T + ix_sw, g_out * sw);
    }
    if (within_bounds_2d(iy_se, ix_se, T, T)) {
        v_se = tex[iy_se * T + ix_se];
        if (grad_tex != nullptr) gpuAtomicAdd(grad_tex + iy_se * T + ix_se, g_out * se);
    }

    const scalar_t dgx = (scalar_t(1.0) - fy) * (v_ne - v_nw) + fy * (v_se - v_sw);
    const scalar_t dgy = (scalar_t(1.0) - fx) * (v_sw - v_nw) + fx * (v_se - v_ne);
    return {g_out * dgx * scale_uv, g_out * dgy * scale_uv};
}

// Backward pass for 3-channel bilinear sampler (CHW planar).
template <typename scalar_t>
__device__ __forceinline__ Vec2<scalar_t> bilinear_bwd_3ch(
    const scalar_t* __restrict__ tex,
    scalar_t* __restrict__ grad_tex,
    scalar_t u,
    scalar_t v,
    int T,
    const scalar_t (&g_out)[3]
) {
    const scalar_t scale_uv = scalar_t(0.5) * static_cast<scalar_t>(T - 1);
    const scalar_t gx = (u + scalar_t(1.0)) * scale_uv;
    const scalar_t gy = (v + scalar_t(1.0)) * scale_uv;

    const int ix_nw = static_cast<int>(floor(gx));
    const int iy_nw = static_cast<int>(floor(gy));
    const int ix_ne = ix_nw + 1;
    const int iy_ne = iy_nw;
    const int ix_sw = ix_nw;
    const int iy_sw = iy_nw + 1;
    const int ix_se = ix_nw + 1;
    const int iy_se = iy_nw + 1;

    const scalar_t fx = gx - static_cast<scalar_t>(ix_nw);
    const scalar_t fy = gy - static_cast<scalar_t>(iy_nw);
    const scalar_t nw = (scalar_t(1.0) - fx) * (scalar_t(1.0) - fy);
    const scalar_t ne = fx * (scalar_t(1.0) - fy);
    const scalar_t sw = (scalar_t(1.0) - fx) * fy;
    const scalar_t se = fx * fy;

    const bool b_nw = within_bounds_2d(iy_nw, ix_nw, T, T);
    const bool b_ne = within_bounds_2d(iy_ne, ix_ne, T, T);
    const bool b_sw = within_bounds_2d(iy_sw, ix_sw, T, T);
    const bool b_se = within_bounds_2d(iy_se, ix_se, T, T);

    const int plane = T * T;
    scalar_t du = scalar_t(0.0);
    scalar_t dv = scalar_t(0.0);

#pragma unroll
    for (int c = 0; c < 3; ++c) {
        const scalar_t gc = g_out[c];
        if (!is_finite_val(gc) || gc == scalar_t(0.0)) continue;

        const scalar_t* ch = tex + c * plane;
        scalar_t* gch = grad_tex != nullptr ? (grad_tex + c * plane) : nullptr;

        scalar_t v_nw = scalar_t(0.0);
        scalar_t v_ne = scalar_t(0.0);
        scalar_t v_sw = scalar_t(0.0);
        scalar_t v_se = scalar_t(0.0);

        if (b_nw) {
            v_nw = ch[iy_nw * T + ix_nw];
            if (gch != nullptr) gpuAtomicAdd(gch + iy_nw * T + ix_nw, gc * nw);
        }
        if (b_ne) {
            v_ne = ch[iy_ne * T + ix_ne];
            if (gch != nullptr) gpuAtomicAdd(gch + iy_ne * T + ix_ne, gc * ne);
        }
        if (b_sw) {
            v_sw = ch[iy_sw * T + ix_sw];
            if (gch != nullptr) gpuAtomicAdd(gch + iy_sw * T + ix_sw, gc * sw);
        }
        if (b_se) {
            v_se = ch[iy_se * T + ix_se];
            if (gch != nullptr) gpuAtomicAdd(gch + iy_se * T + ix_se, gc * se);
        }

        const scalar_t dgx = (scalar_t(1.0) - fy) * (v_ne - v_nw) + fy * (v_se - v_sw);
        const scalar_t dgy = (scalar_t(1.0) - fx) * (v_sw - v_nw) + fx * (v_se - v_ne);
        du += gc * dgx * scale_uv;
        dv += gc * dgy * scale_uv;
    }

    return {du, dv};
}

} // namespace bbsplat
