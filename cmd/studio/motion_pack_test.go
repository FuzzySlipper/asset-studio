package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestMotionPackSeedLibraryVerify(t *testing.T) {
	repoRoot := findRepoRoot()
	libPath := defaultSeedLibraryPath(repoRoot)
	errs, summary := verifySeedLibrary(repoRoot, libPath)
	if len(errs) != 0 {
		t.Fatalf("seed library verification failed:\n%v", errs)
	}
	if ok, _ := summary["ok"].(bool); !ok {
		t.Fatalf("expected summary.ok=true, got %+v", summary)
	}
	if seeds, _ := summary["seeds"].(int); seeds < 15 {
		t.Fatalf("expected >=15 curated seeds, got %d", seeds)
	}
}

func TestMotionPackTopoSortAndValidation(t *testing.T) {
	pack := motionPackSpec{
		Schema: "motion-pack/1",
		ID:     "topo_test",
		Rig:    "mpfb-123",
		Props: map[string]motionPackPropSpec{
			"hammer": {Preset: "hammer", Hand: "R"},
		},
		Clips: []motionPackClipSpec{
			{
				ID:        "entry",
				Name:      "Entry",
				DependsOn: []string{"loop"},
				Source: motionPackClipSource{
					Kind:            "kimodo",
					Choreo:          "docs/motion/specs/foundry/blacksmith_hammer_in.choreo.json",
					EndPoseFromClip: "loop",
				},
				Props: map[string]string{"R": "hammer"},
			},
			{
				ID:   "loop",
				Name: "Loop",
				Source: motionPackClipSource{
					Kind: "spec",
					Path: "docs/motion/specs/foundry/blacksmith_forge_strike.motion.json",
				},
				Props: map[string]string{"R": "hammer"},
			},
		},
		Sequences: []motionPackSequenceSpec{
			{
				ID:   "chain",
				Name: "Chain",
				Segments: []map[string]any{
					{"clip": "Entry"},
					{"clip": "Loop"},
				},
			},
		},
	}

	if errs := validateMotionPackGo(&pack); len(errs) != 0 {
		t.Fatalf("expected valid pack, got errors: %v", errs)
	}
	ordered, err := topoSortPackClipsGo(pack.Clips)
	if err != nil {
		t.Fatalf("topoSort failed: %v", err)
	}
	if len(ordered) != 2 || ordered[0].ID != "loop" || ordered[1].ID != "entry" {
		t.Fatalf("unexpected topological order: %v -> %v", ordered[0].ID, ordered[1].ID)
	}

	// Introduce cycle
	pack.Clips[1].DependsOn = []string{"entry"}
	if errs := validateMotionPackGo(&pack); len(errs) == 0 {
		t.Fatalf("expected cycle validation error, got none")
	}

	// Unknown prop & unknown sequence clip
	pack.Clips[1].DependsOn = nil
	pack.Clips[0].Props["L"] = "missing_tongs"
	pack.Sequences[0].Segments = append(pack.Sequences[0].Segments, map[string]any{"clip": "GhostClip"})
	errs := validateMotionPackGo(&pack)
	if len(errs) < 2 {
		t.Fatalf("expected >=2 errors (missing prop + unknown clip), got %v", errs)
	}
}

func TestMotionPackDryRunOnlyIncludesTransitiveDeps(t *testing.T) {
	repoRoot := findRepoRoot()
	livePack := filepath.Join(repoRoot, "docs", "motion", "specs", "packs", "blacksmith_live.pack.json")
	tmpOut := t.TempDir()

	// Capture stdout from dry-run --json
	oldStdout := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = w
	runErr := runMotionBuildPack([]string{
		livePack,
		"--out-dir", tmpOut,
		"--only", "hammer_in",
		"--dry-run",
		"--json",
	})
	_ = w.Close()
	os.Stdout = oldStdout
	if runErr != nil {
		t.Fatalf("dry-run failed: %v", runErr)
	}
	var rep packBuildReport
	if err := json.NewDecoder(r).Decode(&rep); err != nil {
		t.Fatalf("decode dry-run JSON: %v", err)
	}
	if !rep.DryRun || !rep.OK {
		t.Fatalf("expected dryRun=true ok=true, got %+v", rep)
	}
	if len(rep.Clips) != 2 {
		t.Fatalf("expected --only hammer_in to pull transitive dep hammer_loop_capture (2 clips), got %d: %+v", len(rep.Clips), rep.Clips)
	}
	if rep.Clips[0].ID != "hammer_loop_capture" || rep.Clips[1].ID != "hammer_in" {
		t.Fatalf("expected [hammer_loop_capture, hammer_in], got [%s, %s]", rep.Clips[0].ID, rep.Clips[1].ID)
	}
}

