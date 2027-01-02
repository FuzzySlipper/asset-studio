package main

import (
	"bytes"
	"flag"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

const voxelKitUsage = `Usage: studio voxel <command> (also as studio voxel-kit)

  validate <file.json|model.glb|atlas.png> [--surfaces FILE] [--grid CxR] [--gutter N] [--strict] [--json]
      Check voxel_model, voxel_kit, voxel_tileset, prop_set, surface_set, and area definitions (including relief
      cut-ratio/border-ring/thin-piece lints and area VoxelField slot budgets vs .NET Array.MaxLength).
      Also lints standalone .glb alpha-masked foliage materials (matte roughness/metalness) and .png alpha-cutout atlases
      (cell boundary gutters, isolated 1px alpha islands, and RGB edge dilation). --strict treats warnings as errors.
  render <file.json|model.glb> --out sheet.png [--model ID | --relief ID | --piece ID | --style ID] [--json]
         [--ref IMAGE] [--ref-side IMAGE] [--ref-back IMAGE] [--ref-top IMAGE] [--refs] [--surfaces FILE]
         [--surface ID] [--floor ID] [--kit ID] [--set ID] [--light AZIMUTH,ELEVATION] [--point-light]
         [--no-worn] [--no-overlays] [--seed N] [--alpha-proof] [--sky #RRGGBB] [--calibrate] [--atlas IMAGE]
         [--voxel-cm N] [--cell-size M] [--display-height 1080] [--tile-world-m M] [--cluster N]
      Draw a proof sheet in raking light. --model takes a voxel_model or a prop, and shows it from all sides, as it is
      exported, and in its clips. Passing a .glb directly (or --alpha-proof) renders sky-backdrop views plus zoomed
      checkerboard, pure-black, and silhouette alpha proof panels to catch edge halos and floating voxels.
      --calibrate builds a side-by-side pixel-art calibration sheet pairing cropped reference art, the rendered view,
      a zoomed 1:1 atlas/surface crop, a world-space texel-density ruler (cm/texel vs cm/voxel), and histogram/clipping
      warnings.
  synth-relief [--pattern voronoi-stone|ashlar|planks|strata|chisel|plate|bark] [--size 32x32] [--border N]
               [--wear F] [--seam-width F] [--seed N] [--name ID] [--out relief.json] [--preview sheet.png] [--json]
      Procedurally synthesize a validated, seamlessly world-tiling half-cube SurfaceRelief with deterministic seeding
      and guaranteed continuous seams for stone/ashlar modes, plus optional instant reliefSheet preview.
  scale-kit <file.json> --to-resolution N [--kit ID] [--new-id ID] [--out kit.json] [--preserve-connectivity] [--json]
      Resample a voxel_kit (pieces, repeat bands, size, light/shines coordinates, bands[].at, panel_width) to another
      resolution (e.g. 48 -> 24, 64 -> 80) while preserving 6-connectivity of thin structural elements.
  synth-tile --out tile.png [--ref IMAGE | --palette #HEX,... | --palette-json FILE] [--colors 8] [--size 64]
             [--cluster 2] [--pattern forest|stone|water|moss|bark] [--dither 0.65] [--bayer 4|8] [--seed N] [--json]
      Synthesize a palette-locked seamless 1:1 top-down Bayer-dithered VGA surface tile with configurable multi-pixel
      cluster size (2x2 / 3x3) so pixel-art detail survives engine mipmapping.
  calibrate --render LIVE.png --out sheet.png [--ref SPRITE.png] [--atlas SURFACE.png] [--voxel-cm 6.25]
            [--tile-world-m 1.0] [--atlas-px 64] [--cluster 2] [--clip-threshold 5.0] [--title TEXT] [--json]
      Compose a side-by-side pixel-art calibration contact sheet with texel-density ruler and histogram/clipping lints.

  new <file.json> --id ID [--size E,S,U] [--cube METRES] [--set ID] [--surfaces FILE] [--slope SPEC]
      Start a file of voxel models.
  slope <file.json> [--model ID] [--mark M (--set SPEC | --clear)] [--surfaces FILE] [--json]
      Inspect resolved 45° slopes, outer corners, and inner corners per mark, or set/clear a mark's "slope" rule.
      SPEC is a single rule (e.g. "top south", "inner top south east", "top", "sides") or comma-separated list.
  export-glb <file.json> --out prop.glb [--model ID] [--rigged] [--scale METRES] [--texels N] [--file PATH]
             [--prune-floating] [--outward-normals F] [--foliage-atlas PNG] [--foliage-style cascading|domed]
             [--ground-skirt] [--seed N] [--json]
      Write a model or a prop as a binary glTF: a static mesh, hybrid multi-primitive wood+foliage+skirt GLB, or with
      --rigged one with a skin and its clips. Prints the asset entry for a Rusty Tales module.
  build-tree <model.json> --out tree.glb [--foliage-atlas PNG] [--foliage-grid 2x2] [--style cascading|domed]
             [--card-size W,H] [--cards-per-clump N] [--ao-gradient LO,HI] [--outward-normals 0.55]
             [--no-prune-floating] [--ground-skirt] [--wildflowers #HEX,...] [--seed N] [--json]
      Export a hybrid micro-voxel wood + cascading/domed pixel-art foliage-card + optional organic ground-skirt GLB
      with blended outward wood normals, root-heel/under-canopy AO, floating-voxel pruning, and strictly matte foliage.
  export-props <file.json> --out prop_shapes.json [--model ID] [--name ID] [--cell METRES] [--resolution N] [--json]
      Take a model apart into few boxes, as the prop_shapes of an area have them.
  export-prop-set <file.json> --output FOLDER [--set ID] [--surfaces FILE] [--rusty FILE] [--picture-bg #RRGGBB] [--force] [--json]
      Write a prop_set into a folder of a Rusty Tales module: <set>.json with the entries of its assets, the models of
      its breakable props as objects/*.cubeobject, packed by the Engine's rusty, and those of the others as GLB.
      Transparent RGBA PNGs in voxel_model.pictures are composited opaque over --picture-bg or the underlying voxel surface.
  import-props <file.json> --model NAME --out model.json [--id ID] [--resolution N] [--json]
      Make a voxel_model of a prop.
  import-vox <file.vox> --surfaces FILE --out model.json [--set ID] [--id ID] [--cube METRES] [--index N] [--json]
      Make a voxel_model of a MagicaVoxel file, each colour the surface nearest to it.
  import-views --front IMAGE [--side IMAGE] [--back IMAGE] [--top IMAGE] [--lathe] --surfaces FILE --out model.json
         [--set ID] [--id ID] [--size E,S,U] [--cube METRES] [--flip side,back] [--only A,B] [--most N] [--ignore #RRGGBB]
         [--solid SHARE] [--loose] [--pictures] [--json]
      Make a voxel_model of pictures: the cubes within all their outlines, or with --lathe the front turned about its
      middle. Each cube is of the nearest surface, of --most of them at the most (8). A 0 in --size is worked out.
      --ignore clears a colour from the outside in, such as a shadow. --pictures lays the art itself over the cubes.
  import-piece <IMAGE> (--into kit.json [--kit ID] | --surfaces FILE --out kit.json) [--id ID] [--size W,H] [--depth N]
         [--depth-mask IMAGE] [--texture] [--foot N] [--resolution N] [--set ID] [--only A,B] [--most N]
         [--ignore #RRGGBB] [--solid SHARE] [--force] [--json]
      Make a piece of a voxel_kit of a picture of what is on a wall. --depth is how many cubes it stands out, below 0 how
      far it is cut in, and 0 only colours the wall; white of --depth-mask is that deep, and black level with the wall.
      --texture shows the art itself on its foremost cubes, where it is placed by hand --foot cubes above the floor.
  cut-pictures <file.json> [--model ID] [--folder NAME] [--picture-bg #RRGGBB] [--json]
      Write each picture of a model that shows part of an image (or has transparency) as an opaque image of its own, as a game needs them.
  sample-palette <IMAGE> [--colors N] [--texture ID --surfaces FILE | --neutral grey.png] [--ignore #RRGGBB] [--json]
      Print the colours of a picture as surfaces of a set. Over a texture each tint makes up for the texture's own colour;
      --neutral writes a pale grey one for that.
  import-relief <mask.png> --width W --height H [--border B] [--wear W] [--threshold T] [--invert]
                [--name ID] [--json]
      Make a 1-bit relief picture of a PNG: bright stands, dark is cut. Prints the entry for a set's "reliefs".

See docs/voxel-kit.md.`

func runVoxelKit(args []string) error {
	if len(args) == 0 {
		fmt.Println(voxelKitUsage)
		os.Exit(2)
	}
	switch args[0] {
	case "validate":
		return runVoxelKitValidate(args[1:])
	case "import-relief":
		return runVoxelKitImportRelief(args[1:])
	case "synth-relief":
		return runVoxelSynthRelief(args[1:])
	case "scale-kit":
		return runVoxelScaleKit(args[1:])
	case "render":
		return runVoxelKitRender(args[1:])
	case "new":
		return runVoxelNew(args[1:])
	case "slope":
		return runVoxelSlope(args[1:])
	case "export-glb":
		return runVoxelExportGlb(args[1:])
	case "build-tree":
		return runVoxelBuildTree(args[1:])
	case "export-props":
		return runVoxelExportProps(args[1:])
	case "export-prop-set":
		return runVoxelExportPropSet(args[1:])
	case "import-props":
		return runVoxelImportProps(args[1:])
	case "import-vox":
		return runVoxelImportVox(args[1:])
	case "import-views":
		return runVoxelImportViews(args[1:])
	case "import-piece":
		return runVoxelImportPiece(args[1:])
	case "cut-pictures":
		return runVoxelCutPictures(args[1:])
	case "sample-palette":
		return runVoxelSamplePalette(args[1:])
	case "synth-tile":
		return runSynthTile(args[1:])
	case "calibrate":
		return runCalibrateSheet(args[1:])
	case "help", "-h", "--help":
		fmt.Println(voxelKitUsage)
		return nil
	default:
		return fmt.Errorf("unknown subcommand %q\n\n%s", args[0], voxelKitUsage)
	}
}

func parseAtlasGrid(spec string) (int, int, error) {
	spec = strings.TrimSpace(strings.ToLower(spec))
	if spec == "" {
		return 1, 1, nil
	}
	parts := strings.Split(spec, "x")
	if len(parts) != 2 {
		return 0, 0, fmt.Errorf("expected CxR grid such as 2x2, got %q", spec)
	}
	c, err1 := strconv.Atoi(strings.TrimSpace(parts[0]))
	r, err2 := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err1 != nil || err2 != nil || c < 1 || r < 1 {
		return 0, 0, fmt.Errorf("expected positive CxR grid such as 2x2, got %q", spec)
	}
	return c, r, nil
}

func runVoxelKitValidate(args []string) error {
	flags, pos := splitFlagsAndPositionals(args, takesValues("surfaces", "grid", "gutter"))
	fs := flag.NewFlagSet("voxel validate", flag.ExitOnError)
	surfaces := fs.String("surfaces", "", "File with the surface set, where it is not found by itself")
	grid := fs.String("grid", "", "Atlas cell grid CxR when validating a .png atlas (e.g. 2x2; default 1x1)")
	gutter := fs.Int("gutter", 2, "Minimum transparent cell gutter in pixels when validating a .png atlas")
	strict := fs.Bool("strict", false, "Treat non-fatal lint warnings as errors (exit non-zero)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("validate: expected one file")
	}
	target := pos[0]
	switch strings.ToLower(filepath.Ext(target)) {
	case ".glb":
		rep, err := glb.InspectFile(target)
		if err != nil {
			if *asJSON {
				_ = writeJSON(map[string]any{"ok": false, "error": err.Error()})
				os.Exit(1)
			}
			return err
		}
		matWarns, _ := glb.LintFoliageFile(target)
		warnings := make([]voxelkit.Problem, 0, len(matWarns))
		for _, mw := range matWarns {
			warnings = append(warnings, voxelkit.Problem{
				File:    target,
				Path:    fmt.Sprintf("$.materials[%d]", mw.Index),
				Message: mw.Message,
			})
		}
		failed := *strict && len(warnings) > 0
		if *asJSON {
			if err := writeJSON(map[string]any{
				"ok":       !failed,
				"file":     target,
				"glb":      rep,
				"problems": []voxelkit.Problem{},
				"warnings": warnings,
			}); err != nil {
				return err
			}
			if failed {
				os.Exit(1)
			}
			return nil
		}
		for _, w := range warnings {
			fmt.Printf("warning %s %s\n    %s\n", filepath.Base(w.File), w.Path, w.Message)
		}
		fmt.Printf("GLB %s: %d meshes, %d tris, %d materials: 0 problems, %d warnings\n",
			filepath.Base(target), rep.MeshCount, rep.TriangleCount, rep.MaterialCount, len(warnings))
		if failed {
			os.Exit(1)
		}
		return nil

	case ".png":
		cols, rows, err := parseAtlasGrid(*grid)
		if err != nil {
			return fmt.Errorf("validate: --grid: %w", err)
		}
		rep, err := imgops.LintAtlasFile(target, imgops.AtlasLintOptions{Cols: cols, Rows: rows, MinGutter: *gutter})
		if err != nil {
			if *asJSON {
				_ = writeJSON(map[string]any{"ok": false, "error": err.Error()})
				os.Exit(1)
			}
			return err
		}
		warnings := make([]voxelkit.Problem, 0, len(rep.Warnings))
		for _, msg := range rep.Warnings {
			warnings = append(warnings, voxelkit.Problem{File: target, Path: "$", Message: msg})
		}
		failed := *strict && len(warnings) > 0
		if *asJSON {
			if err := writeJSON(map[string]any{
				"ok":       !failed,
				"pass":     rep.Pass,
				"atlas":    rep,
				"problems": []voxelkit.Problem{},
				"warnings": warnings,
			}); err != nil {
				return err
			}
			if failed {
				os.Exit(1)
			}
			return nil
		}
		for _, w := range warnings {
			fmt.Printf("warning %s\n    %s\n", filepath.Base(w.File), w.Message)
		}
		fmt.Printf("atlas %s (%dx%d, grid %dx%d, gutter %dpx): %d warnings\n",
			filepath.Base(target), rep.Width, rep.Height, rep.Cols, rep.Rows, rep.MinGutter, len(warnings))
		if failed {
			os.Exit(1)
		}
		return nil
	}
	doc, err := voxelkit.LoadWith(target, voxelkit.Options{Surfaces: *surfaces})
	if err != nil {
		if *asJSON {
			_ = writeJSON(map[string]any{"ok": false, "error": err.Error()})
			os.Exit(1)
		}
		return err
	}
	report := doc.Validate()
	counts := doc.Count()
	budgets := doc.AreaBudgets()
	failed := len(report.Problems) > 0 || (*strict && len(report.Warnings) > 0)
	if *asJSON {
		files := make([]string, 0, len(doc.Files))
		for _, file := range doc.Files {
			if !file.New {
				files = append(files, file.Path)
			}
		}
		payload := map[string]any{
			"ok":       !failed,
			"files":    files,
			"counts":   counts,
			"problems": report.Problems,
			"warnings": report.Warnings,
		}
		if len(budgets) > 0 {
			payload["areaBudgets"] = budgets
		}
		if err := writeJSON(payload); err != nil {
			return err
		}
		if failed {
			os.Exit(1)
		}
		return nil
	}
	show := func(label string, found []voxelkit.Problem) {
		for _, one := range found {
			fmt.Printf("%s %s %s\n    %s\n", label, filepath.Base(one.File), one.Path, one.Message)
		}
	}
	show("problem", report.Problems)
	show("warning", report.Warnings)
	for _, b := range budgets {
		fmt.Printf("area %s (%dx%d, res %d, detail %d, ceiling %d): %d slots (%.1f%% of 2.147B cap, ~%.1f MB RAM) [%s]\n",
			b.ID, b.Cols, b.Rows, b.Resolution, b.Detail, b.Ceiling, b.Slots, b.PercentOfMax, b.EstimatedRAMMB, b.Status)
	}
	fmt.Printf("%d models, %d props, %d kits (%d pieces, %d styles, %d themes), %d tilesets, %d prop sets (%d props), %d surface sets (%d surfaces, %d reliefs): %d problems, %d warnings\n",
		counts.Models, counts.Shapes, counts.Kits, counts.Pieces, counts.Styles, counts.Themes, counts.Tilesets, counts.PropSets, counts.Props, counts.Sets, counts.Surfaces, counts.Reliefs, len(report.Problems), len(report.Warnings))
	if failed {
		os.Exit(1)
	}
	return nil
}

func runVoxelKitImportRelief(args []string) error {
	takes := takesValues("width", "height", "border", "wear", "threshold", "name")
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("voxel import-relief", flag.ExitOnError)
	width := fs.Int("width", 0, "Width of the picture in half cubes (required)")
	height := fs.Int("height", 0, "Height of the picture in half cubes (required)")
	border := fs.Int("border", 0, "Half cubes at each side kept to a patch's edges, 0 to 8")
	wear := fs.Float64("wear", 0, "Share of a patch's outer edges that is chipped, 0 to 1")
	threshold := fs.Float64("threshold", 0.5, "Brightness from 0 to 1 from which a half cube stands")
	invert := fs.Bool("invert", false, "Cut what is bright and leave what is dark")
	name := fs.String("name", "", "Name of the relief (default: the file's)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("import-relief: expected one PNG")
	}
	if *width < 1 || *height < 1 {
		return fmt.Errorf("import-relief: --width and --height are required, in half cubes (3 cm each at 16 cubes to a metre)")
	}
	if *border < 0 || *border > voxelkit.MaxBorder {
		return fmt.Errorf("import-relief: --border runs from 0 to %d, not %d", voxelkit.MaxBorder, *border)
	}
	if !(*wear >= 0 && *wear <= 1) {
		return fmt.Errorf("import-relief: --wear runs from 0 to 1, not %g", *wear)
	}
	picture, err := voxelkit.ImportPNG(pos[0], voxelkit.ImportOptions{Width: *width, Height: *height, Threshold: *threshold, Invert: *invert})
	if err != nil {
		return err
	}
	id := strings.TrimSpace(*name)
	if id == "" {
		id = voxelkit.ReliefID(strings.TrimSuffix(filepath.Base(pos[0]), filepath.Ext(pos[0])))
	}
	relief := voxelkit.Relief{Picture: picture, Border: *border, Wear: *wear}
	warnings := relief.Warnings()
	if *asJSON {
		return writeJSON(map[string]any{
			"ok":       true,
			"name":     id,
			"reliefs":  map[string]voxelkit.Relief{id: relief},
			"warnings": warnings,
		})
	}
	fmt.Println(relief.Snippet(id))
	for _, warning := range warnings {
		fmt.Fprintln(os.Stderr, "warning:", warning)
	}
	return nil
}

func runVoxelKitRender(args []string) error {
	takes := takesValues("model", "shape", "relief", "piece", "style", "surface", "floor", "surfaces", "kit", "set", "light", "seed", "title", "out", "timeout", "sky", "atlas", "voxel-cm", "cell-size", "display-height", "tile-world-m", "atlas-px", "cluster", "clip-threshold", "ref", "ref-front", "ref-side", "ref-back", "ref-top")
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("voxel render", flag.ExitOnError)
	model := fs.String("model", "", "voxel_model or prop to show from all sides")
	fs.StringVar(model, "shape", "", "The same as --model")
	surfaces := fs.String("surfaces", "", "File with the surface set, where it is not found by itself")
	relief := fs.String("relief", "", "Relief to show on a wide wall, a pillar and a blast hole, with and without it")
	piece := fs.String("piece", "", "Piece to show from four sides")
	style := fs.String("style", "", "Style to dress a wall with, or with --piece the one that names its materials")
	surface := fs.String("surface", "", "Surface the walls are made of (default: kit materials.main / tileset wall / first surface)")
	floor := fs.String("floor", "", "Floor surface for --style (default: companion tileset/theme floor or neutral matte ground)")
	kit := fs.String("kit", "", "voxel_kit to use where the file has several")
	set := fs.String("set", "", "surface_set to use where the file has several")
	light := fs.String("light", "", "Where the light comes from in degrees: AZIMUTH,ELEVATION (0,0 is straight ahead, 90 along the wall)")
	pointLight := fs.Bool("point-light", false, "Include night grazing point-light preview row (honouring piece lights or a grazing wall lantern)")
	noWorn := fs.Bool("no-worn", false, "Leave edges as they are where a surface wears to another")
	bare := fs.Bool("no-overlays", false, "Leave out the prefabs that models have as overlays")
	alphaProof := fs.Bool("alpha-proof", false, "Include sky backdrop + zoomed checkerboard & pure-black alpha/silhouette proof panels")
	sky := fs.String("sky", "#78a8dc", "Sky backdrop color (#RRGGBB) for alpha/silhouette proofing")
	calibrate := fs.Bool("calibrate", false, "Compose a 4-panel pixel-art calibration sheet (ref, rendered view, 1:1 atlas crop, texel-density ruler + histogram)")
	atlasPath := fs.String("atlas", "", "Optional atlas/surface texture PNG for --calibrate zoomed 1:1 crop")
	voxelCm := fs.Float64("voxel-cm", 6.25, "World-space cm per cube (inferred from --kit/tileset when omitted, default 6.25)")
	cellSize := fs.Float64("cell-size", 0, "Optional world-space cell size in metres when inferring cube scale from --kit")
	displayHeight := fs.Int("display-height", 1080, "Target display height in pixels for SmallestCube=2px relief LOD cutoff (e.g. 1080, 1440, 1600, 2160)")
	tileWorldM := fs.Float64("tile-world-m", 1.0, "World-space metres per surface tile for --calibrate ruler (default 1.0)")
	atlasPx := fs.Int("atlas-px", 0, "Texels across 1 surface tile for --calibrate ruler (defaults to atlas width or 64)")
	cluster := fs.Int("cluster", 0, "Multi-pixel cluster size for --calibrate ruler")
	clipThreshold := fs.Float64("clip-threshold", 5.0, "Highlight clipping warning threshold % for --calibrate")
	seed := fs.Int("seed", 0, "Which of a style's panels and inserts go where")
	title := fs.String("title", "", "Title of the sheet")
	out := fs.String("out", "", "PNG to write (required)")
	refs := map[string]*string{}
	for _, view := range voxelViews {
		refs[view] = fs.String("ref-"+view, "", "Reference art to show beside the "+view+": PATH, PATH#N/COUNT or PATH@X,Y,W,H")
	}
	fs.StringVar(refs["front"], "ref", "", "The same as --ref-front")
	kept := fs.Bool("refs", false, "Show the references that the file has kept of the model or the piece")
	timeout := fs.Int("timeout", 120, "Seconds the browser may take")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	explicit := flagSetExplicit(fs)
	if len(pos) != 1 {
		return fmt.Errorf("render: expected one file")
	}
	if *out == "" {
		return fmt.Errorf("render: --out FILE.png is required")
	}
	if *displayHeight < 240 || *displayHeight > 8640 {
		return fmt.Errorf("render: --display-height must be between 240 and 8640, got %d", *displayHeight)
	}
	if explicit["voxel-cm"] && *voxelCm <= 0 {
		return fmt.Errorf("render: --voxel-cm must be above 0, got %g", *voxelCm)
	}
	if explicit["cell-size"] && *cellSize <= 0 {
		return fmt.Errorf("render: --cell-size must be above 0, got %g", *cellSize)
	}
	if *relief != "" && (*piece != "" || *style != "") {
		return fmt.Errorf("render: --relief stands alone; it takes neither --piece nor --style")
	}
	if *model != "" && (*relief != "" || *piece != "" || *style != "") {
		return fmt.Errorf("render: --model stands alone; it takes neither --relief, --piece nor --style")
	}
	job := voxelKitProofJob{
		Kit: *kit, Set: *set, Model: *model, Relief: *relief, Piece: *piece, Style: *style, Surface: *surface, Floor: *floor,
		DisplayHeight: *displayHeight, PointLight: *pointLight,
		Seed: *seed, Title: *title, Worn: !*noWorn, Bare: *bare, AlphaProof: *alphaProof, Sky: *sky,
	}
	if explicit["voxel-cm"] {
		job.VoxelCm = *voxelCm
	}
	if explicit["cell-size"] {
		job.CellSize = *cellSize
	}
	if *light != "" {
		angles := strings.Split(*light, ",")
		if len(angles) != 2 {
			return fmt.Errorf("render: --light is AZIMUTH,ELEVATION, such as -66,38")
		}
		for i, into := range []**float64{&job.azimuth, &job.elevation} {
			degrees, err := strconv.ParseFloat(strings.TrimSpace(angles[i]), 64)
			if err != nil {
				return fmt.Errorf("render: --light %q: %w", *light, err)
			}
			*into = &degrees
		}
	}

	var doc *voxelkit.Document
	var report voxelkit.Report
	if strings.EqualFold(filepath.Ext(pos[0]), ".glb") {
		glbAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		if _, err := os.Stat(glbAbs); err != nil {
			return err
		}
		job.glbPath = glbAbs
		job.GLBName = filepath.Base(glbAbs)
		job.AlphaProof = true
		job.references = map[string][]byte{}
		for view, p := range refs {
			if *p == "" {
				continue
			}
			img, err := readVoxelImage("render", *p)
			if err != nil {
				return err
			}
			if job.references[view], err = img.png(false); err != nil {
				return err
			}
		}
		if matWarns, err := glb.LintFoliageFile(glbAbs); err == nil {
			for _, mw := range matWarns {
				fmt.Fprintf(os.Stderr, "warning %s: %s\n", filepath.Base(glbAbs), mw.Message)
			}
		}
	} else {
		var err error
		doc, err = voxelkit.LoadWith(pos[0], voxelkit.Options{Surfaces: *surfaces})
		if err != nil {
			return err
		}
		resolvedKit, err := resolveRenderKit(doc, *kit, *piece, *style)
		if err != nil {
			return err
		}
		if resolvedKit != "" {
			job.Kit = resolvedKit
		}
		if job.references, err = voxelReferences(doc, refs, *kept, *model, resolvedKit, *piece); err != nil {
			return err
		}
		// What the game would refuse may still draw, and a picture often shows what is wrong.
		report = doc.Validate()
		for _, problem := range report.Problems {
			fmt.Fprintf(os.Stderr, "problem %s %s: %s\n", filepath.Base(problem.File), problem.Path, problem.Message)
		}
	}
	result, err := renderVoxelKitProof(doc, job, time.Duration(max(*timeout, 10))*time.Second)
	if err != nil {
		return err
	}
	outAbs, err := filepath.Abs(*out)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(outAbs), 0o755); err != nil {
		return err
	}
	var calRep *imgops.CalibrationReport
	outPNG := result.PNG
	outW, outH := result.Width, result.Height
	if *calibrate {
		// Analyze and display the clean single-view render capture (not the decorated proof sheet
		// containing reference tiles, captions, or silhouette masks).
		calSrc := result.RenderPNG
		if len(calSrc) == 0 {
			calSrc = result.PNG
		}
		renImg, err := png.Decode(bytes.NewReader(calSrc))
		if err != nil {
			return fmt.Errorf("render --calibrate decode: %w", err)
		}
		var refImg, atlasImg image.Image
		for _, viewName := range []string{"front", "side", "top", "back"} {
			if rawRef, ok := job.references[viewName]; ok {
				refImg, _ = png.Decode(bytes.NewReader(rawRef))
				break
			}
		}
		if *atlasPath != "" {
			atlasImg, err = readCropImage("render", *atlasPath)
			if err != nil {
				return err
			}
		} else if doc != nil {
			// Pick the first existing surface texture from the document for the 1:1 zoomed surface crop.
			for _, id := range doc.TexturesInUse() {
				if tex, ok := doc.Textures[id]; ok {
					if im, err := imgops.ReadPNG(tex.Path); err == nil {
						atlasImg = im
						break
					}
				}
			}
		}
		effectiveVoxelCm := *voxelCm
		if !explicit["voxel-cm"] && result.VoxelCm > 0 {
			effectiveVoxelCm = result.VoxelCm
		}
		calImg, cr := imgops.BuildCalibrationSheet(imgops.CalibrationOptions{
			Title:            *title,
			Reference:        refImg,
			Rendered:         renImg,
			Atlas:            atlasImg,
			VoxelCm:          effectiveVoxelCm,
			TileWorldM:       *tileWorldM,
			AtlasPx:          *atlasPx,
			ClusterPx:        *cluster,
			ClipThresholdPct: *clipThreshold,
		})
		var buf bytes.Buffer
		if err := png.Encode(&buf, calImg); err != nil {
			return err
		}
		outPNG = buf.Bytes()
		outW, outH = cr.Width, cr.Height
		calRep = &cr
	}
	if err := os.WriteFile(outAbs, outPNG, 0o644); err != nil {
		return err
	}
	if *asJSON {
		notes := result.Notes
		if notes == nil {
			notes = []string{}
		}
		payload := map[string]any{
			"ok": true, "out": outAbs, "kind": result.Kind, "subject": result.Subject, "surface": result.Surface,
			"width": outW, "height": outH, "bytes": len(outPNG), "notes": notes,
			"problems": len(report.Problems),
		}
		if result.Kit != "" {
			payload["kit"] = result.Kit
		}
		if result.Floor != "" {
			payload["floor"] = result.Floor
		}
		if result.VoxelCm > 0 {
			payload["voxelCm"] = result.VoxelCm
		}
		if result.DisplayHeight > 0 {
			payload["displayHeight"] = result.DisplayHeight
		}
		if result.ReliefReachM > 0 {
			payload["reliefReachM"] = result.ReliefReachM
		}
		if calRep != nil {
			payload["calibration"] = calRep
		}
		return writeJSON(payload)
	}
	for _, note := range result.Notes {
		fmt.Println("note:", note)
	}
	if calRep != nil {
		for _, w := range calRep.Warnings {
			fmt.Println("warning:", w)
		}
	}
	fmt.Printf("%s %s -> %s (%dx%d)\n", result.Kind, result.Subject, outAbs, outW, outH)
	return nil
}
