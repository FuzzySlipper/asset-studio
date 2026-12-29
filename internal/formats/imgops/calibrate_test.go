package imgops

import (
	"image"
	"image/color"
	"testing"
)

func TestAnalyzeHistogramCatchesClippingVoidAndLiftedShadows(t *testing.T) {
	// 1. Blown-out white torch highlights (25% pure white over dark midtones)
	blown := image.NewNRGBA(image.Rect(0, 0, 40, 40))
	for y := 0; y < 40; y++ {
		for x := 0; x < 40; x++ {
			if x < 20 && y < 20 {
				blown.SetNRGBA(x, y, color.NRGBA{255, 255, 255, 255})
			} else {
				blown.SetNRGBA(x, y, color.NRGBA{uint8(10 + x), uint8(20 + y), 24, 255})
			}
		}
	}
	hBlown := AnalyzeHistogram(blown, 5.0)
	if !hBlown.ClipWarning || hBlown.HighlightClipPct < 24.0 {
		t.Fatalf("expected highlight clipping warning (~25%%), got %+v", hBlown)
	}
	if hBlown.EmptyOrVoid {
		t.Errorf("blown highlight scene should not be flagged as empty/void")
	}

	// 2. Empty / solid void capture
	voidImg := image.NewNRGBA(image.Rect(0, 0, 32, 32))
	for y := 0; y < 32; y++ {
		for x := 0; x < 32; x++ {
			voidImg.SetNRGBA(x, y, color.NRGBA{4, 5, 6, 255})
		}
	}
	hVoid := AnalyzeHistogram(voidImg, 5.0)
	if !hVoid.EmptyOrVoid {
		t.Fatalf("expected empty/void warning on flat dark capture, got %+v", hVoid)
	}

	// 3. Well-balanced scene with healthy shadows and zero highlight clipping
	healthy := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			v := uint8(12 + (x*180)/64)
			healthy.SetNRGBA(x, y, color.NRGBA{v, uint8(min(220, int(v)+10)), uint8(max(8, int(v)-8)), 255})
		}
	}
	hHealthy := AnalyzeHistogram(healthy, 5.0)
	if hHealthy.ClipWarning || hHealthy.EmptyOrVoid || hHealthy.LiftedShadowWarning || len(hHealthy.Warnings) != 0 {
		t.Fatalf("expected healthy image to pass histogram checks, got %+v", hHealthy)
	}

	// 4. BuildCalibrationSheet computes exact cm/texel vs cm/voxel and renders 4 panels cleanly
	atlas := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			atlas.SetNRGBA(x, y, color.NRGBA{uint8((x / 2) * 8), uint8((y / 2) * 8), 64, 255})
		}
	}
	sheet, rep := BuildCalibrationSheet(CalibrationOptions{
		Title:      "DSAVANT Forest Calibration",
		Reference:  healthy,
		Rendered:   healthy,
		Atlas:      atlas,
		VoxelCm:    6.25,
		TileWorldM: 1.0,
		ClusterPx:  2,
	})
	if sheet.Bounds().Dx() < 700 || sheet.Bounds().Dy() < 700 {
		t.Fatalf("unexpected calibration sheet dimensions: %v", sheet.Bounds())
	}
	if rep.VoxelCm != 6.25 || rep.TexelCm != 1.563 || rep.TexelsPerVoxel != 4.0 || rep.EffectiveClusterCm != 3.125 {
		t.Fatalf("unexpected texel-density metrics: %+v", rep)
	}
	if len(rep.Warnings) != 0 {
		t.Fatalf("expected 0 calibration warnings, got %+v", rep.Warnings)
	}
}