func TestMotionPackOfflineBuildAndCacheHit(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping node-worker pack build integration test in -short mode")
	}
	tmpDir := t.TempDir()
	packPath := filepath.Join(tmpDir, "mini_villager.pack.json")
	outDir := filepath.Join(tmpDir, "out")

	miniPack := `{
  "schema": "motion-pack/1",
  "id": "mini_villager",
  "version": "1.0.0",
  "rig": "mpfb-123",
  "fps": 30,
  "clips": [
    {
      "id": "idle_breathe",
      "name": "Mini_Idle_Breathe",
      "source": { "kind": "seed", "seedId": "villager.idle_breathe" },
      "finish": { "loop": true, "pinFeet": true },
      "audit": { "strictHumanoid": true, "loop": true }
    },
    {
      "id": "nod",
      "name": "Mini_Nod",
      "source": { "kind": "seed", "seedId": "villager.nod" },
      "finish": { "pinFeet": true },
      "audit": { "strictHumanoid": true }
    }
  ],
  "sequences": [
    {
      "id": "idle_nod",
      "name": "Mini_Idle_Nod",
      "segments": [
        { "clip": "Mini_Idle_Breathe", "loops": 1, "blendSec": 0.0 },
        { "clip": "Mini_Nod", "loops": 1, "blendSec": 0.18 }
      ]
    }
  ]
}`
	if err := os.WriteFile(packPath, []byte(miniPack), 0o644); err != nil {
		t.Fatal(err)
	}

	// Pass 1: fresh build
	if err := runMotionBuildPack([]string{packPath, "--out-dir", outDir}); err != nil {
		t.Fatalf("first pack build failed: %v", err)
	}
	for _, want := range []string{
		filepath.Join(outDir, "mini_villager.glb"),
		filepath.Join(outDir, "mini_villager.marks.json"),
		filepath.Join(outDir, "mini_villager.pack-manifest.json"),
		filepath.Join(outDir, "pack-report.json"),
		filepath.Join(outDir, "sequences", "idle_nod.sequence.json"),
	} {
		if st, err := os.Stat(want); err != nil || st.Size() == 0 {
			t.Fatalf("expected non-empty output %s (err=%v)", want, err)
		}
	}

	// Pass 2: incremental cache hit
	if err := runMotionBuildPack([]string{packPath, "--out-dir", outDir}); err != nil {
		t.Fatalf("cached pack build failed: %v", err)
	}
	rawRep, err := os.ReadFile(filepath.Join(outDir, "pack-report.json"))
	if err != nil {
		t.Fatal(err)
	}
	var rep packBuildReport
	if err := json.Unmarshal(rawRep, &rep); err != nil {
		t.Fatal(err)
	}
	if !rep.OK || len(rep.Clips) != 2 {
		t.Fatalf("unexpected cached report: %+v", rep)
	}
	for _, c := range rep.Clips {
		if !c.Cached || c.Status != "CACHED" {
			t.Fatalf("expected clip %q to be CACHED on second run, got cached=%v status=%s", c.ID, c.Cached, c.Status)
		}
	}
}

func TestMotionPackAuditPoseKindAndSeatHeightValidation(t *testing.T) {
	exempt := true
	pack := motionPackSpec{
		Schema: "motion-pack/1",
		ID:     "bucket_c_test",
		Rig:    "ue5-core-82",
		Clips: []motionPackClipSpec{
			{
				ID:          "kneel",
				Name:        "Kneel",
				SeatHeightM: 0.45,
				Source: motionPackClipSource{
					Kind:        "spec",
					Path:        "docs/motion/library/specs/combat_kneel.motion.json",
					SeatHeightM: 0.45,
				},
				Audit: &motionPackAuditSpec{
					PoseKind:        "kneel",
					FloorClipExempt: &exempt,
				},
			},
		},
	}
	if errs := validateMotionPackGo(&pack); len(errs) != 0 {
		t.Fatalf("expected valid poseKind=kneel pack, got %v", errs)
	}
	pack.Clips[0].Audit.PoseKind = "hover"
	if errs := validateMotionPackGo(&pack); len(errs) == 0 {
		t.Fatalf("expected validation error for invalid poseKind=hover")
	}
}
