package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/formats/rvdtm"
	"github.com/FuzzySlipper/asset-studio/internal/jobs"
	"github.com/FuzzySlipper/asset-studio/internal/pipeline"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/splat"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/sprite"
)

func runPipeline(args []string) error {
	const usage = "usage: studio pipeline <stages|describe|note|list|init|adopt|status|run> [args...] [--json]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	fs := flag.NewFlagSet("pipeline "+sub, flag.ExitOnError)
	asJSON := fs.Bool("json", false, "Emit JSON output")
	initKind := fs.String("kind", pipeline.KindCharacterSprite, "Asset kind for init (character-sprite|character-parahuman|character-vdtm|character-splat)")
	initName := fs.String("name", "", "Display name for init")
	initConcept := fs.String("concept", "", "Optional concept image PNG to copy into source.png")
	initStyle := fs.String("style", "", "Optional style ID")
	initPrompt := fs.String("prompt", "", "Optional character / style prompt")
	initHeight := fs.Float64("height", 1.75, "World height in meters for character-sprite")
	initPoses := fs.String("poses", "", "Comma-separated poses spec (e.g. stand_ready:2x2,walk:4x4,crouch_aim:2x2:0.68)")
	initImgGenRun := fs.String("imggen-run", "", "Optional imggen run ID provenance reference")
	initNoOrtho := fs.Bool("no-ortho", false, "Disable 3D-friendly orthographic prompt conventions")
	rest := args[1:]
	var stageArgs []string
	if sub == "run" {
		rest, stageArgs = splitRunArgs(rest)
	}
	valueFlags := map[string]bool{}
	if sub == "init" {
		valueFlags = map[string]bool{
			"--kind": true, "-kind": true,
			"--name": true, "-name": true,
			"--concept": true, "-concept": true,
			"--style": true, "-style": true,
			"--prompt": true, "-prompt": true,
			"--height": true, "-height": true,
			"--poses": true, "-poses": true,
			"--imggen-run": true, "-imggen-run": true,
		}
	}
	flagArgs, posArgs := splitFlagsAndPositionals(rest, valueFlags)
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	switch sub {
	case "stages":
		if *asJSON {
			return writeJSON(map[string]any{"stages": pipeline.CanonicalStages})
		}
		for _, s := range pipeline.CanonicalStages {
			docMark := ""
			if s.Doc != "" {
				docMark = "  [" + s.Doc + "]"
			}
			fmt.Printf("%-18s [%-9s] %s%s\n", s.ID, s.Track, s.Label, docMark)
		}
		return nil

	case "describe":
		repoRoot := findRepoRoot()
		if len(posArgs) == 0 {
			docs := pipeline.ListDocs(repoRoot)
			if *asJSON {
				return writeJSON(map[string]any{"docs": docs})
			}
			for _, d := range docs {
				mark := " "
				if d.DocExists {
					mark = "✓"
				}
				kernel := ""
				if d.Kernel != "" {
					kernel = " -> " + d.Kernel
				}
				fmt.Printf("[%s] %-18s %s%s\n", mark, d.ID, d.Summary, kernel)
			}
			fmt.Printf("\nRun `studio pipeline describe <stage-id>` to read full playbook + flags, or `studio pipeline note <stage-id> \"<note>\"` to log changes.\n")
			return nil
		}
		desc, err := pipeline.DescribeStage(repoRoot, posArgs[0])
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(desc)
		}
		if desc.Stage != nil {
			fmt.Printf("Stage:   %s (%s, track=%s)\n", desc.Stage.ID, desc.Stage.Label, desc.Stage.Track)
			fmt.Printf("Summary: %s\n", desc.Stage.Summary)
			if desc.Stage.Kernel != "" {
				fmt.Printf("Kernel:  %s\n", desc.Stage.Kernel)
			}
			if len(desc.Stage.DependsOn) > 0 {
				fmt.Printf("Depends: %s\n", strings.Join(desc.Stage.DependsOn, ", "))
			}
			if len(desc.Stage.KeyFlags) > 0 {
				fmt.Printf("Flags:   %s\n", strings.Join(desc.Stage.KeyFlags, " "))
			}
		}
		fmt.Printf("Doc:     %s (exists=%v)\n", desc.DocPath, desc.DocExists)
		if desc.DocExists && desc.Markdown != "" {
			fmt.Printf("\n%s", desc.Markdown)
			if !strings.HasSuffix(desc.Markdown, "\n") {
				fmt.Println()
			}
		} else {
			fmt.Printf("\nNo playbook yet. Add one with: studio pipeline note %s \"<summary>\"\n", desc.ID)
		}
		return nil

	case "note":
		if len(posArgs) < 2 {
			return fmt.Errorf("usage: studio pipeline note <stage-id|topic> <message...> [--json]")
		}
		repoRoot := findRepoRoot()
		id := posArgs[0]
		msg := strings.Join(posArgs[1:], " ")
		relPath, entry, err := pipeline.AppendNote(repoRoot, id, msg)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "id": id, "doc_path": relPath, "entry": entry})
		}
		fmt.Printf("Logged to %s: %s\n", relPath, entry)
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

	case "init":
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio pipeline init <asset-dir> [--kind character-sprite] [--name NAME] [--concept FILE] [--style ID] [--prompt TEXT] [--height 1.75] [--poses stand_ready:2x2,walk:4x4] [--imggen-run ID] [--no-ortho] [--json]")
		}
		targetDir := posArgs[0]
		kind := strings.TrimSpace(*initKind)
		if kind == "" {
			kind = pipeline.KindCharacterSprite
		}
		if kind == pipeline.KindCharacterSprite || kind == "sprite" {
			spec, m, err := sprite.Init(targetDir, sprite.InitOptions{
				Name:         *initName,
				ConceptPath:  *initConcept,
				Style:        *initStyle,
				Prompt:       *initPrompt,
				ImgGenRun:    *initImgGenRun,
				WorldHeightM: *initHeight,
				Ortho3DReady: !*initNoOrtho,
				PosesCSV:     *initPoses,
			})
			if err != nil {
				return err
			}
			if *asJSON {
				return writeJSON(map[string]any{"ok": true, "dir": targetDir, "manifest": m, "sprite": spec})
			}
			fmt.Printf("Initialized %s (%s, %.2fm, %d poses) -> %s\n", m.ID, m.Kind, spec.WorldHeightM, len(spec.Poses), filepath.Join(targetDir, pipeline.ManifestFile))
			return nil
		}
		if err := os.MkdirAll(targetDir, 0o755); err != nil {
			return err
		}
		absDir, err := filepath.Abs(targetDir)
		if err != nil {
			return err
		}
		id := filepath.Base(absDir)
		tracks := []pipeline.Track{pipeline.TrackVDTM}
		switch kind {
		case pipeline.KindCharacterParahuman:
			tracks = []pipeline.Track{pipeline.TrackParahuman}
		case pipeline.KindCharacterSplat:
			tracks = []pipeline.Track{pipeline.TrackSplat}
		case pipeline.KindCharacterHybrid:
			tracks = []pipeline.Track{pipeline.TrackVDTM, pipeline.TrackSplat}
		}
		m := pipeline.NewManifest(id, kind, tracks)
		if strings.TrimSpace(*initName) != "" {
			m.Name = strings.TrimSpace(*initName)
		}
		if strings.TrimSpace(*initStyle) != "" {
			m.Concept.Style = strings.TrimSpace(*initStyle)
		}
		if strings.TrimSpace(*initPrompt) != "" {
			m.Concept.Prompt = strings.TrimSpace(*initPrompt)
		}
		if err := pipeline.Save(absDir, m); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "dir": targetDir, "manifest": m})
		}
		fmt.Printf("Initialized %s (%s) -> %s\n", m.ID, m.Kind, filepath.Join(targetDir, pipeline.ManifestFile))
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
		extraArgs := append(posArgs[2:], stageArgs...)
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
		return fmt.Errorf("unknown pipeline subcommand %q (expected stages|describe|note|list|init|adopt|status|run)", sub)
	}
}

