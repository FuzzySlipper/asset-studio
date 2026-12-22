package catalog

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestHubGroupMergesProjectsAndScanDirs(t *testing.T) {
	tmp := t.TempDir()

	// Explicit project A with a sprites/hero.png
	modA := filepath.Join(tmp, "mod-a")
	mustWriteFile(t, filepath.Join(modA, "asset-studio.json"), `{
		"schema": "asset-studio/1",
		"project": "mod-a",
		"title": "Module A",
		"mounts": { "runtime": { "path": "." } },
		"catalog": {
			"categories": [
				{ "id": "sprites", "label": "Sprites", "runtime": "sprites" }
			]
		}
	}`)
	mustWriteFile(t, filepath.Join(modA, "sprites", "hero.png"), "png-a")

	// Scanned Tales module B with a colliding sprites/hero.png and a unique portraits/mage.png
	scanRoot := filepath.Join(tmp, "modules")
	modB := filepath.Join(scanRoot, "mod-b")
	mustWriteFile(t, filepath.Join(modB, "module.json"), `{"id":"mod-b","kind":"assets","title":"Module B"}`)
	mustWriteFile(t, filepath.Join(modB, "sprites", "hero.png"), "png-b")
	mustWriteFile(t, filepath.Join(modB, "portraits", "mage.png"), "png-mage")

	// Standalone top-level project C (not in group)
	projC := filepath.Join(tmp, "main-game")
	mustWriteFile(t, filepath.Join(projC, "asset-studio.json"), `{
		"schema": "asset-studio/1",
		"project": "main-game",
		"title": "Main Game"
	}`)

	hubPath := filepath.Join(tmp, "hub.json")
	storeDir := filepath.Join(tmp, "stores", "demos")
	mustWriteFile(t, hubPath, `{
		"schema": "asset-studio-hub/1",
		"projects": [
			{ "id": "main-game", "path": "`+filepath.ToSlash(projC)+`" }
		],
		"groups": [
			{
				"id": "demos-and-modules",
				"title": "Demos & Modules",
				"storeDir": "`+filepath.ToSlash(storeDir)+`",
				"projects": [
					{ "id": "mod-a", "path": "`+filepath.ToSlash(modA)+`" }
				],
				"scanDirs": [
					{ "path": "`+filepath.ToSlash(scanRoot)+`", "titlePrefix": "Classic", "kinds": ["assets"] }
				]
			}
		]
	}`)

	_, projects, err := config.LoadHubWithConfig(hubPath)
	if err != nil {
		t.Fatalf("LoadHubWithConfig failed: %v", err)
	}
	if len(projects) != 2 {
		t.Fatalf("expected 2 resolved hub entries (main-game + demos-and-modules), got %d", len(projects))
	}

	var merged *config.ProjectConfig
	for _, p := range projects {
		if p.Project == "demos-and-modules" {
			merged = p
		}
	}
	if merged == nil {
		t.Fatalf("missing demos-and-modules merged project")
	}
	if len(merged.GroupMembers) != 2 || merged.GroupMembers[0] != "mod-a" || merged.GroupMembers[1] != "mod-b" {
		t.Fatalf("unexpected GroupMembers: %v", merged.GroupMembers)
	}

	idx := NewIndexer(merged)
	snap, err := idx.Build()
	if err != nil {
		t.Fatalf("Indexer.Build failed: %v", err)
	}

	byID := map[string]AssetRecord{}
	for _, r := range snap.Records {
		byID[r.ID] = r
	}
	for _, wantID := range []string{
		"sprites/mod-a/hero",
		"sprites/mod-b/hero",
		"portraits/mod-b/mage",
	} {
		rec, ok := byID[wantID]
		if !ok {
			t.Fatalf("missing expected record %q; got keys: %v", wantID, byID)
		}
		if rec.PrimaryFile == nil {
			t.Fatalf("record %q has nil PrimaryFile", wantID)
		}
		if strings.HasPrefix(rec.PrimaryFile.Path, "..") {
			t.Fatalf("record %q has dirty relative path %q", wantID, rec.PrimaryFile.Path)
		}
		resolved := merged.ResolvePath(rec.PrimaryFile.Path)
		if _, err := os.Stat(resolved); err != nil {
			t.Fatalf("ResolvePath(%q) -> %q does not exist: %v", rec.PrimaryFile.Path, resolved, err)
		}
	}
}

func mustWriteFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}
