package imgops

import (
	"image"
	"image/color"
	"os"
	"path/filepath"
	"testing"
)

func TestSynthesizeBayerTilePaletteLockClustersAndSeamlessness(t *testing.T) {
	hexes := []string{"#1b2618", "#2d4524", "#466832", "#688c42", "#92b058", "#e8d25a"}
	pal, err := ParseHexPalette(hexes)
	if err != nil {
		t.Fatalf("ParseHexPalette: %v", err)
	}
	allowed := map[string]bool{}
	for _, h := range hexes {
		allowed[h] = true
	}

	for _, pattern := range []string{"forest", "stone", "water", "moss", "bark"} {
		for _, cluster := range []int{2, 3} {
			size := 48 // divisible by both 2 and 3
			img, rep, err := SynthesizeBayerTile(BayerTileOptions{
				Palette:        pal,
				Size:           size,
				Cluster:        cluster,
				Pattern:        pattern,
				BayerSize:      4,
				DitherStrength: 0.65,
				AccentDensity:  0.04,
				Seed:           7,
			})
			if err != nil {
				t.Fatalf("SynthesizeBayerTile(%s, c=%d): %v", pattern, cluster, err)
			}
			if img.Bounds().Dx() != size || img.Bounds().Dy() != size {
				t.Fatalf("unexpected bounds %v", img.Bounds())
			}
			// 1. Strict palette lock: every pixel must be an exact palette color.
			for y := 0; y < size; y++ {
				for x := 0; x < size; x++ {
					c := img.NRGBAAt(x, y)
					if c.A != 255 || !allowed[FormatHexColor(c)] {
						t.Fatalf("pattern=%s cluster=%d pixel (%d,%d) escaped palette: %+v", pattern, cluster, x, y, c)
					}
				}
			}
			// 2. Verify multi-pixel cluster blocks are uniform cluster x cluster blocks.
			for gy := 0; gy < size/cluster; gy++ {
				for gx := 0; gx < size/cluster; gx++ {
					base := img.NRGBAAt(gx*cluster, gy*cluster)
					for oy := 0; oy < cluster; oy++ {
						for ox := 0; ox < cluster; ox++ {
							if got := img.NRGBAAt(gx*cluster+ox, gy*cluster+oy); got != base {
								t.Fatalf("pattern=%s cluster=%d block (%d,%d) not uniform: %+v vs %+v", pattern, cluster, gx, gy, got, base)
							}
						}
					}
				}
			}
			// 3. Seamlessness: wrapped edge delta should stay comparable to interior delta (no hard border jump).
			if rep.InteriorDelta > 0 && rep.EdgeSeamDelta > rep.InteriorDelta*2.5+0.05 {
				t.Errorf("pattern=%s cluster=%d seam delta %.4f much higher than interior %.4f", pattern, cluster, rep.EdgeSeamDelta, rep.InteriorDelta)
			}
		}
	}
}

func TestExtractPaletteAndLoadPaletteJSON(t *testing.T) {
	// Build a 16x16 reference sprite with 3 distinct VGA colors + ignored black backdrop.
	src := image.NewNRGBA(image.Rect(0, 0, 16, 16))
	c1 := color.NRGBA{R: 42, G: 112, B: 46, A: 255}
	c2 := color.NRGBA{R: 118, G: 84, B: 52, A: 255}
	c3 := color.NRGBA{R: 232, G: 204, B: 74, A: 255}
	bg := color.NRGBA{R: 0, G: 0, B: 0, A: 255}
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			switch {
			case x < 2 || y < 2:
				src.SetNRGBA(x, y, bg)
			case x < 10:
				src.SetNRGBA(x, y, c1)
			case y < 12:
				src.SetNRGBA(x, y, c2)
			default:
				src.SetNRGBA(x, y, c3)
			}
		}
	}
	pal, err := ExtractPalette(src, 3, []color.NRGBA{bg})
	if err != nil {
		t.Fatalf("ExtractPalette: %v", err)
	}
	if len(pal) != 3 {
		t.Fatalf("expected 3 sampled colors, got %d: %+v", len(pal), pal)
	}

	// LoadPaletteJSON reads sample-palette --json format.
	pPath := filepath.Join(t.TempDir(), "pal.json")
	if err := os.WriteFile(pPath, []byte(`{"ok":true,"colors":[{"name":"green","color":"#2a702e","share":0.6},{"name":"gold","color":"#e8cc4a","share":0.4}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadPaletteJSON(pPath)
	if err != nil || len(loaded) != 2 || loaded[0].Hex != "#2a702e" {
		t.Fatalf("LoadPaletteJSON: err=%v loaded=%+v", err, loaded)
	}
}
