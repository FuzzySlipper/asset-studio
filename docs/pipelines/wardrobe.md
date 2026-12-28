# Reusable Wardrobe Library (`studio wardrobe` + `parahuman.json` `"wardrobe"`)

- **Catalog Directory:** `packages/parahuman-data/wardrobe/` (override with `PARAHUMAN_WARDROBE_DIR`)
- **Go Package & CLI:** `internal/wardrobe/`, `internal/providers/comfy/{blip3d.go,multiview3d.go}`, `cmd/studio/wardrobe_cmds.go`
- **Generation Backends (`--backend`):** `blip3d` (default — best stylized texture fidelity), `pixal3d-mv` (~65s, true open hollow shells + PBR metallic/roughness, auto `#000000` framing), `hunyuan-mv` (~32s, crispest hard-surface hollow sculpt for VDTM-retextured armor, auto `#FFFFFF` framing)
- **Python Kernels:**
  - `workers/py/wardrobe/import_piece.py` (headless Blender 5.2+: strip alpha cards → weld xatlas seam splits → watertight voxel remesh → collapse decimate to `~2.0–2.6k` tris → `78° Smart UV Project` → Cycles `EMIT` albedo bake)
  - `workers/py/wardrobe/fit_wardrobe.py` (fit, L/R mirror with winding flip, rig/skin transfer, trouser/skin boot-tuck, and canonical `uvRect` packing into `orbit/vdtm/proxy.glb`)
- **Supported Slots:** `boots`, `pauldrons`, `bracers`, `belt`, `helmet`

## Quick Usage

```bash
# List imported wardrobe pieces
./bin/studio wardrobe list [--slot boots] [--json]

# Generate a new reusable piece on gpu-lab:8188 via BLIP-3D, decimate & cleanly UV-unwrap it
./bin/studio wardrobe generate --slot boots --id riding-cuffed \
  --prompt "a single medieval brown leather cuffed riding boot, stylized RPG game asset" \
  --tags "leather,ranger,medieval"

# Multi-image BLIP-3D (use clean alpha cutouts and label view directions explicitly in --prompt!)
./bin/studio wardrobe generate --slot pauldrons --id scout-3plate \
  --image front.png,side34.png \
  --prompt "<Picture 1> is front, <Picture 2> is 3/4 side of a weathered iron articulated shoulder pauldron"

# Pixal3D Multi-View (~65s, true open hollow geometry + PBR maps; auto-frames cutouts on #000000)
./bin/studio wardrobe generate --backend pixal3d-mv --slot bracers --id ranger-hollow \
  --front front.png --left side.png --back back.png --mirror-side

# Hunyuan3D v2 Multi-View (~32s, crispest hollow sculpt, shape-only for VDTM retexturing; auto-frames on #FFFFFF)
./bin/studio wardrobe generate --backend hunyuan-mv --slot bracers --id ranger-sculpt \
  --front front.png --left side.png --back back.png --mirror-side

# Import an existing GLB/OBJ (BLIP-3D, Meshy, Tripo, or artist mesh)
./bin/studio wardrobe import --src raw_boot.glb --slot boots --id riding-cuffed --tris 2400

# Apply pieces manually to an asset's orbit/vdtm/proxy.glb (idempotent)
./bin/studio wardrobe apply workspace/characters/vdtm_smoke_ranger --boots riding-cuffed --pauldrons scout-3plate --proof

# Validate topology, 2-anchor centerline alignment, ground seating, and clearance gates (+ 5-panel audit PNG)
./bin/studio wardrobe validate --all
./bin/studio wardrobe validate --slot boots --id riding-cuffed --json
```

## Automatic Integration in `parahuman.json`

Add a `"wardrobe"` map to any character's `parahuman.json`:

```json
{
  "preset": "mpfb-soldier",
  "quality": "medium",
  "clothQuality": "high",
  "wig": "ranger-shag",
  "wardrobe": {
    "boots": "riding-cuffed",
    "pauldrons": "scout-3plate"
  }
}
```

