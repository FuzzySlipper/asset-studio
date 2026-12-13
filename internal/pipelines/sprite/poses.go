package sprite

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
)

// ProgressFunc optionally receives stage progress updates (0..1, message).
type ProgressFunc func(frac float64, msg string)

// PosesOptions configures executing the `sprite-poses` stage.
type PosesOptions struct {
	PoseID                string // optional: run only this pose ID (or add it if new)
	Layout                string // optional override when adding/updating a pose ("2x2" or "4x4")
	Provider              string // "gemini-api" (default), "adopt"
	Model                 string // default "gemini-nano-banana-3"
	ParentPose            string // optional parent pose ID for pose chaining
	Prompt                string // optional pose-specific prompt override
	Resolution            string // e.g. "2K" (default)
	PreviousInteractionID string // optional explicit Nano Banana 3 interaction ID to chain from
	Force                 bool   // regenerate even if source_path already exists
}

// ParsePosesArgs parses CLI extraArgs / JSON args into PosesOptions.
func ParsePosesArgs(args map[string]any, extraArgs []string) PosesOptions {
	opts := PosesOptions{
		Resolution: "2K",
	}
	getStr := func(k string) string {
		if args == nil {
			return ""
		}
		if s, ok := args[k].(string); ok {
			return strings.TrimSpace(s)
		}
		return ""
	}
	opts.PoseID = getStr("pose")
	opts.Layout = getStr("layout")
	opts.Provider = getStr("provider")
	opts.Model = getStr("model")
	opts.ParentPose = getStr("parent")
	opts.Prompt = getStr("prompt")
	if r := getStr("res"); r != "" {
		opts.Resolution = r
	}
	opts.PreviousInteractionID = getStr("previous_interaction_id")
	if b, ok := args["force"].(bool); ok {
		opts.Force = b
	}

	for i := 0; i < len(extraArgs); i++ {
		tok := extraArgs[i]
		val := ""
		hasEq := false
		if k, v, ok := strings.Cut(tok, "="); ok {
			tok, val, hasEq = k, v, true
		}
		next := func() string {
			if hasEq {
				return val
			}
			if i+1 < len(extraArgs) {
				i++
				return extraArgs[i]
			}
			return ""
		}
		switch tok {
		case "--pose":
			opts.PoseID = next()
		case "--layout":
			opts.Layout = next()
		case "--provider":
			opts.Provider = next()
		case "--model":
			opts.Model = next()
		case "--parent":
			opts.ParentPose = next()
		case "--prompt":
			opts.Prompt = next()
		case "--res":
			if r := next(); r != "" {
				opts.Resolution = r
			}
		case "--previous-interaction-id":
			opts.PreviousInteractionID = next()
		case "--force":
			opts.Force = true
		}
	}
	return opts
}

// BuildPosePrompt builds a clean 2x2 or 4x4 directional sprite sheet prompt honoring 3D-friendly orthographic conventions.
func BuildPosePrompt(spec *SpriteSpec, pose PoseSpec) string {
	var b strings.Builder
	views := strings.Join(spec.Views, " / ")
	if pose.Layout == "4x4" {
		b.WriteString(fmt.Sprintf("Create a crisp 4x4 orthographic game sprite animation sheet for %q (%s). ", spec.Name, pose.ID))
		b.WriteString(fmt.Sprintf("4 rows (top-to-bottom = %s) by 4 columns (left-to-right = 4 sequential animation frames of %s). ", views, pose.Label))
	} else {
		b.WriteString(fmt.Sprintf("Create a crisp 2x2 orthographic game sprite turnaround sheet for %q (%s). ", spec.Name, pose.ID))
		b.WriteString(fmt.Sprintf("4 equal quadrant cells (Top-Left = Front, Top-Right = Right profile, Bottom-Left = Back, Bottom-Right = Left profile; views: %s) showing pose: %s. ", views, pose.Label))
	}
	if spec.Ortho3DReady {
		b.WriteString("Strict 0-degree orthographic camera (no perspective distortion, no cinematic depth-of-field), true handedness across all views, identical character scale and shared horizontal ground baseline across every cell, isolated on a fully transparent background with zero grid lines, borders, text, or drop shadows. ")
	}
	if spec.StylePrompt != "" {
		b.WriteString("Style & character design: ")
		b.WriteString(spec.StylePrompt)
		b.WriteString(". ")
	}
	if pose.Prompt != "" {
		b.WriteString("Pose specifics: ")
		b.WriteString(pose.Prompt)
	}
	return strings.TrimSpace(b.String())
}

