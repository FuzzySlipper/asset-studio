# Parahuman Motion Foundry (Steps 1–3)

Playbook and technical reference for the **third-person sandbox & village-life animation foundry** in `@asset-studio/motion` and `studio motion …` (roundtable thread `den-01MB2CE1XDVVH0KKNHCZRZPYRP`).

## Architecture Overview

Rather than authoring whole-body village actions by hand in 45-control `motion-spec/1` curves (which remain ideal for FPS weapon arcs and surgical additive polish), third-person Parahuman clips follow a four-stage flow:

1. **Choreography & Station Contracts (`motion-choreo/1`, `station-spec/1`):** Declarative multi-segment prompts, hub stances (`stand_neutral`, `stand_carry_2h`, `sit_chair`, `kneel_work`, `combat_guard`), root waypoints, station approach/contact/interrupt windows, and prop bindings.
2. **Generative Authoring (`studio motion generate` + `workers/py/motion_kimodo/`):** Stateless `motion-job/1` manifest runner targeting NVIDIA **Kimodo** (`SOMA-77`) on `gpu-lab` (RTX 5090), local CUDA, or Google Colab batches—running beside **MotionBricks** (`SOMA-30` `soma-motion/1`) for moving approach/exit banks.
3. **Canonical Retarget & Non-Destructive Finishing (`studio motion retarget`):** Direct world-space rest-delta transfer (`SOMA-30`, `SOMA-77`, `SMPL-X`, `Mixamo` → fitted `mpfb-123` + optional dual `mixamo-22`), keeping the original sampled performance and root path intact (never round-tripping through `motion-spec/1` extraction), applying `motion-spec/1` strictly as additive deltas, preserving prop finger grips (`--finger-rig`), masking upper-body overlays (`--upper-body`), and emitting extended `motion-marks/1` sidecars on one shared clock.
4. **Automated Verification Pyramid (`studio motion audit-glb` + `studio motion critique --video`):**
   - **Tier 1 (Deterministic Humanoid Audit):** 8-weight CPU-skinned **zoned foot penetration** (`heel`/`forefoot`/`toe`), travel-relative flat-stance **foot slip** (separating swing-through scrapes and rolling toe-offs), **$C^0/C^1/C^2$ loop-seam velocity cliff** detection, impact-window-aware smoothness (log dimensionless jerk, >6 Hz DFT energy ratio, reversal pops), and **4-stage drift attribution** (`source → fitted → finished → runtime`).
   - **Tier 2 (Best-of-$N$ Selection):** `studio motion generate` retargets and scores all $N$ seeds with Tier 1, writes `candidates.json`, and promotes rank #1 automatically.
   - **Tier 3 (Blind 2×2 Multi-View & Stitched-Sequence Video Critique):** `studio motion critique --video` renders a clean 2×2 MP4 (`3/4`, `side`, `front`, `top`) over a 25 cm floor grid with wireframe `station-spec/1` proxies (auto-repeating loops 3×, or chaining full village sequences via `--sequence`) plus an unprimed video `prompt.md`, and optionally a separate author-only `diagnostics.mp4` (jerk trails, green/red foot contact dots, CoM plumb-line).

---

## Step 1 Commands — Verify, Retarget & Critique

### 1. Upgraded Humanoid Audit (`studio motion audit-glb`)
```bash
# Audit a skeleton-only motion pack against its fitted skinned body (reproduces exact skinned toe-pitch plunges & C1 loop cliffs)
./bin/studio motion audit-glb tall-man-motions.glb \
  --target-rig mpfb-123 --reference-rig man.glb \
  --clip Walk --loop --fps 60 --strict-humanoid

# Exclude legitimate hammer/melee strike windows from jerk/HF tremor checks:
./bin/studio motion audit-glb hammer_anvil.glb \
  --target-rig mpfb-123 --reference-rig man.glb \
  --impact-times 0.58 --loop --strict-humanoid --json
```

Default mode emits calibrated warnings with full numeric diagnostics in `clips[*].humanoid`; `--strict-humanoid` escalates calibrated failures above threshold to exit-1 errors.

