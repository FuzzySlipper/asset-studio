# Stage: `splat-prep` — Selective Hybrid Prep, 44-View L2 Paint & Face Gate (Green Happy Path)

**Canonical Green Happy Path (Part 1 of 3).** Every new bespoke character — both **Animated Humanoids** and **Static / Prop-Bearing Clutter NPCs** — enters through this stage.

> **Locked decision:** Do **not** use the legacy H3 REF2VA video orbit → Solv3R → 400k 3DGS route, and do **not** force bespoke fantasy costumes onto Parahuman parametric wardrobe shells. Use **4-View Clay → Meshy 50K → 44-View L2 NB3 Paint → Local 2K Face Gate**.

## Two Canonical Variants

| Variant | Use For | Pose Rule | Scaffold Extras |
|---|---|---|---|
| **Animated Humanoid** (`--rig-mode parahuman`) | Walkers, townsfolk, guards, temple priests, tavern patrons | Repose approved concept into a clean symmetrical **standing A-pose** (~30° arms clear of torso/pouches, straight parallel legs, forward gaze) while preserving exact oil/gouache style | Meshy 50K `model.glb` **+** Meshy Auto-Rigging `walking_glb.glb` & `running_glb.glb` (for `Meshy-Walk` / `Meshy-Run` clips) |
| **Static / Seated / Prop-Bearing** (`--rig-mode static-idle`) | Seated readers (`npc-161`), floor-length gowns w/ draped shawls (`npc-146`, `npc-147`), prop-bearing clutter (`npc-148`, `npc-173`, `npc-140`) | **Keep the exact approved concept pose and props in one go** — no A-pose conversion needed | Meshy 50K `model.glb` only (single unified sculpt including props/chair/shawl) |

## Green-Path Steps & Mandatory Gates

1. **Approved Concept Fetch** — Always pull the approved front concept from Hub (`GET /api/v1/p/<project>/concepts?subject=<id>` → `/api/v1/p/<project>/concept-images/<file>`). Never guess from stale disk files.
2. **4-View Orthographic Matte Clay (`front`, `back`, `left`, `right`)** — Generate all 4 neutral light-grey clay views (`2:3`, flat RGB `128,128,128` background) via Nano Banana 3 (`image-generator` / AGY pool or `gemini-api` CLI).
   - **Gate (Height):** Vertical head-to-foot height spread across all 4 clay views must be `<= 6%` (typically `< 1%`).
   - **MANDATORY GATE (Hand / Thumb Chirality):** In `front.png` and `back.png` (and 4-view clays), **thumb orientation MUST match anatomically across front and back**: palms facing inward toward the thighs, thumbs pointing **inward/forward** (NEVER outward away from the body on `back.png`!). Sending opposite-thumb front & back views to Meshy causes Meshy Multi-Image-to-3D to sculpt **6–7 fused fingers (dual thumbs)** on both hands (`npc-457` v1, `npc-460`).
