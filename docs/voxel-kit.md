# Voxel Lab

An editor for what Rusty Tales builds of voxels: the surfaces and kits it dresses walls with, and free-standing models and props.

This page is the reference. For which of these to make, how the game and the Engine treat it, and how to set inserts into walls, read [voxel-authoring.md](voxel-authoring.md).

- **`surface_set`**: the surfaces cubes are made of. Its `reliefs` are 1-bit pictures of half cubes, 3 cm each, that the
  Engine cuts into a surface near the camera. A picture is laid nine-slice over each flat patch: `border` half cubes
  (0 to 8) keep to the patch's edges and the middle repeats. `wear` (0 to 1) chips the outer edges.
- **`voxel_kit`**: pieces built of rows and a legend of depth layers, styles that dress a wall with them, and `themes` that give
  each kind of place a style: halls, big rooms, passages, pillars.
- **`voxel_tileset`**: walls, floors, doors and corners in one short definition, for maps drawn cell by cell.
- **`prop_set`**: what generators may put into rooms, with tags for the themes each prop goes with, where it stands and whether it breaks.
- **`voxel_model`**: a model drawn cube by cube, such as a drum or a pickup. This is the lab's own format, not the game's: export
  it as a GLB, as `prop_shapes`, or with a prop set as a cube object that breaks.
- **`prop_shapes`** of an area: props as boxes laid over each other, edited as they are.

The lab's relief code is a port of the Engine's, held to its results by `packages/editor-voxel-kit/test/fixtures/engine-relief.json`.
Its lighting is not the game's: it is a raking light chosen to make cuts easy to see.

## In Studio

Add a plugin with the `voxel-kit` preset to the project's `asset-studio.json`, with the files it may open:

```json
{
  "id": "relief-lab",
  "label": "Voxel Lab",
  "slots": ["tab"],
  "preset": "voxel-kit",
  "config": {
    "files": [
      "modules/art/relief.json",
      { "id": "props", "label": "Props", "path": "modules/art/source/props/props.json", "surfaces": "modules/art/relief.json",
        "export": "modules/art" },
      { "id": "area", "label": "Area props", "path": "modules/campaign/generators.json" }
    ]
  }
}
```

A file is a path from the project's root, or an object with its `path` and, if you like, an `id` and a `label`.

If a surface set or its textures are defined in another JSON file of the same folder, that file is opened with it. A set is also
found at the root of the module the file is in, and in a module beside it that the reference names (`other-module:set`).
Anywhere else, name the file with the set as `surfaces`. A file with `surfaces` need not exist yet: it opens empty, and the first save makes it.
What a kit, a tileset or a prop set names or `extends` is found in the same way. Files from other folders are only read. Nothing else
can be read or written through the tab, except the `export` folder: "Export to the game" writes prop sets there.

Saving (`Ctrl+S`) takes what you are typing with it, and changes only the text of what was edited; everything else in the file
keeps its bytes. It is refused

- if the file changed on disk since it was opened (the tab offers to overwrite it or to open it again),
- on a mount with `"readonly": true`, and
- in the main checkout of a project with `worktrees` enabled, until it is unlocked.

Unsaved changes last while you go to other tabs, but not through a reload of the page.

### Relief

Draw with Brush (`B`), Line (`L`), Box (`O`) or Filled box (`F`); `Escape` gives up a stroke, `Ctrl+Z` and
`Ctrl+Shift+Z` undo and redo. The left button cuts or erases, whichever is chosen, and the right one does the other. Pick (`I`, or a click with `Alt`) takes
what it is to draw from the grid. The orange line on the grid is where the border ends. "Rows as text" is the picture as the file has it.

"Import PNG…" makes a picture of an image: what is brighter than the threshold stands, the rest is cut, and clear
pixels count as dark.

The previews are a wall of 2 by 3 m, a pillar 0.5 m wide, and a wall with an irregular hole. "As in game" draws relief only as near
as the game does, 14.6 m at 1080p and a 60° view, so at 16 m the walls are whole cubes. "On" and "Off" ignore the distance.

