# Stage `orbit-bank` — Multi-View Turnarounds & Bare Base-Body Generation

- **Runner:** `internal/pipelines/registry.go` (`orbit-bank` stage) + remote `gpu-lab` ComfyUI (`http://192.168.1.20:8188`)
- **Outputs:** `<asset-dir>/orbit/bank/views/v_000.png..v_023.png`, `manifest.json`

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

- 2026-12-07: Benchmarked 24-view 6-step `pika_h3_flex_ref2va` @ 1024px (~2 min, 91.7% cov) vs 4-view QMA + SeeThrough (~6 min, 85.5% cov); standardized on 24-view 6-step H3 + aligned `v_000` + `--landmark-anchor` for bare base-body skin.
