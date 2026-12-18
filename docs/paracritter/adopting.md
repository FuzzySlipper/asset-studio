# Adopting Existing Creatures into Paracritter

Paracritter is built to make existing creature assets easier to leverage **without forcing a full project re-rig up front**. Strictness in the [`creature-v1` rig contract](./rig-contract.md) and gait/foot-slide checks is paired with two explicit conformance levels and studio-side tooling (`studio paracritter …`) that keeps onboarding incremental.

---

## 1. Conformance Levels (Reported, Never Enforced)

| Level | How it works | What a project gets immediately | Audit policy |
| :--- | :--- | :--- | :--- |
| **`adopted`** | Wraps any foreign-rigged GLB + a bone-map adapter (`--adapter` or `--bone-map`) as a `SpeciesPack` / `SpeciesKernel` with **zero re-rigging**. Keeps the foreign skeleton hierarchy, bone names, rest transforms, and native clips untouched. | Viewer/editor loading through `createSpeciesKernel` / `CritterModel`, canonical landmarks & tack slots (`saddle`, `collar`, `bridle`, …), coat variety tinting, GLB export, contract gap reporting, and creature motion auditing — with its own clips playing as-is. | Contract gaps, gait-family checks, and foot-slide checks emit **warnings with numbers** (exit code `0`) unless a project explicitly opts into failing on gait checks (`--fail-on-gait`). |
| **`conformant`** | Re-skeletons onto canonical `creature-v1` (`+Y` up, `+Z` forward, `+X` left, metres, `root` at `(0,0,0)`, `\|z_mid\| ≤ 5 mm`, canonical bone names & chains), carries mesh skin weights (rolling up unmapped spurs), and retargets/foot-replants clips. | Everything in `adopted`, **plus** shared family clip specs (`studio motion creature-bake`, `#11907`), cross-species clip retargeting (`studio motion retarget`), and strict admission checks for Rusty Engine. | Full `creature-v1` contract + gait/foot-slide/penetration checks enforced. |

---

## 2. Built-In Bone-Map Adapters

Shipped in-repo as standalone `paracritter-bone-map/1` JSON files under `packages/paracritter-data/adapters/` (derived from `packages/paracritter-data/bone-maps.json`; zero path dependency on any sibling repo):

```bash
./bin/studio paracritter adapters [--json]
```

| Adapter ID | Aliases | Target Family | Notable Convention Details |
| :--- | :--- | :--- | :--- |
| `rusty-wandering-ungulate` | `rusty-wandering/ungulate`, `rw-ungulate` | `quad-v1` | `.L`/`.R` limbs (`upperarm.L`, `fcannon.L`, `fhoof.L`, `cannon.L`, `hoof.L`); auto-reads sibling `<stem>.manifest.json`. |
| `rusty-wandering-plantigrade` | `rusty-wandering/plantigrade`, `rw-plantigrade` | `quad-v1` | Plantigrade/graviportal/low-slung/saurian (`hand.L`, `claw.L`, `foot.L`, `tail1..N`, `trunk1..N`); auto-reads sibling `.manifest.json`. |
| `rusty-wandering-bird` | `rusty-wandering/bird`, `rw-bird` | `avian-v1` | Bird/theropod/strider bipeds (`wing.L/R`, `cannon.L/R`, `hoof.L/R`). |
| `rusty-wandering-flyer` | `rusty-wandering/flyer`, `rw-flyer` | `flyer-v1` | Aerial flyers (`body`, `wing1..3.L/R`, `streamer1..2.L/R`). |
| `rusty-wandering-serpent` | `rusty-wandering/serpent`, `rw-serpent` | `serpent-v1` | Tail-led `body1..N` chains (preserved in `adopted`; reversed on convert). |
| `rusty-wandering-tripod` | `rusty-wandering/tripod`, `rw-tripod` | `tripod-v1` | `.L`/`.R`/`.C` tripedal limbs + `whip1..N`. |
| `rusty-wandering-many-limbed` | `rusty-wandering/many-limbed` | `polypod-v1` | Multi-pair `thigh1..3.L/R`, `arm1..3.L/R`. |
| `asset-pipeline-wolf` | `asset-pipeline-anymove/wolf-quadruped`, `asset-pipeline/wolf` | `quad-v1` | `anymove` quadruped/dragon rig (`scapula_L`, `fpaw_L`, `hpaw_L`, `tail1..N`, no `root` bone — virtual `root` injected on adopt, synthesized on convert). |
| `asset-pipeline-flyer` | `asset-pipeline-anymove/flyer-rig`, `asset-pipeline/flyer` | `flyer-v1` | `flyer_rig.py` (`spine_0..3`, `wing_L_0..2`, `leg_L_0..2`, `tail_0..N`). |
| `rusty-dagger-horse` | `rusty-dagger/horse`, `rd-horse` | `quad-v1` | Facing `-Z` (`facingOffsetDeg: 180`), rider-seat origin, `lf_1..4`/`rf_1..4`/`lh_1..4`/`rh_1..4`, single `spine` (mapped to `chest`; `spine_01` synthesized on convert). |
| `mesh2motion-fox` | `mesh2motion/fox`, `m2m-fox` | `quad-v1` | Mesh2Motion CC0 digitigrade quadruped + ventral spur rollups. |
| `mesh2motion-horse` | `mesh2motion/horse`, `m2m-horse` | `quad-v1` | Mesh2Motion CC0 unguligrade quadruped with separate hoof bones. |
| `mesh2motion-dragon` | `mesh2motion/dragon`, `m2m-dragon` | `quad-v1` | Mesh2Motion CC0 winged quadruped + wing feather digit chains. |
| `mesh2motion-bird` / `snake` / `spider` | `mesh2motion/bird`, `snake`, `spider` | `avian-v1` / `serpent-v1` / `arachnid-v1` | Additional Mesh2Motion CC0 non-quadruped packs. |

