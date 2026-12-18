package imgops

import (
	"image"
	"image/color"
	"testing"
)

func makeTestCoatImage() *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, 8, 8))
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			if x < 4 && y < 4 {
				// Warm brown hide
				img.SetNRGBA(x, y, color.NRGBA{R: 138, G: 106, B: 72, A: 255})
			} else if x >= 4 && y < 4 {
				// Pink ear-fan accent (hue near 355 deg / -5 deg)
				img.SetNRGBA(x, y, color.NRGBA{R: 215, G: 95, B: 110, A: 255})
			} else {
				// Ochre belly
				img.SetNRGBA(x, y, color.NRGBA{R: 185, G: 145, B: 75, A: 255})
			}
		}
	}
	return img
}

func TestYoungPaintAndRecolorPreserveCharts(t *testing.T) {
	src := makeTestCoatImage()

	young, stats := YoungPaint(src, YoungPaintOptions{Value: 1.3, Saturation: 0.7, HueShift: 0.02})
	if stats.Width != 8 || stats.Height != 8 {
		t.Fatalf("expected 8x8, got %dx%d", stats.Width, stats.Height)
	}
	if stats.AffectedTexels != 64 || stats.UniqueColors != 3 {
		t.Fatalf("unexpected young paint stats: %+v", stats)
	}
	origHide := src.NRGBAAt(1, 1)
	youngHide := young.NRGBAAt(1, 1)
	if youngHide.A != 255 {
		t.Fatalf("expected opaque RGBA alpha, got %d", youngHide.A)
	}
	// Young paint lifts value and softens saturation
	_, s0, v0 := rgbToHSV(origHide.R, origHide.G, origHide.B)
	_, s1, v1 := rgbToHSV(youngHide.R, youngHide.G, youngHide.B)
	if !(v1 > v0 && s1 < s0) {
		t.Fatalf("expected young hide brighter and less saturated: orig(s=%.3f,v=%.3f) vs young(s=%.3f,v=%.3f)", s0, v0, s1, v1)
	}

	// Colourway with dye target + protected pink ear hue band
	recolored, rStats, err := RecolorPaint(src, RecolorPaintOptions{
		TargetHex:       "#6c7a89",
		Strength:        1.0,
		HasPreserveBand: true,
		PreserveHueLow:  -20,
		PreserveHueHigh: 15,
		PreserveMinSat:  0.3,
	})
	if err != nil {
		t.Fatalf("RecolorPaint error: %v", err)
	}
	if rStats.AffectedTexels != 48 { // 16 pink ear texels preserved untouched
		t.Fatalf("expected 48 affected texels (16 preserved), got %d", rStats.AffectedTexels)
	}
	if recolored.NRGBAAt(5, 1) != src.NRGBAAt(5, 1) {
		t.Fatalf("expected preserved pink ear texel untouched: got %+v vs %+v", recolored.NRGBAAt(5, 1), src.NRGBAAt(5, 1))
	}
	if recolored.NRGBAAt(1, 1) == src.NRGBAAt(1, 1) {
		t.Fatalf("expected brown hide to be recoloured")
	}
}

func TestKeepBandToneBandAndReducePaint(t *testing.T) {
	master := makeTestCoatImage()

	reduced, redStats := ReducePaint(master, ReducePaintOptions{Factor: 2, Colors: 2})
	if redStats.Width != 4 || redStats.Height != 4 {
		t.Fatalf("expected 4x4 reduced paint, got %dx%d", redStats.Width, redStats.Height)
	}
	if redStats.UniqueColors > 2 {
		t.Fatalf("expected <=2 palette colours, got %d", redStats.UniqueColors)
	}

	// Keep the pink accent band from master over the 2-color reduced paint
	kept, keepStats, err := KeepBand(master, reduced, KeepBandOptions{
		HueLowDeg:  -20,
		HueHighDeg: 15,
		MinSat:     0.22,
		Colors:     2,
	})
	if err != nil {
		t.Fatalf("KeepBand error: %v", err)
	}
	if keepStats.AffectedTexels != 4 {
		t.Fatalf("expected 4 kept pink texels in 4x4 reduced image, got %d", keepStats.AffectedTexels)
	}
	pink := kept.NRGBAAt(2, 0)
	if pink.R < 180 || pink.G > 130 {
		t.Fatalf("expected restored pink accent, got %+v", pink)
	}

	// Tone down only the ochre/brown band (20..60 deg), leaving pink untouched
	toned, toneStats := ToneBand(master, ToneBandOptions{
		HueLowDeg:  20,
		HueHighDeg: 60,
		AboveSat:   0.3,
		Saturation: 0.7,
		Value:      0.65,
	})
	if toneStats.AffectedTexels != 48 {
		t.Fatalf("expected 48 toned brown/ochre texels, got %d", toneStats.AffectedTexels)
	}
	if toned.NRGBAAt(5, 1) != master.NRGBAAt(5, 1) {
		t.Fatalf("expected pink band untouched by ToneBand")
	}
}
