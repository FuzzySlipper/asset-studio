# Paracritter Creature Rig Contract (`creature-v1`)

> **Status:** Draft for Patch review (`#11905`, Workstream A of `#11829`).  
> **Machine-readable contract files:** [`packages/paracritter-data/`](../../packages/paracritter-data/README.md) (`rig-contract.json`, `families.json`, `bone-maps.json`, `schemas/creature-manifest.schema.json`, `samples/*.manifest.json`).  
> **Rule:** No downstream Paracritter workstream (`#11906`–`#11912`) freezes code against this contract until Patch has reviewed and accepted it.

---

## 1. Purpose & Design Principles

1. **Authored-against first, adapted-to second.** Many creature clips do not exist yet and will be authored or generated against this contract. Existing project rigs and third-party solvers map onto the contract through adapters and siloed backends — they do not dictate canonical bone names.
2. **Centralize without forced migration.** Existing creatures from `rusty-wandering`, `rusty-dagger`, `asset-pipeline`, and `Mesh2Motion` can be **adopted** immediately via bone-map data adapters (keeping their clips and gaining viewer/editor/tack/variety/audit support), and **converted** to **conformant** `creature-v1` when a project is ready.
3. **Version by name, not bone count.** Chains (`spine`, `neck`, `tail`, `ear`, `trunk`, `wing_digit`) declare their own segment counts per species.
4. **Silo third-party solvers.** External kinematic engines (such as the MIT `threejs-procedural-animals` quadruped backend planned in `#11907`) interact with the contract strictly through canonical slots and output standard hierarchical glTF clips + manifests. No external naming convention leaks into `creature-v1`.
5. **Zero sibling-repo path dependencies.** All surveyed conventions were read as reference; adapters and contract data live self-contained inside `packages/paracritter-data/`.

---

## 2. Survey of Existing Conventions

Five creature rigging conventions were audited from source before designing `creature-v1`:

| Dimension | 1. `rusty-wandering` (`families.py`, ~55 species, 20 families) | 2. `asset-pipeline` (`anymove` wolf/dragon + `flyer_rig` / `hand_rig`) | 3. `rusty-dagger` (`mounts/horse.py` + `cart.py`) | 4. `Mesh2Motion` CC0 packs (`fox`, `horse`, `dragon`, `bird`, `snake`, `spider`) + `RIG_TEMPLATES` | 5. `threejs-procedural-animals` (MIT, commit `c95ae49`, 24 species, 6 plans) |
|---|---|---|---|---|---|
| **glTF Axes & Facing** | `+Y` up, `+Z` fwd, `+X` left, metres (Blender `-Y` fwd → glTF `+Z`) | `+Y` up, `+Z` fwd, `+X` left, metres (Blender `-Y` fwd → glTF `+Z`) | `+Y` up, **`-Z` fwd**, **`-X` left**, metres (FP viewmodel alignment; origin under seat) | `+Y` up, `+Z` fwd, `+X` left, metres | `+Y` up, `+Z` fwd, `+X` left, metres |
| **Root & Leaves** | `root` (deform false on serpent/gulper), no leaf bones (`export_leaf_bone=False`) | No `root` (`pelvis` is root in `rig.json`); no leaf bones | `root` at seat origin; no leaf bones | `root` + explicit `*_tip` / `*_leaf` nodes | No `root` node (`Animal` state owns world XZ/heading); joint endpoints (`nose`, `ftoeL`, `htoeL`, `jawTip`) stored in `J` |
| **Naming & Side** | Lowercase + `.L` / `.R` / `.C` (`thigh.L`, `fcannon.L`, `tail1..N`) | Lowercase + `_L` / `_R` (`upperarm_L`, `fpaw_L`, `spine1..2`, `tail1..5`) | Prefixed `lf_1..4`, `rf_1..4`, `lh_1..4`, `rh_1..4`, `neck_1..2`, `tail_1..3` | Mixed `snake_case` + `_l`/`_r` (`front_leg_upper_l`), bird uses `UpperLeg_L` & `_L`/`_R` | `camelCase` + `L`/`R` (`scapulaL`, `spine1..3`, `tail0..N`, `fpawL`, `fhoofL`) |
| **Axial Trunk & Neck** | `hips → spine [→ spine2] → chest → neck [→ neck2..3] → head` (+ `jaw`) | `pelvis → spine1 → spine2 → chest → neck1 → neck2 [→ neck3] → head` (no jaw) | `hips → spine → neck_1 → neck_2 → head` (no chest, no jaw) | Fox: `hips → spine_1..3 → spine_4..5(neck) → head → nose`; Horse: `spine_1..6`; Dragon: `spine_0..4` (+ ventral ribcage/stomach spurs) | `pelvis` (backward `lumbosacral→tailBase`) + `spine1..3 → chest → neck1..2 → head` (+ `jaw`) |
| **Tail** | Fixed 3–4 on ungulate/plantigrade; variable `tail1..N` on `saurian`/`low-slung` | Variable `tail1..5` (wolf) / `tail1..6` (dragon) | Fixed `tail_1..3` | Fox/Horse: `tail_1..4 + tip`; Dragon: `tail_1..6 + tip` | Variable `tail0..tailN` (bear 2, goat 5, wolf 8, cheetah/horse 10) |
| **Quadruped Forelimb** | **Plantigrade/Saurian (3–4 seg):** `upperarm → forearm → hand [+ claw]`. **Ungulate (4 seg):** `upperarm → forearm → fcannon → fhoof`. No scapula. | **5 seg:** `scapula → upperarm → forearm → metacarpus → fpaw` (same wolf rig fitted to horse, bear, cow, pig, cat, dog) | **4 seg:** `lf_1 (upperarm) → lf_2 (forearm) → lf_3 (cannon) → lf_4 (hoof)`. No scapula. | Fox **5 seg** (`shoulder..foot+tip`); Horse **6 seg** (`scapula, humerus, upper, lower, ankle, foot+leaf`); Dragon **5 seg** (+ `collar_anchor`). `RIG_TEMPLATES` Fox/Dragon omit metapodial (3 seg). | **5 seg** (`scapula → humerus → radius → metacarpus → fpaw`) + optional **6th hoof bone** (`fhoof`, coffin→toe on horse/goat/cow/deer/sheep/pig/boar) |
| **Quadruped Hindlimb** | **Plantigrade/Saurian (3 seg):** `thigh → shin → foot`. **Ungulate (4 seg):** `thigh → shin → cannon → hoof`. | **4 seg:** `thigh → shin → metatarsus → hpaw` | **4 seg:** `lh_1 (thigh) → lh_2 (shin) → lh_3 (cannon) → lh_4 (hoof)` | Fox/Horse **5–6 seg** (`back_leg_pelvis` helper + `upper, lower, ankle, foot, toe, tip/leaf`) | **4 seg** (`femur → tibia → metatarsus → hpaw`) + optional **5th hoof bone** (`hhoof`) |
| **Wings** | `flyer`: `wing1..3.L/R` on `chest`; `bird`: single `wing.L/R` stump | `dragon`: `wing_arm → wing_fore → finger1..3` on `chest`; `flyer_rig`: `wing_L_0..2` | None | `dragon`/`bird`: `wing_1..5` + `wing_feather_1..5` branches | `bird`: `humerus → ulna → hand` + `pri1..K`, `sec1..K`, `rec1..K` |
| **IK & Gait Model** | Per-family `gait.py` → Blender 2-bone IK on lower 2 segments (ungulate) or upper 2 segments (plantigrade); baked plain keys + `.manifest.json` | Video-captured walks (`anymove` 2-view DINOv2 + per-species joint limits) cut to seamless loops; scripted wing-beat / wave / spider gaits | Direct Euler `GAITS` table (`Stand`, `Walk`, `Trot`, `Gallop`); no IK | Pre-baked CC0 glTF animation packs per skeleton | Real-time JS quadruped engine (Froude scaling, pantograph hind IK, sliding-scapula foreleg IK, carpal lock, fetlock sink, 10+ actions) writing unparented world matrices |
| **Tack / Rider / Ragdoll** | `make_shells.py` (joint-frame rigid props + clearance), universal `ragdoll.py` table | None | Draped saddle, harness variant, reins from `head` to rider `RIDE_HAND`, cart shaft coupling | None | `motion.attachments` (`{ bone, from, to?, t?, offset? }`) warped with body: `back`, `seat`, `stirrupL/R`, `bitL/R` |

