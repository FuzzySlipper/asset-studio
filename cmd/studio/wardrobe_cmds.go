package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/wardrobe"
)

func runWardrobe(args []string) error {
	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println("Usage: studio wardrobe <list|import|generate|apply|validate|audit-wigs> [flags]")
		fmt.Println("  Slots: " + strings.Join(wardrobe.ValidSlots, ", "))
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list":
		return runWardrobeList(rest)
	case "import":
		return runWardrobeImport(rest)
	case "generate":
		return runWardrobeGenerate(rest)
	case "apply":
		return runWardrobeApply(rest)
	case "validate":
		return runWardrobeValidate(rest)
	case "audit-wigs":
		return runWardrobeAuditWigs(rest)
	default:
		return fmt.Errorf("unknown wardrobe subcommand %q (want list, import, generate, apply, validate, or audit-wigs)", sub)
	}
}

type stringSliceFlag []string

func (s *stringSliceFlag) String() string { return strings.Join(*s, ",") }
func (s *stringSliceFlag) Set(v string) error {
	for _, part := range strings.Split(v, ",") {
		part = strings.TrimSpace(part)
		if part != "" {
			*s = append(*s, part)
		}
	}
	return nil
}

func runWardrobeList(args []string) error {
	fs := flag.NewFlagSet("wardrobe list", flag.ExitOnError)
	slot := fs.String("slot", "", "Optional slot filter (built-in or custom product slot)")
	wardrobeDir := fs.String("wardrobe-dir", "", "Base wardrobe directory (defaults to packages/parahuman-data/wardrobe)")
	var overlays stringSliceFlag
	fs.Var(&overlays, "overlay", "Optional product overlay wardrobe directory (repeatable, later wins)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	if *slot != "" && !wardrobe.IsValidSlot(*slot) {
		return fmt.Errorf("invalid wardrobe slot %q (must be lowercase slug)", *slot)
	}
	wDir := *wardrobeDir
	if wDir == "" {
		wDir = wardrobe.ResolveDir(findRepoRoot())
	}
	dirs := append([]string{wDir}, overlays...)
	idx, err := wardrobe.LoadMergedIndex(dirs...)
	if err != nil {
		return err
	}
	idx.Pieces = wardrobe.FilterBySlot(idx.Pieces, *slot)
	if *asJSON {
		return writeJSON(idx)
	}
	fmt.Printf("Parahuman Wardrobe Library (%s): %d pieces\n", wDir, len(idx.Pieces))
	for _, p := range idx.Pieces {
		fmt.Printf("  - %-10s %-20s  %5d tris  %3d UV isl  %6.1f KB  [%s]  %s\n",
			p.Slot, p.ID, p.Tris, p.UVIslands, float64(p.GLBBytes)/1024.0, p.Source, p.Label)
	}
	return nil
}

func parseOptFloatFlag(s string) (*float64, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, nil
	}
	var v float64
	if _, err := fmt.Sscanf(s, "%f", &v); err != nil {
		return nil, fmt.Errorf("invalid float %q", s)
	}
	return &v, nil
}