### Pieces and Styles

"Pieces" edits a piece's rows with the marks of its legend, and the legend's layers: from which depth to which, and of what
surface or material. Pick (`I`, or a click with `Alt`) draws on with the mark you click. Depths are in cubes; below 0 is into the wall, and a layer without a surface cuts. "Styles" shows a
wall dressed in a style. It does not edit styles; "Themes & tiles" can add one. Its layout is a preview: the game places panels and inserts by its own seeds.

Problems and warnings are the ones `studio voxel-kit validate` finds.

### Reference art

"Pieces" and "Models" can pin the art that something is drawn after. Under "Reference art", give an image for the front and the side, and for a
model also for the back and the top. The path is from the folder of the file, and the field suggests the project's images. The art then stands
beside the view in 3D, and faintly over the slices of the same view:

- "Frame" shows the whole image. Drag a frame about the part you want, choose one of several frames that stand beside each other, or "Trim" the
  frame to what is drawn in it.
- "Mirror" is for a side that is drawn from the west: here a side is seen from the east, so that the front is on its left.
- The slider sets how strongly the art shows over the slices, and "Over the slices" turns that off. "Stretch" lays it over the whole grid, and "Keep shape" as large as
  fits, standing on the lower edge. "Back" shows the back over the slices in place of the front.
- For a piece, "stands … cubes above the floor" says how high it is placed. It only matters for a surface whose texture has to lie right on the piece.

A prop of an area has no reference art, as its boxes have nowhere to keep it. Press "As a model" first.

Saving keeps all of it. A model has it in its own `references`, which the Engine passes over. What pieces are drawn after is in a file beside the
kit, `relief.voxelrefs` for `relief.json`, because Rusty Tales refuses a kit with fields it doesn't know. It is there only once a piece has a reference. The game never reads it.

```json
"references": {
  "views": {
    "front": { "image": "../../props/bench.png", "region": [0, 0, 114, 66] },
    "side": { "image": "../../props/bench.png", "region": [114, 0, 114, 66], "flip": true }
  },
  "opacity": 0.45,
  "fit": "aspect"
}
```

### Themes & tiles

Both show a few rooms with the pieces, relief and lamps of what is being edited. "From above" leaves out the ceilings. "Inside" puts you
on a cell of the map: click one, or walk with the arrow keys or the buttons. There are three maps: halls two cells wide with a T and a
room, for cells of 1 m; narrow halls about a block of rock; and a grid dungeon with thin walls. "Shuffle" picks other pieces by weight.
The walls are laid by Tales' rules, but which piece goes where is by the game's own seeds, and all floors here are at one height.

- A **theme** has a style for each role: `hall`, `atrium`, `passage`, `duct`, `pillar`, `doorway`, `floor`, `ceiling`, or one of your
  own. It may have surfaces of its own for walls, floors, ceilings and doors, and tags. Its id is always one of its tags.
- A **tileset** has sizes in metres, a surface for each side, and pieces for walls, frame, leaf, floor, ceiling, corner, outer edge,
  pillar, base, top and lamp. A slot offers only pieces that fit it. "Keep as a style" adds what it comes to to the kit, for themes.

**What a definition extends.** `"extends"` names one definition of its kind, or a list. Named entries (`pieces`, `styles`, `themes`, `materials`,
`surfaces`, `reliefs`, `props`) are joined, later ones over earlier ones and the definition's own over all; anything else is
replaced whole. An entry is edited where it is written, so changing one that is inherited changes it for all who have it.

### Prop sets

"Add" puts a model of the file into the set, or new boxes to draw. A prop is made of one of

- `shapes`: boxes that become part of the level,
- `object`: cubes with relief that break, burn and can be pushed, or
- `mesh`: one GLB, as for a pickup. It doesn't break, so ticking "Breakable" makes it an object.

