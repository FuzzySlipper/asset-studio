package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/bodylibrary"
	"github.com/FuzzySlipper/asset-studio/internal/config"
)

const bodyUsage = `usage: studio parahuman bodies COMMAND [--project DIR] [--json]

  prepare [--from DIR]     Install local UE responses, or reuse a complete study bake
  list [--all]             Approved bodies (all options with --all)
  show KEY                 Editable settings, including the frame and recipe
  save KEY --from KEY [--name "Label"] [--set field=value]... [--replace]
                           Save and approve a custom body. Use --frame m_med_nrw
                           for an original frame or to change the source frame.
  save KEY --frame FRAME [--template Titan|Hourglass|Corset] [--set field=value]...
                           Shape controls (0 to 1): shoulderSpan, upperMass,
                           hipSpan, waistCinch, bustProjection, bustDrape,
                           bustSupport and bustLift. Volume uses bust=0..2.
                           bustPattern=natural|lower|wide|close and bustGravity=true|false.
  select KEY...            Replace the approved set. --file PATH reads one key
                           per line. Use --none for a deliberately empty set.
  add KEY...               Approve shared or previously removed bodies
  remove KEY...            Remove from this game, retaining saved configurations
  reset                    Approve the current shared presets only
  export --out DIR         Bake only approved GLBs and index.json. Retires stale
                           GLBs listed in the previous body index at DIR.

The project defaults to the working directory. The first edit saves an explicit
list in parahuman-bodies.json. The shared library stays unchanged.
Example: studio parahuman bodies save dockhand --project my-game --from m_med_nrw-heavy --set support=0.4
See docs/parahuman/body-library.md for controls and examples.`

func runBodies(args []string) error {
	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println(bodyUsage)
		return nil
	}
	action := args[0]
	fs := flag.NewFlagSet("parahuman bodies "+action, flag.ContinueOnError)
	fs.Usage = func() { fmt.Println(bodyUsage) }
	project := fs.String("project", ".", "Game root")
	asJSON := fs.Bool("json", false, "Emit JSON")
	var all, replace, none bool
	var name, frame, from, file, out, template string
	var changes multiStringFlag
	switch action {
	case "prepare":
		fs.StringVar(&from, "from", "", "Study output directory")
	case "list":
		fs.BoolVar(&all, "all", false, "Include unapproved bodies")
	case "save":
		fs.StringVar(&from, "from", "", "Source key")
		fs.StringVar(&template, "template", "", "Optional starting proportions and tissue settings")
		fs.StringVar(&frame, "frame", "", "Source frame")
		fs.StringVar(&name, "name", "", "Display name")
		fs.BoolVar(&replace, "replace", false, "Edit an existing project definition")
		fs.Var(&changes, "set", "field=value (repeatable)")
	case "select", "add", "remove":
		fs.StringVar(&file, "file", "", "List of keys")
		if action == "select" {
			fs.BoolVar(&none, "none", false, "Select zero bodies")
		}
	case "export":
		fs.StringVar(&out, "out", "", "Runtime library directory")
	case "reset", "show":
	default:
		return fmt.Errorf("unknown bodies command %q\n%s", action, bodyUsage)
	}
	flags, keys := splitFlagsAndPositionals(args[1:], map[string]bool{"--project": true, "--name": true, "--from": true, "--frame": true, "--template": true, "--set": true, "--file": true, "--out": true})
	if err := fs.Parse(flags); err != nil {
		if err == flag.ErrHelp {
			return nil
		}
		return err
	}
	if action == "show" || action == "save" {
		if len(keys) != 1 {
			return fmt.Errorf("%s needs one body key", action)
		}
	} else if action != "select" && action != "add" && action != "remove" && len(keys) > 0 {
		return fmt.Errorf("unexpected arguments %v", keys)
	}
	cfg, err := config.LoadProject(*project)
	if err != nil {
		return err
	}
	lib, err := bodylibrary.Open(findRepoRoot(), cfg.RootDir)
	if err != nil {
		return err
	}
	printBody := func(b bodylibrary.Body) error {
		if *asJSON {
			return writeJSON(b)
		}
		fmt.Printf("%s  %s  %s\n", b.Key, b.Frame, b.Name)
		if action == "show" {
			return writeJSON(b.Recipe)
		}
		fmt.Println("Saved and approved in", lib.File)
		return nil
	}
	switch action {
	case "prepare":
		if err := lib.Prepare(context.Background(), from); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"path": bodylibrary.PackDir(lib.Root), "frames": len(lib.Frames), "ready": lib.Ready()})
		}
		fmt.Println("Installed", len(lib.Frames), "frames in", bodylibrary.PackDir(lib.Root))
		return nil
	case "show":
		b, err := lib.Lookup(keys[0])
		if err != nil {
			return err
		}
		return printBody(b)
	case "save":
		edits := bodylibrary.Recipe{}
		for _, change := range changes {
			field, value, ok := strings.Cut(change, "=")
			if !ok {
				return fmt.Errorf("expected --set field=value")
			}
			switch field {
			case "pattern", "bustPattern":
				edits[field] = value
			case "gravity", "bustGravity":
				edits[field], err = strconv.ParseBool(value)
			default:
				edits[field], err = strconv.ParseFloat(value, 64)
			}
			if err != nil {
				return fmt.Errorf("invalid %s: %w", change, err)
			}
		}
		if from == "" && frame == "" && !replace {
			return fmt.Errorf("save needs --from KEY or --frame FRAME")
		}
		b, err := lib.Save(bodylibrary.SaveRequest{Key: keys[0], Name: name, Frame: frame, From: from, Template: template, Recipe: edits, Replace: replace})
		if err != nil {
			return err
		}
		return printBody(b)
	case "add", "select", "remove", "reset":
		if file != "" {
			raw, err := os.ReadFile(file)
			if err != nil {
				return err
			}
			keys = append(keys, strings.Fields(string(raw))...)
		}
		if none && len(keys) > 0 {
			return fmt.Errorf("--none cannot be combined with body keys")
		}
		if len(keys) == 0 && !none && action != "reset" {
			return fmt.Errorf("%s needs keys or --file (use select --none to clear)", action)
		}
		if err := lib.Change(action, keys); err != nil {
			return err
		}
	case "export":
		if out == "" {
			return fmt.Errorf("export needs --out DIR")
		}
		index, err := lib.Export(context.Background(), out)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(index)
		}
		fmt.Println("Exported", len(index.Bodies), "approved bodies to", out)
		return nil
	}
	list := lib.List(all)
	if *asJSON {
		return writeJSON(list)
	}
	if action == "list" {
		selected := map[string]bool{}
		for _, key := range list.Approved {
			selected[key] = true
		}
		for _, b := range list.Bodies {
			state := "approved"
			if !selected[b.Key] {
				state = "available"
			}
			fmt.Printf("%-30s %-10s %-10s %s\n", b.Key, state, b.Frame, b.Name)
		}
	}
	source := lib.File
	if list.Inherited {
		source = "shared defaults"
	}
	fmt.Printf("%d approved · %s\n", len(list.Approved), source)
	return nil
}
