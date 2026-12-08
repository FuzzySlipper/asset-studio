package main

import (
	"flag"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/catalog"
	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/packstore"
	"github.com/FuzzySlipper/asset-studio/internal/style"
)

func runStyle(args []string) error {
	const usage = "usage: studio style <show|validate|init|audit> [--project DIR] [--json]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	fs := flag.NewFlagSet("style "+sub, flag.ExitOnError)
	projectDir := fs.String("project", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{"--project": true, "-project": true})
	_ = fs.Parse(flagArgs)
	if len(posArgs) > 0 && *projectDir == "." {
		*projectDir = posArgs[0]
	}

	cfg, err := config.LoadProject(*projectDir)
	if err != nil {
		return err
	}
	styleRel := cfg.Style
	if styleRel == "" {
		styleRel = "source/style.json"
	}
	styleAbs := cfg.ResolvePath(styleRel)

	if sub == "init" {
		doc := style.DefaultStyleTemplate(cfg.Project)
		if err := packstore.New(cfg.RootDir).WriteJSON(styleRel, doc, nil); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "path": styleRel, "style": doc})
		}
		fmt.Printf("Initialized %s\n", styleAbs)
		return nil
	}

	var doc map[string]any
	if err := packstore.New(cfg.RootDir).ReadJSON(styleRel, &doc); err != nil {
		return fmt.Errorf("read %s: %w", styleAbs, err)
	}

	switch sub {
	case "show":
		return writeJSON(doc)
	case "validate":
		rep := style.ValidateStyle(doc)
		if *asJSON {
			return writeJSON(rep)
		}
		fmt.Printf("Style valid=%v (errors=%d, warnings=%d)\n", rep.OK, len(rep.Errors), len(rep.Warnings))
		for _, e := range rep.Errors {
			fmt.Printf("  ERROR: %s\n", e)
		}
		for _, w := range rep.Warnings {
			fmt.Printf("  WARN:  %s\n", w)
		}
		if !rep.OK {
			return fmt.Errorf("style validation failed")
		}
		return nil
	case "audit":
		snap, err := catalog.NewIndexer(cfg).Build()
		if err != nil {
			return err
		}
		drift := style.AuditDrift(cfg, doc, snap)
		if *asJSON {
			return writeJSON(map[string]any{"drift": drift, "count": len(drift)})
		}
		fmt.Printf("Style drift advisories: %d\n", len(drift))
		for _, d := range drift {
			fmt.Printf("  [%s] %-24s %s\n", d.Rule, d.AssetID, d.Message)
		}
		return nil
	default:
		return fmt.Errorf("unknown style subcommand %q (expected show|validate|init|audit)", sub)
	}
}

func runIcon(args []string) error {
	const usage = "usage: studio icon <check|init> [--project DIR] [--json]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	fs := flag.NewFlagSet("icon "+sub, flag.ExitOnError)
	projectDir := fs.String("project", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{"--project": true, "-project": true})
	_ = fs.Parse(flagArgs)
	if len(posArgs) > 0 && *projectDir == "." {
		*projectDir = posArgs[0]
	}

	cfg, err := config.LoadProject(*projectDir)
	if err != nil {
		return err
	}

	switch sub {
	case "check":
		snap, err := catalog.NewIndexer(cfg).Build()
		if err != nil {
			return err
		}
		var results []imgops.IconAuditResult
		for _, rec := range snap.Records {
			if rec.Category != "icons" || rec.PrimaryFile == nil || rec.PrimaryFile.Kind != "image" {
				continue
			}
			im, err := imgops.ReadPNG(cfg.ResolvePath(rec.PrimaryFile.Path))
			if err != nil {
				continue
			}
			results = append(results, imgops.AuditIcon(rec.PrimaryFile.Path, im))
		}
		if *asJSON {
			return writeJSON(map[string]any{"results": results})
		}
		for _, r := range results {
			mark := "PASS"
			if !r.Pass {
				mark = "WARN"
			}
			fmt.Printf("[%s] %-30s fill=%4.0f%% margin=%.0fpx contrast=%.1f:1 %s\n",
				mark, filepath.Base(r.Path), r.FillRatio*100, r.MinMarginPx48, r.ContrastDark, strings.Join(r.Warnings, "; "))
		}
		return nil

	case "init":
		spec := map[string]any{
			"export": 96,
			"seeds":  []int{5101, 5102},
			"items":  map[string]any{"sample_icon": map[string]any{"describe": "hand-painted fantasy emblem"}},
			"picks":  map[string]any{},
		}
		if err := packstore.New(cfg.RootDir).WriteJSON("source/icons/icons.json", spec, nil); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "path": "source/icons/icons.json"})
		}
		fmt.Println("Initialized source/icons/icons.json")
		return nil

	default:
		return fmt.Errorf("unknown icon subcommand %q (expected check|init)", sub)
	}
}

