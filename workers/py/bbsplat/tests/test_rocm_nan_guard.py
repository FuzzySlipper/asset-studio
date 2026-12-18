#!/usr/bin/env python3
"""Stress-test NaN / grazing / memory-fault guards on both CUDA (sm_120) and ROCm (gfx1151).

Verifies that:
  1. Edge-on / parallel-to-camera-ray planes (ray_cross.z == 0 or ~1e-9) produce zero NaNs and no GPU faults.
  2. Explicit NaN and +/-inf entries in ray_transforms never trigger out-of-bounds texture loads.
  3. Behind-camera, near-plane-straddling, huge-scale, tiny-scale, off-screen, and empty scenes pass cleanly.
  4. Multi-view (C=3) forward + backward with distloss, depth_to_normal, and impact produce finite gradients.
"""
from __future__ import annotations

import math
import torch

from bbsplat_gsplat.rasterize import rasterize_billboards, render_billboards


def test_direct_nan_and_grazing_kernel():
    """Directly feed NaN, +/-inf, and zero-determinant ray_transforms into the CUDA/HIP kernel."""
    device = torch.device("cuda")
    C, N, W, H, T, tile_size = 1, 6, 64, 64, 16, 16
    tw, th = math.ceil(W / tile_size), math.ceil(H / tile_size)

    rt = torch.zeros((C, N, 3, 3), dtype=torch.float32, device=device)
    # 0: exact zero ray_cross (parallel / degenerate plane)
    rt[0, 0] = 0.0
    # 1: explicit NaN entries (triggers INT_MIN OOB load on gfx1151 if unguarded!)
    rt[0, 1] = float("nan")
    # 2: explicit +inf / -inf entries
    rt[0, 2] = float("inf")
    rt[0, 2, 1, 1] = float("-inf")
    # 3: near-zero ray_cross.z ~ 1e-12 (extreme grazing angle)
    rt[0, 3] = torch.tensor(
        [[1e-12, 0.0, 32.0], [0.0, 1e-12, 32.0], [1e-12, 1e-12, 1.0]], device=device
    )
    # 4: behind near plane (negative w_M.z)
    rt[0, 4] = torch.tensor(
        [[10.0, 0.0, 32.0], [0.0, 10.0, 32.0], [0.0, 0.0, -0.5]], device=device
    )
    # 5: valid well-behaved front-facing card in the center of the image
    rt[0, 5] = torch.tensor(
        [[12.0, 0.0, 32.0 * 2.0], [0.0, 12.0, 32.0 * 2.0], [0.0, 0.0, 2.0]], device=device
    )

    # Put all 6 cards into every tile so every thread evaluates all pathological inputs
    n_tiles = tw * th
    flatten_ids = torch.arange(N, dtype=torch.int32, device=device).repeat(n_tiles)
    tile_offsets = (torch.arange(n_tiles, dtype=torch.int32, device=device) * N).reshape(C, th, tw)

    rt.requires_grad_(True)
    bc = torch.full((C, N, 3), 0.3, device=device, requires_grad=True)
    nrm = torch.tensor([0.0, 0.0, -1.0], device=device).view(1, 1, 3).repeat(C, N, 1).requires_grad_(True)
    ta = torch.full((N, T, T), 0.6, device=device, requires_grad=True)
    tc = torch.full((N, 3, T, T), 0.2, device=device, requires_grad=True)
    bg = torch.tensor([[0.1, 0.2, 0.3]], device=device)

    cols, alps, nrms, dep, dist, imp, lids = rasterize_billboards(
        rt, bc, nrm, ta, tc,
        tile_offsets, flatten_ids, W, H, tile_size=tile_size,
        backgrounds=bg, near_plane=0.01, quad_bound=1.15,
        clamp_rgb=True, compute_distort=True, compute_impact=True,
    )
    torch.cuda.synchronize()

    for name, t in [("colors", cols), ("alphas", alps), ("normals", nrms), ("depth", dep), ("distort", dist), ("impact", imp)]:
        assert torch.isfinite(t).all(), f"Forward {name} contains non-finite values!"
    assert float(alps.detach().max()) > 0.5, "Valid card #5 should have rendered visibly!"
    assert float(imp[5].detach()) > 0.0 and float(imp[:5].detach().abs().sum()) == 0.0, f"Unexpected impact: {imp}"

    loss = cols.sum() + alps.sum() + nrms.sum() + dep.sum() + dist.sum()
    loss.backward()
    torch.cuda.synchronize()

    for name, p in [("rt", rt), ("bc", bc), ("nrm", nrm), ("ta", ta), ("tc", tc)]:
        assert p.grad is not None and torch.isfinite(p.grad).all(), f"Backward grad for {name} is non-finite!"
    print("PASS direct NaN / inf / grazing kernel guard test")


