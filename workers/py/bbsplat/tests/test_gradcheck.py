#!/usr/bin/env python3
"""Numerical vs analytic gradient verification for bbsplat-gsplat.

Runs:
  1. Strict float64 `torch.autograd.gradcheck` on `rasterize_billboards` across
     (ray_transforms, base_colors, normals, tex_alpha, tex_color), verifying
     gradients from colors, alphas, normals, expected depth, and distortion
     under both quad_bound=1.15 / 1.0, clamp_rgb=False / True, and C=1 / C=2.
  2. Float32 end-to-end finite-difference check on `render_billboards` (flowing
     through unmodified gsplat 1.5.3 `fully_fused_projection_2dgs`) for
     means, quats, scales, base_colors, tex_alpha, and tex_color.
"""
from __future__ import annotations

import math
import torch
from gsplat.cuda._wrapper import fully_fused_projection_2dgs, isect_offset_encode, isect_tiles

from bbsplat_gsplat.rasterize import rasterize_billboards, render_billboards


def _make_tiny_scene(device: torch.device, C: int = 1, N: int = 8, W: int = 32, H: int = 32, T: int = 8):
    g = torch.Generator(device="cpu").manual_seed(42)
    # 8 overlapping billboards centered in front of camera at z ~ 2.0..2.8
    means = torch.empty((N, 3), dtype=torch.float32)
    means[:, 0] = (torch.rand(N, generator=g) - 0.5) * 0.45
    means[:, 1] = (torch.rand(N, generator=g) - 0.5) * 0.45
    means[:, 2] = torch.linspace(2.0, 2.7, N)

    # Gently tilted planes (avoiding exact axis-aligned texel boundaries)
    quats = torch.randn((N, 4), generator=g) * 0.15
    quats[:, 0] += 1.0
    quats = quats / quats.norm(dim=-1, keepdim=True)

    scales = torch.empty((N, 3), dtype=torch.float32)
    scales[:, 0] = 0.22 + 0.05 * torch.rand(N, generator=g)
    scales[:, 1] = 0.22 + 0.05 * torch.rand(N, generator=g)
    scales[:, 2] = 1e-4

    viewmats = torch.eye(4, dtype=torch.float32).unsqueeze(0).repeat(C, 1, 1)
    if C > 1:
        viewmats[1, 0, 3] = 0.12
        viewmats[1, 1, 3] = -0.08
    Ks = torch.tensor(
        [[40.0, 0.0, W * 0.5 + 0.13], [0.0, 40.0, H * 0.5 - 0.17], [0.0, 0.0, 1.0]],
        dtype=torch.float32,
    ).unsqueeze(0).repeat(C, 1, 1)

    base_colors = (0.15 + 0.25 * torch.rand((C, N, 3), generator=g)).to(device)
    tex_alpha = (0.20 + 0.45 * torch.rand((N, T, T), generator=g)).to(device)
    tex_color = (0.10 + 0.30 * torch.rand((N, 3, T, T), generator=g)).to(device)
    backgrounds = (0.1 + 0.8 * torch.rand((C, 3), generator=g)).to(device)

    return (
        means.to(device),
        quats.to(device),
        scales.to(device),
        viewmats.to(device),
        Ks.to(device),
        base_colors,
        tex_alpha,
        tex_color,
        backgrounds,
    )


