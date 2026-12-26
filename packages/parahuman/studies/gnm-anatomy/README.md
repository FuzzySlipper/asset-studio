# MetaHuman body library and anatomy study

The study bakes nine physiques on each of 18 MetaHuman LOD0 bodies. Its 162 GLBs are independent rest skins. All simulation runs at authoring time. The study leaves production Parahuman presets and defaults alone.

The same viewer is available under **Universal Editors → Body Library** in Studio. See the [project body library guide](../../../../docs/parahuman/body-library.md) for saving named bodies, approving a subset and exporting a game-specific index. To install this study's prepared fields and thumbnails for Studio, run `studio parahuman bodies prepare --from workspace/metahuman-anatomy` from the repository root.

## Explore the bodies

Open `index.html` directly in a WebGL2 browser. The page includes all the bodies and gallery thumbnails. You can move or rename this one file. The viewer decompresses each body when selected and needs no server or Unreal installation.

- Under **Library → Compare frames**, select **Original** to see the nine female and nine male sources at the same scale. Rows group the short, medium and tall frames. Each group contains lean, regular and stocky builds. Select **Power** to compare the same edit across all 18.
- Under **Compare physiques**, pick a frame. Click any card to open it. **Pin left** keeps the current result as a reference while you change the right side, including across frames. **Unpin** restores comparison with the current unedited skin. **Show change** always measures the right figure against its own original.
- Under **Shape**, try **Titan**, **Hourglass** and **Corset** on the same frame. These optional templates replace the current recipe. Reset shape clears shoulder span, upper mass, hip span and waist cinch. Shape and Bust show rest-pose widths and chest depth in centimetres.
- Under **Bust**, choose Natural and leave gravity on. In **Torso → Side → Raise**, set Projection, Support and Lift to zero and Drape to 75%. Pin the result at half volume, then increase to full. Watch how the lower contour fills out while the upper slope stays close to the ribs. Try raising support or switching to Wide or Close. See the [recipe controls and CLI examples](../../../../docs/parahuman/body-library.md#compare-settling-as-volume-increases).
- Turn off **Preview bands** below the figures to inspect the plain clay surface. The gallery keeps its blue bands. The GLBs always use one uniform material with no textures, vertex colors or clothing geometry.
- Compare **Sprinter** and **Climber** in **Legs → Step**, then **Torso → Back**. Compare **Wiry** and **Power** in **Arm → Curl**. Toggle **DNA correctives** to see the contribution of the helper joints. Drag to orbit, scroll to zoom and double-click to reset the view.
- Pin **Barrel** and select **Heavy** in **Side → Raise**. Both use the same target volume on a given frame. Their distribution, support and other tissue settings differ. To isolate a single effect, keep the same physique and move **Belly → Support** or toggle gravity. **Flanks** adds more volume to the sides. **Hips** concentrates the extra soft layer around the pelvis and thighs.
- Use **Torso**, **Arms**, **Legs** and **Fat** to edit 18 muscle groups and nine soft-tissue regions. Percentages scale the response. They are neither mass measurements nor body-fat estimates. **Clear edits** returns to the original frame.

## Use a baked skin

`library/index.json` lists a stable key, frame ID, label, build, source stature in metres and relative GLB filename for each entry. For example, `f_tal_nrw-sprinter` selects the tall regular female frame with the Sprinter edit. A consumer can load a single GLB by key. The viewer and the solver data stay outside the library.

**Export skin GLB** saves the right figure in its bind pose, including custom edits, even when viewing a pose or a heat map. Each GLB has one UV-mapped skin, its own 342-joint bind skeleton and four normalized weights per render vertex. The UE 5.8.4 LOD0 mesh has 54,412 welded vertices and 108,820 triangles. Keep these as full-detail masters for later reduction. No morph targets, muscles, training colors, clothes, textures, separate eyes, animations or pose drivers are embedded. Reproducing the preview corrections in playback requires a driver or a baked animation. The face, hands and feet are outside the tissue edits.

## Rebuild

From the repository root, install workspace dependencies and make a hardware WebGPU adapter and a [local MetaHuman installation](../../../../docs/parahuman/body-kernels.md#metahuman-base-extraction-local-ue-install) available. The editor can stay closed.

```sh
node packages/parahuman/studies/gnm-anatomy/build.mjs
node packages/parahuman/studies/gnm-anatomy/check.mjs
pnpm exec tsc -p packages/parahuman/studies/gnm-anatomy
```

Both scripts take an optional output directory as their first argument. The default is `workspace/metahuman-anatomy/`. The first bake fetches the [human-muscle-rig 1.1.1 male atlas](https://github.com/robin38n/human-muscle-rig/releases/tag/v1.1.1). Set `METAHUMAN_FIXED_DIR` to point to a different FixedCompatibility folder. A default build extracts all 18 DNA files and solves them separately using NeDO in Node on WebGPU.

| Build option | Use |
| --- | --- |
| `--reuse` | Resume missing packs and fields from `inputs/`. Run a fresh build for changed DNA or solver code. |
| `--library-only` | Re-evaluate recipes and rebuild GLBs, cards and the viewer from saved fields and `frames.json`. |
| `--viewer-only` | Rebundle the page from `inputs/`, `frames.json` and existing cards after UI changes. |
| `--gnm` | Build the earlier [GNM Body v4 comparison](../../../../docs/pipelines/parahuman-proxy.md#gnm-body-v4) with three identities in `workspace/gnm-anatomy/`. Pass that path to the check. Set `GNM_PYTHON` to override the packer's Python. |

The source folder retains its original name so earlier commands resolve. Share `index.html` for the study and zip `library/` separately for the GLBs. Keep these generated files and local solver caches out of source control.

## Construction and limits

1. The 18 sources use the combinations of `f/m`, `srt/med/tal` and `unw/nrw/ovw`. Each has its own skin, joint frames, weights and body DNA. The preview evaluates up to twelve influences per vertex. The extractor records the source stature before normalizing to 1.70 m. The study restores it to the joints, skin and displacements, giving a 1.521–1.812 m range on this install. On UE 5.8.4 the extractor repairs pelvis-bound hand vertices in `f_med_unw` using the corresponding hand weights in `f_srt_unw`.
2. `atlas.ts`, `voxel.ts` and `arm.ts` register the atlas by shoulder, elbow and wrist. Five muscle groups label cells inside a common tetrahedral volume on a 10 mm grid. Opposing loads expand each group across the bone axis with attachments at the shafts, joint heads, chest and wrist. A separate load acts near the surface. Both arms sample this solve. Definition enhances local arm relief. The soft layer smooths it.
3. `physique.ts` integrates right-side muscle volumes around the spine and leg bones. It maps the 13 additional muscle groups onto both sides of each frame from the head, shoulder, hip, knee and ankle landmarks. Eight additional soft-tissue maps distribute pressure around the neck, chest, back, waist, hips, seat, thighs and lower legs. Each load acts on an attached NeDO membrane with pinned boundaries. The force scales with each vertex's share of surface area. This approximates the tissue distribution using one atlas and authored maps. It does not model individual fibres, sliding between muscles or measured fat deposits.
4. `abdomen.ts` applies one of four regional pressure maps to an elastic patch, adjusting for the volume swept by its surface. This adapts [Computational Bodybuilding, section 3.3](https://web.engr.oregonstate.edu/~mjb/cs550/Projects/Papers/CComputationalBodybuilding.pdf#page=7) to [NeDO](https://github.com/scottstts/NeDO-Web-Sim). The gravity pass fills the space to an assumed inner wall with 20,736 tetrahedra. The two support endpoints shift either 0% or 80% of the radial expansion into that wall. The initial 14 mm offset and material constants are illustrative.
5. `model.ts` mixes independent responses on the welded skin before splitting UV seams. Volume interpolates between zero, two and four litres at 1.70 m, scaled by the cube of the stature ratio. The viewer shows the scaled target before gravity. Support blends the two settled endpoints. A local area correction protects creases from reversing as edits combine. Simultaneous edits use these precomputed responses without another coupled solve.
6. `proportions.ts` shapes a continuous upper-body layer along smoothed surface normals. It uses arm axes and a softened arm boundary to blend into the collar, upper back and chest, carrying thickness past the elbow. Strong upper mass also distributes the local muscle responses across a wider area. The clavicle and hip edits move the limb chains and update inverse bind matrices. Waist cinch represents a dressed silhouette. There is no live corset simulation.
7. `bust.ts` fits a curved 23 by 27 grid between the sternum and armhole. Each distribution loads an elastic NeDO membrane at two pressure footprints. Both profiles target one, two and four litres across both sides at reference stature. A six-layer volume with 20,592 tetrahedra per pad settles under gravity against a pinned inner wall. The two material stacks differ in core, intermediate and surface stiffness. Springs under the lower tissue supply support and lift. Both sides sample the same solve. Subtracting the original settling response avoids settling the native shape twice.
8. `bust-grid.ts` interpolates those responses and estimates the remaining freedom to slide down the rib wall. The attachment follows the distinction between a fixed lower fold and mobile tissue in [Lopes, Clain and Fernandes, section 2](https://arxiv.org/pdf/1901.00518#page=6). On each edit, added thickness increases the local load at constant gravity. Springs and tension between adjacent samples resist it. Support and lift reduce travel. The implementation uses one vertical displacement per grid sample and illustrative stiffness values. The paper's [synthetic tests](https://arxiv.org/pdf/1901.00518#page=13) do not calibrate these controls.
9. The bulk keeps its grid rows in order. As the load increases, the upper portion tapers and more of the fill goes into the lower contour. The outer skin can turn underneath where it projects beyond the measured rib wall. The volume correction includes this motion in each trial. Chest depth and waist width follow the original anatomical sections through the edit. The GLB contains only the finished skin and rig.

## Checks and observations

The checks cover 2,232 shapes across the 18 bodies. They verify the original surface, protected regions, independent control movement, elbow thickness, abdominal and bust volume, projection, drape, gravity, support, bulk triangle orientation and area through the slide. At four volumes with zero projection, support and lift, the tests check for crossings on the front torso and a rising share of added volume below a fixed plane 70% of the way from the hip to the shoulder. At full volume they also check the upper slope on the nine female frames.

The checks verify distinct presets and card presence, then reload 162 shared exports and 54 additional in-memory template exports to check vertices, UV count and bind joints. The pose tests include live refitting through the three templates and returning to the original skeleton. Extreme combinations and arbitrary poses may still cause self-contact.

The table shows maximum vertex displacement in millimetres on the medium regular male frame. The belly column measures forward travel only. Heavy and Barrel target 4.3 L each on this frame. The point of maximum forward movement ends 76.2 mm lower on Heavy.

| Build | Arms | Chest and back | Legs | Belly forward |
| --- | ---: | ---: | ---: | ---: |
| Power | 23.2 | 25.9 | 10.0 | 16.2 |
| Sprinter | 7.8 | 8.6 | 15.9 | 8.0 |
| Climber | 14.7 | 31.3 | 3.5 | 7.0 |
| Barrel | 5.4 | 33.0 | 7.8 | 78.0 |
| Heavy | 15.1 | 23.2 | 21.2 | 97.2 |
| Hips | 1.3 | 5.6 | 37.0 | 25.3 |

An earlier independent check compared the local UE 5.8.4 RigLogic library with the extracted behavior for the combined and three medium male DNA files. Across 332 inputs, the largest differences in joint-local offsets were 0.0692 mm and 0.0315 degrees or less. These numbers compare driver outputs before skinning on those four files.

Muscle fields adapted from human-muscle-rig © 2026 Robin Neubauer, adapted from [BodyParts3D](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/) © The Database Center for Life Science, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
