package main

import (
	"encoding/binary"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// makeMinimalTestGlb builds a tiny valid glTF 2.0 binary GLB with one skin, inverseBindMatrices & rest joint list for unit tests.
func makeMinimalTestGlb(t *testing.T, jointTrans map[string][3]float64, clipDuration float64) []byte {
	return makeMinimalTestGlbWithIbm(t, jointTrans, nil, clipDuration)
}

func makeMinimalTestGlbWithIbm(t *testing.T, jointTrans map[string][3]float64, ibmTweak map[string]float32, clipDuration float64) []byte {
	t.Helper()
	names := []string{"root", "pelvis", "spine_01", "hand_r"}
	nodes := make([]map[string]any, 0, len(names))
	joints := make([]int, 0, len(names))
	ibmBuf := make([]byte, len(names)*64)
	for i, name := range names {
		tr := [3]float64{0, float64(i) * 0.4, 0}
		if v, ok := jointTrans[name]; ok {
			tr = v
		}
		n := map[string]any{
			"name":        name,
			"translation": []float64{tr[0], tr[1], tr[2]},
			"rotation":    []float64{0, 0, 0, 1},
		}
		if i+1 < len(names) {
			n["children"] = []int{i + 1}
		}
		nodes = append(nodes, n)
		joints = append(joints, i)
		m := [16]float32{
			1, 0, 0, 0,
			0, 1, 0, 0,
			0, 0, 1, 0,
			float32(-tr[0]), float32(-tr[1]), float32(-tr[2]), 1,
		}
		if delta, ok := ibmTweak[name]; ok {
			m[13] += delta
		}
		for k := 0; k < 16; k++ {
			binary.LittleEndian.PutUint32(ibmBuf[i*64+k*4:], math.Float32bits(m[k]))
		}
	}
	doc := map[string]any{
		"asset": map[string]any{"version": "2.0"},
		"nodes": nodes,
		"skins": []map[string]any{{"joints": joints, "inverseBindMatrices": 1}},
		"meshes": []map[string]any{
			{"name": "face", "primitives": []any{}, "extras": map[string]any{"targetNames": []string{"blink_L", "blink_R"}}},
		},
		"accessors": []map[string]any{
			{"componentType": 5126, "count": 2, "type": "SCALAR", "min": []float64{0}, "max": []float64{clipDuration}},
			{"bufferView": 0, "byteOffset": 0, "componentType": 5126, "count": len(names), "type": "MAT4"},
		},
		"animations": []map[string]any{
			{
				"name":     "TestClip",
				"samplers": []map[string]any{{"input": 0, "output": 0}},
				"channels": []any{},
			},
		},
		"bufferViews": []map[string]any{
			{"buffer": 0, "byteOffset": 0, "byteLength": len(ibmBuf)},
		},
		"buffers": []map[string]any{{"byteLength": len(ibmBuf)}},
	}
	jsonRaw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	for len(jsonRaw)%4 != 0 {
		jsonRaw = append(jsonRaw, ' ')
	}
	total := 12 + 8 + len(jsonRaw) + 8 + len(ibmBuf)
	buf := make([]byte, total)
	binary.LittleEndian.PutUint32(buf[0:4], 0x46546c67)
	binary.LittleEndian.PutUint32(buf[4:8], 2)
	binary.LittleEndian.PutUint32(buf[8:12], uint32(total))
	binary.LittleEndian.PutUint32(buf[12:16], uint32(len(jsonRaw)))
	binary.LittleEndian.PutUint32(buf[16:20], 0x4e4f534a)
	copy(buf[20:20+len(jsonRaw)], jsonRaw)
	binOff := 20 + len(jsonRaw)
	binary.LittleEndian.PutUint32(buf[binOff:binOff+4], uint32(len(ibmBuf)))
	binary.LittleEndian.PutUint32(buf[binOff+4:binOff+8], 0x004e4942)
	copy(buf[binOff+8:], ibmBuf)
	return buf
}

func TestMotionBankValidationAndDryRun(t *testing.T) {
	// Rejects broken references cleanly
	bad := motionBankSpec{
		Schema:  "motion-bank/1",
		ID:      "broken",
		Version: "1.0.0",
		Frames: map[string]motionBankFrameSpec{
			"adult": {ReferenceBody: "ghost", Packs: []motionBankPackRef{{ID: "villager_social"}}},
		},
		Bodies: map[string]motionBankBodySpec{
			"ada": {Frame: "missing_frame", Model: "ada.glb"},
		},
		Cast: map[string]string{"Ada": "nobody"},
		Activities: map[string]motionBankActivitySpec{
			"bad_station": {Mode: "station"},
		},
	}
	errs := validateMotionBankGo(&bad)
	joined := strings.Join(errs, "; ")
	for _, needle := range []string{"ghost", "missing_frame", "nobody", "bad_station"} {
		if !strings.Contains(joined, needle) {
			t.Fatalf("expected validation error mentioning %q, got: %s", needle, joined)
		}
	}

	// Starter bank dry-runs cleanly with no blocking license gates
	repoRoot := findRepoRoot()
	starter := filepath.Join(repoRoot, "docs", "motion", "specs", "banks", "village_starter.bank.json")
	rep, err := executeMotionBuildBank(motionBuildBankOpts{
		BankPath: starter,
		OutDir:   t.TempDir(),
		DryRun:   true,
		Quiet:    true,
	})
	if err != nil {
		t.Fatalf("starter bank dry-run failed: %v", err)
	}
	if !rep.DryRun || !rep.OK || len(rep.Packs) != 6 {
		t.Fatalf("unexpected dry-run report: %+v", rep)
	}
}

func TestMotionBankSameFrameSignatureCheck(t *testing.T) {
	tmpDir := t.TempDir()
	glbA := filepath.Join(tmpDir, "a.glb")
	glbB := filepath.Join(tmpDir, "b.glb")
	glbDifferent := filepath.Join(tmpDir, "tall.glb")
	glbBadIbm := filepath.Join(tmpDir, "bad_ibm.glb")

	if err := os.WriteFile(glbA, makeMinimalTestGlb(t, nil, 1.5), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(glbB, makeMinimalTestGlb(t, nil, 2.0), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(glbDifferent, makeMinimalTestGlb(t, map[string][3]float64{"pelvis": {0, 0.55, 0}}, 1.5), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(glbBadIbm, makeMinimalTestGlbWithIbm(t, nil, map[string]float32{"pelvis": 5e-6}, 1.5), 0o644); err != nil {
		t.Fatal(err)
	}

	metaA, err := inspectGlbMetadata(glbA)
	if err != nil {
		t.Fatal(err)
	}
	metaB, err := inspectGlbMetadata(glbB)
	if err != nil {
		t.Fatal(err)
	}
	metaTall, err := inspectGlbMetadata(glbDifferent)
	if err != nil {
		t.Fatal(err)
	}
	metaBadIbm, err := inspectGlbMetadata(glbBadIbm)
	if err != nil {
		t.Fatal(err)
	}
	if metaA.RigSignature == "" || metaA.RigSignature != metaB.RigSignature {
		t.Fatalf("expected identical rig signatures, got A=%q B=%q", metaA.RigSignature, metaB.RigSignature)
	}
	if metaA.RigSignature == metaTall.RigSignature {
		t.Fatalf("expected different rig signature when pelvis offset changed, both=%q", metaA.RigSignature)
	}
	if metaA.RigSignature == metaBadIbm.RigSignature {
		t.Fatalf("expected different rig signature when inverseBindMatrix drifted by 5e-6, both=%q", metaA.RigSignature)
	}
	if metaA.ClipDurations["TestClip"] != 1.5 {
		t.Fatalf("expected duration 1.5, got %v", metaA.ClipDurations["TestClip"])
	}
	if len(metaA.MorphTargets) != 2 || metaA.MorphTargets[0] != "blink_L" {
		t.Fatalf("expected morphTargets [blink_L blink_R], got %v", metaA.MorphTargets)
	}
}

func TestMotionBankOfflineBuildAndCacheHit(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping node-worker bank build integration test in -short mode")
	}
	tmpDir := t.TempDir()
	miniPack := filepath.Join(tmpDir, "mini_bank.pack.json")
	bankFile := filepath.Join(tmpDir, "mini.bank.json")
	outDir := filepath.Join(tmpDir, "out")

	packDoc := map[string]any{
		"schema": "motion-pack/1",
		"id":     "mini_social",
		"rig":    "mpfb-123",
		"fps":    30,
		"clips": []map[string]any{
			{
				"id":     "nod",
				"name":   "Villager_Nod",
				"source": map[string]any{"kind": "seed", "seedId": "villager.nod"},
				"finish": map[string]any{"pinFeet": true},
				"audit":  map[string]any{"strictHumanoid": true},
			},
			{
				"id":     "walk",
				"name":   "Villager_Walk_Loop",
				"source": map[string]any{"kind": "seed", "seedId": "villager.walk_loop"},
				"finish": map[string]any{"loop": true, "pinFeet": false, "loopTravel": "in_place"},
				"audit":  map[string]any{"strictHumanoid": false, "loop": true},
			},
		},
	}
	bankDoc := map[string]any{
		"schema":  "motion-bank/1",
		"id":      "mini-village",
		"version": "1.0.0",
		"rig":     "mpfb-123",
		"fps":     30,
		"frames": map[string]any{
			"adult": map[string]any{
				"referenceBody": "ada",
				"heightM":       1.72,
				"packs":         []any{map[string]any{"id": "mini_social", "path": miniPack}},
			},
		},
		"bodies": map[string]any{
			"ada": map[string]any{"frame": "adult", "model": "ada.glb"},
		},
		"cast": map[string]any{"Ada": "ada"},
		"activities": map[string]any{
			"social.nod": map[string]any{"mode": "oneshot", "clip": "Villager_Nod"},
			"walk": map[string]any{
				"mode":       "locomotion",
				"clip":       "Villager_Walk_Loop",
				"locomotion": map[string]any{"driveMode": "crowd_matched", "plantFeet": true},
			},
		},
	}
	for p, v := range map[string]any{miniPack: packDoc, bankFile: bankDoc} {
		b, _ := json.MarshalIndent(v, "", "  ")
		if err := os.WriteFile(p, b, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	cacheDir := filepath.Join(tmpDir, "external-cache")
	reportFile := filepath.Join(tmpDir, "external-report.json")
	rep1, err := executeMotionBuildBank(motionBuildBankOpts{
		BankPath:    bankFile,
		OutDir:      outDir,
		CacheDir:    cacheDir,
		ReportPath:  reportFile,
		MotionsOnly: true,
		Quiet:       true,
	})
	if err != nil {
		t.Fatalf("first build-bank failed: %v", err)
	}
	if !rep1.OK {
		t.Fatalf("expected OK=true, got errors=%v", rep1.Errors)
	}
	if _, err := os.Stat(filepath.Join(outDir, "bank.runtime.json")); err != nil {
		t.Fatalf("missing bank.runtime.json: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outDir, "LICENSES.md")); err != nil {
		t.Fatalf("missing LICENSES.md: %v", err)
	}
	if _, err := os.Stat(reportFile); err != nil {
		t.Fatalf("missing external report at --report-path: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outDir, ".bank-cache")); !os.IsNotExist(err) {
		t.Fatalf("expected no .bank-cache inside outDir when --cache-dir is set")
	}
	if _, err := os.Stat(filepath.Join(outDir, "bank-report.json")); !os.IsNotExist(err) {
		t.Fatalf("expected no bank-report.json inside outDir when --report-path is set")
	}

	rawManifest, err := os.ReadFile(filepath.Join(outDir, "bank.runtime.json"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest motionBankRuntimeManifest
	if err := json.Unmarshal(rawManifest, &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest.Schema != "motion-bank-runtime/1" {
		t.Fatalf("unexpected runtime schema %q", manifest.Schema)
	}
	walkClip, ok := manifest.Frames["adult"].Clips["Villager_Walk_Loop"]
	if !ok {
		t.Fatalf("missing Villager_Walk_Loop in runtime manifest: %+v", manifest.Frames["adult"].Clips)
	}
	// in_place loops must NOT inherit an unscaled seed.StrideM constant across different character frames
	if walkClip.StrideM != 0 || !walkClip.Loop || walkClip.DurationSec <= 0 {
		t.Fatalf("unexpected walk clip metadata (expected strideM=0 for in_place loop): %+v", walkClip)
	}
	if len(manifest.Provenance) < 3 {
		t.Fatalf("expected >=3 provenance entries, got %d", len(manifest.Provenance))
	}

	// Second run using the same external cacheDir should hit cache on all clips
	rep2, err := executeMotionBuildBank(motionBuildBankOpts{
		BankPath:    bankFile,
		OutDir:      outDir,
		CacheDir:    cacheDir,
		ReportPath:  "none",
		MotionsOnly: true,
		Quiet:       true,
	})
	if err != nil {
		t.Fatalf("cached build-bank failed: %v", err)
	}
	if len(rep2.Packs) != 1 || rep2.Packs[0].Cached != 2 || rep2.Packs[0].Status != "CACHED" {
		t.Fatalf("expected cached rebuild (2/2 CACHED), got %+v", rep2.Packs)
	}
}

func TestMotionBankMarksPreservesMaxSlideAndPolicy(t *testing.T) {
	tmp := filepath.Join(t.TempDir(), "test.marks.json")
	raw := `{
		"clips": [{
			"name": "Hammer_Loop",
			"duration": 1.2,
			"footContacts": {
				"left": [{"startSec": 0.0, "endSec": 1.2, "startNorm": 0.0, "endNorm": 1.0, "zone": "flat", "maxSlideMmPerSec": 144.5}],
				"right": []
			},
			"interruptWindows": [
				{"phase": "windup", "startSec": 0.0, "endSec": 0.36, "policy": "abort"},
				{"phase": "impact", "startSec": 0.36, "endSec": 0.72, "policy": "commit_then_ack"}
			]
		}]
	}`
	if err := os.WriteFile(tmp, []byte(raw), 0o644); err != nil {
		t.Fatal(err)
	}
	parsed := parseMarksSidecar(tmp)
	c, ok := parsed["Hammer_Loop"]
	if !ok {
		t.Fatalf("expected Hammer_Loop in parsed marks")
	}
	if c.FootContacts == nil || len(c.FootContacts.Left) != 1 || c.FootContacts.Left[0].MaxSlideMmPerSec != 144.5 {
		t.Fatalf("expected maxSlideMmPerSec=144.5 preserved, got %+v", c.FootContacts)
	}
	if len(c.InterruptWindows) != 2 || c.InterruptWindows[0].Policy != "abort" || c.InterruptWindows[1].Policy != "commit_then_ack" {
		t.Fatalf("expected interruptWindow policies preserved, got %+v", c.InterruptWindows)
	}
}

func TestResolveBankBodyJobs(t *testing.T) {
	if got := resolveBankBodyJobs(0, 1, 16); got != 1 {
		t.Fatalf("single body should use 1 worker, got %d", got)
	}
	if got := resolveBankBodyJobs(0, 8, 16); got != 4 {
		t.Fatalf("auto default should cap at 4, got %d", got)
	}
	if got := resolveBankBodyJobs(0, 8, 2); got != 2 {
		t.Fatalf("auto default should respect numCPU=2, got %d", got)
	}
	if got := resolveBankBodyJobs(1, 8, 16); got != 1 {
		t.Fatalf("explicit --jobs 1 should stay sequential, got %d", got)
	}
	if got := resolveBankBodyJobs(6, 3, 16); got != 3 {
		t.Fatalf("explicit --jobs 6 with 3 bodies should cap at 3, got %d", got)
	}
	if got := resolveBankBodyJobs(6, 8, 16); got != 6 {
		t.Fatalf("explicit --jobs 6 with 8 bodies should return 6, got %d", got)
	}
}