func runWardrobeImport(args []string) error {
	fs := flag.NewFlagSet("wardrobe import", flag.ExitOnError)
	src := fs.String("src", "", "Source .glb/.gltf/.obj mesh")
	slot := fs.String("slot", "", "Slot name (e.g. boots, pauldrons, bracers, belt, helmet, hat, horns, hair, beard, neck, pack, satchel, bandolier, wings, tail, or custom slug)")
	id := fs.String("id", "", "Catalog ID (e.g. riding-cuffed)")
	wardrobeDir := fs.String("wardrobe-dir", "", "Target wardrobe directory (defaults to packages/parahuman-data/wardrobe; point at a product overlay dir to author product-local pieces)")
	label := fs.String("label", "", "Human-readable label")
	tags := fs.String("tags", "", "Comma-separated tags")
	source := fs.String("source", "manual", "Provenance tag (blip3d-text, blip3d-image, meshy, tripo, manual)")
	prompt := fs.String("prompt", "", "Optional generation prompt")
	tris := fs.Int("tris", 0, "Target triangle count (0 = slot default)")
	voxel := fs.Float64("voxel-size", 0, "Voxel remesh size relative to max extent (0 = slot default)")
	uvAngle := fs.Float64("uv-angle", 78.0, "Smart UV Project angle limit in degrees")
	texSize := fs.Int("tex-size", 1024, "Baked standalone albedo resolution")
	noRemesh := fs.Bool("no-remesh", false, "Skip watertight voxel remesh (already-clean mesh)")
	noBake := fs.Bool("no-bake", false, "Skip Cycles EMIT base-color bake")
	rotX := fs.String("rot-x", "", "Optional canonical X rotation in degrees")
	rotY := fs.String("rot-y", "", "Optional canonical Y rotation in degrees")
	rotZ := fs.String("rot-z", "", "Optional canonical Z rotation in degrees")
	offX := fs.String("offset-x", "", "Optional X fit offset in metres")
	offY := fs.String("offset-y", "", "Optional Y fit offset in metres")
	offZ := fs.String("offset-z", "", "Optional Z fit offset in metres")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	if *src == "" || *slot == "" || *id == "" {
		return fmt.Errorf("wardrobe import requires --src <mesh.glb|obj> --slot <slot> --id <id>")
	}
	opts := wardrobe.ImportOptions{
		RepoRoot:    findRepoRoot(),
		WardrobeDir: *wardrobeDir,
		SrcPath:     *src,
		Slot:       *slot,
		ID:         *id,
		Label:      *label,
		Tags:       *tags,
		Source:     *source,
		Prompt:     *prompt,
		TargetTris: *tris,
		VoxelSize:  *voxel,
		UVAngle:    *uvAngle,
		TexSize:    *texSize,
		NoRemesh:   *noRemesh,
		NoBake:     *noBake,
	}
	var err error
	if opts.RotX, err = parseOptFloatFlag(*rotX); err != nil {
		return err
	}
	if opts.RotY, err = parseOptFloatFlag(*rotY); err != nil {
		return err
	}
	if opts.RotZ, err = parseOptFloatFlag(*rotZ); err != nil {
		return err
	}
	if opts.OffsetX, err = parseOptFloatFlag(*offX); err != nil {
		return err
	}
	if opts.OffsetY, err = parseOptFloatFlag(*offY); err != nil {
		return err
	}
	if opts.OffsetZ, err = parseOptFloatFlag(*offZ); err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	res, err := wardrobe.Import(ctx, opts)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(res)
	}
	fmt.Printf("Imported wardrobe %s/%s (%v tris, %v UV islands) -> %v\n", *slot, *id, res["tris"], res["uvIslands"], res["file"])
	if wf, ok := res["wigFit"].(*wardrobe.WigAuditResult); ok && wf != nil {
		printWigAuditLine(*wf)
	}
	return nil
}

