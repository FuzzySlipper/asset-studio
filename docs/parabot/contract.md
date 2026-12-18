# Parabot Modular Robot & Exoskeleton Bug Contract (`parabot-v1`)

> **Status:** Draft for review (`#11940`, Workstream A of `#11931`).  
> **Machine-readable contract files:** [`packages/parabot-data/`](../../packages/parabot-data/README.md) (`families.json`, `joints.json`, `material-zones.json`, `schemas/*.schema.json`, `samples/*`).  
> **Rule:** Parabot B (`#11941`) and Parabot C (`#11942`) freeze runtime code and starter kits against this contract after review acceptance.

---

## 1. Purpose & Design Principles

`@asset-studio/parabot` is Asset Studio's unified **segmented rigid-shell & socket-assembled character framework** for both **hard-surface robots/mechs** and **exoskeleton alien bugs/arthropods**, with first-class **non-gore tactile combat feedback** and **crowd-friendly runtime performance**.

1. **Loose hard-surface authoring without smooth-skinning drama.** Unlike `@asset-studio/parahuman` (94 anatomical morphs, smooth LBS skinning, skin painting, draped cloth) and `@asset-studio/paracritter` (organic quadruped coats and multi-bone deformation), robots and exoskeleton bugs are watertight rigid segments bound **100% rigidly (`weight = 1.0`) to a single bone**, snapped socket-to-socket with overlapping joint hardware.
2. **Reuse existing Parahuman & Paracritter rig contracts.** Parabot does **not** invent parallel rig profiles. Bipedal bots/bugs target `mixamo-22` (human scale + T-pose bind for zero-retarget clip reuse), while multi-legged bugs and walkers target existing `creature-v1` profiles (`arachnid-v1`, `avian-v1`, `quad-v1`) and `@asset-studio/motion`'s `declarative-gait` clip baker.
3. **Crowd-fast by default (`1–2` draw calls per character).** Default runtime exports consolidate opaque material zones via a `16×1` palette LUT texture into **1 single-primitive glTF mesh** (`parabot_opaque`) plus at most **1 single-primitive emissive mesh** (`parabot_emissive`). Every vertex carries `_PARABOT_PART_ID` (`0..63`) for 64-bit instanced bitmask visibility shaders AND every logical part lists its exact contiguous `slices[]` across buckets for zero-shader index-buffer fallback and multi-bucket debris extraction.
4. **Pure PBR meshes — no Stage 3 `vdtm-texture`.** Hard-surface robots and chitin shells render cleanly as standard glTF 2.0 PBR meshes via tintable material zones + optional vertex-color AO/edge-wear (`COLOR_0`) or authored GLB textures. Stage 3 multi-view sprite/VDTM baking is intentionally out of scope.
5. **Zero-server runtime, `sand3d`-powered offline authoring.** Runtime assembly, editor, and `packages/embed` are 100% zero-server TypeScript. Concise `*.sand3d.py` part recipes compile offline via a quarantined Blender worker (`workers/py/blender/compile_sand3d_part.py`) into standard low-poly `.glb` + `.part.json` catalog modules—sharing the exact same `parabot-part/1` contract as imported sculpted/Dust GLBs and `@asset-studio/proc-mesh` modules.
6. **Standalone sibling package.** `@asset-studio/parabot` sits beside `@asset-studio/paracritter` and `@asset-studio/parahuman` without refactoring `@asset-studio/parahuman`.

---

## 2. Coordinate System & Naming Convention

