package imgops

import (
	"image"
	"image/color"
	"math"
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

func TestBarkVerticalWrapAndStoneSplitBlockContinuity(t *testing.T) {
	// Eight strictly ordered greyscale tones so palette index maps 1:1 to tonal rank [0..7].
	orderedHex := []string{"#101010", "#303030", "#505050", "#707070", "#909090", "#b0b0b0", "#d0d0d0", "#f0f0f0"}
	pal, err := ParseHexPalette(orderedHex)
	if err != nil {
		t.Fatalf("ParseHexPalette: %v", err)
	}
	rankOf := map[string]int{}
	for i, h := range orderedHex {
		rankOf[h] = i
	}

	// 1. Bark vertical wrap independently of horizontal wrap at 64px, cluster 2, seed 1, Bayer 4, strength 0.65.
	barkImg, _, err := SynthesizeBayerTile(BayerTileOptions{
		Palette:        pal,
		Size:           64,
		Cluster:        2,
		Pattern:        "bark",
		BayerSize:      4,
		DitherStrength: 0.65,
		AccentDensity:  0,
		Seed:           1,
	})
	if err != nil {
		t.Fatalf("SynthesizeBayerTile(bark): %v", err)
	}
	gridN := 32
	cellRank := func(img *image.NRGBA, gx, gy int) int {
		return rankOf[FormatHexColor(img.NRGBAAt(gx*2, gy*2))]
	}
	var wrapStep float64
	for gx := 0; gx < gridN; gx++ {
		wrapStep += math.Abs(float64(cellRank(barkImg, gx, 0) - cellRank(barkImg, gx, gridN-1)))
	}
	wrapStep /= float64(gridN)

	var intSum, maxIntRow float64
	for gy := 0; gy < gridN-1; gy++ {
		var rowStep float64
		for gx := 0; gx < gridN; gx++ {
			rowStep += math.Abs(float64(cellRank(barkImg, gx, gy) - cellRank(barkImg, gx, gy+1)))
		}
		rowStep /= float64(gridN)
		intSum += rowStep
		if rowStep > maxIntRow {
			maxIntRow = rowStep
		}
	}
	meanIntRow := intSum / float64(gridN-1)
	if wrapStep > maxIntRow*1.15 || wrapStep > meanIntRow*1.75 {
		t.Fatalf("bark vertical wrap step %.4f exceeds interior continuity (mean=%.4f maxRow=%.4f)", wrapStep, meanIntRow, maxIntRow)
	}

	// 2. Staggered stone split block across the horizontal tile edge must keep one consistent block tone
	//    (colIdx 0 and colIdx cols map to the same block ID modulo cols, not modulo max(cols, rows)).
	rows := max(2, gridN/6)
	if rows%2 == 1 {
		rows++
	}
	cols := max(2, gridN/8)
	for r := 1; r < rows; r += 2 {
		if hash2DXY(0, r, cols, rows, 18) != hash2DXY(cols, r, cols, rows, 18) {
			t.Fatalf("staggered row %d: split block col 0 and col %d hashed differently", r, cols)
		}
	}
	// Directly compare the left/right edges of every odd-row split block in evalSeamlessPattern (no mortar/bevel).
	for gy := 0; gy < gridN; gy++ {
		v := (float64(gy) + 0.5) / float64(gridN)
		ry := v * float64(rows)
		rowIdx := int(math.Floor(ry))
		rowFrac := ry - float64(rowIdx)
		if rowIdx%2 == 0 || rowFrac < 0.35 {
			continue // inspect interior of staggered blocks on odd rows
		}
		leftVal := evalSeamlessPattern("stone", 0, gy, gridN, 1)
		rightVal := evalSeamlessPattern("stone", gridN-1, gy, gridN, 1)
		// Neighboring interior cells inside the same block only differ by continuous grain (< 0.14);
		// mismatched blockTone jumped by up to 0.36.
		if diff := math.Abs(leftVal - rightVal); diff > 0.14 {
			t.Fatalf("stone split block at gy=%d (row %d) broke across horizontal seam: left=%.4f right=%.4f (diff=%.4f)", gy, rowIdx, leftVal, rightVal, diff)
		}
	}
}

func TestSynthesizeBayerTileExplicitZeroDither(t *testing.T) {
	orderedHex := []string{"#101010", "#383838", "#606060", "#888888", "#b0b0b0", "#d8d8d8"}
	pal, err := ParseHexPalette(orderedHex)
	if err != nil {
		t.Fatalf("ParseHexPalette: %v", err)
	}
	noDither, _, err := SynthesizeBayerTile(BayerTileOptions{
		Palette:        pal,
		Size:           64,
		Cluster:        2,
		Pattern:        "forest",
		BayerSize:      4,
		DitherStrength: 0,
		AccentDensity:  0,
		Seed:           3,
	})
	if err != nil {
		t.Fatalf("SynthesizeBayerTile(dither=0): %v", err)
	}
	withDither, _, err := SynthesizeBayerTile(BayerTileOptions{
		Palette:        pal,
		Size:           64,
		Cluster:        2,
		Pattern:        "forest",
		BayerSize:      4,
		DitherStrength: 0.65,
		AccentDensity:  0,
		Seed:           3,
	})
	if err != nil {
		t.Fatalf("SynthesizeBayerTile(dither=0.65): %v", err)
	}
	defaultDither, _, err := SynthesizeBayerTile(BayerTileOptions{
		Palette:        pal,
		Size:           64,
		Cluster:        2,
		Pattern:        "forest",
		BayerSize:      4,
		DitherStrength: -1,
		AccentDensity:  0,
		Seed:           3,
	})
	if err != nil {
		t.Fatalf("SynthesizeBayerTile(dither=-1): %v", err)
	}

	// Verify dither=0 matches direct quantization without the Bayer term on every single cluster cell.
	gridN := 32
	diffsFromDithered := 0
	for gy := 0; gy < gridN; gy++ {
		for gx := 0; gx < gridN; gx++ {
			val := evalSeamlessPattern("forest", gx, gy, gridN, 3)
			wantIdx := int(math.Round(val * float64(len(orderedHex)-1)))
			if wantIdx < 0 {
				wantIdx = 0
			}
			if wantIdx >= len(orderedHex) {
				wantIdx = len(orderedHex) - 1
			}
			gotHex := FormatHexColor(noDither.NRGBAAt(gx*2, gy*2))
			if gotHex != orderedHex[wantIdx] {
				t.Fatalf("dither=0 at (%d,%d): got %s, want undithered %s", gx, gy, gotHex, orderedHex[wantIdx])
			}
			if noDither.NRGBAAt(gx*2, gy*2) != withDither.NRGBAAt(gx*2, gy*2) {
				diffsFromDithered++
			}
			if withDither.NRGBAAt(gx*2, gy*2) != defaultDither.NRGBAAt(gx*2, gy*2) {
				t.Fatalf("dither=-1 did not match default 0.65 at (%d,%d)", gx, gy)
			}
		}
	}
	if diffsFromDithered == 0 {
		t.Fatalf("expected --dither 0 output to differ from --dither 0.65")
	}
}
