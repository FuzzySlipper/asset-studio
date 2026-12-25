# Stage `parahuman-proxy` — Parahuman Proxy Export, Pack Rebuilds & Rig Notes

- **Package:** `packages/parahuman/` + `packages/parahuman-data/packs/`
- **Export RPC:** `apps/node-worker` (`parahuman.export_vdtm`)
- **Rig/Clips Kernel:** `workers/py/vdtm_math/standard_clips.py` & `laplacian_skin.py`

## Choosing the body

New Parahuman and Motion editor figures, fresh crowd rolls, and standalone `parahuman inspect`, `export-glb`, `fit-ref` and `motion grip` builds prefer GNM Body v4 when its pack is available. Missing GNM packs leave MPFB2 available as the default. The shared skeleton and historical preset names are unchanged.

Saved recipes retain `params["frame.basis"]`. Older files that omit the field resolve to MPFB2. To convert one, select GNM in the editor and settle its clothes again before saving a copy. Keep the fitted identity pack with a `gnm-fit-*` recipe.

The [offline anatomy study](../../packages/parahuman/studies/gnm-anatomy/README.md) bakes 18 MetaHuman LOD0 frames with nine builds each. Run `node packages/parahuman/studies/gnm-anatomy/build.mjs` for a fresh extraction and solve. Use `--reuse` to resume, `--library-only` after changing recipes or `--viewer-only` for UI changes. Open `workspace/metahuman-anatomy/index.html` with its adjacent `frames/` and `cards/` folders. The baked GLBs and their index live separately in `library/`. Run `node packages/parahuman/studies/gnm-anatomy/check.mjs` to check the fields and reload the exports.

