package pipelines

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/jobs"
)

type nb3ClayOpts struct {
	Views       int
	ImageSize   string
	ConceptPath string
	StyleRefs   []string
	Prompt      string
	Model       string
}

func parseOrbitBankBackend(args map[string]any, extra []string) (string, nb3ClayOpts) {
	backend := strings.ToLower(strings.TrimSpace(stringArg(args, "backend", "")))
	opts := nb3ClayOpts{
		Views:       8,
		ImageSize:   strings.TrimSpace(stringArg(args, "imageSize", "2K")),
		ConceptPath: strings.TrimSpace(stringArg(args, "concept", "")),
		Prompt:      strings.TrimSpace(stringArg(args, "prompt", "")),
		Model:       strings.TrimSpace(stringArg(args, "model", "")),
	}
	appendRefs := func(raw string) {
		for _, part := range strings.Split(raw, ",") {
			if p := strings.TrimSpace(part); p != "" {
				opts.StyleRefs = append(opts.StyleRefs, p)
			}
		}
	}
	if sr := strings.TrimSpace(stringArg(args, "styleRef", "")); sr != "" {
		appendRefs(sr)
	}
	if rawList, ok := args["styleRefs"].([]any); ok {
		for _, item := range rawList {
			if s, ok := item.(string); ok {
				appendRefs(s)
			}
		}
	}
	if v, ok := args["views"].(float64); ok && v >= 12 {
		opts.Views = 12
	}
	if opts.ImageSize == "" {
		opts.ImageSize = "2K"
	}

	nextVal := func(i int) (string, int) {
		arg := extra[i]
		if idx := strings.IndexByte(arg, '='); idx > 0 {
			return arg[idx+1:], i
		}
		if i+1 < len(extra) {
			return extra[i+1], i + 1
		}
		return "", i
	}
	for i := 0; i < len(extra); i++ {
		a := extra[i]
		key := a
		if idx := strings.IndexByte(a, '='); idx > 0 {
			key = a[:idx]
		}
		switch key {
		case "--backend":
			var v string
			v, i = nextVal(i)
			backend = strings.ToLower(strings.TrimSpace(v))
		case "--views":
			var v string
			v, i = nextVal(i)
			if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil && n >= 12 {
				opts.Views = 12
			}
		case "--image-size":
			var v string
			v, i = nextVal(i)
			if strings.TrimSpace(v) != "" {
				opts.ImageSize = strings.TrimSpace(v)
			}
		case "--concept":
			var v string
			v, i = nextVal(i)
			opts.ConceptPath = strings.TrimSpace(v)
		case "--style-ref":
			var v string
			v, i = nextVal(i)
			appendRefs(v)
		case "--prompt":
			var v string
			v, i = nextVal(i)
			opts.Prompt = strings.TrimSpace(v)
		case "--model":
			var v string
			v, i = nextVal(i)
			opts.Model = strings.TrimSpace(v)
		}
	}
	if backend == "" {
		backend = "h3"
	}
	return backend, opts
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

func (r *Runner) runNB3ClayOrbitBank(ctx context.Context, emit *jobs.Emitter, absAsset string, opts nb3ClayOpts) (map[string]any, error) {
	geminiBin, err := resolveGeminiAPIBin()
	if err != nil {
		return nil, err
	}
	conceptPath := opts.ConceptPath
	if conceptPath == "" {
		conceptPath = filepath.Join(absAsset, "source.png")
	} else if !filepath.IsAbs(conceptPath) {
		conceptPath = filepath.Join(absAsset, conceptPath)
	}
	if _, err := os.Stat(conceptPath); err != nil {
		return nil, fmt.Errorf("nb3-clay missing concept image %s: %w", conceptPath, err)
	}

	resolvedStyleRefs := make([]string, 0, len(opts.StyleRefs))
	for _, ref := range opts.StyleRefs {
		p := ref
		if !filepath.IsAbs(p) {
			if _, err := os.Stat(filepath.Join(absAsset, p)); err == nil {
				p = filepath.Join(absAsset, p)
			} else {
				p = filepath.Join(r.RepoRoot, p)
			}
		}
		if _, err := os.Stat(p); err != nil {
			return nil, fmt.Errorf("nb3-clay missing style-ref image %s: %w", p, err)
		}
		resolvedStyleRefs = append(resolvedStyleRefs, p)
	}

	bankDir := filepath.Join(absAsset, "orbit", "bank_nb3_clay")
	clayScript := filepath.Join(r.RepoRoot, "workers", "py", "vdtm_math", "clay_grids.py")

	emit.Progress(0.10, fmt.Sprintf("rendering %d calibrated clay views from proxy.glb", opts.Views))
	renderCmd := exec.CommandContext(ctx, "python3", clayScript, "render",
		"--asset-dir", absAsset,
		"--out-dir", bankDir,
		"--views", strconv.Itoa(opts.Views),
	)
	renderOut, err := renderCmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("clay_grids.py render failed: %w\n%s", err, string(renderOut))
	}
	var plan struct {
		Views int `json:"views"`
		Grids []struct {
			Index int    `json:"index"`
			Name  string `json:"name"`
			Path  string `json:"path"`
		} `json:"grids"`
	}
	if err := json.Unmarshal(renderOut, &plan); err != nil {
		return nil, fmt.Errorf("parse clay_grids render JSON: %w\n%s", err, string(renderOut))
	}

	extraStyle := ""
	if opts.Prompt != "" {
		extraStyle = " " + opts.Prompt
	}

	clayImgIdx := 2 + len(resolvedStyleRefs)
	var grid0Intro string
	if len(resolvedStyleRefs) > 0 {
		styleIdxDesc := "Image 2"
		if len(resolvedStyleRefs) > 1 {
			styleIdxDesc = fmt.Sprintf("Images 2-%d", 1+len(resolvedStyleRefs))
		}
		grid0Intro = fmt.Sprintf(
			"Image 1 is the CHARACTER CONCEPT (character identity, face, hair, outfit colors, and motifs). %s is the LOCKED ART STYLE GROUNDING REFERENCE (exact artistic medium, brushwork, dithering/stippling grain, palette saturation, shading ramps, and level of detail). Repaint the 2x2 grid of four 3D grey clay character sculpt views in Image %d (top-left Front 0°, top-right Right Side 90°, bottom-left Back 180°, bottom-right Left Side 270°) by adapting Image 1's character onto the clay sculpts while STRICTLY matching the artistic style, brushwork, texture crunch, and color ramps of %s — do NOT smooth, airbrush, or drift toward generic glossy 3D CGI.",
			styleIdxDesc, clayImgIdx, styleIdxDesc,
		)
	} else {
		grid0Intro = "Image 1 is the LOCKED CHARACTER CONCEPT AND ART STYLE GROUNDING (character identity, face, hair, outfit colors/motifs, AND exact artistic medium, brushwork, texture grain/stippling, palette, and shading language). Repaint the 2x2 grid of four 3D grey clay character sculpt views in Image 2 (top-left Front 0°, top-right Right Side 90°, bottom-left Back 180°, bottom-right Left Side 270°) by adapting Image 1's character and EXACT rendering style onto the clay sculpts — preserve Image 1's brushwork, texture crunch, and color ramps without smoothing into generic glossy 3D CGI."
	}

	gridPrompts := []string{
		grid0Intro + extraStyle +
			fmt.Sprintf(" STRICT GEOMETRY LOCK: preserve the exact 2x2 grid layout and keep EVERY pixel of all four silhouettes, positions, scale, proportions, limbs, fingers, head orientation, clothing folds, and discrete 3D armor shapes 100%% identical to Image %d — paint only surface colors and material textures directly onto the ACTUAL sculpted clothes, skin, and armor pieces without adding fake painted-on straps or moving, resizing, or re-posing any view. Even flat studio lighting with zero cast shadows, zero grid lines, zero text, on a fully transparent background.", clayImgIdx),
		"Now repaint this matching 2x2 grid of the four intermediate 3/4 grey clay sculpt views (top-left Front-Right 45°, top-right Back-Right 135°, bottom-left Back-Left 225°, bottom-right Front-Left 315°) of the EXACT same character from the previous turn, keeping 100% consistent face, hair, skin tone, clothing, discrete armor, boots, AND the exact locked art style/brushwork/texture crunch from the previous turn." + extraStyle +
			" STRICT GEOMETRY LOCK: keep EVERY pixel of all four silhouettes, positions, scale, limbs, fingers, head orientation, clothing folds, and armor shapes 100% identical to this clay grid — paint only surface colors and textures directly onto the actual clay sculpts without moving, resizing, or re-posing any view. Even flat studio lighting with zero cast shadows, zero grid lines, zero text, on a fully transparent background.",
		"Now repaint this final matching 2x2 grid of four oblique grey clay sculpt views (top-left 20°, top-right 110°, bottom-left 200°, bottom-right 290°) of the EXACT same character from the previous turns, keeping 100% consistent face, hair, skin tone, clothing, armor, boots, and locked brushwork/texture crunch." + extraStyle +
			" STRICT GEOMETRY LOCK: keep EVERY pixel of all four silhouettes, positions, scale, limbs, fingers, head orientation, clothing folds, and armor shapes 100% identical to this clay grid. Even flat studio lighting with zero cast shadows, zero grid lines, zero text, on a fully transparent background.",
	}

	paintedPaths := make([]string, 0, len(plan.Grids))
	responseIDs := make([]string, 0, len(plan.Grids))
	usedPrompts := make([]string, 0, len(plan.Grids))
	prevID := ""

	for i, g := range plan.Grids {
		prog := 0.25 + 0.55*float64(i)/float64(max(1, len(plan.Grids)))
		emit.Progress(prog, fmt.Sprintf("painting clay grid %d/%d (%s) via Nano Banana 3 (%s)", i+1, len(plan.Grids), g.Name, opts.ImageSize))

		outGrid := filepath.Join(bankDir, "clay", fmt.Sprintf("painted_%d_%s.png", g.Index, g.Name))
		promptText := gridPrompts[min(i, len(gridPrompts)-1)]
		usedPrompts = append(usedPrompts, promptText)

		cmdArgs := []string{"image", promptText, "--background", "transparent", "--aspect-ratio", "1:1", "--image-size", opts.ImageSize, "--out", outGrid, "--output-format", "json"}
		if opts.Model != "" {
			cmdArgs = append(cmdArgs, "--model", opts.Model)
		}
		if i == 0 {
			cmdArgs = append(cmdArgs, "--input", conceptPath)
			for _, sr := range resolvedStyleRefs {
				cmdArgs = append(cmdArgs, "--input", sr)
			}
			cmdArgs = append(cmdArgs, "--input", g.Path)
		} else {
			cmdArgs = append(cmdArgs, "--previous-interaction-id", prevID, "--input", g.Path)
		}

		cmd := exec.CommandContext(ctx, geminiBin, cmdArgs...)
		outBytes, err := cmd.CombinedOutput()
		if err != nil {
			return nil, fmt.Errorf("gemini-api image (grid %d %s) failed: %w\n%s", i, g.Name, err, string(outBytes))
		}
		var resp struct {
			ResponseID string `json:"response_id"`
			Path       string `json:"path"`
		}
		if jErr := json.Unmarshal(outBytes, &resp); jErr != nil {
			return nil, fmt.Errorf("parse gemini-api JSON (grid %d): %w\n%s", i, jErr, string(outBytes))
		}
		if resp.ResponseID == "" {
			return nil, fmt.Errorf("gemini-api returned empty response_id on grid %d", i)
		}
		prevID = resp.ResponseID
		responseIDs = append(responseIDs, resp.ResponseID)
		if resp.Path != "" {
			outGrid = resp.Path
		}
		paintedPaths = append(paintedPaths, outGrid)
	}

	emit.Progress(0.88, "splitting painted grids and measuring silhouette IoU")
	splitCmd := exec.CommandContext(ctx, "python3", clayScript, "split",
		"--out-dir", bankDir,
		"--grids", strings.Join(paintedPaths, ","),
	)
	splitOut, err := splitCmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("clay_grids.py split failed: %w\n%s", err, string(splitOut))
	}
	var splitRes map[string]any
	if err := json.Unmarshal(splitOut, &splitRes); err != nil {
		return nil, fmt.Errorf("parse clay_grids split JSON: %w\n%s", err, string(splitOut))
	}

	modelName := opts.Model
	if modelName == "" {
		modelName = "gemini-3.1-flash-image-preview"
	}
	metaDoc := map[string]any{
		"backend":      "nb3-clay",
		"model":        modelName,
		"loras":        []string{},
		"concept":      conceptPath,
		"style_refs":   resolvedStyleRefs,
		"style_prompt": opts.Prompt,
		"grid_prompts": usedPrompts,
		"views":        plan.Views,
		"image_size":   opts.ImageSize,
		"response_ids": responseIDs,
		"mean_iou":     splitRes["mean_iou"],
		"min_iou":      splitRes["min_iou"],
		"per_view":     splitRes["per_view"],
	}
	metaBytes, _ := json.MarshalIndent(metaDoc, "", "  ")
	_ = os.WriteFile(filepath.Join(bankDir, "meta.json"), append(metaBytes, '\n'), 0o644)

	emit.Progress(1.0, fmt.Sprintf("saved %d NB3 clay-painted views (mean IoU=%.4f, min IoU=%.4f)", plan.Views, splitRes["mean_iou"], splitRes["min_iou"]))
	return map[string]any{
		"backend":      "nb3-clay",
		"bank_dir":     bankDir,
		"views":        plan.Views,
		"mean_iou":     splitRes["mean_iou"],
		"min_iou":      splitRes["min_iou"],
		"response_ids": responseIDs,
	}, nil
}
