# MotionBricks chair study

Can a villager walk up to a fixed chair from different directions, turn, sit, wait and rise? This is an offline authoring trial with a browser player. It uses the four fitted Chaos near bodies on a flat floor. Each body has its own 125-joint pack. The chair faces +Z with the top of the seat at 0.45 m. Place body and chair in the same station frame. The clips include travel, so applying a second walk displacement would double it.

## Reproduce

Use Node 24 and the normal Studio pnpm install. Set `PEOPLE` to the directory containing `man.glb`, `woman.glb`, `keeper.glb` and `maid.glb` from the Chaos people content. Run these commands from this study directory. On den-agents, `art-tools resources agents-motionbricks-chair` identifies the reusable CPU inputs. Set `LAB` to that path, use a separate new `OUT` directory and skip the download steps.

On another machine, prepare the [NVIDIA MotionBricks](https://github.com/NVlabs/motionbricks) example with Git LFS. The graph and sample BVHs stay outside version control here.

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
4. `fit.ts` and `contacts.ts` adapt each take to the loaded bind. They use fitted arm and leg lengths, foot surfaces, a pelvic support patch, the character's finger closures and Parahuman twist/helper rules. A long planted turn can be split into two supports with a short foot adjustment while the other foot bears weight. The hands are directed toward the thighs. Finger contact and cloth dynamics remain approximate. This fitted chair solve is specific to these bodies. The shared SOMA importer can consume the same source takes independently.

## Measurements and limitations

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
