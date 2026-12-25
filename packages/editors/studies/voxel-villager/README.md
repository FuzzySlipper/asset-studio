# Parahuman voxel clothing, paint and motion study

The innkeeper is a standalone WebGL 2 experiment. It uses the editor's recipe loader, shared Parahuman catalogs and Motion retargeter. The Studio application and its character export formats are unchanged.

## Build and view

From the repository root, use the installed workspace dependencies and built Parahuman and Motion packages. The bake needs the local MPFB packs, wardrobe GLBs, `packages/motion-data/packs/mixamo/walking-gentle.glb` and Playwright with Chromium. If Playwright lives outside the workspace, set `PLAYWRIGHT_MODULE` to its Node package directory. Place the stock GNM Body v4 pack at `packages/parahuman-data/packs/bases/gnm.aspack` for the three-body comparison. Without it the study offers the MPFB2 control.

```sh
pnpm exec tsc -p packages/editors/studies/voxel-villager
node packages/editors/studies/voxel-villager/build.mjs /tmp/innkeeper.html
```

An optional second argument names a local 16×9 PNG for the Ruins view. Open the resulting HTML in a WebGL 2 browser with gzip decompression support. All data is embedded. The character and floor shadow move over a fixed still in Ruins. Background geometry cannot occlude or illuminate her.

## Comparisons

- **Paint** shows the original color, short shadow lines, and the same lines with VGA-inspired colors. The hand-drawn facial marks in `paint.ts` are registered to the two eye landmarks. Marks along the sleeve, hair and hem follow the sampled material boundaries, shape and pigment. The shader applies the live light after blending the paint. Set **Paint strength** to zero to check the original or to about 70% for subtler accents.
- **Outfits** opens a side view of the same tuned GNM body. **Belted** keeps the original fitted belt. **No belt** removes the leather accessory and sets `outfit.belt` to `none` before the pattern solve. **Waist-length** uses the same unbelted solve, shortens and shapes the bodice, and turns the top of the skirt under it. This last adjustment in `tailored.ts` is specific to this study. It leaves the body and skirt length alone.
- **Bodies** keeps the camera framing, wardrobe, pose controls and mixed lighting consistent. MPFB2 uses `villager.json`. The center switches only the basis to GNM. The rightmost model applies the slider and garment adjustments in `gnm.json` to the same recipe. Each body gets its own fitted garments and walk.
- **Lighting** uses one geometry pass for the three columns. B interpolates the posed mesh normals at the sampled surface, filters them among similarly oriented cells within each material and assigns one normal per cell. Skin and eyes use B throughout.
- **Mix** blends the cell normal with the deformed face normal. The starting weights are 12% on cloth, 27% on hair and 35% on leather. The direct diffuse ramp has five intervals with softened transitions. Set all four Mix sliders to zero to reproduce B.
- **C** keeps the earlier crisp treatment on the outfit with about 37% geometric normal influence on cloth, 45% on hair and 58% on leather. It rounds direct diffuse light toward a three-interval ramp. Paint colors, ambient illumination and reflections remain continuous.
- **Uniform** uses 15 mm cells. **Adaptive** uses 3.75 mm across the face, 7.5 mm around the hair, hands, lacing and belt, and 15 mm on broad surfaces. The painted eye pattern follows each model's eye landmarks. The eye accents and blush only appear on the fine grid.

Drag to orbit, select a heading to isolate a column, or sweep the light. Select a single outfit and switch to **Paint** to see the treatments on that cut. Use **Play walk** to loop a stride in place. Drag the frame slider to pause and inspect a pose. **Stand** returns to the standing pose.

## Motion and limits

The bake samples once in the portrait pose. It projects skin weights from the dressed surface to the cells and captures bone transforms relative to that pose. Motion Studio retargets Walking Gentle to each body at 30 Hz. The study loops 31 frames starting at frame 37 and subtracts linear forward travel. The shell rotates its normals with the skeleton and shares matching corners within a material. This keeps the same cells and paint through the stride.

