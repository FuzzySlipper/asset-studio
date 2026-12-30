# Finger animation on existing body and FPS clips

Use `studio motion hands` when the wrist and prop already go where they should. For an empty hand, shape the fingers with timed controls. For a tool, fit the grip to that hand and that tool first with [motion grip](fps-authoring.md). A saved local quaternion is specific to the bind and mount used for the fit.

## Try it

The examples use a Wandering traveler pack with named FPS actions. Set `HELD` to its held-item directory. Use the character's own clip names and grip when working on another project.

```sh
OUT=$(mktemp -d)
studio motion hands "$HELD/parahuman-traveler.glb" --clip FPS_Fists_Idle \
  --layer docs/motion/specs/hands/signal.hand.json --as FPS_Signal --out "$OUT/signal.glb" --json

cp docs/motion/specs/hands/settle-tool.hand.json "$HELD/rigs/blacksmith_hammer.weapon-rig.json" "$OUT/"
studio motion hands "$OUT/signal.glb" --clip FPS_Melee_Equip@blacksmith_hammer \
  --layer "$OUT/settle-tool.hand.json" --as FPS_Melee_Take@blacksmith_hammer --out "$OUT/hands.glb" --json
```

The [signal](specs/hands/signal.hand.json) starts from the existing fists, loosens the left hand, points with the right index, opens, and returns to the original pose. The [hammer](specs/hands/settle-tool.hand.json) closes only the right index and middle fingers over 160 ms. The other three digits continue holding the handle. The tool remains attached throughout. Grasping a prop off a table also needs a trajectory and a handoff cue.

The output is a copy of the input GLB with new rotation samples for the requested fingers. With `--as`, both the original and the derived animation are available. A new variant can extend the final pose of a short idle to the last hand key. Without `--as`, times must fit the selected clip. Existing wrist, arm, helper, prop and camera channels keep their original accessors. Sidecar files stay separate. Use a fresh output path for iteration.

## Author a layer

```json
{
  "schema": "hand-layer/1",
  "fps": 60,
  "right": {
    "digits": ["index"],
    "keys": [
      { "time": 0, "weight": 0 },
      { "time": 0.28, "shape": { "curl": { "index": 0.04 }, "spread": 0.1 } },
      { "time": 0.63, "weight": 0 }
    ]
  }
}
```

- `left` and `right` have independent keys. Omit a hand to keep it unchanged. Omit `digits` to control all five fingers. Unspecified selected fingers take a resting shape. Use a mask to protect other authored fingers.
- `time` is in seconds. Keys ease between local rotations. A later key wins at the same time. Original digit sample times and the new key times supplement the bake grid, which defaults to 60 Hz.
- `weight` mixes from the original animated rotation at each sample (0) to the layer (1, default). Before and after the keys the first and last values hold. Use zero at the boundaries to return to a moving source.
- `shape.curl` maps thumb, index, middle, ring and pinky individually from 0 (extend) to 1 (close). `tension` biases unspecified resting curls from −1 to 1. `spread` gathers or fans the fingers from −1 to 1. `cup` from 0 to 1 bends the outer knuckles. `opposition` turns the thumb base in degrees. The rig supplies local axes and limits.
- `rig` on a key reads `fingerQuaternions` from a weapon-rig file relative to the layer JSON. Alternatively, `grip` takes an inline map of joint name to local xyzw values and overrides those joints' shape angles. Maintain a grip across an interval with the same lock at both ends and full weight.
- In TypeScript use `bindHandLayer(root, skeleton, 'R')` once, then `animateHandLayer(clip, layer, {keys, digits})` for a clip or `layer.apply(handAngles(shape), grip)` inside an existing solve. These use the same fitted axes as the grip solver. The independent hand layer works with articulated MPFB full-body and 57-joint FPS characters.

## Between clips

Inspect the source tracks at the seam first. An absent finger channel and a fully keyed return to a generic pose need different treatment.

The `motion-sequence/1` stitcher carries the last authored local position or rotation across missing tracks. If the sequence starts before that channel exists, it uses the first available sample. When a new clip authors the channel again it takes over with the normal entry blend. An intentional release needs keyed motion.

For a **keyed** idle at a join, put a `handTransition` window on the incoming segment. The following excerpt replaces the right hand's motion from 0.20 s before the overlap until 0.12 s after it. It leaves the left hand, the root and the body clock intact.

```json
{
  "schema": "motion-sequence/1",
  "name": "sit_and_reach",
  "segments": [
    { "clip": "Sit" },
    { "clip": "Reach", "blendSec": 0.18,
      "handTransition": { "R": { "beforeSec": 0.20, "afterSec": 0.12, "includeArm": true } }
    }
  ]
}
```

Mark a window bounded by two good poses. The stitcher uses those poses and bounded endpoint velocities to connect them. Set `L` and `R` independently. Wrist and finger channels are included by default. `includeArm` extends the change through the forearm, upper arm and clavicle. Internal loop seams remain visible. This is local interpolation for free hands, so avoid bridging over a deliberate prop exchange or loaded support. Position-critical gestures need a moving target and a fitted arm solve. The [seated drink example](../../packages/motion/studies/motionbricks/README.md#hand-transitions-and-station-variants) follows the moving thigh through a single captured motion.

## Verify

Review the normal game camera and close views such as `--views hand-fingers,hand-palm`. A hammer grip may be outside the FPS frame. Use the game's FPS context and the matching prop, scale and socket. Compare the saved grip through the loaded clip. A quaternion match preserves any existing fit errors. Refit on a different body or different handle.

The [MotionBricks chair experiment](../../packages/motion/studies/motionbricks/README.md#hands-on-the-lap) uses the same finger controls with its own moving lap surface, two-bone arm solve and optional body-conditioned free motion. All of that fitting happens offline. The FPS example relies on its own authored arm animation.
