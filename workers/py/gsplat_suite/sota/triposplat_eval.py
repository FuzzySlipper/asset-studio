#!/usr/bin/env python3
"""Trial S1 — VAST-AI/TripoSplat (MIT, May 2026) single-image feed-forward 3DGS evaluation (#11892).

Runs TripoSplat from each character's canonical front portrait, decodes BOTH runtime budget (32k,
plus optional 16k importance-pruned) and dense (131k) Gaussians from a single flow-matching pass,
auto-orients the resulting .ply cleanly into our bake Y-up (+Z front) coordinate frame against the
canonical front portrait, and evaluates via eval_splat.evaluate_subject().

Usage:
  python3 triposplat_eval.py run STAGE_MANIFEST OUT_DIR [--repo /workspace/asset-gpu/TripoSplat]
      [--ckpts /workspace/asset-gpu/cache/triposplat] [--steps 25] [--size 768]
"""
import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

SOTA_DIR = Path(__file__).resolve().parent
SUITE = SOTA_DIR.parent
for p in (SOTA_DIR, SUITE / 'bench', SUITE / 'painted', SUITE / 'gsplat'):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import eval_splat as ES  # noqa: E402
import ply_io as PIO  # noqa: E402
from scipy.spatial.transform import Rotation as Rot  # noqa: E402

# TripoSplat's default .ply export (_DEFAULT_TRANSFORM = [[1,0,0],[0,0,-1],[0,1,0]]) places
# character UP along -Y and FRONT along +X. Rotating Rx(180°) then Ry(270°) maps (-Y -> +Y up,
# +X -> +Z front) deterministically into our bake frame with proper rotation det = +1.
TRIPOSPLAT_TO_BAKE_R = (
    Rot.from_euler('y', 270.0, degrees=True).as_matrix()
    @ Rot.from_euler('x', 180.0, degrees=True).as_matrix()
)


def orient_matrix_from_name(name):
    """Reconstruct a prior auto_orient_to_front rotation matrix from its logged orientation string."""
    bname, yaw_s = name.split('_yaw')
    base_map = {
        'yup': np.eye(3),
        'opencv_ydown': Rot.from_euler('x', 180.0, degrees=True).as_matrix(),
        'zup': Rot.from_euler('x', -90.0, degrees=True).as_matrix(),
        'zdown': Rot.from_euler('x', 90.0, degrees=True).as_matrix(),
    }
    return Rot.from_euler('y', float(yaw_s), degrees=True).as_matrix() @ base_map[bname]


def load_pipeline(repo_dir, ckpts_dir):
    """Load TripoSplatPipeline from cloned repo and downloaded HuggingFace checkpoints."""
    repo = Path(repo_dir)
    if str(repo) not in sys.path:
        sys.path.insert(0, str(repo))
    from triposplat import TripoSplatPipeline

    ck = Path(ckpts_dir)
    return TripoSplatPipeline(
        ckpt_path=str(ck / 'diffusion_models/triposplat_fp16.safetensors'),
        decoder_path=str(ck / 'vae/triposplat_vae_decoder_fp16.safetensors'),
        dinov3_path=str(ck / 'clip_vision/dino_v3_vit_h.safetensors'),
        flux2_vae_encoder_path=str(ck / 'vae/flux2-vae.safetensors'),
        rmbg_path=str(ck / 'background_removal/birefnet.safetensors'),
        device='cuda',
    )