The boots blend ankle and shin motion. The skirt mixes hip and thigh motion with separate front and back panels that follow the passing knees. The study omits upper leg cells under the opaque skirt and grounds the lowest point of the moving shell. These are approximations for this outfit. The walk does not simulate cloth, solve terrain contact or animate facial expressions. The paint corrections, grid regions and skirt weights are specific to this villager.

## Surface relief on an ordinary mesh

The second viewer uses the waist-length GNM innkeeper, the same 31 walk frames and 72% VGA paint. Install the GNM pack as above. From the repository root, build the comparison and optionally time the current renderer against that embedded model. Pass a backdrop after the HTML path for the Ruins view.

```sh
node packages/editors/studies/voxel-villager/build.mjs --relief /tmp/relief.html
node packages/editors/studies/voxel-villager/relief/measure.mjs /tmp/relief.html --vulkan
```

**Voxel size** keeps real steps and reprojects the fine paint onto two coarser meshes. **Shaders** compares three ways to put the same paint on an ordinary skinned mesh. **Mesh detail** holds the shader fixed while changing the triangle count. In **Overview**, try rotating past the hair and nose with the light sweeping. Drag **Envelope lift** to zero to compare the two traced paths with identical coverage.

- **Fixed paint** looks up pigment along a dominant surface axis. The view never shifts the sample. This is the cheapest option but can stretch detail across curved features.
- **Surface trace** follows a short camera ray through the paint, bounded by the original mesh outline. The apparent relief changes as the head turns. The silhouette and depth stay on the mesh.
- **Outer envelope** uses the same vertices and indices. The vertex shader pushes selected regions outward by up to 0.82 local cells at the default setting. The fragment shader can discard empty space and write the hit depth there. This lets the hair and hem break the outline. The opening of the shirt stays close to the body.

