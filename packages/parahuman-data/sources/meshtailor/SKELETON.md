# The game skeleton

MeshTailor carries one ready-made skeleton for human bodies, the **game skeleton**. Any body built on MakeHuman's
13,380 skin points (a MakeHuman or MPFB body, or one made with **New body**) gets it fitted automatically when it is
opened, with its weights, so the dressed figure exports ready to pose. This page is the whole skeleton and its rules,
so you (or your AI helper) can use it in any engine.

Everything here is free to use (MIT, like the rest of MeshTailor).

| File | What it is |
|---|---|
| `skeleton_rules.json` | Every bone (name, parent, kind, rest matrix) and the rules for the twist and helper bones |
| `tools/skeleton_rules.py` | The rules as short reference code (Python and numpy only), to read or port |
| `game_skeleton.js` | What the page loads: the same bones, their weights on the 13,380 points, the body they were made on |
| `test/skeleton_rules_check.py` | The check that guards the reference code (see "Checks") |

## The bones

121 bones in three kinds. Only the **main** bones are animated. The other two kinds are worked out from them every
frame, so an animation never keys them.

| Kind | Count | Names | What they do |
|---|---|---|---|
| Main | 54 | `Root`, `pelvis`, `spine_01` to `spine_04`, `neck_01`, `head`; each side (`_l`, `_r`): `clavicle`, `upperarm`, `lowerarm`, `hand`, three bones for each finger (`thumb_01` to `_03`, `index`, `middle`, `ring`, `pinky`), `thigh`, `calf`, `foot`, `ball` | The skeleton you pose and animate. Names follow the common game convention (the Unreal mannequin's), so most retargeting tools know them. |
| Twist | 16 | `upperarm_twist_01_l`, `upperarm_twist_02_l`, and the same for `lowerarm`, `thigh`, `calf`, each side | Spread a limb's roll along its length, so a turned forearm or thigh twists smoothly instead of pinching at one joint. |
| Helper | 51 | Start with `h_`: `h_deltoid_l`, `h_pec_l`, `h_elbow_l`, `h_knee_l`, `h_glute_l`, `h_belly`, `h_neckback` and so on | Small corrective bones that bulge, slide or hold the skin where it would otherwise collapse: shoulders, armpits, elbows, hips, knees, belly, neck. |

Every point of the body has **eight** bone weights (the four strongest are not enough near the shoulder and hip, where
helpers share the skin). In an exported `.glb` the first four are in `JOINTS_0`/`WEIGHTS_0` and the next four in
`JOINTS_1`/`WEIGHTS_1`; the eight add up to 1. Some engines read only the first four: they still look right in most
poses, but read all eight where you can.

## Frames

`skeleton_rules.json` and `tools/skeleton_rules.py` use one frame: **metres, front +x, left +y, up +z**. Each bone's
rest matrix is its world matrix in the standing rest pose, and its 3x3 part carries a **0.01 scale** (the bones were made
in centimetres, the usual game unit). Keep that scale: the rules only ever use a bone's turn away from its rest
(`G @ rest⁻¹`), so the scale cancels, as long as your matrices carry it too.

A glTF file is Y up (x left, y up, z front). With

```
C  = [[0,1,0],[0,0,1],[1,0,0]]          C4 = C as a 4x4, with 1 in the corner
```

a world matrix in the rules' frame `Mr` becomes glTF's `Mg = C4 @ Mr`, and back: `Mr = C4.T @ Mg`. (Only the left side
changes: each bone keeps its own axes.)

MeshTailor's export writes the bones at scale 1, in metres, as glTF expects (a scaled bone makes other tools show the
body a hundred times too big at rest). To use a bone from the file with the rules, put the 0.01 back:
`Mr = C4.T @ Mg @ S`, with `S = diag(0.01, 0.01, 0.01, 1)`.

## Finger knuckles

Each finger's first bone (`index_01` to `pinky_01`) starts at the knuckle. The skeleton as made had the knuckles 16 to
19 mm out toward the fingertips, where the fingers part rather than where they bend, so a bent finger folded from
inside itself and its tip never reached the middle of the palm. MeshTailor now moves each knuckle to where measured
hands have it, every time it fits the skeleton and whenever a body comes with this skeleton of its own:

- **Where:** along the line from the wrist (`hand`) through the finger's joints to its tip, at the share of the way
  that 50 people's hands have it in ContactPose (Brahmbhatt et al., ECCV 2020; the median of one hand a person): index
  0.506, middle 0.467, ring 0.469, little 0.529. The bone keeps its turn, re-aimed at the finger's next joint; nothing
  else moves. The next two joints were already where measured hands have them (within 2 mm).
- **The skin:** the weights already passed from the hand to the finger round the real knuckle, so they now match it;
  near the knuckles they are evened out over the skin's neighbours. Along the finger, the weights passed to the next
  bone about 1 cm before each joint (skin in front of the joint turned with the bone past it and folded into the
  crease); they now pass evenly across the joint.
- **Depth:** the skeleton also ran the finger joints along the back of the fingers or up to 6 mm outside them, so a
  finger bent about a pivot outside itself and its pad swung out into the other fingers. Each finger's three joints
  now sit inside it, 40% of the way from the back skin to the pad (the bones lie nearer the back; MakeHuman's own rig
  puts them at 44 to 55%), read where the line through the joint toward the palm meets the skin. The thumb's joints
  were already inside the thumb and are not moved.
