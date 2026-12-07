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
