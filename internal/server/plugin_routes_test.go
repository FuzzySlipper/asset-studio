package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestPluginDiskUIModuleAndProjectReload(t *testing.T) {
	projDir := t.TempDir()
	hubDir := t.TempDir()

	// Start with an empty manifest (no plugins).
	initialManifest := `{"schema":"asset-studio/1","project":"demo-proj","title":"Demo"}`
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(initialManifest), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    projDir,
		HubStoreDir: hubDir,
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Update asset-studio.json on disk to add a plugin + write plugin/demo.mjs.
	if err := os.MkdirAll(filepath.Join(projDir, "plugin"), 0o755); err != nil {
		t.Fatal(err)
	}
	modBody := `export function mount(el, ctx) { el.textContent = ctx.route; }`
	if err := os.WriteFile(filepath.Join(projDir, "plugin", "demo.mjs"), []byte(modBody), 0o644); err != nil {
		t.Fatal(err)
	}
	updatedManifest := `{
		"schema": "asset-studio/1",
		"project": "demo-proj",
		"title": "Demo Reloaded",
		"plugins": [{
			"id": "demo",
			"label": "Demo Plugin",
			"uiModule": "plugin/demo.mjs",
			"slots": ["tab", "inspector"]
		}]
	}`
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(updatedManifest), 0o644); err != nil {
		t.Fatal(err)
	}

	// 2. POST /api/v1/p/demo-proj/reload swaps the project config without restarting the Hub.
	relResp, err := http.Post(ts.URL+"/api/v1/p/demo-proj/reload", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer relResp.Body.Close()
	if relResp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(relResp.Body)
		t.Fatalf("reload failed status=%d body=%s", relResp.StatusCode, string(raw))
	}

	// 3. GET /api/v1/p/demo-proj/plugins/status lists the newly loaded plugin.
	stResp, err := http.Get(ts.URL + "/api/v1/p/demo-proj/plugins/status")
	if err != nil {
		t.Fatal(err)
	}
	defer stResp.Body.Close()
	var stPayload struct {
		Plugins []struct {
			ID    string `json:"id"`
			State string `json:"state"`
		} `json:"plugins"`
	}
	if err := json.NewDecoder(stResp.Body).Decode(&stPayload); err != nil {
		t.Fatal(err)
	}
	if len(stPayload.Plugins) != 1 || stPayload.Plugins[0].ID != "demo" || stPayload.Plugins[0].State != "ui-only" {
		t.Fatalf("unexpected plugin status after reload: %+v", stPayload.Plugins)
	}

	// 4. GET /api/v1/p/demo-proj/ext/demo/plugin/demo.mjs serves directly from disk (no sidecar required).
	modResp, err := http.Get(ts.URL + "/api/v1/p/demo-proj/ext/demo/plugin/demo.mjs")
	if err != nil {
		t.Fatal(err)
	}
	defer modResp.Body.Close()
	rawMod, _ := io.ReadAll(modResp.Body)
	if modResp.StatusCode != http.StatusOK || !strings.Contains(string(rawMod), "export function mount") {
		t.Fatalf("disk uiModule serving failed: status=%d body=%q", modResp.StatusCode, string(rawMod))
	}
}
