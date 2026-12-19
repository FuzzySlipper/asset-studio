package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// runParabot implements `studio parabot <list-parts|compile-part|assemble|export-glb|validate>`:
// modular robot & exoskeleton bug kit listing, sand3d Blender part compilation, assembly,
// GLB+clip export, and contract validation (--json on every command).
func runParabot(args []string) error {
	const usage = `usage: studio parabot <list-parts|compile-part|assemble|export-glb|validate|preview> [flags]

  list-parts [--family biped-bot|hexapod-bug] [--slot SLOT] [--kit-dir DIR[,DIR2]] [--include-mirrors] [--json]
      List compiled Parabot parts from built-in starter kits and optional custom kit directories.
  compile-part <script.sand3d.py|dir> [--out-dir DIR] [--index FILE.json] [--uri-prefix PREFIX]
               [--blender PATH] [--sand3d-path DIR] [--json]
      Compile one or more *.sand3d.py scripts into .glb + .part.json using headless Blender
      (workers/py/blender/compile_sand3d_part.py).
  assemble <recipe.json> --out <out.glb> [--manifest-out FILE.json] [--mode merged|split]
           [--headless] [--kit-dir DIR[,DIR2]] [--json]
      Assemble a parabot-recipe/1 into a single-bone rigid skinned GLB + manifest and validate it.
  export-glb <recipe.json> --out <out.glb> [--manifest-out FILE.json] [--clips builtin|fps|pack.glb|gait.json]
             [--mode merged|split] [--headless] [--kit-dir DIR[,DIR2]] [--json]
      Assemble and export a Parabot GLB with optional embedded animation clips (builtin, fps, .glb, or gait spec).
  validate <glb> [--manifest FILE.json] [--rig mixamo-22|arachnid-v1] [--max-gap-mm 8]
           [--motion-audit] [--no-motion-audit] [--json]
      Validate socket sealing, 1-bone rigid weights, _PARABOT_PART_ID + slices[], colliders,
      stumps, weakpoints, headless invariants, and optional @asset-studio/motion auditGlbAnimation.
  preview <recipe.json|model.glb> --out <sheet.png> [--fps] [--headless] [--clip NAME]
          [--clips builtin|fps|pack.glb] [--times a,b,c] [--views V,...] [--prop weapon.glb|rifle|pistol|sword]
          [--grip grip.json] [--fps-fov 75] [--fps-near 0.05] [--kit-dir DIR] [--size PX] [--json]
      Render a contact sheet (including first-person camera checks from eyeMidpoint with held weapon props).`

	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}

	sub := args[0]
	subArgs := args[1:]
	repoRoot := findRepoRoot()

	if sub == "compile-part" {
		return runParabotCompilePart(repoRoot, subArgs, usage)
	}

	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()

	switch sub {
	case "list-parts":
		takes := map[string]bool{
			"--family": true, "-family": true,
			"--slot": true, "-slot": true,
			"--kit-dir": true, "-kit-dir": true,
		}
		flags, _ := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("parabot list-parts", flag.ExitOnError)
		family := fs.String("family", "", "Filter by family (biped-bot | hexapod-bug)")
		slot := fs.String("slot", "", "Filter by slot name (e.g. chest, arm_lower_r, leg_01_upper_l)")
		kitDir := fs.String("kit-dir", "", "Optional comma-separated extra kit directories")
		includeMirrors := fs.Bool("include-mirrors", false, "Include auto-generated mirrored L/R variants")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		params := map[string]any{
			"includeMirrors": *includeMirrors,
		}
		if strings.TrimSpace(*family) != "" {
			params["family"] = strings.TrimSpace(*family)
		}
		if strings.TrimSpace(*slot) != "" {
			params["slot"] = strings.TrimSpace(*slot)
		}
		if strings.TrimSpace(*kitDir) != "" {
			params["kitDirs"] = absCommaPaths(*kitDir)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "parabot.listParts", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printParabotParts(out)
		return nil

	case "assemble":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--manifest-out": true, "-manifest-out": true,
			"--mode": true, "-mode": true,
			"--kit-dir": true, "-kit-dir": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("parabot assemble", flag.ExitOnError)
		outPath := fs.String("out", "", "Output .glb path (required)")
		manifestOut := fs.String("manifest-out", "", "Optional output path for parabot-manifest/1 JSON")
		mode := fs.String("mode", "", "Export mode: merged (default) or split")
		headless := fs.Bool("headless", false, "Strip head/helmet/neck geometry for first-person rigs (records eyeMidpoint)")
		kitDir := fs.String("kit-dir", "", "Optional comma-separated extra kit directories")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		if len(pos) != 1 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("parabot assemble: expected <recipe.json> and --out <out.glb>\n\n%s", usage)
		}
		recipeAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}
		params := map[string]any{
			"recipePath": recipeAbs,
			"out":        outAbs,
		}
		if *headless {
			params["headless"] = true
		}
		if strings.TrimSpace(*manifestOut) != "" {
			mAbs, err := filepath.Abs(strings.TrimSpace(*manifestOut))
			if err != nil {
				return err
			}
			params["manifestOut"] = mAbs
		}
		if strings.TrimSpace(*mode) != "" {
			params["mode"] = strings.TrimSpace(*mode)
		}
		if strings.TrimSpace(*kitDir) != "" {
			params["kitDirs"] = absCommaPaths(*kitDir)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "parabot.assemble", params, &out); err != nil {
			return err
		}
		if *asJSON {
			if err := writeJSON(out); err != nil {
				return err
			}
		} else {
			printParabotAssemble(out)
		}
		if ok, _ := out["ok"].(bool); !ok {
			os.Exit(1)
		}
		return nil

	case "export-glb":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--manifest-out": true, "-manifest-out": true,
			"--clips": true, "-clips": true,
			"--mode": true, "-mode": true,
			"--kit-dir": true, "-kit-dir": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("parabot export-glb", flag.ExitOnError)
		outPath := fs.String("out", "", "Output .glb path (required)")
		manifestOut := fs.String("manifest-out", "", "Optional output path for parabot-manifest/1 JSON")
		clips := fs.String("clips", "", "Comma-separated clip sources: builtin, fps, <pack.glb>, or <gait-spec.json>")
		mode := fs.String("mode", "", "Export mode: merged (default) or split")
		headless := fs.Bool("headless", false, "Strip head/helmet/neck geometry for first-person rigs (records eyeMidpoint)")
		kitDir := fs.String("kit-dir", "", "Optional comma-separated extra kit directories")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		if len(pos) != 1 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("parabot export-glb: expected <recipe.json> and --out <out.glb>\n\n%s", usage)
		}
		recipeAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}
		params := map[string]any{
			"recipePath": recipeAbs,
			"out":        outAbs,
		}
		if *headless {
			params["headless"] = true
		}
		if strings.TrimSpace(*manifestOut) != "" {
			mAbs, err := filepath.Abs(strings.TrimSpace(*manifestOut))
			if err != nil {
				return err
			}
			params["manifestOut"] = mAbs
		}
		if strings.TrimSpace(*clips) != "" {
			var resolved []string
			for _, part := range strings.Split(*clips, ",") {
				p := strings.TrimSpace(part)
				if p == "" {
					continue
				}
				if p == "builtin" || p == "fps" {
					resolved = append(resolved, p)
				} else {
					ap, err := filepath.Abs(p)
					if err != nil {
						return err
					}
					resolved = append(resolved, ap)
				}
			}
			params["clips"] = resolved
		}
		if strings.TrimSpace(*mode) != "" {
			params["mode"] = strings.TrimSpace(*mode)
		}
		if strings.TrimSpace(*kitDir) != "" {
			params["kitDirs"] = absCommaPaths(*kitDir)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "parabot.exportGlb", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printParabotExport(out)
		return nil

	case "validate":
		takes := map[string]bool{
			"--manifest": true, "-manifest": true,
			"--rig": true, "-rig": true,
			"--max-gap-mm": true, "-max-gap-mm": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("parabot validate", flag.ExitOnError)
		manifestPath := fs.String("manifest", "", "Optional external parabot-manifest/1 JSON path (defaults to embedded asset.extras.parabot)")
		rig := fs.String("rig", "", "Optional expected rig profile (mixamo-22 | arachnid-v1)")
		maxGapMm := fs.Float64("max-gap-mm", 8.0, "Maximum permitted parent-child interface gap in millimetres")
		motionAudit := fs.Bool("motion-audit", false, "Force @asset-studio/motion auditGlbAnimation pass")
		noMotionAudit := fs.Bool("no-motion-audit", false, "Skip @asset-studio/motion auditGlbAnimation pass")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		if len(pos) != 1 {
			return fmt.Errorf("parabot validate: expected one <glb> path\n\n%s", usage)
		}
		glbAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		if _, err := os.Stat(glbAbs); err != nil {
			return fmt.Errorf("parabot validate: %w", err)
		}

		params := map[string]any{
			"glbPath":  glbAbs,
			"maxGapMm": *maxGapMm,
		}
		if strings.TrimSpace(*manifestPath) != "" {
			mAbs, err := filepath.Abs(strings.TrimSpace(*manifestPath))
			if err != nil {
				return err
			}
			params["manifestPath"] = mAbs
		}
		if strings.TrimSpace(*rig) != "" {
			params["rig"] = strings.TrimSpace(*rig)
		}
		if *motionAudit {
			params["runMotionAudit"] = true
		} else if *noMotionAudit {
			params["runMotionAudit"] = false
		}

		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "parabot.validate", params, &out); err != nil {
			return err
		}
		if *asJSON {
			if err := writeJSON(out); err != nil {
				return err
			}
		} else {
			printParabotValidation(out)
		}
		if ok, _ := out["ok"].(bool); !ok {
			os.Exit(1)
		}
		return nil

	case "preview":
		return runParabotPreview(worker, subArgs, usage)

	default:
		return fmt.Errorf("unknown parabot subcommand %q\n\n%s", sub, usage)
	}
}

