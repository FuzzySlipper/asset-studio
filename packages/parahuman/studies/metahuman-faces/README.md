# MetaHuman character study

Combine 29 MetaHuman Creator face presets with 18 LOD 0 frames and their body recipes. The standalone study offers the original physiques and the Titan, Hourglass and Corset templates. The project link offers that game's approved bodies plus the current editor draft. Choosing a body or saving a comparison leaves game approvals unchanged.

## Fit a character

Open **Body Library → Face + body ↗** to bring the current body into slot A, including unsaved edits. The existing `/face-study.html` address opens the standalone selection. **Portrait** frames the neck join. **Body** shows the entire build. Choose **Skin** or **Clay** below the stage.

1. Select **Walter** for A and click **Same face**. Choose **Power · M · Med · Regular** for A and **Heavy · M · Med · Stocky** for B. Under **Soft tissue**, compare the A / B values. Each row shows that fitted identity on the left and the edits on the right.
2. **Auto** uses the selected frame and physique. Neck cover and overall fat influence chin and neck volume. Upper-body and neck development influence the masseters. These are editable starting points. They do not infer body-fat percentages or medical measurements.
3. Drag **Under chin** to set an absolute amount for both rows. This control now reads **Manual**. Change either body and the other automatic values update. Click **Manual** or double-click the slider to return just that control to Auto. **Auto left** compares manual overrides to the physique defaults with your structure.
4. **Match physique** restores all automatic amounts. **Hold A values** freezes A's current amounts for both slots. **Zero** removes all extra tissue. The shared edits like **Sculpted** replace the current recipe, setting their specific tissue amounts and returning the rest to Auto.
5. **Save recipe** stores both body snapshots, both face names, the shared controls, the automatic channels and the skin choice in a `studio-character/1` JSON file. This is an authoring file. Loading a snapshot does not add it to an approved library.
6. **Character GLB** exports A with joint weights, a body skeleton, the attached eyes and teeth, and the current material. **Skin** embeds color and normal maps. **Clay** omits both. The exercise outfit, measurements and heat overlay are preview-only. **Swap** exports the other slot after switching A and B.

## Compare faces

Open the standalone `index.html` in a WebGL2 browser for offline use. It includes all prepared frames and maps. The hosted page fetches the selected body packs and skin maps as needed. The Unreal assets and GPU solver are only used during preparation.

1. Select **Compare**, then **Zuri** and **Walter**. Choose **Sculpted** and open **Jaw & cheeks** to compare wider cheekbones, a wider jaw, a more prominent chin and less lower cheek volume. The tags show horizontal distances between paired skin landmarks.
2. Select **Soft** and **Structure left**. The two sides of each row now have the same structural edit. The right adds the upper and lower cheek pads and jawline tissue.
3. Select **Settled**, **Gravity off left** and **Show change**. Adjust **Drape** to see how the tissue settles. The map shows distance from the left surface, saturating at 8 mm.
4. **All 29** applies the current edit and body A to every preset. Toggle **Originals** to compare the same grid without edits, or select a head for a closer look. In Single and Compare, drag to orbit and scroll to zoom.
5. **Load recipe** still accepts version 1 and 2 face files. They open as **Head only** with the new controls neutral. **Head GLB** saves a plain static head for inspection.

### Compare movement

Open **Facial motion** or go directly to `/face-study.html?motion=play`. The ten-second loop blinks, looks left, right, up and down, smiles, blinks again during the smile, then scowls. Use **Pause** or drag the timeline to inspect an instant. The direct link starts in **Face** with **At rest left** selected. Use `?motion=blink`, `?motion=smile` or `?motion=scowl` for a held pose.

1. Start with **Original left**, pick **Open**, then **Play**. Both columns perform the same motion. Compare changes to the lid opening with **Eyes** or inspect the moving right globe under **Section**. Try **Deep set** during the same loop.
2. **Hold left at rest** shows the same edited shape at rest on the left and in motion on the right. **Show change** now measures the motion alone. Press **Smile** or **Scowl**, then use the sliders to vary intensity, aim the eyes and add a partial blink. Gaze directions are relative to the front view. **Reset** in the motion row clears motion without changing the sculpt.
3. Choose **All 29** to inspect a held pose across identities. The gallery pauses playback so every tile shows the same instant. Scrub to about 5.7 seconds to see the smiling blink. Select a face to resume in **Single**.
4. **Animated character GLB** uses A's selected body, edited head and material. It always bakes the full **Face study** loop and four separate **Blink**, **Gaze**, **Smile** and **Scowl** clips, regardless of the current preview time. Play one clip at a time. Players need glTF morph weights and node animation. The file includes relative position and normal targets and eye transforms under the head bone. Standard exports and saved recipes stay neutral.

### Inspect socket and lid fit

Start on Ada and Bruce with **Original left**, choose **Clear edits**, then select **Eyes** above the heads. Increase **Socket depth** to +5 mm. The study seats the pivot and globe 4.1 mm farther back, adds a small contribution to the brow and narrows the visible opening. Switch to **Section** to see the right lid contours in amber and the actual globe surface in teal on a 5 mm grid. The plane follows the pivot sideways, with the original depth and height as reference. The cross marks the pivot. The readout measures horizontal pivot spacing and vertical opening at the right pupil.

Try **Deep set** and **Open**. Spacing and height move the orbital region. Socket width, outer tilt and lid opening change how the margins wrap around the globe. Only **Globe size** scales the eyeball. At extreme settings the corners take less of the width edit and travel near a narrow fold eases off.

### Other control groups

