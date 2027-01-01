package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/catalog"
	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/embedsync"
	"github.com/FuzzySlipper/asset-studio/internal/feed"
	"github.com/FuzzySlipper/asset-studio/internal/parahumansync"
	"github.com/FuzzySlipper/asset-studio/internal/server"
	"github.com/FuzzySlipper/asset-studio/internal/store"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

const version = "0.1.0-dev"

// defaultRepoRoot is optionally baked in at install time via:
//
//	go build -ldflags "-X main.defaultRepoRoot=/path/to/asset-studio" ./cmd/studio
var defaultRepoRoot = ""

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}

	cmd := os.Args[1]
	args := os.Args[2:]

	var err error
	switch cmd {
	case "version", "--version", "-v":
		err = runVersion(args)
	case "serve":
		err = runServe(args)
	case "catalog":
		err = runCatalog(args)
	case "review":
		err = runReview(args)
	case "concept":
		err = runConcept(args)
	case "feed":
		err = runFeed(args)
	case "export-embed":
		err = runExportEmbed(args)
	case "export-parahuman-data":
		err = runExportParahumanData(args)
	case "parahuman":
		err = runParahuman(args)
	case "parabot":
		err = runParabot(args)
	case "paracritter":
		err = runParacritter(args)
	case "motion":
		err = runMotion(args)
	case "voxel", "voxel-kit":
		err = runVoxelKit(args)
	case "pipeline":
		err = runPipeline(args)
	case "texture":
		err = runTexture(args)
	case "splat":
		err = runSplat(args)
	case "vdtm":
		err = runVDTM(args)
	case "glb":
		err = runGLB(args)
	case "imgops":
		err = runImgOps(args)
	case "fx":
		err = runFx(args)
	case "wig":
		err = runWig(args)
	case "wardrobe":
		err = runWardrobe(args)
	case "style":
		err = runStyle(args)
	case "icon":
		err = runIcon(args)
	case "portrait":
		err = runPortrait(args)
	case "attachment":
		err = runAttachment(args)
	case "comfy":
		err = runComfy(args)
	case "imggen":
		err = runImageGen(args)
	case "doc":
		err = runDoc(args)
	case "task":
		err = runTask(args)
	case "handoff":
		err = runHandoff(args)
	case "crew":
		err = runCrew(args)
	case "guide":
		err = runGuide(args)
	case "mcp":
		err = runMCP(args)
	case "help", "-h", "--help":
		printUsage()
		return
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n", cmd)
		printUsage()
		os.Exit(2)
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "studio %s: %v\n", cmd, err)
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Println(`Asset Studio CLI

Usage:
  studio <command> [flags]

Commands:
  serve          Start the dual-mode Asset Studio HTTP server (single project or --hub)
  catalog        Inspect project catalog, coverage audit, and provenance (--json)
  review         Create/show Hub review batches, or query/export project SQLite reviews (--json)
  feed           Send proof images/videos/batches to Asset Studio Hub (/feed)
  export-embed           Sync standalone zero-server Web Component bundles to a consumer directory
  export-parahuman-data  Export versioned parahuman-data/1 runtime packs, bone-map, and catalogs (--json)
  parahuman      Author characters or curate and export a project's baked body library (--json)
  parabot        List/compile sand3d parts, assemble, export GLB+clips, and validate modular bots/bugs (--json)
  paracritter    Adopt, audit, and convert foreign-rigged creatures onto creature-v1 (--json)
  motion         Author range-limited motions on a Parahuman: describe, validate, bake, preview (--json)
  voxel          Check, convert, export (GLB, prop_shapes) and render voxel models, kits and surface reliefs (--json)
  pipeline       Inspect, discover, and adopt universal pipeline.json DAGs (--json)
  texture        View-space texture editing & non-destructive replayable edit stack (--json)
  splat          Run & inspect the canonical Selective Hybrid splat pipeline, status, checks, and repair tools (--json)
  vdtm           Inspect .rvdtm v1 binary containers (--json)
  glb            Inspect binary glTF 2.0 (.glb) meshes, skins, and clips (--json)
  imgops         Native Go 2D image ops: cutout, tight-union sheet, montage, batch-expand
  fx             Author, validate, flag, pick drafts, and rebuild source/fx/* workspaces (--json)
  wig            Manage & generate shared Parahuman reference wigs (list, import, generate)
  wardrobe       Manage, generate (BLIP-3D), decimate, and fit reusable wardrobe pieces (list, import, generate, apply)
  style          Inspect, validate, initialize, and drift-audit style.json (--json)
  icon           Initialize icon specs and audit 24px-48px readability (--json)
  portrait       Crop portraits and generate hurt/critical/dead/guarding/poisoned states
  attachment     List and validate socket attachment records (--json)
  comfy          Submit ComfyUI workflows, upload refs, and download outputs (--json)
  imggen         Manage versioned ComfyUI workflows, style prompts, image links, runs & LoRA training (--json)
  doc            Browse, grep, section-read, edit, lint, and inspect taxonomy on project Markdown wikis/docs (--json)
  task           Manage project SQLite tasks, milestones, dependencies, Studio links & optional reviews (--json)
  handoff        Read or update the project's pinned Markdown handoff / focus scratchpad (--json)
  crew           Inspect the project's linked crew-board board & thread IDs/URLs (info|thread|board, --json)
  guide          Progressive discovery guide to Asset Studio CLI domains, playbooks & Hub projects (--json)
  mcp            Run the lightweight stdio MCP server exposing the single studio_guide discovery tool
  version        Print studio CLI version`)
}

