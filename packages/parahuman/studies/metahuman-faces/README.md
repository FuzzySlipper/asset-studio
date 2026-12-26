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
4. **Animated character GLB** uses A's selected body, edited head and material. It bakes seven standard clips regardless of preview time. Choose **Face study**, **Blink**, **Gaze**, **Smile**, **Scowl**, **Jaw** or **Speech** in a player that supports glTF morph weights and node animation. An active automatic recording adds **AutoSpeech**. Standard exports and saved recipes stay neutral.

### Jaw and speech

Open `/face-study.html?motion=speech` and press **Play**. The same 5.4-second spoken line drives every face. **Hold left at rest** compares each edited character with its resting pose. Select **Original left** to put the original and edited faces through the same speech.

- Click a word to pause near its first sound, drag the timeline, or use **½ speed**. The audio clock drives the visible performance. **Mute** keeps the timing. The gallery can inspect any held instant.
- Switch the camera above the stage to **Mouth**. Compare the seal on **M B P**, the upper incisors on **F V**, the tongue on **L** and **TH**, and the transition from **EE** to **OO**. The readout gives corner width and the vertical opening between the inner lips at the mouth centre. The controls below the sound buttons adjust the current pose. Double-click one to zero it.
- Choose **Jaw** or open `/face-study.html?motion=jaw` for the eight-second movement study. The sliders control opening, lateral travel and forward or backward travel. Use the side view to inspect chin motion. The structural controls under **Shared edit → Mouth** still edit the resting anatomy.
- **Save audio** downloads `Speech.flac`. Start it at time zero of the **Speech** animation. The GLB stores the motion and the FLAC carries the sound. Both hosted and portable pages include the recording.

**Timed** plays the original hand-authored gestures for “Move the blue vase, please. A little farther. Perfect!” The word positions and gesture keys in `sequences.ts` were authored from the sound durations and waveform.

### Automatic lip sync

Open `/face-study.html?motion=sync` to analyze the first voice or choose **Speech → Auto**. Wait for analysis to finish and press **Play**. Switch between **Timed** and **Auto** to compare the same recording at the current playhead. Word buttons are navigation aids for this recording only.

1. Choose **Load audio…** or drop a dialogue file onto the source controls. Use a format your browser can decode, such as WAV, FLAC or MP3. **Try second voice** runs a different recording through the same file analysis path. No transcript is required. For best results use a short, clear recording of one speaker.
2. The browser converts a copy to 16 kHz mono and runs the installed Unreal StreamingADA v4 model in a WebAssembly worker. Audio stays on your device. You can cancel analysis or continue editing. Both bundled voices are original synthetic readings generated with Kokoro 82M v1.0 at 24 kHz mono. The first uses `af_heart`. The second uses `am_michael` and says “Bring me a paper map. Follow the blue river home.”
3. Drag the graph to inspect an instant. Teal shows sound level and amber shows jaw opening. The percentages are estimated mouth pose weights, not a transcription. Use **Mouth**, **½ speed**, and **All 29** to check closures, vowels and pauses. A manual pose pauses the preview. Scrubbing restores the solved motion.
4. Choose **Animated GLB + lip sync** to bake **AutoSpeech** on character A. Start the companion from **Save audio** at time zero of that clip. The GLB keeps the original seven clips and includes no recording or solver. The audio selection is local to the open study. Save the GLB and the audio before switching away from a custom recording. The character JSON stores the resting edit.

The adapter uses selected jaw, tongue, blink and lip predictions from each 20 ms step. It compensates for the model's 80 ms lookahead, blends the fitted mouth gestures and uses local sound level to settle into pauses. The same weights drive the preview and export. Timing and articulation are estimates. Background sounds and overlapping speakers can cause unwanted motion.

### Inspect socket and lid fit