Tags say which themes it goes with; without any, or with `universal`, it goes with all. It stands on the `floor`, at a `wall`, in a
`corner` or an `alcove`, or hangs from the `ceiling`, and covers the cells of its footprint. The room beside it is of any theme or
tileset in reach. "Furnish" fills it with what goes with it, by weight, spacing and clearance; the game places by its own rules. A prop
whose asset is made elsewhere is not drawn: one that names another module, such as `foundry:crate_model`, or that has no model here.
Renaming a model also renames it in the props made of it.

"Export to the game" saves the file and writes these to the `export` folder:

- `<set>.json`: an entry for each asset, then the prop set,
- `objects/<model>.cubeobject` for each object, and
- `meshes/props/<model>.glb` for each mesh.

The mesh of a model is called `<model>_model`, and its cubes `<model>`. The Engine's `rusty` packs the objects and refuses what would
fall apart, such as cubes that touch only by an edge. Nothing is written then, nor where the export would go over anything but an earlier
export of the same set: other definitions in `<set>.json`, a file that is there already, or a definition or an asset's file that
another file beside it has. A file that the set's earlier export made and that it no longer has, such as the mesh of a prop that is
breakable now, is removed. Keep the source in a folder the game does not load, such as the module's `source/`.

### Models

The list has the file's `voxel_model`s and the props of its areas. The two are drawn on in the same way:

- **In 3D**, with Add (`A`), Carve (`D`) or Paint (`P`), and Cube (`B`), Box (`O`) or Fill (`F`). A box runs along the side
  it starts on; Fill pushes a whole flat patch out or in, or paints all that hangs together. Depth is how many cubes deep.
  Drag with the right button, or beside the model, to turn the view.
- **In a slice** from above, from the front or from the side, with the same tools as reliefs. `[` and `]` go through the
  slices, and "Cut away" hides what lies in front of the one you are on.
- **Pick** (`I`) makes the surface of the cube you click the one you draw with, in 3D and in a slice. After it you are back at Add or, from
  anything else, at Paint. A click with `Alt` picks at any time, and `Escape` leaves Pick. The swatch beside the buttons is what you draw with now.
- **Mirror** draws east to west, north to south, both, or in four turns about the middle.

The marks above the slices are the surfaces in use; under "Surfaces" are the rest of the set. For a `voxel_model`, each mark also has a **Slope** selector (`Whole cube`, auto by neighbours such as `top` / `under` / `sides`, explicit 45° slopes, outer/inner corners, or `Custom list…` for comma-separated first-match rules). The ground has 1 m cells,
and the ruler a tick every 6.25 cm.

The swatches under "Surfaces" show what a surface comes out as: the mean colour of its texture times its `color`. One with a `!` is mud, a bright tint over a texture
that is too dark or too strong a colour of its own. Point at it to see all three colours.

"New" starts a model of the size chosen under it. "Import .vox" reads a MagicaVoxel file and gives each colour the surface
nearest to it. "Halve cubes" turns each cube into eight of half the size, for finer work at 3.125 cm.

**Props** keep the order of their boxes: a later box covers an earlier one, and a box without a surface cuts. Drawing adds
boxes at the end and leaves the others as they are. Choose a box with Select (`V`) or in the list, then move it by a cube
with the arrow keys, `Page Up` and `Page Down`, grow it with `Shift` and the same keys, or remove it with `Delete`. "Tidy"
replaces all of them with few boxes that make the same cubes, which also drops the `repeat`s. "As a model" makes a
`voxel_model` of a prop.

**Motion** gives a model the clips `idle`, `pain` and `death`, made of ready motions: bob, pulse, spin, wobble, burst and
break into pieces. A motion moves the whole model or one part of it. To make a part, write its name beside a mark. Clips are
only in GLBs that are exported with a skin.

**In the game** says what a model is besides its cubes where the Rusty Engine puts it into a game as furniture that is
pushed, breaks and burns:

- *Stands*: on the floor, against a wall to its north, or under a ceiling. The ground of the view and the room to draw in
  go with it, and what hangs on a wall is mirrored only from east to west.