### 2.1 Source Rest-Pose Comparison & Conversion Impact

Because retargeters, IK pole checks, and wing solvers compute pose deltas relative to each skeleton's **bind/rest pose**, the five conventions were compared on foot loading, origin placement, limb pre-bend, jaw posture, and wing state at bind:

| Convention | Grounding & Origin at Bind | Leg Loading & Joint Placement at Bind | Wing Bind State | Jaw / Head & Conversion Impact |
|---|---|---|---|---|
| **1. `rusty-wandering`** | Grounded on `y = 0`; `root` at `(0,0,0)`. Source foot midpoints are nonzero across species (`hipparion` `-0.26 m` from `-0.85..+0.33`; `hips = 0` species like `sloth` `+0.92 m` and `salt-monitor` `+0.46 m`). | Pre-bent standing poses per family so Blender 2-bone IK resolves cleanly: upright `ungulate` (`stifle` fwd, `hock` back, vertical `cannon`); flat-footed `plantigrade` (`elbow` back, `knee` fwd, `hand`/`foot` horizontal on ground); laterally **sprawling** `saurian` (`shoulder/hip` `x=0.20` → `elbow/knee` `x=0.37..0.38`). | **`spread`** horizontally along `±X` on `flyer` (`glade-parrot-flying`); single **`folded`** stub on `bird` (`axe-beak`). | Closed jaw (`jaw → jaw_tip` beneath `head`). `adopted` keeps source origin; conversion to `conformant` translates `Z` by `-z_mid` (per `contactLayout`) and flags omitted `hind_metatarsus` on `plantigrade`/`saurian`. |
| **2. `asset-pipeline`** (`anymove` + `flyer_rig`) | Grounded on `y = 0` (`ftoe`/`htoe` `y = 0.02..0.03`), no `root` node (`pelvis` is root). Foot midpoint sits forward of `0` (`wolf` `+0.045 m`, `dragon` `+0.50 m`). | Natural standing digitigrade stance: sloped `scapula`, bent `elbow`/`knee`/`hock`, steep metapodial, flat `fpaw`/`hpaw`. Same limb layout across species; `dragon` widens stance (`x = 0.27..0.38`) and has an **asymmetric curved bind tail** (`+X` to `0.66 m`). | **`semi_folded` & raised asymmetrically** above the back on `anymove` dragon (`wroot` → `welbow` → `wwrist` lifted to `y = 1.82`); **`spread`** per input mesh on `flyer_rig`. | No jaw bone (mouth closed in `head`). `adopted` injects an identity virtual `root` at source origin; conversion synthesizes `root` at `(0,0,0)` together with `ΔZ = -z_mid` (`-0.045 m` wolf / `-0.50 m` dragon), declares `wingState: "semi_folded"` on dragon, and avoids assuming L/R mirror symmetry. |
| **3. `rusty-dagger`** (`horse.py`) | Normalized to `y = 0`, then shifted by `-seat_y` so `root` sits under the rider's seat and faces **`-Z`**. | Column centroids sliced vertically from standing horse mesh at fixed withers height shares (`fore`: `2/13/33/58%`, `hind`: `2/13/40/62%`) — near-collinear vertical leg columns with minimal carpus/hock pre-bend and no scapula or hoof break. | None (`"none"`). | No jaw; neck arched high to poll (`0.9 × H`), head pitched downward. `adopted` applies `facingOffsetDeg: 180`; conversion rotates `+180°` about `Y`, translates `Z` by `-z_mid` from seat to foot midpoint, and checks IK pole pre-bend on near-straight legs. |
| **4. `Mesh2Motion` CC0 packs + `RIG_TEMPLATES`** | Grounded on `y ≈ 0` (`*_tip`/`*_leaf` `y = 0.01..0.045`), `root` at `(0,0,0)` near trunk center (pack foot midpoints offset: `fox` `-0.13 m`, `horse` `-0.07 m`, `dragon` `+0.07 m`). | Standing poses with anatomical flexion: digitigrade `fox`/`dragon`/`bird`; unguligrade `horse` with distinct hoof segment; elevated radial arches on `spider` (`leg_a_2` `y = 0.68` down to tips at `0.01`); straight horizontal `snake` along `-Z`. In-repo `RIG_TEMPLATES` (`Fox`/`Bird`/`Dragon`) use simplified 3-node legs omitting metapodials. | **`spread`** horizontal T-pose on `dragon` pack (span `~7.4 m`), `bird` pack (span `~3.15 m`), and in-repo `RIG_TEMPLATES` `Bird`/`Dragon` (`±0.68 m` / `±1.16 m`). | Closed jaw on `fox`/`horse`, slightly parted on `bird`/`dragon` packs, absent on `RIG_TEMPLATES`. `adopted` keeps source origin; conversion translates `Z` by `-z_mid` (per `contactLayout`). Wide wing bind disparity (`spread` vs `semi_folded`) makes explicit `restPose.wingState` mandatory. |
| **5. `threejs-procedural-animals`** (`c95ae49`) | Grounded on `y = 0` facing `+Z`, toes at `y = 0.004..0.02 m`. No `root` node; trunk sits near `z = 0` so foot midpoint is offset (`wolf` `+0.02 m`, `bear` `+0.05 m`, `horse` `+0.16 m`). | **All quadrupeds share one limb tree**, encoding posture solely in bind joint angles/heights: digitigrade `wolf` (scapula `57°`, metacarpus `80°`, hock `135°`); unguligrade `horse` (columnar cannon, `55°` pastern, flat distal `fhoof`/`hhoof`); plantigrade `bear` (`132°` elbow = `91.5%` reach, low wrist/heel `y = 0.08..0.09` with flat metapodials); hopper `rabbit` (**half-extended mid-range hind bind** `REAR_LIFT +0.037 m`, knee `77°`, heel up `16.5°` — engine lowers into loaf at rest). `bird` tucks femur inside torso; `spider` arches femur `+30..34°`. | **`semi_folded` mid-range Z-fold** on `bird` (`elev -5..-30°`, `alpha 35..50°`, `elbow 95°`, `wrist 100°`, `bindFan 0.2`) — halfway between folded flank (`elbow 152..171°`) and soaring glide (`elbow 18..24°`) to prevent skin/feather stretching. | Closed jaw; `horse` binds poll at `37°` (mid-range between alert `55°` and grazing). Directly validates unified `quad-v1`; siloed baker synthesizes `root` at `(0,0,0)` and shifts `Z` by `-z_mid` (per `contactLayout`) so `conformant` exports obey the 5 mm origin invariant. |

### Key Takeaways from the Survey

1. **Four of five conventions already share `+Y` up, `+Z` forward, `+X` left, metres.** Only `rusty-dagger/horse.py` faces `-Z` (and places origin under the seat), which is cleanly isolated as an adapter transform (`facingOffsetDeg: 180`).
2. **Quadruped limb postures share one osteology.** `threejs-procedural-animals` and `anymove` both prove that digitigrade (wolf/cat), unguligrade (horse/goat/cow), plantigrade (bear/sloth), graviportal (mammoth), hopper (rabbit), and sprawling (lizard) quadrupeds all map onto the **same anatomical limb segments** (`[scapula] → upperarm → forearm → metacarpus → paw [+ optional hoof]`; `thigh → shin → metatarsus → paw [+ optional hoof]`). Posture lives in bind joint placement, optional coffin/hoof presence, and foot-style IK metadata — not incompatible bone trees.
3. **2-bone runtime IK shifts segments by foot style and flips bend direction between front and hind.**
   - Digitigrade & unguligrade: fore = `[forearm, metacarpus, paw]` (carpus bends **forward**, `+Z`); hind = `[shin, metatarsus, paw]` (hock bends **backward**, `-Z`).
   - Plantigrade & graviportal: metapodial lies flat on the ground, so 2-bone IK shifts up one segment: fore = `[upperarm, forearm, metacarpus]` (elbow bends **backward**, `-Z`); hind = `[thigh, shin, metatarsus]` (knee bends **forward**, `+Z`).
