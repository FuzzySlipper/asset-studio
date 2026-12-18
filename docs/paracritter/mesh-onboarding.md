# Paracritter Creature Mesh Onboarding Exploration & Recommendation (`#11904`)

> **Status:** Recommendation & empirical evidence for Patch review (`#11904`, split out of `#11829`).  
> **Deliverable scope:** Written recommendation, quantitative benchmarks, visual proof sheets, and siloed `threejs-procedural-animals` side experiment — **not** shipped production runtime code. Nothing in `#11829`'s onboarding workstream or `#11906` starts until Patch reviews this document.  
> **Rig contract baseline:** [`docs/paracritter/rig-contract.md`](./rig-contract.md) (`creature-v1`, `#11905` — accepted) and [`packages/paracritter-data/`](../../packages/paracritter-data/README.md).  
> **Visual proof batch (Studio Hub Feed):** [`fd-20261218-080904-61f3bf7b`](https://asset-studio.dragonden.stream/?p=asset-studio&tab=feed&batch=fd-20261218-080904-61f3bf7b) (embedded offline in [`images/proof_prior_workflows.jpg`](./images/proof_prior_workflows.jpg), [`images/proof_skinning_routes.jpg`](./images/proof_skinning_routes.jpg), and [`images/proof_tpa_pbr_comparison.jpg`](./images/proof_tpa_pbr_comparison.jpg)).

---

## Executive Summary & Recommendations

| Topic | Recommendation |
|---|---|
| **Primary onboarding route** | **Hybrid two-tier pipeline:** Browser interactive joint-fitting editor (seeded optionally by orthographic slice heuristics) using **Route B (Pure-TS Graph-Harmonic)** for instant 30–158 ms live preview → offline **`studio paracritter onboard/rebuild`** invoking a quarantined headless Blender worker (`workers/py/paracritter_bake/`) running **Route C (Watertight Voxel-Proxy Bone-Heat + `POLYINTERP_NEAREST` weight transfer)** to produce the final UV-preserving `SpeciesPack`. |
| **Skinning verdict** | **Retire Route A** (`packages/motion` closest-bone: throws on unmodified `Fox`/`Horse` `pelvis`, yields `13.2%–18.4%` torn tris under `Fox` + tracking-name alias `pelvis→hips`, and drops all pelvis weights under `Human` headless default). **Adopt Route B** in `@asset-studio/motion` for zero-server interactive preview (0% cross-leg / 0% tail-hind leaks, 30–158 ms). **Standardize on Route C Voxel-Proxy** for offline production species bakes (`p95` stretch `1.58–2.01x`, `>2x` tris `1.17–5.11%`, `0.00%` missed across all 4 benchmark animals, preserves UVs & loose details, handles TRELLIS.2 double-walled meshes). |
| **Landmark / joint format** | Adopt `rusty-wandering`'s **`[side, forward, up]` metres** recipe (left side mirrored to right, with explicit asymmetric overrides allowed) inside a checked-in `species.onboard.json`, fitted visually in the browser editor with live Route B posing + orthographic slice overlays. |
| **Input hygiene & topology** | Enforce a strict **Fix / Warn / Reject** gate before baking. New empirical discovery: TRELLIS.2 meshes frequently contain **hidden hollow interior cavity shells** (~30% of vertices) that break naive island-pinning and tear on pose — auto-strip interior cavities and restrict centroid pinning to small rigid scraps (`< 2%` vertices). |
| **Pack storage & staleness** | Check `species.onboard.json`, `provenance.json`, and `rig-manifest.json` into Git; store raw high-poly source meshes and compiled `.aspack` binaries in PackStore (gitignored). Embed `{ packSchemaVersion, contractVersion, family, builderVersion, inputSha256 }` inside every `.aspack` header, separate **freshness** (`pack === liveInputSha256` for local candidate preview) from **G6 visual approval** (`registry[id].approvedInputSha256 === liveInputSha256`, updated only by `studio paracritter approve`), and derive `liveInputSha256` directly from current inputs across CLI/CI, `studio serve`, zero-server Vite HMR, static `export-embed`, and in-browser edits. |
| **Quality gate** | Numeric hard-stop (`missedVerts == 0%`, `stretchP95 ≤ 2.25x`, `stretchP99 ≤ 4.00x`, `torn20Pct ≤ 7.5%`, `interiorCavity == 0`, `|z_mid| ≤ 5 mm`, valid non-overlapping UVs) plus mandatory visual contact-sheet sign-off in Art Proof Viewer before registering a species. |
| **Side experiment (`threejs-procedural-animals`)** | **Part A (Standard PBR UV bake, no shells):** Bakes cleanly in ~2 s to a 1-draw-call, 8k-tri, ~1.25 MB standard LBS GLB, and works well for stylized / crowd / LODs, but lacks sculpted mane, muscle, and facial anatomy compared to Tripo/TRELLIS PBR meshes — **not** a replacement for hero species. **Part B (`rusty-engine` procedural-coat / shell-fur):** Spec'd below as a strictly opt-in, siloed alternative capability (`AS_procedural_coat` + DQS + instanced shells/fins + procedural `EyeRig`) with zero complexity cost to standard PBR consumers. |
| **Stand-in bodies** | **Do NOT build a rough procedural stand-in body.** First real species wait for real generated, sculpted, or CC0 meshes. If family bring-up ever needs a visual aid before art exists, render a wireframe bone-stick / capsule **debug overlay** strictly inside the rig inspector — never an exported mesh, never registered in the species list, never a default, never a bug-fix target. |
| **`creature-v1` contract impact** | **No breaking changes to `creature-v1` (`#11905`).** Keep onboarding-only weight override regions (`pins`/`shell`/`mouth`/`ears`) and provenance in `species.onboard.json` outside the runtime manifest, and note one bug in `@asset-studio/motion` (`'hips'` hardcode) to fix in `#11906`. |

---

## 1. Prior Art Comparison & Failure Catalogue

Four internal codebases and two permissive open-source references were audited from source (read-only reference — zero sibling-repo runtime dependencies per `AGENTS.md` rule 3; zero GPL-3.0 code ported).

### 1.1 Side-by-Side Comparison of Existing Routes

| Dimension | `rusty-wandering` (`authoring/tools/creatures/`) | `rusty-dagger` (`mounts/horse.py`) | `asset-pipeline` (`anymove`, `hand_rig`, `bind_check`) | `asset-studio` (`packages/motion/src/solvers/`) | Open-Source Refs (`image-to-3dlab` Apache-2.0, `threejs-procedural-animals` MIT) |
|---|---|---|---|---|---|
| **Scale & Proof** | ~55 species across ~20 families (Tripo multiview + reference sheet) | 1 mount (`horse.glb`, TRELLIS.2) + cart/harness | 7 quadruped species (`anymove` wolf rig) + flyer/spider/dragon | Interactive browser preview auto-skinner | `image-to-3dlab`: arbitrary AI 3D meshes; `TPA`: 24 procedural SDF species |
| **Mesh Prep & UV** | Weld `5 mm`, face `+Z`, scale to height, decimate (~6k tris), `xatlas` unwrap at `128 px/m`, bake `master.png` → palette quantize to `64 px/m` | TRELLIS.2 normalize to `y=0`, face `-Z`, decimate, palette repaint from icon art, drape saddle | Tripo H3.1 multiview / 3DGS scaffold (`~200k` raw), decimated for proxy checks | Expects pre-prepped GLB; no UV or topology hygiene | `image-to-3dlab`: keeps original mesh & UVs intact while baking weights on disposable voxel shell |
| **Joint Placement** | Measured orthographic cross-sections (`fit.py`) + `[side, forward, up]` metres in `species.py` (left mirrored to right) + overlay verification | Fully automatic vertical column slicing at fixed withers-height fractions (`2/13/33/58%` fore, `2/13/40/62%` hind) | Shared wolf skeleton placed on mesh + per-species joint limits; `hand_rig.py` / `flyer_rig.py` for non-quads; mesh-IoU fit scoring | Manual gizmo placement in browser editor (hardcoded `RIG_TEMPLATES` Fox/Bird/Dragon) | `TPA`: exact analytical joint coords `J` from parametric SDF spine/limb builder |
| **Skinning Solver** | Blender `ARMATURE_AUTO` bone heat → nearest-bone fallback for missed verts → watertight-voxel fallback on total heat failure + hard stop `> 5%` missed + per-species `pins`/`shell`/`mouth`/`ears` overrides | Closest-bone + distance blend in Python/Blender (`weights` per column band) | Blender bone heat / nearest-bone + `bind_check.py` high-flexion verification | Pure-TS closest-bone (`SkinningAlgorithm.ts`) + distance-weighted neighbor smooth + `WeightCalculator` | `image-to-3dlab`: disposable voxel remesh → largest island → Blender bone-heat → `DATA_TRANSFER` back. `TPA`: pure-JS graph-harmonic SOR Laplace (`weights.js`) + proximal `kd=m^4` collar + midline/tail barriers |
| **Key Strengths** | Battle-tested across 55 species; clean `[side, fwd, up]` joint recipe; `xatlas` UV hygiene; explicit failure catalogue & species region overrides | Zero manual clicking for canonical standing horse; fast repeatable rebuild | Quantitative mesh-IoU rig-fit scoring; `bind_check` pose stress verification | Zero server / runs in browser in ~10–30 ms | `image-to-3dlab`: 0% missed weights on messy AI topology while preserving UVs. `TPA`: 0% cross-leg/tail bleed in pure JS |
| **Key Limitations** | Manual CLI-only slice iteration (no interactive browser rig drag); loose-island handling assumes small scraps; Blender-only | Breaks on non-equids, bent knees, crouching/plantigrade limbs, or missing scapula/hoof breaks | Rigid single wolf topology stretched onto bears/cows; video-captured clips rather than reusable rig contract | **Unusable deformation** (`13–18%` torn tris in benchmark); hardcodes `'hips'` (breaks `creature-v1` `pelvis`) | `TPA` harmonic solver assumes clean connected manifold without interior double-shells; struggles slightly more than 3D volumetric heat on broad ventral bellies |

### 1.2 Head-to-Head Comparison of the Three Prior Onboarding Workflows on 3 Shared Quadrupeds

To evaluate how each prior workflow's **distinctive skeleton-fitting AND binding choices** behave on common inputs (not just on their historical source assets), we executed all three workflows end-to-end on the **exact same three shared quadruped meshes** (`trellis-horse`, `tripo-bear`, `tripo-dog`) under identical 5-pose high-flexion locomotion Euler angles (`rest`, `walk_stride`, `gallop_reach`, `high_flex_crouch`, `tail_sweep`):

- **W1 (`rusty-wandering`: `fit.py` + `build_creature.py`):** Per-family topology fitted via measured slices (`[side, fwd, up]`, left mirrored) — `ungulate` 4-segment legs without `scapula` on horse/dog, `plantigrade` 3-segment legs omitting separate metapodials on bear — bound with direct Blender `ARMATURE_AUTO` bone-heat + nearest-bone fallback (watertight voxel fallback only triggers on total heat failure).
- **W2 (`rusty-dagger`: `mounts/horse.py`):** Verbatim `skeleton(obj)` auto-slicer tracing vertical leg columns from the 4 foot clusters at fixed withers-height shares (`WITHERS = 0.78`, fore `2/13/33/58%`, hind `2/13/40/62%`) and hardcoded equine spine/neck/tail offsets (`hips = hind_y - 0.12`, `tail_points = y < hips.y - 0.34`), bound with verbatim `weigh(obj, armature)` = `(1 / (d + 0.012))⁵` top-3 weights with hard side/midline/belly/tail distance masks. Verbatim crashes are recorded directly; a minimal tail-empty guard was added only to measure post-crash leg fit and deformation on stub-tailed animals.
- **W3 (`asset-pipeline`: `anymove` fixed wolf-template + `blender/build_rig.py`):** Fixed 36-joint wolf topology (`scapula` + 5-seg fore + 4-seg hind + forced 5-bone `tail1..5`, no `root`, no ears/jaw/hooves) — using `asset-pipeline`'s actual hand-placed `bear/rig.json` and `dog/rig.json` on those shared Tripo meshes, and transferring `horse/rig.json` onto `trellis-horse` via template bounding-box scaling to test cross-mesh template transfer — bound with verbatim `build_rig.py` (`remove_doubles(1e-5)` → `ARMATURE_AUTO` → nearest-bone fallback → 3-pass `0.5` mesh-edge Laplacian weight smooth → top-4 normalize).

| Shared Animal | Workflow | Bones | Outer-Shell Inside (%) | Landmark Drift mean / max | Min IK Bend | `p95` Stretch | Torn `>2x` (%) | Cross-Leg / Tail-Hind | Missed (%) | Unsupported Cases / Verbatim Failures |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| **TRELLIS.2 Horse**<br>`unguligrade` · 5,190v / 7,996t<br>*(double interior shell)* | **W1 (`rusty-wandering`)** | 27 | 73.1% | **0.0 / 0.0 cm** | 9.0° | **2.01x** | **5.07%** | 254v / 196v | 0.25% | No scapula (reduces shoulder pitch travel vs `quad-v1`); direct heat leaks inner-shell cracks (`<5%` missed so voxel fallback never triggers) |
| | **W2 (`rusty-dagger`)** | 25 | 75.0% | 5.9 / 58.5 cm | 9.9° | 2.69x | 6.95% | **0v / 0v** | 0.00% | Hard `belly` mask tears sharp chest/thigh cliff; no scapula/ears/jaw; faces `-Z` with seat origin |
| | **W3 (`asset-pipeline`)** | 30 | 33.3% | 29.0 / 49.9 cm | 10.0° | 2.45x | 9.25% | 324v / 114v | 0.00% | Template bbox transfer misses cannons/ankles (`29 cm` drift, red lower-leg tears); no `root`/ears/jaw/hooves |
| **Tripo H3.1 Bear**<br>`plantigrade` · 4,002v / 8,000t<br>*(14 cm stub tail)* | **W1 (`rusty-wandering`)** | 24 | **100.0%** | 4.4 / 18.7 cm | 35.9° | **1.78x** | **2.55%** | 127v / 84v | 0.00% | No scapula; 3-seg `plantigrade` omits metacarpus/metatarsus (`18.7 cm` ankle omission; fewer flexing joints than `quad-v1`) |
| | **W2 (`rusty-dagger`)** | 25 | 62.5% | 28.0 / 63.3 cm | 10.9° | **3.94x** | **14.30%** | 0v / 56v | 0.00% | **CRASHES verbatim (`ValueError`: `tail_points` empty at `y < hips.y - 0.34`)**; equine height shares completely miss flat plantigrade wrists/heels |
| | **W3 (`asset-pipeline`)** | 30 | 93.3% | 5.0 / 8.5 cm | 29.6° | 1.94x | 4.29% | 143v / 130v | 0.00% | No `root`/ears/jaw; forces all 5 tail bones crammed into a 14 cm bear stub |
| **Tripo H3.1 Dog**<br>`digitigrade` · 4,002v / 8,000t<br>*(tucked rest tail)* | **W1 (`rusty-wandering`)** | 28 | **88.9%** | **0.0 / 0.0 cm** | 9.3° | **1.65x** | **1.09%** | 26v / 129v | 0.00% | No scapula (omits `-16°` scapular reach in `gallop_reach`, explaining lower raw stretch vs full `quad-v1` in §2) |
| | **W2 (`rusty-dagger`)** | 25 | 70.8% | 12.0 / 40.3 cm | **6.6°** | 3.44x | 7.96% | **0v / 0v** | 0.00% | Equine shares miss angled digitigrade hock/stifle (`40.3 cm` max drift, near-straight `6.6°` bend); hard `belly` mask tears flanks |
| | **W3 (`asset-pipeline`)** | 30 | 66.7% | 6.9 / 7.3 cm | 9.3° | 1.85x | 3.84% | 1v / **227v** | 0.00% | No `root`/ears/jaw; 3-pass Laplacian smoothing blurs tucked tail into hind thighs (`227v` bleed vs `129v` unsmoothed) |

![Head-to-Head Comparison of the 3 Prior Onboarding Workflows](./images/proof_prior_workflows.jpg)

**Direct Takeaways from the Shared-Animal Workflow Test:**
1. **`rusty-dagger`'s `mounts/horse.py` auto-slicer & distance weighting do not generalize past a standing horse.** It crashes verbatim on stub-tailed bears (`tail_points` empty), drifts `12–28 cm` mean (`40–63 cm` max) on non-equid limbs, and its hard `belly` distance cliff (`1e6`) rips red bands across the ribcage and thighs even on `trellis-horse` (`p95 2.69x`, `6.95%` torn). Only its **leg-column centroid seed idea** is worth salvaging (as an interactive starting guess, never a final rig).
2. **`asset-pipeline`'s `anymove` wolf-template workflow fails on blind cross-mesh transfer (`trellis-horse`: 29 cm drift, 9.25% torn) and forces one rigid bone count across species**, cramming 5 tail bones into a 14 cm bear stub while omitting `root`, jaw, ears, and hooves. Its 3-pass edge smoothing slightly smooths clean-mesh torso heat (`tripo-bear` `1.94x`, `tripo-dog` `1.85x`) at the cost of nearly doubling tucked-tail bleed (`129v → 227v`).
3. **`rusty-wandering`'s per-species `[side, fwd, up]` slice-fitted joints are clearly the strongest fitting baseline** (`0.0 cm` landmark drift when fitted to the mesh, `89–100%` containment on clean meshes), **but** two gaps must be fixed for Paracritter: (a) keep full `quad-v1` osteology (including `front_scapula` and plantigrade metapodials rather than dropping joints per family), and (b) run **watertight voxel-proxy bone-heat unconditionally** rather than only on total direct-heat failure, since TRELLIS.2's double-walled mesh passed direct heat with `0.25%` missed yet still poked black inner-shell cracks through the torso (`W1` on `trellis-horse`).

### 1.3 Consolidated Failure Catalogue ("What a Body Can Get Wrong")

Synthesizing `rusty-wandering`'s 55-species field log, `asset-pipeline`'s failure record, and our own benchmark findings on real TRELLIS.2 / Tripo meshes yields 10 recurring body failure modes that onboarding tooling **must** detect:

| # | Failure Mode | Source Observed | Symptom If Uncaught | Onboarding Action |
|---|---|---|---|---|
| 1 | **Hollow interior double-walled cavity shells** *(new empirical finding)* | TRELLIS.2 `horse-generated.glb` (`comp 1`: 1,689 verts / 32.5% of mesh nested ~2 cm inside outer skin + 12 micro-bubbles) | Naive island pinning collapses 40% of mesh to 1 bone; surface-only solvers weight inner & outer walls differently so inner dark faces poke through belly/neck on flexion | **Auto-fix (strip) + Warn:** Raycast/winding-order interior cavity detection strips strictly enclosed internal shells (`> 95%` rays hit outer shell); reject if outer shell is non-manifold/open after strip |
| 2 | **Doubled / fused legs or merged thighs** | Tripo multiview & TRELLIS.2 (`rusty-wandering`) | Left and right legs fuse near groin/chest or generate 5–6 legs; bone heat bridges left/right limbs | **Reject early** in rest-pose topology check (leg-band cross-section island count at mid-shin must equal expected limb count per family, e.g. 4 for `quad-v1`) |
| 3 | **Staggered / mid-stride / asymmetric rest stance** | AI single-view / dynamic prompts (`rusty-wandering`) | Mirrored `[side, fwd, up]` joints miss the forward/back foot; IK stride asymmetry & twisted hips | **Warn / Reject** if L/R silhouette IoU after X-mirror `< 0.85` or fore/hind foot Z-delta exceeds `10%` of body length (`> 15%` hard reject unless `allowAsymmetricRest: true`) |
| 4 | **Tucked tail touching thighs or belly** | Tripo `creature-208` dog (observed in our benchmark!) | Volumetric heat bleeds 4.1% (`164v`) between tail and hind thighs; tail drags thigh mesh when wagging | **Warn + Auto-guard / Reject:** Flag if tail-to-thigh clearance `< 15 mm`; enforce tail-vs-hind bone-group separation mask during bake (or reject if fused into one connected component) |
| 5 | **Tail generated as a 5th leg / centaur / wrong anatomy** | `asset-pipeline` (`docs/creature-splats.md`) | Ground-plane footprint has 5 clusters or wrong aspect ratio | **Reject** in pre-flight limb-cluster check (`y < 0.12 * H` must yield exactly expected foot clusters) |
| 6 | **Thin extruded appendages (ear-fans, crests, fins, dorsal frills)** | `rusty-wandering` `draft-hound` veined ear-fans | Closest-bone rips thin fans straight across (`13.2%` torn tris in Route A); coarse voxel remesh blurs thin sheets into blobs | **Fix via Voxel-Proxy + `ears`/`pins` override:** Solve heat on fine voxel shell (`voxelSize ≤ 0.6%` of bbox) and optionally pin `ears` fan vertices smoothly to `ear_01_{l,r}` / `head` |
| 7 | **Rigid carapaces / armor plates / saddles** | `rusty-wandering` turtles/beetles, `rusty-dagger` mount | Smooth heat bends rigid shell plates like rubber over spine | **Fix via `species.onboard.json` `shell` / `pins` region overrides** (borrowed directly from `rusty-wandering` `build_creature.py`) |
| 8 | **Closed / fused mouth when jaw animation is desired** | Tripo / TRELLIS.2 default output | Jaw bone stretches upper and lower lips together like taffy | **Warn / Explicit `restPose.jawState`:** Default `jaw` omitted (`jawState: "closed"`) unless mesh has parted mouth or explicit `mouth` cut-plane override in recipe |
| 9 | **Generator preset auto-rig "swimming"** | Tripo built-in auto-rigger (`asset-pipeline`) | Non-canonical bone hierarchy, sliding paws, broken root motion | **Reject external preset rigs:** Always strip vendor armatures on ingest and bind cleanly to `creature-v1` |
| 10 | **Huge un-decimated scans / overlapping auto-UVs / tiny scraps** | Raw Tripo (`~199k` tris) & TRELLIS.2 (`12+` loose bubbles) | Browser OOM, bleeding mipmaps, floating eye/claw scraps detached from skull/paw | **Auto-fix:** Weld (`≤ 0.3%` height), strip micro-scraps `< 0.1%` area inside body, centroid-pin genuine exterior small rigid scraps (`< 2%` verts like claws/eyes), decimate to target budget, repack clean `xatlas` UVs when input UVs overlap or fail texel floor |

---

## 2. Quantitative 3-Way Skinning Benchmark (4 Real Quadrupeds × 5 Poses)

To decide where skinning should run and which solver clears the quality bar, we ran a controlled head-to-head benchmark on **four real quadruped meshes** spanning all three `quad-v1` foot postures and real-world topology traps, all normalized to the canonical `creature-v1` coordinate frame (`+Y` up, `+Z` forward, `+X` left, `root` at `(0,0,0)` with `|z_mid| ≤ 5 mm`, explicit `*_tip` leaves):

1. **`trellis-horse`** — TRELLIS.2 textured PBR horse (`unguligrade`, 5,190 verts / 7,996 tris, **14 disconnected islands including a 1,689-vert interior double-walled cavity shell**).
2. **`tripo-bear`** — Tripo H3.1 multiview bear (`plantigrade`, decimated 199k → 4,002 verts / 8,000 tris, **broad deep ribcage & hanging belly** far below the dorsal spine).
3. **`tripo-dog`** — Tripo H3.1 multiview dog (`digitigrade`, decimated 198k → 4,002 verts / 8,000 tris, **tucked rest tail hanging close between hind thighs**).
4. **`rw-draft-hound`** — Tripo + `xatlas` textured PBR creature (`unguligrade`, 2,936 verts / 5,999 tris, **large thin veined ear-fans**).

### 2.1 Solvers Benchmarked & Route A Configuration Record

- **Route A (`routeA_tsClosest`):** In-repo `packages/motion/src/solvers/SkinningAlgorithm.ts` (bundled via esbuild from `main` @ `52da376`; run scripts `bench_skinning.mjs` and `bench_route_a_configs.mjs`, artifacts `results/benchmark-summary.json` and `results/route-a-configs.json`). Because `WeightCalculator.ts:114-123` looks up `getRigMetadata(skeletonType).position_tracking_bone_name` (`packages/motion/src/types.ts:48`), **we tested all three configurations** on the canonical `creature-v1` (`pelvis`) skeletons:
  - **`A0` (`SkeletonType.Fox` / `SkeletonType.Horse`, unmodified `pelvis` skeleton):** Throws `Error: Position tracking bone not found` at `WeightCalculator.ts:122` during `initialize_caches()` because both quadruped presets hardcode `position_tracking_bone_name: 'hips'`.
  - **`A1` (`SkeletonType.Fox` with tracking-name-only alias `pelvis → hips` — the exact configuration reported as Route A in Table 2.3 and `proof_skinning_routes.jpg`):** Runs `new SkinningAlgorithm(rootObj, SkeletonType.Fox)` with only the bone-name alias `pelvis → hips` so `WeightCalculator` initializes without triggering the Human-only pelvis exclusion (`WeightCalculator.ts:85-92`).
  - **`A2` (`SkeletonType.Human`, unmodified `pelvis` skeleton — the actual headless default of `autoSkinMeshes()` in `packages/motion/src/solvers/skin-mesh.ts:41`):** Initializes without aliasing because `Human` matches `pelvis`, **but** triggers the human-only pelvis/crotch exclusion (`distance_to_bottom < vertex_position.y`), which excludes `pelvis` from **100% of vertices (`pelvisVerts = 0`) on all 4 quadrupeds** and degrades stretch further:

| Route A Configuration (`SkinningAlgorithm.ts`) | `trellis-horse` (`p95` / `>2x` / `pelvis` verts) | `tripo-bear` | `tripo-dog` | `rw-draft-hound` |
|---|---|---|---|---|
| **`A0` (`Fox` / `Horse`, unmodified `pelvis`)** | **Throws** (`Position tracking bone not found`) | **Throws** | **Throws** | **Throws** |
| **`A1` (`Fox` + `pelvis→hips` alias; Table 2.3 baseline)** | `3.46x` / `13.99%` / `190v` | `3.80x` / `18.35%` / `271v` | `3.22x` / `15.04%` / `476v` | `2.86x` / `13.20%` / `474v` |
| **`A2` (`Human`, `skin-mesh.ts:41` headless default)** | `3.46x` / `13.91%` / **`0v`** | `3.80x` / `18.73%` / **`0v`** | `3.27x` / `16.00%` / **`0v`** | `3.52x` / `17.39%` / **`0v`** |

  This isolates both failure modes cleanly: `A0` proves the hardcoded `'hips'` bug (`types.ts:48`), `A2` exposes the silent `0`-pelvis-vertex bug in `autoSkinMeshes`'s `Human` default (`skin-mesh.ts:41`), and **`A1` proves that even with the tracking-name bug bypassed cleanly on the quadruped `Fox` preset, midpoint closest-bone segmentation itself produces `13.2%–18.4%` torn triangles and must be retired.**
- **Route B (`routeB_tsHarmonic`):** Pure-TypeScript adaptation of `threejs-procedural-animals`'s `weights.js` graph-harmonic solver driven purely by arbitrary mesh topology + bone-capsule distances (no SDF primitives): SOR Laplace relaxation (`ω = 1.65`) solving limb membership `m ∈ [0,1]` between limb bone cores (`1`) and torso/midline (`0`), `kd = m⁴` proximal-only shoulder/hip blend collar, midline X-guard (`±1.5 cm`), tail-vs-hind barrier, and smoothstep axial weighting along spine/neck/tail chains.
- **Route C Direct (`routeC_blenderDirect`):** Headless Blender 5.2.2 `ARMATURE_AUTO` bone-heat directly on the mesh + nearest-bone fallback for missed vertices.
- **Route C Voxel-Proxy (`routeC_blenderVoxel`):** Headless Blender 5.2.2 disposable watertight voxel remesh proxy (`VOXEL` remesh at `~0.6%` bbox + smooth) → `ARMATURE_AUTO` bone-heat on the clean single-manifold proxy → `DATA_TRANSFER` (`POLYINTERP_NEAREST`) back to the original UV'd mesh + centroid pinning strictly for small rigid scraps (`< 2%` verts).
- **Route C Post-Clamp (`routeC_voxelGuarded`):** Experimental post-hoc hard clamp zeroing cross-midline and tail-hind weights on `routeC_blenderVoxel` (tested to see if hard clamping improves or harms stretch).

### 2.2 Stress Evaluation Protocol

Each skinned mesh was evaluated with identical Linear Blend Skinning (LBS, top-4 normalized influences) across **five high-flexion `creature-v1` poses**: `rest`, `walk_stride`, `gallop_reach`, `high_flex_crouch`, and `tail_and_ear_sweep`. Metrics report worst-case triangle edge-length stretch ratio `max(L_posed / L_rest, L_rest / L_posed)` (`p95`, `p99`, `max`), percentage of triangles torn past `2.0x` (`>2x %`), cross-midline and cross-leg bleed vertex counts (limb vertex at `|x| > 2 cm` receiving `> 5%` weight from opposite-side limb), tail-hind bleed vertices, missed/unweighted vertex percentage, and wall-clock solver time.

### 2.3 Benchmark Results Table

| Animal (Foot Style & Trap) | Solver Route | `p95` Stretch | `p99` Stretch | `max` Stretch | Torn `>2x` (%) | Cross-Leg Bleed | Tail-Hind Bleed | Missed (%) | Runtime |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **TRELLIS.2 Horse**<br>`unguligrade` · 5,190v / 7,996t<br>*(14 islands, double shell)* | Route A (`A1`: `Fox` + `pelvis→hips`) | 3.46x | 9.39x | 72.85x | 13.99% | 19v | 113v | 0.00% | 32 ms |
| | **Route B (TS Graph-Harmonic)** | **2.00x** | 3.84x | 31.92x | **4.96%** | **0v** | **0v** | 0.00% | **158 ms** |
| | Route C Direct Bone-Heat | 2.23x | 3.88x | 10.41x | 7.32% | 268v | 198v | 0.25% | 100 ms |
| | **Route C Voxel-Proxy Heat** | **1.93x** | **2.71x** | **9.55x** | **3.91%** | 150v | 20v | **0.00%** | **1,355 ms** |
| | Route C Voxel + Hard Clamp | 2.12x | 5.11x | 18.54x | 5.74% | 0v | 0v | 0.00% | 1,356 ms |
| **Tripo H3.1 Bear**<br>`plantigrade` · 4,002v / 8,000t<br>*(broad deep ribcage)* | Route A (`A1`: `Fox` + `pelvis→hips`) | 3.80x | 7.00x | 18.93x | 18.35% | 11v | 127v | 0.00% | 16 ms |
| | **Route B (TS Graph-Harmonic)** | 2.40x | 4.02x | 11.10x | 8.14% | **0v** | **0v** | 0.00% | **53 ms** |
| | Route C Direct Bone-Heat | 2.01x | 3.09x | 8.14x | 5.11% | 159v | 84v | 0.00% | 90 ms |
| | **Route C Voxel-Proxy Heat** | **2.01x** | **3.00x** | **8.03x** | **5.11%** | 167v | 87v | **0.00%** | **2,102 ms** |
| | Route C Voxel + Hard Clamp | 2.12x | 4.37x | 11.97x | 5.99% | 0v | 1v | 0.00% | 2,102 ms |
| **Tripo H3.1 Dog**<br>`digitigrade` · 4,002v / 8,000t<br>*(tucked rest tail)* | Route A (`A1`: `Fox` + `pelvis→hips`) | 3.22x | 6.39x | 14.34x | 15.04% | 0v | 86v | 0.00% | 10 ms |
| | **Route B (TS Graph-Harmonic)** | 2.16x | 3.54x | 13.44x | 6.28% | **0v** | **0v** | 0.00% | **57 ms** |
| | Route C Direct Bone-Heat | 1.96x | 2.87x | **8.40x** | 4.63% | 13v | 129v | 0.00% | 84 ms |
| | **Route C Voxel-Proxy Heat** | **1.93x** | **2.90x** | 9.86x | **4.38%** | 11v | 164v | **0.00%** | **1,204 ms** |
| | Route C Voxel + Hard Clamp | 2.05x | 3.89x | 10.06x | 5.33% | 0v | 0v | 0.00% | 1,204 ms |
| **RW Draft-Hound**<br>`unguligrade` · 2,936v / 5,999t<br>*(thin veined ear-fans)* | Route A (`A1`: `Fox` + `pelvis→hips`) | 2.86x | 5.13x | 11.74x | 13.20% | 9v | 97v | 0.00% | 8 ms |
| | **Route B (TS Graph-Harmonic)** | **1.67x** | 2.37x | **5.16x** | **2.07%** | **0v** | **0v** | 0.00% | **30 ms** |
| | Route C Direct Bone-Heat | 1.59x | 2.31x | 7.33x | 1.95% | 30v | 55v | 0.00% | 56 ms |
| | **Route C Voxel-Proxy Heat** | **1.58x** | **2.18x** | 7.88x | **1.17%** | 33v | 55v | **0.00%** | **771 ms** |
| | Route C Voxel + Hard Clamp | 1.64x | 2.46x | 7.88x | 1.80% | 0v | 0v | 0.00% | 771 ms |

![3-Way Skinning Benchmark on 4 Real Quadrupeds](./images/proof_skinning_routes.jpg)

### 2.4 Critical Engineering Findings from the Benchmark

1. **Route A (`packages/motion` closest-bone) is unusable for quadrupeds regardless of preset.** On canonical `creature-v1` skeletons, `SkeletonType.Fox` and `Horse` throw immediately (`WeightCalculator.ts:122`), the `autoSkinMeshes` default `SkeletonType.Human` (`skin-mesh.ts:41`) silently zeroes every `pelvis` vertex (`0v`), and even with a clean tracking-name-only alias (`A1`: `Fox` + `pelvis→hips`), midpoint closest-bone produces `13.2%–18.4%` severely torn triangles (`p95 2.86–3.80x`), rips thin veined ears apart (`rw-draft-hound`), and collapses ribcages.
2. **Route B (Pure-TS Graph-Harmonic) is a massive win for zero-server interactive preview.** Porting `threejs-procedural-animals`'s harmonic boundary idea onto arbitrary meshes cuts torn triangles by **3x–6x** over Route A (`4.96%` horse, `2.07%` draft-hound), keeps the entire veined ear-fan pristine teal (`1.0x`), achieves **0 cross-leg bleed and 0 tail-hind bleed across all 4 animals**, and runs in **30–158 ms** in pure JS. Its only weakness relative to 3D volumetric heat is on broad ventral bellies far below the dorsal spine (`tripo-bear` `p95 2.40x` vs `2.01x`) and on unstripped interior cavity shells (`trellis-horse` cracks poking through).
3. **Route C Voxel-Proxy Bone-Heat wins offline production quality on all 4 animals.** It achieves the lowest `p95` (`1.58–2.01x`), lowest `p99` (`2.18–3.00x`), lowest `>2x` tear rate (`1.17–5.11%`), and **`0.00%` missed vertices** even on TRELLIS.2's messy 14-island double-walled mesh (where direct Blender heat missed 13 vertices and tore `7.32%`). Wall-clock time is `0.8–2.1 s` per species — trivial for an offline CLI bake, too heavy for live browser joint dragging.
4. **Why post-hoc hard clamping (`routeC_voxelGuarded`) hurt stretch:** Zeroing cross-midline/tail bleed weights *after* heat solve created sharp step seams at `x = ±2 cm`, degrading `p99` from `2.71x → 5.11x` on horse and `3.00x → 4.37x` on bear. The proper fix for bleed in Route C is **pre-solve** (separating a tucked tail cleanly or adding a thin midline/tail harmonic barrier weight blend, plus stripping hidden interior shells) — never a sharp post-clamp.
5. **Why naive island centroid-pinning broke `trellis-horse`:** On our first pass, pinning every non-largest connected component to one centroid bone pinned 2,128 vertices (including the 1,689-vertex hollow interior shell!) onto one ribcage bone, causing catastrophic belly tears. Restricting centroid pinning strictly to small rigid exterior scraps (`< 2%` of total vertices — claws, eyeballs, teeth) and stripping enclosed interior cavity shells eliminates the bug completely.

### 2.5 Recommended Two-Tier Skinning Architecture & Thresholds

| Stage | Solver & Runtime Location | Target Latency | Role |
|---|---|---|---|
| **Interactive joint placement & posing preview** | **Route B (Pure-TS Graph-Harmonic)** inside `@asset-studio/motion` (browser, zero server — obeys `AGENTS.md` rule 2) | `< 200 ms` on 8k-tri mesh | Live feedback while artist drags joints, checks `walk_stride` / `gallop_reach`, and verifies ear/tail clearance |
| **Production `SpeciesPack` bake** | **Route C (Watertight Voxel-Proxy Bone-Heat + `POLYINTERP_NEAREST` + small-scrap pinning + optional recipe `pins`/`shell`/`mouth`/`ears` overrides)** inside quarantined `workers/py/paracritter_bake/` invoked by `studio paracritter onboard/rebuild` | `1–3 s` offline | Final UV-preserving skin weights stored in `.aspack` and verified by automated quality gate |

**Skinning Pass / Fail Thresholds (evaluated across the 5 canonical high-flexion poses on the final baked mesh):**

| Metric | Pass (Green) | Warn (Manual Review) | Fail (Hard Reject) |
|---|---|---|---|
| Unweighted / missed vertices (`sum(w) < 0.01`) | `0.00%` | — | `> 0.00%` (after proxy transfer + fallback) |
| Worst-pose `p95` edge stretch | `≤ 2.05x` | `2.05x – 2.25x` | `> 2.25x` |
| Worst-pose `p99` edge stretch | `≤ 3.20x` | `3.20x – 4.00x` | `> 4.00x` |
| Severely torn triangles (`> 2.0x` stretch) | `≤ 5.50%` | `5.50% – 7.50%` | `> 7.50%` |
| Cross-leg bleed (`|x| > 2 cm` on leg, `> 10%` opposite-leg weight) | `≤ 1.0%` verts | `1.0% – 3.0%` verts | `> 3.0%` verts |
| Tail-to-hind bleed (with untucked tail) | `≤ 1.5%` verts | `1.5% – 3.5%` verts | `> 3.5%` verts |

---

## 3. Landmarks & Joint Fitting

### 3.1 Who Places Joints, and How Is Fit Checked?

Neither pure blind auto-detection (`rusty-dagger`'s fixed height ratios break on non-equids, bent knees, or plantigrade paws) nor CLI-only coordinate editing (`rusty-wandering`'s text-file + overlay render loop takes many slow rounds per species) is ideal on its own.

**Recommended 3-Step Joint-Fitting Workflow:**

1. **Automated Seed (`studio paracritter seed-joints`):** Computes an initial `creature-v1` skeleton guess from the prepared mesh using family template proportions scaled to mesh bounding box + orthographic silhouette cross-section centroids (borrowing `rusty-wandering` `fit.py` slice centroids for trunk/neck/tail and `rusty-dagger` leg-column centroids for standing legs). Produces a valid starting point in `< 1 s`, never trusted blindly.
2. **Interactive Browser Rig Editor (with Live Route B Preview):** Artist opens the prepared mesh + seeded skeleton in the Paracritter editor (zero server required for preview), drags left-side joints (auto-mirrored across `X = 0` by default, with per-joint symmetry unlock for asymmetric creatures like a curved dragon tail), and immediately scrubs `walk_stride`, `gallop_reach`, `high_flex_crouch`, and `tail_and_ear_sweep` powered by **Route B** in `< 150 ms` plus a live stretch heatmap overlay.
3. **Deterministic Diagnostic Verification:** `studio paracritter onboard` renders side + front + dorsal orthographic joint overlays (a la `rusty-wandering` `fit.py`) and computes mesh-containment + IK pre-bend pole checks (a la `asset-pipeline` `bind_check.py`) to confirm every joint lies inside the anatomical volume (except explicit external anchors) and every `runtimeIk` bend joint has `≥ 5°` anatomical pre-bend along `poleDirection` (preventing collinear IK singularities).

### 3.2 Is `rusty-wandering`'s `[side, forward, up]` Format Right?

**Yes — with one small ergonomic refinement.** Storing adult-scale joint coordinates in metres as `[side, forward, up]` (which equals glTF `[+X, +Z, +Y]` — intuitive to read and edit by hand, left side `side ≥ 0` mirrored automatically to `-side` for `_r`) proved itself across ~55 species in `rusty-wandering`.

In Paracritter, persist this recipe in a checked-in **`species.onboard.json`** alongside the species directory (separate from the runtime `rig-manifest.json`):

```jsonc
{
  "schema": "paracritter-onboard-recipe/1",
  "speciesId": "timber_wolf",
  "family": "quad-v1",
  "footStyle": "digitigrade",
  "heightMetres": 0.85,
  "facingFixDeg": 0,
  "interiorShellPolicy": "strip",
  "targetTris": 8000,
  "texelDensityPxPerM": 128,
  "chains": { "spine": 3, "neck": 2, "tail": 4, "ear": 1 },
  "joints": {
    // [side (+X left), forward (+Z), up (+Y)] in metres; paired joints omit _l/_r and mirror automatically
    "pelvis":          [0.000, -0.340, 0.560],
    "spine_01":        [0.000, -0.180, 0.590],
    "spine_02":        [0.000, -0.020, 0.610],
    "chest":           [0.000,  0.160, 0.590],
    "front_scapula":   [0.095,  0.220, 0.650],
    "front_upperarm":  [0.105,  0.270, 0.500],
    "front_forearm":   [0.095,  0.195, 0.340],
    "front_metacarpus":[0.090,  0.225, 0.140],
    "front_paw":       [0.090,  0.245, 0.035],
    "front_toe_tip":   [0.090,  0.295, 0.008]
  },
  "asymmetricOverrides": {}, // optional explicit _l/_r overrides when rest mesh isn't symmetric
  "weightOverrides": {
    // Optional species-specific rigid/cut regions adapted from rusty-wandering build_creature.py
    "pins": [],   // e.g. [{ "bone": "ear_01_l", "box": [[x0,z0,y0], [x1,z1,y1]] }]
    "shell": null,
    "mouthCutPlane": null
  }
}
```

> **Why `[side, forward, up]` works cleanly with `creature-v1`:** Every joint uses canonical `creature-v1` bone names (omitting `_l`/`_r` for symmetric pairs), units are metres at `size = 1.0`, and the onboarder automatically translates longitudinal `Z` by `-z_mid` (per `family.contactLayout`) so the compiled `SpeciesPack` satisfies `creature-v1`'s `|z_mid| ≤ 5 mm` invariant without manual arithmetic.

---

## 4. Input Mesh Requirements & Fix / Warn / Reject Policy

| Requirement | Target Standard | Tool Action on Violation |
|---|---|---|
| **Coordinate Axes & Facing** | Right-handed glTF Y-up (`+Y` up, `+Z` fwd, `+X` left), metres | **Fix** via explicit `facingFixDeg` / `upAxis` / `heightMetres` in `species.onboard.json` (auto-normalize ground plane to `y = 0` and center `z_mid` per `contactLayout`); **Warn** if scale factor deviates `> 10x` from `1.0` |
| **Rest Pose** | Neutral symmetric standing pose (`y = 0`), feet separated, modest limb pre-bend (`≥ 5°`), tail clear of thighs (`≥ 15 mm`) | **Warn** if L/R mirror IoU `0.85–0.92` or tail clearance `< 15 mm`; **Reject** if mirror IoU `< 0.85` (unless `allowAsymmetricRest: true`), feet fused, wrong foot-cluster count, or mid-stride stagger `> 15%` body length |
| **External Generator Armatures** | Raw static mesh (or stripped before binding) | **Fix (strip)** vendor preset rigs (Tripo/Mixamo/TRELLIS) automatically on ingest; **Warn** if source GLB contained animations (pose is forced to `REST`) |
| **Topology & Interior Shells** | Watertight or clean manifold outer shell; zero enclosed interior double-walls; welded seams | **Fix:** Weld vertices (`≤ 0.3%` height), strip strictly enclosed interior cavity shells (`interiorShellPolicy: "strip"`), remove zero-area degenerate tris and interior micro-bubbles (`< 0.1%` area). **Warn** if non-manifold boundary edges `> 2%`; **Reject** if outer body splits into `≥ 2` large disconnected chunks (`> 10%` verts each) or welded shell fails voxelization |
| **Triangle Budget** | Hero game species: **6,000–10,000 tris** (`4k` min, `16k` max); raw input up to `250k` tris accepted | **Fix:** Auto-decimate inputs `> targetTris` (preserving UV seams or re-baking textures from high-poly source). **Warn** if `< 3,000` tris (silhouette faceting) or `> 16,000` tris; **Reject** if `< 500` tris or `> 500,000` tris |
| **UVs & Texel Density** | Single UV0 atlas in `[0,1]²`, zero overlapping islands, `≥ 4 px` gutter at `1024²`, **`128 px/m`** master / **`64–128 px/m`** game pack | **Fix:** If input UVs are missing, overlapping (`> 1%` overlap area), or outside `[0,1]`, auto-unwrap via `xatlas` (matching `rusty-wandering` `prepare_mesh.py`) and bake albedo/normal/roughness from the high-poly source mesh. **Warn** if effective texel density `< 64 px/m` or UV coverage `< 45%`; **Reject** if bake fails or produces `> 5%` NaN/black unprojected texels |
| **Material / Draw-Call Budget** | `1` PBR material (metallic-roughness, baseColor + normal + orm/roughness, `≤ 2048²` master / `1024²` pack), `1` skinned mesh primitive | **Fix (merge)** multi-material generator exports into a single baked atlas when `mergeMaterials: true` (default). **Warn** if `> 1` material retained (e.g., separate translucent wings/eyes); **Reject** if `> 4` draw calls on a standard PBR species |
| **Provenance & License** | Known source, generator/author, license (`CC0`, `MIT`, `proprietary-generated`, etc.) | **Reject** registration if `provenance.json` is missing or `license` is `GPL` / `unknown` |

---

## 5. `SpeciesPack` Layout, Provenance, Rebuild CLI & Staleness Detection

### 5.1 Why Parahuman Packs Went Stale ("Dead Sliders")

Auditing `packages/parahuman/scripts/pack-mpfb-data.mjs` and `packages/parahuman/src/kernel/pack-reader.ts` reveals the exact failure mode:
- `.aspack` binaries are gitignored and rebuilt locally, but Parahuman's v1 meta header records only geometry counts (`skinVerts`, `baseVerts`, asset table) — **no `contractVersion`, no `builderVersion`, and no `inputSha256` digest** of the source assets or morph recipes.
- When morph targets or scripts evolve on `main`, a developer's stale local `.aspack` still parses cleanly and silently binds outdated or missing channels — presenting in the UI as **dead sliders**.

### 5.2 Paracritter Directory Layout (Checked In vs. Gitignored / PackStore)

```text
packages/paracritter-data/
  rig-contract.json                  # [git] creature-v1 canonical contract
  families.json                      # [git] versioned family profiles
  species-registry.json              # [git] approved species index + G6-signed approvedInputSha256 & proof batch per species
  species/
    <species-id>/
      species.onboard.json           # [git] joint coordinates, chains, weightOverrides, prep params
      provenance.json                # [git] source URI/sha256, generator/author, prompt/seed, license
      rig-manifest.json              # [git] generated creature-v1 manifest (committed for fast diffing & CI!)
      proofs/                        # [gitignored] latest local diagnostic overlays & heatmaps

.asset-studio/packstore/paracritter/ # [gitignored, content-addressed via Go PackStore]
  sources/<sha256>.glb               # raw immutable Tripo / TRELLIS / sculpted / CC0 input mesh
  packs/<species-id>-<hash12>.aspack # compiled binary SpeciesPack (mesh + weights + baked atlas + rig)
```

- **Small, human-diffable truth lives in Git:** `species.onboard.json`, `provenance.json`, `rig-manifest.json`, and `species-registry.json` (which records the **G6-approved** `{ approvedInputSha256, approvedProofBatch, approvedBy, approvedAt }` per registered species — updated **only** by `studio paracritter approve` after G6 sign-off, never silently overwritten by `onboard`/`rebuild`, and never treated as the sole freshness check because an un-rebuilt local edit leaves both the old `.aspack` and `species-registry.json` matching!).
- **Heavy binary artifacts live in PackStore (gitignored):** Raw high-poly meshes and compiled `.aspack` bundles never bloat Git history, and are synced or deterministically rebuilt from checked-in recipes + immutable content-addressed sources.

### 5.3 Provenance Manifest (`provenance.json`)

Every onboarded species requires a checked-in `provenance.json` validated at build & registration time:

```jsonc
{
  "schema": "paracritter-provenance/1",
  "speciesId": "timber_wolf",
  "sourceType": "ai_generated", // "ai_generated" | "sculpted" | "cc0_library" | "tpa_procedural"
  "generator": { "tool": "tripo-h3.1", "model": "multiview-2026", "seed": 421904, "referenceSheet": "imggen:wolf-ortho-v2" },
  "author": "patch",
  "license": "proprietary-generated", // allowed allowlist; GPL/unknown rejected
  "sourceAsset": { "filename": "wolf_raw.glb", "sha256": "e3b0c442...", "bytes": 18422110 },
  "createdAt": "2026-12-18T00:00:00Z"
}
```

### 5.4 Cryptographic Staleness Detection & Rebuild CLI

Every compiled `SpeciesPack` (`.aspack` v2 header) embeds a mandatory integrity block:

```jsonc
{
  "packSchemaVersion": 2,
  "contractVersion": "creature-v1",
  "family": "quad-v1",
  "speciesId": "timber_wolf",
  "builderVersion": "paracritter-bake/1.0.0",
  "inputSha256": "sha256(canonicalJson(rig-contract.json, families.json, species.onboard.json, provenance.json.sourceAsset.sha256, builderVersion))",
  "builtAt": "2026-12-18T00:00:00Z"
}
```

#### Separating Freshness from G6 Visual Approval (Three-Digest Model Across Every Workflow)

Freshness ("was this `.aspack` built from the current inputs?") and visual approval ("did **this exact rebuilt body** clear Gate G6?") answer two different questions — and conflating either with a single stored registry hash breaks one of them:
- Comparing `pack.meta.inputSha256` only against `species-registry.json` fails to catch an **un-rebuilt local edit** (both stored hashes still match the old build).
- Conversely, having `rebuild` automatically overwrite `species-registry.json` would allow replacing an already-approved species' mesh (e.g. swapping `timber_wolf`'s source GLB under the same ID and running `rebuild`) to ship through `export-embed` **without** the new body clearing Gate G6!

