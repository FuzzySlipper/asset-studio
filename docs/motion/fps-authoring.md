# First-Person (FPS) Animation & Weapon Rig Authoring Guide

> **Agent Handoff & Best-Practices Reference** for authoring game-ready first-person animations, weapon rigs, two-handed (2H) grips, edge-leading melee swings, and articulated weapon parts across game repositories (`tales-*`, `rusty-wandering`, `rusty-riders`, `rusty-dagger`, etc.) using `asset-studio`.

> Setting up a game, or adding a skin or a weapon? Start with [the first-person standard](first-person-standard.md). This guide is about composing and keying the view.

**Core design principle:** **Author the weapon in camera space, not individual arm bone angles — and bake all IK offline into normal clips.** All 6-DOF weapon IK, two-handed off-hand locking, and wide-shoulder retarget polishing happen at authoring/bake time inside `asset-studio`, exporting ordinary skeletal animation clips so game runtimes need **zero runtime weapon IK**.

---

## What makes a first-person view work

Read this before placing anything. Most bad first-person work comes from one mistake: posing a person who holds a weapon, then putting a camera in their head. A first-person view is closer to an old sprite drawn over the world. Compose the picture first and let the arm follow.

**1. The weapon is the subject. Hands and arms are supporting material.** The player should see the weapon first, second and third. If a sleeve or forearm is the largest thing on screen, the pose is wrong however natural it looks from outside.

**2. Draw it larger than life.** Weapons at true size look like toys, because the view is wide and the hands are close. Shipped games enlarge them. Start at 1.3-1.6x for melee weapons and small handhelds and 1.0-1.35x for long guns, then judge the frame. Set `socket.scale` in the weapon rig (`motion grip --weapon-scale`) so other uses of the mesh keep their true size. Check first whether the mesh was already enlarged: two enlargements multiply.

**3. Do not place it where a person would hold it.** Real holds put the weapon low, central and far away behind two arms. Bring it close, push it to the lower right, turn it in towards the middle, and let the frame edge crop whatever is left.

**4. The frame edge hides the arm.** The grip sits at or below the bottom right edge, so the sleeve never enters. This matters most on long guns: in the standard rifle view (Counter-Strike 2 is the usual example) the trigger hand is **out of the picture**. The receiver meets the lower right edge, and only the support hand may show. Agents tend to show the trigger. Do not. A melee ready pose may show the closed fist at the edge, or no hand at all. A pistol is the exception: with no knuckles in view it reads as a small rifle floating by itself.

**5. A strike is a flourish, not a collision.** The hit is a raycast from the crosshair, decided by gameplay. Nothing needs the blade to reach the target, unlike third-person systems. The animation sells the act. Passing through the crosshair for a frame or two is good; aiming the point at it and holding it there is weak, because the weapon foreshortens to a dot just when it should be biggest. Dark Messiah of Might and Magic is the reference for how much may be cheated: its hit volume has nothing to do with the mesh.

**6. A strike is two held poses with a snap between them.** Sprite animation often draws only an anticipation and a held follow-through, and the missing middle is what makes the action feel fast and precise. Author swings the same way:

| Beat | How long | What it needs |
| --- | --- | --- |
| Cocked | up to the strike | reached early, then nearly still; at least 35° away from the ready pose, whole weapon in view |
| Cut | 1-2 in-between frames (0.03-0.05 s) | crosses the view; go a few degrees past the finish, then settle |
| **Finish** | the longest beat, a third of the clip or more | weapon big and **in view**, drifting a little so it isn't frozen; the fist at the frame edge, or the weapon floats |
| Return | the rest | unhurried |

The hold sells the hit, not the cut. If a strike feels slow, shorten the cut and lengthen the hold; don't speed up the whole clip. Don't let the weapon leave the view on the follow-through: the screen is then empty just when the hit should show. In tales-doom the crowbar's cut took 0.125 s and ended off screen, and it felt slow; at 0.03 s with the finish held for 0.25 s the same 0.74 s action felt fast. A kick works the same way: out quickly, then held out. So does a punch: cock the fist big at one side, snap it to just under the crosshair where the hit shows, and drop the other hand right out of view. Bring the forearm in from the corner; seen from behind, it hides the fist. A light, short weapon needs its own clip, not a heavy one's squeezed to fit.

**7. A held gun points vaguely ahead, not at the crosshair.** The shot is a raycast from the middle of the view, so the barrel has nothing to line up with. Aiming it at the crosshair is the most common mistake here, because it feels correct, and it spoils the picture: the gun becomes a needle running to the centre of the screen, with its side hidden and its muzzle over the target. In DOOM (2016) the rifle's edges converge at about (.58, .68) of the frame, some 9° right of the crosshair and 12° below it. The muzzle hangs low and right, the player sees the gun's flank, and all that shows of the support hand is fingers at the bottom edge. Drop the muzzle 10-15° and don't fuss over the exact angle. Only aimed-down-sights poses belong on the crosshair.

**8. Start every attack on the idle's hand position.** Many games play one idle for several weapons and cut to the attack with no blend. Check which clip each weapon really idles in. If the game places the arms by a measurement taken from one clip, such as where the shoulder is as the idle starts, measure again whenever that clip changes. Otherwise every clip moves, and offline previews, which know nothing of the measurement, still look right.

**9. A closed hand.** Fingers wrap the handle and the thumb closes over them. If the rig has no finger bones, close the hand in the mesh. A blade stands up out of the fist; it does not run along the forearm.

**10. Hold a small weapon so it shows.** Held point down, a dagger is mostly fist and pommel. Point up, the blade is the picture. Both are historical, so choose by the frame. A pole is the opposite problem: held by its middle it fills the view and swings like a propeller, so hold it about a quarter of the way up with the long end forward. Key where the hand is, not the model's origin, or every turn of the pole throws the hand out of view.

**11. A free hand needs a reason to show.** An empty hand hovering at the edge reads as a mistake. Rest it out of view, and bring it up to cast, to steady, or to reach ahead of a stab.

### Where shipped games put the weapon