def test_gradcheck_float64(quad_bound: float = 1.15, clamp_rgb: bool = False, C: int = 1):
    device = torch.device("cuda")
    W, H, T, tile_size = 32, 32, 8, 16
    means, quats, scales, viewmats, Ks, bc, ta, tc, bg = _make_tiny_scene(device, C=C, N=8, W=W, H=H, T=T)

    if clamp_rgb:
        # Push half of base_colors well above 1.0 so clamped & unclamped branches are both tested cleanly
        bc = bc.clone()
        bc[:, ::2, 0] += 1.2

    with torch.no_grad():
        radii, means2d, depths, rt_f32, nrm_f32 = fully_fused_projection_2dgs(
            means, quats, scales, viewmats, Ks, W, H, packed=False
        )
        tw = math.ceil(W / tile_size)
        th = math.ceil(H / tile_size)
        _, isect_ids, flatten_ids = isect_tiles(means2d, radii, depths, tile_size, tw, th, sort=True, packed=False, n_images=C)
        tile_offsets = isect_offset_encode(isect_ids, C, tw, th).reshape(C, th, tw)

    rt = rt_f32.double().requires_grad_(True)
    bc64 = bc.double().requires_grad_(True)
    nrm64 = nrm_f32.double().requires_grad_(True)
    ta64 = ta.double().requires_grad_(True)
    tc64 = tc.double().requires_grad_(True)
    bg64 = bg.double()

    def fn(rt_, bc_, nrm_, ta_, tc_):
        cols, alps, nrms, dep, dist, _imp, _lids = rasterize_billboards(
            rt_, bc_, nrm_, ta_, tc_,
            tile_offsets, flatten_ids, W, H, tile_size=tile_size,
            backgrounds=bg64, near_plane=0.01, quad_bound=quad_bound,
            clamp_rgb=clamp_rgb, compute_distort=True, compute_impact=False,
        )
        return cols, alps, nrms, dep, dist

    ok = torch.autograd.gradcheck(fn, (rt, bc64, nrm64, ta64, tc64), eps=1e-6, atol=1e-5, rtol=1e-4)
    assert ok
    print(f"PASS gradcheck float64 (C={C}, quad_bound={quad_bound}, clamp_rgb={clamp_rgb})")


def test_end_to_end_projection_f32():
    """Verify gradients flowing back through unmodified gsplat fully_fused_projection_2dgs."""
    device = torch.device("cuda")
    W, H, T = 32, 32, 16
    N = 4
    # 4 overlapping billboards large enough to cover the 32x32 frame smoothly so finite-diff
    # perturbations of means/quats/scales do not cross discrete alpha=1/255 or quad_bound cutoffs.
    g = torch.Generator(device="cpu").manual_seed(11)
    means = torch.tensor(
        [[0.03, -0.04, 2.0], [-0.05, 0.02, 2.2], [0.02, 0.05, 2.4], [-0.03, -0.02, 2.6]],
        dtype=torch.float32,
        device=device,
    )
    quats = torch.randn((N, 4), generator=g) * 0.15
    quats[:, 0] += 1.0
    quats = (quats / quats.norm(dim=-1, keepdim=True)).to(device)
    scales = torch.full((N, 2), 2.2, dtype=torch.float32, device=device)
    bc = (0.2 + 0.3 * torch.rand((N, 3), generator=g)).to(device)

    coords = torch.linspace(-1.0, 1.0, T, device=device)
    yy, xx = torch.meshgrid(coords, coords, indexing="ij")
    ta = torch.stack(
        [0.35 + 0.08 * (i + 1) * 0.25 * xx - 0.06 * (N - i) * 0.25 * yy for i in range(N)],
        dim=0,
    ).clamp(0.15, 0.75)
    tc = torch.stack(
        [
            torch.stack([0.25 + 0.08 * xx, 0.30 - 0.07 * yy, 0.20 + 0.05 * (xx - yy)], dim=0)
            + 0.03 * i
            for i in range(N)
        ],
        dim=0,
    )
    viewmats = torch.eye(4, dtype=torch.float32, device=device)[None]
    Ks = torch.tensor(
        [[[40.0, 0.0, W * 0.5 + 0.13], [0.0, 40.0, H * 0.5 - 0.17], [0.0, 0.0, 1.0]]],
        dtype=torch.float32,
        device=device,
    )
    bg = torch.tensor([[0.15, 0.25, 0.35]], dtype=torch.float32, device=device)

    w_c = torch.randn((1, H, W, 3), generator=g).to(device)
    w_a = torch.randn((1, H, W, 1), generator=g).to(device)
    w_n = torch.randn((1, H, W, 3), generator=g).to(device)
    w_d = torch.randn((1, H, W, 1), generator=g).to(device)

    def eval_loss(m, q, s, b, a, c):
        out = render_billboards(
            m, q, s, b, a, c, viewmats, Ks, W, H,
            backgrounds=bg, quad_bound=1.15, clamp_rgb=False,
            distloss=True, compute_normals=False, compute_impact=False,
        )
        return (
            (out["colors"] * w_c).sum()
            + (out["alphas"] * w_a).sum()
            + (out["normals_cam"] * w_n).sum()
            + (out["depth_accum"] * w_d).sum()
            + 0.5 * out["distort"].sum()
        )

    m_p = means.clone().requires_grad_(True)
    q_p = quats.clone().requires_grad_(True)
    s_p = scales.clone().requires_grad_(True)
    b_p = bc.clone().requires_grad_(True)
    a_p = ta.clone().requires_grad_(True)
    c_p = tc.clone().requires_grad_(True)

    loss = eval_loss(m_p, q_p, s_p, b_p, a_p, c_p)
    loss.backward()

    eps = 1e-3
    checks = [
        ("means", m_p),
        ("quats", q_p),
        ("scales", s_p),
        ("base_colors", b_p),
        ("tex_alpha", a_p),
        ("tex_color", c_p),
    ]
    for slot, (name, tensor) in enumerate(checks):
        grad = tensor.grad.detach().clone()
        assert torch.isfinite(grad).all(), f"{name} grad has non-finite values!"
        assert float(grad.abs().max()) > 1e-5, f"{name} grad is unexpectedly zero!"

        flat_g = grad.reshape(-1)
        top_idx = torch.topk(flat_g.abs(), k=min(16, flat_g.numel())).indices.tolist()
        num_vals, ana_vals = [], []
        with torch.no_grad():
            for idx in top_idx:
                t_plus = tensor.detach().clone()
                t_minus = tensor.detach().clone()
                t_plus.reshape(-1)[idx] += eps
                t_minus.reshape(-1)[idx] -= eps
                args_p = [m_p.detach(), q_p.detach(), s_p.detach(), b_p.detach(), a_p.detach(), c_p.detach()]
                args_m = [x.clone() for x in args_p]
                args_p[slot] = t_plus
                args_m[slot] = t_minus
                lp = eval_loss(*args_p).item()
                lm = eval_loss(*args_m).item()
                num_vals.append((lp - lm) / (2.0 * eps))
                ana_vals.append(flat_g[idx].item())

        num_t = torch.tensor(num_vals, dtype=torch.float64)
        ana_t = torch.tensor(ana_vals, dtype=torch.float64)
        rel_err = float((num_t - ana_t).abs().max() / (ana_t.abs().max() + 1e-6))
        cos_sim = float(torch.nn.functional.cosine_similarity(num_t[None], ana_t[None]).item())
        print(f"  e2e f32 {name:12s}: rel_err={rel_err:.4e} cos={cos_sim:.6f}")
        assert cos_sim > 0.999 and rel_err < 1e-2, f"{name} failed e2e check: rel_err={rel_err}, cos={cos_sim}"
    print("PASS end-to-end projection + rasterization f32 check")


