# Paracritter Coat, Paint, Proportion Variety & Life Controls (`#11910`)

`@asset-studio/paracritter` layers coat appearance, proportion variety, articulated coat surface pieces, and expressive life controls so **each layer is usable on its own** with zero coupling to any mesh generator or custom skinned shader.

---

## Layer Overview

| Layer | Scope | Runtime Cost | Where It Lives |
|---|---|---|---|
| **1. Baked Paint** | Species base albedo + declared texel density (`128 → 64` texels/m, `300` tiny birds), RGBA8 PNG, palette & sampler conventions | 1 standard PBR texture | `SpeciesPack.paint` / `SpeciesKernelCapabilities.paint` |
| **2. Per-Individual Variety** | Deterministic `size`, `brightness`, `warmth` per seed (`color` RNG stream) via material factors (**emission preserved**) | **0 extra textures** | `evaluateSpeciesVariety()`, `CritterModel.applyVariety()`, `computeVarietyTintColor()` |
| **3. Chart-Preserving Recolours** | Young coats, colourways, hue-band keeping/toning, and palette reduction on the exact same UV charts | 1 RGBA8 PNG per colourway | `studio paracritter paint <extract\|apply\|young\|recolor\|keep-band\|tone-band\|reduce>` |
| **4. Surface-Space Pattern Masks** | UV-independent `coatKit` patterns & markings (`solid`, `bicolor`, `piebald`, `spotted`, `dappled`, `striped`, `brindle`, `countershaded`, blazes, socks, dorsal stripe) | **Default:** barycentric per-texel baked UV albedo (0 custom shaders) | `packages/paracritter/src/coat/{coat-kit,patterns,pattern-bake}.ts`, `studio paracritter paint pattern` |
| **5. Coat Surface (Fur/Crests)** | (a) Sculpted body fur; (b) articulated grown pieces on dedicated bones (`ruff`, `crest`, `mane`); (c) opt-in `procedural-coat-v1` capability hook | (b) 1 bone/piece, rigid weight `1.0`; (c) opt-in only | `attachGrownPiecesToSpeciesPack()`, `SpeciesKernelCapabilities.coatSurface` |
| **6. Proportion Sliders** | Ported MIT `warp.js` C2 spatial warps + analytical Jacobian normals + lockstep rig/landmark fit + `frame.age` juvenile composition | CPU rest-pose evaluation on slider change | `packages/paracritter/src/warp/spatial-warp.ts` |
| **7. Guarded Life Controls** | `jawOpen`, `earTwitch`, `earFlatten`, `tailSway`, `eyeLook`, `eyeBlink` + resting carriage; safe no-op on absent joints | Per-joint quaternion delta | `packages/paracritter/src/life/life-controls.ts`, `CritterModel.setLifeControls()` |

---

## Layer 1 — Paint Conventions

A `SpeciesPack` declares its paint conventions in `pack.paint` (persisted in `.aspack` headers and exposed on `kernel.capabilities.paint`):

```ts
paint: {
  masterTexelsPerMetre: 128,   // xatlas / Stage 3 multi-view master bake density
  reducedTexelsPerMetre: 64,   // game density (64 texels/m standard; 300 texels/m tiny birds)
  paletteColors: 14,           // optional median-cut palette budget (omit or 0 for full-colour PBR)
  sampler: 'nearest',          // 'nearest' for crisp 64 texels/m paint; 'linear' for standard PBR
  format: 'rgba8',             // Rusty Engine admits RGBA8 PNGs
  variants: ['young', 'frost'],
}
```

Stage 3 multi-view texture baking (`studio pipeline describe`) and `studio paracritter paint reduce` produce textures obeying the exact same chart and RGBA8 conventions.

---

## Layer 2 — Per-Individual Variety

Carrying forward `rusty-wandering`'s `variety` model (`sizeShare`, `brightnessShare`, `warmthShare` — defaulting to `±7%` size, `±20%` brightness, `±10%` warmth):