Start on Ada and Bruce with **Original left**, choose **Clear edits**, then select **Eyes** above the heads. Increase **Socket depth** to +5 mm. The study seats the pivot and globe 4.1 mm farther back, adds a small contribution to the brow and narrows the visible opening. Switch to **Section** to see the right lid contours in amber and the actual globe surface in teal on a 5 mm grid. The plane follows the pivot sideways, with the original depth and height as reference. The cross marks the pivot. The readout measures horizontal pivot spacing and vertical opening at the right pupil.

Try **Deep set** and **Open**. Spacing and height move the orbital region. Socket width, outer tilt and lid opening change how the margins wrap around the globe. Only **Globe size** scales the eyeball. At extreme settings the corners take less of the width edit and travel near a narrow fold eases off.

### Other control groups

- **Nose** controls bridge depth, width, length, tip projection and angle. **Mouth** controls width, height, projection and upper and lower lip fullness. Both dental arches follow the height and projection edits before animation.
- **Head & ears** controls cranial width, crown height, back of skull, forehead, ear height, size and flare. **Jaw & cheeks** keeps the original six landmark controls.
- **Soft tissue** controls temple, under-eye, brow, upper cheek, lower cheek, jawline, masseter, under-chin and upper-neck volume. The target is the average change per side in millilitres on the fitted head in identity space. The final transform scales it with the frame. Negative amounts approximate thinning by reversing the pressure response. Gravity only affects added fat.

The signed millimetre controls are authoring targets. Width and spacing are per side. Tilt and flare use degrees. Size and lip fullness use percent. Each group has a separate reset. Double-click a slider to reset just that setting.

All exports use metres. **Character GLB** and **Animated character GLB** keep the body's 342 joints and four export influences per vertex. The teeth and eyes follow the head. The animated export adds eye turns and relative position and normal targets on the skin and oral mesh. Viewer exports omit the DNA evaluator, hair and clothing.

## Game GLB and Motion Builder

Fit a body to A, choose a rig and triangle budget under the body selectors, then press **Game GLB**. Swap to export B. Save the character recipe alongside the GLB if you want to revise it. **Original** keeps the full surface. A triangle target reduces only the exported mesh, leaving the authoring surface, atlas, animation rig and recipe intact.

| Menu choice | Motion profile | Result |
| --- | --- | --- |
| Full body | `mpfb-123` | 125 joints including `eye.L` and `eye.R`, four skin influences, four facial controls |
| FPS limbs | `mpfb-57-fps` | 57 joints, trimmed arms and legs, no face. Each cut edge travels with its limb |

The fit takes joint axes and hierarchy from the Studio Parahuman rig and joint centres from the edited body and sockets. It combines the source weights before reducing to four. The five spine joints become four, two neck joints become one and passive correctives share weight with nearby joints. This approximates the source bends. Check shoulders, hand grips and costume contact in the poses you intend to ship.

**Bake motion against that character.** Matching joint names alone do not guarantee the same bind pose or reach. Reuse the motion spec across characters and bake a pack per distinct rig. The CLI reads A from a saved `studio-character/1` recipe. Run from the Studio root with the local body and face inputs installed.

```bash
study=packages/parahuman/studies/metahuman-faces
node "$study/game.mjs" --recipe actor.character.json --out build/actor.glb
node "$study/game.mjs" --recipe actor.character.json --triangles 15000 --out build/actor-15k.glb
./bin/studio motion bake docs/motion/specs/walk.motion.json --rig mpfb-123 \
  --reference-rig build/actor.glb --skeleton-only --out build/walk.glb
node "$study/game.mjs" --recipe actor.character.json --rig mpfb-57-fps --out build/limbs.glb
```

Use `--study DIR` for a different prepared face directory. Both profiles record `asset.extras.eyeMidpoint` in model metres. For existing first-person packs, pass the source camera anchor and this midpoint as comma-separated triples to `studio motion retarget --first-person` using `--source-eye` and `--target-eye`. Use the limbs GLB as `--reference-rig`. Retest weapon seating on each hand shape.

