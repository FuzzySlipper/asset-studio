# Stage `vdtm-texture` — Canonical-UV Baking, Layer Airbrush & Landmark Anchoring

- **Kernel:** `workers/py/vdtm_math/uv_texture_bake.py`
- **Helper Kernels:**
  - `workers/py/vdtm_math/landmark_anchor.py` — 26 canonical 3D Parahuman anchors, SAM 3.1 2D pairing, `TPSLandmarkWarp`, `SimilarityTPSWarp`
  - `workers/py/vdtm_math/layer_uv_bake.py` — Layer-isolated airbrush stencil + SeeThrough decomposition
  - `workers/py/vdtm_math/splat_uv_reconcile.py` — Stage 3+ 3DGS-reconciled UV baking
  - `workers/py/vdtm_math/base_skin_bake.py` — 4-view QMA + SeeThrough bare-skin prototype (superseded by 24-view 6-step H3 + `--landmark-anchor`)
- **CLI Invocation:** `studio pipeline run <asset-dir> vdtm-texture [flags...]`

## Key CLI Flags (`uv_texture_bake.py`)

| Flag | Default | Purpose |
|---|---|---|
| `--size` | `2048` | Albedo UV atlas resolution |
| `--orm-size` | `1024` | ORM PBR map resolution |
| `--delight` | `0.78` | SH1 directional delighting strength `[0..1]` |
| `--bank-dir` | `orbit/bank_nb3_clay` → `orbit/bank_restyle` → `orbit/bank` | Orbit view bank to bake from (`manifest.json` + `views/`), absolute or relative to the asset. Automatically selects `orbit/bank_nb3_clay` when present (tuning blend power to `24/16` for 8-view or `40/24` for 12-view pixel-locked clay banks and skipping stale H3 SAM3 landmarks unless `--landmark-anchor` is forced); pass `--bank-dir orbit/bank` to bake from the original H3 views. |
| `--blend-power` | `300` | View blend sharpness below the neck: each view weighs `facing ** N`, a Gaussian over view angle about `1/sqrt(N)` radians wide. `7` is the old blend (3-5 views averaged per texel, brushwork smeared). |
| `--face-blend-power` | `40` | The same on the head, ramped in over the 8 cm below the head joint. Skin shows the views' differing light as patches from about `160`. `--blend-power 7 --face-blend-power 7` reproduces the old bake exactly. |
| `--erode-px` | `2` | Silhouette rim erosion before sampling (`4` recommended for H3 video turnarounds) |
| `--landmark-anchor` | on when `orbit/landmarks/landmarks.json` exists | Enable SAM 3.1 + Parahuman 3D TPS landmark locking + two-way isolated ear airbrush stencil (loads `<asset-dir>/orbit/landmarks`, written by the `face-landmarks` stage) |
| `--no-landmark-anchor` | `false` | Bake without landmark locking even when `face-landmarks` has run |
| `--landmark-masks-dir` | — | Explicit directory of `v{vi:03d}_{eyes,eyebrows,nose,mouth,ears}.png` SAM 3.1 masks (include back-3/4 `v007..v009`, `v015..v017` ear masks for full 360° ear isolation) |
| `--landmark-crop` | the crop in `landmarks.json`, else `384,16,640,272` | Head crop box `x0,y0,x1,y1` on 1024px views used for SAM 3.1 masks |
| `--no-isolate-ears` | `false` | Disable two-way 3D↔2D SAM 3.1 ear stencil when landmark anchoring |
| `--drop-parts` | `""` | Comma-separated mesh part names to strip from `textured.glb` while keeping `proxy.glb` intact for landmarks (recommended: `--drop-parts hair.eyebrows` on painted skin so eyebrows render flush on `body.skin`) |
| `--facepaint-image` | — | Arbitrary front face-paint portrait PNG transferred onto the 3D head via `SimilarityTPSWarp` |
| `--facepaint-feather` | `120` | Portrait pixels over which `--facepaint-image` fades in inside its own outline. Where the portrait's head is narrower than the mesh's, that outline lands on the temples; the old fixed 12 px left a hard seam there, and 240 fades into the eyes. |
| `--facepaint-view YAW IMAGE MASKS_DIR` | none | Extra portrait painted from another angle (repeatable), with its SAM 3.1 masks. YAW is approximate; positive shows the character's left side (nose toward image left). Pinned from the guide camera within `--facepaint-yaw-search` of YAW whose landmarks fit best. Works with or without `--facepaint-image`. |
| `--facepaint-yaw-search` | `20` | Degrees around each `--facepaint-view` YAW to search for the best-fitting camera (cameras with depth maps only, every 15 deg); 0 pins from YAW as given. |
| `--facepaint-view-power` | `20` | Where portraits overlap, each texel weights them by alpha * facing**power toward each one's camera: the most head-on portrait wins, with a soft hand-off. |
| `--facepaint-neck-fade` | `0.12` | Metres below the chin line over which face paint fades out down the neck (the old fixed fade was 0.045, ending at the jaw). |
| `--facepaint-body-fade` | `0.6` | With face paint, pull the baked skin's low-frequency tone to the painted skin's tone, keeping fine detail and leaving cloth-coloured skin (hue far from skin) alone. Full within 0.2 m of the neck joint, fading over this many metres; 0 turns it off. |
| `--facepaint-body-floor` | `0.6` | Share of that tone match kept beyond the fade (hands, legs). |
| `--facepaint-masks-dir` | image dir | SAM 3.1 masks for `--facepaint-image` (`{eyes,eyebrows,nose,mouth,ears}.png` or `wp_sam3_*.png`) |
| `--layer-isolated` | `false` | Layer-isolated airbrush stencil bake (body under clothes/hair first, then each clothing/hair layer) |
| `--seethrough-root` | `<asset>/orbit/seethrough` | Per-view SeeThrough decomposed layer directories (`v000/`, `v002/`, ...) |
| `--splat-reconcile` | `false` | Stage 3+ 3DGS-reconciled UV bake using `orbit/splat/splat_baked.npz` |

