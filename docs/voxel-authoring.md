# Voxel authoring

How to make things of small cubes for a Rusty Tales game: what to draw in the Voxel Lab, what the game does with it, and
how to set things into walls with **inserts**. For every field and button of the lab, see [voxel-kit.md](voxel-kit.md).

## Who does what

| Layer | Does |
| --- | --- |
| **Voxel Lab** (this repository) | draws reliefs, pieces, models, themes, tilesets and prop sets, previews and checks them, and saves the game's JSON |
| **Rusty Tales** | builds an area of cubes from its map, and dresses it with a kit's styles. Panels, ribs and **inserts** are its rules |
| **Rusty Engine** | draws the cubes, cuts the 3 cm relief near the camera, lets things break and fall, and runs cube objects |

The Engine knows nothing of inserts. By the time it sees one, it is cubes in a wall like all the others.

## Choose what to make

| You want | Make | Cubes |
| --- | --- | --- |
| rivets, seams and grooves on a surface | a **relief** of the surface | half cubes, only drawn |
| a vent, a lamp or a screen that turns up in walls by itself | a **piece**, as an **insert** of a style | the wall's own |
| a keypad or a sign in one certain place | a **piece**, placed by hand or by a generator | the wall's own |
| a plinth, a cornice, ribs, wall plates, door frames | **pieces** for a style's other parts | the wall's own |
| a pillar or a crate that is part of the level | a prop of **`shapes`** | the area's own |
| furniture that is pushed over, breaks or burns | a **model**, as a cube object | any size of its own |
| a pickup or a thing that spins | a **model**, as a GLB | any size; it doesn't break |
| a poster or a label finer than cubes | a **picture** on a model | an image over cubes |
| a banner or a painting on a wall, with the art itself on it | a **piece** with a texture of its own | the wall's own |

## Sizes

A cube of an area is `cell_size / (resolution × detail)` metres. tales-rust has cells of 1 m, `resolution` 8 and `detail` 2:
16 cubes to a cell, each 6.25 cm.

- **`resolution`** is what the area's heights, `wall_thickness` and `door_height` are counted in. **`detail`** splits each of
  those voxels into finer cubes without changing any of these numbers.
- A **kit** has a `resolution` of its own (16 where it says none). The area's `resolution × detail` has to be that or a whole multiple
  of it, and all kits of an area have the same.
- **Relief** is always half a cube, so 3 cm on cubes of 6.25 cm.
- **Cube objects** need not fit the grid. Their cubes are 6.25 cm unless the model's `cube` says otherwise, and they stand at any
  turn. A side has 256 cubes at most.

## The way a piece is drawn

A piece is a small picture in depth. Its `rows` show it from the front, and the `legend` says for each mark what is there from front to back:

```json
".": [{ "from": -4, "to": -3, "surface": "black" }, { "from": -3, "to": 1 }]
```

- Depth is counted in the kit's cubes from the face of the wall. **0 is the first cube in the open, -1 the first one inside the wall.** `to` is
  not part of the layer.
- A layer **with a `surface`** puts cubes there. One **without** cuts them away. Of layers that overlap, the later one counts.
- A **space** leaves the wall as it is.
- `surface` is a surface of the set, a name from the `materials` of the kit or the style, or `main` for the wall's own surface. Use names such as
  `trim` and `frame`, and a style can dress the same piece in other surfaces.
- **`repeat`** names the columns and rows that repeat, so that a piece grows with its place. `size` says how far. Without `repeat` it is as large as drawn.
- **`light`** makes it a lamp, and `spent` says what its glass turns into when it is shot out.

## Inserts

A style dresses each stretch of wall by rules. **Bands** run along it and divide its height into fields, **ribs** divide its length into
bays, and **panels** fill what is between. An **insert** is a piece set into that now and then.

![A dressed wall: panels between ribs, a lit slot over the rail and a vent under it](images/voxel-insert-wall.jpg)

The lit slot and the low vent here are the two inserts of this style. It is a whole kit that builds on tales-rust's `foundry_relief`:

