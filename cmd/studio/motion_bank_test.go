package main

import (
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// makeMinimalTestGlb builds a tiny valid glTF 2.0 binary GLB with one skin & rest joint list for unit tests.
func makeMinimalTestGlb(t *testing.T, jointTrans map[string][3]float64, clipDuration float64) []byte {
	t.Helper()
	names := []string{"root", "pelvis", "spine_01", "hand_r"}
	nodes := make([]map[string]any, 0, len(names))
	joints := make([]int, 0, len(names))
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
	}
	doc := map[string]any{
		"asset": map[string]any{"version": "2.0"},
		"nodes": nodes,
		"skins": []map[string]any{{"joints": joints}},
		"meshes": []map[string]any{
			{"name": "face", "primitives": []any{}, "extras": map[string]any{"targetNames": []string{"blink_l", "blink_r"}}},
		},
		"accessors": []map[string]any{
			{"componentType": 5126, "count": 2, "type": "SCALAR", "min": []float64{0}, "max": []float64{clipDuration}},
		},
		"animations": []map[string]any{
			{
				"name":     "TestClip",
				"samplers": []map[string]any{{"input": 0, "output": 0}},
				"channels": []any{},
			},
		},
		"bufferViews": []any{},
		"buffers":     []map[string]any{{"byteLength": 0}},
	}
	jsonRaw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	for len(jsonRaw)%4 != 0 {
		jsonRaw = append(jsonRaw, ' ')
	}
	total := 12 + 8 + len(jsonRaw) + 8
	buf := make([]byte, total)
	binary.LittleEndian.PutUint32(buf[0:4], 0x46546c67)
	binary.LittleEndian.PutUint32(buf[4:8], 2)
	binary.LittleEndian.PutUint32(buf[8:12], uint32(total))
	binary.LittleEndian.PutUint32(buf[12:16], uint32(len(jsonRaw)))
	binary.LittleEndian.PutUint32(buf[16:20], 0x4e4f534a)
	copy(buf[20:20+len(jsonRaw)], jsonRaw)
	binOff := 20 + len(jsonRaw)
	binary.LittleEndian.PutUint32(buf[binOff:binOff+4], 0)
	binary.LittleEndian.PutUint32(buf[binOff+4:binOff+8], 0x004e4942)
	return buf
}

