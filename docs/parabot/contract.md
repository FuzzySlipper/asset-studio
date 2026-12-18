# Parabot Modular Robot & Exoskeleton Bug Contract (`parabot-v1`)

> **Status:** Draft for Patch review (`#11940`, Workstream A of `#11931`).  
> **Machine-readable contract files:** [`packages/parabot-data/`](../../packages/parabot-data/README.md) (`families.json`, `joints.json`, `material-zones.json`, `schemas/*.schema.json`, `samples/*`).  
> **Rule:** Parabot B (`#11941`) and Parabot C (`#11942`) freeze runtime code and starter kits against this contract after Patch reviews and accepts it.

---

## 1. Purpose & Design Principles

`@asset-studio/parabot` is Asset Studio's unified **segmented rigid-shell & socket-assembled character framework** for both **hard-surface robots/mechs** and **exoskeleton alien bugs/arthropods**, with first-class **non-gore tactile combat feedback** and **crowd-friendly runtime performance**.

1. **Loose hard-surface authoring without smooth-skinning drama.** Unlike `@asset-studio/parahuman` (94 anatomical morphs, smooth LBS skinning, skin painting, draped cloth) and `@asset-studio/paracritter` (organic quadruped coats and multi-bone deformation), robots and exoskeleton bugs are watertight rigid segments bound **100% rigidly (`weight = 1.0`) to a single bone**, snapped socket-to-socket with overlapping joint hardware.
2. **Reuse existing Parahuman & Paracritter rig contracts.** Parabot does **not** invent parallel rig profiles. Bipedal bots/bugs target `mixamo-22` (human scale + T-pose bind for zero-retarget clip reuse), while multi-legged bugs and walkers target existing `creature-v1` profiles (`arachnid-v1`, `avian-v1`, `quad-v1`) and `@asset-studio/motion`'s `declarative-gait` clip baker.
3. **Crowd-fast by default (`1–2` draw calls per character).** Default runtime exports merge parts into one `SkinnedMesh` per material bucket with per-vertex `_PARABOT_PART_ID` (`0..63`) for 64-bit instanced bitmask visibility shaders AND contiguous `partRanges` for zero-shader index-buffer fallback and zero-duplication debris slicing.
4. **Pure PBR meshes — no Stage 3 `vdtm-texture`.** Hard-surface robots and chitin shells render cleanly as standard glTF 2.0 PBR meshes via tintable material zones + optional vertex-color AO/edge-wear (`COLOR_0`) or authored GLB textures. Stage 3 multi-view sprite/VDTM baking is intentionally out of scope.
5. **Zero-server runtime, `sand3d`-powered offline authoring.** Runtime assembly, editor, and `packages/embed` are 100% zero-server TypeScript. Concise `*.sand3d.py` part recipes compile offline via a quarantined Blender worker (`workers/py/blender/compile_sand3d_part.py`) into standard low-poly `.glb` + `.part.json` catalog modules—sharing the exact same `parabot-part/1` contract as imported sculpted/Dust GLBs and `@asset-studio/proc-mesh` modules.
6. **Standalone sibling package.** `@asset-studio/parabot` sits beside `@asset-studio/paracritter` and `@asset-studio/parahuman` without refactoring `@asset-studio/parahuman`.

---

## 2. Coordinate System & Naming Convention

- **Axes & units:** Right-handed glTF Y-up: **`+Y` up, `+Z` forward, `+X` character's left**, units in **metres**, ground contact plane at **`y = 0`**.
- **Strict lowercase `snake_case` + `_l`/`_r` (no dots):** Matching Paracritter D3 (`docs/paracritter/rig-contract.md`) and avoiding Three.js `PropertyBinding` track-splitting bugs:
  - **Socket IDs, slot IDs, weakpoint IDs, hardpoint bones:** `^[a-z][a-z0-9_]*$` (e.g. `shoulder_l`, `hip_r`, `thorax_back`, `armor_chest_front`, `hardpoint_shoulder_l`). Never `.L`/`.R` or `armor.chest`.
  - **Exported mesh/part names:** `^(part|armor|stump|weakpoint|joint)_[a-z0-9_]+$` (e.g. `part_arm_l`, `armor_chest_front`, `stump_shoulder_l`, `weakpoint_core_chest`).
  - **Catalog / family / joint slugs:** `^[a-z0-9][a-z0-9_-]*$` (e.g. `biped-bot`, `chassis-industrial`, `ball-gimbal`).
  - **Canonical skeleton bones:** `mixamorig:*` strictly reserved for `mixamo-22` joints; lowercase `snake_case` + `_l`/`_r` for all `creature-v1` joints.