### Custom `--bone-map <file.json>`

Any project with a bespoke skeleton can supply a standalone JSON file instead of a built-in adapter. Both a full `paracritter-bone-map/1` object and a minimal flat dictionary (`{ "srcBone": "canonicalBone" }`) are accepted:

```json
{
  "schema": "paracritter-bone-map/1",
  "id": "my-game-quadruped",
  "targetFamily": "quad-v1",
  "facingOffsetDeg": 0,
  "boneMap": {
    "Root": "root",
    "Pelvis": "pelvis",
    "Spine": "spine_01",
    "Chest": "chest",
    "Neck": "neck_01",
    "Head": "head"
  },
  "rollupToCanonical": {
    "ManeSpur": "neck_01"
  }
}
```

---

## 3. CLI Workflow (`studio paracritter …`)

Every command supports `--json` for machine-readable output.

### Step 1: Adopt an existing GLB (`adopt`)

```bash
./bin/studio paracritter adopt path/to/creature.glb \
  [--adapter NAME | --bone-map custom.bone-map.json] \
  [--species my-creature] \
  [--source-manifest path/to/creature.manifest.json] \
  [--clip-glb extra-walk.glb,extra-idle.glb] \
  --out-dir ./adopted/my-creature [--json]
```

What `adopt` does:
1. Auto-detects the source convention (or applies `--adapter` / `--bone-map`) and auto-discovers a sibling `<stem>.manifest.json` if present (pass `--source-manifest none` to disable).
2. Wraps the GLB with **zero re-rigging** into a `SpeciesPack` (`.aspack`), preserving foreign bone names, hierarchy, rest matrices, and vertex weights (injecting an identity virtual `root` only if the rig has no `root` bone so native clips play untouched).
3. Verifies end-to-end loading through `createSpeciesKernel` + `createCritter` and samples its native clips.
4. Writes:
   - `<species>.manifest.json` (`paracritter-manifest/1`, `conformance: "adopted"`, valid against `creature-manifest.schema.json`),
   - `<species>.aspack` (loadable directly via `initSpeciesPackFromFile()`),
   - `<species>.adopted.json` (lightweight bundle descriptor usable directly with `audit` and `convert`).

### Step 2: Audit gaps & motion (`audit`)

```bash
./bin/studio paracritter audit ./adopted/my-creature/my-creature.adopted.json \
  [--clip walk] [--fail-on-gait] [--json]
```

(You can also pass a raw `.glb` or `.manifest.json` directly.)

What `audit` reports:
- **Conformance level** (`adopted` vs `conformant`) and matched adapter.
- **Contract gap report** (`gaps`):
  - `missingRequiredSlots` & `missingOptionalSlots`,
  - `unmappedSourceBones` (with parent-chain `rollupTarget`),
  - `chainLengths` vs contract min/max bounds,
  - `ikLegs` (resolved count, source & canonical chains, rest bend angle in degrees),
  - `restPose` (`facing`, `facingDotZ`, `originZMidM` vs `±5 mm` limit, `hasRootBone`, `minFootYM`),
  - `axes` (`up`, `forward`, `left`, `rootScale`, `rootRotationDeg`, `matchesContract`),
  - `conversionSteps` (exact preview of what `convert --to conformant` will change).
