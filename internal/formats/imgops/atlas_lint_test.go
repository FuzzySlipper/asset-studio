package imgops

import (
	"image"
	"image/color"
	"testing"
)

func TestLintAtlasDetectsGuttersIslandsAndUndilatedEdges(t *testing.T) {
	// 32x32 2x2 atlas (16x16 per cell).
	img := image.NewNRGBA(image.Rect(0, 0, 32, 32))
	leaf := color.NRGBA{R: 54, G: 132, B: 46, A: 255}

	// Cell (0,0): opaque leaf cluster cleanly inside 3px gutter [3..12].
	for y := 4; y < 12; y++ {
		for x := 4; x < 12; x++ {
			img.SetNRGBA(x, y, leaf)
		}
	}
	// Cell (1,0): leaf touching quadrant boundary x=16 (0px clearance on left edge).
	for y := 4; y < 12; y++ {
		for x := 16; x < 24; x++ {
			img.SetNRGBA(x, y, leaf)
		}
	}
	// Cell (0,1): isolated 1px alpha crumb at (8, 24).
	img.SetNRGBA(8, 24, leaf)
	// Cell (1,1): semi-transparent fringe pixel.
	img.SetNRGBA(22, 22, color.NRGBA{R: 54, G: 132, B: 46, A: 120})
	img.SetNRGBA(23, 22, leaf)

	rep := LintAtlas("leaf_atlas.png", img, AtlasLintOptions{Cols: 2, Rows: 2, MinGutter: 2})
	if rep.Pass {
		t.Fatalf("expected atlas with boundary bleed, isolated crumb, and undilated edges to fail lint")
	}
	if len(rep.GutterViolations) == 0 {
		t.Errorf("expected gutter violation at cell [1,0] left edge, got none")
	}
	if rep.IsolatedIslandCount != 1 {
		t.Errorf("expected 1 isolated 1px alpha island, got %d (%v)", rep.IsolatedIslandCount, rep.IsolatedSamples)
	}
	if rep.UndilatedEdgePixels == 0 {
		t.Errorf("expected undilated transparent edge pixels to be flagged")
	}
	if rep.SemiTransparentPixels != 1 {
		t.Errorf("expected 1 semi-transparent pixel, got %d", rep.SemiTransparentPixels)
	}

	// Clean up: keep only well-padded cell (0,0), strip isolated islands, and dilate RGB.
	clean := image.NewNRGBA(image.Rect(0, 0, 32, 32))
	for y := 4; y < 12; y++ {
		for x := 4; x < 12; x++ {
			clean.SetNRGBA(x, y, leaf)
		}
	}
	clean.SetNRGBA(24, 24, leaf) // isolated 1px crumb
	despeckled, removed := StripIsolatedAlpha(clean, 1)
	if removed != 1 {
		t.Fatalf("expected StripIsolatedAlpha to remove 1 crumb, removed %d", removed)
	}
	dilated := DilateRGB(despeckled, 128, 0)
	// Transparent pixels must keep strict binary alpha=0 while receiving nearest opaque green RGB.
	edge := dilated.NRGBAAt(3, 5)
	if edge.A != 0 || edge.R != leaf.R || edge.G != leaf.G || edge.B != leaf.B {
		t.Fatalf("expected dilated transparent edge pixel to have RGB=(%d,%d,%d) A=0, got %+v", leaf.R, leaf.G, leaf.B, edge)
	}
	far := dilated.NRGBAAt(31, 31)
	if far.A != 0 || far.G != leaf.G {
		t.Fatalf("expected full flood-fill to reach far corner with A=0, got %+v", far)
	}
	opaque := dilated.NRGBAAt(6, 6)
	if opaque.A != 255 || opaque.G != leaf.G {
		t.Fatalf("expected opaque pixel preserved with A=255, got %+v", opaque)
	}

	repClean := LintAtlas("leaf_atlas_fixed.png", dilated, AtlasLintOptions{Cols: 2, Rows: 2, MinGutter: 2})
	if !repClean.Pass || len(repClean.Warnings) != 0 {
		t.Fatalf("expected dilated clean atlas to pass lint, got: %+v", repClean)
	}
}
