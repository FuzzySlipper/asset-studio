# Parahuman Swappable `BodyKernel` Architecture

`@asset-studio/parahuman` isolates base-body anatomy behind a pluggable **`BodyKernel`** contract keyed off `params['frame.basis']`. **MetaHuman (`'metahuman'`) is the recommended default** for new characters and project body libraries (with `'gnm'` also supported and `'mpfb'` retained as the built-in zero-install fallback).

`HumanParams` (`frame.*`, `body.*`, `head.*`, `style.*`, `outfit.*`) remains the **single canonical semantic contract** across editors, recipes, presets, archetypes, and game runtimes. Each `BodyKernel` translates those semantic sliders into its own base mesh, morph stack, skeleton, and optional skin textures, while downstream systems stay completely basis-agnostic:

| Layer | Basis-Specific (`BodyKernel`) | Basis-Agnostic (Shared Across All Kernels) |
|---|---|---|
| Base body & morphs | Mesh topology, UV layout, sparse targets / DNA / PCA, slider bindings | Canonical `HumanParams` schema & validation |
| Skeleton & skinning | Native bone layout, rest-pose fitting, 4- or 8-weight skinning, optional twist/helper rules | `BONE_ID_TO_MPFB` public bone mapping, posing, grounding, Mixamo-22 / motion retargeting |
| Cloth & wardrobe | Supplies `MorphEvaluation.topology` (`skinPositions`, `skinNormals`, `skinTri`, `regions`) | `BodyField` cloth draping (all 34 patterns), `garments.ts` weight transfer, modular wardrobe (`hair`, `beard`, `wings`, `tail`, `horns`, `boots`, `hat`, etc.) |
| Expressions & face | Optional native expression blendshapes & brow vertex chains | Geometric `attachFacialExpressions`, eye look, geometric brow fallback, mouth interior |
| Export & baking | Emits `capabilities.rigProfile` & `bodyBasis` metadata | GLB export, Stage 3 texture baking, VDTM / sprite tracks |

---

## Core Interface & Registry

Defined in `packages/parahuman/src/kernel/body-kernel.ts` and re-exported from `@asset-studio/parahuman`:

```ts
import {
  registerBodyKernel,
  unregisterBodyKernel,
  getBodyKernel,
  listBodyKernels,
  getSupportedParamsForBasis,
  mpfbBodyKernel,
  type BodyKernel,
} from '@asset-studio/parahuman';
```

Every `BodyKernel` implements:
- `id: BodyBasisId` (`'mpfb'`, `'metahuman'`, `'mhr'`, or any studio-defined string)
- `capabilities`:
  - `supportedParams: ReadonlySet<ParamId> | 'all'` — declares which semantic sliders move this body (editors can filter/annotate controls per basis)
  - `skinStrategy: 'mpfb-procedural' | 'external-maps' | 'solid-palette'`
  - `rigProfile: string` — emitted onto `human.rigProfile`, `root.userData.rigProfile`, and exports
- `isReady(): boolean` — reports whether required data packs are loaded
- `evaluateMorph(params, options?): MorphEvaluation` — returns morphed logical skin positions, welded normals, landmarks, eye centers, and `topology: BodyTopology` (`basisId`, `skinVerts`, `renderVerts`, `skinTri`, `regions`, optional `browVerts`)
- `fitSkeleton(morph, params): FittedMpfbSkeleton`
- `buildLiveRig(fitted, bodyHeightM)` / `refitLiveRig(liveRig, fitted, bodyHeightM)`
- `buildSkinGeometry(morph, fitted, params, quality): BufferGeometry`
- `attachExpressions(skinGeom, morph): Record<string, number>`
- `resolveSkinMaps?(params, morph): BodyKernelSkinMaps | null` — optional basis-owned diffuse/normal/roughness maps (e.g. MetaHuman or studio skin maps)

Legacy basis strings (`'hm08'`, `'procedural'`) resolve to `'mpfb'` via `resolveBasisId()`.

---

## Plugging In an Alternate Base Body (MetaHuman / MHR / Custom)

Use `createExternalBodyKernel(pack: ExternalBodyPack)` (`packages/parahuman/src/kernel/external-body-kernel.ts`) to register an alternate base body without re-implementing rig fitting, skin geometry building, or cloth integration:

```ts
import {
  createExternalBodyKernel,
  createHuman,
  registerBodyKernel,
} from '@asset-studio/parahuman';

const metahumanKernel = createExternalBodyKernel({
  id: 'metahuman',
  label: 'MetaHuman Base (LOD0)',
  rigProfile: 'parahuman-metahuman-v1',
  skinStrategy: 'external-maps',
  skinVerts,
  renderVerts,
  basePositions,
  uvMap,
  uv,
  tri,
  skinTri,
  regions, // per-skin-vertex RegionId (0..10)
  eyeL,
  eyeR,
  landmarks,
  bones,   // parent-before-child using canonical BONE_ID_TO_MPFB names (Root, pelvis, spine_01..04, neck_01, head, ...)
  skinIdx8,
  skinW8,
  targets, // Map<targetName, { indices, deltas }> from MetaHuman DNA / PCA / sculpt pack
  sliderBindings: [
    { param: 'body.muscle', mode: 'unipolar', target: 'mh.athletic_muscle', zero: 0, one: 1 },
    { param: 'body.fat', mode: 'unipolar', target: 'mh.body_weight', zero: 0, one: 1 },
    { param: 'body.gender', mode: 'bipolar', neutral: 0.5, span: 0.5, negTarget: 'mh.fem', posTarget: 'mh.masc' },
  ],
  expressionTargets, // optional native ARKit/MetaHuman expression deltas; unspecified expressions fall back geometrically
  resolveSkinMaps,   // optional PBR skin maps
});

registerBodyKernel(metahumanKernel);

// Build directly or live-switch A/B on an existing HumanModel:
const human = createHuman({ params: { 'frame.basis': 'metahuman', 'outfit.top': 'tunic' } });
human.update({ 'frame.basis': 'mpfb' });       // live A/B comparison against MPFB2
human.set('frame.basis', 'metahuman');         // switch right back
```

### Universal Proportion Fallback
Even before binding every slider to a native morph target, `createExternalBodyKernel` automatically applies landmark- and region-aware proportion deformations for `frame.height`, `frame.headSize`, `frame.legLength`, `frame.torsoLength`, `frame.armLength`, `body.shoulderWidth`, `body.chestWidth`, `body.chestDepth`, `body.waistWidth`, and `body.hipWidth`, and scales the skeleton rest pose to match.

### Parahuman Editor UI Integration
The upper-left toolbar of the Parahuman Editor displays a **Body Kernel** dropdown (`MPFB2`, `MetaHuman`, etc.) populated from `listBodyKernels()`. On boot, the editor automatically probes `<packsUrl>/bases/metahuman.aspack` via `initMetaHumanPackFromUrl(packsUrl)` so users can live-toggle between MPFB2 and MetaHuman from any tab.

---

## MetaHuman Base Extraction (Local UE Install)

The extractor reads the installed MetaHumanCoreTechLib DNA files directly. Unreal Editor can stay closed. Run from the repository root.

```bash
pnpm --filter @asset-studio/parahuman extract-metahuman
# Alternate combined DNA and shape library
node packages/parahuman/scripts/extract-metahuman-dna.mjs --dna /path/to/body_head_combined.dna --fixed-dir /path/to/FixedCompatibility
# A single character with its own bind transforms, weights and corrective poses
node packages/parahuman/scripts/extract-metahuman-dna.mjs --archetype m_med_nrw --out-dir workspace/regular
```

The default extraction writes the three gitignored `metahuman*.aspack` files under `packages/parahuman-data/packs/bases/`. Load them with `initMetaHumanPackFromDir()` in Node or `initMetaHumanPackFromUrl('/parahuman-data/packs')` in a browser. Existing 84-joint packs still load. Regenerate all three together to use the new joint numbering and pose drivers.

For UE 5.8.4 the body has 342 joints. The 84 main joints drive 234 pose helpers plus 24 twist and swing joints. The default combined rig uses its own rotation axes, weights and drivers with six shape samples for the sliders. A single archetype bypasses that interpolation. The high mesh keeps the full twelve-influence source data alongside Studio's normalized eight-weight view. The viewer can run the extracted behavior without Unreal. A rest-pose GLB alone does not evaluate the DNA drivers.

Single-body packs record the pre-normalization height in `sourceHeightM` on the main pack. The [body library study](../../packages/parahuman/studies/gnm-anatomy/README.md) uses it to restore stature after the 1.70 m solve. On the UE 5.8.4 `f_med_unw` LOD0 mesh, some hand vertices follow the pelvis. When the matching `f_srt_unw.dna` sibling is available, the extractor copies just those hand bindings from the sibling while retaining the original positions and skeleton.

---

## Runtime Parity (`rusty-parahuman` / Game Engines)

Downstream Rust / Bevy runtimes mirror the exact same separation without changing gameplay, animation, or wardrobe systems:

1. **Recipe contract:** Character recipes already store `params['frame.basis']` (default `'mpfb'`).
2. **Basis-keyed data packs:** Keep MPFB2 default pack names (`mesh.aspack`, `skeleton.aspack`, `targets-macro.aspack`, `targets-detail.aspack`, `garments.aspack`) untouched for zero-breakage compatibility, and key additional bases by basis ID (`bases/<basis>/mesh.aspack`, `bases/<basis>/skeleton.aspack`, `bases/<basis>/targets.aspack`, `bases/<basis>/garments.aspack`).
3. **Shared skeleton & motion:** Exported GLBs share canonical `BONE_ID_TO_MPFB` bone names (`Root`, `pelvis`, `spine_01..04`, `neck_01`, `head`, `clavicle_l/r`, `upperarm_l/r`, `lowerarm_l/r`, `hand_l/r`, `thigh_l/r`, `calf_l/r`, `foot_l/r`, `ball_l/r`), so existing animation clips, Mixamo-22 retargeting, modular wardrobe attachpoints, and FPS hand grips work unchanged across bases.
