#!/usr/bin/env python3
"""Track B BBSplat Evaluator: non-circular held-out metrics, critic sheet, torch relighting,
and animated motion sort-popping + minification shimmer benchmark (#11891).

Compatible with `gsplat_suite/bench/` (`metrics.py`, `eval_splat.py`, `visual_critic.py`),
producing drop-in `benchmark_score.json`, `critic_sheet.png`, `heldout_sheet.png`,
`relight_sheet.png`, `torch_orbit.mp4`, `motion_shimmer.json`, and `orbit_zoom.mp4`.

Also supports running the exact same motion sort-popping & minification shimmer suite on any
3DGS/2DGS `.npz`/`.vsplat` artifact (`--splat-motion-only ARTIFACT`) for apples-to-apples
Track A vs Track B video stability comparisons.
"""
from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image, ImageDraw
import torch
import torch.nn.functional as F

from .export_atlas import choose_atlas_grid
from .model import BillboardModel
from .rasterize import render_billboards


def _ensure_suite_paths(suite_dir: Optional[Path] = None) -> None:
    if suite_dir is None:
        # Default sibling layout: workers/py/bbsplat/bbsplat_gsplat/eval_bbsplat.py -> workers/py/gsplat_suite
        cand = Path(__file__).resolve().parents[2] / "gsplat_suite"
        if cand.is_dir():
            suite_dir = cand
    if suite_dir is not None:
        for sub in ("bench", "gsplat", "painted", "scaffold"):
            p = str(suite_dir / sub)
            if p not in sys.path:
                sys.path.insert(0, p)


class BillboardRenderer:
    """GPU renderer wrapper for a trained BillboardModel (`model_exact.npz`)."""

    def __init__(
        self,
        model_exact_npz: str | Path,
        quad_bound: float = 1.0,
        clamp_rgb: bool = True,
        device: str = "cuda",
    ) -> None:
        self.device = torch.device(device)
        self.model = BillboardModel.from_model_exact(model_exact_npz, device=self.device)
        self.quad_bound = float(quad_bound)
        self.clamp_rgb = bool(clamp_rgb)
        self.backend = "bbsplat-cuda"

        with torch.no_grad():
            self.means = self.model.params["means"].detach()
            self.quats = self.model.get_quats().detach()
            self.scales = self.model.get_scales().detach()
            self.base_rgb = self.model.get_base_rgb().detach()
            self.tex_alpha = self.model.get_tex_alpha().detach()
            self.tex_color = self.model.get_tex_color().detach()
            self.means_np = self.means.cpu().numpy().astype(np.float32)
            self.outward_normals_np = self.model.get_outward_normals()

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
        vm = torch.from_numpy(np.asarray(viewmat, np.float32)).to(self.device)[None]
        km = torch.from_numpy(np.asarray(K, np.float32)).to(self.device)[None]
        bg_t = torch.tensor(bg, dtype=torch.float32, device=self.device)[None]
        out = render_billboards(
            self.means,
            self.quats,
            self.scales,
            self.base_rgb,
            self.tex_alpha,
            self.tex_color,
            vm,
            km,
            int(width),
            int(height),
            backgrounds=bg_t,
            quad_bound=self.quad_bound,
            clamp_rgb=self.clamp_rgb,
            distloss=False,
            compute_normals=with_normals,
            compute_impact=False,
        )
        rgb = out["colors"][0].clamp(0.0, 1.0).cpu().numpy().astype(np.float32)
        alpha = out["alphas"][0, ..., 0].clamp(0.0, 1.0).cpu().numpy().astype(np.float32)
        depth = out["depth"][0, ..., 0].cpu().numpy().astype(np.float32) if (with_depth or with_normals) else None
        nrm = None
        if with_normals and out["normals_world"] is not None:
            nw = out["normals_world"][0]
            nw = F.normalize(nw, dim=-1, eps=1e-6)
            nrm = nw.cpu().numpy().astype(np.float32)
        return rgb, alpha, depth, nrm


