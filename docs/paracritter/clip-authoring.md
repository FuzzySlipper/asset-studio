# Paracritter Clip Authoring (`creature-clip-spec/1`)

**Task:** `#11907` (Workstream B2 of `#11829`)  
**Depends on:** `#11905` (`creature-v1` rig contract — [rig-contract.md](./rig-contract.md)), `#11906` (rig-profile registry, creature audit & import retargeter)  
**Status:** Accepted (ADR-001 signed off by Patch on 2026-12-18)

---

## ADR-001: Shared Parametric Specs Baked Per Species (Not Shared Baked Clips)

> **Decision Status:** **Accepted** — signed off by Patch (2026-12-18).

### Decision

**Paracritter shares parametric clip *specs* (`creature-clip-spec/1`), baked per species into self-contained conformant `creature-v1` GLB clips + `paracritter-manifest/1` metadata.** We do **not** maintain a shared pack of baked creature keyframe clips retargeted at load time.

### Context & Rationale

Humanoids (UAL / Mixamo / Parahuman MPFB2) can share one baked clip library because human limb proportions vary within a narrow band (~15–25%) and every character has the same bipedal plantigrade foot geometry. Non-humanoid creatures span orders of magnitude in limb ratios, foot postures, and body plans:

| Axis | Variation across `quad-v1` alone | Why shared baked keys fail |
|---|---|---|
| **Leg length `S`** | `0.07 m` (rat) → `0.55 m` (wolf) → `1.14 m` (horse) → `2.1 m` (paraceratherium) | Dynamic similarity requires stride frequency $f \propto 1/\sqrt{S}$ and speed $v \propto \sqrt{S}$ (Froude scaling). Playing a horse's raw keyframe curve on a rat makes it float or skid wildly. |
| **Foot posture** | Digitigrade (wolf/cat), unguligrade (horse/deer), plantigrade (bear/sloth), graviportal (mammoth), hopper (rabbit) | Carpal lock, fetlock sink, metapodial slope, and rest knee/hock angles are fundamentally different; retargeted FK rotations either punch paws through `y = 0` or leave heels hovering. |
| **Segment ratios & chains** | Short legs + long torso (pig/badger) vs long legs + short torso (deer/horse); `tail` `0..16`, `spine` `1..6`, `neck` `1..6` | Ground contact depends on exact limb lengths and shoulder/hip span; raw joint curves cannot preserve zero foot slide across different proportions. |
| **Exotic families** | `avian-v1`, `flyer-v1`, `serpent-v1`, `arachnid-v1`, `tripod-v1`, `polypod-v1` | Different leg counts (0, 2, 3, 4, 6, 8+) and locomotion modes (axial travelling waves, 3-beat tripod, alternating 6-leg, wing flap/glide). |

This matches `rusty-wandering`'s proven production conclusion (`authoring/tools/creatures/README.md`, "Why the clips are generated"):

1. **Shared family specs, baked per species:** A single spec describes gait mechanics or action vocabulary in terms of `#11905` canonical slots and species gait figures (`seconds`, `stride`, `duty`, `phases`, `lift`, `bob`, `swayDeg`, `nodDeg`, etc.), and bakes flat local TRS keyframes against each species' exact rest skeleton.
2. **Zero-slide manifest speed:** Each locomotion clip is baked in-place with feet sweeping along `-Z` at exact constant ground speed $v_{\text{clip}}$ written to `<species>.manifest.json` (`clips.<id>.speed`), so Rusty Engine scales playback rate by $v_{\text{ground}} / v_{\text{clip}}$ with zero foot slide.
3. **Clear role for B1 retargeting:** The B1 chain-based creature retargeter (`retargetCreatureClip`, `#11906`) remains strictly an **import adapter** for external assets (Mesh2Motion CC0 packs, mocap, hand-authored GLBs). Authored Paracritter clips from B2 target `#11905` canonical slots directly and never round-trip through retargeting.

---

## Architecture: Pluggable, Strictly Siloed `CreatureClipGenerator`

All creature clip generation in `@asset-studio/motion` sits behind one backend-agnostic contract (`packages/motion/src/authoring/creature-clip/`):

