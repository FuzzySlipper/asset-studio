# Parahuman Product Overlays, Open Wardrobe Slots & Open-Front Silhouettes

Product repos (such as `rusty-wandering` or `rusty-dagger`) can author era- and game-specific clothing, hats, accessories, garment textures, and face layers in their own repo without modifying `asset-studio/packages/parahuman-data` or writing bespoke slot code.

## 1. Product Overlay Packs (`parahuman-overlay/1`)

A product overlay directory uses the same folder layout as `packages/parahuman-data` without requiring `bone-map.json` or the base MPFB `.aspack` packs:

```text
<product-repo>/assets/parahuman/
  manifest.json            # schema: "parahuman-overlay/1"
  wardrobe/
    index.json             # schema: "parahuman-wardrobe-index/1"
    hat/slouch-felt.glb
    hat/slouch-felt.json
    neck/red-kerchief.glb
    neck/red-kerchief.json
    pack/surveyor-pack.glb
    pack/surveyor-pack.json
  garments/
    index.json
    coat/1840s-frock-coat.png
    waistcoat/wool-vest.png
    apron/canvas-apron.png
  faces/
    index.json
```

### Authoring & Exporting Product Overlays

```bash
# Import or generate a piece directly into a product overlay directory
./bin/studio wardrobe import \
  --wardrobe-dir ../my-game/assets/parahuman/wardrobe \
  --src slouch_hat.glb --slot hat --id slouch-felt

# List or apply pieces across base + one or more product overlays (later overlay wins on slot/id)
./bin/studio wardrobe list --overlay ../my-game/assets/parahuman/wardrobe --json
./bin/studio wardrobe apply workspace/characters/frontier_surveyor \
  --overlay ../my-game/assets/parahuman/wardrobe \
  --hat slouch-felt --neck red-kerchief --pack surveyor-pack --slot holster=leather-holster

# Package the product overlay with SHA-256 manifest
./bin/studio export-parahuman-data ../my-game/dist/parahuman-overlay \
  --source ../my-game/assets/parahuman --overlay --json
```

In `@asset-studio/editors`, pass `wardrobeOverlayUrls: ['/game-overlay/wardrobe']` to `mountParahumanEditor` (or call `fetchMergedWardrobeIndex([baseUrl, ...overlayUrls])`).

## 2. Open Wardrobe Slots & Declarative `attach`

Any lowercase slug (`^[a-z0-9][a-z0-9_-]{0,47}$`) is a valid wardrobe slot. Specialized deforming fitters remain for `boots`, `bracers`, `belt`, `pauldrons`, `beard`, and `hair`; all other slots mount via the generic `bone-box` fitter driven by `attach` metadata in `<slot>/<id>.json` (with built-in box presets for `hat`, `neck`, `pack`, `satchel`, `bandolier`, and `eyewear`):

```json
{
  "schema": "parahuman-wardrobe-piece/1",
  "id": "slouch-felt",
  "slot": "hat",
  "file": "hat/slouch-felt.glb",
  "mirror": false,
  "fit": {
    "rotDeg": [0, 0, 0],
    "scaleMult": [1.04, 1.04, 1.04],
    "offsetM": [0, 0, 0]
  },
  "attach": {
    "mode": "bone-box",
    "bone": "head",
    "boxMinM": [-0.145, 0.075, -0.155],
    "boxMaxM": [0.145, 0.245, 0.155],
    "hairPolicy": "tuck-crown",
    "tuckCrownYM": 0.095,
    "tuckCrownScale": 0.78,
    "hidesSlots": [],
    "hideProcedural": []
  }
}
```

### Headwear `hairPolicy`
- `"hide"` — hides hair completely (default for `helmet`).
- `"keep"` — leaves hair completely untouched (for crowns, headbands, kerchiefs).
- `"tuck-crown"` — default for `hat`: smoothly compresses hair vertices above `head.y + tuckCrownYM * heightScale` radially inward and slightly downward so hair frames the ears, cheeks, and nape underneath brims/bonnets/caps with zero crown poke-through.

## 3. Open-Front Outerwear & Folded Collar Patterns