- `evaluateSpeciesVariety(seed, kernel.capabilities.variety)` samples `(scale, brightness, warmth)` deterministically via the `'color'` RNG stream domain (`#11908`) with a centered triangular distribution.
- `createCritter({ species, varietySeed: 42 })` or `critter.applyVariety(42)` applies coat brightness and warmth strictly through `MeshStandardMaterial.color` — **creating zero extra textures** and **preserving `emissive`, `emissiveMap`, and `emissiveIntensity` untouched**.

---

## Layer 3 — Chart-Preserving Recolours (`studio paracritter paint`)

All Layer 3 tools are implemented natively in Go (`internal/formats/imgops/coat_paint.go` + `internal/formats/glb/texture.go` + `cmd/studio/paracritter_paint.go`), require zero Python/Blender dependencies, keep every UV chart intact, and always emit RGBA8 PNGs:

```bash
# Extract embedded baseColor texture from a creature GLB
./bin/studio paracritter paint extract creature.glb --out adult.png --json

# Juvenile coat repaint (lifted value 1.3, softened saturation 0.7, +0.02 warm hue turn)
./bin/studio paracritter paint young creature.glb --out young.png --out-glb young.glb --nearest --json

# Colourway repaint (shadow-preserving dye tint and/or HSV shift, optional protected hue band)
./bin/studio paracritter paint recolor creature.glb \
  --target-hex "#6b7c85" --strength 0.85 --value 1.08 --saturation 0.92 \
  [--preserve-band -20,15] --out frost.png --out-glb frost.glb --nearest --json

# Hue-band preservation from master through reduction (ports keep_band.py)
./bin/studio paracritter paint keep-band master.png reduced.png --hue -20,22 --saturation 0.22 --colors 6 --out out.png

# Hue-band toning (ports tone_band.py)
./bin/studio paracritter paint tone-band paint.png --hue 20,60 --above 0.3 --saturation 0.8 --value 0.68 --out out.png

# Master-to-game texel & palette reduction (128 -> 64 texels/m at --factor 2)
./bin/studio paracritter paint reduce master.png --factor 2 --colors 14 --out reduced.png

# Swap any chart-preserving RGBA8 PNG into a GLB without touching meshes, UVs, skeleton, or clips
./bin/studio paracritter paint apply creature.glb variant.png --out variant.glb --nearest --json
```

### Verification Capture — Adopted `rusty-wandering` Giant Ground Sloth

Using `studio paracritter adopt` + `studio paracritter paint` + MIT `warp.js` (`frame.age = 0.0`, `frame.scale = 0.82`) on `sloth.glb`:

- **Young paint accuracy vs original `sloth-young.png`:** `847×844` RGBA8, `14` unique palette colours, **98.87% byte-exact match**, max channel difference `1/255`, mean absolute error `0.0028/255`.
- **Juvenile proportions:** `warp.js` smoothly scales overall height from `2.035 m` to `1.004 m` (grounded at `y = 0.000 m`) while enlarging the head (`1.30×`) and compacting trunk length (`0.90×`) without neck-seam kinking.
- **Frost/slate colourway:** Preserves all 14-colour UV charts, fur-tuft shadow contrast, pale muzzle, dark paws, and crisp claws in a single pass.

![Adopted Sloth Variants: Adult vs Original RW Young vs Studio Young vs Studio Colourway](./images/proof_sloth_variants.png)

---

## Layer 4 — Surface-Space Pattern & Marking Masks (`coatKit` Port & UV-Albedo Baker)

> **Status:** Design accepted by Patch (2026-12-18) and implemented across `@asset-studio/paracritter` (`coat-kit.ts`, `patterns.ts`, `pattern-bake.ts`), `CritterModel`, and `studio paracritter paint pattern`.

### 4.1 Goals & Constraints

1. **UV-independent pattern authoring:** Patterns must NOT depend on any generator's UV layout (`xatlas` islands, Tripo auto-UVs, TRELLIS charts, or adopted rigs). Every pattern evaluates in **rest-pose 3D surface space** using `(skinPositions, skinNormals, skinTri, CritterTopology.regions, bones/landmarks)`.
2. **Deterministic per recipe:** Every random draw uses the `'pattern'` RNG stream (`#11908`), so locking `'anatomy'` + `'color'` and rerolling `'pattern'` changes only coat markings.
3. **Zero custom skinned shaders on standard exports:** Default exports must remain standard 1-draw-call `pbr-mesh-v1` glTF/GLB assets compatible with Rusty Engine today.