- *Cubes*: "Held" is for those that fix it to what it stands on, such as the plate of a wall lamp. A thing with none stands
  free. A turn and a look are for games that give a surface pictures with a way, such as the grain of planks, or several of
  them; the view shows neither, and mirroring keeps them as they are. Look/variant values `2048` to `4095` are reserved for sloped cubes (which may use `0` to `63`). "Split" beside a mark makes another one of the same surface (for example, to slope only part of it).
- *Parts*: of one piece with their parent, glued to it with a share of the strength that its cubes have, lying loose on it, as books
  on a shelf, or on a hinge. A part needs cubes; name it beside a mark. A new name for a part takes its joint and its motions along.
- *Lights*: which cubes shine, and how. A light goes out when those are gone, and what is left of them becomes what "out" says.
- *Pictures*: a painting, a poster, a label or a screen over one side of some cubes. "Paint its cubes" gives the picture a mark of its own to
  paint them with, so that no other cube shows it. The image is stretched to the box about all of them. "Shows" is what the game calls the picture;
  "here" is an image to see in the view, from the folder of the file, and "its part" the part of it in pixels. "From the reference" takes the part of the reference
  art that lies over just these cubes. Without an image the view shows a grey panel, and "Cut away" leaves pictures out.

While this is open, the view shows the axis of each hinge in green and the place of each light in yellow.

A GLB has the slopes and pictures baked into it and leaves out the rest. Prop boxes leave out all of it. For a game, `rusty asset cube-objects` packs the file.

**Overlays** show what a game puts on or about a model as a prefab of its own, such as a quill on a desk or the leaves of a tree, so that you can see whether it sits right. Choose a prefab
or an effect of the module and press "Add"; "Show overlays" above the view hides them. The lab lists those of the JSON files in the file's folder and in its module's root. Saving keeps them in the
model's `overlays`, which the Engine passes over. They are in no export, so "As exported" and "Cut away" hide them.

```json
"overlays": [
  { "prefab": "desk_quill", "file": "../../prefabs.json", "offset": [-0.052, 0.312, 0.138], "cell_size": 3, "turn": 3 },
  { "fx": "leaves_fx", "file": "../../prefabs.json", "scale": 0.8 }
]
```

- `prefab` or `fx` is the id, and `file` the file that defines it, from the folder of the model's file.
- `offset` is east, up and south from the middle of the model's foot, as an area's `offset` is. It is in cells of `cell_size` metres; without that, in metres.
- `turn` is how many quarters clockwise the area turns the model. An area's offset doesn't turn with the prop, so give this with an offset that you copy from there.
- `scale` is times the prefab's own, and enlarges its effects too. `state` shows one of a prefab's states, and `facing` turns a mesh.

Sprites show with their `billboard`, `blend`, `sampling` and frames, and static meshes with the prefab's `materials`. Particles, lights, decals, wind and sound are left out; the panel says so where a prefab has them.

**Export** makes a GLB or `prop_shapes` boxes. "As exported" shows the GLB itself in place of the cubes, and plays its clips.

A GLB has the surfaces' textures baked into one small picture that stays crisp up close, and lamps glow. It has neither
relief nor worn edges, which the game cuts only into its own voxels, so models are shown without them too.

A model is written layer by layer from the floor up, each layer's rows from north to south:

```json
{
  "type": "voxel_model",
  "id": "acid_drum",
  "surfaces": "foundry_surfaces",
  "surfaces_file": "../../relief.json",
  "cube": 0.03125,
  "size": [16, 16, 25],
  "legend": { "d": "dark_steel", "a": { "surface": "nukage", "part": "acid" } },
  "layers": [{ "times": 2, "rows": ["....dddddddd....", "..."] }],
  "clips": { "idle": { "seconds": 1.6, "motions": [{ "motion": "pulse", "part": "acid", "amount": 1.5 }] } }
}
```

`size` is east, south, up. `surfaces_file` is where the set is, from the model's folder, if the lab would not find it by
itself. Rusty Tales does not know `voxel_model`, so keep these files where it does not look for definitions, such as in a
module's `source/` folder.

