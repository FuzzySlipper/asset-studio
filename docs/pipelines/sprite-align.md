# Stage `sprite-align` — Grid Split, World-Meter Baseline Normalization & Stepped Previews

- **Kernel:** `internal/pipelines/sprite/align.go` (pure Go `imgops` + `ffmpeg` for MP4 previews)
- **CLI Invocation:**
  ```bash
  ./bin/studio pipeline run <asset-dir> sprite-align [--height-m 1.75] [--frame-size 512] [--fps 6] [--tol 18] [--no-video]
  ```

## Key CLI Flags

| Flag | Default | Purpose |
|---|---|---|
| `--height-m <meters>` | `sprite.json` `world_height_m` (`1.75`) | Standing character height in world meters; stored in `alignment_audit.json` and carried into runtime export |
| `--frame-size <px>` | `512` | Square normalized canvas size (`N×N`) per extracted view frame |
| `--fps <rate>` | `6` | Stepped playback framerate for side-by-side 4-cardinal MP4 preview clips |
| `--tol <0..255>` | `18` | Flood-cutout RGB tolerance applied if a pose sheet lacks an alpha channel |
| `--no-video` | `false` | Skip `ffmpeg` MP4 preview rendering (useful in headless CI environments without `ffmpeg`) |

## Normalization & Outputs

1. **Grid Split:** Splits `2x2` (4 cardinal views: `front`, `right`, `back`, `left`) and `4x4` (4 rows = views, 4 cols = frames) pose sheets into individual transparent cells.
2. **Shared Floor Baseline & World Scale:** Normalizes every standing view (`height_ratio: 1.0`) to a consistent target pixel height on a shared bottom baseline (`y = frameSize - bottomPad`), horizontally centered on the character silhouette. Lower poses (e.g. `crouch_aim` with `height_ratio: 0.68`, `death` with `height_ratio: 0.36`) scale proportionally to standing height while keeping feet/contact locked to the same ground line (`y = 0`).
3. **Artifacts Written:**
   - `sprites/aligned/<pose>/v<view>_f<frame>.png` — normalized per-view RGBA frames
   - `sprites/aligned/alignment_audit.json` — per-frame raw bbox, aligned height, baseline `y`, and world-meter metadata
   - `sprites/aligned/contact_sheet.png` — full character pose × view review contact sheet
   - `sprites/aligned/preview.mp4` + `sprites/aligned/<pose>_preview.mp4` — stepped 4-cardinal (`Front | Right | Back | Left`) side-by-side MP4 review loops (when `ffmpeg` is on `PATH`)

## Dev Log

- **2026-12-13:** Implemented pure-Go `sprite-align` with `2x2`/`4x4` splitting, shared standing height & floor baseline normalization (`height_ratio` scaling for crouches/prone), `alignment_audit.json`, `contact_sheet.png`, and stepped 4-cardinal side-by-side `ffmpeg` MP4 previews.