4. **glTF strips Blender bone tails.** Without explicit non-deforming `*_tip` leaf nodes, clip auditors and runtime grounding cannot read snout tips, toe tips, or tail tips from an exported GLB.
5. **Dots in bone names (`.L` / `.R`) break Three.js `PropertyBinding` track parsing** (`thigh.L.quaternion`), whereas `_l` / `_r` matches both Parahuman and `RIG_TEMPLATES` cleanly.

---

## 3. Contract Decisions & Rationale

### D1. Versioned by Name, Not Bone Count
- **Umbrella contract version:** `creature-v1` (`schema: "paracritter-rig-contract/1"`).
- **Versioned family profiles (`packages/paracritter-data/families.json`):**
  - `quad-v1` — **Unified tetrapod quadruped** (wolves, dogs, cats, foxes, lions, horses, deer, goats, sheep, cows, pigs, boars, camels, bears, sloths, mammoths, rabbits, rats, lizards, quadruped dinosaurs, and **winged quadrupeds such as dragons/griffins/pegasi**).
  - `avian-v1` — Bipedal birds, theropods, and striders (2 digitigrade hind legs + optional wings or grasping arms).
  - `flyer-v1` — Pure aerial flyers without ground-planted walking legs (bats, hovering dragonlings, soaring birds).
  - `serpent-v1` — Legless axial-wave chains (snakes, eels, worms, swimmers).
  - `arachnid-v1` — Radial multi-legged arthropods (spiders, scorpions).
  - `tripod-v1` & `polypod-v1` — Exotic multi-limbed `rusty-wandering` families (3-legged tripod with `_c` rear leg; 4/6-legged many-limbed with optional handling arms).

### D2. Coordinate Frame, Origin, Bone Local Frame & Rest Pose
- **Axes:** Right-handed glTF Y-up: **`+Y` up, `+Z` forward, `+X` animal's left**, units in **metres** at adult reference size (`size = 1.0`).
- **Origin & Contact-Layout Rule:** `root` sits at `(0, 0, 0)` on the ground plane (`y = 0`), with longitudinal `Z = 0` derived by the family's `contactLayout` in [`families.json`](../../packages/paracritter-data/families.json) (and [`rig-contract.json`](../../packages/paracritter-data/rig-contract.json) `coordinateSystem.contactLayoutRules`):
  - **`fore_hind`** (`quad-v1`, `tripod-v1`): `foreMetres = mean(fore Z)`, `hindMetres = mean(hind Z)`, invariant `|(hindMetres + foreMetres) / 2| ≤ 0.005 m`.
  - **`bipedal_hind`** (`avian-v1`): `hindMetres = mean(hind Z)`, `foreMetres = hindMetres` (Rusty Engine biped convention), invariant `|hindMetres| ≤ 0.005 m`.
  - **`radial`** (`arachnid-v1`, `polypod-v1`): `foreMetres = max(radial Z)` (anterior support extent), `hindMetres = min(radial Z)` (posterior support extent), invariant `|(hindMetres + foreMetres) / 2| ≤ 0.005 m`.
  - **`none`** (`serpent-v1`, `flyer-v1`): `hindMetres = foreMetres = 0`, `root` sits on `y = 0` beneath `family.slotResolution.torsoAnchor` ground projection (`|torsoAnchor.z| ≤ 0.005 m`: `mid(body)` on `serpent-v1`, `chest` on `flyer-v1`).
  - **Adopted vs. Converted (`conformant`) origin handling:** In **`adopted`** mode, source coordinates and origin are preserved untouched so native clips play without re-keying (applying only `facingOffsetDeg` in preview/audit). On **conversion to `conformant`**, the converter computes `z_mid` for the target family's `contactLayout`, places/synthesizes `root` at `(0, 0, 0)`, and translates the bind mesh, `root`-child bone rest offsets (`pelvis` / `body_01`), and `pelvis.position` animation tracks by `ΔZ = -z_mid` (plus `+180°` about `Y` for `-Z`-facing sources like `rusty-dagger`).
- **Bone local frame:** Origin at head joint, **`+Y` along bone (`head → tail`)**, **`+X` closest to world `+X` (animal left)**, `+Z = (+X) × (+Y)`.
- **Non-deforming root & explicit `*_tip` leaves:** `root` (`deform: false`) carries placement/root-motion; `pelvis` (or `body_01` on `serpent-v1`) is the first deforming body bone. Every terminal chain ends in a non-deforming `*_tip` `Bone` node (`head_tip`, `jaw_tip`, `tail_tip`, `front_toe_tip_{l,r}`, `hind_toe_tip_{l,r}`, `ear_tip_{l,r}`, `wing_tip_{l,r}`) with zero skin weight so exact bone lengths and contact tips survive glTF export.
- **Rest pose:** Symmetric neutral stance standing on `y = 0`, all feet separated cleanly, tail clear of thighs/buttocks (preventing thigh-to-tail skin bridges), with modest anatomical flexion at knees/elbows/carpi/hocks so runtime 2-bone IK never starts in a collinear singularity (and hoppers like rabbits may bind half-extended with `footStyle.plantRestHind: true`). Species explicitly declare `restPose.jawState` (`"closed" | "parted"`) and `restPose.wingState` (`"none" | "spread" | "semi_folded" | "folded"`) so wing solvers convert cleanly across spread-bound and Z-fold-bound rigs.

### D3. Naming Convention (Settled Once)
- **Lowercase `snake_case`** everywhere; no `.`, `:`, or spaces (prevents Three.js `PropertyBinding` track-splitting issues and aligns with `@asset-studio/parahuman` and `RIG_TEMPLATES`).
- **Side suffixes:** `_l` (left, `+X`), `_r` (right, `-X`), `_c` (centerline unpaired limb in `tripod-v1`).
- **Chains:** 1-based, 2-digit zero-padded indices (`_01`, `_02`, …, `_10`) so alphabetical order matches anatomical order.
- **Clip IDs:** Strictly lowercase (`rest`, `idle`, `walk`, `trot`, `canter`, `gallop`, `graze`, `sit`, `lie`, `sleep`, `alert`, `threat`, `attack`, `bite`, `kick`, `rear`, `jump`, `hurt`, `die`, `takeoff`, `flap`, `glide`, `land`) — matching Rusty Engine requirements.

### D4. Unified `quad-v1` Limb Topology + Explicit `chest` Anchor
- **Shared axial core:** `root → pelvis → spine_01..spine_NN → chest → neck_01..neck_MM → head → head_tip`, plus `pelvis → tail_01..tail_TT → tail_tip`.
- **Why explicit `chest`?** Having a fixed `chest` bone at the anterior end of the variable-length `spine_01..NN` chain guarantees forelimbs, wings, collars, harnesses, cart shafts, and ragdoll `HIT_BONE = "chest"` always attach to one stable name whether a species has 1, 2, 3, or 4 spine bones.
- **Why unified `quad-v1` limbs?**
  - **Forelimb (parent `chest`):** `[front_scapula_{s}] → front_upperarm_{s} → front_forearm_{s} → front_metacarpus_{s} → front_paw_{s} → [front_hoof_{s}] → front_toe_tip_{s}`
  - **Hindlimb (parent `pelvis`):** `hind_thigh_{s} → hind_shin_{s} → hind_metatarsus_{s} → hind_paw_{s} → [hind_hoof_{s}] → hind_toe_tip_{s}`
  - **`front_scapula_{l,r}`** is canonical and recommended for mammals/dragons (giving ~30–40% of real forelimb stride reach), and cleanly optional for low-slung/armored or adopted rigs (clips fold scapular pitch into `front_upperarm` if absent).
  - **`front_hoof_{l,r}` / `hind_hoof_{l,r}`** is an optional distal phalanx (`coffin → toe_tip`) for articulated ungulate hooves (enabling fetlock sink under load while keeping the hoof flat) or giant articulated claws; when absent, `front_paw` / `hind_paw` spans straight to `*_toe_tip`.

