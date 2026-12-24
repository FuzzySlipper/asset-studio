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
