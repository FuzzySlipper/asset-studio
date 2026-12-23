// Package skinbase is the pipeline stage that paints a parahuman body's skin by rule instead of
// transferring it from art: shading, blush, underwear and an optional drawn line layer, all derived
// from the body's sliders, a seed and a style. The painting itself is the TypeScript kernel in
// packages/parahuman/src/skin, reached through the node worker.
package skinbase

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/png" // art texture size
	"os"
	"path/filepath"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// Config selects what one run paints.
type Config struct {
	RepoRoot  string
	AssetDir  string
	Seed      int    // variety inside the rules; the same seed repaints the same skin
	Size      int    // texture edge in texels; 0 matches the baked art texture, or 2048 without one
	Underwear string // "briefs" (default), "briefs+top" or "none"
	Lines     string // a line set file, "none", or "" for the default set beside the parahuman packs
	Style     string // a style file, or "" for the bundled style
	Tone      string // "art" (default): take the skin tone from the baked art when there is some; "style": keep the style's
	// LiftLines, when set, switches the run from painting to authoring: the drawn layer of this
	// asset's baked art is lifted into a line set written to this path.
	LiftLines string
}

// Paths of everything the stage reads and writes, relative to the asset directory.
const (
	RecipeFile   = "parahuman.json"
	PartsFile    = "orbit/vdtm/parametric_parts.json"
	ArtFile      = "orbit/vdtm/texture.png"
	BaseFile     = "orbit/skin/skin_base.png"
	ArtMaskFile  = "orbit/skin/art_mask.png"
	BlendedFile  = "orbit/skin/skin_texture.png"
	ReportFile   = "orbit/skin/skin.json"
	LinesPreview = "orbit/skin/lines_preview.png"
)

// ValidTone reports whether s names a tone source.
func ValidTone(s string) bool {
	return s == "art" || s == "style"
}

// ValidUnderwear reports whether s names an underwear rule.
func ValidUnderwear(s string) bool {
	return s == "briefs" || s == "briefs+top" || s == "none"
}

type recipe struct {
	Preset string         `json:"preset"`
	Params map[string]any `json:"params"`
}

func loadRecipe(assetDir string) (*recipe, error) {
	path := filepath.Join(assetDir, RecipeFile)
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("skin-base needs %s (the preset and params of the body to paint): %w", path, err)
	}
	r := &recipe{}
	if err := json.Unmarshal(data, r); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	if r.Preset == "" {
		r.Preset = "mpfb-wayfarer"
	}
	if r.Params == nil {
		r.Params = map[string]any{}
	}
	return r, nil
}

// artSize returns the edge of the baked art texture, or 0 when the asset has none.
func artSize(path string) (int, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	defer f.Close()
	cfg, _, err := image.DecodeConfig(f)
	if err != nil {
		return 0, fmt.Errorf("read %s: %w", path, err)
	}
	if cfg.Width != cfg.Height {
		return 0, fmt.Errorf("%s is %dx%d; a texture atlas must be square", path, cfg.Width, cfg.Height)
	}
	return cfg.Width, nil
}