The Rusty Engine reads what `rusty asset cube-objects` packs of it, with these besides, each left out where it is as usual:

```json
{
  "stands": "wall",
  "min": [-4, 0, -6],
  "legend": {
    "p": { "surface": "brass", "held": true },
    "w": { "surface": "oak", "part": "door", "turn": 1, "variant": 2 },
    "r": { "surface": "terracotta", "slope": "top south" },
    "c": { "surface": "oak", "slope": ["top north", "top south"] },
    "t": "oak",
    "l": "lamp_glass",
    "d": "dark_glass"
  },
  "parts": {
    "door": { "pivot": [-4, 1, 0], "joint": { "hinge": "up", "from": 0, "to": 110, "drag": 0.05 } },
    "knob": { "parent": "door", "joint": { "glue": 0.3 } },
    "books": { "joint": "loose" }
  },
  "lamps": {
    "light": { "marks": ["l"], "spent": { "l": "d" }, "color": "#ffd9a0", "candela": 20, "reach": 6, "aim": [0, 0, -1], "angle": 60, "at": [0, 3, 2] }
  },
  "pictures": {
    "label": { "side": "south", "marks": ["p"], "shows": "wine", "image": "../art/labels/wine.png" },
    "map": { "side": "top", "marks": ["t"], "turn": 1 }
  }
}
```

`min`, `pivot` and `at` are east, south, up in cubes from the origin, which lies on the floor under the middle, on the wall (where south is 0) or at the
ceiling (where up is 0). A mark's `slope` cuts its cubes at 45° for drawing only (collision, shots, fire, and saves keep whole cubes): two orthogonal sides for a slope (`"top south"`, `"under east"`, `"north west"`), three for an outer corner (`"top south east"`), `"inner"` with three for an inner corner (`"inner top south east"`), one side alone (`"top"`, `"under"`, `"east"`, …) or `"sides"` to resolve automatically by neighbours, or a list taking the first rule that matches empty neighbours. Sloped marks support `variant` `0` to `63`; plain marks must keep off `2048` to `4095` (reserved for slopes), and models with pictures must keep all mark variants at `0` to `2047`. No picture may lie on a sloped cube. A joint is to the part's `parent`, the body where none is given: `"glued"` (as usual), `"loose"`, `{ "glue": 0 to 1 }` or
a hinge, whose axis goes `east`, `south` or `up` through the `pivot`. Its angles are in degrees from how the model is drawn, by the right hand
about the axis, with x to the east, y up and z to the south. A lamp shines every way without an `aim`, and from amid its cubes without an `at`; `angle` is the
whole cone.

A picture lies on the `side` (`north`, `east`, `south`, `west`, `top` or `under`) of the first cubes of its `marks` that are met from there, one
on each line of sight, and is stretched to the box about these. Give the image the shape of that box; the lab says how many cubes it is across and
high. It has as many pixels as you like and is never mirrored: its upper edge is up, and on the top and under it is to the north, or as many
quarter turns from there by the clock as `turn` says, for whoever looks at that side. What covers a cube covers its part of the picture, and a
cube that breaks takes its part along. A picture may go over several parts, such as the two doors of a cupboard, and comes apart with them. A cube
shows one picture on each of its sides. Where the same cubes have one on their top and one on their underside, their two turns add up to an even
number, as they do without any. A picture covers its side whole: where the image is transparent, the colour that its file holds there shows, in
the game as in the lab. In a GLB the surface shows through there instead. `region` (left, top, width and height in pixels) and `flip` show just a part of the image, or its mirror image. The
Engine knows neither and gets whole files. Exporting a prop set cuts each picture of a breakable prop out as an image asset, `objects/<asset>_<shows>.png`, and names it in the object's asset; a picture without an image is refused. For models that you pack by hand, `studio voxel cut-pictures` makes each such part a file of its own. `shows` is the name by which the game gives the image, the place's own (`label`) where it is left out; a game may show
another there. `image`, `region` and `flip` are for the lab, the proof sheets and GLBs. The Engine doesn't read them.

## CLI