**Face controls.** Rotate the eye bones around their fitted pivots. Drive `blink_L` and `blink_R` independently from 0 to 1. For simple talking, use `mouth_open` for the jaw and blend in `mouth_oh` for rounded vowels. Set both oral targets on the teeth mesh and skin together. Rusty Engine resolves the matching names to the same weight. Use `Animation.ReadMorphTargets` to look up their order and `Animation.SetMorphWeights` to set them on the instance. Its current pose player samples joint keys and expects the product to drive the facial weights.

### Choosing a triangle budget

The target covers all parts together, including eyes, mouth and any demo wardrobe. Counts are approximate and recorded in `asset.extras.triangles` on reduced exports. The exporter never adds triangles to reach a budget. All resolutions of the same fitted character can play the same clip pack.

The examples started at 119,534–120,878 triangles each. The following are visual starting points from those four builds. Choose by screen coverage and retest on the game's actual cameras.

| Target | What to check |
| --- | --- |
| 60k | Portraits and very close talking shots. Keeps most of the lid, lip, ear and hair detail. |
| 30k | Nearby characters. Check the hairline and fingertips during a wave. |
| 15k | Full-body gameplay. Strong silhouettes, visible simplification of curls, teeth and fingers in close view. |
| 8k | Distant characters. The ear and nose outlines and palm shape become angular. |
| 4k | Small background figures. Check for changes to identity, particularly in profile. |

The reduction keeps source vertices with their original UVs, normals and joint weights. It sets separate budgets for head, hands and body, locking their shared boundaries. The eyelid and lip margins stay paired. Extra support loops and a small outward correction in the closed blink compensate for the flatter triangles over the cornea. Demo boots use the continuous shoe form below 50k and omit the laces and lining below 12k. The game selects the level to load. Compression is a separate export choice.

### Compression

**Balanced** is the default for **Game GLB** and `game.mjs`. Choose **No compression** or pass `--compression none` for the original encoding. The browser exports the resting character. The demo bake also compresses the five embedded clips and can pack a matching external body clip file. Triangle count, rest positions, skeletal hierarchy, inverse binds, clip names, duration, facial shapes and blink and mouth keys stay intact.

These are average sizes in decimal MB for the four dressed examples with all five clips inside each GLB. The last column gives the largest observed joint position difference across the tested characters, clips and both mesh levels, sampled every 1/60 second. It's a measurement of these clips, not an error bound for other motions.

| Preset | 15k | 30k | Color / normal / dental map width | Peak joint drift |
| --- | ---: | ---: | --- | ---: |
| Original | 4.55 | 5.38 | 2048 / 2048 / 1024 | — |
| Exact | 2.83 | 3.43 | 2048 / 2048 / 1024 | 0 mm |
| Fine | 1.43 | 1.94 | 2048 / 2048 / 512 | 0.34 mm |
| Balanced | 1.15 | 1.66 | 2048 / 2048 / 256 | 0.82 mm |
| Small | 0.99 | 1.49 | 2048 / 1024 / 256 | 1.06 mm |
| Tiny | 0.88 | 1.39 | 1024 / 512 / 128 | 3.07 mm |

Start with **Balanced** for nearby characters. Check the cheeks and brow at portrait distance. **Small** preserves clothing edges for full-body views but softens skin texture. **Tiny** blurs trim on the demo shirts. **Fine** keeps more of the pores in a tight close-up.

Exact shares repeated timestamps and identical animation outputs, uses byte joint indices where possible and stores only nonzero facial offsets in sparse glTF accessors where smaller. It keeps all JPEGs and all samples. Fine through Tiny also use normalized 16-bit UVs, skin weights and rotation keys. Key reduction compares interpolated motion at each original timestamp against a local joint tolerance. See [pack-settings.json](pack-settings.json) for per-map height and quality, angle in degrees and translation tolerance in millimetres.

The WebP presets require a reader with `EXT_texture_webp` when a JPEG is replaced. Use `cwebp` on PATH for the CLI. The browser uses its own WebP encoder, so byte sizes can differ. An unavailable encoder or larger result leaves the original JPEG in place. The table measures stored GLBs. Decoded GPU texture memory depends on the dimensions and the runtime format.