def billboard_structural_health(model_exact_npz: str | Path) -> Dict[str, Any]:
    """Structural health report matching `metrics.structural_health` fields for BBSplat cards."""
    z = np.load(model_exact_npz)
    xyz = z["xyz"].astype(np.float32)
    f_dc = z["f_dc"].astype(np.float32).reshape(-1, 3)
    scales = z["scales"].astype(np.float32)
    ta = z["tex_alpha"].astype(np.float32)
    tc = z["tex_color"].astype(np.float32)
    n = int(len(xyz))
    tile_px = int(ta.shape[-1])
    gx, gy = choose_atlas_grid(n)
    aniso = np.maximum(scales[:, 0], scales[:, 1]) / np.maximum(np.minimum(scales[:, 0], scales[:, 1]), 1e-6)
    base_rgb = np.maximum(0.0, 0.28209479177387814 * f_dc + 0.5)
    tile_rgb = base_rgb[:, None, None, :] + np.transpose(tc, (0, 2, 3, 1))
    peak_alpha = ta.max(axis=(1, 2))
    mean_alpha = ta.mean(axis=(1, 2))
    return {
        "primitive_count": n,
        "primitive_type": "textured_billboard",
        "tex_size": tile_px,
        "effective_texels": int(n * tile_px * tile_px),
        "atlas_wh": [gx * tile_px, gy * tile_px],
        "opacity_median": round(float(np.median(peak_alpha)), 4),
        "mean_tex_alpha": round(float(mean_alpha.mean()), 4),
        "frac_opacity_gt_08": round(float((peak_alpha > 0.8).mean()), 4),
        "frac_opacity_lt_01": round(float((peak_alpha < 0.1).mean()), 4),
        "anisotropy_p90": round(float(np.percentile(aniso, 90)), 3),
        "anisotropy_p99": round(float(np.percentile(aniso, 99)), 3),
        "median_scale_m": round(float(np.median(scales)), 4),
        "p99_scale_m": round(float(np.percentile(scales, 99)), 4),
        "max_scale_m": round(float(scales.max()), 4),
        "pct_rgb_over_1": round(float(100.0 * (tile_rgb > 1.0).mean()), 3),
    }


