# Stage `proxy-fit` — Fit Parahuman Sliders to the Turnaround

- **Kernel:** `internal/pipelines/proxyfit/` (Go: silhouette rasteriser, scorer, search) + `apps/node-worker` (`parahuman.export_vdtm` for every candidate, `parahuman.params` for slider ranges)
- **Inputs:** `parahuman.json`, `orbit/guide/guide.json`, `orbit/bank/manifest.json` + `views/`
- **Outputs:** `orbit/fit/fit.json`, `orbit/fit/fit_overlay.png`, `orbit/fit/proxy.glb`, `orbit/fit/parametric_parts.json`
- **Optional.** Nothing depends on it; an asset that never runs it is unaffected.

## What it is for

The turnaround generator takes the character's build from the reference image, not from the depth guide. It keeps the proxy's pose and position but paints a bulkier or slimmer body than the proxy has. Baking that art onto the unfitted proxy crops whatever falls outside the mesh (16% of the art on the bare-body ranger) and leaves painted muscle on limbs of the wrong thickness.

This stage moves the body sliders until the proxy's silhouette matches the art's in every view, so the paint lands on a matching build. It is meant for a **bare base body** (bald, no outfit). On a clothed or haired proxy, hair and cloth set the silhouette and the fit will chase them.

## Usage

```bash
# Fit only: writes orbit/fit/ and changes nothing else
studio pipeline run <asset-dir> proxy-fit

# Fit and make the fitted proxy the asset's proxy
studio pipeline run <asset-dir> proxy-fit --apply
```

Look at `orbit/fit/fit_overlay.png` before applying: top row is before, bottom row after, for eight views. Grey is where art and proxy agree, red is art with no proxy behind it, blue is proxy with no art.

| Flag | Default | Effect |
|---|---|---|
| `--apply` | off | Writes the fitted slider values into `parahuman.json`, replaces `orbit/vdtm/proxy.glb` + `parametric_parts.json`, and re-renders the guide with `orbit_guide.py --reuse-cameras`. The originals are saved once under `orbit/fit/prefit/`. |
| `--reg N` | `0.01` | Pull back towards the starting values. Raise it if the fit drifts on a noisy turnaround; `0` lets every slider go wherever overlap is best. |

After `--apply`, re-run `rig` and `vdtm-texture`. **Do not re-run `orbit-bank`**: a matched test (same reference, prompt and seed on both proxies) showed the generator paints the same build either way, and re-baking the existing views scored the same as a fresh turnaround (IoU 0.845 vs 0.848). `pipeline status` will flag `orbit-bank` stale after an apply because the guide was re-rendered; the cameras are unchanged, so the views are still registered.

## How the score works

Silhouettes are compared at 384 px (about 5 mm per pixel), per view, then averaged.

- **Position does not count, shape does.** Where the generator put a body part is not something a slider can fix, so the figure and each of three bands (head, torso, legs, split at the chin and hip joints) are compared at their own best offset within ±14 px.
- **Arms are kept out of the body terms.** The region around the starting proxy's arms is masked, because arm pose decides that part of the silhouette.
- **Two slider groups.** Body sliders are fitted with the arm term off. Arm sliders are fitted afterwards with the arm term on and almost no offset allowed (±3 px), because the bake does not shift views.
- **Search.** Coordinate descent: each slider is tried one step either way at 20%, 10% and 5% of its range, and a move is kept only if it beats a small threshold after the regulariser. About 250 proxy exports.

`fit.json` reports the terms before and after, and `overlap_before` / `overlap_after`: plain unshifted overlap with arms included, which is what the bake sees.

## Measured (bare-body ranger, 24 views, 2026-12-07)

| | Before | After |
|---|---|---|
| Unshifted silhouette IoU | 0.802 | 0.843 |
| Art with no mesh behind it | 16.3% | 9.8% |
| Mesh with no art in front | 4.9% | 7.3% |

22 sliders moved; 253 exports; 63 s for the fit, about 50 s more for `--apply` to re-render the 73-frame guide. Overlap improved in all 24 views. The visible gain is in the legs and overall bulk.

## Gotchas

- **Judge by the overlay and the bake, not the score.** Silhouette overlap is a proxy for texture quality and can be gamed. Example: with the arm term switched on for body sliders, the search narrowed `body.shoulderWidth` to 0.89 to drag the arms towards the art, against art that plainly has broad shoulders. That is why the groups are split.
- **Arms do not improve much.** The art's arms are thicker than the proxy's and also hang lower. Thickening the proxy arm grows it where the art is not as much as where it is, so every arm slider at maximum lowers overlap. This is a pose (or asset) difference, not a slider-range problem.
- **Skull depth is not fitted.** The bare proxy's head is deeper at the back than the art's in side views and there is no slider for it in the fit.
- **Enclosed background counts as art.** The flood cutout leaves background trapped between an arm and the torso opaque, which shows as a red patch in three-quarter views of the overlay and inflates "art with no mesh behind it" slightly.
- **`parahuman.json` is required**, with the preset and params the proxy was exported with. A bare proxy exported straight through the RPC has none; write one first.
- **`--apply` rewrites `parahuman.json`** with keys in alphabetical order.
- Slider ranges come from the worker, so rebuild it (`pnpm build`) after changing `packages/parahuman/src/params.ts`.

## Dev Log

- 2026-12-07: Added the proxy-fit stage (Go fitter in internal/pipelines/proxyfit, orbit_guide.py --reuse-cameras, slider ranges from parahuman.params). Bare-body ranger: unshifted IoU 0.802 -> 0.843, art off mesh 16.3% -> 9.8%, 63 s; regenerating the turnaround on the fitted proxy adds nothing over re-baking (0.845 vs 0.848). Also fixed pipeline run so stage flags after <asset-dir> <stage-id> reach the stage.
