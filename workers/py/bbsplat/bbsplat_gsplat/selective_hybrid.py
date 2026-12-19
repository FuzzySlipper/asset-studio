#!/usr/bin/env python3
"""Selective Hybrid Trainer & Evaluator: Opaque Mipmapped PBR Mesh Body + Targeted BBSplat Accents (#11893).

Renders solid surfaces (skin, face, eyes, steel armor, tunic/blouse/skirt) via a crisp 2K mipmapped
opaque body mesh with exact smooth vertex normals, and trains ONLY 2,048-3,072 BBSplat cards
strictly on volumetric/fuzzy/silhouetted accent zones (hair, fur mantle, ragged cloak hem) using
differentiable depth-tested front-over-back compositing matching Rusty Engine's hybrid render path.

Produces drop-in `benchmark_score.json`, `critic_sheet.png`, `heldout_sheet.png`,
`relight/relight_sheet.png` + `torch_orbit.mp4`, and `motion/motion_shimmer.json` + `orbit_zoom.mp4`
directly comparable to Full-Body Direct BBSplat (`eval_bbsplat.py`) and 3DGS (`eval_splat.py`).
"""
from __future__ import annotations

import argparse
import json
import math
import random
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageDraw
import torch
import torch.nn.functional as F

from .body_mesh_bake import MipmappedBodyRenderer
from .datasets import SplatDataset, load_dataset
from .eval_bbsplat import (
    _deferred_torch_shade_image,
    _encode_mp4,
    _ensure_suite_paths,
    billboard_structural_health,
    run_motion_and_shimmer_bench,
)
from .losses import (
    PerViewBilateralGrid,
    normal_consistency_loss,
    robust_pixel_loss,
    ssim,
    texture_sparsity_losses,
)
from .mcmc import BillboardMCMCStrategy
from .model import BillboardModel, build_optimizers, enforce_card_scale_bounds
from .rasterize import render_billboards
from .train import sample_background


# ── Spatial accent-zone clamp ────────────────────────────────────────────────

class AccentZoneClamp:
    """Keep accent BBSplat cards within `reach` of the accent surface so none wander onto solid mesh."""

    def __init__(self, anchor_pts: np.ndarray, reach: float = 0.048, max_anchors: int = 2048, device: str = "cuda") -> None:
        pts = np.asarray(anchor_pts, dtype=np.float32)
        if len(pts) > max_anchors:
            rng = np.random.default_rng(7)
            pts = pts[rng.choice(len(pts), max_anchors, replace=False)]
        self.anchors = torch.from_numpy(pts).to(device)
        self.reach = float(reach)

    @torch.no_grad()
    def apply_(self, means: torch.Tensor) -> int:
        if len(self.anchors) == 0 or len(means) == 0:
            return 0
        # Chunked exact nearest-anchor distance (fast for N <= 4096, A <= 2048)
        n = len(means)
        clamped = 0
        for s0 in range(0, n, 1024):
            s1 = min(n, s0 + 1024)
            m = means[s0:s1]
            d2 = torch.cdist(m, self.anchors, p=2)  # [B, A]
            d_min, idx = d2.min(dim=1)
            over = d_min > self.reach
            if over.any():
                nearest = self.anchors[idx[over]]
                vec = m[over] - nearest
                vec = vec * (self.reach / d_min[over].clamp_min(1e-6))[:, None]
                means[s0:s1][over] = nearest + vec
                clamped += int(over.sum().item())
        return clamped


# ── Exact depth-tested Mesh + BBSplat compositor ─────────────────────────────