```json
[
  {
    "type": "voxel_kit",
    "id": "slot_relief",
    "name": "Lit wall slots",
    "extends": "foundry_relief",
    "surfaces": "foundry_surfaces",
    "resolution": 16,
    "pieces": {
      "lit_slot": {
        "rows": [
          "############",
          "#..........#",
          "#.oooooooo.#",
          "#.oooooooo.#",
          "#..........#",
          "############"
        ],
        "legend": {
          "#": [{ "from": 0, "to": 1, "surface": "trim" }],
          ".": [{ "from": -4, "to": -3, "surface": "black" }, { "from": -3, "to": 1 }],
          "o": [{ "from": -4, "to": -3, "surface": "lamp" }, { "from": -3, "to": 1 }]
        },
        "light": { "at": [5, 2], "color": "#ffd49e", "intensity": 2, "range": 4, "spent": { "lamp": "spent_lamp" } }
      }
    },
    "styles": {
      "slot_hall": {
        "bands": [{ "id": "kerb", "piece": "kerb" }, { "id": "rail", "piece": "rail", "at": 11 }],
        "bay": 2.25,
        "rib": "strut",
        "panels": [{ "piece": "plate" }],
        "panel_width": 15,
        "inserts": [
          { "piece": "lit_slot", "every": 6, "over": "rail" },
          { "piece": "low_vent", "every": 8, "under": "rail" }
        ]
      }
    }
  }
]
```

| Field of an insert | Says |
| --- | --- |
| `piece` | the piece |
| `every` | one for about so many **cells** of wall. Doorways don't count as wall. A shorter wall has one now and then |
| `over`, `under` | only right over, or right under, the band of this `id`. If that band has no room on a wall, the insert goes wherever there is room |
| `stand` | where in the height between the bands: `middle` (as usual), `bottom` or `top` |

### Where inserts go

- **One to a bay and field.** The one over the rail and the one under it may share a bay. In a style without `bay`, the places are a cell wide, or as wide as
  the piece where that is wider.
- **Earlier rules choose first.** Which place a rule takes also depends on its number in the list. So add new rules at the end, and those before them stay where they are.
- **The same every time.** Chance goes by the area's id and the place of the wall, so an area always looks the same.
- **It has to fit.** Where it doesn't, the panels stay and nothing is said. A piece without `repeat` has to be no wider than the bay between its ribs and no
  higher than the field between its bands.
- **Not where something hangs:** inserts leave out bays with a wall-mounted light or thing, or a piece placed by hand.

### How deep and how far out

This is the usual reason why an insert doesn't show up. With T = `wall_thickness × detail` and R = `resolution × detail`, both in cubes of the area:

| | At most | In tales-rust (T 2, R 16) |
| --- | --- | --- |
| cut into a wall with **another room or the map's edge** behind it | T - 1 | **1** |
| cut into a wall with **solid rock** behind it | T + R / 2 - 1 | **9** |
| out of a wall, in an area with a `body_radius` | whole cubes of `body_radius × R`, less 1 | **4** (radius 0.34) |
| up from the floor, for a floor piece | the kit's `resolution` / 8 | **2** |

- Only layers **without a surface** count as cut. `lit_slot` cuts 3 deep, so tales-rust shows it on walls with rock behind them and never on a thin
  wall between two rooms.
