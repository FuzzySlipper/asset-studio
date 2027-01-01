package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/providers/remote"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

type motionJobCandidate struct {
	ItemID      string  `json:"itemId"`
	Seed        int     `json:"seed"`
	BvhPath     string  `json:"bvhPath,omitempty"`
	NpzPath     string  `json:"npzPath,omitempty"`
	SomaPath    string  `json:"somaJsonPath,omitempty"`
	DurationSec float64 `json:"durationSec"`
	ElapsedSec  float64 `json:"elapsedSec,omitempty"`
	Model       string  `json:"model,omitempty"`
	Error       string  `json:"error,omitempty"`
}

type motionJobResultDoc struct {
	Schema     string               `json:"schema"`
	JobID      string               `json:"jobId"`
	Backend    string               `json:"backend"`
	Model      string               `json:"model"`
	Host       string               `json:"host,omitempty"`
	OK         bool                 `json:"ok"`
	Candidates []motionJobCandidate `json:"candidates"`
	Errors     []string             `json:"errors,omitempty"`
}

type rankedCandidate struct {
	Rank            int     `json:"rank"`
	ItemID          string  `json:"itemId"`
	Seed            int     `json:"seed"`
	Score           float64 `json:"score"`
	OK              bool    `json:"ok"`
	SourcePath      string  `json:"sourcePath"`
	RetargetedGlb   string  `json:"retargetedGlb"`
	MarksPath       string  `json:"marksPath,omitempty"`
	FootMinMm       float64 `json:"footMinMm"`
	FootSlideMmPerS float64 `json:"footSlideMmPerSec"`
	LoopVelCliffMps float64 `json:"loopVelCliffMps"`
	MaxSpikeDeg     float64 `json:"maxSpikeDeg"`
	MaxReversalDeg  float64 `json:"maxReversalDeg"`
	HfEnergyRatio   float64 `json:"hfEnergyRatio"`
	MeanLogJerk     float64 `json:"meanLogJerk"`
	ErrorCount      int     `json:"errorCount"`
	WarnCount       int     `json:"warnCount"`
	Error           string  `json:"error,omitempty"`
}

// scoreHumanoidAudit computes a deterministic lower-is-better penalty score from a Step 1
// `motion.retarget` / `motion.auditGlb` result so Best-of-N selection picks the cleanest take.
func scoreHumanoidAudit(audit map[string]any, isLoop bool) (score float64, rc rankedCandidate) {
	if audit == nil {
		return 1e6, rc
	}
	rc.OK, _ = audit["ok"].(bool)
	if issues, ok := audit["issues"].([]any); ok {
		for _, raw := range issues {
			im, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			sev, _ := im["severity"].(string)
			switch sev {
			case "error":
				rc.ErrorCount++
			case "warn":
				rc.WarnCount++
			}
		}
	}
	score += float64(rc.ErrorCount) * 1000.0
	score += float64(rc.WarnCount) * 5.0

	clips, _ := audit["clips"].([]any)
	if len(clips) == 0 {
		return score + 500.0, rc
	}
	c0, _ := clips[0].(map[string]any)
	rc.MaxSpikeDeg = jsonFloat(c0["maxFrameSpikeDeg"])
	if rc.MaxSpikeDeg > 18 {
		score += 3.0 * (rc.MaxSpikeDeg - 18.0)
	}

	hm, _ := c0["humanoid"].(map[string]any)
	if hm == nil {
		return math.Round(score*100) / 100, rc
	}
	if foot, ok := hm["foot"].(map[string]any); ok {
		rc.FootMinMm = jsonFloat(foot["minFootYMm"])
		rc.FootSlideMmPerS = jsonFloat(foot["maxFootSlideMmPerSec"])
		if rc.FootMinMm < -10.0 {
			score += 4.0 * (-10.0 - rc.FootMinMm)
		}
		if rc.FootSlideMmPerS > 25.0 {
			score += 0.5 * (rc.FootSlideMmPerS - 25.0)
		}
	}
	if lc, ok := hm["loopContinuity"].(map[string]any); ok {
		rc.LoopVelCliffMps = jsonFloat(lc["maxVelocityCliffMps"])
		if isLoop {
			score += 120.0 * rc.LoopVelCliffMps
		}
	}
	if sm, ok := hm["smoothness"].(map[string]any); ok {
		rc.MaxReversalDeg = jsonFloat(sm["maxReversalDeg"])
		rc.HfEnergyRatio = jsonFloat(sm["maxHighFreqEnergyRatio"])
		rc.MeanLogJerk = jsonFloat(sm["meanLogDimensionlessJerk"])
		if rc.MaxReversalDeg > 8.0 {
			score += 6.0 * (rc.MaxReversalDeg - 8.0)
		}
		if rc.HfEnergyRatio > 0.25 {
			score += 80.0 * (rc.HfEnergyRatio - 0.25)
		}
		score += 2.0 * rc.MeanLogJerk
	}
	return math.Round(score*100) / 100, rc
}

func jsonFloat(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case json.Number:
		f, _ := n.Float64()
		return f
	}
	return 0
}

func parseIntList(csv string) ([]int, error) {
	var out []int
	for _, part := range strings.Split(csv, ",") {
		s := strings.TrimSpace(part)
		if s == "" {
			continue
		}
		n, err := strconv.Atoi(s)
		if err != nil {
			return nil, fmt.Errorf("invalid integer %q", s)
		}
		out = append(out, n)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("empty seed list")
	}
	return out, nil
}

func loadChoreoItems(inputPath string) ([]map[string]any, error) {
	info, err := os.Stat(inputPath)
	if err != nil {
		return nil, err
	}
	var files []string
	if info.IsDir() {
		entries, err := os.ReadDir(inputPath)
		if err != nil {
			return nil, err
		}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			if strings.HasSuffix(strings.ToLower(e.Name()), ".choreo.json") {
				files = append(files, filepath.Join(inputPath, e.Name()))
			}
		}
		sort.Strings(files)
		if len(files) == 0 {
			return nil, fmt.Errorf("no *.choreo.json files found in %s", inputPath)
		}
	} else {
		files = []string{inputPath}
	}

	items := make([]map[string]any, 0, len(files))
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", f, err)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			return nil, fmt.Errorf("parse %s: %w", f, err)
		}
		if schema, _ := doc["schema"].(string); schema != "motion-choreo/1" {
			return nil, fmt.Errorf("%s: expected schema \"motion-choreo/1\", got %q", f, schema)
		}
		items = append(items, doc)
	}
	return items, nil
}

