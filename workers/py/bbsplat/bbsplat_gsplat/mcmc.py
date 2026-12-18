"""Cap-controlled 2D billboard MCMC densification & relocation.

Uses unmodified Apache-2.0 gsplat 1.5.3 `quat_scale_to_covar_preci`, adapted for
planar textured 2D billboards:
  - 2D area-preserving split (`scale / sqrt(ratio)`, floored at `min_scale`)
  - Exact alpha-preserving compositing split (`1 - (1 - a)^(1/ratio)`)
  - Tangent-plane child jitter so split quads tile immediately
  - Dead-card reclamation on invisible OR sub-pixel cards (`peak < min_peak` or `scale < min_scale`)
  - Impact-EMA-weighted parent sampling so face-weighted views allocate density to the face
  - Peak-opacity-gated position noise (never shakes healthy crisp textured cards)
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict

import torch
import torch.nn as nn
import torch.nn.functional as F
from torch import Tensor

from gsplat.cuda._wrapper import quat_scale_to_covar_preci


def _multinomial_sample(weights: Tensor, n: int, replacement: bool = True) -> Tensor:
    w = weights.clamp_min(1e-8)
    w = w / w.sum()
    return torch.multinomial(w, num_samples=n, replacement=replacement)


def _quat_to_tangents(quats: Tensor) -> tuple[Tensor, Tensor]:
    q = F.normalize(quats, dim=-1)
    w, x, y, z = q[:, 0], q[:, 1], q[:, 2], q[:, 3]
    u = torch.stack([1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y + w * z), 2.0 * (x * z - w * y)], dim=-1)
    v = torch.stack([2.0 * (x * y - w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z + w * x)], dim=-1)
    return u, v


def _update_params_and_optimizers(
    param_fn,
    opt_state_fn,
    params: nn.ParameterDict,
    optimizers: Dict[str, torch.optim.Optimizer],
    state: Dict[str, Tensor],
    state_fn,
) -> None:
    for name, param in list(params.items()):
        p_new = param_fn(name, param)
        opt = optimizers[name]
        st = opt.state.get(param, None)
        if st is not None:
            new_st = {}
            for sk, sv in st.items():
                if isinstance(sv, Tensor) and sv.ndim >= 1 and sv.shape[0] == param.shape[0]:
                    new_st[sk] = opt_state_fn(name, sv)
                else:
                    new_st[sk] = sv
            del opt.state[param]
            opt.state[p_new] = new_st
        opt.param_groups[0]["params"] = [p_new]
        params[name] = p_new
    for k, v in list(state.items()):
        if isinstance(v, Tensor) and v.ndim >= 1 and k != "binoms":
            state[k] = state_fn(k, v)


@dataclass
class BillboardMCMCStrategy:
    cap_max: int = 6144
    noise_lr: float = 5e4
    refine_start_iter: int = 500
    refine_stop_iter: int = 11000
    refine_every: int = 100
    min_mean_opacity: float = 0.005
    min_peak_opacity: float = 0.05
    min_scale: float = 0.004
    growth_factor: float = 1.05
    noise_after_stop: bool = False
    verbose: bool = False

    def initialize_state(self, n_init: int, device: torch.device | str = "cuda") -> Dict[str, Tensor]:
        return {
            "impact_ema": torch.ones((n_init,), dtype=torch.float32, device=device),
        }

    @torch.no_grad()
    def record_impact(self, state: Dict[str, Tensor], impact: Tensor) -> None:
        if impact.numel() == state["impact_ema"].numel():
            ema = state["impact_ema"]
            ema.mul_(0.98).add_(impact.detach(), alpha=0.02)

    @torch.no_grad()
    def _card_stats(self, params: nn.ParameterDict) -> tuple[Tensor, Tensor, Tensor]:
        ta = torch.sigmoid(params["tex_alpha"])  # [N, T, T]
        mean_op = ta.mean(dim=(1, 2))
        peak_op = ta.amax(dim=(1, 2))
        max_sc = torch.exp(params["scales"][:, :2].clamp(min=-12.0, max=2.0)).amax(dim=1)
        return mean_op, peak_op, max_sc

    @torch.no_grad()
    def _relocate(
        self,
        params: nn.ParameterDict,
        optimizers: Dict[str, torch.optim.Optimizer],
        state: Dict[str, Tensor],
    ) -> int:
        mean_op, peak_op, max_sc = self._card_stats(params)
        dead_mask = (peak_op < self.min_peak_opacity) | (mean_op < self.min_mean_opacity) | (max_sc < self.min_scale)
        dead_indices = dead_mask.nonzero(as_tuple=True)[0]
        alive_indices = (~dead_mask).nonzero(as_tuple=True)[0]
        n_dead = int(dead_indices.numel())
        if n_dead == 0 or alive_indices.numel() == 0:
            return 0

        imp = state["impact_ema"][alive_indices]
        imp_norm = imp / imp.mean().clamp_min(1e-6)
        probs = mean_op[alive_indices] * (0.25 + imp_norm)
        sampled_local = _multinomial_sample(probs, n_dead, replacement=True)
        sampled_idxs = alive_indices[sampled_local]

        ratios = (torch.bincount(sampled_idxs, minlength=len(mean_op))[sampled_idxs] + 1).float()
        scales_lin = torch.exp(params["scales"].clamp(min=-12.0, max=2.0))
        new_sc2 = (scales_lin[sampled_idxs, :2] / torch.sqrt(ratios)[:, None]).clamp(min=self.min_scale * 1.5)
        new_log_scales = torch.cat(
            [torch.log(new_sc2), torch.full((n_dead, 1), math.log(1e-4), device=scales_lin.device)], dim=1
        )

        # Tangent-plane jitter for relocated children so they cover distinct surface area
        u_dir, v_dir = _quat_to_tangents(params["quats"][sampled_idxs])
        du = (torch.rand((n_dead, 1), device=u_dir.device) * 2.0 - 1.0) * 0.30 * new_sc2[:, 0:1]
        dv = (torch.rand((n_dead, 1), device=u_dir.device) * 2.0 - 1.0) * 0.30 * new_sc2[:, 1:2]
        child_offset = du * u_dir + dv * v_dir

        def param_fn(name: str, p: Tensor) -> nn.Parameter:
            p_data = p.data.clone()
            if name == "scales":
                p_data[sampled_idxs] = new_log_scales
                p_data[dead_indices] = new_log_scales
            elif name == "tex_alpha":
                a_src = torch.sigmoid(p_data[sampled_idxs]).clamp(1e-4, 0.99)
                a_split = (1.0 - (1.0 - a_src).pow(1.0 / ratios[:, None, None])).clamp(1e-4, 1.0 - 1e-4)
                logits = torch.logit(a_split)
                p_data[sampled_idxs] = logits
                p_data[dead_indices] = logits
            elif name == "means":
                p_data[dead_indices] = p_data[sampled_idxs] + child_offset
            else:
                p_data[dead_indices] = p_data[sampled_idxs]
            return nn.Parameter(p_data, requires_grad=p.requires_grad)

        def opt_fn(_name: str, v: Tensor) -> Tensor:
            v_new = v.clone()
            v_new[sampled_idxs] = 0
            v_new[dead_indices] = 0
            return v_new

        def state_fn(_name: str, v: Tensor) -> Tensor:
            v_new = v.clone()
            v_new[dead_indices] = v_new[sampled_idxs] * 0.5
            v_new[sampled_idxs] = v_new[sampled_idxs] * 0.5
            return v_new

        _update_params_and_optimizers(param_fn, opt_fn, params, optimizers, state, state_fn)
        return n_dead

    @torch.no_grad()
    def _sample_add(
        self,
        params: nn.ParameterDict,
        optimizers: Dict[str, torch.optim.Optimizer],
        state: Dict[str, Tensor],
    ) -> int:
        n_cur = int(params["means"].shape[0])
        if n_cur >= self.cap_max:
            return 0
        n_target = min(self.cap_max, max(n_cur + 1, int(self.growth_factor * n_cur)))
        n_add = max(0, n_target - n_cur)
        if n_add == 0:
            return 0

        mean_op, peak_op, max_sc = self._card_stats(params)
        alive = (peak_op >= self.min_peak_opacity) & (max_sc >= self.min_scale)
        imp = state["impact_ema"]
        imp_norm = imp / imp.mean().clamp_min(1e-6)
        probs = mean_op * (0.25 + imp_norm)
        if alive.any():
            probs = probs * alive.float()
        sampled_idxs = _multinomial_sample(probs, n_add, replacement=True)

        ratios = (torch.bincount(sampled_idxs, minlength=n_cur)[sampled_idxs] + 1).float()
        scales_lin = torch.exp(params["scales"].clamp(min=-12.0, max=2.0))
        new_sc2 = (scales_lin[sampled_idxs, :2] / torch.sqrt(ratios)[:, None]).clamp(min=self.min_scale * 1.5)
        new_log_scales = torch.cat(
            [torch.log(new_sc2), torch.full((n_add, 1), math.log(1e-4), device=scales_lin.device)], dim=1
        )

        u_dir, v_dir = _quat_to_tangents(params["quats"][sampled_idxs])
        du = (torch.rand((n_add, 1), device=u_dir.device) * 2.0 - 1.0) * 0.30 * new_sc2[:, 0:1]
        dv = (torch.rand((n_add, 1), device=u_dir.device) * 2.0 - 1.0) * 0.30 * new_sc2[:, 1:2]
        child_offset = du * u_dir + dv * v_dir

        def param_fn(name: str, p: Tensor) -> nn.Parameter:
            p_data = p.data.clone()
            if name == "scales":
                p_data[sampled_idxs] = new_log_scales
                p_cat = torch.cat([p_data, new_log_scales], dim=0)
            elif name == "tex_alpha":
                a_src = torch.sigmoid(p_data[sampled_idxs]).clamp(1e-4, 0.99)
                a_split = (1.0 - (1.0 - a_src).pow(1.0 / ratios[:, None, None])).clamp(1e-4, 1.0 - 1e-4)
                logits = torch.logit(a_split)
                p_data[sampled_idxs] = logits
                p_cat = torch.cat([p_data, logits], dim=0)
            elif name == "means":
                p_cat = torch.cat([p_data, p_data[sampled_idxs] + child_offset], dim=0)
            else:
                p_cat = torch.cat([p_data, p_data[sampled_idxs]], dim=0)
            return nn.Parameter(p_cat, requires_grad=p.requires_grad)

        def opt_fn(_name: str, v: Tensor) -> Tensor:
            v_new = v.clone()
            v_new[sampled_idxs] = 0
            zeros = torch.zeros((n_add, *v.shape[1:]), dtype=v.dtype, device=v.device)
            return torch.cat([v_new, zeros], dim=0)

        def state_fn(_name: str, v: Tensor) -> Tensor:
            v_new = v.clone()
            v_new[sampled_idxs] = v_new[sampled_idxs] * 0.5
            return torch.cat([v_new, v_new[sampled_idxs]], dim=0)

        _update_params_and_optimizers(param_fn, opt_fn, params, optimizers, state, state_fn)
        return n_add

    @torch.no_grad()
    def _inject_noise(self, params: nn.ParameterDict, lr: float) -> None:
        if self.noise_lr <= 0.0 or lr <= 0.0:
            return
        _, peak_op, _ = self._card_stats(params)
        # Only explore truly faint/transparent cards (peak_op < 0.05); never shake crisp opaque cards!
        op_gate = torch.sigmoid(-100.0 * (peak_op - 0.05))
        if float(op_gate.max()) < 1e-4:
            return
        scales_lin = torch.exp(params["scales"].clamp(min=-12.0, max=2.0))
        scales_lin = torch.cat([scales_lin[:, :2], torch.full_like(scales_lin[:, 2:], 1e-4)], dim=1)
        quats = F.normalize(params["quats"], dim=-1)
        covars, _ = quat_scale_to_covar_preci(
            quats, scales_lin, compute_covar=True, compute_preci=False, triu=False
        )
        noise = torch.randn_like(params["means"]) * op_gate.unsqueeze(-1) * (lr * self.noise_lr)
        delta = torch.einsum("bij,bj->bi", covars, noise).clamp(-0.02, 0.02)
        params["means"].add_(delta)

    @torch.no_grad()
    def step_post_backward(
        self,
        params: nn.ParameterDict,
        optimizers: Dict[str, torch.optim.Optimizer],
        state: Dict[str, Tensor],
        step: int,
        means_lr: float,
    ) -> Dict[str, int]:
        stats = {"relocated": 0, "added": 0}
        if (
            self.refine_start_iter <= step <= self.refine_stop_iter
            and step > 0
            and step % self.refine_every == 0
        ):
            stats["relocated"] = self._relocate(params, optimizers, state)
            stats["added"] = self._sample_add(params, optimizers, state)
            if self.verbose:
                print(
                    f"[MCMC step {step}] relocated={stats['relocated']} added={stats['added']} total={params['means'].shape[0]}",
                    flush=True,
                )
        if step <= self.refine_stop_iter or self.noise_after_stop:
            self._inject_noise(params, means_lr)
        # Keep scales safely above sub-pixel floor during active training
        params["scales"].data[:, :2].clamp_(min=math.log(self.min_scale))
        return stats