### D5. Declared-Length Chains
Spine (`spine_01..N`), neck (`neck_01..M`), tail (`tail_01..T`, `T = 0` permitted), ears (`ear_01..K_{s}`), proboscis (`trunk_01..K`), tongue (`tongue_01..K`), and serpent body (`body_01..N`) all declare their counts in the manifest's `chains` object. Chain-based retargeters (`#11906`) and procedural tail/neck solvers (`#11907`) resample across differing counts automatically.

- **Direction of `serpent-v1` `body_01..N`:** Anterior-to-posterior (`root → body_01 [→ head] → body_02 → ... → tail_tip`), matching `Mesh2Motion`, `RIG_TEMPLATES`, and `threejs-procedural-animals` path-following. `rusty-wandering`'s tail-led `body1..N` maps in reverse order on conversion and runs natively when adopted.

### D6. Dual IK Declaration (Baker Full Chain + Engine 2-Bone Sub-Chain)
Rusty Engine runs **two-bone IK** at runtime for live terrain foot planting, whereas offline TS clip bakers benefit from **full 3/4-segment biomechanical IK** (pantograph hind leg, sliding scapula, carpal lock, fetlock sink). Every ground-contact leg declares both in `ikLegs`:
1. **`bakerChain`:** Full anatomical chain from girdle to toe tip, paired with `footStyle` and `posture`.
2. **`runtimeIk`:** Exact 3-bone tuple `[rootBone, midBone, endBone]` (mirrored verbatim in the top-level `legs` array for `CreatureManifest.cs` compatibility) plus explicit `bendJoint` and rest-space `poleDirection` (`[0,0,1]` forward, `[0,0,-1]` backward, or lateral for sprawling limbs) so both Rusty Engine IK and `#11906`'s high-flexion bend audit are 100% data-driven.

### D7. Optional Joints & Wings as Contract Joints
- **Optional joints** (`front_scapula_{l,r}`, `front_hoof_{l,r}`, `hind_hoof_{l,r}`, `jaw`, `tongue_*`, `ear_*`, `eye_{l,r}`, `trunk_*`, `crest`, `wing_*`) are declared in `manifest.optionalJoints`. When a clip omits tracks for an optional joint, it inherits its parent rest transform without error.
- **Wings are contract joints, never a tack slot.** Winged quadrupeds (dragons, griffins, pegasi), birds (`avian-v1`), and aerial flyers (`flyer-v1`) share the exact same 3-segment wing arm parented to `chest`:
  `wing_upper_{s} → wing_fore_{s} → wing_hand_{s} → wing_tip_{s}`
  plus optional bat/dragon patagium fingers (`wing_digit_{01..05}_{01..M}_{s}`) or avian flight feathers (`wing_primary_*`, `wing_secondary_*`, `tail_feather_*`).

### D8. Canonical Slots & Warp-Safe Landmark Tack/Rider Anchors
Tack slots (`saddle`, `saddlebags`, `collar`, `bridle`, `horns`, `mane_crest`, `barding`, `harness`) and rider/mount coupling points (`rider_seat`, `stirrup_l/r`, `bit_l/r`, `rein_hand_l/r`, `cart_shaft_l/r`, `mouth_hold`, `back_carry`) are defined in reference space via landmark expressions:

```json
{ "bone": "head", "formula": { "from": "jaw", "to": "jaw_tip", "t": 0.76, "offset": [0.047, 0, 0] } }
```

When spatial proportion warps (`warp.js`, `#11910`) stretch legs, barrel, neck, or head, anchor endpoints warp with the mesh and skeleton before resolving into `localPosition` / `localRotation` on their parent `bone`. Unsupported slots on a species are simply omitted and reported cleanly in `capabilities`.

### D9. Universal Ragdoll Slot Physics Table
Carried directly from `rusty-wandering/ragdoll.py` into [`rig-contract.json`](../../packages/paracritter-data/rig-contract.json) (`ragdollSlotTable`), keyed by canonical slot across all seven families (`spine`, `chest`, `neck`, `head`, `tail`, `body`, `abdomen`, `trunk`, `front_scapula`, `front_upperarm`, `hind_thigh`, `wing_upper`, `leg_coxa`, `leg_femur`, `leg_thigh` as cones; `front_forearm`, `front_metacarpus`, `hind_shin`, `hind_metatarsus`, `wing_fore`, `leg_tibia`, `leg_shin` as hinges about `+X`; `root`, `jaw`, `tongue`, `ear`, `eye`, `crest`, paws/hooves, wing hands/digits/feathers, `chelicera`/`fang`/`pedipalp`/`spinnerets`/`leg_tarsus`/`leg_paw`, and all `*_tip` leaves unsimulated). The primary hit bone resolves deterministically via `hitBoneResolutionOrder`: `family.slotResolution.hitBone` → `chest` → `pelvis` → `mid(body)` (resolving to `chest` on vertebrate families, `pelvis` on `arachnid-v1`, and `mid(body)` on `serpent-v1`).

### D10. Build Manifest Schema (`paracritter-manifest/1`)
Formalized in [`packages/paracritter-data/schemas/creature-manifest.schema.json`](../../packages/paracritter-data/schemas/creature-manifest.schema.json) as a **strict backwards-compatible superset** of `rusty-wandering`'s `CreatureManifest.cs`:
- **Universal fields (both `conformant` and `adopted`):** Preserves top-level `species`, `family`, `body.{hindMetres, foreMetres}`, `legs: [[root, mid, end], ...]`, and `clips.<id>.{seconds, loops, plantsFeet, speed?}` unchanged so existing Rusty Engine code reads Paracritter manifests directly, while keeping `adopted` rigs with incomplete mappings valid.
- **Strict `conformant` enforcement (Draft 2020-12 `if/then`):** Every `conformant` manifest MUST declare a versioned family ID, `axes`, `restPose` (`grounded`, `facing: "+Z"`, `jawState`, `wingState`), and `chains` meeting the family's minimum counts. Every conformant **ground-legged** family (`quad-v1`, `avian-v1`, `arachnid-v1`, `tripod-v1`, `polypod-v1`) MUST additionally declare `body.supportHeightMetres`, `body.meanLegLengthMetres` (`S`), and full `ikLegs` entries (`bakerChain`, `runtimeIk`, `restContactMetres`, plus `footStyle` on `quad-v1`/`avian-v1`) with exact family leg counts and `kind` values (`fore`/`hind` on `quad-v1` [4] & `tripod-v1` [3]; `hind` only on `avian-v1` [2]; `radial` only on `arachnid-v1` [6..12] & `polypod-v1` [4..8]; `0` on `serpent-v1`/`flyer-v1`).
- **Semantic invariants (enforced by validators in `#11906`/`#11908`):**
  1. Whenever `ikLegs` is present, `legs.length === ikLegs.length` and `legs[i]` equals `ikLegs[i].runtimeIk.chain` in the exact same order.
  2. **Contact-layout-aware origin & legacy `body.{hindMetres, foreMetres}` derivation** (zero empty-set averages across all 7 families):
     - `fore_hind` (`quad-v1`, `tripod-v1`): `foreMetres = mean(fore Z)`, `hindMetres = mean(hind Z)`, `|(hindMetres + foreMetres) / 2| ≤ 0.005 m`.
     - `bipedal_hind` (`avian-v1`): `hindMetres = mean(hind Z)`, `foreMetres = hindMetres`, `|hindMetres| ≤ 0.005 m`.
     - `radial` (`arachnid-v1`, `polypod-v1`): `foreMetres = max(radial Z)`, `hindMetres = min(radial Z)`, `|(hindMetres + foreMetres) / 2| ≤ 0.005 m`.
     - `none` (`serpent-v1`, `flyer-v1`): `hindMetres = foreMetres = 0`, `root` beneath `family.slotResolution.torsoAnchor` ground projection (`|torsoAnchor.z| ≤ 0.005 m`: `mid(body)` on `serpent-v1`, `chest` on `flyer-v1`).
  3. **Family-aware `body.supportHeightMetres`:** equals `mean(rest Y of family.supportReferenceBones) - mean(rest Y of ikLegs[].restContactMetres)` — never tail-inclusive bbox. Uses `["pelvis", "chest"]` on vertebrate ground-legged families (`quad-v1`, `avian-v1`, `tripod-v1`, `polypod-v1`) and `["pelvis"]` on `arachnid-v1` (where `chest` is omitted). Optional on `none` families (`serpent-v1`, `flyer-v1`).

