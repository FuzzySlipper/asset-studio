#!/usr/bin/env python3
"""Direct multi-view textured 2D billboard trainer on unmodified gsplat 1.5.3 (#11891).

Trains BBSplat textured planar billboards (4k-8k cards, 16x16 or 24x24 RGBA tiles) DIRECTLY
on exact-camera `painted_views.py` / multi-view datasets (no 400k 3DGS teacher!) with:
  - Foreground bbox-cropped photometric loss + O(1) outside-box floater alpha penalty
  - Per-view 4x4 bilateral/affine exposure-WB grid (view 0 anchored to identity, discarded at export)
  - Robust pixel loss (`spotless` IRLS / `huber` / `charbonnier` / `l1`)
  - Native close-up `face`/`head` view weighting + face-prioritized initial seeding
  - Outward-oriented initial card tangent frames + bounded aspect ratio (`--max-aniso`)
  - GPU-resident uint8 training images for high GPU utilization on Colab T4/L4
"""
from __future__ import annotations

import argparse
import json
import math
import random
import time
from pathlib import Path
from typing import Dict, List, Optional

import numpy as np
import torch
import torch.nn.functional as F

from .datasets import SplatDataset, ViewItem, load_dataset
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
from .shell_clamp import ShellClamp


SLATE_BG = (0.14, 0.15, 0.17)


def sample_background(random_bg: bool, default_bg: tuple[float, float, float], device: torch.device) -> torch.Tensor:
    if not random_bg:
        return torch.tensor(default_bg, dtype=torch.float32, device=device)
    r = random.random()
    if r < 1.0 / 3.0:
        return torch.tensor(SLATE_BG, dtype=torch.float32, device=device)
    if r < 2.0 / 3.0:
        return torch.ones(3, dtype=torch.float32, device=device)
    return torch.rand(3, dtype=torch.float32, device=device)


def subsample_init_points(
    pts: np.ndarray,
    cols: np.ndarray,
    max_n: int,
    face_share: float = 0.25,
    head_frac: float = 0.17,
    seed: int = 0,
) -> tuple[np.ndarray, np.ndarray]:
    """Subsample initial scaffold points to <= max_n while guaranteeing head/face card share."""
    n = len(pts)
    if n <= max_n:
        return pts, cols
    rng = np.random.default_rng(seed)
    y_lo, y_hi = float(np.percentile(pts[:, 1], 1)), float(np.percentile(pts[:, 1], 99))
    head_cut = y_hi - head_frac * max(y_hi - y_lo, 0.1)
    head_idx = np.flatnonzero(pts[:, 1] >= head_cut)
    body_idx = np.flatnonzero(pts[:, 1] < head_cut)
    n_head = min(len(head_idx), int(round(max_n * face_share)))
    n_body = min(len(body_idx), max_n - n_head)
    if n_head + n_body < max_n:
        extra = max_n - (n_head + n_body)
        if len(head_idx) - n_head >= extra:
            n_head += extra
        else:
            n_body = min(len(body_idx), n_body + extra)
    sel = np.concatenate(
        [
            rng.choice(head_idx, size=n_head, replace=False) if n_head > 0 else np.empty(0, dtype=np.int64),
            rng.choice(body_idx, size=n_body, replace=False) if n_body > 0 else np.empty(0, dtype=np.int64),
        ]
    )
    return pts[sel], cols[sel]