```
creature-clip-spec/1 JSON  +  CreatureRigTarget (optional external GLB or species rest proportions)
                                      │
                                      ▼
                     CreatureClipGenerator (registry.ts)
                     ├── id: "procedural-animals"   [SILOED: backends/procedural-animals/]
                     │     MIT port of majidmanzarpour/threejs-procedural-animals (commit c95ae49)
                     │     16 quadruped species (wolf, dog, fox, cat, lion, cheetah, bear, rat,
                     │     rabbit, horse, deer, cow, pig, sheep, goat, boar), Froude scaling,
                     │     sliding scapula, pantograph hind IK, unguligrade carpal lock & fetlock sink,
                     │     spring tail, 10+ gaits & actions.
                     │
                     └── id: "declarative-gait"     [backends/declarative-gait/]
                           Port of rusty-wandering (gait.py, families.py) + rusty-dagger (horse.py)
                           All 7 creature-v1 families (quad-v1, avian-v1, flyer-v1, serpent-v1,
                           arachnid-v1, tripod-v1, polypod-v1): footfall phases -> gait.foot()
                           trajectories -> contract 2-bone leg IK + keyed spine/neck/head/jaw/tail/wings.
                                      │
                                      ▼
           Plain hierarchical glTF AnimationClip[] + conformant creature-v1 Skeleton
           + skins[0] / inverseBindMatrices + paracritter-manifest/1 (speed, loops, plantsFeet)
                                      │
                                      ▼
                    B1 Creature Audit (`auditGlbAnimation`)
```

### Strict Silo Invariant (`backends/procedural-animals/`)

- **Zero leakage:** No internal joint name (`scapTopL`, `mcpL`, `fcoffinL`, `hhoofR`, etc.), internal class (`QuadrupedMotion`, `ActionLayer`), or runtime assumption from `threejs-procedural-animals` may appear outside `packages/motion/src/authoring/creature-clip/backends/procedural-animals/`.
- **Single-line registration & self-contained tests:** Backends self-register on module import, and backend-specific tests live inside `backends/procedural-animals/procedural-animals.test.ts`. Dropping `backends/procedural-animals/` requires removing only its folder and the single side-effect import line `import './procedural-animals/index.js';` in `packages/motion/src/authoring/creature-clip/backends/index.ts`, with zero other edits to `src/` or shared tests.
- **Zero SDF / rendering dependencies:** The ported motion engine imports only `three` math/skeleton primitives (`Vector3`, `Quaternion`, `Matrix4`, `Euler`, `Bone`).
- **Hierarchical glTF conversion:** `QuadrupedMotion` writes unparented world `Matrix4` transforms. Inside `adapter.ts`, posed world transforms are converted directly into standard hierarchical local TRS keyframes on the `#11905` `creature-v1` bone tree (`root -> pelvis -> spine_01..N -> chest -> ...`) via exact `M_local[c] = inv(M_world[parent]) * M_world[c]` in topological parent-before-child order (emitting `.position` tracks only on bones translating `> 0.5 mm` relative to rest, such as `pelvis`, sliding scapulae, and lumbar `spine_03` when compression scale is stripped). Forward root XZ travel is stripped into manifest `speed` for loop-clean in-place clips, longitudinal origin recentering (`dZ = -0.5 * (z_fore + z_hind)`) enforces the ±5 mm origin invariant, species paw/hoof pad ground clearance is preserved (`0.0 mm` ground penetration), and non-uniform torso breathing scale is stripped by default (`stripBreathingScale: true`) for strict rigid-bone engines.

### Support Height Derivation (Non-Tail-Inclusive)

Per `image-to-3dlab` and `families.json`, `measureCreatureSupportMetrics(profile, bones)` computes:

- `supportHeightMetres`: mean rest world `Y` of the family's `supportReferenceBones` (`["pelvis", "chest"]` for `quad-v1`/`avian-v1`/`tripod-v1`/`polypod-v1`, `["pelvis"]` for `arachnid-v1`) minus mean rest foot contact `Y` — **never** a tail-inclusive bounding box.
- `meanLegLengthMetres`: canonical `S` via `measureCreatureBodyScaleM(profile, bones)`.
- `foreMetres`, `hindMetres`, `originZMidMetres`: rest contact longitudinal span & midpoint (`0 ± 0.005 m`).

---

## `creature-clip-spec/1` Schema Summary

```json
{
  "schema": "creature-clip-spec/1",
  "id": "hipparion-pack",
  "family": "quad-v1",
  "species": "hipparion",
  "backend": "declarative-gait",
  "footStyle": "unguligrade",
  "fps": 30,
  "stripBreathingScale": true,
  "clips": [
    { "id": "idle", "kind": "idle", "seconds": 3.0, "loops": true, "plantsFeet": true },
    {
      "id": "walk",
      "kind": "walk",
      "seconds": 1.2,
      "loops": true,
      "plantsFeet": true,
      "gait": {
        "stride": 1.92,
        "duty": 0.62,
        "phases": { "hl": 0.0, "fl": 0.25, "hr": 0.5, "fr": 0.75 },
        "lift": { "hind": 0.10, "fore": 0.14 },
        "bob": 0.02,
        "swayDeg": 2.0,
        "nodDeg": 4.0
      }
    }
  ]
}
```