func buildMotionJobManifest(items []map[string]any, model string, seeds []int, fps int, explicitStation string) (map[string]any, error) {
	stations := map[string]any{}
	if explicitStation != "" {
		if b, err := os.ReadFile(explicitStation); err == nil {
			var st map[string]any
			if err := json.Unmarshal(b, &st); err != nil {
				return nil, fmt.Errorf("parse --station %s: %w", explicitStation, err)
			}
			if id, _ := st["id"].(string); id != "" {
				stations[id] = st
			}
		} else if builtin := builtinStationSpecMap(explicitStation); builtin != nil {
			stations[explicitStation] = builtin
		}
	}
	for _, it := range items {
		if stID, _ := it["stationId"].(string); stID != "" {
			if _, ok := stations[stID]; !ok {
				if builtin := builtinStationSpecMap(stID); builtin != nil {
					stations[stID] = builtin
				}
			}
		}
	}

	jobID := fmt.Sprintf("kimodo-%s", time.Now().UTC().Format("20060102-150405"))
	if len(items) == 1 {
		if id, _ := items[0]["id"].(string); id != "" {
			jobID = fmt.Sprintf("%s-%s", id, time.Now().UTC().Format("150405"))
		}
	}
	return map[string]any{
		"schema":   "motion-job/1",
		"jobId":    jobID,
		"backend":  "kimodo",
		"model":    model,
		"skeleton": "soma-77",
		"seeds":    seeds,
		"fps":      fps,
		"items":    items,
		"stations": stations,
	}, nil
}

