# Finger animation on existing body and FPS clips

Use `studio motion hands` when the wrist and prop already go where they should. For an empty hand, shape the fingers with timed controls. For a tool, fit the grip to that hand and that tool first with [motion grip](fps-authoring.md). A saved local quaternion is specific to the bind and mount used for the fit.

Both paths use the same solver. `motion grip` decides what a hold looks like; this page is for how the fingers move over time. Use [`motion grip-check`](fps-authoring.md) to measure the finished clip against the prop, in first or third person.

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

## Persistent hand intent

Use a cue when a hand has a job that outlasts its current body clip. The first frame of a new segment does not clear that job. Each hand has its own state. The mixer composes the body, repairs any marked hand transitions and then applies the active intents. Body clips still own the torso, legs and unclaimed hand.

For example, a villager can notice a passerby while holding a cup. This excerpt assumes that the preceding clip has already closed the fingers around the cup. At the start of the overlap, the right hand captures its current wrist transform relative to the chest and its fitted local finger rotations. The next two actions have no instructions for the right hand.

```json
{
  "schema": "motion-sequence/1",
  "name": "GreetWithCup",
  "glb": "greeting-source.glb",
  "fps": 60,
  "segments": [
    { "clip": "LiftCup" },
    {
      "clip": "Notice",
      "blendSec": 0.30,
      "handIntents": [
        { "side": "R", "timeSec": 0, "mode": "hold", "anchor": "spine_03", "prop": "DrinkingCup" }
      ]
    },
    { "clip": "Wave", "blendSec": 0.23 },
    { "clip": "Settle", "blendSec": 0.20 }
  ]
}
```

The [complete example](../../packages/motion/studies/motionbricks/greeting.sequence.json) adds left palm support, frees it for the wave and gives the right arm back to the drinking motion while retaining the grip. The final release leaves the cup on the table.

| Mode | Behavior until the next cue on this side |
| --- | --- |
| `hold` | Capture finger rotations. The arm follows its clip unless anchored. Optionally attach a named prop at its current offset to the wrist. |
| `support` | Keep the captured wrist position, orientation and fingers fixed in world space or relative to a named node. |
| `reach` | Ease the wrist toward a supplied `position`, with optional `rotation`, then track the target. |
| `rest` | Ease into a relaxed fitted hand or an authored `shape`. An optional anchor also governs the arm. |
| `release` | Park the held prop at its current world pose and blend back to the body's hand tracks. The parked prop stays there until picked up again. |
| `free` | Return control to the authored tracks. When leaving a hold this also hands the prop directly back to its authored path. |

**Clock.** `timeSec` is measured from the start of the trimmed segment including its incoming overlap. Commands fire once on the first traversal. A loop or another action can supply keys for the same bones without overriding an active grip. `blendSec` on a cue is separate from the segment crossfade. It defaults to zero for hold and support, 0.22 s otherwise. Start a new cue during a blend to capture the pose already reached.

**Coordinates.** `anchor` names a node in the loaded rig or scene, or `world`. Wrist `position` uses metres and `rotation` uses xyzw. Unspecified components are captured. For example, use `thigh_l` for a moving lap and `spine_03` for a chest-relative carry. A second hand can support the prop by naming it as an anchor. Give a rigid prop a single driving hand. To transfer ownership, release the giver and issue a hold to the receiver at the same timestamp. Both hands must already be at the prop.

**Grip.** Supply a hand-layer `shape` or a `grip` map of joint name to local xyzw rotation to override captured fingers. For a first-person grip, omit anchor and position to preserve the authored arm and camera path. The controller assumes articulated MPFB arms and a rigid object represented by a named scene node. It retains a grasp, so fit the grasp and ensure physical clearance before acquisition.

### Bake and verify

```sh
studio motion sequence greeting.sequence.json --out greeted.glb --json
studio motion preview --glb greeting-source.glb --sequence greeting.sequence.json \
  --at 7.6 --views three-quarter-right --focus hand_r --out wave.png
```

The bake uses one source GLB. The GLB path is relative to the sequence document. Use `--glb` to override the source path. The output has one assembled animation with the original scene and meshes. Use the sequence on a matching fitted character. A full scene is needed for props named in the cues.

The JSON report distinguishes wrist reach error in the solver from drift measured by reopening the output at 120 Hz or twice the bake rate, whichever is higher. Drift is measured after each blend from the first fully controlled sample until the next change. Look for `maxPropDriftMm` in wrist space, `maxAnchorDriftMm` in anchor space and `maxFingerAngleDeg` in the captured grasp. A span with no steady samples has no drift estimate. A stationary but poorly seated prop can pass a drift check. Inspect finger contact and penetration separately. Keep existing foot, body and seam checks.

### Live TypeScript playback

Use one controller per fitted actor. Send changes once. The controller restores the prior underlay before it advances the body mixer and applies active hand constraints last.

```ts
import { createHandIntentController, type HandCommand } from '@asset-studio/motion';

const hands = createHandIntentController({ root: scene, skeleton });
function step(simTime: number, dt: number, changes: HandCommand[] = []) {
  hands.update(simTime, () => mixer.update(dt), changes);
}
// At contact, send [{ side: 'R', mode: 'hold', prop: 'DrinkingCup', anchor: 'spine_03' }].
// Later call step without changes until the hand gets another job.
```