Paracritter solves both cleanly with **one shared canonical digest function** (`computeSpeciesInputSha256`, implemented identically in Go and pure-TS WebCrypto SHA-256 over canonical sorted-key JSON of `rig-contract.json`, `families.json`, `species/<id>/species.onboard.json`, `provenance.json.sourceAsset.sha256`, and `BUILDER_VERSION`) and **three distinct digests**:
1. **`liveInputSha256`** — derived live from current inputs (on disk or in browser memory).
2. **`pack.meta.inputSha256`** — immutable digest baked into the candidate/built `.aspack` v2 header (`onboard` and `rebuild` write local candidate packs and proof sheets **only**; they never mutate `species-registry.json`).
3. **`registry[id].approvedInputSha256`** — checked-in digest in `species-registry.json` paired with `{ approvedProofBatch, approvedBy, approvedAt }`, updated **only** by `studio paracritter approve <id> --proof-batch <batch>` after the candidate matching `liveInputSha256` passes Gates G1–G6.

| Workflow / Runtime Environment | Where `liveInputSha256` Is Derived | Freshness (`pack === live`) & Approval (`approved === live`) Behaviour |
|---|---|---|
| **Offline CLI (`verify` / `rebuild --stale`)** | Computed live from current workspace files on disk (`rig-contract.json`, `families.json`, `species/<id>/species.onboard.json`, `provenance.json`, `BUILDER_VERSION`, plus optional `--verify-source` hash of raw PackStore mesh). | `verify --candidate` asserts **`pack === live`** plus Gates G1–G4 (local freshness). `verify` (default / CI release gate) asserts **`live === pack === registry[id].approvedInputSha256`** plus G1–G6 so neither un-rebuilt edits nor unapproved rebuilt candidates pass release CI. |
| **Local Studio server (`studio serve`)** | Computed on demand (invalidated by `fsnotify` watcher) from live workspace files on disk; exposed via `/api/paracritter/digests`. | If `pack !== live`: refuses to silently mount stale data (`stale: true` + rebuild command). If `pack === live` but `live !== approvedInputSha256`: **permits local candidate preview** flagged with `approvalStatus: "unapproved_candidate"` and its G6 proof batch link. |
| **Zero-server Vite dev / browser editor (no `studio` server)** | Build-time / HMR Vite virtual module (`virtual:paracritter-live-digests`) hashes current workspace `rig-contract.json`, `families.json`, `species/*/species.onboard.json`, `provenance.json`, and `BUILDER_VERSION` on startup and on every file save. | `SpeciesPackReader` always checks **`pack.meta.inputSha256 === liveInputSha256`** first (saving a joint edit to `species.onboard.json` immediately trips the fail-loud stale-pack banner with zero `studio` server). Once rebuilt (`pack === live`), local candidate preview loads with an **`UNAPPROVED CANDIDATE — awaiting G6 sign-off`** badge until `approve` updates `species-registry.json`. |
| **Zero-server in-browser joint editing** | Pure-TS `computeSpeciesInputSha256(inMemoryRecipe, ...)` runs via `crypto.subtle.digest('SHA-256', ...)` on every joint drag / recipe mutation. | Immediately flags the loaded `.aspack` as **`STALE (previewing Route B live weights — save recipe & run studio paracritter rebuild <id>)`** whenever `editedInputSha256 !== pack.meta.inputSha256`. |
| **Zero-server static embed / production bundle (`studio export-embed` / `packages/embed`)** | The embed packager computes `liveInputSha256` from current workspace inputs at bundle time and bakes `bundledApprovedInputSha256` into the static JS bundle. | **Build-time hard gate:** `export-embed` requires **`liveInputSha256 === pack.meta.inputSha256 === registry[id].approvedInputSha256`** (refusing both stale packs AND rebuilt candidates that have not yet cleared G6 approval). **Runtime guard:** `SpeciesPackReader` verifies `pack.meta.inputSha256 === bundledApprovedInputSha256` so externally swapped `.aspack` files on a CDN/static host still fail loudly. |

