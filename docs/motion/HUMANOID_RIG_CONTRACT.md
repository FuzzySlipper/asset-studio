# Humanoid Rig Contract (`humanoid-v2` / `ue5-core-82`)

> **Status:** Locked canonical standard across `asset-studio`, `parahuman`, `rusty-worlds`, and `rusty-engine`.  
> **Machine-readable source of truth:** [`packages/motion/src/authoring/humanoid-rig-contract.json`](../../packages/motion/src/authoring/humanoid-rig-contract.json)

This document defines the **one** humanoid skeleton all new characters, animation packs, prop sockets, and engine runtimes target. It adopts the **UE5 Manny/Quinn & MetaHuman core** directly — keeping exact UE5 bone names, hierarchy, metacarpals, twist numbering, and bone local axes — while stripping MetaHuman's 242 offline RigLogic RBF correctives, 20 individual toe joints, and `-90°` Z-up root wrapper.

---

## 1. Coordinate System & Root Invariant

| Property | Locked Standard |
| --- | --- |
| **Handedness & Units** | Right-handed glTF 2.0, **metres** (`scale = 1.0`, never `0.01` cm) |
| **World Axes** | `+Y` up, `+Z` forward, `+X` character-left |
| **Ground Plane** | `y = 0.0` at soles; origin `(0, 0, 0)` on the floor between the feet |
| **`root` Bone Transform** | **Identity** (`T = [0,0,0]`, `Q = [0,0,0,1]`, `S = [1,1,1]`) — zero `-90°` Z-up `Armature`/`Root` rotation |
| **Skin Influences** | Strict **max 4 weights/vertex** (`JOINTS_0`/`WEIGHTS_0` only, renormalized to `1.0`) |
| **Naming** | Lowercase `snake_case`, `_l` / `_r` side suffixes; forbidden `.`, `:`, spaces |
| **Face** | Canonical 8 morph targets (`blink_L`, `blink_R`, `mouth_open`, `mouth_oh`, `mouth_smile`, `mouth_frown`, `brow_up`, `brow_furrow`) + `eye_l` / `eye_r` gaze bones (no 870-joint face DNA at runtime) |

---

## 2. Joint Set: `ue5-core-82` (82 Joints = 66 Animated + 16 Twist)

All joints appear in strict **parent-before-child** order in `skins[0].joints`:

| Region | Count | Joints | Parent |
| --- | ---: | --- | --- |
| **Root** | 1 | `root` *(non-deforming)* | — |
| **Spine / Neck / Head** | 11 | `pelvis` → `spine_01` → `spine_02` → `spine_03` → `spine_04` → `spine_05` → `neck_01` → `neck_02` → `head` → `eye_l`, `eye_r` | `root` |
| **Arms (each side)** | 8 (4/side) | `clavicle_{l,r}` → `upperarm_{l,r}` → `lowerarm_{l,r}` → `hand_{l,r}` | `spine_05` |
| **Hands & Metacarpals (each side)** | 38 (19/side) | `thumb_01..03_{l,r}`, `{index,middle,ring,pinky}_metacarpal_{l,r}` → `{index,middle,ring,pinky}_01..03_{l,r}` | `hand_{l,r}` |
| **Legs (each side)** | 8 (4/side) | `thigh_{l,r}` → `calf_{l,r}` → `foot_{l,r}` → `ball_{l,r}` | `pelvis` |
| **Procedural Twists (each side)** | 16 (8/side) | `upperarm_twist_01/02_{l,r}`, `lowerarm_twist_01/02_{l,r}`, `thigh_twist_01/02_{l,r}`, `calf_twist_01/02_{l,r}` | respective limb bone |

### First person: a separate rig

First-person arms use [`fp-view-68`](FIRST_PERSON_RIG_CONTRACT.md), which is rooted at the eye and has weapon and camera joints. Its arms, hands and legs keep this rig's names, parents and axes, so grips, gloves and finger poses carry over. Full-body clips do not.

`ue5-fps-72`, a 72-joint subset of this rig without the eyes and leg twists, still works but is superseded for first person.

---

## 3. Bone Local Axes & Procedural Twist Rules

- **Body & limb bones** keep **exact UE5 Manny/Quinn / MetaHuman bone local frames** (`+X` along the bone on left/axial chains, mirrored `-X` on right-side limbs). Because `root` is normalized to Y-up identity, `pelvis` absorbs the single root frame conversion cleanly and every bone from `pelvis` down retains exact UE5 local rotations.
- **`eye_l` and `eye_r`** sit at each eye globe center with glTF world-aligned identity axes (`+Z` forward gaze, `+Y` up, `+X` left) so gaze yaw/pitch map directly to local Y/X rotations.
- **Twist bones** follow exact UE5 / MetaHuman DNA numbering and swing-twist shares around local axis `0` (`X`):

