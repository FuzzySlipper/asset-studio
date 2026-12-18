#!/usr/bin/env python3
"""Trials S4 & S5 — Feed-Forward Multi-View & Single-Image 3DGS (`WorldMirror 2.0` & `apple/ml-sharp`) (#11892).

Evaluates two additional license-unlocked feed-forward 3DGS foundations on Colab L4:
  - Trial S4 (`worldmirror`): Tencent-Hunyuan/HY-World-2.0 (`tencent/HY-World-2.0`, subfolder `HY-WorldMirror-2.0`).
    Feeds 16 well-spaced multi-view training images (+ exact camera priors `camera_params.json`),
    predicts dense 3DGS in one forward pass, aligns back to our exact bake frame via Umeyama Sim(3)
    on camera poses, crops studio background Gaussians outside the character's normalized 3D box, and
    evaluates BOTH dense foreground AND budget-pruned (`16k`/`32k`) splats!
  - Trial S5 (`sharp`): apple/ml-sharp (`apple/Sharp`, AMLR, <1s single-image metric 3DGS).
    Predicts metric OpenCV 3DGS from the canonical front portrait, strips background/far-plane splats,
    flips OpenCV Y-down -> Y-up bake frame, normalizes height, and evaluates front/3Q fidelity vs 360° decay!

Usage:
  python3 worldmirror_eval.py worldmirror STAGE_MANIFEST OUT_DIR [--repo /workspace/asset-gpu/HY-World-2.0]
  python3 worldmirror_eval.py sharp STAGE_MANIFEST OUT_DIR
"""
import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.spatial.transform import Rotation as Rot

SOTA_DIR = Path(__file__).resolve().parent
SUITE = SOTA_DIR.parent
for p in (SOTA_DIR, SUITE / 'bench', SUITE / 'painted', SUITE / 'gsplat'):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import eval_splat as ES  # noqa: E402
import ply_io as PIO  # noqa: E402


def _select_multiview_subset(train_dir, max_views=16):
    """Pick up to max_views evenly distributed full-body + face training views with exact cameras."""
    td = Path(train_dir)
    meta = json.loads((td / 'views.json').read_text())
    cams = np.load(td / 'cameras.npz')
    files = sorted((td / 'images').iterdir(), key=lambda f: (len(f.name), f.name))

    cand = [i for i, v in enumerate(meta['views']) if v.get('role') in ('anchor', 'ring')]
    if not cand:
        cand = list(range(len(files)))
    # Prefer anchors first (full orbit cardinal/diagonal/between + upper/face views)
    anchors = [i for i in cand if meta['views'][i].get('role') == 'anchor']
    pool = anchors if len(anchors) >= 8 else cand

    if len(pool) <= max_views:
        chosen = pool
    else:
        # Sort by camera azimuth around Y axis so we sample evenly around the full 360° orbit
        def _az(idx):
            vm = cams['viewmats'][idx]
            pos = -vm[:3, :3].T @ vm[:3, 3]
            return float(np.arctan2(pos[0], pos[2]))

        pool_sorted = sorted(pool, key=_az)
        idxs = np.linspace(0, len(pool_sorted) - 1, max_views, endpoint=False).round().astype(int)
        chosen = [pool_sorted[k] for k in idxs]

    return chosen, files, cams['viewmats'], cams['Ks'], meta['views']


