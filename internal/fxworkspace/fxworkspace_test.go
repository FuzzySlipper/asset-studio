package fxworkspace

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestFxWorkspaceLifecycleAndZeroGpuRebuild(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "source"), 0o755); err != nil {
		t.Fatal(err)
	}
	style := `{
		"format": 1,
		"id": "crisp-style",
		"sampling": "nearest",
		"pixelation": { "pixel_art": true, "snap_fx_texels": true },
		"palette": { "ramps": { "fire": ["#2a0e08", "#e86a24", "#fff4b8"] } }
	}`
	if err := os.WriteFile(filepath.Join(dir, "source", "style.json"), []byte(style), 0o644); err != nil {
		t.Fatal(err)
	}
	// Existing unrelated runtime FX should be preserved in order during export/rebuild.
	if err := os.WriteFile(filepath.Join(dir, "fx.json"), []byte(`[{"type":"fx","id":"existing_dust","lights":[{"color":"#888888"}]}]`), 0o644); err != nil {
		t.Fatal(err)
	}

	detail, err := Create(dir, "test-proj", "hearth_sparks", "embers", "fx.json", "", false)
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	p0 := detail.FX["particles"].([]any)[0].(map[string]any)
	if p0["sampling"] != "nearest" {
		t.Fatalf("expected style-inherited sampling=nearest, got %v", p0["sampling"])
	}
	if !detail.Validation.OK || len(detail.Validation.Advisories) != 0 {
		t.Fatalf("expected clean validation, got %+v", detail.Validation)
	}
	if !detail.Summary.IsDirty {
		t.Fatalf("expected newly created FX to be dirty until exported")
	}

	// Add and pick a draft
	genRaw := `{"format":1,"fx_id":"hearth_sparks","kind":"flipbook","selected":null,"drafts":[{"id":"v1","file":"drafts/v1.png","verdict":"pending"},{"id":"v2","file":"drafts/v2.png","verdict":"pending"}]}`
	if err := os.WriteFile(filepath.Join(dir, "source", "fx", "hearth_sparks", "generation.json"), []byte(genRaw), 0o644); err != nil {
		t.Fatal(err)
	}
	gen, err := PickDraft(dir, "hearth_sparks", "v2", "best silhouette")
	if err != nil {
		t.Fatalf("PickDraft failed: %v", err)
	}
	if gen.Selected == nil || *gen.Selected != "v2" {
		t.Fatalf("expected selected=v2, got %+v", gen.Selected)
	}

	// Add and resolve a review flag
	flag, err := AddFlag(dir, "hearth_sparks", "too-noisy", "Lower rate", "tester")
	if err != nil {
		t.Fatalf("AddFlag failed: %v", err)
	}
	if flag.ID != "flag-001" {
		t.Fatalf("expected flag-001, got %s", flag.ID)
	}
	resolved, err := ResolveFlag(dir, "hearth_sparks", flag.ID, "Lowered rate")
	if err != nil || resolved.Status != "resolved" {
		t.Fatalf("ResolveFlag failed: %v %+v", err, resolved)
	}

	// Rebuild deterministically
	rebuilt, err := RebuildAll(dir, "test-proj")
	if err != nil || len(rebuilt) != 1 {
		t.Fatalf("RebuildAll failed: %v %+v", err, rebuilt)
	}

	raw, err := os.ReadFile(filepath.Join(dir, "fx.json"))
	if err != nil {
		t.Fatal(err)
	}
	var exported []map[string]any
	if err := json.Unmarshal(raw, &exported); err != nil {
		t.Fatal(err)
	}
	if len(exported) != 2 || exported[0]["id"] != "existing_dust" || exported[1]["id"] != "hearth_sparks" {
		t.Fatalf("unexpected exported runtime array: %+v", exported)
	}

	after, err := Load(dir, "test-proj", "hearth_sparks")
	if err != nil {
		t.Fatal(err)
	}
	if !after.Summary.HasExport || after.Summary.IsDirty {
		t.Fatalf("expected clean synced state after rebuild, got %+v", after.Summary)
	}

	// ValidateDocument rejects broken prefab default_state
	badPrefab := []any{map[string]any{
		"type":          "prefab",
		"id":            "brazier",
		"default_state": "missing_state",
		"states":        []any{map[string]any{"id": "lit"}},
	}}
	if err := ValidateDocument("prefabs.json", badPrefab); err == nil {
		t.Fatalf("expected ValidateDocument to reject missing default_state")
	}
}
