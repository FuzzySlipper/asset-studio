"""BillboardModel: textured 2D planar primitives with SH0 base color and T x T RGBA tiles."""
from __future__ import annotations

import math
from pathlib import Path
from typing import Dict, Optional

import numpy as np
from scipy.spatial import cKDTree
import torch
import torch.nn as nn
import torch.nn.functional as F

from gsplat.optimizers import SelectiveAdam

SH_C0 = 0.28209479177387814


def rgb_to_sh(rgb: torch.Tensor) -> torch.Tensor:
    return (rgb - 0.5) / SH_C0


def sh_to_rgb(f_dc: torch.Tensor) -> torch.Tensor:
    return torch.clamp_min(SH_C0 * f_dc + 0.5, 0.0)


def make_gaussian_alpha_init(tex_size: int = 16, peak: float = 0.5, sigma: float = 0.35) -> torch.Tensor:
    """Centered isotropic Gaussian alpha tile in [0, 1] (shape [T, T])."""
    coords = torch.linspace(-1.0, 1.0, tex_size, dtype=torch.float32)
    yy, xx = torch.meshgrid(coords, coords, indexing="ij")
    r2 = xx * xx + yy * yy
    g = peak * torch.exp(-0.5 * r2 / (sigma * sigma))
    return g.clamp(1e-3, 1.0 - 1e-3)


def init_scales_from_knn(points: np.ndarray, k: int = 3, scale_mult: float = 3.0) -> np.ndarray:
    """Estimate initial billboard half-width from mean k-NN distance.

    Because UV [-1, 1] maps directly to +/- 1*scale (whereas 3DGS extends to 3*sigma),
    scale_mult=3.0 places initial cards in the ~30-70 mm range matching BBSplat.
    """
    n = len(points)
    if n <= 1:
        return np.full((n,), 0.05, dtype=np.float32)
    kk = min(k + 1, n)
    dists, _ = cKDTree(points.astype(np.float64)).query(points.astype(np.float64), k=kk)
    mean_d = np.mean(dists[:, 1:], axis=1)
    return np.clip(mean_d * scale_mult, 0.008, 0.14).astype(np.float32)