if __name__ == "__main__":
    test_gradcheck_float64(quad_bound=1.15, clamp_rgb=False, C=1)
    test_gradcheck_float64(quad_bound=1.0, clamp_rgb=False, C=1)
    test_gradcheck_float64(quad_bound=1.0, clamp_rgb=True, C=1)
    test_gradcheck_float64(quad_bound=1.15, clamp_rgb=False, C=2)
    test_end_to_end_projection_f32()
    # Verify tight_aabb=True is bit-identical to tight_aabb=False on tilted multi-billboard scene
    dev = torch.device("cuda")
    m, q, s, vm, K, bc, ta, tc, bg = _make_tiny_scene(dev, C=1, N=8, W=64, H=64, T=16)
    o_full = render_billboards(m, q, s[:, :2], bc[0], ta, tc, vm, K, 64, 64, backgrounds=bg, quad_bound=1.15, tight_aabb=False)
    o_tight = render_billboards(m, q, s[:, :2], bc[0], ta, tc, vm, K, 64, 64, backgrounds=bg, quad_bound=1.15, tight_aabb=True)
    diff = float((o_full["colors"] - o_tight["colors"]).abs().max())
    assert diff < 1e-5, f"tight_aabb mismatch: max diff {diff}"
    print(f"PASS tight_aabb equivalence (max pixel diff={diff:.2e})")
    print("ALL GRADCHECK TESTS PASSED")