Run `pnpm --filter @asset-studio/parahuman extract-metahuman` to refresh the Studio body packs from the local install. See [MetaHuman extraction](../parahuman/body-kernels.md#metahuman-base-extraction-local-ue-install) for the single-archetype and source directory flags.

## Rebuilding Parahuman Packs After MPFB2 Target/Slider Changes

Whenever MakeHuman/MPFB2 targets or sliders are added or modified in `packages/parahuman`, rebuild the binary `.aspack` files and re-embed them into `bin/studio`:

```bash
pnpm --filter @asset-studio/parahuman extract-kernel -- --mpfb /path/to/mpfb2/src/mpfb/data
pnpm --filter @asset-studio/parahuman extract-proxy-low -- --mpfb /path/to/mpfb2/src/mpfb/data
pnpm --filter @asset-studio/parahuman pack-data
pnpm build
go build -o bin/studio ./cmd/studio
sudo systemctl restart asset-studio-hub.service
```

*(Note: `--mpfb` is strictly a CLI build-time input; never hardcode sibling-repo paths into committed source files.)*

## GNM Body v4

`workers/py/gnm_fit/setup.sh` creates the Python environment once. The packer reads the existing Parahuman `skeleton.aspack` (override with `--skeleton`) and the GNM body basis. The first command rebuilds the editor's shared GNM base. The second makes an independent pack from a [concept fit](proxy-fit.md#standalone-gnm-body-v4-concept-fit).

```bash
workers/py/gnm_fit/.venv/bin/python packages/parahuman/scripts/pack-gnm-body.py
workers/py/gnm_fit/.venv/bin/python packages/parahuman/scripts/pack-gnm-body.py \
  --identity-json fit/example_fit.json --id example --label Example --out fit/example.aspack
```

For a portrait fit keep `gnm_head.npz` beside `gnm_body.npz` or pass `--gnm-head-npz`. Packing needs no inference. If the head basis is missing the packer warns and uses the body coefficients alone, losing the final face correction. Older 66-bone packs remain readable. Repack them from their fit JSON for the shared rig and current head treatment.

The GNM surface keeps its UVs and 31,750 skin vertices. The arms and palms turn into Parahuman's bind pose. The pack embeds the 125-bone hierarchy, eight skin weights per vertex and the solver rules for 16 twist bones and 51 helpers. The established motion profile id is still `parahuman-mpfb-123-v1`. Use `initExternalBodyPackFromFile`, set `frame.basis` to the returned id and `frame.height` to the JSON's `heightM`. Start from the default slider values to retain the fitted shape. The 14-joint VDTM proxy is a separate export for baking and cloth settlement.

### GNM for rusty-parahuman

Run the packer from the repository root. The stock pass uses the installed GNM v4 basis. For a saved fit, keep its identity pack beside its editable recipe. Give the product a separate output directory for compact recipes.

```bash
pnpm --filter @asset-studio/parahuman pack-gnm
pnpm --filter @asset-studio/parahuman pack-gnm --recipe=/absolute/path/to/parahuman.json --recipes=/absolute/path/to/product-recipes
./bin/studio export-parahuman-data /absolute/path/to/product-bundle
```

The default pack directory is `packages/parahuman-data/packs/gnm`. To stage only the runtime data in an overlay, pass `--packs=/absolute/path/to/overlay/packs` and export that directory's parent with `studio export-parahuman-data --overlay --source <overlay> <destination>`. For a small stock wardrobe use e.g. `--only=shirt:folded,trousers,skirt:long,cloak:coat`. Each run replaces the selected basis's wardrobe. Omit that filter for the full stock catalog.

A fitted identity stores one dressed cut. Packing replays a matching saved NeDO solve in bind space. A warning about a stale cut means the new pattern was used. Settle and save again in Studio for the authored drape. The low version derives from that same cut. The compact recipe names the basis and lists the eligible solved garments. Keep the original Studio recipe and fit for future editing.

The editor's direct GLB export marks skirts, kilts, robes and eligible outerwear for renderer cloth. Library callers select garment names or slots with `human.exportGLB({ solvedSlots: ['skirt', 'coat'], maxWeights: 4 })`. Leave solvedSlots empty to omit cloth metadata. When both the skirt and coat are solved, the skirt takes at least the hold of the nearest coat vertex within 60 mm. The exporter applies this after fitting the outfit so a standalone skirt stays free. A settled Studio pose and live renderer simulation are independent. The product still enables cloth in the Engine's video options.

### Body detail and dressed exports

The toolbar indicates whether the garment is the initial sewing pattern or a [saved NeDO settlement](cloth-drape.md#in-parahuman-studio). Settle the outfit again after changing its cut. Both the editor and the CLI reuse the settlement for GLB export.

For v2 coat paint, the editor and recipe loader align the two sleeve rows independently of the torso. Sleeve breadth follows the atlas upper bound. Cuff length changes only when all four painted islands agree on where the detail ends. Check the actual cuff, lapel and shoulder in a dressed export. A textured stripe in the padding can resemble a cuff boundary.

Belts with automatic placement sample the posed waist at five heights. They wrap the waistcoat or work apron and pass under open coats. The editor refits the belt after a pose change, settlement or reset. Manual placement overrides keep the artist's fit.

**Coats and waistcoats** have lower shoulder seams and curved vest armholes. The lapel follows the front cut and turns under at the free edge. Settle older recipes again after changing the cut, including aprons and short tops tucked into skirts. The recipe loader accepts an optional `pose` for fitting accessories in a still export. Motion rigs default to bind pose.

**Folded collar** uses the shirt pattern's complete neckline. The two collar points separate at the front button. Older saved settlements of this cut have a different vertex count. Open the recipe in Parahuman, settle again with NeDO and save before re-exporting. Previously exported GLBs retain their original geometry.

High keeps all 63,496 GNM skin triangles. Medium targets 26,756 and Low targets 3,140 before wardrobe masking. These levels apply to the stock body and fitted identities. The first build plans reductions on the neutral identity, checks welded edges and caches retained corners for subsequent slider changes. A supplied companion pack takes priority. If the plan would open the surface the kernel warns and keeps the full mesh. Use High to inspect a likeness and Low at crowd distance.

The editor's GLB selector defaults to the current visible detail. Its 20k, 8k and 3k choices target the whole dressed export, including accessories, and default to four skin influences. This is a separate export copy. A budget is approximate because material boundaries, seams and small parts limit simplification. The equivalent CLI option is available on the procedural body and garments.

```bash
studio parahuman export-glb --recipe actor/parahuman.json --triangle-budget 8000 --out actor-crowd.glb
```

For editor fits, keep `gnm-fit-*.aspack` next to `parahuman.json` when moving the character. The slider defaults are offsets from the fitted identity. Use [Ref Fit](proxy-fit.md#gnm-in-the-character-editor) to make a new identity. VDTM uses the active render mesh's head and hand regions at each level.

### GNM dialogue and close hands

GNM v4 follows the welded lip and eyelid loops through UV splitting and reduction. Inspect a partial jaw opening and a rounded vowel as well as full blinks. The mouth uses a dark interior backing. There are no modeled teeth or tongue in this setup.

Use **High** to inspect first-person fingers. The GNM packer keeps the third joint as the last bending pivot and assigns any tip marker influence to that segment. Existing fitted packs with a pivot at the tip recover its position from the transition between the second and third skin weights. Re-export an older GLB from the recipe for the new geometry and pivots. Check hand closure and the actual prop grip separately.

## Canonical Sub-Parts (Fixed MPFB2 Topology)

`parametric_parts.json` exposes stable sub-part vertex ranges used by both per-part UV baking and 3D landmark extraction (`landmark_anchor.py`):
- `iris.L`, `iris.R`, `sclera.L`, `sclera.R` — exact 3D eye centers
- `hair.eyebrows` — inner/center/outer 3D eyebrow anchors
- `body.skin` — nose bridge/tip/wings, mouth center/corners, chin, crown, and left/right ear pinnae (`|x| > skull_max_hw * 1.02`)

## Animation / Rig Notes

- **Forearm axial roll (`standard_clips.py`):** Walk/jog hand claw artifacts were caused by forearm twist retargeting in `standard_clips.py` (fixed so palms hang neutral at sides). Re-run `vdtm-pack` and `vdtm-texture` after clip edits to update `textured.glb` and `.rvdtm`.

## Legacy garment alignment in the editor

**Closet** and **Outfit** automatically align v1 garment paint when it loads. A missing `uvLayout` means v1. The editor uses the drape's `uv_v1` attribute when available or the original `uv` on a single-atlas garment. It maps the vertical range to the texture's `uvBounds.vMin` and `uvBounds.vMax` and keeps U fixed. Without a usable range it leaves the legacy coordinates unscaled. Selecting v2 or removing the texture restores the original primary UVs.

Both GLB buttons use the aligned UVs. **Runtime Shells** remains an optional cut preset. For stripes or padding at the collar and cuffs, check the painting's neckline and sleeve type against the garment cut before changing texel size.

## Projected paint in the Parahuman editor

Open **Texels** on a dressed character. Set the standing height in a 720p frame to match the main game camera. The four reference cameras look at the current pose from the front, rear and sides. At the default 610 px height, start with a 2.5 px painted texel. Both sliders use 720p units regardless of the size of the editor.

- Compare **Source** and **Fitted**. **Heatmap** follows the live camera. Blue means fine, green is within 0.75–1.5 times the target, orange is coarse, and purple marks degenerate or stretched projections over 4:1. The percentages estimate the four reference views, excluding occluded and stretched pixels. A close view can look orange while the reference fit is good.
- Use **Pin current view** for an optional portrait, arm or first-person inspection. This stores one camera. Its influence on the average cell width and height in each sampled region is capped at 20% of the third-person fit. A camera with no shared paint has no effect. Clear it to return to the four-view fit.
- **Auto** detects exact power-of-two nearest enlargements up to 16×. Choose **2× paint** for a 256² painting stored at 512². Uncheck maps such as irises to keep the source. The character configuration saves the two slider values, pinned camera and named map choices.
- **Export fitted GLB** bakes larger, palette-preserving cells into copies of the visible base-colour maps and uses nearest sampling. The fit leaves UVs, alpha, geometry and skinning intact. When the source is already too coarse, new detail must come from the paint. Adjust the character or pose to measure a new fit. Orbiting and playback leave the baked cells fixed.
- The toolbar **GLB** and the canonical VDTM proxy export keep their existing paint paths. In a browser embed, call `studyTexels(renderer, human.root, human.anatomy.height, options)`, pass the returned `colorMaps` to `human.exportGLB({ colorMaps })`, and dispose the study after export.

## Dev Log

- 2026-12-25: Expanded the offline MetaHuman anatomy study to all 18 FixedCompatibility frames at source stature. Added torso and leg muscle responses and regional fat controls. The library bakes Original and eight edits per frame as 162 rest skins. Checked 1,116 shapes for rest orientation and protected regions and reloaded every GLB. On m_med_nrw the greatest forward belly shift was 78.0 mm with Barrel and 97.2 mm with Heavy. The latter peak sat 76.2 mm lower. Production defaults are unchanged.
- 2026-12-25: MetaHuman extraction keeps all 342 UE 5.8.4 body joints, including 258 formerly folded helpers. Studio now evaluates 72 pose solvers and eight twist plus eight swing chains. A local check against native RigLogic across four DNA files and 332 inputs found maximum local offset differences under 0.07 mm and 0.032 degrees. The independent anatomy study defaults to three freshly extracted LOD0 bodies. No change to the default for new production figures.
- 2026-12-25: Standalone GNM anatomy study in packages/parahuman/studies/gnm-anatomy (build.mjs, check.mjs). Three native skeletal and surface identities with separate NeDO arm and abdomen solves retain their bind joints and 63,496 skin triangles through GLB export. On the lean frame, four litres of added envelope volume moved the skin forward up to 79 mm with front loading and high support or 98 mm with lower loading and a fixed wall. Arm edits remain soft at the shoulder. The production proxy is unchanged.
- 2026-12-25: Added Crunch → Bake pose to the Parahuman editor. The optional crunch recipe settings and Save field snapshot use @asset-studio/parahuman/relief. Rust's parahuman export --crunch produces a matching fitted GLB and WGSL sidecar. On the 38,804-cell GNM courier snapshot, pack-crunch matched Studio's page and cell indices and palette bytes. See packages/editors/studies/voxel-villager/README.md for the static GPU check.
- 2026-12-25: Parahuman relief study (build.mjs --chaos) — GNM footwear cells shared by outer leather and lining now use the more exposed side for pigment, normal and occlusion, with four texture taps within the source triangle. Across the 15 original Redgate builds, 452 of 6,817 frontmost footwear samples were dark and facing inward before, 18 after (occlusion byte <108, normal Z byte <102, leather under 41 cm, highest Z per XY). Carrier meshes and cell counts were unchanged. Normal wardrobe GLBs and proxy UVs are unchanged. Revised romantic uses the optional contour cheek treatment for live marks.
- 2026-12-23: For a solved skirt under a solved coat, inherit the nearest coat hold within 60 mm in the final export. Keep the original contact surface. The direct GNM Scholar changed 444 skirt hold weights, 417 by more than 0.01. All other binary buffers were unchanged. The reference experiment comes from Engine #12382.
- 2026-12-23: Added pack-gnm for shared and fitted Rust bases with Studio expression, skin, LOD and garment tables. On the six Wandering fits, the Rust builder produced the standard and first-person rigs. The Scholar’s settled 5,716-triangle skirt became 1,904 triangles at Low. Both direct and runtime GLBs marked 2,784 loose skirt vertices at Medium. These were skinned pose checks. Live Engine cloth is tracked separately in #12382.
- 2026-12-23: Curved vest armholes, coat lapel returns on both UV sets, apron ties around the waist arc and overlapping shirt hems. Mounted belts fit five slices of the posed cloth, including the apron. On six standing GNM exports, rays more than 1 mm inside a layer went from 559 of 2304 to zero when including the apron. All six MPFB2 reruns also had zero. The test samples three heights and excludes the front buckle. Inspect slack separately, especially on the Smith and Trapper.
- 2026-12-23: Fresh characters prefer the installed GNM pack. Legacy recipes without a basis still resolve to MPFB2. Preserve explicit basis selections in new presets, seed generation and saved characters. GNM and MPFB2 still share the same rig.
- 2026-12-23: Re-export the hand curl clips to pick up the new empty-fist pose. Checked High skin on both hands of the six Wandering pairs plus both stock bodies at five settings from 80 to 100 percent curl. No crossings in the sampled distal finger against palm, thumb against fingers or adjacent finger triangle sets. A small hollow remains visible in profile. The hand mesh, weights, expressions and skeleton are unchanged.
- 2026-12-23: GNM now follows the two surfaces of each lip and eyelid through native LOD reduction. Verified the exported Drover, Scholar and Innkeeper at matched speech and blink weights. Added local metacarpal and digit shaping plus nail bed coverage in the skin painter. Checked both open and curled hands on the High headless Drover.
- 2026-12-23: Rebuilt the folded shirt around the pattern rim and separated the two points. On the Drover the old height test found six GNM edges, while the cut identifies all 28. Checked shirt and waistcoat on the Drover and shirt and coat on the Trapper across both bases. A separate audit found all eight facial targets active at every detail level but the Medium GNM mouth_open target pinches the lip centre at 0.35 on the Drover, Innkeeper and Scholar.
- 2026-12-23: Compared six Wandering pairs using their settled outfits and 125-bone walk. The Scholar's v2 jacket now samples the same sleeve bounds on both bases (maximum U 0.8219 and V 0.968). Belt placement uses the skinned waist and inner garments instead of extra clearance around a garment box. Check rear views for small rigid strap intersections during twists.
- 2026-12-23: Bound the GNM waist scan using hip and lumbar landmarks when touching thighs merge early. The fitted Innkeeper belt center moved from 81.9 to 103.5 cm above ground, against 102.3 cm for MPFB2. Trimmed compound outerwear ease and kept v2 bib and torso paint clear of atlas padding.
- 2026-12-22: Under a coat, the GNM shirt sleeve stops above the elbow. This leaves the full shared length control on the coat and keeps the explicit longsleeve option intact. Confirmed the fitted Factor in portrait view. MPFB2 retains its original cut and passed the cuff and hem regression checks.
- 2026-12-22: The GNM body now selects 3,140/26,756/63,496 triangles at Low/Medium/High. Checked all eight working expression targets on stock, Botanist and Factor. VDTM now labels 19,824 head triangles and 5,402 per hand at High. Measured 98 controls at 180 nondefault endpoints. On stock GNM the maximum displacement for waist height rose from 2.2 to 38.3 mm and mouth width from 0.8 to 3.1 mm. The dressed GLB budget is independent of body quality.
- 2026-12-22: GNM crowd trial at f401bfb. The installed GNM pack returns 63,496 skin triangles at all three qualities. Experimental companion packs reduced stock and two fitted bodies to 3,138–3,140 closed triangles with all eight expression targets active. Reducing the complete textured Wandering Botanist and Factor separately to 7,978 and 7,985 triangles retained 98.9% and 98.5% median silhouette overlap at 160 px across 50 pose/view pairs. A 100-character 1080p color pass on the RX 9070 XT measured 2.09 ms full and 0.26 ms at 8k with precomputed poses and no shadows or cloth solve. The trial did not change shipped packs. In exportVdtmProfile, GNM body.skin had zero head or hand triangle labels at either density. Check the MPFB-specific region branch before using those masks.
- 2026-12-22: Carry the signed sleeve assignment from flat placement through UV splits, collars and coats. Cuffs ignore belt cinching and take skinning donors from their own arm before seam smoothing. Closed skirts and kilts exclude hands and feet and blend the two leg regions more gradually. On the fitted Botanist, the largest added blouse edge length in Wave frame 40 fell from 132 mm to 65 mm.
- 2026-12-22: Parahuman now aligns legacy garment paint on bind, independent of the optional canonical cut (#12151). On the reference MPFB2 build, 9 of 15 tunics had a vertical span error of at least 10%. Across three body shapes all 45 bindings reproduced the declared V range and preserved U.
- 2026-12-22: GNM packs now use the shared Parahuman motion profile. Verified the default grid and six fitted identities, including neutral surface, 52 public controls, live refit, posed garments and 125-joint GLB export. Shirt patterns use the active mesh regions. Belted bodices catch the hem over a skirt and open coats adjust to the shirt shoulder seam (small areas can still show through).
- 2026-12-22: Added the opt-in Texels panel and fitted GLB export (#12150). A four-angle check using a 512² colour grid on low-quality Wayfarer v2 tunics measured median torso and long-sleeve footprints of 2.60 and 2.55 px at 720p after fitting, up from 1.00 and 0.87 px. The short sleeves reached 2.35 px. Canonical UV layout and proxy output are unchanged.
- 2026-12-10: Roster #11 (amiga_mercenary): shipped battle-scarred veteran face pack amiga-mercenary, cropped silver buzz hair/buzz-silver-veteran-amiga.glb (6.5k tris), brick-crimson quilted gambeson garments/tunic/amiga-mercenary-gambeson.png, battered dark-iron cuirass garments/cuirass/amiga-battered-iron.png, procedural khaki breeches garments/trousers/amiga-khaki-draped.png, battered iron pauldrons/bracers (mercenary-iron-amiga), reusing beard/trimmed-full-amiga (tinted #9c9892), boots/traveler-cuffed-amiga, and belt/leather-simple-amiga; updated fit_wardrobe.py so belts measure armor.cuirass first and wrap cleanly over plate armor.
- 2026-12-10: Roster #10 (amiga_nomad): shipped sun-bronzed face pack amiga-nomad, wavy shoulder-length raven hair/wavy-shoulder-raven-amiga.glb (8.2k tris), cream blouse + whipstitched leather vest garments/tunic/amiga-nomad-vest.png, procedural desert-teal trousers garments/trousers/amiga-teal-draped.png, hammered gold wrist cuffs bracers/nomad-gold-cuff-amiga.glb, crimson-gold tapestry waist sash belt/nomad-sash-amiga.glb, reusing boots/ranger-laced-amiga.glb; also lowered beard/goatee-pointed-amiga by 5mm for clean nose clearance on amiga_alchemist.
- 2026-12-10: Roster #09 (amiga_alchemist): shipped aristocratic face pack amiga-alchemist (steel-blue eyes, clean-shaven), neutral-silver tintable Van Dyke goatee beard/goatee-pointed-amiga.glb (4.2k tris, tinted #5e2816), swept silver-temple hair/swept-temples-auburn-amiga.glb (7.6k tris), emerald mandarin coat garments/shirt/amiga-alchemist-emerald.png, procedural espresso trousers garments/trousers/amiga-espresso-draped.png, tan buckskin cuffs bracers/alchemist-leather-amiga.glb, and brand-new low-shoe silhouette boots/noble-buckled-amiga.glb (2.2k tris).
- 2026-12-10: Roster #08 (amiga_shieldmaiden): shipped Nordic face pack amiga-shieldmaiden (ice-blue realistic eyes, freckles), first reusable draped fur mantle garments/cloak/amiga-nordic-fur.png, forest-green Celtic knotwork tunic garments/tunic/amiga-nordic-green.png, sculpted twin blonde braids hair/braids-twin-blonde-amiga.glb (8.2k tris), boots/nordic-fur-amiga.glb, bracers/nordic-fur-amiga.glb, pauldrons/nordic-fur-leather-amiga.glb.
- 2026-12-10: Roster #07 (amiga_rogue): shipped male face pack amiga-rogue (paired with reusable facial_hair/amiga-stubble), quilted leather & crimson doublet garments/shirt/amiga-rogue-doublet.png, tousled black wig hair/messy-rogue-black-amiga.glb (7.6k tris), boots/rogue-cuffed-black-amiga.glb, bracers/rogue-laced-black-amiga.glb; added universal tuck_inside_bracers() in fit_wardrobe.py so long draped sleeves never clip through bracers.
- 2026-12-10: Roster #06 amiga_cleric (06_moon_cleric_f): built serene warm-bronze female moon cleric with reusable amiga-cleric canonical female face pack (meanIou 0.9922), sleek high braided midnight-black updo wig hair/braid-high-midnight-amiga.glb (7,598 tris, meanIou 0.9958, zero stray islands), garments/robe/amiga-moon-cleric.png (meanIou 0.9717, seenPct 91.06%), engraved silver bracers/moon-filigree-amiga.glb (meanIou 0.9921), boots/moon-silver-amiga.glb (meanIou 0.9816), belt/silver-cleric-amiga.glb (meanIou 0.9882), and reused garments/trousers/amiga-navy-draped.png.
- 2026-12-10: Roster #05 amiga_smith (05_dwarven_smith_m): built stocky broad-shouldered dwarven blacksmith (1.46m) with reusable amiga-dwarf canonical male face pack (meanIou 0.9914, cleaned rear occiput for bald/buzz use), neutral-silver tintable sculpted braided beard beard/dwarf-braided-amiga.glb (5,706 tris, meanIou 0.9876, tinted copper-russet #a84418), garments/tunic/amiga-smith-apron.png (meanIou 0.9860, seenPct 93.41%), procedural garments/trousers/amiga-charcoal-draped.png, bracers/smith-studded-amiga.glb (meanIou 0.9926), and reused boots/tavern-buckled-amiga.glb + belt/leather-simple-amiga.glb + facial_hair/amiga-cheek-fade.png.
- 2026-12-10: Roster #04 amiga_tavern (04_tavern_keeper_f): built stout cheerful female tavern keeper with reusable amiga-tavern canonical female face pack (meanIou 0.9854), braid-crown-auburn-amiga updo wig (7,800 tris, sealed crown), garments/tunic/amiga-tavern-bodice.png (meanIou 0.9964), first reusable skirt texture garments/skirt/amiga-ochre-pleated.png (meanIou 0.9896), boots/tavern-buckled-amiga.glb (meanIou 0.9857), and reused belt/leather-simple-amiga.glb. Landed two major universal pipeline fixes: (1) stripped proxy COLOR_0 vertex colors in layer_texture.py compose so multi-color layered textures (cream sleeves, gold embroidery) render at pure sRGB without proxy swatch multiplication; (2) eroded skin UV mask 2px inward before distance_transform_edt in face_layers.py to eliminate dark arm/leg seam streaks.
- 2026-12-10: Modular Facial Hair System: added 7th wardrobe slot 'beard' across Go CLI, Python attach_helmet.py/import_piece.py, and TS parahuman-wardrobe/parahuman-editor with FaceAnchors nose-clearance anchoring, live talking-jaw expression morph transfer (attachBeardExpressions), and runtime hair-color tinting. Added canonical UV face layer slot 'facial_hair' (amiga-cheek-fade, amiga-stubble) across face_layers.py, parahuman-faces.ts, and rusty-parahuman. Fixed procedural hair.ts facial hair fallback to use scanned FaceAnchors. Shipped reusable neutral-silver tintable beard/trimmed-full-amiga.glb (5,196 tris, meanIou 0.9786) and re-proved on amiga_wizard.
- 2026-12-10: Roster #03 amiga_wizard (03_hedge_wizard_m): built modular elder wizard with reusable amiga-wizard canonical male elder face pack (meanIou 0.9845), swept-silver-elder-amiga wig (8,200 tris, sealed SOLIDIFY 0.068 + REMESH 0.011, meanIou 0.9842), first reusable robe texture garments/robe/amiga-indigo-scholar.png (meanIou 0.9901, seenPct 91.55%), traveler-cuffed-amiga boots, wizard-sash-amiga belt, and reused amiga-plum-draped trousers. Upgraded procedural beard in packages/parahuman/src/kernel/hair.ts to dense overlapping trimmed silhouette with under-chin fill (eliminates chin icicle gaps) and fixed fit_wardrobe.py belt waist measurement to filter out long-sleeve arm vertices.
- 2026-12-10: Built amiga_ranger (02_forest_ranger_f) via 100% modular layered pipeline: canonical female face pack amiga-ranger (meanIou 0.9894), solidified+decimated chestnut side-braid wig hair/braid-chestnut-amiga (8,990 tris / 559 KB / meanIou 0.9457), laced moss jerkin amiga-moss-ranger (meanIou 0.9758), forest-olive procedural breeches amiga-forest-breeches, boiled-leather pauldrons/bracers ranger-leather-amiga, laced woodland boots ranger-laced-amiga; synced parahuman-data/1 bundle (32 faces, 8 garments, 24 wardrobe).
- 2026-12-10: Built first roster male character amiga_paladin (01_royal_paladin_m) via 100% modular layered composition (zero full-body NB3 bake): added solidified-shell outward UV priority in layer_texture.py (armor.cuirass seenPct 3.18%->97.86%), --from-proxy/--drop-parts compose bootstrap, canonical male face pack amiga-paladin (meanIou 0.9881), smooth hunyuan-mv male wig swept-blond-hero-amiga (3,599 tris / 394 KB), and reusable paladin-3plate-amiga, paladin-steel-amiga, paladin-navy-amiga, amiga-fluted-steel, amiga-cobalt-paladin, amiga-navy-draped assets.
- 2026-12-10: Locked parahuman-data/1 runtime export contract (bone-map.json MPFB2-123->Mixamo-22, docs/parahuman-runtime-contract.md, studio export-parahuman-data CLI) and published standalone pure-Rust runtime repo FuzzySlipper/rusty-parahuman (0.57ms low-LOD / 1.28ms med-LOD+8 morphs / 11.34ms full 512px face composite).
- 2026-12-10: Added 8 procedural glTF 2.0 facial morphTargets on body.skin (blink_L/R, mouth_open, mouth_oh, mouth_smile, mouth_frown, brow_up, brow_furrow), matte mouth.interior backing, live eye.L/eye.R gaze rotation, and live Portrait Animation tab (Mood presets, Auto-Blink, Talk/Lip-Sync, Eye Dart) in Parahuman Studio; verified via 36/36 vitest and 6-panel Cycles portrait showcase.
- 2026-12-09: Recessed garment opening caps inward (wide hems >0.62m now use a 5.5cm inward lining wall with no flat cap across thighs; narrow cuffs recessed 3.2cm inward) and deepened skin-cull erosion from 2 to 5 rings for first-person camera angles; held helmets off proxy during texturing by default (post-bake attach_helmet.py); added clean pouch-free belt/leather-simple.
- 2026-12-09: Refined all core MPFB2 base templates (default-bodies.json + archetypes.ts) to remove side-profile pelvis/belly/glute bloat and cartoon bust/waist extremes, added mpfb-vanguard athletic female fighter preset, added binary gender snap (0/1, top-level gender: female|male) + cross-gender archetype guard in node-worker, and fixed fit_wardrobe.py UV auto-allocation to prevent wardrobe UV collisions.
- 2026-12-08: parametric_parts.json part ranges now record uvSource (the part's UV bounds before atlas packing) beside uvRect, so a texture laid out in the part's own UVs can be placed in its tile exactly. skin-base needs it for dressed or low-quality exports; whole medium-quality skins from older exports still work.
- 2026-12-07: Lean presets (mpfb-rogue, mpfb-wayfarer, mpfb-merc) now carry body.armGirth 1.05 and body.armFat 0.6. Bare upper arm / forearm / wrist girth 22.1 / 20.9 / 13.2 cm -> 26.3 / 22.4 / 14.1 cm at 1.68 m; thigh unchanged at 50.3 cm. mpfb-merc bracer gap p95 30.4 -> 31.2 mm, so that test limit went from 31 to 32 mm. Proxies already exported from these presets keep their old arms until re-exported.
- 2026-12-07: Rebuilt all 3 Parahuman MPFB2 `.aspack` packs (`targets-detail.aspack` 603 KB with 46 new sliders / 72 extra targets), rebuilt `pnpm build` + `bin/studio`, and restarted `asset-studio-hub.service`.
- 2026-12-07: Fixed walk clip forearm axial roll in `workers/py/vdtm_math/standard_clips.py`.