### D11. Conformance Levels & Silo Boundary
- **`conformant`:** Canonical `creature-v1` skeleton, axes, chains, dual IK, and manifest. Full access to shared family clip specs, cross-species tooling, tack slots, and strict audits.
- **`adopted`:** Foreign-rigged GLB + bone-map adapter from [`bone-maps.json`](../../packages/paracritter-data/bone-maps.json). Keeps its existing clips; gets viewer/editor, coat variety, mapped tack slots, and non-blocking audit gap reports.
- **Silo boundary:** Third-party motion backends (such as the MIT `threejs-procedural-animals` port in `#11907`) consume `creature-v1` slots at their adapter boundary and emit standard hierarchical glTF clips + `paracritter-manifest/1`. Removing or swapping a backend requires zero contract changes.

---

## 4. Canonical `quad-v1` Hierarchy

```mermaid
flowchart TD
    root["root (non-deform, y=0)"] --> pelvis["pelvis"]
    pelvis --> spine["spine_01 .. spine_NN"]
    spine --> chest["chest"]
    chest --> neck["neck_01 .. neck_MM"]
    neck --> head["head"]
    head --> head_tip["head_tip (leaf)"]
    head -.-> jaw["jaw (opt) -> jaw_tip"]
    head -.-> ears["ear_01..K_l/r (opt) -> ear_tip_l/r"]
    head -.-> eyes["eye_l/r (opt)"]
    head -.-> trunk["trunk_01..K (opt, graviportal)"]

    chest -.-> fscap["front_scapula_l/r (opt, rec)"]
    fscap --> fupper["front_upperarm_l/r"]
    chest -.->|"if no scapula"| fupper
    fupper --> ffore["front_forearm_l/r"]
    ffore --> fmeta["front_metacarpus_l/r"]
    fmeta --> fpaw["front_paw_l/r"]
    fpaw -.-> fhoof["front_hoof_l/r (opt, unguligrade)"]
    fhoof --> ftip["front_toe_tip_l/r (leaf)"]
    fpaw -.->|"if no hoof"| ftip

    chest -.-> wupper["wing_upper_l/r (opt, contract)"]
    wupper --> wfore["wing_fore_l/r"]
    wfore --> whand["wing_hand_l/r"]
    whand --> wtip["wing_tip_l/r (leaf)"]
    whand -.-> wdig["wing_digit_01..05_l/r (opt)"]

    pelvis --> hthigh["hind_thigh_l/r"]
    hthigh --> hshin["hind_shin_l/r"]
    hshin --> hmeta["hind_metatarsus_l/r"]
    hmeta --> hpaw["hind_paw_l/r"]
    hpaw -.-> hhoof["hind_hoof_l/r (opt, unguligrade)"]
    hhoof --> htip["hind_toe_tip_l/r (leaf)"]
    hpaw -.->|"if no hoof"| htip

    pelvis -.-> tail["tail_01 .. tail_TT (T >= 0)"]
    tail --> tail_tip["tail_tip (leaf)"]
```

### 4.1 Per-Family Core Slot Ownership & Resolution

**Ownership rule:** [`rig-contract.json`](../../packages/paracritter-data/rig-contract.json) defines the universal slot vocabulary, where only **`root`** and **`head`** are required across all seven families. [`families.json`](../../packages/paracritter-data/families.json) is authoritative for each family's `coreBones`, `omittedCoreSlots`, `headParent`, and semantic `slotResolution` (`primaryRoot`, `torsoAnchor`, `hitBone`) so generic authoring, tack, and ragdoll consumers never see conflicting requirements:

| Family | Required `coreBones` | `omittedCoreSlots` | `headParent` | `primaryRoot` / `torsoAnchor` / `hitBone` | `contactLayout` / `supportReferenceBones` | Ground Legs (`ikLegs`) |
|---|---|---|---|---|---|---|
| `quad-v1` | `root`, `pelvis`, `chest`, `head` | *(none)* | `last(neck) \| chest` | `pelvis` / `chest` / `chest` | `fore_hind` / `[pelvis, chest]` | 4 (`fl, fr, hl, hr`) |
| `avian-v1` | `root`, `pelvis`, `chest`, `head` | *(none)* | `last(neck) \| chest` | `pelvis` / `chest` / `chest` | `bipedal_hind` / `[pelvis, chest]` | 2 (`hl, hr`, `kind: "hind"`) |
| `flyer-v1` | `root`, `pelvis`, `chest`, `head` | *(none)* | `last(neck) \| chest` | `pelvis` / `chest` / `chest` | `none` / `[]` | 0 (wings required) |
| `serpent-v1` | `root`, `body_01`, `head` | `pelvis`, `spine`, `chest`, `neck` | `body_01` | `body_01` / `mid(body)` / `mid(body)` | `none` / `[]` | 0 (`body_01..N`, `N ≥ 4`) |
| `arachnid-v1` | `root`, `pelvis`, `head` | `spine`, `chest`, `neck` | `pelvis` | `pelvis` / `pelvis` / `pelvis` | `radial` / `[pelvis]` | 6–12 (`3–6` pairs, `kind: "radial"`) |
| `tripod-v1` | `root`, `pelvis`, `chest`, `head` | *(none)* | `last(neck) \| chest` | `pelvis` / `chest` / `chest` | `fore_hind` / `[pelvis, chest]` | 3 (`fl, fr, hc`) |
| `polypod-v1` | `root`, `pelvis`, `chest`, `head` | *(none)* | `last(neck) \| chest` | `pelvis` / `chest` / `chest` | `radial` / `[pelvis, chest]` | 4–8 (`2–4` pairs, `kind: "radial"`) |

---

## 5. Convention-to-Contract Mapping Tables (All 5 Surveyed Conventions)

Machine-readable tables live in [`packages/paracritter-data/bone-maps.json`](../../packages/paracritter-data/bone-maps.json). Below is the complete human reference including every **unmapped bone and limitation**.

### 5.1 `rusty-wandering` (`authoring/tools/creatures/families.py`)

- **Source Axes & Origin vs. Canonical Result:** Axes match (`+Y` up, `+Z` forward, `+X` left, metres), but source foot midpoints are nonzero across species (`hipparion` `-0.26 m` from `-0.85..+0.33`; `hips = 0` species like `sloth` `+0.92 m` and `salt-monitor` `+0.46 m`). **`adopted`** preserves source coordinates so existing clips play verbatim; **converting to `conformant`** translates bind mesh, `pelvis` rest offset, and `pelvis.position` tracks by `ΔZ = -z_mid` (per `contactLayout`) so `root` sits at the canonical 5 mm midpoint.
- **Quadruped mapping (`ungulate`, `ungulate-eared`, `ungulate-crested`, `plantigrade`, `graviportal`, `low-slung`, `saurian` → `quad-v1`):**

| `rusty-wandering` bone | `creature-v1` canonical bone | Notes |
|---|---|---|
| `root`, `hips`, `chest`, `head`, `jaw`, `crest` | `root`, `pelvis`, `chest`, `head`, `jaw`, `crest` | Direct |
| `spine`, `spine2` | `spine_01`, `spine_02` | `spine2` present on `saurian` |
| `neck`, `neck2` | `neck_01`, `neck_02` | `neck2` on `ungulate` & long-neck `saurian` |
| `tail1..tailN`, `trunk1..trunkN`, `tongue` | `tail_01..tail_NN`, `trunk_01..trunk_NN`, `tongue_01` | Variable chain length preserved |
| `ear.L` / `ear.R` | `ear_01_l` / `ear_01_r` | On `ungulate-eared`, `graviportal` |
| `upperarm.L/R`, `forearm.L/R` | `front_upperarm_l/r`, `front_forearm_l/r` | Direct (no scapula) |
| `fcannon.L/R` (ungulate) / `hand.L/R` (plantigrade) | `front_metacarpus_l/r` | When `claw` absent on low-slung/saurian, `hand` acts as combined metapodial+paw |
| `fhoof.L/R` (ungulate) / `claw.L/R` (plantigrade) | `front_paw_l/r` | Ungulate has no separate coffin/hoof split |
| `thigh.L/R`, `shin.L/R` | `hind_thigh_l/r`, `hind_shin_l/r` | Direct |
| `cannon.L/R` (ungulate) | `hind_metatarsus_l/r` | Absent on plantigrade/graviportal/low-slung/saurian |
| `hoof.L/R` (ungulate) / `foot.L/R` (plantigrade) | `hind_paw_l/r` | Plantigrade fuses sole+toes into `foot` |

