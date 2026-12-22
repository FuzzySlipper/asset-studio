# First-Person (FPS) Animation & Weapon Rig Authoring Guide

> **Agent Handoff & Best-Practices Reference** for authoring game-ready first-person animations, weapon rigs, two-handed (2H) grips, edge-leading melee swings, and articulated weapon parts across game repositories (`tales-*`, `rusty-wandering`, `rusty-riders`, `rusty-dagger`, etc.) using `asset-studio`.

**Core design principle:** **Author the weapon in camera space, not individual arm bone angles — and bake all IK offline into normal clips.** All 6-DOF weapon IK, two-handed off-hand locking, and wide-shoulder retarget polishing happen at authoring/bake time inside `asset-studio`, exporting ordinary skeletal animation clips so game runtimes need **zero runtime weapon IK**.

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
    "maxAimYawDeg": 10,
    "maxAimPitchDeg": 10,
    "maxRollDeg": 18,
    "maxScreenCoveragePct": 38,
    "checkCrosshairOcclusion": true
  }
}
```
- `fpsOffset: [right, up, forward]` matches body-to-camera offsets (e.g. `[0, -0.4, -0.28]`).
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

### Step 4 — Scaffold reusable FPS starter packs (`studio motion init-fps`)
Never start from empty JSON files. Scaffold shared ready anchors (`motion-pose/1`) and complete `weaponIk` templates (idle sway, walk bob, fire recoil + pump cycle, reload, equip, edge-leading melee slash, throw):

```bash
studio motion init-fps --archetype all --out-dir ./assets/motions/fps
# Or pick one archetype: rifle | shotgun | pistol | melee
```

This generates shared ready anchors (`fps_rifle_ready.pose.json`, `fps_shotgun_ready.pose.json`, `fps_pistol_ready.pose.json`, `fps_melee_ready.pose.json`) so every clip in an archetype starts and ends on the exact same camera-space ready pose with zero blend pops.

### Step 5 — Validate, render proofs (static + 30fps video), and run visual critic review
Always verify **both** numerically (`validate --fps`) **and** visually (`preview --views 2h-proof --weapon-gizmos` and `--video`):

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
- **`mpfb-57-fps` / `mpfb-123`**: the arm is solved on that character's own bone lengths, so hands land where the spec puts them with no fix-up in the game. The result reports `solvedOnReference: true`. Without it, the default Parahuman's shorter arms are used.
- **`mixamo-22`**: targets are scaled to the character's shoulder and arm length. The retarget does not carry clavicle motion, so the solve keeps the shoulder at rest and reports the reach that is really left.

`weaponIk.maxPosErrorMm` / `maxRotErrorDeg` in the report are how far the pose falls short of the spec. A large value means the arm cannot make that hold: move the key or change the grip.

Bake individual clips or a multi-clip animation pack for your target rig (`mpfb-57-fps`, `mixamo-22`, `mpfb-123`). When baking to wide-shouldered Mixamo/Parabot skeletons (`--character-glb` / `--reference-rig` + `--weapon-rig`), `studio motion bake` automatically runs `postSolveTargetGlbOffHandLock` (exact analytical 2-bone off-hand IK + wrist polish) directly on every retargeted frame so baked GLBs stay locked with zero runtime IK:

```bash
studio motion bake ./assets/motions/fps/fps_shotgun_fire.motion.json \
  --fps-context ./fps-context.json \
  --rig mixamo-22 \
  --out ./assets/clips/fps_shotgun_fire.glb
