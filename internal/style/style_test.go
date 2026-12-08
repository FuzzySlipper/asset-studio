package style

import (
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/catalog"
	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestValidateStyleAndDefaultTemplate(t *testing.T) {
	tmpl := DefaultStyleTemplate("wizardry")
	rep := ValidateStyle(tmpl)
	if !rep.OK {
		t.Fatalf("expected default style template to validate, got errors: %v", rep.Errors)
	}

	bad := map[string]any{"sampling": "cubic"}
	repBad := ValidateStyle(bad)
	if repBad.OK || len(repBad.Errors) < 2 {
		t.Fatalf("expected errors for missing id & bad sampling, got: %+v", repBad)
	}
}

func TestValidateAttachment(t *testing.T) {
	good := map[string]any{
		"id":        "iron_sword",
		"socket":    "weapon_r",
		"hand_pose": "fist",
		"mesh":      "attachments/iron_sword.glb",
		"scale":     1.0,
	}
	if rep := ValidateAttachment(good); !rep.OK {
		t.Fatalf("expected valid attachment, got: %+v", rep)
	}

	bad := map[string]any{
		"id":        "",
		"socket":    "elbow_z",
		"hand_pose": "claw",
		"scale":     -1.0,
	}
	rep := ValidateAttachment(bad)
	if rep.OK || len(rep.Errors) < 4 {
		t.Fatalf("expected multiple validation errors, got: %+v", rep)
	}
}

func TestAuditDrift(t *testing.T) {
	tmp := t.TempDir()
	iconsDir := filepath.Join(tmp, "icons")
	_ = os.MkdirAll(iconsDir, 0o755)

	// Write a 1024x1024 icon PNG that massively exceeds icon_px=96 (>4x)
	big := image.NewNRGBA(image.Rect(0, 0, 512, 512))
	big.SetNRGBA(10, 10, color.NRGBA{R: 255, G: 200, B: 100, A: 255})
	f, err := os.Create(filepath.Join(iconsDir, "huge_icon.png"))
	if err != nil {
		t.Fatalf("create png: %v", err)
	}
	_ = png.Encode(f, big)
	_ = f.Close()

	// Write a pack with conflicting sampling
	_ = os.WriteFile(filepath.Join(tmp, "fx.json"), []byte(`[{"type":"fx","id":"spark","sampling":"nearest"}]`), 0o644)

	cfg := &config.ProjectConfig{Project: "test", RootDir: tmp}
	snap := &catalog.Snapshot{
		Records: []catalog.AssetRecord{
			{
				ID:       "icons/huge_icon",
				Category: "icons",
				PrimaryFile: &catalog.AssetFile{
					Path: "icons/huge_icon.png",
					Kind: "image",
				},
			},
		},
	}
	doc := map[string]any{
		"id":       "test-style",
		"sampling": "linear",
		"texel_density": map[string]any{
			"icon_px": float64(96),
		},
	}
	drift := AuditDrift(cfg, doc, snap)
	if len(drift) != 2 {
		t.Fatalf("expected 2 drift advisories (texel_density + sampling), got %d: %+v", len(drift), drift)
	}
}