- **Non-quadruped mappings:** `bird`/`theropod`/`strider`/`percher` → `avian-v1`; `flyer` → `flyer-v1` (`wing1..3.L/R` → `wing_upper/fore/hand_l/r`, `streamer1..2` → `streamer_01..02`); `serpent`/`floater` → `serpent-v1` (note: tail-led `body1..N` reverses to anterior-led on conversion; adopted keeps native order); `tripod` → `tripod-v1` (`.C` → `_c`); `many-limbed*` → `polypod-v1`.
- **What does NOT map:**
  - Missing from source: `front_scapula_l/r`, `front_hoof_l/r`, `hind_hoof_l/r`, `hind_metatarsus_l/r` (on plantigrade/saurian), `eye_l/r`, and `*_tip` leaf nodes (glTF exported with `export_leaf_bone=False`).
  - Species-specific custom bones preserved as species-owned optional bones (not canonical slots): `dome.L/R` (hummock split shell), `ruff1..N` (plume-neck frills), `bladeupper/fore/blade.L/R` (strider-bladed scythes).
  - Non-anatomical procedural rigs outside `creature-v1`: `gulper` (jaw rails) and `fixture` (`species_bones=True`).

### 5.2 `asset-pipeline` (`anymove` wolf/dragon + `flyer_rig.py` + `hand_rig.py`)

- **Source Axes & Origin vs. Canonical Result:** Exported glTF axes match (`+Y` up, `+Z` forward, `+X` left, metres), but `rig.json` has **no `root` node** (`pelvis` is root) and nonzero foot-midpoint offsets (`wolf` `+0.045 m`, `dragon` `+0.50 m`). **`adopted`** injects an identity virtual `root` at the source origin so native clips play untouched; **converting to `conformant`** synthesizes `root` at `(0, 0, 0)` **together with** longitudinal recentering `ΔZ = -z_mid` (`-0.045 m` on wolf, `-0.50 m` on dragon) applied to mesh, `pelvis` bind offset, and `pelvis.position` tracks so the converted rig meets the 5 mm midpoint invariant.
- **Mapping (`anymove` wolf & dragon → `quad-v1`; `flyer_rig.py` → `flyer-v1`):**

| `asset-pipeline` bone | `creature-v1` canonical bone | Notes |
|---|---|---|
| *(absent)* | `root` | **`adopted`:** identity virtual `root` at source origin; **convert to `conformant`:** synthesized `root` at `(0,0,0)` paired with `ΔZ = -z_mid` on mesh, `pelvis` offset, and `pelvis.position` tracks |
| `pelvis`, `spine1`, `spine2`, `chest` | `pelvis`, `spine_01`, `spine_02`, `chest` | Direct |
| `neck1`, `neck2`, `neck3`, `head` | `neck_01`, `neck_02`, `neck_03`, `head` | `neck3` on dragon |
| `tail1..tailN`, `ear_L/R`, `crest` | `tail_01..tail_NN`, `ear_01_l/r`, `crest` | Direct |
| `scapula_L/R`, `upperarm_L/R`, `forearm_L/R`, `metacarpus_L/R`, `fpaw_L/R` | `front_scapula_l/r`, `front_upperarm_l/r`, `front_forearm_l/r`, `front_metacarpus_l/r`, `front_paw_l/r` | Exact 5-segment forelimb match |
| `thigh_L/R`, `shin_L/R`, `metatarsus_L/R`, `hpaw_L/R` | `hind_thigh_l/r`, `hind_shin_l/r`, `hind_metatarsus_l/r`, `hind_paw_l/r` | Exact 4-segment hindlimb match |
| `wing_arm_L/R`, `wing_fore_L/R`, `finger1..3_L/R` | `wing_upper_l/r`, `wing_fore_l/r`, `wing_digit_01..03_01_l/r` | Dragon wings on `chest` (`wing_hand` omitted or bound to leading `finger1`) |
| `flyer_rig`: `spine_0..3`, `wing_L/R_0..2`, `leg_L/R_0..2`, `arm_L/R_0..2`, `tail_0..N` | `pelvis`, `chest`, `neck_01`, `head`, `wing_upper/fore/hand_l/r`, `hind_thigh/shin/paw_l/r`, `front_upperarm/forearm/paw_l/r`, `tail_01..NN` | `flyer-v1` |

- **What does NOT map:**
  - Missing from source: `root` (synthesized), `jaw`, `eye_l/r`, `front_hoof/hind_hoof`, `wing_hand_l/r` (on `anymove` dragon), and `*_tip` leaves.
  - Secondary spring-fur bones in `fur.json` (`ruff_upper/mid/lower_L/R`, `chest_tuft`, `belly_L/R`) roll up to their parent bone (`neck_01`, `chest`, `spine_02`).
  - `hand_rig.py` Mixamo-named bipeds (wereboar, gargoyle, wraith) route through humanoid profiles; bespoke composite rigs (centaur arms weighted onto `neck2`, dreugh tentacles, wraith wisps) remain adopted species-owned chains.

### 5.3 `rusty-dagger` (`authoring/tools/mounts/horse.py` + `cart.py`)

- **Axes / Origin — CRITICAL ADAPTER TRANSFORM:** Exported GLB faces **`-Z` forward (`+Y` up, `-X` left)** with the origin translated under the **rider's seat** (`-seat_y`) so first-person riding aligns with camera `-Z`. Adopting applies `facingOffsetDeg: 180` in preview/audit; converting to `conformant` rotates the armature `+180°` about `Y` (putting `lf_*` on `+X` left and nose on `+Z`), restores ground-midpoint origin, and transfers `REINS_AHEAD/HEIGHT/APART` + `seat_y` + cart shaft geometry into `manifest.anchors`.

| `rusty-dagger` bone | `creature-v1` canonical bone | Notes |
|---|---|---|
| `root`, `hips`, `spine`, `neck_1`, `neck_2`, `head` | `root`, `pelvis`, `chest`, `neck_01`, `neck_02`, `head` | Single `spine` carries both saddle and forelimbs → maps to `chest` |
| `tail_1`, `tail_2`, `tail_3` | `tail_01`, `tail_02`, `tail_03` | Direct |
| `lf_1..4` / `rf_1..4` | `front_upperarm_l/r`, `front_forearm_l/r`, `front_metacarpus_l/r`, `front_paw_l/r` | 4-segment forelimb (no scapula) |
| `lh_1..4` / `rh_1..4` | `hind_thigh_l/r`, `hind_shin_l/r`, `hind_metatarsus_l/r`, `hind_paw_l/r` | 4-segment hindlimb |

- **What does NOT map:**
  - Missing from source: `spine_01` (merged into `chest`), `front_scapula_l/r`, `front_hoof_l/r`, `hind_hoof_l/r`, `jaw`, `ear_01_l/r`, `eye_l/r`, and `*_tip` leaves.
  - Procedural saddle/reins meshes baked directly into the horse mesh (`saddle()`, `reins()`) become modular tack pieces on the `saddle`, `bridle`, `harness`, `rider_seat`, `bit_l/r`, and `rein_hand_l/r` contract slots when converted (`#11911`).

### 5.4 `Mesh2Motion` CC0 Packs & In-Repo `RIG_TEMPLATES`

- **Source Axes & Origin vs. Canonical Result:** Axes match (`+Y` up, `+Z` forward, `+X` left, metres), with `root` at `(0, 0, 0)` near body center — leaving small nonzero foot-midpoint offsets in the source CC0 packs (`fox` `-0.13 m`, `horse` `-0.07 m`, `dragon` `+0.07 m`). **`adopted`** preserves source coordinates for direct CC0 clip playback; **converting to `conformant`** applies `ΔZ = -z_mid` (per `contactLayout`) to mesh, `pelvis`/`body_01` rest offset, and root-child translation tracks so `root` satisfies the 5 mm origin invariant.
- **Quadruped mapping (`fox` 53j, `horse` 56j, `dragon` 99j → `quad-v1`):**

