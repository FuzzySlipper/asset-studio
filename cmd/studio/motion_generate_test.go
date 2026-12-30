package main

import (
	"testing"
)

func TestScoreHumanoidAuditPrefersCleanTakeOverSkatingAndSeamCliff(t *testing.T) {
	clean := map[string]any{
		"ok":     true,
		"issues": []any{},
		"clips": []any{
			map[string]any{
				"maxFrameSpikeDeg": 4.2,
				"humanoid": map[string]any{
					"foot":           map[string]any{"minFootYMm": -2.0, "maxFootSlideMmPerSec": 18.0},
					"loopContinuity": map[string]any{"maxVelocityCliffMps": 0.08},
					"smoothness":     map[string]any{"maxReversalDeg": 1.5, "maxHighFreqEnergyRatio": 0.09, "meanLogDimensionlessJerk": 4.1},
				},
			},
		},
	}
	noisy := map[string]any{
		"ok": true,
		"issues": []any{
			map[string]any{"severity": "warn", "code": "skinned-foot-penetration"},
			map[string]any{"severity": "warn", "code": "loop-velocity-cliff"},
		},
		"clips": []any{
			map[string]any{
				"maxFrameSpikeDeg": 24.0,
				"humanoid": map[string]any{
					"foot":           map[string]any{"minFootYMm": -65.0, "maxFootSlideMmPerSec": 145.0},
					"loopContinuity": map[string]any{"maxVelocityCliffMps": 2.4},
					"smoothness":     map[string]any{"maxReversalDeg": 14.0, "maxHighFreqEnergyRatio": 0.42, "meanLogDimensionlessJerk": 6.5},
				},
			},
		},
	}

	sClean, rcClean := scoreHumanoidAudit(clean, true)
	sNoisy, rcNoisy := scoreHumanoidAudit(noisy, true)
	if !(sClean < sNoisy) {
		t.Fatalf("expected clean score (%.2f) < noisy score (%.2f)", sClean, sNoisy)
	}
	if rcClean.FootMinMm != -2.0 || rcNoisy.LoopVelCliffMps != 2.4 {
		t.Fatalf("unexpected parsed metrics: clean=%+v noisy=%+v", rcClean, rcNoisy)
	}
}

func TestParseIntListAndBuiltinStations(t *testing.T) {
	seeds, err := parseIntList("1, 2, 7, 12")
	if err != nil || len(seeds) != 4 || seeds[2] != 7 {
		t.Fatalf("parseIntList failed: %v, %v", seeds, err)
	}
	for _, id := range []string{"anvil_work", "chair_table", "crate_2h", "workbench_standing"} {
		if builtinStationSpecMap(id) == nil {
			t.Errorf("missing built-in station %q", id)
		}
	}
}
