# Asset Studio — Agent Guidelines

## Architecture Rules

1. **Two primary languages: TypeScript + Go.**
   - **TypeScript (`packages/`, `apps/`)**: All browser viewers, Web Components, editors, UI shell, `@asset-studio/parahuman` (swappable `BodyKernel`s: MetaHuman recommended default, plus GNM Body v4 and MPFB2 fallback), `@asset-studio/paracritter` (species-pluggable creature framework), `@asset-studio/parabot` (modular robot & exoskeleton bug framework), and `@asset-studio/proc-mesh` (distinct non-humanoid procedural geometry).
   - **Go (`cmd/`, `internal/`)**: Unified CLI (`studio`, `--json` on every command), dual-mode HTTP/SSE server (`studio serve` & `studio serve --hub`), catalog/provenance, pure-Go SQLite stores, atomic PackStore, DAG scheduler, ComfyUI/Meshy/Tripo/remote providers, and 2D/format utilities.
   - **Optional Rust (`crates/rvdtm`)**: Native `wgpu` headless batch baker; never required to build or run Go/TS studio or viewers.
   - **Quarantined Python (`workers/py/`)**: Strictly stateless, typed-I/O compute kernels for ML/DCC ecosystems (`gsplat`/PyTorch/Solv3R, minimal headless Blender `bpy`, `scipy` sparse math). No CMS, CLI wrappers, HTTP orchestration, or script sprawl in Python.

2. **Zero-server embedding invariant.**
   - Every `packages/viewer-*` and `packages/editor-*` package must work with zero running `studio` server, zero hardcoded `../api/` or `../media/` URLs, and zero `<script type="importmap">` dependencies when built through `packages/embed`.
   - External non-Node consumers receive bundles via `studio export-embed <target>`.

3. **Zero sibling-repo path dependencies.**
   - Never hardcode paths into `../puppet-studio`, `../asset-pipeline`, `../experiments/rusty-human`, etc. (Host-level `asset-resources` on `PATH` is the only external system lock utility.)

## Pipeline Playbooks & Dev Notes

Stage-keyed operational notes, CLI flags, remote ComfyUI wirings, measured benchmarks, and chronological dev logs live in `docs/pipelines/` and are wired directly into the `studio` CLI:

- Before tweaking a pipeline stage, inspect its current playbook & flags:
  ```bash
  ./bin/studio pipeline describe              # list stages & available playbooks
  ./bin/studio pipeline describe vdtm-texture # read kernel, flags, benchmarks, gotchas
  ```
- After landing pipeline changes, new flags, or benchmark findings, append a dated entry to the stage's `## Dev Log` (and update its playbook section when defaults/flags change):
  ```bash
  ./bin/studio pipeline note vdtm-texture "<what changed + measured impact>"
  ```

## Image Gen Registry

Versioned ComfyUI workflows, prompt templates, image provenance and LoRA training are managed with `studio imggen`
(project-scoped or in the shared hub library). To convert a project's existing image-gen scripts, graphs, prompt
specs and training logs, follow `docs/imggen/migrating.md`.

## Git Hygiene

- Leave the repository clean at the end of every turn: commit and push your verified work to GitHub directly without waiting for a commit/push approval dance (solo repo — treat GitHub as a continuous backup).

## Verification Commands

```bash
pnpm typecheck
pnpm test
pnpm build
go test ./...
go build -o bin/studio ./cmd/studio
```
