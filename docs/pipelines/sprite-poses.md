# Stage `sprite-poses` — Directional Pose & Loop Sheets (`character-sprite`)

- **Kernel:** `internal/pipelines/sprite/poses.go` (pure Go; invokes `gemini-api image` for Nano Banana 3)
- **CLI Invocation:**
  ```bash
  ./bin/studio pipeline init <asset-dir> --kind character-sprite --name "Soldier" --concept source.png --height 1.75 --poses stand_ready:2x2,walk:4x4,crouch_aim:2x2:0.68
  ./bin/studio pipeline run <asset-dir> sprite-poses [flags...]
  ```

## Key CLI Flags

| Flag | Default | Purpose |
|---|---|---|
| `--pose <id>` | all poses in `sprite.json` | Generate or adopt a single named pose/loop sheet (registers a new pose in `sprite.json` if absent) |
| `--layout <2x2\|4x4>` | `2x2` (or existing spec) | Grid layout: `2x2` = 4 cardinal views (TL=Front, TR=Right, BL=Back, BR=Left); `4x4` = 4 rows (views) × 4 cols (frames) |
| `--provider <gemini-api\|adopt>` | `gemini-api` | Generation provider (`gemini-api` calls Nano Banana 3; `adopt` registers existing untouched PNG sheets on disk) |
| `--model <id>` | `gemini-nano-banana-3` | Model passed to `gemini-api image -m` |
| `--parent <pose-id>` | pose's `parent_pose` | Parent pose sheet chained via `--input` (plus `--previous-interaction-id` when available) for outfit/face consistency |
| `--prompt <text>` | pose prompt | Optional pose-specific prompt override |
| `--res <1K\|2K\|4K>` | `2K` | Image resolution passed to `gemini-api image --res` |
| `--previous-interaction-id <id>` | parent's `interaction_id` | Explicit Nano Banana 3 multi-turn interaction ID to continue from |
| `--force` | `false` | Regenerate even when `sprites/poses/<pose>.png` already exists |

## Authoring & 3D-Upgrade Conventions

- **Pose Chaining:** `stand_ready` anchors directly to `source.png` (from the shared `concept`/`reference` stages). Secondary poses (`walk`, `crouch_aim`, `attack`, `death`) chain from the parent pose's saved 2K sheet (`--input sprites/poses/<parent>.png`) and its recorded Nano Banana 3 `interaction_id` (`--previous-interaction-id`) so proportions, silhouette, and wardrobe stay locked.
- **3D-Friendly Orthographic Defaults (`ortho_3d_ready: true`):** Every prompt enforces 0° elevation orthographic framing, true handedness (Front / Right / Back / Left), identical world scale across views, and a clean flat neutral background so approved 2D sprite turnarounds can later graduate into 3D/VDTM tracks without re-concepting.
- **Preserving Source Sheets:** Untouched 2K sheets live at `sprites/poses/<pose>.png`. Opaque backgrounds are flood-cut out automatically while preserving full resolution.

## Dev Log

- **2026-12-13:** Added `character-sprite` track and pure-Go `sprite-poses` stage with Nano Banana 3 pose chaining (`--input` + `--previous-interaction-id`), `adopt` mode for existing 2K sheets, and `sprite.json` lineage tracking.
- **2026-12-13:** Fixed `gemini-api image` invocation flags (`--output-format json`, `--aspect-ratio 1:1`, `--background transparent`, `--output-mime-type image/png`, `--thinking-level high`, and `--input-resolution high` when `--input` refs are provided) and resolved `gemini-api` from `~/.local/bin` fallback.
