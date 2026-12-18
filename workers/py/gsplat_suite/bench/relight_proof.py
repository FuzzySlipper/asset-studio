#!/usr/bin/env python3
"""Dynamic dungeon-torch relighting & normal-quality proof renderer for splat artifacts (#11890).

Evaluates how cleanly a splat lights under a moving warm point-light torch using per-Gaussian
surface normals (matching Rusty Engine's runtime per-Gaussian lit splat shader):
  - If the artifact (`splat.npz`) carries analytic outward normals (e.g. True 2DGS), uses them directly.
  - Otherwise estimates per-Gaussian shortest-axis normals oriented outward from the character core
    (revealing real 3DGS orientation noise / patchy specular highlights vs smooth 2DGS surfels!).

Produces:
  - `relight_sheet.png`: 8-panel proof (Unlit Albedo | World Normals | 6 Torch Azimuths 0°..300°).
  - `torch_orbit.mp4` (optional `--mp4`): smooth 48-frame looping torch-orbit & subtle camera sway video.
  - `relight_stats.json`: normal smoothness (mean angular deviation vs local 8-NN median) & normal source.

Usage:
  python3 relight_proof.py ARTIFACT OUT_DIR [--transform transform.json] [--label true-2dgs] [--size 512] [--mp4]
"""
import argparse
import json
import math
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation as Rot

BENCH_DIR = Path(__file__).resolve().parent
SUITE = BENCH_DIR.parent
for p in (BENCH_DIR, SUITE / 'painted', SUITE / 'gsplat'):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import eval_splat as ES  # noqa: E402
import painted_views as PV  # noqa: E402


def extract_splat_normals(artifact_path, sp):
    """Return (normals_unit [N, 3] float32, source_tag str) in bake frame."""
    p = Path(artifact_path)
    if p.suffix.lower() == '.npz':
        with np.load(p) as d:
            if 'normals' in d:
                n = d['normals'].astype(np.float64)
                n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
                return n.astype(np.float32), 'analytic_2dgs'

    # Derive per-Gaussian shortest-axis normal from quaternion + log_scale, oriented outward from character core
    q_xyzw = sp['quats'].astype(np.float64)[:, [1, 2, 3, 0]]
    R = Rot.from_quat(q_xyzw).as_matrix()  # [N, 3, 3], columns are local axes
    thin_idx = np.argmin(sp['scales'], axis=1)  # [N]
    n = R[np.arange(len(R)), :, thin_idx]
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)

    pts = sp['means'].astype(np.float64)
    # Outward vector from horizontal spine centerline (keeps limbs/legs pointing radially out instead of toward pelvis)
    cx = float(np.median(pts[:, 0]))
    cz = float(np.median(pts[:, 2]))
    radial = np.stack([pts[:, 0] - cx, np.zeros(len(pts)), pts[:, 2] - cz], axis=1)
    r_norm = np.linalg.norm(radial, axis=1, keepdims=True)
    ctr = np.median(pts, axis=0)
    fallback = pts - ctr[None, :]
    out_dir = np.where(r_norm > 0.03, radial, fallback)
    out_dir /= np.maximum(np.linalg.norm(out_dir, axis=1, keepdims=True), 1e-12)
    sign = np.where((n * out_dir).sum(axis=1) >= 0.0, 1.0, -1.0)
    n = n * sign[:, None]
    return n.astype(np.float32), 'shortest_axis_3dgs'


def normal_smoothness_deg(means, normals, k=8):
    """Measure local normal coherence: median & mean angular deviation (deg) against k nearest neighbors."""
    pts = np.asarray(means, dtype=np.float64)
    nrm = np.asarray(normals, dtype=np.float64)
    if len(pts) < k + 2:
        return {'med_nn_deg': 0.0, 'mean_nn_deg': 0.0}
    # Subsample to 16k max for instant KD-tree timing
    if len(pts) > 16000:
        rng = np.random.default_rng(0)
        sel = rng.choice(len(pts), 16000, replace=False)
        pts, nrm = pts[sel], nrm[sel]
    tree = cKDTree(pts)
    _, idxs = tree.query(pts, k=k + 1)
    nb_n = nrm[idxs[:, 1:]]  # [M, k, 3]
    nb_mean = nb_n.mean(axis=1)
    nb_mean /= np.maximum(np.linalg.norm(nb_mean, axis=1, keepdims=True), 1e-12)
    dots = np.clip((nrm * nb_mean).sum(axis=1), -1.0, 1.0)
    ang = np.degrees(np.arccos(dots))
    return {'med_nn_deg': round(float(np.median(ang)), 2), 'mean_nn_deg': round(float(np.mean(ang)), 2)}