The idea comes from [Daniel Schroeder's voxel displacement work](https://blog.danielschroeder.me/blog/voxel-displacement-modernizing-retro-3d/) and the expanded surface in Rusty Dagger's `exterior-extrude.wgsl`. A single height per texel would be awkward around overlapping hair, clothes and limbs. This study stores pigment, ambient occlusion, material and the original GNM normal per painted cell, indexed by a sparse 3D texture in the portrait pose. The rig carries the sample coordinates through the walk. Rays visit at most 24 fine cells. The three lookup textures total 3,208,928 bytes for this look, excluding geometry, animation and shadow data. The HTML also includes the reference voxel meshes and all detail levels for comparison.

**Original GNM normals** uses the smooth source surface sampled before any voxel neighbor filtering. **Reduced mesh normals** lights from the moving simplified mesh. Skin and eyes use only the chosen form normal. The traced paths retain a small contribution from the hit face for cloth, hair and leather. The real voxel control keeps the earlier filtered normals. All methods share a 512×512 shadow from the medium smooth mesh, so the projected steps cast no individual shadows.

### One-actor measurements, 2026-12-24

Chromium WebGL 2 on Radeon RX 9070 XT, ANGLE Vulkan/RADV, one method at a time at 600×800. Times are medians in milliseconds across 31 changing frames after eight warmups per view. Counts describe the main character pass. Timings include the 12,123-triangle shadow pass each frame and the floor in the full-body view.

| Method | Triangles | Vertex slots | JS draw, body | GPU, body | GPU, portrait |
| --- | ---: | ---: | ---: | ---: | ---: |
| Full voxels | 261,556 | 389,112 | 21.3 | 0.850 | 0.879 |
| 7.5 mm minimum | 157,744 | 242,256 | 17.1 | 0.846 | 0.816 |
| 15 mm voxels | 73,984 | 117,120 | 8.7 | 0.504 | 0.523 |
| Fixed paint | 12,123 | 6,180 | 0.6 | 0.127 | 0.149 |
| Surface trace | 12,123 | 6,180 | 0.5 | 0.235 | 0.268 |
| Outer envelope, high | 30,886 | 15,634 | 0.6 | 0.332 | 0.348 |
| Outer envelope, medium | 12,123 | 6,180 | 0.5 | 0.243 | 0.295 |
| Outer envelope, low | 4,781 | 2,472 | 0.4 | 0.191 | 0.268 |

Check the reported device and GPU sample count. Omit `--vulkan` for Chromium's default backend. GPU times require `EXT_disjoint_timer_query_webgl2`. JS draw measures elapsed time around draw submission and can overlap GPU work. The real voxel versions pose and upload data on the CPU. The regular meshes use preloaded GPU joint transforms. The JS difference includes that change. Coarse voxels also pay for tracing the fine paint.

This is an orthographic single-actor study. Watch for occasional edge gaps or misplaced colors at grazing angles around fingers and the neckline, especially on the low mesh. The fit, 16-bit cell indices and portrait texture are specific to this look. The test does not cover crowds, animated expressions or independently moving garments.

## Walking portraits and expression paint

Build the Parahuman package first so the browser bundle can import `@asset-studio/parahuman/relief`. The viewer uses the same local catalogs and Playwright setup as the other comparisons. The default cast needs the GNM Body v4 pack.

```sh
pnpm --filter @asset-studio/parahuman build
node packages/editors/studies/voxel-villager/build.mjs --faces /tmp/portraits.html
```

To use your own characters, pass one or more ordinary Parahuman recipe JSON paths after the output. The optional `name` field sets the label. The examples are [alchemist.json](expressions/alchemist.json) and [courier.json](expressions/courier.json).

```sh
node packages/editors/studies/voxel-villager/build.mjs --faces /tmp/mine.html ./first.json ./second.json
```

**Lineup** shows the walkers on a common timeline with different stride phases, expressions and glances. Select a name to isolate one walker. **Stride + face** pairs the full body with a tracking portrait of the same instant. The camera follows most of the head translation but leaves the rotation visible.

- The 10.4-second loop plays automatically unless the browser requests reduced motion. Drag the timeline to pause and inspect a pose, or play at 0.25× for a slow look at the eyes.
- Switch **Walk**, **Look around** and **Expressions** independently. **In sync** puts everyone on the innkeeper's timing and gaze track. Turn off **Walk** and **Look around** for the standing comparison.
- Choosing an expression holds it through the stride. **Pose controls** offers eight facial weights, head turn, nod and horizontal and vertical gaze. Moving a slider takes over that group of controls. Re-enable its motion button to resume the performance.

Each mesh uses its own retargeted Walking Gentle clip. The GPU interpolates between 31 sampled poses for each stride. Facial morphs move the surface before skinning. The relief ray returns to the neutral lattice while the pigment follows the expressed head. Hair and the rest of the outfit use separate ray hits, so a curl turning away from the shoulder leaves the shirt paint behind.

The [gaze tracks](expressions/glance.ts) start the eyes 85 ms before a head turn. The eyes counter-rotate as the neck and head take up the angle. The iris and catchlight move together in whole cells and the lid masks both. The [stride sampler](expressions/stride.ts) rotates the neck and head about their animated joints. It also samples the bottom corners of the shoe cells, estimates ground speed during foot contact, and applies a small swing clearance for the captured stride.

**Paint transfer** shows three treatments on the same moving face. Try the alchemist's frown, then the courier's wink.

- **Innkeeper stamp** projects the old smile and eye artwork using the spacing of the eyes. On the alchemist, the mouth marks land under his nose.
- **Fitted at rest** measures the current identity once and carries the neutral marks along with the mesh. This works well for a modest change of expression. A closing eyelid can still carry iris pixels.
- **Live paint** updates a 64×64 RGBA layer from the same weights as the eight Parahuman morph targets. Each lid clips its own iris and glint. The lip line, dark opening, cheek folds and brow marks change with the performance. The shader applies direct light after reading the pigment.

| GNM recipe | Eye line to lip seam | Surface cells | Preview triangles | Preview vertices |
| --- | ---: | ---: | ---: | ---: |
| Innkeeper | 70.6 mm | 41,592 | 12,362 | 6,271 |
| Alchemist | 93.0 mm | 58,826 | 13,520 | 6,813 |
| Courier | 63.1 mm | 43,551 | 12,930 | 6,515 |

### Reusing a bake

```ts
import { bakeRelief, reliefMaps, paintExpression } from '@asset-studio/parahuman/relief';

const field = bakeRelief(human);
const maps = reliefMaps(field);
const marks = paintExpression(field.face, human.getExpressions());
// Reuse the same 16 KiB layer after changing the expression or gaze.
paintExpression(field.face, human.getExpressions(), marks, human.getEyeLook());
```

Bake a dressed, visible human in a standing pose with a relaxed jaw. The sampler temporarily zeroes expression weights and restores them. It fits the fine grid to the face, intermediate detail to the head, wrists and waist, and larger cells to broad surfaces. Each occupied cell records its unlit color, source normal, occlusion and material. A 4³ brick lookup selects 16- or 32-bit IDs based on the occupied cell count. Reuse the field for expression changes. Rebuild it when the underlying body, wardrobe or painted textures change.

**Save bake** downloads a gzip-compressed JSON array of `{name, field}` entries for the selected look or the lineup. Each field contains the neutral surface rows and the measurements for regenerating expression marks. The HTML separately embeds the reduced mesh and sparse morph offsets. [The bake adapter](expressions/bake.ts) and [WebGL renderer](expressions/stage.ts) show how to connect them. The original control retains its fitted hem and petrol-blue tunic. Neither new recipe uses those adjustments.

The walk runs in place over a moving test floor. The foot correction assumes this clip's heel-strike timing. Skirts use the earlier two-panel approximation and hair follows the head without collision simulation. Small paint changes at the lips and eyes can step visibly in close or oblique views. The mouth interior, glints and teeth are stylized marks. The data download excludes the rig, mesh and animation clips. The ordinary GLB export and Rusty Engine are unchanged.

## Lighting calibration

Use the same dependencies, recipes and walk as the portrait viewer. From the repository root, build a viewer that opens paused on the lighting comparison.

```sh
node packages/editors/studies/voxel-villager/build.mjs --calibrate /tmp/lighting.html
```

This accepts the same optional recipe paths as `--faces`. Both builds include the **Lighting** tab. The regular walking viewer still opens on the original lighting. The calibration build opens on the innkeeper at 2.85 seconds, with lighting from the side.

1. Choose **Three approaches** and **Waist** to compare softening the outfit, adjusting both sides, and increasing skin contrast. Use **Increase skin** or **Soften outfit** to keep one side fixed.
2. Switch to **Portrait** and **Isolate effects** to see each lighting control by itself. **Voxel faces only** shows how high facet weights can create thin stripes on a cheek. **Face only** holds the body, hair and outfit settings fixed.
3. Select **Face**, **Body skin**, **Cloth**, **Hair** or **Leather**. Each column has its own preset, editable sliders and reset button. An asterisk indicates an edit. **Extras** changes the number of skin and outfit steps, protection of painted facial marks and the strength of the extra clothing, hair and leather tint.
4. Play the loop or sweep the sun. Each column uses the same camera, pose, shadow, live paint and time. Click a heading to isolate it and click again to return. Use **Lineup** to try one column on every actor, or **Stride + face** to compare at two distances.
5. **Save settings** exports all three columns in the active comparison as JSON. **Load settings** restores them into a separate group. Switching groups keeps edits for the current session. **Save bake** still exports the underlying character data separately.

The controls are independent percentages. **Facets** blends the sampled form normal toward the side of the voxel hit by the ray. **Planes** rounds the original normal components to the nearest half unit, normalizes that direction and blends the change into the surface before the rig rotates it. Neighboring cells can then read as a single patch of light as the character turns. **Bands** mixes in a stepped diffuse ramp with soft transitions. Fewer steps give wider bands. The shader blends the face and body settings across the jaw. The iris, catchlight and mouth interior keep their original response.

The [Balanced preset](expressions/lighting.ts) uses five light steps for both groups, 75% protection on the facial marks and 78% outfit tint. It keeps the adaptive cell sizes, pigment detail and silhouettes from the original bake.

| Region | Facets | Planes | Bands |
| --- | ---: | ---: | ---: |
| Face | 7% | 48% | 48% |
| Body skin | 14% | 58% | 60% |
| Cloth | 10% | 0% | 65% |
| Hair | 19% | 0% | 65% |
| Leather | 24% | 0% | 68% |

## Art direction on the innkeeper

Use the same local packs as the walking portrait viewer. From the repository root, build the standalone study with the registered innkeeper artwork.

```sh
pnpm --filter @asset-studio/parahuman build
node packages/editors/studies/voxel-villager/build.mjs --styles /tmp/innkeeper.html
```

This experiment is fitted to the innkeeper. Use `--faces` or `--calibrate` for arbitrary recipes.

- **Pipeline** compares the original textured GNM mesh, the selected material on that mesh, and the reduced mesh with relief, live face paint and the selected lighting. The original already includes a custom waist-length cut, petrol-blue recoloring and pixel-painted wardrobe textures. **Original** shows two panels since the two source views would be identical.
- **Materials** compares any three finishes. Toggle **Source** and **Crunch** at a fixed time to judge what survives the bake. **Paint mix** blends each finish with the original material. Try 60% on Expressionist.
- **Geometry** keeps the finish and performance fixed. Rounded uses the existing recipe. Angular changes the brow, cheeks, chin, jaw and nose before draping and rigging. Faceted simplifies the angular mesh and computes triangle normals before sampling the field. It pins the eyelid region to stop the cornea breaking through a large triangle during a blink.
- **Lighting** uses the existing calibration groups. Select a heading to carry that column into the other views. **Stride + face** shows one instant from two cameras. Models share the same motion timing throughout the style study.

| Geometry | Dressed source triangles | Relief carrier triangles | Paint cells |
| --- | ---: | ---: | ---: |
| Rounded | 79,598 | 12,362 | 41,592 |
| Angular | 79,404 | 12,362 | 42,596 |
| Faceted | 13,882 | 10,072 | 41,529 |

### Where the color comes from

The [guide](styles/plates/guide.webp) shows the posed source in three orthographic views under even light. The built-in ImageGen tool painted four reference sheets over this render. [The prompt set](styles/plates/prompts.json) pairs the shared instructions with each individual treatment. The cel control uses a flat material palette and stepped shading directly in the viewer.

The [material shader](styles/paint.ts) samples the original UV maps and projects these sheets onto the resting surface. The eye positions and lip seam align the portrait on both head shapes. The dense mesh keeps the real iris and pupil geometry. The relief version samples unlit pigment at each cell center and caches one color table per material and shape. Ink needs wider strokes to survive that sampling. The cheek hatching is reinforced in the cell bake. The face, lighting and silhouette stages run after this step. The original mesh and the relief carrier retain their own expression deltas and joint weights.

**Save color bake** writes the selected unlit color field in the walking viewer's JSON format. With multiple materials or shapes visible it saves one entry for each distinct combination. The file excludes the high-resolution meshes, source artwork, view-dependent outlines, lighting controls and animation.

The sheets supply one profile and one frontal costume. The opposite side and back reuse those colors, so brush direction can stretch under the braid and behind the shoulders. Painted light and shadow accents remain in the surface when the sun turns. This is a way to audition art directions on this character. A production wardrobe would need matching coverage of occluded surfaces and separate fits for different garments.

## People of Redgate

Build the five-person Chaos and Opportunity study with the same GNM pack, wardrobe, walk and Playwright setup as the walking portraits.

```sh
pnpm --filter @asset-studio/parahuman build
pnpm exec tsc -p packages/editors/studies/voxel-villager
node packages/editors/studies/voxel-villager/build.mjs --chaos /tmp/redgate.html
```

The standalone HTML opens on **Revised romantic**. All twenty builds use the Balanced preset, the adaptive envelope and live facial marks. Each build has its own body, fitted clothes, expression offsets and retargeted walk. The viewer unpacks a build the first time it appears.

- **Faces** aligns the eyes and crops tall hats. **Waist** includes the uniform details. **Figures** uses a common scale and floor height. **Footwear** looks down at the boots and shoes. Drag horizontally to check a profile. Choose **Glance** or **Walk** and scrub through the same performance in all four columns. **Auto** plays the expression track during motion. Choosing a particular expression holds it.
- Click a name for four interpretations of one person. **Build only** uses the previously selected direction's paint for all four bodies. **Paint only** uses its body with four finishes. Each finish changes the pigment tables, keeping the occupancy map, carrier and rig. The continental treatment also draws a dark contour on grazing surfaces. Choose a heading to return to the full cast in that direction.
- **Street** uses a fixed 52° vertical field of view at 1.59 m eye height. Choose a name to approach, then drag or use the distance buttons. The range measures camera setback from the selected character at close range and the middle of the group from 7 m out. The five positions are staggered by up to 29 cm. Near the viewer the selected person looks up or down to make eye contact in **Still**. Street allows glances and expressions while the feet stay planted.

[Recipes](chaos/bake.ts) change GNM sliders before wardrobe fitting. [Accessories](chaos/uniform.ts) fit hats, whiskers, stocks and a satchel to landmarks in the portrait pose. [Illustration](chaos/pigment.ts) uses the existing garment textures, face measurements, normals and rest-space coordinates. The romantic treatment uses broad warm and cool washes. Caricature pushes the silhouette and sets opaque planes of color against each other on the face. The continental version simplifies the washes and adds ink. The revised romantic treatment uses a small fraction of the social exaggeration, adjusts each person's cheek fullness, and trades round blush for narrow highlights over cooler cheek planes. The optional `contour` argument to `paintExpression` moves the accents with a smile or squint. All previous styles keep their original live paint.

The shared relief bake compares the two sides of a thin boot wall using exposure to the surrounding scene. When both sides fit one cell and their normals oppose each other, an appreciably more exposed sample supplies the color, occlusion and normal together. Four texture samples inside each source triangle reduce isolated streaks. This keeps the same lattice and triangle count. The source GLBs, UVs and ordinary Parahuman export paths are unchanged.

This is a study. The coat decorations and accessories assume these outfits and can intersect at the cuff, collar or waist in motion. The newspaper bag is rigid. The street is a small instanced 3D set. It receives projected character shadows, with no mutual shadowing between actors. It does not run Rusty Engine, simulate destruction or measure crowd performance. The costume additions and paint live in the viewer study and are separate from normal Parahuman exports.

## Crunch in the editor and Rust

In the Parahuman editor choose **Crunch** → **Bake pose**. The neutral portrait preview uses the current outfit, body and stance. Orbit, compare with **Show source**, or change the material sliders. **Save** retains adjustments in the optional `crunch` recipe property. **Save field** downloads the sampled pose and the settings. Rebuild after editing the underlying look. The normal GLB export stays independent.

The reusable implementation lives in `@asset-studio/parahuman/relief`. The editor and the walking studies use the same GLSL for the envelope, ray walk, material response, face marks and depth. The preview renders one static pose with a fixed key light. The walking studies supply the animated rig, expression deltas, changing marks and shadow map.

```ts
import { createCrunchPreview, crunchSettings } from '@asset-studio/parahuman/relief';

const preview = createCrunchPreview(human);
const settings = crunchSettings('Balanced');
settings.skin.facets = 12;
preview.apply(settings);
preview.render(renderer, camera);
// Release the geometry, shader and textures when the look changes.
preview.dispose();
```

To exercise the Rust port, install the rusty-parahuman CLI and run the following from the Asset Studio checkout with the same Playwright setup as the studies. For GNM, compile the runtime basis and its garments as described in the Parahuman proxy playbook before exporting the bundle.

```sh
parahuman export "$BUNDLE" "$RECIPE" /tmp/actor.glb --crunch
node packages/editors/studies/voxel-villager/crunch-proof.mjs /tmp/actor.glb /tmp/actor.crunch.json /tmp/actor.png
```

This static WebGPU check loads the exported GLB and shader tables. It uses a frontal orthographic camera, simple separate eyes and mouth, and the fitted rest pose. It needs a WebGPU adapter. The Rust material covers the base crunch. The Redgate decorations and animated face ink stay in their separate treatments.

`parahuman pack-crunch parahuman-crunch.json /tmp/tables.json` also packs a downloaded Studio field directly. Pair these tables with the same posed surface used to sample them. A retargeted T-pose needs its own bake.
