package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestDataRoutesPackMapSettingsJSONCValidatorAndUsedBy(t *testing.T) {
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "content/game/wildlife"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "content/game/towns"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "content/game/chemistry"), 0o755)

	// 1-space indented mixed file (kinds array + sizeClasses settings + $comment)
	kindsJSON := "{\n \"$comment\": \"See #10567\",\n \"sizeClasses\": {\n  \"small\": 1.0,\n  \"large\": 3.0\n },\n \"kinds\": [\n  {\n   \"id\": \"wolf\",\n   \"name\": \"Grey Wolf\",\n   \"speedMetres\": 4.50\n  },\n  {\n   \"id\": \"bear\",\n   \"name\": \"Cave Bear\",\n   \"speedMetres\": 3.0\n  }\n ]\n}\n"
	_ = os.WriteFile(filepath.Join(root, "content/game/wildlife/kinds.json"), []byte(kindsJSON), 0o644)

	// ID-keyed map collection referencing wildlife via recordRef
	servicesJSON := "{\n  \"about\": \"Town services\",\n  \"services\": {\n    \"inn\": {\n      \"name\": \"Wayfarer Inn\",\n      \"mascot\": \"wolf\"\n    },\n    \"smith\": {\n      \"name\": \"Forge\",\n      \"mascot\": \"bear\"\n    }\n  }\n}\n"
	_ = os.WriteFile(filepath.Join(root, "content/game/towns/services.json"), []byte(servicesJSON), 0o644)

	// JSONC file with leading // comment
	chemJSONC := "// Alchemy table\n{\n  \"pack\": \"base\"\n}\n"
	_ = os.WriteFile(filepath.Join(root, "content/game/chemistry/pack.json"), []byte(chemJSONC), 0o644)

	// Mock game-loader validator + plugin collection sidecar
	var lastValidatedContent string
	mockSvc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/validate" && r.Method == http.MethodPost:
			var p map[string]any
			_ = json.NewDecoder(r.Body).Decode(&p)
			content, _ := p["content"].(string)
			lastValidatedContent = content
			if strings.Contains(content, "9999") {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":     false,
					"errors": []map[string]string{{"path": "speedMetres", "message": "speed out of range"}},
				})
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":       true,
				"warnings": []map[string]string{{"path": "speedMetres", "message": "above typical wolf pace"}},
			})
		case r.URL.Path == "/records/actors/civilian" && r.Method == http.MethodGet:
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":           "civilian",
				"record":       map[string]any{"hp": 12, "extends": "humanoid"},
				"pack":         "daggerfall.base",
				"fieldOrigins": map[string]string{"hp": "humanoid"},
				"readOnly":     true,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockSvc.Close()

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "data-demo",
		Title:   "Data Demo",
		RootDir: root,
		Mounts: map[string]config.MountConfig{
			"runtime": {Path: "content/game", ReadOnly: true},
		},
		Stores: config.StoresConfig{
			SQLite: ".asset-studio/studio.sqlite3",
		},
		Services: map[string]config.ServiceConfig{
			"game-api": {Label: "Game API", TargetURL: mockSvc.URL},
		},
		DataCollections: []config.DataCollectionConfig{
			{
				ID:          "wildlife",
				Label:       "Wildlife",
				Sidebar:     true,
				Writable:    true,
				ListColumns: []string{"name"},
				SaveWarning: "Affects world goldens",
				Source: config.DataCollectionSource{
					Kind:           "pack",
					Path:           "content/game/wildlife/kinds.json",
					CollectionPath: "kinds",
					SettingsKeys:   []string{"sizeClasses"},
				},
				Validate: &config.DataValidateConfig{Service: "game-api", Endpoint: "/validate"},
			},
			{
				ID:       "services",
				Label:    "Town Services",
				Sidebar:  true,
				Writable: true,
				Source: config.DataCollectionSource{
					Kind:           "pack",
					Path:           "content/game/towns/services.json",
					CollectionPath: "services",
				},
				Fields: []config.DataFieldHint{
					{Path: "mascot", Widget: "recordRef", Target: "wildlife"},
				},
			},
			{
				ID:       "chemistry",
				Label:    "Chemistry",
				Writable: true, // even with writable=true, JSONC must stay read-only!
				Source: config.DataCollectionSource{
					Kind: "pack",
					Path: "content/game/chemistry/pack.json",
				},
			},
			{
				ID:       "actors",
				Label:    "Actors",
				Writable: false,
				Source: config.DataCollectionSource{
					Kind:     "plugin",
					Service:  "game-api",
					Endpoint: "/records/actors",
				},
			},
		},
	}

	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}, RepoRoot: root})
	if err != nil {
		t.Fatalf("New server: %v", err)
	}
	defer srv.Close()

	// 1. List collections: wildlife writable=true (allowlisted over readonly mount), chemistry effectiveWritable=false (JSONC)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/data-demo/data/collections", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET collections: %d %s", rec.Code, rec.Body.String())
	}
	var colResp struct {
		Collections []dataCollectionInfo `json:"collections"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &colResp); err != nil {
		t.Fatal(err)
	}
	if len(colResp.Collections) != 4 {
		t.Fatalf("expected 4 collections, got %d", len(colResp.Collections))
	}
	if !colResp.Collections[0].EffectiveWritable || !colResp.Collections[0].HasSettings || colResp.Collections[0].RecordCount != 2 {
		t.Fatalf("unexpected wildlife info: %+v", colResp.Collections[0])
	}
	if colResp.Collections[2].EffectiveWritable || !colResp.Collections[2].JSONC {
		t.Fatalf("expected JSONC chemistry to be read-only, got %+v", colResp.Collections[2])
	}

	// 2. Get wildlife/wolf -> includes computed usedBy from services/inn!
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/data-demo/data/collections/wildlife/records/wolf", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET wolf: %d %s", rec.Code, rec.Body.String())
	}
	var wolfResp struct {
		ID     string          `json:"id"`
		UsedBy []dataUsedByRef `json:"usedBy"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &wolfResp)
	if len(wolfResp.UsedBy) != 1 || wolfResp.UsedBy[0].CollectionID != "services" || wolfResp.UsedBy[0].RecordID != "inn" {
		t.Fatalf("expected computed usedBy=[services/inn], got %+v", wolfResp.UsedBy)
	}

	// 3. Validator hard error blocks save without touching disk
	badBody := bytes.NewBufferString(`{"record":{"speedMetres":9999,"id":"wolf","name":"Grey Wolf"}}`)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/p/data-demo/data/collections/wildlife/records/wolf", badBody))
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 on validator error, got %d: %s", rec.Code, rec.Body.String())
	}
	diskAfterBad, _ := os.ReadFile(filepath.Join(root, "content/game/wildlife/kinds.json"))
	if string(diskAfterBad) != kindsJSON {
		t.Fatal("disk file was modified despite validator error")
	}

	// 4. Valid save with warning writes byte-stably preserving 1-space indent, $comment, and key order
	goodBody := bytes.NewBufferString(`{"record":{"speedMetres":5.25,"name":"Grey Wolf","id":"wolf"}}`)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/p/data-demo/data/collections/wildlife/records/wolf", goodBody))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on valid save, got %d: %s", rec.Code, rec.Body.String())
	}
	var saveResp struct {
		OK       bool                  `json:"ok"`
		Warnings []dataValidationIssue `json:"warnings"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &saveResp)
	if !saveResp.OK || len(saveResp.Warnings) != 1 {
		t.Fatalf("expected ok + 1 warning, got %+v", saveResp)
	}
	diskAfterGood, _ := os.ReadFile(filepath.Join(root, "content/game/wildlife/kinds.json"))
	wantAfterGood := strings.Replace(kindsJSON, "4.50", "5.25", 1)
	if string(diskAfterGood) != wantAfterGood {
		t.Fatalf("byte-stable save mismatch:\nGOT:\n%s\nWANT:\n%s", string(diskAfterGood), wantAfterGood)
	}

	// 5. Save mixed-file settings (sizeClasses) without disturbing kinds array
	settingsBody := bytes.NewBufferString(`{"settings":{"sizeClasses":{"large":3.5,"small":1.0}}}`)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/p/data-demo/data/collections/wildlife/settings", settingsBody))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT settings: %d %s", rec.Code, rec.Body.String())
	}
	diskAfterSettings, _ := os.ReadFile(filepath.Join(root, "content/game/wildlife/kinds.json"))
	wantAfterSettings := strings.Replace(wantAfterGood, "\"large\": 3.0", "\"large\": 3.5", 1)
	if string(diskAfterSettings) != wantAfterSettings {
		t.Fatalf("settings save mismatch:\nGOT:\n%s\nWANT:\n%s", string(diskAfterSettings), wantAfterSettings)
	}

	// 6. Save ID-keyed map collection (services/inn)
	svcBody := bytes.NewBufferString(`{"record":{"mascot":"wolf","name":"Golden Wayfarer Inn"}}`)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/p/data-demo/data/collections/services/records/inn", svcBody))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT services/inn: %d %s", rec.Code, rec.Body.String())
	}
	diskSvc, _ := os.ReadFile(filepath.Join(root, "content/game/towns/services.json"))
	if !strings.Contains(string(diskSvc), `"name": "Golden Wayfarer Inn"`) || !strings.Contains(string(diskSvc), `"about": "Town services"`) {
		t.Fatalf("unexpected services.json after save:\n%s", string(diskSvc))
	}

	// 7. JSONC refuses write with 409
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/p/data-demo/data/collections/chemistry/records/pack", bytes.NewBufferString(`{"record":{"pack":"x"}}`)))
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 for JSONC write, got %d: %s", rec.Code, rec.Body.String())
	}

	// 8. Plugin REST adapter proxies record get with fieldOrigins
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/data-demo/data/collections/actors/records/civilian", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"fieldOrigins":{"hp":"humanoid"}`) {
		t.Fatalf("unexpected plugin record proxy: %d %s", rec.Code, rec.Body.String())
	}

	// 9. Dry-run POST /validate sends the full merged file content (identical to PUT save)
	lastValidatedContent = ""
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/data-demo/data/collections/wildlife/validate", bytes.NewBufferString(`{"id":"wolf","record":{"id":"wolf","name":"Grey Wolf","speedMetres":6.5}}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /validate: %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(lastValidatedContent, `"$comment": "See #10567"`) || !strings.Contains(lastValidatedContent, `"Cave Bear"`) || !strings.Contains(lastValidatedContent, `6.5`) {
		t.Fatalf("expected dry-run /validate to receive full merged file content, got:\n%s", lastValidatedContent)
	}

	// 10. List facets & ?f.<col>=<val> column filtering
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/data-demo/data/collections/wildlife/records?f.name=Cave+Bear", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET filtered records: %d %s", rec.Code, rec.Body.String())
	}
	var filtResp struct {
		Total  int                 `json:"total"`
		Items  []dataListItem      `json:"items"`
		Facets map[string][]string `json:"facets"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &filtResp); err != nil {
		t.Fatal(err)
	}
	if filtResp.Total != 1 || len(filtResp.Items) != 1 || filtResp.Items[0].ID != "bear" {
		t.Fatalf("expected 1 filtered item (bear), got %+v", filtResp)
	}
	if len(filtResp.Facets["name"]) != 2 {
		t.Fatalf("expected 2 facet values for name, got %+v", filtResp.Facets)
	}
}

func TestDataRoutesWorktreeFirstGuardAndGitHygiene(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	root := t.TempDir()
	run := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, string(out))
		}
	}
	run(root, "init", "-b", "main")
	run(root, "config", "user.email", "test@example.com")
	run(root, "config", "user.name", "Test")
	_ = os.MkdirAll(filepath.Join(root, "data"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "data/birds.json"), []byte("[\n  {\"id\": \"crow\", \"speed\": 5}\n]\n"), 0o644)
	run(root, "add", ".")
	run(root, "commit", "-m", "init")

	wtDir := filepath.Join(t.TempDir(), "wt-edit")
	run(root, "worktree", "add", "-b", "edit-birds", wtDir, "HEAD")

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "wt-data",
		Title:   "WT Data",
		RootDir: root,
		Stores:  config.StoresConfig{SQLite: ".asset-studio/studio.sqlite3"},
		Worktrees: &config.WorktreesConfig{
			Enabled: true,
		},
		DataCollections: []config.DataCollectionConfig{
			{
				ID:       "birds",
				Label:    "Birds",
				Writable: true,
				Source:   config.DataCollectionSource{Kind: "pack", Path: "data/birds.json"},
			},
		},
	}
	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}, RepoRoot: root})
	if err != nil {
		t.Fatalf("New server: %v", err)
	}
	defer srv.Close()

	// 1. Main checkout refuses write by default when worktrees.enabled=true
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/p/wt-data/data/collections/birds/records/crow", bytes.NewBufferString(`{"record":{"id":"crow","speed":7}}`)))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on main when worktrees enabled, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Discover worktree ID and edit inside the worktree: writes to wtDir, leaves main untouched!
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/wt-data/worktrees", nil))
	var wtList struct {
		Worktrees []struct {
			ID     string `json:"id"`
			IsMain bool   `json:"isMain"`
		} `json:"worktrees"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &wtList)
	var wtID string
	for _, w := range wtList.Worktrees {
		if !w.IsMain {
			wtID = w.ID
		}
	}
	if wtID == "" {
		t.Fatalf("expected discovered worktree, got %+v", wtList.Worktrees)
	}

	wtBase := "/api/v1/p/wt-data@" + wtID
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, wtBase+"/data/collections/birds/records/crow", bytes.NewBufferString(`{"record":{"id":"crow","speed":7}}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 writing inside worktree, got %d: %s", rec.Code, rec.Body.String())
	}

	// Verify main is still speed=5 while wtDir has speed=7
	mainBytes, _ := os.ReadFile(filepath.Join(root, "data/birds.json"))
	wtBytes, _ := os.ReadFile(filepath.Join(wtDir, "data/birds.json"))
	if !strings.Contains(string(mainBytes), `"speed": 5`) {
		t.Fatalf("main checkout was modified! %s", string(mainBytes))
	}
	if !strings.Contains(string(wtBytes), `"speed": 7`) {
		t.Fatalf("worktree was not updated! %s", string(wtBytes))
	}

	// 3. Git status inside worktree reports 1 dirty file; commit clears it
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, wtBase+"/data/git-status", nil))
	var gs1 struct {
		DirtyCount int            `json:"dirtyCount"`
		Files      []gitDirtyFile `json:"files"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &gs1)
	if rec.Code != http.StatusOK || gs1.DirtyCount != 1 || len(gs1.Files) != 1 || gs1.Files[0].Path != "data/birds.json" {
		t.Fatalf("expected dirtyCount=1 in worktree, got %d %s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, wtBase+"/data/git-commit", bytes.NewBufferString(`{"message":"tune crow speed","paths":["data/birds.json"]}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("git-commit failed: %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, wtBase+"/data/git-status", nil))
	var gs2 struct {
		DirtyCount int `json:"dirtyCount"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &gs2)
	if rec.Code != http.StatusOK || gs2.DirtyCount != 0 {
		t.Fatalf("expected dirtyCount=0 after commit, got %d %s", rec.Code, rec.Body.String())
	}
}
