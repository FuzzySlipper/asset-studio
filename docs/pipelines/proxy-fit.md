# Stage `proxy-fit` — Fit Parahuman Sliders to the Turnaround

- **Kernel:** `internal/pipelines/proxyfit/` (Go: silhouette rasteriser, scorer, search) + `apps/node-worker` (`parahuman.export_vdtm` for every candidate, `parahuman.params` for slider ranges and the portrait stance)
- **Inputs:** `parahuman.json`, `orbit/guide/guide.json`, `orbit/bank/manifest.json` + `views/`
- **Outputs:** `orbit/fit/fit.json`, `orbit/fit/fit_overlay.png`, `orbit/fit/proxy.glb`, `orbit/fit/parametric_parts.json`
- **Optional.** Nothing depends on it; an asset that never runs it is unaffected.

## What it is for

The turnaround generator takes the character's build from the reference image, not from the depth guide. It keeps the proxy's pose and position but paints a bulkier or slimmer body than the proxy has. Baking that art onto the unfitted proxy crops whatever falls outside the mesh (16% of the art on the bare-body ranger) and leaves painted muscle on limbs of the wrong thickness.

This stage moves the body sliders, and the two arm angles of the portrait stance, until the proxy's silhouette matches the art's in every view, so the paint lands on a matching build. It is meant for a **bare base body** (bald, no outfit). On a clothed or haired proxy, hair and cloth set the silhouette and the fit will chase them.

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
| `--apply` | off | Writes the fitted slider values and arm angles into `parahuman.json`, replaces `orbit/vdtm/proxy.glb` + `parametric_parts.json`, and re-renders the guide with `orbit_guide.py --reuse-cameras`. The originals are saved once under `orbit/fit/prefit/`. |
| `--reg N` | `0.01` | Pull back towards the starting values. Raise it if the fit drifts on a noisy turnaround; `0` lets every slider go wherever overlap is best. |

After `--apply`, re-run `rig` and `vdtm-texture`. **Do not re-run `orbit-bank`**: a matched test (same reference, prompt and seed on both proxies) showed the generator paints the same build either way, and re-baking the existing views scored the same as a fresh turnaround (IoU 0.845 vs 0.848). `pipeline status` will flag `orbit-bank` stale after an apply because the guide was re-rendered; the cameras are unchanged, so the views are still registered.

## How the score works

Silhouettes are compared at 384 px (about 5 mm per pixel), per view, then averaged.

- **Position does not count, shape does.** Where the generator put a body part is not something a slider can fix, so the figure and each of three bands (head, torso, legs, split at the chin and hip joints) are compared at their own best offset within ±14 px.
- **Arms are kept out of the body terms.** The region around the starting proxy's arms is masked, because arm pose decides that part of the silhouette.
- **Two slider groups.** Body sliders are fitted with the arm term off. Arm sliders are fitted afterwards with the arm term on at full weight and almost no offset allowed (±3 px), because the bake does not shift views.
- **Arm angles are fitted with the arm sliders.** `pose.arms` (−20° to 10°) and `pose.forearms` (−15° to 15°) are the portrait stance's `arms` and `forearms` spread. The art usually draws a thicker arm with the same top edge as the proxy's, so the arm has to drop a little as it thickens; without the angles, thickening covers as much empty background above the arm as art below it. They are offered only when the recipe's pose is `portrait` or a spec built on it, and are reported in `fit.json` beside the sliders.
- **Search.** Coordinate descent: each slider is tried one step either way at 20%, 10% and 5% of its range, and a move is kept only if it beats a small threshold after the regulariser. About 265 proxy exports.

`fit.json` reports the terms before and after, and `overlap_before` / `overlap_after`: plain unshifted overlap with arms included, which is what the bake sees.

## Measured (bare-body ranger, 24 views, 2026-12-07)

| | Before | After |
|---|---|---|
| Unshifted silhouette IoU | 0.802 | 0.851 |
| Art with no mesh behind it | 16.3% | 9.1% |
| Mesh with no art in front | 4.9% | 7.0% |
| Upper arm width, front and back views (art 111 mm) | 76 mm | 108 mm |
| Forearm width (art 106 mm) | 71 mm | 102 mm |
| Upper arm girth | 26.6 cm | 35.6 cm |

26 sliders and both arm angles moved (`pose.arms` −5° → −8°, `pose.forearms` 0° → 4.5°); 265 exports; 137 s including `--apply`, which re-renders the 73-frame guide. The visible gain is in the legs, overall bulk and arms.