### 2. Canonical `SOMA-30` / `SOMA-77` / `SMPL-X` → `mpfb-123` Retarget & Additive Polish
```bash
# Retarget a Kimodo SOMA-77 .bvh onto a fitted Parahuman with extended motion-marks/1 + dual mixamo-22 export:
./bin/studio motion retarget lantern.bvh \
  --rig mpfb-123 --reference-rig man.glb \
  --write-marks --dual-mixamo lantern_mixamo.glb \
  --out lantern_mpfb123.glb

# Retarget a MotionBricks SOMA-30 soma-motion/1 JSON stream, preserving locked tool grips and station anchors:
./bin/studio motion retarget Chair_0_slow_L.soma.json \
  --rig mpfb-123 --reference-rig man.glb \
  --station chair_table --finger-rig hammer.weapon-rig.json \
  --write-marks --out chair_mpfb123.glb

# Layer non-destructive additive motion-spec/1 tweaks & export an upper-body dialogue overlay:
./bin/studio motion retarget talk_base.bvh \
  --rig mpfb-123 --reference-rig man.glb \
  --additive-spec shoulder_raise.motion.json --upper-body \
  --write-marks --out talk_upper.glb
```

Lightweight zero-dependency SOMA-30 constants (`SOMA_30_JOINT_NAMES`, `SOMA_30_DEFAULT_PARENTS`, `SOMA_30_USD_REST_GLOBAL_QUATS`) live in `packages/motion/src/retarget/soma-30.ts` for direct import by plain Node TS studies.

### 3. Blind 2×2 Multi-View & Stitched-Sequence Video Critique
```bash
# Single clip on a fitted character with wireframe station blockout + separate author-only diagnostics MP4:
./bin/studio motion critique hammer_mpfb123.glb \
  --character-glb man.glb --station anvil_work \
  --video --loop-cycles 3 --diagnostics \
  --out-dir ./out/critique-hammer

# Stitched village sequence (`motion-sequence/1`):
./bin/studio motion critique pack.glb \
  --character-glb man.glb \
  --sequence docs/motion/specs/foundry/blacksmith_village.sequence.json \
  --station anvil_work --video \
  --out-dir ./out/critique-sequence
```

Give `prompt.md` (which references only clean `critique.mp4`, never `diagnostics.mp4`) to a fresh video-capable subagent without telling it what changed.

---

## Step 2 Commands — Kimodo Generation (`gpu-lab` + Google Colab)

Starter Blacksmith + Customer vertical-slice specs live in `docs/motion/specs/foundry/`.

### Dry-Run Constraint Check
```bash
./bin/studio motion generate docs/motion/specs/foundry/blacksmith_hammer_loop_a.choreo.json --dry-run
```

### Interactive Best-of-$N$ Generation on `gpu-lab` (RTX 5090)
```bash
# One-time setup on gpu-lab (installs venv & HF cache on /mnt/den-nas-dev/gpu-lab/kimodo):
~/server-access/gpu-lab/connect "bash -s" < workers/py/motion_kimodo/setup.sh

# Generate 4 seeds, retarget to fitted mpfb-123, rank with Step 1 verifier, promote winner + render 2x2 critique:
./bin/studio motion generate docs/motion/specs/foundry/blacksmith_hammer_loop_a.choreo.json \
  --host gpu-lab --model kimodo-soma-rp --seeds 1,2,3,4 \
  --rig mpfb-123 --reference-rig man.glb --station anvil_work \
  --out ./out/hammer_anvil_loop_a.glb \
  --critique-out ./out/critique-hammer
```

### Batch Manufacturing on Google Colab (Existing Credits)
```bash
# 1. Emit a self-contained motion-job/1 bundle for an entire directory of *.choreo.json specs:
./bin/studio motion generate docs/motion/specs/foundry \
  --seeds 1,2,3,4,5,6,7,8 --model kimodo-soma-rp \
  --colab-out ./local/colab-blacksmith-kit

# 2. Upload ./local/colab-blacksmith-kit to Colab/Drive and run in one cell:
#    !python colab_runner.py --bundle /content/colab-blacksmith-kit --model kimodo-soma-rp

# 3. Ingest returned output/ locally, retarget all candidates, score, and promote winners:
./bin/studio motion generate docs/motion/specs/foundry \
  --ingest-result ./local/colab-blacksmith-kit/output \
  --rig mpfb-123 --reference-rig man.glb \
  --out-dir ./out/blacksmith-kit
```

---

## Step 3 Commands — Physics Lab (`physics-audit` & Controlled ProtoMotions Tracking)

Step 3 adds a stateless CPU MuJoCo physics worker under `workers/py/motion_physics/` with two CLI entry points:

### One-Time Setup (CPU MuJoCo + Targeted ProtoMotions LFS Pull)
```bash
# Installs MuJoCo 3.x + CPU PyTorch + shallow NVlabs/ProtoMotions checkout with targeted LFS
# pull for ONLY `anatomic_soma_bones_fsq` (~110 MB) + SOMA MJCF assets:
bash workers/py/motion_physics/setup.sh
```

