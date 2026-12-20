# Motion Authoring v1 — Range-Limited Controls

Status: approved design, active. Owner package: `@asset-studio/motion` (Parahuman adapter at
`@asset-studio/motion/parahuman`).

> **First-Person (FPS) & Weapon Rig Authoring:** See the dedicated agent handoff & reference guide at
> [docs/motion/fps-authoring.md](./fps-authoring.md) for `fps-context/1`, `weapon-rig/1` (`parts` &
> `movingParts`), `weaponIk`, edge-leading melee, 3D `WeaponRigGizmo`, 2H off-hand IK & slip
> diagnostics, Motion Studio FPS Lab, and `ctx.mountMotionWorkspace` project tabs.

## Goal

Let people (studio UI) and agents (CLI / JSON) author simple humanoid motions without touching raw
bone transforms. Every editable degree of freedom is a named **control** with an anatomical meaning and
a valid range, so an arm raise can't go through the torso or beyond what a shoulder can do. Complex
motions are built by combining control tracks and reusable **primitives** (e.g. the start of a wave =
`arm.raise` + `elbow.bend` + `hand.curl` 0→1→0).

Limits are data in a per-rig **control profile**, so other rigs (e.g. a canine quadruped) are just
another profile. v1 ships one profile: the Parahuman default rig (`parahuman-mpfb-123-v1`).

## Non-goals for v1 (planned follow-ups)

- **IK targets & scene props (v2).** Import test props (chair, desk), helper scripts to seat the
  character, IK target helpers to put hands on a surface, then author the remaining motion (e.g. typing)
  with controls. The v1 design keeps this possible: IK will *write control values*, never bones, so
  limits and validation still apply.
- **Trigger-finger hand pose.** `hand.curl` covers our fidelity for now; a `hand.trigger` scalar can be
  added later alongside it.
- Per-finger controls, physics, automatic foot planting, non-humanoid profiles.

## Concepts

| Concept | What it is |
| --- | --- |
| Control profile | Per-rig data file: controls, ranges, joint mapping, coupling rules, stances, primitives. |
| Control | One named scalar (`R.elbow.bend`), anatomical units (degrees, metres, or 0–1), with min/max. |
| Stance | Named full set of control values (`rest`, `relaxed`). The base a motion starts from. |
| Primitive | Named, parameterised snippet that writes several controls over a time span (`arm.raise`, `oscillate`). |
| Motion spec | JSON source of truth (`motion-spec/1`): stance + layers of tracks/primitives. Baked to a normal clip. |

### Anatomical angles, not rig angles

Control values are **absolute anatomical angles** measured from anatomical zero (standing, arms hanging
at the sides with palms facing the thighs, legs straight, head forward). They are independent of the
rig's bind pose: the profile measures the fitted rest pose at load (e.g. the default Parahuman body binds
with the upper arm ≈42° raised and the elbow ≈38° bent) and converts. So `R.arm.raise = 90` always means
"arm horizontal", for every body preset.

### Joint frames

MPFB2 bone axes point in arbitrary directions, so each control rotates about an axis derived from the
fitted rest-pose geometry and the body frame (character up, forward = +Z, outward), carried along by the
parent bone. This matches Parahuman's existing model-space rotation convention
(`setMpfbBoneModelRotation`). Twist and corrective helper bones are not controls: Parahuman's
`applyTwistAndHelperSolve` derives them from the 54 main bones every frame.

## Parahuman v1 control list

`{S}` = `L` or `R` (left/right of the character). Positive direction listed first.

### Body, pelvis, spine, head (11)

| Control | Unit | Range | + means | Bones |
| --- | --- | --- | --- | --- |
| `body.turn` | deg | −180..180 | turn to the character's left | `Root` (yaw) |
| `pelvis.height` | m | −0.50..0.10 | rise (− = drop/crouch) | `pelvis` |
| `pelvis.shift` | m | −0.10..0.10 | shift to the left | `pelvis` |
| `pelvis.tilt` | deg | −15..25 | tip forward (anterior) | `pelvis` |
| `pelvis.roll` | deg | −15..15 | left hip up | `pelvis` |
| `spine.bend` | deg | −25..80 | bend forward | `spine_01..04` (0.20/0.25/0.30/0.25) |
| `spine.lean` | deg | −35..35 | lean to the left | `spine_01..04` |
| `spine.twist` | deg | −45..45 | turn chest to the left | `spine_01..04` |
| `head.nod` | deg | −60..50 | chin down | `neck_01` 0.6 / `head` 0.4 |
| `head.tilt` | deg | −45..45 | ear to left shoulder | `neck_01` / `head` |
| `head.turn` | deg | −80..80 | look left | `neck_01` / `head` |