Boxes are viewport fractions from the top left, measured from ready poses ([First-person weapon framing](https://wiki.dragonden.stream/wiki/first-person-weapon-framing) on the den wiki has the pictures; `art-tools show first-person-references` finds more). Nine setups from five games: examples to aim near, not law.

| Setup | x | y | What to notice |
|---|---|---|---|
| CS2 rifle | .55-1 | .52-1 | receiver cropped, trigger hand hidden |
| DOOM rifle | .55-1 | .40-1 | bulk of the gun lower right, muzzle at (.62, .62), barrel pointing well below the crosshair |
| DUSK shotgun | .44-.58 | .69-1 | centred, barrel only |
| DUSK sword | .75-.94 | 0-1 | blade leaves the top edge, no hand |
| AMID EVIL axe | .61-1 | 0-1 | head runs off the top and right, no hand |
| Vermintide axe (right of two) | .74-1 | .13-1 | leans in |
| DUSK dual shotguns | .15-.45, .58-.89 | .58-1 | a pair |

### Aiming down the sights

[First-person aiming systems](https://wiki.dragonden.stream/wiki/first-person-aiming) on the den wiki compares how games couple the view, the weapon and the shot, with pictures. The usual choice, and the default here, is a fixed aim through aligned 3D sights:

- **The sights replace the crosshair.** Hide it once the gun is mostly up, and put the front sight on the exact centre of the view, the eye a few millimetres above the sight line. A crosshair drawn over a sight reads as a mistake.
- **The shot still comes from the view's centre.** Sights on the centre make that honest. A shot traced from the barrel can hit a wall or door frame the sights clear, and it ties accuracy to every bit of sway.
- **The world zooms.** Narrow its field of view (70 to about 50 degrees) as the gun comes up, and slow the look by the same ratio.
- **The gun has its own field of view.** Rusty Engine's `ViewmodelFovYDegrees` draws the arms and gun narrower than the world. About 45 degrees for a pistol makes the sights large and puts the forearm below the frame.
- **Long guns too.** With no crosshair, a front sight 2 degrees off centre is a miss. Give each gun its own aimed clips with its front sight on the centre.
- **The arm is almost never seen.** Show the back of the gun and at most the hand. Drop the elbow under the gun as far as the wrist stays easy (see [Wrists](#wrists-studio-motion-wrist-check)). Then carry the gun back toward the eye until the cuff leaves the frame.

Preview aimed poses with a second context file that has the aimed `fovDeg`.

### Camera-space starting points

`weaponIk.pos` is `[right deg, up deg, metres]` from the eye. The `init-fps` templates start here:

| Family | `pos` | `aim` | Why |
|---|---|---|---|
| Long gun | `[48, -38, 0.32]` | `[3, -13]` | grip below the frame, flank showing, muzzle low |
| Pistol | `[32, -30, 0.36]` | `[-6, -10]` | knuckles at the bottom edge, muzzle low |
| Melee | `[37, -29, 0.4]` | `[-6, 62]` | leaning in, edge towards the target |

### What the checks measure

`motion validate --fps` (and the preview sidecar) draws the posed scene into a small buffer and reports `viewFraming`: the weapon's box, how much of the foreground is weapon, sleeve and hand, which edges crop it, the nearest reference above, and for attacks how far the weapon sweeps, how big it stays at the strike and how long it points at the crosshair. `gripClosure` reports fingers that stand off the handle. Both are warnings:

| Note | Limit |
|---|---|
| weapon too small | box under 20% of the frame (melee), 15% (long gun), 7% (pistol) |
| arms outweigh the weapon | weapon under 50% of the visible foreground |
| trigger hand in view | over 1% of the frame, long guns |
| no hand or wrist in view | under 0.2% of the frame, pistols |
| points at the crosshair | barrel within 7° of the view direction, guns held at the hip |
| support hand too big | over 2.5% of the frame, long guns |
| reads as an icon | melee within 10 degrees of vertical |
| shrinks at the strike | under 80% of its ready size |
| barely swings | crosses under 45% of the frame (thrusts exempt) |
| parked on the crosshair | over 30% of the clip |
| no follow-through | finish held in view for under 20% of the clip (thrusts exempt) |

Passing them does not make a frame good. They catch the failures seen so far; Step 5's critic catches the rest. When a critic finds something a number could have caught, add the check to `fps-framing.ts`.

---

## 1. End-to-End Quick-Start Workflow

Every game repo should follow this 6-step loop for every weapon and animation set:

### Step 1 — Create one `fps-context.json` per project (`asset-studio.fps-context/1`)
Define your game's exact FPS camera, character rig, default weapon, and alignment gates once so every CLI command (`validate`, `preview`, `bake`) matches your live game 1:1.

```json
{
  "schema": "asset-studio.fps-context/1",
  "name": "my-game-fps",
  "rig": "mixamo-22",
  "characterGlb": "./assets/characters/player.glb",
  "weaponGlb": "./assets/weapons/shotgun.glb",
  "weaponRig": "./assets/weapons/shotgun.weapon-rig.json",
  "camera": {
    "fovDeg": 75,
    "nearM": 0.05,
    "aspect": 1.7778,
    "eyeHeightM": 1.56,
    "fpsOffset": [0, 0, 0]
  },
  "alignment": {
    "maxAimYawDeg": 3,
    "maxAimPitchDeg": 3,
    "maxRollDeg": 18,
    "maxScreenCoveragePct": 38,
    "checkCrosshairOcclusion": true
  }
}
```
- `fpsOffset: [right, up, forward]` matches body-to-camera offsets (e.g. `[0, -0.4, -0.28]`).
- **`eyeAnchorM: [x, y, z]`** is the game's camera as an exact point in the character's rest-pose model space, and replaces `eyeHeightM` and `eyeOffset`. Use it when you know it. Without it the preview takes the rest-pose eye, which may not be where the game puts the camera. On `fp-view-68` arms the eye is already the root (`asset.extras.firstPerson.eyeAnchorM` records the standing eye), so either omit `eyeAnchorM` or set it to `[0, 0, 0]` in a shared `fps-context.json` (both inherit the arms' eye root cleanly — never keep an old standing `eyeHeightM` from another body).
- **`clipOffsets: { "FPS_Pistol_": [r, u, f] }`** adds the body offsets a game applies per weapon at runtime, by clip-name prefix. Baked clips only: a spec's `weaponIk` is solved from the eye, so a body offset cancels out.
- **`clipTilts: { "FPS_Rifle_": { "pitchDeg": -12, "about": [r, u, f] } }`** adds a tilt a game gives the arms at runtime, by clip-name prefix: negative lowers the muzzle, `about` is the point it turns on (usually the shoulder), measured from the eye. This is the cheap way to stop a whole set of baked gun clips aiming at the crosshair: tilt them in the game, and give the sights clips their own entry with `pitchDeg: 0`.
- **Match the preview to the game once, before tuning anything.** Capture one real game frame, render the same clip and time with `--clean`, and overlay them. If they differ, fix the context (`eyeAnchorM`, `fpsOffset`, `clipOffsets`, `socket`), not the pose. A preview with the wrong eye makes every pose tuned against it wrong in the game.
- For Parahuman projects, replace `characterGlb` + `rig: "mixamo-22"` with `"recipeJson": "./characters/hero.parahuman.json"` and `"rig": "mpfb-57-fps"`.

### Step 2 — Bootstrap & review standardized weapon metadata (`studio motion weapon-init`)
Scan any weapon GLB to auto-detect semantic landmarks (`primaryGrip`, `offHand`, `cuttingEdge`/`muzzle`, `tip`, `pommel`) and candidate articulated `movingParts` (`pump`, `bolt`, `slide`, `mag`, `cylinder`, `breech`, `lever`, `hammer`, `trigger`, `bowstring`, coupled `upper_limb`/`lower_limb`):

```bash
studio motion weapon-init ./assets/weapons/felling_axe.glb \
  --recipe axe \
  -o ./assets/weapons/felling_axe.meta.json
```

Inspect the generated `parts` and `movingParts` (and add any project-specific landmarks like `trigger`, `sights`, `magWell`, `loadingGate`, `buttstock`, or `custom.*`). For melee weapons whose sharp blade was detected 180° backwards, pass `--flip-edge` (or click **Flip Edge 180°** in Motion Studio FPS Lab).

### Step 3 — Solve contact-driven hand grip & verify with 3D gizmos (`studio motion grip`)
Feed your authored metadata back into `studio motion grip` as **Priority-0 ground truth**. The solver honors `parts.primaryGrip`, `parts.cuttingEdge`, `parts.muzzle`, and `parts.offHand` directly (never guessing over your annotations), solves palm seating and per-phalanx finger contacts, preserves all `parts` & `movingParts`, and renders a 4-angle proof sheet with 3D gizmos:

```bash
studio motion grip ./assets/weapons/felling_axe.glb \
  --recipe axe \
  --weapon-rig ./assets/weapons/felling_axe.meta.json \
  --out-weapon-rig ./assets/weapons/felling_axe.weapon-rig.json \
  --proof /tmp/axe_grip_proof.png \
  --weapon-gizmos
```

Useful grip flags when tuning:
- `--recipe sword|axe|dagger|staff|pistol|pistol-fire|rifle|longarm|shotgun`
- `--hand R|L`
- `--rig-glb player.glb` or `--recipe-json hero.parahuman.json` (solve against your character's actual hand geometry)
- `--flip`, `--flip-edge`, `--roll DEG`, `--pitch DEG`, `--slide M`, `--depth M`, `--stop guard|butt|mid|trigger`
- `--muzzle-axis +Z|-Z|+Y`, `--handle-axis +Y`, `--pick x,y,z`
- `--weapon-scale 1.45` sizes the weapon for first person. The grip is solved at that size and the rig records it as `socket.scale`; the game must apply it.

Say where the hand goes, and let the solver do the rest. What decides a good hold is the place along the handle, so set `parts.primaryGrip.point` there with `"stop": "mid"`. Without `stop`, the sword recipe treats `point` and `lengthM` as the whole handle and pushes the hand against its guard end, so a made-up `lengthM` moves the hand. Do not hand-write a socket or finger angles.

Hints and nudges only choose where the surface fit starts, except `--pitch` and `--depth`, which hold the wrist where you put it while the fingers close. `fit.maxPenetrationMm` and `fit.contact` are measured afterwards on the drawn skin against the real weapon triangles. Over 3 mm, the solver warns and names the spot.

Then check the saved file, with the clips if there are any:

```bash
studio motion grip-check --rig-glb arms.glb --weapon-glb sword.glb --weapon-rig sword.weapon-rig.json \
  --clips-glb sword-clips.glb --sheet worst.png
```

It measures both hands through every clip as a game would draw them, prints the deepest point and each fingertip's gap, draws the worst frame, and fails over 3 mm (`--limit-mm`) or with fingertips off the handle. It shares no code with the solver, so it also judges holds made by hand. Without `--clips-glb` it checks the saved grip standing still.

Look at the hold from both sides before going on: `motion preview ... --views grip-proof` shows the palm, back and thumb side close up. An open or sideways grip is easy to miss in the first-person view alone.

### Step 4 — Scaffold reusable FPS starter packs (`studio motion init-fps`)
Never start from empty JSON files. Scaffold shared ready anchors (`motion-pose/1`) and complete `weaponIk` templates (idle sway, walk bob, fire recoil + pump cycle, reload, equip, edge-leading melee slash, throw):

```bash
studio motion init-fps --archetype all --out-dir ./assets/motions/fps
# Or pick one archetype: rifle | shotgun | pistol | melee
```

This generates shared ready anchors (`fps_rifle_ready.pose.json`, `fps_shotgun_ready.pose.json`, `fps_pistol_ready.pose.json`, `fps_melee_ready.pose.json`) so every clip in an archetype starts and ends on the exact same camera-space ready pose with zero blend pops.

### Step 5 — Validate, look, and ask a critic who does not know what you changed
Do all three, **every time an animation, hold or size changes**, however small the change:

1. **Measure** with `validate --fps` and read the `viewFraming` and `gripClosure` notes.
2. **Look** at the frames yourself at full size, and at one real game frame before shipping.
3. **Get a blind critique.** `motion critique` renders the clip's key frames with no labels and writes `prompt.md`:

```bash
studio motion critique ./assets/clips/arms.glb --clip FPS_Sword_Slash \
  --fps-context ./fps-context.json --out-dir /tmp/critique
```

Give `prompt.md` to a fresh subagent as it is. Sonnet at medium effort is enough. **Do not say what you changed, what to check, or what you measured.** A critic told to look at swing timing will report on swing timing and walk past a weapon that floats beside an open hand. That has happened: whole feeds of clips passed on motion while every grip in them was wrong. Real game frames from several weapons, numbered and unlabelled, work even better than previews.

Weigh the answer against the section above. A critic often asks for more hand and arm on a long gun, or for smaller weapons, and those are choices. Take "it floats", "the hand is not holding it", "I cannot tell what this is" and "parts look detached" seriously every time.

Closer technical views:

```bash
# 1. Automated FPS alignment, clearance, mesh occlusion & 2H off-hand IK slip gate
studio motion validate ./assets/motions/fps/fps_shotgun_fire.motion.json \
  --fps --fps-context ./fps-context.json --strict --json

# 2. 4-angle 2H close-up contact sheet (fps, 3/4-left, 3/4-right, top) with 3D gizmos
studio motion preview ./assets/motions/fps/fps_shotgun_fire.motion.json \
  --fps-context ./fps-context.json \
  --views 2h-proof --times 0.0,0.38,0.54 \
  --focus hand_l --surface styled --weapon-gizmos \
  --out /tmp/shotgun_fire_2h.png

# 3. 30fps looping MP4 video proof (supports --audio-cues for strike/recover/event pings)
studio motion preview ./assets/motions/fps/fps_shotgun_fire.motion.json \
  --fps-context ./fps-context.json \
  --views fps,three-quarter-left --video --video-fps 30 --weapon-gizmos \
  --out /tmp/shotgun_fire.mp4
```

### Step 6 — Bake runtime GLB clips (`studio motion bake`)
Always pass the character that will play the clip (`--reference-rig` or `--character-glb`):
- **`fp-view-68`** (use this for new work): the [first-person rig](FIRST_PERSON_RIG_CONTRACT.md), rooted at the eye with its own weapon and camera joints. Solved on the character's own proportions, and the weapon hangs from a joint instead of a hand socket.
- **`mpfb-57-fps` / `mpfb-123`**: the arm is solved on that character's own bone lengths, so hands land where the spec puts them with no fix-up in the game. The result reports `solvedOnReference: true`. Without it, the default Parahuman's shorter arms are used.
- **`mixamo-22`**: targets are scaled to the character's shoulder and arm length. The retarget does not carry clavicle motion, so the solve keeps the shoulder at rest and reports the reach that is really left.

`weaponIk.maxPosErrorMm` / `maxRotErrorDeg` in the report are how far the pose falls short of the spec. A large value means the arm cannot make that hold: move the key or change the grip.

Bake individual clips or a multi-clip animation pack for your target rig (`fp-view-68`, `mpfb-57-fps`, `mixamo-22`, `mpfb-123`). When baking to wide-shouldered Mixamo/Parabot skeletons (`--character-glb` / `--reference-rig` + `--weapon-rig`), `studio motion bake` automatically runs `postSolveTargetGlbOffHandLock` (exact analytical 2-bone off-hand IK + wrist polish) directly on every retargeted frame so baked GLBs stay locked with zero runtime IK:

```bash
studio motion bake ./assets/motions/fps/fps_shotgun_fire.motion.json \
  --fps-context ./fps-context.json \
  --rig mixamo-22 \
  --out ./assets/clips/fps_shotgun_fire.glb
```

### Bringing existing first-person clips to a Parahuman (`studio motion retarget --first-person`)

A body retarget copies joint turns from the shoulder down, so a difference in arm length lands on the hand and the weapon drifts. `--first-person` lets the hands lead instead: each middle knuckle stays exactly where the camera saw it, hands, fingers and forearms keep their directions, and the elbow and shoulder take up the difference out of view. Kicks follow the foot the same way.

```bash
studio motion retarget ./bought-arms.glb --all-clips --first-person \
  --rig mpfb-57-fps --reference-rig ./arms-skeleton.glb \
  --source-eye 0,0,0 --target-eye 0,1.684,0.133 --fps 60 --out ./arms-clips.glb --json
```

- For the first-person rig use `--rig fp-view-68` with arms from `motion convert-rig --rig fp-view-68`, and leave `--target-eye` out: those arms are already measured from the eye.
- The source camera looks down −Z from `--source-eye` by default. Use `--source-forward +Z` for a source that already faces the target direction. Both skeletons need UE-style joint names.
- The clips move the shoulders, so play them on arms and legs with no torso.
- The report names, for each clip, joints the source shrinks to a point (`collapsed`; they keep their rest shape) and how far a hand rolls about its forearm. `hands.*.sourceHandInTarget` refits anything seated on the source's hand joint.
- Arms drawn larger than life can't be solved by a body. Author at life size with the weapon shrunk by the same factor (`socket.scale`): scaled about the eye it is the same picture. rusty-dagger's `authoring/tools/fp-arms/lab.py` does this.

---

### Fit the target grip while transferring a weapon

Use a skinned reference body and select clips for one weapon at a time. Supply its original rig and GLB. The following example starts from arms that already face +Z.

```bash
studio motion retarget traveler.glb --first-person --rig mpfb-123 \
  --reference-rig headless.glb --source-forward +Z \
  --source-eye=-0.003,1.66,0.138 --target-eye=-0.003,1.66,0.138 \
  --weapon-glb sabre.glb --weapon-rig sabre.weapon-rig.json \
  --clips FPS_Sword_Idle,FPS_Sword_Slash --fps 60 \
  --out sabre-arms.glb --out-weapon-rig sabre-fitted.json --json
```

Mount the weapon with the fitted socket. The bake compensates at the wrist and shoulder to preserve the original weapon path. Applying `sourceHandInTarget` again would move the weapon twice. The ready reference defaults to the selected idle or the first selected clip. Pass `--grip-reference NAME` to pick a ready clip from the same GLB when transferring actions alone.

The rig's `parts.primaryGrip` describes the handle. The trigger point marks its pivot, with muzzle and up directions setting the approach. The fitter computes an extra index pose from `movingParts.trigger`. A weapon animation named `fire` with a matching rotation track drives the squeeze in Fire and Shoot clips. Other clips retain the source finger motion relative to the ready pose. An authored `parts.offHand` gives a second fit for the forend or the lower hand on a haft. Its `normal` says which side that palm is on; leave it out and the fitter reads it from `--grip-reference`. Follow the retarget with `motion grip-check`. The supporting hand stays seated near the stock and follows the original reach as it moves away. Inspect reloads, especially those with small releases.

### Release and regrip the forend

For a reload authored with a locked support hand, add `--support-release CLIP,START,END` to the fitted retarget. Choose a single clip and give the times in seconds. The following example starts opening at the half-cock cue and finishes closing on the ready cue.

```bash
studio motion retarget traveler.glb --first-person --rig mpfb-123 \
  --reference-rig headless.glb --source-forward +Z \
  --source-eye=-0.003,1.66,0.138 --target-eye=-0.003,1.66,0.138 \
  --weapon-glb rifle.glb --weapon-rig rifle.weapon-rig.json \
  --clips FPS_Rifle_Idle,FPS_Rifle_Reload --fps 60 \
  --support-release FPS_Rifle_Reload,0.35,1.75 \
  --out rifle-arms.glb --out-weapon-rig rifle-fitted.json --json
```

The support hand uses its fitted seat outside the interval on that clip. The thumb lifts away from the near wall, the fingers uncurl, and the wrist withdraws along the forend normal before returning. The primary hand maintains the weapon path. Other clips still follow their source reaches. Omit this flag to keep the usual contact behavior.

Use a skinned reference with both hands and a rig with `parts.offHand`. Check the stock's outward normal and the forward axis before judging the withdrawal. Inspect the return from both sides. The release is a procedural gesture. It does not animate contact with a ramrod, ammunition or a magazine.

## 2. Standardized Weapon Metadata (`asset-studio.weapon-rig/1`)

A `weapon-rig/1` sidecar works in **two stages**:
1. **Authoring-only metadata (pre-grip):** projects can drop a partial `weapon-rig/1` JSON containing only `recipe`, `parts`, and `movingParts` (no `socket` required yet). `studio motion grip`, `weapon-gizmo`, and animation helpers all parse it cleanly.
2. **Full solved weapon rig:** `studio motion grip --out-weapon-rig` adds `socket`, `aim`, `offHandGrip`, `fingerQuaternions`, and `fit` while preserving all authored `parts` and `movingParts`.

### Full `parts` & `movingParts` Example (Pump Shotgun + Bow + Axe)

#### Melee weapon (`parts.cuttingEdge` prevents backwards axes & flat-of-blade slashes)
```json
{
  "schema": "asset-studio.weapon-rig/1",
  "id": "felling_axe",
  "weapon": "felling_axe.glb",
  "recipe": "axe",
  "side": "R",
  "parts": {
    "primaryGrip": {
      "point": [0, 0.27, 0.016],
      "axis": [0, 1, 0],
      "facing": [0, 0, 1],
      "radiusM": 0.014,
      "lengthM": 0.30,
      "node": "felling_axe_haft"
    },
    "offHand": {
      "point": [0, 0.0, 0.0],
      "axis": [0, 1, 0],
      "mode": "wrap",
      "halfWidthM": 0.013,
      "halfHeightM": 0.017
    },
    "cuttingEdge": {
      "point": [0, 0.585, 0.06],
      "start": [0, 0.52, 0.06],
      "end": [0, 0.65, 0.06],
      "dir": [0, 0, 1],
      "planeNormal": [1, 0, 0],
      "kind": "edge",
      "doubleEdged": false
    },
    "tip": { "point": [0, 0.65, 0.02], "dir": [0, 1, 0] },
    "pommel": { "point": [0, -0.18, 0.0], "dir": [0, -1, 0] }
  }
}
```

#### Firearm with triggers, sights, reload port & sliding pump (`movingParts`)
```json
{
  "schema": "asset-studio.weapon-rig/1",
  "id": "pump_shotgun",
  "weapon": "shotgun.glb",
  "recipe": "longarm",
  "side": "R",
  "parts": {
    "primaryGrip": { "point": [0, -0.02, -0.01], "axis": [0, 0.98, 0.16], "facing": [0, -0.16, 0.98] },
    "offHand": {
      "point": [0, 0.065, 0.34],
      "surfacePoint": [0, 0.032, 0.34],
      "axis": [0, 0, 1],
      "normal": [0, -1, 0],
      "mode": "cradle",
      "halfWidthM": 0.034,
      "halfHeightM": 0.033
    },
    "muzzle": { "point": [0, 0.127, 0.645], "dir": [0, 0, 1], "up": [0, 1, 0] },
    "trigger": { "point": [0, 0.01, 0.055], "dir": [0, 0, -1] },
    "sights": { "rear": [0, 0.16, 0.02], "front": [0, 0.16, 0.62] },
    "buttstock": { "point": [0, 0.03, -0.32], "dir": [0, 0, -1] },
    "loadingGate": { "point": [0, 0.03, 0.12], "dir": [0, 1, 0] }
  },
  "movingParts": {
    "pump": {
      "node": "sg_pump",
      "kind": "slide",
      "axis": [0, 0, -1],
      "range": [0, 0.11],
      "rest": 0,
      "gripPoint": [0, 0.032, 0.36],
      "gripMode": "cradle",
      "gripNormal": [0, -1, 0]
    }
  }
}
```

#### Bow with coupled limb flexing (`coupledParts`)
```json
{
  "movingParts": {
    "bowstring": {
      "node": "bowstring",
      "kind": "bowstring",
      "axis": [0, 0, -1],
      "range": [0, 0.52],
      "rest": 0,
      "gripPoint": [0, 0, -0.14],
      "gripMode": "wrap",
      "coupledParts": [
        { "node": "upper_limb", "kind": "bend", "pivot": [0, 0.15, 0], "axis": [1, 0, 0], "range": [0, 18], "scale": 1 },
        { "node": "lower_limb", "kind": "bend", "pivot": [0, -0.15, 0], "axis": [1, 0, 0], "range": [0, 18], "scale": -1 }
      ]
    }
  }
}
```

### Supported `parts` & `movingParts` Reference

| `parts` key | Purpose | Key fields |
|---|---|---|
| `primaryGrip` | Main hand grip station & axis | `point`, `axis`, `facing`, `radiusM`, `lengthM`, `stop` (`mid`/`guard`/`butt`/`trigger`), `node` |
| `offHand` | Support hand cradle/wrap/cup contact | `point`, `surfacePoint`, `axis`, `normal`, `mode` (`cradle`/`wrap`/`cup`), `halfWidthM`, `halfHeightM` |
| `cuttingEdge` / `backEdge` | Sharp strike edge & cut direction | `point`, `dir`, `start`, `end`, `planeNormal`, `kind` (`edge`/`point`/`blunt`), `doubleEdged` |
| `tip` / `pommel` | Thrust tip & handle butt | `point`, `dir` |
| `muzzle` | Bore exit, firing axis & weapon top | `point`, `dir`, `up` |
| `sights` | Iron sights / optic alignment | `rear`, `front`, `up` |
| `trigger` | Trigger finger target & pull vector | `point`, `dir` |
| `buttstock` | Shoulder pocket contact | `point`, `dir` |
| `magWell` / `breech` / `loadingGate` / `ejectPort` / `reload` | Reload & ejection landmarks | `point`, `dir`, `up`, `node` |
| `bowRest` / `bowString` | Arrow rest & nock/draw vector | `bowRest: { point, dir }`; `bowString: { point, drawAxis, maxDrawM, upperTip, lowerTip }` |
| `custom` | Arbitrary project-defined points (`scope`, `bayonet`, `fuse`, …) | `Record<string, { point, dir?, up?, node?, label? }>` |

| `movingParts.*.kind` | Motion type | Units for `range: [min, max]` |
|---|---|---|
| `slide`, `detach`, `bowstring` | Translation along `axis` | Metres |
| `hinge`, `bend`, `rotate`, `trigger` | Rotation around `pivot` + `axis` | Degrees |

> **Note:** `gripPoint` on any `movingPart` transforms live with `phase` (`0..1`), so setting `offHandPart: "pump"` + `partPhases: { "pump": 1.0 }` moves **both** the mesh node and the locked off-hand together automatically.

---

## 3. Authoring Motions with `weaponIk` (`motion-spec/1`)

### Camera-Space Weapon IK Layer
Instead of manually keyframing 9 arm/wrist controls, use a `weaponIk` layer. This example shows the fields on a two-handed vertical chop. Don't copy its timing: start a real swing from `fps_melee_slash`, which cocks, snaps and holds (rule 6):

```json
{
  "schema": "motion-spec/1",
  "rig": "parahuman-mpfb-123-v1",
  "id": "axe_2h_chop",
  "name": "Axe 2H Edge-Leading Chop",
  "fps": 60,
  "duration": 0.65,
  "loop": false,
  "stance": "relaxed",
  "marks": { "start": 0, "strike": 0.33, "recover": 0.46, "end": 0.65 },
  "events": [
    { "time": 0.18, "name": "SwingStart" },
    { "time": 0.33, "name": "Hit" }
  ],
  "cameraImpulses": [
    { "time": 0.33, "pitchDeg": -1.8, "rollDeg": 1.5, "fovKickDeg": 1.2, "decaySec": 0.16 }
  ],
  "layers": [
    {
      "weaponIk": "R",
      "curve": "flow",
      "leadWith": "cuttingEdge",
      "lockOffHand": true,
      "elbowDrop": 0.45,
      "keys": [
        { "t": 0.0,  "pos": [14, -18, 0.36], "aim": [-6, 52], "edgeDir": [0, 0, 1] },
        { "t": 0.18, "pos": [12,   2, 0.38], "aim": [-4, 64], "edgeDir": [0, -0.35, 0.94] },
        { "t": 0.33, "pos": [ 4, -18, 0.45], "aim": [-2, 16], "edgeDir": [0, -0.88, 0.48], "speed": 1.6 },
        { "t": 0.46, "pos": [ 6, -24, 0.48], "aim": [-4,  2], "edgeDir": [0, -0.92, 0.38] },
        { "t": 0.65, "pos": [14, -18, 0.36], "aim": [-6, 52], "edgeDir": [0, 0, 1] }
      ]
    }
  ]
}
```

### `WeaponIkKey` Field Guide
- **`pos: [bearingRightDeg, bearingUpDeg, reachM]`**: weapon origin in FPS camera spherical coordinates (`+right`, `+up`, metres from camera eye). In `mode: "add"`, these are additive deltas layered on top of the shared `anchor` pose.
- **`aim`**: `[yawDeg, pitchDeg]` / `[yawDeg, pitchDeg, rollDeg]` relative to camera forward. Hold a gun loosely ahead with the muzzle low, `[3, -13]` for a long gun. `"crosshair"` converges the muzzle on the reticle and is for aimed-down-sights poses only.
- **`leadWith: "cuttingEdge" | "backEdge" | "tip" | "muzzle"`**:
  - Use `"cuttingEdge"` on **all melee ready poses and slashes/chops**! It aligns `weaponRig.parts.cuttingEdge.dir` directly toward `edgeDir` (camera-space `[right, up, forward]`, defaulting to `[0, 0, 1]` camera forward) — guaranteeing slashes never hit with the flat of a sword or back of an axe.
  - Use `"backEdge"` for intentional blunt poll/spine bashes.
- **`lockOffHand: true`**: solves 6-DOF palm-center IK for the support hand onto `offHandGrip` (or `offHandPart`), automatically applying calibrated cradle/wrap/cup finger curl.
- **`offHandElbow: [right, up, forward]`** (ready pose or layer): which way the support elbow points, on bot and Mixamo skeletons. Set it on every two-handed ready pose, for example `[-0.8, -1, -0.2]`. Without it the solver picks the elbow, and recoil can flip it from one side to the other in a single frame; the bake then warns `support elbow jumps N mm in one frame`.
- **`offHandPart: "<name>"`**: dynamically targets any entry in `weaponRig.movingParts` (`"pump"`, `"bolt"`, `"mag"`, `"bowstring"`) or `weaponRig.parts` (`"magWell"`, `"breech"`, `"loadingGate"`, `"bowString"`, `"custom.*"`).
- **`partPhases: { "<part>": 0..1 }`**: keyframes articulated moving parts smoothly across timestamps (e.g. `{ "pump": 0 }` → `{ "pump": 1.0 }` → `{ "pump": 0 }`).
- **`curve: "eased" | "flow"`** (layer): how the weapon travels through its keys.
  - `"flow"`: one velocity-continuous path through every key. Use it for thrusts, throws and other gestures that travel. Not for cuts, which are held poses with a snap between (see rule 6): `"flow"` rounds the snap off.
    - **`speed`** (key, default `1`): how fast the weapon is carried through the key. `1.5`-`3` on the strike key whips through the hit; `0` stops on it. Windup reversals slow down on their own.
    - **`hitPause`** (key, seconds): freeze on the key, then carry on and still reach the next key on time.
    - Place a follow-through key past the strike; that is what gives the hit somewhere to go. `ease` is ignored (with a warning).
  - `"eased"` (default): each segment runs its own `ease`, so speed can jump at keys. Use it for cuts, recoil kicks and mechanical part motion. Bake strikes at `fps: 60`; the cut lasts only 2 frames.
- **Expressive `ease` values** (`"eased"` layers): `linear`, `in`, `out`, `inOut`, `snapOut` (explosive gunfire kick), `whipIn` (fast melee cleave), `backOut` (energetic recoil settle), `anticipation` (windup pullback), `spring` (damped settle), or cubic Bézier `[x1, y1, x2, y2]`.
- **`anchor`**: reference a shared `motion-pose/1` file (`"./fps_rifle_ready.pose.json"`) or another clip's mark (`"./fps_rifle_idle.motion.json#start"`) so additive fire/reload/walk clips inherit the exact ready pose.
- **`cameraImpulses`**: export game-engine camera kick metadata (`pitchDeg`, `yawDeg`, `rollDeg`, `fovKickDeg`, `decaySec`) in GLB extras — **do not** bake recoil shake into the character's head bone.

---

## 4. 3D Weapon Gizmos, 2H Slip Diagnostics & Visual Critic Loop

### `WeaponRigGizmo` Color Legend
Enabled via `--weapon-gizmos` on CLI previews/grip proofs or the **Weapon Gizmos** button in Motion Studio FPS Lab:

| Color | Feature | What to check visually |
|---|---|---|
| **Amber-Red** (`#ff4d2e`) | `cuttingEdge` | Rail sits on the **sharp edge** and the 3 chevron arrows point out along the cut direction (never the flat or blunt poll!). |
| **Cyan** (`#22d3ee`) | `muzzle` / `aim` | Reticle sits at barrel bore exit; arrow points straight down the bore. |
| **White** (`#f8fafc`) | `sights` | Rear → front sight beads align cleanly along the top rail. |
| **Green** (`#22c55e`) | `primaryGrip` | Collar rings the main grip; axis points toward receiver/blade; light-green tick faces forward knuckles. |
| **Sky Blue** (`#38bdf8`) | `offHand` | U-cradle bracket (firearms) or wrap collar (melee) sits at support hand zone; arrow points outward along palm contact normal. |
| **Yellow** (`#facc15`) | `trigger` | Pin sits on the trigger shoe with pull arrow pointing rearward. |
| **Magenta** (`#e879f9`) | `magWell` / `breech` / `loadingGate` / `reload` | Pin + arrow mark reload insertion/loading axis. |
| **Lime** (`#a3e635`) | `bowRest` / `bowString` | V-string guide shows rest & live drawn string angle. |
| **Orange + Yellow Bead** (`#fb923c`) | `movingParts` | Slide travel rail or hinge/bend arc; glowing yellow bead tracks the live `phase` (`0..1`). |

### Reading & Acting on `2H off-hand slip` Diagnostics
Whenever a `weaponIk` frame with `lockOffHand: true` pushes the off-hand socket past ergonomic arm/wrist reach, the tooling surfaces it immediately in **three places**:
1. **`studio motion validate --fps`**: `fpsReport.offHandTracking` (`maxSlipMm`, `maxSlipTime`, `slipFrames`, `worstClampedControls`) + warning (`> 20 mm`) or error (`> 45 mm`).
2. **Contact sheet previews**: amber (`20–45 mm`) or red (`> 45 mm`) top cell banner:
   `2H off-hand slip 101mm · clamped: L.arm.direction, L.shrug — adjust motion`
3. **Motion Studio FPS Lab HUD**: live top bar (`2H Lock 1mm` in green vs `2H SLIP 54mm (L.arm.direction)` in amber/red).

**Best practice:** Treat a `2H off-hand slip` banner as **motion feedback**, not something to ignore! Common fixes:
- Pull an over-extended follow-through or windup slightly closer (`reachM` / `bearingUpDeg`) so the rear of a long haft clears the chest.
- Add mild `spine.twist` (`-25°` to `-32°` with counter `head.turn`) and `L.shoulder.reach` (`+20°` to `+25°`) on rifle/shotgun ready poses so the support shoulder naturally reaches forward.
- Never let a 2H weapon's off-hand socket cross behind the torso ribcage.

### Recommended Visual Verification Loop (for Agents)
Numeric metrics alone miss glaring defects (upside-down rifles, fingers through barrels, floating off-hands). For every new weapon or changed clip:
1. Render `--views grip-proof` for the hold, `--views 2h-proof --weapon-gizmos` for two-handed grips, and `--video` for motion arcs. Look at them.
2. Run the blind critique from Step 5 on at least the ready frame and the strike.
3. Fix the cause (`weapon-rig/1`, the context's camera, or `weaponIk` keys), re-render, and confirm **0 `FAIL`s** and **< 20 mm** off-hand slip before baking.
4. Check one frame in the running game.

---

## 5. Interactive Motion Studio FPS Lab & Project Prefab Tabs

### Inside Motion Studio (`<as-motion-editor>`)
- **FPS Lab tab**:
  - **Viewport modes**: `3P Only`, `PiP 16:9`, `Split 50/50`, `FPS Full` — matches game FOV, near clip, 16:9 safe zone, and crosshair with live barrel aim diamond & `2H Lock / 2H SLIP` HUD.
  - **Weapon Parts & Gizmos**: toggle **Weapon Gizmos** (with color legend), click **Flip Edge 180°**, click **Export Rig** to download `*.weapon-rig.json`, and scrub live **Moving Parts** (`0–100%`) sliders (pump, bolt, bowstring, etc.).
  - **Weapon Keys**: edits the keys of a `weaponIk` layer by hand, see [below](#editing-weapon-keys-by-hand).
  - **Live `weaponIk` & Moving-Part Playback**: hitting **Play** or scrubbing the timeline in the **Author** tab solves `weaponIk` live against the mounted weapon rig, animates `partPhases` on moving parts in real time, and updates the live 2H slip HUD.
  - **Bake to Clips / Save to Project**: bakes with the active FPS Lab weapon rig & 6-DOF IK context intact.

### Editing weapon keys by hand
Open a clip that has a `weaponIk` layer, on a Parahuman, and go to **Weapon Keys** in the FPS Lab (or press **Keys** on the layer in the Author tab). The key under the playhead is the one being edited.

- **Strip**: click to scrub, click a diamond to pick a key, drag it to move it in time. Keys snap to marks and events; hold Alt to stop that. Keys never pass each other. `,` and `.` step between keys.
- **In the first-person picture**: drag to move the weapon, Shift-drag to swing its aim, Alt-drag to roll it or turn its edge, wheel for reach. Click another key's dot to go to it. **Path** draws where the hold (blue) and the far end of the weapon (amber) go. The path is what the spec asks for: if the arm cannot reach, the weapon sits off it.
- **Numbers**: a slider and a box for each field. Arrow keys nudge a box. A dimmed row is not set on this key; × takes a field off again. **All keys** shifts the whole layer by the same amount.
- **+ Key** (`K`) adds a key at the playhead without changing the pose at that moment. The easing around it can change, since one step becomes two. **Copy** and **Paste** also work from one clip to another.
- **Loops**: when a looping clip starts and ends on the same key, both change together.
- **Repeat** and the speed list are for previewing only. Ctrl+Z and Ctrl+Shift+Z undo and redo every edit of the open clip, in the Author tab too. Opening another clip clears the steps.
- **Out of reach** says how far the arm or the support hand falls short on this key.
- **Save** writes over the file the clip was opened from.

`rollDeg` tips the weapon's top to the player's **left** when positive. The `roll` in the picture's bottom bar is measured the other way.

Fields the Studio does not know are kept, and blended onto new keys, but do not show in the preview. On a project's own arms, `forearm` does.

### Editing clips on a project's own arms
A game's clips can also be edited on the arms that ship, in a project tab. rusty-dagger's does this. Pick a clip that has a spec, and **Weapon Keys** opens on it. An unedited clip plays exactly as it was baked. After an edit the weapon goes where the changed keys put it, and the arms follow.

- The edited view follows the keys. Between them the next bake can land a few centimetres off it, and up to about 10 cm in the fastest swings, because the bake finds its own way from key to key. After **Save** the arms show the new bake.
- **Elbow right** and **Elbow down** set a key's `forearm` (`offForearm` for the other hand), which decides how much sleeve shows. The panel says when the forearm gives way to keep the wrist in range.
- Under the key strip, two lines show where each wrist is strained, and the text below says how it bends now. **This key** and **Whole clip** turn the forearms until the wrists are easy. See [Wrists](#wrists-studio-motion-wrist-check).
- Everything the bake would not read is left out: layers, rolls, leading parts and support hand switches.
- Edits that are not saved stay with the tab when you look at another clip or other arms, and the clip list marks them. They are gone when the page is reloaded.

For a project to offer it, the arms need `fp-view-68` joint names. Its plugin gives each clip an item, and two functions that read and write specs:

```js
animations: {
  items: [{
    id: 'Sword_Cut', kind: 'embedded', clipName: 'Sword_Cut',
    weaponId: 'sword', sharedWith: ['sword', 'katana'],         // picking the clip leaves any of these in the hand
    // `easesSides: ['R']` when another clip's keys decide the left forearm.
    edit: { weaponRig: 'rigs/sword.weapon-rig.json', wrist: { flexion: 80, extension: 75, radial: 35, ulnar: 50 } },
  }],
  clipSpecs: {
    open: async (item) => spec,           // the spec it was baked from, every key filled in
    save: async (item, spec) => {},       // write it and bake it into the character's GLB, or throw
    keyNote: (key) => undefined,          // something to know about a key before changing it
  },
}
```

A clip can have several items with the same `clipName`, each with a spec of its own: `{ id: 'Reload.left', label: 'Reload (left hand)', clipName: 'Reload', edit: … }` edits the left hand of a reload, with a rig for that bare hand. They are listed below the clip's first item. The project's bake applies one after the other.

A layer's `posAt` names the part of the weapon rig that its keys' `pos` places, in place of `aim.origin`. Give a weapon `autoGrip: false` when its rig already holds the game's own hold. Without it, a rig with a primary grip is fitted to the hand again, and the weapon no longer sits where the keys say.

Set the rig's `handBone` to the arms' weapon joint (`weapon_r`), with `socket` in that joint's space and no `handAxes`, when a hand moves on the weapon: a swing that slides the hands along a haft, or a reload. The Lab and `rekey` then read the weapon from the joint, and every hand that goes with it (`lockOffHand` for the support hand) keeps its place on it at each moment. Without it the weapon is taken from the leading hand, and the support hand follows only while it is where the clip started it. Such a rig cannot be used with `refit`. worlds-chaos uses it for all its weapons.

#### Baking the edits without the project's old pipeline (`studio motion rekey`)

A project can keep its shipped clips as sources and bake only what changed, with nothing solved on a body:

```bash
studio motion rekey --clips-glb source.clips.glb --jobs jobs.json --out clips.glb
```

Each job is `{clip, sourceSpec, spec, weaponRig, refit?, as?, camera?, wrist?, ease?}`. `sourceSpec` says what the source clip does and `spec` what it should do now; the result is what the FPS Lab shows for that edit. A job that asks for nothing new gives the source back unchanged, so fingers, reloads and free hands survive. Give `sourceSpec` keys that lie on the clip's real path: a key's distance from it is kept as the clip's own stray.

With `refit`, the clip is held by another weapon instead: grip on grip, or sights on sights between two guns, with that weapon's fingers. `as` names the new clip. Check an aimed gun afterwards: one whose sights sit far closer together than the first one's can end up half a degree off.

Rusty Wandering's `authoring/tools/held/fps_clips.py` is a complete example: source clips, one spec per family, a copy per weapon, and holds that take their shots and reloads along.

#### Wrists (`studio motion wrist-check`)

Wrists are easy to get wrong, and they spoil a pose even when the grip is exact. A wrist bends easily toward the palm. Away from it there is tension, and sideways it hardly moves. People turn the whole forearm to keep out of the last two.

| Bend of the hand against its forearm | Easy up to | Painful from |
| --- | --- | --- |
| toward the palm | 45° | 70° |
| toward the back of the hand | 30° | 50° |
| toward the little finger | 20° | 32° |
| toward the thumb | 12° | 22° |

Yellow is tense, between the two; red is painful. Bends in two directions add up. **A clip may pass through yellow and red, but never stay there**: a wrist is flagged when it is red for more than 0.25 s, past easy for more than 0.5 s, or strained for the whole clip. Nothing is blocked. The flags say what to fix.

```bash
# The clips as the game gets them, with the game's own vertical FOV. Worst first.
studio motion wrist-check game/arms.glb --fov 75
studio motion wrist-check game/arms.glb --clips rifle_idle,rifle_aim --all --strict
```

`--all` also lists what is only passed through. `--strict` exits 1 when a wrist the player sees stays red. It works on any GLB with UE5 hand joints.

Each flag says what to change, and the order matters:

1. **Turn the forearm.** It names the key `forearm` that eases the wrist. It only picks elbows a player could have: below the eye, within reach of the shoulder and out of the middle of the view.
2. **Turn the hand on the weapon** when no elbow will do. The fingers stay where they are and the palm goes round the handle. Fingers allow about 20-30°. Every clip of that weapon gains from it, so do this before easing single clips.
3. **Aim the weapon another way** when that is not enough either. A few degrees often do for a guard. A swing may need another path.

`motion rekey` does the first step for you: a job with `"ease": true` turns the forearms of its `spec` before it bakes, and its report has the result as `easedSpec`. `"ease": {"sides": ["R"], "keep": [0, 4]}` eases one hand and leaves keys alone. Ease still poses first. Actions that start and end on one keep those keys, and the keys between have to follow its forearm, or the elbow whips back and forth. Look at the result: an eased elbow can still put too much sleeve in the picture.

### Creating a Project-Specific FPS Studio Tab (`ctx.mountMotionWorkspace`)
Any game repo can add a preconfigured sidebar tab to Asset Studio Hub (already loaded with its character, weapon dropdown + `weapon-rig/1` sidecars, animation clip list, `+ Template…` Jam Bar, and FPS Lab) in ~25 lines using a Studio plugin (`studio-plugins/fps-anim.mjs` registered in `asset-studio.json`):

```js
export function mount(container, ctx) {
  return ctx.mountMotionWorkspace(container, {
    title: 'My Game FPS Studio',
    fpsMode: 'split',
    camera: { fovDeg: 75, nearM: 0.05, aspect: 16 / 9 },
    characters: [
      { id: 'hero', label: 'Hero', glb: 'assets/characters/hero.glb', default: true },
    ],
    weapons: [
      {
        id: 'shotgun',
        label: 'Pump Shotgun',
        glb: 'assets/weapons/shotgun.glb',
        weaponRig: 'assets/weapons/shotgun.weapon-rig.json',
        recipe: 'longarm',
        default: true,
      },
      {
        id: 'axe',
        label: 'Felling Axe',
        glb: 'assets/weapons/felling_axe.glb',
        weaponRig: 'assets/weapons/felling_axe.weapon-rig.json',
        recipe: 'axe',
      },
    ],
    animations: [
      { id: 'sg_fire', label: 'Shotgun Fire', spec: 'assets/motions/fps/fps_shotgun_fire.motion.json', weaponId: 'shotgun' },
      { id: 'axe_chop', label: 'Axe Chop', spec: 'assets/motions/fps/axe_chop.motion.json', weaponId: 'axe' },
    ],
  });
}
```

---

## 6. Programmatic `@asset-studio/motion` Helpers

When generating motion specs or tooling scripts in TypeScript/Node, import these directly from `@asset-studio/motion`:

- **Procedural `weaponIk` key generators**:
  - `buildFigure8WeaponSwayKeys({ duration, cycles, ampRightDeg, ampUpDeg, ampReachM, ampRollDeg, ampAimDeg })` — loop-exact breathing & walk bob.
  - `buildRecoilWeaponKickKeys({ duration, peakSec, recoverSec, kickBackM, kickUpDeg, muzzleRiseDeg, rollDeg })` — punchy recoil kick & damped settle.
  - `buildEdgeLeadingSwingKeys({ duration, pattern: 'chop' | 'slash-rl' | 'slash-lr' | 'diagonal-rl' | 'overhead' | 'thrust', lockOffHand })` — a cocked pose, a two-frame cut and a finish held in view, starting from the melee ready pose; put them on a `curve: 'eased'` layer at 60 fps with the `strike` mark at `swingStrikeTime(duration)`. A `thrust` is one push: put it on `'flow'`. `lockOffHand` defaults to `false`.
  - `measureFpsFraming(root, eye, camera, { weaponObject })` / `judgeFpsFraming(snapshots, family, strikeTime?)` — the `viewFraming` measurements, and `FPS_FRAMING_REFERENCES`.
  - `buildFpsStarterTemplate(id, opts)` / `buildFpsStarterPack(archetype, opts)` — programmatic access to all 12 starter templates & 4 shared anchors.
- **Weapon metadata, gizmos & articulation**:
  - `parseWeaponPartsDocument(doc)`, `resolveWeaponParts(rig)`, `flipWeaponCuttingEdge(rig)`
  - `detectCandidateMovingParts(weaponObj, aimFrame?)`
  - `applyWeaponMovingParts(weaponObj, rig, phases)` (idempotent rest-cached transform driver including `coupledParts`)
  - `resolveWeaponPartOffHandGrip(rig, partName, phases)`
  - `solveEdgeLeadingWeaponQuat(weaponRig, aimFrame, desiredAxisWorld, desiredEdgeDirWorld, opts)`
  - `createWeaponRigGizmo(rig, opts)` (`{ group, update(rig, phases?), dispose() }`)
- **Wide-rig 2H bake polish**:
  - `postSolveTargetGlbOffHandLock(clip, targetRoot, { spec, socket, side, offHandGrip, weaponRig, aimFrame })`

---

## 7. Agent Best-Practices & Common Pitfalls Checklist

- **DO** compose the frame first: weapon large, lower right, cropped by the edge, turned in. Then solve the arm.
- **DO** match the preview to one real game frame before tuning poses.
- **DO** run `studio motion critique` and an unprimed critic subagent whenever an animation changes, and never tell it what you were working on.
- **DO** create one `fps-context.json` per project and pass `--fps-context` to every `validate`, `preview`, and `bake` call.
- **DO** start every new weapon with `studio motion weapon-init` → inspect with `--weapon-gizmos` → fix `parts` / `--flip-edge` → solve with `studio motion grip --weapon-rig`.
- **DO** set `leadWith: "cuttingEdge"` (and explicit `edgeDir`) on every melee ready pose and attack animation.
- **DO** use `offHandPart` + `partPhases` for pumps, bolts, magazines, and bowstrings so hands and weapon mechanisms move together.
- **DO** fix `2H off-hand slip` banners by adjusting the motion's reach/aim/torso twist rather than shipping floating hands.
- **DO** give each weapon its own copy of the clips it shares. A clip solved on one weapon leaves the fingers open, the support hand off the shaft and the sights tilted on the others. Copying the family's motion with the new grip is safer than solving each strike again, which can settle on another bend of the arm.
- **DO** check wrists against the runtime's range. Rusty Engine turns a hand back where a clip bends its wrist past the rig's `wrist` range (default: 20° toward the thumb, 35° toward the little finger, 90° of roll), so the weapon leaves its solved place while every offline preview still looks right. Set that range to what the clips use.
- **DO** measure a pistol's handle from its mesh. `parts.primaryGrip.point` goes inside the wood and its `axis` runs up the handle, not along the barrel. Otherwise the hand closes on the trigger guard, and the fit score stays high because the fingers do touch the gun. `motion grip` warns about this.
- **DO** seat the web of the thumb on the back of the handle, so the thumb crosses over the wood where the player sees it. A hand seated on the handle's centre line drives the wood through the thumb. Move `parts.primaryGrip.point` up the back of the handle (3-5 cm on the pistols in Rusty Wandering) until `motion grip` stops warning, and try seats with the same options the bake uses.
- **DO** run `motion grip-check` on every solved grip and on the clips that use it, then look at the `--proof` close-ups. Numbers catch a thumb inside the wood; only the picture shows an unnatural wrist.
- **DO** run `motion wrist-check` on finished clips. No wrist may stay yellow or red; passing through is fine.
- **DO** send an aimed pistol's elbow down, out of the frame, as far as the wrist stays easy. A true one-handed aim puts the sleeve across the sights.
- **DON'T** kick an aimed gun straight back. It is already under the eye, so a few centimetres push its lock through the camera's near plane, and pieces of it hang in the air for a frame or two. Let the muzzle rise instead, and check that no triangle crosses the near plane inside the view on any frame of the hold or the shot. This only shows in a preview whose `eyeAnchorM` is right in depth: 6 cm too far back hid it on eleven guns.
- **DO** hold a long gun close, and never lengthen an arm to reach it. Put the support hand just ahead of the trigger guard, further back than a real shooter would and tucked under the gun so only fingers show, with the stock behind the camera. Perspective shortens the barrel so much that a hand halfway along it looks as if it's at the muzzle. The forearm then rises from the bottom edge and only a short piece of it is seen, as in Counter-Strike 2. In tales-doom a hand 55 cm ahead of the eye needed forearms stretched to 3.2 times their length, which smeared their paint and looked like rubber. At 35 to 40 cm the real arm reached, but still looked over-extended to a blind critic. At 22 to 28 cm only the hand and cuff show.
- **DO** seat the body low enough under the camera that shoulders and the support elbow are out of view, and turn the torso as little as the reach allows. Keep the upper arm in an arms-only model, without shoulder pads, so a throw or punch shows an elbow and not a cut end. A forearm wider than its hand can be slimmed by about a fifth.
- **DO** kick straight ahead, with no twist in the foot: toes up, sole flat against the target, the leg reaching away from the player up the middle of the view. A slight slant from the weapon side is fine; keep the foot within 20 degrees of straight. Dark Messiah's kick, the standard to copy, does exactly this.
- **DO** show the whole kicking leg, from a large knee at the bottom edge to the toe near the middle of the view. If only the shin and foot show, people take them for a pipe, a stump or an arm, and turning the foot sideways doesn't fix it. The real hip is too far below the eye for this, so hang the leg from a hip placed for the view: about half a leg's length below the eye, measured in the character's own leg so that every body frames alike.
- **DO** give the boot a front, since the player looks at it from above and behind: plain leather, laces up to a narrow ankle, a shin guard in another colour, and the lopsided outline of a real right foot. A symmetrical boot with a steel toe cap over dark straps was taken for a face with a visor.
- **DO** send a kick out fast and then leave it there. Dark Messiah's clip lasts 0.83 s: the knee is up at 0.2 s, the foot is out at 0.29 s, stays within about a tenth of its full reach until 0.46 s, and is down by 0.75 s. The time out there after the hit sells the kick, more than the windup does. A shorter action keeps the hold and trims the windup: out by 0.1 s, held until 0.27 s, back by 0.4 s.
- **DO** throw the weapon or the fists back as the leg goes out, having drawn them in while the knee comes up. Held still, they make the leg look pasted on.
- **DO** make a guard a shape that bars the way: a blade's flat or a haft slanting across the middle of the view, a shield covering one side of it with its top edge showing. Swing it a little past, let it settle, and keep it breathing. Seen edge-on, a blade all but vanishes.
- **DO** carry a shield the same way up as you raise it. One seat on the hand has to serve both, so a round shield hides a wrong turn and a tall one lies on its side across the view.
- **DO** make a cast two clear shapes: the palm turned up and close to gather it, then thrown open at the target. Send the forearm down out of the frame, not back along the view, or the sleeve takes over.
- **DO** judge a clip in front of something plain and distant. Two metres from a wall, reviewers took a cast for a hand laid on the bricks and marked the kick down for not hitting them.
- **DO** key the free arm of a throw or kick so its near end always leaves the frame, and get it out of view quickly afterwards. A forearm that hangs in the view with no elbow or upper arm behind it looks severed. Keep the elbow well bent at the release of a throw (about 95 degrees); a nearly straight arm crossing the view looks stretched even at its real length. Let the support hand go of a long gun for a kick, or it hides the boot.
- **DO** give every action the player can take a clip, including bare fists and gadgets. Otherwise the game falls back to another action's clip, such as a rifle's recoil on a health injector.
- **DO** check how the runtime sizes, places and times the model before tuning anything. Tales scales a figure by its mesh's height, plays an action's clip over the whole action, and keeps the last good module when the new one doesn't validate. Any of the three can make a right pose look wrong, or an old one look new.
- **DO** play a still hold at one fixed time in the engine. Rusty Engine's arms start a clip's fade again whenever its time goes back, so a 0.1 s looped hold with a 0.3 s fade never finishes arriving: aimed rifles sat 6 cm and 13 degrees off their clip. When the game and the preview disagree, check the clip blend before touching the pose.
- **DO** end a shot on the hold it started from. A few centimetres of solver drift throws an aimed gun across the view.
- **DON'T** place the weapon where a real person would hold it, or lift a long gun until its trigger shows.
- **DON'T** aim a strike at the crosshair. Sweep through it.
- **DON'T** aim a held gun at the crosshair either. The raycast does the aiming.
- **DON'T** leave a weapon at its true size because that is its size.
- **DON'T** hardcode hand-tuned per-weapon bone Euler hacks in game code when `weapon-rig/1` `parts` solves the root orientation cleanly.
- **DON'T** bake weapon recoil shake into the character's head bone — emit `cameraImpulses` and let the game camera drive recoil kick.
- **DON'T** rely on numeric validation scores alone — always inspect `2h-proof` close-ups (with `--weapon-gizmos`) and `--video` motion proofs visually.