func runParabotPreview(worker *nodeworker.Client, subArgs []string, usage string) error {
	takes := map[string]bool{
		"--out": true, "-out": true,
		"--clip": true, "-clip": true,
		"--clips": true, "-clips": true,
		"--times": true, "-times": true,
		"--at": true, "-at": true,
		"--views": true, "-views": true,
		"--prop": true, "-prop": true,
		"--grip": true, "-grip": true,
		"--fps-fov": true, "-fps-fov": true,
		"--fps-near": true, "-fps-near": true,
		"--kit-dir": true, "-kit-dir": true,
		"--size": true, "-size": true,
		"--title": true, "-title": true,
	}
	flags, pos := splitFlagsAndPositionals(subArgs, takes)
	fs := flag.NewFlagSet("parabot preview", flag.ExitOnError)
	outPath := fs.String("out", "", "Output contact sheet PNG path (required)")
	fpsMode := fs.Bool("fps", false, "First-person camera check from eyeMidpoint (auto-enables --headless on recipes and defaults views to fps,side)")
	headless := fs.Bool("headless", false, "Strip head/helmet/neck geometry when previewing a recipe")
	clipName := fs.String("clip", "", "Clip name to render")
	clipsFlag := fs.String("clips", "", "Clips to embed when previewing a recipe (defaults to fps when --fps is set, else builtin)")
	timesFlag := fs.String("times", "", "Comma-separated sample times in seconds")
	atFlag := fs.String("at", "", "Single sample time in seconds")
	viewsFlag := fs.String("views", "", "Comma-separated views (defaults to fps,side with --fps, else three-quarter-right,side)")
	propFlag := fs.String("prop", "", "Optional held weapon GLB path or proxy preset (rifle|pistol|sword|axe|dagger)")
	gripFlag := fs.String("grip", "", "Optional grip.json socket file")
	fpsFov := fs.Float64("fps-fov", 75, "FPS camera vertical FOV in degrees")
	fpsNear := fs.Float64("fps-near", 0.05, "FPS camera near clip plane in metres")
	kitDir := fs.String("kit-dir", "", "Optional comma-separated extra kit directories")
	size := fs.Int("size", 384, "Cell size in pixels")
	title := fs.String("title", "", "Optional contact sheet title")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)

	if len(pos) != 1 || strings.TrimSpace(*outPath) == "" {
		return fmt.Errorf("parabot preview: expected <recipe.json|model.glb> and --out <sheet.png>\n\n%s", usage)
	}
	inAbs, err := filepath.Abs(pos[0])
	if err != nil {
		return err
	}

	glbPath := inAbs
	var tmpDir string
	if strings.HasSuffix(strings.ToLower(inAbs), ".json") {
		tmpDir, err = os.MkdirTemp("", "parabot-preview-*")
		if err != nil {
			return err
		}
		defer os.RemoveAll(tmpDir)

		glbPath = filepath.Join(tmpDir, "preview.glb")
		clipsVal := strings.TrimSpace(*clipsFlag)
		if clipsVal == "" {
			if *fpsMode {
				clipsVal = "fps"
			} else {
				clipsVal = "builtin"
			}
		}
		var resolvedClips []string
		for _, part := range strings.Split(clipsVal, ",") {
			p := strings.TrimSpace(part)
			if p == "" {
				continue
			}
			if p == "builtin" || p == "fps" {
				resolvedClips = append(resolvedClips, p)
			} else {
				ap, err := filepath.Abs(p)
				if err != nil {
					return err
				}
				resolvedClips = append(resolvedClips, ap)
			}
		}
		params := map[string]any{
			"recipePath": inAbs,
			"out":        glbPath,
			"clips":      resolvedClips,
			"headless":   *headless || *fpsMode,
		}
		if strings.TrimSpace(*kitDir) != "" {
			params["kitDirs"] = absCommaPaths(*kitDir)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var expOut map[string]any
		if err := worker.Call(ctx, "parabot.exportGlb", params, &expOut); err != nil {
			return err
		}
	}

	views := strings.TrimSpace(*viewsFlag)
	if views == "" {
		if *fpsMode {
			views = "fps,side"
		} else {
			views = "three-quarter-right,side"
		}
	}

	previewArgs := []string{
		glbPath,
		"--out", *outPath,
		"--views", views,
		"--size", fmt.Sprintf("%d", *size),
		"--fps-fov", fmt.Sprintf("%g", *fpsFov),
		"--fps-near", fmt.Sprintf("%g", *fpsNear),
	}
	if strings.TrimSpace(*clipName) != "" {
		previewArgs = append(previewArgs, "--clip", strings.TrimSpace(*clipName))
	}
	if strings.TrimSpace(*timesFlag) != "" {
		previewArgs = append(previewArgs, "--times", strings.TrimSpace(*timesFlag))
	} else if strings.TrimSpace(*atFlag) != "" {
		previewArgs = append(previewArgs, "--at", strings.TrimSpace(*atFlag))
	}
	if strings.TrimSpace(*propFlag) != "" {
		previewArgs = append(previewArgs, "--prop", strings.TrimSpace(*propFlag))
	}
	if strings.TrimSpace(*gripFlag) != "" {
		previewArgs = append(previewArgs, "--grip", strings.TrimSpace(*gripFlag))
	}
	if strings.TrimSpace(*title) != "" {
		previewArgs = append(previewArgs, "--title", strings.TrimSpace(*title))
	}
	if *asJSON {
		previewArgs = append(previewArgs, "--json")
	}
	return runMotionPreview(previewArgs)
}