func TestCalibrationSheetFractionalTexelDensityAndLargeClusterRuler(t *testing.T) {
	// 24px tile over 1m at 6.25 cm/voxel = 1.5 texels/voxel; cluster=3 -> 12.50 cm = 2x voxel.
	atlas := image.NewNRGBA(image.Rect(0, 0, 24, 24))
	for y := 0; y < 24; y++ {
		for x := 0; x < 24; x++ {
			atlas.SetNRGBA(x, y, color.NRGBA{40, 80, 50, 255})
		}
	}
	rendered := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			v := uint8(16 + (x*160)/64)
			rendered.SetNRGBA(x, y, color.NRGBA{v, v, v, 255})
		}
	}

	sheet, rep := BuildCalibrationSheet(CalibrationOptions{
		Title:      "Fractional Calibration",
		Rendered:   rendered,
		Atlas:      atlas,
		VoxelCm:    6.25,
		TileWorldM: 1.0,
		ClusterPx:  3,
		PanelSize:  384,
	})
	if rep.TexelsPerVoxel != 1.5 || rep.EffectiveClusterCm != 12.5 {
		t.Fatalf("unexpected fractional metrics: %+v", rep)
	}

	colGold := color.NRGBA{227, 173, 85, 255}
	colCyan := color.NRGBA{112, 204, 240, 255}
	colGreen := color.NRGBA{134, 214, 164, 255}
	bgPanel := color.NRGBA{29, 33, 40, 255}

	// Panel C geometry: gap=16, headerH=64, captionH=22, panelSize=384.
	// rC = (16, 64 + 1*(22+384+16) + 22) = (16, 508), inner = inset(12) => 360x360, crop=24 => zoom=15, draw=360.
	// Top-left of crop is (ox=28, oy=520). Gold 1-voxel box must span round(1.5 * 15) = 23px (NOT 30px!).
	ox, oy := 28, 520
	goldRun := 0
	for x := ox; x < ox+60; x++ {
		if sheet.NRGBAAt(x, oy) == colGold {
			goldRun++
		} else {
			break
		}
	}
	if goldRun != 23 {
		t.Fatalf("expected 1-voxel gold box at 1.5 tx/vox * 15x zoom to span 23px, got %dpx", goldRun)
	}

	// Panel D geometry: rD = (16 + 384 + 16, 508) = (416, 508); rx = 430, ry = 522.
	rx, ry := 430, 522
	barY := ry + 14
	txBarY := barY + 26 + 14
	clBarY := barY + 26 + 38 + 14

	measureBar := func(y int, want color.NRGBA, allowTick bool) (width int, ticks []int) {
		for x := rx; x < rx+360; x++ {
			c := sheet.NRGBAAt(x, y)
			if c == want {
				width = x - rx + 1
			} else if allowTick && c == bgPanel && width > 0 && sheet.NRGBAAt(x+1, y) == want {
				ticks = append(ticks, x-rx)
			} else if width > 0 {
				break
			}
		}
		return width, ticks
	}

	voxW, ticks := measureBar(barY+8, colGold, true)
	txW, _ := measureBar(txBarY+6, colCyan, false)
	clW, _ := measureBar(clBarY+6, colGreen, false)

	// Shared scale: cluster (12.5 cm) = 2 * voxel (6.25 cm) = 3 * texel (4.167 cm).
	if clW < 300 || clW > 330 {
		t.Fatalf("expected cluster bar fitted to ~90%% of panel (~320px), got %dpx", clW)
	}
	if diff := clW - 2*voxW; diff < -2 || diff > 2 {
		t.Fatalf("expected cluster bar (12.5cm) to be 2x voxel bar (6.25cm), got cluster=%dpx voxel=%dpx", clW, voxW)
	}
	if diff := voxW - int(float64(txW)*1.5+0.5); diff < -2 || diff > 2 {
		t.Fatalf("expected voxel bar to be 1.5x texel bar, got voxel=%dpx texel=%dpx", voxW, txW)
	}
	// Fractional 1.5 texels/voxel must place exactly ONE tick at 1 full texel (~txW = 2/3 of voxW), NOT at voxW/2!
	if len(ticks) != 1 {
		t.Fatalf("expected 1 texel tick inside 1.5 tx/vox voxel bar, got %v", ticks)
	}
	if diff := ticks[0] - txW; diff < -2 || diff > 2 {
		t.Fatalf("expected texel tick at 1-texel offset (~%dpx), got %dpx (voxW=%dpx)", txW, ticks[0], voxW)
	}
}