### 4.2 Ported MIT `coatKit.js` Primitives (Zero SDF Dependency)

We port the pure mesh-space helpers from `threejs-procedural-animals` (`src/core/build/coatKit.js`, MIT, commit `c95ae49`), omitting its SDF-only `projectToSurface`:

- **`buildVertexNeighbors(skinVerts, skinTri)`** — 1-ring mesh adjacency list for smoothing.
- **`poissonFeatures({ pos, nrm, nV, radius, rng, spacing, gap, cell, skip, extra })`** — 3D spatial-hashed Poisson-disc feature growth on arbitrary triangle meshes, seeded from the `'pattern'` stream.
- **`featureDistance(features, p, n, wobble)`** — anisotropic signed distance to nearest feature elongated along surface flow/comb direction `c`, with normal-hemisphere gating (`dot(s.n, n) >= 0.2`) so spots/dapples never bleed through thin limbs, ears, or belly walls.
- **`distPolyline(p, poly, widths)`** — signed distance to a 3D landmark/bone polyline with per-vertex half-widths (for dorsal stripes, facial blazes, saddle bands, and tail rings).
- **`smoothField(field, neighbors, iters, lock)`** — mesh-graph Laplacian smoothing for organic edge feathering across triangles.
- **Canonical comb / flow helper (`computeSurfaceCombField`)** — derives unit tangent hair-flow vectors from the skeleton spine/limb bone directions (head→tail on torso, proximal→distal on limbs) so elongated dapples and brindle stripes follow anatomical flow automatically on any species family.

### 4.3 Pattern & Marking Catalog

All patterns output two normalized scalar masks per sample point in `[0, 1]`:
- `secondaryMask` — blends `coat.secondaryColor` (belly/ventral countershading, bicolor lower half, socks).
- `markingMask` — blends `coat.markingColor` (spots, dapples, piebald patches, stripes, brindle, blazes).

| Pattern / Marking | Surface-Space Formulation | Key Params |
|---|---|---|
| `solid` | `markingMask = 0`; optional ventral `countershading` only | `coat.countershading` |
| `countershaded` | Smooth dorsal-to-ventral gradient using rest `normal.y`, height above belly line, and head/muzzle proximity (`region === head \| jaw`) | `coat.countershading`, `coat.patternSoftness` |
| `bicolor` | Smooth signed-height / dorsal-saddle split + optional chest/chin/paw white mask | `coat.patternCoverage`, `coat.patternSoftness` |
| `spotted` | `poissonFeatures` + isotropic `featureDistance` masked to torso/neck/upper limbs | `coat.patternScale`, `coat.patternCoverage`, `coat.patternSoftness` |
| `piebald` | Large-radius `poissonFeatures` (`2.5–4×` spot radius) + `smoothField` for bold organic patches | `coat.patternScale`, `coat.patternCoverage`, `coat.patternSoftness` |
| `dappled` | Mid-radius anisotropic `poissonFeatures` concentrated on flanks/rump (`pelvis..chest` band) with ring-like edge contrast | `coat.patternScale`, `coat.patternCoverage`, `coat.patternSoftness` |
| `striped` | Periodic longitudinal coordinate along `chest→pelvis` / `distPolyline` ribs + gentle organic warp | `coat.patternScale`, `coat.patternCoverage`, `coat.patternSoftness` |
| `brindle` | High-frequency anisotropic `poissonFeatures` elongated perpendicular to spine (`el ≈ 3.5`) | `coat.patternScale`, `coat.patternCoverage`, `coat.patternSoftness` |
| **Markings:** `blaze`, `socks` | `blaze`: `distPolyline([crown, forehead, snout_tip])`; `socks`: distal limb-region height threshold below knee/hock (`regions 4..7`) | `coat.markingColor`, `coat.secondaryColor` |

### 4.4 Explicit Decision: Baked-UV-Albedo Default vs Optional Shader Boundary