def shade_with_torch(means, normals, albedo, light_pos, cam_pos, *,
                     ambient=(0.20, 0.24, 0.34), torch_color=(1.55, 0.96, 0.48), spec_strength=0.14):
    """Per-Gaussian warm dungeon-torch + cool ambient shading matching real-time Engine relighting."""
    L_vec = light_pos[None, :] - means
    dist = np.maximum(np.linalg.norm(L_vec, axis=1, keepdims=True), 0.12)
    L = L_vec / dist
    # Smooth inverse-square attenuation calibrated for unit-height character (torch ~0.85 units away)
    atten = 1.0 / (0.45 + 0.65 * (dist ** 2))

    ndotl = np.maximum((normals * L).sum(axis=1, keepdims=True), 0.0)
    # Wrapped soft diffuse term avoids harsh terminator artifacts while exposing real normal defects
    diff = np.power(np.clip(0.85 * ndotl + 0.15 * np.maximum((normals * L).sum(axis=1, keepdims=True) * 0.5 + 0.5, 0.0), 0.0, 1.0), 1.0)

    V = cam_pos[None, :] - means
    V /= np.maximum(np.linalg.norm(V, axis=1, keepdims=True), 1e-8)
    H = L + V
    H /= np.maximum(np.linalg.norm(H, axis=1, keepdims=True), 1e-8)
    spec = (np.maximum((normals * H).sum(axis=1, keepdims=True), 0.0) ** 18.0) * (ndotl > 0.0) * spec_strength

    amb_arr = np.asarray(ambient, dtype=np.float32)[None, :]
    t_arr = np.asarray(torch_color, dtype=np.float32)[None, :]
    lit = albedo * (amb_arr + t_arr * diff * atten) + t_arr * spec * atten
    # Gentle Reinhard filmic tone-mapping so bright torch highlights stay rich
    lit = lit / (1.0 + 0.25 * lit)
    return np.clip(lit, 0.0, 1.0).astype(np.float32)


def _render_colored(sp, rgb_override, vm, K, size, bg=(0.08, 0.09, 0.12), cpu_ok=False):
    sp_mod = {**sp, 'rgb': rgb_override}
    ren = ES.SplatRenderer(sp_mod, cpu_ok=cpu_ok)
    rgb, _, _ = ren.render(vm, K, size, size, bg=bg)
    return Image.fromarray(np.clip(rgb * 255.0, 0, 255).round().astype(np.uint8), 'RGB')


