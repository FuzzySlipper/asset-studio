package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/store"
)

func TestPMRoutesOptOutAndLifecycle(t *testing.T) {
	tmp := t.TempDir()
	disabled := false
	cfgDisabled := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "den-managed",
		Title:   "Den Managed",
		RootDir: tmp,
		Stores: config.StoresConfig{
			SQLite:        filepath.Join(tmp, ".asset-studio", "den.sqlite3"),
			ConceptImages: filepath.Join(tmp, ".asset-studio", "concepts-den"),
		},
		ProjectManagement: &config.ProjectManagementConfig{
			Tasks: &config.TasksConfig{Enabled: &disabled},
		},
	}
	// Default zero-config project: tasks are enabled by default (opt-out).
	cfgEnabled := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "studio-solo",
		Title:   "Studio Solo",
		RootDir: tmp,
		Stores: config.StoresConfig{
			SQLite:        filepath.Join(tmp, ".asset-studio", "solo.sqlite3"),
			ConceptImages: filepath.Join(tmp, ".asset-studio", "concepts-solo"),
		},
	}

	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfgDisabled, cfgEnabled},
		HubStoreDir: filepath.Join(tmp, ".hub-reviews"),
	})
	if err != nil {
		t.Fatalf("New server: %v", err)
	}
	defer srv.Close()

	// 1. Disabled project returns enabled=false on GET and 403 on POST
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/den-managed/tasks", nil))
	var disabledResp struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &disabledResp); err != nil {
		t.Fatalf("decode disabled response: %v", err)
	}
	if rec.Code != http.StatusOK || disabledResp.Enabled {
		t.Fatalf("expected enabled=false on disabled project, got %d: %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/den-managed/tasks", strings.NewReader(`{"title":"Nope"}`)))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on disabled project POST, got %d", rec.Code)
	}

	// 2. Enabled project: create milestone, task, link, request review, submit review
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/studio-solo/milestones", strings.NewReader(`{"title":"Demo Build"}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST milestone = %d: %s", rec.Code, rec.Body.String())
	}
	var ms store.Milestone
	_ = json.Unmarshal(rec.Body.Bytes(), &ms)

	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/studio-solo/tasks", strings.NewReader(`{"title":"Rig Innkeeper","priority":2,"milestoneId":1,"assignee":"solo.rigger","tags":["rigging"]}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST task = %d: %s", rec.Code, rec.Body.String())
	}
	var task store.TaskDetail
	_ = json.Unmarshal(rec.Body.Bytes(), &task)
	if task.ID != 1 || task.AssigneeKind != "seat" {
		t.Fatalf("unexpected task: %#v", task.TaskSummary)
	}

	// Link asset
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/studio-solo/tasks/1/links", strings.NewReader(`{"targetKind":"asset","targetRef":"puppets/innkeeper"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST link = %d: %s", rec.Code, rec.Body.String())
	}

	// Request + submit review
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/studio-solo/tasks/1/review/request", strings.NewReader(`{"reviewer":"solo.critic","summary":"Check shoulder weights"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST review/request = %d: %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/studio-solo/tasks/1/review/submit", strings.NewReader(`{"reviewer":"solo.critic","verdict":"approved","summary":"Clean!","complete":true}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST review/submit = %d: %s", rec.Code, rec.Body.String())
	}
	var done store.TaskDetail
	_ = json.Unmarshal(rec.Body.Bytes(), &done)
	if done.Status != store.TaskStatusDone {
		t.Fatalf("expected status done, got %q", done.Status)
	}

	// Crew status reports enabled=false when crew is not opted in, and manual nudge returns 403
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/studio-solo/crew/status", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"enabled": false`) {
		t.Fatalf("expected crew disabled status, got %d: %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/studio-solo/tasks/1/nudge", strings.NewReader(`{"to":"solo.artist"}`)))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on disabled crew nudge, got %d", rec.Code)
	}
}