- **Axes & units:** Right-handed glTF Y-up: **`+Y` up, `+Z` forward, `+X` character's left**, units in **metres**, ground contact plane at **`y = 0`**.
- **Strict lowercase `snake_case` + `_l`/`_r` (no dots):** Matching Paracritter D3 (`docs/paracritter/rig-contract.md`) and avoiding Three.js `PropertyBinding` track-splitting bugs:
  - **Socket IDs, slot IDs, weakpoint IDs, hardpoint bones:** `^[a-z][a-z0-9_]*$` (e.g. `shoulder_l`, `hip_r`, `thorax_back`, `armor_chest_front`, `hardpoint_shoulder_l`). Never `.L`/`.R` or `armor.chest`.
  - **Exported mesh/part names:** `^(part|armor|stump|weakpoint|joint)_[a-z0-9_]+$` (e.g. `part_arm_l`, `armor_chest_front`, `stump_shoulder_l`, `weakpoint_core_chest`, `joint_shoulder_l_proximal`).
  - **Catalog / family / joint slugs:** `^[a-z0-9][a-z0-9_-]*$` (e.g. `biped-bot`, `chassis-industrial`, `ball-gimbal`).
  - **Canonical skeleton bones:** `mixamorig:*` strictly reserved for `mixamo-22` joints; lowercase `snake_case` + `_l`/`_r` for all `creature-v1` joints.

---

## 3. Body Families, Canonical Socket Graph & Rig Profile Reuse (`parabot-families/1`)

Authoritative definitions live in [`packages/parabot-data/families.json`](../../packages/parabot-data/families.json). Every Parabot family declares:
1. Its target **`rigProfile`** in `@asset-studio/motion` (`mixamo-22`, `arachnid-v1`, `avian-v1`, `quad-v1`).
2. Its canonical **`sockets`** DAG (`socketId -> { parentSocket, ownerSlot, role, defaultJointStyle }`), where every socket's `ownerSlot` belongs to `family.slots`, `parentSocket === slots[ownerSlot].attachTo`, and every `parentSocket` chain terminates at `null` with zero cycles.
3. Its **`slots`** table (`slotId -> { attachTo, bone, passThroughBones?, leafBone?, virtualRootBone?, optionalVirtualLeaf? }`), where every non-root `attachTo` resolves to a declared family socket.

| Parabot Family | Domain | Canonical Rig Profile | Rig Contract | Default Clip Source | Rest Bind Convention |
|---|---|---|---|---|---|
| `biped-bot` *(Starter Kit 1)* | `robot` | `mixamo-22` | `humanoid-v1` | Shared `mixamo-22` clip pack | Canonical Mixamo T-pose, human scale (`hips Y ∈ [0.55, 1.35] m`) |
| `biped-bug` | `bug` | `mixamo-22` | `humanoid-v1` | Shared `mixamo-22` clip pack | Canonical Mixamo T-pose, human scale + optional dorsal carapace / rear abdomen |
| `hexapod-bug` *(Starter Kit 2)* | `bug` | `arachnid-v1` (3 leg pairs) | `creature-v1` | `declarative-gait` (`paracritter-manifest/1`) | Grounded radial arch (`originZMaxM ≤ 5 mm`), upward knee pole `[0, 1, 0]` |
| `arachnid-bug` | `bug` | `arachnid-v1` (4 leg pairs) | `creature-v1` | `declarative-gait` (`paracritter-manifest/1`) | Grounded radial arch + optional scorpion `tail` |
| `reverse-joint-mech` | `robot` | `avian-v1` | `creature-v1` | `declarative-gait` (`paracritter-manifest/1`) | Digitigrade backward-bending hock + swivel chassis + optional weapon pods |
| `quad-walker` | `robot` | `quad-v1` | `creature-v1` | `declarative-gait` (`paracritter-manifest/1`) | Four-legged mech chassis + dorsal armor/turret |

### 3.1 Socket-Position → Canonical-Bone-Frame Derivation

Snapping parts socket-to-socket determines **exact world joint positions** automatically, while skeleton **bone orientations** are synthesized from the target rig profile's canonical rest basis so inherited clips never twist limbs. To guarantee every canonical bone receives **exactly one** unambiguous bind position:

