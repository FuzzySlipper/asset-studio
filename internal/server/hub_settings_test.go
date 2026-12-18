package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestHubSettingsAndThemeConfig(t *testing.T) {
	tmp := t.TempDir()
	projDir := filepath.Join(tmp, "demo-proj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(`{"project":"demo","title":"Demo Project"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	hubPath := filepath.Join(tmp, "hub.json")
	hubRaw := `{
		"schema": "asset-studio-hub/1",
		"theme": "forest-moss",
		"themeOverrides": { "--gold": "#8be9a8" },
		"projects": [{ "id": "demo", "path": "./demo-proj" }]
	}`
	if err := os.WriteFile(hubPath, []byte(hubRaw), 0o644); err != nil {
		t.Fatal(err)
	}

	hubCfg, projects, err := config.LoadHubWithConfig(hubPath)
	if err != nil {
		t.Fatalf("LoadHubWithConfig: %v", err)
	}
	if hubCfg.Theme != "forest-moss" || hubCfg.ThemeOverrides["--gold"] != "#8be9a8" {
		t.Fatalf("unexpected hubCfg theme: %+v", hubCfg)
	}

	srv, err := New(Options{
		Projects:    projects,
		RepoRoot:    tmp,
		HubStoreDir: filepath.Join(tmp, "hub-store"),
		PublicURL:   "https://asset-studio.example.test",
		LocalAPIURL: "http://127.0.0.1:7860",
		HubMode:     true,
		HubFile:     hubPath,
		HubConfig:   hubCfg,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Verify /api/v1/projects carries hubTheme
	pResp, err := http.Get(ts.URL + "/api/v1/projects")
	if err != nil {
		t.Fatal(err)
	}
	defer pResp.Body.Close()
	var projPayload struct {
		HubTheme struct {
			Theme     string            `json:"theme"`
			Overrides map[string]string `json:"overrides"`
		} `json:"hubTheme"`
	}
	if err := json.NewDecoder(pResp.Body).Decode(&projPayload); err != nil {
		t.Fatal(err)
	}
	if projPayload.HubTheme.Theme != "forest-moss" || projPayload.HubTheme.Overrides["--gold"] != "#8be9a8" {
		t.Fatalf("unexpected /api/v1/projects hubTheme: %+v", projPayload.HubTheme)
	}

	// Verify /api/v1/hub/settings returns full observability + theme
	sResp, err := http.Get(ts.URL + "/api/v1/hub/settings")
	if err != nil {
		t.Fatal(err)
	}
	defer sResp.Body.Close()
	if sResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/hub/settings status=%d", sResp.StatusCode)
	}
	var settings struct {
		HubMode     bool   `json:"hubMode"`
		PublicURL   string `json:"publicUrl"`
		HubFile     string `json:"hubFile"`
		HubStoreDir string `json:"hubStoreDir"`
		Theme       struct {
			DefaultTheme string            `json:"defaultTheme"`
			Overrides    map[string]string `json:"overrides"`
		} `json:"theme"`
		Projects []struct {
			ID    string `json:"id"`
			Title string `json:"title"`
		} `json:"projects"`
	}
	if err := json.NewDecoder(sResp.Body).Decode(&settings); err != nil {
		t.Fatal(err)
	}
	if !settings.HubMode || settings.PublicURL != "https://asset-studio.example.test" || settings.HubFile != hubPath {
		t.Fatalf("unexpected settings metadata: %+v", settings)
	}
	if settings.Theme.DefaultTheme != "forest-moss" || settings.Theme.Overrides["--gold"] != "#8be9a8" {
		t.Fatalf("unexpected settings theme: %+v", settings.Theme)
	}
	if len(settings.Projects) != 1 || settings.Projects[0].ID != "demo" {
		t.Fatalf("unexpected projects: %+v", settings.Projects)
	}
}

func TestHubRestartEndpoint(t *testing.T) {
	tmp := t.TempDir()
	projDir := filepath.Join(tmp, "demo-proj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(`{"project":"demo","title":"Demo"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}

	restarted := make(chan struct{}, 1)
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		HubMode:     true,
		HubStoreDir: filepath.Join(tmp, "hub-reviews"),
		OnRestart: func() {
			restarted <- struct{}{}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	// GET /api/v1/hub/settings advertises canRestart: true
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/hub/settings", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/hub/settings status=%d", rec.Code)
	}
	var meta struct {
		CanRestart bool `json:"canRestart"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &meta); err != nil || !meta.CanRestart {
		t.Fatalf("expected canRestart=true, got %+v err=%v", meta, err)
	}

	// GET /api/v1/hub/restart is rejected (405)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/hub/restart", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for GET restart, got %d", rec.Code)
	}

	// POST /api/v1/hub/restart returns 202 Accepted and invokes OnRestart
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/hub/restart", nil))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted for POST restart, got %d: %s", rec.Code, rec.Body.String())
	}
	select {
	case <-restarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnRestart callback")
	}
}