def init_outward_quats(points: np.ndarray) -> np.ndarray:
    """Orient each initial billboard normal (+Z local axis) radially outward from the body centerline.

    Avoids all cards starting edge-on at 90°/270° side cameras during direct multi-view training.
    Returns [N, 4] unit quaternions in (w, x, y, z) convention.
    """
    pts = np.asarray(points, dtype=np.float64)
    n = len(pts)
    if n == 0:
        return np.zeros((0, 4), dtype=np.float32)
    cx = float(np.median(pts[:, 0]))
    cz = float(np.median(pts[:, 2]))
    ctr = np.median(pts, axis=0)
    radial = np.stack([pts[:, 0] - cx, np.zeros(n), pts[:, 2] - cz], axis=1)
    r_norm = np.linalg.norm(radial, axis=1, keepdims=True)
    fallback = pts - ctr[None, :]
    nz = np.where(r_norm > 0.03, radial, fallback)
    nz_norm = np.linalg.norm(nz, axis=1, keepdims=True)
    nz = np.where(nz_norm > 1e-6, nz / np.maximum(nz_norm, 1e-12), np.array([[0.0, 0.0, 1.0]]))

    # Tangent frame: u = normalize(up x nz), v = nz x u
    up = np.broadcast_to(np.array([[0.0, 1.0, 0.0]], dtype=np.float64), (n, 3)).copy()
    near_pole = np.abs(nz[:, 1]) > 0.95
    up[near_pole] = np.array([1.0, 0.0, 0.0], dtype=np.float64)
    u = np.cross(up, nz)
    u /= np.maximum(np.linalg.norm(u, axis=1, keepdims=True), 1e-12)
    v = np.cross(nz, u)
    v /= np.maximum(np.linalg.norm(v, axis=1, keepdims=True), 1e-12)

    # Rotation matrices R = [u, v, nz] -> unit quaternions (w, x, y, z) via Shepperd's method
    R = np.stack([u, v, nz], axis=2)  # [N, 3, 3]
    q = np.empty((n, 4), dtype=np.float64)
    tr = R[:, 0, 0] + R[:, 1, 1] + R[:, 2, 2]
    m0 = tr > 0.0
    m1 = (~m0) & (R[:, 0, 0] >= R[:, 1, 1]) & (R[:, 0, 0] >= R[:, 2, 2])
    m2 = (~m0) & (~m1) & (R[:, 1, 1] >= R[:, 2, 2])
    m3 = (~m0) & (~m1) & (~m2)

    if np.any(m0):
        s = np.sqrt(np.maximum(tr[m0] + 1.0, 1e-12)) * 2.0
        q[m0, 0] = 0.25 * s
        q[m0, 1] = (R[m0, 2, 1] - R[m0, 1, 2]) / s
        q[m0, 2] = (R[m0, 0, 2] - R[m0, 2, 0]) / s
        q[m0, 3] = (R[m0, 1, 0] - R[m0, 0, 1]) / s
    if np.any(m1):
        s = np.sqrt(np.maximum(1.0 + R[m1, 0, 0] - R[m1, 1, 1] - R[m1, 2, 2], 1e-12)) * 2.0
        q[m1, 0] = (R[m1, 2, 1] - R[m1, 1, 2]) / s
        q[m1, 1] = 0.25 * s
        q[m1, 2] = (R[m1, 0, 1] + R[m1, 1, 0]) / s
        q[m1, 3] = (R[m1, 0, 2] + R[m1, 2, 0]) / s
    if np.any(m2):
        s = np.sqrt(np.maximum(1.0 + R[m2, 1, 1] - R[m2, 0, 0] - R[m2, 2, 2], 1e-12)) * 2.0
        q[m2, 0] = (R[m2, 0, 2] - R[m2, 2, 0]) / s
        q[m2, 1] = (R[m2, 0, 1] + R[m2, 1, 0]) / s
        q[m2, 2] = 0.25 * s
        q[m2, 3] = (R[m2, 1, 2] + R[m2, 2, 1]) / s
    if np.any(m3):
        s = np.sqrt(np.maximum(1.0 + R[m3, 2, 2] - R[m3, 0, 0] - R[m3, 1, 1], 1e-12)) * 2.0
        q[m3, 0] = (R[m3, 1, 0] - R[m3, 0, 1]) / s
        q[m3, 1] = (R[m3, 0, 2] + R[m3, 2, 0]) / s
        q[m3, 2] = (R[m3, 1, 2] + R[m3, 2, 1]) / s
        q[m3, 3] = 0.25 * s

    q /= np.maximum(np.linalg.norm(q, axis=1, keepdims=True), 1e-12)
    return q.astype(np.float32)


def enforce_card_scale_bounds(
    log_scales: torch.Tensor,
    min_scale: float = 0.004,
    max_scale: Optional[float] = 0.14,
    max_aniso: float = 6.0,
) -> None:
    """In-place clamp billboard tangent log-scales and cap aspect ratio (prevents sliver cards)."""
    with torch.no_grad():
        lo = math.log(max(min_scale, 1e-5))
        hi = math.log(max_scale) if (max_scale is not None and max_scale > 0) else 2.0
        log_scales[:, :2].clamp_(min=lo, max=hi)
        if max_aniso is not None and max_aniso > 1.0:
            max_log_ratio = math.log(float(max_aniso))
            s0 = log_scales[:, 0]
            s1 = log_scales[:, 1]
            s_min = torch.minimum(s0, s1)
            cap = s_min + max_log_ratio
            log_scales[:, 0] = torch.minimum(s0, cap)
            log_scales[:, 1] = torch.minimum(s1, cap)