def _prepare_worldmirror_input(train_dir, work_dir, max_views=16, img_size=518):
    """Export grey-composited PNGs + exact OpenCV c2w camera_params.json for WorldMirror 2.0."""
    work = Path(work_dir)
    img_dir = work / 'images'
    img_dir.mkdir(parents=True, exist_ok=True)

    chosen, files, vms, Ks, views_meta = _select_multiview_subset(train_dir, max_views=max_views)
    extrinsics = []
    intrinsics = []
    gt_c2w = []
    bg = np.array([122 / 255.0, 122 / 255.0, 122 / 255.0], dtype=np.float32)

    for out_i, src_i in enumerate(chosen):
        im = Image.open(files[src_i]).convert('RGBA')
        ow, oh = im.size
        if ow != img_size or oh != img_size:
            im = im.resize((img_size, img_size), Image.Resampling.LANCZOS)
        arr = np.asarray(im, dtype=np.float32) / 255.0
        comp = arr[..., :3] * arr[..., 3:4] + bg[None, None, :] * (1.0 - arr[..., 3:4])
        cam_id = f'{out_i:03d}'
        Image.fromarray(np.clip(comp * 255.0, 0, 255).round().astype(np.uint8), 'RGB').save(img_dir / f'{cam_id}.png')

        # OpenCV w2c -> c2w
        c2w = np.linalg.inv(vms[src_i].astype(np.float64))
        K = Ks[src_i].astype(np.float64).copy()
        K[0, :] *= img_size / ow
        K[1, :] *= img_size / oh
        gt_c2w.append(c2w)
        extrinsics.append({'camera_id': cam_id, 'matrix': c2w.tolist()})
        intrinsics.append({'camera_id': cam_id, 'matrix': K.tolist()})

    cam_json = work / 'prior_cameras.json'
    cam_json.write_text(json.dumps({'extrinsics': extrinsics, 'intrinsics': intrinsics}, indent=2) + '\n')
    return img_dir, cam_json, np.array(gt_c2w, dtype=np.float64)


def _install_flash_attn_sdpa_shim():
    """Provide a PyTorch native SDPA drop-in shim when flash_attn CUDA extension is absent."""
    try:
        import flash_attn.flash_attn_interface  # noqa: F401
        return
    except ImportError:
        pass
    import types
    import torch
    import torch.nn.functional as F

    def _sdpa_flash_attn_func(q, k, v, dropout_p=0.0, softmax_scale=None, causal=False, **kwargs):
        # flash_attn expects [B, S, H, D]; PyTorch SDPA expects [B, H, S, D]
        out = F.scaled_dot_product_attention(
            q.transpose(1, 2), k.transpose(1, 2), v.transpose(1, 2),
            dropout_p=float(dropout_p or 0.0), is_causal=bool(causal), scale=softmax_scale,
        )
        return out.transpose(1, 2)

    mod_pkg = types.ModuleType('flash_attn')
    mod_iface = types.ModuleType('flash_attn.flash_attn_interface')
    mod_iface.flash_attn_func = _sdpa_flash_attn_func
    mod_pkg.flash_attn_interface = mod_iface
    mod_pkg.flash_attn_func = _sdpa_flash_attn_func
    sys.modules['flash_attn'] = mod_pkg
    sys.modules['flash_attn.flash_attn_interface'] = mod_iface
    print('[WorldMirror] installed PyTorch SDPA shim for flash_attn', flush=True)