Before the arm angles and the full-weight arm term (same asset): IoU 0.843, 9.8% of the art cropped, upper arm 96 mm, forearm 94 mm.

## Gotchas

- **Judge by the overlay and the bake, not the score.** Silhouette overlap is a proxy for texture quality and can be gamed. Example: with the arm term switched on for body sliders, the search narrowed `body.shoulderWidth` to 0.89 to drag the arms towards the art, against art that plainly has broad shoulders. That is why the groups are split.
- **Arms start thin, and that is the base mesh, not the slider ranges.** MakeHuman's own average male has a 25.9 cm upper arm at 1.68 m, and its maximum-muscle target adds 1 cm; `body.muscle` therefore barely reaches the arms. The lean presets (`mpfb-wayfarer`, `mpfb-merc`, `mpfb-rogue`) started thinner still at 22.1 cm and now carry `body.armGirth` 1.05 and `body.armFat` 0.6, which puts them at 26.3 cm. The arm sliders span 9 to 50 cm, so the fit has the room; it only needs the arm term to count (it was weighted 0.2 and lost to the regulariser) and the arm free to drop.
- **Arms in three-quarter views stay a little thin.** The art's upper arms are deeper front to back than the fit settles on, and its back view sits about 10 px to one side, which no slider or angle should chase.
- **An applied fit can turn `pose` into an object.** `"pose": "portrait"` becomes `{"portrait": {"arms": -8, "forearms": 4.5}}`. `parahuman-proxy` reads either form.
- **Skull depth is not fitted.** The bare proxy's head is deeper at the back than the art's in side views and there is no slider for it in the fit.
- **Enclosed background counts as art.** The flood cutout leaves background trapped between an arm and the torso opaque, which shows as a red patch in three-quarter views of the overlay and inflates "art with no mesh behind it" slightly.
- **`parahuman.json` is required**, with the preset and params the proxy was exported with. A bare proxy exported straight through the RPC has none; write one first.
- **`--apply` rewrites `parahuman.json`** with keys in alphabetical order.
- Slider ranges come from the worker, so rebuild it (`pnpm build`) after changing `packages/parahuman/src/params.ts`.

## GNM in the character editor

With a Studio project open, choose **Parahuman → Ref Fit**. Add a standing front view, optionally a profile and portrait, select the clothing allowance and set the height and gender locks. **Fit GNM to concept** runs the existing CPU worker and packer on the Studio host. It uses the same Python environment and basis files as the standalone commands below. A portrait requires the head basis. The overlap score measures the projected silhouette, so a skirt or coat can lower the score even on a convincing fit.

