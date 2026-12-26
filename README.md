# Asset Studio

Modular, multi-project asset viewing, parametric authoring, CMS/review, and pipeline orchestration workbench built on **TypeScript + Go** (with optional Rust `crates/rvdtm` GPU batch baking and quarantined stateless `workers/py/` compute kernels).

Built to integrate directly with **[Rusty Tales](https://github.com/FuzzySlipper/rusty-tales)** — serving multi-project Hub overviews, active work/tasks, docs, review feeds, and live playtest tabs for Tales module repositories (`asset-studio.json`), alongside zero-server Web Component viewers embedded into `tales workbench`.

![Asset Studio Hub — Multi-project overview, active work, and Rusty Tales module editors](docs/images/asset-studio-hub.jpg)

## Workspace Layout

- `packages/` — Independently importable TypeScript packages (`@asset-studio/*`):
  - `core` — Universal schemas, `.rvdtm` / `rvdtm-engine-v1` / `.glb` parsers, ComfyUI PNG metadata extractor.
  - `viewer-core` — Unified `ViewportHandle`, in-process `CameraSync`, persistent WebGL pool, 2D overlay helpers.
  - `viewer-vdtm` — Zero-dependency WebGL2 Bone-Local VDTM + Face Fusion viewer (`.rvdtm` & `rvdtm-engine-v1`).
  - `viewer-mesh` — Three.js GLB viewer with persistent renderer, `AnimationMixer` clips, custom mesh loader hook, and 3D Socket Nudge Gizmo.
  - `viewer-splat` — PlayCanvas + `@viggle/splat-engine` + `spz-js` splat character viewer with bones overlay, cloth layers, matte core, finish shader, and callback-driven defect annotator.
  - `viewer-media` — 2D image compare/swipe, sprite player, 3×3 tileset & 2×2 wall-set seam testers, Web Audio sound-bank auditioner, video player, and spatial `<as-review-annotator>`.
  - `editor-voxel-kit` — Voxel Lab: 3D voxel model and prop editor with `.glb` and `prop_shapes` export, 1-bit surface relief painter, themes and grid tilesets seen in dressed rooms, tagged prop sets with breakable objects, and raking-light 3D previews of `voxel_kit` pieces and styles ([reference](docs/voxel-kit.md), [authoring guide](docs/voxel-authoring.md)).
  - `embed` — Dual-target esbuild pipeline emitting gitignored zero-importmap Web Component bundles (`dist/embed/*.bundle.mjs` + `*.css`).
- `cmd/studio` & `internal/` — Single static Go CLI & server (`studio`).
- `docs/` — Architecture notes and design records.

## Quick Start

```bash
pnpm install
pnpm test
pnpm build
go test ./...
go build -o bin/studio ./cmd/studio
```

### Project body libraries

Open **Universal Editors → Body Library** to approve bodies for a game, tune a custom variation and save it in the project. Studio includes 162 shared configurations. Use `studio parahuman bodies list --project DIR` to see the approved set and `studio parahuman bodies export --project DIR --out build/bodies` to bake it. The [body library guide](docs/parahuman/body-library.md) covers initial data preparation, an exact 30-body selection and runtime loading.

### Export Zero-Server Web Component Bundles

Sync self-contained bundles (zero Node/bundler or server needed) into any external project:

```bash
./bin/studio export-embed /path/to/consumer/vendor/asset-studio --only vdtm,mesh,media
```