func runMotionGenerate(args []string) error {
	const usage = `usage: studio motion generate <spec.choreo.json | dir> [--out winner.glb] [--out-dir dir]
  [--rig ue5-core-82|mpfb-123|mpfb-57-fps|mixamo-22] [--reference-rig char.glb] [--dual-mixamo out.glb]
  [--station anvil_work|chair_table|crate_2h|workbench_standing|file.json]
  [--finger-rig weapon-rig.json] [--additive-spec tweak.motion.json] [--upper-body]
  [--model kimodo-soma-rp|kimodo-soma-seed] [--seeds 1,2,3,4] [--fps 30]
  [--host gpu-lab|colab|local] [--colab-session motion-gpu] [--auto-setup] [--text-encoder-device cpu|cuda]
  [--emit-soma-seed seed.soma.json] [--colab-out DIR] [--ingest-result DIR] [--demo-bvh-dir DIR]
  [--critique-out DIR] [--strict-humanoid] [--dry-run] [--json]

  Generates N candidate SOMA-77 takes via Kimodo (gpu-lab, Google Colab via colab ssh, local, or Colab bundle),
  retargets every candidate via the canonical SOMA -> ue5-core-82 bridge, scores all takes with
  the Step 1 humanoid verifier, promotes rank #1 to --out (+ .marks.json + candidates.json),
  optionally exports a compact portable Golden Seed (--emit-soma-seed), and renders a 2x2 blind critique.`

	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}

	takes := map[string]bool{
		"--out": true, "-out": true,
		"--out-dir": true, "-out-dir": true,
		"--rig": true, "-rig": true,
		"--reference-rig": true, "-reference-rig": true,
		"--dual-mixamo": true, "-dual-mixamo": true,
		"--station": true, "-station": true,
		"--finger-rig": true, "-finger-rig": true,
		"--additive-spec": true, "-additive-spec": true,
		"--model": true, "-model": true,
		"--seeds": true, "-seeds": true,
		"--fps": true, "-fps": true,
		"--host": true, "-host": true,
		"--colab-session": true, "-colab-session": true,
		"--emit-soma-seed": true, "-emit-soma-seed": true,
		"--text-encoder-device": true, "-text-encoder-device": true,
		"--colab-out": true, "-colab-out": true,
		"--ingest-result": true, "-ingest-result": true,
		"--demo-bvh-dir": true, "-demo-bvh-dir": true,
		"--critique-out": true, "-critique-out": true,
		"--cache-dir": true, "-cache-dir": true,
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("motion generate", flag.ExitOnError)
	outPath := fs.String("out", "", "Winning baked GLB output path (single-choreo mode)")
	outDir := fs.String("out-dir", "", "Output directory for batch choreo runs & candidate scoreboards")
	rigProfile := fs.String("rig", "ue5-core-82", "Target skeleton profile (ue5-core-82|mpfb-123|mpfb-57-fps|mixamo-22)")
	referenceRig := fs.String("reference-rig", "", "Fitted Parahuman character GLB for canonical retarget & skinned-sole audit")
	dualMixamo := fs.String("dual-mixamo", "", "Optional secondary Mixamo-22 GLB path baked from the winning master")
	stationArg := fs.String("station", "", "Optional station-spec/1 path or built-in ID")
	fingerRig := fs.String("finger-rig", "", "Optional weapon-rig/1 JSON to keep prop fingers locked")
	additiveSpec := fs.String("additive-spec", "", "Optional non-destructive additive motion-spec/1 overlay")
	upperBody := fs.Bool("upper-body", false, "Mask winning clip to upper-body tracks (spine_01 up)")
	modelName := fs.String("model", "kimodo-soma-rp", "Kimodo model checkpoint (kimodo-soma-rp|kimodo-soma-seed)")
	seedsCSV := fs.String("seeds", "1,2,3,4", "Comma-separated random seeds for Best-of-N selection")
	fps := fs.Int("fps", 30, "Target FPS (Kimodo native is 30)")
	host := fs.String("host", "gpu-lab", "Execution host (gpu-lab|colab|local)")
	colabSession := fs.String("colab-session", "motion-gpu", "Colab CLI session name when --host colab")
	autoSetup := fs.Bool("auto-setup", true, "Bootstrap Kimodo automatically on Colab if not yet installed")
	emitSomaSeed := fs.String("emit-soma-seed", "", "Optional compact soma-motion/1 JSON Golden Seed path exported from winning candidate (single-choreo mode)")
	textEncDev := fs.String("text-encoder-device", "cpu", "Device for Kimodo Llama-3 text encoder (cpu|cuda)")
	cacheDir := fs.String("cache-dir", "", "Optional HF/Torch cache directory override")
	colabOut := fs.String("colab-out", "", "Emit a self-contained Google Colab motion-job/1 bundle into DIR and exit")
	ingestDir := fs.String("ingest-result", "", "Ingest an existing motion-job-result/1 directory (from Colab or prior run) and run Best-of-N retarget + audit")
	demoBvhDir := fs.String("demo-bvh-dir", "", "Offline verification mode: feed SOMA-77 .bvh fixtures through run_job.py without GPU")
	critiqueOut := fs.String("critique-out", "", "Optional directory to auto-render 2x2 blind video critique of the winning clip")
	strictHumanoid := fs.Bool("strict-humanoid", false, "Enforce strict Step 1 humanoid gates")
	dryRun := fs.Bool("dry-run", false, "Validate choreo & print Kimodo constraint schedule without running GPU")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)

	if len(pos) != 1 {
		return fmt.Errorf("motion generate: expected one <spec.choreo.json | dir> path\n\n%s", usage)
	}
	inAbs, err := filepath.Abs(pos[0])
	if err != nil {
		return err
	}
	items, err := loadChoreoItems(inAbs)
	if err != nil {
		return fmt.Errorf("motion generate: %w", err)
	}
	seeds, err := parseIntList(*seedsCSV)
	if err != nil {
		return fmt.Errorf("motion generate --seeds: %w", err)
	}
	manifest, err := buildMotionJobManifest(items, *modelName, seeds, *fps, strings.TrimSpace(*stationArg))
	if err != nil {
		return fmt.Errorf("motion generate: %w", err)
	}
	specBaseDir := inAbs
	if fi, stErr := os.Stat(inAbs); stErr == nil && !fi.IsDir() {
		specBaseDir = filepath.Dir(inAbs)
	}
	// Collect external pose seed paths (`startPoseFrom.path`, `endPoseFrom.path`, `poseKeyframes[*].path`)
	// so they are staged cleanly alongside `job.json` for gpu-lab rsync / Colab bundles.
	stagedSeeds, err := stageExternalPoseSeeds(manifest, specBaseDir)
	if err != nil {
		return fmt.Errorf("motion generate: %w", err)
	}
	manifestBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	manifestBytes = append(manifestBytes, '\n')

	repoRoot := findRepoRoot()
	workerScript := filepath.Join(repoRoot, "workers", "py", "motion_kimodo", "run_job.py")
	colabScript := filepath.Join(repoRoot, "workers", "py", "motion_kimodo", "colab_runner.py")

	// Mode 1: Emit Google Colab self-contained bundle
	if strings.TrimSpace(*colabOut) != "" {
		cAbs, err := filepath.Abs(strings.TrimSpace(*colabOut))
		if err != nil {
			return err
		}
		if err := os.MkdirAll(cAbs, 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(cAbs, "job.json"), manifestBytes, 0o644); err != nil {
			return err
		}
		if err := copyStagedSeeds(stagedSeeds, filepath.Join(cAbs, "seeds")); err != nil {
			return err
		}
		for _, src := range []string{workerScript, colabScript} {
			data, err := os.ReadFile(src)
			if err != nil {
				return err
			}
			if err := os.WriteFile(filepath.Join(cAbs, filepath.Base(src)), data, 0o755); err != nil {
				return err
			}
		}
		out := map[string]any{
			"ok":          true,
			"mode":        "colab-bundle",
			"bundleDir":   cAbs,
			"manifest":    filepath.Join(cAbs, "job.json"),
			"items":       len(items),
			"seeds":       seeds,
			"colabCmd":    fmt.Sprintf("!python colab_runner.py --bundle %s --model %s", filepath.Base(cAbs), *modelName),
			"ingestHint":  fmt.Sprintf("./bin/studio motion generate %s --ingest-result <downloaded-output-dir> --out <winner.glb>", pos[0]),
		}
		if *asJSON {
			return writeJSON(out)
		}
		fmt.Printf("OK  Colab motion-job/1 bundle -> %s (%d item(s) x %d seeds)\n", cAbs, len(items), len(seeds))
		fmt.Printf("    In Colab: %s\n", out["colabCmd"])
		fmt.Printf("    Ingest:   %s\n", out["ingestHint"])
		return nil
	}

	// Mode 2: Dry-run constraint check via run_job.py --dry-run
	if *dryRun {
		tmpDir, err := os.MkdirTemp("", "studio-kimodo-dry-*")
		if err != nil {
			return err
		}
		defer func() { _ = os.RemoveAll(tmpDir) }()
		manPath := filepath.Join(tmpDir, "job.json")
		if err := os.WriteFile(manPath, manifestBytes, 0o644); err != nil {
			return err
		}
		cmd := exec.Command("python3", workerScript, "--manifest", manPath, "--out-dir", tmpDir, "--model", *modelName, "--text-encoder-device", *textEncDev, "--dry-run")
		outBytes, err := cmd.CombinedOutput()
		if err != nil {
			return fmt.Errorf("motion generate --dry-run failed: %w\n%s", err, string(outBytes))
		}
		fmt.Print(string(outBytes))
		return nil
	}

	// Determine working/result directory
	var resultDir string
	if strings.TrimSpace(*ingestDir) != "" {
		resultDir, err = filepath.Abs(strings.TrimSpace(*ingestDir))
		if err != nil {
			return err
		}
	} else {
		workDir := strings.TrimSpace(*outDir)
		if workDir == "" && strings.TrimSpace(*outPath) != "" {
			workDir = strings.TrimSuffix(*outPath, filepath.Ext(*outPath)) + "_candidates"
		}
		if workDir == "" {
			workDir = filepath.Join(repoRoot, "local", "motion-generate", fmt.Sprint(manifest["jobId"]))
		}
		resultDir, err = filepath.Abs(workDir)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(resultDir, 0o755); err != nil {
			return err
		}
		manPath := filepath.Join(resultDir, "job.json")
		if err := os.WriteFile(manPath, manifestBytes, 0o644); err != nil {
			return err
		}
		seedsDir := ""
		if len(stagedSeeds) > 0 {
			seedsDir = filepath.Join(resultDir, "seeds")
			if err := copyStagedSeeds(stagedSeeds, seedsDir); err != nil {
				return err
			}
		}

		if strings.TrimSpace(*demoBvhDir) != "" || strings.EqualFold(strings.TrimSpace(*host), "local") {
			pyArgs := []string{
				workerScript,
				"--manifest", manPath,
				"--out-dir", resultDir,
				"--model", *modelName,
				"--text-encoder-device", *textEncDev,
			}
			if strings.TrimSpace(*cacheDir) != "" {
				pyArgs = append(pyArgs, "--cache-dir", strings.TrimSpace(*cacheDir))
			}
			if strings.TrimSpace(*demoBvhDir) != "" {
				demoAbs, err := filepath.Abs(strings.TrimSpace(*demoBvhDir))
				if err != nil {
					return err
				}
				pyArgs = append(pyArgs, "--demo-bvh-dir", demoAbs)
			}
			cmd := exec.Command("python3", pyArgs...)
			if outBytes, err := cmd.CombinedOutput(); err != nil {
				return fmt.Errorf("kimodo local run failed: %w\n%s", err, string(outBytes))
			}
		} else if strings.EqualFold(strings.TrimSpace(*host), "colab") {
			if err := runKimodoOnColab(strings.TrimSpace(*colabSession), *autoSetup, workerScript, manPath, seedsDir, resultDir, *modelName, *textEncDev); err != nil {
				return err
			}
		} else {
			if err := runKimodoOnRemoteHost(strings.TrimSpace(*host), workerScript, manPath, seedsDir, resultDir, *modelName, *textEncDev, strings.TrimSpace(*cacheDir)); err != nil {
				return err
			}
		}
	}

	// Load motion-job-result/1
	resPath := filepath.Join(resultDir, "result.json")
	rawRes, err := os.ReadFile(resPath)
	if err != nil {
		return fmt.Errorf("motion generate: missing %s: %w", resPath, err)
	}
	var jobRes motionJobResultDoc
	if err := json.Unmarshal(rawRes, &jobRes); err != nil {
		return fmt.Errorf("motion generate: parse %s: %w", resPath, err)
	}
	if len(jobRes.Errors) > 0 {
		for _, eMsg := range jobRes.Errors {
			fmt.Fprintf(os.Stderr, "[motion generate] worker error: %s\n", eMsg)
		}
	}
	if !jobRes.OK {
		if len(jobRes.Errors) > 0 {
			return fmt.Errorf("motion generate: kimodo job failed: %s", strings.Join(jobRes.Errors, "; "))
		}
		return fmt.Errorf("motion generate: kimodo job reported ok=false in %s", resPath)
	}

	// Build item metadata lookup (loop flag, stationId, name)
	itemByID := map[string]map[string]any{}
	for _, it := range items {
		if id, _ := it["id"].(string); id != "" {
			itemByID[id] = it
		}
	}

	// Retarget & audit every candidate via Step 1 canonical bridge + humanoid audit
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()

	retargetedDir := filepath.Join(resultDir, "retargeted")
	if err := os.MkdirAll(retargetedDir, 0o755); err != nil {
		return err
	}

	var refAbs, fingerAbs, addAbs string
	if strings.TrimSpace(*referenceRig) != "" {
		refAbs, err = filepath.Abs(strings.TrimSpace(*referenceRig))
		if err != nil {
			return err
		}
	}
	if strings.TrimSpace(*fingerRig) != "" {
		fingerAbs, err = filepath.Abs(strings.TrimSpace(*fingerRig))
		if err != nil {
			return err
		}
	}
	if strings.TrimSpace(*additiveSpec) != "" {
		addAbs, err = filepath.Abs(strings.TrimSpace(*additiveSpec))
		if err != nil {
			return err
		}
	}

	byItem := map[string][]rankedCandidate{}
	for _, cand := range jobRes.Candidates {
		if cand.Error != "" {
			byItem[cand.ItemID] = append(byItem[cand.ItemID], rankedCandidate{
				ItemID: cand.ItemID, Seed: cand.Seed, Score: 1e6, Error: cand.Error,
			})
			continue
		}
		srcRel := cand.BvhPath
		if srcRel == "" {
			srcRel = cand.SomaPath
		}
		srcAbs := srcRel
		if !filepath.IsAbs(srcAbs) {
			srcAbs = filepath.Join(resultDir, srcRel)
		}
		itemDoc := itemByID[cand.ItemID]
		clipName, _ := itemDoc["name"].(string)
		if clipName == "" {
			clipName = cand.ItemID
		}
		isLoop, _ := itemDoc["loop"].(bool)
		stID := strings.TrimSpace(*stationArg)
		if stID == "" {
			stID, _ = itemDoc["stationId"].(string)
		}
		candGlb := filepath.Join(retargetedDir, fmt.Sprintf("%s_seed%d.glb", cand.ItemID, cand.Seed))

		retParams := map[string]any{
			"inGlb":      srcAbs,
			"out":        candGlb,
			"rig":        *rigProfile,
			"targetRig":  *rigProfile,
			"clip":       clipName,
			"fps":        *fps,
			"loop":       isLoop,
			"canonical":  true,
			"writeMarks": true,
		}
		if refAbs != "" {
			retParams["referenceRig"] = refAbs
		}
		if stID != "" {
			retParams["stationPath"] = stID
		}
		if fingerAbs != "" {
			retParams["fingerRigPath"] = fingerAbs
		}
		if addAbs != "" {
			retParams["additiveSpecPath"] = addAbs
		}
		if *upperBody || fmt.Sprint(itemDoc["mask"]) == "upper_body" {
			retParams["upperBody"] = true
		}

		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		var retOut map[string]any
		callErr := worker.Call(ctx, "motion.retarget", retParams, &retOut)
		cancel()
		if callErr != nil {
			byItem[cand.ItemID] = append(byItem[cand.ItemID], rankedCandidate{
				ItemID: cand.ItemID, Seed: cand.Seed, SourcePath: srcAbs, Score: 1e6, Error: callErr.Error(),
			})
			continue
		}

		auditMap, _ := retOut["audit"].(map[string]any)
		// If --strict-humanoid is set, re-run auditGlb with strictHumanoid: true so errors are counted accurately
		if *strictHumanoid {
			ctxA, cancelA := context.WithTimeout(context.Background(), 90*time.Second)
			aParams := map[string]any{
				"glbPath":        candGlb,
				"targetRig":      *rigProfile,
				"loop":           isLoop,
				"fps":            *fps,
				"strictHumanoid": true,
			}
			if refAbs != "" {
				aParams["referenceRig"] = refAbs
			}
			var strictAudit map[string]any
			if aErr := worker.Call(ctxA, "motion.auditGlb", aParams, &strictAudit); aErr == nil {
				auditMap = strictAudit
			}
			cancelA()
		}

		score, rc := scoreHumanoidAudit(auditMap, isLoop)
		rc.ItemID = cand.ItemID
		rc.Seed = cand.Seed
		rc.Score = score
		rc.SourcePath = srcAbs
		rc.RetargetedGlb = candGlb
		if mOut, _ := retOut["marksOut"].(string); mOut != "" {
			rc.MarksPath = mOut
		}
		byItem[cand.ItemID] = append(byItem[cand.ItemID], rc)
	}

	// Sort candidates per item, promote top-1 winner to --out (or --out-dir/<itemId>.glb)
	winners := []map[string]any{}
	allRanked := map[string][]rankedCandidate{}
	for itemID, list := range byItem {
		sort.SliceStable(list, func(i, j int) bool {
			if list[i].Score != list[j].Score {
				return list[i].Score < list[j].Score
			}
			return list[i].Seed < list[j].Seed
		})
		for i := range list {
			list[i].Rank = i + 1
		}
		allRanked[itemID] = list

		if len(list) == 0 || list[0].RetargetedGlb == "" {
			continue
		}
		win := list[0]
		var destGlb string
		if len(items) == 1 && strings.TrimSpace(*outPath) != "" {
			destGlb, err = filepath.Abs(strings.TrimSpace(*outPath))
			if err != nil {
				return err
			}
		} else {
			baseDir := resultDir
			if strings.TrimSpace(*outDir) != "" {
				baseDir, _ = filepath.Abs(strings.TrimSpace(*outDir))
			}
			destGlb = filepath.Join(baseDir, itemID+".glb")
		}
		if err := copyFile(win.RetargetedGlb, destGlb); err != nil {
			return err
		}
		destMarks := ""
		if win.MarksPath != "" {
			destMarks = strings.TrimSuffix(destGlb, filepath.Ext(destGlb)) + ".marks.json"
			_ = copyFile(win.MarksPath, destMarks)
		}
		// Optional compact Golden Seed soma-motion/1 export directly from winning source BVH/SOMA
		if len(items) == 1 && strings.TrimSpace(*emitSomaSeed) != "" && win.SourcePath != "" {
			seedAbs, sErr := filepath.Abs(strings.TrimSpace(*emitSomaSeed))
			if sErr == nil {
				ctxS, cancelS := context.WithTimeout(context.Background(), 120*time.Second)
				seedParams := map[string]any{
					"inGlb":           win.SourcePath,
					"out":             destGlb,
					"rig":             *rigProfile,
					"targetRig":       *rigProfile,
					"fps":             *fps,
					"canonical":       true,
					"emitSomaSeed":    seedAbs,
					"seedCenterXZ":    "mean",
					"seedAlignFacing": true,
				}
				if refAbs != "" {
					seedParams["referenceRig"] = refAbs
				}
				var seedOut map[string]any
				_ = worker.Call(ctxS, "motion.retarget", seedParams, &seedOut)
				cancelS()
			}
		}
		// Optional dual Mixamo-22 export from winning candidate
		if len(items) == 1 && strings.TrimSpace(*dualMixamo) != "" {
			dmAbs, _ := filepath.Abs(strings.TrimSpace(*dualMixamo))
			ctxM, cancelM := context.WithTimeout(context.Background(), 120*time.Second)
			var dmOut map[string]any
			_ = worker.Call(ctxM, "motion.retarget", map[string]any{
				"inGlb":     destGlb,
				"out":       dmAbs,
				"rig":       "mixamo-22",
				"targetRig": "mixamo-22",
				"fps":       *fps,
			}, &dmOut)
			cancelM()
		}
		winners = append(winners, map[string]any{
			"itemId":     itemID,
			"seed":       win.Seed,
			"score":      win.Score,
			"ok":         win.OK,
			"out":        destGlb,
			"marksOut":   destMarks,
			"candidates": len(list),
		})
	}

	scoreboardPath := filepath.Join(resultDir, "candidates.json")
	sbDoc := map[string]any{
		"schema":  "motion-candidates/1",
		"jobId":   jobRes.JobID,
		"model":   jobRes.Model,
		"host":    jobRes.Host,
		"rig":     *rigProfile,
		"winners": winners,
		"ranked":  allRanked,
	}
	sbBytes, _ := json.MarshalIndent(sbDoc, "", "  ")
	_ = os.WriteFile(scoreboardPath, append(sbBytes, '\n'), 0o644)

	// Optional automatic 2x2 blind video critique on single-item winner
	critiqueDir := ""
	if strings.TrimSpace(*critiqueOut) != "" && len(winners) > 0 {
		winGlb, _ := winners[0]["out"].(string)
		if winGlb != "" {
			self, _ := os.Executable()
			cArgs := []string{"motion", "critique", winGlb, "--video", "--out-dir", strings.TrimSpace(*critiqueOut)}
			if refAbs != "" {
				cArgs = append(cArgs, "--character-glb", refAbs)
			}
			if strings.TrimSpace(*stationArg) != "" {
				cArgs = append(cArgs, "--station", strings.TrimSpace(*stationArg))
			}
			if outBytes, err := exec.Command(self, cArgs...).CombinedOutput(); err != nil {
				return fmt.Errorf("motion generate --critique-out failed: %w\n%s", err, string(outBytes))
			}
			critiqueDir, _ = filepath.Abs(strings.TrimSpace(*critiqueOut))
		}
	}

	// Check whether any requested item failed to produce a winner
	winnerByItem := map[string]bool{}
	for _, w := range winners {
		if id, _ := w["itemId"].(string); id != "" {
			winnerByItem[id] = true
		}
	}
	var failedItems []string
	for _, it := range items {
		id, _ := it["id"].(string)
		if id != "" && !winnerByItem[id] {
			detail := "no valid candidates"
			if list := allRanked[id]; len(list) > 0 && list[0].Error != "" {
				detail = list[0].Error
			}
			failedItems = append(failedItems, fmt.Sprintf("%s (%s)", id, detail))
		}
	}
	allItemsOK := len(winners) > 0 && len(failedItems) == 0

	summary := map[string]any{
		"ok":         allItemsOK,
		"jobId":      jobRes.JobID,
		"model":      jobRes.Model,
		"rig":        *rigProfile,
		"scoreboard": scoreboardPath,
		"winners":    winners,
		"ranked":     allRanked,
	}
	if len(failedItems) > 0 {
		summary["failedItems"] = failedItems
	}
	if len(jobRes.Errors) > 0 {
		summary["workerErrors"] = jobRes.Errors
	}
	if critiqueDir != "" {
		summary["critiqueDir"] = critiqueDir
	}
	if *asJSON {
		if err := writeJSON(summary); err != nil {
			return err
		}
		if !allItemsOK {
			return fmt.Errorf("motion generate: failed items: %s", strings.Join(failedItems, "; "))
		}
		return nil
	}
	if !allItemsOK {
		fmt.Fprintf(os.Stderr, "ERR motion generate (%s -> %s) · scoreboard %s\n", jobRes.Model, *rigProfile, scoreboardPath)
		return fmt.Errorf("motion generate: failed items: %s", strings.Join(failedItems, "; "))
	}
	fmt.Printf("OK  motion generate (%s -> %s) · scoreboard %s\n", jobRes.Model, *rigProfile, scoreboardPath)
	for _, w := range winners {
		fmt.Printf("  winner %-22s seed=%v score=%.1f ok=%v -> %s\n", w["itemId"], w["seed"], w["score"], w["ok"], w["out"])
		if list, ok := allRanked[fmt.Sprint(w["itemId"])]; ok {
			for _, rc := range list {
				fmt.Printf("    #%d seed=%-3d score=%-7.1f footMin=%-6.1fmm slide=%-6.1fmm/s C1=%-5.2fm/s spike=%-4.1fdeg ok=%v\n",
					rc.Rank, rc.Seed, rc.Score, rc.FootMinMm, rc.FootSlideMmPerS, rc.LoopVelCliffMps, rc.MaxSpikeDeg, rc.OK)
			}
		}
	}
	return nil
}