class BillboardModel(nn.Module):
    """Differentiable set of N textured 2D billboards backed by a ParameterDict.

    Using a ParameterDict matches gsplat's strategy conventions so MCMC relocation
    and growth can mutate parameters and Adam optimizer states cleanly in-place.
    """

    def __init__(
        self,
        points: np.ndarray,           # [N, 3] float32
        colors: np.ndarray,           # [N, 3] float32 in [0, 1]
        tex_size: int = 16,
        init_scale: Optional[np.ndarray] = None,
        init_quats: Optional[np.ndarray] = None,
        init_outward: bool = True,
        init_alpha_peak: float = 0.5,
        init_alpha_sigma: float = 0.35,
        init_color_offset: float = 0.1,
        device: str | torch.device = "cuda",
    ) -> None:
        super().__init__()
        self.tex_size = int(tex_size)
        dev = torch.device(device)

        pts = torch.as_tensor(np.ascontiguousarray(points, dtype=np.float32), dtype=torch.float32, device=dev)
        rgb = torch.as_tensor(np.ascontiguousarray(colors, dtype=np.float32), dtype=torch.float32, device=dev).clamp(0.0, 1.0)
        n = pts.shape[0]

        if init_scale is None:
            sc_1d = init_scales_from_knn(points, k=3, scale_mult=3.0)
            sc = np.stack([sc_1d, sc_1d, np.full(n, 1e-4, dtype=np.float32)], axis=1)
        else:
            sc_arr = np.asarray(init_scale, dtype=np.float32)
            if sc_arr.ndim == 1:
                sc = np.stack([sc_arr, sc_arr, np.full(n, 1e-4, dtype=np.float32)], axis=1)
            elif sc_arr.shape[1] == 2:
                sc = np.concatenate([sc_arr, np.full((n, 1), 1e-4, dtype=np.float32)], axis=1)
            else:
                sc = sc_arr.copy()
                sc[:, 2] = 1e-4
        log_scales = torch.log(torch.as_tensor(sc, dtype=torch.float32, device=dev).clamp_min(1e-5)).contiguous()

        if init_quats is None:
            if init_outward and n > 0:
                q_np = init_outward_quats(points)
                quats = F.normalize(torch.as_tensor(q_np, dtype=torch.float32, device=dev), dim=-1).contiguous()
            else:
                quats = torch.zeros((n, 4), dtype=torch.float32, device=dev)
                quats[:, 0] = 1.0
        else:
            quats = F.normalize(
                torch.as_tensor(np.ascontiguousarray(init_quats, dtype=np.float32), dtype=torch.float32, device=dev),
                dim=-1,
            ).contiguous()

        # Initialize f_dc so that base_rgb + init_color_offset == rgb:
        f_dc = rgb_to_sh((rgb - init_color_offset).clamp(0.0, 1.0)).contiguous()

        alpha_tile = make_gaussian_alpha_init(tex_size, peak=init_alpha_peak, sigma=init_alpha_sigma).to(dev)
        alpha_logits = torch.logit(alpha_tile).unsqueeze(0).repeat(n, 1, 1).contiguous()

        c_off = float(min(max(init_color_offset, 1e-3), 1.0 - 1e-3))
        color_logits = torch.full(
            (n, 3, tex_size, tex_size),
            math.log(c_off / (1.0 - c_off)),
            dtype=torch.float32,
            device=dev,
        ).contiguous()

        self.params = nn.ParameterDict(
            {
                "means": nn.Parameter(pts.contiguous()),
                "scales": nn.Parameter(log_scales.contiguous()),
                "quats": nn.Parameter(quats.contiguous()),
                "f_dc": nn.Parameter(f_dc.contiguous()),
                "tex_alpha": nn.Parameter(alpha_logits.contiguous()),
                "tex_color": nn.Parameter(color_logits.contiguous()),
            }
        )

    @property
    def num_billboards(self) -> int:
        return int(self.params["means"].shape[0])

    def get_scales(self) -> torch.Tensor:
        sc = torch.exp(self.params["scales"].clamp(min=-12.0, max=2.0))
        return torch.cat([sc[:, :2], torch.full_like(sc[:, 2:], 1e-4)], dim=1)

    def get_quats(self) -> torch.Tensor:
        return F.normalize(self.params["quats"], dim=-1)

    def get_base_rgb(self) -> torch.Tensor:
        return sh_to_rgb(self.params["f_dc"])

    def get_tex_alpha(self) -> torch.Tensor:
        return torch.sigmoid(self.params["tex_alpha"])

    def get_tex_color(self) -> torch.Tensor:
        return torch.sigmoid(self.params["tex_color"])

    @torch.no_grad()
    def get_outward_normals(self) -> np.ndarray:
        """Return [N, 3] unit planar billboard normals (local +Z) oriented outward from body spine."""
        q = self.get_quats().detach().cpu().numpy().astype(np.float64)
        w, x, y, z = q[:, 0], q[:, 1], q[:, 2], q[:, 3]
        n = np.stack([2.0 * (x * z + w * y), 2.0 * (y * z - w * x), 1.0 - 2.0 * (x * x + y * y)], axis=1)
        n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
        pts = self.params["means"].detach().cpu().numpy().astype(np.float64)
        cx = float(np.median(pts[:, 0]))
        cz = float(np.median(pts[:, 2]))
        radial = np.stack([pts[:, 0] - cx, np.zeros(len(pts)), pts[:, 2] - cz], axis=1)
        r_norm = np.linalg.norm(radial, axis=1, keepdims=True)
        ctr = np.median(pts, axis=0)
        out_dir = np.where(r_norm > 0.03, radial, pts - ctr[None, :])
        out_dir /= np.maximum(np.linalg.norm(out_dir, axis=1, keepdims=True), 1e-12)
        sign = np.where((n * out_dir).sum(axis=1) >= 0.0, 1.0, -1.0)
        return (n * sign[:, None]).astype(np.float32)

    @torch.no_grad()
    def save_model_exact(self, path: str | Path) -> None:
        """Write lossless model_exact.npz (with analytic outward normals)."""
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        scales_lin = self.get_scales()[:, :2].cpu().numpy().astype(np.float32)
        np.savez_compressed(
            path,
            xyz=self.params["means"].detach().cpu().numpy().astype(np.float32),
            f_dc=self.params["f_dc"].detach().cpu().numpy().astype(np.float32),
            scales=scales_lin,
            quats=self.get_quats().detach().cpu().numpy().astype(np.float32),
            normals=self.get_outward_normals(),
            tex_alpha=self.get_tex_alpha().detach().cpu().numpy().astype(np.float32),
            tex_color=self.get_tex_color().detach().cpu().numpy().astype(np.float32),
        )

    @classmethod
    def from_model_exact(cls, path: str | Path, device: str | torch.device = "cuda") -> "BillboardModel":
        z = np.load(path)
        xyz = z["xyz"].astype(np.float32)
        f_dc = z["f_dc"].astype(np.float32).reshape(-1, 3)
        scales = z["scales"].astype(np.float32)
        quats = z["quats"].astype(np.float32)
        tex_alpha = z["tex_alpha"].astype(np.float32)
        tex_color = z["tex_color"].astype(np.float32)
        m = cls(
            points=xyz,
            colors=np.clip(SH_C0 * f_dc + 0.5, 0.0, 1.0),
            tex_size=tex_alpha.shape[-1],
            init_scale=scales,
            init_quats=quats,
            init_outward=False,
            device=device,
        )
        dev = torch.device(device)
        with torch.no_grad():
            m.params["f_dc"].copy_(torch.as_tensor(f_dc, device=dev))
            m.params["tex_alpha"].copy_(torch.logit(torch.as_tensor(tex_alpha, device=dev).clamp(1e-4, 1.0 - 1e-4)))
            m.params["tex_color"].copy_(torch.logit(torch.as_tensor(tex_color, device=dev).clamp(1e-4, 1.0 - 1e-4)))
        return m


def build_optimizers(
    model: BillboardModel,
    scene_scale: float = 1.0,
    position_lr_init: float = 1.6e-4,
    scales_lr: float = 5e-3,
    quats_lr: float = 1e-3,
    f_dc_lr: float = 2.5e-3,
    tex_alpha_lr: float = 3e-3,
    tex_color_lr: float = 4e-3,
) -> Dict[str, SelectiveAdam]:
    lrs = {
        "means": position_lr_init * scene_scale,
        "scales": scales_lr,
        "quats": quats_lr,
        "f_dc": f_dc_lr,
        "tex_alpha": tex_alpha_lr,
        "tex_color": tex_color_lr,
    }
    return {
        k: SelectiveAdam([{"params": [model.params[k]], "lr": lrs[k], "name": k}], eps=1e-15, betas=(0.9, 0.999))
        for k in model.params
    }