func runVersion(args []string) error {
	fs := flag.NewFlagSet("version", flag.ExitOnError)
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)
	if *asJSON {
		return writeJSON(map[string]any{"name": "asset-studio", "version": version})
	}
	fmt.Printf("asset-studio %s\n", version)
	return nil
}

func detectLANIP() string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok || ipNet.IP == nil || ipNet.IP.IsLoopback() {
				continue
			}
			if ip4 := ipNet.IP.To4(); ip4 != nil {
				return ip4.String()
			}
		}
	}
	return ""
}

func runServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	host := fs.String("host", "127.0.0.1", "Bind host (use 0.0.0.0 for LAN)")
	port := fs.Int("port", 7860, "HTTP port")
	hubFile := fs.String("hub", "", "Multi-project hub.json file")
	devWeb := fs.String("dev-web", "", "Optional directory override instead of embedded Studio web UI")
	packsDir := fs.String("parahuman-packs", "", "Path to MPFB2 .aspack directory")
	publicURL := fs.String("public-url", os.Getenv("ASSET_STUDIO_PUBLIC_URL"), "Public base URL for generated review/feed links (defaults to LAN IP when bound to 0.0.0.0)")

	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--host": true, "-host": true,
		"--port": true, "-port": true,
		"--hub": true, "-hub": true,
		"--dev-web": true, "-dev-web": true,
		"--parahuman-packs": true, "-parahuman-packs": true,
		"--public-url": true, "-public-url": true,
	})
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	posArgs = append(posArgs, fs.Args()...)

	var projects []*config.ProjectConfig
	var hubCfg *config.HubConfig
	var absHubFile string
	var err error
	hubMode := false
	if *hubFile != "" {
		absHubFile, _ = filepath.Abs(*hubFile)
		hubCfg, projects, err = config.LoadHubWithConfig(*hubFile)
		hubMode = true
	} else {
		dir := "."
		if len(posArgs) > 0 {
			dir = posArgs[0]
		}
		var proj *config.ProjectConfig
		proj, err = config.LoadProject(dir)
		if err == nil {
			projects = []*config.ProjectConfig{proj}
		}
	}
	if err != nil {
		return err
	}

	pDir := *packsDir
	if pDir == "" {
		cand := filepath.Join(findRepoRoot(), "packages", "parahuman-data", "packs")
		if info, statErr := os.Stat(cand); statErr == nil && info.IsDir() {
			pDir = cand
		}
	}
	pcDir := filepath.Join(findRepoRoot(), "packages", "paracritter-data", "packs")
	if info, statErr := os.Stat(pcDir); statErr != nil || !info.IsDir() {
		pcDir = ""
	}

	pub := strings.TrimRight(strings.TrimSpace(*publicURL), "/")
	if pub == "" && (*host == "0.0.0.0" || *host == "::") {
		if lanIP := detectLANIP(); lanIP != "" {
			pub = fmt.Sprintf("http://%s:%d", lanIP, *port)
		}
	}

	localHost := *host
	if localHost == "0.0.0.0" || localHost == "::" || localHost == "" {
		localHost = "127.0.0.1"
	}
	localAPI := fmt.Sprintf("http://%s:%d", localHost, *port)

	restartCh := make(chan struct{}, 1)
	srv, err := server.New(server.Options{
		Projects:         projects,
		RepoRoot:         findRepoRoot(),
		DevWebDir:        *devWeb,
		ParahumanPacks:   pDir,
		ParacritterPacks: pcDir,
		PublicURL:        pub,
		LocalAPIURL:      localAPI,
		HubMode:          hubMode,
		HubFile:          absHubFile,
		HubConfig:        hubCfg,
		OnRestart: func() {
			select {
			case restartCh <- struct{}{}:
			default:
			}
		},
	})
	if err != nil {
		return err
	}
	closed := false
	closeSrv := func() {
		if !closed {
			closed = true
			srv.Close()
		}
	}
	defer closeSrv()

	addr := fmt.Sprintf("%s:%d", *host, *port)
	httpSrv := &http.Server{
		Addr:              addr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 15 * time.Second,
	}

	restartRequested := false
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		select {
		case <-sigCh:
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = httpSrv.Shutdown(ctx)
		case <-restartCh:
			restartRequested = true
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := httpSrv.Shutdown(ctx); err != nil {
				_ = httpSrv.Close()
			}
		}
	}()

	names := make([]string, len(projects))
	for i, p := range projects {
		names[i] = p.Project
	}
	fmt.Printf("Asset Studio listening on http://%s (projects: %s)\n", addr, strings.Join(names, ", "))
	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		return err
	}
	if restartRequested {
		fmt.Println("Asset Studio restarting...")
		closeSrv()
		return reexecSelf()
	}
	return nil
}

