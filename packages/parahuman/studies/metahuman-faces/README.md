# MetaHuman face study

Compare one structural and soft tissue recipe across the 29 presets bundled with MetaHuman Creator in UE 5.8.4. The study uses the stored face identities at LOD 0. It leaves body recipes and game approvals alone.

## Compare faces

Open **Body Library → Face study ↗** or open the standalone `index.html` in a WebGL2 browser. All data lives in the page. The installed Unreal assets and a GPU solver are only needed for preparation.

1. Select **Compare**, then **Zuri** and **Walter**. Choose **Sculpted** and open **Jaw & cheeks** to compare wider cheekbones, a wider jaw, a more prominent chin and less lower cheek volume. The tags show horizontal distances between paired skin landmarks.
2. Select **Soft** and **Structure left**. The two sides of each row now have the same structural edit. The right adds the upper and lower cheek pads and jawline tissue.
3. Select **Settled**, **Gravity off left** and **Show change**. Adjust **Drape** to see how the tissue settles. The map shows distance from the left surface, saturating at 8 mm.
4. **All 29** applies the current edit to every preset. Toggle **Originals** to compare the same grid without edits, or select a head for a closer look. The grid compares against each original. In Single and Compare, drag to orbit and scroll to zoom.
5. **Save recipe** downloads the A and B names and shared settings as JSON. **Load recipe** accepts both the new version 2 files and version 1 recipes, which start with neutral settings for the additional regions. **Export head GLB** saves just A with the current edits. Use **Swap** to export B.

### Inspect socket and lid fit

Start on Ada and Bruce with **Original left**, choose **Clear edits**, then select **Eyes** above the heads. Increase **Socket depth** to +5 mm. The study seats the pivot and globe 4.1 mm farther back, adds a small contribution to the brow and narrows the visible opening. Switch to **Section** to see the right lid contours in amber and the actual globe surface in teal on a 5 mm grid. The plane follows the pivot sideways, with the original depth and height as reference. The cross marks the pivot. The readout measures horizontal pivot spacing and vertical opening at the right pupil.

Try **Deep set** and **Open**. Spacing and height move the orbital region. Socket width, outer tilt and lid opening change how the margins wrap around the globe. Only **Globe size** scales the eyeball. At extreme settings the corners take less of the width edit and travel near a narrow fold eases off.

### Other control groups

- **Nose** controls bridge depth, width, length, tip projection and angle. **Mouth** controls width, height, projection and upper and lower lip fullness. The dental arch follows mouth height and projection as one rigid unit.
- **Head & ears** controls cranial width, crown height, back of skull, forehead, ear height, size and flare. **Jaw & cheeks** keeps the original six landmark controls.
- **Soft tissue** controls temple, under-eye, brow, upper cheek, lower cheek and jawline volume. The volume correction targets the average change per side in millilitres using the total across the pair. Negative amounts approximate thinning by reversing the pressure response. Only additions get extra settling.

The signed millimetre controls are authoring targets. Width and spacing are per side. Tilt and flare use degrees. Size and lip fullness use percent. Each group has a separate reset. Double-click a slider to reset just that setting.

The exported head has UVs, teeth and two eyeballs in metres. The preview's iris shading, cavity lighting and change map stay in the viewer. The export is a static comparison mesh with an open neck, without a facial animation rig or automatic attachment to a body.

## Prepare from the local engine installation

From the repository root with workspace dependencies installed, run the following on a machine with hardware WebGPU, Node, Python 3 and the engine's MetaHuman Creator core data.

```bash
node packages/parahuman/studies/metahuman-faces/build.mjs --install
node packages/parahuman/studies/metahuman-faces/check.mjs
```

The builder finds the installed engine as the body extractor does. Set `UE_ROOT` to the installation directory containing `Engine` to override discovery. The read-only compression kernel uses the installed Linux Oodle shared library. Set `UE_OODLE_LIBRARY` to the matching library to override discovery. Unreal Editor can stay closed. Preparation reads local files without generating a cloud rig.

The default output is `workspace/metahuman-faces`. Both scripts accept a different output directory as the first positional argument. Use `--reuse` to resume a bake with the same model and solver settings. Use `--viewer-only` to repack the portable page after UI changes. Run a full bake after changing the model, the input presets or the physical fields. `--install` also updates the Studio host's optional `packages/parahuman-data/.bodies/face-study.html` served at `/face-study.html`. This directory is excluded from game data exports and source control.

For an older lower-face bake, use `node packages/parahuman/studies/metahuman-faces/build.mjs --reuse --install` once. This adds the new NeDO fields and the eye registration while retaining the prepared lower-face responses.

## How it works

- The source reader decodes the evaluated face state stored in each preset. The shared DNA supplies geometry layout and UVs. The head model couples 870 joint positions, 24,049 welded skin vertices, teeth and both eye meshes. The face states are in common identity coordinates before alignment to any particular body.
- Jaw, chin and cheekbone controls use a regularized least-squares fit to the local geometry and bind-pose PCA basis. The other structural controls apply geometric constraints registered to the preset's own landmarks, pivots and ear skinning weights. The model approximates skeletal support without explicit skull geometry.
- The eye fit samples the actual surface along rays from each eye joint. The margin moves along the new ray with the original signed clearance. The thicker fold follows the lid and blends into surrounding skin. The source cap behind the visible eyelid is occluded in the section view. The coupling ratios are authoring choices, not anatomical measurements.
- The baker fits two curved 23 × 25 grids per side and solves six pressure distributions on tethered skin. It calibrates swept volume and settles each addition on a four-layer tetrahedral pad. Subtracting the native pad response avoids settling the original face twice. Under-eye pressure also spreads into the adjacent upper cheek. Material parameters and tissue boundaries are artistic approximations.
- The viewer combines these cached fields on the welded surface, eases motion toward eye and mouth contacts, corrects for volume on the edited structure and protects small triangles in creases. It does not solve a new physical equilibrium for every combination.
- The checker tests 98 settings per identity, including independent ray checks at the lid edges, rigid globe and dental transforms, the neck seam, signed triangle orientation, volume, gravity and static GLB reloads. Source heads have existing self-contact at folds. Inspect novel extreme combinations before adopting them.