In `@asset-studio/parahuman` and `packs/garments.aspack`:
- `outfit.cloak`: adds **`coat`** (open-front sleeved frock coat / duster / jacket with 3D folded collar & turned-back lapels), **`waistcoat`** (sleeveless open-front vest), and **`apron`** (front chest bib + work skirt + neck halter loop & back waist tie band), all stacked over inner `shirt`/`tunic`/`trousers` via `BodyField.addLayer`.
- `outfit.waistcoat`: a buttoned waistcoat (`single` or `double`) worn over the shirt and under any of the above, with its own colour, lapels and buttons.
- `outfit.outerThickness` and `outfit.clothThickness`: thickness in millimetres of the outerwear and of the clothes under it. Edges are closed and lie on the layer below. 0 (the default) keeps thin sheets.
- `outfit.bracers`, `outfit.shoulderGuards`, `outfit.kneeGuards`, `outfit.shinGuards`: `none` (default), `smooth` or `plated`. Guards grown from the body, which bend with it and hold the clothes down under them. One of these takes the place of the bracers, pauldrons or greaves of `outfit.armor`.
- `outfit.guardThickness` (4 to 35 mm), `outfit.guardStiffness` (0 bends with the skin, 1 moves as one piece as far as the joint allows), `outfit.guardFinish` (`composite`, `leather`, `metal`) and `outfit.guardColor` apply to all guards.
- `outfit.shoes`: `laced-boots`, `elastic-boots`, `button-boots`, `tall-boots` and `low-shoes` are made on a last formed from the figure's own foot, with sole, heel, laces, buttons and stitching as parts of their own (`garment.boots`, `.lining`, `.sole`, `.laces`, `.stitching`, `.buttons`). A pair is about 6 to 7 thousand triangles at `low` quality, 13 to 17 thousand at `medium` and 30 to 37 thousand at `high`. Skin inside a shoe is not drawn. `sneakers`, `boots` and `riding-boots` are the older simple footwear. Picking one of the new styles in the editor sets `outfit.shoeColor` to brown leather (`#5a3a24`) if it is still the pale default. The default itself is unchanged, so a recipe written by hand or in code should name its colour.
- `outfit.toeShape` (`style`, `round`, `square`, `pointed`), `outfit.toeCap` (`style`, `none`, `plain`), `outfit.heelHeight` (0 to 2 times the usual), `outfit.bootHeight`, `outfit.bootFlare`, `outfit.bootCuff` (`none`, `turned`, by `outfit.bootCuffHeight`), `outfit.soleColor` and `outfit.laceColor` (laces, elastic and socks) shape and colour these. `outfit.trouserLegs` (`style`, `over`, `tucked`) hangs trousers over them or tucks them in.
- `outfit.hat`: `top-hat`, `wide-brim`, `bowler` or `slouch`, formed on the figure's own head. [Making a hat](hats.md) explains how to add another. Its parts are `garment.hat`, `.band` and `.lining`, exported as part `hat`. `outfit.hatCrown` and `outfit.hatBrim` scale its height and brim, `outfit.hatColor` and `outfit.hatBandColor` colour it. Grown hair makes room for it, simple hair and wardrobe wigs are pressed flat under it, and a wardrobe `hat` or `helmet` replaces it. Up to 3 thousand triangles at `medium`.
- `style.hairStyle`: `short`, `side-parted` and `low-bun` grow from the figure's own scalp lock by lock (`hair.main`, with the soft hairline in `hair.scalp`, which is transparent). `style.hairPart`, `style.hairLength`, `style.hairVolume`, `style.hairWave` and `style.hairRecede` shape them. About 3 to 6 thousand triangles at `low`, 5 to 14 thousand at `medium` and 12 to 35 thousand at `high`. They move with the head only, so they end above the collar. `buzz` and `crop` are the older simple caps.
- Long hair: `loose`, `one-braid` and `two-braids` also grow from the scalp, then fall over whatever the figure wears: shirt, collar, coat, waistcoat, guards or cloak. `style.hairFall` puts them behind or over the shoulders. Braids add a tie (`hair.tie`). They follow the head at the top and the cloth's bones lower down, and are laid again after a cloth settle. About 6 to 8 thousand triangles at `low`, 13 to 18 thousand at `medium` and 30 to 43 thousand at `high`. They do not sway, and they do not see clothes mounted as wardrobe GLBs. Ringlets are still a wardrobe wig.
- Preview cover: `createHuman({ previewWear: true })` or `human.setPreviewWear(true)` draws a plain top and shorts on skin the figure's own clothes leave bare. It is drawn by the skin shader, so saved characters, GLBs and painted textures never contain it. It is off by default in the library, on in the Parahuman editor (the **Cover** button) and always on in Motion Studio. Mannequins do not need it and do not show it.
- `outfit.neckline`: adds **`folded`** (3D stand-up + turned-down folded collar on shirts and tunics).