func TestMotionBankLicensePolicyGate(t *testing.T) {
	// Approved redistributable licenses pass under redistributable-only
	for _, okLic := range []string{"MIT", "Apache-2.0", "CC0-1.0", "CC-BY-4.0", "CC-BY-SA-4.0", "NVIDIA-Open-Model-License"} {
		allowed, redist, reason := checkLicensePolicyGo(okLic, "redistributable-only")
		if !allowed || !redist {
			t.Fatalf("expected %q to pass redistributable-only, got allowed=%v redist=%v reason=%q", okLic, allowed, redist, reason)
		}
	}

	// Restricted/missing licenses MUST fail under redistributable-only
	for _, badLic := range []string{"", "NVIDIA-Evaluation-Only", "Non-Commercial", "Mixamo", "Proprietary", "Unknown-Custom"} {
		allowed, redist, _ := checkLicensePolicyGo(badLic, "redistributable-only")
		if allowed || redist {
			t.Fatalf("expected %q to be blocked under redistributable-only", badLic)
		}
		allowedEval, _, _ := checkLicensePolicyGo(badLic, "internal-eval")
		if !allowedEval {
			t.Fatalf("expected %q to be allowed under explicit internal-eval policy", badLic)
		}
	}

	// Verify build-bank dry-run hard-blocks an evaluation-only seed BEFORE doing any work
	tmpDir := t.TempDir()
	badLib := filepath.Join(tmpDir, "bad-lib.json")
	badPack := filepath.Join(tmpDir, "bad.pack.json")
	bankFile := filepath.Join(tmpDir, "bank.json")

	libDoc := map[string]any{
		"schema":   "motion-seed-library/1",
		"version":  "1.0.0",
		"stations": []any{},
		"packs":    []any{},
		"seeds": []map[string]any{
			{
				"id":           "eval.restricted_clip",
				"label":        "Eval Clip",
				"category":     "social",
				"quality":      "verified",
				"offlineReady": true,
				"posture":      "upright",
				"source": map[string]any{
					"kind":    "spec",
					"path":    "docs/motion/specs/nod.motion.json",
					"license": "NVIDIA-Evaluation-Only",
				},
				"tags": []string{"eval"},
			},
		},
	}
	packDoc := map[string]any{
		"schema": "motion-pack/1",
		"id":     "bad_pack",
		"rig":    "mpfb-123",
		"clips": []map[string]any{
			{
				"id":     "nod",
				"name":   "Eval_Nod",
				"source": map[string]any{"kind": "seed", "seedId": "eval.restricted_clip"},
			},
		},
	}
	bankDoc := map[string]any{
		"schema":        "motion-bank/1",
		"id":            "gate-test",
		"version":       "1.0.0",
		"licensePolicy": "redistributable-only",
		"frames": map[string]any{
			"adult": map[string]any{
				"referenceGlb": "dummy.glb",
				"packs":        []any{map[string]any{"id": "bad_pack", "path": badPack}},
			},
		},
		"activities": map[string]any{
			"nod": map[string]any{"mode": "oneshot", "clip": "Eval_Nod"},
		},
	}
	for p, v := range map[string]any{badLib: libDoc, badPack: packDoc, bankFile: bankDoc} {
		b, _ := json.MarshalIndent(v, "", "  ")
		if err := os.WriteFile(p, b, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	_, err := executeMotionBuildBank(motionBuildBankOpts{
		BankPath:    bankFile,
		OutDir:      filepath.Join(tmpDir, "out"),
		DryRun:      true,
		LibraryPath: badLib,
		Quiet:       true,
	})
	if err == nil || !strings.Contains(err.Error(), "licensePolicy") {
		t.Fatalf("expected licensePolicy hard block, got err=%v", err)
	}
}

func TestMotionBankSameFrameSignatureCheck(t *testing.T) {
	tmpDir := t.TempDir()
	glbA := filepath.Join(tmpDir, "a.glb")
	glbB := filepath.Join(tmpDir, "b.glb")
	glbDifferent := filepath.Join(tmpDir, "tall.glb")

	if err := os.WriteFile(glbA, makeMinimalTestGlb(t, nil, 1.5), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(glbB, makeMinimalTestGlb(t, nil, 2.0), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(glbDifferent, makeMinimalTestGlb(t, map[string][3]float64{"pelvis": {0, 0.55, 0}}, 1.5), 0o644); err != nil {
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
	if metaA.RigSignature == "" || metaA.RigSignature != metaB.RigSignature {
		t.Fatalf("expected identical rig signatures, got A=%q B=%q", metaA.RigSignature, metaB.RigSignature)
	}
	if metaA.RigSignature == metaTall.RigSignature {
		t.Fatalf("expected different rig signature when pelvis offset changed, both=%q", metaA.RigSignature)
	}
	if metaA.ClipDurations["TestClip"] != 1.5 {
		t.Fatalf("expected duration 1.5, got %v", metaA.ClipDurations["TestClip"])
	}
	if len(metaA.MorphTargets) != 2 || metaA.MorphTargets[0] != "blink_l" {
		t.Fatalf("expected morphTargets [blink_l blink_r], got %v", metaA.MorphTargets)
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
		"schema":        "motion-bank/1",
		"id":            "mini-village",
		"version":       "1.0.0",
		"rig":           "mpfb-123",
		"fps":           30,
		"licensePolicy": "redistributable-only",
		"frames": map[string]any{
			"adult": map[string]any{
				"referenceBody": "ada",
				"heightM":       1.72,
				"packs":         []any{map[string]any{"id": "mini_social", "path": miniPack}},
			},
		},
		"bodies": map[string]any{
			"ada": map[string]any{"frame": "adult", "model": "ada.glb", "license": "Apache-2.0"},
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

	rep1, err := executeMotionBuildBank(motionBuildBankOpts{
		BankPath:    bankFile,
		OutDir:      outDir,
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
	if walkClip.StrideM != 1.44 || !walkClip.Loop || walkClip.DurationSec <= 0 {
		t.Fatalf("unexpected walk clip metadata: %+v", walkClip)
	}
	if len(manifest.Provenance) < 3 {
		t.Fatalf("expected >=3 provenance entries, got %d", len(manifest.Provenance))
	}

	// Second run should hit cache on all clips
	rep2, err := executeMotionBuildBank(motionBuildBankOpts{
		BankPath:    bankFile,
		OutDir:      outDir,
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
