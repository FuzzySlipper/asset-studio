package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/providers/comfy"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

func runWig(args []string) error {
	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println("Usage: studio wig <list|import|generate|to-cards> [flags]")
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list":
		return runWigList(rest)
	case "import":
		return runWigImport(rest)
	case "generate":
		return runWigGenerate(rest)
	case "to-cards":
		return runWigToCards(rest)
	default:
		return fmt.Errorf("unknown wig subcommand %q (want list, import, generate, or to-cards)", sub)
	}
}

func resolveWigsDir() string {
	if env := strings.TrimSpace(os.Getenv("PARAHUMAN_WIGS_DIR")); env != "" {
		return env
	}
	return filepath.Join(findRepoRoot(), "packages", "parahuman-data", "wigs")
}

func runWigList(args []string) error {
	fs := flag.NewFlagSet("wig list", flag.ExitOnError)
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	wigsDir := resolveWigsDir()
	idxPath := filepath.Join(wigsDir, "index.json")
	var doc map[string]any
	if raw, err := os.ReadFile(idxPath); err == nil {
		_ = json.Unmarshal(raw, &doc)
	}
	if doc == nil {
		doc = map[string]any{"schema": "parahuman-wig-index/1", "wigs": []any{}}
	}
	doc["dir"] = wigsDir
	if *asJSON {
		return writeJSON(doc)
	}
	wigs, _ := doc["wigs"].([]any)
	fmt.Printf("Parahuman Reference Wigs (%s): %d\n", wigsDir, len(wigs))
	for _, entry := range wigs {
		m, _ := entry.(map[string]any)
		fmt.Printf("  - %-20s  %s  (%s)\n", m["id"], m["label"], m["file"])
	}
	return nil
}

func runWigImport(args []string) error {
	fs := flag.NewFlagSet("wig import", flag.ExitOnError)
	src := fs.String("src", "", "Input .glb or .obj hair mesh")
	id := fs.String("id", "", "Catalog ID (e.g. ranger-shag)")
	label := fs.String("label", "", "Human-readable label")
	tags := fs.String("tags", "", "Comma-separated tags")
	scale := fs.Float64("scale", 1.0, "Scale multiplier")
	yOff := fs.Float64("y-offset", 0.0, "Vertical head-height offset")
	zOff := fs.Float64("z-offset", 0.0, "Front/back head-depth offset")
	yawDeg := fs.Float64("yaw-deg", 0.0, "Yaw rotation in degrees so mesh faces +Z")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	if *src == "" || *id == "" {
		return fmt.Errorf("wig import requires --src <mesh.glb|obj> and --id <catalog-id>")
	}
	script := filepath.Join(findRepoRoot(), "workers", "py", "vdtm_math", "import_wig.py")
	cmdArgs := []string{
		script,
		"--src", *src,
		"--id", *id,
		"--scale", fmt.Sprintf("%.4f", *scale),
		"--y-offset", fmt.Sprintf("%.4f", *yOff),
		"--z-offset", fmt.Sprintf("%.4f", *zOff),
		"--yaw-deg", fmt.Sprintf("%.2f", *yawDeg),
	}
	if *label != "" {
		cmdArgs = append(cmdArgs, "--label", *label)
	}
	if *tags != "" {
		cmdArgs = append(cmdArgs, "--tags", *tags)
	}
	cmd := exec.Command("python3", cmdArgs...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("import_wig.py failed: %v\n%s", err, string(out))
	}
	if *asJSON {
		fmt.Print(string(out))
		return nil
	}
	fmt.Printf("Imported wig %q -> %s\n", *id, strings.TrimSpace(string(out)))
	return nil
}