func runWardrobeGenerate(args []string) error {
	fs := flag.NewFlagSet("wardrobe generate", flag.ExitOnError)
	slot := fs.String("slot", "", "Slot name (built-in or custom product slug)")
	id := fs.String("id", "", "Catalog ID (e.g. riding-cuffed)")
	wardrobeDir := fs.String("wardrobe-dir", "", "Target wardrobe directory (defaults to packages/parahuman-data/wardrobe)")
	backend := fs.String("backend", "blip3d", "Local 3D backend: blip3d (default), pixal3d-mv (hollow PBR), or hunyuan-mv (fast crisp shape)")
	prompt := fs.String("prompt", "", "Text prompt (used by blip3d; for multi-image label '<Picture 1> is front, <Picture 2> is side...')")
	images := fs.String("image", "", "Comma-separated 1-4 cutouts (for pixal3d-mv/hunyuan-mv mapped to front,left,back,right)")
	front := fs.String("front", "", "Explicit front-view cutout PNG (optional alternative to --image)")
	left := fs.String("left", "", "Explicit left-profile cutout PNG")
	back := fs.String("back", "", "Explicit back-view cutout PNG")
	right := fs.String("right", "", "Explicit right-profile cutout PNG")
	mirrorSide := fs.Bool("mirror-side", false, "For pixal3d-mv/hunyuan-mv: horizontally mirror --left into --right if --right is omitted")
	label := fs.String("label", "", "Human-readable label")
	tags := fs.String("tags", "", "Comma-separated tags")
	seed := fs.Int64("seed", 42, "Random seed")
	comfyURL := fs.String("comfy-url", "http://192.168.1.20:8188", "ComfyUI server URL")
	tris := fs.Int("tris", 0, "Target triangle count after decimation (0 = slot default)")
	uvAngle := fs.Float64("uv-angle", 78.0, "Smart UV Project angle limit in degrees")
	noRemesh := fs.Bool("no-remesh", false, "Skip Blender voxel remesh (auto-enabled for pixal3d-mv/hunyuan-mv)")
	noBake := fs.Bool("no-bake", false, "Skip Cycles EMIT albedo bake (auto-enabled for shape-only hunyuan-mv)")
	rotX := fs.String("rot-x", "", "Optional canonical X rotation in degrees")
	rotY := fs.String("rot-y", "", "Optional canonical Y rotation in degrees")
	rotZ := fs.String("rot-z", "", "Optional canonical Z rotation in degrees")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	if *slot == "" || *id == "" {
		return fmt.Errorf("wardrobe generate requires --slot <slot> --id <id>")
	}
	if !wardrobe.IsValidBackend(*backend) {
		return fmt.Errorf("unknown backend %q (valid: %s)", *backend, strings.Join(wardrobe.ValidBackends, ", "))
	}
	var imgList []string
	if strings.TrimSpace(*images) != "" {
		for _, p := range strings.Split(*images, ",") {
			p = strings.TrimSpace(p)
			if p != "" {
				imgList = append(imgList, p)
			}
		}
	}
	hasAnyImg := len(imgList) > 0 || *front != "" || *left != "" || *back != "" || *right != ""
	if *backend == "blip3d" && strings.TrimSpace(*prompt) == "" && !hasAnyImg {
		return fmt.Errorf("wardrobe generate (blip3d) requires --prompt and/or --image")
	}
	if *backend != "blip3d" && !hasAnyImg {
		return fmt.Errorf("wardrobe generate (%s) requires views via --front/--left/--back/--right or --image", *backend)
	}

	opts := wardrobe.GenerateOptions{
		ImportOptions: wardrobe.ImportOptions{
			RepoRoot:    findRepoRoot(),
			WardrobeDir: *wardrobeDir,
			Slot:        *slot,
			ID:         *id,
			Label:      *label,
			Tags:       *tags,
			Prompt:     *prompt,
			TargetTris: *tris,
			UVAngle:    *uvAngle,
			NoRemesh:   *noRemesh,
			NoBake:     *noBake,
		},
		Backend:    *backend,
		ComfyURL:   *comfyURL,
		Seed:       *seed,
		ImagePaths: imgList,
		FrontImage: *front,
		LeftImage:  *left,
		BackImage:  *back,
		RightImage: *right,
		MirrorSide: *mirrorSide,
	}
	var err error
	if opts.RotX, err = parseOptFloatFlag(*rotX); err != nil {
		return err
	}
	if opts.RotY, err = parseOptFloatFlag(*rotY); err != nil {
		return err
	}
	if opts.RotZ, err = parseOptFloatFlag(*rotZ); err != nil {
		return err
	}

	mvCount := wardrobe.ResolveMultiviewSet(opts).NonEmptyCount()
	fmt.Fprintf(os.Stderr, "[wardrobe] generating %s/%s via %s on %s (seed=%d, views=%d)...\n", *slot, *id, *backend, *comfyURL, *seed, mvCount)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	res, err := wardrobe.Generate(ctx, opts)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(res)
	}
	fmt.Printf("Generated & imported wardrobe %s/%s [%s] (%v tris, %v UV islands) -> %v\n", *slot, *id, *backend, res["tris"], res["uvIslands"], res["file"])
	return nil
}

