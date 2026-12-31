package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMotionGenerateFailsOnFailedJobResult(t *testing.T) {
	dir := t.TempDir()
	choreo := filepath.Join(dir, "sample.choreo.json")
	if err := os.WriteFile(choreo, []byte(`{
  "schema": "motion-choreo/1",
  "id": "sample",
  "name": "Sample",
  "duration": 1.0,
  "fps": 30,
  "prompts": [{ "start": 0, "end": 1, "text": "standing" }]
}`), 0o644); err != nil {
		t.Fatal(err)
	}
	resDir := filepath.Join(dir, "res")
	if err := os.MkdirAll(resDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Case 1: result.json explicitly has ok: false
	if err := os.WriteFile(filepath.Join(resDir, "result.json"), []byte(`{
  "schema": "motion-job-result/1",
  "jobId": "test-fail",
  "backend": "kimodo",
  "model": "kimodo-soma-rp-v1.2",
  "ok": false,
  "candidates": [{ "itemId": "sample", "seed": 1, "error": "device mismatch" }],
  "errors": ["sample seed=1: device mismatch"]
}`), 0o644); err != nil {
		t.Fatal(err)
	}
	err := runMotionGenerate([]string{choreo, "--ingest-result", resDir, "--out", filepath.Join(dir, "out.glb")})
	if err == nil || !strings.Contains(err.Error(), "device mismatch") {
		t.Fatalf("expected error containing 'device mismatch', got %v", err)
	}
	// Case 2: legacy result.json claims ok: true even though all candidates errored
	if err := os.WriteFile(filepath.Join(resDir, "result.json"), []byte(`{
  "schema": "motion-job-result/1",
  "jobId": "test-silent-fail",
  "backend": "kimodo",
  "model": "kimodo-soma-rp-v1.2",
  "ok": true,
  "candidates": [{ "itemId": "sample", "seed": 1, "error": "tensor mismatch" }],
  "errors": ["sample seed=1: tensor mismatch"]
}`), 0o644); err != nil {
		t.Fatal(err)
	}
	err = runMotionGenerate([]string{choreo, "--ingest-result", resDir, "--out", filepath.Join(dir, "out.glb")})
	if err == nil || !strings.Contains(err.Error(), "failed items") {
		t.Fatalf("expected error containing 'failed items', got %v", err)
	}
}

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