---

## 3. Body Families & Canonical Rig Profile Reuse (`parabot-families/1`)

Authoritative definitions live in [`packages/parabot-data/families.json`](../../packages/parabot-data/families.json). Every Parabot family maps onto an already-registered `@asset-studio/motion` rig profile:

| Parabot Family | Domain | Canonical Rig Profile | Rig Contract | Default Clip Source | Rest Bind Convention |
|---|---|---|---|---|---|
| `biped-bot` *(Starter Kit 1)* | `robot` | `mixamo-22` | `humanoid-v1` | Existing humanoid `mixamo-22` clips | Canonical Mixamo T-pose, human scale (`hips Y ∈ [0.55, 1.35] m`) |
| `biped-bug` | `bug` | `mixamo-22` | `humanoid-v1` | Existing humanoid `mixamo-22` clips | Canonical Mixamo T-pose, human scale + optional dorsal carapace / rear abdomen |
| `hexapod-bug` *(Starter Kit 2)* | `bug` | `arachnid-v1` (3 leg pairs) | `creature-v1` | `declarative-gait` (6-leg alternating tripod) | Grounded radial arch (`originZMaxM ≤ 5 mm`), upward knee pole `[0, 1, 0]` |
| `arachnid-bug` | `bug` | `arachnid-v1` (4 leg pairs) | `creature-v1` | `declarative-gait` (8-leg wave) | Grounded radial arch + optional scorpion `tail` |
| `reverse-joint-mech` | `robot` | `avian-v1` | `creature-v1` | `declarative-gait` (digitigrade biped) | Digitigrade backward-bending hock + swivel chassis + optional weapon pods |
| `quad-walker` | `robot` | `quad-v1` | `creature-v1` | `declarative-gait` (4-leg walker) | Four-legged mech chassis + dorsal armor/turret |

### 3.1 Socket-Position → Canonical-Bone-Frame Derivation

Snapping parts socket-to-socket determines **exact world joint positions** automatically, while skeleton **bone orientations** are synthesized from the target rig profile's canonical rest basis so inherited clips never twist limbs:

1. **Position derivation:** Starting from the root part (`pelvis` or `thorax`), each child part's `mountTransform` snaps to its parent's named `childSockets[attachTo]` world transform. Each slot's owning bone head is placed at that snapped socket world position.
2. **Canonical orientation synthesis:**
   - For `mixamo-22`, bone rest world orientations use `MIXAMO_22_BONE_SPECS` canonical T-pose basis (`+Y` along bone, `+Z` down `-Y` on arms, `+Z` forward on torso/legs).
   - For `creature-v1`, bone rest world orientations use `buildContractBoneWorldQuat(head, tail)` (`+Y` along bone `head → tail`, `+X` closest to world `+X`, `+Z = +X × +Y`).
3. **Virtual pass-through & leaf bones:** When one rigid shell spans multiple canonical joints (e.g. a 1-piece industrial chassis spanning `mixamorig:Spine` + `Spine1` + `Spine2`, a forearm cannon replacing `RightForeArm` + `RightHand`, or a hexapod femur spanning `leg_01_coxa_l` + `leg_01_femur_l`), the assembler emits the spanned canonical bones at explicit `passThroughBones` coordinates (or linear interpolation along the segment when omitted) and emits required `*_tip` leaves on `creature-v1`. Every vertex remains bound 100% rigidly to its single owning bone, and `studio motion audit-glb` passes with zero missing joints.

