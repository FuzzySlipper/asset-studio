# Parahuman Motion Foundry — Agent Happy-Path Playbook

> **Grouping packs into a game & attaching them in `RustyEngine`?** Start with the canonical front door: **[`docs/motion/PIPELINE.md`](PIPELINE.md)** (`motion-bank/1` → `studio motion build-bank` → `motion-bank-runtime/1`).

This guide is the **fast, opinionated happy path** for agents authoring reusable village-life & NPC humanoid animation packs in `asset-studio`. Follow this flow to ship clean, physically grounded, prop-aligned animation packs on the first try — **without** hand-keyframing wonky procedural body motions.

---

## The Golden Rule: Never Hand-Keyframe Full-Body Motion

| What you need | Use this (Happy Path) | Do NOT do this |
| --- | --- | --- |
| **Walking, sitting, carrying, sweeping, sawing, pouring, chopping, waving, talking** | 1. **Golden Seed Library** (`studio motion library list`)<br>2. **Kimodo SOMA-77** (`studio motion generate --host gpu-lab\|colab`)<br>3. **GVHMR Video Capture** (`studio motion capture`)<br>4. **Optical mocap** (`--emit-soma-seed`), only from clips whose own licence allows passing them on | Hand-authoring full-body locomotion, sitting, tool swings, or expressive gestures in `motion-spec/1` |
| **Subtle standing micro-idles / head nods** | `motion-spec/1` (`villager.standing_idle`, `villager.idle_breathe`, `villager.dialogue_listen_attentive`, `villager.nod`) | — |
| **Non-destructive tweaks on top of mocap / Kimodo / GVHMR** | `motion-spec/1` via `--additive-spec` | Round-tripping a mocap/Kimodo clip through `motion extract` (~65 mm reconstruction loss!) |
| **First-person viewmodel weapon animations** | `motion-spec/1` with `weaponIk` + `studio motion init-fps` + `--first-person` | Hand-rotating shoulder/elbow Euler angles for FPS sights |
| **Held tools & props (hammer, tongs, saw, mug, broom, crate)** | `studio motion grip` (`weapon-rig/1`) + Clip Finisher `--hand-pin` tool-orientation IK + `audit-glb` 6-check prop audit | Eyeballing static prop offsets or ignoring cheek/peen strike angles |

---

**The sample clips in NVIDIA's MotionBricks repo (`assets/motions/`) must not become seeds, packs or game files.** Their licence, `assets/motions/LICENSE.txt` there, is for evaluating NVIDIA technology internally. It forbids passing on the clips and anything derived from them. The licence of that repo's code doesn't cover them. Read the licence of the clips themselves before you add a seed, and name it in the seed's entry. `studio motion build-bank` enforces `licensePolicy: "redistributable-only"` by default to block unlicensed or eval-only assets automatically.

Fresh, clean Kimodo-SOMA-RP-v1.2 (`NVIDIA-Open-Model-License`) walk, run, flee, chair sit/stand, bed in/out, and paired give/take handoff seeds are now in the library and packaged in `docs/motion/specs/packs/villager_locomotion.pack.json`.

---

## 3-Step Turnkey Happy Path

### Step 1 — Check the Golden Seed Library First (0 GPU needed)

Before generating anything new, browse existing verified seeds, stations, and starter profession packs:

```bash
./bin/studio motion library list
./bin/studio motion library list --offline                 # zero-GPU local seeds
./bin/studio motion library describe carpenter.saw_loop    # exact source + recommended finish/audit
./bin/studio motion library verify                         # validate entire catalog
```

If an existing starter pack matches (or is close), bake it directly onto your project's fitted character GLB (`--reference-rig`):

| Offline-Ready Starter Pack | Clips | Station | Built From |
| --- | :---: | --- | --- |
| `docs/motion/specs/packs/blacksmith.pack.json` | 5 | `anvil_work` | Upright 2-beat forge + hammer/tongs tool-IK |
| `docs/motion/specs/packs/villager_social.pack.json` | 6 | — | Kimodo talk/wave + attentive listen + idles/nod |
| `docs/motion/specs/packs/villager_locomotion.pack.json` | 6 | `chair_table` | Kimodo phase-aligned walk/run loops, sit/stand, paired give/take handoffs |
| `docs/motion/specs/packs/carpenter.pack.json` | 4 | `workbench_standing` | Kimodo saw & work inspection + idle/listen |
| `docs/motion/specs/packs/tavern_keeper.pack.json` | 6 | `workbench_standing` | Kimodo wipe counter, serve across bar, inspect goods & talk |
| `docs/motion/specs/packs/village_laborer.pack.json` | 5 | `crate_2h` | Kimodo axe chop, rigid 2H crate pickup, guard watch idle, wave |