func runParabotCompilePart(repoRoot string, subArgs []string, usage string) error {
	takes := map[string]bool{
		"--out-dir": true, "-out-dir": true,
		"--index": true, "-index": true,
		"--uri-prefix": true, "-uri-prefix": true,
		"--blender": true, "-blender": true,
		"--sand3d-path": true, "-sand3d-path": true,
	}
	flags, pos := splitFlagsAndPositionals(subArgs, takes)
	fs := flag.NewFlagSet("parabot compile-part", flag.ExitOnError)
	outDir := fs.String("out-dir", "", "Output directory for compiled .glb + .part.json files")
	indexOut := fs.String("index", "", "Optional kit index.json path (batch directory mode)")
	uriPrefix := fs.String("uri-prefix", "", "Optional URI prefix for source.uri in .part.json")
	blenderFlag := fs.String("blender", "", "Path to Blender binary (defaults to $PARABOT_BLENDER, $BLENDER_BIN, or blender on PATH)")
	sand3dFlag := fs.String("sand3d-path", "", "Optional PYTHONPATH entry containing sand3d")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)

	if len(pos) != 1 {
		return fmt.Errorf("parabot compile-part: expected <script.sand3d.py|dir>\n\n%s", usage)
	}
	targetAbs, err := filepath.Abs(pos[0])
	if err != nil {
		return err
	}
	info, err := os.Stat(targetAbs)
	if err != nil {
		return fmt.Errorf("parabot compile-part: %w", err)
	}

	resolvedOutDir := strings.TrimSpace(*outDir)
	if resolvedOutDir == "" {
		if info.IsDir() {
			resolvedOutDir = targetAbs
		} else {
			resolvedOutDir = filepath.Dir(targetAbs)
		}
	}
	resolvedOutDir, err = filepath.Abs(resolvedOutDir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(resolvedOutDir, 0o755); err != nil {
		return err
	}

	compilerScript := filepath.Join(repoRoot, "workers", "py", "blender", "compile_sand3d_part.py")
	if _, err := os.Stat(compilerScript); err != nil {
		return fmt.Errorf("parabot compile-part: compiler script not found at %s: %w", compilerScript, err)
	}

	blenderBin := firstNonEmpty(*blenderFlag, os.Getenv("PARABOT_BLENDER"), os.Getenv("BLENDER_BIN"), "blender")
	if _, err := exec.LookPath(blenderBin); err != nil {
		return fmt.Errorf("parabot compile-part: blender executable %q not found on PATH: %w", blenderBin, err)
	}

	bArgs := []string{
		"--background",
		"--python-use-system-env",
		"--python", compilerScript,
		"--",
	}
	if info.IsDir() {
		bArgs = append(bArgs, "--batch", targetAbs)
	} else {
		bArgs = append(bArgs, "--script", targetAbs)
	}
	bArgs = append(bArgs, "--out-dir", resolvedOutDir, "--repo-root", repoRoot, "--json")
	if strings.TrimSpace(*uriPrefix) != "" {
		bArgs = append(bArgs, "--uri-prefix", strings.TrimSpace(*uriPrefix))
	}
	if strings.TrimSpace(*indexOut) != "" {
		idxAbs, err := filepath.Abs(strings.TrimSpace(*indexOut))
		if err != nil {
			return err
		}
		bArgs = append(bArgs, "--index", idxAbs)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, blenderBin, bArgs...)

	// Build PYTHONPATH including sand3d location when available
	var pyPaths []string
	if s := strings.TrimSpace(*sand3dFlag); s != "" {
		pyPaths = append(pyPaths, s)
	} else if s := strings.TrimSpace(os.Getenv("SAND3D_PATH")); s != "" {
		pyPaths = append(pyPaths, s)
	} else if home, err := os.UserHomeDir(); err == nil {
		cand := filepath.Join(home, ".local", "lib", "sand3d-py313")
		if st, err := os.Stat(cand); err == nil && st.IsDir() {
			pyPaths = append(pyPaths, cand)
		}
	}
	if existing := strings.TrimSpace(os.Getenv("PYTHONPATH")); existing != "" {
		pyPaths = append(pyPaths, existing)
	}
	env := os.Environ()
	if len(pyPaths) > 0 {
		env = setEnvVar(env, "PYTHONPATH", strings.Join(pyPaths, string(os.PathListSeparator)))
	}
	cmd.Env = env

	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	cmd.Stderr = &stderrBuf

	if err := cmd.Run(); err != nil {
		return fmt.Errorf("blender compile-part failed: %w\nstderr:\n%s\nstdout:\n%s",
			err, strings.TrimSpace(stderrBuf.String()), strings.TrimSpace(stdoutBuf.String()))
	}

	summary, err := extractLastJSONObject(stdoutBuf.String())
	if err != nil {
		return fmt.Errorf("parabot compile-part: failed to parse compiler JSON output: %w\nstdout:\n%s",
			err, strings.TrimSpace(stdoutBuf.String()))
	}

	if *asJSON {
		return writeJSON(summary)
	}
	parts, _ := summary["parts"].([]any)
	fmt.Printf("Compiled %d sand3d part(s) -> %s\n", len(parts), resolvedOutDir)
	for _, raw := range parts {
		m, _ := raw.(map[string]any)
		fmt.Printf("  %-26s slot=%-16s verts=%v tris=%v\n",
			strField(m, "id"), strField(m, "slot"), m["vertices"], m["triangles"])
	}
	return nil
}

