# Stage `orbit-bank` — Multi-View Turnarounds & Bare Base-Body Generation

- **Runner:** `internal/pipelines/registry.go` (`orbit-bank` stage) + `internal/pipelines/nb3_clay.go` (`--backend nb3-clay`) or remote `gpu-lab` ComfyUI (`http://192.168.1.20:8188`, default `--backend h3`)
- **Python Kernel (`nb3-clay`):** `workers/py/vdtm_math/clay_grids.py` (calibrated 1024px studio clay 2×2 grid rasterizer + alpha IoU splitter)
- **Outputs:** `<asset-dir>/orbit/bank/views/v_000.png..v_023.png` (H3) or `<asset-dir>/orbit/bank_nb3_clay/views/v_000.png..v_007.png` (NB3 Clay-Grid), `manifest.json`

## Direct Clay-Grid Turnaround (`--backend nb3-clay`, Recommended When Using Gemini API)

Skips MiniMax H3 video generation, RMBG-2.0 cutout, and SAM 3.1 landmark warping by painting calibrated grey clay renders of `orbit/vdtm/proxy.glb` directly with Nano Banana 3 (`gemini-api image`) in **2–3 chained `2K` RGBA calls**:

```bash
# 8 views (0°, 45°, 90°, ..., 315°) in 2 chained 2K calls (~55s total, mean IoU ~0.989, 0.1–1.1 px shift)
./bin/studio pipeline run <asset-dir> orbit-bank --backend nb3-clay

# 12 views (adds 20°, 110°, 200°, 290° via a 3rd chained call, ~85s) or 4K grids / custom concept
./bin/studio pipeline run <asset-dir> orbit-bank --backend nb3-clay --views 12 --image-size 4K --concept source.png

# Bake automatically picks orbit/bank_nb3_clay, tunes blend_power (24/16 for 8 views), and skips stale H3 landmarks
./bin/studio pipeline run <asset-dir> vdtm-texture --drop-parts hair.eyebrows
```

- **Why 2×2 grids + `--previous-interaction-id`:** Putting all 4 cardinal angles (`0°/90°/180°/270°`) in one attention pass keeps armor patina, straps, tunic folds, and skin tones 100% locked across sides without pose-pull, and chaining the 4 diagonal angles (`45°/135°/225°/315°`) via `--previous-interaction-id` preserves exact subject stability at 1/12th the API cost of 24 per-view calls.
- **Measured (`vdtm_smoke_ranger`, 8 views @ `2K`, 2 calls):** `55s` NB3 + `18.8s` bake = `74s` total; `IoU = 0.980–0.993`, `h_ratio = 1.0000`, shift `0.1–1.1 px`, `delight sh1_x = 0.005`, `seen_coverage = 73.4%`. Original `orbit/bank/` is left untouched (pass `--bank-dir orbit/bank` to revert to H3).

## Bare Base-Body Strategy (Layered Paint Foundation)

Painting a clothes-free, bald base skin map first on an un-culled Parahuman proxy produces far cleaner limb, neck, and face coherence than painting directly over hair/armor:

1. **Export un-culled bare proxy:** Call `apps/node-worker` RPC `parahuman.export_vdtm` with `outfit.*: "none"`, `outfit.shoes: "barefoot"`, `style.hairStyle: "bald"` (`~26,756` bare skin tris; clothed proxies cull chest/leg tris under garments).
2. **Generate bare front reference (`~13s` on `gpu-lab` via Qwen 2.1 i2i):** Strip clothes/armor/hair while preserving identity, pose, lighting, and painterly style.
3. **Generate 24-view turnaround (`~2 min` via 6-step `pika_h3_flex_ref2va` @ 1024px):** Depth-locked to `bare_proxy.glb`'s `orbit/guide/guide_depth.mp4`.
4. **Extract SAM 3.1 head/ear masks (`~28s` for 13 head views)** and bake with `uv_texture_bake.py --landmark-anchor --erode-px 4`.

## Proven Qwen 2.1 i2i ComfyUI Wiring (`gpu-lab:8188`)

- `UNETLoader("qwen_image_2.1_int8_convrot.safetensors", weight_dtype="default")`
- `CLIPLoader("qwen3vl_8b_int8_convrot.safetensors", type="qwen_image")`
- `VAELoader("qwen_image_2.1_vae_bf16.safetensors")`
- `TextEncodeQwenImage21(clip, vae, prompt, negative_prompt="", resolution=1024, "images.image_1": image)` → outputs `[0]=positive`, `[1]=negative`
- `KSampler(steps=25, cfg=1.0, sampler_name="euler", scheduler="simple", denoise=1.0)`
- **Speed:** `~13–18s` per 1024×1024 edit.
- **Gotchas:**
  - Do **NOT** load `qwen3.5_9b_qwen_image_2.1_pe_i2i` as CLIP (it is an optional LLM prompt rewriter and decodes as green/white noise if wired as CLIP).
  - Do **NOT** insert `ModelSamplingAuraFlow` on Qwen 2.1.

## Measured Turnaround Benchmark (Bare Skin)

| Route | Wall Time | UV Seen Cov | SeeThrough Needed? | Notes |
|---|---|---|---|---|
| 4-View QMA + SeeThrough (`base_skin_bake.py`) | ~6 min | 85.5% | Yes (4 views) | Good color calibration, but sparse limb angles and collar/side seams |
| **24-View 6-Step H3 @ 1024px + TPS** | **~2 min** | **91.7%** | **No** | Winner: 3× faster, full 360° limb coverage, clean `sh1_z=-0.017`, razor-sharp face/ears with `--landmark-anchor` |

## Dev Log

- 2026-12-09: Added --style-ref <path>[,<path2>] and style-grounded local-concept prompts to --backend nb3-clay so local GPU/LoRA concept art locks style & identity before NB3 adapts it onto the 3D clay proxy; recorded model/loras/style_refs/grid_prompts in orbit/bank_nb3_clay/meta.json.
- 2026-12-09: Added --backend nb3-clay (workers/py/vdtm_math/clay_grids.py + internal/pipelines/nb3_clay.go): renders calibrated 1024px studio clay 2x2 grids from proxy.glb and paints 8 or 12 views via chained Nano Banana 3 calls (--previous-interaction-id) in ~55s with IoU 0.980-0.993 and 0.1-1.1px shift; promoted onto live vdtm_smoke_ranger.
- 2026-12-07: Benchmarked 24-view 6-step `pika_h3_flex_ref2va` @ 1024px (~2 min, 91.7% cov) vs 4-view QMA + SeeThrough (~6 min, 85.5% cov); standardized on 24-view 6-step H3 + aligned `v_000` + `--landmark-anchor` for bare base-body skin.