```mermaid
flowchart TD
    pelvis["pelvis (mixamorig:Hips)"] -->|waist| chassis["chassis (Spine2 + virtual Spine/Spine1)"]
    chassis -->|neck| head["head (Head + virtual Neck)"]
    chassis -->|shoulder_l| aul["arm_upper_l (LeftArm + virtual LeftShoulder)"]
    aul -->|elbow_l| all["arm_lower_l (LeftForeArm)"]
    all -->|wrist_l| hl["hand_l (LeftHand)"]
    chassis -->|shoulder_r| aur["arm_upper_r (RightArm + virtual RightShoulder)"]
    aur -->|elbow_r| alr["arm_lower_r: forearm-cannon (RightForeArm + virtual RightHand)"]
    chassis -.->|armor_chest_front| acf["armor_chest_front (ablative plate)"]
    chassis -.->|recessed inside| wp["weakpoint_core_chest (protectedBy: armor_chest_front)"]
    pelvis -->|hip_l / hip_r| legs["leg_upper -> leg_lower -> foot (+ virtual ToeBase)"]
```

---

## 4. Two-Half Rigid Joint Hardware (`parabot-joints/1`)

Authoritative specs live in [`packages/parabot-data/joints.json`](../../packages/parabot-data/joints.json).

To guarantee **strict 1-bone rigid weight purity (`maxBoneInfluencesPerVertex = 1`, `weight = 1.0`, `0%` triangle stretch)** and zero runtime look-at/aim constraints, **all 8 joint hardware styles** are modeled as two-half rigid overlapping assemblies:

- **Proximal half** (socket cup, clevis U-bracket, piston outer housing, flanged sleeve cup, slew base ring, flared chitin collar, membrane socket rim): **100% bound to the parent bone**. Stays attached on the body surrounding the `stumpCap` when the child detaches.
- **Distal half** (gimbal sphere, hinge barrel/pin, plunger knuckle, nested spherical bellows rings, turret collar, inner chitin cuff, condyle ball): **100% bound to the child bone**. Rotates cleanly inside the proximal cup and detaches as part of the limb debris.

| Style ID | Domain | DOF | Proximal Half (Parent Bone) | Distal Half (Child Bone) |
|---|---|---|---|---|
| `ball-gimbal` | `robot` | 3-DOF ball | `socket_cup_collar` | `gimbal_sphere_stem` |
| `clevis-hinge` | `robot` | 1-DOF hinge | `clevis_u_bracket` | `hinge_barrel_pin` |
| `hydraulic-piston` | `robot` | 1-DOF hinge | `piston_housing_collar` | `piston_plunger_knuckle` |
| `corrugated-sleeve` | `robot` | 3-DOF ball | `flanged_sleeve_cup` | `nested_spherical_rings` |
| `turret-ring` | `robot` | 1-DOF yaw | `slew_base_ring` | `slew_turret_collar` |
| `chitin-overlap-collar` | `bug` | 3-DOF ball | `flared_chitin_collar` | `inner_chitin_cuff` |
| `segmented-membrane-bellows` | `bug` | 1-DOF hinge | `membrane_socket_rim` | `nested_membrane_rings` |
| `socket-condyle` | `bug` | 3-DOF ball | `condyle_socket_cup` | `condyle_ball` |

---

## 5. Crowd-Fast Export & Visibility Masking (`parabot-manifest/1`)

Exporting 25–35 separate `SkinnedMesh` nodes per robot or bug creates thousands of draw calls in swarm scenes. Parabot therefore defaults to **`exportMode: "merged"`** (with optional **`exportMode: "split"`** for Blender/DCC inspection):

### 5.1 Merged Draw-Call Budget (`1–2` Draw Calls / Character)
- All rigid parts sharing a material bucket are merged into one `SkinnedMesh`: typically **`parabot_opaque`** (1 draw call) and optionally **`parabot_emissive`** (1 draw call for optics/cores/biolum sacs), sharing one `skins[0]` skeleton.
- Every vertex carries:
  - `JOINTS_0 = [boneIndex, 0, 0, 0]`, `WEIGHTS_0 = [1, 0, 0, 0]` (100% rigid single-bone weight),
  - **`_PARABOT_PART_ID`** (standard glTF 2.0 `_`-prefixed custom scalar vertex attribute, integer `0..63`),
  - Optional `COLOR_0` vertex-color AO/edge-wear.