| `creature-v1` canonical | Mesh2Motion `fox` | Mesh2Motion `horse` | Mesh2Motion `dragon` | In-repo `RIG_TEMPLATES` (`Fox` / `Dragon`) |
|---|---|---|---|---|
| `root` / `pelvis` | `root` / `hips` | `root` / `hips` | `root` / `hips` | `root` / `hips` |
| `spine_01..NN` | `spine_1`, `spine_2` | `spine_1`, `spine_2`, `spine_3` | `spine_0` | `spine_01` |
| `chest` | `spine_3` | `spine_4` | `spine_1` | `spine_02` |
| `neck_01..MM` | `spine_4`, `spine_5` | `spine_5`, `spine_6` | `spine_2`, `spine_3`, `spine_4` | `neck_01` [, `neck_02`] |
| `head` / `head_tip` | `head` (+ `nose` rollup) / `head_tip` | `head` (+ `nose` rollup) / `head_leaf` | `head` (+ `mouth_upper` rollup) / `mouth_upper_tip` | `head` / `head_leaf` |
| `jaw` / `jaw_tip` | `mouth` / `mouth_tip` | `mouth` / `mouth_tip` | `mouth_lower` / `mouth_lower_tip` | *(absent)* |
| `ear_01..02_l/r` + tip | `ear_1_l/r`, `ear_2_l/r`, `ear_tip_l/r` | `ear_1_l/r`, `ear_2_l/r`, `ear_leaf_l/r` | *(absent)* | *(absent)* |
| `tail_01..TT` + tip | `tail_1..4`, `tail_tip` | `tail_1..4`, `tail_leaf` | `tail_1..6`, `tail_tip` | Fox: `tail_01..02`, `tail_leaf`; Dragon: `tail_01..03` *(no `tail_leaf`)* |
| `front_scapula_l/r` | `front_leg_shoulder_l/r` | `front_scapula_l/r` | `front_leg_collar_l/r` | *(absent)* |
| `front_upperarm_l/r` | `front_leg_upper_l/r` | `front_humerus_l/r` | `front_leg_l/r` | `front_upperarm_l/r` |
| `front_forearm_l/r` | `front_leg_lower_l/r` | `front_leg_upper_l/r` | `front_ankle_l/r` | `front_lowerarm_l/r` |
| `front_metacarpus_l/r` | `front_leg_ankle_l/r` | `front_leg_lower_l/r` | `front_foot_l/r` | *(collapsed into `front_lowerarm_l/r`)* |
| `front_paw_l/r` | `front_leg_foot_l/r` | `front_leg_ankle_l/r` | `front_toes_l/r` | `front_foot_l/r` |
| `front_hoof_l/r` | *(absent)* | `front_leg_foot_l/r` | *(absent)* | *(absent)* |
| `front_toe_tip_l/r` | `front_leg_tip_l/r` | `front_leg_leaf_l/r` | `front_toes_tip_l/r` | *(absent)* |
| `hind_thigh_l/r` | `back_leg_upper_l/r` | `back_leg_upper_l/r` | `back_leg_hip_l/r` | `thigh_l/r` |
| `hind_shin_l/r` | `back_leg_lower_l/r` | `back_leg_lower_l/r` | `back_leg_l/r` | `calf_l/r` |
| `hind_metatarsus_l/r` | `back_leg_ankle_l/r` | `back_leg_ankle_l/r` | `back_ankle_l/r` | *(collapsed into `calf_l/r`)* |
| `hind_paw_l/r` | `back_leg_foot_l/r` (+ `toe` rollup) | `back_leg_foot_l/r` | `back_foot_l/r` (+ `toes` rollup) | `foot_l/r` |
| `hind_hoof_l/r` | *(absent)* | `back_leg_toe_l/r` | *(absent)* | *(absent)* |
| `hind_toe_tip_l/r` | `back_leg_tip_l/r` | `back_leg_leaf_l/r` | `back_toes_tip_l/r` | *(absent)* |
| `wing_upper/fore/hand/tip_l/r` | *(absent)* | *(absent)* | `wing_1`, `wing_2` (+ `wing_3`), `wing_4` (+ `wing_5`), `wing_tip` | Dragon: `wing_upper`, `wing_mid` → `wing_fore` *(`wing_hand` collapsed)*, `wing_tip` |
| `wing_digit_01..05` | *(absent)* | *(absent)* | `wing_feather_1..5_{0,1,tip}_l/r` | *(absent)* |

- **Non-quadruped packs & structured in-repo template adapters:** Machine-readable mappings for all non-quadruped CC0 packs (`bird` → `avian-v1`, `snake` → `serpent-v1`, `spider` → `arachnid-v1`) AND distinct structured profiles for every in-repo `RIG_TEMPLATES` entry (`rig-template-fox` 22/22 bones, `rig-template-dragon` 29/29 bones, `rig-template-bird` 20/20 bones, `rig-template-snake` 8/8 bones) live explicitly in [`bone-maps.json`](../../packages/paracritter-data/bone-maps.json) under `conventions.mesh2motion.profiles`.
- **What does NOT map:**
  - Structural helper/anchor spurs in CC0 packs roll up cleanly to nearest canonical ancestor: `chest/chest_tip`, `stomach/stomach_tip`, `ribcage_middle/front`, `back_leg_pelvis_l/r`, `hips_anchor_l/r`, `collar_anchor_l/r`, `shoulder_l/r`, `nose`, `mouth_upper`, `mouth_extension`, spider `spine_1/2` & `legs_anchor_l/r`.
  - Dragon `horn_base/horn/horn_tip_L/R` (parented to `spine_4` in Mesh2Motion) do not map to contract joints; in Paracritter horns are either rigid `head` weights or modular tack on the `horns` slot.
  - Dragon/Bird CC0 5-segment wing arms (`wing_1..5`) resample onto the canonical 3-segment `wing_upper/wing_fore/wing_hand` arm.
  - **In-repo `RIG_TEMPLATES` (`packages/motion/src/rig-templates.ts`) collapsed & missing targets:**
    - `Fox` (22 bones) and `Dragon` (29 bones) collapse `front_metacarpus_l/r` into `front_lowerarm_l/r` and `hind_metatarsus_l/r` into `calf_l/r`; both omit `front_scapula_l/r`, `front_toe_tip_l/r`, `hind_toe_tip_l/r`, `jaw`, `jaw_tip`, `ear_01_l/r`, and `eye_l/r`.
    - `Dragon` additionally lacks `tail_tip` (terminates at `tail_03` with no `tail_leaf`), collapses `wing_hand_l/r` into `wing_mid_l/r` (2-segment / 3-node wing `wing_upper → wing_mid → wing_tip`), and omits `wing_digit_*`.
    - `Bird` (20 bones) similarly collapses `hind_metatarsus_l/r` and `wing_hand_l/r`; `Snake` (8 bones) parents `spine_01` under `head` (requiring reparenting `body_01` under `root` on conversion) and omits `head_tip`, `jaw`, `tongue_01`, and `eye_l/r`. These simplified placeholders will be replaced by the data-driven registry in `#11906`.

### 5.5 `majidmanzarpour/threejs-procedural-animals` (MIT, commit `c95ae49` — Siloed Backend)

- **Source Axes & Origin vs. Canonical Result:** Axes match (`+Y` up, `+Z` forward, `+X` left, metres, ground `y = 0`), with no `root` node and trunk centered near `z = 0` — leaving per-species foot-midpoint offsets (`wolf` `+0.02 m`, `bear` `+0.05 m`, `horse` `+0.16 m`). When emitting **`conformant`** `creature-v1` rigs, manifests, and in-place clips, the siloed baker synthesizes `root` at `(0, 0, 0)`, strips world XZ travel into `clips.<id>.speed`, and shifts all bind coordinates and `pelvis.position` tracks by `ΔZ = -z_mid` (per `contactLayout`) so the output satisfies the 5 mm origin invariant.
- **Hierarchy Note:** At runtime `threejs-procedural-animals` writes unparented `matrixWorld` directly (with `pelvis` pointing backward `lumbosacral → tailBase` and small non-uniform breathing scale on `spine2`/`spine3`/`chest`). The siloed clip-baker adapter (`#11907`) converts world matrices into hierarchical parent-local TRS (`M_parent⁻¹ · M_child`) under the synthesized `root` and optionally strips non-uniform breathing scale.