func runCatalog(args []string) error {
	fs := flag.NewFlagSet("catalog", flag.ExitOnError)
	projectDir := fs.String("project", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{"--project": true, "-project": true})
	_ = fs.Parse(flagArgs)
	if len(posArgs) > 0 && *projectDir == "." {
		*projectDir = posArgs[0]
	}

	cfg, err := config.LoadProject(*projectDir)
	if err != nil {
		return err
	}
	snap, err := catalog.NewIndexer(cfg).Build()
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(snap)
	}
	fmt.Printf("Project: %s (%d records across %d categories)\n", snap.Project, len(snap.Records), len(snap.Categories))
	for _, c := range snap.Categories {
		fmt.Printf("  %-18s %4d items  %8.1f KB\n", c.ID, c.Count, float64(c.TotalBytes)/1024.0)
	}
	if len(snap.UnclaimedFiles) > 0 {
		fmt.Printf("Unclaimed runtime files: %d\n", len(snap.UnclaimedFiles))
	}
	if len(snap.Provenance.DanglingPaths) > 0 {
		fmt.Printf("Dangling provenance paths: %d\n", len(snap.Provenance.DanglingPaths))
	}
	return nil
}

func isHelpFlag(s string) bool {
	return s == "-h" || s == "--help" || s == "help"
}

func runReview(args []string) error {
	const usage = "usage: studio review <create|audio|calibrate|show|batches|list|export-ledger> [flags]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	switch sub {
	case "create":
		return runReviewBatchCreate(args[1:])
	case "audio":
		return runReviewAudio(args[1:])
	case "calibrate":
		return runCalibrateSheet(args[1:])
	case "show":
		return runReviewBatchShow(args[1:])
	case "batches":
		return runReviewBatchesList(args[1:])
	case "list", "export-ledger":
		// handled below
	default:
		return fmt.Errorf("unknown review subcommand %q (expected create|audio|calibrate|show|batches|list|export-ledger)", sub)
	}

	fs := flag.NewFlagSet("review "+sub, flag.ExitOnError)
	projectDir := fs.String("project", ".", "Project directory")
	scope := fs.String("scope", "", "Optional scope/category filter")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args[1:])

	cfg, err := config.LoadProject(*projectDir)
	if err != nil {
		return err
	}
	dbPath := cfg.ResolvePath(cfg.Stores.SQLite)
	if _, err := os.Stat(dbPath); os.IsNotExist(err) {
		if sub == "list" {
			if *asJSON {
				return writeJSON(map[string]any{"reviews": []store.Review{}})
			}
			return nil
		}
		return writeJSON(map[string]map[string]string{})
	}
	st, err := store.Open(dbPath, cfg.ResolvePath(cfg.Stores.ConceptImages))
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	if sub == "list" {
		revs, err := st.ListReviews(*scope, nil)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"reviews": revs})
		}
		for _, r := range revs {
			fmt.Printf("%-28s %-10s %-6s %s\n", r.AssetID, r.Status, r.Rating, r.Note)
		}
		return nil
	}
	ledger, err := st.ExportLedger(*scope)
	if err != nil {
		return err
	}
	return writeJSON(ledger)
}