```bash
./bin/studio motion build-pack docs/motion/specs/packs/tavern_keeper.pack.json \
  --reference-rig /path/to/character.glb \
  --out-dir out/tavern_keeper/ \
  --critique-sequences --json
```

Outputs in `out/blacksmith/`:
- `blacksmith.glb` — merged runtime multi-clip pack on your exact fitted skeleton
- `blacksmith.marks.json` — foot contacts, interrupt windows, station metadata, drift attribution
- `blacksmith.pack-manifest.json` + `pack-report.json` — per-clip & per-prop strict audit scoreboard
- `props/*.weapon-rig.json` — contact-fitted prop sockets & locked finger poses for your character's hands
- `critique/*/critique.mp4` + `prompt.md` — 2×2 multi-angle video proofs ready for a blind critic subagent

Incremental rebuilds are **SHA-256 cached** (~0.6 s on unchanged clips). Use `--only <clipId>` to iterate on one clip (transitively pulls `dependsOn` pose-chain deps), or `--force` to rebuild from scratch.

---

### Step 2 — Generate Missing Actions with Kimodo (`gpu-lab` or Google Colab)

When a profession needs a new action not yet in the library, author a 20-line `motion-choreo/1` JSON (see examples under [docs/motion/library/specs/](file:///home/agent/dev/asset-studio/docs/motion/library/specs/)) and run Best-of-N generation:

**Option A — Local GPU workstation (`gpu-lab`):**
```bash
./bin/studio motion generate docs/motion/library/specs/carpenter_saw_loop.choreo.json \
  --host gpu-lab --seeds 1,2,3,4 \
  --reference-rig /path/to/character.glb \
  --out out/carpenter_saw_raw.glb \
  --emit-soma-seed docs/motion/library/specs/carpenter_saw_loop.soma.json
```

**Option B — Google Colab GPU (zero SSH setup required via `colab` CLI):**
```bash
# 1. Start a High-RAM GPU session once (reuse across many clips!)
colab new -s motion-gpu --gpu L4       # or --gpu T4 --high-mem (50 GB RAM, fast allocation)

# 2. Generate single clip OR an entire directory of .choreo.json files in ONE model load!
./bin/studio motion generate path/to/choreos_dir/ \
  --host colab --colab-session motion-gpu \
  --text-encoder-device cpu --seeds 1,2,3 \
  --reference-rig /path/to/character.glb \
  --out-dir out/kimodo_batch/

# 3. Stop the Colab VM when finished to stop billing
colab stop -s motion-gpu
```

**Option C — Real Human Video Capture (GVHMR):**
When Kimodo struggles with subtle real-world biomechanics (heavy tool strikes, craft ergonomics), capture 2–5 s of clean video with `studio motion capture` (see [CAPTURE_GUIDE.md](file:///home/agent/dev/asset-studio/docs/motion/library/CAPTURE_GUIDE.md)):
```bash
./bin/studio motion capture clip.mp4 --host colab --start 12.0 --end 14.5 \
  --reference-rig /path/to/character.glb --station anvil_work \
  --loop --out out/captured.glb --critique-out out/critique/
```

**Promoting any winner into a portable Golden Seed (~45–90 KB pure JSON):**
Never commit huge `.bvh` or baked character `.glb` blobs into the seed library. Export a compact, rest-neutralized Y-up metres `soma-motion/1` seed that retargets cleanly onto **any** Parahuman height or build:
```bash
./bin/studio motion retarget out/kimodo_batch/candidates/carpenter_saw_loop_seed2.bvh \
  --rig mpfb-123 --reference-rig /path/to/character.glb \
  --out out/carpenter_saw_ret.glb \
  --emit-soma-seed docs/motion/library/specs/carpenter_saw_loop.soma.json \
  --seed-center-xz mean --seed-align-facing
```
Then register it in [docs/motion/library/index.json](file:///home/agent/dev/asset-studio/docs/motion/library/index.json) with `"source": { "kind": "glb", "path": "docs/motion/library/specs/..." }` and verify with `./bin/studio motion library verify`.

---

### Step 3 — Finish, Prop-Orient, Audit & Blind-Critique

Every clip in a `motion-pack/1` manifest automatically passes through:
1. **Prop Grip Fitting (`studio motion grip`):** Solves contact-driven finger wrap & socket transform per fitted body (aim for `fitScore >= 90`, `5/5` finger contact, `< 2 mm` penetration).
2. **Clip Finisher (`studio motion finish`):**
   - C0/C1 Hermite loop closure (`loop: true`, `loopBlendSec: 0.22..0.28`)
   - Canonical hub snaps (`hubIn` / `hubOut`: `stand_neutral`, `stand_carry_2h`, `sit_chair`, `kneel_work`, `combat_guard`)
   - Rolling-contact foot pinning + 2-bone leg IK (`pinFeet: true` for grounded work/sitting; `pinFeet: false` for in-place treadmill locomotion — Clip Finisher still grounds the lowest skinned sole to `y = 0`)
   - Tool-orientation IK (`handPins` with `plane=vertical`, `face=down`, `shaft=horiz`, `shaft=to-target`) + rigid prop finger locks (`lockPropFingers: true`)
   - Continuous temporal twist-helper solve (prevents 170° forearm twist flips)
3. **Strict Automated Gate (`studio motion audit-glb --strict`):**
   - Humanoid checks: `0` errors on floor penetration (`minFootY >= -3 mm`), foot slide, loop seam (`0° / 0 cm`), C1 velocity cliff, angular spikes, and HF tremor.
   - 6-check Mounted Prop Audit (for striking/holding tools): striking face alignment, shaft pitch, swing-plane alignment, target distance, head clearance (`>= 18 cm`), and station blockout clipping (`0 mm`).
4. **Fresh Unprimed Blind Visual Critique (Mandatory before promoting a seed to `golden`):**
   - Render a 2×2 multi-angle critique video (`--critique` or `studio motion critique --video --views quad-2x2 --station <id>`).
   - Hand `critique.mp4` + `prompt.md` to a **fresh subagent with zero context about what you changed**.
   - Never promote a clip to `golden` based on JSON metrics alone — always inspect the rendered video!

---

## Coordinate & Authoring Cheat Sheet (Top 8 Traps Avoided)

1. **Handedness (`parahuman-mpfb-123-v1` / SOMA):** `+Y` up, `+Z` forward, **`+X` is character's LEFT**, **`-X` is character's RIGHT**. Put `LeftHand` pins at positive X (`+0.14`) and `RightHand` pins at negative X (`-0.14`).
2. **Never hand-author locomotion in `motion-spec/1`:** In `parahuman-mpfb-123-v1`, `arm.direction = 0°` is T-pose sideways (`+90°` forward, `-60°` back), so hand-keyed arm swings easily flare sideways and legs misalign with torso balance. Always use Kimodo or GVHMR.
3. **Treadmill walk loop seam placement:** Never place frame `0` of an in-place walk loop on initial heel-strike — phase-shift the cycle so frame `0` sits in smooth mid-stance (constant belt velocity, zero heel-impact deceleration at the seam).
4. **Station height matching:** When capturing or prompting standing work (anvil `0.85 m`, workbench `0.90 m`), keep the source posture upright rather than hunched over a low table.
5. **Non-strike transition clips holding tools:** For `_in` / `_out` / `_ack` clips where a character carries a hammer/tongs without swinging, bind `"props": { "R": "hammer", "L": "tongs" }` (so fingers stay locked and critiques show both props) and set `"audit": { "auditProps": false }` so the strike-impact auto-detector doesn't false-fire while lowering the arm.
6. **Batch Kimodo directories, not one clip at a time:** Passing a folder of `.choreo.json` files to `studio motion generate <dir>` loads Kimodo + Llama-3 **once** on the GPU (~5–10× faster than invoking per clip).
7. **Colab High-RAM for Kimodo:** Use `--gpu L4` or `--gpu T4 --high-mem` (50 GB RAM) with `--text-encoder-device cpu` so Llama-3 8B sits comfortably in host RAM while Kimodo diffusion runs on CUDA.
8. **Stop idle Colab runtimes:** Always run `colab stop -s motion-gpu` once your batch finishes so compute units aren't burned while idle.