def _deferred_torch_shade_image(
    albedo_rgb: np.ndarray,     # [H, W, 3]
    alpha: np.ndarray,          # [H, W]
    depth: np.ndarray,          # [H, W] camera Z
    normals_w: np.ndarray,      # [H, W, 3] world unit normals (already oriented toward camera / outward)
    K: np.ndarray,
    viewmat: np.ndarray,
    light_pos: np.ndarray,
    bg: Tuple[float, float, float] = (0.06, 0.07, 0.10),
    ambient: Tuple[float, float, float] = (0.20, 0.24, 0.34),
    torch_color: Tuple[float, float, float] = (1.55, 0.96, 0.48),
    spec_strength: float = 0.14,
) -> np.ndarray:
    """Deferred pixel-space dungeon-torch relighting matching Rusty Engine splat_cards + splat_light."""
    H, W = alpha.shape
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    fx, fy, cx, cy = float(K[0, 0]), float(K[1, 1]), float(K[0, 2]), float(K[1, 2])
    z = np.maximum(depth.astype(np.float32), 1e-4)
    P_cam = np.stack([(xx - cx) * z / fx, (yy - cy) * z / fy, z], axis=-1)  # [H, W, 3]
    R = viewmat[:3, :3].astype(np.float32)
    t = viewmat[:3, 3].astype(np.float32)
    # p_c = p_w @ R^T + t  =>  p_w = (p_c - t) @ R
    P_w = (P_cam - t[None, None, :]) @ R
    cam_pos = (-R.T @ t).astype(np.float32)

    # Ensure rendered planar normals point toward camera (two-sided card convention matching engine)
    V = cam_pos[None, None, :] - P_w
    V /= np.maximum(np.linalg.norm(V, axis=-1, keepdims=True), 1e-6)
    N = normals_w.astype(np.float32)
    N /= np.maximum(np.linalg.norm(N, axis=-1, keepdims=True), 1e-6)
    N = np.where((N * V).sum(axis=-1, keepdims=True) < 0.0, -N, N)

    # Recover unpremultiplied foreground albedo safely from composited image
    bg_in = np.asarray((122 / 255.0, 122 / 255.0, 122 / 255.0), dtype=np.float32)[None, None, :]
    a_safe = np.maximum(alpha[..., None], 1e-4)
    fg_albedo = np.clip((albedo_rgb - bg_in * (1.0 - alpha[..., None])) / a_safe, 0.0, 1.0)

    L_vec = light_pos[None, None, :] - P_w
    dist = np.maximum(np.linalg.norm(L_vec, axis=-1, keepdims=True), 0.12)
    L = L_vec / dist
    atten = 1.0 / (0.45 + 0.65 * (dist ** 2))

    ndotl_raw = (N * L).sum(axis=-1, keepdims=True)
    ndotl = np.maximum(ndotl_raw, 0.0)
    diff = np.clip(0.85 * ndotl + 0.15 * np.maximum(ndotl_raw * 0.5 + 0.5, 0.0), 0.0, 1.0)

    H_vec = L + V
    H_vec /= np.maximum(np.linalg.norm(H_vec, axis=-1, keepdims=True), 1e-6)
    spec = (np.maximum((N * H_vec).sum(axis=-1, keepdims=True), 0.0) ** 18.0) * (ndotl > 0.0) * spec_strength

    amb_arr = np.asarray(ambient, dtype=np.float32)[None, None, :]
    t_arr = np.asarray(torch_color, dtype=np.float32)[None, None, :]
    lit = fg_albedo * (amb_arr + t_arr * diff * atten) + t_arr * spec * atten
    lit = np.clip(lit / (1.0 + 0.25 * lit), 0.0, 1.0)

    bg_out = np.asarray(bg, dtype=np.float32)[None, None, :]
    comp = lit * alpha[..., None] + bg_out * (1.0 - alpha[..., None])
    return np.clip(comp, 0.0, 1.0).astype(np.float32)


def _encode_mp4(frames: List[Image.Image], mp4_path: Path, fps: int = 24) -> bool:
    with tempfile.TemporaryDirectory() as td:
        td_p = Path(td)
        for fi, im in enumerate(frames):
            im.save(td_p / f"f_{fi:04d}.png")
        cmd = [
            "ffmpeg", "-y", "-loglevel", "error", "-framerate", str(fps),
            "-i", str(td_p / "f_%04d.png"),
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-movflags", "+faststart",
            str(mp4_path),
        ]
        res = subprocess.run(cmd, check=False)
        return res.returncode == 0 and mp4_path.exists()