The new identity starts at neutral shape offsets and keeps dress and color selections. Front-only fitting uses the visible center of the torso and upper-body coverage to constrain depth. A side view replaces this estimate. With soft garments, the Hub runs [NeDO](cloth-drape.md#in-parahuman-studio) after applying the fitted body. **Undo Fit** restores the previous parameters. **Save** in a project character writes a separate identity pack next to its recipe. The browser value includes the pack for hosts that pass recipes directly. Offline editors can supply a fit callback or use the existing slider fitter.

## Standalone GNM Body v4 concept fit

For a standing character in clothes, the separate PyTorch worker can estimate a GNM identity from a full-length front concept on a plain or transparent background. It writes A-pose and posed GLBs, a silhouette diagnostic and a fit JSON. It leaves the slider recipe and the editor's stock GNM pack alone. Run `workers/py/gnm_fit/setup.sh` once first.

```bash
workers/py/gnm_fit/.venv/bin/python workers/py/gnm_fit/fit_gnm_body.py \
  --image front.png --name example --out-dir fit --target-height 1.70 \
  --garment-slack tunic --gender neutral
```

Use the cached `~/.cache/gnm/models/v4_0/gnm_body.npz`. The optional face pass uses the GNM head and GLR/GMR models when available. Use `--no-face` to skip it. To package a character, follow [the Parahuman rig instructions](parahuman-proxy.md#gnm-body-v4). Both exports reconstruct the same GMR correction from the fit, including the blended neck.

- `--gender neutral|male|female` sets the initial build. The front fit uses shoulder width, upper-body coverage and visible gaps between the waist and sleeves. Chest depth and the shoulder-to-pelvis distance are estimates. A high belt does not mark the pelvis.
- `--skull-prior` defaults to `0.8` on a 0–1 scale. Small offsets remain, and larger offsets at the crown, rear and temples ease back toward the translated GNM template. The front transition starts above the brows. The fit JSON records the setting and before/after dimensions in model-space millimetres under `skull`. These are fitting diagnostics. Set the strength to `0` for unusual heads or adjust the head sliders manually after packing.
- `--garment-slack tight|skirt|tunic|cloak` sets the default inward allowance to 0.004, 0.008, 0.012 or 0.018 of stature, respectively. `--cloth-margin` overrides it. Use `skirt` to discount a long hem.
- For matched orthographic views add `--side-image side.png --side-facing left --ortho` (or `right` for a nose pointing right). The side silhouette replaces the front-only build assumptions.
- The overlay and `silhouetteIoU` compare projected triangles with the garment-adjusted mask. Older runs dilated isolated vertex samples, so rerasterize both meshes on the same grid for comparisons. A skirt or coat can give a low full-body overlap even if the body fits well underneath it.

## Dev Log

- 2026-12-23: Added a waist-depth term only for front-only GNM fitting. On the same three orthographic MPFB2 controls, mean absolute depth error at 60% height fell from 8.25 to 3.57 cm. The separate paired-view baseline was 1.53 cm. The Innkeeper still measures 7.50 cm deeper than the control target with front alone.
- 2026-12-22: Tested six Wandering identities on the Hub with one clothed front concept each and the recipe heights. All six fitted bodies had greater torso depth at 60% of standing height than their authored MPFB2 counterparts. In a separate recovery test, render the Drover, Innkeeper and Baker as clean orthographic MPFB2 silhouettes at 640 × 816 in the neutral pose. With tight allowance, fixed gender and height, and face fitting off, GNM mean absolute depth error at that level was 8.3 cm with front only and 1.5 cm with front plus matching left profile. The two-view Innkeeper was still 4.3 cm too narrow there. Also check garment placement separately. In the original concept comparison her belt center sat 20.5 cm lower on GNM than MPFB2 at 1.64 m stature.
- 2026-12-22: Studio Ref Fit can fit a GNM identity from a front view with optional side and portrait. Verified Botanist at 1.66 m with skirt allowance in Chromium, including undo, project save, reload in a fresh browser and an 8k export. Keep the gnm-fit-*.aspack beside parahuman.json.
- 2026-12-22: GNM fit and pack now share the scalp prior and GMR head transfer. Six Wandering and Dagger fits preserved the 5,646 facial and ear vertices within 0.001 mm at default sliders after reload at the requested height. Ranger eye-to-crown fell from 109.75 to 106.72 mm and Pilot upper head depth from 214.34 to 206.55 mm before stature scaling.
- On 2026-12-22 the standalone GNM worker switched to measured silhouette edges, separated face fitting from body shape and added shoulder, sleeve and torso cues. Across six Wandering and Dagger front concepts, mean absolute error in the width of the clothed outline at 73–80% of stature fell from 7.7 to 2.0 cm. We projected both sets of posed GLBs at 500 px against the original masks before garment erosion. Four paired orthographic controls improved from 73.6% to 86.5% silhouette IoU in front and from 72.6% to 76.9% in profile.
- 2026-12-09: bald_adventurer (mpfb-soldier start, lean overrides): IoU 0.832 -> 0.852, art off mesh 11.5% -> 8.0%, 551 s. --apply re-runs the whole fit instead of reusing orbit/fit/fit.json, so fit then apply costs about 19 min. The fit raised body.armFat 0.45 -> 0.75 and chestWidth 1.0 -> 1.06, likely matching sleeves and bracers in the silhouettes.
- 2026-12-07: Arms: the fit now also moves the portrait stance's arm angles (pose.arms, pose.forearms, reported by parahuman.params as stance) and weighs the arm term at 1.0 instead of 0.2. Bare-body ranger: upper arm width 76 -> 108 mm against the art's 111 (was 96 with the old fit), forearm 71 -> 102 against 106, unshifted IoU 0.843 -> 0.851, art off mesh 9.8% -> 9.1%, 265 exports. Diagnosis: thin arms come from the MakeHuman base data (average male upper arm 25.9 cm at 1.68 m, max-muscle target adds 1 cm) and the lean presets (22.1 cm), not from slider range (9 to 50 cm).
- 2026-12-07: Added the proxy-fit stage (Go fitter in internal/pipelines/proxyfit, orbit_guide.py --reuse-cameras, slider ranges from parahuman.params). Bare-body ranger: unshifted IoU 0.802 -> 0.843, art off mesh 16.3% -> 9.8%, 63 s; regenerating the turnaround on the fitted proxy adds nothing over re-baking (0.845 vs 0.848). Also fixed pipeline run so stage flags after <asset-dir> <stage-id> reach the stage.