def run_batch(manifest_path, out_dir, *, repo_dir='/workspace/asset-gpu/TripoSplat',
              ckpts_dir='/workspace/asset-gpu/cache/triposplat', steps=25, guidance_scale=3.0,
              shift=3.0, seed=42, render_size=768, counts=(32768, 131072), include_16k_pruned=True):
    """Run TripoSplat on every staged subject with a canonical front portrait."""
    manifest = json.loads(Path(manifest_path).read_text())
    stage_root = Path(manifest_path).parent
    out_root = Path(out_dir)
    out_root.mkdir(parents=True, exist_ok=True)

    t_load = time.time()
    pipe = load_pipeline(repo_dir, ckpts_dir)
    print(f'loaded TripoSplatPipeline in {time.time() - t_load:.1f}s', flush=True)

    summary = []
    for item in manifest:
        cid = item['id']
        sdir = stage_root / cid
        front_p = sdir / 'portraits/front.png'
        if not front_p.exists():
            print(f'WARN: skipping {cid} (missing portraits/front.png)', flush=True)
            continue

        subj = {
            'id': cid, 'kind': item['kind'], 'archetype': item['archetype'], 'focus_notes': item['focus_notes'],
            'transform': sdir / 'transform.json' if (sdir / 'transform.json').exists() else None,
            'surface_json': None,
            'check_data': sdir / 'heldout' if (sdir / 'heldout/views.json').exists() else None,
            'portraits': {k: sdir / 'portraits' / f'{k}.png' for k in ('front', 'back') if (sdir / 'portraits' / f'{k}.png').exists()},
            'clip_dirs': [],
        }

        t0 = time.time()
        gaussians, prepared = pipe.run(
            str(front_p),
            seed=seed,
            steps=steps,
            guidance_scale=guidance_scale,
            shift=shift,
            num_gaussians=list(counts),
            erode_radius=1,
            show_progress=False,
        )
        gen_s = time.time() - t0
        raw_dir = out_root / '_raw' / cid
        raw_dir.mkdir(parents=True, exist_ok=True)
        prepared.save(raw_dir / 'prepared.png')

        # Deterministic TripoSplat PLY (-Y up, +X front) -> bake frame (+Y up, +Z front)
        R_best = TRIPOSPLAT_TO_BAKE_R
        orient_info = {'orientation': 'opencv_ydown_yaw270'}
        print(f'TripoSplat {cid}: gen={gen_s:.1f}s orient={orient_info["orientation"]}', flush=True)

        for n_g, g_obj in zip(counts, gaussians):
            k_tag = f'{n_g // 1024}k'
            ply_p = raw_dir / f'triposplat_{n_g}.ply'
            if not ply_p.exists():
                g_obj.save_ply(str(ply_p))
            sp_raw = PIO.read_3dgs_ply(ply_p)
            sp_aligned = PIO.normalize_unit_height(PIO.transform_splat(sp_raw, R_best))
            sub_out = out_root / f'{cid}-triposplat-{k_tag}'
            npz_p = PIO.save_splat_npz(sp_aligned, sub_out / 'splat.npz')

            res = ES.evaluate_subject(
                {**subj, 'id': cid},
                npz_p, sub_out,
                label=f'triposplat-{k_tag}',
                render_size=render_size,
                run_critic=False,
                cpu_ok=False,
            )
            res['sota_meta'] = {
                'method': 'TripoSplat', 'model': 'VAST-AI/TripoSplat',
                'num_gaussians': n_g, 'gen_seconds': round(gen_s, 2), **orient_info,
            }
            (sub_out / 'benchmark_score.json').write_text(json.dumps(res, indent=2) + '\n')
            print(f'EVAL {cid} (triposplat-{k_tag}): heldout={res["heldout"]} geom={res["geometry_gt"]}', flush=True)
            summary.append({'subject': cid, 'variant': f'triposplat-{k_tag}', 'gen_s': round(gen_s, 2), 'orient': orient_info})

            # If subject's runtime target budget is 16k, also evaluate face-weighted 16k prune from 32k decode
            if include_16k_pruned and n_g == counts[0] and item.get('target_budget', 32000) <= 16000:
                sp_16k = PIO.prune_to_budget(sp_aligned, 16000, face_boost=2.5)
                sub_16 = out_root / f'{cid}-triposplat-16k'
                npz_16 = PIO.save_splat_npz(sp_16k, sub_16 / 'splat.npz')
                res16 = ES.evaluate_subject(
                    {**subj, 'id': cid},
                    npz_16, sub_16,
                    label='triposplat-16k-pruned',
                    render_size=render_size,
                    run_critic=False,
                    cpu_ok=False,
                )
                res16['sota_meta'] = {
                    'method': 'TripoSplat', 'model': 'VAST-AI/TripoSplat',
                    'num_gaussians': 16000, 'pruned_from': n_g, 'gen_seconds': round(gen_s, 2), **orient_info,
                }
                (sub_16 / 'benchmark_score.json').write_text(json.dumps(res16, indent=2) + '\n')
                print(f'EVAL {cid} (triposplat-16k-pruned): heldout={res16["heldout"]}', flush=True)

    (out_root / 'triposplat_run.json').write_text(json.dumps(summary, indent=2) + '\n')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('manifest', type=Path)
    ap.add_argument('out_dir', type=Path)
    ap.add_argument('--repo', default='/workspace/asset-gpu/TripoSplat')
    ap.add_argument('--ckpts', default='/workspace/asset-gpu/cache/triposplat')
    ap.add_argument('--steps', type=int, default=25)
    ap.add_argument('--size', type=int, default=768)
    ap.add_argument('--seed', type=int, default=42)
    a = ap.parse_args()
    run_batch(a.manifest, a.out_dir, repo_dir=a.repo, ckpts_dir=a.ckpts, steps=a.steps, render_size=a.size, seed=a.seed)


if __name__ == '__main__':
    main()