| Limb | Mode | Driver | `twist_01` Position & Share | `twist_02` Position & Share |
| --- | --- | --- | --- | --- |
| `upperarm_{l,r}` | `proximal_counter` | `upperarm_{l,r}` | Proximal (near shoulder): **-0.80** | Distal (near elbow): **-0.20** |
| `lowerarm_{l,r}` | `distal_follow` | `hand_{l,r}` | **Distal (near wrist)**: **+0.80** | **Proximal (near elbow)**: **+0.20** |
| `thigh_{l,r}` | `proximal_counter` | `thigh_{l,r}` | Proximal (near hip): **-1.00** | Distal (mid-thigh): **-0.50** |
| `calf_{l,r}` | `distal_follow` | `foot_{l,r}` | **Distal (near ankle)**: **+1.00** | **Proximal (near knee)**: **+0.50** |

> **Critical note when migrating from legacy `mpfb-123`:** MeshTailor numbered `lowerarm_twist_01/02` and `calf_twist_01/02` in the *opposite* direction from UE5/MetaHuman. Our converter (`convertCharacterGlbToUe5Core82`) and twist solvers handle the swap automatically.

---

## 4. Converting Bodies & Clips to `ue5-core-82`

### Body Conversion (MetaHuman 342, GNM 125, MPFB2 125 → `ue5-core-82`)

All body kernels target `ue5-core-82` cleanly with **0.00 mm rest-mesh displacement** (inverse bind matrices are recomputed for the exact UE5 bone frames at each character's fitted joint centers):

- **MetaHuman (342 joints, up to 12 weights):** Collapses the 242 RigLogic RBF helpers and 20 individual toe joints into their owning core/twist joints, normalizes `Root` → `root` (identity Y-up), adds `eye_l`/`eye_r`, and quantizes to strict 4 weights/vertex.
- **GNM / MPFB2 (125 joints):** Collapses 51 `h_*` helpers + `breast_{l,r}`, inserts `spine_05`, `neck_02`, and the 8 palm metacarpals, flips reversed `lowerarm_twist`/`calf_twist` numbering, reorients bone frames to UE5 axes, and renames `Root` → `root` and `eye.L`/`eye.R` → `eye_l`/`eye_r`.

```bash
# Convert any existing fitted character GLB (MetaHuman / GNM / MPFB2) to canonical ue5-core-82
./bin/studio motion convert-rig path/to/character.glb --rig ue5-core-82 --out out/character_ue5.glb

# Retarget & finish clips onto the locked ue5-core-82 character
./bin/studio motion retarget docs/motion/library/specs/villager_walk_loop.soma.json \
  --rig ue5-core-82 --reference-rig out/character_ue5.glb --out out/walk_ue5.glb
./bin/studio motion finish out/walk_ue5.glb --rig ue5-core-82 --reference-rig out/character_ue5.glb \
  --loop --loop-travel in_place --no-pin-feet --out out/walk_ue5_final.glb
./bin/studio motion audit-glb out/walk_ue5_final.glb --target-rig ue5-core-82 \
  --reference-rig out/character_ue5.glb --loop
```

---

## 5. Legacy Profiles & Migration Path

| Profile | Status | Notes |
| --- | --- | --- |
| **`ue5-core-82`** (`humanoid-v2`) | **Locked Canonical** | Target for all new bodies, packs, banks, and runtimes. |
| **`fp-view-68`** (`first-person-v1`) | **Locked Canonical (first person)** | Eye-rooted arms, legs, weapon and camera. See [`FIRST_PERSON_RIG_CONTRACT.md`](FIRST_PERSON_RIG_CONTRACT.md). |
| `ue5-fps-72` (`humanoid-v2-fps`) | **Superseded** | Strict 72-joint subset of `ue5-core-82`; use `fp-view-68`. |
| `mpfb-123` / `mpfb-57-fps` | **Legacy (maintenance only)** | Supported during transition for existing packs; migrate via `studio motion convert-rig --rig ue5-core-82` + `build-bank` with `"rig": "ue5-core-82"`. |
| `mixamo-22` | **Legacy (input source only)** | Still accepted as a *retarget input*; do not target for new characters. |

### Migration Order
1. **Asset Studio (this repo):** `humanoid-rig-contract.json` + `ue5-core-82` / `ue5-fps-72` in `rig-registry.ts`, `ue5-rig.ts` (skeleton builder, twist solver, GLB body converter), `soma-retarget.ts`, `clip-finisher.ts`, `audit-glb.ts`, `grip-solver.ts`, `parahuman.export_glb --rig ue5-core-82`, and `studio motion convert-rig` / `build-pack` / `build-bank`.
2. **Rusty Engine & Rusty Worlds:** Point `JointTwist` to the 8 `twistChains` in `humanoid-rig-contract.json`, switch body/clip packs to `"rig": "ue5-core-82"`, and verify `sameFrame` `rigSignature` + zero Z-up root folding needed.
3. **Games (Crossroads, Chaos, etc.):** Re-export cast bodies to `ue5-core-82` and re-run `studio motion build-bank` with `"rig": "ue5-core-82"` — all Golden `.soma.json` seeds and `.motion.json` specs re-bake automatically!