func runFeed(args []string) error {
	const usage = "usage: studio feed <send|publish> [--url HUB_URL] --title TITLE [--note NOTE] [--mode single|side_by_side|swipe] <files...>"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	if args[0] != "publish" && args[0] != "send" {
		return fmt.Errorf("%s", usage)
	}
	fs := flag.NewFlagSet("feed "+args[0], flag.ExitOnError)
	defaultFeed := os.Getenv("ASSET_STUDIO_FEED_URL")
	if defaultFeed == "" {
		defaultFeed = defaultHubURL() + "/api/v1/feed"
	}
	feedURL := fs.String("url", defaultFeed, "Feed URL (defaults to Asset Studio Hub /api/v1/feed)")
	title := fs.String("title", "Asset Proof", "Drop title")
	note := fs.String("note", "", "Optional note")
	mode := fs.String("mode", "single", "View mode (single|side_by_side|swipe)")
	asJSON := fs.Bool("json", false, "Emit JSON output")

	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
		"--url": true, "-url": true,
		"--title": true, "-title": true,
		"--note": true, "-note": true,
		"--mode": true, "-mode": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	resp, err := feed.Publish(context.Background(), feed.PublishRequest{
		FeedURL: *feedURL,
		Title:   *title,
		Note:    *note,
		Mode:    *mode,
		Files:   posArgs,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(resp)
	}
	fmt.Printf("Published %d file(s) to %s (HTTP %d)\n", len(posArgs), *feedURL, resp.Status)
	return nil
}

func runParahuman(args []string) error {
	const usage = "usage: studio parahuman <bodies|presets|inspect|export-glb|export-vdtm|light-copy|fit-ref> [flags]\n  bodies   Select, save and export project-approved bodies (studio parahuman bodies --help)"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	subArgs := args[1:]
	if sub == "bodies" {
		return runBodies(subArgs)
	}
	if sub == "light-copy" {
		return runLightCopy(subArgs)
	}
	repoRoot := findRepoRoot()
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	switch sub {
	case "presets":
		fs := flag.NewFlagSet("parahuman presets", flag.ExitOnError)
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)
		var out map[string]any
		if err := worker.Call(ctx, "parahuman.presets", nil, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		if list, ok := out["presets"].([]any); ok {
			for _, item := range list {
				if m, ok := item.(map[string]any); ok {
					fmt.Printf("%-24s %-10s %s\n", m["id"], m["category"], m["name"])
				}
			}
		}
		return nil

	case "inspect":
		fs := flag.NewFlagSet("parahuman inspect", flag.ExitOnError)
		preset := fs.String("preset", "mpfb-wayfarer", "MPFB2 preset ID")
		quality := fs.String("quality", "low", "Mesh quality (low|medium|high)")
		surface := fs.String("surface", "styled", "Surface mode (stick|mannequin|blockout|styled)")
		pose := fs.String("pose", "portrait", "Pose preset name")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)

		var out map[string]any
		err := worker.Call(ctx, "parahuman.inspect", map[string]any{
			"newCharacter": true,
			"preset":       *preset,
			"quality":      *quality,
			"surface":      *surface,
			"pose":         *pose,
		}, &out)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		fmt.Printf("Preset: %s (%s, %s)\n  Height: %vm | Bones: %v | Verts: %v | Tris: %v\n",
			*preset, *quality, *surface, out["heightM"], out["bones"], out["vertices"], out["triangles"])
		return nil

	case "export-glb":
		fs := flag.NewFlagSet("parahuman export-glb", flag.ExitOnError)
		preset := fs.String("preset", "mpfb-wayfarer", "MPFB2 preset ID")
		quality := fs.String("quality", "medium", "Mesh quality (low|medium|high)")
		surface := fs.String("surface", "mannequin", "Surface mode (stick|mannequin|blockout|styled)")
		pose := fs.String("pose", "portrait", "Pose preset name")
		configJSON := fs.String("config-json", "", "Optional JSON file (e.g. orbit/rusty_human.json or parahuman.json)")
		recipeJSON := fs.String("recipe", "", "Optional parahuman.json recipe path (alias for --config-json)")
		headless := fs.Bool("headless", false, "Hide head/neck skin & head attachments for first-person rigs")
		onlyVisible := fs.Bool("only-visible", false, "Omit hidden meshes from exported GLB (auto-enabled by --headless)")
		triangleBudget := fs.Int("triangle-budget", 0, "Target total dressed GLB triangles, e.g. 20000, 8000 or 3000 (defaults to four skin influences)")
		maxWeights := fs.Int("max-weights", 0, "Optional max bone influences per vertex (e.g. 4 for JOINTS_0/WEIGHTS_0 only)")
		rigProfile := fs.String("rig", "", "Optional target rig profile (ue5-core-82|fp-view-68|ue5-fps-72; empty keeps body basis rig)")
		eyeAnchor := fs.String("eye-anchor", "", "Optional x,y,z rest eye position in metres for --rig fp-view-68")
		outPath := fs.String("out", "", "Output .glb path")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)

		visited := map[string]bool{}
		fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

		if *outPath == "" {
			return fmt.Errorf("--out is required")
		}
		rpcParams := map[string]any{
			"preset":   *preset,
			"quality":  *quality,
			"surface":  *surface,
			"pose":     *pose,
			"out":      *outPath,
			"headless": *headless,
		}
		if strings.TrimSpace(*rigProfile) != "" {
			rpcParams["rig"] = strings.TrimSpace(*rigProfile)
		}
		if strings.TrimSpace(*eyeAnchor) != "" {
			parts := strings.Split(strings.TrimSpace(*eyeAnchor), ",")
			if len(parts) != 3 {
				return fmt.Errorf("--eye-anchor must be x,y,z")
			}
			vec := make([]float64, 3)
			for i, p := range parts {
				v, err := strconv.ParseFloat(strings.TrimSpace(p), 64)
				if err != nil {
					return fmt.Errorf("--eye-anchor: %w", err)
				}
				vec[i] = v
			}
			rpcParams["eyeAnchorM"] = vec
		}
		if visited["only-visible"] {
			rpcParams["onlyVisible"] = *onlyVisible
		} else if *headless {
			rpcParams["onlyVisible"] = true
		}
		if *triangleBudget > 0 {
			rpcParams["triangleBudget"] = *triangleBudget
		}
		if *maxWeights > 0 {
			rpcParams["maxWeights"] = *maxWeights
		}
		cfgFile := *recipeJSON
		if cfgFile == "" {
			cfgFile = *configJSON
		}
		rpcParams["newCharacter"] = cfgFile == ""
		if cfgFile != "" {
			assetDir, err := filepath.Abs(filepath.Dir(cfgFile))
			if err != nil {
				return err
			}
			rpcParams["assetDir"] = assetDir
			raw, err := os.ReadFile(cfgFile)
			if err != nil {
				return fmt.Errorf("read recipe/config %s: %w", cfgFile, err)
			}
			var cfg map[string]any
			if err := json.Unmarshal(raw, &cfg); err != nil {
				return fmt.Errorf("parse recipe/config %s: %w", cfgFile, err)
			}
			if drape, ok := cfg["nedoDrape"]; ok {
				rpcParams["nedoDrape"] = drape
			}
			if fit, ok := cfg["gnmFit"]; ok {
				rpcParams["gnmFit"] = fit
			}
			if p, ok := cfg["preset"].(string); ok && p != "" && !visited["preset"] {
				rpcParams["preset"] = p
			}
			if q, ok := cfg["quality"].(string); ok && q != "" && !visited["quality"] {
				rpcParams["quality"] = q
			}
			if cq, ok := cfg["clothQuality"].(string); ok && cq != "" {
				rpcParams["clothQuality"] = cq
			}
			if g, ok := cfg["gender"].(string); ok && g != "" {
				rpcParams["gender"] = g
			}
			if !visited["surface"] {
				if gs, ok := cfg["guide_surface"].(string); ok && gs != "" {
					rpcParams["surface"] = gs
				} else if s, ok := cfg["surface"].(string); ok && s != "" {
					rpcParams["surface"] = s
				}
			}
			if po, ok := cfg["pose"]; ok && po != nil && !visited["pose"] {
				rpcParams["pose"] = po
			}
			if pr, ok := cfg["params"]; ok && pr != nil {
				rpcParams["params"] = pr
			}
			if hl, ok := cfg["headless"].(bool); ok && hl && !visited["headless"] {
				rpcParams["headless"] = true
				if !visited["only-visible"] {
					rpcParams["onlyVisible"] = true
				}
			}
			if rg, ok := cfg["rig"].(string); ok && rg != "" && !visited["rig"] {
				rpcParams["rig"] = rg
			}
		}
		var out map[string]any
		if err := worker.Call(ctx, "parahuman.export_glb", rpcParams, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		fmt.Printf("Exported Parahuman GLB -> %s (%v bytes, rig=%v, headless=%v, onlyVisible=%v, maxWeights=%v)\n",
			out["out"], out["bytes"], out["rig"], out["headless"], out["onlyVisible"], out["maxWeights"])
		return nil

	case "export-vdtm":
		fs := flag.NewFlagSet("parahuman export-vdtm", flag.ExitOnError)
		preset := fs.String("preset", "mpfb-wayfarer", "MPFB2 preset ID")
		quality := fs.String("quality", "medium", "Mesh quality (low|medium|high)")
		surface := fs.String("surface", "styled", "Surface mode")
		pose := fs.String("pose", "portrait", "Pose preset name")
		outPath := fs.String("out", "", "Output proxy.glb path")
		partsOut := fs.String("parts-out", "", "Output parametric_parts.json path")
		mitten := fs.Bool("mitten-hands", false, "Collapse fingers into mitten shells")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)

		if *outPath == "" || *partsOut == "" {
			return fmt.Errorf("both --out and --parts-out are required")
		}
		var out map[string]any
		err := worker.Call(ctx, "parahuman.export_vdtm", map[string]any{
			"preset":      *preset,
			"quality":     *quality,
			"surface":     *surface,
			"pose":        *pose,
			"out":         *outPath,
			"partsOut":    *partsOut,
			"mittenHands": *mitten,
		}, &out)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		fmt.Printf("Exported VDTM proxy -> %s (%v bytes, %v tris, %v bones)\n",
			out["out"], out["glbBytes"], out["triangles"], out["bones"])
		return nil

	case "fit-ref":
		fs := flag.NewFlagSet("parahuman fit-ref", flag.ExitOnError)
		frontPath := fs.String("front", "", "Front reference/concept PNG path")
		sidePath := fs.String("side", "", "Optional side profile reference PNG path")
		backPath := fs.String("back", "", "Optional back reference PNG path")
		sideFacing := fs.String("side-facing", "auto", "Side view facing direction (auto|right|left)")
		basis := fs.String("basis", "", "Body kernel basis (mpfb|metahuman|gnm; defaults to recipe or GNM when installed)")
		preset := fs.String("preset", "mpfb-wayfarer", "Starting Parahuman preset ID")
		recipeJSON := fs.String("recipe", "", "Optional starting parahuman.json recipe")
		landmarksPath := fs.String("landmarks", "", "Optional 2D landmarks JSON file")
		pinsRaw := fs.String("pin", "", "Comma-separated pinned params (e.g. frame.height=1.72,body.gender=0)")
		clothed := fs.Bool("clothed", false, "Clothed concept-art mode (tolerates garment/hair volume)")
		projection := fs.String("projection", "ortho", "Camera projection (ortho|perspective)")
		fovDeg := fs.Float64("fov", 35, "Perspective FOV degrees (when --projection perspective)")
		fitQuality := fs.Int("quality", 2, "Optimizer thoroughness (1=fast, 2=balanced, 3=thorough)")
		noHead := fs.Bool("no-head", false, "Skip Stage 3 head/face slider fitting")
		outPath := fs.String("out", "", "Output fitted recipe JSON path")
		diagOut := fs.String("diag-out", "", "Optional diagnostic mm-gap overlay PNG path")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)

		if *frontPath == "" && *sidePath == "" && *backPath == "" {
			return fmt.Errorf("at least one of --front, --side, or --back is required")
		}
		rpcParams := map[string]any{
			"preset":       *preset,
			"newCharacter": *recipeJSON == "",
			"sideFacing":   *sideFacing,
			"clothed":      *clothed,
			"projection":   *projection,
			"fovDeg":       *fovDeg,
			"fitQuality":   *fitQuality,
			"fitHead":      !*noHead,
		}
		if *frontPath != "" {
			rpcParams["front"] = *frontPath
		}
		if *sidePath != "" {
			rpcParams["side"] = *sidePath
		}
		if *backPath != "" {
			rpcParams["back"] = *backPath
		}
		if *basis != "" {
			rpcParams["basis"] = *basis
		}
		if *landmarksPath != "" {
			rpcParams["landmarksPath"] = *landmarksPath
		}
		if *outPath != "" {
			rpcParams["out"] = *outPath
		}
		if *diagOut != "" {
			rpcParams["diagOut"] = *diagOut
		}
		if *recipeJSON != "" {
			raw, err := os.ReadFile(*recipeJSON)
			if err != nil {
				return fmt.Errorf("read recipe %s: %w", *recipeJSON, err)
			}
			var cfg map[string]any
			if err := json.Unmarshal(raw, &cfg); err != nil {
				return fmt.Errorf("parse recipe %s: %w", *recipeJSON, err)
			}
			assetDir, err := filepath.Abs(filepath.Dir(*recipeJSON))
			if err != nil {
				return err
			}
			rpcParams["assetDir"] = assetDir
			if fit, ok := cfg["gnmFit"]; ok {
				rpcParams["gnmFit"] = fit
			}
			if p, ok := cfg["preset"].(string); ok && p != "" {
				rpcParams["preset"] = p
			}
			if pr, ok := cfg["params"]; ok && pr != nil {
				rpcParams["params"] = pr
			}
		}
		if strings.TrimSpace(*pinsRaw) != "" {
			pins := map[string]any{}
			var pinnedKeys []string
			for _, tok := range strings.Split(*pinsRaw, ",") {
				tok = strings.TrimSpace(tok)
				if tok == "" {
					continue
				}
				if eq := strings.IndexByte(tok, '='); eq > 0 {
					k := strings.TrimSpace(tok[:eq])
					vStr := strings.TrimSpace(tok[eq+1:])
					var fv float64
					if _, err := fmt.Sscanf(vStr, "%f", &fv); err == nil {
						pins[k] = fv
					} else {
						pins[k] = vStr
					}
					pinnedKeys = append(pinnedKeys, k)
				} else {
					pinnedKeys = append(pinnedKeys, tok)
				}
			}
			rpcParams["pins"] = pins
			rpcParams["pinned"] = pinnedKeys
		}

		var out map[string]any
		if err := worker.Call(ctx, "parahuman.fit_ref", rpcParams, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		asFloat := func(v any) float64 {
			if f, ok := v.(float64); ok {
				return f
			}
			return 0
		}
		fmt.Printf("Fitted Parahuman (%v): IoU=%.1f%% | meanGap=%.1fmm | <4mm=%.1f%% (%v evals, %vms)\n",
			out["basis"], asFloat(out["overallIou"])*100, asFloat(out["meanGapMm"]), asFloat(out["within4mmPct"]), out["evaluations"], out["elapsedMs"])
		if p, ok := out["out"].(string); ok && p != "" {
			fmt.Printf("  Recipe:     %s\n", p)
		}
		if d, ok := out["diagOut"].(string); ok && d != "" {
			fmt.Printf("  Diagnostic: %s\n", d)
		}
		return nil

	default:
		return fmt.Errorf("unknown parahuman subcommand %q (expected bodies|presets|inspect|export-glb|export-vdtm|light-copy|fit-ref)", sub)
	}
}

