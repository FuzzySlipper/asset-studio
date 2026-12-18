#pragma once

#include <cmath>
#include <cstdint>
#include <cstring>
#include <cooperative_groups.h>
#if !defined(USE_ROCM)
#include <cooperative_groups/reduce.h>
#endif

namespace bbsplat {

namespace cg = cooperative_groups;

template <typename T>
struct Vec2 {
    T x, y;
};

template <typename T>
struct Vec3 {
    T x, y, z;
};

template <typename T>
__device__ __forceinline__ Vec3<T> operator+(const Vec3<T>& a, const Vec3<T>& b) {
    return {a.x + b.x, a.y + b.y, a.z + b.z};
}

template <typename T>
__device__ __forceinline__ Vec3<T> operator-(const Vec3<T>& a, const Vec3<T>& b) {
    return {a.x - b.x, a.y - b.y, a.z - b.z};
}

template <typename T>
__device__ __forceinline__ Vec3<T> operator*(T s, const Vec3<T>& a) {
    return {s * a.x, s * a.y, s * a.z};
}

template <typename T>
__device__ __forceinline__ Vec3<T> cross3(const Vec3<T>& a, const Vec3<T>& b) {
    return {
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x
    };
}

template <typename T>
__device__ __forceinline__ bool is_finite_val(T v) {
    return isfinite(v);
}

// Warp-level reductions portable across CUDA (sm_120) and ROCm/HIP (gfx1151 wave32).
#if !defined(USE_ROCM)

template <typename WarpT, typename T>
__device__ __forceinline__ T warp_reduce_sum(const WarpT& warp, T val) {
    return cg::reduce(warp, val, cg::plus<T>());
}

template <typename WarpT>
__device__ __forceinline__ int32_t warp_reduce_max_i32(const WarpT& warp, int32_t val) {
    return cg::reduce(warp, val, cg::greater<int32_t>());
}

#else

__device__ __forceinline__ float shfl_xor_val(float v, int offset, int width) {
    return __shfl_xor(v, offset, width);
}

__device__ __forceinline__ int32_t shfl_xor_val(int32_t v, int offset, int width) {
    return __shfl_xor(v, offset, width);
}

__device__ __forceinline__ double shfl_xor_val(double v, int offset, int width) {
    uint32_t lo, hi;
    uint64_t bits;
    memcpy(&bits, &v, sizeof(bits));
    lo = static_cast<uint32_t>(bits & 0xffffffffull);
    hi = static_cast<uint32_t>(bits >> 32);
    lo = __shfl_xor(lo, offset, width);
    hi = __shfl_xor(hi, offset, width);
    bits = (static_cast<uint64_t>(hi) << 32) | static_cast<uint64_t>(lo);
    double out;
    memcpy(&out, &bits, sizeof(out));
    return out;
}

template <typename WarpT, typename T>
__device__ __forceinline__ T warp_reduce_sum(const WarpT& warp, T val) {
    const int width = static_cast<int>(warp.size());
    for (int offset = width / 2; offset > 0; offset >>= 1) {
        val += shfl_xor_val(val, offset, width);
    }
    return val;
}

template <typename WarpT>
__device__ __forceinline__ int32_t warp_reduce_max_i32(const WarpT& warp, int32_t val) {
    const int width = static_cast<int>(warp.size());
    for (int offset = width / 2; offset > 0; offset >>= 1) {
        int32_t other = shfl_xor_val(val, offset, width);
        val = val > other ? val : other;
    }
    return val;
}

#endif

template <typename WarpT, typename T>
__device__ __forceinline__ void warp_sum_vec3(Vec3<T>& v, const WarpT& warp) {
    v.x = warp_reduce_sum(warp, v.x);
    v.y = warp_reduce_sum(warp, v.y);
    v.z = warp_reduce_sum(warp, v.z);
}

template <typename WarpT, typename T, int N>
__device__ __forceinline__ void warp_sum_arr(T (&arr)[N], const WarpT& warp) {
#pragma unroll
    for (int i = 0; i < N; ++i) {
        arr[i] = warp_reduce_sum(warp, arr[i]);
    }
}

} // namespace bbsplat