def composite_mesh_and_billboards(
    means: torch.Tensor,
    quats: torch.Tensor,
    scales: torch.Tensor,
    base_rgb: torch.Tensor,
    tex_alpha: torch.Tensor,
    tex_color: torch.Tensor,
    viewmat: torch.Tensor,        # [1, 4, 4]
    K: torch.Tensor,              # [1, 3, 3]
    mesh_rgb: torch.Tensor,       # [H, W, 3]
    mesh_alpha: torch.Tensor,     # [H, W, 1]
    mesh_depth: torch.Tensor,     # [H, W, 1]
    mesh_normals_w: Optional[torch.Tensor],  # [H, W, 3] or None
    bg: torch.Tensor,             # [3]
    *,
    quad_bound: float = 1.0,
    clamp_rgb: bool = True,
    distloss: bool = False,
    compute_normals: bool = False,
    compute_impact: bool = False,
    depth_bias: float = 0.006,
    depth_tau: float = 0.003,
) -> Dict[str, Any]:
    """Differentiable depth-tested hybrid render: opaque body mesh + depth-gated BBSplat accents."""
    H, W = int(mesh_rgb.shape[0]), int(mesh_rgb.shape[1])
    device = means.device

    # Step 1: Per-card occlusion attenuation against opaque mesh depth buffer (culls back-of-body cards)
    R = viewmat[0, :3, :3]
    t = viewmat[0, :3, 3]
    Km = K[0]
    p_c = means.detach() @ R.T + t[None, :]
    z_c = p_c[:, 2].clamp_min(1e-4)
    u_px = Km[0, 0] * p_c[:, 0] / z_c + Km[0, 2] - 0.5
    v_px = Km[1, 1] * p_c[:, 1] / z_c + Km[1, 2] - 0.5
    gx = (2.0 * u_px / max(W - 1, 1)) - 1.0
    gy = (2.0 * v_px / max(H - 1, 1)) - 1.0
    in_bounds = (gx >= -1.0) & (gx <= 1.0) & (gy >= -1.0) & (gy <= 1.0) & (p_c[:, 2] > 1e-4)
    grid = torch.stack([gx.clamp(-1.0, 1.0), gy.clamp(-1.0, 1.0)], dim=-1)[None, None, :, :]  # [1, 1, N, 2]
    z_mesh_card = F.grid_sample(
        mesh_depth.permute(2, 0, 1)[None], grid, mode="nearest", padding_mode="border", align_corners=True
    )[0, 0, 0]  # [N]
    card_r = scales[:, :2].detach().max(dim=1).values
    raw_vis = torch.sigmoid((z_mesh_card + 1.15 * card_r + depth_bias - z_c) / max(depth_tau * 2.0, 1e-4))
    card_vis = torch.where((z_mesh_card > 100.0) | (~in_bounds), torch.ones_like(raw_vis), raw_vis)
    tex_alpha_eff = tex_alpha * card_vis[:, None, None]

    # Step 2: Rasterize visible accent cards over pure black premultiplied background
    zeros_bg = torch.zeros((1, 3), dtype=torch.float32, device=device)
    out = render_billboards(
        means,
        quats,
        scales,
        base_rgb,
        tex_alpha_eff,
        tex_color,
        viewmat,
        K,
        W,
        H,
        backgrounds=zeros_bg,
        quad_bound=quad_bound,
        clamp_rgb=clamp_rgb,
        distloss=distloss,
        compute_normals=compute_normals,
        compute_impact=compute_impact,
    )
    bb_premul = out["colors"][0]   # [H, W, 3]
    bb_alpha = out["alphas"][0]    # [H, W, 1]
    bb_depth = out["depth"][0]     # [H, W, 1]

    # Step 3: Per-pixel depth-tested front-over-back compositing (matches hardware Z-test)
    mesh_solid = mesh_alpha > 0.5
    front_gate = torch.where(
        mesh_solid,
        torch.sigmoid((mesh_depth + depth_bias - bb_depth) / depth_tau),
        torch.ones_like(bb_depth),
    )
    eff_a = (bb_alpha * front_gate).clamp(0.0, 1.0)
    eff_rgb = bb_premul * front_gate

    fg_rgb = eff_rgb + (1.0 - eff_a) * (mesh_rgb * mesh_alpha)
    fg_alpha = (eff_a + (1.0 - eff_a) * mesh_alpha).clamp(0.0, 1.0)
    comp_rgb = (fg_rgb + (1.0 - fg_alpha) * bg[None, None, :]).clamp(0.0, 1.0)
    comp_depth = torch.where(eff_a > 0.35, bb_depth, mesh_depth)

    comp_normals = None
    if compute_normals:
        bb_n = out["normals_world"][0] if out["normals_world"] is not None else torch.zeros_like(mesh_rgb)
        bb_n = F.normalize(bb_n, dim=-1, eps=1e-6)
        m_n = mesh_normals_w if mesh_normals_w is not None else torch.zeros_like(mesh_rgb)
        raw_n = eff_a * bb_n + (1.0 - eff_a) * mesh_alpha * m_n
        comp_normals = F.normalize(raw_n, dim=-1, eps=1e-6)

    return {
        "rgb": comp_rgb,
        "alpha": fg_alpha,
        "depth": comp_depth,
        "normals_world": comp_normals,
        "bb_alpha": eff_a,
        "bb_out": out,
    }


# ── Hybrid Renderer Wrapper for Evaluation, Relighting & Motion Bench ────────

class SelectiveHybridRenderer:
    """Combines CPU mipmapped Open3D body mesh pass with GPU CUDA BBSplat accent pass."""

    def __init__(
        self,
        body_mesh_npz: Path,
        body_albedo_png: Path,
        accent_model_exact_npz: Path,
        *,
        quad_bound: float = 1.0,
        clamp_rgb: bool = True,
        device: str = "cuda",
    ) -> None:
        self.device = torch.device(device)
        self.body = MipmappedBodyRenderer(body_mesh_npz, body_albedo_png)
        self.model = BillboardModel.from_model_exact(accent_model_exact_npz, device=self.device)
        self.quad_bound = float(quad_bound)
        self.clamp_rgb = bool(clamp_rgb)
        self.backend = "selective-hybrid-mesh+bbsplat"

        with torch.no_grad():
            self.means = self.model.params["means"].detach()
            self.quats = self.model.get_quats().detach()
            self.scales = self.model.get_scales().detach()
            self.base_rgb = self.model.get_base_rgb().detach()
            self.tex_alpha = self.model.get_tex_alpha().detach()
            self.tex_color = self.model.get_tex_color().detach()

        # Combined bounding geometry for standardized turnaround / relight / orbit cameras
        self.all_pts_np = np.concatenate(
            [self.body.body_V, self.means.cpu().numpy().astype(np.float32)], axis=0
        )

    @torch.no_grad()
    def render(
        self,
        viewmat: np.ndarray,
        K: np.ndarray,
        width: int,
        height: int,
        bg: Tuple[float, float, float] = (122 / 255.0, 122 / 255.0, 122 / 255.0),
        with_depth: bool = False,
        with_normals: bool = False,
    ) -> Tuple[np.ndarray, np.ndarray, Optional[np.ndarray], Optional[np.ndarray]]:
        m = self.body.render(viewmat, K, width, height, with_accent_mask=False)
        m_rgb = torch.from_numpy(m["rgb"]).to(self.device)
        m_a = torch.from_numpy(m["alpha"][..., None]).to(self.device)
        m_d = torch.from_numpy(m["depth"][..., None]).to(self.device)
        m_n = torch.from_numpy(m["normals_w"]).to(self.device) if with_normals else None

        vm = torch.from_numpy(np.asarray(viewmat, np.float32)).to(self.device)[None]
        km = torch.from_numpy(np.asarray(K, np.float32)).to(self.device)[None]
        bg_t = torch.tensor(bg, dtype=torch.float32, device=self.device)

        res = composite_mesh_and_billboards(
            self.means,
            self.quats,
            self.scales,
            self.base_rgb,
            self.tex_alpha,
            self.tex_color,
            vm,
            km,
            m_rgb,
            m_a,
            m_d,
            m_n,
            bg_t,
            quad_bound=self.quad_bound,
            clamp_rgb=self.clamp_rgb,
            distloss=False,
            compute_normals=with_normals,
            compute_impact=False,
        )
        rgb = res["rgb"].clamp(0.0, 1.0).cpu().numpy().astype(np.float32)
        alpha = res["alpha"][..., 0].clamp(0.0, 1.0).cpu().numpy().astype(np.float32)
        depth = res["depth"][..., 0].cpu().numpy().astype(np.float32) if (with_depth or with_normals) else None
        nrm = res["normals_world"].cpu().numpy().astype(np.float32) if (with_normals and res["normals_world"] is not None) else None
        return rgb, alpha, depth, nrm