```bash
study=packages/parahuman/studies/metahuman-faces
node "$study/game.mjs" --recipe actor.character.json --triangles 15000 --compression balanced --out build/actor.glb
node "$study/game.mjs" --demo --triangles 30000 --compression small --out build/small
node "$study/game.mjs" --demo --compare-compression --out build/compression
```

Open `build/compression/index.html` offline, or serve `hosted.html` beside its character directories to fetch just the selected models. Select the actor, 15k or 30k, then the preset. The original stays on the left at the same triangle count, camera and time. Each side has its own GLB download. Use **Play**, **Blink**, **Vowel** or drag the timeline. `--only bruce` limits the bake to one actor. `--compare-compression` supplies its own budgets and profiles. Keep the output separate from earlier examples.

### Four demo characters

The local demo bake requires FFmpeg, Studio's wardrobe hair and MPFB packs, the CLI and the built Node worker. Use a fresh directory or one reserved for regenerated examples. Add `--only isaiah` to rebuild one character.

```bash
pnpm --filter @asset-studio/motion build
pnpm --filter @asset-studio/node-worker build
node packages/parahuman/studies/metahuman-faces/game.mjs --demo --out workspace/metahuman-faces/parahuman
node packages/parahuman/studies/metahuman-faces/game.mjs --demo --compare --out workspace/metahuman-faces/comparison
```

[The cast](demo-cast.json) pairs Bruce with Heavy, Zuri with Original, Isaiah with Titan and Jelena with Sprinter. Each directory contains a dressed `ID.glb` with **Walk**, **Wave**, **Crouch**, **Standing-Idle** and a silent **LookAndTalk** preview. Open it directly in a glTF player. The companion `ID_clips.glb` has just the skeleton and four body clips for testing external playback. The face example also supplies `ID.face.json`. Interpolate the named columns between adjacent sample times in seconds for Engine playback. The edited `ID.character.json` reopens the underlying resting shape in Studio. Hair, eyebrows, fitted boots and painted training clothes are demo additions.

Use `--triangles 15000` with `--demo` to bake a single budget. Use `--compare` for the originals and five reduced versions. Open the resulting `index.html` directly. The left side shows the source. Switch the budget on the right at the same animation time, drag either view to orbit both, or choose **Wireframe**. **Blink** and **Vowel** pause at useful frames. **Save GLB** saves the mesh for that side including all five clips. This portable comparison embeds all selected GLBs. A single-character bake with `--only` makes a smaller page.

### Fitted wardrobe and rusty-parahuman

To try the same cast in Parahuman clothes and hair, start with a prepared study and the demo dependencies above. Use a fresh runtime directory per game or approved set. The export takes all the packs in its `source` directory, including earlier bakes. The cast file lists the actors in the current command.

```bash
study=packages/parahuman/studies/metahuman-faces
node "$study/game.mjs" --demo --triangles 30000 --out build/wardrobe --runtime build/actors
```

Open `build/wardrobe/index.html` directly or serve `hosted.html` beside the actor directories. Both sides have the same camera, five clips and triangle budget. The left uses the training kit and the right uses fitted patterns. `--wardrobe` alone skips the native output. Add `--only zuri` to test one actor.

| Output | How to use it |
| --- | --- |
| `wardrobe/ID/ID.glb` | Balanced Motion Builder character with 125 joints, patterned clothes, Studio hair and shoes. The budget includes all parts. The four 30k examples are 2.04–2.40 MB each, including motion. Catalog clothing PNGs keep their original detail. |
| `wardrobe/ID/ID.character.json` and `ID.outfit.json` | Reopen the first in the Character Study. Edit the second or use an existing Parahuman recipe for the clothing. |
| `actors/overlay`, `actors/recipes`, `actors/cast.json` | Native Rusty Parahuman input. Load the overlay alongside a base bundle with the referenced wardrobe and fabric catalogs. `actors/source` is an intermediate. Keep generated packs and characters outside Git. |

