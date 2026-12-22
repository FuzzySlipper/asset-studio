# Stage: `splat-bake` — Selective Hybrid 2K Body + 3K BBSplat Accent Bake (Green Happy Path)

**Canonical Green Happy Path (Part 2 of 3).** Produces a sealed, relightable, zero-halo **Selective Hybrid** character (`50K` 2K PBR body mesh + `3,072 × 16×16` direct-trained BBSplat accent cards) in ~6–8 minutes on a single Colab T4.

> **Retired / Do Not Use:** Never train a 400k 3DGS teacher and one-shot prune down to 16k/32k (`PUP-3DGS` regresses `-4 dB` and tears backs/shields), and never train splats on `gpu-lab` (ComfyUI-only).

## Representation Split (`hair-and-hem`)

| Component | Surface Share | How It's Built | Runtime Purpose |
|---|---:|---|---|
| **2K PBR Body Mesh** (`body_mesh.npz` + `body_albedo.png`) | ~82–92% tris | Local Open3D `body_mesh_bake --preset hair-and-hem --tex-size 2048` (auto UV overlap check, micro-floater strip, seam weld, foreground-occluder depth-discontinuity guard, welded geodesic harmonic unseen-texel fill, softer `p=18` view feathering, Voronoi gutter bleed) | Razor-sharp face, hands, skin, leather, armor, boots, draped robes; exact depth (`1.6 mm`) and smooth relightable normals (`0.4°`) with zero inner-limb/under-chin air-gap color bleed |
| **3K BBSplat Accents** (`accent_model_exact.npz`) | ~8–18% tris | Direct-trained `3,072 × 16×16` textured alpha-masked billboard cards (`5,000` steps on Colab T4) composited with depth test over the slightly recessed (`0.55%`) accent zones | Wispy hair, beards, fur collars, ragged hems, bandana tails, soft organic edges with zero polygonal card look |

## Route 2: Non-Humanoid Creatures & Legacy Unwelded Meshes

For non-humanoid creatures or legacy Meshy scaffolds without semantic body/accent separation, train **Direct Budgeted BBSplat** (`6,144 × 16×16`, `7,000` steps) directly at budget (`workers/py/bbsplat/bbsplat_gsplat/train.py`) with `--quad-bound 1.0 --clamp-rgb --bbox-crop --bilagrid --robust-loss spotless --face-view-weight 2.5 --max-scale 0.14 --max-aniso 6.0`.

## Canonical Commands

```bash
PY=.runtime/tools/splat-mesh/bin/python

# 1) Local 2K PBR body bake + accent partition (~25s on CPU)
PYTHONPATH=workers/py/bbsplat $PY -m bbsplat_gsplat.body_mesh_bake \
  --scaffold CHAR_DIR/03-meshy/model.glb \
  --transform CHAR_DIR/work/RID/A/bound/score/transform.json \
  --data CHAR_DIR/work/RID/A/bake/pv-data \
  --out CHAR_DIR/05-colab/hybrid-body \
  --preset hair-and-hem \
  --tex-size 2048

# 2) Colab T4 Selective Hybrid 3K accent training + held-out eval (~7-8m, auto-stops session on exit)
bash workers/py/gsplat_suite/hosts/colab/run_humanoid_trial.sh \
  --subject npc-NNN \
  --train-data CHAR_DIR/work/RID/A/bake/pv-data \
  --heldout-data CHAR_DIR/work/RID/A/painted/check-data \
  --hybrid-body CHAR_DIR/05-colab/hybrid-body \
  --portraits CHAR_DIR/05-colab/portraits \
  --transform CHAR_DIR/work/RID/A/bound/score/transform.json \
  --out CHAR_DIR/05-colab/results \
  --gpu T4 --session npc-NNN-hybrid --accent-cap 3072 --hybrid-steps 5000 --hybrid-only
```

## Guardrails & Quality Gates

- **Colab concurrency:** Max **1 active Colab GPU session** at a time. `run_humanoid_trial.sh` enforces a `trap cleanup EXIT` credits guard (`colab stop`) and restores cached prebuilt `gsplat` + `_bbsplat_gsplat_C` wheels automatically.
- **Post-bake inspection:** Always inspect `results/selective-hybrid/eval/critic_sheet.png` and `benchmark_score.json` before rigging. Target `halo_spill_rate < 0.01`, `alpha_hole_rate < 0.005`, `dinov2_cos > 0.92`, and crisp 0°/35° face close-ups.

## Dev Log

- **2026-12-22:** Upgraded `body_mesh_bake.py` with systemic inner-limb / crease bleed & jagged-seam prevention: (1) screen-space foreground-occluder depth-discontinuity guard (`occ_margin_px=12`, `occ_depth_drop_frac=0.013`) rejecting silhouette-drift smear past hanging shawls, arms, belts, and chins; (2) welded geodesic harmonic diffusion (`_geodesic_harmonic_fill`) replacing air-gap-jumping 3D `cKDTree` unseen fill; (3) softer view feathering (`body_blend_power=18.0`) + grazing-crease blending. Verified on `npc-146` and `npc-241` (`~29%` grazing occluder samples rejected cleanly, automatically wiping out `npc-241` belt/tunic slashes, `npc-146` under-chin grey wedge, and dark sleeve blotch).
- **2026-12-21:** Fixed `body_mesh_bake.py` unseen-texel `cKDTree` `NameError` (`pos` → `pts`) and verified zero-halo Colab T4 bakes on `npc-156` (`23.48 dB` PSNR, `0.9794` silhouette IoU, `0.0015` halo spill) and `npc-340` (`0.006` halo spill, museum-grade face/beard/bandana). Locked Selective Hybrid `2K + 3,072×16×16` as canonical `splat-bake` green path.
