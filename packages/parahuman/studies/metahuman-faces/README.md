# MetaHuman face study

Compare the same cheekbone, jaw, chin and soft tissue recipe across the 29 presets bundled with MetaHuman Creator in UE 5.8.4. The study uses the stored face identities at LOD 0. It leaves body recipes and game approvals alone.

## Compare faces

Open **Body Library → Face study ↗** or open the standalone `index.html` in a WebGL2 browser. All data lives in the page. The installed Unreal assets and a GPU solver are only needed for preparation.

1. Select **Compare**, then **Zuri** and **Walter**. Choose **Sculpted** to compare wider cheekbones, a wider jaw, a more prominent chin and less lower cheek volume. The tags measure the distance across the skin between paired cheekbone and jaw landmarks along the horizontal axis.
2. Select **Soft** and **Structure only left**. The two sides of each row now have the same structural edit. The right adds the upper and lower cheek pads and jawline tissue.
3. Select **Settled**, **Gravity off left** and **Show change**. Adjust **Drape** to see how the tissue settles. The map shows distance from the left surface, saturating at 8 mm.
4. **All 29** applies the current edit to every preset. Toggle **Originals** to compare the same grid without edits, or select a head for a closer look. The grid compares against each original. In Single and Compare, drag to orbit and scroll to zoom.
5. **Save recipe** downloads the A and B names and shared settings as JSON. **Load recipe** restores them. **Export head GLB** saves just A with the current edits. Use **Swap** to export B.

Structure controls are signed landmark targets in millimetres. Width is the change on each side. Positive chin length extends down. The tissue controls target the average added volume per side in millilitres. The volume correction uses the total across the pair. Negative amounts approximate thinning by reversing the pressure response. Only additions get the extra gravity pass. The separate resets clear one layer at a time.

The exported head has UVs, teeth and two eyeballs in metres. The preview's iris shading, cavity lighting and change map stay in the viewer. The export is a static comparison mesh with an open neck, without a facial animation rig or automatic attachment to a body.

## Prepare from the local engine installation

From the repository root with workspace dependencies installed, run the following on a machine with hardware WebGPU, Node, Python 3 and the engine's MetaHuman Creator core data.

```bash
node packages/parahuman/studies/metahuman-faces/build.mjs --install
node packages/parahuman/studies/metahuman-faces/check.mjs
```

The builder finds the installed engine as the body extractor does. Set `UE_ROOT` to the installation directory containing `Engine` to override discovery. The read-only compression kernel uses the installed Linux Oodle shared library. Set `UE_OODLE_LIBRARY` to the matching library to override discovery. Unreal Editor can stay closed. Preparation reads local files without generating a cloud rig.

The default output is `workspace/metahuman-faces`. Both scripts accept a different output directory as the first positional argument. Use `--reuse` to resume a bake with the same model and solver settings. Use `--viewer-only` to repack the portable page after UI changes. Run a full bake after changing the model, the input presets or the physical fields. `--install` also updates the Studio host's optional `packages/parahuman-data/.bodies/face-study.html` served at `/face-study.html`. This directory is excluded from game data exports and source control.

## How it works

- The source reader decodes the evaluated face state stored in each preset. The shared DNA supplies geometry layout and UVs. The head model couples 870 joint positions, 24,049 welded skin vertices, teeth and both eye meshes. The face states are in common identity coordinates before alignment to any particular body.
- Structure uses the local geometry and bind-pose PCA basis. For each control a regularized least-squares fit solves for a small landmark displacement in the preset's own patch orientation. The same coefficients move nearby joints and skin. The landmarks stand in for underlying structure. These are statistical responses, with no explicit skull or muscle geometry.
- For each identity, the baker fits a curved 23 × 25 grid on each cheek and solves three NeDO pressure distributions on tethered skin. It calibrates their swept volume and settles each addition on a four-layer tetrahedral pad. The difference from the native pad's gravity response keeps the original face from settling twice. Material parameters and tissue boundaries are artistic approximations.
- The viewer combines these cached fields on the welded surface, eases motion toward eye and mouth contacts, corrects for volume on the edited structure and protects small triangles in creases. It does not solve a new physical equilibrium for every combination.
- The checker tests the embedded data, 30 settings per identity, preserved landmarks and contact lines, direction of each structural control, orientation, volume, gravity and static GLB reloads. Inspect novel extreme combinations before adopting them.
