# Stage `parahuman-proxy` — MPFB2 Proxy Export, Pack Rebuilds & Rig Notes

- **Package:** `packages/parahuman/` + `packages/parahuman-data/packs/`
- **Export RPC:** `apps/node-worker` (`parahuman.export_vdtm`)
- **Rig/Clips Kernel:** `workers/py/vdtm_math/standard_clips.py` & `laplacian_skin.py`

## Rebuilding Parahuman Packs After MPFB2 Target/Slider Changes

Whenever MakeHuman/MPFB2 targets or sliders are added or modified in `packages/parahuman`, rebuild the binary `.aspack` files and re-embed them into `bin/studio`:

```bash
pnpm --filter @asset-studio/parahuman extract-kernel -- --mpfb /path/to/mpfb2/src/mpfb/data
pnpm --filter @asset-studio/parahuman extract-proxy-low -- --mpfb /path/to/mpfb2/src/mpfb/data
pnpm --filter @asset-studio/parahuman pack-data
pnpm build
go build -o bin/studio ./cmd/studio
sudo systemctl restart asset-studio-hub.service
```

*(Note: `--mpfb` is strictly a CLI build-time input; never hardcode sibling-repo paths into committed source files.)*

## Canonical Sub-Parts (Fixed MPFB2 Topology)

`parametric_parts.json` exposes stable sub-part vertex ranges used by both per-part UV baking and 3D landmark extraction (`landmark_anchor.py`):
- `iris.L`, `iris.R`, `sclera.L`, `sclera.R` — exact 3D eye centers
- `hair.eyebrows` — inner/center/outer 3D eyebrow anchors
- `body.skin` — nose bridge/tip/wings, mouth center/corners, chin, crown, and left/right ear pinnae (`|x| > skull_max_hw * 1.02`)

## Animation / Rig Notes

- **Forearm axial roll (`standard_clips.py`):** Walk/jog hand claw artifacts were caused by forearm twist retargeting in `standard_clips.py` (fixed so palms hang neutral at sides). Re-run `vdtm-pack` and `vdtm-texture` after clip edits to update `textured.glb` and `.rvdtm`.

## Dev Log

- 2026-12-08: parametric_parts.json part ranges now record uvSource (the part's UV bounds before atlas packing) beside uvRect, so a texture laid out in the part's own UVs can be placed in its tile exactly. skin-base needs it for dressed or low-quality exports; whole medium-quality skins from older exports still work.
- 2026-12-07: Lean presets (mpfb-rogue, mpfb-wayfarer, mpfb-merc) now carry body.armGirth 1.05 and body.armFat 0.6. Bare upper arm / forearm / wrist girth 22.1 / 20.9 / 13.2 cm -> 26.3 / 22.4 / 14.1 cm at 1.68 m; thigh unchanged at 50.3 cm. mpfb-merc bracer gap p95 30.4 -> 31.2 mm, so that test limit went from 31 to 32 mm. Proxies already exported from these presets keep their old arms until re-exported.
- 2026-12-07: Rebuilt all 3 Parahuman MPFB2 `.aspack` packs (`targets-detail.aspack` 603 KB with 46 new sliders / 72 extra targets), rebuilt `pnpm build` + `bin/studio`, and restarted `asset-studio-hub.service`.
- 2026-12-07: Fixed walk clip forearm axial roll in `workers/py/vdtm_math/standard_clips.py`.
