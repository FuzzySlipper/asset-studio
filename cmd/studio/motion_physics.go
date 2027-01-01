package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

func resolveMotionPhysicsPython(explicit string) string {
	if explicit != "" {
		return explicit
	}
	if env := os.Getenv("MOTION_PHYSICS_PYTHON"); env != "" {
		return env
	}
	home, _ := os.UserHomeDir()
	candidates := []string{
		filepath.Join(home, ".cache", "asset-studio", "motion-physics", ".venv", "bin", "python"),
		"/mnt/den-nas-dev/gpu-lab/motion-physics/.venv/bin/python",
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c
		}
	}
	return "python3"
}

func runPythonJSON(ctx context.Context, pyBin string, script string, args []string) (map[string]any, string, error) {
	cmdArgs := append([]string{script}, args...)
	cmd := exec.CommandContext(ctx, pyBin, cmdArgs...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	rawOut := strings.TrimSpace(stdout.String())
	if err != nil {
		return nil, stderr.String(), fmt.Errorf("%s %s failed: %w\nstderr: %s\nstdout: %s", pyBin, filepath.Base(script), err, strings.TrimSpace(stderr.String()), rawOut)
	}
	// Find last JSON object in stdout in case upstream libraries printed info banners
	jsonStart := strings.Index(rawOut, "{")
	if jsonStart < 0 {
		return nil, stderr.String(), fmt.Errorf("expected JSON output from %s, got: %s", filepath.Base(script), rawOut)
	}
	// Try parsing from the first '{'; if that fails (e.g. log lines contained '{'), scan backwards
	var parsed map[string]any
	if uerr := json.Unmarshal([]byte(rawOut[jsonStart:]), &parsed); uerr != nil {
		// Scan for balanced top-level JSON object at end of output
		idx := strings.LastIndex(rawOut, "\n{")
		if idx >= 0 {
			uerr = json.Unmarshal([]byte(rawOut[idx+1:]), &parsed)
		}
		if uerr != nil {
			return nil, stderr.String(), fmt.Errorf("failed parsing JSON from %s: %w\nstdout: %s", filepath.Base(script), uerr, rawOut)
		}
	}
	return parsed, stderr.String(), nil
}

// buildPhysicsABComparison compares Step 1 humanoid audit metrics + Step 3 MuJoCo inverse-dynamics
// metrics for the exact same motion BEFORE vs AFTER physics tracking.
func buildPhysicsABComparison(
	beforeAudit map[string]any,
	afterAudit map[string]any,
	beforePhys map[string]any,
	afterPhys map[string]any,
	tracking map[string]any,
) map[string]any {
	extractAudit := func(a map[string]any) map[string]any {
		out := map[string]any{}
		if a == nil {
			return out
		}
		out["ok"], _ = a["ok"].(bool)
		clips, _ := a["clips"].([]any)
		if len(clips) == 0 {
			return out
		}
		c0, _ := clips[0].(map[string]any)
		out["maxSpikeDeg"] = jsonFloat(c0["maxFrameSpikeDeg"])
		hm, _ := c0["humanoid"].(map[string]any)
		if hm == nil {
			return out
		}
		if foot, ok := hm["foot"].(map[string]any); ok {
			out["minFootYMm"] = jsonFloat(foot["minFootYMm"])
			out["maxFootSlideMmPerSec"] = jsonFloat(foot["maxFootSlideMmPerSec"])
			out["p95FootSlideMmPerSec"] = jsonFloat(foot["p95FootSlideMmPerSec"])
			out["maxStanceDriftMm"] = jsonFloat(foot["maxStanceDriftMm"])
			out["measurementSource"] = foot["measurementSource"]
		}
		if sm, ok := hm["smoothness"].(map[string]any); ok {
			out["meanLogJerk"] = jsonFloat(sm["meanLogDimensionlessJerk"])
			out["maxHfEnergyRatio"] = jsonFloat(sm["maxHighFreqEnergyRatio"])
			out["maxReversalDeg"] = jsonFloat(sm["maxReversalDeg"])
		}
		if lc, ok := hm["loopContinuity"].(map[string]any); ok {
			out["loopVelCliffMps"] = jsonFloat(lc["maxVelocityCliffMps"])
		}
		return out
	}

	extractPhys := func(p map[string]any) map[string]any {
		out := map[string]any{}
		if p == nil {
			return out
		}
		out["ok"], _ = p["ok"].(bool)
		m, _ := p["metrics"].(map[string]any)
		if m == nil {
			return out
		}
		if air, ok := m["airborneResidualBW"].(map[string]any); ok {
			out["airborneResidualMaxBW"] = jsonFloat(air["max"])
		}
		if fr, ok := m["frictionConeExcessBW"].(map[string]any); ok {
			out["frictionExcessP95BW"] = jsonFloat(fr["p95"])
			out["frictionExcessMaxBW"] = jsonFloat(fr["max"])
		}
		if zmp, ok := m["zmpOutsideSupportMm"].(map[string]any); ok {
			out["zmpOutsideMeanMm"] = jsonFloat(zmp["mean"])
			out["zmpOutsideP95Mm"] = jsonFloat(zmp["p95"])
		}
		if jt, ok := m["jointTorqueNm"].(map[string]any); ok {
			out["jointTorqueP95Nm"] = jsonFloat(jt["p95Peak"])
			out["jointTorqueMaxNm"] = jsonFloat(jt["max"])
		}
		return out
	}

	bA := extractAudit(beforeAudit)
	aA := extractAudit(afterAudit)
	bP := extractPhys(beforePhys)
	aP := extractPhys(afterPhys)

	delta := func(a, b float64) float64 {
		return math.Round((a-b)*1000) / 1000
	}

	deltas := map[string]any{
		"minFootYMmDelta":           delta(jsonFloat(aA["minFootYMm"]), jsonFloat(bA["minFootYMm"])),
		"maxFootSlideMmPerSecDelta": delta(jsonFloat(aA["maxFootSlideMmPerSec"]), jsonFloat(bA["maxFootSlideMmPerSec"])),
		"p95FootSlideMmPerSecDelta": delta(jsonFloat(aA["p95FootSlideMmPerSec"]), jsonFloat(bA["p95FootSlideMmPerSec"])),
		"maxStanceDriftMmDelta":     delta(jsonFloat(aA["maxStanceDriftMm"]), jsonFloat(bA["maxStanceDriftMm"])),
		"maxSpikeDegDelta":          delta(jsonFloat(aA["maxSpikeDeg"]), jsonFloat(bA["maxSpikeDeg"])),
		"frictionExcessMaxBWDelta":  delta(jsonFloat(aP["frictionExcessMaxBW"]), jsonFloat(bP["frictionExcessMaxBW"])),
		"zmpOutsideP95MmDelta":      delta(jsonFloat(aP["zmpOutsideP95Mm"]), jsonFloat(bP["zmpOutsideP95Mm"])),
		"jointTorqueMaxNmDelta":     delta(jsonFloat(aP["jointTorqueMaxNm"]), jsonFloat(bP["jointTorqueMaxNm"])),
	}

	return map[string]any{
		"schema":   "physics-ab-report/1",
		"before":   map[string]any{"audit": bA, "physics": bP},
		"after":    map[string]any{"audit": aA, "physics": aP},
		"deltas":   deltas,
		"tracking": tracking,
	}
}

func runMotionPhysicsAudit(args []string) error {
	fs := flag.NewFlagSet("motion physics-audit", flag.ExitOnError)
	clipName := fs.String("clip", "", "Optional GLB clip name")
	fps := fs.Float64("fps", 30, "Sampling FPS for GLB / NPZ")
	massKg := fs.Float64("mass-kg", 75, "Target Parahuman mass in kg")
	station := fs.String("station", "", "Station load profile (anvil_work|chair_table|crate_2h|workbench_standing)")
	impactTimes := fs.String("impact-times", "", "Comma-separated impact timestamps in seconds")
	outPath := fs.String("out", "", "Optional path to save physics-audit/1 JSON")
	pyBin := fs.String("python", "", "Python executable with mujoco installed")
	jsonOut := fs.Bool("json", false, "Emit physics-audit/1 JSON")

	fs.Usage = func() {
		fmt.Println(`usage: studio motion physics-audit <clip.glb|.bvh|.npz|.soma.json> [--clip NAME] [--fps 30]
  [--mass-kg 75] [--station anvil_work|chair_table|crate_2h|workbench_standing]
  [--impact-times t1,t2] [--out audit.json] [--python /path/to/python] [--json]

  Runs CPU MuJoCo inverse dynamics (mj_inverse) on a Parahuman-matched 23-body humanoid
  to diagnose airborne floating residuals, friction-cone violations, ZMP balance margin,
  and peak internal joint torques (station- and impact-window-aware).`)
	}
	if len(args) == 0 || isHelpFlag(args[0]) {
		fs.Usage()
		return nil
	}
	takes := map[string]bool{
		"--clip": true, "-clip": true,
		"--fps": true, "-fps": true,
		"--mass-kg": true, "-mass-kg": true,
		"--station": true, "-station": true,
		"--impact-times": true, "-impact-times": true,
		"--out": true, "-out": true,
		"--python": true, "-python": true,
	}
	flagArgs, pos := splitFlagsAndPositionals(args, takes)
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if len(pos) != 1 {
		return fmt.Errorf("motion physics-audit: expected one input motion file")
	}

	inPath, err := filepath.Abs(pos[0])
	if err != nil {
		return err
	}
	repoRoot := findRepoRoot()
	script := filepath.Join(repoRoot, "workers", "py", "motion_physics", "inv_dynamics.py")
	py := resolveMotionPhysicsPython(*pyBin)

	pyArgs := []string{
		inPath,
		"--fps", fmt.Sprintf("%.3f", *fps),
		"--mass-kg", fmt.Sprintf("%.2f", *massKg),
	}
	if *clipName != "" {
		pyArgs = append(pyArgs, "--clip", *clipName)
	}
	if *station != "" {
		pyArgs = append(pyArgs, "--station", *station)
	}
	if *impactTimes != "" {
		pyArgs = append(pyArgs, "--impact-times", *impactTimes)
	}
	if *outPath != "" {
		absOut, _ := filepath.Abs(*outPath)
		pyArgs = append(pyArgs, "--out", absOut)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	parsed, _, err := runPythonJSON(ctx, py, script, pyArgs)
	if err != nil {
		return err
	}
	if *jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(parsed)
	}

	m, _ := parsed["metrics"].(map[string]any)
	air, _ := m["airborneResidualBW"].(map[string]any)
	fr, _ := m["frictionConeExcessBW"].(map[string]any)
	zmp, _ := m["zmpOutsideSupportMm"].(map[string]any)
	jt, _ := m["jointTorqueNm"].(map[string]any)
	okFlag, _ := parsed["ok"].(bool)
	status := "OK"
	if !okFlag {
		status = "WARN"
	}
	fmt.Printf("%s  physics-audit %s (%s, %.2fs, %.1f kg, MuJoCo %s)\n",
		status, parsed["clip"], parsed["sourceFormat"], jsonFloat(parsed["durationSec"]), jsonFloat(parsed["bodyMassKg"]), parsed["mujocoVersion"])
	fmt.Printf("    airborne-residual : max=%.3f BW (%.0f N @ t=%.2fs)\n", jsonFloat(air["max"]), jsonFloat(air["maxForceN"]), jsonFloat(air["worstTimeSec"]))
	fmt.Printf("    friction-excess   : p95=%.3f BW, max=%.3f BW (%.0f N @ t=%.2fs, mu=%.2f)\n", jsonFloat(fr["p95"]), jsonFloat(fr["max"]), jsonFloat(fr["maxForceN"]), jsonFloat(fr["worstTimeSec"]), jsonFloat(fr["mu"]))
	fmt.Printf("    zmp-outside-hull  : mean=%.1f mm, p95=%.1f mm, max=%.1f mm (@ t=%.2fs)\n", jsonFloat(zmp["mean"]), jsonFloat(zmp["p95"]), jsonFloat(zmp["max"]), jsonFloat(zmp["worstTimeSec"]))
	fmt.Printf("    peak-joint-torque : p95=%.1f N·m, max=%.1f N·m (%s @ t=%.2fs)\n", jsonFloat(jt["p95Peak"]), jsonFloat(jt["max"]), jt["worstJoint"], jsonFloat(jt["worstTimeSec"]))
	if flags, ok := parsed["flags"].([]any); ok {
		for _, raw := range flags {
			if fm, ok := raw.(map[string]any); ok {
				fmt.Printf("    [%s] %s\n", fm["code"], fm["message"])
			}
		}
	}
	return nil
}

func runMotionPhysics(args []string) error {
	fs := flag.NewFlagSet("motion physics", flag.ExitOnError)
	outGlb := fs.String("out", "", "Optional retargeted output GLB path (ue5-core-82 / mpfb-123 / mixamo-22)")
	outDir := fs.String("out-dir", "", "Output directory for physics artifacts, tracked SOMA/BVH, and A/B reports")
	mode := fs.String("mode", "protomotions", "Physics backend: protomotions | mujoco-pd")
	rig := fs.String("rig", "ue5-core-82", "Target retarget rig when emitting GLB")
	refRig := fs.String("reference-rig", "", "Reference skinned Parahuman GLB for retargeting and skinned audit-glb")
	sourceBvh := fs.String("source-bvh", "", "Optional Kimodo SOMA-77 .bvh template for articulated finger re-composition")
	sourceNpz := fs.String("source-npz", "", "Optional Kimodo SOMA-77 .npz source")
	station := fs.String("station", "", "Station load/proxy spec (anvil_work|chair_table|crate_2h|workbench_standing)")
	impactTimes := fs.String("impact-times", "", "Comma-separated impact timestamps in seconds")
	additiveSpec := fs.String("additive-spec", "", "Optional motion-spec/1 additive layer applied after physics")
	fingerRig := fs.String("finger-rig", "", "Optional weapon-rig/1 finger grip applied after physics")
	handPose := fs.String("hand-pose", "auto", "Finger policy: auto (animated source or relaxed default) | relaxed | source | neutral")
	wristSmoothHz := fs.Float64("wrist-smooth-hz", 5.0, "Zero-phase low-pass cutoff (Hz) for physics-tracked wrists (0 disables)")
	massKg := fs.Float64("mass-kg", 75, "Body mass (kg) for inverse-dynamics A/B audit")
	fps := fs.Float64("fps", 30, "Target FPS")
	abReport := fs.Bool("ab-report", false, "Run full Step 3 Controlled A/B comparison (BEFORE vs AFTER audit-glb + physics-audit)")
	critiqueOut := fs.String("critique-out", "", "Optional dir to render matching before_2x2.mp4 & after_2x2.mp4 proofs")
	protoRoot := fs.String("protomotions-root", "", "Optional path to NVlabs/ProtoMotions checkout")
	checkpoint := fs.String("checkpoint", "", "Optional path to ProtoMotions .ckpt")
	pyBin := fs.String("python", "", "Python executable with mujoco & protomotions installed")
	jsonOut := fs.Bool("json", false, "Emit JSON report")

	fs.Usage = func() {
		fmt.Println(`usage: studio motion physics <clip.npz|.bvh|.soma.json|.glb> [--out tracked.glb] [--out-dir DIR]
  [--mode protomotions|mujoco-pd] [--rig ue5-core-82|mpfb-123|mpfb-57-fps|mixamo-22] [--reference-rig char.glb]
  [--source-bvh orig.bvh] [--source-npz orig.npz] [--station ID] [--impact-times t1,t2]
  [--additive-spec tweak.motion.json] [--finger-rig weapon-rig.json]
  [--hand-pose auto|relaxed|source|neutral] [--wrist-smooth-hz 5.0] [--mass-kg 75] [--fps 30]
  [--ab-report] [--critique-out DIR] [--python /path/to/python] [--json]

  Step 3 physics-grounded motion tracking: tracks a kinematic SOMA motion through
  ProtoMotions' MuJoCo-verified anatomic_soma_bones_fsq RL policy (or pure MuJoCo PD),
  re-composes articulated Kimodo SOMA-77 fingers, retargets to Parahuman via the canonical
  SOMA bridge, and optionally runs a full BEFORE vs AFTER controlled A/B audit + 2x2 MP4 proof.`)
	}
	if len(args) == 0 || isHelpFlag(args[0]) {
		fs.Usage()
		return nil
	}
	takes := map[string]bool{
		"--out": true, "-out": true,
		"--out-dir": true, "-out-dir": true,
		"--mode": true, "-mode": true,
		"--rig": true, "-rig": true,
		"--reference-rig": true, "-reference-rig": true,
		"--source-bvh": true, "-source-bvh": true,
		"--source-npz": true, "-source-npz": true,
		"--station": true, "-station": true,
		"--impact-times": true, "-impact-times": true,
		"--additive-spec": true, "-additive-spec": true,
		"--finger-rig": true, "-finger-rig": true,
		"--hand-pose": true, "-hand-pose": true,
		"--wrist-smooth-hz": true, "-wrist-smooth-hz": true,
		"--mass-kg": true, "-mass-kg": true,
		"--fps": true, "-fps": true,
		"--critique-out": true, "-critique-out": true,
		"--protomotions-root": true, "-protomotions-root": true,
		"--checkpoint": true, "-checkpoint": true,
		"--python": true, "-python": true,
	}
	flagArgs, pos := splitFlagsAndPositionals(args, takes)
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	if len(pos) != 1 {
		return fmt.Errorf("motion physics: expected one input motion file")
	}

	inPath, err := filepath.Abs(pos[0])
	if err != nil {
		return err
	}
	workDir := *outDir
	if workDir == "" {
		if *outGlb != "" {
			workDir = filepath.Join(filepath.Dir(*outGlb), strings.TrimSuffix(filepath.Base(*outGlb), filepath.Ext(*outGlb))+"_physics")
		} else {
			workDir = strings.TrimSuffix(inPath, filepath.Ext(inPath)) + "_physics"
		}
	}
	workDir, _ = filepath.Abs(workDir)
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		return err
	}

	repoRoot := findRepoRoot()
	py := resolveMotionPhysicsPython(*pyBin)
	trackScript := filepath.Join(repoRoot, "workers", "py", "motion_physics", "track_physics.py")
	auditScript := filepath.Join(repoRoot, "workers", "py", "motion_physics", "inv_dynamics.py")

	trackArgs := []string{
		inPath,
		"--out-dir", workDir,
		"--mode", *mode,
		"--fps", fmt.Sprintf("%.3f", *fps),
		"--wrist-smooth-hz", fmt.Sprintf("%.3f", *wristSmoothHz),
	}
	if *sourceBvh != "" {
		absB, _ := filepath.Abs(*sourceBvh)
		trackArgs = append(trackArgs, "--source-bvh", absB)
	}
	if *sourceNpz != "" {
		absN, _ := filepath.Abs(*sourceNpz)
		trackArgs = append(trackArgs, "--source-npz", absN)
	}
	if *protoRoot != "" {
		trackArgs = append(trackArgs, "--protomotions-root", *protoRoot)
	}
	if *checkpoint != "" {
		trackArgs = append(trackArgs, "--checkpoint", *checkpoint)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	trackRes, _, err := runPythonJSON(ctx, py, trackScript, trackArgs)
	if err != nil {
		return err
	}

	// Pick best retarget input from tracker: prefer finger-preserved BVH if generated, else tracked soma.json
	trackedInput, _ := trackRes["trackedBvh"].(string)
	if trackedInput == "" {
		trackedInput, _ = trackRes["trackedSomaJson"].(string)
	}

	var absRefRig string
	if *refRig != "" {
		absRefRig, _ = filepath.Abs(*refRig)
	}

	needRetarget := *outGlb != "" || *abReport || *critiqueOut != ""
	var afterGlbPath, beforeGlbPath string
	var afterAudit, beforeAudit map[string]any

	if needRetarget {
		worker := nodeworker.New(repoRoot)
		defer func() { _ = worker.Close() }()

		retargetOne := func(srcFile, dstGlb string) (map[string]any, error) {
			params := map[string]any{
				"inGlb":      srcFile,
				"out":        dstGlb,
				"rig":        *rig,
				"targetRig":  *rig,
				"fps":        *fps,
				"canonical":  true,
				"writeMarks": true,
			}
			if absRefRig != "" {
				params["referenceRig"] = absRefRig
			}
			if *station != "" {
				params["stationPath"] = *station
			}
			if *additiveSpec != "" {
				absAdd, _ := filepath.Abs(*additiveSpec)
				params["additiveSpecPath"] = absAdd
			}
			if *fingerRig != "" {
				absFR, _ := filepath.Abs(*fingerRig)
				params["fingerRigPath"] = absFR
			}
			if strings.TrimSpace(*handPose) != "" {
				params["handMode"] = strings.TrimSpace(*handPose)
			}
			var parsed map[string]any
			if rerr := worker.Call(ctx, "motion.retarget", params, &parsed); rerr != nil {
				return nil, rerr
			}
			// Run full skinned audit-glb if reference-rig supplied so A/B compares identical skinned metrics
			auditParams := map[string]any{
				"glbPath":   dstGlb,
				"targetRig": *rig,
				"fps":       *fps,
			}
			if absRefRig != "" {
				auditParams["referenceRig"] = absRefRig
			}
			if *impactTimes != "" {
				var its []float64
				for _, tok := range strings.Split(*impactTimes, ",") {
					tok = strings.TrimSpace(tok)
					if tok != "" {
						var v float64
						if _, serr := fmt.Sscanf(tok, "%f", &v); serr == nil {
							its = append(its, v)
						}
					}
				}
				if len(its) > 0 {
					auditParams["impactTimesSec"] = its
				}
			}
			var ap map[string]any
			if aerr := worker.Call(ctx, "motion.auditGlb", auditParams, &ap); aerr == nil && ap != nil {
				return ap, nil
			}
			if au, ok := parsed["audit"].(map[string]any); ok {
				return au, nil
			}
			return parsed, nil
		}

		afterGlbPath = *outGlb
		if afterGlbPath == "" {
			afterGlbPath = filepath.Join(workDir, "after_physics.glb")
		}
		afterGlbPath, _ = filepath.Abs(afterGlbPath)
		afterAudit, err = retargetOne(trackedInput, afterGlbPath)
		if err != nil {
			return fmt.Errorf("retarget physics output: %w", err)
		}

		if *abReport || *critiqueOut != "" {
			// For BEFORE baseline, prefer the matching BVH or soma.json when input was an NPZ
			beforeSrc := inPath
			if strings.HasSuffix(strings.ToLower(beforeSrc), ".npz") {
				candBvh := strings.TrimSuffix(beforeSrc, filepath.Ext(beforeSrc)) + ".bvh"
				if *sourceBvh != "" {
					candBvh, _ = filepath.Abs(*sourceBvh)
				}
				if _, serr := os.Stat(candBvh); serr == nil {
					beforeSrc = candBvh
				}
			}
			beforeGlbPath = filepath.Join(workDir, "before_kinematic.glb")
			if !strings.HasSuffix(strings.ToLower(beforeSrc), ".npz") {
				beforeAudit, err = retargetOne(beforeSrc, beforeGlbPath)
				if err != nil {
					return fmt.Errorf("retarget BEFORE baseline: %w", err)
				}
			}
		}
	}

	outSummary := map[string]any{
		"schema":       "motion-physics-run/1",
		"ok":           true,
		"mode":         *mode,
		"input":        inPath,
		"workDir":      workDir,
		"physics":      trackRes,
		"afterGlb":     afterGlbPath,
		"beforeGlb":    beforeGlbPath,
		"afterAudit":   afterAudit,
		"beforeAudit":  beforeAudit,
	}

	if *abReport {
		runPhysAudit := func(src string) map[string]any {
			pArgs := []string{src, "--fps", fmt.Sprintf("%.3f", *fps), "--mass-kg", fmt.Sprintf("%.2f", *massKg)}
			if *station != "" {
				pArgs = append(pArgs, "--station", *station)
			}
			if *impactTimes != "" {
				pArgs = append(pArgs, "--impact-times", *impactTimes)
			}
			res, _, perr := runPythonJSON(ctx, py, auditScript, pArgs)
			if perr != nil {
				return map[string]any{"error": perr.Error()}
			}
			return res
		}
		beforePhysSrc := inPath
		if beforeGlbPath != "" {
			if _, serr := os.Stat(beforeGlbPath); serr == nil {
				beforePhysSrc = beforeGlbPath
			}
		}
		afterPhysSrc := trackedInput
		if afterGlbPath != "" {
			if _, serr := os.Stat(afterGlbPath); serr == nil {
				afterPhysSrc = afterGlbPath
			}
		}
		beforePhys := runPhysAudit(beforePhysSrc)
		afterPhys := runPhysAudit(afterPhysSrc)
		trackingMap, _ := trackRes["tracking"].(map[string]any)
		ab := buildPhysicsABComparison(beforeAudit, afterAudit, beforePhys, afterPhys, trackingMap)
		abBytes, _ := json.MarshalIndent(ab, "", "  ")
		abPath := filepath.Join(workDir, "ab_report.json")
		_ = os.WriteFile(abPath, append(abBytes, '\n'), 0o644)
		outSummary["abReportPath"] = abPath
		outSummary["abReport"] = ab
	}

	if *critiqueOut != "" && afterGlbPath != "" {
		cDir, _ := filepath.Abs(*critiqueOut)
		_ = os.MkdirAll(cDir, 0o755)
		renderOne := func(glb, outMp4, label string) error {
			pArgs := []string{
				glb,
				"--out", outMp4,
				"--video",
				"--views", "quad-2x2",
				"--clean",
				"--floor-grid",
				"--label", label,
			}
			if absRefRig != "" {
				pArgs = append(pArgs, "--character-glb", absRefRig)
			}
			if *station != "" {
				pArgs = append(pArgs, "--station", *station)
			}
			return runMotionPreview(pArgs)
		}
		afterMp4 := filepath.Join(cDir, "after_physics_2x2.mp4")
		if rerr := renderOne(afterGlbPath, afterMp4, "AFTER ("+*mode+" physics)"); rerr == nil {
			outSummary["afterVideo"] = afterMp4
		} else {
			fmt.Fprintf(os.Stderr, "warn: failed rendering after_physics_2x2.mp4: %v\n", rerr)
		}
		if beforeGlbPath != "" {
			if _, serr := os.Stat(beforeGlbPath); serr == nil {
				beforeMp4 := filepath.Join(cDir, "before_kinematic_2x2.mp4")
				if rerr := renderOne(beforeGlbPath, beforeMp4, "BEFORE (raw Kimodo)"); rerr == nil {
					outSummary["beforeVideo"] = beforeMp4
				} else {
					fmt.Fprintf(os.Stderr, "warn: failed rendering before_kinematic_2x2.mp4: %v\n", rerr)
				}
			}
		}
	}

	if *jsonOut {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(outSummary)
	}

	tm, _ := trackRes["tracking"].(map[string]any)
	fmt.Printf("OK  motion physics (%s) -> %s\n", *mode, workDir)
	fmt.Printf("    completed=%v  meanBodyErr=%.1f mm  p95=%.1f mm  max=%.1f mm  elapsed=%.2fs\n",
		tm["completedFullClip"], jsonFloat(tm["meanBodyTrackingErrMm"]), jsonFloat(tm["p95BodyTrackingErrMm"]), jsonFloat(tm["maxBodyTrackingErrMm"]), jsonFloat(tm["elapsedSec"]))
	if afterGlbPath != "" {
		fmt.Printf("    retargeted GLB: %s\n", afterGlbPath)
	}
	if ab, ok := outSummary["abReport"].(map[string]any); ok {
		b := ab["before"].(map[string]any)
		a := ab["after"].(map[string]any)
		bA, _ := b["audit"].(map[string]any)
		aA, _ := a["audit"].(map[string]any)
		bP, _ := b["physics"].(map[string]any)
		aP, _ := a["physics"].(map[string]any)
		fmt.Printf("    A/B BEFORE -> AFTER:\n")
		fmt.Printf("      foot min Y     : %.1f -> %.1f mm\n", jsonFloat(bA["minFootYMm"]), jsonFloat(aA["minFootYMm"]))
		fmt.Printf("      foot slide p95 : %.1f -> %.1f mm/s (max %.1f -> %.1f)\n",
			jsonFloat(bA["p95FootSlideMmPerSec"]), jsonFloat(aA["p95FootSlideMmPerSec"]),
			jsonFloat(bA["maxFootSlideMmPerSec"]), jsonFloat(aA["maxFootSlideMmPerSec"]))
		fmt.Printf("      stance drift   : %.1f -> %.1f mm\n", jsonFloat(bA["maxStanceDriftMm"]), jsonFloat(aA["maxStanceDriftMm"]))
		fmt.Printf("      friction max   : %.3f -> %.3f BW\n", jsonFloat(bP["frictionExcessMaxBW"]), jsonFloat(aP["frictionExcessMaxBW"]))
		fmt.Printf("      ZMP p95 margin : %.1f -> %.1f mm\n", jsonFloat(bP["zmpOutsideP95Mm"]), jsonFloat(aP["zmpOutsideP95Mm"]))
		fmt.Printf("      joint torque   : %.1f -> %.1f N·m (max)\n", jsonFloat(bP["jointTorqueMaxNm"]), jsonFloat(aP["jointTorqueMaxNm"]))
		fmt.Printf("      report         : %s\n", outSummary["abReportPath"])
	}
	return nil
}