func runExportEmbed(args []string) error {
	fs := flag.NewFlagSet("export-embed", flag.ExitOnError)
	only := fs.String("only", "", "Comma-separated bundle IDs (e.g. vdtm,mesh,splat,media,character-editor,parabot-editor,paracritter-editor,all)")
	sourceDir := fs.String("source", "", "Path to dist/embed (defaults to <repo>/dist/embed)")
	includeMaps := fs.Bool("maps", false, "Also copy .mjs.map sourcemaps")
	runBuild := fs.Bool("build", false, "Run pnpm build:embed before exporting")
	asJSON := fs.Bool("json", false, "Emit JSON output")

	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--only": true, "-only": true,
		"--source": true, "-source": true,
	})
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 1 {
		return fmt.Errorf("usage: studio export-embed <target-dir> [--only vdtm,mesh,splat,media,character-editor] [--build] [--json]")
	}
	targetDir := posArgs[0]

	repoRoot := findRepoRoot()
	src := *sourceDir
	if src == "" {
		src = filepath.Join(repoRoot, "dist", "embed")
	}

	if *runBuild {
		cmd := exec.Command("pnpm", "build:embed")
		cmd.Dir = repoRoot
		cmd.Stdout = os.Stderr
		cmd.Stderr = os.Stderr
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("pnpm build:embed failed: %w", err)
		}
	}

	var onlyList []string
	if strings.TrimSpace(*only) != "" {
		onlyList = strings.Split(*only, ",")
	}

	res, err := embedsync.Export(embedsync.ExportOptions{
		SourceDir:   src,
		TargetDir:   targetDir,
		Only:        onlyList,
		IncludeMaps: *includeMaps,
	})
	if err != nil {
		return err
	}

	if *asJSON {
		return writeJSON(res)
	}
	fmt.Printf("Exported %d bundle(s) (%s) -> %s\n", len(res.Bundles), strings.Join(res.Bundles, ", "), res.TargetDir)
	for _, f := range res.Files {
		fmt.Printf("  %-32s %8.1f KB  %s\n", f.Name, float64(f.Bytes)/1024.0, f.SHA256[:12])
	}
	return nil
}

