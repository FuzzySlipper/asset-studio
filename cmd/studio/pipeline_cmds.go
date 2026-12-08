package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"os"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/formats/rvdtm"
	"github.com/FuzzySlipper/asset-studio/internal/jobs"
	"github.com/FuzzySlipper/asset-studio/internal/pipeline"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/splat"
)

func runPipeline(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: studio pipeline <stages|list|adopt|status|run> [dir] [--json]")
	}
	sub := args[0]
	fs := flag.NewFlagSet("pipeline "+sub, flag.ExitOnError)
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	switch sub {
	case "stages":
		if *asJSON {
			return writeJSON(map[string]any{"stages": pipeline.CanonicalStages})
		}
		for _, s := range pipeline.CanonicalStages {
			fmt.Printf("%-18s [%-9s] %s\n", s.ID, s.Track, s.Label)
		}
		return nil

	case "list":
		ws := "."
		if len(posArgs) > 0 {
			ws = posArgs[0]
		}
		items, err := pipeline.DiscoverWorkspace(ws)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"workspace": ws, "assets": items})
		}
		for _, it := range items {
			fmt.Printf("%-24s %-20s done=%d stale=%d\n", it.ID, it.Kind, it.StageCounts["done"], it.StaleCount)
		}
		return nil

	case "adopt":
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio pipeline adopt <asset-dir> [--json]")
		}
		m, err := pipeline.Adopt(posArgs[0])
		if err != nil {
			return err
		}
		if err := pipeline.Save(posArgs[0], m); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(m)
		}
		fmt.Printf("Adopted %s (%s) -> %s\n", m.ID, m.Kind, filepath.Join(posArgs[0], pipeline.ManifestFile))
		return nil

	case "status":
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio pipeline status <asset-dir> [--json]")
		}
		m, err := pipeline.Load(posArgs[0])
		if err != nil {
			m, err = pipeline.Adopt(posArgs[0])
			if err != nil {
				return err
			}
		} else {
			pipeline.RefreshStaleness(posArgs[0], m)
		}
		if *asJSON {
			return writeJSON(m)
		}
		fmt.Printf("%s (%s)\n", m.ID, m.Kind)
		for _, def := range pipeline.StagesForTracks(m.Tracks) {
			st := m.Stages[def.ID]
			stale := ""
			if st != nil && st.Stale {
				stale = " [STALE: " + st.StaleWhy + "]"
			}
			status := pipeline.StatusPending
			if st != nil {
				status = st.Status
			}
			fmt.Printf("  %-18s %-8s%s\n", def.ID, status, stale)
		}
		return nil

	case "run":
		if len(posArgs) < 2 {
			return fmt.Errorf("usage: studio pipeline run <asset-dir> <stage-id> [extraArgs...] [--json]")
		}
		assetDir := posArgs[0]
		stageID := posArgs[1]
		extraArgs := posArgs[2:]
		sched := jobs.NewScheduler(2)
		runner := pipelines.NewRunner(findRepoRoot(), sched)
		rec, err := runner.SubmitStage(pipelines.RunStageRequest{
			Project:   "cli",
			AssetDir:  assetDir,
			StageID:   stageID,
			ExtraArgs: extraArgs,
		})
		if err != nil {
			return err
		}
		replay, ch, unsub, err := sched.Subscribe(rec.ID)
		if err != nil {
			return err
		}
		defer unsub()
		for _, ev := range replay {
			if !*asJSON && ev.Line != "" {
				fmt.Fprintln(os.Stderr, ev.Line)
			}
		}
		for ev := range ch {
			if !*asJSON && ev.Line != "" {
				fmt.Fprintln(os.Stderr, ev.Line)
			}
		}
		finalRec, _, _ := sched.Get(rec.ID)
		if *asJSON {
			if err := writeJSON(finalRec); err != nil {
				return err
			}
		} else {
			fmt.Printf("Stage %s -> %s (%.2fs)\n", stageID, finalRec.Status, finalRec.DurationS)
		}
		if finalRec.Status != jobs.StatusDone {
			return fmt.Errorf("stage %s failed: %s", stageID, finalRec.Error)
		}
		return nil

	default:
		return fmt.Errorf("unknown pipeline subcommand %q (expected stages|list|adopt|status|run)", sub)
	}
}