When a staleness check trips (`pack !== live`), `SpeciesPackReader` refuses to silently bind outdated channels and displays:
> `Stale SpeciesPack for "timber_wolf" (pack inputSha256=a1b2c3d4, live inputs=f9e8d7c6 — recipe or contract changed). Run: ./bin/studio paracritter rebuild timber_wolf`

When a fresh rebuilt candidate has not yet cleared G6 (`pack === live !== approvedInputSha256`), local preview remains usable for inspection while release/embed publishing fails loudly:
> `Unapproved candidate for "timber_wolf" (candidate inputSha256=f9e8d7c6, approved=a1b2c3d4). Review its 6-panel proof sheet in Art Proof Viewer and run: ./bin/studio paracritter approve timber_wolf --proof-batch <batch-id>`

**Unified `studio` CLI surface (`--json` on every subcommand per `AGENTS.md` rule 1):**
- `studio paracritter ingest <mesh.glb> --species <id> --family quad-v1 --source-type ... --license ...` — hashes source into PackStore, runs pre-flight hygiene (weld, interior cavity strip, orientation check, UV/texel report), writes `provenance.json`.
- `studio paracritter seed-joints <species-id>` — writes initial `species.onboard.json` via orthographic slice heuristics.
- `studio paracritter onboard <species-id>` — runs quarantined Blender worker (`workers/py/paracritter_bake/`) for decimation/`xatlas` bake (if needed) + Route C Voxel-Proxy skinning + `rig-manifest.json` generation + 5-pose stress evaluation + candidate `.aspack` compilation + publishes the 6-panel G6 contact sheet tagged with `candidateInputSha256`. Does **not** write `species-registry.json`.
- `studio paracritter rebuild [<species-id> | --stale | --all]` — computes `liveInputSha256` from current inputs, deterministically rebuilds candidate `.aspack` bundles and refreshed 6-panel G6 contact sheets wherever `pack !== live`, ready for local preview. Does **not** overwrite `registry[id].approvedInputSha256` (preserving G6 sign-off discipline when a body or joints change).
- `studio paracritter approve <species-id> --proof-batch <batch-id>` — verifies Gates G1–G5 (`live === pack`) **and** verifies that `<batch-id>` in Art Proof Viewer was generated for `candidateInputSha256 === liveInputSha256` with a `Good` human review verdict (G6); only then publishes/updates `{ approvedInputSha256, approvedProofBatch, approvedBy, approvedAt }` in `species-registry.json`.
- `studio paracritter verify [<species-id> | --all] [--candidate] [--verify-source]` — computes `liveInputSha256` from current inputs and validates G1–G4 + `pack === live` (`--candidate`), or full release readiness including `live === pack === registry[id].approvedInputSha256` and G6 proof linkage (default / CI, exits non-zero on failure).

