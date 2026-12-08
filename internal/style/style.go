package style

import (
	"encoding/json"
	"fmt"
	"image/png"
	"os"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/catalog"
	"github.com/FuzzySlipper/asset-studio/internal/config"
)

// ValidationReport holds schema validation results for style.json or attachment records.
type ValidationReport struct {
	OK       bool     `json:"ok"`
	Errors   []string `json:"errors,omitempty"`
	Warnings []string `json:"warnings,omitempty"`
}

// DriftAdvisory reports a cross-asset mismatch against the project style.json contract.
type DriftAdvisory struct {
	AssetID  string `json:"assetId"`
	Path     string `json:"path"`
	Category string `json:"category"`
	Rule     string `json:"rule"` // sampling | texel_density
	Message  string `json:"message"`
}

// DefaultStyleTemplate returns a starter `source/style.json` matching asset-studio/1 + Rusty Tales superset.
func DefaultStyleTemplate(projectID string) map[string]any {
	return map[string]any{
		"format":      1,
		"id":          projectID + "-style",
		"title":       strings.Title(projectID) + " Visual Style",
		"description": "Canonical visual style profile for texel density, palette, lighting, and generation defaults.",
		"sampling":    "linear",
		"texel_density": map[string]int{
			"wall_px":     128,
			"figure_px":   192,
			"portrait_px": 96,
			"icon_px":     96,
			"fx_px":       128,
		},
		"pixelation": map[string]any{
			"pixel_art":      false,
			"dither":         "none",
			"outline":        "dark-ink",
			"snap_fx_texels": false,
		},
		"palette": map[string]any{
			"colors": map[string]string{
				"ink":       "#141216",
				"stone":     "#4b474f",
				"parchment": "#dfd2b4",
				"gold":      "#c89d42",
				"ember":     "#d95b2b",
				"arcane":    "#4c78c8",
			},
			"ramps": map[string][]string{
				"fire":   {"#2a0e08", "#7a2310", "#d95b2b", "#f2a944", "#fff0b8"},
				"arcane": {"#141c38", "#2d4b8e", "#5b89d6", "#a8ccf5", "#edf6ff"},
			},
		},
		"lighting": map[string]any{
			"mood":          "candlelit-gothic",
			"temperature":   "warm",
			"ambient_range": []float64{0.18, 0.72},
			"bloom":         map[string]any{"enabled": true, "threshold": 1.05, "intensity": 0.35},
		},
	}
}

// ValidateStyle checks a parsed style.json object for structural completeness.
func ValidateStyle(doc map[string]any) ValidationReport {
	var errs, warns []string
	if doc == nil {
		return ValidationReport{OK: false, Errors: []string{"style document is empty"}}
	}
	if id, _ := doc["id"].(string); strings.TrimSpace(id) == "" {
		errs = append(errs, "missing required string field 'id'")
	}
	samp, _ := doc["sampling"].(string)
	if samp != "linear" && samp != "nearest" {
		errs = append(errs, fmt.Sprintf("sampling must be 'linear' or 'nearest' (got %q)", samp))
	}
	if td, ok := doc["texel_density"].(map[string]any); !ok || len(td) == 0 {
		warns = append(warns, "missing texel_density budget")
	}
	if pal, ok := doc["palette"].(map[string]any); !ok {
		warns = append(warns, "missing palette section")
	} else if cols, ok := pal["colors"].(map[string]any); !ok || len(cols) == 0 {
		warns = append(warns, "palette.colors has no named swatches")
	}
	return ValidationReport{OK: len(errs) == 0, Errors: errs, Warnings: warns}
}

