# Paracritter Pluggable `SpeciesKernel` Architecture

`@asset-studio/paracritter` isolates species-specific creature anatomy behind a pluggable **`SpeciesKernel`** contract keyed off `params['frame.species']`, mirroring `@asset-studio/parahuman`'s `BodyKernel` architecture (`docs/parahuman/body-kernels.md`) while enforcing Paracritter's multi-family, siloed-backend, and no-stand-in invariants.

`CritterParams` (`frame.*`, `coat.*`, `motion.*`) and `CritterRecipe` (`paracritter-recipe/1`) remain the **canonical semantic contract** across editors, recipes, adoption adapters, and game runtimes. Each `SpeciesKernel` translates those semantic handles into its own mesh, skeleton, landmarks, anchors, and optional PBR maps while downstream posing, clip playback, tack fitting, coat variety, audits, and GLB export stay completely species-agnostic:

| Layer | Species-Specific (`SpeciesKernel`) | Species-Agnostic (Shared Across All Kernels) |
|---|---|---|
| Base body & morphs | Mesh topology, UV atlas, sparse targets, slider bindings, optional LODs | Canonical `CritterParams` schema & validation (`VALID_SPECIES_IDS` hook) |
| Variation & RNG | Species capabilities & supported parameter subset | Deterministic 4-stream locked RNG `CritterRecipe` (`anatomy` / `color` / `pattern` / `motion`) |
| Skeleton & skinning | Native bone layout (`creature-v1` or `adopted`), rest-pose fitting, 4- or 8-weight skinning, optional twist/helper rules (`compiledRules: null` default) | Guarded optional bone posing, contract `AnimationClip` playback (`AnimationMixer`), `@asset-studio/motion` creature audit |
| Landmarks & sockets | Optional explicit landmarks & landmark-formula anchors | Automatic fallback synthesis for omitted secondary landmarks, guarded canonical tack sockets, `bone-box` attachment fitting |
| Export & manifest | Emits `capabilities.rigProfile`, `family`, `conformance`, `renderPipeline`, and `provenance` | Binary GLB export (`asset.extras` + top-4 weight quantization) & `paracritter-manifest/1` generation |

---

## Key Architectural Invariants

1. **No built-in or synthetic default species.** Unlike Parahuman (which ships MPFB2 as a default `'mpfb'` kernel), Paracritter's kernel registry starts **empty** (`listSpeciesKernels() === []`). Synthetic packs exist strictly as test fixtures under `packages/paracritter/test/fixtures/` — never registered by default, never exported, and never shown in an editor's species list.
2. **Standalone sibling package.** `@asset-studio/paracritter` does not depend on or refactor `@asset-studio/parahuman`. Small shared utilities (`.aspack` container reader/writer, `bone-box` fitter, shadow-preserving dye tinting) were copied once and adapted for `creature-v1`. `@asset-studio/motion` and `@asset-studio/paracritter-data` are imported directly.
3. **Strict backend silo boundary.** `SpeciesKernel`, `CritterParams`, `CritterRecipe`, and `CritterModel` contain zero references to any specific clip-generation backend (e.g. `threejs-procedural-animals`) or optional shader renderer. `capabilities.renderPipeline` defaults to `'pbr-mesh-v1'` while leaving clean opt-in extension room.
4. **Species change rebuilds the model.** Live in-place rig swapping across different species is intentionally deferred (switching wolf → horse is a different creature, not an A/B body comparison). Updating `frame.species` on a `CritterModel` tears down and disposes the previous skeleton, meshes, sockets, and `AnimationMixer`, then performs a clean full rebuild from the new `SpeciesKernel` (incrementing `critter.buildGeneration`).
5. **Guarded optional bones & twist rules.** `CritterLiveRig.compiledRules` defaults to `null`. Posing, reading, or querying sockets for optional bones absent on a species (`wing_upper_l`, `front_hoof_l`, `jaw`, `ear_01_l`, `eye_l`, etc.) returns `false` / `null` without throwing.

---

## Core Interface & Registry

Exported from `@asset-studio/paracritter`:

```ts
import {
  createSpeciesKernel,
  registerSpeciesKernel,
  unregisterSpeciesKernel,
  hasSpeciesKernel,
  getSpeciesKernel,
  listSpeciesKernels,
  getSupportedParamsForSpecies,
  createCritter,
  type SpeciesKernel,
  type SpeciesPack,
} from '@asset-studio/paracritter';
```