## SAM 3.1 ComfyUI Wiring (`gpu-lab:8188`)

- **Checkpoint:** `CheckpointLoaderSimple("sam3.1_multiplex_fp16.safetensors")`
- **Text Prompt:** `CLIPTextEncode(text=..., clip=["1", 1])`
- **Detector:** `SAM3_Detect(model=["1", 0], image=["2", 0], conditioning=..., threshold=0.30, refine_iterations=2, individual_masks=False)`
- **Speed:** `~2.1s/view` warm for all 5 prompts (`~28.4s` for all 13 head-facing views `v000..v006`, `v018..v023`).
- **Critical Gotchas:**
  1. **Use plural prompts:** `"eyes"`, `"eyebrows"`, `"nose"`, `"mouth"`, `"ears"`. Singular `"eye"` / `"ear"` only returns one side on front views.
  2. **Camera frame indexing:** `orbit/guide/guide.json` typically has **72** cameras (5° steps) while `orbit/bank/manifest.json` has **24** views (15° steps). Always resolve camera by `cams_by_frame[int(bank_view["frame"])]`, never by `vi`.
  3. **Occlusion & paint guards:**
     - Side profiles (`|yaw| > 50°`) omit `nose_bridge` (SAM's side-profile nose mask starts mid-bridge, not at the glabella) and pin `nose_tip` + `ear_{ctr,top,bot,back}`.
     - Front portrait matching rejects `nose_bridge` when `(st["top"].y - eye_mid_y) > 0.25 * inter_eye` so horizontal face-paint bands or glasses across the nose bridge never pull the warp upward.
  4. **Ear 3D anchor geometry:** Use `|x| > skull_max_hw * 1.02` (not `0.94 * p98`) so `ear_top`/`ear_back` stay strictly on the protruding pinna and never grab temple/occiput vertices.

## Ming-Image-0.2-Design-Layer ComfyUI Wiring (`gpu-lab:8188`)

Stock ComfyUI 0.46.0 (zero custom nodes) bbox-guided amodal RGBA layer decomposition — strictly better than SeeThrough for western RPG armor/garment isolation when driven by Parahuman 3D→2D projected `0–999` `xyxy` bounding boxes:

- **Weights (`StudioYebisu-ship-it/Ming-Image-0.2-Design-Layer-FineQuant-ComfyUI`, `int8_bf16mix`):**
  - `UNETLoader("ming_image_0.2_design_layer_yebisu_int8_bf16mix.safetensors", weight_dtype="default")` (`6.4G`)
  - `CLIPLoader("ming_image_0.2_ling_mini_2.0_layer_yebisu_int8_bf16mix.safetensors", type="lumina2")` (`15G` — layer-specific TE; never reuse 0.2-Design TE)
  - `VAELoader("ming_image_vae_bf16.safetensors")` (`243M` 4-channel RGBA VAE)
- **Graph (13 stock nodes):**
  - `ModelSamplingFlux(max_shift=1.15, base_shift=0.5, width=W, height=H)` → `KSampler(steps=12, cfg=2.0, euler, simple)`
  - `TextEncodeMingImageEdit(clip, vae, prompt, "images.image_1": scaled_img)` → `positive`; `ConditioningZeroOut` → `negative`
  - `EmptyQwenImageLayeredLatentImage(W, H, num_layers, 1)` → `KSampler` → `LatentCutToBatch(dim="t", slice_size=1)` → `VAEDecode` (outputs `00_composite` + `N` RGBA layers; strip `alpha <= 4` VAE background floor).
- **Speed & Benchmark (`vdtm_smoke_ranger` @ `768×768`, 9 layers on RTX 5090):** `~92–98s/view`. Cleanly peels `pauldrons`, `belt`, `bracers`, `jerkin`, `trousers`, and `boots` as standalone RGBA layers and amodally restores bare forearms under bracers (whereas SeeThrough glues pauldrons+arm+bracer into `handwear-l` and omits belt/pauldron splits).
- **Prompting Gotchas:**
  - Because `wig`'s 3D bbox encloses the head, separate `hair` from `face` explicitly (or split left/right boots when boxes overlap on 3/4 views).

## Non-Destructive Edit Stack (`texture_edits.json`) & View-Space CLI (`studio texture`)

Manual fixes and decals are recorded as replayable ops in `<asset-dir>/orbit/vdtm/texture_edits.json` (with masks/decals stored under `orbit/vdtm/edits/`). Every run of `uv_texture_bake.py` saves the pristine pre-edit atlas to `orbit/vdtm/texture_base.png` and **automatically replays all enabled ops in order** (pass `--skip-edits` to inspect the raw bake).

```bash
# 1. Render a calibrated view-space PNG + .cam.json (face|head|nose|mouth|ear_l|ear_r|body|x,y,z)
./bin/studio texture render-view <asset-dir> --target ear_l --out /tmp/ear.png

# 2. Project an edited view-space PNG back into UV (appends view_project op & repacks GLB)
./bin/studio texture project-view <asset-dir> --image /tmp/ear_fix.png --cam /tmp/ear.cam.json --feather 6 --note "Clean ear rim"

# 3. Stamp a Ming wet-tissue RGBA decal onto a canonical 3D Parahuman anchor (with optional L/R mirror)
./bin/studio texture stamp-decal <asset-dir> --image ear_l.png --anchor ear_l --mirror --note "Symmetric ears"

# 4. Smooth inside a painted 3D review mask (Blue=smooth, Green=protect)
./bin/studio texture smooth <asset-dir> --mask orbit/vdtm/review_mask.png --channel blue --mode harmonic --note "Jaw smooth"

# 5. Inspect / replay / undo / toggle ops on the edit line
./bin/studio texture edits list <asset-dir>
./bin/studio texture edits toggle <asset-dir> op-001
./bin/studio texture edits pop <asset-dir>
./bin/studio texture edits apply <asset-dir>
```

**Studio Hub 3D Review Paint:** In the catalog 3D mesh viewer (`<as-mesh-viewer>`), toggle **Smooth (Blue)**, **Flag Fix (Red)**, or **Protect (Green)** while orbiting to paint directly on the 3D surface. **Save Mask** writes `orbit/vdtm/review_mask.png` + `review_notes.json` (with 3D hit points, UVs, and camera states for agent rounds); **Apply Smooth** runs harmonic smoothing on Blue strokes (respecting Green protect), appends to `texture_edits.json`, and refreshes the live GLB.

## Measured Benchmarks (`vdtm_smoke_ranger`)

- **Multi-View TPS Landmark Locking (13 head views, equal-weight control vs TPS):**
  - Per-view anchor alignment: `3.3–11.5px -> 0.06–0.30px`
  - Head inter-view linear RGB RMS std: `0.06144 -> 0.05218` (**`-15.1%`** disagreement, `+3.0s` CPU overhead at 2048px)
  - Eliminates double eyebrows, ghosted eyes, split lips, and off-rim ear drift without manual front-face suppression hacks.
- **Unaligned Face-Paint Transfer (`+12%` zoom, `(+26,-22)px` shift, `+5.5°` tilt):**
  - `SimilarityTPSWarp` recovered scale & rotation (`-6.5°`) from 17 SAM 3.1 anchors and locked crimson/turquoise/white war-paint to **`0.27px`** residual error.
- **Layer-Isolated Airbrush (`--layer-isolated`, 4 SeeThrough views):**
  - Front PSNR `21.53 dB`; eliminates cross-layer bleed under wigs, pauldrons, and tunics.
- **Stage 3+ Splat-Reconciled UV (`--splat-reconcile`, 36 `gsplat` renders):**
  - Front `+0.22 dB`, coverage `85.7% -> 92.9%`.

## Dev Log

- 2026-12-09: Added adjustable asymmetric front/back necklines (outfit.neckline: crew|v-neck|slit|scoop|square|mandarin + outfit.neckWidth/neckDepth) in pattern-garments.ts + open collar rim handling in vdtm-export.ts; smoothed front stomach cloth lay in nedo_drape.py (narrow belt midline pin ring, 0.97 top rest_scale, hidden upper-trouser inward tuck + propagated top-over-bottom clearance); defaulted parahuman-proxy to hold hair.main and wardrobe.hair off during face/skin texturing (with --bake-hair opt-in); and added reusable wardrobe hair wig slot (hair/bob-wavy + hair/bob-wavy-amiga via BLIP-3D + 1-call NB3) with automatic hair-under-helmet crown tucking in attach_helmet.py.
- 2026-12-09: Added modular layered character texturing (cloth_paint.py procedural post-drape pixel-art fold/inseam/AO painter at $0, layer_texture.py isolated 1-call NB3 garment + standalone wardrobe GLB texturing + zero-bleed compose with --base-texture skin-base support and automatic .cap lining tint), fixed belt/leather-simple.glb inside-out strap winding & overlapping buckle UVs (seenPct 11.7% -> 72.8%, crisp brass buckle), added stale proxy_pre_nedo.glb refresh + recessed hem cap inward push + top-over-bottom clearance guard in nedo_drape.py, and wired reusable Garment Textures into Parahuman Studio's Outfit tab.
- 2026-12-09: Added orbit/bank_nb3_clay auto-detection in uv_texture_bake.py (auto blend_power 24/16 for 8-view or 40/24 for 12-view clay banks, skips stale H3 landmarks unless explicitly forced) and promoted the 2-call 8-view NB3 clay bake onto live vdtm_smoke_ranger (22.5s bake, sh1_x=0.005).
- 2026-12-09: Restyled bank experiment (bald_adventurer): Nano Banana 3 repainted all 24 orbit/bank views in the concept painting's brushwork (prompt: keep composition exactly, change only surface rendering; inputs view + source.png, plus the restyled front for consistency). Edits keep framing: 23/24 matched the original alpha at IoU 0.975-0.987 with 0 px edge shift on every 128 px tile, so the existing bake uses them unchanged. The one failure (15 deg view, given the restyled front as a third image, copied the front pose: IoU 0.77, 6-12 px shifts) passed on a retry without that image. Baking the restyled bank with the five face-paint portraits adds visible directional strokes on tunic, trousers and back of head and raises arm high-frequency detail ~27% (std 3.8 -> 4.8); the face is unchanged because the paint covers it. The baked-on torn sleeve over the upper-arm skin is still there (it comes from the bank's content, not style). 25 Gemini calls. Views saved in orbit/bank_restyle with their prompts and a README; the original orbit/bank is untouched. New --bank-dir flag: the bake uses orbit/bank_restyle automatically when it has a manifest.json, and --bank-dir orbit/bank restores the original views (byte-identical to the previous bake). The live bald_adventurer texture is now baked from the restyled views.
- 2026-12-09: Face-paint fade into the body (bald adventurer, five portraits). The neck fade now runs 0.12 m below the chin, smoothstepped (--facepaint-neck-fade; was a fixed 0.045 m ending at the jaw), so the portraits' painted neck and stubble reach the collar. New tone match (--facepaint-body-fade 0.6, --facepaint-body-floor 0.6): each skin texel's tone (blurred 24 texels) is pulled to the painted skin's median tone, keeping fine detail, at full strength within 0.2 m of the neck joint and fading to 60% on hands and legs. The baked arms were about half as bright as the painted skin. The match evens out forearm blotches and warms the back of the head and neck to match the face. Hue trust (exp(-(hue offset/0.45)^2)) leaves skin the bank painted with cloth colour (the torn sleeve on the upper arm) alone; without it that went pink. Tried first: a palette curve fitted where bank and paint overlap on the head. Its slopes collapsed to the 0.7 clamp (blurred bank noise drags a regression slope toward 0), and with gain only it came out at 1.10/1.04/1.04, invisible, because the gap is the bank's body skin being darker and blotchier than its head, not a palette shift. Still not addressed: arm brushwork is the bank's streaky pattern rather than painted strokes; restyling the bank views is the next lever. Defaults change face-paint output only; runs without face paint are untouched.
- 2026-12-09: Multi-view face paint (bald adventurer): new repeatable --facepaint-view YAW IMAGE MASKS_DIR pins extra portraits from side cameras. Four side views (+-45, +-90) were generated with Nano Banana 3 from the front portrait plus the concept (~20 s each, run in parallel) and segmented with SAM 3.1 (8 s each). A yaw-aware matcher pairs eyes/brows by order (a single component is the near one), the nose top and tip, the mouth, the near ear and the crown top; all four pinned at 0.8-0.9 px TPS error. Painted ears, temples, cheeks and jaw stubble now hold from -110 to +110 degrees, and the back of the head fades into the bank bake with no visible edge. Front-only output is byte-identical to before. Camera search: the 45 portraits fit the 30-degree camera best and the 90s fit 75. Forcing 45/90 looked the same but lost texels at the profiles (55k vs 70k) and fit worse (2.2 vs 0.8 px TPS), so --facepaint-yaw-search defaults to 20. Prompt lessons: say 'keep exactly the same expression as image 1' (a neutral side face put a different mouth in the cheek hand-off at 0 degrees). The generator paints temple veins on bald scalps, which render as a crack-like zigzag; a one-line Nano Banana edit removes them. Prompts and provenance are in face/facepaint.json.
- 2026-12-09: Face-paint seam (bald adventurer, Nano Banana portrait): the visible edge on the temples was the portrait's own head outline landing on the mesh with a 12 px fade (about 2 px on the mesh), not a colour mismatch. New --facepaint-feather (default 120 portrait px, smoothstep) turns it into a soft fade with the portrait's colour and contrast intact; 240 fades into the eyes. Tried and removed: gradient-domain (membrane) blending of the portrait into the baked head in UV space, matching blurred colour on the portrait's outer ring. It dragged eye and brow islands toward the bank's skin colour (a grey eye, flat drawn-on brows) and carried bank shadows in as blotches, and even restricted to skin it left the temple edge unchanged. Matching the portrait's mean/std to the bank skin also flattened the eyes.
- 2026-12-09: Generated face paint (prototype, bald adventurer): gemini-api image (Nano Banana 3, ~20 s, one call) painted a 2K straight-on, evenly lit portrait from source.png plus a head crop, holding likeness and the painterly style; SAM 3.1 masked its features (8 s); --facepaint-image/--facepaint-masks-dir pinned it with 19 anchors (similarity error 24.5 px -> TPS 1.0 px). The face goes from 100 px bank faces to a ~600 px source: eyes, brow furrows, wrinkles and lips come through at front and 3/4. Left: a tone seam where front-camera coverage fades at the temples and skull sides (those come from paler bank views) and a top-light hotspot on the scalp. Matching the portrait's mean/std to the bank skin softens the seam but flattens the eyes. Files in workspace/characters/bald_adventurer/face/.
- 2026-12-09: Sharper view blending. Weights now accumulate relative to each texel's strongest view (streaming log-sum-exp) and 'seen' uses the old facing^7 weighting, so sharp blends no longer underflow texels into the inpaint fill: before the fix, coverage fell from 85.7% at power 7 to 78% at 80 and 52% at 400; now it is 85.7% at every power, and power 7 is byte-identical to the old bake. New defaults --blend-power 300 (body) and --face-blend-power 40 (head, ramped over the 8 cm below the head joint). Bald adventurer, fine detail (mean |L - blur2px|) at 0/22/52 deg: 2.49/2.62/2.85 -> 4.04/4.21/4.31 (bank view 4.51); face 1.05 -> 1.34. Cloth stays clean to ~400 and splits into light and dark view patches by 1000; face skin shows patches from ~160. Bake time unchanged (~31-34 s). Restore the old blend with --blend-power 7 --face-blend-power 7.
- 2026-12-09: Landmark anchoring now switches on by itself when orbit/landmarks/landmarks.json exists (written by the new face-landmarks stage), and --landmark-crop defaults to the crop recorded there; --no-landmark-anchor opts out. Bald adventurer: 19 views warped, mean misalignment 10.47 px -> 0.09 px, bake 38 s (was 26 s without anchoring).
- 2026-12-09: Measured where detail is lost on a fresh character (workspace/characters/bald_adventurer, rd-character-front@v2 seed 2 -> H3 bank -> proxy-fit --apply -> default bake). Fine detail (mean |L - blur2px| over the figure, front view at matched framing): bank v000 4.51, mesh render 2.51. --delight 0 changes almost nothing (2.56; contrast std 29.0 -> 30.5), so delighting is not what flattens it. Sharpening the view weight from facing^7 to facing^40 (scratch copy, not committed) gives 3.20 and visibly crisper cloth folds, so blending across slightly misregistered views accounts for about a third of the loss. Without --landmark-anchor the face doubles eyes and mouth; no SAM 3.1 mask generator is checked in, the ranger's masks were made ad hoc.
- 2026-12-08: Fixed texture_edits.py ORM preservation (per-target bare_base_orm.png + in-place GLB image repack preventing 2x buffer bloat & metallic armor ORM overwrite on bare_base_body.glb), sharpened RGB review-mask channel isolation, added empty-channel guard on smooth, and fixed Studio Hub Apply Smooth to clear only Blue strokes while keeping Red/Green marks intact.
- 2026-12-08: Added non-destructive replayable edit stack (orbit/vdtm/texture_edits.json, auto-replayed by uv_texture_bake.py), studio texture CLI (render-view, project-view, stamp-decal, smooth, erase, edits), and Studio Hub 3D Review Paint overlay (Blue=Smooth, Red=Flag Fix, Green=Protect) in viewer-mesh.
- 2026-12-08: Prototyped Ming-Image-0.2 wet-tissue per-feature face & ear decals (768px zoomed front peel 76s + 512px side ear peel 9s, 5.5s CPU drape onto Parahuman 3D anchors with harmonic canvas erase + luminance-preserving border matching). Beats 19-view TPS on eye/iris crispness, nostrils, lips, and symmetric zero-wisp ears.
- 2026-12-07: Installed Ming-Image-0.2-Design-Layer int8_bf16mix on gpu-lab (stock ComfyUI 13 nodes, ~95s/view @ 768px 9 layers). Parahuman 3D->2D bbox peeling cleanly isolated pauldrons, belt, bracers, jerkin, trousers, boots, and amodally restored forearms under bracers — dramatically outperforming SeeThrough for RPG wardrobe layers.
- 2026-12-07: Added 2-way 3D<->2D SAM 3.1 isolated ear stencil (19 views), overlap view color calibration, C-inf smooth blending (facing^7), coarse-to-fine harmonic crevice fill, and --drop-parts hair.eyebrows; eliminated ghost ear on skull, floating eyebrow cards, and blocky nose/lip/jaw patch steps.
- 2026-12-07: Wired `--landmark-anchor`, `--landmark-masks-dir`, `--facepaint-image`, and `--erode-px` into `uv_texture_bake.py` (`landmark_anchor.py`); updated live `vdtm_smoke_ranger/orbit/vdtm/bare_base_body.glb` with 13-view SAM 3.1 TPS anchoring + SH1 delighting.
- 2026-12-07: Implemented `--layer-isolated` SeeThrough airbrush bake (`layer_uv_bake.py`) and `--splat-reconcile` Stage 3+ bake (`splat_uv_reconcile.py`).