Use a monotonically increasing simulation clock across clip changes. `hands.current('R')` exposes the active command. `hands.reset()` restores the underlying body and clears ownership. After discontinuous seeks rebuild state from the relevant cue history, or use the baked clip for random access. This API handles a single actor's hands. Game code decides when an interaction starts, whether to interrupt it and where a released object goes next.

## Two actors and one prop

Use `createHandIntentGroup` to run several fitted actors on the same monotonic clock. Each actor keeps its own bone names. Register the actual prop once. Two right hands have different identities, even when both skeletons call the wrist `hand_r`.

```ts
import { createHandIntentGroup, createPropHandoff } from '@asset-studio/motion';

const from = { actor: 'giver', side: 'R' } as const;
const to = { actor: 'receiver', side: 'R' } as const;
const hands = createHandIntentGroup({ giver, receiver }, { Cup: cup });
const offer = createPropHandoff({
  prop: 'Cup', from, to, secureSec: 0.22, deadlineSec: offerStartSec + 2,
});

// At the giver's fitted pickup pose
hands.update(pickupSec, advanceBodies, [{ ...from, mode: 'hold', prop: 'Cup' }]);

// On each subsequent tick, including during the shared grip
function step(t: number, updateBodies: () => void, cancel: boolean) {
  hands.update(t, updateBodies, () => {
    if (t < offerStartSec) return [];
    return offer.advance(t, {
      owner: hands.owner(cup),
      ready: receiverWilling && handAvailable && bothGripsInContact(),
      cancel,
    });
  });
}
```

`giver` and `receiver` are `{ root, skeleton }` pairs. Supply the unmodified body motion in `updateBodies`. The group applies existing holds and supports before calling the function that returns new commands. This lets `bothGripsInContact` inspect the actual prop and both solved poses on this tick. The caller owns the reach paths, grip fit, willingness and availability decisions. Reserve the receiving hand for this action through support.

- On first contact the receiver supports the prop and follows its movement. The giver still drives it.
- A broken contact resets the confirmation time. Cancellation, a missed absolute deadline or loss of the original owner ends the offer. If the giver still holds the object, the giver can retract it or keep carrying it.
- At confirmation the group releases the giver and acquires the receiver in one update. The prop keeps its parent and world pose. The default 0.16 s blend eases the supported arm back to its body motion. Use `blendSec: 0` for coordinated paths that already match position, orientation and velocity.
- Use `offer.phase` and `offer.decidedAt` to schedule the follow-through. For placement, issue `{ ...to, mode: 'release' }` at surface contact after a successful transfer. Start a new offer for the next exchange. After a discontinuous seek reset the group and replay the interaction with a fresh offer.

The [two-person cup study](../../packages/motion/studies/motionbricks/README.md#two-person-cup-handoff) includes a skinned grip check, a delayed catch, cancellation and a verifier for the exported scene. This API lives in the TypeScript playback and authoring layer. The existing sequence JSON still addresses a single actor.

### Planning a standing pass

For two people walking in opposite directions, first choose a common prop centre and height. Express each actor's measurements in their own stop frame in metres, with +Z along their lane and +Y up. Measure the shoulder after turning toward the partner. Rotate the fitted wrist-to-prop vector into this same frame. Set `across` to the signed X distance from the lane to the meeting point.

```ts
import { planPassingStops, type PassingReach } from '@asset-studio/motion';

function plan(giver: PassingReach, receiver: PassingReach, height: number) {
  const result = planPassingStops([giver, receiver], height);
  return result.reachable ? result.stops : undefined;
}
```

For each lane, stop `forward` metres before the meeting point. The planner uses 83% of available shoulder-to-wrist length by default. This leaves space to bend the elbow. If a walker has to stop earlier, compare their actual remaining distance to `maxForward`, the full extension at that height and lateral offset. A missing intersection calls for a different lane, a lower or higher exchange, or withdrawal. A reachable target still needs the contact check before ownership changes.

The [Market Lane study](../../packages/motion/studies/motionbricks/README.md#standing-handoff-on-market-lane) demonstrates separate approach and departure clocks, an open-palm refusal and a reach that times out. The caller supplies the lane geometry. This function does not handle navigation or obstacles.

### Using a game navigation system

Call `planRendezvous` when the characters choose to interact or when their approach becomes blocked. Use a planar frame in metres, with yaw in radians measured from +Z toward +X. Each input walker supplies X, Z, initial yaw and a positive speed in metres per second. The two formation poses are measured in the same local exchange frame, in giver then receiver order.

```ts
import { planRendezvous, type MeetingRequest } from '@asset-studio/motion';

function meeting(request: MeetingRequest) {
  const plan = planRendezvous(request);
  if (!plan) return; // Keep the current carrier and wait for a clear route.
  return { target: plan.centre, stops: plan.stops, paths: plan.routes };
}
```

The `navigation` field implements `MeetingNavigation`. Provide `clear(a, b, radius)` for an unobstructed segment or a single placement when the points coincide. `from(start, radius)` prepares a query for that walker. The returned function takes a destination and returns a polyline including both endpoints, or `undefined` if unreachable. `marketNavigation` is the standalone flat-ground implementation. Supply `candidates` to constrain the meeting centre to game-selected points.

The planner tests joint placements at 15° intervals. It scores travel time, turning and waiting, and rejects approaches that compete for the same corridor. Use the returned transform on the shared interaction once. Bring the walkers to their individual poses before confirming hand contact. On a new plan, use current positions after braking. The [live Market Lane example](../../packages/motion/studies/motionbricks/README.md#live-navigation-and-handoffs) includes the player, animated turns and a GLB verifier.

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
