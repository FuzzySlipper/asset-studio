# Voxel Kit & Relief Lab

An editor for the two kinds of definition that Rusty Tales dresses its voxel walls with:

- **`surface_set`**: the surfaces cubes are made of. Its `reliefs` are 1-bit pictures of half cubes, 3 cm each, that the
  Engine cuts into a surface near the camera. A picture is laid nine-slice over each flat patch: `border` half cubes
  (0 to 8) keep to the patch's edges and the middle repeats. `wear` (0 to 1) chips the outer edges.
- **`voxel_kit`**: pieces built of rows and a legend of depth layers, and styles that dress a wall with them.

The lab's relief code is a port of the Engine's, held to its results by `packages/editor-voxel-kit/test/fixtures/engine-relief.json`.
Its lighting is not the game's: it is a raking light chosen to make cuts easy to see.

## In Studio

Add a plugin with the `voxel-kit` preset to the project's `asset-studio.json`, with the files it may open:

```json
{
  "id": "relief-lab",
  "label": "Relief Lab",
  "slots": ["tab"],
  "preset": "voxel-kit",
  "config": { "files": ["modules/art/relief.json"] }
}
```

A file is a path from the project's root, or `{ "id": "foundry", "label": "Foundry", "path": "modules/art/relief.json" }`.
If a kit's surface set or its textures are defined in another JSON file of the same folder, that file is opened with it.
Nothing else can be read or written through the tab.

Saving (`Ctrl+S`) takes what you are typing with it, and changes only the text of what was edited; everything else in the file
keeps its bytes. It is refused

- if the file changed on disk since it was opened (the tab offers to overwrite it or to open it again),
- on a mount with `"readonly": true`, and
- in the main checkout of a project with `worktrees` enabled, until it is unlocked.

Unsaved changes last while you go to other tabs, but not through a reload of the page.

### Relief

Draw with Brush (`B`), Line (`L`), Box (`O`) or Filled box (`F`); `Escape` gives up a stroke, `Ctrl+Z` and
`Ctrl+Shift+Z` undo and redo. The left button cuts or erases, whichever is chosen, and the right one does the other. The orange
line on the grid is where the border ends. "Rows as text" is the picture as the file has it.

"Import PNG…" makes a picture of an image: what is brighter than the threshold stands, the rest is cut, and clear
pixels count as dark.

The previews are a wall of 2 by 3 m, a pillar 0.5 m wide, and a wall with an irregular hole. "As in game" draws relief only as near
as the game does, 14.6 m at 1080p and a 60° view, so at 16 m the walls are whole cubes. "On" and "Off" ignore the distance.

### Pieces and Styles

"Pieces" edits a piece's rows with the marks of its legend, and the legend's layers: from which depth to which, and of what
surface or material. Depths are in cubes; below 0 is into the wall, and a layer without a surface cuts. "Styles" shows a
wall dressed in a style. It does not edit styles, and its layout is a preview: the game places panels and inserts by its own seeds.

Problems and warnings are the ones `studio voxel-kit validate` finds.

## CLI

All three take `--json`.

```bash
studio voxel-kit validate modules/art/relief.json
studio voxel-kit import-relief plate.png --width 32 --height 32 --border 4 --wear 0.25
studio voxel-kit render modules/art/relief.json --relief plate --out plate-proof.png
```

- `validate` exits with 1 if the game would refuse the file, which includes a kit whose surface set is neither in the file nor
  beside it. Warnings are for what loads but draws oddly, such as a surface that wears to one without its relief, and for a set
  of another module (`other-module:set`), which can't be checked from here.
- `import-relief` prints the entry for a set's `reliefs`. With `--json` it is under `reliefs`. It takes `--threshold` (0.5), `--invert` and `--name` (the
  file's name).
- `render` draws a proof sheet: `--relief` a wall, a pillar and a blast hole with and without the relief, `--piece` a piece
  from four sides, `--style` a dressed wall, and with none of them everything in small. It needs Chromium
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
sends `as-voxel-kit-change` with `{ files, dirty }` on every change. The checks need the CLI or Studio.
To save elsewhere, use `mountVoxelKitLab(container, { files, texture, save, validate })` from the same bundle.
