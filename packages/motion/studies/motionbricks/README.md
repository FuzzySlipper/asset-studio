# MotionBricks chair study

Can a villager walk up to a fixed chair from different directions, turn, sit, wait and rise? This is an offline authoring trial with a browser player. It uses the four fitted Chaos near bodies on a flat floor. Each body has its own 125-joint pack. The chair faces +Z with the top of the seat at 0.45 m. Place body and chair in the same station frame. The clips include travel, so applying a second walk displacement would double it.

## Reproduce

Use Node 24 and the normal Studio pnpm install. Set `PEOPLE` to the directory containing `man.glb`, `woman.glb`, `keeper.glb` and `maid.glb` from the Chaos people content. Run these commands from this study directory. On den-agents, `art-tools resources agents-motionbricks-chair` identifies the reusable CPU inputs. Set `LAB` to that path, use a separate new `OUT` directory and skip the download steps.

On another machine, prepare the [NVIDIA MotionBricks](https://github.com/NVlabs/motionbricks) example with Git LFS. The graph and sample BVHs stay outside version control here. The BVHs are under NVIDIA's Sample Data Evaluation License (`assets/motions/LICENSE.txt` there): internal evaluation only, and neither they nor anything derived from them may be passed on. Don't put this study's takes into the seed library, a game or a public repo.

```sh
LAB=$(mktemp -d)
GIT_LFS_SKIP_SMUDGE=1 git clone https://github.com/NVlabs/motionbricks.git "$LAB/upstream"
GIT_LFS_SKIP_SMUDGE=1 git -C "$LAB/upstream" checkout 54fc563aeaaf819a753d72cc9fdc6713989cdd43
git -C "$LAB/upstream" lfs pull --include="motionbricks/assets/onnx/soma/mmm_v6_soma_fp32.onnx,assets/motions/soma/sitting/**,assets/motions/soma/locomotion/bs_1d_linear/Neutral_walk_forward_002__A057.bvh"
npm install --prefix "$LAB/runtime" --ignore-scripts onnxruntime-node@1.23.2
```

Generate twelve takes once. Refit and verify without running the network again.

```sh
OUT=$(mktemp -d)
ESBUILD=../../../../node_modules/.bin/esbuild
RULES=../../../parahuman-data/packs/skeleton.aspack
node checks.ts
node generate.ts "$LAB/upstream" "$LAB/runtime" "$OUT/takes"
"$ESBUILD" bake.ts --bundle --platform=node --format=esm --outfile="$OUT/bake.mjs"
"$ESBUILD" verify.ts --bundle --platform=node --format=esm --outfile="$OUT/verify.mjs"
node "$OUT/bake.mjs" "$OUT/takes" "$PEOPLE" "$OUT/bank" "$RULES"
node "$OUT/verify.mjs" "$PEOPLE" "$OUT/bank"
node preview.mjs "$PEOPLE" "$OUT/bank" "$OUT/chair-study.html"
```

Open `chair-study.html` directly in a WebGL2 browser. Choose the body, approach, playback speed and camera. Drag to orbit, scroll to zoom or use the named events to pause and inspect. **Stay seated** repeats a quiet window with a short crossfade until **Stand up**. A requested stand finishes on the upright pose with **Replay** available. With automatic playback the end resets to the beginning of the trial. The player supplies the hold and reset. The baked sequence has a finite seated section and ends standing.

For a different seat height, provide a comma-separated body list, filename filter and height in metres to the bake. Keep packs for different heights in different directories.

```sh
node "$OUT/bake.mjs" "$OUT/takes" "$PEOPLE" "$OUT/lower" "$RULES" man,keeper,maid,woman Chair_0_slow_L 0.40
node "$OUT/verify.mjs" "$PEOPLE" "$OUT/lower"
node preview.mjs "$PEOPLE" "$OUT/lower" "$OUT/lower.html"
```

## What is generated

1. `chair.ts` reads the example's approach-to-sit, seated and stand targets from [the sitting Smart Primitive](https://github.com/NVlabs/motionbricks/blob/54fc563aeaaf819a753d72cc9fdc6713989cdd43/assets/smart_primitives/soma/sit.smart_primitive.json). The walk-in is sampled from the supplied walk at 0.82× or 1.08×. Lead means the forward foot at the handoff to the model. Approach angles are −55°, 0° and +55°. The target is registered to the chair using the seated hips of each capture.
2. `model.ts` performs three FP32 CPU inferences per take via the [SOMA ONNX interface](https://github.com/NVlabs/motionbricks/blob/54fc563aeaaf819a753d72cc9fdc6713989cdd43/docs/onnx_inference.md). These generate the turn, descent and stand. The four-frame history is updated at the early transition into the descent. Context and target frames are normalized to +X, with 6D rotation columns. Masked inputs repeat a valid pose because zero axes gave non-finite predictions in the single-target step. Boundary frames are trimmed and local rotations corrected at both ends. The seated motion and final settling come from the example BVHs.
3. `generate.ts` writes [Foundry](../../../../docs/motion/foundry.md) `soma-motion/1` takes at 30 Hz, with Y-up metres and global xyzw quaternions. Study-specific `marks` in those source files are **frame indices**. They drive the chair fitter. The exported `motion-marks/1` events are **seconds**, and the lean cue precedes a 35 mm fitted pelvis rise.
4. `fit.ts` and `contacts.ts` adapt each take to the loaded bind. They use fitted arm and leg lengths, foot surfaces, a pelvic support patch, the character's finger closures and Parahuman twist/helper rules. A long planted turn can be split into two supports with a short foot adjustment while the other foot bears weight. The arm and finger solve measures the clothed thigh and hand surfaces. Clothing follows the skeleton without cloth simulation. This fitted chair solve is specific to these bodies. The shared SOMA importer can consume the same source takes independently.

## Hands on the lap

The normal bake uses a relaxed free hand. Each fitted hand has a local palm frame, joint axes, a thumb opening measured from its bind, and a separate contact clock. The right hand settles three frames earlier and releases two frames earlier. The marks file includes `handRestL`, `handRestR`, `handReleaseL`, and `handReleaseR` in seconds. These are blend targets. The mesh probe measures the resulting clearance independently.

1. Search five lateral positions and a pitch/roll grid at rest. Settle each digit using its own skin samples, then score the fitted positions over three frames. Keep one orientation and a leg-relative anchor through the hold.
2. Move the wrist in an arc and solve the elbow. Bound the lift by clipping projected hand edges against the moving lap triangles. A cloth fold can cross an edge even when both end vertices are clear. Smooth the correction subject to the clearance bounds. Recheck entry and release at quarter-frame intervals using the player's local interpolation.
3. Review `Both hands`, `Left hand` and `Right hand` in the player. These cameras turn with the body. For a matched comparison, pass a previous bank after the body list to `preview.mjs`.

### Optional HandPrior pass

[HandPrior](https://github.com/AIGAnimation/HandPrior/tree/afa946a20f8a375bbc37692cf3085f0007aa9c6b) supplies free-finger variation once per source take. The CPU trial used the TorchScript model, template, metadata and statistics in its `blender_addon/data` folder. Set `DATA` to that folder and `PY` to a Python environment with NumPy, SciPy and CPU PyTorch 2.10.0. On den-agents the trial installation is under `workspace/handprior-cpu` in Studio, with `data` and `venv/bin/python`.

```sh
node prior-input.ts "$OUT/takes" "$DATA" > "$OUT/bodies.json"
OPENBLAS_NUM_THREADS=1 "$PY" ../../../../workers/py/handprior/infer.py "$DATA" \
  < "$OUT/bodies.json" > "$OUT/prior.json"
node "$OUT/bake.mjs" "$OUT/takes" "$PEOPLE" "$OUT/hands" "$RULES" man,keeper,maid,woman '' 0.45 "$OUT/prior.json"
"$ESBUILD" verify-hands.ts --bundle --platform=node --format=esm --outfile="$OUT/verify-hands.mjs"
node "$OUT/verify-hands.mjs" "$PEOPLE" "$OUT/hands" man,keeper,maid,woman 120 > "$OUT/hands.json"
node preview.mjs "$PEOPLE" "$OUT/hands" "$OUT/hands.html" man,keeper,maid,woman "$OUT/bank"
```

The adapter maps SOMA-30 to the model's 24-joint T pose in centimetres and masks local wrist rotations. The kernel uses 160-frame windows, a 150-frame stride, ten frames of history and a fixed seed. The chair bake takes 36% of clamped finger bend and 18% for the thumb, fading out before rest. It ignores the predicted wrist and twist. Raw closure looked tight on the approach. Omitting the prior file keeps the mechanical fit and lets the viewer isolate the learned contribution. A missing take or length mismatch falls back to relaxed fingers for the entire take. The [shared hand layer](../../../../docs/motion/hand-layer.md) supports authored gestures and prop overrides separately.

### Measured on the four dressed Chaos bodies

The prior bank for the table is the **pre-hand** chair bake at `517a71a`. The second column of results combines the new mechanical fit with HandPrior. The network is faded out during rest. The table cannot attribute contact improvement to the network.

| Reloaded GLB measurement | Previous | Layered |
| --- | ---: | ---: |
| Seated palm crossings, five poses per hand | 480 / 480 | 0 / 480 |
| Seated digit or mixed-edge crossings | 453 / 480 | 0 / 480 |
| Palm crossings through entry, hold and release at 120 Hz | 26,181 / 37,344 | 0 / 37,344 |
| Digit or mixed-edge crossings in the same window | 24,752 / 37,344 | 0 / 37,344 |
| Nearest fingertip gap, median / p95 | 6.1 / 22.9 mm | 2.2 / 5.1 mm |
| Peak material-pair drift per hold, median / p95 | 4.4 / 6.3 mm | 2.8 / 4.3 mm |
| Peak wrist acceleration in the window, 30 Hz differences | 6.71 m/s² | 5.04 m/s² |
| Largest local wrist / finger step, 30 Hz, entire clip | 7.12° / 1.20° | 6.42° / 7.88° |

The verifier samples from 24 frames before seated to 19 frames after lean at the requested multiple of 30 Hz. It casts deformed hand edges against triangles whose three dominant joints are thigh joints. The strict palm subset requires both endpoints to be hand-weighted. It ignores hits within 0.2 mm of an endpoint. The palm and digit counts can overlap. It also checks both hands against each other for 1.2 s from lean. No mutual crossings were detected in the new takes. Gaps are unsigned distances from the nearest palm or distal finger vertex to a thigh triangle, measured at five poses. A palm vertex and the barycentric material point opposite it are fixed at first seated contact for the drift check. The highest layered palm gap was 8.2 mm. A small gap at one point leaves other fingers free to hover. These are sampled mesh checks with a limited surface mask, without force or full cloth validation.

The separate 60 Hz Rusty Engine comparison covered 18 landmarks including all ten distal finger joints, 429,408 position pairs in total. Peak difference was 0.00122 mm. The test used the four fitted binds with no engine repairs. A blind review found only a slight seated improvement at gameplay distance. The close views make the change easier to see.

## A drink at the table

Start with the fitted chair bank above. The cup study uses the four 55° approaches per body (two speeds and two lead feet). The other approaches run through the table in this layout. The table is on the actor's right, with a 754 mm work surface and a handleless 75 mm diameter tumbler. All coordinates are in the chair station frame.

```sh
BANK="$OUT/bank" # or "$OUT/hands" for the optional prior
"$ESBUILD" cup-bake.ts --bundle --platform=node --format=esm --outfile="$OUT/cup-bake.mjs"
node "$OUT/cup-bake.mjs" "$PEOPLE" "$BANK" "$OUT/drink" "$RULES"
"$ESBUILD" verify-drink.ts --bundle --platform=node --format=esm --outfile="$OUT/verify-drink.mjs"
node "$OUT/verify-drink.mjs" "$PEOPLE" "$OUT/drink" man,keeper,woman,maid 120 > "$OUT/drink/audit.json"
node preview.mjs "$PEOPLE" "$OUT/drink" "$OUT/drink.html"
```

Open the HTML locally. **Follow action** moves in as the actor sits. **At the table** keeps the wider framing. For hand contacts, use **Cup**, **Grip**, **Right hand**, or **Sip**. Event buttons seek the start of each phase. Drag to orbit, scroll to zoom, or move the timeline with the arrow keys at 60 Hz. **Save GLB** exports the selected performance from a fresh character decode, with the chair, table, cup, gaze, expression and liquid animation. The room is for viewing. **Studio view** hides it.

The optional trailing bake arguments are a comma-separated body list and a source clip substring. For example, `man Chair_55_slow_L` bakes a single performance. Each source lasts 8.3 s. The quiet hold is extended by 5.2 s, matching the existing clock speed at both ends. The feet follow the original chair performance. Body motion, furniture and prop paths are authored offline.

- `cup-grip.ts` fits the right palm and five fingers to a cylinder in the hand's fitted axes. A separate distal patch prevents a knuckle alone from winning the contact score. The thumb is encouraged to oppose across the far side. The hand sits at an angle to the vessel so the wrist can stay straighter at the mouth.
- `drink.ts` redirects the arm around the table during the turn. It refits a gathered palm over the knee, turns the gaze ahead of the reach, leans into the grip and holds the other hand against the moving lap. The cup leads the loaded motion. The arm solve follows it from lift to placement. During the sip the rim pivots at a moving lower-lip vertex identified from the fitted jaw morph. Fingers release after placement.
- Each `*.motions.glb` is a body-only pack for its corresponding Chaos near character. `*.motions.marks.json` has events in seconds. Match `*.drink.json` by clip name and sample its frames at the recorded fps. Position `p` is the vessel centre in metres, rotation `q` is xyzw. `face` follows the expression order in `cup-track.ts`. `gaze` is additive local yaw and pitch in radians. `fill` is the drink level as a fraction of vessel height. The liquid is a level plane with a falling intercept during the sip.
- `verify-drink.ts` reloads both assets and samples the actual hand, arm, face and body skin against analytic station shapes. It reports the worst observed values and times per take. The wall, cylinder and tabletop checks are vertex probes. The spread of wrist position in cup space is measured from lift to placement. Each zone records the largest nearest-vertex gap over that interval. These tests do not cover all triangle intersections, beverage dynamics, or arbitrary furniture.

At 120 Hz on all 16 fitted clips with HandPrior, peak wrist displacement in cup space was 0.292 mm or less. The largest rim-to-lip distance during the sip was 0.682 mm. The worst nearest hand-zone gap was 1.272 mm. The closest body vertex cleared the tabletop by 7.43 mm. The seated right forearm-to-middle-knuckle angle on `man` at 3.80 s went from 39.12° on `Chair_55_slow_L` to 18.17° on `Drink_55_slow_L`. A separate native Rusty Engine sample of 18 body landmarks at 60 Hz matched the browser math within 0.002 mm across all four packs. Cup and facial playback were checked with the scene exports separately.

### Hand transitions and station variants

The two common causes of the empty grasp are different. The chair source already moves the two arms together as the actor leans forward. The seated correction originally faded into that captured pose. `chair-hands.ts` now carries the placed hand on its own moving thigh, staggers the release, moves the wrist next to the hip as the torso leans, and eases into a relaxed shape. It constrains the arm path against the dressed leg as the surface turns from horizontal to vertical. This pass runs on the drink bake outside the seated action. The original source clips are preserved.

Try a bench, rectangular table and narrow beaker by supplying a [station file](trestle.station.json) as the last argument. The same source pack can feed both bakes. The HTML and the exported GLB read the station from the drink sidecar.

```sh
BODIES=man,keeper,woman,maid
node "$OUT/cup-bake.mjs" "$PEOPLE" "$BANK" "$OUT/trestle" "$RULES" "$BODIES" Chair_55_ trestle.station.json
node "$OUT/verify-drink.mjs" "$PEOPLE" "$OUT/trestle" "$BODIES" 60 > "$OUT/trestle/audit.json"
node "$OUT/verify-hands.mjs" "$PEOPLE" "$OUT/trestle" "$BODIES" 120 transitions > "$OUT/trestle/transitions.json"
node preview.mjs "$PEOPLE" "$OUT/trestle" "$OUT/trestle.html"
```

Use the following `station-spec/1` proxies. Dimensions are in metres in the existing chair frame.

- `tabletop` is a horizontal box or a round cylinder. Its top is the centre height plus half the thickness.
- `cup` is a circular cylinder. X and Z set the placement, Y comes from the tabletop. Size controls the body diameter, height, grip fit and rim. Colour changes the glaze.
- Omit `seat` for the original chair. A box named `seat` without a backrest draws a bench at the supplied X and Z. Keep its top at the height of the source pack. A different height requires a new chair fit first.

The beaker example is 64 × 138 mm on a 783 mm table, compared to 75 × 116 mm on a 754 mm table. Its wider seat initially clipped a calf on one approach. Moving the bench back 54 mm restored approach clearance. This illustrates why clearance and reach checks still matter after changing props.

At 60 Hz across the 32 fitted performances (two layouts × four bodies × two paces × two lead feet), maximum grip drift was 0.321 mm. On the man's slow left-lead rise the smallest distance between the two middle knuckles increased from about 156 mm to 427 mm. This separation is a diagnostic for this particular free-hand action. It would be inappropriate as a minimum-distance rule on a two-handed carry. The optional `transitions` mode of the hand verifier tests hand edges against thigh triangles from two seconds before seated through contact, and from lean through the next 2.2 seconds. Ignore the seated hold drift field in this mode.

This setup assumes a right-hand cylindrical grasp, a seat-facing +Z frame and a precomputed approach. A handle, a second hand on the object or a different movement around the furniture needs a new grasp or approach. See [hand animation](../../../../docs/motion/hand-layer.md#between-clips) for the shared sequence mixer.

## Interrupted drink and persistent hand intent

The [greeting fixture](greeting.ts) takes the player's portable **Save GLB** result for `Drink_55_slow_L`. It prepares five actions for testing. The lift stops below the mouth. The actor notices someone, waves and settles, then continues the drink. The three greeting pieces have an empty right hand keyed near the lap. A body blend alone leaves the cup suspended. This is a controlled conflict, not a spontaneous interruption detector.

The [sequence file](greeting.sequence.json) gives the cup to the right hand at the first greeting overlap. The wrist stays relative to the chest and the fingers stay closed. The left hand rests against the moving thigh until it is needed. When the actor resumes drinking, the original wrist motion takes over while the hold keeps the fitted grip. The cup is parked at set-down.

To reproduce from this directory, set `DRINK_GLB` to the portable scene and `OUT`, `RULES`, and `ESBUILD` as above. Use a current motion library and Studio worker build.

```sh
"$ESBUILD" greeting.ts --bundle --platform=node --format=esm --outfile="$OUT/greeting.mjs"
node "$OUT/greeting.mjs" "$DRINK_GLB" "$OUT/greeting-source.glb" "$RULES"
cp greeting.sequence.json "$OUT/"
studio motion sequence "$OUT/greeting.sequence.json" --out "$OUT/interrupt.glb" --json > "$OUT/report.json"
jq 'del(.segments[].handIntents)' "$OUT/greeting.sequence.json" > "$OUT/body-only.json"
studio motion sequence "$OUT/body-only.json" --out "$OUT/body-only.glb"
node preview.mjs --greeting "$OUT/interrupt.glb" "$OUT/interrupt.html" "$OUT/body-only.glb"
```

Open the player, click **Wave**, and switch versions. Both are paused at 7.60 seconds. The player uses the complete exported scenes. The comparison removes the hand cues and keeps the same body blend. For live handovers, cue timing and the independent drift audit, see [persistent hand intent](../../../../docs/motion/hand-layer.md#persistent-hand-intent).

On the original man, the exported 60 Hz clip sampled at 120 Hz showed less than 0.003 mm prop drift during the 3.2 s interruption. At the resulting handover the next hold starts a new measurement interval. The 17.1 s performance also includes an approach, pickup and set-down. A separate check over the whole loaded carry measured 0.3451 mm peak displacement in wrist space, including the earlier authored lift. Changing grip geometry still calls for a new fit.

Rusty Engine d81e8d7b8 retained 194 of the 196 animation channels in this example. Body and cup transforms sampled within 0.001 mm of the Studio player. The native clip decoder skips the two morph channels for the face and liquid. See rusty-engine task #13223.

## Two-person cup handoff

Start from the seated drink bank above. Both bodies sample the quiet part of their own `Drink_55_slow_L` take. The exchange starts and ends seated. The [group hand controller](../../../../docs/motion/hand-layer.md#two-actors-and-one-prop) advances both characters, applies the current hold and any supporting arm, then evaluates contact before switching control.

```sh
"$ESBUILD" exchange-bake.ts --bundle --platform=node --format=esm --outfile="$OUT/exchange-bake.mjs"
node "$OUT/exchange-bake.mjs" "$PEOPLE" "$OUT/drink" "$RULES" "$OUT/exchange"
node exchange-preview.mjs "$PEOPLE" "$OUT/exchange" "$OUT/handoff.html"
```

Open `handoff.html` locally in a WebGL2 browser. **Inspect grip** pauses at contact or withdrawal with two simultaneous views. Use the arrow buttons to step at 60 Hz. The status line distinguishes the single driver from a second hand in contact. Select a single camera to orbit and zoom. **Save GLB** exports a self-contained scene with two prefixed skeletons, chairs, table, exactly one cup, expressions and a liquid surface. The surrounding room and lighting belong to the player. This scene is for playback and inspection. Its prefixed joint names differ from a single-body runtime pack.

For verification, save the GLBs into the same directory as their `*.exchange.json` files. Each sidecar includes participant IDs, fitted grip heights, lip vertex IDs, event times and per-frame ownership. The verifier measures the animation reloaded from the GLB. It takes only timing, identities, landmark IDs and ownership labels from the sidecar.

```sh
"$ESBUILD" verify-exchange.ts --bundle --platform=node --format=esm --outfile="$OUT/verify-exchange.mjs"
node "$OUT/verify-exchange.mjs" "$OUT/exchange" '' 120 > "$OUT/exchange/audit.json"
jq '.[] | {name,ok,owners,overlapSec,checks}' "$OUT/exchange/audit.json"
```

Each command accepts a trial name substring as a filter. Put it last for the bake and player. For verification it replaces the empty string before the sampling rate.

| Trial | First shared grip | Decision | Final location |
| --- | ---: | ---: | --- |
| Man offers to woman | 3.350 s | 3.583 s | Receiver's side |
| Receiver starts 0.82 s late | 4.167 s | 4.400 s | Receiver's side |
| Woman declines | None | 3.350 s | Original spot |
| Keeper offers to maid | 3.350 s | 3.583 s | Receiver's side |
| Woman offers to man | 3.350 s | 3.583 s | Receiver's side |

`exchange.ts` defines the 664 mm round table, placements, clock and 86 × 172 mm beaker. The taller vessel provides room for two full grips. `exchange-actor.ts` fits each right hand to the cylinder and measures the height of the deformed grip to allocate upper and lower bands. The free arm stays on the lap. Both reaches clear the table edge before opening around the cup. `exchange-bake.ts` runs a single path through pickup, offer and either the sip or a return. The receiver can support only when both wrists are within 2 mm of target, each closed grasp has palm, thumb and finger vertices within 4 mm of the wall, and the deepest sampled penetration is under 1 mm. A 0.22 s uninterrupted requirement takes 14 intervals at 60 Hz. The subsequent action starts from the actual decision time.

Across all five exported scenes sampled at 120 Hz, the closest sampled arm or hand vertex cleared the tabletop by 7.87 mm. Without the pullback on the way to and from the lap, the fingers passed up to 24 mm inside the top. The largest wrist-to-cup displacement while loaded or supporting was 0.051 mm. The four accepted takes had at least 14.14 mm between the bounded hand surfaces, 0.17 mm or less cup travel per sample at transfer, and a lip-to-rim gap under 0.69 mm throughout the sip window. The declined take never gave the receiver ownership.

The verifier checks the order and timing against ownership annotations, measures arm and hand vertices against analytic furniture and vessel proxies, and bounds the gap between triangles whose vertices are all assigned to the active hands. A positive bound rules out overlap for those triangles at the sample. For efficiency it reports hand separation only within 50 mm. It does not cover every garment, the pedestal, continuous collision between samples, grip force, friction or fluid simulation. The seat layout and reach curves are authored for this station. New bodies need a fitted bank and another audit.

## Standing handoff on Market Lane

Two villagers approach from opposite directions, stop, exchange the cup and pass each other. The recipient walks away carrying it. Start with the MotionBricks CPU install and the four fitted bodies from [Reproduce](#reproduce). Run from this study directory. This bake uses the walk and the upright pose before a sit directly. You can skip generating the chair and seated drink banks.

```sh
"$ESBUILD" passing-bake.ts --bundle --platform=node --format=esm --outfile="$OUT/passing-bake.mjs"
node "$OUT/passing-bake.mjs" "$LAB/upstream" "$LAB/runtime" "$PEOPLE" "$RULES" "$OUT/passing"
node exchange-preview.mjs "$PEOPLE" "$OUT/passing" "$OUT/market-lane.html"
```

Use a separate output directory for each study. Optionally append a trial substring such as `man_woman_late` to each command that reads or generates takes. Open the HTML locally in a WebGL2 browser. **Follow the exchange** moves in and cuts to the receiver during a successful transfer. The approach angle hides much of the receiving hand behind the cup. **Full walk** holds a wide camera throughout. **Footwork** shows the stop and restart. **Inspect grip** jumps to the first shared grip or the withdrawal and tracks both sides of the cup through departure. **Receiver side** follows the recipient for a closer look. Save each GLB alongside its `*.exchange.json` and run

```sh
"$ESBUILD" verify-exchange.ts --bundle --platform=node --format=esm --outfile="$OUT/verify-exchange.mjs"
node "$OUT/verify-exchange.mjs" "$OUT/passing" '' 120 > "$OUT/passing/audit.json"
jq '.[] | {name,ok,owners,checks,feet:.metrics.plantDriftMm,clearance:.metrics.laneClearanceMm}' "$OUT/passing/audit.json"
```

The GLB includes both prefixed skeletons and the one cup. The market scenery, lights and cameras belong to the viewer. Play the action once. The actors have passed each other and the cup can have a different owner at the end.

### Motion and timing

- `passing-walk.ts` conditions MotionBricks on two stride phases at 0.84× and 0.98× speed. Each has a generated transition into a stationary pose turned toward the other lane and another into walking. The stand can last until a decision without changing either step speed. The boot solver uses each fitted sole, filters pelvis corrections and keeps the lower of the two soles grounded through heel-to-toe changes. A separate smoothed pelvis trajectory reduces the vertical jolt of the loaded arm at footfall.
- `passing-bake.ts` places parallel lanes 812 mm apart. [Passing stop planning](../../../../docs/motion/hand-layer.md#planning-a-standing-pass) uses each fitted shoulder, arm length and wrist-to-cup offset to choose a stopping distance. Cup height is the mean raised shoulder height less 166 mm. The giver brings the cup forward. Only after the receiver can support it do the two grips transfer using the [same contact rules](#two-person-cup-handoff) as the seated take.
- `passing-actor.ts` adds head turns, eye contact, reactions, fingers, reach and retraction. `passing-clearance.ts` measures the dressed body in the walker's horizontal frame and smooths a shoulder adjustment for free hands. Its weight fades to zero before the grip. The verifier checks the final deformed hand edges against the torso and leg triangles separately.
- The sidecar records placements, the shared target, individual arrivals, departures, flat foot locks, decision, and prop ownership. MotionBricks supplies the body transitions. The interaction is authored with a common clock, measured reach and a kinematic controller. Game code would supply routes, a local floor, interruptions and willingness.

| Trial | Decision | Final carrier |
| --- | ---: | --- |
| Man to woman | Transfer at 3.90 s | Woman |
| Woman arrives later | Transfer at 4.70 s | Woman |
| Woman declines with an open palm | Cancel at 3.35 s | Man |
| Keeper to maid | Transfer at 3.90 s | Maid |
| Woman to man | Transfer at 3.90 s | Man |
| Receiver stops 340 mm short | Timeout at 4.90 s | Man |

### Standing checks

For the six Chaos takes sampled at 120 Hz, maximum drift of a material sole patch during a marked plant was 0.49 mm, with under 0.001 mm during the stop. The lowest foot sample was 0.41 mm below the floor. The largest gap under both boots was 0.93 mm. During the pass, the smallest gap between the two dressed body meshes projected onto the lane separation axis was 36.8 mm. Wrist drift in the cup frame stayed under 0.071 mm through support and carry. The four completed exchanges had 233 ms of shared grip. The failed reach left over 94 mm between the receiving hand vertices and the cup proxy.

`verify-passing.ts` measures the same sole vertices throughout each supplied flat lock. That drift figure excludes the rest of each step, including rolling contacts. It also checks floor clearance throughout, hand-edge crossings with the sampled body surfaces and projected separation when the pelvises are within 700 mm along the lane during departure. Hair, every possible mesh intersection and continuous collision between samples are outside those checks. The test uses straight level lanes with space to pass. The current body and vessel trajectories are fitted to this setting.

## Live navigation and handoffs

The live player needs the **accepted** standing take for the two villagers. Put `standing_man_woman_accept.glb` and `standing_man_woman_accept.exchange.json` in `$OUT/passing` as described above. The GLB is the **scene** export from the standing player. The fields below assume the timing of that bake. An optional last argument to `live-preview.mjs` selects the stem of another on-time, accepted standing pair with the same timing.

```sh
node live-preview.mjs "$OUT/passing" "$OUT/market-live.html"
```

Open the HTML directly in a browser. In **Route view**, drag the two villagers, set their headings and paces, and move, add or remove barrels. The small pale ring is the planned exchange centre. The two coloured rings beside it are the destinations. The arrows point along the walkers' current headings.

1. Choose **Crossing paths**. Press **Start** and then **Block route** about one second into the walk. You can pause on approach to give yourself more time. Both walkers finish a safe step. The new plan can change the meeting location and orientation. Watch the plan number.
2. Try **Follow** or **Gripping hand** for the exchange. The camera changes sides so the cup does not obscure the far hand. **Overhead** and **Route view** keep fixed views.
3. **Replay** repeats the last run's edits on the same simulation ticks. A manual edit during replay takes over. **Reset** returns both villagers to their starting poses on the current layout. Select another preset for a fresh arrangement.
4. On **Road closed**, neither walker has a joint plan. Use **Remove** and click barrels in the middle until a corridor opens. The giver keeps the cup while blocked.

Changes to the layout and pace are live until both actors arrive. Placement and initial facing are editable before the walk. At the destination the pair commits to the fitted pass. The browser also plans short, clear departure segments. It can keep one person still if space runs out.

### Runtime contract

- The shared [rendezvous planner](../../src/authoring/rendezvous.ts) accepts positions, headings, paces, two fitted stop poses and path queries. The study uses a flat 10 × 6.2 m walkable rectangle, inflated circular obstacles and a visibility graph. The same planner can use game-provided queries. See [using a game navigation system](../../../../docs/motion/hand-layer.md#using-a-game-navigation-system).
- `live-session.ts` reads two local stop poses from the standing take. The simulation runs at 60 Hz. Route changes preserve the swing already in progress and brake into double support before replanning. The earlier arrival waits. Once both are planted, the pair performs the calibrated exchange together. The existing supporting hand, skinned grip check and ownership controller govern transfer.
- `live-stride.ts` chooses alternating world-space footprints and includes turn steps. `live-rig.ts` blends the fitted walking poses by step phase, solves knees and ankles to those footprints, and keeps the vessel level. The approach and departure are computed for the route. The gesture from 2.12 to 5.26 s of the reference clip is registered into the chosen world frame. These are authored timings for this pair of motion sources. There is no live ONNX dependency.
- The solver searches a bounded set of joint placements and requires nonintersecting approach corridors. It can wait in a narrow space where a more complex plan with yielding might work. The marked floor is level. Terrain heights, a crowd, free-moving obstacles during the transfer and integration with an actual game's navmesh remain outside this experiment.

### Save and check a run

**Save GLB** writes the performance through the current tick. Use **Run log** at the same paused time for its sidecar. The GLB contains the travellers, the cup and the movable barrels. Market scenery, lights and path overlays stay in the viewer. The log records setup changes, planned positions and paths, phases, support sides and the cup driver. For a complete audit, let playback finish. Save both files under a common stem such as `example.glb` and `example.live.json`.

```sh
"$ESBUILD" verify-live.ts --bundle --platform=node --format=esm --outfile="$OUT/verify-live.mjs"
node "$OUT/verify-live.mjs" "$OUT/runs" '' 120 > "$OUT/live-audit.json"
jq '.[] | {name,ok,checks,events,metrics}' "$OUT/live-audit.json"
```

Seven exported runs included five distinct starts, a mid-walk obstruction and a reopened crossing. At 120 Hz the largest observed drift of the same sole patch during flat support was 0.077 mm. Motion into release measured up to 0.37 mm separately. The worst loaded wrist drift in cup space was 0.116 mm. In the reroute run an extra barrel at 0.85 s moved the planned meeting by 1.51 m. Both planted by 7.19 s and ownership changed at 8.97 s.

The verifier measures both feet and the grip on the reloaded GLB. A flat-support interval requires support at both adjacent keys. The first interpolated release is reported separately. The tests inspect hand-edge crossings against dressed torso and thigh triangles at 30 Hz, pelvis separation, and skinned body vertices near annotated cylinder proxies. Those checks are sampled and do not establish collision freedom for all possible layouts. The motion package also has a deterministic planning sweep. Of 864 random starts and headings across the layouts, 781 had a connected route and found a shared placement. The wall separated the other 83. This last count is for pathfinding only.

## Check turn and landing slip

Measure the whole sequence, including the frames before and after the shoe is fully planted. `verify.ts` skins the actual boot vertices at every sample. Each vertex gets its own horizontal origin when it enters a height band and loses that origin when it leaves. The largest displacement of one continuously low vertex anywhere in the take is the drift for that band. This works independently of the predicted labels and the fitted clip's declared locks. The estimator assumes the stationary floor of this study. It cannot establish contact force.

For a comparison, preserve the original `*.motions.glb` and `*.motions.marks.json` in a separate `BEFORE` directory. Use identical take names and timing. Build the new bank as above. Pass both directories to the player to switch versions at the same time. Choose **Feet** for a 5 cm grid. Watch the right boot of **Man, −55°, slow, R lead** at 2.0–2.4 s. Focus the timeline and use the left and right arrow keys to step by 1/60 s.

```sh
IDS=man,keeper,maid,woman
node preview.mjs "$PEOPLE" "$OUT/bank" "$OUT/compare.html" "$IDS" "$BEFORE"
mkdir -p "$OUT/audit"
for id in man keeper maid woman; do
  ../../../../bin/studio motion audit-glb "$OUT/bank/$id.motions.glb" --reference-rig "$PEOPLE/$id.glb" --target-rig mpfb-123 --fps 60 --json > "$OUT/audit/$id.json"
done
node "$OUT/verify.mjs" "$PEOPLE" "$OUT/bank" "$IDS" 60 "$OUT/audit"
mv "$OUT/bank/report.json" "$OUT/report60.json"
node "$OUT/verify.mjs" "$PEOPLE" "$OUT/bank" "$IDS" 120
```

The optional audit directory pairs each take with Studio's highest inferred slip speed on the same sample clock. At that instant, `inferred.atPeak` checks how far the patch of vertices within 3 mm of the floor in **both** samples moved together. A null movement means no shared vertices. The CLI also reports `humanoid.foot.contactAtPeakSlide`, including travel-relative RMS speed to catch rotation when opposed movements cancel in the mean. Studio's broader zone estimate and warning thresholds stay intact. A zone can include the raised part of a rolling boot.

### Same 48 takes before and after the rolling contact solve

The inputs are the archived `75fe76b` takes. `swing.ts` estimates the part of each fitted sole bearing on the ground halfway between adjacent poses. It compensates for rotation about that patch, and redistributes remaining horizontal travel and heading change over the airborne portion of the step. It keeps the full support anchors and uses the existing height curve. The following are maxima over all 48 takes at 60 Hz.

| Continuous height band | Original drift | Corrected drift |
| --- | ---: | ---: |
| 1 mm | 46.4 mm | 2.6 mm |
| 3 mm | 68.4 mm | 4.2 mm |
| 6 mm | 115.4 mm | 6.1 mm |
| 15 mm | 119.0 mm | 52.1 mm |

The median 3 mm result went from 30.1 to 2.0 mm. At 120 Hz the worst was 68.4 vs 4.3 mm. All 48 improved even in the 1 mm band. At the original peak warning, 41 of 48 takes had at least 3 mm of coherent patch movement in one 60 Hz interval. After correction, at each take's new peak, 44 had under 1.9 mm of coherent movement and four had no shared low vertices. Studio still flagged all 48, with a maximum inferred stance drift of 30.5 mm. Treat that as a request to inspect the roll or landing. The largest main-joint step at 60 Hz rose slightly from 9.99° to 10.39°. Check the motion as well as the floor.

At the revised peaks, the 3 mm patch RMS speed was at or below 45 mm/s in 32 cases, above 45 through 110 mm/s in 11 and above 110 mm/s in one. Four peaks had no shared low material to assess. These are comparisons at the detector's chosen times, not a classification of each entire clip. For example, on the corrected man / +55° slow left-lead turn the detector peaked at 2 s with the lowest point of the suspect shoe 10.8 mm above ground.

## Original measurements and limitations at `75fe76b`

On den-agents, generating and writing 12 takes took 2.2–3.1 s after session and source initialization, using two inference threads. An independent rerun produced identical take files. No GPU or model is required for playback.

`verify.ts` reopens each pack and samples at approximately 60 Hz. Results are per take in `report.json`. Chaos near meshes have four skin weights and identity mesh binds. The verifier uses the first skinned body mesh. It measures the lowest foot skin at every sample and the lowest pelvis-weighted point over the central seat during the seated hold. It tracks each individual foot vertex within 6 mm of the floor during a declared flat support. This avoids measuring the distance between a heel and a toe when the lowest point changes. These local support windows exclude swing, rolling landings and the deliberate repositioning step. Use Studio's separate inferred-stance audit to investigate those intervals.

| 45 cm chair, four bodies × twelve entries | Observed range or worst value |
| --- | --- |
| Lowest foot surface | 1.7 mm below the floor |
| Horizontal movement of a low material point within a lock | 2.3 mm |
| Pelvic support gap while seated | 0.6–4.0 mm |
| Largest main-joint change over one 60 Hz interval | 9.99° |
| Backrest proxy overlaps | None observed |
| Seat pan proxy overlaps | 36 of 48 takes, most pronounced on the long skirt |

Studio's independent `motion audit-glb` on the same 48 clips and reference bodies at 60 Hz flagged foot slide on every take. Its contact inference includes low movement around landing, rollout and pivots. The worst inferred stance drift was 100.1 mm. The per-take 95th percentile of inferred slip speed ranged from 27.9 to 149.1 mm/s. Investigate those transitions even if all explicit locks hold. The cancelling root rotation also generates an orientation warning on each pack, despite the matching Engine binds. To reproduce the broader measurement from the repository root, run

```sh
./bin/studio motion audit-glb "$OUT/bank/man.motions.glb" --reference-rig "$PEOPLE/man.glb" --target-rig mpfb-123 --fps 60 --json
```

The pan and back probes count sampled vertices inside coarse boxes at 20 Hz, including clothing. They do not measure intersection volume. A small pelvis gap does not rule out thigh or fabric intersections, and the shorter bodies tend to sit toward the front edge. On the straight slow left-lead entry at 40 and 50 cm, the same four bodies gave 0.5–4.1 mm pelvic gaps. The higher seat worsened pan overlap. These are diagnostic measurements, not universal thresholds.

A separate one-off check loaded the packs and their bodies through Rusty Engine's `asset-import` and `animation-pose` at `d81e8d7b8`. All four bind signatures matched. For 23,856 pose samples, comparing the pelvis, head, both hands, both ankles and both toe bases to the Three.js playback gave less than 0.002 mm maximum positional difference. This verifies pose transfer outside a running game. The study has no crowd controller, terrain adaptation, simulated forces or in-game interrupt handling.
