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
	const usage = `usage: studio motion critique (<clip.glb> --clip NAME | <spec.motion.json>) --out-dir DIR [--times a,b,c] [--size PX] [preview flags: --fps-context, --prop, --weapon-rig, --character-glb, ...]

  Renders a clip's key first-person frames without labels or overlays (frame-01.png, ...) and writes prompt.md
  for a critic who has not seen the work. Give the prompt to a fresh subagent (Sonnet at medium effort is enough).
  Do not say what you changed or what to look at: the point is to hear about problems you were not looking for.`
	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	var pass []string
	outDir, times, clip, size, asJSON := "", "", "", "960", false
	input := ""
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
		case "--json":
			asJSON = true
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
	if outDir == "" || input == "" {
		return fmt.Errorf("motion critique: a clip or spec and --out-dir are required\n\n%s", usage)
	}
	var moments []float64
	var err error
	if times != "" {
		moments, err = parseFloatList(times)
	} else {
		moments, err = critiqueMomentsFor(input, clip)
	}
	if err != nil {
		return err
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