Whenever `parahuman-proxy` runs (`./bin/studio pipeline run <asset> parahuman-proxy`), it automatically fits, mirrors, skins, and UV-packs the declared wardrobe pieces onto `orbit/vdtm/proxy.glb` right after the MPFB2 export. Running `cloth-drape` and `vdtm-texture` afterward works seamlessly — soft garments drape around the body while the wardrobe pieces receive the character's exact turnaround colors via their clean flat `uvRect` tiles.

## Hats Are Made, Not Generated

Top hat, wide brim, bowler and slouch (`outfit.hat`) are formed on the figure's own head in code, so they fit every body, make room for hair and take paint cleanly. **To add another hat with a crown and a brim, follow [Making a hat](../parahuman/hats.md)**: about ten lines of numbers, a picture sheet and tests that cover it by name. Generate a mesh only for hats that cannot be pressed from felt, such as fur caps.

## BLIP-3D Authoring Gotchas (`gpu-lab:8188`)

1. **Alpha sensitivity:** BLIP-3D treats non-transparent featureless backgrounds as geometry to embed around the object. Always feed clean RGBA cutouts with `LoadImage`'s `MASK` wired (`BuildBLIP3DGraph` handles this automatically).
2. **2D comic-outlined cutouts flatten into cards:** Flat 2D illustrations with bold black outlines trigger BLIP-3D's sticker/standee prior (`Z ≈ 1 cm`). Prefer **`text` mode** for generic staples (boots, pauldrons, helmets, bracers) or **3D-shaded cutouts** (e.g. Ming metallic renders).
3. **Directional labels for multi-view:** When passing 2–4 images via `--image a.png,b.png`, explicitly label them in `--prompt` (`"<Picture 1> is front, <Picture 2> is side..."`).
4. **Raw UVs are xatlas soup (`25k–41k` micro-islands):** Never recolor raw BLIP-3D GLBs directly; `studio wardrobe import` automatically remeshes, decimates to `~2.0–2.6k` tris, re-unwraps into clean flat charts (`~80–240` islands), and bakes unlit `EMIT` albedo (so metallic armor doesn't bake black).

## Dev Log

- 2026-12-28: Hats: bowler and slouch join top hat and wide brim (outfit.hat). A hat is a block of numbers in kernel/hatter.ts; new optional fields are dents, sag, bound rim, bow or knot, and brim bend, cock and wave. How to add the next one is in docs/parahuman/hats.md, tried out by an agent who made a tricorne from it in four picture rounds. packages/editors/studies/hat-sheet draws any hat on any body and hair without a server. Fixed for all hats: loose hair came 2-5 mm up through the brim, the lining showed through the side of low or tapered crowns, and the head came through the top with the crown slider low (it now stops at the head). Felt is painted with closer colours, since rose beside olive looked like camouflage. A hat is 0.9-1.4k triangles at low, 2.0-2.6k at medium and up to 4.1k at high.
- 2026-12-27: Trousers stay sewn between the legs. Each leg takes its joint weights from its own thigh, so the two copies of a point on the rise followed different joints; posed for a settle they came 2-16 mm apart, the solver got a torn garment and the leg parting widened the slit to about 4 cm, with only the lining behind it. Copies of one sewn point now share their weights (shareSeamWeights). Settled Drover and Factor have three openings, the waist and two hems, where they had four. Trousers settled before this keep the slit until they are settled again.
- 2026-12-27: Short sleeves (tunic, tee and shirt ending above the elbow, no collar, not under a coat) now begin where the shoulder seam lands on the arm, not at the shoulder joint. They used to start folded back inside the shirt (54-109 self-crossings as placed, now 0), and smoothCrumples then shrank them to 20-40% of their cloth: a crumpled cuff, and paint on the sleeve 1.6-2.5x finer than on the torso (now 1.03-1.28x). Their shoulder line is also lifted clear of the neck muscle, as for sleeveless tops, and the cuff edge is evened. Long sleeves, collared necks and anything under a coat are unchanged; a collared short sleeve on its own still has the old cuff.
- 2026-12-27: Tighter partings on grown hair: the scalp layer was lifted 5.5 mm everywhere and buried the first centimetres of the locks, so a bare strip up to 28 mm wide ran along the parting. The layer now dips to 2.2 mm there (4.5 elsewhere), roots stand closer to the line and to each other, start wider and are closed at the end. Bare strip now 1-6 mm on GNM, MetaHuman and MPFB2 (bareParting in hair-hats.test.ts). Short and side-parted hair also falls straight down the back instead of combing out from a bare middle, and has more roots at the front. Saved figures need their hair grown again to get it.
- 2026-12-26: Softer hairline: the painted scalp now fades over about 25 mm (16 in front of the rim, 9 behind) instead of 12. A wash of hair colour runs underneath, and single hairs over it get fewer, finer, shorter and paler towards the forehead. Stroke length is capped by the distance to the rim (FaceZones.behind), because long strokes from further back left broad tabs on the forehead.
- 2026-12-26: Hairline: the painter now follows the hair a figure grows. It drew a generic hairline of its own on the skin, so bare notches showed over the fringe and at the parting, with stray dark dabs below. paint/hairline.ts reads the rim of hair.scalp (the widest open edge; the cap also has a small open zigzag at the crown), and the scalp is painted right up to it, darker, without freckles. Figures without grown hair keep the generic line. Saved GLBs need their skin repainted to get it.
- 2026-12-26: Painted faces and hair. Cheeks went doll-red because blush was one round patch under the cheekbone, on top of beard shadow and age lines; it is now a broken sweep along the bone, with softer lid and shadow tints and quieter lips on men. Faces take broader brushes (ground and middle layers), with each stroke a little warmer or cooler instead of darker, a soft floor under the cheekbone and a cap on brush width per style. Brows get a painted mass under the hairs. Grown hair now wears tiled brush strokes (paint/locks.ts) in place of its single strands: matte, no stretched highlight, colour lifted to make up for the lost shine. New dial 'Painted hair' (hair, 0 keeps the strands). Test limit: cheek at most 0.012 redder than the chin; the old paint measured 0.016 on GNM, the new 0.007.
- 2026-12-26: Trouser fork found by following the sewn cloth up from both hems (`findFork`) instead of taking the lowest cloth on the middle of the figure. On slim figures the legs touch below the fork, so the tailor's form and the leg parting were placed too low and tore a flap at the crotch (seen on the MetaHuman Factor: tall, thin, fullness 0.42). The parting now fades out over 22% of the height, not 8%, so legs that touch no longer close up into a keyhole, and its edges are smoothed. Buttons and velvet facings were drawn black until painted, because their materials asked for vertex colours the meshes lack; fixed. Checked by resettling copies of the Wandering Drover (fullness 0.45, 0.72, 0.94) and Factor with their own paint and solve settings, and GNM and MetaHuman men in the editor.
- 2026-12-26: Trousers, breeches and shorts hang over a smooth tailor's form (kernel/tailors-form.ts) instead of the bare body, because cloth laid on the skin showed the body's shape at the front, wrong for 19th-century clothes. The form bridges the hips from side to side and from the belly or seat down to the thighs, and lowers the crotch to just above the fork; it fades out below the seat, since filling the gap between slim thighs makes lumps. The first drape and the settle both use it. The seat is cut lower (2-3.5% of height below the crotch, was 0.9-1.8%). After the settle, partLegs irons the pinch where the four panels meet and parts the legs in a wedge below the seam, so no gap reads as a hole. Jeans keep the close cut and the bare body. Known: on GNM in a deep sit, trousers show through the back of a waistcoat as two hairlines. Settle saved figures again.
- 2026-12-26: Trousers have a crotch fork and belts no longer shape the cloth. Trousers, breeches, jeans and shorts were cut without the curved piece that passes between the legs, so the seat stretched from front to back, thighs were capped at a quarter of the hips whatever the fullness slider said, and skin came through at the seam. Each panel now curves out 5.5-9.5% of the hip girth between hip and crotch and tapers to the knee; thigh room goes on the inside. In the settle, legs get 10% spare width (was 2%) and 5% length, both only below the crotch: spare cloth in the seat bunches. Skin right between the legs is left out under trousers, as feet already are inside shoes. UV panels keep their place; the fork is squeezed into its own row. Belts: the settle ignores them. The shirt lies as if unbelted (it had 22% spare length that heaped up on the strap), then drawUnder pulls in only the cloth beneath the strap, wrapStrap wraps the strap round the settled cloth, and coats and waistcoats are eased over it. The built-in belt is 2.8 mm thick (was 6.5) and is fitted to true cross-sections, not to points near that height, which made it stand off like a hoop; belt models keep half their relief. Saved drapes of figures in trousers do not match the new cut and need Settle cloth again.
- 2026-12-26: The strand shading of loose hair now covers every grown style (short, side-parted, low-bun, one-braid, two-braids). Shinier than the first version with softer relief: roughness 0.42, specularIntensity 0.75, normalScale 0.35. Braids and the coil stay solid, gathered hair does not fray at its knot, and roots fade in. Also fixed: white dotted lines along locks (tangents pointed opposite ways on both sides of an edge), skin showing where a braid starts, kinks in gathered hair, and the scaly back of the short cut, whose locks were too short to overlap. Checked on GNM, MetaHuman and MPFB2, with both hats, at low, medium and high. Loose hair is about 52k triangles at high, down from 62k.
- 2026-12-26: Loose hair: single strands, frayed ends and a highlight across the hair (fineLocks in palette.ts, tangents from scalp-hair.ts, exported as alpha mask, normal map and KHR_materials_anisotropy). After a cloth settle in the editor the hair is laid down once with NeDO: about 60 hidden strips hang where the hair hangs, settle on skin and clothes, and the locks go along (cloth/hair.ts, settleHair in nedo.ts, kept in nedoDrape.hair, 32 KB). Hair moves up to about 5 cm on GNM, MetaHuman and MPFB2, no dropped contacts, 10 to 16 s with the machine under heavy load. At high quality loose hair is about 62k triangles, was 39k. Other styles are unchanged. Also fixed: a long skirt over tall, laced, elastic-sided or button boots could not settle at all, because those boots have edges with more than two triangles; such faces are now left out of the solve.
- 2026-12-26: Fixed: at high quality yesterday's tucking pushed a standing shirt collar out at the throat, up to 39 mm (coverSkin lifted cloth that was never tucked). Tucked cloth now comes back off the skin no further than it was tucked. Check high quality too, not only medium.
- 2026-12-26: Layers over the shoulder no longer cross. After clothes are bound to the skin, each garment is lifted off the ones under it (coverClothes, at most 2 cm over all passes, 7 mm beside an open edge; without a cap on the total a cloak ballooned 6 cm off one arm), a coat also moves with raised arms and gets up to 12 mm of room there (giveWay with a height, roomToRaise, raiseArms), and once collars are cut the hidden layers are tucked under with the arms down, forward, back and raised (tuckUnder). Runs again after a settle. Shirt and waistcoat through a medium coat above the chest: GNM standing 22.6 to 0 cm2, waving 32.6 to 2.9, arms forward 18.9 to 4.6; MetaHuman 3.6 to 0.5, 4.6 to 0.3, 9.6 to 3.1. What is tucked stays off the skin, and thick cloth takes its lining along. SurfaceGrid.query now skips cells that cannot be nearer. Adds about 3 s to a 26 s cold GNM build on a loaded machine; the pattern drape is about 20 s of that. Open: a speck of shirt at the back of a fully raised GNM shoulder, a thick (5 mm) coat on GNM slides open off the shoulders and leaves some shirt on the thick waistcoat (as before, but less), and the GNM cloak hangs from the upper back, not the shoulders.
- 2026-12-26: Preview cover: a plain top and shorts drawn by the skin shader where the figure's own clothes leave it bare (createHuman previewWear, human.setPreviewWear, Cover button in the Parahuman editor, always on in Motion Studio). Previews only: a GLB exported with it on is byte for byte the same as with it off, and it is not saved with the character. Use it for any screenshot of an undressed figure.
- 2026-12-26: Long hair grown from the scalp: style.hairStyle loose, one-braid, two-braids, with style.hairFall behind or over the shoulders. Hair is built after the clothes and falls on a distance field of skin plus cloth (kernel/shoulders.ts), and is laid again after a cloth settle. Hair inside cloth or skin is at most 0.12% on GNM, MetaHuman and MPFB2, 0.78% for the longest single braid in front on MPFB2. Triangles low/medium/high: loose 8/18/43k, one braid 7/14/36k, two braids 6/13/30k. Reading the shoulders took 450 to 720 ms on a loaded machine. No sway, no ringlets, and wardrobe GLB clothes are not seen.
- 2026-12-26: Hair grown from the scalp (style.hairStyle short, side-parted, low-bun) and hats formed on the head (outfit.hat top-hat, wide-brim), checked on GNM, MetaHuman and MPFB2. The skull is measured without its ears once per body, a build takes 30 to 100 ms. Hair is 3 to 6k triangles at low, 5 to 14k at medium, 12 to 35k at high. Wigs and simple hair are pressed flat under a made hat, and grown hair under wardrobe hats. Tried any-hair 1.4.1 (Apache-2.0) on three wigs first: hair cards came out around 28k triangles, lost the braids and showed the scalp, and the strand export gave 42k curves, so it is not used. Long loose hair, braids and ringlets are not solved: they need to clear the collar and shoulders.
- 2026-12-26: Shoes made on a last: laced, elastic-sided, button and tall riding boots and low shoes (outfit.shoes) are built from the figure's own foot, with sole, stacked heel, laces, buttons and stitching as parts. 6 to 7k triangles a pair at low, 13 to 17k at medium, 30 to 37k at high. Trousers hang over them or tuck in (outfit.trouserLegs), also after a settle. Checked on GNM and MetaHuman standing, walking and seated, and once on MPFB2. The older footwear stays as '(simple)'.
- 2026-12-24: The Parahuman wardrobe loader now uses the sole embedded base-color material on UV-mapped parts when every primitive omitted its material index. Eight local catalog GLBs have this layout, including short-curly-black-amiga. Verified the black curl texture on the GNM courier and tested explicit bindings and ambiguous materials.
- 2026-12-09: Promoted belt/ranger-pouched (BLIP-3D MV, 1,798 tris, 162 UV islands) and helmet/scout-sallet (Pixal3D MV, 2,799 tris, 353 UV islands) into packages/parahuman-data/wardrobe/ (all 5 slots populated, 6/6 PASS). Upgraded validate_piece.py to jointly z-sort opaque layers for true occlusion and auto-hide occluded hair/wig under equipped helmets in fit_wardrobe.py and Parahuman Studio.
- 2026-12-09: Wired --backend blip3d|pixal3d-mv|hunyuan-mv plus --front/--left/--back/--right/--mirror-side flags and pure-Go shared-scale view framing (internal/wardrobe/views.go, internal/providers/comfy/multiview3d.go) into studio wardrobe generate; upgraded import_piece.py to triangulate pre-decimate + multi-pass collapse so 500k Hunyuan3D / 120k Pixal3D open hollow meshes decimate cleanly to 1.8k tris.
- 2026-12-09: Added bracers/ranger-plated (1,800 tris, 167 UV islands) generated from 4 native-RGBA Nano Banana 3 views via BLIP-3D, plus forearm-axis aligned fitting & cross-section validation gates (prox/dist axis_off=1.5mm, cross-section=2.0mm, radial_clearance=+10.8mm; 4/4 library pieces PASS) in fit_wardrobe.py, validate_piece.py, and Parahuman Studio.
- 2026-12-08: Initial reusable wardrobe library formalized (`internal/wardrobe`, `internal/providers/comfy/blip3d.go`, `cmd/studio/wardrobe_cmds.go`, `workers/py/wardrobe/{import_piece.py,fit_wardrobe.py}`, automatic `parahuman-proxy` hook). Seeded with `boots/riding-cuffed` (2,400 tris, 80 UV islands), `pauldrons/scout-3plate` (1,998 tris, 146 UV islands), and `pauldrons/gothic-riveted` (2,600 tris, 243 UV islands).
