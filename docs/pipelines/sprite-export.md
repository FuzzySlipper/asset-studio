# Stage `sprite-export` — Tight-Union Runtime Directional Sprite Atlas

- **Kernel:** `internal/pipelines/sprite/export.go` (pure Go `imgops.TightUnionBounds`)
- **CLI Invocation:**
  ```bash
  ./bin/studio pipeline run <asset-dir> sprite-export [--cell-size 256] [--padding 2] [--cols 4] [--out-name <id>]
  ```

## Key CLI Flags

| Flag | Default | Purpose |
|---|---|---|
| `--cell-size <px>` | `256` | Target packed cell height (px); width scales proportionally from the symmetric floor-locked union bounding box |
| `--padding <px>` | `2` | Transparent gutter (px) around each packed cell in the atlas |
| `--cols <n>` | `len(views)` (`4`) | Atlas columns; default puts one pose row across all 4 cardinal views (`Front`, `Right`, `Back`, `Left`) |
| `--out-name <prefix>` | `sprite.json` `id` | Filename prefix for `<prefix>_atlas.png` and `<prefix>_sprite.json` |

## Runtime Contract (`directional_stills`)

Outputs land in `sprites/export/`:

- **`sprites/export/<id>_atlas.png`** — tight-union RGBA atlas packed in exact Rusty Tales runtime frame order:
  ```
  frame = pose * views + view
  ```
  where `views` is `["front", "right", "back", "left"]` (`view_count = 4`), multi-frame loops occupy consecutive `pose` rows (`start_pose .. start_pose + frames - 1`), and every cell shares the exact same bottom-center floor pivot (`pivot: [0.5, 1.0]`).
- **`sprites/export/<id>_sprite.json`** — engine-ready descriptor (`schema: "directional-sprite/1"`, `figure_kind: "directional_stills"`, `frame_formula: "pose * views + view"`, `height_m`, `cell_w`, `cell_h`, `views`, `animations[]`, `frames[]`).

## Dev Log

- **2026-12-13:** Implemented pure-Go `sprite-export` packing symmetric floor-locked tight-union cells into `sprites/export/<id>_atlas.png` + `<id>_sprite.json` in exact `frame = pose * views + view` order.
