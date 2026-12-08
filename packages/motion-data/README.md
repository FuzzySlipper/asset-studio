# Motion Data (`packages/motion-data`)

Gitignored local storage for raw motion assets and optional CC0 rig/animation packs used across Asset Studio projects.

## Directory Layout

- `packs/` — Optional runtime-ready rig & animation packs (served read-only at `/motion-data/packs/` by `studio serve` when present, or passed via `<as-motion-editor packs-url="...">`).
  - Example: `packs/mesh2motion/` holds the CC0 Mesh2Motion `manifest.json`, `<rig>/skeleton.glb`, and `<rig>/animations/*.glb`.
- `raw/` — Unprocessed project motion sources (`.fbx`, `.bvh`, `.blend`, `.glb`, mocap captures) kept locally outside git.

## Fetching the Optional Mesh2Motion CC0 Pack

Run from the repo root:

```bash
# Fetch Human CC0 skeleton + animations (default)
pnpm fetch-motion-pack

# Fetch specific species rigs
pnpm fetch-motion-pack -- --rigs=human,fox,bird,dragon

# Fetch all CC0 species rigs (human, fox, bird, horse, dragon, kaiju, spider, snake, shark)
pnpm fetch-motion-pack -- --all

# Preview files without downloading
pnpm fetch-motion-pack -- --dry-run
```

> **Licensing note:** The fetch script downloads **only** the core CC0 `manifest.json`, `<rig>/skeleton.glb`, and `<rig>/animations/*.glb` files from `Mesh2Motion/mesh2motion-app`. It intentionally skips `variations/` (some of which are `CC-BY` / `CC-SA 4.0`) and `animpreviews/` (`.mp4` videos).