```
                 Surface-Space coatKit Evaluation
     (skinPositions, skinNormals, regions, bones, pattern seed)
                                │
          ┌─────────────────────┼─────────────────────┐
          ▼                     ▼                     ▼
  [DEFAULT EXPORT PATH]   [TS EDITOR PREVIEW]  [OPTIONAL FUTURE SHADER]
  Baked Standard UV       Lightweight Live     Siloed procedural-coat-v1
  Albedo Texture          Preview Composite    (AS_procedural_coat, #11904)
  ─────────────────────   ──────────────────   ──────────────────────────
  • Rasterize render UV   • Fast vertex-mask   • Quantized aCoat / aPat
    triangles into base     or 256-512px UV      attributes read by WGSL
    RGBA8 paint texture     canvas re-bake on    coat shader (shells/fins)
  • Shadow-preserving       slider scrub       • Strictly opt-in behind
    composite over AO     • Editor-only; zero    capabilities.coatSurface
  • 2-4px gutter bleed      runtime engine       .proceduralCoat
  • Optional palette        shader needed      • NOT built in #11910
    re-quantization
  • 1 draw call, standard
    PBR GLB in Rusty Engine
```

**Design decision recorded for Patch:**

1. **Default Export Path = Baked UV Albedo (`pbr-mesh-v1`).**
   - On export (and via `studio paracritter paint pattern` / `bakeCritterPatternTexture()`), every render triangle's UV footprint is rasterized against the species' base RGBA8 paint texture using barycentric interpolation of the triangle's 3D rest `(pos, nrm)` (or pre-evaluated per-vertex masks for fast mode), compositing `secondaryColor` and `markingColor` through a **shadow-preserving luminance-weighted blend** (`dyeTintRgb01` / relative luminance transfer) so the base paint's sculpted AO, fur strokes, and crease shading remain crisp.
   - A 3-texel UV island gutter dilation pass prevents seam bleed under both `NEAREST` and `LINEAR` mipmapped sampling.
   - If `kernel.capabilities.paint.paletteColors` is set (e.g. `14`), an optional post-composite palette lock preserves the game's 64 texels/m pixel-art aesthetic.
   - **Result:** Zero custom skinned shaders in Rusty Engine; standard 1-draw-call GLB export; adopted and conformant creatures share one unified pipeline.
2. **Interactive Editor Preview Boundary (TS-only, non-export):**
   - While scrubbing sliders in `@asset-studio/paracritter` / studio editor, we run the exact same `evaluateCritterPatternMasks()` function in JS and composite onto an offscreen canvas texture (or preview buffer) at interactive resolution (`256²`–`512²`), then bake at full species texture resolution on export.
3. **Shader Boundary (Strict Silo):**
   - No custom skinned coat shader is added to `@asset-studio/paracritter` core or Rusty Engine's default creature renderer.
   - If a future project enables the opt-in `procedural-coat-v1` path (`docs/paracritter/mesh-onboarding.md` §7.2), `evaluateCritterPatternMasks()` already produces the exact signed-distance & mask fields needed to populate `aCoat` / `aPat` — with zero changes to standard PBR exports.

**Accepted Design Decisions (Patch, 2026-12-18):**

1. **Baked-UV-Albedo Default + TS-Only Editor Preview + Siloed Future Shader Boundary:** Approved and implemented. `CritterModel.bakePatternTexture()` and `studio paracritter paint pattern` bake standard RGBA8 UV albedo textures (shadow-preserving coat dye transfer, 3px gutter dilation, optional `--colors` palette reduction, zero custom skinned shaders in Rusty Engine).
2. **Barycentric Per-Texel 3D Evaluation Default (`mode: 'per-texel'`):** Approved and implemented as default so spots, dapples, stripes, blazes, and socks stay razor-crisp on 3k–6k triangle meshes; `mode: 'per-vertex'` provides fast interactive editor preview, and `CritterModel.evaluatePatternMasks()` exposes raw per-vertex masks & signed distances for future opt-in `procedural-coat-v1` consumers.

### 4.5 CLI Usage & Two-Species Verification Capture

