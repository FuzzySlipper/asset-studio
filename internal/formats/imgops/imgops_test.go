package imgops

import (
	"image"
	"image/color"
	"os"
	"path/filepath"
	"testing"
)

func TestOKLabFloodCutoutAndSpriteSheet(t *testing.T) {
	// 1. OKLab round-trip
	lab := SRGBToOKLab(200, 110, 45)
	r, g, b := OKLabToSRGB(lab)
	if absInt(int(r)-200) > 2 || absInt(int(g)-110) > 2 || absInt(int(b)-45) > 2 {
		t.Fatalf("OKLab round-trip drift: got (%d,%d,%d)", r, g, b)
	}

	// 2. FloodCutout on 10x10 green backdrop with 4x4 red center
	img := image.NewNRGBA(image.Rect(0, 0, 10, 10))
	for y := 0; y < 10; y++ {
		for x := 0; x < 10; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 0, G: 255, B: 0, A: 255})
		}
	}
	for y := 3; y < 7; y++ {
		for x := 3; x < 7; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 220, G: 30, B: 30, A: 255})
		}
	}
	cut := FloodCutout(img, 10)
	if cut.NRGBAAt(0, 0).A != 0 || cut.NRGBAAt(5, 5).A != 255 {
		t.Fatalf("FloodCutout failed: cornerA=%d centerA=%d", cut.NRGBAAt(0, 0).A, cut.NRGBAAt(5, 5).A)
	}

	// 3. Tight-union sprite sheet packing
	sheet, atlas, err := PackSpriteSheet([]string{"f0", "f1"}, []image.Image{cut, cut}, 2, 1, "sheet.png")
	if err != nil {
		t.Fatalf("PackSpriteSheet: %v", err)
	}
	if atlas.Meta.CellW != 6 || atlas.Meta.CellH != 6 || sheet.Bounds().Dx() != 12 {
		t.Fatalf("unexpected tight-union sheet dims: %+v bounds=%v", atlas.Meta, sheet.Bounds())
	}

	// 4. BatchSpec expansion
	tmp := t.TempDir()
	specPath := filepath.Join(tmp, "batch-spec.json")
	_ = os.WriteFile(specPath, []byte(`{"schema":"asset-studio/batch-spec/1","study":"potions","promptPrefix":"painted icon","seeds":[1,2],"items":[{"id":"red","prompt":"red vial"}]}`), 0o644)
	_, tasks, err := LoadBatchSpec(specPath)
	if err != nil || len(tasks) != 2 {
		t.Fatalf("LoadBatchSpec got %d tasks, err=%v", len(tasks), err)
	}
}

func TestAuditIconAndPortraitStates(t *testing.T) {
	// Well-framed high-contrast 96x96 icon with clear margin
	icon := image.NewNRGBA(image.Rect(0, 0, 96, 96))
	for y := 16; y < 80; y++ {
		for x := 16; x < 80; x++ {
			icon.SetNRGBA(x, y, color.NRGBA{R: 210, G: 165, B: 60, A: 255})
		}
	}
	res := AuditIcon("icons/shield.png", icon)
	if !res.Pass || res.FillRatio <= 0.3 || res.MinMarginPx48 < 4 {
		t.Fatalf("expected well-framed icon to pass audit, got: %+v", res)
	}

	// Empty transparent icon should fail
	empty := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	emptyRes := AuditIcon("icons/empty.png", empty)
	if emptyRes.Pass {
		t.Fatalf("expected empty icon to fail audit, got: %+v", emptyRes)
	}

	// CropPortrait + GenerateAllPortraitStates
	tmp := t.TempDir()
	src := image.NewNRGBA(image.Rect(0, 0, 128, 128))
	for y := 0; y < 128; y++ {
		for x := 0; x < 128; x++ {
			src.SetNRGBA(x, y, color.NRGBA{R: 150, G: 120, B: 100, A: 255})
		}
	}
	cropped := CropPortrait(src, 0.1, 0.05, 0.8, 0.8, 96)
	if cropped.Bounds().Dx() != 96 || cropped.Bounds().Dy() != 96 {
		t.Fatalf("expected 96x96 cropped portrait, got %v", cropped.Bounds())
	}
	basePath := filepath.Join(tmp, "knight.png")
	if err := WritePNG(basePath, cropped); err != nil {
		t.Fatalf("WritePNG: %v", err)
	}
	written, err := GenerateAllPortraitStates(basePath, tmp, nil)
	if err != nil || len(written) != 5 {
		t.Fatalf("GenerateAllPortraitStates got %d files, err=%v", len(written), err)
	}
}