func runPortrait(args []string) error {
	const usage = "usage: studio portrait <crop|states> [flags]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	fs := flag.NewFlagSet("portrait "+sub, flag.ExitOnError)
	inPath := fs.String("in", "", "Input portrait/figure PNG")
	outPath := fs.String("out", "", "Output PNG (for crop) or output dir (for states)")
	size := fs.Int("size", 96, "Square output size for crop")
	nx := fs.Float64("x", 0.25, "Normalized crop X (0..1)")
	ny := fs.Float64("y", 0.05, "Normalized crop Y (0..1)")
	nw := fs.Float64("w", 0.5, "Normalized crop W (0..1)")
	nh := fs.Float64("h", 0.5, "Normalized crop H (0..1)")
	statesArg := fs.String("states", "", "Comma-separated states (default hurt,critical,dead,guarding,poisoned)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
		"--in": true, "-in": true, "--out": true, "-out": true,
		"--size": true, "-size": true, "--states": true, "-states": true,
		"--x": true, "--y": true, "--w": true, "--h": true,
	})
	_ = fs.Parse(flagArgs)
	if *inPath == "" && len(posArgs) > 0 {
		*inPath = posArgs[0]
	}
	if *inPath == "" {
		return fmt.Errorf("--in PNG path is required")
	}

	switch sub {
	case "crop":
		if *outPath == "" {
			return fmt.Errorf("--out PNG path is required")
		}
		im, err := imgops.ReadPNG(*inPath)
		if err != nil {
			return err
		}
		cropped := imgops.CropPortrait(im, *nx, *ny, *nw, *nh, *size)
		if err := imgops.WritePNG(*outPath, cropped); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "out": *outPath, "size": *size})
		}
		fmt.Printf("Cropped portrait (%dx%d) -> %s\n", *size, *size, *outPath)
		return nil

	case "states":
		var states []string
		if strings.TrimSpace(*statesArg) != "" {
			states = strings.Split(*statesArg, ",")
		}
		written, err := imgops.GenerateAllPortraitStates(*inPath, *outPath, states)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "written": written})
		}
		fmt.Printf("Generated %d portrait state variant(s):\n", len(written))
		for _, p := range written {
			fmt.Printf("  %s\n", p)
		}
		return nil

	default:
		return fmt.Errorf("unknown portrait subcommand %q (expected crop|states)", sub)
	}
}

