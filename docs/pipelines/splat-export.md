# Stage: `splat-export` — Parahuman 125-Bone / Static-Idle Rig, Live QA & 3D Defect Polish (Green Happy Path)

**Canonical Green Happy Path (Part 3 of 3).** Binds the Selective Hybrid body mesh + 3K BBSplat accents to a canonical skeleton, publishes to Asset Studio Hub, verifies live at `1920×1080`, and supports instant 2-second local 3D defect fixes without re-baking.

## Mode A: Animated Humanoids — Canonical 125-Bone Parahuman Rig

Uses `bbsplat_gsplat.parahuman_rig` (`studio splat run CHAR_DIR parahuman-rig`):
- Exports a bare styled Parahuman donor matching the Meshy mesh's **actual normalized height (`~1.89–1.90 m`)**, shoulder width, and A-pose (`4` coordinate-descent passes → `< 25 mm` wrist error, `< 3 mm` ankle error).
- Transfers Asset Studio's canonical **`parahuman-mpfb-125`** skeleton (30 articulated finger bones, `breast_l/r`, `h_glute_l/r`, corrective shoulder/armpit helpers, limb twist bones, hand sockets) onto both the 50K body mesh and all 3,072 `.bbbin` accent cards using exact inverse-LBS.
- Automatically separates and watertight-caps any Meshy-fused armpit bridge so arms swing cleanly free of the torso.
- Embeds native `mpfb-123` clips (`Concept-Pose`, `Standing-Idle`, `Walk`, `Wave`, `Jump`) **plus** retargeted `Meshy-Walk` and `Meshy-Run` clips (`--meshy-clip`) for natural locomotion.

```bash
PYTHONPATH=workers/py/bbsplat .runtime/tools/splat-mesh/bin/python -m bbsplat_gsplat.parahuman_rig \
  --body-dir CHAR_DIR/05-colab/hybrid-body \
  --accent-npz CHAR_DIR/05-colab/results/results/selective-hybrid/fit/accent_model_exact.npz \
  --donor-posed CHAR_DIR/06-parahuman-rig/parahuman_donor_styled.glb \
  --donor-rest CHAR_DIR/06-parahuman-rig/parahuman_donor_rest.glb \
  --transform CHAR_DIR/work/RID/A/bound/score/transform.json \
  --clip-pack CHAR_DIR/06-parahuman-rig/parahuman_authored_clips.glb \
  --meshy-clip "Meshy-Walk=CHAR_DIR/03-meshy-rig/walking_glb.glb" \
  --meshy-clip "Meshy-Run=CHAR_DIR/03-meshy-rig/running_glb.glb" \
  --out-dir CHAR_DIR/07-bundle \
  --stem "npc-NNN-parahuman-125" \
  --name "npc-NNN — Animated Selective Hybrid (Parahuman 125-Bone Rig)"
```

## Mode B: Static / Seated / Prop-Bearing Clutter NPCs — 5-Bone Idle + Procedural Blinks

For seated readers, floor-length gowns, or prop-bearing clutter NPCs (`npc-161`, `npc-147`, `npc-148`, `npc-146`), bind directly in-pose to a lightweight **5-bone `Standing-Idle` rig** (gentle breathing + subtle head sway) with **12-second irregular procedural eye blinks** (subtle upper-eyelid close morph/bone pass) so they feel alive in scenes with zero A-pose distortion.

## Live Verification & 3D Mark Defect Local Polish Loop

1. **Publish Review Batch:** Call `art-proof-viewer_viewer:create_review` (`project: "studio-demo"`) with the `.bbsplat.json` manifest(s) and share both the clickable Antigravity sidecar pill and browser URL.
2. **Mandatory Live Chrome Verification (`1920×1080`):** Verify `Ready · 125 bones` (or `5 bones`), `0` console errors, `0` failed requests, inspect `Standing-Idle`, `Face` close-up, `Meshy-Walk` mid-stride (checking armpits, hands, feet), and `Bones` overlay ON.
3. **10-Second Local 3D Geodesic Polish (`fix-defects` — No Re-Bake!):** If Patch drops **Mark Defect** strokes in Studio Hub (`GET /api/v1/review-batches/{id}/defects`), run the first-class geodesic repair tool directly against the Hub batch (`studio splat run CHAR_DIR fix-defects` or `python -m bbsplat_gsplat.repair_defects`):
   - **Red-only `Color / Smear`:** Auto-heals via UV-seam-crossing welded geodesic harmonic inpainting from the clean 3D boundary ring (no green sample required, never crosses air gaps).
   - **Red-only `Smooth / Seam` (or `--smooth-only`):** Gently melts rough/jagged inner-limb transitions across UV seams without erasing underlying cloth folds or shading.
   - **Red + green `Sample`:** Transfers the clean green sample color into the painted red region.
   - **Perspective-accurate brush radius & auto viewer-offset alignment:** Works on both 125-bone `parahuman_rig` and 5-bone `seated_rig` bundles, updating `body_albedo.png` (preserving `.pre_repair.png`) and patching `_core.glb`'s embedded PNG in-place in ~2–10 seconds!

```bash
PYTHONPATH=workers/py/bbsplat .runtime/tools/splat-mesh/bin/python -m bbsplat_gsplat.repair_defects \
  --body-dir CHAR_DIR/05-colab/hybrid-body \
  --batch RB_BATCH_ID \
  --item npc-NNN-....bbsplat.json \
  --core-glb CHAR_DIR/07-bundle/npc-NNN-..._core.glb \
  --resolve
```
4. **Finalize:** Once approved by Patch, copy `{stem}.bbsplat.json`, `{stem}_core.glb`, `{stem}.bbbin`, and `{stem}_atlas.png` into `CHAR_DIR/final/`, write `CHAR_DIR/FINAL.json`, and mark the Hub review batch `approved`.

## Dev Log

- **2026-12-22:** Shipped first-class 3D geodesic defect-ticket repair tool (`bbsplat_gsplat.repair_defects` + `studio splat run ... fix-defects`) with red-only geodesic harmonic auto-heal, `Smooth / Seam` geodesic smoothing, viewer-offset auto-alignment (supporting both `parahuman_rig` and `seated_rig`), in-place `_core.glb` texture patching, and perspective-accurate 3D brush radii in `viewer-splat/src/engine/annotate.js`. Validated end-to-end across all 7 Hub defect tickets on `npc-146` and `npc-241` (~12s per character, zero Colab re-bake).
- **2026-12-21:** Shipped end-to-end 3D Mark Defect pipeline (`viewer-splat` raycast → SQLite `/api/v1/review-batches/{id}/defects` → inspector thumbnails & view-restore) and validated 2-second local UV-seam-crossing surface repair + stray card pruning on `npc-147` and `npc-148`. Finalized animated 125-bone `npc-156` and `npc-340` (`Ready · 125 bones`, zero armpit webbing, `0` console errors at `1920×1080`).