# ── Training Entry Point ─────────────────────────────────────────────────────

def train_selective_hybrid(
    body_dir: Path,
    data_dir: Path,
    out_dir: Path,
    *,
    cap_max: int = 2048,
    tex_size: int = 16,
    steps: int = 5000,
    max_image_size: int = 768,
    accent_reach: float = 0.050,
    accent_loss_boost: float = 0.65,
    robust_loss: str = "spotless",
    use_bilagrid: bool = True,
    seed: int = 0,
) -> Dict[str, Any]:
    """Train targeted BBSplat accents composited directly over the pre-baked mipmapped body mesh."""
    out_dir = Path(out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(seed)
    np.random.seed(seed)
    random.seed(seed)
    device = torch.device("cuda")

    body_npz = Path(body_dir) / "body_mesh.npz"
    body_alb = Path(body_dir) / "body_albedo.png"
    body_ren = MipmappedBodyRenderer(body_npz, body_alb)

    ds: SplatDataset = load_dataset(
        data_dir,
        anchor_weight=3.0,
        face_view_weight=2.2,
        max_image_size=max_image_size,
        allow_missing_init=True,
    )

    # Pre-render opaque body mesh buffers ONCE for all training views -> GPU-resident!
    t_pre = time.time()
    m_rgbs, m_alphas, m_depths, m_nrms, m_accmasks = [], [], [], [], []
    for v in ds.train_views:
        mr = body_ren.render(v.viewmat, v.K, ds.width, ds.height, with_accent_mask=True)
        m_rgbs.append(np.clip(np.rint(mr["rgb"] * 255.0), 0, 255).astype(np.uint8))
        m_alphas.append((mr["alpha"] > 0.5).astype(np.uint8))
        m_depths.append(mr["depth"].astype(np.float16))
        m_nrms.append(mr["normals_w"].astype(np.float16))
        m_accmasks.append((mr["accent_mask"] > 0.5).astype(np.uint8))

    mesh_rgb_gpu = torch.from_numpy(np.stack(m_rgbs)).to(device)         # uint8 [V, H, W, 3]
    mesh_alpha_gpu = torch.from_numpy(np.stack(m_alphas)).to(device)     # uint8 [V, H, W]
    mesh_depth_gpu = torch.from_numpy(np.stack(m_depths)).to(device)     # fp16  [V, H, W]
    mesh_accmask_gpu = torch.from_numpy(np.stack(m_accmasks)).to(device) # uint8 [V, H, W]

    train_rgba_gpu = torch.from_numpy(np.stack([v.rgba for v in ds.train_views])).to(device)
    train_vms = torch.from_numpy(np.stack([v.viewmat for v in ds.train_views])).to(device)
    train_Ks = torch.from_numpy(np.stack([v.K for v in ds.train_views])).to(device)
    train_bboxes = [v.bbox for v in ds.train_views]
    print(
        f"Selective Hybrid pre-rendered {len(ds.train_views)} body mesh views ({ds.width}x{ds.height}) "
        f"in {time.time() - t_pre:.1f}s | body_tris={len(body_ren.body_F)} accent_cap={cap_max}x{tex_size}",
        flush=True,
    )

    # Seed accent cards strictly on the accent zone surface (~70% of cap so MCMC can adapt)
    init_cap = min(cap_max, max(512, int(round(cap_max * 0.72))))
    acc_pts = body_ren.accent_init_pts
    acc_cols = body_ren.accent_init_cols
    if len(acc_pts) > init_cap:
        rng = np.random.default_rng(seed)
        sel = rng.choice(len(acc_pts), size=init_cap, replace=False)
        pts, cols = acc_pts[sel], acc_cols[sel]
    else:
        pts, cols = acc_pts, acc_cols

    scene_scale = max(float(np.linalg.norm(body_ren.body_V.max(0) - body_ren.body_V.min(0)) * 0.5), 1e-3)
    model = BillboardModel(points=pts, colors=cols, tex_size=tex_size, init_outward=True, device=device)
    enforce_card_scale_bounds(model.params["scales"].data, min_scale=0.004, max_scale=0.11, max_aniso=5.5)

    opts = build_optimizers(
        model,
        scene_scale=scene_scale,
        position_lr_init=1.4e-4,
        scales_lr=4.5e-3,
        quats_lr=1.5e-3,
        f_dc_lr=2.5e-3,
        tex_alpha_lr=3.5e-3,
        tex_color_lr=4.0e-3,
    )
    S = int(steps)
    lr_gamma = (1.6e-6 / 1.4e-4) ** (1.0 / max(S, 1))
    mean_sched = torch.optim.lr_scheduler.ExponentialLR(opts["means"], gamma=lr_gamma)

    bila_grid = PerViewBilateralGrid(len(ds.train_views), grid_size=4, anchor_view=0, max_delta=0.06).to(device) if (use_bilagrid and len(ds.train_views) > 1) else None
    bila_opt = torch.optim.Adam(bila_grid.parameters(), lr=1.5e-3) if bila_grid is not None else None

    tex_from, tex_to = max(200, int(0.05 * S)), int(0.95 * S)
    dens_from, dens_until = max(200, int(0.05 * S)), int(0.75 * S)
    dist_from = int(0.25 * S)
    norm_from = int(0.45 * S)
    spotless_warm = max(350, int(0.15 * S))

    mcmc = BillboardMCMCStrategy(
        cap_max=cap_max,
        noise_lr=3e4,
        refine_start_iter=dens_from,
        refine_stop_iter=dens_until,
        refine_every=100,
        min_scale=0.004,
    )
    mcmc_state = mcmc.initialize_state(model.num_billboards, device=device)
    accent_clamp = AccentZoneClamp(acc_pts, reach=accent_reach, device=str(device))

    train_weights = [v.weight for v in ds.train_views]
    train_indices = list(range(len(ds.train_views)))

    t0 = time.time()
    for step in range(1, S + 1):
        vi = random.choices(train_indices, weights=train_weights, k=1)[0]
        bg = sample_background(True, ds.default_bg, device)

        rgba = train_rgba_gpu[vi].float().div_(255.0)
        gt_alpha = rgba[:, :, 3:4]
        gt_rgb = rgba[:, :, :3] * gt_alpha + bg[None, None, :] * (1.0 - gt_alpha)

        m_rgb = mesh_rgb_gpu[vi].float().div_(255.0)
        m_a = mesh_alpha_gpu[vi].float().unsqueeze(-1)
        m_d = mesh_depth_gpu[vi].float().unsqueeze(-1)
        acc_m = mesh_accmask_gpu[vi].float()

        use_dist = step > dist_from
        use_norm = step > norm_from
        train_tex = tex_from <= step <= tex_to

        ta = model.get_tex_alpha()
        tc = model.get_tex_color()
        ta_in = ta if train_tex else ta.detach()
        tc_in = tc if train_tex else tc.detach()

        res = composite_mesh_and_billboards(
            model.params["means"],
            model.get_quats(),
            model.get_scales(),
            model.get_base_rgb(),
            ta_in,
            tc_in,
            train_vms[vi : vi + 1],
            train_Ks[vi : vi + 1],
            m_rgb,
            m_a,
            m_d,
            None,
            bg,
            quad_bound=1.0,
            clamp_rgb=True,
            distloss=use_dist,
            compute_normals=use_norm,
            compute_impact=True,
        )
        bb_out = res["bb_out"]
        mcmc.record_impact(mcmc_state, bb_out["impact"])

        pred_rgb = res["rgb"]
        pred_alpha = res["alpha"]

        y0, y1, x0, x1 = train_bboxes[vi]
        out_px = max(ds.height * ds.width - (y1 - y0) * (x1 - x0), 1)
        out_a_sum = (res["bb_alpha"].sum() - res["bb_alpha"][y0:y1, x0:x1].sum()).clamp_min(0.0)
        outside_loss = 0.30 * (out_a_sum / float(out_px))

        pred_c = pred_rgb[y0:y1, x0:x1].permute(2, 0, 1)
        gt_c = gt_rgb[y0:y1, x0:x1].permute(2, 0, 1)
        pa_c = pred_alpha[y0:y1, x0:x1].permute(2, 0, 1)
        ga_c = gt_alpha[y0:y1, x0:x1].permute(2, 0, 1)
        am_c = acc_m[y0:y1, x0:x1]

        if bila_grid is not None and step >= int(0.25 * S):
            pred_adj = bila_grid.apply(pred_c, vi)
            pred_c = pred_adj * ga_c + pred_c * (1.0 - ga_c)

        loss_pix = robust_pixel_loss(pred_c, gt_c, ga_c, kind=robust_loss, warmup_done=(step > spotless_warm))
        loss_ssim = 1.0 - ssim(pred_c.unsqueeze(0), gt_c.unsqueeze(0))
        loss_alpha = (pa_c - ga_c).abs().mean()
        # Extra photometric focus specifically inside the projected accent zone (hair/fur/cloak)
        am_sum = am_c.sum().clamp_min(1.0)
        loss_acc = ((pred_c - gt_c).abs().mean(dim=0) * am_c).sum() / am_sum

        loss = 0.8 * loss_pix + 0.2 * loss_ssim + 0.18 * loss_alpha + accent_loss_boost * loss_acc + outside_loss

        if bila_grid is not None:
            loss = loss + 5e-2 * bila_grid.regularization()
        if use_dist:
            loss = loss + 0.01 * bb_out["distort"].mean()
        if use_norm and bb_out["normals_world"] is not None and bb_out["surf_normals"] is not None:
            loss = loss + 0.04 * normal_consistency_loss(
                bb_out["normals_world"], bb_out["surf_normals"], bb_out["alphas"]
            )
        if train_tex:
            loss = loss + texture_sparsity_losses(ta, tc, bb_out["impact"], opacity_reg=0.005, lambda_alpha=1e-4, lambda_tex=1e-4)

        loss.backward()

        visibility = (bb_out["radii"][0] > 0).any(dim=-1).contiguous()
        for k, opt in opts.items():
            if not train_tex and k in ("tex_alpha", "tex_color"):
                opt.zero_grad(set_to_none=True)
                continue
            opt.step(visibility=visibility)
            opt.zero_grad(set_to_none=True)
        if bila_opt is not None:
            if step >= int(0.25 * S):
                bila_opt.step()
            bila_opt.zero_grad(set_to_none=True)
        mean_sched.step()

        mcmc.step_post_backward(model.params, opts, mcmc_state, step, mean_sched.get_last_lr()[0])
        enforce_card_scale_bounds(model.params["scales"].data, min_scale=0.004, max_scale=0.11, max_aniso=5.5)
        if step % 20 == 0 or step == S:
            accent_clamp.apply_(model.params["means"].data)

        if step % 1000 == 0 or step == 1:
            print(
                f"hybrid step {step:5d}/{S} | loss={loss.item():.4f} acc_l1={loss_acc.item():.4f} "
                f"N_acc={model.num_billboards} {time.time() - t0:.1f}s",
                flush=True,
            )

    accent_clamp.apply_(model.params["means"].data)
    enforce_card_scale_bounds(model.params["scales"].data, min_scale=0.004, max_scale=0.11, max_aniso=5.5)
    elapsed = round(time.time() - t0, 1)

    accent_npz = out_dir / "accent_model_exact.npz"
    model.save_model_exact(accent_npz)
    score = {
        "mode": "selective_hybrid",
        "body_tris": int(len(body_ren.body_F)),
        "body_tex_size": int(body_ren.tex_size),
        "accent_billboards": int(model.num_billboards),
        "accent_tex_size": int(tex_size),
        "accent_effective_texels": int(model.num_billboards * tex_size * tex_size),
        "steps": S,
        "seconds": elapsed,
        "partition": body_ren.meta.get("partition"),
    }
    (out_dir / "score.json").write_text(json.dumps(score, indent=2) + "\n")
    print(f"HYBRID TRAIN DONE ({elapsed}s) -> {out_dir} | {json.dumps(score)}", flush=True)
    return score


# ── Evaluation Matching Track B (`eval_bbsplat.py`) Schema ───────────────────

def generate_hybrid_relight_proof(
    renderer: SelectiveHybridRenderer,
    out_dir: Path,
    *,
    label: str = "selective-hybrid",
    size: int = 448,
    make_mp4: bool = True,
) -> Dict[str, Any]:
    import painted_views as PV

    out_dir.mkdir(parents=True, exist_ok=True)
    pts = renderer.all_pts_np.astype(np.float64)
    lo, hi = np.percentile(pts, 1, axis=0), np.percentile(pts, 99, axis=0)
    H = max(float(hi[1] - lo[1]), 0.2)
    body = np.array([(lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, (lo[2] + hi[2]) / 2.0], dtype=np.float32)

    vm_hero, K_hero = PV.camera(25.0, 5.0, 2.35 * H, 27.0, body.tolist(), size=size)
    alb, alpha, depth, nrm_w = renderer.render(
        vm_hero, K_hero, size, size, bg=(122 / 255.0,) * 3, with_depth=True, with_normals=True
    )

    R_h, t_h = vm_hero[:3, :3].astype(np.float32), vm_hero[:3, 3].astype(np.float32)
    cam_pos = (-R_h.T @ t_h).astype(np.float32)
    V_dir = cam_pos - body
    V_dir /= max(float(np.linalg.norm(V_dir)), 1e-6)
    nrm_vis = np.where((nrm_w * V_dir[None, None, :]).sum(axis=-1, keepdims=True) < 0.0, -nrm_w, nrm_w)
    nrm_img = np.clip(nrm_vis * 0.5 + 0.5, 0.0, 1.0) * alpha[..., None] + np.array([0.14, 0.14, 0.17])[None, None, :] * (1.0 - alpha[..., None])

    tiles: List[Tuple[str, Image.Image]] = [
        ("Unlit Albedo (25°)", Image.fromarray(np.clip(alb * 255.0, 0, 255).round().astype(np.uint8), "RGB")),
        ("Hybrid Normals (Mesh + Cards)", Image.fromarray(np.clip(nrm_img * 255.0, 0, 255).round().astype(np.uint8), "RGB")),
    ]
    torch_r, torch_y = 0.85 * H, float(body[1] + 0.22 * H)
    for az in (0, 60, 120, 180, 240, 300):
        rad = math.radians(az)
        lpos = np.array([body[0] + torch_r * math.sin(rad), torch_y, body[2] + torch_r * math.cos(rad)], dtype=np.float32)
        lit = _deferred_torch_shade_image(alb, alpha, depth, nrm_w, K_hero, vm_hero, lpos)
        tiles.append((f"Torch {az}°", Image.fromarray(np.clip(lit * 255.0, 0, 255).round().astype(np.uint8), "RGB")))

    cols, rows = 4, 2
    tw, th, pad, hdr = 360, 384, 8, 28
    canvas = Image.new("RGB", (cols * tw + (cols + 1) * pad, rows * (th + hdr) + (rows + 1) * pad + 34), (18, 19, 23))
    draw = ImageDraw.Draw(canvas)
    draw.text(
        (pad, 9),
        f"Dynamic Torch Relighting (Selective Hybrid) — {label} | {len(renderer.body.body_F)} body tris + {len(renderer.means)} accent cards",
        fill=(238, 238, 242),
    )
    for i, (lbl, im) in enumerate(tiles):
        r_i, c_i = divmod(i, cols)
        x0 = pad + c_i * (tw + pad)
        y0 = 34 + pad + r_i * (th + hdr + pad)
        draw.rectangle([x0, y0, x0 + tw, y0 + hdr], fill=(32, 34, 42))
        draw.text((x0 + 6, y0 + 7), lbl, fill=(228, 228, 234))
        canvas.paste(im.resize((tw, th), Image.Resampling.LANCZOS), (x0, y0 + hdr))

    sheet_path = out_dir / "relight_sheet.png"
    canvas.save(sheet_path)

    mp4_path = None
    if make_mp4:
        frames: List[Image.Image] = []
        n_frames = 48
        for fi in range(n_frames):
            az_t = (360.0 * fi) / n_frames
            rad = math.radians(az_t)
            cam_az = 25.0 + 18.0 * math.sin(rad)
            vm_f, K_f = PV.camera(cam_az, 5.0, 2.35 * H, 27.0, body.tolist(), size=size)
            alb_f, a_f, d_f, nw_f = renderer.render(
                vm_f, K_f, size, size, bg=(122 / 255.0,) * 3, with_depth=True, with_normals=True
            )
            lpos = np.array([body[0] + torch_r * math.sin(rad), torch_y, body[2] + torch_r * math.cos(rad)], dtype=np.float32)
            lit_f = _deferred_torch_shade_image(alb_f, a_f, d_f, nw_f, K_f, vm_f, lpos)
            im = Image.fromarray(np.clip(lit_f * 255.0, 0, 255).round().astype(np.uint8), "RGB")
            d = ImageDraw.Draw(im)
            d.rectangle([0, 0, size, 26], fill=(16, 17, 21))
            d.text((8, 6), f"{label} | Selective Hybrid | Torch {az_t:5.1f} deg", fill=(235, 235, 240))
            frames.append(im)
        cand = out_dir / "torch_orbit.mp4"
        if _encode_mp4(frames, cand, fps=24):
            mp4_path = cand

    stats = {
        "label": label,
        "body_tris": int(len(renderer.body.body_F)),
        "accent_cards": int(len(renderer.means)),
        "normal_source": "hybrid_mesh_vertex_plus_planar_card",
        "relight_sheet": str(sheet_path),
        "torch_orbit_mp4": str(mp4_path) if mp4_path else None,
    }
    (out_dir / "relight_stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    return stats


def evaluate_selective_hybrid(
    subj_id: str,
    body_dir: Path,
    accent_model_exact_npz: Path,
    out_dir: Path,
    *,
    heldout_dir: Optional[Path] = None,
    portraits_dir: Optional[Path] = None,
    transform_path: Optional[Path] = None,
    label: str = "selective-hybrid",
    render_size: int = 768,
    turnaround_size: int = 512,
    make_relight: bool = True,
    make_motion: bool = True,
    make_mp4: bool = True,
) -> Dict[str, Any]:
    """Run full benchmark suite on a Selective Hybrid character matching Track B & Baseline schema."""
    _ensure_suite_paths()
    import eval_splat as ES
    import metrics as M
    import visual_critic as VC

    out_dir = Path(out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    body_npz = Path(body_dir) / "body_mesh.npz"
    body_alb = Path(body_dir) / "body_albedo.png"
    renderer = SelectiveHybridRenderer(body_npz, body_alb, accent_model_exact_npz)

    acc_health = billboard_structural_health(accent_model_exact_npz)
    health = {
        **acc_health,
        "primitive_type": "selective_hybrid_mesh_plus_bbsplat",
        "body_tris": int(len(renderer.body.body_F)),
        "body_verts": int(len(renderer.body.body_V)),
        "body_tex_size": int(renderer.body.tex_size),
        "accent_cards": acc_health["primitive_count"],
        "partition": renderer.body.meta.get("partition"),
    }
    perceptual = M.PerceptualModels()

    held_rows, held_tiles, geom_rows = [], [], []
    scale_u = 1.0
    if transform_path and Path(transform_path).exists():
        scale_u = float(json.loads(Path(transform_path).read_text())["scale"])

    if heldout_dir and (heldout_dir / "views.json").exists():
        meta = json.loads((heldout_dir / "views.json").read_text())
        cams = np.load(heldout_dir / "cameras.npz")
        for idx, v in enumerate(meta["views"]):
            ip = heldout_dir / "images" / f"{idx:03d}.png"
            dp = heldout_dir / "depth" / f"{idx:03d}.npy"
            np_p = heldout_dir / "normals" / f"{idx:03d}.npy"
            gt_im = Image.open(ip).convert("RGBA")
            ow, oh = gt_im.size
            tsz = min(render_size, ow)
            if ow != tsz or oh != tsz:
                gt_im = gt_im.resize((tsz, tsz), Image.Resampling.LANCZOS)
            gt_arr = np.asarray(gt_im, dtype=np.float32) / 255.0
            gt_rgb, gt_a = gt_arr[..., :3], gt_arr[..., 3]
            K = cams["Ks"][idx].astype(np.float64).copy()
            K[0, :] *= tsz / ow
            K[1, :] *= tsz / oh
            bg = tuple(float(c) / 255.0 for c in v.get("background", [122, 122, 122]))

            want_geom = dp.exists()
            pr_rgb, pr_a, pr_d, pr_n = renderer.render(
                cams["viewmats"][idx], K, tsz, tsz, bg=bg, with_depth=want_geom, with_normals=want_geom
            )
            row = {"name": v["name"], "role": v["role"], "size": tsz}
            row.update(M.score_image_pair(pr_rgb, pr_a, gt_rgb, gt_a, bg=bg, perceptual=perceptual))
            dx, dy = ES._slide_best(pr_rgb, pr_a, gt_rgb, gt_a, bg, max_shift=6)
            slid = M.score_image_pair(
                pr_rgb, pr_a, np.roll(gt_rgb, (dy, dx), axis=(0, 1)), np.roll(gt_a, (dy, dx), axis=(0, 1)),
                bg=bg, perceptual=None,
            )
            row["slid"] = {"dx": dx, "dy": dy, "subject_psnr": slid["subject_psnr"], "subject_ssim": slid["subject_ssim"]}
            held_rows.append(row)

            if want_geom and pr_d is not None:
                gt_d = np.load(dp).astype(np.float32)
                gt_n = np.load(np_p).astype(np.float32) if np_p.exists() else None
                if gt_d.shape != (tsz, tsz):
                    gt_d = np.asarray(Image.fromarray(gt_d).resize((tsz, tsz), Image.Resampling.NEAREST))
                    if gt_n is not None:
                        gt_n = np.stack(
                            [np.asarray(Image.fromarray(gt_n[..., c]).resize((tsz, tsz), Image.Resampling.NEAREST)) for c in range(3)],
                            -1,
                        )
                pr_n_depth = ES.normals_from_depth(pr_d, pr_a, K, cams["viewmats"][idx], smooth=1.5)
                grow = M.score_geometry_pair(pr_d, pr_n_depth, pr_a, gt_d, gt_n, gt_a, scale_units_per_m=scale_u)
                if pr_n is not None and gt_n is not None:
                    dots = (pr_n * gt_n).sum(axis=-1, keepdims=True)
                    pr_n_al = np.where(dots < 0.0, -pr_n, pr_n)
                    grow_h = M.score_geometry_pair(pr_d, pr_n_al, pr_a, gt_d, gt_n, gt_a, scale_units_per_m=scale_u)
                    grow["hybrid_normal_err_med_deg"] = grow_h.get("normal_err_med_deg")
                grow["name"] = v["name"]
                geom_rows.append(grow)

            if len(held_tiles) < 4:
                bg_a = np.asarray(bg, np.float32)[None, None, :]
                gt_c = np.clip(gt_rgb * gt_a[..., None] + bg_a * (1.0 - gt_a[..., None]), 0, 1)
                pair = np.concatenate([gt_c, pr_rgb], axis=1)
                held_tiles.append((f"GT | Hybrid: {v['name']}", Image.fromarray((pair * 255).round().astype(np.uint8), "RGB")))

    heldout_sheet = None
    if held_tiles:
        heldout_sheet = VC.build_critic_sheet(
            held_tiles,
            out_dir / "heldout_sheet.png",
            title=f"{subj_id} ({label}) — Held-Out GT vs Selective Hybrid",
            cols=2,
            tile_size=(512, 256),
        )

    def _mean(rows, key):
        vals = [r[key] for r in rows if key in r and r[key] is not None]
        return round(float(np.mean(vals)), 4) if vals else None

    held_summary = {
        "views_scored": len(held_rows),
        "subject_psnr": _mean(held_rows, "subject_psnr"),
        "subject_ssim": _mean(held_rows, "subject_ssim"),
        "lpips": _mean(held_rows, "lpips"),
        "dinov2_cos": _mean(held_rows, "dinov2_cos"),
        "face_psnr": _mean(held_rows, "face_psnr"),
        "face_ssim": _mean(held_rows, "face_ssim"),
        "face_lpips": _mean(held_rows, "face_lpips"),
        "face_dinov2_cos": _mean(held_rows, "face_dinov2_cos"),
        "face_edge_ratio": _mean(held_rows, "face_edge_ratio"),
        "face_alpha_hole_rate": _mean(held_rows, "face_alpha_hole_rate"),
        "edge_energy_ratio": _mean(held_rows, "edge_energy_ratio"),
        "silhouette_iou": _mean(held_rows, "silhouette_iou"),
        "alpha_hole_rate": _mean(held_rows, "alpha_hole_rate"),
        "halo_spill_rate": _mean(held_rows, "halo_spill_rate"),
    }
    if any("slid" in r for r in held_rows):
        held_summary["slid_subject_psnr"] = round(
            float(np.mean([r["slid"]["subject_psnr"] for r in held_rows if "slid" in r])), 3
        )

    geom_summary = None
    if geom_rows:
        geom_summary = {
            "depth_mae_mm": _mean(geom_rows, "depth_mae_mm"),
            "depth_p90_mm": _mean(geom_rows, "depth_p90_mm"),
            "normal_err_med_deg": _mean(geom_rows, "normal_err_med_deg"),
            "normal_err_p90_deg": _mean(geom_rows, "normal_err_p90_deg"),
            "hybrid_normal_err_med_deg": _mean(geom_rows, "hybrid_normal_err_med_deg"),
            "per_view": geom_rows,
        }

    # 8-panel critic turnaround + close-up sheet (identical cameras to eval_splat & eval_bbsplat!)
    critic_tiles: List[Tuple[str, Any]] = []
    front_ref = (portraits_dir / "front.png") if portraits_dir else None
    if front_ref and front_ref.exists():
        critic_tiles.append(("Canonical Ref (Front)", front_ref))
    for tlabel, vm, K in ES.turnaround_cameras(renderer.all_pts_np, size=turnaround_size):
        rgb, _, _, _ = renderer.render(vm, K, turnaround_size, turnaround_size)
        critic_tiles.append((tlabel, Image.fromarray((rgb * 255).round().astype(np.uint8), "RGB")))

    critic_sheet = VC.build_critic_sheet(
        critic_tiles,
        out_dir / "critic_sheet.png",
        title=f"{subj_id} ({label}) | Mesh({health['body_tris']}t) + {health['accent_cards']} BBSplat cards",
        cols=4,
        tile_size=(384, 384),
    )

    relight_stats = None
    if make_relight:
        relight_stats = generate_hybrid_relight_proof(
            renderer, out_dir / "relight", label=f"{subj_id} {label}", size=448, make_mp4=make_mp4
        )

    motion_stats = None
    if make_motion:
        def _h_render_pair(vm, K, w, h, bg):
            rgb, a, _, _ = renderer.render(vm, K, w, h, bg=bg, with_depth=False, with_normals=False)
            return rgb, a

        motion_stats = run_motion_and_shimmer_bench(
            _h_render_pair, renderer.all_pts_np, out_dir / "motion",
            label=f"{subj_id} {label}", size=512, make_mp4=make_mp4,
        )

    report = {
        "subject_id": subj_id,
        "label": label,
        "artifact": str(accent_model_exact_npz),
        "body_dir": str(body_dir),
        "backend": "selective-hybrid-mesh+bbsplat",
        "structural_health": health,
        "heldout": held_summary,
        "heldout_per_view": held_rows,
        "geometry": geom_summary,
        "relight": relight_stats,
        "motion_shimmer": motion_stats,
        "artifacts": {
            "critic_sheet": str(critic_sheet),
            "heldout_sheet": str(heldout_sheet) if heldout_sheet else None,
        },
    }
    (out_dir / "benchmark_score.json").write_text(json.dumps(report, indent=2) + "\n")
    print(f"HYBRID EVAL DONE {subj_id} ({label}): heldout={json.dumps(held_summary)}", flush=True)
    if geom_summary:
        print(f"  GEOM: depth_mae={geom_summary['depth_mae_mm']}mm norm={geom_summary['normal_err_med_deg']}deg hybrid_norm={geom_summary.get('hybrid_normal_err_med_deg')}deg", flush=True)
    if motion_stats:
        print(f"  MOTION: orbit_pop={motion_stats['orbit_sort_pop_accel_mean']} (spikes={motion_stats['orbit_pop_spike_pct']}%) zoom_shimmer={motion_stats['zoom_shimmer_accel_mean']} far_cv={motion_stats['far_hf_oscillation_cv']}", flush=True)
    return report


def main() -> None:
    ap = argparse.ArgumentParser(description="Train and/or evaluate Selective Hybrid (PBR Mesh + Targeted BBSplat Accents).")
    sub = ap.add_subparsers(dest="cmd", required=True)

    tr = sub.add_parser("train")
    tr.add_argument("--body", type=Path, required=True, help="Dir containing body_mesh.npz + body_albedo.png")
    tr.add_argument("--data", type=Path, required=True, help="Training views.json + cameras.npz dir")
    tr.add_argument("--out", type=Path, required=True)
    tr.add_argument("--cap-max", type=int, default=2048)
    tr.add_argument("--tex-size", type=int, default=16)
    tr.add_argument("--steps", type=int, default=5000)
    tr.add_argument("--max-image-size", type=int, default=768)
    tr.add_argument("--accent-reach", type=float, default=0.050)
    tr.add_argument("--seed", type=int, default=0)

    ev = sub.add_parser("eval")
    ev.add_argument("--subject", required=True)
    ev.add_argument("--body", type=Path, required=True)
    ev.add_argument("--model", type=Path, required=True, help="accent_model_exact.npz")
    ev.add_argument("--out", type=Path, required=True)
    ev.add_argument("--heldout", type=Path, default=None)
    ev.add_argument("--portraits", type=Path, default=None)
    ev.add_argument("--transform", type=Path, default=None)
    ev.add_argument("--label", default="selective-hybrid")
    ev.add_argument("--size", type=int, default=768)
    ev.add_argument("--no-relight", dest="make_relight", action="store_false", default=True)
    ev.add_argument("--no-motion", dest="make_motion", action="store_false", default=True)
    ev.add_argument("--no-mp4", dest="make_mp4", action="store_false", default=True)

    args = ap.parse_args()
    if args.cmd == "train":
        train_selective_hybrid(
            args.body, args.data, args.out,
            cap_max=args.cap_max, tex_size=args.tex_size, steps=args.steps,
            max_image_size=args.max_image_size, accent_reach=args.accent_reach, seed=args.seed,
        )
    else:
        evaluate_selective_hybrid(
            args.subject, args.body, args.model, args.out,
            heldout_dir=args.heldout, portraits_dir=args.portraits, transform_path=args.transform,
            label=args.label, render_size=args.size,
            make_relight=args.make_relight, make_motion=args.make_motion, make_mp4=args.make_mp4,
        )


if __name__ == "__main__":
    main()
