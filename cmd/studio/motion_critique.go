package main

import (
	"context"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// critiquePrompt goes to a reviewer who has not been told what changed. Naming the thing under review makes
// a critic look only there, which is how an open grip and a tiny weapon got past checks on swing timing.
const critiquePrompt = `These are screenshots from a first-person game, in order: %s

Open each one and look at it as a player would, then as a hard-to-please art director.

1. What is your overall reaction to each frame? What does your eye go to first?
2. What is the player holding, and does it read at a glance?
3. Does each frame look like a finished commercial first-person game? If not, why not?
4. List everything that looks wrong or weak, worst first, saying which frame. Cover the whole picture:
   the object, the hands and arms, size, placement, cropping, lighting and materials.

Judge only what you can see. Do not read any other files or guess at how the frames were made.
`

const videoCritiquePrompt = `This is a synchronized 2x2 multi-angle animation clip of a third-person game character on a 25 cm floor grid: %s

Watch the full clip carefully (top-left: 3/4 view, top-right: side, bottom-left: front, bottom-right: top-down) as a player first, then as a senior gameplay animation director.

1. Does the motion feel grounded, weighted, and alive—or floaty, robotic, or awkward?
2. Watch the feet against the 25 cm floor grid lines: do planted feet stay locked, or do they slide, skate, hover, or clip through the floor? Note exact timestamps.
3. Watch for loop-seam hitches, sudden pops, trembling joints, or unnatural blend transitions between actions. Note exact timestamps.
4. Check posture, spine/head life, arm/shoulder clearances, and contact with any shown prop or station blockout.
5. List everything that looks wrong or weak, worst first, with timestamps and which quadrant shows it most clearly.

Judge only what you can see in the video. Do not read any other files or guess at how the animation was created.
`

func builtinStationSpecMap(id string) map[string]any {
	switch strings.ToLower(strings.TrimSpace(id)) {
	case "anvil_work":
		return map[string]any{
			"schema":      "station-spec/1",
			"id":          "anvil_work",
			"standOrigin": []float64{0, 0, 0},
			"workSurface": map[string]any{"center": []float64{0, 0.85, 0.56}, "size": []float64{0.46, 0.04, 0.22}},
			"proxies": []map[string]any{
				{"id": "stump", "shape": "cylinder", "center": []float64{0, 0.28, 0.56}, "size": []float64{0.46, 0.56, 0.46}, "color": "#8b5e3c"},
				{"id": "anvil_body", "shape": "box", "center": []float64{0, 0.71, 0.56}, "size": []float64{0.48, 0.28, 0.22}, "color": "#64748b"},
				{"id": "workpiece", "shape": "box", "center": []float64{0.02, 0.865, 0.54}, "size": []float64{0.18, 0.03, 0.05}, "color": "#f97316"},
			},
			"props": map[string]any{
				"R": map[string]any{"preset": "hammer"},
				"L": map[string]any{"preset": "tongs"},
			},
		}
	case "chair_table":
		return map[string]any{
			"schema":      "station-spec/1",
			"id":          "chair_table",
			"standOrigin": []float64{0, 0, 0.38},
			"workSurface": map[string]any{"center": []float64{0, 0.45, 0}, "size": []float64{0.46, 0.04, 0.44}},
			"proxies": []map[string]any{
				{"id": "seat", "shape": "box", "center": []float64{0, 0.43, 0}, "size": []float64{0.46, 0.05, 0.44}, "color": "#a16207"},
				{"id": "backrest", "shape": "box", "center": []float64{0, 0.72, -0.20}, "size": []float64{0.46, 0.54, 0.05}, "color": "#854d0e"},
			},
		}
	case "crate_2h":
		return map[string]any{
			"schema":      "station-spec/1",
			"id":          "crate_2h",
			"standOrigin": []float64{0, 0, 0},
			"workSurface": map[string]any{"center": []float64{0, 0.36, 0.52}, "size": []float64{0.44, 0.36, 0.38}},
			"proxies": []map[string]any{
				{"id": "crate", "shape": "box", "center": []float64{0, 0.18, 0.52}, "size": []float64{0.44, 0.36, 0.38}, "color": "#b45309"},
			},
		}
	case "workbench_standing":
		return map[string]any{
			"schema":      "station-spec/1",
			"id":          "workbench_standing",
			"standOrigin": []float64{0, 0, 0},
			"workSurface": map[string]any{"center": []float64{0, 0.90, 0.55}, "size": []float64{1.4, 0.06, 0.65}},
			"proxies": []map[string]any{
				{"id": "bench", "shape": "box", "center": []float64{0, 0.45, 0.62}, "size": []float64{1.4, 0.90, 0.65}, "color": "#78716c"},
			},
		}
	}
	return nil
}

var attackClipRE = regexp.MustCompile(`(?i)slash|swing|chop|thrust|stab|strike|attack|punch|bash|fire|shoot`)

// critiqueMoments picks the frames that decide whether a clip works.
func critiqueMoments(name string, duration, strike, recover float64) []float64 {
	if strike <= 0 && !attackClipRE.MatchString(name) {
		return []float64{0}
	}
	if strike <= 0 {
		strike = duration * 0.28
	}
	if recover <= strike {
		recover = strike + (duration-strike)*0.45
	}
	return []float64{0, strike * 0.6, strike, (strike + recover) / 2}
}

func runMotionCritique(args []string) error {
	const usage = `usage: studio motion critique (<clip.glb> --clip NAME | <spec.motion.json> | --sequence <seq.json>) --out-dir DIR [--video] [--views quad-2x2] [--loop-cycles N] [--station SPEC|ID] [--diagnostics] [--times a,b,c] [--size PX] [preview flags...]

  Static FPS mode (default): renders key first-person frames without labels or overlays (frame-01.png, ...)
  and writes prompt.md for a fresh critic subagent.

  Video third-person / sequence mode (--video or --sequence): renders a clean 2x2 multi-angle MP4 (critique.mp4)
  over a 25 cm floor grid (auto-repeating loops 3x) plus an unprimed video prompt.md. Pass --diagnostics to also
  write a separate author-only diagnostics.mp4 (jerk trails, contact dots, CoM plumb-line) not linked in prompt.md.`
	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	var pass []string
	outDir, times, clip, size, viewsOpt, loopCycles, sequenceOpt, videoFPSOpt := "", "", "", "480", "", "", "", "30"
	asJSON, videoMode, wantDiagnostics, quiet := false, false, false, false
	input := ""
	sizeSet := false
	for i := 0; i < len(args); i++ {
		name, value, inline := strings.Cut(args[i], "=")
		take := func() string {
			if inline {
				return value
			}
			if i+1 < len(args) {
				i++
				return args[i]
			}
			return ""
		}
		switch "--" + strings.TrimLeft(name, "-") {
		case "--out-dir":
			outDir = take()
		case "--times":
			times = take()
		case "--size":
			size = take()
			sizeSet = true
		case "--views":
			viewsOpt = take()
		case "--loop-cycles":
			loopCycles = take()
		case "--video-fps":
			videoFPSOpt = take()
		case "--video":
			videoMode = true
		case "--diagnostics":
			wantDiagnostics = true
		case "--station-props", "--floor-grid", "--clean", "--skeleton", "--weapon-gizmos", "--headless":
			pass = append(pass, args[i])
		case "--sequence":
			sequenceOpt = take()
			videoMode = true
			pass = append(pass, "--sequence", sequenceOpt)
		case "--json":
			asJSON = true
		case "--quiet":
			quiet = true
		case "--clip":
			clip = take()
			pass = append(pass, "--clip", clip)
		default:
			if !strings.HasPrefix(args[i], "-") && input == "" {
				input = args[i]
			}
			pass = append(pass, args[i])
			if strings.HasPrefix(args[i], "-") && !inline && i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				i++
				pass = append(pass, args[i])
			}
		}
	}
	if !sizeSet && !videoMode {
		size = "960"
	}
	if outDir == "" || (input == "" && sequenceOpt == "") {
		return fmt.Errorf("motion critique: a clip, spec, or --sequence and --out-dir are required\n\n%s", usage)
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return err
	}
	absDir, err := filepath.Abs(outDir)
	if err != nil {
		return err
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}

	// Third-person / stitched-sequence blind video critique mode (`--video` or `--sequence`)
	if videoMode {
		if viewsOpt == "" {
			viewsOpt = "quad-2x2"
		}
		if loopCycles == "" && sequenceOpt == "" {
			// Default to 3x loop concatenation for likely looping clips so seam hitches jump out
			if strings.Contains(strings.ToLower(clip+" "+input), "loop") ||
				strings.Contains(strings.ToLower(clip+" "+input), "walk") ||
				strings.Contains(strings.ToLower(clip+" "+input), "idle") ||
				strings.Contains(strings.ToLower(clip+" "+input), "run") {
				loopCycles = "3"
			} else {
				loopCycles = "1"
			}
		}
		videoPath := filepath.Join(absDir, "critique.mp4")
		cmdArgs := append([]string{"motion", "preview"}, pass...)
		cmdArgs = append(cmdArgs,
			"--video", "--video-fps", videoFPSOpt,
			"--views", viewsOpt,
			"--clean", "--floor-grid", "--quiet",
			"--size", size,
			"--out", videoPath,
		)
		if loopCycles != "" && loopCycles != "1" {
			cmdArgs = append(cmdArgs, "--loop-cycles", loopCycles)
		}
		if out, err := exec.Command(self, cmdArgs...).CombinedOutput(); err != nil {
			return fmt.Errorf("motion critique --video: %w\n%s", err, out)
		}
		_ = os.Remove(strings.TrimSuffix(videoPath, ".mp4") + ".json")

		diagPath := ""
		if wantDiagnostics {
			diagPath = filepath.Join(absDir, "diagnostics.mp4")
			diagArgs := append([]string{"motion", "preview"}, pass...)
			diagArgs = append(diagArgs,
				"--video", "--video-fps", videoFPSOpt,
				"--views", viewsOpt,
				"--diagnostics", "--quiet",
				"--size", size,
				"--out", diagPath,
			)
			if loopCycles != "" && loopCycles != "1" {
				diagArgs = append(diagArgs, "--loop-cycles", loopCycles)
			}
			if out, err := exec.Command(self, diagArgs...).CombinedOutput(); err != nil {
				return fmt.Errorf("motion critique --diagnostics: %w\n%s", err, out)
			}
		}

		promptPath := filepath.Join(absDir, "prompt.md")
		prompt := fmt.Sprintf(videoCritiquePrompt, videoPath)
		if err := os.WriteFile(promptPath, []byte(prompt), 0o644); err != nil {
			return err
		}
		if asJSON {
			res := map[string]any{"ok": true, "mode": "video", "video": videoPath, "views": viewsOpt, "prompt": promptPath}
			if diagPath != "" {
				res["diagnosticsVideo"] = diagPath
			}
			return writeJSON(res)
		}
		if quiet {
			return nil
		}
		fmt.Printf("OK  video critique (%s) -> %s\n", viewsOpt, videoPath)
		if diagPath != "" {
			fmt.Printf("    author diagnostics -> %s (not referenced in prompt.md)\n", diagPath)
		}
		fmt.Printf("  Give %s to a fresh video-capable subagent. Do not tell it what changed.\n", promptPath)
		return nil
	}

	var moments []float64
	if times != "" {
		moments, err = parseFloatList(times)
	} else {
		moments, err = critiqueMomentsFor(input, clip)
	}
	if err != nil {
		return err
	}
	frames := make([]string, len(moments))
	errs := make([]error, len(moments))
	var wg sync.WaitGroup
	for i, t := range moments {
		frames[i] = filepath.Join(absDir, fmt.Sprintf("frame-%02d.png", i+1))
		wg.Add(1)
		go func() {
			defer wg.Done()
			cmdArgs := append([]string{"motion", "preview"}, pass...)
			cmdArgs = append(cmdArgs, "--views", "fps", "--clean", "--quiet", "--size", size,
				"--at", strconv.FormatFloat(t, 'f', 4, 64), "--out", frames[i])
			if out, err := exec.Command(self, cmdArgs...).CombinedOutput(); err != nil {
				errs[i] = fmt.Errorf("render t=%.3f: %w\n%s", t, err, out)
			}
			// The sidecar names the clip and carries measurements, neither of which a critic should see.
			_ = os.Remove(strings.TrimSuffix(frames[i], ".png") + ".json")
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	promptPath := filepath.Join(absDir, "prompt.md")
	prompt := fmt.Sprintf(critiquePrompt, strings.Join(frames, ", "))
	if err := os.WriteFile(promptPath, []byte(prompt), 0o644); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(map[string]any{"ok": true, "frames": frames, "times": moments, "prompt": promptPath})
	}
	fmt.Printf("OK  %d frames -> %s\n", len(frames), absDir)
	fmt.Printf("  Give %s to a fresh subagent (Sonnet, medium effort). Do not tell it what changed.\n", promptPath)
	return nil
}

func critiqueMomentsFor(input, clip string) ([]float64, error) {
	if strings.HasSuffix(strings.ToLower(input), ".json") {
		spec, err := readMotionSpec(input)
		if err != nil {
			return nil, err
		}
		name, _ := spec["name"].(string)
		duration, _ := spec["duration"].(float64)
		marks, _ := spec["marks"].(map[string]any)
		strike, _ := marks["strike"].(float64)
		recover, _ := marks["recover"].(float64)
		return critiqueMoments(name, duration, strike, recover), nil
	}
	abs, err := filepath.Abs(input)
	if err != nil {
		return nil, err
	}
	worker := nodeworker.New(findRepoRoot())
	defer func() { _ = worker.Close() }()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	var out struct {
		Report struct {
			Name     string  `json:"name"`
			Duration float64 `json:"duration"`
		} `json:"report"`
	}
	if err := worker.Call(ctx, "motion.validate", map[string]any{"glbPath": abs, "clip": clip, "fps": true}, &out); err != nil {
		return nil, err
	}
	return critiqueMoments(out.Report.Name, out.Report.Duration, 0, 0), nil
}

// applyClipOffset adds the fps-context `clipOffsets` entry with the longest matching clip-name prefix to the
// camera's fpsOffset, for games that shift the body per weapon at runtime. Baked clips only: a spec's weaponIk
// is solved relative to the eye, so a body offset would cancel out.
//
// A `clipTilts` entry then tilts the body about a point. The body stays still here, so the camera takes the
// opposite tilt and the move that goes with it.
func (c *fpsContextFile) applyClipOffset(clip string) {
	add, moved := longestPrefix(c.ClipOffsets, clip)
	tilt, tilted := longestPrefix(c.ClipTilts, clip)
	if !moved && !tilted {
		return
	}
	base := [3]float64{}
	if c.Camera == nil {
		c.Camera = map[string]any{}
	}
	if raw, ok := c.Camera["fpsOffset"].([]any); ok && len(raw) == 3 {
		for i := range base {
			base[i], _ = raw[i].(float64)
		}
	}
	offset := [3]float64{base[0] + add[0], base[1] + add[1], base[2] + add[2]}
	if tilted && tilt.PitchDeg != 0 {
		sin, cos := math.Sincos(tilt.PitchDeg * math.Pi / 180)
		up, forward := tilt.About[1]+offset[1], tilt.About[2]+offset[2]
		offset[1] = up*cos - forward*sin - tilt.About[1]
		offset[2] = up*sin + forward*cos - tilt.About[2]
		pitch, _ := c.Camera["pitchDeg"].(float64)
		c.Camera["pitchDeg"] = pitch - tilt.PitchDeg
	}
	c.Camera["fpsOffset"] = []any{offset[0], offset[1], offset[2]}
}

// longestPrefix is the entry whose key is the longest prefix of the clip's name, ignoring case.
func longestPrefix[T any](entries map[string]T, clip string) (T, bool) {
	var out T
	best, found := "", false
	for prefix, entry := range entries {
		if strings.HasPrefix(strings.ToLower(clip), strings.ToLower(prefix)) && (!found || len(prefix) > len(best)) {
			best, out, found = prefix, entry, true
		}
	}
	return out, found
}