```bash
# Dappled hipparion with facial blaze, lower-limb socks, and countershading
./bin/studio paracritter paint pattern hipparion.glb \
  --pattern dappled --marking "#eae4d8" --secondary "#ede7dc" \
  --scale 1.0 --coverage 0.6 --softness 0.25 --countershading 0.35 \
  --blaze 0.85 --socks 0.75 --seed 42 \
  --out hipparion-dappled.png --out-glb hipparion-dappled.glb --nearest --json

# Spotted giant ground sloth (preserving sculpted fur-tuft AO over rich chestnut hide)
./bin/studio paracritter paint pattern sloth.glb \
  --pattern spotted --marking "#2b1d14" --secondary "#ede3cf" \
  --scale 0.85 --coverage 0.65 --softness 0.2 --countershading 0.45 --seed 19 \
  --out sloth-spotted.png --out-glb sloth-spotted.glb --nearest --json
```

![Layer 4 coatKit Barycentric UV-Albedo Patterns on Two Species Families](./images/proof_coatkit_patterns.png)

---

## Layer 5 — Coat Surface (Sculpted, Grown Pieces & Opt-In Capability Hook)

- **5a. Sculpted surface (`coatSurface.sculptedSurface`):** Generated meshes already carry sculpted fur/tuft geometry (as seen on `sloth.glb` above). Skinning uses watertight voxel transfer + nearest-bone fallback (`#11904`) so loose fur flaps never break heat weighting.
- **5b. Grown pieces on their own bones (`attachGrownPiecesToSpeciesPack`):** Procedurally generates articulated `ruff` rings, dorsal `crest` filaments, or `mane` locks rooted on dedicated bones (`ruff_01..NN`, `crest_01..NN`, `mane_01..NN`) weighted `1.0` to their own bone, sampling a configurable UV swatch/strip rect without disturbing base body UVs.
- **5c. Opt-in procedural-coat capability hook (`coatSurface.proceduralCoat`):** Null on all standard PBR packs; carries `{ capability: 'procedural-coat-v1', requires: ['procedural-coat-v1'], fallbackPbrIncluded }` aligned with `#11904` §7.2.5 so future shell/fin/card fur packages plug in without touching core contracts.

---

## Layer 6 — Proportion Sliders (`warp.js` Port)

`packages/paracritter/src/warp/spatial-warp.ts` ports `threejs-procedural-animals`'s MIT `warp.js` (`c95ae49`):

- **Primitives:** `scale`, `legs`, `length`, `girth` (supporting independent lateral `barrelGirth` X and dorsal-ventral `barrelDepth` Y), `scaleAbout`, `shift` (with optional perpendicular radial falloff so snout/tail/neck warps stay cleanly localized), `composeWarps`, `warpMesh` (exact finite-difference Jacobian cofactor normal reorientation), `warpScaleAt`, `transformRig`, `transformLandmarks`, `transformEyePlacement`.
- **Automatic multi-family derivation (`buildProportionWarps`):** Automatically derives warp bounds from each species' own bones and landmarks (including adopted skeletons via `boneMap`), supporting `quad-v1`, `avian-v1`, `serpent-v1`, `flyer-v1`, etc., alongside optional per-species sparse `sliderBindings`.
- **Developmental maturity (`frame.age`):** Juvenile (`0.0`) composes reduced stature (`0.55×`), enlarged head (`1.30×`), slightly shorter trunk (`0.90×`), and slightly leggier stance (`1.08×`); adult (`0.5`) is neutral; elder (`1.0`) adds subtle stature/barrel heft.

---

## Layer 7 — Guarded Life Controls

`packages/paracritter/src/life/life-controls.ts` + `CritterModel.setLifeControls(patch)`:

- Drives `jawOpen`, `earTwitchL` / `earTwitchR` (or `earTwitch`), `earFlatten`, `tailSway`, `eyeLookX` / `eyeLookY` (or `eyeLook`), and `eyeBlink`, plus resting carriage (`motion.headCarriage`, `motion.earAlertness`, `motion.tailCarriage`).
- Strictly guarded across all body plans and adopted rigs (`boneMap`): present joints rotate smoothly (composing additively over active clip playback when `updateAnimation()` runs), while absent optional joints are cleanly listed in `result.skipped` without ever throwing.
