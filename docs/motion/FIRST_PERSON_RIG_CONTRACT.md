# First-Person Rig Contract (`first-person-v1` / `fp-view-68`)

> **Status:** Locked. New first-person arms, clips and weapons use this rig.
> **Machine-readable source of truth:** [`first-person-rig-contract.json`](../../packages/motion/src/authoring/first-person-rig-contract.json)

The arms, hands and legs are those of [`ue5-core-82`](HUMANOID_RIG_CONTRACT.md): same joint names, parents and axes. What differs is where they hang from. The root is the **eye**, not the floor, and the weapon and camera have joints of their own. A first-person clip therefore stores what the camera sees.

Full-body clips don't play on this rig, and its clips don't play on a full body. Gloves, sleeves, finger poses and hand grips carry over from a UE5-axis body.

## Joints (68)

| Joint | Parent | Moves | What it is |
| --- | --- | --- | --- |
| `root` | none | never | The eye point. Identity. |
| `camera` | `root` | position, rotation | Camera motion on top of the player's view. Rests at identity. |
| `weapon_r`, `weapon_l` | `root` | position, rotation | The held weapon, in view space. |
| `pelvis` | `root` | position, rotation | Carries the legs, for kicks. |
| `spine_05` | `root` | position, rotation | The chest. Carries both clavicles. |
| arms and hands, 27 a side | as in `ue5-core-82` | rotation | `clavicle`, `upperarm`, `lowerarm`, `hand`, four arm twists, four palm bones, 15 finger joints |
| legs, 4 a side | as in `ue5-core-82` | rotation | `thigh`, `calf`, `foot`, `ball` |

The list is fixed, so every first-person clip and body has the same joints. Arms without legs still carry the leg joints; they cost nothing to skin.

Clips brought over with `motion retarget --first-person` also slide `upperarm_*` and `thigh_*`, because the hands lead and the shoulder takes up the difference in arm length. Playback must apply those positions.

## Axes

Right-handed, metres, `+Y` up, `+Z` the way the camera looks, `+X` the viewer's left. At most four weights a vertex.

- **`camera`**: `+Z` is the view direction. glTF and three.js cameras look down `-Z`, so turn one 180° about `Y` when you attach it. Rusty Engine's held-item space also looks down `-Z`; the same turn converts it.
- **`weapon_*`**: the origin is the primary grip, `+Z` runs along the barrel or blade, `+Y` points to the top of the weapon. Every weapon has its grip at the same place on the joint, so weapons of one family can share clips.
- **Body joints**: exactly as `ue5-core-82`.
- **Arm twists**: the same four chains and shares as `ue5-core-82` (`twistChains`). Baked clips contain them, and follow a limb past 180° so they don't jump.

## Playing it

1. Put `root` at the camera, turned so `+Z` looks where the camera looks.
2. Play the clip. Apply `camera` to the view if you want the clip's camera motion.
3. Hang the weapon on its joint with `asset.extras.firstPerson.weapon.mount` from the clip file (position, quaternion, scale). `weapon.joint` says which hand.

The weapon and hands already agree, so no runtime IK is needed. To add sway or recoil to everything, move `root`. To move the weapon alone, move `weapon_r` and then solve each arm to keep its hand where the clip has it relative to the weapon.

`cameraImpulses` in a motion spec still go to the `.marks.json` file for the game to play. They are not baked into `camera`, so nothing is applied twice. Specs have no camera track yet, so baked clips leave `camera` at rest.

## Making arms and clips

[The first-person standard](first-person-standard.md) is the whole process for a game, from arms and skins to checks. These are the single steps.

```bash
# Arms from any Parahuman (MetaHuman, GNM or MPFB) exported with --headless
studio motion convert-rig headless.glb --rig fp-view-68 --out arms.glb

# A grip solved on those arms, then clips solved on their proportions
studio motion grip --rig-glb arms.glb --weapon-glb rifle.glb --out-weapon-rig rifle.weapon-rig.json
studio motion bake fps_rifle_idle.motion.json --rig fp-view-68 --skeleton-only \
  --reference-rig arms.glb --weapon-rig rifle.weapon-rig.json --out rifle_idle.glb

# Clips you already have for other arms
studio motion retarget bought.glb --all-clips --first-person --rig fp-view-68 \
  --reference-rig arms.glb --source-eye 0,0,0 --out bought_fp.glb
```

`convert-rig` finds the eye between the eye joints, or from the head on a body without them. Pass `--eye-anchor x,y,z` to set it. The point is kept in `asset.extras.firstPerson.eyeAnchorM`.

The root of a clip is the camera it was **solved for**, including any eye offset in the FPS context. It may sit a little away from the arms' own rest eye. That is fine: `spine_05` and `pelvis` are keyed from the clip's root, so they land correctly.

`motion finish`, `build-pack` and `build-bank` are for full characters (they plant feet) and refuse this rig.

## Hand axes and older grips

GNM and MPFB hands are turned 98-136° from UE5 hands. A hand socket or finger pose made on one kind is wrong on the other. `motion grip` now measures the hand it solves on and writes `"handAxes": "ue5"` when it has UE5 axes; `bake`, `validate` and the FPS Lab convert those when they solve on another body. A weapon rig without the field is read in the solving body's own hand, as before.

UE5 hands also have a palm bone between the wrist and each finger. Until 2026-12-31 `motion grip` ignored it when saving, which turned the fingers by 5-25° on every UE5 or MetaHuman body, first and third person. **Solve grips made on those bodies before then again.** Grips on GNM and MPFB bodies with their own rigs are not affected.

## What was left out

- **Corrective joints.** MetaHuman has 105 a side for the arm and hand. Measured on seven starter clips from the camera, leaving them out moves visible skin by a median of about 1 mm or less, and by at most 5.6 mm at the 98th percentile. They exist only on MetaHuman, and would be wrong whenever a game adjusts the arms at runtime.
- **Head, neck and lower spine.** Never in view. Their skin weights go to `spine_05` or `pelvis`.
- **Weapon parts.** Slides, bolts and magazines belong to the weapon's own model and clips.

## Earlier first-person profiles

| Profile | Status |
| --- | --- |
| `ue5-fps-72` | Superseded. A floor-rooted subset of the full body with no weapon or camera joint. |
| `mpfb-57-fps` | Legacy. Existing games keep it until their arms are exported again. |