def compute_motion_shimmer_metrics(
    orbit_frames: List[Tuple[np.ndarray, np.ndarray]],
    zoom_frames: List[Tuple[np.ndarray, np.ndarray]],
) -> Dict[str, Any]:
    """Compute quantitative sort-popping and minification shimmer metrics from rendered sequences."""
    # 1) Orbit sort-popping (second-order temporal discontinuity inside foreground)
    orbit_l1s, orbit_accels, orbit_p99s, orbit_spikes = [], [], [], []
    for i in range(1, len(orbit_frames)):
        i0, a0 = orbit_frames[i - 1]
        i1, a1 = orbit_frames[i]
        m = (a0 > 0.2) | (a1 > 0.2)
        if m.any():
            orbit_l1s.append(float(np.abs(i1[m] - i0[m]).mean()))
    for i in range(1, len(orbit_frames) - 1):
        im1, am1 = orbit_frames[i - 1]
        i0, a0 = orbit_frames[i]
        ip1, ap1 = orbit_frames[i + 1]
        # Second finite difference inside stable core foreground
        m = (am1 > 0.5) & (a0 > 0.5) & (ap1 > 0.5)
        if m.sum() >= 64:
            accel = np.abs(ip1 - 2.0 * i0 + im1).mean(axis=-1)[m]
            orbit_accels.append(float(accel.mean()))
            orbit_p99s.append(float(np.percentile(accel, 99)))
            orbit_spikes.append(float((accel > 0.12).mean() * 100.0))

    # 2) Zoom-out minification shimmer (second-order temporal flicker + far high-frequency variance)
    zoom_accels, zoom_p99s, far_accels, far_hf_vals = [], [], [], []
    n_z = len(zoom_frames)
    for i in range(1, n_z - 1):
        im1, am1 = zoom_frames[i - 1]
        i0, a0 = zoom_frames[i]
        ip1, ap1 = zoom_frames[i + 1]
        m = (am1 > 0.5) & (a0 > 0.5) & (ap1 > 0.5)
        if m.sum() >= 32:
            accel = np.abs(ip1 - 2.0 * i0 + im1).mean(axis=-1)[m]
            val = float(accel.mean())
            zoom_accels.append(val)
            zoom_p99s.append(float(np.percentile(accel, 99)))
            if i >= int(0.65 * n_z):
                far_accels.append(val)

    # High-frequency spatial gradient energy oscillation across far frames
    for i in range(int(0.65 * n_z), n_z):
        img, a = zoom_frames[i]
        gray = 0.299 * img[..., 0] + 0.587 * img[..., 1] + 0.114 * img[..., 2]
        gy = np.abs(gray[1:, :] - gray[:-1, :])
        gx = np.abs(gray[:, 1:] - gray[:, :-1])
        m_y = (a[1:, :] > 0.5) & (a[:-1, :] > 0.5)
        m_x = (a[:, 1:] > 0.5) & (a[:, :-1] > 0.5)
        e = 0.5 * (float(gy[m_y].mean()) if m_y.any() else 0.0) + 0.5 * (float(gx[m_x].mean()) if m_x.any() else 0.0)
        far_hf_vals.append(e)

    far_hf_arr = np.asarray(far_hf_vals, dtype=np.float64)
    far_hf_cv = float(far_hf_arr.std() / max(far_hf_arr.mean(), 1e-6)) if len(far_hf_arr) > 2 else 0.0

    return {
        "orbit_frames": len(orbit_frames),
        "orbit_adj_l1": round(float(np.mean(orbit_l1s)), 5) if orbit_l1s else 0.0,
        "orbit_sort_pop_accel_mean": round(float(np.mean(orbit_accels)), 5) if orbit_accels else 0.0,
        "orbit_sort_pop_accel_p99": round(float(np.mean(orbit_p99s)), 5) if orbit_p99s else 0.0,
        "orbit_pop_spike_pct": round(float(np.mean(orbit_spikes)), 3) if orbit_spikes else 0.0,
        "zoom_frames": len(zoom_frames),
        "zoom_shimmer_accel_mean": round(float(np.mean(zoom_accels)), 5) if zoom_accels else 0.0,
        "zoom_shimmer_accel_p99": round(float(np.mean(zoom_p99s)), 5) if zoom_p99s else 0.0,
        "far_shimmer_accel_mean": round(float(np.mean(far_accels)), 5) if far_accels else 0.0,
        "far_hf_oscillation_cv": round(far_hf_cv, 4),
    }