func runSplat(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: studio splat <steps|status|plan> [args...] [--json]")
	}
	sub := args[0]
	fs := flag.NewFlagSet("splat "+sub, flag.ExitOnError)
	kind := fs.String("kind", "", "Filter by kind (normal|optional|check|fix)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{"--kind": true, "-kind": true})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	switch sub {
	case "steps":
		tools := splat.FilterByKind(splat.ToolKind(*kind))
		if *asJSON {
			return writeJSON(map[string]any{"tools": tools})
		}
		for _, t := range tools {
			fmt.Printf("%-18s [%-8s] %-12s %s\n", t.ID, t.Kind, t.AppliesTo, t.Label)
		}
		return nil

	case "status":
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio splat status <char-dir> [--json]")
		}
		rep, err := splat.InspectStatus(posArgs[0])
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(rep)
		}
		fmt.Printf("%s (%s, run=%s) next=%s shipped=%v\n", rep.ID, rep.Class, rep.RunID, rep.NextNormalStep, rep.Shipped)
		for _, s := range rep.Steps {
			mark := " "
			if s.Done {
				mark = "✓"
			}
			fmt.Printf("  [%s] %-16s %s\n", mark, s.ID, s.Output)
		}
		return nil

	case "plan":
		if len(posArgs) < 2 {
			return fmt.Errorf("usage: studio splat plan <char-dir> <tool-id> [--json]")
		}
		plan, err := splat.PlanTool(findRepoRoot(), posArgs[0], posArgs[1], splat.RunOptions{ExtraArgs: posArgs[2:]})
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(plan)
		}
		if plan.Native {
			fmt.Printf("%s: native Go (%s)\n", plan.Tool.ID, plan.Tool.Script)
		} else {
			fmt.Printf("%s: %s\n", plan.Tool.ID, strings.Join(plan.Command, " "))
		}
		return nil

	default:
		return fmt.Errorf("unknown splat subcommand %q (expected steps|status|plan)", sub)
	}
}

func runVDTM(args []string) error {
	if len(args) < 2 || args[0] != "inspect" {
		return fmt.Errorf("usage: studio vdtm inspect <file.rvdtm> [--json]")
	}
	fs := flag.NewFlagSet("vdtm inspect", flag.ExitOnError)
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 1 {
		return fmt.Errorf("missing .rvdtm path")
	}
	c, err := rvdtm.ReadFile(posArgs[0])
	if err != nil {
		return err
	}
	rep := c.Inspect()
	if *asJSON {
		return writeJSON(rep)
	}
	fmt.Printf("VDTM %s: %d verts, %d tris, %d views (%dx%d), %d bones, VRAM=%.2f MB\n",
		rep.Name, rep.VertexCount, rep.TriangleCount, rep.ViewCount, rep.TexWidth, rep.TexHeight, rep.BoneCount, float64(rep.VRAMEstimateBytes)/(1024*1024))
	return nil
}

func runGLB(args []string) error {
	if len(args) < 2 || args[0] != "inspect" {
		return fmt.Errorf("usage: studio glb inspect <file.glb> [--json]")
	}
	fs := flag.NewFlagSet("glb inspect", flag.ExitOnError)
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 1 {
		return fmt.Errorf("missing .glb path")
	}
	rep, err := glb.InspectFile(posArgs[0])
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(rep)
	}
	fmt.Printf("GLB v%d: %d meshes, %d verts, %d tris, %d joints, %d clips (%d bytes)\n",
		rep.Version, rep.MeshCount, rep.VertexCount, rep.TriangleCount, rep.JointCount, len(rep.Animations), rep.TotalBytes)
	return nil
}

