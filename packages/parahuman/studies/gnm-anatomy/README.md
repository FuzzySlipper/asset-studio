# GNM arm and abdomen study

This standalone Parahuman experiment tests how much control an artist can get from anatomy beneath a common skin. It leaves the character editor, saved recipes and runtime unchanged.

## Run

From the repository root, with the workspace dependencies installed, a hardware WebGPU adapter and the [GNM packer environment](../../../../docs/pipelines/parahuman-proxy.md#gnm-body-v4) available, run

```sh
node packages/parahuman/studies/gnm-anatomy/build.mjs
node packages/parahuman/studies/gnm-anatomy/check.mjs
pnpm exec tsc -p packages/parahuman/studies/gnm-anatomy
```

Open `workspace/gnm-anatomy/index.html` directly in a WebGL2 browser. It contains the viewer, frames and response data. It works offline. The check also writes three sample GLBs in that directory.

Both commands accept an output directory as their first argument. The build caches its input files there. A fresh output directory forces a clean rebuild. Use `--viewer-only` to rebuild just the page from an existing `study.gz`. The first bake uses the packer's cached `gnm_body.npz` or its normal download and fetches the male [human-muscle-rig 1.1.1 release](https://github.com/robin38n/human-muscle-rig/releases/tag/v1.1.1). Set `GNM_PYTHON` to override the packer's Python executable. NeDO runs under Node on WebGPU.

## Things to compare

- Pick **Arm**, **Side** and **Show change**. Clear edits, then move the biceps, triceps and brachialis individually. The color shows displacement magnitude from the base. Switch frames to see how the same edits respond to different limb proportions.
- With **Power**, compare the shoulder in Rest, Curl, Raise and Twist. Turn Definition down to zero to see the original simulated response. The displayed percentages scale an edit. They do not measure muscle growth.
- Pick **Belly** to lift the arms clear. Compare **Barrel** with **Heavy** on the same frame. Both use a four-litre target. For a controlled test keep distribution and volume constant and move Support from minimum to maximum. Toggle gravity to isolate the part of the change due to settling.
- **Export skin GLB** saves the edited shape in its rest pose, even when inspecting a pose or the color overlay. The GLB contains a single UV-mapped skinned mesh and the 125-bone Studio skeleton with four normalized weights per render vertex. It carries no simulation mesh, baked expression set, separate eyes, clothing or textures.

## Construction

1. [GNM Body v4](https://github.com/google/GNM/blob/main/gnm/shape/README_BODY.md) supplies skeletal scales and separate body residuals. `build.mjs` uses explicit paired skeletal edits and five body components in the native 352-element identity. The existing packer normalizes stature to 1.70 m and binds the 31,750-vertex outer skin to the shared Studio rig. Each identity has its own bind pose. Further tissue edits leave the joints fixed.
2. `atlas.ts` transfers the right deltoid, biceps, triceps, brachialis and forearm groups from the atlas using the shoulder, elbow and wrist frames. `arm.ts` voxelizes the GNM body and muscle surfaces on a 10 mm grid. The muscles label cells inside a single tetrahedral volume. Opposing loads across cells expand each group across its bone axis while the central shafts, joint heads, chest boundary and wrist hold position. A separate load acts near the surface. Both arms sample the same solve, mirrored in space. This approximates growth with forces. It does not simulate individual fibres, sliding muscle boundaries or contraction.
3. `abdomen.ts` applies one of four regional pressure maps to an elastic skin patch with pinned boundaries and restoring springs. The pressure is adjusted against the volume swept by the patch. This adapts [Computational Bodybuilding, section 3.3](https://web.engr.oregonstate.edu/~mjb/cs550/Projects/Papers/CComputationalBodybuilding.pdf#page=7) to [NeDO](https://github.com/scottstts/NeDO-Web-Sim). A second pass fills a layer between an assumed inner wall and the expanded surface with 20,736 tetrahedra. A projecting wall takes 80% of the radial expansion before gravity. The alternative holds the wall in its original position. The 14 mm initial offset and material constants are illustrative. The model has no organs or measured fat distribution.
4. `model.ts` mixes the independent displacements on the welded mesh before splitting UV seams. Volume interpolates between zero, two and four litres. Support blends the two settled endpoints. Definition enhances the local outward relief from individual muscle responses. The soft layer smooths it. These are fast editing approximations. Simultaneous edits do not rerun a coupled solve. The pose preview uses ordinary Studio skinning with twist and helper rules.

## Observations on the three frames

The same four-litre target gave different silhouettes even with identical distribution settings. Values below are from the initial bake on the RX 9070 XT. Forward shift measures the largest positive change in Z in the abdomen. Drop measures the largest downward travel of a material point during the gravity solve.

| Frame | Shoulder to elbow | Front, supported, forward shift | Low, soft, forward shift | Low, soft, peak drop |
| --- | ---: | ---: | ---: | ---: |
| Lean | 256.5 mm | 79 mm | 98 mm | 25.6 mm |
| Broad | 247.8 mm | 55 mm | 73 mm | 16.7 mm |
| Long | 285.7 mm | 70 mm | 86 mm | 22.1 mm |

The abdominal silhouettes are easier to distinguish than the deeper muscle edits. On the lean frame the isolated biceps and triceps moved the skin by about 8 mm each in different directions. The brachialis produced about 2 mm. The shoulder can look abrupt at strong settings, especially with the arm raised. There are no pose-specific anatomical corrections. The test checks rest triangle orientation, volume, unchanged distant regions, muscle direction, finite posed vertices and the exported skin after reloading. It does not rule out self-contact in arbitrary poses.

Muscle fields adapted from human-muscle-rig © 2026 Robin Neubauer, adapted from [BodyParts3D](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/) © The Database Center for Life Science, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