func runWardrobeApply(args []string) error {
	// Support `studio wardrobe apply <asset-dir> [flags]` OR `[flags] <asset-dir>`
	var assetArg string
	var flagArgs []string
	for i := 0; i < len(args); i++ {
		if !strings.HasPrefix(args[i], "-") && assetArg == "" {
			assetArg = args[i]
			continue
		}
		flagArgs = append(flagArgs, args[i])
	}
	fs := flag.NewFlagSet("wardrobe apply", flag.ExitOnError)
	boots := fs.String("boots", "", "Boots piece ID (e.g. riding-cuffed)")
	pauldrons := fs.String("pauldrons", "", "Pauldrons piece ID (e.g. scout-3plate)")
	bracers := fs.String("bracers", "", "Bracers piece ID")
	belt := fs.String("belt", "", "Belt piece ID")
	helmet := fs.String("helmet", "", "Helmet piece ID")
	hat := fs.String("hat", "", "Hat piece ID (keeps hair visible via hairPolicy)")
	horns := fs.String("horns", "", "Horns piece ID (head-anchored, keeps hair visible)")
	hair := fs.String("hair", "", "Hair wig piece ID")
	beard := fs.String("beard", "", "Sculpted beard piece ID")
	neck := fs.String("neck", "", "Neckwear piece ID (kerchief, cravat, scarf)")
	pack := fs.String("pack", "", "Back pack / rucksack piece ID")
	satchel := fs.String("satchel", "", "Hip satchel piece ID")
	bandolier := fs.String("bandolier", "", "Bandolier / chest strap piece ID")
	wings := fs.String("wings", "", "Wings piece ID (chest/upper-back anchored)")
	tail := fs.String("tail", "", "Tail piece ID (hips/lower-back anchored)")
	wardrobeDir := fs.String("wardrobe-dir", "", "Base wardrobe directory")
	var overlays stringSliceFlag
	fs.Var(&overlays, "overlay", "Optional product overlay wardrobe directory (repeatable, later wins)")
	var extraSlots stringSliceFlag
	fs.Var(&extraSlots, "slot", "Custom slot assignment in <slot>=<id> form (repeatable)")
	proof := fs.Bool("proof", false, "Render orbit/vdtm/wardrobe_fit_proof.png")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flagArgs)

	if assetArg == "" && fs.NArg() > 0 {
		assetArg = fs.Arg(0)
	}
	if assetArg == "" {
		return fmt.Errorf("wardrobe apply requires <asset-dir>")
	}
	absAsset, err := filepath.Abs(assetArg)
	if err != nil {
		return err
	}
	slots := map[string]string{}
	if *boots != "" {
		slots["boots"] = *boots
	}
	if *pauldrons != "" {
		slots["pauldrons"] = *pauldrons
	}
	if *bracers != "" {
		slots["bracers"] = *bracers
	}
	if *belt != "" {
		slots["belt"] = *belt
	}
	if *helmet != "" {
		slots["helmet"] = *helmet
	}
	if *hat != "" {
		slots["hat"] = *hat
	}
	if *horns != "" {
		slots["horns"] = *horns
	}
	if *hair != "" {
		slots["hair"] = *hair
	}
	if *beard != "" {
		slots["beard"] = *beard
	}
	if *neck != "" {
		slots["neck"] = *neck
	}
	if *pack != "" {
		slots["pack"] = *pack
	}
	if *satchel != "" {
		slots["satchel"] = *satchel
	}
	if *bandolier != "" {
		slots["bandolier"] = *bandolier
	}
	if *wings != "" {
		slots["wings"] = *wings
	}
	if *tail != "" {
		slots["tail"] = *tail
	}
	for _, kv := range extraSlots {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || strings.TrimSpace(k) == "" || strings.TrimSpace(v) == "" {
			return fmt.Errorf("invalid --slot %q (want <slot>=<id>)", kv)
		}
		slots[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	res, err := wardrobe.Apply(ctx, wardrobe.ApplyOptions{
		RepoRoot:    findRepoRoot(),
		WardrobeDir: *wardrobeDir,
		OverlayDirs: overlays,
		AssetDir:    absAsset,
		Slots:       slots,
		RenderProof: *proof,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(res)
	}
	fmt.Printf("Applied wardrobe to %s: tris=%v glbBytes=%v applied=%v\n", assetArg, res["tris"], res["glbBytes"], res["applied"])
	return nil
}

func runWardrobeValidate(args []string) error {
	fs := flag.NewFlagSet("wardrobe validate", flag.ExitOnError)
	slot := fs.String("slot", "", "Slot: boots, pauldrons, bracers, belt, helmet, or hair")
	id := fs.String("id", "", "Catalog ID (e.g. riding-cuffed)")
	all := fs.Bool("all", false, "Validate every piece in the wardrobe catalog")
	refAsset := fs.String("asset", "", "Reference character asset dir (default: workspace/characters/vdtm_smoke_ranger)")
	outPNG := fs.String("out", "", "Optional output path for visual alignment audit PNG")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	if !*all && (*slot == "" || *id == "") {
		return fmt.Errorf("wardrobe validate requires --slot <slot> --id <id> or --all")
	}
	var absRef string
	if *refAsset != "" {
		var err error
		absRef, err = filepath.Abs(*refAsset)
		if err != nil {
			return err
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	res, err := wardrobe.Validate(ctx, wardrobe.ValidateOptions{
		RepoRoot:    findRepoRoot(),
		RefAssetDir: absRef,
		Slot:        *slot,
		ID:          *id,
		All:         *all,
		OutPNG:      *outPNG,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		if err := writeJSON(res); err != nil {
			return err
		}
		if ok, _ := res["ok"].(bool); !ok {
			return fmt.Errorf("one or more wardrobe validation gates failed")
		}
		return nil
	}

	printOne := func(r map[string]any) {
		status := "PASS"
		if ok, _ := r["ok"].(bool); !ok {
			status = "FAIL"
		}
		fmt.Printf("[%s] %s/%s  audit=%s\n", status, r["slot"], r["id"], r["auditPng"])
		if gates, ok := r["gates"].([]any); ok {
			for _, gAny := range gates {
				g, _ := gAny.(map[string]any)
				mark := "✓"
				if gp, _ := g["pass"].(bool); !gp {
					mark = "✗"
				}
				fmt.Printf("   %s %-18s %-28s (%s)\n", mark, g["gate"], g["value"], g["threshold"])
			}
		}
	}

	if results, ok := res["results"].([]any); ok {
		for _, rAny := range results {
			if rm, ok := rAny.(map[string]any); ok {
				printOne(rm)
			}
		}
	} else {
		printOne(res)
	}
	if ok, _ := res["ok"].(bool); !ok {
		return fmt.Errorf("one or more wardrobe validation gates failed")
	}
	return nil
}

func printWigAuditLine(r wardrobe.WigAuditResult) {
	tag := "OK  "
	if !r.OK {
		tag = "WARN"
	}
	fmt.Printf("  [%s] %-32s M(cone=%.2f lift=%+.1fmm depth=%.2f fore=%+.1fmm back=%.1fmm) F(cone=%.2f lift=%+.1fmm depth=%.2f fore=%+.1fmm back=%.1fmm)",
		tag, r.ID,
		r.Male.ConeR, r.Male.LiftMm, r.Male.DepthR, r.Male.ForeOverhangMm, r.Male.BackBulgeMm,
		r.Female.ConeR, r.Female.LiftMm, r.Female.DepthR, r.Female.ForeOverhangMm, r.Female.BackBulgeMm,
	)
	if len(r.Flags) > 0 {
		fmt.Printf("  flags=%s", strings.Join(r.Flags, ","))
	}
	fmt.Println()
	if r.SuggestedFit != nil {
		fmt.Printf("         -> suggested fit: scaleMult=[%.3f, %.3f, %.3f] offsetM=[%.4f, %.4f, %.4f]\n",
			r.SuggestedFit.ScaleMult[0], r.SuggestedFit.ScaleMult[1], r.SuggestedFit.ScaleMult[2],
			r.SuggestedFit.OffsetM[0], r.SuggestedFit.OffsetM[1], r.SuggestedFit.OffsetM[2],
		)
	}
}

func runWardrobeAuditWigs(args []string) error {
	fs := flag.NewFlagSet("wardrobe audit-wigs", flag.ExitOnError)
	wardrobeDir := fs.String("wardrobe-dir", "", "Wardrobe directory containing hair/ (defaults to packages/parahuman-data/wardrobe)")
	id := fs.String("id", "", "Optional single wig ID to audit")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	strict := fs.Bool("strict", false, "Exit non-zero if any wig is flagged")
	_ = fs.Parse(args)

	wDir := *wardrobeDir
	if wDir == "" {
		wDir = wardrobe.ResolveDir(findRepoRoot())
	}
	summary, err := wardrobe.AuditWigs(wDir, *id)
	if err != nil {
		return err
	}
	if *asJSON {
		if err := writeJSON(summary); err != nil {
			return err
		}
		if *strict && !summary.OK {
			return fmt.Errorf("%d of %d wigs flagged", summary.Flagged, summary.Total)
		}
		return nil
	}
	fmt.Printf("Wig Cranial Silhouette Audit (%s): %d/%d OK (%d flagged)\n", wDir, summary.Passed, summary.Total, summary.Flagged)
	for _, r := range summary.Results {
		printWigAuditLine(r)
	}
	if *strict && !summary.OK {
		return fmt.Errorf("%d of %d wigs flagged", summary.Flagged, summary.Total)
	}
	return nil
}