func stageExternalPoseSeeds(manifest map[string]any, baseDir string) (map[string]string, error) {
	// Returns map[stagedBasename] = localAbsPath and rewrites item paths to "seeds/<basename>"
	staged := map[string]string{}
	items, _ := manifest["items"].([]map[string]any)
	rewriteRef := func(ref map[string]any) error {
		raw, _ := ref["path"].(string)
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return nil
		}
		var abs string
		if filepath.IsAbs(raw) {
			abs = raw
		} else {
			cand := filepath.Join(baseDir, raw)
			if _, err := os.Stat(cand); err == nil {
				abs, _ = filepath.Abs(cand)
			} else {
				abs, _ = filepath.Abs(raw)
			}
		}
		if _, err := os.Stat(abs); err != nil {
			return fmt.Errorf("pose seed not found: %s (%w)", raw, err)
		}
		base := filepath.Base(abs)
		// Avoid filename collisions across distinct directories
		if existing, ok := staged[base]; ok && existing != abs {
			base = fmt.Sprintf("s%d_%s", len(staged)+1, base)
		}
		staged[base] = abs
		ref["path"] = filepath.ToSlash(filepath.Join("seeds", base))
		return nil
	}
	for _, it := range items {
		for _, field := range []string{"startPoseFrom", "endPoseFrom"} {
			if m, ok := it[field].(map[string]any); ok {
				if err := rewriteRef(m); err != nil {
					return nil, err
				}
			}
		}
		if arr, ok := it["poseKeyframes"].([]any); ok {
			for _, el := range arr {
				if m, ok := el.(map[string]any); ok {
					if err := rewriteRef(m); err != nil {
						return nil, err
					}
				}
			}
		}
	}
	return staged, nil
}