### Arms, per side (10 × 2)

| Control | Unit | Range | + means | Bones / joint |
| --- | --- | --- | --- | --- |
| `{S}.shrug` | deg | −10..40 | shoulder up | `clavicle_{s}` |
| `{S}.shoulder.reach` | deg | −20..25 | shoulder forward (protraction) | `clavicle_{s}` |
| `{S}.arm.raise` | deg | 0..180 | arm elevation from hanging | `upperarm_{s}` swing (+ clavicle rhythm) |
| `{S}.arm.direction` | deg | −60..135 | plane of raise: −60 behind, 0 to the side, 90 forward, 135 across the body | `upperarm_{s}` swing |
| `{S}.arm.twist` | deg | −70..90 | external rotation (range narrows when raised) | `upperarm_{s}` twist |
| `{S}.elbow.bend` | deg | 0..150 | bend (hinge) | `lowerarm_{s}` |
| `{S}.forearm.turn` | deg | −80..80 | palm up/forward (supination) | `hand_{s}` about the hand axis (MPFB `lowerarm_twist_*` bones follow the hand, so the forearm twist is solved) |
| `{S}.wrist.bend` | deg | −70..80 | palm toward forearm (flexion) | `hand_{s}` |
| `{S}.wrist.tilt` | deg | −30..20 | toward thumb (radial) | `hand_{s}` |
| `{S}.hand.curl` | 0–1 | 0..1 | open → fist | Parahuman hand-curl solver (finger bones + contact morph) |

`arm.raise` + `arm.direction` is the standard "elevation + plane of elevation" parameterisation of the
shoulder. It is easier to reason about than three Euler angles and makes the cone limit a simple table.

### Legs, per side (7 × 2)

| Control | Unit | Range | + means | Bones / joint |
| --- | --- | --- | --- | --- |
| `{S}.leg.raise` | deg | −30..120 | thigh forward (hip flexion) | `thigh_{s}` |
| `{S}.leg.out` | deg | −30..45 | thigh out to the side (abduction) | `thigh_{s}` |
| `{S}.leg.twist` | deg | −40..45 | toes out (external rotation) | `thigh_{s}` twist |
| `{S}.knee.bend` | deg | 0..135 | bend (hinge) | `calf_{s}` |
| `{S}.ankle.bend` | deg | −50..40 | toes up (− = point; >20 only under body weight, e.g. crouching) | `foot_{s}` |
| `{S}.ankle.tilt` | deg | −15..35 | sole inward (inversion) | `foot_{s}` |
| `{S}.toes.bend` | deg | −30..60 | toes up | `ball_{s}` |

Total: 45 controls. Ranges start from standard human range-of-motion tables and get tuned visually.

## Coupling rules and safety

Independent min/max per axis is not enough for ball joints: combinations inside every limit can still be
anatomically impossible or push a limb through the body. v1 adds:

1. **Shoulder cone.** Allowed `arm.raise` depends on `arm.direction`: up to 180 forward/side, ≤60 behind,
   and a minimum raise in the across-the-body directions so the upper arm clears the chest.
2. **Scapulohumeral rhythm.** Above ~30° of `arm.raise`, roughly a third of the elevation comes from the
   clavicle automatically (on top of `shrug`). This is what makes overhead raises look right.