- **Nose** controls bridge depth, width, length, tip projection and angle. **Mouth** controls width, height, projection and upper and lower lip fullness. The dental arch follows mouth height and projection as one rigid unit.
- **Head & ears** controls cranial width, crown height, back of skull, forehead, ear height, size and flare. **Jaw & cheeks** keeps the original six landmark controls.
- **Soft tissue** controls temple, under-eye, brow, upper cheek, lower cheek, jawline, masseter, under-chin and upper-neck volume. The target is the average change per side in millilitres on the fitted head in identity space. The final transform scales it with the frame. Negative amounts approximate thinning by reversing the pressure response. Gravity only affects added fat.

The signed millimetre controls are authoring targets. Width and spacing are per side. Tilt and flare use degrees. Size and lip fullness use percent. Each group has a separate reset. Double-click a slider to reset just that setting.

All exports use metres. The character keeps the body's 342 joints and four export influences per vertex. The teeth and eyes follow the head. The animated export additionally turns the eyes. No export includes the DNA evaluator, hair or clothing.

## Prepare from the local engine installation

From the repository root with workspace dependencies installed, run the following on a machine with hardware WebGPU, Node, Python 3, FFmpeg and the engine's MetaHuman Creator core data. Skip the first command when the 18-frame Body Library is already prepared.

```bash
./bin/studio parahuman bodies prepare
node packages/parahuman/studies/metahuman-faces/build.mjs --install
node packages/parahuman/studies/metahuman-faces/check.mjs
```

The builder finds the installed engine as the body extractor does. Set `UE_ROOT` to the installation directory containing `Engine` to override discovery. The read-only compression kernel uses the installed Linux Oodle shared library. Set `UE_OODLE_LIBRARY` to the matching library to override discovery. Unreal Editor can stay closed. Preparation reads local files without generating a cloud rig.

The default output is `workspace/metahuman-faces`. Both scripts accept a different output directory as the first positional argument. Use `--reuse` to resume a bake with the same model and solver settings. Use `--viewer-only` to repack the portable page after UI changes. Run a full bake after changing the model, the input presets or the physical fields. `--install` also updates the Studio host's optional `packages/parahuman-data/.bodies/face-study.html` served at `/face-study.html`. This directory is excluded from game data exports and source control.

For an earlier face bake, use `node packages/parahuman/studies/metahuman-faces/build.mjs --reuse --install` once. This reuses the existing fields while adding any missing jaw and neck responses, body registration, skin maps and `inputs/motion.gz`. Rerun with `--reuse` after changing the DNA control mix in `sources.mjs`. Add `--hosted-only` to skip the larger portable file when updating just the server. The checker reads the portable file.

## How it works

- The source reader decodes the evaluated face state stored in each preset. The shared DNA supplies geometry layout and UVs. The head model couples 870 joint positions, 24,049 welded skin vertices, teeth and both eye meshes. The face states are in common identity coordinates before alignment to any particular body.
- Jaw, chin and cheekbone controls use a regularized least-squares fit to the local geometry and bind-pose PCA basis. The other structural controls apply geometric constraints registered to the preset's own landmarks, pivots and ear skinning weights. The model approximates skeletal support without explicit skull geometry.
- The eye fit samples the actual surface along rays from each eye joint. The margin moves along the new ray with the original signed clearance. The thicker fold follows the lid and blends into surrounding skin. The source cap behind the visible eyelid is occluded in the section view. The coupling ratios are authoring choices, not anatomical measurements.
- The baker fits two curved 23 × 25 grids per side and solves six pressure distributions on tethered skin. It calibrates swept volume and settles each addition on a four-layer tetrahedral pad. Subtracting the native pad response avoids settling the original face twice. Under-eye pressure also spreads into the adjacent upper cheek. Material parameters and tissue boundaries are artistic approximations.
- The viewer combines these cached fields on the welded surface, eases motion toward eye and mouth contacts, corrects for volume on the edited structure and protects small triangles in creases. It does not solve a new physical equilibrium for every combination.
- A third continuous sheet spans both sides of the jaw and throat. Its chart follows the turn under the chin. The firm masseter is attached at the sides of the jaw. Under-chin and upper-neck pressure share the transition and settle under gravity.
- The body fit aligns the reference head to each frame. Epic's blend mask transfers the selected physique along the neck before tissue edits. All 92 boundary vertices remain body-owned. Exports write one welded surface with UV splits and normals shared across those splits.
- A two-tile atlas pairs the preset's 1K color and normal maps with shared body detail from the installed V1 base color and Chr0011 normal. Body color is matched to each neck, with a transition on both sides of the UV seam. This approximates the final skin material. The viewer shades the irises and uses the preset's cavity lighting.
- The motion pack takes a subset of the installed `SKM_Face.dna` LOD 0 joint matrices, corrective control products, neutral rotations and skin weights. The evaluator rebuilds joint offsets from each edited rest shape. The bilateral control mix is authored here. It reuses the shared archetype rig across identities, without running the full Unreal animation graph or a custom rig build per person.
- The eyelids follow the native gaze and cheek response. A blink also closes the remaining distance between paired margin vertices according to the aperture at the same gaze and expression. A surface falloff carries that correction through nearby folds. The turned globe supports the exterior lid and cheek, excluding the hidden cap. The closed-mouth expressions keep the teeth still. Wrinkle maps, jaw articulation and speech are outside this study.
- The checker tests 107 shapes and seven motion cases per identity, all 522 original head/frame fits and six standard plus three animated textured character GLBs. It plays the exported clips, checks globe rigidity and lid coverage, and compares sampled keys to the live deformation. Between samples the exported targets interpolate. Source heads have existing self-contact at folds. Inspect novel extreme combinations before adopting them.