## 4. Cross-Basis Procedural Fantasy Parts & Surface-Anchored Slots

All anatomical fantasy parts work identically across **GNM Body v4** (`frame.basis = 'gnm'`), **MetaHuman** (`frame.basis = 'metahuman'`), and **MPFB2** (`frame.basis = 'mpfb'`) via `measureFantasyAnchors(morph, boneNames)`:

- **Tusks & fangs (`head.tusks`, `fantasy.tuskStyle`)**: `orc-lower`, `boar-curved`, `upper-fangs`, and `sabre`, seated directly on measured canine lip sockets with jaw-hinged `mouth_open`/`mouth_oh`/`mouth_smile`/`mouth_frown` morph targets.
- **Horns & antlers (`fantasy.horns`, `fantasy.hornSize`, `fantasy.hornColor`)**: `devil`, `oni`, `ram`, `swept`, and `antlers`, rooted on `readSkull(morph)` with keratin ridges and scalp-hair root exclusion (`getHornExclusions` -> `scalp-hair.ts`).
- **Articulated wings (`fantasy.wings`, `fantasy.wingSpan`, `fantasy.wingFold`, `fantasy.wingColor`)**: `bat`, `feathered`, `fairy`, and `bone`, seated flush to measured scapular back skin (attaching to `spine_05` on MetaHuman 342-bone rigs and `spine_04` on GNM/MPFB) with an optional 7-bone `wing_root`/`wing_01..03_l/r` unified chain appended only when active.
- **Gravity-settled tail (`fantasy.tail`, `fantasy.tailLength`, `fantasy.tailThickness`, `fantasy.tailColor`)**: `demon`, `reptile`, `feline`, and `tufted`, seated flush to measured sacral back skin (eliminating pelvis-bone Z burial on GNM and MetaHuman) with ground clearance and an optional 5-bone `tail_01..05` chain appended only when active.
- **Non-bipedal lower bodies (`fantasy.lowerBody`, `fantasy.lowerBodyLength`, `fantasy.lowerBodyColor`, `fantasy.lowerBodyAccent`)**: `serpent` (naga/lamia: 10-bone `coil_01..10` S-coil with ventral belly scutes and waist scale collar) and `arachnid` (drider: 27-bone `spider_body` + `spider_abdomen_01..02` + 8× `coxa/femur/tibia` legs with carapace, chelicerae, and dorsal chevrons). Cleanly strips leg/foot skin regions (`7..10`), scrubs residual lower-limb weights onto `pelvis`, collars onto the 24-bin measured waist contour, suppresses lower garments/boots, drives velocity-aware slither and alternating-tetrapod scuttle via `human.updateFantasyMotion(t, { speed, turnRate })`, and bakes looping `AnimationClip`s via `human.bakeFantasyClip(...)`.
- **Skin-tone matching & wardrobe override**: `fantasy.skinMatch` (`'skin'` | `'custom'`) synchronizes wings/tail with `style.skinTone`; equipping modular wardrobe GLBs in `wings`, `tail`, `horns`, or `tusks` surface-anchors them with the same anchors and automatically hides the matching procedural meshes.
- **Custom non-human head replacement (`slot: 'head'` / `human.setHeadReplaced`)**: replaces the human head (`region 1`, eyes/mouth/hair/tusks/horns) while preserving the human neck (`region 2`) intact (`attach.cutNeck: true` optionally trims the neck if the GLB includes its own). Anchors isotropically onto the measured `anchors.neck.topCenter` socket so long snouts, mandibles, and crests keep authored proportions without skull-box squashing, inherits `style.skinTone` (respecting `material.userData.noTint` on eyes/horns/teeth), preserves and drives glTF facial morphs (or synthesizes a hinged `mouth_open`/`mouth_oh` morph via `attach.jawPivotFrac`), and wires pre-skinned `jaw`/`mandible_l/r` bones to expressions and `antenna_*`/`frill_*` bones to secondary motion.
- **Visual proof sheet**: `node packages/editors/studies/fantasy-sheet/sheet.mjs --mode head|full|lower|head-replace --basis gnm,metahuman [--paint]` renders multi-angle GNM & MetaHuman verification sheets with no server required.