Every `SpeciesKernel` implements:
- `id: SpeciesId` — unique species identifier registered into `VALID_SPECIES_IDS` on `registerSpeciesKernel` and removed on `unregisterSpeciesKernel` (zero circular imports with `params.ts`).
- `capabilities: SpeciesKernelCapabilities`:
  - `supportedParams: ReadonlySet<CritterParamId> | 'all'`
  - `optionalBones: ReadonlySet<string>` — present optional contract/species bones
  - `skinStrategy: 'pbr-baked-uv' | 'external-maps' | 'solid-palette'`
  - `rigProfile: string` — e.g. `'quad-v1'`, `'avian-v1'`, or `'adopted:<convention>/<profile>'`
  - `renderPipeline: CritterRenderPipeline` — defaults to `'pbr-mesh-v1'`
  - `family: CreatureFamilyId | string`
  - `conformance: 'conformant' | 'adopted'`
  - `footStyle?: SpeciesFootStyleInfo`
  - `restPose: SpeciesRestPoseInfo`
  - `supportedTackSlots: ReadonlySet<string>`
- `isReady(): boolean`
- `evaluateMorph(params, options?): CritterMorphEvaluation` — returns morphed positions, welded smooth normals, eye placements, synthesized canonical landmarks, resolved tack/rider anchors, and self-describing `topology: CritterTopology` (`speciesId`, `skinVerts`, `renderVerts`, `skinTri`, `regions`).
- `fitSkeleton(morph, params): CritterFittedSkeleton`
- `buildLiveRig(fitted, supportHeightM): CritterLiveRig` / `refitLiveRig(liveRig, fitted, supportHeightM): void`
- `buildSkinGeometry(morph, fitted, params, quality?): BufferGeometry`
- Optional hooks: `resolveSkinMaps?`, `getDefaultClips?`, `getClipMetadata?`, `getManifestOverrides?`.

---

## Registering a Species

### Option 1: From an In-Memory `SpeciesPack`

```ts
import {
  createCritter,
  createSpeciesKernel,
  registerSpeciesKernel,
  type SpeciesPack,
} from '@asset-studio/paracritter';

const pack: SpeciesPack = {
  id: 'timber-wolf',
  label: 'Timber Wolf',
  family: 'quad-v1',
  rigProfile: 'quad-v1',
  conformance: 'conformant',
  footStyle: { front: 'digitigrade', hind: 'digitigrade', posture: 'parasagittal' },
  restPose: { grounded: true, facing: '+Z', jawState: 'closed', wingState: 'none' },
  skinVerts,
  renderVerts,
  basePositions,
  uvMap,
  uv,
  tri,
  skinTri,
  regions,   // Uint8Array of CritterRegionId (0..11)
  bones,     // parent-before-child CritterBoneSpec[] in metres (+Y up, +Z forward, +X left)
  skinIdx4,  // 4-weight Rusty Engine native (or supply skinIdx8/skinW8)
  skinW4,
  // Optional: omitted landmarks are synthesized automatically from bone rest matrices & bounds
  landmarks: { pelvis: [0, 0.54, -0.32], chest: [0, 0.59, 0.25], head: [0, 0.75, 0.53] },
  anchors: {
    collar: { bone: 'neck_01', formula: { from: 'neck_01', to: 'neck_02', t: 0.45 } },
  },
  // Optional: sparse morph targets bound to semantic CritterParams
  targets,
  sliderBindings,
};

registerSpeciesKernel(createSpeciesKernel(pack));

const wolf = createCritter({
  species: 'timber-wolf',
  params: { 'frame.scale': 1.05, 'coat.brightness': 1.1 },
});

wolf.setBoneRotation('jaw', [20, 0, 0]);       // true (bone present)
wolf.setBoneRotation('wing_upper_l', [15, 0, 0]); // false (guarded optional bone; never throws)

const glb = await wolf.exportGLB(); // carries rigProfile, species metadata, and paracritter-manifest/1
```

### Option 2: From a Provisional `.aspack` Binary (Browser or Node)

The on-disk `SpeciesPack` `.aspack` format stays provisional behind a thin loader (`src/pack/aspack.ts`) aligned with `#11904`'s freshness integrity header (`packIntegrity.inputSha256`):