// request builds the worker call for cfg. It is separate from Run so the wiring can be tested
// without a worker.
func request(cfg Config, rec *recipe, artEdge int) (method string, params map[string]any, err error) {
	asset := cfg.AssetDir
	params = map[string]any{
		"assetDir": asset,
		"preset":   rec.Preset,
		"params":   rec.Params,
		"parts":    filepath.Join(asset, PartsFile),
	}
	if cfg.Style != "" {
		params["style"] = cfg.Style
	}
	if cfg.LiftLines != "" {
		if artEdge == 0 {
			return "", nil, fmt.Errorf("skin-base --lift-lines reads the baked art at %s; run vdtm-texture first", filepath.Join(asset, ArtFile))
		}
		params["art"] = filepath.Join(asset, ArtFile)
		params["out"] = cfg.LiftLines
		params["previewOut"] = filepath.Join(asset, LinesPreview)
		return "parahuman.skin_lines", params, nil
	}
	underwear := cfg.Underwear
	if underwear == "" {
		underwear = "briefs"
	}
	if !ValidUnderwear(underwear) {
		return "", nil, fmt.Errorf("skin-base: unknown underwear %q (expected briefs, briefs+top or none)", underwear)
	}
	size := cfg.Size
	if size == 0 {
		size = artEdge
	}
	if size == 0 {
		size = 2048
	}
	params["underwear"] = underwear
	params["seed"] = cfg.Seed
	params["size"] = size
	params["out"] = filepath.Join(asset, BaseFile)
	params["artMaskOut"] = filepath.Join(asset, ArtMaskFile)
	if cfg.Lines != "" {
		params["lines"] = cfg.Lines
	}
	if cfg.Tone != "" {
		if !ValidTone(cfg.Tone) {
			return "", nil, fmt.Errorf("skin-base: unknown tone source %q (expected art or style)", cfg.Tone)
		}
		params["tone"] = cfg.Tone
	}
	if artEdge != 0 {
		// The art gives the skin its tone whatever its size.
		params["art"] = filepath.Join(asset, ArtFile)
	}
	// The head, and every part that is not skin, stays with the art when it is the same size.
	if artEdge == size {
		params["blendedOut"] = filepath.Join(asset, BlendedFile)
	}
	return "parahuman.skin_paint", params, nil
}

// Run paints the asset's skin (or lifts a line set from its art) and writes the stage report.
func Run(ctx context.Context, cfg Config, emit func(frac float64, msg string)) (map[string]any, error) {
	t0 := time.Now()
	asset := cfg.AssetDir
	rec, err := loadRecipe(asset)
	if err != nil {
		return nil, err
	}
	if _, err := os.Stat(filepath.Join(asset, PartsFile)); err != nil {
		return nil, fmt.Errorf("skin-base needs the proxy's parts file (run parahuman-proxy first): %w", err)
	}
	artEdge, err := artSize(filepath.Join(asset, ArtFile))
	if err != nil {
		return nil, err
	}
	method, params, err := request(cfg, rec, artEdge)
	if err != nil {
		return nil, err
	}
	if method == "parahuman.skin_lines" {
		emit(0.1, "lifting the drawn layer from the baked art")
	} else {
		emit(0.1, "painting the skin by rule")
	}
	if _, blending := params["blendedOut"]; method == "parahuman.skin_paint" && !blending {
		// A blended texture from an earlier run would no longer match what this run paints.
		if err := os.Remove(filepath.Join(asset, BlendedFile)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	w := nodeworker.New(cfg.RepoRoot)
	defer func() { _ = w.Close() }()
	var result map[string]any
	if err := w.Call(ctx, method, params, &result); err != nil {
		return nil, err
	}
	result["seconds"] = float64(time.Since(t0).Milliseconds()) / 1000
	if method == "parahuman.skin_lines" {
		emit(1.0, fmt.Sprintf("wrote line set %v", result["out"]))
		return result, nil
	}
	if size, _ := params["size"].(int); artEdge != 0 && artEdge != size {
		result["note"] = fmt.Sprintf("the baked art is %d texels wide and the skin was painted at %d, so no blended texture was written", artEdge, size)
	}
	report, err := json.MarshalIndent(result, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(asset, ReportFile), append(report, '\n'), 0o644); err != nil {
		return nil, err
	}
	msg := "painted the skin base"
	if result["lines"] == nil {
		msg += " (no line set: shaded base only)"
	}
	if _, ok := result["tone"].(map[string]any); ok {
		msg += ", skin tone taken from the art"
	}
	if _, ok := result["blendedOut"]; ok {
		msg += ", head kept from the art"
	}
	emit(1.0, msg)
	return result, nil
}
