package wardrobe

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAuditWigsBaseCatalog(t *testing.T) {
	wDir := filepath.Join("..", "..", "packages", "parahuman-data", "wardrobe")
	if _, err := os.Stat(filepath.Join(wDir, "hair", "bob-wavy-tintable.glb")); err != nil {
		t.Skip("base hair catalog not present")
	}

	// Well-fitted wig passes both male & female cranial checks
	res, err := AuditWigPiece(wDir, "bob-wavy-tintable")
	if err != nil {
		t.Fatalf("AuditWigPiece(bob-wavy-tintable): %v", err)
	}
	if !res.OK {
		t.Fatalf("expected bob-wavy-tintable OK, got flags=%v M=%+v F=%+v", res.Flags, res.Male, res.Female)
	}

	// Synthetic conehead + visor-overhang fit triggers flags and produces a suggested correction
	var bad pieceFitMeta
	bad.Fit.ScaleMult = []float64{1.15, 1.45, 1.55}
	bad.Fit.OffsetM = []float64{0, 0.035, 0.030}
	// 3x3x3 synthetic wig cube around origin (gives >=12 upper-cranial vertices)
	raw := make([]float32, 0, 27*3)
	for _, x := range []float32{-0.5, 0, 0.5} {
		for _, y := range []float32{-0.5, 0, 0.5} {
			for _, z := range []float32{-0.5, 0, 0.5} {
				raw = append(raw, x, y, z)
			}
		}
	}
	m := EvaluateWigOnSkull(raw, bad, CanonicalReferenceSkulls[0])
	if m.OK || len(m.Flags) == 0 {
		t.Fatalf("expected synthetic conehead/visor wig to be flagged, got %+v", m)
	}
	if m.SuggestedFit == nil {
		t.Fatalf("expected suggestedFit nudge for flagged wig")
	}
	// Applying the suggested fit should meaningfully reduce conehead lift & visor overhang
	var fixed pieceFitMeta
	fixed.Fit.ScaleMult = m.SuggestedFit.ScaleMult[:]
	fixed.Fit.OffsetM = m.SuggestedFit.OffsetM[:]
	m2 := EvaluateWigOnSkull(raw, fixed, CanonicalReferenceSkulls[0])
	if m2.LiftMm >= m.LiftMm || m2.ForeOverhangMm >= m.ForeOverhangMm {
		t.Fatalf("suggested fit did not improve metrics: before=(lift=%.1f fore=%.1f) after=(lift=%.1f fore=%.1f)",
			m.LiftMm, m.ForeOverhangMm, m2.LiftMm, m2.ForeOverhangMm)
	}
}