@torch.no_grad()
def evaluate_views(
    model: BillboardModel,
    views: List[ViewItem],
    width: int,
    height: int,
    bg_rgb: tuple[float, float, float],
    quad_bound: float,
    clamp_rgb: bool,
    device: torch.device,
) -> Dict[str, float]:
    if not views:
        return {}
    bg = torch.tensor(bg_rgb, dtype=torch.float32, device=device)[None]
    psnrs: List[float] = []
    l1s: List[float] = []

    means = model.params["means"]
    quats = model.get_quats()
    scales = model.get_scales()
    base_rgb = model.get_base_rgb()
    tex_alpha = model.get_tex_alpha()
    tex_color = model.get_tex_color()

    for v in views:
        vm = torch.from_numpy(v.viewmat).to(device)[None]
        K = torch.from_numpy(v.K).to(device)[None]
        out = render_billboards(
            means, quats, scales, base_rgb, tex_alpha, tex_color,
            vm, K, width, height,
            backgrounds=bg,
            quad_bound=quad_bound,
            clamp_rgb=clamp_rgb,
            distloss=False,
            compute_normals=False,
            compute_impact=False,
        )
        pred = out["colors"][0].clamp(0.0, 1.0)
        rgba = torch.from_numpy(v.rgba).to(device, dtype=torch.float32) / 255.0
        gt = rgba[:, :, :3] * rgba[:, :, 3:4] + bg[0][None, None, :] * (1.0 - rgba[:, :, 3:4])
        mse = float(((pred - gt) ** 2).mean().item())
        psnrs.append(-10.0 * math.log10(max(mse, 1e-10)))
        l1s.append(float((pred - gt).abs().mean().item()))

    res: Dict[str, float] = {
        "num_views": len(views),
        "all_psnr_db": round(float(np.mean(psnrs)), 3),
        "all_l1": round(float(np.mean(l1s)), 5),
    }
    if len(psnrs) == 12:
        res["body_psnr_db"] = round(float(np.mean(psnrs[:6])), 3)
        res["face_psnr_db"] = round(float(np.mean(psnrs[6:])), 3)
        res["face_l1"] = round(float(np.mean(l1s[6:])), 5)
    return res


def parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Direct multi-view textured 2D billboard trainer on gsplat 1.5.3.")
    ap.add_argument("--data", type=Path, required=True, help="Dataset dir (views.json+cameras.npz or NeRF)")
    ap.add_argument("--out", type=Path, required=True, help="Output directory for model_exact.npz and score.json")
    ap.add_argument("--init-points", type=Path, default=None, help="Optional override for points3d.ply or init_points.npz")
    ap.add_argument("--steps", type=int, default=8000)
    ap.add_argument("--cap-max", type=int, default=6144)
    ap.add_argument("--tex-size", type=int, default=16)
    ap.add_argument("--max-image-size", type=int, default=768)
    ap.add_argument("--seed", type=int, default=0)

    # Dataset weighting & background
    ap.add_argument("--face-view-mult", type=float, default=3.0, help="Close-up multiplier for NeRF format")
    ap.add_argument("--face-view-weight", type=float, default=2.5, help="Close-up face/head multiplier for bound/pv-data")
    ap.add_argument("--base-view-count", type=int, default=96)
    ap.add_argument("--anchor-weight", type=float, default=3.0)
    ap.add_argument("--random-bg", action="store_true", default=True)
    ap.add_argument("--no-random-bg", dest="random_bg", action="store_false")

    # Direct multi-view robustness (Track A parity)
    ap.add_argument("--bbox-crop", action="store_true", default=True, help="Crop photometric loss to padded foreground bbox")
    ap.add_argument("--no-bbox-crop", dest="bbox_crop", action="store_false")
    ap.add_argument("--bilagrid", action="store_true", default=True, help="Per-view 4x4 affine exposure grid (view 0 locked)")
    ap.add_argument("--no-bilagrid", dest="bilagrid", action="store_false")
    ap.add_argument("--bilagrid-lr", type=float, default=2e-3)
    ap.add_argument("--bilagrid-reg", type=float, default=5e-2)
    ap.add_argument("--robust-loss", choices=("l1", "charbonnier", "huber", "spotless"), default="spotless")
    ap.add_argument("--face-init-share", type=float, default=0.25)

    # Kernel flags
    ap.add_argument("--quad-bound", type=float, default=1.0, help="UV sample guard (1.0=exact quad, 1.15=zero-pad skirt)")
    ap.add_argument("--clamp-rgb", action="store_true", default=True, help="Clamp base_rgb + tex_color to [0, 1]")
    ap.add_argument("--no-clamp-rgb", dest="clamp_rgb", action="store_false")

    # Schedule (<0 means proportional to --steps)
    ap.add_argument("--texture-from", type=int, default=-1)
    ap.add_argument("--texture-to", type=int, default=-1)
    ap.add_argument("--densify-from", type=int, default=-1)
    ap.add_argument("--densify-until", type=int, default=-1)
    ap.add_argument("--densify-every", type=int, default=100)
    ap.add_argument("--position-lr-init", type=float, default=1.6e-4)
    ap.add_argument("--position-lr-final", type=float, default=1.6e-6)
    ap.add_argument("--scales-lr", type=float, default=5e-3)
    ap.add_argument("--quats-lr", type=float, default=1.5e-3)
    ap.add_argument("--f-dc-lr", type=float, default=2.5e-3)
    ap.add_argument("--tex-alpha-lr", type=float, default=3e-3)
    ap.add_argument("--tex-color-lr", type=float, default=4e-3)
    ap.add_argument("--noise-lr", type=float, default=5e4)

    # Regularizers & bounds
    ap.add_argument("--lambda-dssim", type=float, default=0.2)
    ap.add_argument("--lambda-alpha-l1", type=float, default=0.15)
    ap.add_argument("--dist-from", type=int, default=-1)
    ap.add_argument("--lambda-dist", type=float, default=0.01)
    ap.add_argument("--normal-from", type=int, default=-1)
    ap.add_argument("--lambda-normal", type=float, default=0.05)
    ap.add_argument("--opacity-reg", type=float, default=0.006)
    ap.add_argument("--lambda-tex", type=float, default=1e-4)
    ap.add_argument("--lambda-alpha", type=float, default=1e-4)
    ap.add_argument("--scale-reg", type=float, default=0.0)
    ap.add_argument("--min-scale", type=float, default=0.004)
    ap.add_argument("--max-scale", type=float, default=0.14)
    ap.add_argument("--max-aniso", type=float, default=6.0)

    # Shell clamp (optional)
    ap.add_argument("--core-sdf", type=Path, default=None)
    ap.add_argument("--core-margin", type=float, default=0.004)
    ap.add_argument("--clamp-corners", action="store_true")
    ap.add_argument("--corner-margin", type=float, default=0.001)
    ap.add_argument("--outer-shell", type=Path, default=None)
    ap.add_argument("--shell-reach", type=float, default=0.025)

    ap.add_argument("--log-every", type=int, default=1000)
    ap.add_argument("--eval-every", type=int, default=0)
    return ap.parse_args()