To dress the character in A of a saved recipe, copy an outfit from [demo-outfits.json](demo-outfits.json) or reuse a single saved outfit. A single character exports at rest. Use a distinct ID for each identity and fitted cut kept together.

```bash
node "$study/game.mjs" --recipe actor.character.json --outfit build/wardrobe/zuri/zuri.outfit.json \
  --triangles 15000 --out build/scout.glb --runtime build/scouts --id scout
```

The fitter samples the joined head and body before reduction. It uses the outfit's `params["outfit.*"]` and `params["style.*"]` settings, with shape and joint centres supplied by the character. Use `garmentTextures` and `garmentTints` for compatible paint. The direct GLB uses the procedural `style.hairStyle` and `outfit.shoes`. Rust resolves catalog IDs from `wardrobe` and dyes from `wardrobeTints`, including hair, boots and accessories. Specify both paths for a coordinated look. A saved drape from another body does not transfer. Inspect the neckline, hems and hair in motion on each new combination.

For the native version, point `actors` at the absolute path to the runtime directory and run from rusty-parahuman with the current CLI. Use `--clip-pack` with the game's Mixamo-compatible clip to fit its rest pose.

```bash
cargo run --release -p parahuman-cli -- visual-cast data target/wardrobe --cast "$actors/cast.json"
cargo run --release -p parahuman-cli -- export data "$actors/recipes/metahuman-zuri.json" \
  target/zuri.glb --overlay "$actors/overlay" --lod low --expressions
```

Rust keeps its standard 22 body joints plus two eyes, or the 57-joint first-person profile. The 125-joint Studio clip pack belongs with its own GLB. Rust's Medium and Low select body meshes of about 24k and 10k triangles before coverage cuts and added wardrobe geometry. The native packs store a color atlas and expression deltas. The Balanced setting and `--triangles` control the direct Studio file.

Swap `wardrobe.hair`, equipment or compatible `garmentTextures` in the native recipe and assemble again. A different pattern, neckline, physique or face needs another Studio fit. The examples use skinned outfits and require no runtime cloth or tissue solve. This export leaves project approvals, the original demo cast and visual baselines alone.

## Prepare from the local engine installation

From the repository root with workspace dependencies installed, run the following on a machine with hardware WebGPU, Node, Python 3, FFmpeg and the engine's MetaHuman Creator core data. Skip the first command when the 18-frame Body Library is already prepared.

```bash
./bin/studio parahuman bodies prepare
node packages/parahuman/studies/metahuman-faces/build.mjs --install
node packages/parahuman/studies/metahuman-faces/check.mjs
```

The builder finds the installed engine as the body extractor does. Set `UE_ROOT` to the installation directory containing `Engine` to override discovery. The read-only compression kernel uses the installed Linux Oodle shared library. Set `UE_OODLE_LIBRARY` to the matching library to override discovery. Unreal Editor can stay closed. Preparation reads local files without generating a cloud rig.

The default output is `workspace/metahuman-faces`. Both scripts accept a different output directory as the first positional argument. Use `--reuse` to resume a bake with the same model and solver settings. Use `--viewer-only` to repack the portable page after UI changes. Run a full bake after changing the model, the input presets or the physical fields. `--install` also updates the Studio host's optional `packages/parahuman-data/.bodies/face-study.html` served at `/face-study.html`. This directory is excluded from game data exports and source control.

For an earlier face bake, use `node packages/parahuman/studies/metahuman-faces/build.mjs --reuse --install` once. This reuses the existing fields while adding any missing jaw and neck responses, body registration, skin maps, `inputs/motion.gz` and `inputs/game-rigs.json` from the local MPFB packs. Rerun with `--reuse` after changing the DNA control mix in `sources.mjs` or Motion Builder's joint definitions. Add `--hosted-only` to skip the larger portable file when updating just the server. The checker reads the portable file.

Automatic analysis uses `xsada_face_base_fp32_v2_0_0.uasset` from the engine's StreamingADA plugin and the WebAssembly binary from the study's ONNX Runtime Web dependency. During preparation these go into the ignored inputs folder. A fresh bake without the plugin retains manual speech. The hosted solver assets load on demand from `/face-study-data/`. The portable page includes both. Upgrade the Studio server alongside the hosted study when coming from the hand-timed version.