// AuditDrift compares project assets & JSON manifests against the style.json sampling & texel_density contract.
func AuditDrift(cfg *config.ProjectConfig, styleDoc map[string]any, snap *catalog.Snapshot) []DriftAdvisory {
	if styleDoc == nil || snap == nil {
		return nil
	}
	expectedSampling, _ := styleDoc["sampling"].(string)
	tdMap, _ := styleDoc["texel_density"].(map[string]any)
	targetPx := func(cat string) int {
		if tdMap == nil {
			return 0
		}
		key := ""
		switch cat {
		case "icons":
			key = "icon_px"
		case "portraits":
			key = "portrait_px"
		case "walls":
			key = "wall_px"
		case "fx":
			key = "fx_px"
		}
		if key == "" {
			return 0
		}
		if f, ok := tdMap[key].(float64); ok {
			return int(f)
		}
		return 0
	}

	var out []DriftAdvisory

	// 1. Check PNG dimensions against texel_density budget (flag >4x or <0.5x drift)
	for _, rec := range snap.Records {
		want := targetPx(rec.Category)
		if want <= 0 || rec.PrimaryFile == nil || rec.PrimaryFile.Kind != "image" {
			continue
		}
		abs := cfg.ResolvePath(rec.PrimaryFile.Path)
		f, err := os.Open(abs)
		if err != nil {
			continue
		}
		cfgImg, err := png.DecodeConfig(f)
		_ = f.Close()
		if err != nil {
			continue
		}
		maxDim := max(cfgImg.Width, cfgImg.Height)
		if rec.Category == "icons" || rec.Category == "portraits" {
			if maxDim > want*4 || maxDim < want/2 {
				out = append(out, DriftAdvisory{
					AssetID:  rec.ID,
					Path:     rec.PrimaryFile.Path,
					Category: rec.Category,
					Rule:     "texel_density",
					Message:  fmt.Sprintf("%dx%dpx drifts from style %s target (%dpx)", cfgImg.Width, cfgImg.Height, rec.Category, want),
				})
			}
		}
	}

	// 2. Check sampling declarations in module packs (fx.json, combat_fx.json, prefabs.json, attachments.json, vignettes.json)
	if expectedSampling != "" {
		for _, fname := range []string{"fx.json", "combat_fx.json", "prefabs.json", "attachments.json", "vignettes.json"} {
			raw, err := os.ReadFile(cfg.ResolvePath(fname))
			if err != nil {
				continue
			}
			var arr []map[string]any
			if json.Unmarshal(raw, &arr) != nil {
				continue
			}
			for _, item := range arr {
				id, _ := item["id"].(string)
				if s, ok := item["sampling"].(string); ok && s != "" && s != expectedSampling {
					out = append(out, DriftAdvisory{
						AssetID:  id,
						Path:     fname,
						Category: filepath.Base(fname),
						Rule:     "sampling",
						Message:  fmt.Sprintf("sampling=%q diverges from style.json sampling=%q", s, expectedSampling),
					})
				}
			}
		}
	}
	return out
}

// StandardSockets lists all 8 canonical attachment sockets.
var StandardSockets = map[string]bool{
	"hand_r": true, "hand_l": true,
	"weapon_r": true, "weapon_l": true,
	"back": true, "head": true, "waist": true, "offhand": true,
}

// ValidHandPoses lists all allowed hand_pose values.
var ValidHandPoses = map[string]bool{
	"": true, "auto": true, "fist": true, "open": true, "hidden": true,
}

// ValidateAttachment checks a single attachment record against the canonical schema.
func ValidateAttachment(att map[string]any) ValidationReport {
	var errs, warns []string
	id, _ := att["id"].(string)
	if strings.TrimSpace(id) == "" {
		errs = append(errs, "missing required string 'id'")
	}
	sock, _ := att["socket"].(string)
	if !StandardSockets[sock] {
		errs = append(errs, fmt.Sprintf("invalid socket %q (expected hand_r|hand_l|weapon_r|weapon_l|back|head|waist|offhand)", sock))
	}
	hp, _ := att["hand_pose"].(string)
	if !ValidHandPoses[hp] {
		errs = append(errs, fmt.Sprintf("invalid hand_pose %q (expected auto|fist|open|hidden)", hp))
	}
	hasVisual := false
	for _, k := range []string{"mesh", "sprite", "vdtm"} {
		if s, _ := att[k].(string); strings.TrimSpace(s) != "" {
			hasVisual = true
		}
	}
	if !hasVisual {
		errs = append(errs, "attachment must specify at least one of 'mesh', 'sprite', or 'vdtm'")
	}
	if sc, ok := att["scale"].(float64); ok && sc <= 0 {
		errs = append(errs, "scale must be > 0")
	}
	return ValidationReport{OK: len(errs) == 0, Errors: errs, Warnings: warns}
}
