# Parahuman voxel lighting study

This is a standalone WebGL 2 experiment for a posed MPFB innkeeper. It uses the editor's recipe loader and the shared Parahuman catalogs. The Studio application and exported character formats are unchanged.

## Build and view

From the repository root, use the normal installed workspace dependencies and built Parahuman packages. The bake also needs the local MPFB packs, wardrobe GLBs and Playwright with Chromium. If Playwright lives outside the workspace, set `PLAYWRIGHT_MODULE` to its Node package directory.

```sh
pnpm exec tsc -p packages/editors/studies/voxel-villager
node packages/editors/studies/voxel-villager/build.mjs /tmp/innkeeper.html
```

An optional second argument names a local PNG for the Ruins view. The supplied scene in the original study was a fixed 16×9 reference. The viewer draws the animated lighting and floor shadow over the still. Background geometry cannot occlude or illuminate the character.

Open the resulting HTML file in a browser. All of the data is embedded. Drag to orbit, select a column to see it alone, or sweep the light. The three columns share a camera, pose, cell colors, cast shadows and ambient occlusion.

- **A** uses each exposed cube face's axis normal.
- **B** interpolates the posed mesh normals at the sampled surface. A small filter combines nearby, similarly oriented normals within a material. Each cell keeps one normal across all its faces.
- **C** starts with B and blends back a fraction of the face normal. At the default setting the weights are about 6% for skin and eyes, 37% for cloth, 45% for hair and 58% for leather. It rounds the direct diffuse term toward a stepped ramp, with twice the divisions on skin. The paint, ambient light, reflections and final colors remain continuous. Turn both C controls down to zero to check for a match with B.

## What the grid comparison covers

The uniform shell uses 15 mm cells. The adaptive bake uses 3.75 mm across the face, 7.5 mm around the hair, hands, lacing and belt, and 15 mm on broad surfaces. The eye pattern and blush are painted specifically for the fine grid. Switching grids compares both the allocation and those accents. The treatment comparison within each grid only changes lighting.

The regional boundaries in `voxelize.ts` and the painted eye positions in `finish.ts` belong to this pose. Changing the recipe or pose may require repainting those regions. This study samples a static surface after skinning. Walking, facial animation and stability across poses remain untested.
