package main

import (
	"testing"
)

func TestBuildPhysicsABComparison(t *testing.T) {
	beforeAudit := map[string]any{
		"ok": true,
		"clips": []any{
			map[string]any{
				"maxFrameSpikeDeg": 14.5,
				"humanoid": map[string]any{
					"foot": map[string]any{
						"minFootYMm":           -22.0,
						"maxFootSlideMmPerSec": 480.0,
						"p95FootSlideMmPerSec": 120.0,
						"maxStanceDriftMm":     95.0,
						"measurementSource":    "skinned",
					},
					"smoothness": map[string]any{
						"meanLogDimensionlessJerk": 7.5,
						"maxHighFreqEnergyRatio":   0.18,
						"maxReversalDeg":           8.0,
					},
				},
			},
		},
	}
	afterAudit := map[string]any{
		"ok": true,
		"clips": []any{
			map[string]any{
				"maxFrameSpikeDeg": 9.2,
				"humanoid": map[string]any{
					"foot": map[string]any{
						"minFootYMm":           -3.5,
						"maxFootSlideMmPerSec": 95.0,
						"p95FootSlideMmPerSec": 18.0,
						"maxStanceDriftMm":     21.0,
						"measurementSource":    "skinned",
					},
					"smoothness": map[string]any{
						"meanLogDimensionlessJerk": 6.8,
						"maxHighFreqEnergyRatio":   0.09,
						"maxReversalDeg":           4.0,
					},
				},
			},
		},
	}
	beforePhys := map[string]any{
		"ok": false,
		"metrics": map[string]any{
			"airborneResidualBW":   map[string]any{"max": 0.45},
			"frictionConeExcessBW": map[string]any{"p95": 0.22, "max": 0.65},
			"zmpOutsideSupportMm":  map[string]any{"mean": 110.0, "p95": 280.0},
			"jointTorqueNm":        map[string]any{"p95Peak": 210.0, "max": 490.0},
		},
	}
	afterPhys := map[string]any{
		"ok": true,
		"metrics": map[string]any{
			"airborneResidualBW":   map[string]any{"max": 0.05},
			"frictionConeExcessBW": map[string]any{"p95": 0.0, "max": 0.08},
			"zmpOutsideSupportMm":  map[string]any{"mean": 45.0, "p95": 110.0},
			"jointTorqueNm":        map[string]any{"p95Peak": 130.0, "max": 240.0},
		},
	}
	tracking := map[string]any{
		"completedFullClip":     true,
		"meanBodyTrackingErrMm": 46.2,
	}

	ab := buildPhysicsABComparison(beforeAudit, afterAudit, beforePhys, afterPhys, tracking)
	if ab["schema"] != "physics-ab-report/1" {
		t.Fatalf("unexpected schema: %v", ab["schema"])
	}
	deltas, ok := ab["deltas"].(map[string]any)
	if !ok {
		t.Fatalf("missing deltas map")
	}
	if jsonFloat(deltas["minFootYMmDelta"]) <= 0 {
		t.Fatalf("expected positive foot minY improvement, got %v", deltas["minFootYMmDelta"])
	}
	if jsonFloat(deltas["p95FootSlideMmPerSecDelta"]) >= 0 {
		t.Fatalf("expected negative foot slide delta (reduction), got %v", deltas["p95FootSlideMmPerSecDelta"])
	}
	if jsonFloat(deltas["frictionExcessMaxBWDelta"]) >= 0 {
		t.Fatalf("expected negative friction excess delta (reduction), got %v", deltas["frictionExcessMaxBWDelta"])
	}
}
