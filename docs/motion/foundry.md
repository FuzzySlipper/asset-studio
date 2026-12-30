# Parahuman Motion Foundry (Steps 1–2)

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

## Schemas Reference

| Schema | File / Owner | Purpose |
|---|---|---|
| `station-spec/1` | `packages/motion/src/authoring/foundry-schemas.ts` | Approach region, slide/pivot bounds, work surface, proxy volumes, object-local contact anchors, interrupt phases |
| `motion-marks/1` (extended) | `packages/motion/src/authoring/foundry-schemas.ts`, `apps/node-worker/src/motion.ts` | Single-clock runtime sidecar: marks, events, hub tags, boundary/interrupt windows, foot-contact intervals, root motion, 4-stage drift attribution |
| `soma-motion/1` | `packages/motion/src/authoring/foundry-schemas.ts`, `packages/motion/src/retarget/soma-30.ts` | 30 Hz Y-up metres pose stream (rootPos + globalQuats `xyzw` + 4 foot contacts) for MotionBricks SOMA-30 & SOMA-77 |
| `motion-choreo/1` | `packages/motion/src/authoring/foundry-schemas.ts` | Declarative multi-segment prompts, hub pins, root waypoints, station contact pins, additive polish |
| `motion-job/1` | `workers/py/motion_kimodo/run_job.py`, `cmd/studio/motion_generate.go` | Stateless batch manifest shared identically between `gpu-lab`, local CUDA, and Google Colab |
| `motion-sequence/1` | `packages/motion/src/authoring/sequence.ts` | Multi-clip village behavior chain with crossfades and chained horizontal root alignment |