def run_worldmirror(manifest_path, out_dir, *, repo_dir='/workspace/asset-gpu/HY-World-2.0',
                    max_views=16, target_size=518, render_size=768, subjects_filter=None):
    """Run WorldMirror 2.0 multi-view feed-forward 3DGS on staged subjects with training views."""
    _install_flash_attn_sdpa_shim()
    repo = Path(repo_dir)
    if str(repo) not in sys.path:
        sys.path.insert(0, str(repo))
    from hyworld2.worldrecon.pipeline import WorldMirrorPipeline

    manifest = json.loads(Path(manifest_path).read_text())
    stage_root = Path(manifest_path).parent
    out_root = Path(out_dir)
    out_root.mkdir(parents=True, exist_ok=True)

    t_load = time.time()
    pipe = WorldMirrorPipeline.from_pretrained(
        'tencent/HY-World-2.0',
        subfolder='HY-WorldMirror-2.0',
        enable_bf16=True,
        disable_heads=['points'],
    )
    print(f'loaded WorldMirrorPipeline in {time.time() - t_load:.1f}s', flush=True)

    for item in manifest:
        cid = item['id']
        if subjects_filter and cid not in subjects_filter:
            continue
        sdir = stage_root / cid

        # Collect train datasets to test (both clean & jittered for synthetic-gt; single train/ for real chars)
        datasets = []
        if item['kind'] == 'synthetic':
            for var in ('clean', 'jittered'):
                if (sdir / f'train-{var}/views.json').exists():
                    datasets.append((f'{cid}-{var}', sdir / f'train-{var}'))
        elif (sdir / 'train/views.json').exists():
            datasets.append((cid, sdir / 'train'))

        for run_id, tdir in datasets:
            work = out_root / '_work' / run_id
            wm_out = work / 'wm_out'
            img_dir, cam_json, gt_c2w = _prepare_worldmirror_input(tdir, work / 'in', max_views=max_views, img_size=target_size)

            t0 = time.time()
            pipe(
                str(img_dir),
                output_path=str(wm_out),
                strict_output_path=str(wm_out),
                target_size=target_size,
                prior_cam_path=str(cam_json),
                apply_sky_mask=False,
                apply_edge_mask=True,
                apply_confidence_mask=True,
                confidence_percentile=10.0,
                save_gs=True,
                save_depth=False,
                save_normal=False,
                save_camera=True,
                save_points=False,
                save_rendered=False,
            )
            gen_s = time.time() - t0

            ply_path = wm_out / 'gaussians.ply'
            if not ply_path.exists():
                found = list(wm_out.rglob('gaussians.ply'))
                if not found:
                    print(f'WARN: WorldMirror produced no gaussians.ply for {run_id}', flush=True)
                    continue
                ply_path = found[0]

            sp_raw = PIO.read_3dgs_ply(ply_path)
            pred_cam_path = ply_path.parent / 'camera_params.json'
            align_info = {}
            if pred_cam_path.exists():
                cam_doc = json.loads(pred_cam_path.read_text())
                pred_extr = cam_doc.get('extrinsics') or []
                if len(pred_extr) == len(gt_c2w):
                    pred_c2w = np.array([e['matrix'] if isinstance(e, dict) else e for e in pred_extr], dtype=np.float64)
                    sp_aligned, align_info = PIO.align_by_camera_centers(sp_raw, pred_c2w, gt_c2w)
                else:
                    sp_aligned = sp_raw
            else:
                sp_aligned = sp_raw

            # Crop away grey backdrop plane Gaussians outside the normalized [-0.68, +0.68]^3 character box
            sp_fg = PIO.crop_studio_foreground(sp_aligned, box_half=0.68, min_opacity=0.04, bg_rgb=(122 / 255.0,) * 3, bg_dist=0.05)
            # Cap dense evaluation at 200k so evaluation & disk stay snappy while representing full feed-forward quality
            sp_dense = PIO.prune_to_budget(sp_fg, 200000, face_boost=1.5)
            budget = int(item.get('target_budget', 32000))
            sp_budget = PIO.prune_to_budget(sp_fg, budget, face_boost=2.5)
            print(f'WorldMirror {run_id}: gen={gen_s:.1f}s raw={len(sp_raw["means"])} fg={len(sp_fg["means"])} align={align_info}', flush=True)

            subj = {
                'id': run_id, 'kind': item['kind'], 'archetype': item['archetype'], 'focus_notes': item['focus_notes'],
                'transform': sdir / 'transform.json' if (sdir / 'transform.json').exists() else None, 'surface_json': None,
                'check_data': sdir / 'heldout' if (sdir / 'heldout/views.json').exists() else None,
                'portraits': {k: sdir / 'portraits' / f'{k}.png' for k in ('front', 'back') if (sdir / 'portraits' / f'{k}.png').exists()},
                'clip_dirs': [],
            }

            for tag, sp_cur in (('dense', sp_dense), (f'{budget // 1000}k', sp_budget)):
                sub_out = out_root / f'{run_id}-worldmirror-{tag}'
                npz_p = PIO.save_splat_npz(sp_cur, sub_out / 'splat.npz')
                res = ES.evaluate_subject(
                    subj, npz_p, sub_out,
                    label=f'worldmirror-{tag}',
                    render_size=render_size,
                    run_critic=False,
                    cpu_ok=False,
                )
                res['sota_meta'] = {
                    'method': 'WorldMirror-2.0', 'model': 'tencent/HY-World-2.0',
                    'views_fed': max_views, 'target_size': target_size,
                    'raw_gaussians': int(len(sp_raw['means'])),
                    'fg_gaussians': int(len(sp_fg['means'])),
                    'eval_gaussians': int(len(sp_cur['means'])),
                    'gen_seconds': round(gen_s, 2),
                    'align': align_info,
                }
                (sub_out / 'benchmark_score.json').write_text(json.dumps(res, indent=2) + '\n')
                print(f'EVAL {run_id} (worldmirror-{tag}): heldout={res["heldout"]} geom={res["geometry_gt"]}', flush=True)