func absCommaPaths(raw string) []string {
	var out []string
	for _, p := range strings.Split(raw, ",") {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if ap, err := filepath.Abs(p); err == nil {
			out = append(out, ap)
		} else {
			out = append(out, p)
		}
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func setEnvVar(env []string, key, value string) []string {
	prefix := key + "="
	out := make([]string, 0, len(env)+1)
	replaced := false
	for _, kv := range env {
		if strings.HasPrefix(kv, prefix) {
			out = append(out, prefix+value)
			replaced = true
		} else {
			out = append(out, kv)
		}
	}
	if !replaced {
		out = append(out, prefix+value)
	}
	return out
}

func extractLastJSONObject(text string) (map[string]any, error) {
	trimmed := strings.TrimSpace(text)
	// Walk backwards over every '{' offset; the first one that parses cleanly to the end is the summary JSON.
	for idx := strings.LastIndex(trimmed, "{"); idx >= 0; idx = strings.LastIndex(trimmed[:idx], "{") {
		var obj map[string]any
		if err := json.Unmarshal([]byte(trimmed[idx:]), &obj); err == nil {
			if _, hasOk := obj["ok"]; hasOk {
				return obj, nil
			}
		}
		if idx == 0 {
			break
		}
	}
	return nil, fmt.Errorf("no JSON object found in output")
}

func strField(m map[string]any, key string) string {
	if s, ok := m[key].(string); ok {
		return s
	}
	return ""
}

func printParabotParts(out map[string]any) {
	parts, _ := out["parts"].([]any)
	fmt.Printf("Parabot parts (%d):\n", len(parts))
	for _, raw := range parts {
		m, _ := raw.(map[string]any)
		fams := ""
		if fl, ok := m["families"].([]any); ok {
			var ss []string
			for _, f := range fl {
				if s, ok := f.(string); ok {
					ss = append(ss, s)
				}
			}
			fams = strings.Join(ss, ",")
		}
		fmt.Printf("  %-26s family=%-14s slot=%-18s detach=%v\n",
			strField(m, "id"), fams, strField(m, "slot"), m["detachable"])
	}
}

func printParabotAssemble(out map[string]any) {
	fmt.Printf("Assembled %s (%s / %s, mode=%s)\n",
		strField(out, "id"), strField(out, "family"), strField(out, "rigProfile"), strField(out, "exportMode"))
	fmt.Printf("  GLB:        %s (%v bytes)\n", strField(out, "out"), out["glbBytes"])
	if m := strField(out, "manifestOut"); m != "" {
		fmt.Printf("  Manifest:   %s\n", m)
	}
	fmt.Printf("  Stats:      parts=%v bones=%v drawCalls=%v stumps=%v weakpoints=%v headless=%v\n",
		out["partCount"], out["boneCount"], out["drawCallCount"], out["stumpCount"], out["weakpointCount"], out["headless"])
	if eye, ok := out["eyeMidpoint"].([]any); ok && len(eye) == 3 {
		fmt.Printf("  EyeAnchor:  [%.4f, %.4f, %.4f]\n", numField(eye[0]), numField(eye[1]), numField(eye[2]))
	}
	if ok, _ := out["ok"].(bool); ok {
		fmt.Println("  Validation: OK")
	} else {
		fmt.Println("  Validation: FAILED")
		printParabotIssues(out["issues"])
	}
}

func printParabotExport(out map[string]any) {
	fmt.Printf("Exported %s (%s / %s, mode=%s)\n",
		strField(out, "id"), strField(out, "family"), strField(out, "rigProfile"), strField(out, "exportMode"))
	fmt.Printf("  GLB:       %s (%v bytes)\n", strField(out, "out"), out["glbBytes"])
	if m := strField(out, "manifestOut"); m != "" {
		fmt.Printf("  Manifest:  %s\n", m)
	}
	if clips, ok := out["clipNames"].([]any); ok && len(clips) > 0 {
		var names []string
		for _, c := range clips {
			if s, ok := c.(string); ok {
				names = append(names, s)
			}
		}
		fmt.Printf("  Clips:     %s\n", strings.Join(names, ", "))
	}
	fmt.Printf("  Stats:     parts=%v bones=%v drawCalls=%v headless=%v\n",
		out["partCount"], out["boneCount"], out["drawCallCount"], out["headless"])
	if eye, ok := out["eyeMidpoint"].([]any); ok && len(eye) == 3 {
		fmt.Printf("  EyeAnchor: [%.4f, %.4f, %.4f]\n", numField(eye[0]), numField(eye[1]), numField(eye[2]))
	}
}

func numField(v any) float64 {
	if f, ok := v.(float64); ok {
		return f
	}
	return 0
}

func printParabotValidation(out map[string]any) {
	status := "OK"
	if ok, _ := out["ok"].(bool); !ok {
		status = "FAILED"
	}
	fmt.Printf("Parabot validation: %s (%s)\n", status, strField(out, "glbPath"))
	if stats, ok := out["stats"].(map[string]any); ok {
		gapMm := 0.0
		if g, ok := stats["maxSocketGapM"].(float64); ok {
			gapMm = g * 1000
		}
		fmt.Printf("  parts=%v bones=%v drawCalls=%v maxWeights=%v maxGap=%.2fmm stumps=%v weakpoints=%v\n",
			stats["partCount"], stats["boneCount"], stats["drawCallCount"],
			stats["maxWeightsPerVertex"], gapMm, stats["stumpCount"], stats["weakpointCount"])
	}
	printParabotIssues(out["issues"])
}

func printParabotIssues(raw any) {
	issues, ok := raw.([]any)
	if !ok || len(issues) == 0 {
		return
	}
	for _, it := range issues {
		m, _ := it.(map[string]any)
		fmt.Printf("  [%s] %s: %s\n",
			strings.ToUpper(strField(m, "severity")), strField(m, "code"), strField(m, "message"))
	}
}