### 5.2 Dual Runtime Visibility Protocol (Instanced Crowd Shader + Zero-Shader Fallback)
1. **Crowd / GPU-Instanced Bitmask Path (recommended for `rusty-engine` crowds):**
   - Each character instance stores a 64-bit visibility mask `uvec2 visMask` (8 bytes/instance), initialized directly from `manifest.crowd.initialVisMask = [lo_u32, hi_u32]`.
   - In the vertex shader:
     ```wgsl
     let word = select(visMask.x, visMask.y, partId >= 32u);
     let bit  = 1u << (partId & 31u);
     if ((word & bit) == 0u) {
         // Collapse detached part / hidden stump to degenerate triangle before rasterization
         out.clip_pos = vec4<f32>(0.0, 0.0, 0.0, 0.0);
     }
     ```
   - **Result:** 100+ robots or alien bugs—each with different missing limbs, stripped armor plates, and revealed stumps—render in **1–2 instanced draw calls total** with zero CPU index-buffer churn.
2. **Zero-Custom-Shader Fallback Path:**
   - Every `parts[i]` entry in `parabot.manifest.json` records its exact contiguous **`range: { indexStart, indexCount, vertexStart, vertexCount }`** inside `meshName`.
   - Any engine or viewer without the bitmask shader simply copies the active `range` index slices into the draw index buffer whenever a detach event occurs (rare, not per frame), still keeping `1–2` draw calls per character.

---

## 6. Non-Gore Combat Feedback, Colliders & Debris Extraction

1. **Recessed Joint Stumps (`kind: "stump"`):**
   - Pre-authored clean interior caps (`sheared-conduit-servo`, `sparking-hydraulic-port`, `sealed-chitin-cup`, `luminescent-chitin-vent` — never wet gore).
   - Modeled **strictly recessed inside** the parent socket (`recessedDepthM > 0`) so generic glTF viewers that ignore `extras` show zero poke-through or Z-fighting when intact.
   - Exported with `initialVisible: false` (bit = `0` in `crowd.initialVisMask`). When part `k` detaches, runtime clears bit `k` (and every ID in `damage.cascadePartIds`) and sets bit `damage.revealStumpPartId`.
2. **Physically Uncovered Weakpoints (`kind: "weakpoint"`):**
   - Glowing reactor cores or bioluminescent sacs sit physically recessed beneath ablative plates (`armor_chest_front`, `carapace_dorsal`).
   - Listed in `manifest.weakpoints[]` with **`protectedByPartIds`** and **`damageMultiplier`**. While any protecting part ID is still intact, the weakpoint is armored/untargetable; once all protecting parts detach, the weakpoint is physically uncovered and crit-targetable with zero pop-in artifacts.