def _isolate_sharp_foreground(sp, bg_rgb=(122 / 255.0,) * 3):
    """Isolate foreground character Gaussians from apple/ml-sharp's OpenCV depth-layered output.

    apple/ml-sharp predicts a metric 3DGS scene in OpenCV coordinates (x right, y down, z forward)
    containing both the character and a grey backdrop plane behind it. We filter out background-color
    splats and depth outliers beyond the foreground cluster, then rotate OpenCV (x right, y down, z fwd)
    -> bake Y-up (+Z front) via 180° rotation about X!
    """
    pts = sp['means'].astype(np.float64)
    alpha = 1.0 / (1.0 + np.exp(-np.clip(sp['opacities'].astype(np.float64), -20, 20)))
    bg = np.asarray(bg_rgb, dtype=np.float32)[None, :]
    col_dist = np.linalg.norm(sp['rgb'] - bg, axis=1)

    # Non-background, opaque pixels define the foreground depth band
    fg_seed = (alpha > 0.15) & (col_dist > 0.06) & (pts[:, 2] > 0.05)
    if fg_seed.sum() < 512:
        fg_seed = (alpha > 0.05) & (pts[:, 2] > 0.05)
    z_med = float(np.median(pts[fg_seed, 2]))
    z_iqr = max(float(np.percentile(pts[fg_seed, 2], 85) - np.percentile(pts[fg_seed, 2], 15)), 0.25)
    keep = (
        (alpha > 0.05)
        & (pts[:, 2] >= z_med - 2.0 * z_iqr)
        & (pts[:, 2] <= z_med + 1.4 * z_iqr)
        & ~((col_dist < 0.055) & (pts[:, 2] > z_med + 0.35 * z_iqr))
    )
    sp_fg = PIO.filter_splat(sp, keep) if keep.sum() >= 512 else sp
    # OpenCV (x right, y down, z forward) -> rotX(180°): (x right, y up, z toward camera = +Z front!)
    R_cv_to_bake = Rot.from_euler('x', 180, degrees=True).as_matrix()
    return PIO.normalize_unit_height(PIO.transform_splat(sp_fg, R_cv_to_bake))