### 1. CPU MuJoCo Inverse-Dynamics Diagnostic Audit (`studio motion physics-audit`)
Runs contact-disabled Newton-Euler inverse dynamics (`mujoco.mj_inverse`) on a Parahuman-matched 23-body anthropometric humanoid (~20 ms per clip on CPU) and decomposes the root wrench into contact-grounded diagnostics:
- **Airborne residual wrench (`%BW` / `N`)** across sustained flight phases (`>= 3` frames)
- **Grounded friction-cone excess (`%BW` / `N`)** against Coulomb friction $\mu$
- **Zero-Moment Point (ZMP) outside foot support hull (`mm`)**
- **Peak internal joint torque envelope (`N·m`)**

Station profiles (`--station anvil_work|chair_table|crate_2h|workbench_standing`) and `--impact-times` annotate seated pelvis support and strike impulses as station-explained loads instead of false failures.

```bash
./bin/studio motion physics-audit clip.glb --station chair_table
./bin/studio motion physics-audit hammer.glb --station anvil_work --impact-times 0.45,1.25 --json
```

### 2. Controlled Physics Tracking & A/B Comparison (`studio motion physics`)
Converts Y-up SOMA-77 / SOMA-23 clips via `canonical_soma_poses` + analytical `hinge_seed` into `anatomic_soma` (52 serial hinges), tracks them through NVIDIA's MuJoCo-verified **`anatomic_soma_bones_fsq`** PPO/FSQ policy on CPU MuJoCo, maps simulated body poses back via exact machine-precision inverse, and **re-composes all 48 articulated Kimodo SOMA-77 finger joints** onto `LeftHand` / `RightHand`.

```bash
# Full controlled BEFORE vs AFTER A/B experiment (skinned audit-glb + MuJoCo physics-audit + 2x2 MP4s):
./bin/studio motion physics candidate.bvh \
  --reference-rig man.glb --station anvil_work \
  --out ./out/candidate_physics.glb \
  --ab-report --critique-out ./out/ab_videos
```

### Controlled A/B Experiment Findings (Stock Parahuman `man.glb`, CPU MuJoCo 3.17)

| Real SOMA Clip | Mean Body Track Err | Foot Min Y (B → A) | Foot Slide Max / p95 mm/s (B → A) | Stance Drift mm (B → A) | Joint Torque Max N·m (B → A) | Takeaway |
|---|---:|---:|---:|---:|---:|---|
| **`shamble.bvh`** (rough Kimodo walk) | `66.8 mm` | `-22.3 → -14.2 mm` | `3130 / 209 → 354 / 140` (**-89% max**) | `104.3 → 27.6` (**-74%**) | `72.0 → 75.4` | **Major win:** rescues heavy skating & stance drift while preserving 48 fingers |
| **`output.npz`** (Kimodo dynamic run) | `76.9 mm` | — | — | — | `170.6 → 148.6` (**-13%**) | **Win:** ZMP mean `42.9 → 31.3 mm`, p95 `238.7 → 204.9 mm` |
| **`lantern.bvh`** (already-clean carry) | `101.6 mm` | `-1.7 → -36.9 mm` | `45.9 / 17.9 → 191 / 39.5` | `9.5 → 26.7` | `22.0 → 153.5` | **Skip on clean clips:** 30 Hz discrete FSQ adds HF buzz (`0.056 → 0.338`) & breaks loop closure |
| **`hurt.bvh`** (asymmetric limp) | `74.7 mm` | `0.3 → -12.2 mm` | `944 / 307 → 1670 / 633` | `164.8 → 198.4` | `140.3 → 99.0` (**-29%**) | **Mixed:** softens torques, but BONES-SEED prior fights asymmetric limp gait |
| **`Chair_0_slow_L`** (flat-floor, no chair collider) | `1462 mm` | — | — | — | `101.8 → 428.2` | **Expected limit:** flat-floor tracker cannot sit in mid-air without a station seat collider |

**Operational policy derived from A/B data:** keep `studio motion physics` as a **metric-triggered repair / extra Best-of-$N$ candidate** for clips with severe skating (`> 200 mm/s`), stance drift (`> 60 mm`), or dynamic weight violations—never an unconditional always-on pass over already-clean kinematic clips or collider-free seated stations.

---

## Step 4 Commands — Shared Clip Finisher (`studio motion finish` & `studio motion merge`)

