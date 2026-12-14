package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestHandoffPMOverviewAndHubRollup(t *testing.T) {
	tmp := t.TempDir()
	dirA := filepath.Join(tmp, "proj-a")
	dirB := filepath.Join(tmp, "proj-b")
	if err := os.MkdirAll(filepath.Join(dirA, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dirB, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dirA, "docs", "charter.md"), []byte("---\ntitle: Charter\npinned: true\n---\n\n# Charter\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	disabled := false
	cfgA := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "proj-a",
		Title:   "Project A",
		RootDir: dirA,
		Stores: config.StoresConfig{
			SQLite:        filepath.Join(dirA, ".asset-studio", "studio.sqlite3"),
			ConceptImages: filepath.Join(dirA, ".asset-studio", "concepts"),
		},
		ProjectManagement: &config.ProjectManagementConfig{
			Meta: &config.ProjectMetaConfig{Description: "Primary solo game", Status: "active", Tags: []string{"game"}},
		},
	}
	cfgB := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "proj-b",
		Title:   "Project B",
		RootDir: dirB,
		Stores: config.StoresConfig{
			SQLite:        filepath.Join(dirB, ".asset-studio", "studio.sqlite3"),
			ConceptImages: filepath.Join(dirB, ".asset-studio", "concepts"),
		},
		ProjectManagement: &config.ProjectManagementConfig{
			Tasks: &config.TasksConfig{Enabled: &disabled},
		},
	}

	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfgA, cfgB},
		HubMode:     true,
		HubStoreDir: filepath.Join(tmp, ".hub-reviews"),
	})
	if err != nil {
		t.Fatalf("New server: %v", err)
	}
	defer srv.Close()

	// 1. Update handoff on Project A
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/p/proj-a/handoff", strings.NewReader(`{"content":"## Focus\n- Finish tavern lighting\n","updatedBy":"patch"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT handoff = %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Create an in-progress task and an available planned task on Project A
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/proj-a/tasks", strings.NewReader(`{"title":"Active Shader Pass","status":"in_progress","priority":2}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST task 1 = %d: %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/proj-a/tasks", strings.NewReader(`{"title":"Next Asset Polish","status":"planned","priority":1}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST task 2 = %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Per-project pm-overview
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/proj-a/pm-overview", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET pm-overview = %d: %s", rec.Code, rec.Body.String())
	}
	var pm projectPMOverviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &pm); err != nil {
		t.Fatal(err)
	}
	if pm.DocsTotal != 1 || len(pm.PinnedDocs) != 1 || len(pm.InProgress) != 1 || len(pm.NextAvailable) != 1 {
		t.Fatalf("unexpected pm-overview: docs=%d pinned=%d inProg=%d next=%d", pm.DocsTotal, len(pm.PinnedDocs), len(pm.InProgress), len(pm.NextAvailable))
	}
	if !strings.Contains(pm.Handoff.Content, "Finish tavern lighting") {
		t.Fatalf("missing handoff content: %#v", pm.Handoff)
	}

	// 4. Hub-wide overview rollup
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/hub/overview", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET hub/overview = %d: %s", rec.Code, rec.Body.String())
	}
	var hub hubOverviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &hub); err != nil {
		t.Fatal(err)
	}
	if hub.Totals.Projects != 2 || hub.Totals.TasksEnabledProjects != 1 || hub.Totals.OpenTasks != 2 || len(hub.ActiveTasks) != 2 {
		t.Fatalf("unexpected hub overview totals=%#v activeTasks=%d", hub.Totals, len(hub.ActiveTasks))
	}
	// In-progress task should sort before planned available task
	if hub.ActiveTasks[0].Task.Title != "Active Shader Pass" {
		t.Fatalf("expected Active Shader Pass first, got %q", hub.ActiveTasks[0].Task.Title)
	}
	if !strings.Contains(hub.Projects[0].HandoffSnippet, "Finish tavern lighting") {
		t.Fatalf("expected handoff snippet on proj-a, got %q", hub.Projects[0].HandoffSnippet)
	}
}
