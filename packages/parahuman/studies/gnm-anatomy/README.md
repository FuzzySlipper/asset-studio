# MetaHuman arm and abdomen study

This standalone Parahuman experiment tests how much control an artist can get from anatomy beneath a common skin. MetaHuman LOD0 is the default here. Production characters keep their existing basis choices.

## Run

From the repository root, with the workspace dependencies installed, a hardware WebGPU adapter and a local [MetaHuman installation](../../../../docs/parahuman/body-kernels.md#metahuman-base-extraction-local-ue-install) available, run

```sh
node packages/parahuman/studies/gnm-anatomy/build.mjs
node packages/parahuman/studies/gnm-anatomy/check.mjs
pnpm exec tsc -p packages/parahuman/studies/gnm-anatomy
```

Open `workspace/metahuman-anatomy/index.html` directly in a WebGL2 browser. It contains the viewer, frames and response data. It works offline. The check also writes three sample GLBs in that directory.

Both commands accept an output directory as their first argument. The build extracts the three installed FixedCompatibility archetypes directly, with no running editor. Set `METAHUMAN_FIXED_DIR` to supply that folder manually. The first bake fetches the male [human-muscle-rig 1.1.1 release](https://github.com/robin38n/human-muscle-rig/releases/tag/v1.1.1). NeDO runs in Node on WebGPU. Use `--viewer-only` to rebuild just the page from an existing `study.gz`.

The study directory retains its original name so previous commands still resolve. For the [GNM comparison](../../../../docs/pipelines/parahuman-proxy.md#gnm-body-v4), pass `--gnm` to the build and `workspace/gnm-anatomy` to the check. Set `GNM_PYTHON` to override the packer's Python executable.

## Things to compare

- Pick **Arm**, **Side** and **Show change**. Clear edits, then move the biceps, triceps and brachialis individually. The color shows displacement magnitude from the base. Switch frames to see how the same edits respond to different limb proportions.
- With **Power**, compare the shoulder in Rest, Curl, Raise and Twist. Toggle **DNA correctives** in a pose to isolate joint corrections. Turn Definition down to zero to see the original simulated response. The displayed percentages scale an edit. They do not measure muscle growth.
- Pick **Belly** to lift the arms clear. Compare **Barrel** with **Heavy** on the same frame. Both use a four-litre target. For a controlled test keep distribution and volume constant and move Support from minimum to maximum. Toggle gravity to isolate the part of the change due to settling.
- **Export skin GLB** saves the edited shape in its rest pose, even when inspecting a pose or the color overlay. The GLB contains a single UV-mapped skinned mesh and the selected body’s bind skeleton with four normalized weights per render vertex. It carries no simulation mesh, DNA solver, baked expression set, separate eyes, clothing or textures. Playback outside Studio needs a driver or baked animation to reproduce the preview corrections.

## Construction

1. Regular, Lean and Stocky come from `m_med_nrw`, `m_med_unw` and `m_med_ovw`. Each has its own LOD0 skin, joint frames, weights and body DNA behavior. Each preview evaluates up to twelve weights per vertex. The UE 5.8.4 data provides 54,412 welded vertices, 108,820 triangles and 342 joints. The independent `--gnm` path uses [GNM Body v4](https://github.com/google/GNM/blob/main/gnm/shape/README_BODY.md) skeletal scales and body residuals. `build.mjs` uses explicit paired skeletal edits and five body components in the native 352-element identity. The existing packer normalizes stature to 1.70 m and binds the 31,750-vertex outer skin to the shared Studio rig. Each identity has its own bind pose. Further tissue edits leave the joints fixed.
2. `atlas.ts` transfers the right deltoid, biceps, triceps, brachialis and forearm groups from the atlas using the shoulder, elbow and wrist frames. `arm.ts` voxelizes the GNM body and muscle surfaces on a 10 mm grid. The muscles label cells inside a single tetrahedral volume. Opposing loads across cells expand each group across its bone axis while the central shafts, joint heads, chest boundary and wrist hold position. A separate load acts near the surface. Both arms sample the same solve, mirrored in space. This approximates growth with forces. It does not simulate individual fibres, sliding muscle boundaries or contraction.
3. `abdomen.ts` applies one of four regional pressure maps to an elastic skin patch with pinned boundaries and restoring springs. The pressure is adjusted against the volume swept by the patch. This adapts [Computational Bodybuilding, section 3.3](https://web.engr.oregonstate.edu/~mjb/cs550/Projects/Papers/CComputationalBodybuilding.pdf#page=7) to [NeDO](https://github.com/scottstts/NeDO-Web-Sim). A second pass fills a layer between an assumed inner wall and the expanded surface with 20,736 tetrahedra. A projecting wall takes 80% of the radial expansion before gravity. The alternative holds the wall in its original position. The 14 mm initial offset and material constants are illustrative. The model has no organs or measured fat distribution.
4. `model.ts` mixes the independent displacements on the welded mesh before splitting UV seams. Volume interpolates between zero, two and four litres. Support blends the two settled endpoints. Definition enhances the local outward relief from individual muscle responses. The soft layer smooths it. These are fast editing approximations. Simultaneous edits do not rerun a coupled solve. The MetaHuman preview uses the Studio body DNA evaluator for pose, twist and swing. The GNM comparison retains its twist and helper rules.

## Observations on the three frames

The same four-litre target gave different silhouettes even with identical distribution settings. Values below are from the MetaHuman bake on the RX 9070 XT. Forward shift measures the largest positive change in Z in the abdomen. Drop measures the largest downward travel of a material point during the gravity solve.

| Frame | Shoulder to elbow | Front, supported, forward shift | Low, soft, forward shift | Low, soft, peak drop |
| --- | ---: | ---: | ---: | ---: |
| Regular | 263.5 mm | 74 mm | 92 mm | 25.7 mm |
| Lean | 272.5 mm | 81 mm | 108 mm | 28.4 mm |
| Stocky | 261.2 mm | 48 mm | 64 mm | 15.8 mm |

The waist measurement and arm falloff follow the frame. In early tests a fixed offset from the spine concentrated pressure into a point on Lean, and the arm cover extended onto the flank of Stocky. The current bake uses the rest waist to distribute pressure and confines the cover to the arm. Strong settings can still produce exaggerated silhouettes. The check covers rest triangle orientation, volume, unchanged distant regions, muscle direction, movement of the driven joints, finite posed vertices and the exported skin after reloading. It does not rule out self-contact in arbitrary poses.

For an independent check of the extracted behavior, the local UE 5.8.4 RigLogic library evaluated the combined and three individual DNA files in scalar float mode with quaternion outputs. The comparison used the neutral pose, one target per solver and ten mixed rotations per DNA file. Across 332 inputs the largest differences in joint-local offsets were 0.0692 mm and 0.0315 degrees or less. These numbers compare the driver outputs before skinning.

Muscle fields adapted from human-muscle-rig © 2026 Robin Neubauer, adapted from [BodyParts3D](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/) © The Database Center for Life Science, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