```

---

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
| `primaryGrip` | Main hand grip station & axis | `point`, `axis`, `facing`, `radiusM`, `lengthM`, `node` |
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
Instead of manually keyframing 9 arm/wrist controls, use a `weaponIk` layer:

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
- **`aim`**: `"crosshair"` (auto-converges muzzle at center reticle) OR `[yawDeg, pitchDeg]` / `[yawDeg, pitchDeg, rollDeg]` relative to camera forward.
- **`leadWith: "cuttingEdge" | "backEdge" | "tip" | "muzzle"`**:
  - Use `"cuttingEdge"` on **all melee ready poses and slashes/chops**! It aligns `weaponRig.parts.cuttingEdge.dir` directly toward `edgeDir` (camera-space `[right, up, forward]`, defaulting to `[0, 0, 1]` camera forward) — guaranteeing slashes never hit with the flat of a sword or back of an axe.
  - Use `"backEdge"` for intentional blunt poll/spine bashes.
- **`lockOffHand: true`**: solves 6-DOF palm-center IK for the support hand onto `offHandGrip` (or `offHandPart`), automatically applying calibrated cradle/wrap/cup finger curl.
- **`offHandPart: "<name>"`**: dynamically targets any entry in `weaponRig.movingParts` (`"pump"`, `"bolt"`, `"mag"`, `"bowstring"`) or `weaponRig.parts` (`"magWell"`, `"breech"`, `"loadingGate"`, `"bowString"`, `"custom.*"`).
- **`partPhases: { "<part>": 0..1 }`**: keyframes articulated moving parts smoothly across timestamps (e.g. `{ "pump": 0 }` → `{ "pump": 1.0 }` → `{ "pump": 0 }`).
- **`curve: "eased" | "flow"`** (layer): how the weapon travels through its keys.
  - `"flow"`: one velocity-continuous path through every key. Use it for swings, thrusts, throws and other gestures. Bake these at `fps: 60`; a strike lasts only 2-3 frames at 30.
    - **`speed`** (key, default `1`): how fast the weapon is carried through the key. `1.5`-`3` on the strike key whips through the hit; `0` stops on it. Windup reversals slow down on their own.
    - **`hitPause`** (key, seconds): freeze on the key, then carry on and still reach the next key on time.
    - Place a follow-through key past the strike; that is what gives the hit somewhere to go. `ease` is ignored (with a warning).
  - `"eased"` (default): each segment runs its own `ease`, so speed can jump at keys. Keep it for recoil kicks and mechanical part motion.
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
Numeric metrics alone miss glaring defects (upside-down rifles, fingers piercing barrels, backwards axe blades, floating off-hands). For every new weapon or hero clip:
1. Render `--views 2h-proof --weapon-gizmos` (and `--focus hand_l` close-up on 2H grips) + `--video` MP4 for motion arcs.
2. Inspect the rendered PNGs visually (or delegate inspection to a visual-capable critic subagent such as `Gemini Helium (Medium)` checking: blade facing, finger/barrel penetration, wrist twist, off-hand contact, and framing).
3. Fix root-cause metadata (`weapon-rig/1` `parts`/`movingParts`) or motion keys (`weaponIk`), re-render, and confirm **0 `FAIL`s** and **< 20 mm** off-hand slip before baking.

---

## 5. Interactive Motion Studio FPS Lab & Project Prefab Tabs

### Inside Motion Studio (`<as-motion-editor>`)
- **FPS Lab tab**:
  - **Viewport modes**: `3P Only`, `PiP 16:9`, `Split 50/50`, `FPS Full` — matches game FOV, near clip, 16:9 safe zone, and crosshair with live barrel aim diamond & `2H Lock / 2H SLIP` HUD.
  - **Weapon Parts & Gizmos**: toggle **Weapon Gizmos** (with color legend), click **Flip Edge 180°**, click **Export Rig** to download `*.weapon-rig.json`, and scrub live **Moving Parts** (`0–100%`) sliders (pump, bolt, bowstring, etc.).
  - **Live `weaponIk` & Moving-Part Playback**: hitting **Play** or scrubbing the timeline in the **Author** tab solves `weaponIk` live against the mounted weapon rig, animates `partPhases` on moving parts in real time, and updates the live 2H slip HUD.
  - **Bake to Clips / Save to Project**: bakes with the active FPS Lab weapon rig & 6-DOF IK context intact.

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
  - `buildEdgeLeadingSwingKeys({ duration, pattern: 'chop' | 'slash-rl' | 'slash-lr' | 'diagonal-rl' | 'overhead' | 'thrust', lockOffHand })` — ergonomic edge-leading melee arcs; put them on a `curve: 'flow'` layer.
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

- **DO** create one `fps-context.json` per project and pass `--fps-context` to every `validate`, `preview`, and `bake` call.
- **DO** start every new weapon with `studio motion weapon-init` → inspect with `--weapon-gizmos` → fix `parts` / `--flip-edge` → solve with `studio motion grip --weapon-rig`.
- **DO** set `leadWith: "cuttingEdge"` (and explicit `edgeDir`) on every melee ready pose and attack animation.
- **DO** use `offHandPart` + `partPhases` for pumps, bolts, magazines, and bowstrings so hands and weapon mechanisms move together.
- **DO** fix `2H off-hand slip` banners by adjusting the motion's reach/aim/torso twist rather than shipping floating hands.
- **DON'T** hardcode hand-tuned per-weapon bone Euler hacks in game code when `weapon-rig/1` `parts` solves the root orientation cleanly.
- **DON'T** bake weapon recoil shake into the character's head bone — emit `cameraImpulses` and let the game camera drive recoil kick.
- **DON'T** rely on numeric validation scores alone — always inspect `2h-proof` close-ups (with `--weapon-gizmos`) and `--video` motion proofs visually.