- A knuckle within 3 mm of its place, or a joint within 1 mm of its depth, is left alone, so a file fixed once stays
  as it is.

`BodyCore.fixKnuckles` in `body_core.js` does this; `tools/fix_knuckles.js <in.glb> <out.glb>` does the same to a file
exported before it (only the finger bones, their inverse bind matrices in every skin, and the body's weights change;
the body at rest does not move). In an engine, take the bone places from an export made now.

## Twist bones

Each of the eight limb bones (upper arm, forearm, thigh, calf on each side) has two twist bones on it. Their rule:

1. **Measure the limb's roll**, the turn about its own length, against the bone next to it:
   - upper arm and thigh (kind `root`): the limb against its parent (clavicle, pelvis);
   - forearm (kind `wrist`): the hand against the forearm;
   - calf (kind `ankle`): the foot against the calf, measured about the heel's axis.

   The roll is an angle read from the two bones' turns (`roll()` in the reference code; `A` and `B` in the rule are
   fixed frames that line each pair up). The rest pose's roll `a0` is taken off, so the rest pose gives 0.
2. **Steady it.** When the roll can hardly be read (the hand or hip turned a right angle off its frame), the angle is
   taken from the nearest frames in time where it can (`steady()`). For a single pose, use 0 there.
3. **Share it out.** Twist bone 1 and 2 take the shares in `shares`:
   - upper arm and thigh `[1.0, 0.5]`: these turn **against** the roll, so the bone at the shoulder or hip does not
     roll at all and the middle one rolls half;
   - forearm and calf `[0.4, 0.8]`: these turn **with** the hand's or foot's roll, 40% and 80% of the way down.

   Each twist bone turns about its own rest point by that share of the roll, about the limb's axis, riding the limb bone.

In formula form, with `D` a bone's world turn from rest, `f` the share and `da` the steadied roll:

```
R_twist = D_limb @ Bl @ rotx(±f·da) @ Blᵀ           (minus for upper arm and thigh)
p_twist = M_limb · c - R_twist · c                   (c = the twist bone's rest point)
G_twist = [R_twist | p_twist] @ rest_twist
```

## Helper bones

Each helper rides its parent bone and adds a small turn and shift of its own, read from how one or two **driver**
bones are turned against their **reference** bones (the elbow helper, for one, reads the forearm against the upper arm).

1. For each driver pair, take the driver's turn against its reference, `Rr = D_refᵀ @ D_driver`, and keep its first two
   columns minus the rest values: six numbers, `x`. Add their squares: twelve numbers a pair, up to two pairs.
2. Multiply by the helper's table `A` (6 rows): the first three numbers are a turn (a rotation vector), the last three a
   shift in metres, times `tscale`.
3. Place the helper: its parent's turn, then the helper's own turn about its rest point `c`, then the shift.

```
o = A @ [x₁, x₁², x₂, x₂²]          R = rotation(o[0:3])          t = o[3:6] · tscale
R_helper = D_parent @ R
p_helper = D_parent · (c + t - R · c) + p_parent
G_helper = [R_helper | p_helper] @ rest_helper
```

`tscale` is for the body's size. The shifts were measured on a reference body 1.7267 m tall; for a body of height `h`
metres use `tscale = 0.99862 × h / 1.7267` (`tscale_for()` in the reference code).

## Using it

```python
import numpy as np, skeleton_rules as sr      # tools/skeleton_rules.py
rules = sr.load("skeleton_rules.json")
G = ...                                        # (frames, 121, 4, 4) world matrices, rules' frame; main bones set
G = sr.fill_twist(G, rules)
G = sr.fill_helpers(G, rules, tscale=sr.tscale_for(rules, body_height_m))
```

Work the twist bones out first, then the helpers. Bones are numbered in the order of `skeleton_rules.json`. That order
does **not** always list a parent first (`spine_04` is last, after the clavicles and neck that hang from it), so when
you build world matrices down the chain, go by the `parent` names, not the list order.

**On a body fitted by MeshTailor** (another height or build), set `rules["rest"]` to that body's own rest matrices
before you call the rules: from the exported file, `rest = C4.T @ inverse(inverseBindMatrix) @ S` for each bone. The
helpers' tables were learned on the reference body, so on a body far from it (a small child, a very heavy body) they
are a close guess, not exact.

## In MeshTailor

- Open a body on MakeHuman's points, or press **New body**, and the skeleton is fitted to it: the whole skeleton is
  scaled and turned onto the body, each joint is moved with the skin around it, and each bone is re-aimed down its own
  length. The weights belong to the points, so they carry over unchanged.
- Garments get their weights copied from the body as with any skeleton (see the guide, "Bones and pose check").
- The **pose check** turns the main bones only. The twist and helper bones ride along with their parents there, so
  the preview is a little stiffer at the shoulders, hips and wrists than your engine will be with the rules running.

## Checks

`python3 -I test/skeleton_rules_check.py` checks that the rest pose leaves every twist and helper bone exactly at
rest, and that twenty seeded random poses give the pinned results (`test/skeleton_rules_pins.txt`). The rules were
first checked against the code they were written in (twist bones within 0.000002, helpers within 0.000005). Each check
is proven by breaking the code on purpose: `BREAK=restmove`, `BREAK=shares` and `BREAK=helperoff` each make it fail.