def generate_relight_proof(artifact_path, out_dir, *, transform_path=None, label='candidate',
                           size=448, make_mp4=False, cpu_ok=False):
    """Render 8-panel dynamic torch relighting sheet (and optional 48-frame torch-orbit MP4)."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    sp = ES.load_renderable_splat(artifact_path, transform_path=transform_path)
    normals, nrm_src = extract_splat_normals(artifact_path, sp)
    smooth = normal_smoothness_deg(sp['means'], normals)

    pts = sp['means'].astype(np.float64)
    lo, hi = np.percentile(pts, 1, axis=0), np.percentile(pts, 99, axis=0)
    H = max(float(hi[1] - lo[1]), 0.2)
    body = np.array([(lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0, (lo[2] + hi[2]) / 2.0], dtype=np.float32)

    # 3/4 hero camera showcases face, torso, arm, and cloth relief clearly under moving torch
    vm_hero, K_hero = PV.camera(25.0, 5.0, 2.35 * H, 27.0, body.tolist(), size=size)
    cam_pos = (-vm_hero[:3, :3].T @ vm_hero[:3, 3]).astype(np.float32)

    # Reuse one renderer instance across all panels & MP4 frames (just swap RGB on GPU when CUDA is active)
    base_ren = ES.SplatRenderer(sp, cpu_ok=cpu_ok)

    def render_rgb_fast(rgb_np, vm, K, bg):
        if base_ren.backend == 'gsplat-cuda':
            base_ren._gpu['rgb'] = base_ren._torch.from_numpy(np.asarray(rgb_np, np.float32)).cuda()
        else:
            base_ren.sp = {**sp, 'rgb': np.asarray(rgb_np, np.float32)}
        rgb, _, _ = base_ren.render(vm, K, size, size, bg=bg)
        return Image.fromarray(np.clip(rgb * 255.0, 0, 255).round().astype(np.uint8), 'RGB')

    tiles = []
    # Panel 1: Unlit Albedo
    tiles.append(('Unlit Albedo (25°)', render_rgb_fast(sp['rgb'], vm_hero, K_hero, bg=(122 / 255.0,) * 3)))
    # Panel 2: World Normals mapped to RGB
    nrm_rgb = np.clip(normals * 0.5 + 0.5, 0.0, 1.0).astype(np.float32)
    tiles.append((f'Normals ({nrm_src}, NN={smooth["med_nn_deg"]:.1f}°)', render_rgb_fast(nrm_rgb, vm_hero, K_hero, bg=(0.14, 0.14, 0.17))))

    # Panels 3..8: Orbiting warm dungeon torch at 6 azimuths (chest/face height)
    torch_r = 0.85 * H
    torch_y = float(body[1] + 0.22 * H)
    for az in (0, 60, 120, 180, 240, 300):
        rad = math.radians(az)
        lpos = np.array([body[0] + torch_r * math.sin(rad), torch_y, body[2] + torch_r * math.cos(rad)], dtype=np.float32)
        lit_rgb = shade_with_torch(sp['means'], normals, sp['rgb'], lpos, cam_pos)
        tiles.append((f'Torch {az}°', render_rgb_fast(lit_rgb, vm_hero, K_hero, bg=(0.06, 0.07, 0.10))))

    # Assemble 4x2 proof sheet
    cols, rows = 4, 2
    tw, th, pad, hdr = 360, 384, 8, 28
    canvas = Image.new('RGB', (cols * tw + (cols + 1) * pad, rows * (th + hdr) + (rows + 1) * pad + 34), (18, 19, 23))
    draw = ImageDraw.Draw(canvas)
    draw.text((pad, 9), f'Dynamic Torch Relighting — {label} | {len(sp["means"])} splats | {nrm_src} | NN normal jitter={smooth["med_nn_deg"]:.1f}°', fill=(238, 238, 242))
    for i, (lbl, im) in enumerate(tiles):
        r_i, c_i = divmod(i, cols)
        x0 = pad + c_i * (tw + pad)
        y0 = 34 + pad + r_i * (th + hdr + pad)
        draw.text((x0 + 4, y0 + 4), lbl, fill=(215, 220, 228))
        canvas.paste(im.resize((tw, th), Image.Resampling.LANCZOS), (x0, y0 + hdr))

    sheet_p = out / 'relight_sheet.png'
    canvas.save(sheet_p)

    mp4_p = None
    if make_mp4:
        mp4_p = out / 'torch_orbit.mp4'
        with tempfile.TemporaryDirectory() as td:
            n_frames = 48
            for fi in range(n_frames):
                az_t = (360.0 * fi) / n_frames
                # Gentle +-22° camera sway while torch orbits 360° around the character!
                cam_az = 25.0 * math.sin(2.0 * math.pi * fi / n_frames)
                vm_f, K_f = PV.camera(cam_az, 5.0, 2.35 * H, 27.0, body.tolist(), size=size)
                cpos_f = (-vm_f[:3, :3].T @ vm_f[:3, 3]).astype(np.float32)
                rad = math.radians(az_t)
                lpos = np.array([body[0] + torch_r * math.sin(rad), torch_y + 0.08 * H * math.sin(2 * rad), body[2] + torch_r * math.cos(rad)], dtype=np.float32)
                lit_rgb = shade_with_torch(sp['means'], normals, sp['rgb'], lpos, cpos_f)
                frame = render_rgb_fast(lit_rgb, vm_f, K_f, bg=(0.06, 0.07, 0.10))
                frame.save(Path(td) / f'f{fi:03d}.png')
            try:
                subprocess.run([
                    'ffmpeg', '-y', '-loglevel', 'error', '-framerate', '24',
                    '-i', str(Path(td) / 'f%03d.png'),
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', str(mp4_p),
                ], check=True)
            except Exception as exc:
                print(f'WARN: ffmpeg MP4 encode skipped ({exc})', flush=True)
                mp4_p = None

    stats = {
        'label': label,
        'primitive_count': int(len(sp['means'])),
        'normal_source': nrm_src,
        **smooth,
        'relight_sheet': str(sheet_p),
        'torch_orbit_mp4': str(mp4_p) if mp4_p else None,
    }
    (out / 'relight_stats.json').write_text(json.dumps(stats, indent=2) + '\n')
    return stats


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('artifact', type=Path)
    ap.add_argument('out_dir', type=Path)
    ap.add_argument('--transform', type=Path)
    ap.add_argument('--label', default='candidate')
    ap.add_argument('--size', type=int, default=448)
    ap.add_argument('--mp4', action='store_true')
    ap.add_argument('--cpu-ok', action='store_true')
    a = ap.parse_args()
    stats = generate_relight_proof(
        a.artifact, a.out_dir, transform_path=a.transform,
        label=a.label, size=a.size, make_mp4=a.mp4, cpu_ok=a.cpu_ok,
    )
    print(json.dumps(stats, indent=2))


if __name__ == '__main__':
    main()
