# Paracritter Runtime Parity (`rusty-paracritter` Crate Pattern)

This document defines the optional thin **`rusty-paracritter`** Rust / Bevy runtime crate pattern for game engines consuming assets authored with `@asset-studio/paracritter`, mirroring the runtime-parity design of [`docs/parahuman/body-kernels.md`](../parahuman/body-kernels.md).

Downstream engines (such as Rusty Engine / Bevy games) stay strictly isolated from authoring-only dependencies (editors, Python baking kernels, Node CLI workers) by loading versioned data contracts emitted by `studio paracritter` and `@asset-studio/paracritter`.

---

## 1. Shared Data Contracts

Every boundary between authoring (`asset-studio`) and runtime (`rusty-paracritter`) is a small, versioned schema:

| Artifact | Schema | Purpose at Runtime |
|---|---|---|
| Species pack | `paracritter-species-pack/1` (`.aspack` v2) | Binary mesh buffers (`basePositions`, `uvMap`, `uv`, `tri`, `regions`), 4-weight skinning (`skinIdx4`/`skinW4`), rest bones, landmarks, anchors, clips, optional `basePaint` RGBA8 chunk, and `packIntegrity` freshness header. |
| Pack catalog | `paracritter-pack-index/1` (`index.json`) | Static species list served over HTTP (`/paracritter-data/packs/index.json`) or embedded/bundled on disk; lists real species only (`hidden` fixtures excluded). |
| Individual recipe | `paracritter-recipe/1` (`.paracritter.recipe.json`) | Compact deterministic 4-stream RNG recipe (`anatomy`, `color`, `pattern`, `motion` seeds + per-stream & per-trait locks + overrides). |
| Runtime manifest | `paracritter-manifest/1` (`.manifest.json` & GLB `asset.extras.paracritterManifest`) | Rig contract profile, conformance level (`conformant` \| `adopted`), foot style, IK legs (`bakerChain` + `runtimeIk`), clips (`loops`, `plantsFeet`, `speed`), and tack/rider/cart anchors. |

---

## 2. Two Runtime Consumption Tiers

Downstream Rust / Bevy projects choose the lightest integration tier they need:

### Tier A — Static Exported GLB + Manifest (Zero Runtime Crate Required)
- Author creatures in `<as-paracritter-editor>` or `studio paracritter <adopt|convert|paint|tack|bake-paint>`.
- Load the exported binary `.glb` (already quantized to ≤ 4 skin weights per vertex, RGBA8 sRGB textures, standard PBR materials) and read `paracritterManifest` from `asset.extras` or the sidecar `.manifest.json`.
- Bind gameplay sockets directly to exported `socket.*` nodes (`socket.rider_seat`, `socket.stirrup_l/r`, `socket.bit_l/r`, `socket.rein_hand_l/r`, `socket.cart_shaft_l/r`, `socket.mouth_hold`, `socket.back_carry`) and drive clips using `manifest.clips[*].speed` for zero-slide locomotion.

### Tier B — Optional Thin `rusty-paracritter` Crate (Runtime Variety, Warps & Tack)
When a game wants per-individual variation, juvenile growth, live coat variety, or dynamic tack equipping at spawn time without shipping thousands of pre-baked GLBs, a thin `rusty-paracritter` crate mirrors the TypeScript kernel in ~1,000 lines of pure Rust:

1. **Species-Keyed Pack Loader (`packs/<species>.aspack`):**
   - Reads `.aspack` v2 (`ASPK` header + JSON metadata + zlib payload) and validates `packIntegrity` (`contractVersion === "creature-v1"`) so stale packs fail loudly at asset load time.
   - Keys all data by `species` ID (`packs/hipparion.aspack`, `packs/axe-beak.aspack`, `packs/horse.aspack`), keeping no hardcoded species tables in crate code.
2. **Deterministic 4-Stream Recipe Evaluator (`paracritter-recipe/1`):**
   - Ports the exact Mulberry32 + SplitMix32 domain-separated PRNG (`FIXED_DRAWS_PER_PARAM = 2` in canonical `CRITTER_PARAMS` order) so a recipe JSON authored in Asset Studio reproduces bit-identical parameters in Rust.
   - Locking `anatomy` while rerolling `color`/`pattern` produces zero draw-count drift across engines.
3. **Proportion Warps & Skeleton Lockstep (`warp.js` Parity):**
   - Evaluates the smooth `C²` spatial warps (`frame.scale`, `frame.age`, `frame.bodyLength`, `frame.neckLength`, `frame.legLength`, `frame.barrelGirth`, `frame.barrelDepth`, `frame.headSize`, `frame.snoutLength`, `frame.tailLength`, `frame.earSize`) over logical welded `basePositions`, recomputing normals via Jacobian cofactor and transforming bones, landmarks, and anchors in lockstep.
4. **Zero-Extra-Texture Coat Variety (Layer 2) & Stage 3 / Layer 4 Baked Paint:**
   - Base albedo textures come from Stage 3 multi-view baking (`studio paracritter bake-paint`) or Workstream E chart-preserving paint (`studio paracritter paint pattern/young/recolor`), always in straight RGBA8 sRGB PNG (respecting `paint.sampler`: `nearest` vs `linear`).
   - Per-individual variety (`size`, `brightness`, `warmth` from the `color` stream) modulates **only** the PBR `base_color` factor on the body material—never touching `emissive` / `emissive_texture` and allocating **zero** extra GPU textures per creature instance.
5. **Shared Skeleton, IK Legs, Guarded Life Controls & Tack Sockets:**
   - Canonical `conformant` creatures share `creature-v1` bone names (`root`, `pelvis`, `spine_01..`, `chest`, `neck_01..`, `head`, `front_*`, `hind_*`, `tail_01..`), while `adopted` creatures carry their `boneMap` adapter and `facingOffsetDeg` so runtime IK (`manifest.ikLegs`), guarded life overlays (`jaw`, `ear_l/r`, `tail`, `eye_l/r`), and tack/rider sockets (`rider_seat`, `rein_hand_l/r`, `bit_l/r`, `cart_shaft_l/r`) work identically across both conformance tiers.
   - Tack pieces mount either rigidly under their anchor bone (horns, saddlebags, headstall) or skinned to the shared skeleton with an explicit rest `bind_matrix` (reins, multi-bone saddle/collar) — zero cloth simulation required.

---

## 3. Siloed Opt-In Procedural-Coat Rendering (`procedural-coat-v1`, #11904)

Following the `#11904` architecture decision, advanced non-standard coat rendering (shell fur, fin/card fur, or procedural volumetric strand shaders) is **strictly siloed behind an opt-in capability hook** rather than coupled into core `paracritter` schemas or default PBR mesh exports:

- **Capability Declaration:** Only species packs that explicitly advertise `coatSurface.proceduralCoat = { capability: "procedural-coat-v1", requires: [...], fallbackPbrIncluded: true }` request procedural-coat rendering; all standard packs set `proceduralCoat: null` and `renderPipeline: "pbr-mesh-v1"`.
- **Mandatory PBR Fallback:** Every pack and exported GLB **always** includes complete standard PBR mesh + RGBA8 UV albedo geometry (`fallbackPbrIncluded: true`). Any engine or platform without the optional procedural-coat render feature renders the creature cleanly as a standard PBR skinned mesh with zero visual breakage.
- **Zero Core Coupling:** `paracritter-recipe/1`, `paracritter-manifest/1`, tack fitting, clip retargeting, and `#11906` motion auditing remain 100% independent of whether a downstream renderer opts into `procedural-coat-v1`.
