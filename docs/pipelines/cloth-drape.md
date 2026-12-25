# Stage `cloth-drape` — Settled Cloth (NeDO)

- **Kernel:** `packages/parahuman/src/cloth/` (TypeScript + Apache-2.0 [nedo-web-sim](https://github.com/scottstts/NeDO-Web-Sim), the NeDO learned optimizer on WebGPU). The same code runs in the browser and in the Node worker (`parahuman.settle_cloth`, `parahuman.settle_proxy`). `internal/pipelines/clothdrape/` (Go) is the stage wrapper.
- **Inputs:** `orbit/vdtm/proxy.glb`, `orbit/vdtm/parametric_parts.json`, and `parahuman.json` (used to export the bare body in the same pose, `orbit/vdtm/cloth_collider.glb`).
- **Outputs:** Updates `orbit/vdtm/proxy.glb` in place, plus `orbit/vdtm/cloth_drape.json` and `orbit/vdtm/cloth_drape_proof.png` (before above, after below). `orbit/vdtm/proxy_pre_nedo.glb` keeps the pattern as exported, so a second run starts from it. A new `parahuman-proxy` export replaces it.

There is nothing to install. The host needs a graphics card with a Vulkan, Metal or D3D12 driver.

## Two fits

- **Loose** (default) cuts the cloth larger than the pattern along and around each limb, then lets it out over the first 0.6 s. It gathers over a belt, bunches at elbows and knees and hangs in folds.
- **Fitted** keeps the pattern's own size and shape. It is the older look: smooth, tailored, with only small wrinkles.

## In Parahuman Studio

The browser drafts and places the sewing panels with the TypeScript pattern solver. Choose **Fit: Loose** or **Fit: Fitted**, then **Pattern · Settle cloth**. It settles the current pose, including panels in the unsaved sandbox. A new GNM concept fit in the Hub starts this automatically when there is a soft garment.

The solve runs in the browser when it has WebGPU. Browsers turn WebGPU off for plain `http://` pages on another machine, and there the Studio host settles the cloth instead. Neither saves the asset.

**Loose cloth · Settle again** (or **Fitted cloth**) indicates a finished settle. The tooltip names the graphics card, fabric and steps. Save the character to keep the settled vertices in `nedoDrape` alongside the recipe parameters. The editor, Motion Studio, GLB and proxy exports then reapply them in bind space with the original UVs, skeleton and weights. A loose garment is stored with its triangles split (`nedoDrape.subdivisions`), because folds need edges of about 1 cm. **Reset drape** restores the pattern. Changing the body or cut can invalidate a settle. Settle again or select **Use pattern** to discard an incompatible result.

This is a single posed solve. For continuously animated cloth use the WebGPU Cloth Lab. The command below writes the VDTM proxy directly and is a separate optional step. It refuses a character whose cloth was already settled in Studio, because its proxy was exported with that cloth.

## Usage

```bash
# Settle every soft garment in orbit/vdtm/proxy.glb as loose linen
./bin/studio pipeline run <asset-dir> cloth-drape

# Heavier wool with less spare cloth
./bin/studio pipeline run <asset-dir> cloth-drape --fabric wool --looseness 0.6

# Smooth tailored cloth
./bin/studio pipeline run <asset-dir> cloth-drape --fit fitted
```

| Flag | Default | Effect |
|---|---|---|
| `--fit` | `loose` | `loose` or `fitted`, see above. |
| `--looseness F` | `1` | How much spare cloth a loose fit gets, from `0` (none) to `2`. |
| `--fabric` | `linen` loose, `tailored` fitted | `tailored`, `linen`, `cotton`, `wool`, `leather` or `silk`: weight, stretch, bending and friction. |
| `--steps N` | `440` loose, `760` loose with a coat or cloak, `120` fitted | Physics steps, at 300 Hz loose and 150 Hz fitted. Long outerwear is still swinging at 440. |
| `--iters N` | `5` loose, `12` fitted | NeDO iterations per step. More is not better for loose cloth: the network's errors add up to a steady sideways push, and at 12 a free skirt swings 9 cm aside. |
| `--damping F` | `2.0` (`3.2` fitted tailored) | Velocity damping. |
| `--strain-damping F` | `0` loose, per fabric fitted | Edge strain-rate damping, which calms flutter without air drag. |
| `--bodice-spring F` | `0` loose, per fabric fitted | Springs that hold a bodice to its pattern and fade out into the skirts, in N/m. |
| `--bodice-feather F` | `0.42` | Fraction of the garment's height over which bodice springs fade out. |
| `--layer-clearance-mm F` | `7` | Gap kept between garments after the solve, at least 3. |
| `--fold-stiffness F`, `--tack-stiffness F` | `1` | Scale sewn folds and tacks. |
| `--no-preserve-folds` | off | Ignore sewn folds. |
| `--no-collider` | off | Collide with the skin inside `proxy.glb`, which is cut away under clothes. |
| `--no-proof` | off | Skip the before/after picture. |

## How It Works

1. **Bare body.** Clothed proxies have the skin under tops and bottoms cut away. The stage exports the same body in the same pose with nothing on. The editor sends its complete skin directly.
2. **Tailoring** (`tailoring.ts`). Coat and waistcoat shoulders are seated on the shirt, long hems are moved outside the boots and each layer is cleared off the one beneath. Contact keeps cloth on the side it starts on, so this happens before the solve.
3. **Spare cloth** (`loose.ts`). A field between the neckline or waistband and the hems and cuffs gives each triangle an "along" and "around" direction. Its rest shape is enlarged in both. nedo-web-sim has no public call for this, so `solver.ts` writes the library's rest buffers. It checks that they exist and fails with a clear message if an upgrade moves them. Keep the version pinned.
4. **Solve** (`solver.ts`). All layers settle together over the body. A belt and nearby boots join as cloth that never moves. Outerwear and tabards meet the outer faces of a cuirass or pauldrons the way they meet the body, except beside inner cloth that is free to move. Cloth beneath a plate is held still. Bracers and greaves are not collided with.
5. **Finish** (`settle.ts`). Layers are cleared again, seams closed and hem linings turned with the cloth they are sewn to.

The report counts what is left: `bodyMaxDepthMm` before the finishing passes, `layerPenetrationsAfter` and `layerMaxPenMmAfter` between garments, and `droppedContacts` when a contact buffer overflowed (should be 0).

The batch stage keeps `proxy.glb`'s vertex count and order for the texture and rig stages, and takes its normals from the finer cloth. The Studio mesh shows folds more sharply.

## Tailored pieces

Collars, lapels, turned cuffs, pocket flaps and buttons are not cloth in the solve. They are thin slabs cut on a garment's flat pattern after it has settled (`pieces.ts`, `tailor.ts`), so they lie on the folds, roll at the edge and never fall into the coat.

- **Turn them on** with the Tailoring parameters: `outfit.lapels` (`notched`, `peak`, `shawl`, `none`, or `soft` for the older one-piece collar), `outfit.facing`, `outfit.breast`, `outfit.buttons`, `outfit.cuffs`, `outfit.pockets`, and `outfit.neckline` (`standing` or `turndown`) for shirts. `soft` is the default, so existing characters do not change.
- **A waistcoat under a coat** is a garment of its own: `outfit.waistcoat` (`single` or `double`) with its own `outfit.waistcoatColor`, `outfit.waistcoatLapels` and `outfit.waistcoatButtons`. It goes between the shirt and any coat, cloak, tabard or apron, or shows by itself without one. Its fronts are drafted to meet, settle as a seam (`closure`, passed on as `seamPairs`) and get a lap strip over them, and the shirt ends above its hem. Pocket flaps follow `outfit.pockets`. The older `outfit.cloak: 'waistcoat'` is a separate, open garment, and wearing it ignores `outfit.waistcoat`.
- **Pieces are cut from the inside out**: shirt, waistcoat, coat. The coat is let out over the waistcoat's collar and flaps, which it never met while it settled.
- **Meshes** are `garment.<name>.pieces`, `.facing` and `.buttons`. Each point follows the cloth it lies on: it mixes the skin weights of the three garment points under it.
- **They are cut again** when a drape is applied or reset. Which lapel, button or pocket is chosen is not part of the drape's `source`, so changing it does not make a saved drape stale. Going from `soft` to a cut lapel does, because the coat is drafted differently.
- **The neck edge is held** during the settle for garments that carry a cut collar (`holdNeck`, also written to `parametric_parts.json`), and pressed onto one smooth line under it.
- **From the command line** the pieces in `proxy.glb` ride along with their garment.
- Only the free edges of panels are sewn together. Settling can squeeze two other points to the same place, and joining those once broke the neck edge and lost the collar.

## Dev Log

- 2026-12-25: A waistcoat can be worn under a coat (outfit.waistcoat): closed fronts settled as a seam, with a lap, lapels and buttons of its own. Loose cloth now settles at 300 Hz with 5 NeDO iterations, the library's own advice, in place of 150 Hz with 12. The solver has a small sideways push that grows with iterations: at 12 a free skirt ended 92-105 mm to one side, and a mirrored figure leaned the same way, so it was not the clothes. It ends 13-26 mm off now, with the same stretch (edge p99 1.26 against 1.25). This probably also explains the long cloak that settled swept aside (not retested). Garments are split to the edge length nearest 13 mm: a coat just over the old limit was split twice, to 41,000 points, stretched (p99 1.53) and let forearms and boots through; split once it takes 28 s in place of 48 s and p99 is 1.16. The proxy keeps its coarse triangles, so they are now lifted wherever the body would cut through them. Known: a hairline of waistcoat can show at the coat collar in a medium-quality proxy.
- 2026-12-25: Tailored pieces: collars, lapels (notched, peak, shawl), turned cuffs, pocket flaps, buttons and two shirt collars are cut as thin slabs on the settled garment instead of being draped, and recut whenever a drape is applied. Two full outfits (frock coat, shirt and trousers; long coat, blouse and long skirt) settled in 132 s and 153 s side by side on den-agents at a load average near 100, about 70 s each when run earlier. Fixed on the way: a seam weld by position also joined inner points that settling had squeezed together, which broke the neck edge and lost the collar; seams now join only free panel edges. Pieces in proxy.glb ride with their garment and get no cloth constraints. A GNM character with every piece turned on was exported and settled through `studio pipeline run` too (160 steps, no layer penetrations left). That run showed two faults, now fixed: the exporter capped the shirt collar like an open sleeve end, and did not pass `holdNeck`, so the collars crumpled.
- 2026-12-25: Replaced the Python NeDO kernel with nedo-web-sim 0.7.0 in packages/parahuman/src/cloth, run by the browser and by the Node worker (webgpu 0.6.2, Dawn). Loose cloth is the new default; --fit fitted keeps the earlier tailored look. Measured on the den-agents RX 9070 XT at a load average of 50-100: ranger tunic and trousers (17,882 verts, 220 steps) 27.5 s in Chromium, 42 s through the Studio host, 48 s as a batch stage. Belted tunic 53 s, coat 76 s and cloak 81 s (380 steps) in the worker. All 11 loose outfits ended with 0 layer overlaps, no dropped contacts and at most 0.28 mm in the body. Fitted coat and tunic took 15-17 s with 2 and 0 overlaps (1.4 mm at most). Known faults: a coat over pauldrons shows a small plate patch at the back of the shoulder and bracers through the sleeves, and a long cloak can settle swept to one side. Two runs differ slightly because the GPU sums contacts in no fixed order. The GNM fit has its own environment now (workers/py/gnm_fit/setup.sh).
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