3. **Twist narrows with raise.** Internal rotation range shrinks as the arm goes up.
4. **Hamstring coupling.** `leg.raise` max is 90 with a straight knee, rising to 120 as `knee.bend` passes 60.
5. **Collision check (report, don't solve).** Capsules for head, chest, abdomen, pelvis, thighs, shins,
   upper arm, forearm and hand, scaled by shoulder width. The chest/abdomen capsules are offset ~4.5 cm
   forward of the spine bones (the spine sits near the back of the torso). The validator reports
   overlaps with time span and worst depth. Warning by default, error with `--strict`.

Clamping happens after layers are combined (see below). Every clamp is reported, so an agent can see how
far out of range it asked for.

## Stances

- `rest` — the rig's bind pose expressed as controls (measured at load).
- `relaxed` — natural standing: arms at the sides (`arm.raise` ≈8, `elbow.bend` ≈12), slight `hand.curl`
  (≈0.2). Default base for motion specs.

## Motion spec (`motion-spec/1`)

```json
{
  "schema": "motion-spec/1",
  "rig": "parahuman-mpfb-123-v1",
  "name": "Wave_Start",
  "fps": 30,
  "duration": 1.6,
  "loop": false,
  "stance": "relaxed",
  "layers": [
    { "primitive": "arm.raise", "side": "R", "start": 0.0, "end": 0.5,
      "params": { "raise": 150, "direction": 20 } },
    { "track": "R.elbow.bend", "mode": "set", "ease": "inOut",
      "keys": [[0.0, 12], [0.5, 100]] },
    { "primitive": "oscillate", "start": 0.5, "end": 1.6,
      "params": { "control": "R.elbow.bend", "from": 80, "to": 115, "hz": 2.5 } },
    { "track": "R.hand.curl", "keys": [[0.0, 0.2], [0.3, 0.7], [0.6, 0.0]] }
  ]
}
```

Layer semantics, evaluated per control per frame:

- Start from the stance value.
- Layers apply in order. `mode: "set"` (default for `track`) overrides; `mode: "add"` adds an offset.
- Tracks hold their first value before the first key and their last value after the last key
  (`"hold": false` makes them contribute nothing outside their keys). Ramp primitives ease from whatever
  is underneath to their target and hold it after `end`; oscillators only act inside `[start, end]`.
- Errors carry a JSON path and, for unknown controls, a "did you mean" suggestion.
- Ease per segment: `linear`, `in`, `out`, `inOut`, `step`.
- After all layers: apply coupling rules, clamp to ranges, record clamps.

### v1 primitives

`arm.raise`, `arm.lower`, `elbow.bend`, `hand.open`, `hand.close`, `head.nod`, `head.shake`,
`spine.breathe`, `shrug`, `crouch` (solves hip/knee/ankle together for a pelvis drop so the feet stay
roughly planted; default drop 0.15 m, deeper drops hit the 40° ankle limit and report the clamp), and
`oscillate` (cosine between two values on any control starting at `from`, with `hz` and `fade`: waving,
nodding, a typing bounce). Primitives are data in the profile (kinds `ramp`, `oscillate`, `crouch`), so
new ones of an existing kind don't need code. `studio motion describe` lists them with their params.
Example specs live in [`specs/`](specs/).

## Baking

`bakeMotionSpec(spec, target)`:

1. Evaluate controls at `fps` (coupling, clamping, collision check).
2. For each frame, convert controls to model-space joint rotations on the live Parahuman rig, run
   `applyTwistAndHelperSolve`, and evaluate the hand-curl solver at the `hand.curl` value (finger
   rotations plus the `body.hand.{S}.morphTargetInfluences` contact morph).
3. Sample all 123 bones into a normal `AnimationClip` (root motion from `body.turn` / `pelvis.*`).

The baked clip goes into the Motion Studio clip library like any other, so the existing retargeter,
root-motion modes, mirroring and GLB export all apply. The spec stays the editable source.

## API surface (`@asset-studio/motion`)

```ts
loadControlProfile(id): ControlProfile             // parahuman-mpfb-123-v1 bundled
createControlRig(profile, skeleton, rest): ControlRig
  // get/set values, applyToSkeleton(), measure() (reads controls back from a pose)
validateMotionSpec(spec, profile): { errors, warnings, clamps, collisions }
bakeMotionSpec(spec, rig, opts?): { clip, report }
describeProfile(profile): ProfileDescription        // JSON for agents: controls, ranges, stances, primitives
```

## Agent interface

Node-worker commands `motion.describe`, `motion.validate`, `motion.bake`, exposed through the Go CLI:

```bash
studio motion describe [--preset P] [--json]
studio motion validate wave.motion.json [--strict] [--no-diagnostics] [--json]
studio motion bake wave.motion.json --out wave.glb [--preset P] [--surface mannequin] [--json]
studio motion bake wave.motion.json --project ../my-game   # motions/<id>.glb + motions/<id>.motion.json
```

`validate`/`bake` exit 1 when the report is not ok. The baked GLB carries the Parahuman mesh (surface
mode selectable) with one clip; only bones that leave rest are keyed.

`validate`/`bake` return a structured report: clamps (control, time, requested vs applied), collisions
(segments, time), and per-frame diagnostics (hand, foot and head world positions) so an agent can check a
motion numerically.

### Previews (v1)

Agents can also ask for rendered images of a motion:

```bash
# Turnaround at one moment: front, right, back, left (+ optional three-quarter views)
studio motion preview wave.motion.json --at 0.8 --views turnaround --out wave-0.8.png

# One direction at one moment (azimuth degrees around the character, optional elevation)
studio motion preview wave.motion.json --at 0.8 --azimuth 30 --elevation 10 --out wave-30deg.png

# Filmstrip: several moments from one direction
studio motion preview wave.motion.json --times 0,0.4,0.8,1.2 --views front --out wave-strip.png
```

- Named views: `front`, `back`, `left`, `right`, `three-quarter-left`, `three-quarter-right`, `top`;
  `turnaround` = front/right/back/left. Azimuth 0 = facing the camera, positive = camera moves to the
  character's left.
- Output: one contact-sheet PNG (rows = times, columns = views, labelled) plus a JSON sidecar with the
  camera, time and control values for each cell. `--surface stick|mannequin|styled` and `--preset` pick
  the character look; `--feed` publishes the sheet to the Studio Hub feed.
- How it renders: the Go CLI starts a loopback-only HTTP server for the run (zero-server embed bundle,
  Parahuman packs, the spec) and drives headless Chromium (`STUDIO_CHROMIUM` or `chromium` on `PATH`,
  WebGL via SwiftShader when there's no GPU). The page bakes the spec, renders each requested cell and
  posts the PNGs back to the loopback server, then the CLI assembles the sheet. The Author tab uses the
  same renderer for its "snapshot turnaround" button.

## Studio UI

A new **Author** tab in Motion Studio (Parahuman loaded):

- Sliders grouped by region (Body, Spine & Head, L/R Arm, L/R Hand, L/R Leg). Each slider is bounded by
  its current effective range (coupling applied), so impossible values can't be entered.
- Timeline with keyframe markers per control; "key changed" / "key all"; scrub with the existing player.
- Primitive palette with parameters; layer list (reorder, mute, set/add).
- Mirror L↔R; snapshot current pose to keys.
- Clamps and collisions highlighted inline.

## Milestones

1. Profile + control rig: joint frames, ranges, coupling, `measure()` round-trip. Tests.
2. Motion spec, layering, primitives, collision check, bake to clip; node-worker + `studio motion`
   `describe` / `validate` / `bake`. Tests.
3. Previews: `studio motion preview` (turnaround / azimuth / filmstrip contact sheets).
4. Author tab in Motion Studio (sliders, timeline, primitives, snapshot turnaround, save to project).
5. Example specs (wave, nod, shrug, point, idle breathe, crouch) and tuning against them.

## Testing

- Round-trip: `set` → `applyToSkeleton` → `measure` returns the same values, for every control.
- Each control at min/max gives the expected world direction (e.g. `arm.raise` 90 → upper arm horizontal).
- Random sampling inside limits: no limb/torso intersections beyond tolerance for allowed combinations.
- L/R mirror symmetry; stances bake without clamps; example specs validate cleanly.

## Storage

Each project keeps `motions/<id>.motion.json` (the editable source) plus the baked `motions/<id>.glb`,
indexed by the catalog. The Author tab saves both; `studio motion bake` writes both when given
`--project`.
