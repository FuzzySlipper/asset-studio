# Stage `face-landmarks` — Find the Face's Features in Every View

- **Kernel:** `internal/pipelines/facelandmarks/` (Go), graph builder `internal/providers/comfy/sam3.go`; segmentation is SAM 3.1 on a lab ComfyUI
- **Inputs:** `orbit/bank/manifest.json` and its 1024 px views
- **Outputs:** `orbit/landmarks/v{NNN}_{eyes,eyebrows,nose,mouth,ears}.png` (512 px masks of the head crop), `orbit/landmarks/crops/`, `orbit/landmarks/landmarks_proof.png`, `orbit/landmarks/landmarks.json`
- **Optional,** but without it the face bakes misregistered: each turnaround view puts the eyes and mouth a few pixels away from where the mesh has them, and blending the views doubles them.

## What it is for

`vdtm-texture` warps each view so the art's eyes, brows, nose, mouth and ears land on the parahuman's (the landmark TPS in `workers/py/vdtm_math/landmark_anchor.py`). That warp needs to know where the features are in each painting. This stage finds them with SAM 3.1 text prompts and writes masks where the bake looks for them.

Once `orbit/landmarks/landmarks.json` exists, `vdtm-texture` anchors by itself, using the crop recorded there. `--no-landmark-anchor` turns that off for one bake.

## Usage

```bash
studio pipeline run <asset-dir> face-landmarks
studio pipeline run <asset-dir> vdtm-texture        # picks the masks up
```

| Flag | Default | Effect |
|---|---|---|
| `--crop x0,y0,x1,y1` | `384,16,640,272` | Head box on a 1024 px view. The orbit guide frames every figure to the same height, so this fits any adult body; check the proof before changing it. The bake reads the crop back from `landmarks.json`. |
| `--threshold N` | `0.30` | `SAM3_Detect` threshold. |
| `--comfy-url URL` | `$ASSET_STUDIO_COMFY_URL`, else gpu-lab | ComfyUI with `sam3.1_multiplex_fp16.safetensors`. |

Look at `orbit/landmarks/landmarks_proof.png`: every segmented crop with eyes red, brows yellow, nose green, mouth magenta and ears cyan. `landmarks.json` counts masks found and empty per feature.

## How it works

- Views within 90 degrees of the front get all five prompts; views within 135 degrees get `ears` only (an ear is still visible from behind at three-quarters); the back views get nothing. On a 24-view bank that is 13 face views and 19 ear views, 71 masks.
- Each head is cut from its view, flattened over mid grey (the cutout's transparent pixels carry no usable colour) and scaled to 512 px.
- One graph segments everything: one checkpoint load, one text encode per prompt, then `SAM3_Detect` -> `MaskToImage` -> `SaveImage` per view and prompt. Prompts are plural on purpose: singular `eye` / `ear` returns one side only on front views.
- Every run replaces `orbit/landmarks/` wholesale so masks from an earlier run never mix in.

## Dev Log

- 2026-12-09: New stage. Bald adventurer (rd-character-front@v2 seed 2, 24-view H3 bank): 71 masks on 19 views in 50 s on gpu-lab, none empty. vdtm-texture then warped 19 views, 10 anchors each on average, mean feature misalignment 10.47 px -> 0.09 px; doubled eyes, a split nose and a smeared mouth became one registered face. The face is still soft because the head is about 100 px wide in the bank views. Before this the masks for the ranger were made by hand and not kept.
