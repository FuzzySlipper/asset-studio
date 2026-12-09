package catalog

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestCatalogContentHashImmuneToMtimeAndCoverageAudit(t *testing.T) {
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "content/game/creatures/sloth"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "content/game/untracked"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "authoring/assets/creatures/sloth"), 0o755)

	glbPath := filepath.Join(root, "content/game/creatures/sloth/sloth.glb")
	_ = os.WriteFile(glbPath, []byte("glTF-fake-bytes"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "authoring/assets/creatures/sloth/species.json"), []byte(`{"id":"sloth"}`), 0o644)
	_ = os.WriteFile(filepath.Join(root, "content/game/untracked/stray.png"), []byte("png"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "content/creatures.sources.json"), []byte(`{"items":["content/game/creatures/sloth/sloth.glb","content/game/missing.glb"]}`), 0o644)

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "test-game",
		RootDir: root,
		Mounts: map[string]config.MountConfig{
			"runtime":   {Path: "content/game", ReadOnly: true},
			"authoring": {Path: "authoring/assets"},
		},
		Catalog: config.CatalogConfig{
			EnforceFullCoverage: true,
			Categories: []config.CategoryRule{
				{ID: "creatures", Runtime: "content/game/creatures", Authoring: "authoring/assets/creatures"},
			},
			ProvenanceGlobs: []string{"content/*.sources.json"},
		},
	}

	idx := NewIndexer(cfg)
	snap1, err := idx.Build()
	if err != nil {
		t.Fatal(err)
	}
	if len(snap1.Records) != 1 || snap1.Records[0].ID != "creatures/sloth" {
		t.Fatalf("unexpected records: %+v", snap1.Records)
	}
	if len(snap1.Records[0].AuthoringFiles) != 1 {
		t.Fatalf("expected authoring file linked, got %+v", snap1.Records[0].AuthoringFiles)
	}
	if len(snap1.UnclaimedFiles) != 1 || snap1.UnclaimedFiles[0] != "content/game/untracked/stray.png" {
		t.Fatalf("expected 1 unclaimed file, got %+v", snap1.UnclaimedFiles)
	}
	if len(snap1.Provenance.DanglingPaths) != 1 || snap1.Provenance.DanglingPaths[0] != "content/game/missing.glb" {
		t.Fatalf("expected 1 dangling provenance path, got %+v", snap1.Provenance.DanglingPaths)
	}

	// Shift mtime without changing bytes: contentHash MUST remain identical!
	future := time.Now().Add(2 * time.Hour)
	_ = os.Chtimes(glbPath, future, future)
	snap2, err := idx.Build()
	if err != nil {
		t.Fatal(err)
	}
	if snap1.Records[0].ContentHash != snap2.Records[0].ContentHash {
		t.Fatalf("contentHash changed on mtime-only touch: %s vs %s", snap1.Records[0].ContentHash, snap2.Records[0].ContentHash)
	}
}

func TestCatalogRstatmshKindAndIgnoreGlobs(t *testing.T) {
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "art-pack/models"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "art-pack/first-person"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "art-pack/models/sword.rstatmsh"), []byte("RSTATMSH"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "art-pack/pack.json"), []byte(`{}`), 0o644)
	_ = os.WriteFile(filepath.Join(root, "art-pack/payload.json"), []byte(`{}`), 0o644)
	_ = os.WriteFile(filepath.Join(root, "art-pack/first-person/daggerfall.held.json"), []byte(`{}`), 0o644)
	_ = os.WriteFile(filepath.Join(root, "art-pack/stray.bin"), []byte("x"), 0o644)

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "dagger-test",
		RootDir: root,
		Mounts: map[string]config.MountConfig{
			"runtime": {Path: "art-pack", ReadOnly: true},
		},
		Catalog: config.CatalogConfig{
			EnforceFullCoverage: true,
			Ignore:              []string{"pack.json", "payload.json", "first-person/*.held.json"},
			Categories: []config.CategoryRule{
				{ID: "models", Runtime: "art-pack/models", Extensions: []string{".rstatmsh"}},
			},
		},
	}

	snap, err := NewIndexer(cfg).Build()
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.Records) != 1 || snap.Records[0].Kind != "mesh" || snap.Records[0].PrimaryFile == nil || snap.Records[0].PrimaryFile.Kind != "mesh" {
		t.Fatalf("expected .rstatmsh record with kind=mesh, got %+v", snap.Records)
	}
	if len(snap.UnclaimedFiles) != 1 || snap.UnclaimedFiles[0] != "art-pack/stray.bin" {
		t.Fatalf("expected only stray.bin unclaimed after catalog.ignore, got %+v", snap.UnclaimedFiles)
	}
}
