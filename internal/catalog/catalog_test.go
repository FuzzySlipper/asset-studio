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

func TestCatalogGroupByFileAndLeaf(t *testing.T) {
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "content/art/textures/cave"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "content/art/parts/Props/coffin"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "content/art/textures/cave/floor-ink-a-normal.png"), []byte("norm"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "content/art/textures/cave/floor-ink-a.png"), []byte("albedo"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "content/art/parts/Props/coffin/body.glb"), []byte("glb1"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "content/art/parts/Props/coffin/lid.glb"), []byte("glb2"), 0o644)

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "riders-test",
		RootDir: root,
		Mounts: map[string]config.MountConfig{
			"runtime": {Path: "content/art", ReadOnly: true},
		},
		Catalog: config.CatalogConfig{
			Categories: []config.CategoryRule{
				{ID: "textures", Runtime: "content/art/textures", Extensions: []string{".png"}, GroupBy: "file"},
				{ID: "parts", Runtime: "content/art/parts", Extensions: []string{".glb"}, GroupBy: "leaf"},
			},
		},
	}

	snap, err := NewIndexer(cfg).Build()
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.Records) != 2 {
		t.Fatalf("expected 2 records (1 paired texture + 1 leaf part), got %d: %+v", len(snap.Records), snap.Records)
	}
	byID := map[string]AssetRecord{}
	for _, r := range snap.Records {
		byID[r.ID] = r
	}
	tex, ok := byID["textures/cave/floor-ink-a"]
	if !ok || len(tex.RuntimeFiles) != 2 {
		t.Fatalf("expected paired texture record textures/cave/floor-ink-a with 2 files, got %+v", tex)
	}
	if tex.PrimaryFile == nil || filepath.Base(tex.PrimaryFile.Path) != "floor-ink-a.png" {
		t.Fatalf("expected albedo floor-ink-a.png as primary over normal map, got %+v", tex.PrimaryFile)
	}
	part, ok := byID["parts/Props/coffin"]
	if !ok || len(part.RuntimeFiles) != 2 {
		t.Fatalf("expected leaf part record parts/Props/coffin with 2 glbs, got %+v", part)
	}
}

func TestPickPrimaryPrefersTexturedGLB(t *testing.T) {
	files := []AssetFile{
		{Path: "characters/hero/orbit/vdtm/cloth_collider.glb", Kind: "mesh"},
		{Path: "characters/hero/orbit/vdtm/proxy.glb", Kind: "mesh"},
		{Path: "characters/hero/orbit/vdtm/textured.glb", Kind: "mesh"},
	}
	got := pickPrimary(files)
	if got == nil || got.Path != "characters/hero/orbit/vdtm/textured.glb" {
		t.Fatalf("expected textured.glb as primary, got %+v", got)
	}
}

func TestCatalogFirstClaimWinsAcrossOverlappingRules(t *testing.T) {
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "content/game/flora/trees"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "content/game/flora/trees/oak.glb"), []byte("oak-glb"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "content/game/flora/trees/oak.png"), []byte("oak-png"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "content/game/flora/grass.glb"), []byte("grass-glb"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "content/game/flora/notes.json"), []byte(`{}`), 0o644)

	// Narrower subfolder + extension rules ahead of broader catch-all rules: first rule claims each file.
	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "overlap-test",
		RootDir: root,
		Mounts: map[string]config.MountConfig{
			"runtime": {Path: "content/game", ReadOnly: true},
		},
		Catalog: config.CatalogConfig{
			EnforceFullCoverage: true,
			Categories: []config.CategoryRule{
				{ID: "trees", Runtime: "content/game/flora/trees", GroupBy: "file"},
				{ID: "flora-meshes", Runtime: "content/game/flora", Extensions: []string{".glb"}, GroupBy: "file"},
				{ID: "flora-other", Runtime: "content/game/flora", GroupBy: "file"},
			},
		},
	}

	snap, err := NewIndexer(cfg).Build()
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.UnclaimedFiles) != 0 {
		t.Fatalf("expected 0 unclaimed files, got %+v", snap.UnclaimedFiles)
	}
	seenPaths := map[string]string{}
	byID := map[string]AssetRecord{}
	for _, r := range snap.Records {
		if _, dup := byID[r.ID]; dup {
			t.Fatalf("duplicate record id %q", r.ID)
		}
		byID[r.ID] = r
		for _, f := range r.RuntimeFiles {
			if prev, dup := seenPaths[f.Path]; dup {
				t.Fatalf("file %q claimed twice: %q and %q", f.Path, prev, r.ID)
			}
			seenPaths[f.Path] = r.ID
		}
	}
	if len(snap.Records) != 3 {
		t.Fatalf("expected 3 records (trees/oak, flora-meshes/grass, flora-other/notes), got %d: %+v", len(snap.Records), snap.Records)
	}
	if _, ok := byID["trees/oak"]; !ok {
		t.Fatalf("expected trees/oak, got %+v", byID)
	}
	if _, ok := byID["flora-meshes/grass"]; !ok {
		t.Fatalf("expected flora-meshes/grass, got %+v", byID)
	}
	if _, ok := byID["flora-other/notes"]; !ok {
		t.Fatalf("expected flora-other/notes, got %+v", byID)
	}
}

func TestCatalogImplicitMotionsRule(t *testing.T) {
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "motions"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "content/game/props"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "motions/wave.motion.json"), []byte(`{"schema":"motion-spec/1"}`), 0o644)
	_ = os.WriteFile(filepath.Join(root, "motions/wave.glb"), []byte("glb"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "motions/nod.motion.json"), []byte(`{"schema":"motion-spec/1"}`), 0o644)
	_ = os.WriteFile(filepath.Join(root, "content/game/props/crate.glb"), []byte("crate"), 0o644)

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "motion-test",
		RootDir: root,
		Mounts:  map[string]config.MountConfig{"runtime": {Path: "content/game", ReadOnly: true}},
		Catalog: config.CatalogConfig{
			Categories: []config.CategoryRule{{ID: "props", Runtime: "content/game/props"}},
		},
	}
	snap, err := NewIndexer(cfg).Build()
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]AssetRecord{}
	for _, r := range snap.Records {
		byID[r.ID] = r
	}
	wave, ok := byID["motions/wave"]
	if !ok || len(wave.RuntimeFiles) != 2 {
		t.Fatalf("expected motions/wave with source + baked clip, got %+v (all: %+v)", wave, snap.Records)
	}
	if wave.PrimaryFile == nil || filepath.Base(wave.PrimaryFile.Path) != "wave.glb" {
		t.Fatalf("expected baked wave.glb as primary, got %+v", wave.PrimaryFile)
	}
	if _, ok := byID["motions/nod"]; !ok {
		t.Fatalf("expected unbaked motions/nod record, got %+v", snap.Records)
	}
	if _, ok := byID["props/crate"]; !ok {
		t.Fatalf("configured rules must still apply, got %+v", snap.Records)
	}

	// An explicit motions rule replaces the implicit one.
	cfg.Catalog.Categories = append(cfg.Catalog.Categories, config.CategoryRule{ID: "anim", Runtime: "motions", Extensions: []string{".glb"}, GroupBy: "file"})
	snap, err = NewIndexer(cfg).Build()
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range snap.Records {
		if r.Category == "motions" {
			t.Fatalf("implicit motions rule should be skipped when configured, got %+v", r)
		}
	}
}