---

## 6. Species Registration Quality Gate

A body **cannot** be registered in `species-registry.json` (and therefore will not appear in the editor species list or downstream game exports) until it clears all **six** automated + reviewable gates:

| Gate | Check | Automated / Human | Hard Stop Criteria |
|---|---|---|---|
| **G1. Contract Conformance** | `creature-v1` schema validation (`creature-manifest.schema.json`), bone hierarchy, `*_tip` leaves, `|z_mid| ≤ 5 mm`, `runtimeIk` bend-joint pre-bend `≥ 5°` | Automated (`studio paracritter verify`) | Any schema error, missing required bone, collinear IK leg (`< 5°`), or origin drift `> 5 mm` |
| **G2. Mesh & UV Hygiene** | Interior cavity count, disconnected component check, tri count (`4k–16k`), UV overlap `< 1%`, texel density `≥ 64 px/m`, draw calls `≤ 4` (`1` target) | Automated | Enclosed interior shell present, `> 1%` UV overlap, missing/broken textures, or `> 4` draw calls |
| **G3. Skinning Stress Metrics** | 5-pose `creature-v1` LBS stress test (`rest`, `walk_stride`, `gallop_reach`, `high_flex_crouch`, `tail_and_ear_sweep`) | Automated | `missedVerts > 0%`, `stretchP95 > 2.25x`, `stretchP99 > 4.00x`, `torn20Pct > 7.5%`, `crossLegBleed > 3.0%`, or `tailHindBleed > 3.5%` |
| **G4. Provenance & Licensing** | `provenance.json` complete, source SHA-256 present in PackStore, license on allowlist | Automated | Missing provenance, unverified source hash, or disallowed license (`GPL`, `unknown`) |
| **G5. Freshness Integrity** | Candidate freshness `pack.meta.inputSha256 === liveInputSha256` (derived from current workspace contract + recipe + provenance + builder version; enforced by `verify`, `studio serve`, zero-server Vite HMR, and `export-embed`) | Automated | Any mismatch between live inputs and compiled `.aspack` (`STALE`) |
| **G6. Visual Proof Sign-Off** | Auto-generated 6-panel contact sheet (ortho joint overlay front/side/top + textured rest 3/4 + `gallop_reach` stretch heatmap + `high_flex_crouch` textured pose) tagged with `candidateInputSha256` and published to Art Proof Viewer; promoted to `species-registry.json` (`approvedInputSha256 === liveInputSha256`) only via `studio paracritter approve` | Human review (`Good` rating in Studio Hub) + `approve` digest match | Any visual defect, missing sign-off, or rebuilt body whose `liveInputSha256 !== registry[id].approvedInputSha256` blocks registration & `export-embed` |