func runWigGenerate(args []string) error {
	fs := flag.NewFlagSet("wig generate", flag.ExitOnError)
	id := fs.String("id", "", "Catalog ID (e.g. ranger-shag)")
	prompt := fs.String("prompt", "", "Hairstyle description for isolated wig concept")
	imagePath := fs.String("image", "", "Optional existing isolated wig concept PNG (skips T2I)")
	label := fs.String("label", "", "Human-readable label")
	tags := fs.String("tags", "", "Comma-separated tags")
	seed := fs.Int64("seed", 42071, "Random seed")
	comfyURL := fs.String("comfy-url", "http://192.168.1.20:8188", "ComfyUI server URL")
	faces := fs.Int("faces", 4500, "Target triangle count after decimation")
	yawDeg := fs.Float64("yaw-deg", 0.0, "Yaw rotation in degrees so mesh faces +Z")
	scale := fs.Float64("scale", 1.0, "Scale multiplier")
	yOff := fs.Float64("y-offset", 0.0, "Vertical head-height offset")
	zOff := fs.Float64("z-offset", 0.0, "Front/back head-depth offset")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	if *id == "" {
		return fmt.Errorf("wig generate requires --id <catalog-id>")
	}
	if *imagePath == "" && strings.TrimSpace(*prompt) == "" {
		return fmt.Errorf("wig generate requires either --prompt or --image")
	}

	wigsDir := resolveWigsDir()
	srcDir := filepath.Join(wigsDir, "sources")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	client := comfy.NewClient(*comfyURL)

	conceptPath := filepath.Join(srcDir, *id+".png")
	if *imagePath != "" {
		conceptPath = *imagePath
	} else {
		fmt.Fprintf(os.Stderr, "[wig] generating isolated wig concept via Z-Image Turbo (seed=%d)...\n", *seed)
		gConcept := comfy.BuildWigConceptGraph(*prompt, *seed)
		if _, err := client.RunGraph(ctx, gConcept, conceptPath); err != nil {
			return fmt.Errorf("wig concept generation failed: %w", err)
		}
	}

	// Cut out background so Hunyuan3D sees ONLY the isolated hair silhouette
	cutPath := filepath.Join(srcDir, *id+"_cutout.png")
	if im, err := imgops.ReadPNG(conceptPath); err == nil {
		cut := imgops.Despeckle(imgops.FloodCutout(im, 20), 2)
		_ = imgops.WritePNG(cutPath, cut)
	} else {
		cutPath = conceptPath
	}

	fmt.Fprintf(os.Stderr, "[wig] uploading %s to ComfyUI and running Hunyuan3D 2.1 (%d faces)...\n", filepath.Base(cutPath), *faces)
	upName, err := client.UploadImage(ctx, cutPath, 3)
	if err != nil {
		return fmt.Errorf("upload wig concept failed: %w", err)
	}
	hOpts := comfy.DefaultHunyuan3DOptions(*seed)
	hOpts.TargetFaces = *faces
	g3d := comfy.BuildHunyuan3DImageToMeshGraph(upName, hOpts)
	pid, err := client.QueuePrompt(ctx, g3d)
	if err != nil {
		return fmt.Errorf("queue Hunyuan3D failed: %w", err)
	}
	outs, err := client.WaitForOutputs(ctx, pid)
	if err != nil {
		return fmt.Errorf("Hunyuan3D execution failed: %w", err)
	}
	var glbOut *comfy.OutputImage
	for i := range outs {
		if strings.HasSuffix(strings.ToLower(outs[i].Filename), ".glb") {
			glbOut = &outs[i]
			break
		}
	}
	if glbOut == nil && len(outs) > 0 {
		glbOut = &outs[0]
	}
	if glbOut == nil {
		return fmt.Errorf("Hunyuan3D prompt %s produced no GLB output", pid)
	}

	rawGLB := filepath.Join(srcDir, *id+".glb")
	if err := client.DownloadImage(ctx, *glbOut, rawGLB); err != nil {
		return fmt.Errorf("download wig GLB failed: %w", err)
	}

	fmt.Fprintf(os.Stderr, "[wig] importing %s into %s/%s.wig.json...\n", rawGLB, wigsDir, *id)
	importArgs := []string{
		"--src", rawGLB,
		"--id", *id,
		"--scale", fmt.Sprintf("%.4f", *scale),
		"--y-offset", fmt.Sprintf("%.4f", *yOff),
		"--z-offset", fmt.Sprintf("%.4f", *zOff),
		"--yaw-deg", fmt.Sprintf("%.2f", *yawDeg),
	}
	if *label != "" {
		importArgs = append(importArgs, "--label", *label)
	}
	if *tags != "" {
		importArgs = append(importArgs, "--tags", *tags)
	}
	if *asJSON {
		importArgs = append(importArgs, "--json")
	}
	return runWigImport(importArgs)
}