func runExportParahumanData(args []string) error {
	fs := flag.NewFlagSet("export-parahuman-data", flag.ExitOnError)
	sourceDir := fs.String("source", "", "Path to packages/parahuman-data (or a product overlay root when --overlay is set)")
	includeSources := fs.Bool("include-sources", false, "Also copy authoring-only wardrobe/sources and wardrobe/audits directories")
	overlay := fs.Bool("overlay", false, "Export a product overlay pack (parahuman-overlay/1) without requiring base MPFB packs")
	asJSON := fs.Bool("json", false, "Emit JSON output")

	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--source": true, "-source": true,
	})
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 1 {
		return fmt.Errorf("usage: studio export-parahuman-data <target-dir> [--source <dir>] [--overlay] [--include-sources] [--json]")
	}
	targetDir := posArgs[0]

	repoRoot := findRepoRoot()
	src := *sourceDir
	if src == "" {
		src = filepath.Join(repoRoot, "packages", "parahuman-data")
	}

	res, err := parahumansync.Export(parahumansync.ExportOptions{
		SourceDir:      src,
		TargetDir:      targetDir,
		IncludeSources: *includeSources,
		Overlay:        *overlay,
	})
	if err != nil {
		return err
	}

	if *asJSON {
		return writeJSON(res)
	}
	fmt.Printf("Exported %s (%d files, %.2f MB) -> %s\n", res.Schema, res.FileCount, float64(res.TotalBytes)/(1024*1024), res.TargetDir)
	for _, f := range res.Files {
		if f.Kind == "aspack" || f.Kind == "bone-map" {
			fmt.Printf("  %-34s %8.1f KB  %s\n", f.Path, float64(f.Bytes)/1024.0, f.SHA256[:12])
		}
	}
	return nil
}