1. **Unique bone-origin ownership (`definesBoneOrigin`):** Every slot in `families.json` declares `definesBoneOrigin: true | false`. For any canonical bone in a family, **at most one** structural slot sets `definesBoneOrigin: true` and locates that bone's bind origin. Surface/armor/hardpoint slots that share an existing bone (`definesBoneOrigin: false`, such as `armor_chest_front` or `pauldron_l`) snap their mesh geometry to their own mount socket (`armor_chest_front`, `pauldron_l`) and inherit the bind transform of their shared bone without ever moving or duplicating it.
2. **Single-bone vs. multi-bone spanning parts (`owningBoneLocal` & `passThroughBones`):**
   - For a normal single-bone structural slot (`definesBoneOrigin: true`, no ancestor `passThroughBones`), its owning bone head sits at its snapped proximal mount socket (`owningBoneLocal = [0, 0, 0]`).
   - When one rigid shell spans **ancestor** canonical bones (e.g. `chassis-industrial`, which mounts at `waist = [0, 1.08, 0]` and spans `mixamorig:Spine → Spine1 → Spine2`), the part's `passThroughBones` places the intermediate ancestors (`Spine` at local `[0, 0.06, 0]` → world `[0, 1.14, 0]`; `Spine1` at `[0, 0.16, -0.01]` → world `[0, 1.24, -0.01]`) and **`owningBoneLocal`** places the selected skinning bone strictly beyond its ancestors (`Spine2` at local `[0, 0.26, -0.01]` → world **`[0, 1.34, -0.01]`**, below `neck = [0, 1.50, -0.02]`). If `owningBoneLocal` or `passThroughBones` are omitted on a spanning part, the assembler linearly interpolates the spanned chain monotonically from the proximal mount socket toward the primary distal child socket.
   - When one rigid shell spans a **distal** bone (e.g. `forearm-cannon-r` replacing `RightForeArm + RightHand`), `RightForeArm` sits at `elbow_r` (`owningBoneLocal = [0, 0, 0]`) while `passThroughBones["mixamorig:RightHand"]` emits the distal leaf bone cleanly.
   - Every child socket's `localOffset` on that bone is computed strictly in that single canonical bone bind frame: `socket.worldPosition = bone_bind_world + R_bone * socket.localOffset` (equivalently `socket.localOffset = R_bone^T * (socket.worldPosition - bone_bind_world)` using the canonical bone rotation `R_bone`).
3. **Canonical orientation synthesis:**
   - For `mixamo-22`, bone rest world orientations use `MIXAMO_22_BONE_SPECS` canonical T-pose basis (`+Y` along bone, `+Z` down `-Y` on arms, `+Z` forward on torso/legs).
   - For `creature-v1`, bone rest world orientations use `buildContractBoneWorldQuat(head, tail)` (`+Y` along bone `head → tail`, `+X` closest to world `+X`, `+Z = +X × +Y`). Every vertex remains bound 100% rigidly (`weight = 1.0`) to its single owning bone, and `studio motion audit-glb` passes with zero missing joints.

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