func runWigToCards(args []string) error {
	fs := flag.NewFlagSet("wig to-cards", flag.ExitOnError)
	inPath := fs.String("in", "", "Input sculpted wig GLB path")
	outPath := fs.String("out", "", "Output hair-cards GLB path")
	metaPath := fs.String("meta", "", "Optional source wardrobe JSON metadata to clone fit/attach settings")
	outMeta := fs.String("out-meta", "", "Optional output wardrobe piece JSON metadata path")
	atlasOut := fs.String("atlas-out", "", "Optional path to save procedural 4-column RGBA hair-card atlas PNG")
	normalOut := fs.String("normal-out", "", "Optional path to save tangent-space normal atlas PNG")
	strands := fs.Int("strands", 156, "Number of geodesic guide strands to trace")
	segments := fs.Int("segments", 9, "Lengthwise segments per hair card")
	profile := fs.String("profile", "v-lock", "Card cross-section profile (v-lock|flat)")
	widthScale := fs.Float64("width-scale", 1.0, "Card width multiplier")
	atlasSize := fs.Int("atlas-size", 512, "Procedural hair-card atlas resolution in pixels")
	noUnderCap := fs.Bool("no-under-cap", false, "Omit opaque root-shadowed inner scalp under-cap")
	alphaCutoff := fs.Float64("alpha-cutoff", 0.42, "glTF alphaMode MASK cutoff (0..1)")
	seed := fs.Int("seed", 11827, "Deterministic PRNG seed")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	if *inPath == "" || *outPath == "" {
		return fmt.Errorf("both --in and --out are required")
	}
	// Auto-detect adjacent <stem>.json wardrobe metadata when --meta is omitted
	srcMeta := *metaPath
	if srcMeta == "" {
		cand := strings.TrimSuffix(*inPath, filepath.Ext(*inPath)) + ".json"
		if _, err := os.Stat(cand); err == nil {
			srcMeta = cand
		}
	}

	repoRoot := findRepoRoot()
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	rpcParams := map[string]any{
		"in":          *inPath,
		"out":         *outPath,
		"strands":     *strands,
		"segments":    *segments,
		"profile":     *profile,
		"widthScale":  *widthScale,
		"atlasSize":   *atlasSize,
		"underCap":    !*noUnderCap,
		"alphaCutoff": *alphaCutoff,
		"seed":        *seed,
	}
	if srcMeta != "" {
		rpcParams["meta"] = srcMeta
	}
	if *outMeta != "" {
		rpcParams["outMeta"] = *outMeta
	}
	if *atlasOut != "" {
		rpcParams["atlasOut"] = *atlasOut
	}
	if *normalOut != "" {
		rpcParams["normalOut"] = *normalOut
	}

	var out map[string]any
	if err := worker.Call(ctx, "parahuman.wig_to_cards", rpcParams, &out); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(out)
	}
	stats, _ := out["stats"].(map[string]any)
	fmt.Printf("Baked hair cards (%v) -> %s\n", out["profile"], out["out"])
	if stats != nil {
		fmt.Printf("  Input: %v tris -> Output: %v tris (%v strands, %v card tris + %v cap tris, %v bytes)\n",
			stats["inputTris"], stats["totalTris"], stats["guideStrands"], stats["cardTris"], stats["underCapTris"], stats["glbBytes"])
	}
	if a, ok := out["atlasOut"].(string); ok && a != "" {
		fmt.Printf("  Atlas: %s\n", a)
	}
	if m, ok := out["outMeta"].(string); ok && m != "" {
		fmt.Printf("  Meta:  %s\n", m)
	}
	return nil
}
