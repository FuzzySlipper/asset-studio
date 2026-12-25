# Stage `cloth-drape` — Coupled Multi-Layer GPU Cloth Simulation (NeDO)

- **Kernel:** `workers/py/nedo_drape/nedo_drape.py` (Python + Apache-2.0 [zhojyu/nedo](https://github.com/zhojyu/nedo) + AMD ROCm Warp `1.15.0+rocm10.2.0` or CUDA Warp); `internal/pipelines/clothdrape/` (Go) is the stage wrapper.
- **Inputs:** `orbit/vdtm/proxy.glb`, `orbit/vdtm/parametric_parts.json`, and `parahuman.json` (used to export an un-culled posed `orbit/vdtm/cloth_collider.glb`).
- **Outputs:** Updates `orbit/vdtm/proxy.glb` in-place (saving an idempotent `orbit/vdtm/proxy_pre_nedo.glb` backup on first run), plus `orbit/vdtm/cloth_drape.json` and `orbit/vdtm/cloth_drape_proof.png`.
## In Parahuman Studio

The browser drafts and places the sewing panels with the TypeScript pattern solver. **Pattern · Settle with NeDO** sends the current pose and its full body collider to the Studio host, including panels in the unsaved sandbox. A new GNM concept fit in the Hub starts this automatically when there is a soft garment. The request uses temporary files and does not save the asset.

**NeDO · 120 steps** indicates a finished settlement. The tooltip identifies the worker device, fabric and iterations. Save the character to keep the settled vertices in `nedoDrape` alongside the recipe parameters. The editor, Motion Studio, GLB and proxy exports can then reapply the bind-space positions with the original UVs, skeleton and weights. **Reset drape** restores the initial pattern. Changing the body or cut can invalidate a settlement. Settle again or select **Use pattern** to explicitly discard an incompatible result. A failed settle is reported separately.

The tailored preset brings coat and waistcoat shoulders closer to the settled shirt before the final layer clearance and seam weld. Check both the shoulder seam and the shirt under the armhole in the saved pose. The seam gap measures welded edges. The layer penetration count separately estimates possible intersections between garments.

This is a single posed solve. For continuously animated cloth use the WebGPU Cloth Lab. The pipeline command below writes the VDTM proxy directly and remains a separate optional step.

## Setup (one-time on `den-agents` RX 9070)

```bash
workers/py/nedo_drape/setup_rocm.sh
```

Creates a gitignored venv at `workers/py/nedo_drape/.venv` sharing the host ROCm PyTorch (`2.13.0+rocm7.1`) and Triton (`3.7.1`) runtime, installs AMD's prebuilt `warp_lang-1.15.0+rocm10.2.0` wheel, clones `zhojyu/nedo` + its pretrained checkpoint (`checkpoints/2026-12-05.pt`), and applies the 3 ROCm 7.1 compatibility shims (`tile.h`, `tile_matmul_mma.h`, `fused.py` `libdevice`).

## Usage

```bash
# Refine all soft cloth layers in orbit/vdtm/proxy.glb (default tailored, 120 steps)
./bin/studio pipeline run <asset-dir> cloth-drape

# Heavier medieval wool drape (great for cloaks & winter tunics)
./bin/studio pipeline run <asset-dir> cloth-drape --fabric wool --steps 150

# Stiffer leather jerkin & trousers
./bin/studio pipeline run <asset-dir> cloth-drape --fabric leather
```

| Flag | Default | Effect |
|---|---|---|
| `--fabric` | `tailored` | Material preset: `tailored`, `linen`, `cotton`, `wool`, `leather`, or `silk` (controls density, membrane stiffness `tri_ke`/`tri_ka`, bending `edge_ke`, and friction). |
| `--steps N` | `120` | Physics steps at 150 Hz (`120` = `0.80 s` settle). |
| `--iters N` | `12` | NeDO learned-optimizer iterations per step. |
| `--damping F` | `2.0` | Velocity damping rate for clean quasi-static settle without oscillation. |
| `--strain-damping F` | per-fabric (`0.0015–0.0032 s`) | Rotation-invariant Rayleigh edge strain-rate damping (calms high-frequency flutter without air drag; `0` disables). |
| `--bodice-spring F` | per-fabric (`120 N/m` tailored, `0` loose) | Graded cubic-feathered AnimDrive bodice spring stiffness (Huber-capped at `4 N`) feathering smoothly to `0 N/m` into loose hems/skirts (`0` disables). |
| `--bodice-feather F` | `0.42` | Fraction of garment height from top anchor over which bodice springs cubic-feather to `0`. |
| `--no-collider` | `false` | Skip exporting un-culled `cloth_collider.glb` and collide against `body.skin` inside `proxy.glb`. |
| `--no-proof` | `false` | Skip rendering the before/after 3D proof PNG (`orbit/vdtm/cloth_drape_proof.png`). |

## How It Works

1. **Un-culled posed body collider:** Clothed `proxy.glb` culls hidden skin under tops/bottoms. The Go wrapper calls `parahuman.export_vdtm` with all outfit/hair params set to `none` in the exact same pose (`~0.55 s`) to produce a posed collider using the active body kernel (`cloth_collider.glb`).
2. **Welded simulation topology.** The worker uses sewn 3D rest geometry. It welds coincident UV splits and uses `renderToSim` to restore the render vertices. The editor sends a combined mesh with the complete, unmasked skin in the same coordinate system as the garments. Its report identifies this collider as `proxy.glb:body.skin`. The editor keeps the eight-weight pose transforms to take each solved point back to bind space.
3. **Garment-aware anchors, graded bodice springs & Rayleigh strain damping:** Waistbands (`bottom`), belt bands (`top`/`tabard`/`apron`), tucked boot cuffs (`bottom` inside `boots`), and neck clasps (`cloak`) are structurally pinned. Fitted garments (`tailored`, `wool`, `leather`) add graded cubic-feathered AnimDrive bodice springs (`--bodice-spring`, Huber-capped at `4 N`) and rotation-invariant Rayleigh edge strain damping (`--strain-damping`), matching Motion Studio's live `nedo-web-sim` Cloth Lab presets.
4. **In-place GLB update:** Only `POSITION` and recomputed welded `NORMAL` are rewritten in `proxy.glb` (zero bloat; UVs, 123-bone `JOINTS_0`/`WEIGHTS_0`, skeleton, and non-cloth parts stay intact). Matching `garment.*.cap` thickness rim rings follow their nearest cloth boundary displacements so hems and cuffs remain sealed.

## Measured Benchmarks (RX 9070 `gfx1201`, 2026-12-08)

- 3-layer high-quality outfit (`trousers + belted tunic + short cloak`, `8,373 verts / 15,736 tris`, `319` stitches, `120` steps @ `12` iters):
  - **Current TS XPBD (CPU):** `9.08 s`, `edge_p99 = 1.308`, `57` self-crossings on tunic.
  - **NeDO (`RX 9070` GPU, `cuda_graph=False`):** `5.38 s` (`44.8 ms/step`), `edge_p99 = 1.208`, crisp cascading cloak folds & waist pleats.

## Dev Log

- 2026-12-25: Study only, nothing landed. nedo-web-sim 0.7.0 (we already ship 0.6.0 in Cloth Lab, same 2026-12-05 checkpoint) can replace the Python kernel. The loose-cloth problems from the study above were run unchanged on the den-agents RX 9070 XT with no Python: hooded figure (37,457 verts, 220 steps, 12 iterations, f16) 14 s in headless Chromium 156 and 26 s in Node with the webgpu package, tunic (29,022 verts) 56 s in Node, all with other jobs on the machine. Both settle with 0 mm in the body, mean 6-10 mm from the Python result, and 35-38 cloth edges crossing cloth against 22-26. Set vtPairCapacity/eePairCapacity up front, since default buffers dropped pairs while growing. Per-triangle spare cloth has no public option and was written into private rest buffers. Not ported: bodice springs, shoulder seating, boot and belt clearance, layer order, cap rings. Browsers disable WebGPU on plain-HTTP LAN addresses, so the Studio host needs the Node path too. Scripts: gpu-lab nedo-drape-study/web-solver.
- 2026-12-25: Study only, nothing landed. NeDO output stays smooth because its rest shape is the pattern solver's finished drape, so there is no spare cloth to fold (GNM tunic, tailored: edge p99 1.000 to 1.016). Cutting the rest triangles 16-22% larger, ramped in over 90 steps, with one subdivision to 10 mm edges, linen bending x10-25, no bodice springs or Taubin pass, and the belt added as pinned cloth gave belt blousing, gathers and knee folds. It took 5-10 s on the 5090 for 57-76k triangles. Body depth was 0 mm on the tunic figure and up to 6 mm on a robed one (not traced). The fine tunic sits 0.97 mm mean, 3.6 mm p95 and 10.4 mm max from today's High mesh, so that mesh could carry the shape with a baked normal map. Motion and baking are untested. The prototype, with a hood, a mantle and rule-placed brushwork, is on gpu-lab in /srv/gpu-lab/workspace/nedo-drape-study (see its README). Separately, the NeDO venv on den-agents no longer imports numpy or torch: host_rocm_torch.pth points at the deleted /home/agent/comfyui-den-agents install.
- 2026-12-23: Tailored waistcoats and coats take up excess shoulder ease against the settled shirt, using averaged normals before final contact clearance. In the six-character Wandering portrait comparison, median distances from upper panel vertices to the closest shirt vertex fell from 24.5 to 14.0 mm for GNM Drover and 30.0 to 18.3 mm for GNM Trapper. These are fit proxies. Small layer contact flags remain after the 120-step NeDO solve.
- 2026-12-23: Long coats include boots in the initial clearance field. After NeDO, long hems clear both posed boot shafts and cloth contact checks exclude vertices orphaned by triangle masking. In the standing Trapper comparison the smallest sampled cuff clearances were 4.7 mm on GNM and 3.1 mm on MPFB2. These measurements cover a single pose.
- 2026-12-23: Relax the stretched shoulder rim of a sleeveless waistcoat and seat it against the shirt before NeDO pins the crest. In the 120-step Drover trial the GNM solver reported two remaining layer contacts beyond its penetration threshold and MPFB2 reported zero. Both reported zero body penetration depth.
- 2026-12-23: Relax stretched upper coat edges before computing rest lengths, seat the shoulders above the shirt and recheck changing nearest contacts after settling. In an offline walk comparison, all 12 GPU NeDO bakes completed 124 frames at 30 fps with 12 iterations per substep (180 Hz for coat outfits and 150 Hz otherwise). Keeping a long shirt fully prescribed removes its hem from cloth contact in a compacted solve. Freeing the hem below the belt stopped the large white breakthroughs at the Trapper's hip on both bases. The Studio settle command still produces a single pose.
- 2026-12-23: Added Hub NeDO settlement from an unsaved editor pose, inverse skinning to the original rig, saved recipe replay and ordered shoulder placement. Verified 12 Wandering outfits and 34 soft layers on the AMD GPU at 120 steps and 12 iterations. Scholar GNM median frontal gap to outer cloth at 67.5–74.5% height measured 20.5 mm previously, 13.9 after refit and recut, then 12.7 after NeDO. Three outfits retained some close inter-layer contacts, most on the Trapper coats.
- 2026-12-22: Cloth Lab now samples all eight Parahuman skin influences for body contacts and animated anchors. In a separate GPU NeDO playback study, prescribe animated pins before each step, use moving full-body colliders and retain velocity between frames. Simulate the skirt from the waistband. Keep the fitted coat and shirt attached above the waist and simulate the tails. Across 125 Botanist walk frames at 30 fps, the 99th percentile skirt edge length ratio fell from 3.27 with updated skinning to 1.07 with simulation (180 Hz, 12 iterations, edges over 5 mm). The CLI stage still settles a single pose.
- 2026-12-22: NeDO now filters singular rest triangles by actual welded area and reports collapsedTriangles per part while preserving the render topology. This allowed a coat with distinct coincident corners to settle. Coats clear the belt, tabards tuck underneath and skirt hems no longer inherit the boot cuff pins.
- 2026-12-17: Added normal-aware 27-cell UV-preserving Union-Find seam welding (0.0mm seam gap, blocks accidental collar/lapel flap welds), exact Bridson signed dihedral fold/pleat hinge energy + point-to-point tack energy, and signed-normal ordered multi-layer clearance (0=bottom < 1=top < 2=waistcoat/tabard/apron < 3=coat/cloak). RX 9070 GPU verified on pleated skirt (65->0 layer pens, 1.014 p99), open coat+collar (95->2 layer pens across torso & sleeves), and tunic+tabard (150->0 layer pens).
- 2026-12-13: Parahuman Studio Cloth Lab + baseline drape fixes: switched nedo_drape.py from packed TEXCOORD_0 rest metrics (which distorted packTwoPanelsV2 sub-regions by 0.57x-1.28x, pulling corsair trouser crotches and collapsing sorceress robe hems) to welded 3D sewn rest geometry; pinned full belt band (y0-4mm..y1+4mm) on tops; raised cloth_contact_radius to 4.5mm. Verified on amiga_corsair (2.11s GPU, edge_p99 1.016, 0.00mm depth), amiga_sorceress (2.19s GPU, edge_p99 1.029, 0.00mm depth), and amiga_vanguard (2.05s GPU, edge_p99 1.044, 0.00mm depth).
- 2026-12-13: Upgraded nedo_drape.py with hard-welded renderToSim topology (preserving flat 2D UV rest metrics), graded cubic-feathered AnimDrive bodice springs (--bodice-spring/--bodice-feather), rotation-invariant Rayleigh strain damping (--strain-damping), and coat/waistcoat/apron coverage; verified on RX 9070 mpfb-wayfarer (167 seams welded, 603 bodice springs, edgeP99 1.3975 -> 1.2232, bodyMaxDepth=2.69mm, 4.72s/60 steps).
- 2026-12-09: Added heavy/tight 'tailored' fabric preset (default: density 0.36, edge_ke 1e-3, 0.94 horizontal rest-scale, damping 3.2, gentle 2-pass Taubin crease relaxation) to eliminate baggy front waist poofs below belts; forwarded top-level gender/allowGenderGradient when exporting cloth_collider.glb.
- 2026-12-08: Added optional clothQuality override (parahuman, node-worker, parahuman-proxy --cloth-quality / parahuman.json) so quality=medium bodies (~18.2k skin tris instead of 70.5k) keep high-density NeDO cloth panels (~10.8k tris): smoke ranger dropped from 101,068 tris / 8.01 MB to 47,256 tris / 5.10 MB (-53.2% tris) with identical NeDO linen solve (2.10s GPU on RX 9070, edgeP99 1.317 -> 1.192, bodyMaxDepthMm 2.77mm).
- 2026-12-08: Verified end-to-end on male mpfb-soldier smoke ranger (jerkin + trousers + short cloak + belt + boots + scout armor, high LOD, 6,825 cloth verts / 12,734 tris): 1.99s GPU physics on RX 9070 (16.6 ms/step), edge_p99 1.309 -> 1.185, watertight welded medium-LOD body collider + smooth post-solve radial clearance over rigid belt/pauldrons (zero poke-through), byte-exact in-place GLB update (4,999,088 bytes).
- 2026-12-08: Initial `cloth-drape` stage wired (`internal/pipelines/clothdrape`, `workers/py/nedo_drape/nedo_drape.py`, `setup_rocm.sh`). Runs natively on RX 9070 (`gfx1201`) via AMD `warp_lang-1.15.0+rocm10.2.0` + `torch 2.13.0+rocm7.1` + `triton 3.7.1`.