3. **Unified Bone-Local Collider & Zero-Duplication Debris Spawning:**
   - Each part declares one tight bone-local `collider` (`box` | `capsule` | `sphere`) used **both** for intact locational raycast hit detection (transformed by `bone`'s live world matrix) AND as the tumbling rigid-body physics collider on detach.
   - Because merged skinned vertices live in character bind-pose space, `debrisPivotOffset` (world-space center of mass at bind) lets runtime extract `[vertexStart..vertexCount]` + `[indexStart..indexCount]` directly from the merged mesh, subtract `debrisPivotOffset`, attach `collider` + `massKg`, and spawn the debris body at `bone`'s live world transform.
   - When `cascadeChildren: true`, `debrisMode` tells runtime whether to fuse the detached subtree (`"whole-subtree"`) or pop children as separate tumbling pieces (`"shatter-children"`).
4. **O(1) Gameplay Role Lookup (`roleSummary`):**
   - `mobilityPartIds`, `weaponPartIds`, `sensorPartIds`, `armorPartIds`, and `coreWeakpointIds` let AI/locomotion react immediately (limping when mobility parts drop, switching ranged → melee when weapon arms break, blind/erratic behavior on sensor loss).

---

## 7. Unified Part Authoring Contract (`parabot-part/1`) & `sand3d` Integration

All three part authoring paths produce the **exact same `parabot-part/1` catalog entry**:

1. **`sand3d`-compiled hard-surface / chitin parts (`source.compiler: "sand3d"`):**
   - Authored as concise 15–35 line Python scripts (`*.sand3d.py`) targeting low-poly crowd budgets (`s3d.facets(8..12)`, ~100–350 vertices/part).
   - Compiled offline via quarantined `workers/py/blender/compile_sand3d_part.py` into `<id>.glb` + `<id>.part.json`.
   - **Script conventions:**
     - `s3d.units("m")` and `s3d.facets(8..12)`.
     - Materials named with the canonical prefix **`zone:<zoneName>`** (e.g. `zone:primaryArmor`, `zone:frameJoints`, `zone:emissiveOptics`, `zone:dorsalChitin`) so `materials.zoneMap` populates automatically.
     - Exported `MOUNT` (`s3d.Frame`, proximal attach origin) and `SOCKETS` (`dict[str, s3d.Frame | dict]`, distal child sockets) so the compiler extracts exact socket positions/orientations and tight colliders automatically.
2. **Imported sculpted / AI / `comfyui-dust` GLBs (`source.compiler: "external" | "dust" | "blender"`):**
   - Any external `.glb` paired with a `parabot-part/1` JSON declaring `attachTo`, `mountTransform`, `childSockets`, `materials.zoneMap` (or `preserveAuthoredMaterials: true` to keep painted textures), and optional `collider` (auto-derived from bounds if omitted).
3. **Pure-TS procedural parts (`source.kind: "proc-mesh"`):**
   - Inline `proc-mesh/1` recipes used for auto-filled 2-half joint hardware, procedural stump caps, and zero-asset test fixtures.

---

## 8. PBR Material Zones (`parabot-material-zones/1`) & Locked-RNG Recipes (`parabot-recipe/1`)

- **Material zones ([`material-zones.json`](../../packages/parabot-data/material-zones.json)):**
  - Robot zones: `primaryArmor`, `secondaryTrim`, `frameJoints`, `emissiveOptics`, `stumpInterior`.
  - Bug zones: `dorsalChitin`, `ventralPlates`, `jointMembrane`, `emissiveAccents`, `stumpInterior`.
  - Optional `finish.wear` scalar (`0..1`) modulates baked vertex-color cavity/edge-wear (`COLOR_0`) and surface roughness with zero custom shaders required.
  - 6 starter presets ship in contract data (`industrial-ochre`, `arctic-scout`, `crimson-siege`, `emerald-mantis`, `obsidian-scarab`, `amber-wasp`).
- **4-stream locked RNG recipes (`parabot-recipe/1`):**
  - Splits procedural variation into four independent deterministic PRNG streams: **`frame`**, **`parts`**, **`joints`**, and **`finish`**, with stream locks (`locks.streams`) and per-slot locks (`locks.slots`).
  - `slots` always stores **explicit per-slot `partId`s**, so left/right asymmetry (e.g. left manipulator + right forearm cannon; left scythe + right crusher pincer) is native in the schema while `frame.mirrorLR` remains an editor/generator convenience.

---

## 9. Validation Invariants (Enforced by Parabot A Tests & Parabot B Validator)

1. Every family `rigProfile` exists in `@asset-studio/motion`'s `rig-registry.ts`, and every slot's canonical `bone` / `passThroughBones` / `leafBone` is recognized by that profile.
2. Zero dots in socket IDs, slot IDs, weakpoint IDs, hardpoint bone names, and part mesh names (`mixamorig:*` reserved strictly for `mixamo-22` joints).
3. Every `partId` in a manifest is unique in `0..63`, and bit `partId` of `crowd.initialVisMask` equals `initialVisible ? 1 : 0` (all `stump` parts have `initialVisible === false`).
4. In `merged` export mode, every part's `range` lies inside its `meshName`, has `indexCount % 3 === 0`, and has zero overlap with any sibling part in the same mesh; summed indices/vertices match `crowd.meshes[]`.
5. Every `cascadePartIds`, `revealStumpPartId`, `protectedByPartIds`, and `roleSummary` reference resolves to a valid part/weakpoint in the same manifest (`revealStumpPartId` must target a `stump` part; `protectedByPartIds` must target detachable armor/structural parts).
6. Runtime GLB validation (Parabot B): strict 1-bone rigid weights (`WEIGHTS_0 = [1, 0, 0, 0]`, `0%` triangle stretch), zero floating socket gaps, and passing `@asset-studio/motion` `auditGlbAnimation` on the family's target rig profile.
