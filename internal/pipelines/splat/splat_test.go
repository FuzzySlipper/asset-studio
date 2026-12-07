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
}