`studio voxel` and `studio voxel-kit` are the same command. All of its subcommands take `--json`. The exports and imports of
models run in Node, so they need `apps/node-worker` built (`pnpm build`).

```bash
studio voxel validate modules/art/source/props/props.json
studio voxel new modules/art/source/props/crate.json --surfaces modules/art/relief.json --size 14,14,14
studio voxel slope modules/art/source/props/crate.json --mark '#' --set 'top north, top south'
studio voxel export-glb props.json --model acid_drum --rigged --out meshes/props/drum.glb --file meshes/props/drum.glb
studio voxel export-props props.json --model supply_crate --out boxes.json
studio voxel export-prop-set modules/art/source/props/props.json --output modules/art
studio voxel import-props modules/campaign/generators.json --model crate --out crate.json
studio voxel import-vox can.vox --surfaces modules/art/relief.json --out can.json
studio voxel render props.json --model acid_drum --out drum-proof.png
studio voxel import-views --front 'bench.png#1/3' --side 'bench.png#2/3' --back 'bench.png#3/3' --flip side --surfaces modules/art/relief.json --out bench.json
studio voxel import-views --front tree.png --lathe --size 0,0,48 --cube 0.03125 --pictures --surfaces modules/art/relief.json --out tree.json
studio voxel render bench.json --model bench --refs --out bench-proof.png
```

An image on the command line is a path, `PATH#2/4` for the second of four frames that stand beside each other, or `PATH@X,Y,W,H` for a part of it in pixels.

- `import-views` makes a model of pictures of a thing. It keeps the cubes that lie within the outlines of all of `--front`, `--side`, `--back` and `--top`, or with `--lathe`
  turns the front about its middle. A side is seen from the east; `--flip side` mirrors one that is drawn from the west. If a chair comes out with its back to the front, that is why.
  `--size` is east, south, up in cubes, with 0 for what the pictures' shapes give (32 along the longest by default). With no side and no top, it is half as deep as it is wide.
  Each cube is of the surface nearest to its colour, out of `--only` these, and of `--most` so many in all (8). `--ignore '#000000'` clears a colour from the outside in, such as the shadow
  under a sprite. It takes black things at the edge with it, such as an ink bottle, so use it only where there is such a shadow. Specks are left out and loose parts tied to the rest, so that it packs as one body; `--loose` leaves them. `--pictures` lays the art itself over the cubes, as images in `pictures/` beside
  the model. The model keeps the images as its reference art.
- `slope` inspects resolved 45° slopes, outer corners, and inner corners per mark (no Node worker needed), or updates a mark's `slope` rule with `--mark M --set SPEC` (comma-separated for a first-match list) or `--mark M --clear`. `new --slope SPEC` sets a slope rule on the starter `#` mark.
- `cut-pictures` writes every picture that shows a part of an image as an image of its own, and has the model name that.
- `export-glb` writes a static mesh, or with `--rigged` one with a skin and the model's clips. `--scale` is metres across a
  cube in place of the model's own, and `--texels` pixels across a cube (4, or as many as its pictures need, up to 16). It prints the asset entry for the module:
  `media: "mesh"`, or `media: "model"` with a `figure`. Set the entry's `file` with `--file`.
- `export-props` takes a model apart into few boxes. The area's cells are 1 m with 16 cubes across unless `--cell` and
  `--resolution` say otherwise. Boxes that don't fit its cubes are noted.
  The file also says the `resolution` and `cell_size` its boxes need, so that it opens again as the same cubes; paste only the
  prop itself into an area.
- `export-prop-set` does what "Export to the game" does. `--set` names the set where the file has several, and `--force` writes over
  other definitions in `<set>.json` and files that are there already, but not over what another file beside it defines. Packing objects needs a `rusty` that knows `asset cube-objects`: the one of `--rusty` or `STUDIO_RUSTY`, the one on
  the `PATH`, or the newest installed Engine pair. Use the one your product pins if the format has changed since. `--json` says which one was used.
- `import-props`, `import-vox`, `import-views` and `new` refuse to write over a file.
- Give `--surfaces FILE` where the surface set is not found by itself.