- `backend`: `"procedural-animals"` or `"declarative-gait"`.
- `species`: species preset id (e.g. any of the 16 `procedural-animals` mammals, or `declarative-gait` presets such as `hipparion`, `horse`, `wolf`, `sloth`, `salt-monitor`, `axe-beak`, `collector`, `channel-sifter`, `brood-bearer`, `root-adder`, `streamer`, `orb-weaver`).
- `clips`: ordered array of clip requests. For `procedural-animals`, each clip specifies a `kind`/`action` (`idle`, `walk`, `trot`, `canter`, `gallop`, `jump`, `sit`, `lie`, `sleep`, `eat`, `drink`, `attack`, `hit`, `death`, etc.) with optional `speed` / `seconds` / `actionOptions`. For `declarative-gait`, each clip accepts full gait figures (`stride`, `duty`, `phases`, `lift`, `bob`, `swayDeg`, `nodDeg`, `spineFlexDeg`, `swingMetres`, `swingOutMetres`, `bendDeg`, `toePitchDeg`, `tailLiftDeg`, `armSwingDeg`, `waveSegments`) or inherits species/family defaults.

---

## Authoring CLI & Preview Surface

```bash
# List registered backends, families, species presets, and action vocabularies
./bin/studio motion creature-describe --json

# Bake from procedural-animals backend (wolf or horse) + verify with B1 audit
./bin/studio motion creature-bake --backend procedural-animals --species wolf \
  --clips idle,walk,trot,sit --out wolf.glb --manifest-out wolf.manifest.json --audit --json

# Bake from a creature-clip-spec/1 JSON file (selecting backend from spec)
./bin/studio motion creature-bake specs/hipparion.creature-motion.json \
  --out hipparion.glb --manifest-out hipparion.manifest.json --audit --json

# Bake directly onto an existing conformant creature-v1 GLB skeleton
./bin/studio motion creature-bake --backend procedural-animals --species horse \
  --reference-rig horse-rest.glb --clips idle,walk,trot,gallop --out horse-clips.glb --audit

# Zero-server contact sheet & side-by-side preview of any baked creature GLB
./bin/studio motion preview --glb hipparion.glb --clip walk \
  --ref reference-hipparion.glb --ref-clip walk --ref-mode side-by-side \
  --views side,three-quarter-right --times 0,0.24,0.48,0.72,0.96 --out sheet.png
```

---

## Target Clip Vocabulary (Goal List per Family)

- **`quad-v1`**: `rest`, `idle`, `walk`, `trot`, `canter`, `gallop`, `run`, `graze`, `eat`, `drink`, `sit`, `lie`, `sleep`, `alert`, `threat`, `attack`, `bite`, `kick`, `rear`, `jump`, `hurt`, `die` (+ winged `flap`, `glide`, `takeoff`, `land`)
- **`avian-v1`**: `rest`, `idle`, `walk`, `run`, `stalk`, `hop`, `peck`, `eat`, `alert`, `threat`, `attack`, `hurt`, `die`, `flap`, `glide`
- **`flyer-v1`**: `rest`, `hover`, `flap`, `glide`, `dive`, `attack`, `hurt`, `die`
- **`serpent-v1`**: `rest`, `idle`, `slither`, `swim`, `coil`, `strike`, `threat`, `eat`, `hang`, `drop`, `hurt`, `die`
- **`arachnid-v1`**: `rest`, `idle`, `walk`, `run`, `threat`, `attack`, `bite`, `hurt`, `die`
- **`tripod-v1`**: `rest`, `idle`, `walk`, `run`, `feed`, `threat`, `attack`, `hurt`, `die`
- **`polypod-v1`**: `rest`, `idle`, `walk`, `run`, `feed`, `threat`, `hurt`, `die`

---

## Visual Verification Proofs

Side-by-side and multi-species contact sheets rendered via `studio motion preview --glb`:

- **Declarative-gait carry-over (`rusty-wandering` `hipparion` walk vs Asset Studio `declarative-gait` `hipparion` walk):** [b2-hipparion-side-by-side.png](./images/b2-hipparion-side-by-side.png)
- **Siloed `procedural-animals` multi-species quadrupeds (`wolf` digitigrade & `horse` unguligrade):** [b2-procedural-quadrupeds.png](./images/b2-procedural-quadrupeds.png)