- **Creature motion audit** (`motionAudit`): scale-normalized foot slide (`% S`), ground penetration (`mm` / `% S` on joints and skinned surface), jitter/pops, stance sweep, toe forward dot, IK bend polarity, and loop seam checks.
- **Warning policy for adopted creatures:** by default, adopted creatures exit `0` (`status: "warn"`) with full measured numbers on both contract gaps and gait/foot-slide findings. Pass `--fail-on-gait` when a project is ready to enforce gait-family and foot-slide checks as hard failures on an adopted creature.

### Step 3: Convert to `conformant` (`convert`)

```bash
./bin/studio paracritter convert ./adopted/my-creature/my-creature.adopted.json \
  --to conformant \
  --out ./conformant/my-creature.glb \
  [--clips idle,walk,run] \
  [--pack-out ./conformant/my-creature.aspack] \
  [--no-replant-feet] [--json]
```

What `convert --to conformant` does:
1. Runs a baseline `before` audit.
2. Builds a clean canonical `creature-v1` skeleton (`+Y` up, `+Z` forward, `+X` left, metres, `root` at `(0,0,0)`, `|z_mid| ≤ 5 mm`), applying any required facing rotation (e.g. `+180°` Y for `-Z`-facing mounts) and synthesizing missing required contract bones (such as `root`, `spine_01`, `neck_01`, or collapsed metapodials).
3. Transfers every `SkinnedMesh` onto the canonical skeleton, rolling unmapped/helper bone weights onto their mapped canonical parent (`rollupToCanonical` or parent-chain walk) and renormalizing top-4 weights to `1.0`.
4. Retargets selected/all clips onto the canonical skeleton with chain resampling and contract-driven 2-bone IK foot re-planting (skipping IK if pre-IK foot slide is already clean `< 2% S` and IK would worsen it).
5. Exports the conformant binary GLB (carrying `rigProfile`, `conformance: "conformant"`, and `paracritterManifest` in `asset.extras`) + `<out>.manifest.json` (+ optional `.aspack`).
6. Runs a strict post-conversion `after` audit and outputs a full **before/after report**.

---

## 4. Programmatic API (`@asset-studio/paracritter`)

All three operations are browser-safe and work on `ArrayBuffer` inputs with zero server dependencies:

```ts
import {
  adoptCreatureGlb,
  auditCreatureGlb,
  convertCreatureGlbToConformant,
  createCritter,
  registerSpeciesKernel,
} from '@asset-studio/paracritter';

// 1. Adopt without re-rigging and play native clips through SpeciesKernel
const adopted = await adoptCreatureGlb(glbArrayBuffer);
registerSpeciesKernel(adopted.kernel);
const critter = createCritter({ species: adopted.species });
critter.playClip(adopted.clips[0].name);

// 2. Audit gaps + motion (warnings by default on adopted; opt in with failOnAdoptedGait)
const report = await auditCreatureGlb(glbArrayBuffer, { failOnAdoptedGait: false });

// 3. Convert to conformant creature-v1 with before/after report
const converted = await convertCreatureGlbToConformant(glbArrayBuffer, { to: 'conformant' });
```

Node filesystem helpers (`loadCustomBoneMapFile`, `loadSourceManifestFile`, `resolveCompanionManifestPath`) live in `@asset-studio/paracritter/node`.

---

## 5. When to Stay `adopted` vs. What Converting Costs

- **Stay `adopted`** when an existing creature already has the animations your game needs, uses a bespoke non-contract skeleton (e.g. a first-person mount with custom viewmodel framing or a unique boss rig), or you want immediate Studio viewing, tack slots, coat variety, and numeric motion diagnostics without touching your asset pipeline.
- **Convert to `conformant`** when you want to share family clip packs (`studio motion creature-bake`), retarget animations across species, enforce strict origin/facing/gait contracts in CI, or onboard the creature into a unified Rusty Engine creature pipeline.
- **What converting changes (costs to check after conversion):**
  - Bone names change to canonical `creature-v1` names (game code referencing hardcoded foreign bone names for sockets or ragdolls must switch to canonical names or manifest `anchors`/`legs`).
  - Origin and facing are normalized (`root` at `(0,0,0)`, `|z_mid| ≤ 5 mm`, facing `+Z`), so code assuming a `-Z` first-person mount orientation or rider-seat origin should read manifest `anchors` (e.g. `rider_seat`) instead of relying on an offset root.
  - Clips are resampled onto the canonical skeleton (check the before/after report's per-clip foot slide, penetration, and `ikBend` status; if an existing authored clip has inverted IK bend or heavy source penetration, rebaking from a family clip spec via `studio motion creature-bake` is usually cleaner than patching the legacy clip).