// RunPoses executes the `sprite-poses` stage for a character-sprite workspace.
func RunPoses(ctx context.Context, assetDir string, opts PosesOptions, progress ProgressFunc) (map[string]any, error) {
	if progress == nil {
		progress = func(float64, string) {}
	}
	spec, err := LoadSpec(assetDir)
	if err != nil {
		return nil, fmt.Errorf("sprite-poses requires sprite.json (run `studio pipeline init <dir> --kind character-sprite` first): %w", err)
	}
	if err := os.MkdirAll(filepath.Join(assetDir, "sprites", "poses"), 0o755); err != nil {
		return nil, err
	}

	// If --pose specifies a new pose ID not yet in sprite.json, register it cleanly.
	if opts.PoseID != "" {
		found := false
		for i := range spec.Poses {
			if spec.Poses[i].ID == opts.PoseID {
				found = true
				if opts.Layout != "" {
					if _, _, fpv, lErr := ParseLayout(opts.Layout, len(spec.Views)); lErr == nil {
						spec.Poses[i].Layout = opts.Layout
						spec.Poses[i].FramesPerView = fpv
					}
				}
				if opts.ParentPose != "" {
					spec.Poses[i].ParentPose = opts.ParentPose
				}
				if opts.Prompt != "" {
					spec.Poses[i].Prompt = opts.Prompt
				}
				break
			}
		}
		if !found {
			layout := opts.Layout
			if layout == "" {
				layout = "2x2"
			}
			_, _, fpv, lErr := ParseLayout(layout, len(spec.Views))
			if lErr != nil {
				return nil, lErr
			}
			spec.Poses = append(spec.Poses, PoseSpec{
				ID:            opts.PoseID,
				Label:         humanizeID(opts.PoseID),
				Layout:        layout,
				FramesPerView: fpv,
				HeightRatio:   1.0,
				FPS:           8,
				Loop:          true,
				Prompt:        opts.Prompt,
				ParentPose:    opts.ParentPose,
				SourcePath:    filepath.ToSlash(filepath.Join("sprites", "poses", opts.PoseID+".png")),
			})
		}
	}

	// Build target list
	targets := make([]int, 0, len(spec.Poses))
	for i, p := range spec.Poses {
		if opts.PoseID != "" && p.ID != opts.PoseID {
			continue
		}
		targets = append(targets, i)
	}
	if len(targets) == 0 {
		return nil, fmt.Errorf("no matching poses in sprite.json")
	}

	provider := opts.Provider
	if provider == "" {
		provider = spec.DefaultProvider
	}
	model := opts.Model
	if model == "" {
		model = spec.DefaultModel
	}

	conceptAbs := ""
	for _, cand := range []string{spec.ConceptRef, "source.png", "concept.png"} {
		if cand == "" {
			continue
		}
		p := cand
		if !filepath.IsAbs(p) {
			p = filepath.Join(assetDir, p)
		}
		if _, sErr := os.Stat(p); sErr == nil {
			conceptAbs = p
			break
		}
	}

	generated := 0
	adopted := 0
	for idx, ti := range targets {
		pose := &spec.Poses[ti]
		outRel := pose.SourcePath
		if outRel == "" {
			outRel = filepath.ToSlash(filepath.Join("sprites", "poses", pose.ID+".png"))
			pose.SourcePath = outRel
		}
		outAbs := filepath.Join(assetDir, outRel)
		frac := float64(idx) / float64(len(targets))

		if _, sErr := os.Stat(outAbs); sErr == nil && !opts.Force {
			adopted++
			progress(frac+0.5/float64(len(targets)), fmt.Sprintf("verified existing pose sheet %s (%s)", pose.ID, outRel))
			continue
		}
		if provider == "adopt" || provider == "manual" {
			return nil, fmt.Errorf("pose sheet %s missing at %s (provider=%s)", pose.ID, outRel, provider)
		}
		if provider != "gemini-api" {
			return nil, fmt.Errorf("unsupported sprite-poses provider %q (supported: gemini-api, adopt)", provider)
		}

		// Resolve parent reference sheet + interaction ID for pose chaining
		var inputs []string
		if conceptAbs != "" {
			inputs = append(inputs, conceptAbs)
		}
		prevID := opts.PreviousInteractionID
		if pose.ParentPose != "" {
			for _, other := range spec.Poses {
				if other.ID == pose.ParentPose {
					pAbs := filepath.Join(assetDir, other.SourcePath)
					if _, sErr := os.Stat(pAbs); sErr == nil {
						inputs = append(inputs, pAbs)
					}
					if prevID == "" && other.InteractionID != "" {
						prevID = other.InteractionID
					}
					break
				}
			}
		}

		promptText := BuildPosePrompt(spec, *pose)
		progress(frac+0.1/float64(len(targets)), fmt.Sprintf("generating pose %s (%s) via %s (%s)", pose.ID, pose.Layout, provider, model))

		geminiBin, binErr := resolveGeminiAPIBin()
		if binErr != nil {
			return nil, binErr
		}
		cmdArgs := buildGeminiImageArgs(model, outAbs, opts.Resolution, inputs, prevID, promptText)

		cmd := exec.CommandContext(ctx, geminiBin, cmdArgs...)
		rawOut, runErr := cmd.CombinedOutput()
		if runErr != nil {
			return nil, fmt.Errorf("gemini-api pose %s failed: %w\n%s", pose.ID, runErr, string(rawOut))
		}

		// Extract interaction_id / response_id if present in JSON output
		if id := parseGeminiInteractionID(rawOut); id != "" {
			pose.InteractionID = id
		}
		pose.Provider = provider
		pose.Model = model
		pose.CreatedAt = time.Now().UTC().Format(time.RFC3339)

		// Ensure transparent background if the generator returned an opaque backdrop
		if im, rErr := imgops.ReadPNG(outAbs); rErr == nil && !hasTransparency(im) {
			cut := imgops.Despeckle(imgops.FloodCutout(im, 18), 2)
			_ = imgops.WritePNG(outAbs, cut)
		}
		generated++
	}

	if err := SaveSpec(assetDir, spec); err != nil {
		return nil, err
	}
	progress(1.0, fmt.Sprintf("sprite-poses complete (%d generated, %d existing)", generated, adopted))
	return map[string]any{
		"pose_sheets": generated + adopted,
		"generated":   generated,
		"existing":    adopted,
		"provider":    provider,
		"model":       model,
	}, nil
}

