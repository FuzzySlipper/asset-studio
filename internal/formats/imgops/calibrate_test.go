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
