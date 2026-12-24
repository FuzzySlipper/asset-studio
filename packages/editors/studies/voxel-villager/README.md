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