def main() -> None:
    args = parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    random.seed(args.seed)
    device = torch.device("cuda")

    ds: SplatDataset = load_dataset(
        args.data,
        init_points_path=args.init_points,
        face_view_mult=args.face_view_mult,
        base_view_count=args.base_view_count,
        anchor_weight=args.anchor_weight,
        face_view_weight=args.face_view_weight,
        max_image_size=args.max_image_size,
    )
    n_closeups = sum(1 for v in ds.train_views if v.is_closeup)
    print(
        f"Loaded {ds.format} dataset from {args.data}: "
        f"{len(ds.train_views)} train ({n_closeups} closeups), {len(ds.test_views)} test, "
        f"{ds.width}x{ds.height}, init_pts={len(ds.init_points)}, cap={args.cap_max}, T={args.tex_size}",
        flush=True,
    )

    # Resolve step-proportional schedule defaults
    S = int(args.steps)
    texture_from = args.texture_from if args.texture_from >= 0 else max(250, int(0.05 * S))
    texture_to = args.texture_to if args.texture_to >= 0 else int(0.95 * S)
    densify_from = args.densify_from if args.densify_from >= 0 else max(250, int(0.05 * S))
    densify_until = args.densify_until if args.densify_until >= 0 else int(0.75 * S)
    dist_from = args.dist_from if args.dist_from >= 0 else int(0.25 * S)
    normal_from = args.normal_from if args.normal_from >= 0 else int(0.45 * S)
    spotless_warmup = max(400, int(0.15 * S))

    # Subsample initial points to start at ~65% of cap so MCMC can allocate density organically
    init_cap = min(args.cap_max, max(2048, int(round(args.cap_max * 0.70))))
    pts, cols = subsample_init_points(
        ds.init_points, ds.init_colors, max_n=init_cap, face_share=args.face_init_share, seed=args.seed
    )

    scene_extent = float(np.linalg.norm(pts.max(axis=0) - pts.min(axis=0)) * 0.5)
    scene_scale = max(scene_extent, 1e-3)

    model = BillboardModel(
        points=pts,
        colors=cols,
        tex_size=args.tex_size,
        init_outward=True,
        device=device,
    )
    enforce_card_scale_bounds(
        model.params["scales"].data, min_scale=args.min_scale, max_scale=args.max_scale, max_aniso=args.max_aniso
    )
    opts = build_optimizers(
        model,
        scene_scale=scene_scale,
        position_lr_init=args.position_lr_init,
        scales_lr=args.scales_lr,
        quats_lr=args.quats_lr,
        f_dc_lr=args.f_dc_lr,
        tex_alpha_lr=args.tex_alpha_lr,
        tex_color_lr=args.tex_color_lr,
    )
    lr_gamma = (args.position_lr_final / max(args.position_lr_init, 1e-12)) ** (1.0 / max(S, 1))
    mean_sched = torch.optim.lr_scheduler.ExponentialLR(opts["means"], gamma=lr_gamma)

    bila_grid: Optional[PerViewBilateralGrid] = None
    bila_opt: Optional[torch.optim.Adam] = None
    if args.bilagrid and len(ds.train_views) > 1:
        bila_grid = PerViewBilateralGrid(len(ds.train_views), grid_size=4, anchor_view=0).to(device)
        bila_opt = torch.optim.Adam(bila_grid.parameters(), lr=args.bilagrid_lr)

    mcmc = BillboardMCMCStrategy(
        cap_max=args.cap_max,
        noise_lr=args.noise_lr,
        refine_start_iter=densify_from,
        refine_stop_iter=densify_until,
        refine_every=args.densify_every,
        min_scale=args.min_scale,
    )
    mcmc_state = mcmc.initialize_state(model.num_billboards, device=device)

    clamper: Optional[ShellClamp] = None
    if args.core_sdf is not None or args.outer_shell is not None:
        clamper = ShellClamp(
            core_sdf_npz=args.core_sdf,
            core_margin=args.core_margin,
            clamp_corners=args.clamp_corners,
            corner_margin=args.corner_margin,
            max_scale=args.max_scale,
            outer_shell_npz=args.outer_shell,
            outer_reach=args.shell_reach,
            device=device,
        )
        clamper.apply_(model.params, passes=2)

    train_weights = [v.weight for v in ds.train_views]
    train_indices = list(range(len(ds.train_views)))

    # Keep uint8 RGBA images, cameras, and optional ignore masks GPU-resident (eliminates PCIe stall!)
    train_rgba_gpu = torch.from_numpy(np.stack([v.rgba for v in ds.train_views])).to(device)
    train_vms = torch.from_numpy(np.stack([v.viewmat for v in ds.train_views])).to(device)
    train_Ks = torch.from_numpy(np.stack([v.K for v in ds.train_views])).to(device)
    train_bboxes = [v.bbox for v in ds.train_views]
    train_ignore_gpu: Dict[int, torch.Tensor] = {}
    for idx, v in enumerate(ds.train_views):
        if v.ignore_mask is not None:
            train_ignore_gpu[idx] = torch.from_numpy(~v.ignore_mask).to(device, dtype=torch.float32)[:, :, None]

    print(
        f"bbsplat direct config: steps={S} cap={args.cap_max} T={args.tex_size} "
        f"bbox_crop={args.bbox_crop} bilagrid={bila_grid is not None} robust={args.robust_loss} "
        f"quad_bound={args.quad_bound} clamp_rgb={args.clamp_rgb} "
        f"sched=(tex:{texture_from}-{texture_to}, densify:{densify_from}-{densify_until}, dist:{dist_from}, norm:{normal_from})",
        flush=True,
    )

    t0 = time.time()
    for step in range(1, S + 1):
        vi = random.choices(train_indices, weights=train_weights, k=1)[0]
        view = ds.train_views[vi]
        bg = sample_background(args.random_bg, ds.default_bg, device)

        rgba = train_rgba_gpu[vi].float().div_(255.0)
        gt_alpha = rgba[:, :, 3:4]  # [H, W, 1]
        gt_rgb = rgba[:, :, :3] * gt_alpha + bg[None, None, :] * (1.0 - gt_alpha)

        use_dist = (args.lambda_dist > 0.0) and (step > dist_from)
        use_norm = (args.lambda_normal > 0.0) and (step > normal_from)
        train_tex = (texture_from <= step <= texture_to)

        tex_alpha = model.get_tex_alpha()
        tex_color = model.get_tex_color()
        tex_alpha_in = tex_alpha if train_tex else tex_alpha.detach()
        tex_color_in = tex_color if train_tex else tex_color.detach()

        out = render_billboards(
            model.params["means"],
            model.get_quats(),
            model.get_scales(),
            model.get_base_rgb(),
            tex_alpha_in,
            tex_color_in,
            train_vms[vi : vi + 1],
            train_Ks[vi : vi + 1],
            ds.width,
            ds.height,
            backgrounds=bg[None],
            quad_bound=args.quad_bound,
            clamp_rgb=args.clamp_rgb,
            distloss=use_dist,
            compute_normals=use_norm,
            compute_impact=True,
        )
        mcmc.record_impact(mcmc_state, out["impact"])

        pred_rgb = out["colors"][0]    # [H, W, 3]
        pred_alpha = out["alphas"][0]  # [H, W, 1]

        if vi in train_ignore_gpu:
            keep = train_ignore_gpu[vi]
            pred_rgb = pred_rgb * keep + gt_rgb * (1.0 - keep)
            pred_alpha = pred_alpha * keep + gt_alpha * (1.0 - keep)

        # Foreground bbox crop + O(1) outside-box floater alpha penalty
        outside_loss = pred_alpha.new_zeros(())
        if args.bbox_crop:
            y0, y1, x0, x1 = train_bboxes[vi]
            out_px = max(ds.height * ds.width - (y1 - y0) * (x1 - x0), 1)
            out_alpha_sum = (pred_alpha.sum() - pred_alpha[y0:y1, x0:x1].sum()).clamp_min(0.0)
            outside_loss = 0.25 * (out_alpha_sum / float(out_px))
            pred_c = pred_rgb[y0:y1, x0:x1].permute(2, 0, 1)  # [3, hc, wc]
            gt_c = gt_rgb[y0:y1, x0:x1].permute(2, 0, 1)
            pa_c = pred_alpha[y0:y1, x0:x1].permute(2, 0, 1)  # [1, hc, wc]
            ga_c = gt_alpha[y0:y1, x0:x1].permute(2, 0, 1)
        else:
            pred_c = pred_rgb.permute(2, 0, 1)
            gt_c = gt_rgb.permute(2, 0, 1)
            pa_c = pred_alpha.permute(2, 0, 1)
            ga_c = gt_alpha.permute(2, 0, 1)

        if bila_grid is not None and step >= int(0.25 * S):
            pred_adj = bila_grid.apply(pred_c, vi)
            pred_c = pred_adj * ga_c + pred_c * (1.0 - ga_c)

        if view.loss_scale < 1.0:
            k_pool = max(1, round(1.0 / view.loss_scale))
            pred_nchw = F.avg_pool2d(pred_c.unsqueeze(0), k_pool)
            gt_nchw = F.avg_pool2d(gt_c.unsqueeze(0), k_pool)
            pa_nchw = F.avg_pool2d(pa_c.unsqueeze(0), k_pool)
            ga_nchw = F.avg_pool2d(ga_c.unsqueeze(0), k_pool)
            pred_c = pred_nchw[0]
            gt_c = gt_nchw[0]
            pa_c = pa_nchw[0]
            ga_c = ga_nchw[0]
        else:
            pred_nchw = pred_c.unsqueeze(0)
            gt_nchw = gt_c.unsqueeze(0)

        loss_pix = robust_pixel_loss(
            pred_c, gt_c, ga_c, kind=args.robust_loss, warmup_done=(step > spotless_warmup)
        )
        loss_ssim = 1.0 - ssim(pred_nchw, gt_nchw)
        loss_alpha = (pa_c - ga_c).abs().mean()
        loss = (1.0 - args.lambda_dssim) * loss_pix + args.lambda_dssim * loss_ssim + outside_loss

        if args.lambda_alpha_l1 > 0.0:
            loss = loss + args.lambda_alpha_l1 * loss_alpha

        if bila_grid is not None:
            loss = loss + args.bilagrid_reg * bila_grid.regularization()

        if use_dist:
            loss = loss + args.lambda_dist * out["distort"].mean()

        if use_norm and out["normals_world"] is not None and out["surf_normals"] is not None:
            loss = loss + args.lambda_normal * normal_consistency_loss(
                out["normals_world"], out["surf_normals"], out["alphas"]
            )

        if train_tex:
            loss = loss + texture_sparsity_losses(
                tex_alpha,
                tex_color,
                out["impact"],
                opacity_reg=args.opacity_reg,
                lambda_alpha=args.lambda_alpha,
                lambda_tex=args.lambda_tex,
            )

        if args.scale_reg > 0.0:
            loss = loss + args.scale_reg * model.get_scales()[:, :2].mean()

        loss.backward()

        visibility = (out["radii"][0] > 0).any(dim=-1).contiguous()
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
        enforce_card_scale_bounds(
            model.params["scales"].data, min_scale=args.min_scale, max_scale=args.max_scale, max_aniso=args.max_aniso
        )
        if clamper is not None:
            clamper.apply_(model.params, passes=1)

        if step % args.log_every == 0 or step == 1:
            dt = time.time() - t0
            print(
                f"step {step:5d}/{S} | loss={loss.item():.4f} pix={loss_pix.item():.4f} "
                f"N={model.num_billboards} lr={mean_sched.get_last_lr()[0]:.2e} {dt:.1f}s",
                flush=True,
            )

        if args.eval_every > 0 and step % args.eval_every == 0 and step < S and ds.test_views:
            ev = evaluate_views(
                model, ds.test_views, ds.width, ds.height,
                bg_rgb=(1.0, 1.0, 1.0) if ds.format == "nerf" else ds.default_bg,
                quad_bound=args.quad_bound,
                clamp_rgb=args.clamp_rgb,
                device=device,
            )
            print(f"  [eval step {step}] {json.dumps(ev)}", flush=True)

    if clamper is not None:
        clamper.apply_(model.params, passes=4)
    enforce_card_scale_bounds(
        model.params["scales"].data, min_scale=args.min_scale, max_scale=args.max_scale, max_aniso=args.max_aniso
    )

    elapsed = round(time.time() - t0, 1)
    model.save_model_exact(args.out / "model_exact.npz")

    eval_bg = (1.0, 1.0, 1.0) if ds.format == "nerf" else ds.default_bg
    ev_final = evaluate_views(
        model, ds.test_views, ds.width, ds.height,
        bg_rgb=eval_bg,
        quad_bound=args.quad_bound,
        clamp_rgb=args.clamp_rgb,
        device=device,
    )

    scales_lin = model.get_scales()[:, :2].detach().cpu().numpy()
    ta_np = model.get_tex_alpha().detach().cpu().numpy()
    score = {
        "billboards": model.num_billboards,
        "tex_size": args.tex_size,
        "effective_texels": int(model.num_billboards * args.tex_size * args.tex_size),
        "steps": S,
        "seconds": elapsed,
        "quad_bound": args.quad_bound,
        "clamp_rgb": args.clamp_rgb,
        "random_bg": args.random_bg,
        "bbox_crop": args.bbox_crop,
        "bilagrid": bila_grid is not None,
        "robust_loss": args.robust_loss,
        "face_view_weight": args.face_view_weight,
        "median_scale_m": round(float(np.median(scales_lin)), 4),
        "p99_scale_m": round(float(np.percentile(scales_lin, 99)), 4),
        "max_scale_m": round(float(scales_lin.max()), 4),
        "mean_tex_alpha": round(float(ta_np.mean()), 4),
        "eval_native": ev_final,
    }
    if clamper is not None:
        score["shell_clamp"] = clamper.stats(model.params)

    (args.out / "score.json").write_text(json.dumps(score, indent=2) + "\n")
    print(f"DONE ({elapsed}s) -> {args.out}\nSCORE {json.dumps(score)}", flush=True)


if __name__ == "__main__":
    main()
