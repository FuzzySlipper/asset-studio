# Asset Studio — Agent Guidelines

## Architecture Rules

1. **Two primary languages: TypeScript + Go.**
   - **TypeScript (`packages/`, `apps/`)**: All browser viewers, Web Components, editors, UI shell, `@asset-studio/parahuman` (MPFB2-only), and `@asset-studio/proc-mesh` (distinct non-humanoid procedural geometry).
   - **Go (`cmd/`, `internal/`)**: Unified CLI (`studio`, `--json` on every command), dual-mode HTTP/SSE server (`studio serve` & `studio serve --hub`), catalog/provenance, pure-Go SQLite stores, atomic PackStore, DAG scheduler, ComfyUI/Meshy/Tripo/remote providers, and 2D/format utilities.
   - **Optional Rust (`crates/rvdtm`)**: Native `wgpu` headless batch baker; never required to build or run Go/TS studio or viewers.
   - **Quarantined Python (`workers/py/`)**: Strictly stateless, typed-I/O compute kernels for ML/DCC ecosystems (`gsplat`/PyTorch/Solv3R, minimal headless Blender `bpy`, `scipy` sparse math). No CMS, CLI wrappers, HTTP orchestration, or script sprawl in Python.

2. **Zero-server embedding invariant.**
   - Every `packages/viewer-*` and `packages/editor-*` package must work with zero running `studio` server, zero hardcoded `../api/` or `../media/` URLs, and zero `<script type="importmap">` dependencies when built through `packages/embed`.
   - External non-Node consumers receive bundles via `studio export-embed <target>`.

3. **Zero sibling-repo path dependencies.**
   - Never hardcode paths into `../puppet-studio`, `../asset-pipeline`, `../experiments/rusty-human`, etc. (Host-level `asset-resources` on `PATH` is the only external system lock utility.)

## Verification Commands

```bash
pnpm typecheck
pnpm test
pnpm build
go test ./...
go build -o bin/studio ./cmd/studio
```