func resolveGeminiAPIBin() (string, error) {
	if p, err := exec.LookPath("gemini-api"); err == nil {
		return p, nil
	}
	home, _ := os.UserHomeDir()
	cand := filepath.Join(home, ".local", "bin", "gemini-api")
	if _, err := os.Stat(cand); err == nil {
		return cand, nil
	}
	return "", fmt.Errorf("gemini-api CLI not found on PATH or at %s", cand)
}

func buildGeminiImageArgs(model, outAbs, resolution string, inputs []string, prevID, promptText string) []string {
	cmdArgs := []string{
		"image",
		"-m", model,
		"--aspect-ratio", "1:1",
		"--background", "transparent",
		"--output-mime-type", "image/png",
		"--thinking-level", "high",
		"--out", outAbs,
		"--output-format", "json",
	}
	if resolution != "" {
		cmdArgs = append(cmdArgs, "--image-size", resolution)
	}
	if len(inputs) > 0 {
		cmdArgs = append(cmdArgs, "--input-resolution", "high")
		for _, inp := range inputs {
			cmdArgs = append(cmdArgs, "--input", inp)
		}
	}
	if prevID != "" {
		cmdArgs = append(cmdArgs, "--previous-interaction-id", prevID)
	}
	cmdArgs = append(cmdArgs, promptText)
	return cmdArgs
}

func parseGeminiInteractionID(raw []byte) string {
	s := strings.TrimSpace(string(raw))
	start := strings.IndexByte(s, '{')
	end := strings.LastIndexByte(s, '}')
	if start < 0 || end <= start {
		return ""
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(s[start:end+1]), &doc); err != nil {
		return ""
	}
	return extractInteractionID(doc)
}

func extractInteractionID(doc map[string]any) string {
	for _, k := range []string{"response_id", "responseId", "interaction_id", "interactionId", "id"} {
		if v, ok := doc[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	for _, nestedKey := range []string{"interaction", "response", "data", "result"} {
		if sub, ok := doc[nestedKey].(map[string]any); ok {
			if id := extractInteractionID(sub); id != "" {
				return id
			}
		}
	}
	return ""
}

func hasTransparency(im image.Image) bool {
	b := im.Bounds()
	w, h := b.Dx(), b.Dy()
	if w == 0 || h == 0 {
		return false
	}
	// Sample corners first (fast path)
	for _, pt := range [][2]int{{b.Min.X, b.Min.Y}, {b.Max.X - 1, b.Min.Y}, {b.Min.X, b.Max.Y - 1}, {b.Max.X - 1, b.Max.Y - 1}} {
		_, _, _, a := im.At(pt[0], pt[1]).RGBA()
		if a < 0x8000 {
			return true
		}
	}
	return false
}