func runSplat(args []string) error {
	const usage = "usage: studio splat <steps|status|plan|run|check|fix> [args...] [--gpu HOST] [--size NAME] [--out DIR] [--said WORDS] [--dry-run] [--json]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]

	// Separate `--` pass-through args for run/check/fix/plan so tool flags are preserved verbatim.
	rawArgs := args[1:]
	var passthrough []string
	for i, a := range rawArgs {
		if a == "--" {
			passthrough = append([]string(nil), rawArgs[i+1:]...)
			rawArgs = rawArgs[:i]
			break
		}
	}

	fs := flag.NewFlagSet("splat "+sub, flag.ExitOnError)
	kind := fs.String("kind", "", "Filter by kind (normal|optional|check|fix|legacy)")
	gpuHost := fs.String("gpu", "", "Target GPU/CPU host (den-m5|den-nimo|runpod-*|colab-*|gpu-lab)")
	sizeName := fs.String("size", "", "Runtime size name for ship (e.g. 32k-face-share-cleaned)")
	outDir := fs.String("out", "", "Optional output directory (e.g. for hybrid)")
	metal := fs.String("metal", "", "Optional hybrid metallic material pass (e.g. steel)")
	splitLegs := fs.Bool("split-legs", false, "Hybrid: cut base mesh between touching bare legs")
	weapon := fs.Bool("weapon", false, "Hybrid: keep hand-bound weapon as painted mesh")
	tight := fs.Bool("tight", false, "Hybrid: tighter outside-outline trim (4 views, 2px margin)")
	said := fs.String("said", "", "Patch's explicit review words (required for ship)")
	dryRun := fs.Bool("dry-run", false, "Print resolved command without executing")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(rawArgs, map[string]bool{
		"--kind": true, "-kind": true,
		"--gpu": true, "-gpu": true,
		"--size": true, "-size": true,
		"--out": true, "-out": true,
		"--metal": true, "-metal": true,
		"--said": true, "-said": true,
	})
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

	case "plan", "run", "check", "fix":
		if len(posArgs) < 2 {
			return fmt.Errorf("usage: studio splat %s <char-dir> <tool-id> [--gpu HOST] [--said WORDS] [--dry-run] [--json] [-- extra-args...]", sub)
		}
		charDir := posArgs[0]
		toolID := posArgs[1]
		extra := append(append([]string(nil), posArgs[2:]...), passthrough...)
		if strings.TrimSpace(*metal) != "" {
			extra = append(extra, "--metal", strings.TrimSpace(*metal))
		}
		if *splitLegs {
			extra = append(extra, "--split-legs")
		}
		if *weapon {
			extra = append(extra, "--weapon")
		}
		if *tight {
			extra = append(extra, "--tight")
		}

		if sub == "check" {
			if spec, ok := splat.ByID(toolID); ok && spec.Kind != splat.KindCheck {
				return fmt.Errorf("%q is a %s tool, not a check (use studio splat run)", toolID, spec.Kind)
			}
		}
		if sub == "fix" {
			if spec, ok := splat.ByID(toolID); ok && spec.Kind != splat.KindFix {
				return fmt.Errorf("%q is a %s tool, not a fix (use studio splat run)", toolID, spec.Kind)
			}
		}

		plan, err := splat.PlanTool(findRepoRoot(), charDir, toolID, splat.RunOptions{
			GPU:       *gpuHost,
			Size:      *sizeName,
			OutDir:    *outDir,
			Said:      *said,
			DryRun:    *dryRun || sub == "plan",
			ExtraArgs: extra,
		})
		if err != nil {
			return err
		}
		if sub == "plan" || *dryRun {
			if *asJSON {
				return writeJSON(plan)
			}
			if plan.Native {
				fmt.Printf("%s: native Go (%s)\n", plan.Tool.ID, plan.Tool.Script)
			} else {
				fmt.Printf("%s (cwd=%s): %s\n", plan.Tool.ID, plan.WorkDir, strings.Join(plan.Command, " "))
			}
			return nil
		}
		if plan.Native {
			return fmt.Errorf("tool %q is native (%s) — run via `studio pipeline run`", plan.Tool.ID, plan.Tool.Script)
		}

		// Execute with live streaming and persistent log in <char-dir>/runs/splat-<tool>.log
		runsDir := filepath.Join(plan.CharDir, "runs")
		_ = os.MkdirAll(runsDir, 0o755)
		logPath := filepath.Join(runsDir, fmt.Sprintf("splat-%s.log", plan.Tool.ID))
		logFile, _ := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if logFile != nil {
			defer logFile.Close()
		}

		cmd := exec.Command(plan.Command[0], plan.Command[1:]...)
		cmd.Dir = plan.WorkDir
		cmd.Env = os.Environ()
		for k, v := range plan.Env {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
		if logFile != nil {
			cmd.Stdout = io.MultiWriter(os.Stdout, logFile)
			cmd.Stderr = io.MultiWriter(os.Stderr, logFile)
		} else {
			cmd.Stdout = os.Stdout
			cmd.Stderr = os.Stderr
		}
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("splat %s failed (log: %s): %w", plan.Tool.ID, logPath, err)
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "tool": plan.Tool.ID, "char_dir": plan.CharDir, "log": logPath})
		}
		return nil

	default:
		return fmt.Errorf("unknown splat subcommand %q (expected steps|status|plan|run|check|fix)", sub)
	}
}