func copyStagedSeeds(staged map[string]string, dstDir string) error {
	if len(staged) == 0 {
		return nil
	}
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return err
	}
	for name, src := range staged {
		data, err := os.ReadFile(src)
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dstDir, name), data, 0o644); err != nil {
			return err
		}
	}
	return nil
}

func resolveLocalHFToken() string {
	if tok := strings.TrimSpace(os.Getenv("HF_TOKEN")); tok != "" {
		return tok
	}
	if home, err := os.UserHomeDir(); err == nil {
		if b, err := os.ReadFile(filepath.Join(home, ".cache", "huggingface", "token")); err == nil {
			if tok := strings.TrimSpace(string(b)); tok != "" {
				return tok
			}
		}
	}
	return ""
}

func runKimodoOnColab(session string, autoSetup bool, workerScript, manifestPath, seedsDir, localOutDir, model, textEncDev string) error {
	if session == "" {
		session = "motion-gpu"
	}
	if _, err := exec.LookPath("colab"); err != nil {
		return fmt.Errorf("colab CLI not found on PATH (install google-colab-cli or use --colab-out DIR): %w", err)
	}

	// Stage job.json, run_job.py, optional seeds/, and optional HF token into a single tarball
	stageDir, err := os.MkdirTemp("", "studio-kimodo-colab-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stageDir)
	if err := copyFile(manifestPath, filepath.Join(stageDir, "job.json")); err != nil {
		return err
	}
	if err := copyFile(workerScript, filepath.Join(stageDir, "run_job.py")); err != nil {
		return err
	}
	if seedsDir != "" {
		if entries, err := os.ReadDir(seedsDir); err == nil {
			dstSeeds := filepath.Join(stageDir, "seeds")
			_ = os.MkdirAll(dstSeeds, 0o755)
			for _, ent := range entries {
				if !ent.IsDir() {
					_ = copyFile(filepath.Join(seedsDir, ent.Name()), filepath.Join(dstSeeds, ent.Name()))
				}
			}
		}
	}
	if hfTok := resolveLocalHFToken(); hfTok != "" {
		_ = os.WriteFile(filepath.Join(stageDir, ".hf_token"), []byte(hfTok), 0o600)
	}

	jobTar := filepath.Join(os.TempDir(), fmt.Sprintf("studio-kimodo-job-%d.tar.gz", time.Now().UnixNano()))
	defer os.Remove(jobTar)
	tarCreate := exec.Command("tar", "-C", stageDir, "-czf", jobTar, ".")
	if out, err := tarCreate.CombinedOutput(); err != nil {
		return fmt.Errorf("pack colab job bundle failed: %w\n%s", err, string(out))
	}

	tag := fmt.Sprintf("kimodo_%d", time.Now().UnixNano())
	remoteInTar := fmt.Sprintf("/content/%s_in.tar.gz", tag)
	remoteOutTar := fmt.Sprintf("/content/%s_out.tar.gz", tag)

	up := exec.Command("colab", "upload", "-s", session, jobTar, remoteInTar)
	if out, err := up.CombinedOutput(); err != nil {
		return fmt.Errorf("colab upload to session %q failed (ensure session exists via `colab new -s %s --gpu L4` or `--gpu A100`): %w\n%s", session, session, err, strings.TrimSpace(string(out)))
	}

	autoSetupPy := "False"
	if autoSetup {
		autoSetupPy = "True"
	}
	// Execute bootstrap + run_job.py via `colab exec` (zero SSH keys required!)
	pyScript := fmt.Sprintf(`
import os, shutil, subprocess, sys, tarfile, tempfile, tomllib
from pathlib import Path

auto_setup = %s
remote_in = %q
remote_out = %q
model_name = %q
text_enc_dev = %q

work = Path(tempfile.mkdtemp(prefix="studio_kimodo_"))
with tarfile.open(remote_in, "r:gz") as tf:
    tf.extractall(work)

tok_file = work / ".hf_token"
if tok_file.is_file():
    dst_tok = Path.home() / ".cache" / "huggingface" / "token"
    dst_tok.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(tok_file, dst_tok)
    os.chmod(dst_tok, 0o600)
    tok_file.unlink()

if auto_setup:
    repo = Path("/content/kimodo_repo")
    if not (repo / ".git").is_dir():
        subprocess.run(["git", "clone", "--depth", "1", "https://github.com/nv-tlabs/kimodo.git", str(repo)], check=True)
    if str(repo) not in sys.path:
        sys.path.insert(0, str(repo))
    try:
        import kimodo, hydra, omegaconf, einops, bvhio, trimesh  # noqa: F401
    except ImportError:
        core_deps = [
            "hydra-core>=1.3", "omegaconf>=2.3", "einops>=0.7", "peft>=0.18",
            "transformers==5.1.0", "trimesh>=3.21.7", "bvhio",
            "scipy>=1.10", "pillow>=9.0", "tqdm>=4.0", "packaging>=21.0",
            "pydantic>=2.0", "filelock>=3.20.3",
        ]
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", *core_deps], check=True)

env = os.environ.copy()
repo_dir = Path("/content/kimodo_repo")
if repo_dir.is_dir():
    env["PYTHONPATH"] = str(repo_dir) + (":" + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
cache_root = Path("/content/kimodo_cache")
(cache_root / "hf").mkdir(parents=True, exist_ok=True)
(cache_root / "torch").mkdir(parents=True, exist_ok=True)
env["HF_HOME"] = str(cache_root / "hf")
env["TORCH_HOME"] = str(cache_root / "torch")
tok_dst = Path.home() / ".cache" / "huggingface" / "token"
if tok_dst.is_file():
    env["HF_TOKEN_PATH"] = str(tok_dst)

out_dir = work / "out"
out_dir.mkdir(parents=True, exist_ok=True)
cmd = [
    sys.executable,
    str(work / "run_job.py"),
    "--manifest", str(work / "job.json"),
    "--out-dir", str(out_dir),
    "--model", model_name,
    "--text-encoder-device", text_enc_dev,
]
proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
assert proc.stdout is not None
for line in proc.stdout:
    print(line, end="", flush=True)
rc = proc.wait()
if rc != 0:
    raise SystemExit(rc)

with tarfile.open(remote_out, "w:gz") as tf:
    for p in sorted(out_dir.rglob("*")):
        tf.add(p, arcname=str(p.relative_to(out_dir)))
shutil.rmtree(work, ignore_errors=True)
Path(remote_in).unlink(missing_ok=True)
print("COLAB_KIMODO_OK", remote_out)
`, autoSetupPy, remoteInTar, remoteOutTar, model, textEncDev)

	execCmd := exec.Command("colab", "exec", "-s", session, "--timeout", "1800")
	execCmd.Stdin = strings.NewReader(pyScript)
	if out, err := execCmd.CombinedOutput(); err != nil {
		return fmt.Errorf("colab kimodo exec failed: %w\n%s", err, string(out))
	}

	if err := os.MkdirAll(localOutDir, 0o755); err != nil {
		return err
	}
	localOutTar := filepath.Join(stageDir, "out_bundle.tar.gz")
	dl := exec.Command("colab", "download", "-s", session, remoteOutTar, localOutTar)
	if out, err := dl.CombinedOutput(); err != nil {
		return fmt.Errorf("colab download %s failed: %w\n%s", remoteOutTar, err, string(out))
	}
	tarExtract := exec.Command("tar", "-C", localOutDir, "-xzf", localOutTar)
	if out, err := tarExtract.CombinedOutput(); err != nil {
		return fmt.Errorf("extract colab output bundle failed: %w\n%s", err, string(out))
	}
	_ = exec.Command("colab", "rm", "-s", session, remoteOutTar).Run()
	return nil
}

func runKimodoOnRemoteHost(host, workerScript, manifestPath, seedsDir, localOutDir, model, textEncDev, cacheDir string) error {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	remoteWork := fmt.Sprintf("/tmp/studio-kimodo-%d", time.Now().UnixNano())

	// Use ~/server-access/gpu-lab/connect when targeting gpu-lab (matches asset-studio host access contract)
	if host == "gpu-lab" {
		connectScript := filepath.Join(homeDir, "server-access", "gpu-lab", "connect")
		cfgPath := filepath.Join(homeDir, "server-access", "gpu-lab", "config")
		idPath := filepath.Join(homeDir, "server-access", "gpu-lab", "identity")
		khPath := filepath.Join(homeDir, "server-access", "gpu-lab", "known_hosts")
		if _, statErr := os.Stat(connectScript); statErr == nil {
			sshRsh := fmt.Sprintf("ssh -F %s -i %s -o UserKnownHostsFile=%s", cfgPath, idPath, khPath)
			runSSH := func(cmdStr string) (string, error) {
				c := exec.Command(connectScript, cmdStr)
				out, err := c.CombinedOutput()
				return string(out), err
			}
			// Check that Kimodo venv exists on gpu-lab (prefer fast local SSD install if present)
			venvPy := ""
			for _, cand := range []string{
				"/mnt/e/Dev/gpu-lab/outputs/kimodo/venv/bin/python",
				"/mnt/den-nas-dev/gpu-lab/kimodo/.venv/bin/python",
				"$HOME/.cache/asset-studio/kimodo/.venv/bin/python",
			} {
				if _, err := runSSH(fmt.Sprintf("test -x %s", cand)); err == nil {
					venvPy = cand
					break
				}
			}
			if venvPy == "" {
				return fmt.Errorf("gpu-lab Kimodo venv not found; run `bash workers/py/motion_kimodo/setup.sh` on gpu-lab (or use --colab-out / --demo-bvh-dir)")
			}
			if _, err := runSSH(fmt.Sprintf("mkdir -p %s", remoteWork)); err != nil {
				return fmt.Errorf("gpu-lab mkdir %s failed: %w", remoteWork, err)
			}
			// Push manifest + stateless worker script (+ optional pose seeds directory)
			for _, f := range []string{manifestPath, workerScript} {
				rc := exec.Command("rsync", "-az", "-e", sshRsh, f, fmt.Sprintf("target:%s/", remoteWork))
				if out, err := rc.CombinedOutput(); err != nil {
					return fmt.Errorf("rsync push %s to gpu-lab failed: %w\n%s", f, err, string(out))
				}
			}
			if seedsDir != "" {
				rc := exec.Command("rsync", "-az", "-e", sshRsh, seedsDir, fmt.Sprintf("target:%s/", remoteWork))
				if out, err := rc.CombinedOutput(); err != nil {
					return fmt.Errorf("rsync push seeds to gpu-lab failed: %w\n%s", err, string(out))
				}
			}
			// Execute run_job.py on gpu-lab
			cacheArg := ""
			if cacheDir != "" {
				cacheArg = fmt.Sprintf(" --cache-dir %q", cacheDir)
			}
			remoteCmd := fmt.Sprintf(
				`export PATH="/usr/lib/wsl/lib:$HOME/.local/bin:$PATH"; %s %s/run_job.py --manifest %s/job.json --out-dir %s/out --model %q --text-encoder-device %q%s`,
				venvPy, remoteWork, remoteWork, remoteWork, model, textEncDev, cacheArg,
			)
			if out, err := runSSH(remoteCmd); err != nil {
				return fmt.Errorf("gpu-lab kimodo failed: %w\n%s", err, out)
			}
			// Pull results back
			pull := exec.Command("rsync", "-az", "-e", sshRsh, fmt.Sprintf("target:%s/out/", remoteWork), localOutDir+"/")
			if out, err := pull.CombinedOutput(); err != nil {
				return fmt.Errorf("rsync pull from gpu-lab failed: %w\n%s", err, string(out))
			}
			_, _ = runSSH(fmt.Sprintf("rm -rf %s", remoteWork))
			return nil
		}
	}

	// Generic SSH host via internal/providers/remote
	runner := remote.NewRunner(host)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	if _, err := runner.Exec(ctx, fmt.Sprintf("mkdir -p %s/out", remoteWork)); err != nil {
		return err
	}
	if err := runner.SyncTo(ctx, manifestPath, remoteWork+"/job.json"); err != nil {
		return err
	}
	if err := runner.SyncTo(ctx, workerScript, remoteWork+"/run_job.py"); err != nil {
		return err
	}
	if seedsDir != "" {
		if err := runner.SyncTo(ctx, seedsDir, remoteWork+"/"); err != nil {
			return err
		}
	}
	if _, err := runner.Exec(ctx, fmt.Sprintf("python3 %s/run_job.py --manifest %s/job.json --out-dir %s/out --model %q --text-encoder-device %q",
		remoteWork, remoteWork, remoteWork, model, textEncDev)); err != nil {
		return err
	}
	if err := runner.SyncFrom(ctx, remoteWork+"/out/", localOutDir+"/"); err != nil {
		return err
	}
	_, _ = runner.Exec(ctx, fmt.Sprintf("rm -rf %s", remoteWork))
	return nil
}

func copyFile(src, dst string) error {
	data, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dst, data, 0o644)
}