func runImgOps(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: studio imgops <cutout|sheet|montage|batch-expand> [flags]")
	}
	sub := args[0]
	fs := flag.NewFlagSet("imgops "+sub, flag.ExitOnError)
	outPath := fs.String("out", "", "Output file path")
	tol := fs.Int("tolerance", 12, "Flood cutout RGB tolerance")
	cols := fs.Int("cols", 0, "Grid columns (0=auto)")
	thumb := fs.Int("thumb", 128, "Contact sheet thumbnail size")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
		"--out": true, "-out": true,
		"--tolerance": true, "-tolerance": true,
		"--cols": true, "-cols": true,
		"--thumb": true, "-thumb": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	switch sub {
	case "cutout":
		if len(posArgs) < 1 || *outPath == "" {
			return fmt.Errorf("usage: studio imgops cutout <in.png> --out <out.png> [--tolerance 12]")
		}
		im, err := imgops.ReadPNG(posArgs[0])
		if err != nil {
			return err
		}
		res := imgops.Despeckle(imgops.FloodCutout(im, uint8(*tol)), 2)
		if err := imgops.WritePNG(*outPath, res); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "out": *outPath})
		}
		fmt.Printf("Cutout saved -> %s\n", *outPath)
		return nil

	case "sheet":
		if len(posArgs) < 1 || *outPath == "" {
			return fmt.Errorf("usage: studio imgops sheet <frame1.png ...> --out <sheet.png> [--cols 0]")
		}
		var names []string
		var imgs []image.Image
		for _, p := range posArgs {
			im, err := imgops.ReadPNG(p)
			if err != nil {
				return err
			}
			names = append(names, strings.TrimSuffix(filepath.Base(p), filepath.Ext(p)))
			imgs = append(imgs, im)
		}
		sheet, atlas, err := imgops.PackSpriteSheet(names, imgs, *cols, 2, filepath.Base(*outPath))
		if err != nil {
			return err
		}
		if err := imgops.WritePNG(*outPath, sheet); err != nil {
			return err
		}
		jsonPath := strings.TrimSuffix(*outPath, filepath.Ext(*outPath)) + ".json"
		rawAtlas, _ := json.MarshalIndent(atlas, "", "  ")
		_ = os.WriteFile(jsonPath, append(rawAtlas, '\n'), 0o644)
		if *asJSON {
			return writeJSON(map[string]any{"sheet": *outPath, "atlas": jsonPath, "meta": atlas.Meta})
		}
		fmt.Printf("Packed %d frames -> %s (%dx%d)\n", len(imgs), *outPath, atlas.Meta.Size.W, atlas.Meta.Size.H)
		return nil

	case "montage":
		if len(posArgs) < 1 || *outPath == "" {
			return fmt.Errorf("usage: studio imgops montage <img1.png ...> --out <montage.png> [--thumb 128]")
		}
		var imgs []image.Image
		for _, p := range posArgs {
			im, err := imgops.ReadPNG(p)
			if err != nil {
				return err
			}
			imgs = append(imgs, im)
		}
		m := imgops.ContactSheet(imgs, *cols, *thumb, *thumb, 8)
		if err := imgops.WritePNG(*outPath, m); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "out": *outPath, "count": len(imgs)})
		}
		fmt.Printf("Montage (%d images) -> %s\n", len(imgs), *outPath)
		return nil

	case "batch-expand":
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imgops batch-expand <batch-spec.json> [--json]")
		}
		spec, tasks, err := imgops.LoadBatchSpec(posArgs[0])
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"study": spec.Study, "tasks": tasks})
		}
		fmt.Printf("Study %s: %d tasks\n", spec.Study, len(tasks))
		for _, t := range tasks {
			fmt.Printf("  %-24s seed=%-8d %s\n", t.ID, t.Seed, t.Prompt)
		}
		return nil

	default:
		return fmt.Errorf("unknown imgops subcommand %q (expected cutout|sheet|montage|batch-expand)", sub)
	}
}
