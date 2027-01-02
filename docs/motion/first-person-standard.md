# The first-person standard: arms, skins, weapons, clips

How every Rusty Worlds game (Dagger, Wandering, Chaos) makes what the player holds. A new game starts here, and an old one moves towards it. How to *compose and key* a good view is in [fps-authoring.md](fps-authoring.md); the rig is in [FIRST_PERSON_RIG_CONTRACT.md](FIRST_PERSON_RIG_CONTRACT.md).

| Part | The standard |
| --- | --- |
| Rig | `fp-view-68`, root at the eye. No game-made rigs. |
| Arms | A Parahuman body, cut and painted by `studio motion arms` from one recipe file in the game. |
| Skins | More `sets` in the same recipe. Every set has the same skeleton, so all of them play the same clips. |
| Weapons | One plain textured mesh each, without hands. Parts that move are joints. |
| Holds | A `weapon-rig/1` file a weapon: where it lies on `weapon_r`, and where its handle is. |
| Clips | Keys in `motion-spec/1`, baked to ordinary clips that hold weapon and hands. Edited in the FPS Lab. |
| In the game | The arms play the clip, the weapon follows `weapon_r`. No IK and no scripted arms. |

The game's code keeps the clock: when a blow lands, when a shot goes off, how far a reload is. A clip shows the moment the action has reached. Parts of a weapon that follow game state (a cylinder, a hammer, a ramrod) may be moved by code.

Files, in each game:

| What | Where |
| --- | --- |
| Arms recipe | `authoring/specs/arms/arms.json` |
| Keys, and the clips they were traced from | `authoring/motion/arms/`, `source/` inside it |
| Weapon rigs | `authoring/motion/arms/rigs/<weapon>.weapon-rig.json` |
| Built arms, weapons and their pictures | the game's content folder, `held/` |
| One command that bakes, checks and saves | `bake.py`, called by the FPS Studio tab |

Chaos follows this layout and is the one to copy: `authoring/tools/arms/` and `docs/first-person-clips.md` in worlds-chaos.

## Arms and skins

```sh
studio motion arms authoring/specs/arms/arms.json --out-dir build/arms            # every set
studio motion arms authoring/specs/arms/arms.json --out-dir build/arms --set mail # one
```

It needs `rusty-parahuman` beside asset-studio, or `RUSTY_PARAHUMAN`. Each set becomes `<set>.glb`: skeleton, mesh, one material with a painted sheet, no clips. The command exports the body, puts it on the rig, cuts it to arms and the legs a kick shows, grows sleeves on it, and paints everything on one sheet of even texels.

```json
{
  "schema": "first-person-arms/1",
  "skeleton": "coat", "scale": 1.0, "sheet": 1024,
  "base": { "schema": "parahuman/1", "quality": "medium", "params": {}, "wardrobe": {} },
  "materials": { "cloth": { "ramp": ["#151a21", "#3f5252", "#9da57a"], "tone": 0.36, "folds": 0.1, "grain": 0.13 } },
  "sets": {
    "coat": { "paint": { "skin": "skin" }, "glove": {}, "sleeves": {} },
    "mail": { "params": {}, "wardrobe": {}, "paint": {}, "sleeves": {} }
  }
}
```

| Field | Meaning |
| --- | --- |
| `skeleton` | The set whose proportions all sets take. Changing it, or its body, means the clips no longer fit. |
| `scale` | Size of the arms in the view. |
| `stance`, `eye` | Only for clips made on a body that stood differently: a GLB whose skeleton every body stands as, and where its camera is (metres, from the floor). A new game leaves both out. |
| `sheet` | Pixels along the square sheet. At 1024 a texel is under 1 mm. |
| `base` | The Parahuman spec. A set's `params` and `wardrobe` go over it. |

A set:

| Field | Meaning |
| --- | --- |
| `paint` | Which material each part takes: `skin`, `garment`, `bracers`, `legs`, `boots`. A part that is not named is left out. |
| `glove` | `paint`; `to`: how far past the wrist, metres; `lift`: thickness; `"fingers": "cut"` for bare fingertips; `bands`, as on a sleeve. |
| `sleeves.<name>` | A sleeve grown on the arm itself. Parahuman's own stop mid-forearm. |

A sleeve:

| Field | Meaning |
| --- | --- |
| `paint` | Its material. |
| `profile` | Pairs of metres up the arm from the wrist, and metres off the skin. A step makes a cuff. |
| `plain`, `wrinkle` | Where the folds start, and how deep they are. |
| `bands` | `from`, `to`, `paint`: trim round the sleeve. `dash` breaks it into stitches of that length, metres. |
| `spots` | `at`, `round` (degrees), `radius`, `paint`: buttons. |

A material:

| Field | Meaning |
| --- | --- |
| `ramp` | Its colours, dark to light. Every texel takes one of them. |
| `tone` | Its middle, 0 darkest to 1 lightest. |
| `light` | Painted-in light. Keep it low where the game lights the arms. |
| `detail`, `folds`, `foldCell`, `grain`, `grainCell`, `dither`, `rings` | How strongly, and how finely, a texel moves from there. |
| `rough`, `metal` | The surface, 0 to 1. Arms with any metal also carry an ORM sheet (occlusion, roughness, metal). The Engine does not read that from a model, so the game must take it out and pass it as `MaterialRequest.OrmMap`, as Chaos does; otherwise the whole arm draws as metal. |

**To add a skin**, add a set and build. Nothing else changes: same clips, same grips, same rigs. Keep a glove's `lift` under a millimetre or two, or fingers sink into handles that fitted before.

**To look like its game**, a game changes ramps and, if it wants painterly light, gives arms *and* weapons one shader that reads these sheets. It does not need its own mesh or builder.

## Weapons

A weapon is an ordinary GLB that any 3D tool opens:

- One mesh, one material, its base colour and ORM sheets inside the file. Metal is in the ORM's blue channel.
- No hands, sleeves or hand joints. A weapon with a hand in it can't take another skin, or another grip.
- Real size in metres, with texels about the size of the arms'.
- Each part that moves is a joint, with its pivot where it turns. Each vertex follows one joint. A weapon without moving parts needs no skin.
- Anything that leaves the weapon (a speedloader, a thrown bomb) is its own file.

Its rig says how it is held. Describe the **handle**, not the weapon:

| Field | Meaning |
| --- | --- |
| `handBone`, `socket` | `weapon_r`, and where the model lies on it. |
| `aim` | Muzzle or point, and up. |
| `parts.primaryGrip` | A point inside the handle, its `axis` **along the handle**, its `radiusM`. |
| `parts.offHand` | The same for the other hand, on a long gun or haft. |
| `parts.trigger`, `parts.cuttingEdge` | Where the finger pulls, which way it cuts. |

A pistol's `axis` runs down its grip, not along its barrel. With the barrel's axis there, the fitter turns the whole hand.

## Clips

Make one in any of these ways. All end as keys plus a baked clip.

| From | With |
| --- | --- |
| Nothing | `motion grip` for the hold, then keys in the FPS Lab ([steps](fps-authoring.md#1-end-to-end-quick-start-workflow)) |
| Clips of other first-person arms | [`motion retarget --first-person`](fps-authoring.md#bringing-existing-first-person-clips-to-a-parahuman-studio-motion-retarget---first-person) with `--weapon-glb` |
| An existing clip, edited | the FPS Lab, which bakes with [`motion rekey`](fps-authoring.md#baking-the-edits-without-the-projects-old-pipeline-studio-motion-rekey) |

- Name a clip `<weapon>_<action>`. A still pose (`carbine_idle`) is a clip too.
- A clip holds the weapon (`weapon_r`), both arms and the twist joints. Playing it needs no solving.
- Keys at moments the code times carry a name (`contact`, `fire`, `capped`) and keep their time.
- Blend two clips as the **weapon** sees the hands. Blending joint by joint pulls the hands off the weapon in between.
- When code or a blend moves the arms, resolve the twist joints again. In Rusty Engine, pass `RigTwist.Resolve(joints, Ue5FirstPersonRig.Twists)` with the pose.

When a game already has good hands in another mesh, fit the new fingers to the old fingers' lines instead of solving a new grip. Chaos's 74 clips moved that way and stayed within 4 mm. Solve contact once for each hold, not in every frame, or the fingers jitter.

## Checks

Run these on the finished arms before a clip goes to the game.

| Check | Passes when |
| --- | --- |
| `studio motion grip-check` | No finger is more than 3 mm inside the weapon. |
| `studio motion wrist-check` | No wrist *stays* yellow or red. Passing through is fine. |
| A picture of every still pose and every named moment | You have looked at it, at the game's field of view. |
| The game | Draw, attack, reload and a cancelled reload, at normal speed. |

Wrists bend easily towards the palm, a little towards the back, and hardly at all sideways. When one is strained, turn the elbow first, then the hand on the handle, then give the weapon another path.

## Where each game stands

| Game | Rig and clips | Arms | Weapons |
| --- | --- | --- | --- |
| Chaos | standard | `studio motion arms` | plain meshes, painted by the game's `held.wgsl` |
| Dagger | standard rig; bought clips, replaced one by one | `studio motion arms`; its claw arms are its own (`authoring/tools/fp-arms`) | plain meshes |
| Wandering | standard rig, own keys | `studio motion arms`, by `authoring/tools/held/fps_clips.py body` | plain meshes |

Dagger's bought clips and the arms files that carry them must never be committed or reused in another game: see its `authoring/tools/fp-arms/README.md`.