def test_pathological_end_to_end_scenes():
    """Stress-test full gsplat projection + billboard rasterization with grazing/extreme cards."""
    device = torch.device("cuda")
    W, H, T = 128, 128, 16
    C = 3

    viewmats = torch.eye(4, dtype=torch.float32, device=device).unsqueeze(0).repeat(C, 1, 1)
    viewmats[1, 0, 3] = 0.5
    viewmats[2, 2, 3] = 1.0
    Ks = torch.tensor([[120.0, 0.0, 64.0], [0.0, 120.0, 64.0], [0.0, 0.0, 1.0]], device=device).unsqueeze(0).repeat(C, 1, 1)

    # Mix of edge-on (90 deg rotated), behind camera, straddling near plane, huge, tiny, off-screen, and normal cards
    means = torch.tensor(
        [
            [0.0, 0.0, 2.0],      # normal front-facing
            [0.0, 0.0, 2.0],      # exact 90-deg edge-on around Y
            [0.0, 0.0, 2.0],      # exact 90-deg edge-on around X
            [0.0, 0.0, -3.0],     # behind camera
            [0.0, 0.0, 0.015],    # straddling near plane
            [100.0, 100.0, 2.0],  # off-screen
            [0.0, 0.0, 2.5],      # huge billboard (10 m)
            [0.05, -0.05, 1.8],   # tiny billboard (1e-5 m)
        ],
        dtype=torch.float32,
        device=device,
        requires_grad=True,
    )
    s2 = math.sqrt(0.5)
    quats = torch.tensor(
        [
            [1.0, 0.0, 0.0, 0.0],
            [s2, 0.0, s2, 0.0],   # 90 deg around Y -> edge-on!
            [s2, s2, 0.0, 0.0],   # 90 deg around X -> edge-on!
            [1.0, 0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0, 0.0],
            [1.0, 0.0, 0.0, 0.0],
        ],
        dtype=torch.float32,
        device=device,
        requires_grad=True,
    )
    scales = torch.tensor(
        [
            [0.4, 0.4],
            [0.5, 0.5],
            [0.5, 0.5],
            [0.4, 0.4],
            [0.5, 0.5],
            [0.4, 0.4],
            [10.0, 10.0],
            [1e-5, 1e-5],
        ],
        dtype=torch.float32,
        device=device,
        requires_grad=True,
    )
    N = means.shape[0]
    bc = torch.full((N, 3), 0.35, device=device, requires_grad=True)
    ta = torch.full((N, T, T), 0.7, device=device, requires_grad=True)
    tc = torch.full((N, 3, T, T), 0.25, device=device, requires_grad=True)
    bg = torch.rand((C, 3), device=device)

    out = render_billboards(
        means, quats, scales, bc, ta, tc,
        viewmats, Ks, W, H,
        backgrounds=bg,
        quad_bound=1.15,
        clamp_rgb=False,
        distloss=True,
        compute_normals=True,
        compute_impact=True,
    )
    torch.cuda.synchronize()
    for k in ("colors", "alphas", "normals_world", "surf_normals", "depth", "distort", "impact"):
        assert torch.isfinite(out[k]).all(), f"Non-finite output in {k}"

    loss = (
        out["colors"].mean()
        + out["alphas"].mean()
        + out["normals_world"].mean()
        + out["distort"].mean()
        + out["depth_accum"].mean()
    )
    loss.backward()
    torch.cuda.synchronize()
    for name, p in [("means", means), ("quats", quats), ("scales", scales), ("bc", bc), ("ta", ta), ("tc", tc)]:
        assert p.grad is not None and torch.isfinite(p.grad).all(), f"Non-finite e2e grad in {name}"
    print("PASS pathological end-to-end grazing/extreme/multi-view test")


def test_empty_scene():
    device = torch.device("cuda")
    W, H, T = 32, 32, 16
    viewmats = torch.eye(4, dtype=torch.float32, device=device)[None]
    Ks = torch.tensor([[[40.0, 0.0, 16.0], [0.0, 40.0, 16.0], [0.0, 0.0, 1.0]]], device=device)
    bg = torch.tensor([[0.2, 0.4, 0.6]], device=device)

    # All cards behind camera (n_isects == 0)
    means = torch.tensor([[0.0, 0.0, -5.0]], device=device, requires_grad=True)
    quats = torch.tensor([[1.0, 0.0, 0.0, 0.0]], device=device, requires_grad=True)
    scales = torch.tensor([[0.2, 0.2]], device=device, requires_grad=True)
    bc = torch.tensor([[0.5, 0.5, 0.5]], device=device, requires_grad=True)
    ta = torch.full((1, T, T), 0.5, device=device, requires_grad=True)
    tc = torch.full((1, 3, T, T), 0.1, device=device, requires_grad=True)

    out = render_billboards(
        means, quats, scales, bc, ta, tc, viewmats, Ks, W, H,
        backgrounds=bg, distloss=True, compute_normals=True, compute_impact=True,
    )
    assert torch.allclose(out["colors"][0], bg[0].view(1, 1, 3).expand(H, W, 3))
    assert float(out["alphas"].detach().abs().max()) == 0.0
    (out["colors"].sum() + out["alphas"].sum()).backward()
    assert torch.isfinite(means.grad).all()
    print("PASS all-culled empty tile test")


if __name__ == "__main__":
    test_direct_nan_and_grazing_kernel()
    test_pathological_end_to_end_scenes()
    test_empty_scene()
    print("ALL ROCM/CUDA NAN GUARD TESTS PASSED")
