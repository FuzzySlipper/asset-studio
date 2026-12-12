package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadProjectSynthesizesTalesModule(t *testing.T) {
	tmp := t.TempDir()
	modDir := filepath.Join(tmp, "britannia-art")
	if err := os.MkdirAll(filepath.Join(modDir, "sprites"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(modDir, "tiles"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(modDir, "source"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modDir, "module.json"), []byte(`{"id":"britannia-art","kind":"assets","title":"Britannia Retro Pixel Art"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	cfg, err := LoadProject(modDir)
	if err != nil {
		t.Fatalf("LoadProject: %v", err)
	}
	if cfg.Project != "britannia-art" || cfg.Title != "Britannia Retro Pixel Art" {
		t.Fatalf("unexpected project/title: %q / %q", cfg.Project, cfg.Title)
	}
	if cfg.Mounts["runtime"].Path != "." || cfg.Mounts["source"].Path != "source" {
		t.Fatalf("expected runtime and source mounts, got %+v", cfg.Mounts)
	}
	if len(cfg.Catalog.Categories) != 2 {
		t.Fatalf("expected 2 detected categories (sprites + tiles), got %+v", cfg.Catalog.Categories)
	}
}

func TestLoadHubScanDirsAndStoreDir(t *testing.T) {
	tmp := t.TempDir()
	modRoot := filepath.Join(tmp, "modules")
	storeRoot := filepath.Join(tmp, "stores")

	// 1. Art module without asset-studio.json -> should be discovered with external storeDir
	artDir := filepath.Join(modRoot, "xeen-art")
	_ = os.MkdirAll(filepath.Join(artDir, "walls"), 0o755)
	_ = os.WriteFile(filepath.Join(artDir, "module.json"), []byte(`{"id":"xeen-art","kind":"assets","title":"World of Xeen Art"}`), 0o644)

	// 2. Rules-only module -> should be skipped when kinds=["assets"] and no media folders
	rulesDir := filepath.Join(modRoot, "xeen-rules")
	_ = os.MkdirAll(rulesDir, 0o755)
	_ = os.WriteFile(filepath.Join(rulesDir, "module.json"), []byte(`{"id":"xeen-rules","kind":"ruleset","title":"Xeen Rules"}`), 0o644)

	// 3. Campaign module with media folder -> included when includeMediaModules=true
	campDir := filepath.Join(modRoot, "xeen-cover")
	_ = os.MkdirAll(filepath.Join(campDir, "portraits"), 0o755)
	_ = os.WriteFile(filepath.Join(campDir, "module.json"), []byte(`{"id":"xeen-cover","kind":"campaign","title":"Clouds of Xeen"}`), 0o644)

	// 4. Explicit project that overlaps with scanDir -> explicit wins without duplicate error
	explicitDir := filepath.Join(modRoot, "custom-art")
	_ = os.MkdirAll(explicitDir, 0o755)
	_ = os.WriteFile(filepath.Join(explicitDir, "asset-studio.json"), []byte(`{"schema":"asset-studio/1","project":"custom-art","title":"Explicit Title"}`), 0o644)

	hubPath := filepath.Join(tmp, "hub.json")
	hubJSON := `{
		"schema": "asset-studio-hub/1",
		"projects": [{"id": "custom-art", "path": "` + filepath.ToSlash(explicitDir) + `"}],
		"scanDirs": [{
			"path": "` + filepath.ToSlash(modRoot) + `",
			"titlePrefix": "Classic Tales",
			"kinds": ["assets"],
			"includeMediaModules": true,
			"feedUrl": "http://127.0.0.1:8960/feed",
			"storeDir": "` + filepath.ToSlash(storeRoot) + `",
			"defaultPlugins": [{
				"id": "rusty-tales",
				"label": "Rusty Tales Playtest",
				"tabLabel": "Playtest",
				"icon": "🎮",
				"uiModule": "plugin/playtest.mjs",
				"slots": ["tab", "playtest"],
				"apiProxy": { "prefix": "/ext/rusty-tales", "targetUrl": "http://127.0.0.1:4173/m/{id}" }
			}]
		}]
	}`
	if err := os.WriteFile(hubPath, []byte(hubJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	projects, err := LoadHub(hubPath)
	if err != nil {
		t.Fatalf("LoadHub: %v", err)
	}
	if len(projects) != 3 {
		t.Fatalf("expected 3 projects (custom-art, xeen-art, xeen-cover), got %d", len(projects))
	}
	if projects[0].Project != "custom-art" || projects[0].Title != "Explicit Title" {
		t.Fatalf("expected explicit project first, got %+v", projects[0])
	}
	if projects[1].Project != "xeen-art" || projects[1].Title != "Classic Tales — World of Xeen Art" {
		t.Fatalf("unexpected scanned art project: %+v", projects[1])
	}
	if len(projects[1].Plugins) != 1 || projects[1].Plugins[0].APIProxy == nil || projects[1].Plugins[0].APIProxy.TargetURL != "http://127.0.0.1:4173/m/xeen-art" {
		t.Fatalf("expected expanded defaultPlugin for xeen-art, got %+v", projects[1].Plugins)
	}
	wantSQLite := filepath.Join(storeRoot, "xeen-art", "studio.sqlite3")
	if projects[1].Stores.SQLite != wantSQLite {
		t.Fatalf("expected sqlite=%s, got %s", wantSQLite, projects[1].Stores.SQLite)
	}
	if projects[2].Project != "xeen-cover" {
		t.Fatalf("expected media-bearing campaign module xeen-cover, got %+v", projects[2])
	}
}

func TestLoadProjectDataCollectionsAndLinkifiers(t *testing.T) {
	root := t.TempDir()
	manifest := `{
		"schema": "asset-studio/1",
		"project": "demo-data",
		"linkifiers": [
			{"name": "Den Task", "pattern": "#(\\d+)", "url": "den://task/$1"}
		],
		"dataCollections": [
			{
				"id": "wildlife",
				"label": "Wildlife Kinds",
				"group": "Game Data",
				"sidebar": true,
				"writable": true,
				"saveWarning": "Changes world goldens",
				"wiki": ["wandering-years/wildlife"],
				"source": {
					"kind": "pack",
					"path": "content/game/wildlife/kinds.json",
					"collectionPath": "kinds",
					"settingsKeys": ["sizeClasses", "schedules"]
				},
				"validate": {"service": "wandering-api", "endpoint": "/validate"},
				"fields": [
					{"path": "creatureId", "widget": "assetRef", "category": "creatures"}
				]
			}
		]
	}`
	if err := os.WriteFile(filepath.Join(root, "asset-studio.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadProject(root)
	if err != nil {
		t.Fatalf("LoadProject: %v", err)
	}
	if len(cfg.Linkifiers) != 1 || cfg.Linkifiers[0].Pattern != `#(\d+)` {
		t.Fatalf("unexpected linkifiers: %+v", cfg.Linkifiers)
	}
	if len(cfg.DataCollections) != 1 {
		t.Fatalf("expected 1 dataCollection, got %d", len(cfg.DataCollections))
	}
	dc := cfg.DataCollections[0]
	if dc.ID != "wildlife" || !dc.Sidebar || !dc.Writable || dc.Source.CollectionPath != "kinds" || len(dc.Source.SettingsKeys) != 2 || dc.Validate == nil || dc.Validate.Service != "wandering-api" {
		t.Fatalf("unexpected dataCollection: %+v", dc)
	}
}

func TestParahumanOverlayDiscovery(t *testing.T) {
	// 1. Auto-discovery of authoring/assets/parahuman-overlay/{wardrobe,garments,faces} without explicit config
	root := t.TempDir()
	overlayWardrobe := filepath.Join(root, "authoring", "assets", "parahuman-overlay", "wardrobe")
	overlayGarments := filepath.Join(root, "authoring", "assets", "parahuman-overlay", "garments")
	overlayFaces := filepath.Join(root, "authoring", "assets", "parahuman-overlay", "faces")
	overlayArchetypes := filepath.Join(root, "authoring", "assets", "parahuman-overlay", "archetypes")
	for _, d := range []string{overlayWardrobe, overlayGarments, overlayFaces, overlayArchetypes} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	assetDir := filepath.Join(root, "authoring", "assets", "characters", "wy_factor_m")
	if err := os.MkdirAll(assetDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "asset-studio.json"), []byte(`{"schema":"asset-studio/1","project":"demo"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	got := DiscoverProjectOverlayWardrobeDirs(assetDir)
	if len(got) != 1 || got[0] != overlayWardrobe {
		t.Fatalf("expected auto-discovered %s, got %v", overlayWardrobe, got)
	}
	cfgAuto, err := LoadProject(root)
	if err != nil {
		t.Fatal(err)
	}
	if g := cfgAuto.ParahumanGarmentsOverlayDirs(); len(g) != 1 || g[0] != overlayGarments {
		t.Fatalf("expected garments overlay %s, got %v", overlayGarments, g)
	}
	if f := cfgAuto.ParahumanFacesOverlayDirs(); len(f) != 1 || f[0] != overlayFaces {
		t.Fatalf("expected faces overlay %s, got %v", overlayFaces, f)
	}
	if a := cfgAuto.ParahumanArchetypesDirs(); len(a) != 1 || a[0] != overlayArchetypes {
		t.Fatalf("expected archetypes overlay %s, got %v", overlayArchetypes, a)
	}

	// 2. Explicit parahuman.overlayDir in asset-studio.json takes precedence
	customWardrobe := filepath.Join(root, "custom-overlay", "wardrobe")
	if err := os.MkdirAll(customWardrobe, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := `{"schema":"asset-studio/1","project":"demo","parahuman":{"overlayDir":"custom-overlay"}}`
	if err := os.WriteFile(filepath.Join(root, "asset-studio.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	got2 := DiscoverProjectOverlayWardrobeDirs(assetDir)
	if len(got2) != 1 || got2[0] != customWardrobe {
		t.Fatalf("expected explicit %s, got %v", customWardrobe, got2)
	}
}