func runAttachment(args []string) error {
	const usage = "usage: studio attachment <list|validate|nudge> [id] [--project DIR] [--json]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	fs := flag.NewFlagSet("attachment "+sub, flag.ExitOnError)
	projectDir := fs.String("project", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	dx := fs.Float64("dx", 0, "Delta offset X (m)")
	dy := fs.Float64("dy", 0, "Delta offset Y (m)")
	dz := fs.Float64("dz", 0, "Delta offset Z (m)")
	rx := fs.Float64("rx", 0, "Delta rotation pitch (deg)")
	ry := fs.Float64("ry", 0, "Delta rotation yaw (deg)")
	rz := fs.Float64("rz", 0, "Delta rotation roll (deg)")
	scale := fs.Float64("scale", 0, "Set uniform scale (>0)")
	socket := fs.String("socket", "", "Set socket name")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
		"--project": true, "-project": true,
		"--dx": true, "-dx": true, "--dy": true, "-dy": true, "--dz": true, "-dz": true,
		"--rx": true, "-rx": true, "--ry": true, "-ry": true, "--rz": true, "-rz": true,
		"--scale": true, "-scale": true, "--socket": true, "-socket": true,
	})
	_ = fs.Parse(flagArgs)
	targetID := ""
	if sub == "nudge" {
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio attachment nudge <id> [--dx N] [--dy N] [--dz N] [--rx N] [--ry N] [--rz N] [--scale N] [--socket S] [--project DIR]")
		}
		targetID = posArgs[0]
		if len(posArgs) > 1 && *projectDir == "." {
			*projectDir = posArgs[1]
		}
	} else if len(posArgs) > 0 && *projectDir == "." {
		*projectDir = posArgs[0]
	}

	cfg, err := config.LoadProject(*projectDir)
	if err != nil {
		return err
	}
	ps := packstore.New(cfg.RootDir)
	var pack []map[string]any
	if err := ps.ReadJSON("attachments.json", &pack); err != nil {
		return err
	}
	var atts []map[string]any
	for _, it := range pack {
		if it["type"] == "attachment" {
			atts = append(atts, it)
		}
	}

	switch sub {
	case "list":
		if *asJSON {
			return writeJSON(map[string]any{"attachments": atts})
		}
		for _, a := range atts {
			fxStr, _ := a["fx"].(string)
			if fxStr == "" {
				fxStr = "-"
			}
			fmt.Printf("%-20s socket=%-10s fx=%s\n", a["id"], a["socket"], fxStr)
		}
		return nil
	case "validate":
		allOK := true
		reports := map[string]style.ValidationReport{}
		for _, a := range atts {
			id, _ := a["id"].(string)
			rep := style.ValidateAttachment(a)
			reports[id] = rep
			if !rep.OK {
				allOK = false
			}
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": allOK, "reports": reports})
		}
		for id, rep := range reports {
			fmt.Printf("%-20s ok=%v %s\n", id, rep.OK, strings.Join(rep.Errors, "; "))
		}
		if !allOK {
			return fmt.Errorf("attachment validation failed")
		}
		return nil
	case "nudge":
		var target map[string]any
		for _, a := range atts {
			if id, _ := a["id"].(string); id == targetID {
				target = a
				break
			}
		}
		if target == nil {
			return fmt.Errorf("attachment %q not found in attachments.json", targetID)
		}
		vec3 := func(raw any) [3]float64 {
			var out [3]float64
			if arr, ok := raw.([]any); ok {
				for i := 0; i < 3 && i < len(arr); i++ {
					if f, ok := arr[i].(float64); ok {
						out[i] = f
					}
				}
			}
			return out
		}
		if *dx != 0 || *dy != 0 || *dz != 0 {
			o := vec3(target["offset"])
			target["offset"] = []float64{o[0] + *dx, o[1] + *dy, o[2] + *dz}
		}
		if *rx != 0 || *ry != 0 || *rz != 0 {
			r := vec3(target["rotation"])
			target["rotation"] = []float64{r[0] + *rx, r[1] + *ry, r[2] + *rz}
		}
		if *scale > 0 {
			target["scale"] = *scale
		}
		if *socket != "" {
			target["socket"] = *socket
		}
		if rep := style.ValidateAttachment(target); !rep.OK {
			return fmt.Errorf("validation failed: %s", strings.Join(rep.Errors, "; "))
		}
		if err := ps.WriteJSON("attachments.json", pack, nil); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "attachment": target})
		}
		fmt.Printf("Updated %s: socket=%v offset=%v rotation=%v scale=%v\n",
			targetID, target["socket"], target["offset"], target["rotation"], target["scale"])
		return nil
	default:
		return fmt.Errorf("unknown attachment subcommand %q (expected list|validate|nudge)", sub)
	}
}