3. **Meshy 50K 4-View Reconstruction** — `meshy_multiview.py --pose '' --no-texture` → `03-meshy/model.glb` (`50,000` tris) copied to `02-guide/scaffold/scaffold.glb`.
   - **MANDATORY GATE (5-Finger Hand Gate — BEFORE Painting or Colab GPU):** Run `PYTHONPATH=workers/py/bbsplat python3 -m bbsplat_gsplat.hybrid_post check-hands CHAR_DIR/02-meshy/model.glb --out-sheet CHAR_DIR/02-meshy/hands_gate.png`. Hard-fails (`exit 2`) if either hand has `> 5` topological digits via 0D geodesic persistence, and renders a 4-panel clay close-up sheet for instant visual verification. Never start 44-view painting or Colab baking on a mesh that fails `check-hands`.
   - Run `painted_views.py frame CHAR_DIR` (normalizes Meshy's `~1.89–1.90 m` mesh into the bake frame `transform.json`).
   - Run `painted_views.py render CHAR_DIR` (renders 44 exact-camera clay tiles + masks across 11 grids: `cardinal`, `diagonal`, `between-a`, `between-b`, `high`, `low`, `upper`, `lower`, `face`, `head`, `check`).
   - **Gate:** `painted_views.py check-scaffold CHAR_DIR` (`min_iou >= 0.88`, `max_aspect_err <= 0.06`).
4. **44-View L2 3D-Projected Multi-View Paint**
   - Paint `cardinal` + `diagonal` anchors first (`3840×3840`, `#30343b` flat background, soft even studio daylight, no ink outlines).
   - Run `painted_views.py project CHAR_DIR` to 3D-project painted anchors onto the remaining 9 clay grids (`98–99.6%` surface coverage).
   - Paint the remaining 9 grids strictly pixel-locked to `projected/grid-*.png` (including `-26°` upward under-chin tilt on `head-3`!).
5. **MANDATORY GATE 1 — Border-Seeded `#30343b` RGBA Cutout BEFORE `split`**
   - AGY `image-generator` outputs opaque RGB images on `#30343b`; `painted_views.py split` requires transparent `alpha=0` background.
   - Always run border-seeded `#30343b` flood-cutout using the **true `clay/<grid>-<i>-mask.png` alpha masks** (eroded by ~12 px as an interior guard so dark shadows stay opaque, + 2 px fringe eat) **before** `split`.
   - Skipping this causes `split` to retain a 22 px `#30343b` ring around the silhouette, which trains a visible dark slate halo onto the 3K BBSplat cards.
   - **Gate:** `painted_views.py split CHAR_DIR` → `mean IoU >= 0.96`, `mean cut <= 0.005`, `0 ALIGN_WARN`.
6. **Dataset Stabilization (`data --stabilize`)**
   - Run `painted_views.py data CHAR_DIR --stabilize` and `painted_views.py data CHAR_DIR check`.
   - **Gate:** Inspect `stabilize_report.json` `face_tps.per_view`. If any applied `face_tps` shift exceeds `18 px`, re-run with `--no-face-tps` (pixel-locked L2 grids don't need aggressive TPS warping).
7. **MANDATORY GATE 2 — 2-Second Local Open3D 2K Body Face Check BEFORE Colab GPU**
   - Bake `body_mesh_bake --preset hair-and-hem --tex-size 2048` locally and render a 3-angle (`0°`, `+35°`, `-35°`) face close-up with Open3D (`albedo[::-1]` for top-down `body_UV`).
   - Visually inspect eyes, upper eyelids, brows, nose, mouth, chin, and bandana/hood rim. Any misaligned `face-*` or eye-level `head-3` (`-26°`) view shows up immediately in 2 seconds before spending a single Colab GPU minute.

## Canonical Commands

```bash
PY=.runtime/tools/splat-mesh/bin/python
PV=workers/py/gsplat_suite/painted/painted_views.py

# End-to-end CLI entrypoint
studio splat run CHAR_DIR meshy-hybrid --gpu T4 -- --project rusty-dagger --preset hair-and-hem --rig-mode parahuman

# Granular prep commands
$PY $PV frame  CHAR_DIR
$PY $PV render CHAR_DIR
$PY $PV check-scaffold CHAR_DIR
$PY $PV project CHAR_DIR
# (after painting + border-seeded #30343b RGBA cutout using clay/*-mask.png)
$PY $PV split  CHAR_DIR
$PY $PV data   CHAR_DIR --stabilize           # add --no-face-tps if face_tps max_shift_px > 18
$PY $PV data   CHAR_DIR check
```

## Dev Log

- **2026-12-23 (Guarded Melee Weapon Grip Rule):** For every melee weapon with a crossguard/hilt (`dagger`, `shortsword`, `broadsword` — NOT long-hafted `warhammer` / `staff`), set `parts.primaryGrip.point` at `guard_rear + half_hand_width` (`~4.5 cm` below the guard toward the pommel) so the fighter's index finger sits right under the guard rather than down near the pommel. Always skin the 15 Parahuman finger bones (`fit_and_skin_parahuman_fingers`, stripping stale MPFB2 finger clip channels), solve via `studio motion grip --rig-glb` (`surfaceFit=true`), and run BOTH `check-hands` (checking both hands across all embedded clips for `max_clip_edge_stretch <= 2.6x`) and `check-torso` (arms raised & forward, `0` enclosed torso holes) before review.
- **2026-12-21:** Locked as the canonical Stage 1 green happy path across `npc-191`, `npc-247`, `npc-161`, `npc-147`, `npc-148`, `npc-156`, and `npc-340`. Added two mandatory pre-GPU gates discovered in production: border-seeded `#30343b` RGBA cutout against true `clay/*-mask.png` (eliminates dark slate halo; `halo_spill_rate = 0.0015`) and 2-second local 2K body face check (caught eye-level `head-3` `-26°` mismatch painting red bandana onto downward-facing eyelids on `npc-340`).