### 4.1 Joint Ownership Packing (`crowd.jointRepresentation`)
To stay comfortably inside the 64-bit crowd bitmask (`maxParts = 64`) on multi-legged bugs and full humanoids, every manifest explicitly declares `crowd.jointRepresentation`:
- **`"folded-into-owner"` (default for crowds):** Each socket's proximal joint half is merged into its parent part's `partId` (recorded in `part.foldedJoints.proximalSockets`), and its distal joint half is merged into its child part's `partId` (recorded in `part.foldedJoints.distalSocket`). When the child detaches, the distal half automatically flies off with the limb and the proximal collar remains on the parent around the revealed stump—consuming **zero extra bitmask IDs**.
- **`"explicit-entries"` / `"hybrid"`:** Any joint that needs independent visibility toggling or separate debris emits explicit `kind: "joint_proximal"` (stays on parent) and `kind: "joint_distal"` (listed in the child part's `cascadePartIds`) entries, as demonstrated on `elbow_r` in [`biped-bot.manifest.json`](../../packages/parabot-data/samples/biped-bot.manifest.json).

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

## 5. Crowd-Fast Export, Material Consolidation & Multi-Bucket Masking (`parabot-manifest/1`)

Exporting 25–35 separate `SkinnedMesh` nodes per robot or bug creates thousands of draw calls in swarm scenes. Parabot therefore defaults to **`exportMode: "merged"`** (with optional **`exportMode: "split"`** for Blender/DCC inspection):

### 5.1 Material Consolidation & Draw-Call Budget (`1–2` Draw Calls / Character)
In glTF 2.0, every distinct material on a mesh creates a separate draw primitive. To achieve a true **`1–2` draw call** budget while keeping distinct per-zone PBR roughness and metalness (e.g. painted enamel `primaryArmor` + bare steel `frameJoints` + matte `secondaryTrim`):
- **`materialConsolidation: "packed-zone-lut"` (default in `merged` mode):**
  - All opaque material zones (`primaryArmor`, `secondaryTrim`, `frameJoints`, `stumpInterior` or `dorsalChitin`, `ventralPlates`, `jointMembrane`, `stumpInterior`) are **strictly non-emissive** (`emissive = #000000`, `emissiveIntensity = 0`) and consolidate into **ONE single-primitive glTF mesh (`parabot_opaque`, `primitiveCount: 1`)** backed by a tiny `16×1` `NEAREST`-filtered `baseColorTexture` + `metallicRoughnessTexture` LUT (each vertex's `TEXCOORD_0` maps to its zone's `lutIndex` texel center, leaving `COLOR_0` free for vertex-color AO/edge-wear).
  - All glowing surfaces—visors, reactor cores, plasma coils, bioluminescent sacs, **and any glowing spark/conduit rings or luminescent vents inside stumps**—assign to the emissive zone (`emissiveOptics` / `emissiveAccents`) inside **ONE additional single-primitive glTF mesh (`parabot_emissive`, `primitiveCount: 1`)** (a glowing stump simply carries 2 slices under its single `partId`, as demonstrated by `stump_elbow_r` in [`biped-bot.manifest.json`](../../packages/parabot-data/samples/biped-bot.manifest.json)).
  - **Total budget:** `drawCallCount <= 2` (`sum(meshes[].primitiveCount) === drawCallCount`) for all material-zone characters, with zero dropped emission and zero extra textures on `parabot_opaque`.
- **Authored-texture parts (`preserveAuthoredMaterials: true`):**
  - When an imported sculpted/textured GLB part preserves its own bespoke PBR textures, each distinct authored glTF material emits one `materialBucket: "custom"` single-primitive entry in `crowd.meshes[]`, explicitly accounted for in `crowd.drawCallCount`.

### 5.2 Multi-Bucket Parts & Dual Visibility Protocol
A single logical detachable part (such as `forearm-cannon-r`, which has opaque `CannonHousing`/`HeatShroud`/`BarrelRail` AND an emissive `PlasmaCoil`) spans multiple material buckets under **one `partId`**:
- Every vertex in every bucket belonging to that part is stamped with the **same `_PARABOT_PART_ID`** scalar (`0..63`) and `JOINTS_0 = [boneIndex, 0, 0, 0]`, `WEIGHTS_0 = [1, 0, 0, 0]`.
- In `parabot.manifest.json`, the part declares **`slices[]`** — one contiguous `{ meshName, materialBucket, indexStart, indexCount, vertexStart, vertexCount }` entry per bucket it occupies.
- **GPU-Instanced Bitmask Path (recommended for `rusty-engine` crowds):**
  - Each character instance stores a 64-bit visibility mask `uvec2 visMask` (8 bytes/instance), initialized from `crowd.initialVisMask = [lo_u32, hi_u32]`.
  - Both `parabot_opaque` and `parabot_emissive` evaluate the exact same bit check in the vertex shader:
    ```wgsl
    let word = select(visMask.x, visMask.y, partId >= 32u);
    let bit  = 1u << (partId & 31u);
    if ((word & bit) == 0u) {
        out.clip_pos = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    }
    ```
  - Clearing bit `partId` hides **both** the opaque cannon body and its emissive plasma coil atomically across 100+ instanced characters in `1–2` instanced draw calls total.
- **Zero-Custom-Shader Fallback Path:**
  - Any engine without the bitmask shader iterates `part.slices[]` and omits all slices of masked-off parts when rebuilding each mesh bucket's index buffer on detach (rare event), and extracts **all** of `part.slices[]` when spawning the detached rigid debris mesh.

---

## 6. Non-Gore Combat Feedback, Exact Debris Transform & Colliders

### 6.1 Recessed Joint Stumps & Physically Uncovered Weakpoints
1. **Recessed Joint Stumps (`kind: "stump"`):**
   - Clean pre-authored non-gore interior caps (`sheared-conduit-servo`, `sparking-hydraulic-port`, `sealed-chitin-cup`, `luminescent-chitin-vent`).
   - Schema requires **`recessedDepthM > 0`** (`exclusiveMinimum: 0`), placing stump geometry strictly recessed inside the parent socket envelope so generic glTF viewers show zero poke-through or Z-fighting when intact.
   - Always exported with `initialVisible: false` (bit = `0` in `crowd.initialVisMask`). When part `k` detaches, runtime clears bit `k` (and all `damage.cascadePartIds`) and sets bit `damage.revealStumpPartId`.
2. **Physically Uncovered Weakpoints (`kind: "weakpoint"`):**
   - Glowing reactor cores or bioluminescent sacs sit physically recessed beneath ablative plates (`armor_chest_front`, `carapace_dorsal`).
   - Declared in `manifest.weakpoints[]` with **`protectedByPartIds`** and **`damageMultiplier > 1`**. While any protecting part ID remains intact, the weakpoint is armored/untargetable; once all protecting parts detach, it is physically uncovered and crit-targetable with zero pop-in artifacts.

### 6.2 Detach State Machine: Pre-Event Debris Membership vs. Post-Event Mask Clearing

Because a parent part's `cascadePartIds` can list both child limbs and child-level stumps (so detaching a shoulder after its elbow already detached never leaves a floating `stump_elbow_r`), runtime **MUST** distinguish **debris membership** from **visibility clearing** using the pre-event 64-bit visibility mask $V_{\text{pre}}$:

1. **Guard:** If bit $k$ is already `0` in $V_{\text{pre}}$, part $k$ is already detached (no-op).
2. **Debris membership set $D(k, V_{\text{pre}})$:**
   $$D(k, V_{\text{pre}}) = \{k\} \cup \{ c \in \text{cascadePartIds}(k) \mid \text{bit}(V_{\text{pre}}, c) = 1 \}$$
   - Hidden/unrevealed stumps (`bit = 0`) are **excluded** from debris.
   - Already-detached children (`bit = 0`) are **excluded** from debris (never recreated).
   - An **already-revealed** stump sitting on a previously severed sub-joint (`bit = 1`) IS physically bolted onto the parent segment, so it rightfully detaches with the parent segment.
3. **Post-event visibility mask $V_{\text{post}}$:**
   - Clear bit $k$ and every bit in $\text{cascadePartIds}(k)$ unconditionally (idempotent cleanup of the entire subtree).
   - If `revealStumpPartId` is defined on part $k$, set bit `revealStumpPartId` to `1`.

**Worked detach orders on `biped-bot.manifest.json` (`arm_upper_r` = `6`, `forearm-cannon-r` = `7`, `pauldron_r` = `16`, `joint_elbow_r_proximal` = `17`, `joint_elbow_r_distal` = `18`, `stump_shoulder_r` = `21`, `stump_elbow_r` = `22`):**
- **Order A — Intact shoulder detach (`detach(6)` from initial mask):**
  - Pre-event visible bits in subtree: `{6, 7, 16, 17, 18}` (`22` is `0`).
  - Extracted debris $D = \{6, 7, 16, 17, 18\}$ (excludes hidden `stump_elbow_r` `22`).
  - $V_{\text{post}}$ clears `{6, 7, 16, 17, 18, 22}` and sets `stump_shoulder_r` (`21`) = `1`.
- **Order B — Sequential detach (`detach(7)` then `detach(6)`):**
  - Step 1 (`detach(7)`): $D_1 = \{7, 18\}$ (opaque+emissive cannon + distal elbow yoke; `17` remains on `RightArm`). $V_1$ clears `{7, 18}` and sets `stump_elbow_r` (`22`) = `1`.
  - Step 2 (`detach(6)` from $V_1$): Pre-event visible bits in subtree are `{6, 16, 17, 22}` (`7` and `18` are `0`). Extracted debris $D_2 = \{6, 16, 17, 22\}$ (excludes already-detached cannon `7` & distal `18`, carries visible `stump_elbow_r` `22` capping the severed elbow). $V_2$ clears `{6, 7, 16, 17, 18, 22}` and sets `stump_shoulder_r` (`21`) = `1`.

### 6.3 Exact Bone-Local Debris Extraction & Spawn Transform (Zero Pose Jump)
Because merged skinned vertices $v_{\text{bind}}$ are stored in character bind-pose space (origin at feet), while both `collider.center` and **`debrisPivotLocal`** are stored in the owning bone $b$'s **local frame** (metres), converting each part in $D(k, V_{\text{pre}})$ into a shared rigid-body debris frame uses the exact glTF `inverseBindMatrix` $M_{\text{IBM}}(b) = M_{\text{bind}}(b)^{-1}$ and live animated bone world transform $M_{\text{live}}(b)$:

1. **Extract debris mesh vertices into debris-local space** (centered at center of mass, aligned with bone $b$'s local axes):
   $$v_{\text{debris}} = M_{\text{bind}}(b)^{-1} \cdot v_{\text{bind}} - \text{debrisPivotLocal}$$
   *(Applied to every slice in `part.slices[]` for every $p \in D(k, V_{\text{pre}})$; for `debrisMode: "whole-subtree"`, cascade child parts $c \in D(k, V_{\text{pre}}) \setminus \{k\}$ bound to bone $b_c$ transform into the detached root bone $b$'s live frame via $v_{\text{debris}} = M_{\text{live}}(b)^{-1} M_{\text{live}}(b_c) M_{\text{bind}}(b_c)^{-1} v_{\text{bind}} - \text{debrisPivotLocal}$.)*
2. **Convert bone-local hitbox collider into the same debris-local space:**
   $$c_{\text{debris}} = \text{collider.center} - \text{debrisPivotLocal}$$
   *(Keeping identical `shape`, `halfExtents`/`radius`/`height`, `axis`, and `rotationDeg`.)*
3. **Spawn the rigid-body debris entity at exact live world transform:**
   $$M_{\text{debris,world}} = M_{\text{live}}(b) \cdot \text{Translate}(\text{debrisPivotLocal})$$

**Exact alignment proof (rest AND arbitrarily rotated bind/live poses):**
$$M_{\text{debris,world}} \cdot v_{\text{debris}} = M_{\text{live}}(b) \cdot T(p) \cdot \big(T(-p) \cdot M_{\text{bind}}(b)^{-1} \cdot v_{\text{bind}}\big) = M_{\text{live}}(b) \cdot M_{\text{bind}}(b)^{-1} \cdot v_{\text{bind}} = v_{\text{live}}$$
$$M_{\text{debris,world}} \cdot c_{\text{debris}} = M_{\text{live}}(b) \cdot \big(p + (\text{collider.center} - p)\big) = M_{\text{live}}(b) \cdot \text{collider.center} = c_{\text{live}}$$

#### Worked Numerical Example (`forearm-cannon-r` on rotated `mixamorig:RightForeArm`)
- **Bind bone `mixamorig:RightForeArm`:** world origin $t_{\text{bind}} = [-0.46, 1.42, -0.04]$, canonical Mixamo X-Bot right-arm orientation $R_{\text{bind}}$ (`+X_bone = [0, 0, -1]`, `+Y_bone = [-1, 0, 0]` outward along arm, `+Z_bone = [0, -1, 0]` down).
- **Cannon muzzle vertex in bind mesh:** $v_{\text{bind}} = [-0.80, 1.42, -0.04]$ (0.34 m past elbow along `-X`).
- **Bone-local collider & debris pivot:** `collider.center = [0, 0.17, 0]` (midpoint along `+Y_bone`), `debrisPivotLocal = [0, 0.17, 0]`.
- **In bone-local frame:** $M_{\text{bind}}^{-1} v_{\text{bind}} = R_{\text{bind}}^T ([-0.34, 0, 0]) = [0, 0.34, 0]$.
- **In debris-local frame:** $v_{\text{debris}} = [0, 0.34, 0] - [0, 0.17, 0] = [0, 0.17, 0]$; $c_{\text{debris}} = [0, 0.17, 0] - [0, 0.17, 0] = [0, 0, 0]$ (collider centered right on debris COM!).
- **At rest ($M_{\text{live}} = M_{\text{bind}}$):** $M_{\text{debris,world}}$ has origin $t_{\text{bind}} + R_{\text{bind}}[0, 0.17, 0] = [-0.63, 1.42, -0.04]$ and rotation $R_{\text{bind}}$. Transforming $v_{\text{debris}}$ yields $[-0.63, 1.42, -0.04] + R_{\text{bind}}[0, 0.17, 0] = [-0.80, 1.42, -0.04] = v_{\text{bind}}$, and transforming $c_{\text{debris}}$ yields $[-0.63, 1.42, -0.04]$ — **0.000 m error**.
- **At a 45° elbow bend ($M_{\text{live}} = M_{\text{bind}} \cdot R_x(45^\circ)$):** $M_{\text{debris,world}} \cdot v_{\text{debris}} = M_{\text{live}} \cdot [0, 0.34, 0] = v_{\text{live}}$, keeping both mesh and collider locked to the exact posed cannon orientation and position.

### 6.4 O(1) Gameplay Role Lookup (`roleSummary`)
`mobilityPartIds`, `weaponPartIds`, `sensorPartIds`, `armorPartIds`, and `coreWeakpointIds` let runtime AI/locomotion react immediately (limping when mobility parts drop, switching ranged → melee when weapon arms break, degraded targeting on sensor loss).

---

## 7. Animation Manifest Reference (`manifest.animation`)

Every `parabot-manifest/1` file MUST include an `animation` block telling `rusty-engine` exactly how to locate its clip GLB and animation manifest. Relative URIs resolve against the directory containing `parabot.manifest.json` (matching glTF 2.0 URI resolution):

| `animation.mode` | Required Fields | Typical Use |
|---|---|---|
| `"shared-pack"` | `clipPackUri`, `manifestSchema` (`"asset-studio.motion-pack/1"`), optional `manifestUri` & `clipMap` | `biped-bot` / `biped-bug` referencing a shared `mixamo-22` humanoid clip pack (e.g. `../motion-packs/mixamo-22/humanoid.clips.glb`). |
| `"external-manifest"` | `manifestUri`, **`clipPackUri`**, `manifestSchema` (`"paracritter-manifest/1"`), optional `clipMap` | `hexapod-bug`, `arachnid-bug`, `reverse-joint-mech`, `quad-walker` referencing their baked `declarative-gait` `paracritter-manifest/1` timing/IK metadata (`manifestUri`) AND the corresponding baked clips GLB (`clipPackUri`, required because `paracritter-manifest/1` carries timing metadata with no embedded GLB URI). |
| `"embedded"` | `manifestSchema: "embedded-glb"` | Self-contained GLB carrying its own baked `animations[]` tracks. |

The optional `clips` table mirrors Rusty Engine / Paracritter clip timing (`seconds`, `loops`, `plantsFeet`, `speed`) for quick inspection without loading the external clip pack.

---

## 8. Unified Part Authoring Contract (`parabot-part/1`) & `sand3d` Integration

All three part authoring paths produce the **exact same `parabot-part/1` catalog entry**:

1. **`sand3d`-compiled hard-surface / chitin parts (`source.compiler: "sand3d"`):**
   - Authored as concise 15–35 line Python scripts (`*.sand3d.py`) targeting low-poly crowd budgets (`s3d.facets(8..12)`, ~100–350 vertices/part).
   - Compiled offline via quarantined `workers/py/blender/compile_sand3d_part.py` into `<id>.glb` + `<id>.part.json`.
   - **Script conventions:** `s3d.units("m")`, `s3d.facets(8..12)`, materials named `zone:<zoneName>` (auto-populating `materials.zoneMap`), and exported `MOUNT` (`s3d.Frame`) + `SOCKETS` (`dict[str, s3d.Frame | dict]`) for automatic socket and tight collider extraction.
2. **Imported sculpted / AI / `comfyui-dust` GLBs (`source.compiler: "external" | "dust" | "blender"`):**
   - Any external `.glb` paired with a `parabot-part/1` JSON declaring `attachTo`, `mountTransform`, `childSockets`, `materials.zoneMap` (or `preserveAuthoredMaterials: true`), and optional `collider` (auto-derived from bounds if omitted).
3. **Pure-TS procedural parts (`source.kind: "proc-mesh"`):**
   - Inline `proc-mesh/1` recipes used for auto-filled 2-half joint hardware, procedural stump caps, and zero-asset test fixtures.

---

## 9. PBR Material Zones (`parabot-material-zones/1`) & Locked-RNG Recipes (`parabot-recipe/1`)

- **Material zones ([`material-zones.json`](../../packages/parabot-data/material-zones.json)):**
  - Robot zones: `primaryArmor`, `secondaryTrim`, `frameJoints`, `stumpInterior` (opaque LUT) + `emissiveOptics` (emissive bucket).
  - Bug zones: `dorsalChitin`, `ventralPlates`, `jointMembrane`, `stumpInterior` (opaque LUT) + `emissiveAccents` (emissive bucket).
  - Optional `finish.wear` scalar (`0..1`) modulates baked vertex-color cavity/edge-wear (`COLOR_0`) and surface roughness with zero custom shaders required.
  - 6 starter presets ship in contract data (`industrial-ochre`, `arctic-scout`, `crimson-siege`, `emerald-mantis`, `obsidian-scarab`, `amber-wasp`).
- **4-stream locked RNG recipes (`parabot-recipe/1`):**
  - Splits procedural variation into four independent deterministic PRNG streams: **`frame`**, **`parts`**, **`joints`**, and **`finish`**, with stream locks (`locks.streams`) and per-slot locks (`locks.slots`).
  - `slots` always stores **explicit per-slot `partId`s**, so left/right asymmetry (e.g. left manipulator + right forearm cannon; left scythe + right crusher pincer) is native in the schema while `frame.mirrorLR` remains an editor/generator convenience.

---

## 10. Validation Invariants (Enforced by Parabot A Tests & Parabot B Validator)

1. All 3 schemas compile against the JSON Schema Draft 2020-12 metaschema, and every part, recipe, and runtime manifest validates against its published schema (including shape-specific positive collider dimensions, positive `recessedDepthM`, and mode-specific `animation` references).
2. Every family `rigProfile` exists in `@asset-studio/motion`'s `rig-registry.ts`; every family `sockets` graph is an acyclic tree rooted at `null` with `parentSocket === slots[ownerSlot].attachTo`; every slot's `attachTo` resolves to a declared family socket; every slot bone is recognized by `isKnownProfileBone`.
3. Zero dots in socket IDs, slot IDs, weakpoint IDs, hardpoint bone names, and part mesh names (`mixamorig:*` reserved strictly for `mixamo-22` joints).
4. Every `partId` in a manifest is unique in `0..63`, and bit `partId` of `crowd.initialVisMask` equals `initialVisible ? 1 : 0` (all `stump` parts have `initialVisible === false`).
5. In `merged` export mode, every `crowd.meshes[]` entry has `primitiveCount === 1`, `drawCallCount === sum(primitiveCount)`, and every `parts[].slices[]` range is non-overlapping, has `indexCount % 3 === 0`, and packs contiguously to match `crowd.meshes[]` vertex and index totals. Multi-bucket parts share one `partId` across buckets.
6. Every `cascadePartIds`, `revealStumpPartId`, `protectedByPartIds`, and `roleSummary` reference resolves cleanly (`revealStumpPartId` targets a `stump`; `protectedByPartIds` targets detachable parts), and paired recipe + manifest assemblies cover 100% of enabled recipe slots plus authored part `stumpCap` reveals.
7. Debris transform math (`v_debris`, `c_debris`, `M_debris_world`) preserves exact live world vertex and collider alignment across offset `debrisPivotLocal` and rotated bind/live bone transforms.
8. Runtime GLB validation (Parabot B): strict 1-bone rigid weights (`WEIGHTS_0 = [1, 0, 0, 0]`, `0%` triangle stretch), zero floating socket gaps, and passing `@asset-studio/motion` `auditGlbAnimation` on the family's target rig profile.
