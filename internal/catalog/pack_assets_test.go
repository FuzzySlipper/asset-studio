package catalog

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestPackEditorAssetsAppearInCatalogCategories(t *testing.T) {
	tmp := t.TempDir()
	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(tmp, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	mustWrite("vignettes/tavern_bg.png", "png-data")
	mustWrite("vignettes.json", `[
		{"type":"asset","id":"tavern_bg","file":"vignettes/tavern_bg.png"},
		{"type":"vignette","id":"tavern_intro","name":"Tavern Intro","layers":[{"asset":"tavern_bg"}]}
	]`)
	mustWrite("prefabs.json", `[{"type":"prefab","id":"hearth_table","name":"Hearth Table"}]`)
	mustWrite("attachments.json", `[{"type":"attachment","id":"iron_sword","name":"Iron Sword","socket":"hand_r"}]`)
	mustWrite("audio.json", `[{"type":"sound_bank","id":"footsteps_stone","name":"Stone Footsteps","clips":[]}]`)
	mustWrite("fx.json", `[{"type":"fx","id":"torch_embers","name":"Torch Embers"}]`)

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "demo",
		Title:   "Demo",
		RootDir: tmp,
		Mounts: map[string]config.MountConfig{
			"runtime": {Path: "."},
		},
	}

	snap, err := NewIndexer(cfg).Build()
	if err != nil {
		t.Fatalf("Build: %v", err)
	}

	want := map[string]string{
		"vignettes/tavern_intro":      "editor-vignette",
		"prefabs/hearth_table":        "editor-prefab",
		"attachments/iron_sword":      "editor-attachment",
		"sound-banks/footsteps_stone": "editor-soundbank",
		"fx/torch_embers":             "editor-fx",
	}
	found := map[string]AssetRecord{}
	for _, r := range snap.Records {
		found[r.ID] = r
	}
	for id, wantEd := range want {
		rec, ok := found[id]
		if !ok {
			t.Fatalf("missing expected catalog record %q (got %d records)", id, len(snap.Records))
		}
		if rec.Editor != wantEd || rec.EditorItemID == "" {
			t.Fatalf("record %q editor=%q itemId=%q, want %q", id, rec.Editor, rec.EditorItemID, wantEd)
		}
	}
	if found["vignettes/tavern_intro"].ThumbnailFile == nil {
		t.Fatalf("expected thumbnail resolved for vignette from layers[0].asset")
	}
}
