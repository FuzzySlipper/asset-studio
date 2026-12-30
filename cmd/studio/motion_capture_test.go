package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestSanitizeCaptureClipName(t *testing.T) {
	if got := sanitizeCaptureClipName("/tmp/My Blacksmith Clip (v2).webm"); got != "My_Blacksmith_Clip_v2" {
		t.Fatalf("unexpected sanitized name: %q", got)
	}
	if got := sanitizeCaptureClipName("   "); got != "Captured_Motion" {
		t.Fatalf("expected fallback name, got %q", got)
	}
}

func TestMotionCaptureIngestResultOfflineRoundtrip(t *testing.T) {
	if findRepoRoot() == "" {
		t.Skip("repo root unavailable")
	}
	tmp := t.TempDir()
	capDir := filepath.Join(tmp, "cap")
	if err := os.MkdirAll(capDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Minimal valid 22-joint smplx-22 soma-motion/1 clip (12 frames, 30 fps)
	jointNames := []string{
		"pelvis", "left_hip", "right_hip", "spine1", "left_knee", "right_knee",
		"spine2", "left_ankle", "right_ankle", "spine3", "left_foot", "right_foot",
		"neck", "left_collar", "right_collar", "head", "left_shoulder", "right_shoulder",
		"left_elbow", "right_elbow", "left_wrist", "right_wrist",
	}
	parents := []int{-1, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 12, 13, 14, 16, 17, 18, 19}
	restOffsets := [][]float64{
		{0, 0.945, 0}, {0.072, -0.092, -0.006}, {-0.072, -0.092, -0.006},
		{0, 0.108, -0.014}, {0.024, -0.398, -0.008}, {-0.024, -0.398, -0.008},
		{0, 0.135, 0.004}, {-0.012, -0.392, -0.024}, {0.012, -0.392, -0.024},
		{0, 0.092, 0.006}, {0.018, -0.056, 0.126}, {-0.018, -0.056, 0.126},
		{0, 0.154, -0.012}, {0.078, 0.095, -0.018}, {-0.078, 0.095, -0.018},
		{0, 0.088, 0.022}, {0.102, -0.018, -0.012}, {-0.102, -0.018, -0.012},
		{0.258, -0.012, -0.016}, {-0.258, -0.012, -0.016}, {0.254, 0.004, 0.006}, {-0.254, 0.004, 0.006},
	}
	identQuats := make([][]float64, 22)
	for i := range identQuats {
		identQuats[i] = []float64{0, 0, 0, 1}
	}
	frames := make([]map[string]any, 12)
	for f := range frames {
		frames[f] = map[string]any{
			"rootPos":    []float64{0, 0.945, 0},
			"localQuats": identQuats,
			"contacts":   []float64{1, 1, 1, 1},
		}
	}
	somaDoc := map[string]any{
		"schema":        "soma-motion/1",
		"skeleton":      "smplx-22",
		"name":          "Offline_Capture_Test",
		"fps":           30,
		"jointNames":    jointNames,
		"parentIndices": parents,
		"restOffsets":   restOffsets,
		"frames":        frames,
	}
	sb, _ := json.Marshal(somaDoc)
	if err := os.WriteFile(filepath.Join(capDir, "Offline_Capture_Test.soma.json"), sb, 0o644); err != nil {
		t.Fatal(err)
	}
	resDoc := map[string]any{
		"schema":       "motion-capture-result/1",
		"jobId":        "test",
		"backend":      "gvhmr",
		"skeleton":     "smplx-22",
		"clipName":     "Offline_Capture_Test",
		"ok":           true,
		"somaJsonPath": "Offline_Capture_Test.soma.json",
	}
	rb, _ := json.Marshal(resDoc)
	if err := os.WriteFile(filepath.Join(capDir, "result.json"), rb, 0o644); err != nil {
		t.Fatal(err)
	}

	outGlb := filepath.Join(tmp, "captured.glb")
	if err := runMotionCapture([]string{
		"--ingest-result", capDir,
		"--out", outGlb,
		"--rig", "mpfb-123",
		"--loop",
		"--root-offset", "0,0,0.05",
		"--json",
	}); err != nil {
		t.Fatalf("runMotionCapture --ingest-result failed: %v", err)
	}
	st, err := os.Stat(outGlb)
	if err != nil || st.Size() < 1000 {
		t.Fatalf("expected valid non-empty GLB at %s, stat=%v err=%v", outGlb, st, err)
	}
}