Turns raw retargeted or physics-tracked `mpfb-123` clips into seamlessly mixable sandbox clips without overwriting locked prop grips or relaxed-hand defaults:
- **Hub-stance boundary snapping (`--hub-in`, `--hub-out`):** smoothly blends upper-body/spine/arm posture at frame 0 or final frame onto canonical village hubs (`stand_neutral`, `stand_carry_2h`, `sit_chair`, `kneel_work`, `combat_guard`) while keeping standing planted feet grounded (pass `--hub-snap-legs` to also blend legs on standing hubs; seated/kneeling hubs blend full body automatically).
- **Seamless $C^0/C^1$ cubic-Hermite loop closure (`--loop`):** eliminates both pose jumps and velocity cliffs across frame $0 \leftrightarrow N-1$ without distorting interior action beats (auto-detects `in_place` vs `locomotion` travel).
- **Graduated rolling-contact foot pinning & exact sole grounding (default on; `--no-pin-feet` disables):** uses the fitted character's skinned sole geometry (`--reference-rig`) to lock stance anchors, roll touchdown/push-off around the lowest 3 mm bearing sole patch (graduated from the MotionBricks chair study), redistribute residual travel/yaw during swing, solve analytical 2-bone leg IK, and lift any underground sole cleanly to `>= 0 mm`.
- **Soft position-only arm IK (`--hand-pin`) & 2-hand coupling (`--two-hand-lock`):** nudges prop/hand contacts onto station targets (with optional `tip=tx,ty,tz` OR named weapon-rig parts `tip=cuttingEdge|tip|muzzle` auto-resolved from `--finger-rig`) or keeps an off-hand locked to a primary hand over a carry window while preserving natural wrist rotations and re-solving MPFB2 twist helpers.

```bash
# Seamless anvil hammering loop with fitted hammer grip + tool-head anvil strike pin + rolling-contact foot pin:
./bin/studio motion finish raw_hammer.glb --rename Blacksmith_Hammer_Loop \
  --reference-rig man.glb --loop --station anvil_work \
  --finger-rig hammer.weapon-rig.json \
  --hand-pin "R@0.42:0.02,0.88,0.54|tip=cuttingEdge|in=0.22|hold=0.02|out=0.22" \
  --out Blacksmith_Hammer_Loop.glb --json

# Crate pickup transitioning stand_neutral -> stand_carry_2h with 2-handed carry lock:
./bin/studio motion finish raw_pickup.glb --rename Carry_Crate_In \
  --reference-rig man.glb --hub-in stand_neutral --hub-out stand_carry_2h \
  --station crate_2h --two-hand-lock "R:0.95..2.33|ref=1.05|blend=0.14" \
  --out Carry_Crate_In.glb --json

# Combine finished single-clip GLBs into one runtime multi-clip pack GLB (+ merged .marks.json):
./bin/studio motion merge walk.glb hammer_in.glb hammer_loop.glb interrupt_ack.glb dialogue_talk.glb \
  --reference-rig man.glb --out blacksmith_village_pack.glb --json
```

---

## Schemas Reference

| Schema | File / Owner | Purpose |
|---|---|---|
| `station-spec/1` | `packages/motion/src/authoring/foundry-schemas.ts` | Approach region, slide/pivot bounds, work surface, proxy volumes, object-local contact anchors, interrupt phases |
| `motion-marks/1` (extended) | `packages/motion/src/authoring/foundry-schemas.ts`, `apps/node-worker/src/motion.ts` | Single-clock runtime sidecar: marks, events, hub tags, boundary/interrupt windows, foot-contact intervals, root motion, 4-stage drift attribution |
| `soma-motion/1` | `packages/motion/src/authoring/foundry-schemas.ts`, `packages/motion/src/retarget/soma-30.ts` | 30 Hz Y-up metres pose stream (rootPos + globalQuats `xyzw` + 4 foot contacts) for MotionBricks SOMA-30 & SOMA-77 |
| `motion-choreo/1` | `packages/motion/src/authoring/foundry-schemas.ts` | Declarative multi-segment prompts, hub pins, root waypoints, station contact pins, additive polish |
| `motion-job/1` | `workers/py/motion_kimodo/run_job.py`, `cmd/studio/motion_generate.go` | Stateless batch manifest shared identically between `gpu-lab`, local CUDA, and Google Colab |
| `motion-sequence/1` | `packages/motion/src/authoring/sequence.ts` | Multi-clip village behavior chain with crossfades and chained horizontal root alignment |
| `physics-audit/1` | `workers/py/motion_physics/inv_dynamics.py`, `cmd/studio/motion_physics.go` | CPU MuJoCo inverse-dynamics diagnostics (airborne wrench, friction cone, ZMP hull margin, peak joint torques, station-explained loads) |
| `motion-physics/1` / `physics-ab-report/1` | `workers/py/motion_physics/track_physics.py`, `cmd/studio/motion_physics.go` | Closed-loop ProtoMotions MuJoCo tracking result, articulated finger re-composition counts, and BEFORE/AFTER controlled A/B comparison |
