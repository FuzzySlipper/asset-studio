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
| `--erode-px` | `2` | Silhouette rim erosion before sampling (`4` recommended for H3 video turnarounds) |
| `--landmark-anchor` | `false` | Enable SAM 3.1 + Parahuman 3D TPS landmark locking + two-way isolated ear airbrush stencil (auto-loads `<asset-dir>/orbit/landmarks`) |
| `--landmark-masks-dir` | — | Explicit directory of `v{vi:03d}_{eyes,eyebrows,nose,mouth,ears}.png` SAM 3.1 masks (include back-3/4 `v007..v009`, `v015..v017` ear masks for full 360° ear isolation) |
| `--landmark-crop` | `384,16,640,272` | Head crop box `x0,y0,x1,y1` on 1024px views used for SAM 3.1 masks |
| `--no-isolate-ears` | `false` | Disable two-way 3D↔2D SAM 3.1 ear stencil when landmark anchoring |
| `--drop-parts` | `""` | Comma-separated mesh part names to strip from `textured.glb` while keeping `proxy.glb` intact for landmarks (recommended: `--drop-parts hair.eyebrows` on painted skin so eyebrows render flush on `body.skin`) |
| `--facepaint-image` | — | Arbitrary front face-paint portrait PNG transferred onto the 3D head via `SimilarityTPSWarp` |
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

- 2026-12-07: Installed Ming-Image-0.2-Design-Layer int8_bf16mix on gpu-lab (stock ComfyUI 13 nodes, ~95s/view @ 768px 9 layers). Parahuman 3D->2D bbox peeling cleanly isolated pauldrons, belt, bracers, jerkin, trousers, boots, and amodally restored forearms under bracers — dramatically outperforming SeeThrough for RPG wardrobe layers.
- 2026-12-07: Added 2-way 3D<->2D SAM 3.1 isolated ear stencil (19 views), overlap view color calibration, C-inf smooth blending (facing^7), coarse-to-fine harmonic crevice fill, and --drop-parts hair.eyebrows; eliminated ghost ear on skull, floating eyebrow cards, and blocky nose/lip/jaw patch steps.
- 2026-12-07: Wired `--landmark-anchor`, `--landmark-masks-dir`, `--facepaint-image`, and `--erode-px` into `uv_texture_bake.py` (`landmark_anchor.py`); updated live `vdtm_smoke_ranger/orbit/vdtm/bare_base_body.glb` with 13-view SAM 3.1 TPS anchoring + SH1 delighting.
- 2026-12-07: Implemented `--layer-isolated` SeeThrough airbrush bake (`layer_uv_bake.py`) and `--splat-reconcile` Stage 3+ bake (`splat_uv_reconcile.py`).
