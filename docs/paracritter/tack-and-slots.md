# Paracritter F: Tack & Anatomy Slots

Workstream F (`#11911`) adds a canonical tack and anatomy slot system to `@asset-studio/paracritter` that fits rigid and skinned pieces across species, limb families, and `warp.js` proportion sliders, while exposing landmark-derived rider and cart attachment points in both the glTF scene graph and `paracritter-manifest/1`.

## 1. Canonical Tack & Anatomy Slots

All tack is addressed by canonical `creature-v1` contract slot (`packages/paracritter-data/rig-contract.json` -> `attachmentSlots.tackSlots`), so one piece fits across limb families (`quad-v1`, `avian-v1`, etc.) and across both `+Z` conformant and `-Z` adopted rigs:

| Canonical Slot | Accepted Aliases | Default Bone Resolution | Mount Kind | Notes |
| --- | --- | --- | --- | --- |
| `horns` | `horn`, `antlers`, `antler` | `head` | `rigid` | Paired curved/ram/straight horns or branched antlers seated at skull `crown`. |
| `bridle` | `headstall`, `reins` | `head` (+ rider hand bone for reins) | `skinned` (with reins) / `rigid` | Headstall, browband, noseband, brass bit rings at `bit_l/r`, and skinned reins from `bit_l/r` to `rein_hand_l/r`. |
| `collar` | — | `neck_01 \| chest` | `rigid` | Radial-profiled neck collar with ventral brass ring/bell. |
| `mane_crest` | `mane`, `crest`, `ruff` | `neck_01 \| chest` | `rigid` | Modular dorsal mane or neck crest ridge (complements Layer 5b bone-grown pieces). |
| `saddle` | — | `mid_spine \| chest` | `rigid` | Draped wool blanket + sculpted leather saddle + barrel girth + stirrups (mutually exclusive with `harness`). |
| `saddlebags` | `pack`, `packs` | `mid_spine \| pelvis` | `rigid` | Mirrored flank packs connected by a dorsal yoke strap. |
| `barding` | `armor` | `chest` (+ `pelvis` crupper) | `rigid` | Segmented rigid peytral chest plate and optional dorsal crupper plate. |
| `harness` | — | `chest` (+ `head` for driving reins) | `skinned` (with reins) / `rigid` | Cart breastcollar + surcingle + iron shaft tug loops at `cart_shaft_l/r` + driving reins (mutually exclusive with `saddle`, no saddle mesh). |

> **Wings are NOT a tack slot.** Wings are first-class contract joints owned by the species (`#11905`). Querying `isTackSlotSupported('wings')` or calling `equipTack({ slot: 'wings' })` cleanly returns `{ supported: false }` with an explicit explanation rather than throwing.

## 2. Fitting Pipeline (Landmarks -> Warps -> `bone-box` -> Clearance -> `tintable`)

1. **Landmark-derived anchor formulas (`packages/paracritter/src/tack/anchors.ts`):** Every canonical tack slot and rider/cart anchor is expressed as a reference-space formula `{ bone, formula: { from, to?, t?, offset? } }` resolved against region-filtered rest landmarks (`0 = torso` for `withers`/`back_mid`/`belly`, `1 = head` for `crown`).
2. **Lockstep spatial proportion warps (`warp.js`):** During `evaluateMorph()`, pre-warp anchors travel through the exact nonlinear `warp.js` spatial warp field (`frame.scale`, `frame.age`, `frame.bodyLength`, `frame.neckLength`, `frame.legLength`, `frame.barrelGirth`, `frame.barrelDepth`, `frame.headSize`, `frame.snoutLength`) + grounding before projecting into their warped parent bone local frames. Whenever proportions change on a live `CritterModel`, all equipped tack pieces automatically re-fit to the warped surface.
3. **`bone-box` fitting (`packages/paracritter/src/utils/bone-box.ts`):** External custom `BufferGeometry` pieces mount into any canonical slot using species-proportional slot boxes (or explicit `BoneBoxFitSpec` + `BoneBoxLiveTweak`), including X-plane mirroring for paired slots (`horns`, `saddlebags`).
4. **`make_shells.py`-style body-clearance pass (`packages/paracritter/src/tack/clearance.ts`):**
   - `'dorsal'` mode lifts dorsal shells (`saddle`, `barding` crupper, `saddlebags` yoke) over the torso surface envelope + `clearanceM + thickness`, then smooths lifts over mesh adjacency so rises become smooth anatomical swells.
   - `'radial'` mode profiles closed bands (`collar`, `girth`, `surcingle`, `noseband`, `browband`) around the local bone centerline with inner-wall offset `clearanceM + halfThickness`.
   - `'surface-push'` mode pushes any remaining close vertices outward along the local body normal with a strict post-ease clearance floor clamp so smoothing never pulls vertices back inside the body.