---

## 7. Siloed Side Experiment: `threejs-procedural-animals` SDF & Procedural-Coat Alternative

> **Strict Silo Invariant (per Patch, 2026-12-17):** Everything in this section is strictly optional and isolated from Paracritter's primary UV-textured PBR mesh onboarding pipeline. It is **never** a replacement for straightforward PBR glTF exports, and projects that do not opt into procedural-coat rendering pay **zero** runtime, format, or dependency cost.

We evaluated `majidmanzarpour/threejs-procedural-animals` (MIT, commit `c95ae49`) on **two distinct questions**:
1. **Part A:** How do its parametric SDF bodies hold up when baked down into standard 1-draw-call UV-textured PBR LBS GLBs (no fur shells, no custom shaders) compared side-by-side against real Tripo and TRELLIS.2 PBR meshes?
2. **Part B:** What exact asset data contract and rendering pipeline would `rusty-engine` need if a project explicitly **opts in** to its richer procedural-coat / shell-fur rendering style as an alternative?

### 7.1 Part A — Standard-PBR UV+Albedo Bake Evaluation (`wolf` & `horse`)

`threejs-procedural-animals` natively builds two overlapping cross-faded shells (body + head skirt with `aFade` sink) totaling 75k–127k vertices with vertex colors (`aTint`, `aPat`, `aCoat`) and no UVs. To test it fairly as a standard PBR asset:
- We evaluated `wolf` and `horse` at `high` tier (75.6k verts, dropping interior overlap faces `aFade < 0.05` and adding solid eyeball spheres so sockets are closed).
- Sealed the head/body cross-fade slit via fine voxel remesh, decimated cleanly to **8,000 tris** (`4,002 verts`, 1 closed manifold island), unwrapped clean non-overlapping UVs (`smart_project`), baked **1024×1024 sRGB albedo + roughness** maps via Cycles Selected-to-Active, transferred the SDF harmonic skin weights (`POLYINTERP_NEAREST`), and exported standard 1-draw-call LBS `.glb` files.