```ts
// Browser (zero-server / static bundle): returns null on HTTP 404
import { initSpeciesPackFromUrl } from '@asset-studio/paracritter';
await initSpeciesPackFromUrl('/paracritter-data/packs/timber-wolf.aspack', {
  expectedInputSha256: liveDigest, // optional fail-loud staleness check
});

// Node.js CLI / tooling:
import { initSpeciesPackFromFile } from '@asset-studio/paracritter/node';
initSpeciesPackFromFile('/path/to/timber-wolf.aspack', {
  expectedInputSha256: liveDigest,
});
```

---

## Deterministic 4-Stream Locked RNG Recipes

`packages/paracritter/src/recipes.ts` splits individual variation into four independent PRNG streams:

| Stream | Parameters Owned |
|---|---|
| `anatomy` | `frame.scale`, `frame.age`, `frame.bodyLength`, `frame.neckLength`, `frame.legLength`, `frame.barrelGirth`, `frame.barrelDepth`, `frame.headSize`, `frame.snoutLength`, `frame.tailLength`, `frame.earSize` |
| `color` | `coat.brightness`, `coat.warmth`, `coat.tint`, `coat.secondaryColor`, `coat.markingColor`, `coat.eyeColor` |
| `pattern` | `coat.pattern`, `coat.patternScale`, `coat.patternCoverage`, `coat.patternSoftness`, `coat.countershading` |
| `motion` | `motion.gaitBias`, `motion.energy`, `motion.tailCarriage`, `motion.earAlertness`, `motion.headCarriage` |

Every parameter consumes a **fixed constant number of PRNG draws (`FIXED_DRAWS_PER_PARAM = 2`)** in canonical order regardless of locks or overrides. Locking `anatomy` and rerolling `color` + `pattern` never changes any anatomy or motion trait, and locking an individual trait inside `color` preserves its value without shifting sibling draws in the `color` stream:

```ts
import {
  createCritter,
  createCritterRecipe,
  rerollCritterRecipe,
  serializeCritterRecipe,
  parseCritterRecipe,
  setRecipeStreamLock,
  setRecipeTraitLock,
} from '@asset-studio/paracritter';

let recipe = createCritterRecipe('timber-wolf', { seed: 42 });
recipe = setRecipeStreamLock(recipe, 'anatomy', true);
recipe = setRecipeTraitLock(recipe, 'coat.eyeColor', true);

// Rerolls coat colors & pattern while keeping anatomy + eyeColor bit-identical
recipe = rerollCritterRecipe(recipe, { streams: ['anatomy', 'color', 'pattern'] });

const compactJson = serializeCritterRecipe(recipe);
const restored = parseCritterRecipe(compactJson);
const critter = createCritter({ recipe: restored });
```

---

## Canonical Landmark Fallback Synthesis

Minimal external or newly onboarded packs often omit secondary landmarks (`withers`, `back_mid`, `belly`, `crown`, `snout_tip`, `jaw`, `jaw_tip`, `tail_base`, `tail_tip`, `eye_l`, `eye_r`). `synthesizeCanonicalLandmarks()` (`src/kernel/landmarks.ts`) guarantees every core landmark is populated deterministically from:
1. Explicit transformed pack landmarks when provided,
2. Present skeleton bone rest world matrices (`pelvis`, `chest`, `spine_XX`, `neck_XX`, `head`, `head_tip`, `jaw`, `tail_XX`, limb/wing/ear bones), and
3. Morphed mesh surface extrema and bounding-box fallbacks.

Landmark-derived anchors (`{ bone, formula: { from, to?, t?, offset? } }`) resolve against both synthesized landmarks and bone rest positions after proportion morphing/scaling, then bake into parent-bone local offsets for sockets and manifest export.

---

## Export & Creature Audit Parity

`critter.exportGLB()` defaults to `maxWeights: 4` (Rusty Engine admission) and `poseMode: 'rest'` (temporarily restoring bind pose so `skins[0].inverseBindMatrices` and animations remain clean, then restoring the caller's live pose). Every exported GLB embeds `rigProfile`, `contractVersion: 'creature-v1'`, `species`, `family`, `conformance`, `renderPipeline`, and `paracritterManifest` in glTF `asset.extras`, and passes `@asset-studio/motion`'s `auditGlbAnimation(glb, { targetRig: critter.rigProfile })` joint-coverage verification directly.
