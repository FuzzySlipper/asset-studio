package main

import (
	"flag"
	"fmt"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/fxworkspace"
)

func runFx(args []string) error {
	if len(args) < 1 || args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		fmt.Println(`Usage:
  studio fx new <project-dir> <fx-id> [--template embers|impact|projectile|aura|beam] [--target fx.json] [--name TITLE] [--overwrite] [--json]
  studio fx list <project-dir> [--json]
  studio fx validate <project-dir> [<fx-id>] [--json]
  studio fx drafts <project-dir> <fx-id> [--pick <draft-id>] [--note TEXT] [--json]
  studio fx flags <project-dir> [<fx-id>] [--add --tag TAG --note TEXT [--author NAME]] [--resolve <flag-id> [--resolution TEXT]] [--open] [--json]
  studio fx export <project-dir> <fx-id> [--target FILE] [--json]
  studio fx rebuild <project-dir> [--json]`)
		return nil
	}

	sub := args[0]
	rest := args[1:]

	switch sub {
	case "new":
		fs := flag.NewFlagSet("fx new", flag.ExitOnError)
		tpl := fs.String("template", "embers", "Template (embers|impact|projectile|aura|beam)")
		target := fs.String("target", "fx.json", "Runtime target file outside source/")
		name := fs.String("name", "", "Display name")
		overwrite := fs.Bool("overwrite", false, "Overwrite existing workspace")
		asJSON := fs.Bool("json", false, "Emit JSON")
		flagArgs, pos := splitFlagsAndPositionals(rest, map[string]bool{
			"--template": true, "-template": true,
			"--target": true, "-target": true,
			"--name": true, "-name": true,
		})
		_ = fs.Parse(flagArgs)
		pos = append(pos, fs.Args()...)
		if len(pos) < 2 {
			return fmt.Errorf("usage: studio fx new <project-dir> <fx-id> [--template ...] [--target ...] [--json]")
		}
		detail, err := fxworkspace.Create(pos[0], "", pos[1], *tpl, *target, *name, *overwrite)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "detail": detail})
		}
		fmt.Printf("Created FX workspace %q (%s) -> %s\n", detail.Summary.ID, *tpl, detail.Summary.TargetFile)
		return nil

	case "list":
		fs := flag.NewFlagSet("fx list", flag.ExitOnError)
		asJSON := fs.Bool("json", false, "Emit JSON")
		flagArgs, pos := splitFlagsAndPositionals(rest, nil)
		_ = fs.Parse(flagArgs)
		pos = append(pos, fs.Args()...)
		dir := "."
		if len(pos) > 0 {
			dir = pos[0]
		}
		items, err := fxworkspace.Discover(dir, "")
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "count": len(items), "workspaces": items})
		}
		if len(items) == 0 {
			fmt.Printf("No FX workspaces found under %s/source/fx\n", dir)
			return nil
		}
		for _, it := range items {
			st := "synced"
			if !it.HasExport {
				st = "unexported"
			} else if it.IsDirty {
				st = "dirty"
			}
			fmt.Printf("  %-24s [%-10s] -> %-16s layers(p=%d,s=%d,l=%d,d=%d) flags=%d drafts=%d\n",
				it.ID, st, it.TargetFile, it.ParticleLayers, it.SpriteLayers, it.LightLayers, it.DecalLayers, it.OpenFlags, it.DraftCount)
		}
		return nil

	case "validate":
		fs := flag.NewFlagSet("fx validate", flag.ExitOnError)
		asJSON := fs.Bool("json", false, "Emit JSON")
		flagArgs, pos := splitFlagsAndPositionals(rest, nil)
		_ = fs.Parse(flagArgs)
		pos = append(pos, fs.Args()...)
		if len(pos) < 1 {
			return fmt.Errorf("usage: studio fx validate <project-dir> [<fx-id>] [--json]")
		}
		fxID := ""
		if len(pos) >= 2 {
			fxID = pos[1]
		}
		results, err := fxworkspace.Validate(pos[0], "", fxID)
		if err != nil {
			return err
		}
		allOK := true
		for _, r := range results {
			if !r.OK {
				allOK = false
			}
		}
		if *asJSON {
			_ = writeJSON(map[string]any{"ok": allOK, "checkedCount": len(results), "results": results})
		} else {
			for _, r := range results {
				st := "OK"
				if !r.OK {
					st = "INVALID"
				}
				fmt.Printf("  %-24s %s (%d errors, %d advisories)\n", r.FxID, st, len(r.Diagnostics), len(r.Advisories))
				for _, d := range r.Diagnostics {
					fmt.Printf("    ERROR [%s] %s: %s\n", d.Rule, d.Path, d.Message)
				}
			}
		}
		if !allOK {
			return fmt.Errorf("one or more FX workspaces failed validation")
		}
		return nil

	case "drafts":
		fs := flag.NewFlagSet("fx drafts", flag.ExitOnError)
		pick := fs.String("pick", "", "Draft ID to pick")
		note := fs.String("note", "", "Optional verdict note")
		asJSON := fs.Bool("json", false, "Emit JSON")
		flagArgs, pos := splitFlagsAndPositionals(rest, map[string]bool{
			"--pick": true, "-pick": true,
			"--note": true, "-note": true,
		})
		_ = fs.Parse(flagArgs)
		pos = append(pos, fs.Args()...)
		if len(pos) < 2 {
			return fmt.Errorf("usage: studio fx drafts <project-dir> <fx-id> [--pick <id>] [--note TEXT] [--json]")
		}
		var (
			gen *fxworkspace.GenerationLog
			err error
		)
		if *pick != "" {
			gen, err = fxworkspace.PickDraft(pos[0], pos[1], *pick, *note)
		} else {
			gen, err = fxworkspace.LoadDrafts(pos[0], pos[1])
		}
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "fxId": pos[1], "found": gen != nil, "generation": gen})
		}
		if gen == nil {
			fmt.Printf("FX %q has no generation.json draft history.\n", pos[1])
			return nil
		}
		for _, d := range gen.Drafts {
			mark := " "
			if gen.Selected != nil && *gen.Selected == d.ID {
				mark = "*"
			}
			fmt.Printf("  %s %-18s [%-8s] %s\n", mark, d.ID, d.Verdict, d.File)
		}
		return nil

	case "flags":
		fs := flag.NewFlagSet("fx flags", flag.ExitOnError)
		add := fs.Bool("add", false, "Add a new review flag")
		openOnly := fs.Bool("open", false, "List open flags only")
		tag := fs.String("tag", "", "Flag tag")
		note := fs.String("note", "", "Flag note")
		author := fs.String("author", "human", "Flag author")
		resolveID := fs.String("resolve", "", "Flag ID to resolve")
		resolution := fs.String("resolution", "", "Resolution note")
		asJSON := fs.Bool("json", false, "Emit JSON")
		flagArgs, pos := splitFlagsAndPositionals(rest, map[string]bool{
			"--tag": true, "-tag": true,
			"--note": true, "-note": true,
			"--author": true, "-author": true,
			"--resolve": true, "-resolve": true,
			"--resolution": true, "-resolution": true,
		})
		_ = fs.Parse(flagArgs)
		pos = append(pos, fs.Args()...)
		if len(pos) < 1 {
			return fmt.Errorf("usage: studio fx flags <project-dir> [<fx-id>] [--add|--resolve|--open] [--json]")
		}
		dir := pos[0]
		fxID := ""
		if len(pos) >= 2 {
			fxID = pos[1]
		}
		if *add {
			if fxID == "" {
				return fmt.Errorf("provide <fx-id> when adding a flag")
			}
			fl, err := fxworkspace.AddFlag(dir, fxID, *tag, *note, *author)
			if err != nil {
				return err
			}
			if *asJSON {
				return writeJSON(map[string]any{"ok": true, "fxId": fxID, "flag": fl})
			}
			fmt.Printf("Added flag %s [%s] to %s: %s\n", fl.ID, fl.Tag, fxID, fl.Note)
			return nil
		}
		if *resolveID != "" {
			if fxID == "" {
				return fmt.Errorf("provide <fx-id> when resolving a flag")
			}
			fl, err := fxworkspace.ResolveFlag(dir, fxID, *resolveID, *resolution)
			if err != nil {
				return err
			}
			if *asJSON {
				return writeJSON(map[string]any{"ok": true, "fxId": fxID, "flag": fl})
			}
			fmt.Printf("Resolved flag %s on %s\n", fl.ID, fxID)
			return nil
		}
		var ids []string
		if fxID != "" {
			ids = []string{fxID}
		} else {
			sums, err := fxworkspace.Discover(dir, "")
			if err != nil {
				return err
			}
			for _, s := range sums {
				ids = append(ids, s.ID)
			}
		}
		rows := []map[string]any{}
		for _, id := range ids {
			flags, err := fxworkspace.ListFlags(dir, id)
			if err != nil {
				return err
			}
			for _, f := range flags {
				if *openOnly && !strings.EqualFold(f.Status, "open") {
					continue
				}
				rows = append(rows, map[string]any{
					"fxId":       id,
					"id":         f.ID,
					"tag":        f.Tag,
					"note":       f.Note,
					"status":     f.Status,
					"author":     f.Author,
					"createdAt":  f.CreatedAt,
					"resolvedAt": f.ResolvedAt,
					"resolution": f.Resolution,
				})
			}
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "count": len(rows), "flags": rows})
		}
		for _, r := range rows {
			fmt.Printf("  %s/%s [%s] (%s): %s\n", r["fxId"], r["id"], r["status"], r["tag"], r["note"])
		}
		return nil

	case "export":
		fs := flag.NewFlagSet("fx export", flag.ExitOnError)
		target := fs.String("target", "", "Optional target runtime file override")
		asJSON := fs.Bool("json", false, "Emit JSON")
		flagArgs, pos := splitFlagsAndPositionals(rest, map[string]bool{"--target": true, "-target": true})
		_ = fs.Parse(flagArgs)
		pos = append(pos, fs.Args()...)
		if len(pos) < 2 {
			return fmt.Errorf("usage: studio fx export <project-dir> <fx-id> [--target FILE] [--json]")
		}
		res, err := fxworkspace.Export(pos[0], "", pos[1], *target)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "result": res})
		}
		fmt.Printf("Exported FX %q -> %s (%s)\n", res.FxID, res.TargetFile, res.SourceHash[:12])
		return nil

	case "rebuild":
		fs := flag.NewFlagSet("fx rebuild", flag.ExitOnError)
		asJSON := fs.Bool("json", false, "Emit JSON")
		flagArgs, pos := splitFlagsAndPositionals(rest, nil)
		_ = fs.Parse(flagArgs)
		pos = append(pos, fs.Args()...)
		dir := "."
		if len(pos) > 0 {
			dir = pos[0]
		}
		results, err := fxworkspace.RebuildAll(dir, "")
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "count": len(results), "exported": results})
		}
		fmt.Printf("Rebuilt %d FX workspace(s) in %s\n", len(results), dir)
		for _, r := range results {
			fmt.Printf("  %-24s -> %s (%s)\n", r.FxID, r.TargetFile, r.SourceHash[:12])
		}
		return nil

	default:
		return fmt.Errorf("unknown fx subcommand %q (expected new|list|validate|drafts|flags|export|rebuild)", sub)
	}
}