def run_motion_and_shimmer_bench(
    render_fn,
    means_np: np.ndarray,
    out_dir: Path,
    *,
    label: str = "bbsplat",
    size: int = 512,
    make_mp4: bool = True,
) -> Dict[str, Any]:
    """Render 48-frame smooth orbit + 32-frame smooth zoom-out, score sort-popping/shimmer, save MP4."""
    import painted_views as PV

    pts = np.asarray(means_np, dtype=np.float64)
    lo, hi = np.percentile(pts, 1, axis=0), np.percentile(pts, 99, axis=0)
    H = max(float(hi[1] - lo[1]), 0.2)
    body = [float((lo[0] + hi[0]) / 2.0), float((lo[1] + hi[1]) / 2.0), float((lo[2] + hi[2]) / 2.0)]
    bg = (0.14, 0.15, 0.17)

    orbit_frames: List[Tuple[np.ndarray, np.ndarray]] = []
    video_imgs: List[Image.Image] = []
    n_orbit = 48
    for fi in range(n_orbit):
        az = (360.0 * fi) / n_orbit
        vm, K = PV.camera(az, 4.0, 2.55 * H, 27.0, body, size=size)
        rgb, a = render_fn(vm, K, size, size, bg)
        orbit_frames.append((rgb, a))
        if make_mp4:
            im = Image.fromarray(np.clip(rgb * 255.0, 0, 255).round().astype(np.uint8), "RGB")
            d = ImageDraw.Draw(im)
            d.rectangle([0, 0, size, 24], fill=(16, 17, 21))
            d.text((8, 5), f"{label} | Orbit {az:5.1f} deg", fill=(235, 235, 240))
            video_imgs.append(im)

    zoom_frames: List[Tuple[np.ndarray, np.ndarray]] = []
    n_zoom = 32
    dists = np.linspace(2.1 * H, 7.5 * H, n_zoom)
    for fi, dist in enumerate(dists):
        vm, K = PV.camera(25.0, 4.0, float(dist), 27.0, body, size=size)
        rgb, a = render_fn(vm, K, size, size, bg)
        zoom_frames.append((rgb, a))
        if make_mp4:
            im = Image.fromarray(np.clip(rgb * 255.0, 0, 255).round().astype(np.uint8), "RGB")
            d = ImageDraw.Draw(im)
            d.rectangle([0, 0, size, 24], fill=(16, 17, 21))
            d.text((8, 5), f"{label} | Minification Zoom {dist / H:.2f}x H", fill=(235, 235, 240))
            video_imgs.append(im)

    stats = compute_motion_shimmer_metrics(orbit_frames, zoom_frames)
    stats["label"] = label
    out_dir.mkdir(parents=True, exist_ok=True)
    if make_mp4:
        # Append reverse zoom (16 frames stride-2) so video loops cleanly back to hero distance
        for im in reversed(video_imgs[n_orbit::2]):
            video_imgs.append(im)
        mp4_path = out_dir / "orbit_zoom.mp4"
        if _encode_mp4(video_imgs, mp4_path, fps=24):
            stats["orbit_zoom_mp4"] = str(mp4_path)

    (out_dir / "motion_shimmer.json").write_text(json.dumps(stats, indent=2) + "\n")
    return stats


