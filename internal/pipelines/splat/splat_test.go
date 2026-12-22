package splat

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSplatCatalogHasZeroSiblingDeps(t *testing.T) {
	all := Catalog()
	if len(all) < 35 {
		t.Fatalf("expected full splat catalog (>=35 entries), got %d", len(all))
	}
	fixes := FilterByKind(KindFix)
	if len(fixes) != 15 {
		t.Fatalf("expected 15 repair/fix tools, got %d", len(fixes))
	}
	normal := FilterByKind(KindNormal)
	if len(normal) == 0 || normal[0].ID != "meshy-hybrid" {
		t.Fatalf("expected canonical green path to start with meshy-hybrid, got %+v", normal)
	}
	legacy := FilterByKind(KindLegacy)
	if len(legacy) < 10 {
		t.Fatalf("expected retired bound-3DGS steps under KindLegacy, got %d", len(legacy))
	}
	for _, spec := range all {
		if strings.Contains(spec.Script, "rusty-dagger:") || strings.Contains(spec.Script, "asset-pipeline:") || strings.Contains(spec.Script, "puppet-studio:") {
			t.Fatalf("tool %q still references legacy sibling repo: %s", spec.ID, spec.Script)
		}
	}
}

func TestInspectStatusAndPlanTool(t *testing.T) {
	dir := t.TempDir()
	charDir := filepath.Join(dir, "npc-101")
	_ = os.MkdirAll(filepath.Join(charDir, "00-brief"), 0o755)
	_ = os.MkdirAll(filepath.Join(charDir, "01-concept", "approved"), 0o755)
	_ = os.WriteFile(filepath.Join(charDir, "00-brief", "npc.json"), []byte(`{"name":"Guard","walker":true}`), 0o644)
	_ = os.WriteFile(filepath.Join(charDir, "01-concept", "approved", "front.png"), []byte("png"), 0o644)

	rep, err := InspectStatus(charDir)
	if err != nil {
		t.Fatalf("InspectStatus: %v", err)
	}
	if rep.Class != "walker" || rep.RunID != "101" || rep.NextNormalStep != "keys" {
		t.Fatalf("unexpected status report: class=%s runID=%s next=%s", rep.Class, rep.RunID, rep.NextNormalStep)
	}

	plan, err := PlanTool("/repo", charDir, "hip-blend", RunOptions{Python: "python3"})
	if err != nil {
		t.Fatalf("PlanTool: %v", err)
	}
	if plan.Native || len(plan.Command) < 2 || !strings.HasSuffix(plan.Command[1], "workers/py/gsplat/hip_blend.py") {
		t.Fatalf("unexpected plan: %+v", plan)
	}

	// GPU-lab refusal guard for splat training steps
	if _, err := PlanTool("/repo", charDir, "bake", RunOptions{GPU: "gpu-lab"}); err == nil {
		t.Fatalf("expected bake to refuse gpu-lab")
	}
	if _, err := PlanTool("/repo", charDir, "bake", RunOptions{GPU: "den-nimo"}); err != nil {
		t.Fatalf("expected bake to accept den-nimo, got: %v", err)
	}

	// Ship guard requires --said
	if _, err := PlanTool("/repo", charDir, "ship", RunOptions{}); err == nil {
		t.Fatalf("expected ship without --said to fail")
	}
	if _, err := PlanTool("/repo", charDir, "ship", RunOptions{Said: "Ship her"}); err != nil {
		t.Fatalf("expected ship with --said to pass, got: %v", err)
	}

	// Archetype guard refuses creature step on walker
	if _, err := PlanTool("/repo", charDir, "creature-rig", RunOptions{}); err == nil {
		t.Fatalf("expected creature-rig to be refused on humanoid walker")
	}

	// clip-fit check resolves to gsplat_suite/gsplat/splat_glb_clip_fit.py
	cf, err := PlanTool("/repo", charDir, "clip-fit", RunOptions{Python: "python3", ExtraArgs: []string{"m.glb", "fit.json"}})
	if err != nil {
		t.Fatalf("PlanTool clip-fit: %v", err)
	}
	if len(cf.Command) < 4 || !strings.HasSuffix(cf.Command[1], "workers/py/gsplat_suite/gsplat/splat_glb_clip_fit.py") {
		t.Fatalf("unexpected clip-fit plan: %+v", cf)
	}

	// ship passes --size and --said to static-npc when static-npc exists in repoRoot
	fakeRepo := t.TempDir()
	staticNpc := filepath.Join(fakeRepo, "workers", "py", "gsplat_suite", "static-npc", "static-npc")
	daggerCharPy := filepath.Join(fakeRepo, "workers", "py", "gsplat_suite", "character", "dagger_char.py")
	_ = os.MkdirAll(filepath.Dir(staticNpc), 0o755)
	_ = os.MkdirAll(filepath.Dir(daggerCharPy), 0o755)
	_ = os.WriteFile(staticNpc, []byte("#!/usr/bin/env python3\n"), 0o755)
	_ = os.WriteFile(daggerCharPy, []byte("#!/usr/bin/env python3\n"), 0o755)

	shipPlan, err := PlanTool(fakeRepo, charDir, "ship", RunOptions{Python: "python3", Size: "32k-face-share-cleaned", Said: "Ship it"})
	if err != nil {
		t.Fatalf("PlanTool ship: %v", err)
	}
	joinedShip := strings.Join(shipPlan.Command, " ")
	if !strings.Contains(joinedShip, "--size 32k-face-share-cleaned") || !strings.Contains(joinedShip, "--said Ship it") {
		t.Fatalf("expected --size and --said in ship command, got: %s", joinedShip)
	}

	// eye-mask with no ExtraArgs delegates to dagger_char.py bound <id> --step eyes with DAGGER_CHAR_ROOT
	eyePlan, err := PlanTool(fakeRepo, charDir, "eye-mask", RunOptions{Python: "python3"})
	if err != nil {
		t.Fatalf("PlanTool eye-mask: %v", err)
	}
	joinedEye := strings.Join(eyePlan.Command, " ")
	if !strings.HasSuffix(eyePlan.Command[1], "workers/py/gsplat_suite/character/dagger_char.py") || !strings.Contains(joinedEye, "bound npc-101 --step eyes") {
		t.Fatalf("unexpected eye-mask plan: %s", joinedEye)
	}
	if eyePlan.Env["DAGGER_CHAR_ROOT"] != filepath.Dir(charDir) {
		t.Fatalf("expected DAGGER_CHAR_ROOT=%s, got %s", filepath.Dir(charDir), eyePlan.Env["DAGGER_CHAR_ROOT"])
	}

	// hybrid routes to workers/py/gsplat_suite/hybrid/build_hybrid.sh and forwards --out, --gpu (--host), and extra flags
	hybridSh := filepath.Join(fakeRepo, "workers", "py", "gsplat_suite", "hybrid", "build_hybrid.sh")
	_ = os.MkdirAll(filepath.Dir(hybridSh), 0o755)
	_ = os.WriteFile(hybridSh, []byte("#!/usr/bin/env bash\n"), 0o755)
	hybPlan, err := PlanTool(fakeRepo, charDir, "hybrid", RunOptions{
		GPU:       "den-m5",
		OutDir:    filepath.Join(dir, "hybrids"),
		ExtraArgs: []string{"--tight", "--weapon"},
	})
	if err != nil {
		t.Fatalf("PlanTool hybrid: %v", err)
	}
	joinedHyb := strings.Join(hybPlan.Command, " ")
	if hybPlan.Command[0] != "bash" || !strings.HasSuffix(hybPlan.Command[1], "workers/py/gsplat_suite/hybrid/build_hybrid.sh") ||
		!strings.Contains(joinedHyb, "--host den-m5") || !strings.Contains(joinedHyb, "--tight --weapon") {
		t.Fatalf("unexpected hybrid plan: %s", joinedHyb)
	}

	// meshy-hybrid routes to canonical Meshy Selective Hybrid pipeline and refuses gpu-lab
	if _, err := PlanTool(fakeRepo, charDir, "meshy-hybrid", RunOptions{GPU: "gpu-lab"}); err == nil {
		t.Fatalf("expected meshy-hybrid to refuse gpu-lab")
	}
	mhPlan, err := PlanTool(fakeRepo, charDir, "meshy-hybrid", RunOptions{
		Python:    "python3",
		GPU:       "T4",
		ExtraArgs: []string{"--preset", "hair-and-hem"},
	})
	if err != nil {
		t.Fatalf("PlanTool meshy-hybrid: %v", err)
	}
	joinedMH := strings.Join(mhPlan.Command, " ")
	if !strings.HasSuffix(mhPlan.Command[1], "workers/py/gsplat_suite/hybrid/meshy_hybrid_pipeline.py") ||
		!strings.Contains(joinedMH, "--subject npc-101") ||
		!strings.Contains(joinedMH, "--gpu T4") ||
		!strings.Contains(joinedMH, "--preset hair-and-hem") {
		t.Fatalf("unexpected meshy-hybrid plan: %s", joinedMH)
	}
}
