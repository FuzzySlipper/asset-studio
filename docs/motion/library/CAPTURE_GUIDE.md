# Golden Motion Seed Capture & Curation Guide

This guide defines the standard protocol for capturing, finishing, verifying, and promoting reusable humanoid motions into the Asset Studio **Golden Seed Library** (`docs/motion/library/index.json`).

Every Golden Seed is meant to be reused across multiple projects and multiple Parahuman body proportions via `studio motion build-pack`.

---

## 1. Filming Protocol (Phone or Reference Footage for `studio motion capture`)

GVHMR extracts accurate world-grounded SMPL-X motion from monocular video, which means it **faithfully reproduces whatever posture and workspace height the performer uses**. Follow these rules so captured clips retarget cleanly onto standard village stations with minimal IK correction:

| Parameter | Standard Requirement | Why It Matters |
|---|---|---|
| **Camera mount** | Locked static tripod (`--static-cam`) | Eliminates visual-odometry drift and ground plane tilt |
| **Camera angle** | **35°–50° three-quarter front-right** (or front-left for left-handed tasks), lens at chest height (1.1–1.4 m) | Shows tool swing depth, shoulder twist, and both hands without self-occlusion |
| **Framing** | Full body **head-to-boots** in every frame with ≥15% floor and ceiling margin | Cropped ankles break ground-plane calibration and foot-contact locking |
| **Format** | 30 fps CFR, 720p–1080p, well-lit matte floor, high contrast vs. background | Clean 2D ViTPose keypoints and crisp wrist/ankle velocities |
| **Station height** | Match the real table/prop height to the target `station-spec/1` within ±5 cm:<br>• `anvil_work`: **0.85 m**<br>• `workbench_standing`: **0.90 m**<br>• `chair_table`: **0.45 m**<br>• `crate_2h`: **0.36 m** | **Avoid the low-anvil hunch trap:** filming over a 65 cm stump forces a 35°–40° hunched back that carries straight into the finished NPC clip |
| **Wardrobe** | Fitted everyday clothes and distinct boots (avoid long aprons, capes, or dark-on-dark pants) | Prevents hip/knee landmark jitter |
| **Take cadence** | **3–5 second** deliberate rhythmic takes (3–4 clean beats for loops) | Gives a clean interior 1–2 beat slice with matching start/end phase velocity for seamless loop closure |
| **Hub bookends** | For `_in` / `_out` transitions, hold `stand_neutral` (or `sit_chair` / `stand_carry_2h`) cleanly for 0.3 s at the entry/exit boundary | Lets `--hub-in` / `--hub-out` snap with zero pop |

---

## 2. Capture, Orientation & Finishing Workflow

### Step A — Auto-fit prop sockets for the target body

```bash
./bin/studio motion grip --prop hammer --recipe axe --hand R \
  --rig-glb <character.glb> --out-weapon-rig hammer.weapon-rig.json
./bin/studio motion grip --prop tongs --recipe dagger --hand L \
  --rig-glb <character.glb> --out-weapon-rig tongs.weapon-rig.json
```

### Step B — Capture, retarget, orient tools, and render a 2×2 critique

```bash
./bin/studio motion capture raw_take.mp4 \
  --host colab \
  --start 4.0 --end 8.5 --fps 30 --static-cam --smooth-hz 8.0 \
  --reference-rig <character.glb> \
  --station anvil_work \
  --loop --loop-blend-sec 0.25 \
  --weapon-rig hammer.weapon-rig.json --weapon-rig-l tongs.weapon-rig.json \
  --finger-rig hammer.weapon-rig.json --finger-rig-l tongs.weapon-rig.json \
  --hand-pin "R@0.50:0.04,0.88,0.54|tip=cuttingEdge|face=down|shaft=horiz|plane=vertical|in=0.20|hold=0.04|out=0.20" \
  --hand-pin "L@0.00:0.02,0.87,0.54|tip=tip|shaft=to-target|in=0.05|hold=1.35|out=0.05" \
  --prop hammer --prop-l tongs \
  --strict-humanoid \
  --out captured_hammer.glb \
  --critique-out critique_out/
```

### Step C — Automated 6-Check Prop Orientation Audit

Always verify tool orientation mathematically before visual review:

```bash
./bin/studio motion audit-glb captured_hammer.glb \
  --rig mpfb-123 --reference-rig <character.glb> \
  --strict-humanoid --loop \
  --station anvil_work \
  --weapon-rig hammer.weapon-rig.json \
  --weapon-rig-l tongs.weapon-rig.json \
  --impact-times 0.50,1.00
```

Common automated findings & fixes:
- **`prop-strike-face-misaligned`** (`faceErr > 25°`): Add `face=down|shaft=horiz|plane=vertical` to `--hand-pin`, or adjust grip socket with `--flip-edge` / `--roll DEG` (using the exact `suggestedRollDeg` reported by the auditor).
- **`prop-swing-edge-alignment`** (`swingEdge > 45°`): Add `plane=vertical` (or explicit plane normal `plane=nx,ny,nz`) to keep the hammer head or axe blade tracking through the swing plane continuously instead of rolling sideways mid-air.
- **`prop-handle-station-clip`** (`stationClip > 0 mm`): Check `--root-offset` distance to station, or raise the hold pin / slide the grip (`studio motion grip --slide M`) so tool butts and tongs reins clear the anvil/bench corners.
- **`prop-self-clearance`** (`headClr < 12 cm`): Trim windup overshoot or shift backswing plane slightly outward (`+X` for right hand).

---

## 3. Quality Tiers & Promotion Rules

Every entry in `docs/motion/library/index.json` carries a `quality` tier:

1. **`golden`** — Production-proven, body-portable seed meeting ALL of:
   - Strict humanoid audit PASS (`0` errors, `footMin >= -10 mm`, `footSlide <= 25 mm/s`, `loopVelCliff <= 0.25 m/s` on loops).
   - 6-check mounted prop audit PASS (`faceErr <= 15°`, `shaftPitch <= 20°`, `stationClip == 0 mm`, `headClr >= 12 cm`, `holdAim <= 20°` when tools are bound).
   - Fresh unprimed Blind Motion Critic PASS on clean 2×2 multi-angle video.
2. **`verified`** — Validated live in Studio/Colab/gpu-lab and useful as a reference or starting point, with any known capture caveats explicitly documented in `captureNotes` (for example, `blacksmith.mohkon_hammer_capture` documents the low-anvil hunched posture in the public source footage).
3. **`template`** — Schema-validated `motion-choreo/1` or `motion-spec/1` scaffold ready to generate via Kimodo (`studio motion generate`) or refine via `studio motion build-pack`.

---

## 4. Using & Verifying the Seed Library

```bash
# Browse available golden/verified seeds and packs
./bin/studio motion library list
./bin/studio motion library list --category craft --quality golden

# Inspect a seed's recommended finish pins, audit settings, and caveats
./bin/studio motion library describe blacksmith.forge_strike_loop

# Verify every cataloged path, spec, station, and pack in the repository
./bin/studio motion library verify

# Build a complete profession pack from library seeds
./bin/studio motion build-pack docs/motion/specs/packs/blacksmith.pack.json \
  --reference-rig <character.glb> --out-dir out/blacksmith --critique
```