def generate_bbsplat_relight_proof(
    renderer: BillboardRenderer,
    out_dir: Path,
    *,
    label: str = "bbsplat",
    size: int = 448,
    make_mp4: bool = True,
) -> Dict[str, Any]:
    """Render 8-panel deferred dungeon-torch relighting sheet + looping torch_orbit.mp4."""
    import painted_views as PV
    import relight_proof as RP

    out_dir.mkdir(parents=True, exist_ok=True)
    smooth = RP.normal_smoothness_deg(renderer.means_np, renderer.outward_normals_np)

    pts = renderer.means_np.astype(np.float64)
    lo, hi = np.percentile(pts, 1, axis=0), np.percentile(pts, 99, axis=0)
    H = max(float(hi[1] - lo[1]), 0.2)
    body = np.array([(lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, (lo[2] + hi[2]) / 2.0], dtype=np.float32)

    vm_hero, K_hero = PV.camera(25.0, 5.0, 2.35 * H, 27.0, body.tolist(), size=size)
    albedo_rgb, alpha, depth, nrm_w = renderer.render(
        vm_hero, K_hero, size, size, bg=(122 / 255.0,) * 3, with_depth=True, with_normals=True
    )

    # Orient pixel normals toward hero camera for visualization
    R_h = vm_hero[:3, :3].astype(np.float32)
    t_h = vm_hero[:3, 3].astype(np.float32)
    cam_pos = (-R_h.T @ t_h).astype(np.float32)
    V_dir = cam_pos - body
    V_dir /= max(float(np.linalg.norm(V_dir)), 1e-6)
    nrm_vis = nrm_w.copy()
    flip = (nrm_vis * V_dir[None, None, :]).sum(axis=-1, keepdims=True) < 0.0
    nrm_vis = np.where(flip, -nrm_vis, nrm_vis)
    nrm_img_arr = np.clip(nrm_vis * 0.5 + 0.5, 0.0, 1.0) * alpha[..., None] + np.array([0.14, 0.14, 0.17])[None, None, :] * (1.0 - alpha[..., None])

    tiles: List[Tuple[str, Image.Image]] = [
        ("Unlit Albedo (25°)", Image.fromarray(np.clip(albedo_rgb * 255.0, 0, 255).round().astype(np.uint8), "RGB")),
        (
            f"Planar Card Normals (NN={smooth['med_nn_deg']:.1f}°)",
            Image.fromarray(np.clip(nrm_img_arr * 255.0, 0, 255).round().astype(np.uint8), "RGB"),
        ),
    ]

    torch_r = 0.85 * H
    torch_y = float(body[1] + 0.22 * H)
    for az in (0, 60, 120, 180, 240, 300):
        rad = math.radians(az)
        lpos = np.array([body[0] + torch_r * math.sin(rad), torch_y, body[2] + torch_r * math.cos(rad)], dtype=np.float32)
        lit = _deferred_torch_shade_image(albedo_rgb, alpha, depth, nrm_w, K_hero, vm_hero, lpos)
        tiles.append((f"Torch {az}°", Image.fromarray(np.clip(lit * 255.0, 0, 255).round().astype(np.uint8), "RGB")))

    cols, rows = 4, 2
    tw, th, pad, hdr = 360, 384, 8, 28
    canvas = Image.new("RGB", (cols * tw + (cols + 1) * pad, rows * (th + hdr) + (rows + 1) * pad + 34), (18, 19, 23))
    draw = ImageDraw.Draw(canvas)
    draw.text(
        (pad, 9),
        f"Dynamic Torch Relighting (Deferred Planar Normals) — {label} | {len(renderer.means_np)} cards | NN jitter={smooth['med_nn_deg']:.1f}°",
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
            d.text((8, 6), f"{label} | Planar Card Normals | Torch {az_t:5.1f} deg", fill=(235, 235, 240))
            frames.append(im)
        cand_mp4 = out_dir / "torch_orbit.mp4"
        if _encode_mp4(frames, cand_mp4, fps=24):
            mp4_path = cand_mp4

    stats = {
        "label": label,
        "primitive_count": int(len(renderer.means_np)),
        "normal_source": "planar_billboard_deferred",
        "normal_smoothness": smooth,
        "relight_sheet": str(sheet_path),
        "torch_orbit_mp4": str(mp4_path) if mp4_path else None,
    }
    (out_dir / "relight_stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    return stats


def evaluate_bbsplat_subject(
    subj_id: str,
    model_exact_npz: Path,
    out_dir: Path,
    *,
    heldout_dir: Optional[Path] = None,
    portraits_dir: Optional[Path] = None,
    transform_path: Optional[Path] = None,
    label: str = "bbsplat",
    render_size: int = 768,
    turnaround_size: int = 512,
    quad_bound: float = 1.0,
    clamp_rgb: bool = True,
    make_relight: bool = True,
    make_motion: bool = True,
    make_mp4: bool = True,
) -> Dict[str, Any]:
    """Run full Track B benchmark evaluation matching Track A & Baseline metrics schema."""
    _ensure_suite_paths()
    import eval_splat as ES
    import metrics as M
    import visual_critic as VC

    out_dir.mkdir(parents=True, exist_ok=True)
    renderer = BillboardRenderer(model_exact_npz, quad_bound=quad_bound, clamp_rgb=clamp_rgb)
    health = billboard_structural_health(model_exact_npz)
    perceptual = M.PerceptualModels()

    # 1) Held-out quantitative metrics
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
            pr_rgb, pr_a, pr_d, pr_n_card = renderer.render(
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
                # Score BOTH depth-derived normals (same as eval_splat) and native planar card normals
                pr_n_depth = ES.normals_from_depth(pr_d, pr_a, K, cams["viewmats"][idx], smooth=1.5)
                grow = M.score_geometry_pair(pr_d, pr_n_depth, pr_a, gt_d, gt_n, gt_a, scale_units_per_m=scale_u)
                if pr_n_card is not None and gt_n is not None:
                    # Flip rendered planar normals toward GT hemisphere for two-sided comparison
                    dots = (pr_n_card * gt_n).sum(axis=-1, keepdims=True)
                    pr_n_aligned = np.where(dots < 0.0, -pr_n_card, pr_n_card)
                    grow_card = M.score_geometry_pair(pr_d, pr_n_aligned, pr_a, gt_d, gt_n, gt_a, scale_units_per_m=scale_u)
                    grow["card_normal_err_med_deg"] = grow_card.get("normal_err_med_deg")
                grow["name"] = v["name"]
                geom_rows.append(grow)

            if len(held_tiles) < 4:
                bg_a = np.asarray(bg, np.float32)[None, None, :]
                gt_c = np.clip(gt_rgb * gt_a[..., None] + bg_a * (1.0 - gt_a[..., None]), 0, 1)
                pair = np.concatenate([gt_c, pr_rgb], axis=1)
                held_tiles.append((f"GT | Render: {v['name']}", Image.fromarray((pair * 255).round().astype(np.uint8), "RGB")))

    heldout_sheet = None
    if held_tiles:
        heldout_sheet = VC.build_critic_sheet(
            held_tiles,
            out_dir / "heldout_sheet.png",
            title=f"{subj_id} ({label}) — Held-Out GT vs BBSplat Render",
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
            "card_normal_err_med_deg": _mean(geom_rows, "card_normal_err_med_deg"),
            "per_view": geom_rows,
        }

    # 2) Standardized 8-panel critic inspection sheet (identical cameras to eval_splat.py!)
    critic_tiles: List[Tuple[str, Any]] = []
    front_ref = (portraits_dir / "front.png") if portraits_dir else None
    if front_ref and front_ref.exists():
        critic_tiles.append(("Canonical Ref (Front)", front_ref))
    for tlabel, vm, K in ES.turnaround_cameras(renderer.means_np, size=turnaround_size):
        rgb, _, _, _ = renderer.render(vm, K, turnaround_size, turnaround_size)
        critic_tiles.append((tlabel, Image.fromarray((rgb * 255).round().astype(np.uint8), "RGB")))

    critic_sheet = VC.build_critic_sheet(
        critic_tiles,
        out_dir / "critic_sheet.png",
        title=f"{subj_id} ({label}) | {health['primitive_count']} cards x {health['tex_size']}px | bbsplat-cuda",
        cols=4,
        tile_size=(384, 384),
    )

    # 3) Dynamic torch relighting sheet + MP4
    relight_stats = None
    if make_relight:
        relight_stats = generate_bbsplat_relight_proof(
            renderer, out_dir / "relight", label=f"{subj_id} {label}", size=448, make_mp4=make_mp4
        )

    # 4) Animated motion sort-popping & minification shimmer + orbit_zoom.mp4
    motion_stats = None
    if make_motion:
        def _bb_render_pair(vm, K, w, h, bg):
            rgb, a, _, _ = renderer.render(vm, K, w, h, bg=bg, with_depth=False, with_normals=False)
            return rgb, a

        motion_stats = run_motion_and_shimmer_bench(
            _bb_render_pair, renderer.means_np, out_dir / "motion",
            label=f"{subj_id} {label}", size=512, make_mp4=make_mp4,
        )

    report = {
        "subject_id": subj_id,
        "label": label,
        "artifact": str(model_exact_npz),
        "backend": "bbsplat-cuda",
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
    print(f"EVAL DONE {subj_id} ({label}): heldout={json.dumps(held_summary)}", flush=True)
    if geom_summary:
        print(f"  GEOM: depth_mae={geom_summary['depth_mae_mm']}mm norm={geom_summary['normal_err_med_deg']}deg card_norm={geom_summary.get('card_normal_err_med_deg')}deg", flush=True)
    if motion_stats:
        print(f"  MOTION: orbit_pop={motion_stats['orbit_sort_pop_accel_mean']} (spikes={motion_stats['orbit_pop_spike_pct']}%) zoom_shimmer={motion_stats['zoom_shimmer_accel_mean']} far_cv={motion_stats['far_hf_oscillation_cv']}", flush=True)
    return report


def main() -> None:
    ap = argparse.ArgumentParser(description="Evaluate direct-trained BBSplat artifact or splat motion stability.")
    ap.add_argument("--subject", required=True)
    ap.add_argument("--model", type=Path, default=None, help="BBSplat model_exact.npz")
    ap.add_argument("--splat-motion-only", type=Path, default=None, help="Run motion/shimmer bench on a 3DGS/2DGS .npz/.vsplat")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--heldout", type=Path, default=None)
    ap.add_argument("--portraits", type=Path, default=None)
    ap.add_argument("--transform", type=Path, default=None)
    ap.add_argument("--label", default="bbsplat")
    ap.add_argument("--size", type=int, default=768)
    ap.add_argument("--quad-bound", type=float, default=1.0)
    ap.add_argument("--no-clamp-rgb", dest="clamp_rgb", action="store_false", default=True)
    ap.add_argument("--no-relight", dest="make_relight", action="store_false", default=True)
    ap.add_argument("--no-motion", dest="make_motion", action="store_false", default=True)
    ap.add_argument("--no-mp4", dest="make_mp4", action="store_false", default=True)
    args = ap.parse_args()

    _ensure_suite_paths()
    if args.splat_motion_only is not None:
        import eval_splat as ES
        sp = ES.load_renderable_splat(args.splat_motion_only, transform_path=args.transform)
        ren = ES.SplatRenderer(sp)

        def _sp_render_pair(vm, K, w, h, bg):
            rgb, a, _ = ren.render(vm, K, w, h, bg=bg, with_depth=False)
            return rgb, a

        stats = run_motion_and_shimmer_bench(
            _sp_render_pair, sp["means"], args.out,
            label=f"{args.subject} {args.label}", size=512, make_mp4=args.make_mp4,
        )
        print(f"SPLAT MOTION {args.subject} ({args.label}): {json.dumps(stats)}", flush=True)
        return

    if args.model is None:
        raise SystemExit("Either --model or --splat-motion-only is required")
    evaluate_bbsplat_subject(
        args.subject,
        args.model,
        args.out,
        heldout_dir=args.heldout,
        portraits_dir=args.portraits,
        transform_path=args.transform,
        label=args.label,
        render_size=args.size,
        quad_bound=args.quad_bound,
        clamp_rgb=args.clamp_rgb,
        make_relight=args.make_relight,
        make_motion=args.make_motion,
        make_mp4=args.make_mp4,
    )


if __name__ == "__main__":
    main()