def run_sharp(manifest_path, out_dir, *, sharp_bin='sharp', render_size=768, subjects_filter=None):
    """Run apple/ml-sharp (<1s single-image metric 3DGS) on staged subjects' canonical front portraits."""
    manifest = json.loads(Path(manifest_path).read_text())
    stage_root = Path(manifest_path).parent
    out_root = Path(out_dir)
    out_root.mkdir(parents=True, exist_ok=True)

    bg = np.array([122 / 255.0, 122 / 255.0, 122 / 255.0], dtype=np.float32)

    for item in manifest:
        cid = item['id']
        if subjects_filter and cid not in subjects_filter:
            continue
        sdir = stage_root / cid
        front_p = sdir / 'portraits/front.png'
        if not front_p.exists():
            continue

        work = out_root / '_work' / cid
        in_dir = work / 'in'
        ply_dir = work / 'ply'
        in_dir.mkdir(parents=True, exist_ok=True)
        ply_dir.mkdir(parents=True, exist_ok=True)

        # Composite RGBA portrait cleanly onto studio neutral grey for SHARP
        im = Image.open(front_p).convert('RGBA')
        arr = np.asarray(im, dtype=np.float32) / 255.0
        comp = arr[..., :3] * arr[..., 3:4] + bg[None, None, :] * (1.0 - arr[..., 3:4])
        Image.fromarray(np.clip(comp * 255.0, 0, 255).round().astype(np.uint8), 'RGB').save(in_dir / f'{cid}.png')

        t0 = time.time()
        subprocess.run([sharp_bin, 'predict', '-i', str(in_dir), '-o', str(ply_dir)], check=True)
        gen_s = time.time() - t0

        plys = list(ply_dir.glob('*.ply'))
        if not plys:
            print(f'WARN: sharp produced no .ply for {cid}', flush=True)
            continue
        sp_raw = PIO.read_3dgs_ply(plys[0])
        sp_fg = _isolate_sharp_foreground(sp_raw, bg_rgb=(122 / 255.0,) * 3)
        sp_eval = PIO.prune_to_budget(sp_fg, 200000, face_boost=1.5)
        print(f'apple/Sharp {cid}: gen={gen_s:.2f}s raw={len(sp_raw["means"])} fg={len(sp_fg["means"])}', flush=True)

        subj = {
            'id': cid, 'kind': item['kind'], 'archetype': item['archetype'], 'focus_notes': item['focus_notes'],
            'transform': sdir / 'transform.json' if (sdir / 'transform.json').exists() else None, 'surface_json': None,
            'check_data': sdir / 'heldout' if (sdir / 'heldout/views.json').exists() else None,
            'portraits': {k: sdir / 'portraits' / f'{k}.png' for k in ('front', 'back') if (sdir / 'portraits' / f'{k}.png').exists()},
            'clip_dirs': [],
        }

        sub_out = out_root / f'{cid}-sharp'
        npz_p = PIO.save_splat_npz(sp_eval, sub_out / 'splat.npz')
        res = ES.evaluate_subject(
            subj, npz_p, sub_out,
            label='apple-sharp',
            render_size=render_size,
            run_critic=False,
            cpu_ok=False,
        )
        res['sota_meta'] = {
            'method': 'apple/ml-sharp', 'model': 'apple/Sharp',
            'raw_gaussians': int(len(sp_raw['means'])),
            'fg_gaussians': int(len(sp_fg['means'])),
            'eval_gaussians': int(len(sp_eval['means'])),
            'gen_seconds': round(gen_s, 2),
        }
        (sub_out / 'benchmark_score.json').write_text(json.dumps(res, indent=2) + '\n')
        print(f'EVAL {cid} (apple-sharp): heldout={res["heldout"]}', flush=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)

    pw = sub.add_parser('worldmirror', help='Run WorldMirror 2.0 multi-view feed-forward 3DGS')
    pw.add_argument('manifest', type=Path)
    pw.add_argument('out_dir', type=Path)
    pw.add_argument('--repo', default='/workspace/asset-gpu/HY-World-2.0')
    pw.add_argument('--max-views', type=int, default=16)
    pw.add_argument('--target-size', type=int, default=518)
    pw.add_argument('--size', type=int, default=768)
    pw.add_argument('--subjects', default='')

    ps = sub.add_parser('sharp', help='Run apple/ml-sharp single-image metric 3DGS')
    ps.add_argument('manifest', type=Path)
    ps.add_argument('out_dir', type=Path)
    ps.add_argument('--sharp-bin', default='sharp')
    ps.add_argument('--size', type=int, default=768)
    ps.add_argument('--subjects', default='')

    a = ap.parse_args()
    filt = {s.strip() for s in a.subjects.split(',') if s.strip()} if a.subjects else None
    if a.cmd == 'worldmirror':
        run_worldmirror(a.manifest, a.out_dir, repo_dir=a.repo, max_views=a.max_views,
                        target_size=a.target_size, render_size=a.size, subjects_filter=filt)
    else:
        run_sharp(a.manifest, a.out_dir, sharp_bin=a.sharp_bin, render_size=a.size, subjects_filter=filt)


if __name__ == '__main__':
    main()