For kits and reliefs:

```bash
studio voxel-kit validate modules/art/relief.json
studio voxel-kit import-relief plate.png --width 32 --height 32 --border 4 --wear 0.25
studio voxel-kit render modules/art/relief.json --relief plate --out plate-proof.png
studio voxel-kit import-piece 'wall.png@48,8,70,68' --into modules/art/relief.json --id banner --size 26,0 --depth 1 --texture --foot 4
studio voxel-kit sample-palette sprite.png --colors 6 --neutral modules/art/surfaces/pale.png
```

- `validate` exits with 1 if the game would refuse the file, which includes a kit whose surface set is neither in the file nor
  beside it, a theme with a style that isn't there, and a tileset whose pieces don't fit their places. Warnings are for what loads but draws oddly, such as a surface that wears to one without its relief or
  a bright tint over a texture that is dark or strongly coloured, and for a set
  of another module (`other-module:set`) that isn't found beside this one.
- `import-relief` prints the entry for a set's `reliefs`. With `--json` it is under `reliefs`. It takes `--threshold` (0.5), `--invert` and `--name` (the
  file's name).
- `import-piece` makes a piece of a picture of what is on a wall, and adds it to a kit (`--into`) or writes a new file with a kit of its own (`--out`, with `--surfaces`).
  `--depth` is how many cubes it stands out, below 0 how far it is cut in, and 0 only colours the wall. With `--depth-mask`, a picture of the same size, white is that deep and black level
  with the wall. `--ignore`, `--only` and `--most` are as for `import-views`. The picture is kept as the piece's reference art.
- `import-piece --texture` also adds the picture as a texture and a surface that shows it on the piece's foremost cubes. The game lays textures from the
  corner of the area, not from the piece, so this lies right only on a piece placed by hand in the middle of a cell of an area whose floor is at 0, with its foot `--foot` cubes up. It can be no wider than
  a cell. Colours that the picture shows outside of the piece's cubes are left out.
- `sample-palette` prints the main colours of a picture as surfaces of a set. With `--texture ID --surfaces FILE` each `color` makes up for what that texture takes away. `--neutral` writes
  a pale grey texture that takes any tint, and prints its asset too.
- `render` draws a proof sheet: `--model` a model or a prop from all sides, as exported and in its clips, `--relief` a wall, a pillar and a blast hole with and without the relief, `--piece` a piece
  from four sides, `--style` a dressed wall, and with none of them everything in small. `--ref IMAGE` (or `--ref-front`), `--ref-side`, `--ref-back` and `--ref-top` put reference art beside the same
  view of a model or a piece, and `--refs` the art that the file has kept of it. A model is drawn with its `overlays`, unless you give `--no-overlays`. It needs Chromium
  (`STUDIO_CHROMIUM`, or on the `PATH`) and the bundle that `pnpm --filter @asset-studio/embed build` makes.

## Without a server

```bash
studio export-embed ./vendor/asset-studio --only voxel-kit
```

```html
<link rel="stylesheet" href="vendor/asset-studio/voxel-kit-lab.css" />
<script type="module" src="vendor/asset-studio/voxel-kit-lab.bundle.mjs"></script>
<as-voxel-kit-lab src="kit/relief.json" route="relief/plate"></as-voxel-kit-lab>
```

`companions` takes the URLs of other files with the surface set or the textures, parted by spaces. The element saves by downloading, and
sends `as-voxel-kit-change` with `{ files, dirty }` on every change. The checks and prop set exports need the CLI or Studio; models can be drawn and exported without either.
To save elsewhere, use `mountVoxelKitLab(container, { files, texture, image, images, save, validate, exportProps })` from the same bundle.
`images` lists the images that the fields suggest. `prefabs` and `prefabFiles` read and list the files with the prefabs of overlays; for the element, give those files as companions. If pieces have reference art, give the `.voxelrefs` file as a companion, or in `files`. Without it, the lab starts a new one, which
`save` then gets as another file.
