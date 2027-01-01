package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

type motionCaptureResultDoc struct {
	Schema           string         `json:"schema"`
	JobID            string         `json:"jobId"`
	Backend          string         `json:"backend"`
	Skeleton         string         `json:"skeleton"`
	ClipName         string         `json:"clipName"`
	OK               bool           `json:"ok"`
	SomaJsonPath     string         `json:"somaJsonPath"`
	SmplNpzPath      string         `json:"smplNpzPath,omitempty"`
	OverlayVideoPath string         `json:"overlayVideoPath,omitempty"`
	ElapsedSec       float64        `json:"elapsedSec,omitempty"`
	Stats            map[string]any `json:"stats,omitempty"`
}

var safeCaptureNameRE = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

func sanitizeCaptureClipName(raw string) string {
	base := strings.TrimSuffix(filepath.Base(strings.TrimSpace(raw)), filepath.Ext(raw))
	s := strings.Trim(safeCaptureNameRE.ReplaceAllString(base, "_"), "_")
	if s == "" {
		return "Captured_Motion"
	}
	return s
}

func runMotionCapture(args []string) error {
	const usage = `usage: studio motion capture (<video.mp4|webm|mov> | --from-smpl-npz FILE | --ingest-result DIR) --out <clip.glb> [flags]

  Extracts world-grounded 3D human motion from monocular video via GVHMR (on Colab, gpu-lab, or local CUDA),
  converts SMPL-X 22-joint trajectories to canonical soma-motion/1, retargets onto a fitted Parahuman rig,
  and optionally runs the shared Clip Finisher + 2x2 multi-angle critique render.

  Capture flags:
    --host colab|gpu-lab|local|<ssh-alias>   Execution host (default: colab)
    --colab-host ALIAS                       SSH alias when --host colab (default: colab-bake)
    --auto-setup                             Bootstrap GVHMR + open HF checkpoints on remote if missing (default: true)
    --gvhmr-root DIR                         Explicit GVHMR repo/root path override
    --start SEC                              Trim start timestamp in seconds (default: 0)
    --end SEC                                Trim end timestamp in seconds (default: 0 = full video)
    --fps N                                  Target capture/retarget FPS (default: 30)
    --clip-name NAME                         Output clip name (default: sanitized video basename)
    --static-cam                             Assume static/tripod camera (skip VO; default: true)
    --focal-mm N                             Optional camera full-frame focal length in mm
    --smooth-hz HZ                           Zero-phase Butterworth low-pass cutoff Hz (0 disables; default: 8.0)
    --align-facing +Z|none                   Align mean torso facing to +Z (default: +Z)
    --yaw-offset DEG                         Additional horizontal yaw offset in degrees (default: 0)
    --ground-clearance M                     Foot joint floor height in metres (default: 0.03)
    --center-mode auto|mean|initial|none     Horizontal XZ centering policy (default: auto)
    --overlay                                Render 2D ViTPose skeleton overlay MP4 alongside capture
    --from-smpl-npz FILE                     Convert existing .smpl.npz / hmr4d_results.pt locally without GPU
    --ingest-result DIR                      Ingest pre-run capture out-dir (result.json + *.soma.json) without GPU
    --work-dir DIR                           Directory for intermediate capture artifacts (soma.json, smpl.npz)

  Retarget / Finish / Critique flags:
    --out FILE.glb                           Final retargeted/finished GLB output (required)
    --rig ue5-core-82|mpfb-123|mpfb-57-fps|mixamo-22 Target skeleton profile (default: ue5-core-82)
    --reference-rig char.glb                 Fitted skinned character GLB for proportions, sole & finger solving
    --station ID|file.json                   Workstation context (anvil_work|chair_table|crate_2h|workbench_standing)
    --finish                                 Run Clip Finisher (auto-enabled by --loop/--root-offset/--hand-pin/--finger-rig)
    --loop                                   Close clip into a seamless C0/C1 loop
    --loop-blend-sec SEC                     Loop closure blend window in seconds (default: 0.25)
    --root-offset x,y,z                      Constant world root offset in metres (e.g. 0,0,0.14)
    --hand-pin SPEC                          Soft arm IK pin: R@0.58:x,y,z[|tip=x,y,z][|in=0.2][|hold=0.04][|out=0.2] (repeatable)
    --finger-rig FILE[,FILE2]                Weapon-rig/1 JSON(s) whose fingerQuaternions stay locked
    --finger-rig-l FILE                      Secondary left-hand weapon-rig/1 JSON
    --no-pin-feet                            Disable rolling-contact foot pinning during finish
    --strict-humanoid                        Run strict humanoid audit on final GLB
    --critique-out DIR                       Render clean 2x2 critique.mp4 + prompt.md to DIR
    --prop PRESET|GLB / --weapon-rig FILE    Primary (right-hand) prop for critique render
    --prop-l PRESET|GLB / --weapon-rig-l F   Secondary (left-hand) prop for critique render
    --station-props                          Auto-mount station props.R & props.L in critique render
    --json                                   Emit JSON summary`
	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}

	takes := map[string]bool{}
	for _, k := range []string{
		"out", "host", "colab-host", "gvhmr-root", "start", "end", "fps", "clip-name",
		"focal-mm", "smooth-hz", "align-facing", "yaw-offset", "ground-clearance", "center-mode",
		"from-smpl-npz", "ingest-result", "work-dir",
		"rig", "reference-rig", "station", "loop-blend-sec", "root-offset", "hand-pin",
		"finger-rig", "finger-rig-l", "critique-out", "prop", "weapon-rig", "prop-l", "weapon-rig-l",
	} {
		takes["--"+k], takes["-"+k] = true, true
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("motion capture", flag.ExitOnError)

	outPath := fs.String("out", "", "Output GLB path")
	host := fs.String("host", "colab", "Execution host: colab | gpu-lab | local | <ssh-alias>")
	colabHost := fs.String("colab-host", "colab-bake", "SSH alias used when --host colab")
	autoSetup := fs.Bool("auto-setup", true, "Run setup.sh on remote host if GVHMR is not yet installed")
	gvhmrRoot := fs.String("gvhmr-root", "", "Explicit GVHMR root or repo path")
	startSec := fs.Float64("start", 0, "Trim start time in seconds")
	endSec := fs.Float64("end", 0, "Trim end time in seconds (0 = full video)")
	fps := fs.Float64("fps", 30, "Target FPS")
	clipName := fs.String("clip-name", "", "Clip name override")
	staticCam := fs.Bool("static-cam", true, "Static camera (skip visual odometry)")
	focalMm := fs.Int("focal-mm", 0, "Optional full-frame focal length in mm")
	smoothHz := fs.Float64("smooth-hz", 8.0, "Zero-phase Butterworth cutoff Hz (0 disables)")
	alignFacing := fs.String("align-facing", "+Z", "Align torso facing (+Z|none)")
	yawOffset := fs.Float64("yaw-offset", 0, "Extra yaw rotation around +Y in degrees")
	groundClearance := fs.Float64("ground-clearance", 0.03, "Grounded foot clearance in metres")
	centerMode := fs.String("center-mode", "auto", "Horizontal centering mode (auto|mean|initial|none)")
	overlay := fs.Bool("overlay", false, "Render 2D ViTPose skeleton overlay MP4")
	fromSmplNpz := fs.String("from-smpl-npz", "", "Convert existing .smpl.npz / hmr4d_results.pt locally")
	ingestResult := fs.String("ingest-result", "", "Ingest existing capture result directory (result.json + *.soma.json)")
	workDirFlag := fs.String("work-dir", "", "Directory for capture intermediate files")

	rigProfile := fs.String("rig", "ue5-core-82", "Target skeleton profile")
	referenceRig := fs.String("reference-rig", "", "Fitted character GLB")
	stationArg := fs.String("station", "", "Workstation spec file or built-in ID")
	finishFlag := fs.Bool("finish", false, "Run shared Clip Finisher after retargeting")
	loopFlag := fs.Bool("loop", false, "Close loop seamlessly in Clip Finisher")
	loopBlendSec := fs.Float64("loop-blend-sec", 0.25, "Loop closure blend window in seconds")
	rootOffset := fs.String("root-offset", "", "Constant world root offset x,y,z in metres")
	var handPins multiStringFlag
	fs.Var(&handPins, "hand-pin", "Soft arm IK pin (repeatable)")
	fingerRig := fs.String("finger-rig", "", "Weapon-rig/1 JSON(s) (comma-separated) for finger locking")
	fingerRigL := fs.String("finger-rig-l", "", "Secondary left-hand weapon-rig/1 JSON")
	noPinFeet := fs.Bool("no-pin-feet", false, "Disable rolling-contact foot pinning")
	strictHumanoid := fs.Bool("strict-humanoid", false, "Run strict humanoid audit on output GLB")

	critiqueOut := fs.String("critique-out", "", "Optional directory to render clean 2x2 critique.mp4 + prompt.md")
	propArg := fs.String("prop", "", "Primary prop preset or GLB for critique")
	weaponRigArg := fs.String("weapon-rig", "", "Primary weapon-rig/1 JSON for critique")
	propLArg := fs.String("prop-l", "", "Secondary left-hand prop preset or GLB for critique")
	weaponRigLArg := fs.String("weapon-rig-l", "", "Secondary left-hand weapon-rig/1 JSON for critique")
	stationProps := fs.Bool("station-props", false, "Auto-mount station props in critique render")
	asJSON := fs.Bool("json", false, "Emit JSON output")

	_ = fs.Parse(flags)

	if strings.TrimSpace(*outPath) == "" {
		return fmt.Errorf("motion capture: --out <clip.glb> is required")
	}
	if strings.TrimSpace(*ingestResult) == "" && strings.TrimSpace(*fromSmplNpz) == "" && len(pos) < 1 {
		return fmt.Errorf("motion capture: provide <video.mp4>, --from-smpl-npz, or --ingest-result")
	}

	outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(outAbs), 0o755); err != nil {
		return err
	}

	repoRoot := findRepoRoot()
	workerScript := filepath.Join(repoRoot, "workers", "py", "motion_vid2mot", "run_job.py")
	setupScript := filepath.Join(repoRoot, "workers", "py", "motion_vid2mot", "setup.sh")

	resolvedClipName := strings.TrimSpace(*clipName)
	if resolvedClipName == "" {
		if len(pos) > 0 {
			resolvedClipName = sanitizeCaptureClipName(pos[0])
		} else if strings.TrimSpace(*fromSmplNpz) != "" {
			resolvedClipName = sanitizeCaptureClipName(*fromSmplNpz)
		} else {
			resolvedClipName = sanitizeCaptureClipName(outAbs)
		}
	}

	// Step 1: Resolve or run capture kernel -> captureDir with result.json + *.soma.json
	captureDir := strings.TrimSpace(*ingestResult)
	if captureDir != "" {
		captureDir, err = filepath.Abs(captureDir)
		if err != nil {
			return err
		}
	} else {
		if strings.TrimSpace(*workDirFlag) != "" {
			captureDir, err = filepath.Abs(strings.TrimSpace(*workDirFlag))
			if err != nil {
				return err
			}
		} else {
			captureDir = filepath.Join(filepath.Dir(outAbs), sanitizeCaptureClipName(outAbs)+"_capture")
		}
		if err := os.MkdirAll(captureDir, 0o755); err != nil {
			return err
		}

		manifest := map[string]any{
			"schema":           "motion-capture-job/1",
			"jobId":            fmt.Sprintf("cap-%d", time.Now().Unix()),
			"clipName":         resolvedClipName,
			"staticCamera":     *staticCam,
			"startSec":         *startSec,
			"fps":              *fps,
			"smoothCutoffHz":   *smoothHz,
			"alignFacing":      *alignFacing,
			"yawOffsetDeg":     *yawOffset,
			"groundClearanceM": *groundClearance,
			"centerMode":       *centerMode,
			"renderOverlay":    *overlay,
		}
		if *endSec > 0 {
			manifest["endSec"] = *endSec
		}
		if *focalMm > 0 {
			manifest["focalLengthMm"] = *focalMm
		}

		if strings.TrimSpace(*fromSmplNpz) != "" {
			npzAbs, err := filepath.Abs(strings.TrimSpace(*fromSmplNpz))
			if err != nil {
				return err
			}
			manPath := filepath.Join(captureDir, "job.json")
			mb, _ := json.MarshalIndent(manifest, "", "  ")
			if err := os.WriteFile(manPath, mb, 0o644); err != nil {
				return err
			}
			pyArgs := []string{workerScript, "--manifest", manPath, "--out-dir", captureDir, "--from-smpl-npz", npzAbs}
			if strings.TrimSpace(*gvhmrRoot) != "" {
				pyArgs = append(pyArgs, "--gvhmr-root", strings.TrimSpace(*gvhmrRoot))
			}
			cmd := exec.Command("python3", pyArgs...)
			if outBytes, err := cmd.CombinedOutput(); err != nil {
				return fmt.Errorf("motion capture (--from-smpl-npz) failed: %w\n%s", err, string(outBytes))
			}
		} else {
			vidAbs, err := filepath.Abs(pos[0])
			if err != nil {
				return err
			}
			if _, err := os.Stat(vidAbs); err != nil {
				return fmt.Errorf("motion capture: video not found at %s: %w", vidAbs, err)
			}

			hostTrim := strings.TrimSpace(*host)
			if strings.EqualFold(hostTrim, "local") {
				manifest["videoPath"] = vidAbs
				manPath := filepath.Join(captureDir, "job.json")
				mb, _ := json.MarshalIndent(manifest, "", "  ")
				if err := os.WriteFile(manPath, mb, 0o644); err != nil {
					return err
				}
				pyArgs := []string{workerScript, "--manifest", manPath, "--out-dir", captureDir}
				if strings.TrimSpace(*gvhmrRoot) != "" {
					pyArgs = append(pyArgs, "--gvhmr-root", strings.TrimSpace(*gvhmrRoot))
				}
				cmd := exec.Command("python3", pyArgs...)
				if outBytes, err := cmd.CombinedOutput(); err != nil {
					return fmt.Errorf("motion capture (local) failed: %w\n%s", err, string(outBytes))
				}
			} else {
				// Pre-trim locally via ffmpeg so we upload only the crisp target segment at target FPS!
				stagedVideo := filepath.Join(captureDir, "staged_input.mp4")
				if err := trimVideoLocally(vidAbs, stagedVideo, *startSec, *endSec, *fps); err != nil {
					return err
				}
				manifest["videoPath"] = "input.mp4"
				manifest["startSec"] = 0.0
				delete(manifest, "endSec")
				manPath := filepath.Join(captureDir, "job.json")
				mb, _ := json.MarshalIndent(manifest, "", "  ")
				if err := os.WriteFile(manPath, mb, 0o644); err != nil {
					return err
				}
				sshTarget := hostTrim
				isColab := strings.EqualFold(hostTrim, "colab")
				if isColab {
					sshTarget = strings.TrimSpace(*colabHost)
				}
				if err := runVid2MotOnRemoteHost(sshTarget, isColab, workerScript, setupScript, manPath, stagedVideo, captureDir, *autoSetup, strings.TrimSpace(*gvhmrRoot)); err != nil {
					return err
				}
			}
		}
	}

	// Step 2: Load result.json & locate canonical soma-motion/1 JSON
	resPath := filepath.Join(captureDir, "result.json")
	rawRes, err := os.ReadFile(resPath)
	if err != nil {
		return fmt.Errorf("motion capture: missing %s: %w", resPath, err)
	}
	var capRes motionCaptureResultDoc
	if err := json.Unmarshal(rawRes, &capRes); err != nil {
		return fmt.Errorf("motion capture: parse %s: %w", resPath, err)
	}
	if !capRes.OK || strings.TrimSpace(capRes.SomaJsonPath) == "" {
		return fmt.Errorf("motion capture: kernel returned non-ok or empty somaJsonPath in %s", resPath)
	}
	somaAbs := capRes.SomaJsonPath
	if !filepath.IsAbs(somaAbs) {
		somaAbs = filepath.Join(captureDir, somaAbs)
	}
	if _, err := os.Stat(somaAbs); err != nil {
		return fmt.Errorf("motion capture: soma JSON not found at %s: %w", somaAbs, err)
	}
	if capRes.ClipName != "" && strings.TrimSpace(*clipName) == "" {
		resolvedClipName = capRes.ClipName
	}

	// Resolve optional rig/finger paths
	var refAbs string
	if strings.TrimSpace(*referenceRig) != "" {
		refAbs, err = filepath.Abs(strings.TrimSpace(*referenceRig))
		if err != nil {
			return err
		}
	}
	var fingerRigResolved string
	if strings.TrimSpace(*fingerRig) != "" {
		var resolved []string
		for _, part := range strings.Split(*fingerRig, ",") {
			p := strings.TrimSpace(part)
			if p == "" {
				continue
			}
			abs, err := filepath.Abs(p)
			if err != nil {
				return err
			}
			resolved = append(resolved, abs)
		}
		fingerRigResolved = strings.Join(resolved, ",")
	}
	var fingerRigLAbs string
	if strings.TrimSpace(*fingerRigL) != "" {
		fingerRigLAbs, err = filepath.Abs(strings.TrimSpace(*fingerRigL))
		if err != nil {
			return err
		}
	}

	wantFinish := *finishFlag || *loopFlag || strings.TrimSpace(*rootOffset) != "" ||
		len(handPins) > 0 || fingerRigResolved != "" || fingerRigLAbs != ""

	retargetOut := outAbs
	if wantFinish {
		retargetOut = filepath.Join(captureDir, sanitizeCaptureClipName(resolvedClipName)+"_retargeted.glb")
	}

	// Step 3: Canonical SOMA/SMPL-X -> target rig retargeting
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()

	retParams := map[string]any{
		"inGlb":      somaAbs,
		"out":        retargetOut,
		"rig":        *rigProfile,
		"targetRig":  *rigProfile,
		"clip":       resolvedClipName,
		"fps":        *fps,
		"loop":       *loopFlag,
		"canonical":  true,
		"writeMarks": true,
	}
	if refAbs != "" {
		retParams["referenceRig"] = refAbs
	}
	if strings.TrimSpace(*stationArg) != "" {
		retParams["stationPath"] = strings.TrimSpace(*stationArg)
	}
	if fingerRigResolved != "" && !wantFinish {
		retParams["fingerRigPath"] = fingerRigResolved
	}

	ctxR, cancelR := context.WithTimeout(context.Background(), 180*time.Second)
	var retOut map[string]any
	err = worker.Call(ctxR, "motion.retarget", retParams, &retOut)
	cancelR()
	if err != nil {
		return fmt.Errorf("motion capture: retarget failed: %w", err)
	}

	finalAudit, _ := retOut["audit"].(map[string]any)
	var finishOut map[string]any

	// Step 4: Optional shared Clip Finisher pass (loop closure, rolling foot pins, dual finger rigs, root offset, soft arm IK pins)
	if wantFinish {
		finParams := map[string]any{
			"inGlb":            retargetOut,
			"out":              outAbs,
			"rig":              *rigProfile,
			"fps":              *fps,
			"loop":             *loopFlag,
			"loopTravelMode":   "auto",
			"pinFeet":          !*noPinFeet,
			"useMarksContacts": false,
		}
		if *loopFlag && *loopBlendSec > 0 {
			finParams["loopBlendSec"] = *loopBlendSec
		}
		if refAbs != "" {
			finParams["referenceRig"] = refAbs
		}
		if strings.TrimSpace(*stationArg) != "" {
			finParams["stationPath"] = strings.TrimSpace(*stationArg)
		}
		if strings.TrimSpace(*rootOffset) != "" {
			finParams["rootOffset"] = strings.TrimSpace(*rootOffset)
		}
		if len(handPins) > 0 {
			finParams["handPins"] = []string(handPins)
		}
		if fingerRigResolved != "" {
			finParams["fingerRigPath"] = fingerRigResolved
		}
		if fingerRigLAbs != "" {
			finParams["fingerRigLPath"] = fingerRigLAbs
		}
		if strings.TrimSpace(*weaponRigArg) != "" {
			if abs, err := filepath.Abs(strings.TrimSpace(*weaponRigArg)); err == nil {
				finParams["weaponRigPath"] = abs
			}
		}
		if strings.TrimSpace(*weaponRigLArg) != "" {
			if abs, err := filepath.Abs(strings.TrimSpace(*weaponRigLArg)); err == nil {
				finParams["weaponRigLPath"] = abs
			}
		}
		ctxF, cancelF := context.WithTimeout(context.Background(), 180*time.Second)
		err = worker.Call(ctxF, "motion.finish", finParams, &finishOut)
		cancelF()
		if err != nil {
			return fmt.Errorf("motion capture: finish failed: %w", err)
		}
		if a, ok := finishOut["afterAudit"].(map[string]any); ok {
			finalAudit = a
		}
	}

	if *strictHumanoid {
		ctxA, cancelA := context.WithTimeout(context.Background(), 90*time.Second)
		aParams := map[string]any{
			"glbPath":        outAbs,
			"targetRig":      *rigProfile,
			"loop":           *loopFlag,
			"fps":            *fps,
			"strictHumanoid": true,
		}
		if refAbs != "" {
			aParams["referenceRig"] = refAbs
		}
		if strings.TrimSpace(*stationArg) != "" {
			aParams["stationPath"] = strings.TrimSpace(*stationArg)
		}
		if strings.TrimSpace(*weaponRigArg) != "" {
			if abs, err := filepath.Abs(strings.TrimSpace(*weaponRigArg)); err == nil {
				aParams["weaponRigPath"] = abs
			}
		} else if fingerRigResolved != "" {
			aParams["weaponRigPath"] = fingerRigResolved
		}
		if strings.TrimSpace(*weaponRigLArg) != "" {
			if abs, err := filepath.Abs(strings.TrimSpace(*weaponRigLArg)); err == nil {
				aParams["weaponRigLPath"] = abs
			}
		} else if fingerRigLAbs != "" {
			aParams["weaponRigLPath"] = fingerRigLAbs
		}
		var strictRes map[string]any
		if aErr := worker.Call(ctxA, "motion.auditGlb", aParams, &strictRes); aErr == nil {
			finalAudit = strictRes
		}
		cancelA()
	}

	// Step 5: Optional 2x2 multi-angle critique render (supporting dual props!)
	critDirAbs := ""
	if strings.TrimSpace(*critiqueOut) != "" {
		critDirAbs, err = filepath.Abs(strings.TrimSpace(*critiqueOut))
		if err != nil {
			return err
		}
		cArgs := []string{outAbs, "--out-dir", critDirAbs, "--video", "--views", "quad-2x2"}
		if *loopFlag {
			cArgs = append(cArgs, "--loop-cycles", "3")
		}
		if refAbs != "" {
			cArgs = append(cArgs, "--character-glb", refAbs)
		}
		if strings.TrimSpace(*stationArg) != "" {
			cArgs = append(cArgs, "--station", strings.TrimSpace(*stationArg))
		}
		if *stationProps {
			cArgs = append(cArgs, "--station-props")
		}
		if strings.TrimSpace(*propArg) != "" {
			cArgs = append(cArgs, "--prop", strings.TrimSpace(*propArg))
		}
		if strings.TrimSpace(*weaponRigArg) != "" {
			cArgs = append(cArgs, "--weapon-rig", strings.TrimSpace(*weaponRigArg))
		}
		if strings.TrimSpace(*propLArg) != "" {
			cArgs = append(cArgs, "--prop-l", strings.TrimSpace(*propLArg))
		}
		if strings.TrimSpace(*weaponRigLArg) != "" {
			cArgs = append(cArgs, "--weapon-rig-l", strings.TrimSpace(*weaponRigLArg))
		}
		if *asJSON {
			cArgs = append(cArgs, "--quiet")
		}
		if err := runMotionCritique(cArgs); err != nil {
			return fmt.Errorf("motion capture: critique render failed: %w", err)
		}
	}

	summary := map[string]any{
		"ok":            true,
		"out":           outAbs,
		"clipName":      resolvedClipName,
		"rig":           *rigProfile,
		"captureDir":    captureDir,
		"somaJsonPath":  somaAbs,
		"captureStats":  capRes.Stats,
		"finished":      wantFinish,
		"audit":         finalAudit,
	}
	if critDirAbs != "" {
		summary["critiqueDir"] = critDirAbs
	}
	if *asJSON {
		return writeJSON(summary)
	}
	score, rc := scoreHumanoidAudit(finalAudit, *loopFlag)
	fmt.Printf("OK  motion capture (%s -> %s) -> %s\n", resolvedClipName, *rigProfile, outAbs)
	fmt.Printf("    soma=%s  audit ok=%v score=%.1f footMin=%.1fmm slide=%.1fmm/s spike=%.1fdeg\n",
		somaAbs, rc.OK, score, rc.FootMinMm, rc.FootSlideMmPerS, rc.MaxSpikeDeg)
	if critDirAbs != "" {
		fmt.Printf("    critique=%s\n", critDirAbs)
	}
	return nil
}