func runVDTM(args []string) error {
	const usage = "usage: studio vdtm inspect <file.rvdtm> [--json]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	if len(args) < 2 || args[0] != "inspect" {
		return fmt.Errorf("%s", usage)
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
	const usage = "usage: studio glb <inspect|palette-cells|swap-images> [args...]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	if len(args) < 2 {
		return fmt.Errorf("%s", usage)
	}
	sub := args[0]
	repoRoot := findRepoRoot()
	switch sub {
	case "inspect":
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
		for _, w := range rep.Warnings {
			fmt.Printf("  warning: %s\n", w)
		}
		return nil

	case "palette-cells":
		if len(args) < 3 {
			return fmt.Errorf("usage: studio glb palette-cells <spec.json> <out-dir>")
		}
		driver := filepath.Join(repoRoot, "workers", "py", "blender", "blender_driver.py")
		script := filepath.Join(repoRoot, "workers", "py", "blender", "palette_cells.py")
		blender := os.Getenv("ASSET_STUDIO_BLENDER")
		if blender == "" {
			blender = "blender"
		}
		cmd := exec.Command(blender, "-b", "-noaudio", "--factory-startup", "--python-exit-code", "1",
			"--python", driver, "--", script, args[1], args[2])
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		return cmd.Run()

	case "swap-images":
		if len(args) < 3 {
			return fmt.Errorf("usage: studio glb swap-images <in.glb> <out.glb> [slot=img.png...] [--nearest] [--matte]")
		}
		script := filepath.Join(repoRoot, "workers", "py", "blender", "glb_images.py")
		py := os.Getenv("ASSET_STUDIO_PYTHON")
		if py == "" {
			py = "python3"
		}
		cmdArgs := append([]string{script}, args[1:]...)
		cmd := exec.Command(py, cmdArgs...)
		cmd.Stdout = os.Stdout
		cmd.Stderr = os.Stderr
		return cmd.Run()

	default:
		return fmt.Errorf("unknown glb subcommand %q (expected inspect|palette-cells|swap-images)", sub)
	}
}

