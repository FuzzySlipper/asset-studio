"""Photometric, robust outlier, bilateral-grid, geometric, and texture regularizers for bbsplat."""
from __future__ import annotations

import torch
import torch.nn as nn
import torch.nn.functional as F
from torch import Tensor


def ssim(pred_nchw: Tensor, target_nchw: Tensor, window_size: int = 11) -> Tensor:
    """Differentiable SSIM (11x11 Gaussian window, sigma=1.5)."""
    channels = pred_nchw.shape[1]
    coords = torch.arange(window_size, dtype=pred_nchw.dtype, device=pred_nchw.device) - window_size // 2
    g = torch.exp(-(coords * coords) / (2.0 * 1.5 * 1.5))
    g = g / g.sum()
    kernel = (g[:, None] * g[None, :]).expand(channels, 1, window_size, window_size).contiguous()

    def blur(x: Tensor) -> Tensor:
        return F.conv2d(x, kernel, padding=window_size // 2, groups=channels)

    mx = blur(pred_nchw)
    my = blur(target_nchw)
    sx = blur(pred_nchw * pred_nchw) - mx * mx
    sy = blur(target_nchw * target_nchw) - my * my
    sxy = blur(pred_nchw * target_nchw) - mx * my

    c1 = 0.01 * 0.01
    c2 = 0.03 * 0.03
    num = (2.0 * mx * my + c1) * (2.0 * sxy + c2)
    den = (mx * mx + my * my + c1) * (sx + sy + c2)
    return (num / den.clamp_min(1e-8)).mean()


class PerViewBilateralGrid(nn.Module):
    """Zero-mean, bounded per-view spatially-varying 3x4 affine exposure/WB grid (discarded at export).

    View 0 (canonical front anchor) is locked to exact identity AND the remaining views are strictly
    zero-mean centered (`rest - rest.mean(0)`), so relative cross-view exposure/WB drift is absorbed
    without EVER allowing global brightness or contrast to drift away from the true image distribution.
    """

    def __init__(self, n_views: int, grid_size: int = 4, anchor_view: int = 0, max_delta: float = 0.08) -> None:
        super().__init__()
        self.n_views = int(n_views)
        self.grid_size = int(grid_size)
        self.anchor_view = int(anchor_view)
        self.max_delta = float(max_delta)
        self.delta = nn.Parameter(torch.zeros(self.n_views, 12, self.grid_size, self.grid_size))

    def _effective_delta(self) -> Tensor:
        raw = self.max_delta * torch.tanh(self.delta)
        if self.n_views <= 1:
            return torch.zeros_like(raw)
        mask = torch.ones(self.n_views, dtype=torch.bool, device=raw.device)
        mask[self.anchor_view] = False
        rest = raw[mask]
        rest_centered = rest - rest.mean(dim=0, keepdim=True)
        out = torch.zeros_like(raw)
        out[mask] = rest_centered
        return out

    def apply(self, rgb_chw: Tensor, view_idx: int) -> Tensor:
        if view_idx == self.anchor_view or self.n_views <= 1:
            return rgb_chw
        _, H, W = rgb_chw.shape
        eff = self._effective_delta()
        d = F.interpolate(
            eff[view_idx : view_idx + 1], size=(H, W), mode="bilinear", align_corners=True
        )[0].view(3, 4, H, W)
        eye = torch.eye(3, 4, device=rgb_chw.device, dtype=rgb_chw.dtype)[:, :, None, None]
        mat = eye + d
        r, g, b = rgb_chw[0], rgb_chw[1], rgb_chw[2]
        out = torch.stack(
            [
                mat[0, 0] * r + mat[0, 1] * g + mat[0, 2] * b + mat[0, 3],
                mat[1, 0] * r + mat[1, 1] * g + mat[1, 2] * b + mat[1, 3],
                mat[2, 0] * r + mat[2, 1] * g + mat[2, 2] * b + mat[2, 3],
            ],
            dim=0,
        )
        return out.clamp(0.0, 1.0)

    def regularization(self) -> Tensor:
        eff = self._effective_delta()
        l2 = (eff ** 2).mean() + 0.1 * (self.delta ** 2).mean()
        if self.grid_size > 1:
            tv = (eff[:, :, 1:, :] - eff[:, :, :-1, :]).pow(2).mean() + (
                eff[:, :, :, 1:] - eff[:, :, :, :-1]
            ).pow(2).mean()
            return l2 + 0.5 * tv
        return l2


def robust_pixel_loss(
    pred_chw: Tensor,
    tgt_chw: Tensor,
    fg_mask_1hw: Tensor,
    kind: str = "spotless",
    charb_eps: float = 1e-3,
    huber_delta: float = 0.08,
    warmup_done: bool = True,
) -> Tensor:
    """Outlier-resistant photometric loss over [3, H, W] tensors (l1 | charbonnier | huber | spotless)."""
    diff = pred_chw - tgt_chw
    if kind == "l1":
        return diff.abs().mean()
    if kind == "charbonnier":
        return torch.sqrt(diff * diff + charb_eps * charb_eps).mean()
    if kind == "huber":
        return F.smooth_l1_loss(pred_chw, tgt_chw, beta=huber_delta)
    if kind == "spotless":
        per_px_err = torch.sqrt((diff * diff).mean(dim=0) + charb_eps * charb_eps)  # [H, W]
        if not warmup_done:
            return per_px_err.mean()
        with torch.no_grad():
            fg = (fg_mask_1hw[0] > 0.2).float()
            fg_sum = fg.sum()
            scale_est = torch.where(
                fg_sum >= 64.0,
                (per_px_err * fg).sum() / fg_sum.clamp_min(1.0),
                per_px_err.mean(),
            ).clamp(min=0.015, max=0.12)
            tau = 2.0 * scale_est
            w = (1.0 / (1.0 + (per_px_err / tau) ** 2)).clamp(min=0.15, max=1.0)
        return (w * per_px_err).mean()
    raise ValueError(f"Unknown robust loss kind: {kind}")


def normal_consistency_loss(
    render_normals_world: Tensor,  # [C, H, W, 3]
    surf_normals_world: Tensor,    # [C, H, W, 3]
    render_alphas: Tensor,         # [C, H, W, 1]
) -> Tensor:
    """2DGS normal consistency loss between rendered plane normals and depth-derived surface normals."""
    n_pred = F.normalize(render_normals_world, dim=-1, eps=1e-6)
    n_surf = surf_normals_world.detach()
    if n_surf.ndim == 3:
        n_surf = n_surf.unsqueeze(0)
    valid = (n_surf.norm(dim=-1, keepdim=True) > 0.5).to(render_normals_world.dtype)
    weight = render_alphas.detach() * valid
    dot = (n_pred * n_surf).sum(dim=-1, keepdim=True).clamp(-1.0, 1.0)
    err = (1.0 - dot) * weight
    return err.mean()


def texture_sparsity_losses(
    tex_alpha: Tensor,  # [N, T, T] post-sigmoid
    tex_color: Tensor,  # [N, 3, T, T] post-sigmoid
    impact: Tensor,     # [N] accumulated vis per billboard
    opacity_reg: float = 0.01,
    lambda_alpha: float = 1e-4,
    lambda_tex: float = 1e-4,
) -> Tensor:
    """Visibility-gated, impact-weighted texture sparsity + opacity regularization.

    Strictly restricted to billboards visible in the current view (`impact > 1e-4`)
    so off-screen body billboards are never decayed during tight face close-ups.
    """
    loss = tex_alpha.new_zeros(())
    if impact.numel() != tex_alpha.shape[0]:
        return loss
    imp = impact.detach()
    active = imp > 1e-4
    if not active.any():
        return loss

    ta_act = tex_alpha[active]
    tc_act = tex_color[active]
    imp_act = imp[active]
    w = (imp_act / imp_act.mean().clamp_min(1e-6)).clamp(max=10.0)

    if opacity_reg > 0.0:
        loss = loss + opacity_reg * ta_act.mean()
    if lambda_alpha > 0.0:
        loss = loss + lambda_alpha * (ta_act.mean(dim=(1, 2)) * w).mean()
    if lambda_tex > 0.0:
        loss = loss + lambda_tex * (tc_act.mean(dim=(1, 2, 3)) * w).mean()
    return loss