#### Standard-PBR Bake Metrics

| Species | Verts / Tris | Bones | Islands | Draw Calls | Texture Maps | GLB Size | Bake Time |
|---|---:|---:|---:|---:|---|---:|---:|
| **TPA Horse (8k PBR bake)** | 4,002v / 8,000t | 43 | 1 closed | 1 | 1024² Albedo + Roughness | 1,210 KB | 1.8 s |
| **TPA Wolf (8k PBR bake)** | 4,002v / 8,000t | 37 | 1 closed | 1 | 1024² Albedo + Roughness | 1,299 KB | 2.0 s |

![TPA Standard-PBR UV Bake vs Real TRELLIS.2 / Tripo / RW Draft-Hound Meshes](./images/proof_tpa_pbr_comparison.jpg)

#### Honest Visual Verdict (Part A)

- **What works well:** The bake is fast (`~2 s`), completely watertight (1 island, 1 draw call, ~1.25 MB), cleanly skinned, and preserves unmistakable species silhouettes and coat markings (bay coat + dark mane/tail + white socks on horse; grey dorsal saddle + cream cheeks/belly + golden iris + dark tail tip on wolf).
- **Where it falls short of generated/sculpted PBR:** Without its custom fur-shell & silhouette-fin shaders, the SDF geometry reads noticeably **smooth and clay-like**. Compare Row 1 (`TPA Horse` vs `TRELLIS.2 Horse`): TRELLIS.2 carries sculpted flowing mane locks, individual tail strands, crisp anatomical fetlocks/hooves, and muscular surface tension; TPA's mane is a smooth dorsal ridge. Compare Row 2 (`TPA Wolf` vs `Tripo Dog` and `RW Draft-Hound`): Tripo + `xatlas` delivers far richer facial planes, jowls, sculpted hair tufts, ribcage relief, and fine claws per triangle. Additionally, baking across TPA's head/neck cross-fade skirt can leave a minor dark shadow pinch beneath the throat (visible under the wolf's chin) if the bake cage ray hits the inner skirt.
- **Conclusion for Part A:** **Do NOT replace generated/sculpted PBR meshes with baked TPA SDFs for hero species.** Baked TPA PBR GLBs are genuinely useful only as an optional, strictly siloed **stylized / rapid-crowd / distant-LOD generator** for projects whose art direction embraces smooth stylized creatures.

---

### 7.2 Part B — Optional Procedural-Coat / Shell-Fur Rendering Path Spec for `rusty-engine`

When rendered with its full custom shader stack (`coatMaterial.js`, `dqs.js`, `eyes.js`, `animalObject.js`), `threejs-procedural-animals` achieves a distinct furry/feathered/scaled aesthetic that standard textured meshes cannot match without heavy grooming cards. Below is the self-contained contract for adding this as an **opt-in alternative rendering path** in `rusty-engine` (or WebGPU/wgpu viewers) while keeping standard PBR pipelines 100% untouched.

#### 7.2.1 Measured Tier & GPU Budget (`wolf` & `horse` from `c95ae49`)

| Tier | Verts | Tris | Overlap Dropped | Shells | Fins | Main Draw Calls (+1 Shadow) | Effective Shell Tris / Frame | Raw Attr RAM (Unquantized) | JS Build Time |
|---|---:|---:|---:|---:|---|---|---:|---:|---:|
| **`hero`** | 127.4k | 253.3k | 9.8k–13.4k | 40 | Yes (127k cards) | 5 | **~10.1 M** | **18.4 MB** | 3.1–3.4 s |
| **`high`** | 75.6k | 150.0k | 6.0k–7.9k | 28 | Yes (75.6k cards) | 5 | **~4.2 M** | **10.9 MB** | 1.9–2.0 s |
| **`medium`** | 28.6k–31.5k | 57.0k–62.4k | 1.8k–3.2k | 16 | No | 4 | **~0.9–1.0 M** | **4.1–4.5 MB** | 0.95 s |
| **`low`** | 12.9k–13.5k | 25.7k–26.7k | 1.1k–1.2k | 8 | No | 4 | **~210 k** | **1.9 MB** | 0.50–0.56 s |
| **`crowd`** | 6.8k–7.0k | 13.4k–13.8k | 0.6k–0.9k | 0 | No | 1 *(painted eyes)* | 0 | **1.0 MB** | 0.27–0.36 s |

> **GPU Bottleneck Warning for `rusty-engine`:** Notice `hero` draws `253k × 40 = 10.1M` shell triangles *per animal per frame* with per-fragment planar strand hashing and depth writes! In real-time games, **`medium` (16 shells, ~1M shell tris) or `low` (8 shells, ~210k shell tris) with automatic distance hysteresis down to `crowd` (0 shells, 1 draw)** is the realistic active budget; `hero`/`high` is for close-up inspection/cutscenes only.

#### 7.2.2 Asset Data Contract (`AS_procedural_coat` Siloed Extension / Sidecar)

Keep standard glTF primitives untouched; procedural-coat assets carry either a dedicated `.aspack` payload type (`coat-pack/1`) or an optional glTF extension (`EXT_asset_studio_procedural_coat`) containing:

1. **Per-Vertex Attributes (beyond standard `POSITION`, `NORMAL`, `JOINTS_0`, `WEIGHTS_0` = 48 B/vert):**

| Attribute | Semantic / Channels | Reference Format (`TPA`) | Recommended `rusty-engine` (`wgpu`) Quantized Format |
|---|---|---|---|
| `aComb` (`vec3`) | Bind-space unit hair-flow tangent vector | `3 × f32` (12 B) | `snorm16x4` or oct-encoded `snorm16x2` (4 B) |
| `aTint` (`vec4`) | `.rgb` linear base coat albedo; `.w` material ID (`0..11`) | `4 × f32` (16 B) | `unorm8x4` (4 B: RGB8 linear-encoded + matId byte) |
| `aCoat` (`vec4`) | `.x` pattern signed distance; `.y` crisp mark SD; `.z` fur length (m); `.w` cross-fade skirt alpha (`0..1`) | `4 × f32` (16 B) | `f16x4` (8 B) |
| `aPat` (`vec4`) | `.rgb` secondary pattern color (spots/stripes); `.w` pattern edge softness / noise scale | `4 × f32` (16 B) | `unorm8x4` (4 B) |
| `aSurf` (`vec4`) | Per-material detail controls (roughness override, leather/scale/denticle size, fin mask `0..1`, transmissive ear/tail thickness) | `4 × f32` (16 B) | `f16x4` (8 B) |
| **Total Extra** | 19 floats / vert | **76 B/vert** (124 B total) | **28 B/vert** (76 B total — **~39% VRAM reduction**) |

2. **Material ID Registry (`aTint.w`):**
   `0` fur (shells+fins), `1` pebbled nose/pad leather, `2` dark lid rim, `3` mouth interior, `4` bare skin (subsurface wrap + sparse bristles), `5` keratin (hooves/horns/beaks/claws), `6` scales / shark denticles, `7` wet amphibian/cetacean skin, `8` chitin (setae), `9` contour feathers (shingles + down shells), `10` glossy carapace/eye dome, `11` translucent fin/wing membrane (separate transparent draw).
3. **Per-Species Uniform Block (`CoatRenderHints`, ~160 B UBO):**
   `markColor`, `strandDensity` (default `620 /m`), `clumpDensity`, `shellScale`, `finWidth` (`0.5`), `finMinLen` (`5.8 mm`), `undercoat` optical depth (`3.0`), `clumpLen[2]`, `raiseLen[2]` (piloerection), `shellShadowRoot`, `shellDepthBias[2]`, `skinScatter[4]`, `skinTrans[2]`, `noseRoughness`, `scaleEdge`, `featherEdge`, `flatMaterial` / `matBorders` flags, `seamSink`.
4. **Procedural Eye Descriptor (`eyes[]`):**
   Per-eye `{ side, bone, center[3], basisX/Y/Z, radius, scale, look: { pupil: "round"|"slit"|"bar", pupilSize[2], lids: "mammal"|"bird"|"none"|"simple", irisColors: { inner, mid, hi, outer }, sclera, cornea, envSpecular } }`.

#### 7.2.3 Skinning Requirement: DQS vs. LBS

- **Dual-Quaternion Skinning (`DQSkin`) is strongly recommended** for the procedural-coat path: LBS candy-wrapper shrinkage at shoulders, hips, and knees shears the bind-space planar strand hash and pinches coat spots across joints.
- **Buffer layout (`wgpu` storage buffer):** 5 `vec4<f32>` per bone (**80 B/bone**): `texel 0` = real unit quaternion `q`, `texel 1` = dual quaternion `d`, `texels 2..4` = 3×4 bind-space affine scale pre-pass (`A = R_B S R_B^T, b = t_B - A t_B`, enabling breathing and lumbar compression before rigid DQ blend). At 45 bones, the entire skeleton buffer is only **3.6 KB**.
- **LBS fallback:** Permitted on `crowd` tier (0 shells) or lowest mobile profiles where bind-space shearing is invisible at distance.

#### 7.2.4 Rendering Passes & Shader Architecture (`rusty-engine` WGSL)

1. **Pass 0 — Shadow Depth (`base` only, 1 draw per shadow light):** DQS vertex skinning of `base` mesh; shells and fins do not cast separate shadow maps (optional `shellShadowRoot` looks up cast shadows toward the hair root to prevent dark striped sheet artifacts at grazing angles).
2. **Pass 1 — Opaque `base` (1 draw):** DQS-skinned opaque mesh with material-ID surface micro-detail (leather pebbling, feather shingles, scale overlaps, wrapped diffuse + Kajiya-Kay anisotropic sheen). On `crowd` tier, eyes are painted analytically inside this shader via `uEyes[8]` so the entire animal renders in **1 draw call**.
3. **Pass 2 — Instanced `shells` (1 instanced draw, `instance_count = N_shells`, `renderOrder = 10`):** Reuses the exact `base` vertex/index buffers. Vertex shader displaces along `normalize(mix(N, comb, 0.85)) * furLen * h` (`h = (instance_id + 1) / N_shells`) with wind/inertia force `uFurForce` and piloerection `uFurRaise`. Fragment shader evaluates bind-space planar strand grid + clump tuft convergence + depth-in-fur AO + two-lobe Kajiya-Kay (`R` + `TRT`) + undercoat optical depth, **alpha-blended while writing depth** (inner-to-outer order) so thick belly fringes properly occlude far legs and other parts' fins.
4. **Pass 3 — Instanced Silhouette `fins` (`hero`/`high` only, 1 instanced draw, `instance_count = nV`, `renderOrder = 11`):** 2-segment camera-facing quad (4 tris) instanced once per vertex; vertex shader collapses non-silhouette (`|dot(N, V)| > threshold`) and short-hair (`furLen < finMinLen`) cards to degenerate zero-area tris. Depth-tested `0.6 × furLen` nearer the camera against the shells' depth.
5. **Pass 4 — Procedural `eyes` (`hero`..`low`, 1 draw per eye or 1 instanced draw for 2 eyes):** Cornea clearcoat PBR with view-ray refraction (`IOR = 1.376`) onto a recessed procedural iris plane (radial stroma fibers, collarette, crypts, limbal ring, light-reactive round/slit/bar pupil) plus socket-frame eyelid aperture, saccades, and automatic blinking driven by `EyeRig`.
6. **Optional Pass 5 — Translucent `membranes` (1 draw when `matId == 11` present):** Alpha-blended rayed fins/patagia.

#### 7.2.5 Strict Silo Boundary in `asset-studio` & `rusty-engine`

- **Capability detection:** Standard `SpeciesPack` (`format: "pbr-mesh-v1"`) loads through existing PBR glTF/mesh pipelines with zero coat shaders compiled. Procedural-coat packs carry an explicit capability tag (`requires: ["procedural-coat-v1"]`) and are rejected gracefully (or fall back to an optional baked standard-PBR GLB if bundled) by renderers without the feature enabled.
- **Package isolation:** Any future procedural-coat builder/exporter lives in a dedicated optional package (`packages/paracritter-coat/` or gated Cargo feature `paracritter_coat` in `rusty-engine`) — never imported by `@asset-studio/paracritter` core, `@asset-studio/motion`, or standard `SpeciesPack` readers.

---

## 8. Stand-In Bodies Policy (Separate Concern)

> **Context:** In Parahuman, shipping a rough lofted procedural body as a placeholder drew visual criticism, became a de facto default, and soaked up engineering time fixing bugs that only existed because of the placeholder itself.

### 8.1 Decision: **No Stand-In Body Mesh in Paracritter**

1. **First real species wait for real meshes.** We already proved in this exploration that we have real, usable quadruped meshes on hand (Tripo H3.1, TRELLIS.2, and CC0 sources) and that onboarding + baking a real mesh takes ~2 seconds once joints are placed. There is zero schedule need to invent a rough procedural proxy mesh.
2. **Evaluation of `rusty-wandering`'s metaball-capsule `proxy`:** `rusty-wandering` used a metaball-capsule `proxy` solely as a temporary rigging stand-in when bringing up a brand-new skeletal family before concept art returned from Tripo. Even there, it had no UVs, no face, and had to be explicitly thrown away once the first real creature arrived. Carrying a metaball proxy into Paracritter's user-facing package invites the exact same Parahuman gravity trap.
3. **Evaluation of `threejs-procedural-animals` as a stand-in:** Do **not** sneak TPA SDF bodies in as "stand-in meshes" for non-TPA species — mixing stylized SDF stand-ins into a PBR species registry creates the same visual mismatch and maintenance drag. If a project intentionally uses TPA bodies, they are an explicit authored choice via the siloed path in §7, never a silent fallback.
4. **Unit-test synthetic fixture (`#11829`) stays out of this policy:** The tiny programmatic box/capsule mesh used by unit tests to assert bone-matrix math and serialization is a headless test fixture inside `__tests__/fixtures/`, never exported as a `SpeciesPack`.

### 8.2 Quarantine Rules If a Family Bring-Up Ever Needs a Debug Visual

If bringing up an exotic new family (e.g., `arachnid-v1` or `polypod-v1`) before any real mesh exists requires visualizing joint orientation and gait arcs in the editor:

- **Wireframe bone-stick + capsule gizmo overlay ONLY** (rendered by the rig inspector's debug layer, identical to a bone-axis visualizer — never a skinned surface mesh, never shaded as a creature body).
- **Hard invariants so it can never gain gravity:**
  1. **Not a `SpeciesPack`:** Cannot be compiled to `.aspack`, cannot be exported to glTF, cannot be referenced by downstream games.
  2. **Never registered in `species-registry.json`:** Never appears in the editor's species dropdown.
  3. **Never a default fallback:** Missing or stale species packs display an explicit error/rebuild banner, never a silent stand-in body.
  4. **Explicitly non-bug-fixable:** Marked `[DEBUG RIG GIZMO]` in viewport chrome; zero cosmetic bug work permitted against it.

---

## 9. Impact on `creature-v1` Contract & Ordered Follow-Up Tasks

### 9.1 `creature-v1` Contract Assessment

**Verdict: No breaking changes to [`docs/paracritter/rig-contract.md`](./rig-contract.md) or `packages/paracritter-data/` (`#11905`).** Testing 4 real quadrupeds across all 3 foot postures against `quad-v1` confirmed that:
- Unified `quad-v1` limb topology (`[front_scapula] → front_upperarm → front_forearm → front_metacarpus → front_paw [→ front_hoof] → front_toe_tip` and `hind_thigh → hind_shin → hind_metatarsus → hind_paw [→ hind_hoof] → hind_toe_tip`), explicit `chest`, non-deforming `root`, explicit `*_tip` leaves, and the `|z_mid| ≤ 5 mm` contact-layout rule fit all 4 real meshes cleanly with zero contract hacks.

**Two non-breaking boundary clarifications to preserve cleanly downstream:**
1. **Keep onboarding recipes out of runtime manifests:** Species-only skinning hints (`weightOverrides: { pins, shell, mouthCutPlane }`, `interiorShellPolicy`, `targetTris`, `texelDensityPxPerM`, `facingFixDeg`) belong strictly in `species.onboard.json` (used only by the offline baker), keeping `creature-manifest.schema.json` lean and runtime-focused.
2. **Note for `#11906` (`@asset-studio/motion` refactor):** `packages/motion/src/types.ts:48` hardcodes `position_tracking_bone_name: 'hips'` for `SkeletonType.Fox` and `Horse` (throwing at `WeightCalculator.ts:122` on `creature-v1`'s `pelvis`), while `autoSkinMeshes` (`skin-mesh.ts:41`) defaults to `SkeletonType.Human` (whose pelvis exclusion at `WeightCalculator.ts:85-92` drops all quadruped `pelvis` weights to `0`). When `#11906` wires `creature-v1` into `@asset-studio/motion` and replaces Route A with Route B, bone roles must be read dynamically from `packages/paracritter-data/rig-contract.json` rather than hardcoded enum names.

### 9.2 Proposed Follow-Up Implementation Tasks (Pending Patch Review)

Once Patch reviews and approves this recommendation (and unblocks `#11906` and the onboarding workstream of `#11829`), implement in this order:

1. **Task O1 — Pure-TS Graph-Harmonic Preview Solver (`@asset-studio/motion`):** Port our benchmarked Route B solver (bone-capsule radius estimation, SOR Laplace limb-membership relaxation, `kd = m⁴` proximal collar, midline & tail-hind guards, contract-driven root/pelvis lookup) into `packages/motion/src/solvers/` to replace Route A for browser quadruped preview (`< 200 ms`, zero server).
2. **Task O2 — Quarantined Blender Bake Worker (`workers/py/paracritter_bake/`):** Implement the stateless typed-JSON I/O worker covering pre-flight hygiene (weld, raycast interior-cavity stripper, mirror-IoU & foot-cluster checks), optional decimation + `xatlas` UV/texture re-bake, Route C Watertight Voxel-Proxy Bone-Heat (`POLYINTERP_NEAREST` + `< 2%` scrap pinning + `pins`/`shell`/`mouth` overrides), 5-pose LBS stretch evaluation, and diagnostic 6-panel contact sheet renderer.
3. **Task O3 — `SpeciesPack` v2 Format, Provenance Schema & `studio paracritter` CLI:** Define `species.onboard.json` + `provenance.json` + `species-registry.json` (`approvedInputSha256` + `approvedProofBatch`) schemas, implement shared canonical `computeSpeciesInputSha256` (Go + pure-TS WebCrypto + zero-server Vite `virtual:paracritter-live-digests` / `export-embed` release gate), extend `.aspack` reader/writer with mandatory `{ packSchemaVersion, contractVersion, family, builderVersion, inputSha256 }` fail-loud freshness + approval checks, and ship `studio paracritter ingest | seed-joints | onboard | rebuild | approve | verify` (with `--json`).
4. **Task O4 — Browser Interactive Joint-Fitting Editor (`packages/editor-paracritter/`):** Zero-server Web Component loading a prepared mesh + seeded `species.onboard.json`, mirrored joint gizmos, live Route B skinning + 5-pose stress scrubber + real-time stretch heatmap, exporting updated `species.onboard.json` for offline bake.
5. **Task O5 — Pilot Onboarding of First 3 Real Species:** Onboard 1 unguligrade (`horse`), 1 digitigrade (`wolf` or `dog`), and 1 plantigrade (`bear`) end-to-end through Gates G1–G6 to validate the production tooling against real meshes before scaling the roster.
6. **Task O6 *(Optional, Strictly Siloed — Separate Epic)* — `rusty-engine` Procedural-Coat / Shell-Fur Capability (`AS_procedural_coat`):** Only if/when a target game project opts into the procedural-coat style, implement the gated `DQSkin` + 3-pass WGSL coat/shell/fin + `EyeRig` renderer and siloed `packages/paracritter-coat/` exporter per §7.2.