func runImgOps(args []string) error {
	const usage = "usage: studio imgops <cutout|sheet|montage|batch-expand|lint-atlas|dilate-rgb> [flags]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	fs := flag.NewFlagSet("imgops "+sub, flag.ExitOnError)
	outPath := fs.String("out", "", "Output file path")
	tol := fs.Int("tolerance", 12, "Flood cutout RGB tolerance")
	cols := fs.Int("cols", 0, "Grid columns (0=auto)")
	rows := fs.Int("rows", 0, "Grid rows (0=auto)")
	grid := fs.String("grid", "", "Atlas grid as CxR (e.g. 2x2)")
	gutter := fs.Int("gutter", 2, "Minimum transparent gutter around every atlas cell edge (px)")
	dilateRGB := fs.Bool("dilate-rgb", false, "Flood-fill transparent texels with nearest opaque RGB while preserving strict binary alpha")
	despeckle := fs.Bool("despeckle", false, "Strip isolated 1px alpha islands before dilation")
	threshold := fs.Int("threshold", 128, "Binary alpha cutoff threshold [1..255] for --dilate-rgb")
	iterations := fs.Int("iterations", 0, "RGB dilation rings (0 = flood-fill all transparent pixels)")
	padding := fs.Int("padding", 2, "Cell padding in pixels for sheet packing")
	thumb := fs.Int("thumb", 128, "Contact sheet thumbnail size")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
		"--out": true, "-out": true,
		"--tolerance": true, "-tolerance": true,
		"--cols": true, "-cols": true,
		"--rows": true, "-rows": true,
		"--grid": true, "-grid": true,
		"--gutter": true, "-gutter": true,
		"--threshold": true, "-threshold": true,
		"--iterations": true, "-iterations": true,
		"--padding": true, "-padding": true,
		"--thumb": true, "-thumb": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	switch sub {
	case "cutout":
		if len(posArgs) < 1 || *outPath == "" {
			return fmt.Errorf("usage: studio imgops cutout <in.png> --out <out.png> [--tolerance 12] [--dilate-rgb]")
		}
		im, err := imgops.ReadPNG(posArgs[0])
		if err != nil {
			return err
		}
		res := imgops.Despeckle(imgops.FloodCutout(im, uint8(*tol)), 2)
		if *dilateRGB {
			res = imgops.DilateRGB(res, uint8(clampInt(*threshold, 1, 255)), *iterations)
		}
		if err := imgops.WritePNG(*outPath, res); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"ok": true, "out": *outPath, "dilated": *dilateRGB})
		}
		fmt.Printf("Cutout saved -> %s\n", *outPath)
		return nil

	case "sheet":
		if len(posArgs) < 1 || *outPath == "" {
			return fmt.Errorf("usage: studio imgops sheet <frame1.png ...> --out <sheet.png> [--cols 0] [--padding 2] [--dilate-rgb]")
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
		sheet, atlas, err := imgops.PackSpriteSheet(names, imgs, *cols, *padding, filepath.Base(*outPath))
		if err != nil {
			return err
		}
		if *dilateRGB {
			sheet = imgops.DilateRGB(sheet, uint8(clampInt(*threshold, 1, 255)), *iterations)
		}
		if err := imgops.WritePNG(*outPath, sheet); err != nil {
			return err
		}
		jsonPath := strings.TrimSuffix(*outPath, filepath.Ext(*outPath)) + ".json"
		rawAtlas, _ := json.MarshalIndent(atlas, "", "  ")
		_ = os.WriteFile(jsonPath, append(rawAtlas, '\n'), 0o644)
		if *asJSON {
			return writeJSON(map[string]any{"sheet": *outPath, "atlas": jsonPath, "meta": atlas.Meta, "dilated": *dilateRGB})
		}
		fmt.Printf("Packed %d frames -> %s (%dx%d)\n", len(imgs), *outPath, atlas.Meta.Size.W, atlas.Meta.Size.H)
		return nil

	case "lint-atlas":
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imgops lint-atlas <atlas.png> [--grid 2x2 | --cols C --rows R] [--gutter 2] [--dilate-rgb] [--despeckle] [--out fixed.png] [--json]")
		}
		c, r := *cols, *rows
		if *grid != "" {
			var err error
			c, r, err = parseAtlasGrid(*grid)
			if err != nil {
				return fmt.Errorf("lint-atlas --grid: %w", err)
			}
		}
		if c < 1 {
			c = 1
		}
		if r < 1 {
			r = 1
		}
		im, err := imgops.ReadPNG(posArgs[0])
		if err != nil {
			return err
		}
		rep := imgops.LintAtlas(posArgs[0], im, imgops.AtlasLintOptions{
			Cols:      c,
			Rows:      r,
			MinGutter: *gutter,
		})
		fixedPath := ""
		removedIslands := 0
		if *dilateRGB || *despeckle {
			if *outPath == "" {
				return fmt.Errorf("lint-atlas: --out FILE.png is required when --dilate-rgb or --despeckle is set")
			}
			cur := im
			if *despeckle {
				cleaned, n := imgops.StripIsolatedAlpha(cur, 1)
				cur = cleaned
				removedIslands = n
			}
			if *dilateRGB {
				cur = imgops.DilateRGB(cur, uint8(clampInt(*threshold, 1, 255)), *iterations)
			}
			if err := imgops.WritePNG(*outPath, cur); err != nil {
				return err
			}
			fixedPath = *outPath
		}
		if *asJSON {
			out := map[string]any{"ok": true, "report": rep}
			if fixedPath != "" {
				out["out"] = fixedPath
				out["dilated"] = *dilateRGB
				out["removedIslands"] = removedIslands
			}
			return writeJSON(out)
		}
		fmt.Printf("Atlas %s (%dx%d, grid %dx%d, min gutter %dpx): pass=%v\n",
			posArgs[0], rep.Width, rep.Height, rep.Cols, rep.Rows, rep.MinGutter, rep.Pass)
		for _, w := range rep.Warnings {
			fmt.Printf("  warning: %s\n", w)
		}
		if fixedPath != "" {
			fmt.Printf("Fixed atlas saved -> %s (despeckled=%d, dilated=%v)\n", fixedPath, removedIslands, *dilateRGB)
		}
		return nil

	case "dilate-rgb":
		if len(posArgs) < 1 || *outPath == "" {
			return fmt.Errorf("usage: studio imgops dilate-rgb <in.png> --out <out.png> [--threshold 128] [--iterations 0] [--despeckle] [--json]")
		}
		im, err := imgops.ReadPNG(posArgs[0])
		if err != nil {
			return err
		}
		removedIslands := 0
		cur := im
		if *despeckle {
			cleaned, n := imgops.StripIsolatedAlpha(cur, 1)
			cur = cleaned
			removedIslands = n
		}
		dilated := imgops.DilateRGB(cur, uint8(clampInt(*threshold, 1, 255)), *iterations)
		if err := imgops.WritePNG(*outPath, dilated); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{
				"ok": true, "out": *outPath,
				"width": dilated.Bounds().Dx(), "height": dilated.Bounds().Dy(),
				"threshold": clampInt(*threshold, 1, 255), "iterations": *iterations,
				"removedIslands": removedIslands,
			})
		}
		fmt.Printf("RGB-dilated binary-alpha PNG -> %s (%dx%d, removed %d islands)\n",
			*outPath, dilated.Bounds().Dx(), dilated.Bounds().Dy(), removedIslands)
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
		return fmt.Errorf("unknown imgops subcommand %q (expected cutout|sheet|montage|batch-expand|lint-atlas|dilate-rgb)", sub)
	}
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