func splitFlagsAndPositionals(args []string, takesValue map[string]bool) ([]string, []string) {
	var flags, pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if strings.HasPrefix(a, "-") {
			flags = append(flags, a)
			if takesValue[a] && i+1 < len(args) {
				i++
				flags = append(flags, args[i])
			}
		} else {
			pos = append(pos, a)
		}
	}
	return flags, pos
}

func isAssetStudioRoot(dir string) bool {
	if dir == "" {
		return false
	}
	if _, err := os.Stat(filepath.Join(dir, "cmd", "studio", "main.go")); err == nil {
		return true
	}
	if _, err := os.Stat(filepath.Join(dir, "workers", "py")); err == nil {
		return true
	}
	return false
}

func findRepoRoot() string {
	// 1. Explicit override
	if env := strings.TrimSpace(os.Getenv("ASSET_STUDIO_ROOT")); env != "" {
		return env
	}
	// 2. Installed binary sidecar file (<exe-dir>/repo-root) or parent dir when run from bin/studio
	if exe, err := os.Executable(); err == nil {
		if realExe, err2 := filepath.EvalSymlinks(exe); err2 == nil {
			exe = realExe
		}
		dir := filepath.Dir(exe)
		if filepath.Base(dir) == "bin" && isAssetStudioRoot(filepath.Dir(dir)) {
			return filepath.Dir(dir)
		}
		if raw, err := os.ReadFile(filepath.Join(dir, "repo-root")); err == nil {
			if cand := strings.TrimSpace(string(raw)); isAssetStudioRoot(cand) {
				return cand
			}
		}
		if isAssetStudioRoot(dir) {
			return dir
		}
	}
	// 3. Build-time baked root (-ldflags "-X main.defaultRepoRoot=...")
	if cand := strings.TrimSpace(defaultRepoRoot); isAssetStudioRoot(cand) {
		return cand
	}
	// 4. Shared user sidecar (~/.local/share/asset-studio/repo-root)
	if home, err := os.UserHomeDir(); err == nil {
		if raw, err := os.ReadFile(filepath.Join(home, ".local", "share", "asset-studio", "repo-root")); err == nil {
			if cand := strings.TrimSpace(string(raw)); isAssetStudioRoot(cand) {
				return cand
			}
		}
	}
	// 5. Walk up from cwd only matching an actual asset-studio root
	if wd, err := os.Getwd(); err == nil {
		cur := wd
		for {
			if isAssetStudioRoot(cur) {
				return cur
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			cur = parent
		}
	}
	// 6. Compile-time source tree fallback (cmd/studio/main.go -> repo root)
	if _, srcFile, _, ok := runtime.Caller(0); ok {
		cand := filepath.Dir(filepath.Dir(filepath.Dir(srcFile)))
		if isAssetStudioRoot(cand) {
			return cand
		}
	}
	return "."
}

func writeJSON(v any) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
