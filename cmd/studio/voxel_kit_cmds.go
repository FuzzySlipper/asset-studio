package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

const voxelKitUsage = `Usage:
  studio voxel-kit validate <file.json> [--json]
      Check voxel_kit and surface_set definitions by the rules of the game that loads them.
      A surface set the kit names may be in another JSON file of the same folder.
  studio voxel-kit import-relief <mask.png> --width W --height H [--border B] [--wear W] [--threshold T] [--invert]
                                 [--name ID] [--json]
      Make a 1-bit relief picture of a PNG: bright stands, dark is cut. Prints the entry for a set's "reliefs".
  studio voxel-kit render <file.json> [--relief ID | --piece ID | --style ID] --out sheet.png [--json]
                          [--surface ID] [--kit ID] [--set ID] [--light AZIMUTH,ELEVATION] [--no-worn] [--seed N]
      Draw a proof sheet in raking light. Without --relief, --piece or --style it shows everything in small.
      --piece takes --style with it, for the materials of that style.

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
	case "render":
		return runVoxelKitRender(args[1:])
	case "help", "-h", "--help":
		fmt.Println(voxelKitUsage)
		return nil
	default:
		return fmt.Errorf("unknown subcommand %q\n\n%s", args[0], voxelKitUsage)
	}
}

func runVoxelKitValidate(args []string) error {
	flags, pos := splitFlagsAndPositionals(args, nil)
	fs := flag.NewFlagSet("voxel-kit validate", flag.ExitOnError)
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("validate: expected one file")
	}
	doc, err := voxelkit.Load(pos[0])
	if err != nil {
		if *asJSON {
			_ = writeJSON(map[string]any{"ok": false, "error": err.Error()})
			os.Exit(1)
		}
		return err
	}
	report := doc.Validate()
	counts := doc.Count()
	if *asJSON {
		files := make([]string, len(doc.Files))
		for i, file := range doc.Files {
			files[i] = file.Path
		}
		if err := writeJSON(map[string]any{
			"ok":       len(report.Problems) == 0,
			"files":    files,
			"counts":   counts,
			"problems": report.Problems,
			"warnings": report.Warnings,
		}); err != nil {
			return err
		}
		if len(report.Problems) > 0 {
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
	fmt.Printf("%d kits (%d pieces, %d styles), %d surface sets (%d surfaces, %d reliefs): %d problems, %d warnings\n",
		counts.Kits, counts.Pieces, counts.Styles, counts.Sets, counts.Surfaces, counts.Reliefs, len(report.Problems), len(report.Warnings))
	if len(report.Problems) > 0 {
		os.Exit(1)
	}
	return nil
}

func runVoxelKitImportRelief(args []string) error {
	takes := map[string]bool{}
	for _, name := range []string{"width", "height", "border", "wear", "threshold", "name"} {
		takes["--"+name], takes["-"+name] = true, true
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("voxel-kit import-relief", flag.ExitOnError)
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
	takes := map[string]bool{}
	for _, name := range []string{"relief", "piece", "style", "surface", "kit", "set", "light", "seed", "title", "out", "timeout"} {
		takes["--"+name], takes["-"+name] = true, true
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("voxel-kit render", flag.ExitOnError)
	relief := fs.String("relief", "", "Relief to show on a wide wall, a pillar and a blast hole, with and without it")
	piece := fs.String("piece", "", "Piece to show from four sides")
	style := fs.String("style", "", "Style to dress a wall with, or with --piece the one that names its materials")
	surface := fs.String("surface", "", "Surface the walls are made of (default: one that has the relief)")
	kit := fs.String("kit", "", "voxel_kit to use where the file has several")
	set := fs.String("set", "", "surface_set to use where the file has several")
	light := fs.String("light", "", "Where the light comes from in degrees: AZIMUTH,ELEVATION (0,0 is straight ahead, 90 along the wall)")
	noWorn := fs.Bool("no-worn", false, "Leave edges as they are where a surface wears to another")
	seed := fs.Int("seed", 0, "Which of a style's panels and inserts go where")
	title := fs.String("title", "", "Title of the sheet")
	out := fs.String("out", "", "PNG to write (required)")
	timeout := fs.Int("timeout", 120, "Seconds the browser may take")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("render: expected one file")
	}
	if *out == "" {
		return fmt.Errorf("render: --out FILE.png is required")
	}
	if *relief != "" && (*piece != "" || *style != "") {
		return fmt.Errorf("render: --relief stands alone; it takes neither --piece nor --style")
	}
	job := voxelKitProofJob{
		Kit: *kit, Set: *set, Relief: *relief, Piece: *piece, Style: *style, Surface: *surface,
		Seed: *seed, Title: *title, Worn: !*noWorn,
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
	doc, err := voxelkit.Load(pos[0])
	if err != nil {
		return err
	}
	// What the game would refuse may still draw, and a picture often shows what is wrong.
	report := doc.Validate()
	for _, problem := range report.Problems {
		fmt.Fprintf(os.Stderr, "problem %s %s: %s\n", filepath.Base(problem.File), problem.Path, problem.Message)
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
	if err := os.WriteFile(outAbs, result.PNG, 0o644); err != nil {
		return err
	}
	if *asJSON {
		notes := result.Notes
		if notes == nil {
			notes = []string{}
		}
		return writeJSON(map[string]any{
			"ok": true, "out": outAbs, "kind": result.Kind, "subject": result.Subject, "surface": result.Surface,
			"width": result.Width, "height": result.Height, "bytes": len(result.PNG), "notes": notes,
			"problems": len(report.Problems),
		})
	}
	for _, note := range result.Notes {
		fmt.Println("note:", note)
	}
	fmt.Printf("%s %s -> %s (%dx%d)\n", result.Kind, result.Subject, outAbs, result.Width, result.Height)
	return nil
}