| `threejs-procedural-animals` bone | `creature-v1` canonical bone | Notes |
|---|---|---|
| *(Animal world state)* | `root` | Synthesized at `(0,0,0)` paired with `ΔZ = -z_mid` recentering on bind/tracks; world XZ travel converted to manifest `speed` |
| `pelvis`, `spine1..3`, `chest`, `neck1..2`, `head`, `jaw` | `pelvis`, `spine_01..03`, `chest`, `neck_01..02`, `head`, `jaw` | Exact 1-to-1 axial match (note `pelvis` orientation re-aimed forward on convert) |
| `earL` / `earR` | `ear_01_l` / `ear_01_r` | Direct |
| `tail0..tail(N-1)` | `tail_01..tail_NN` | 0-based → 1-based (`indexOffset: +1`) |
| `scapulaL/R`, `humerusL/R`, `radiusL/R`, `metacarpusL/R`, `fpawL/R`, `fhoofL/R` | `front_scapula_l/r`, `front_upperarm_l/r`, `front_forearm_l/r`, `front_metacarpus_l/r`, `front_paw_l/r`, `front_hoof_l/r` | Exact 1-to-1 forelimb match (`fhoof` optional on ungulates) |
| `femurL/R`, `tibiaL/R`, `metatarsusL/R`, `hpawL/R`, `hhoofL/R` | `hind_thigh_l/r`, `hind_shin_l/r`, `hind_metatarsus_l/r`, `hind_paw_l/r`, `hind_hoof_l/r` | Exact 1-to-1 hindlimb match (`hhoof` optional on ungulates) |
| Joint endpoints `nose`, `jawTip`, `ftoeL/R`, `htoeL/R`, `earTipL/R` | Leaf nodes `head_tip`, `jaw_tip`, `front_toe_tip_l/r`, `hind_toe_tip_l/r`, `ear_tip_l/r` | Exact 1-to-1 leaf match |

- **Non-quadruped plans:** `bird` → `avian-v1`; `snake` → `serpent-v1`; `spider` → `arachnid-v1` (details in `bone-maps.json`).
- **What does NOT map:**
  - `eye_l` / `eye_r` skeleton joints (driven by a separate procedural `EyeRig` mesh rather than skeleton bones).
  - Species-specific soft-tissue extras (`goat` `udder`/`beard`, `cow` `dewlap`) stay species-owned optional bones or roll up to their parent (`pelvis`/`jaw`/`neck_01`).
  - `swimmer` plan (`fish`/`shark`) maps structurally onto `serpent-v1` + optional `fin_*`/`operculum_*`, but aquatic-only water-surface motion is deferred out of Phase 1.

---

## 6. On-Paper Species Verification (Zero Special Cases)

Four diverse species — spanning **three distinct limb/foot styles** plus a **winged quadruped** — are fully described under `quad-v1` with **zero special cases** in [`packages/paracritter-data/samples/`](../../packages/paracritter-data/samples/):

| Property | **Wolf** ([`wolf.quad-v1.manifest.json`](../../packages/paracritter-data/samples/wolf.quad-v1.manifest.json)) | **Horse** ([`horse.quad-v1.manifest.json`](../../packages/paracritter-data/samples/horse.quad-v1.manifest.json)) | **Bear** ([`bear.quad-v1.manifest.json`](../../packages/paracritter-data/samples/bear.quad-v1.manifest.json)) | **Dragon** ([`dragon.quad-v1.manifest.json`](../../packages/paracritter-data/samples/dragon.quad-v1.manifest.json)) |
|---|---|---|---|---|
| **Family / Foot Style** | `quad-v1` / **digitigrade** | `quad-v1` / **unguligrade** | `quad-v1` / **plantigrade** | `quad-v1` / **digitigrade + wings** |
| **Declared Chains** | `spine: 3, neck: 2, tail: 8, ear: 1` | `spine: 3, neck: 2, tail: 10, ear: 1` | `spine: 3, neck: 2, tail: 2, ear: 1` | `spine: 3, neck: 3, tail: 6, wingDigits: 4` |
| **Optional Joints** | `front_scapula`, `jaw`, `ear_01`, `eye` | `front_scapula`, **`front_hoof`, `hind_hoof`**, `jaw`, `ear_01`, `eye` | `front_scapula`, `jaw`, `ear_01`, `eye` | `front_scapula`, `jaw`, `eye`, **`wing_upper/fore/hand/tip`**, **`wing_digit_01..04`** |
| **2-Bone Runtime IK (Fore)** | `[front_forearm, front_metacarpus, front_paw]` (`carpus`, pole `+Z`) | `[front_forearm, front_metacarpus, front_paw]` (`carpus`, pole `+Z`) | **`[front_upperarm, front_forearm, front_metacarpus]`** (`elbow`, pole `-Z`) | `[front_forearm, front_metacarpus, front_paw]` (`carpus`, pole `+Z`) |
| **2-Bone Runtime IK (Hind)** | `[hind_shin, hind_metatarsus, hind_paw]` (`hock`, pole `-Z`) | `[hind_shin, hind_metatarsus, hind_paw]` (`hock`, pole `-Z`) | **`[hind_thigh, hind_shin, hind_metatarsus]`** (`knee`, pole `+Z`) | `[hind_shin, hind_metatarsus, hind_paw]` (`hock`, pole `-Z`) |
| **Support Height / `S`** | `0.51 m` / `0.55 m` | `1.18 m` / `1.14 m` | `0.68 m` / `0.78 m` | `0.92 m` / `1.05 m` |
| **Landmark Anchors** | `collar`, `mouth_hold`, `back_carry` | `saddle`, `rider_seat`, `stirrup_l/r`, `bit_l/r`, `rein_hand_l/r`, `bridle`, `harness`, `cart_shaft_l/r`, `saddlebags`, `barding` | `collar`, `back_carry` | `horns`, `saddle`, `rider_seat`, `collar`, `mouth_hold` |
| **Sample Clips** | `rest`, `idle`, `walk`, `trot`, `gallop`, `sit`, `bite`, `die` | `rest`, `idle`, `walk`, `trot`, `canter`, `gallop`, `graze`, `lie`, `kick`, `die` | `rest`, `idle`, `walk`, `run`, `rear`, `bite`, `die` | `rest`, `idle`, `walk`, `run`, **`takeoff`, `flap`, `glide`, `land`**, `threat`, `bite`, `die` |

Every single one of these four species:
- validates cleanly against `schemas/creature-manifest.schema.json`,
- parses cleanly with `rusty-wandering` / Rusty Engine's existing `CreatureManifest.cs` (using `body.{hindMetres, foreMetres}`, `legs`, and `clips`),
- requires zero custom engine branches or special-cased bone names.

---

## 7. Review Sign-Off Checklist (Patch)

Before `#11906` (motion infra), `#11907` (clip authoring), and `#11908` (species kernel) freeze code against `creature-v1`, please confirm or adjust:

1. **Unified `quad-v1` limbs across digitigrade / unguligrade / plantigrade / graviportal / sprawling** (with optional `front_scapula` and `front_hoof`/`hind_hoof`) vs. keeping separate quadruped limb families.
2. **Naming style:** lowercase `snake_case` with `_l` / `_r` / `_c`, 1-based zero-padded `_01..NN`, explicit `chest`, and non-deforming `*_tip` leaves.
3. **Wings as contract joints** (`wing_upper/fore/hand` + optional `wing_digit_*` / feathers on `chest`) rather than a tack slot.
4. **Dual IK declaration** (full anatomical `bakerChain` + 2-bone `runtimeIk` with explicit `poleDirection`, mirrored in backwards-compatible `legs` tuples).
5. **Backwards-compatible `paracritter-manifest/1` schema** (superset of `CreatureManifest.cs` + `supportHeightMetres`, `meanLegLengthMetres`, `anchors`, `chains`, `optionalJoints`).