## How it works

- Both game profiles are reloaded at original and reduced detail on all 18 frames. The checks cover triangle counts, retained contact vertices, the joint hierarchy, weight bounds and sums, rest pose, socket pivots, blinking, oral movement and independent translation of all four FPS limbs.
- The source reader decodes the evaluated face state stored in each preset. The shared DNA supplies geometry layout and UVs. The head model couples 870 joint positions, 24,049 welded skin vertices, teeth and both eye meshes. The face states are in common identity coordinates before alignment to any particular body.
- Jaw, chin and cheekbone controls use a regularized least-squares fit to the local geometry and bind-pose PCA basis. The other structural controls apply geometric constraints registered to the preset's own landmarks, pivots and ear skinning weights. The model approximates skeletal support without explicit skull geometry.
- The eye fit samples the actual surface along rays from each eye joint. The margin moves along the new ray with the original signed clearance. The thicker fold follows the lid and blends into surrounding skin. The source cap behind the visible eyelid is occluded in the section view. The coupling ratios are authoring choices, not anatomical measurements.
- The baker fits two curved 23 × 25 grids per side and solves six pressure distributions on tethered skin. It calibrates swept volume and settles each addition on a four-layer tetrahedral pad. Subtracting the native pad response avoids settling the original face twice. Under-eye pressure also spreads into the adjacent upper cheek. Material parameters and tissue boundaries are artistic approximations.
- The viewer combines these cached fields on the welded surface, eases motion toward eye and mouth contacts, corrects for volume on the edited structure and protects small triangles in creases. It does not solve a new physical equilibrium for every combination.
- A third continuous sheet spans both sides of the jaw and throat. Its chart follows the turn under the chin. The firm masseter is attached at the sides of the jaw. Under-chin and upper-neck pressure share the transition and settle under gravity.
- The body fit aligns the reference head to each frame. Epic's blend mask transfers the selected physique along the neck before tissue edits. All 92 boundary vertices remain body-owned. Exports write one welded surface with UV splits and normals shared across those splits.
- A two-tile atlas pairs the preset's 1K color and normal maps with shared body detail from the installed V1 base color and Chr0011 normal. Body color is matched to each neck, with a transition on both sides of the UV seam. This approximates the final skin material. The viewer shades the irises and uses the preset's cavity lighting.
- The motion pack takes a subset of the installed `SKM_Face.dna` LOD 0 joint matrices, corrective control products, neutral rotations and skin weights. The evaluator rebuilds joint offsets from each edited rest shape. The bilateral control mix is authored here. It reuses the shared archetype rig across identities, without running the full Unreal animation graph or a custom rig build per person.
- The eyelids follow the native gaze and cheek response. A blink also closes the remaining distance between paired margin vertices according to the aperture at the same gaze and expression. A surface falloff carries that correction through nearby folds. The turned globe supports the exterior lid and cheek, excluding the hidden cap.
- The lower teeth and tongue use the original weights on the connected oral mesh. The shared `T_Teeth_BaseColor` texture supplies enamel, gums and tongue colour. Additional contact corrections meet the inner lip edges, roll the lower lip toward the upper incisors, round the mouth opening and keep the tongue tip under the cutting edge. These are fitted approximations. The study has no dynamic wrinkle maps or full collision simulation.
- The checker tests 109 shapes, seven eye and expression cases and five speech cases per identity, all 522 original head/frame fits and six standard plus three animated textured character GLBs. It checks the embedded voice and plays the exported clips, comparing the authored jaw and speech keys and their midpoints with the live deformation. The export interpolates samples between keys. Source heads have existing self-contact at folds. Inspect novel extreme combinations before adopting them.
- With the speech model installed the checker also solves both example recordings, moves the second line by 400 ms to verify cue timing and checks the reloaded AutoSpeech mouth and dental positions against the preview.