func trimVideoLocally(srcVideo, dstMp4 string, startSec, endSec, fps float64) error {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		return fmt.Errorf("motion capture requires ffmpeg on PATH to trim/normalize video: %w", err)
	}
	args := []string{"-y", "-v", "error"}
	if startSec > 0 {
		args = append(args, "-ss", fmt.Sprintf("%.3f", startSec))
	}
	args = append(args, "-i", srcVideo)
	if endSec > startSec {
		args = append(args, "-t", fmt.Sprintf("%.3f", endSec-startSec))
	}
	args = append(args,
		"-vf", fmt.Sprintf("fps=%.3f,scale=trunc(iw/2)*2:trunc(ih/2)*2", fps),
		"-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-an",
		dstMp4,
	)
	cmd := exec.Command("ffmpeg", args...)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("ffmpeg trim %s failed: %w\n%s", srcVideo, err, string(out))
	}
	return nil
}

func runVid2MotOnRemoteHost(
	sshTarget string,
	isColab bool,
	workerScript, setupScript, manifestPath, stagedVideo, localOutDir string,
	autoSetup bool,
	gvhmrRootOverride string,
) error {
	homeDir, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	remoteWork := fmt.Sprintf("/tmp/studio-vid2mot-%d", time.Now().UnixNano())

	var sshArgs []string
	var scpArgs []string
	sshDest := sshTarget

	if sshTarget == "gpu-lab" {
		cfgPath := filepath.Join(homeDir, "server-access", "gpu-lab", "config")
		idPath := filepath.Join(homeDir, "server-access", "gpu-lab", "identity")
		khPath := filepath.Join(homeDir, "server-access", "gpu-lab", "known_hosts")
		if _, statErr := os.Stat(cfgPath); statErr == nil {
			sshArgs = []string{"-F", cfgPath, "-i", idPath, "-o", "UserKnownHostsFile=" + khPath, "-o", "BatchMode=yes"}
			scpArgs = []string{"-F", cfgPath, "-i", idPath, "-o", "UserKnownHostsFile=" + khPath, "-o", "BatchMode=yes"}
			sshDest = "target"
		}
	} else {
		sshArgs = []string{"-o", "BatchMode=yes", "-o", "ConnectTimeout=120"}
		scpArgs = []string{"-o", "BatchMode=yes", "-o", "ConnectTimeout=120"}
	}

	runSSH := func(cmdStr string) (string, error) {
		a := append(append([]string{}, sshArgs...), sshDest, cmdStr)
		c := exec.Command("ssh", a...)
		out, err := c.CombinedOutput()
		return string(out), err
	}
	pushFile := func(localPath, remotePath string) error {
		a := append(append([]string{}, scpArgs...), localPath, fmt.Sprintf("%s:%s", sshDest, remotePath))
		c := exec.Command("scp", a...)
		if out, err := c.CombinedOutput(); err != nil {
			return fmt.Errorf("scp push %s -> %s:%s failed: %w\n%s", localPath, sshDest, remotePath, err, string(out))
		}
		return nil
	}

	if out, err := runSSH(fmt.Sprintf("mkdir -p %s/out", remoteWork)); err != nil {
		return fmt.Errorf("remote mkdir on %s failed: %w\n%s", sshTarget, err, out)
	}

	// Determine GVHMR root & Python interpreter on remote host
	defaultRoot := "$HOME/.cache/asset-studio/gvhmr"
	useSysPy := "0"
	if isColab || strings.HasPrefix(strings.ToLower(sshTarget), "colab") {
		defaultRoot = "/content/gvhmr"
		useSysPy = "1"
	} else if sshTarget == "gpu-lab" {
		defaultRoot = "/mnt/den-nas-dev/gpu-lab/gvhmr"
	}
	if gvhmrRootOverride != "" {
		defaultRoot = gvhmrRootOverride
	}

	checkCmd := fmt.Sprintf(
		`test -d %s/repo/hmr4d && test -f %s/repo/inputs/checkpoints/gvhmr/gvhmr_siga24_release.ckpt`,
		defaultRoot, defaultRoot,
	)
	if _, err := runSSH(checkCmd); err != nil {
		if !autoSetup {
			return fmt.Errorf("GVHMR not installed on %s at %s (pass --auto-setup or run workers/py/motion_vid2mot/setup.sh)", sshTarget, defaultRoot)
		}
		if err := pushFile(setupScript, remoteWork+"/setup.sh"); err != nil {
			return err
		}
		setupCmd := fmt.Sprintf(`VID2MOT_ROOT=%s VID2MOT_USE_SYSTEM_PYTHON=%s bash %s/setup.sh`, defaultRoot, useSysPy, remoteWork)
		if out, err := runSSH(setupCmd); err != nil {
			return fmt.Errorf("remote GVHMR setup on %s failed: %w\n%s", sshTarget, err, out)
		}
	}

	// Push stateless kernel, manifest, and trimmed input clip
	if err := pushFile(workerScript, remoteWork+"/run_job.py"); err != nil {
		return err
	}
	if err := pushFile(manifestPath, remoteWork+"/job.json"); err != nil {
		return err
	}
	if err := pushFile(stagedVideo, remoteWork+"/input.mp4"); err != nil {
		return err
	}

	pyPick := fmt.Sprintf(`PY_BIN="%s/.venv/bin/python"; if [ ! -x "$PY_BIN" ]; then PY_BIN="$(command -v python3)"; fi`, defaultRoot)
	runCmd := fmt.Sprintf(
		`%s; export PATH="/usr/lib/wsl/lib:$HOME/.local/bin:$PATH"; "$PY_BIN" %s/run_job.py --manifest %s/job.json --out-dir %s/out --gvhmr-root %s`,
		pyPick, remoteWork, remoteWork, remoteWork, defaultRoot,
	)
	if out, err := runSSH(runCmd); err != nil {
		return fmt.Errorf("remote GVHMR capture on %s failed: %w\n%s", sshTarget, err, out)
	}

	// Pull out/ back cleanly via tar-over-ssh (works even on minimal Colab containers without rsync!)
	tarCmd := append(append([]string{}, sshArgs...), sshDest, fmt.Sprintf("tar -C %s/out -cf - .", remoteWork))
	sshProc := exec.Command("ssh", tarCmd...)
	tarProc := exec.Command("tar", "-C", localOutDir, "-xf", "-")
	pipe, err := sshProc.StdoutPipe()
	if err != nil {
		return err
	}
	tarProc.Stdin = pipe
	var sshErrBuf, tarErrBuf strings.Builder
	sshProc.Stderr = &sshErrBuf
	tarProc.Stderr = &tarErrBuf
	if err := tarProc.Start(); err != nil {
		return err
	}
	if err := sshProc.Start(); err != nil {
		return err
	}
	sshWaitErr := sshProc.Wait()
	tarWaitErr := tarProc.Wait()
	if sshWaitErr != nil || tarWaitErr != nil {
		return fmt.Errorf("pull capture results from %s failed (ssh=%v %s; tar=%v %s)",
			sshTarget, sshWaitErr, sshErrBuf.String(), tarWaitErr, tarErrBuf.String())
	}

	_, _ = runSSH(fmt.Sprintf("rm -rf %s", remoteWork))
	return nil
}