5. **`tintable` materials (`packages/paracritter/src/tack/materials.ts`):** Pure-TS neutral-grain procedural `DataTexture`s dyed via shadow-preserving `dyeTintRgb01` (`leather`, `blanket`, `horn`, `metal`, `strap`, `mane`), recolourable at runtime via `applyTintToTackObject()` and embedded automatically as RGBA8 PNGs during headless GLB export.

## 3. Guarded Slot Capabilities

Every `SpeciesKernel` declares:
- `capabilities.supportedTackSlots: ReadonlySet<string>`
- `capabilities.unsupportedTackSlots: Readonly<Record<string, string>>` (actionable reason per unsupported canonical slot, e.g. missing required bone on `serpent-v1` or explicit `disabledTackSlots`)
- `capabilities.supportedRiderAnchors: ReadonlySet<string>`

Attempting to equip an unsupported slot on `CritterModel.equipTack()` never throws; it returns `{ ok: false, supported: false, reason }`.

## 4. Rider & Cart Attachment Points (GLB + Manifest)

Canonical rider and cart anchors (`rider_seat`, `stirrup_l`, `stirrup_r`, `bit_l`, `bit_r`, `rein_hand_l`, `rein_hand_r`, `cart_shaft_l`, `cart_shaft_r`, `mouth_hold`, `back_carry`) are exported in both:
- **glTF scene graph nodes:** `socket.<anchorId>` parented directly under their owning bone so Rusty Engine can attach riders, stirrups, reins, or cart shafts directly to animated joints.
- **`paracritter-manifest/1` (`manifest.anchors` & GLB `asset.extras.paracritterManifest.anchors`):** Carries `bone`, `formula`, `localPosition`, and `localRotation` in sync with the exported rest skeleton.

For adopted `rusty-dagger` mounts (`adapter: rusty-dagger-horse`), the adapter automatically couples `rein_hand_l` / `rein_hand_r` to the first-person rider hand targets (`0.36m` ahead of seat, `1.72m` height, `±0.09m` apart) and `cart_shaft_l` / `cart_shaft_r` to the cart shaft tug points. Skinned reins on `bridle` and `harness` weight `(1 - t)` to `head` at `bit_l/r` and `t` to `spine` at `rein_hand_l/r`, landing directly at the manifest hand positions in both rest and gallop clips.

## 5. CLI Usage

```bash
# Equip canonical saddle + collar + horns across neutral or warped proportions
./bin/studio paracritter tack creature.glb \
  --equip saddle,collar,horns \
  --barrel-girth 1.24 --body-length 1.16 --head-size 1.20 \
  --out creature_tacked.glb

# Adopted mount riding variant (saddle + bridle with skinned reins) vs cart harness variant
./bin/studio paracritter tack horse-harness.glb \
  --exclude-materials strap --equip saddle,bridle --out horse_saddle.glb

./bin/studio paracritter tack horse-harness.glb \
  --exclude-materials strap --equip harness,bridle --out horse_harness.glb
```

## 6. Visual Proofs

### Cross-Family Fit (`quad-v1` Unguligrade & `avian-v1` Bipedal, Neutral / Warped / Walk / Run)

![Paracritter F Cross-Family Proof](images/proof_tack_cross_family.png)

### Adopted `rusty-dagger` Horse (Saddle & Harness Variants + Rider Hand Rein Coupling)

![Paracritter F Rusty-Dagger Horse Proof](images/proof_tack_rd_horse.png)