- An insert that is too deep for one wall is left out **there**. If no wall of the area could hold it, or it stands out too far, the
  area is refused: see [Check it](#check-it).
- A piece **placed by hand** is never left out. On a thin wall its cut just stops where the wall ends.
- For thin walls, draw an insert that stands out instead of going in. `lockers` and `junction` in `foundry_relief` cut nothing.

### Drawing one that looks right

- **Clear what the panel left.** An insert goes over the panel and changes only the depths its layers name. If panels stand out, cut to
  where they end (`"to": 1` above, for panels up to 1 cube proud), or their rivets float in front of your opening.
- **Give an opening a back.** Without the `black` layer you see the inside of the wall.
- **Give it a frame of another surface.** Relief is laid over each flat patch of a surface, so the plate around the frame gets a rim of its own.
- **Keep lines two cubes wide** where they should be seen from afar, and let what shines glow: see [what the Engine draws](#what-the-engine-draws).
- **Set a lamp's `at`** on a column and row that has the glass. Once the cube there is shot away, the light is out.

### In one certain place

An insert of a style has no name and no event of its own. For a switch, a keypad or a sign, put the same kind of piece up yourself. The rules then keep inserts and ribs off
it, and it clears what stands in front of the wall where its marks are.

In an area:

```json
"voxels": {
  "kit": "slot_relief",
  "style": "slot_hall",
  "pieces": [{ "id": "gate_panel", "piece": "keypad_locked", "at": [4, 7], "wall": "north", "height": 15, "on_break": "panel_smashed" }]
}
```

In a generator, beside every feature of a kind:

```json
"emit": { "voxels": { "feature_pieces": { "door_keypad": { "piece": "keypad_locked", "height": 15 } } } }
```

`height` is in the kit's cubes above the floor. A script swaps the piece with `{ "op": "set_voxel_piece", "id": "gate_panel", "piece": "keypad_open" }`
and finds those there are with `voxel_pieces()`. `on_break` runs once when more than half of it is gone.

## Start from a picture

If there is art of the thing, let it make the first draft, and draw on from there.

**A prop** from one or more views:

```bash
studio voxel import-views --front 'bench.png#1/3' --side 'bench.png#2/3' --back 'bench.png#3/3' --flip side --ignore '#000000' --surfaces modules/art/relief.json --out bench.json
```

```bash
studio voxel render bench.json --model bench --refs --out bench-proof.png
```

What is round needs only its front, with `--lathe`. Outlines can't show a hollow, such as a seat between two arms: carve it afterwards. Art drawn from slightly above, like many old
sprites, puts its top face into the front, so carve or `--size` that away too.

**Something on a wall**, such as a banner:

```bash
studio voxel import-piece 'wall.png@48,8,70,68' --into modules/art/relief.json --id banner --size 26,0 --depth 1
```

Then open the file in the lab. The art stands beside the view and faintly over the slices, so that you can draw after it.

### Textures on some cubes only

Colours by the cube are coarse: at 3 cm, a face or a letter is a few squares. There are three ways to show finer art on just some of the cubes:

| Way | Where it shows | Good for |
| --- | --- | --- |
| a **surface** of its own (`texture`, `size`) for the marks that want it | everywhere, walls and models | wood, cloth, stone: what may repeat |
| a **picture** on a model | in the lab, on proof sheets, in GLBs, and on cube objects in Rusty Tales | the front of a cupboard, a label, a face |
| a **textured piece** (`import-piece --texture`) | on walls, for a piece placed by hand in the middle of a cell | a banner, a painting, a sign |

For a picture on a model, in the lab:

1. Pin the art under "Reference art".
2. Under "In the game", press "Add a picture", then "Paint its cubes", and paint the cubes that are to show it.
3. Press "From the reference". The picture is now the part of the art that lies over these cubes.
4. Export the prop set. Each picture goes along as an image of its own, and the object's asset names it.

`import-views --pictures` does all of this for the whole model at once.

In Rusty Tales the picture is on the prop wherever it stands, and each cube keeps its part of it: a shot leaves a hole, and a corner that breaks off takes its corner of the picture along. The asset says which
image each picture shows:

```json
{ "type": "asset", "id": "case", "media": "cube_object", "file": "objects/case.cubeobject", "pictures": { "wine": "case_wine" } }
```

`wine` is what the model calls the picture (`shows`, or its own name). For the same object with another label, add an asset in a file of your own with the same `file` and other `pictures`. Exporting again leaves
it alone. A game that uses the Engine's `CubeObjects` itself hands it the images with `SetPictures`; run `studio voxel cut-pictures` for that, so that each is a file of its own.

### Colours that come out right

A surface's `color` only takes light away from its texture. Gold over dark wood is brown, and yellow over blue stone is a dark green. Such surfaces have a `!` in the lab, and `validate` warns of them. Give bright colours a pale
grey texture:

```bash
studio voxel sample-palette sprite.png --colors 6 --neutral modules/art/surfaces/pale.png
```

This writes the texture and prints a surface for each main colour of the picture, to paste into the set.

## From the lab to the game

1. **Surfaces and reliefs.** Draw relief under "Relief". "As in game" shows it only as near as the game does.
2. **Pieces.** "Pieces" draws the rows and edits the legend's depths. To start a new piece, write it in the file or make it [of a picture](#start-from-a-picture). To change its `repeat`, `size` or `light`, write it in the file. Then
   open the file again in the lab to draw it.
3. **Styles and their inserts.** Write these in the file too. "Styles" shows the wall, lists each insert with how often it comes, and "Shuffle" shows other
   layouts. Click a piece in the list to open it.
4. **Themes or a tileset.** Under "Themes & tiles", give each kind of place its style and walk through the rooms. A tileset has no inserts: its slots are panels, corners, doors and lamps.
5. **Furniture.** Draw it under "Models", put it into a set with tags under "Prop sets", and press "Export to the game".

In the area, name the kit in `voxels.kit`, or several in `voxels.kits`, where later ones go over earlier ones. Then name a `style`, or a `theme` with a `role`. A profile
may name its own for some cells. A generator gives rooms their theme with `emit.voxels.terrain_themes`, `tag_themes` and
`terrain_roles`, and furnishes them with the step `place_props`, which goes by the props' tags.

### Check it

```bash
studio voxel validate modules/art/relief.json
```

```bash
studio voxel render modules/art/relief.json --style slot_hall --out slot-hall.png
```

```bash
tales module validate modules/my-campaign
```

```bash
tales gen sample my_generator --module modules/my-campaign --seeds 1..3 --check
```

`studio` checks the kit by itself: names, marks, sizes and `every`. Only `tales`, the command line of Rusty Tales, knows the areas, so only it finds a cut too deep, a piece that
stands in people's eyes and a ceiling piece too low. `module validate` does that for areas that are written out, so run it on the module that has them, not just on the one with the art.
**It does not do it for generators**: `gen sample --check` does, with the areas they make. None of these says that an insert was left out somewhere: walk through the area in the game for that.

### What the lab shows differently

- **Which insert goes where** follows the game's rules, but not its seeds. Judge the mix, not the place.
- **"Styles" has endlessly thick walls.** "Themes & tiles" stops a cut where the wall ends, but still shows the insert. The game leaves such an insert out.
- **Things that hang on walls** and pieces placed by hand are not in the lab's rooms.
- **Prefabs that go with a prop**, such as leaves or a quill, show only if the model names them as its [overlays](voxel-kit.md#models). They are for looking at: the area still has to place them.
- **The light** is a raking one that makes cuts easy to see.

## What the Engine draws

**Whole cubes.** Flat walls merge into few faces, however small the cubes, so they are cheap. What costs is detail that is built of cubes. Cubes of 3 cm everywhere would make about eight times
the mesh of 6.25 cm ones, so finer detail belongs in reliefs.

**Relief** (`surface_set.reliefs`, up to `border` 8) is cut from the drawing only, near the camera: up to about 14.5 m for cubes of 6.25 cm at 1080p and a 60° view. Collision, shots, breaking and
saves go by whole cubes. A thing one cube thick that shows on both sides is not cut. Relief needs plain cubes (`surface_mode` `greedy_cubes`); smooth surfaces have none. Players can turn it off, so
nothing important should be in it alone.

**Far away**, cubes smaller than two pixels are drawn twice as wide, then four times, and so on. For 6.25 cm that starts at about 29 m. Lines one cube wide go first. What glows counts four times, so a thin
strip of light lasts longer.

**Walking and shooting.** In a breakable area, people meet the wall as it is without its dressing, so nobody catches on a rivet or steps into a vent. Shots, sight and falling
pieces meet what is seen.

**Breaking.** With `"breakable": true`, walls, inserts and props of `shapes` break cube by cube. What has lost its hold falls as a body, and some of the cubes fly off. A lamp goes dark. Floors, ceilings and the outer
cells of the map never break. `inside` is what a wall is made of behind its face.

## Cube objects

A cube object is a body of its own from the start, asleep until something touches it. Many of a kind share one mesh, so a hundred chairs cost little more than one.

- `rusty asset cube-objects` packs a model as `<model>.cubeobject`. The lab's prop set export runs it for you. It refuses what would fall apart or tip over, and says where.
- In the lab, "In the game" sets what holds it to a wall, its parts, joints and hinges, its lamps and its pictures.
- Surfaces stay names in the file, so `materials` in the area or the prop set can give the same crate other surfaces.
- Tales places them from `voxels.objects`, from `voxels.props` by a prop set, with the step `place_props`, or in play with the operation `spawn_voxel_object`.

An alcove can be an insert and what stands in it a cube object, but the game places the two apart: nothing puts an object into an insert by itself.

## Further reading

- This repository: [voxel-kit.md](voxel-kit.md), for the lab, its file formats and its commands.
- Rusty Tales: `tales schema voxel_kit`, `surface_set`, `voxel_tileset`, `prop_set`, `generator` and `gen-steps` print every field;
  [architecture.md](https://github.com/FuzzySlipper/rusty-tales/blob/main/docs/architecture.md) has how an area is built.
- Rusty Engine: [relief of half cubes](https://github.com/FuzzySlipper/rusty-engine/blob/main/docs/smooth-voxel-surfaces.md#relief-of-half-cubes),
  [cube objects](https://github.com/FuzzySlipper/rusty-engine/blob/main/docs/cube-objects.md),
  [voxel bodies](https://github.com/FuzzySlipper/rusty-engine/blob/main/docs/voxel-bodies.md) and
  [what small cubes cost](https://github.com/FuzzySlipper/rusty-engine/blob/main/docs/voxel-budgets.md#small-cubes).

Written from Rusty Tales `cd99f9d` and Rusty Engine `9a24c20` (2026-12-26). The numbers for tales-rust are those of its three sectors on that day.
