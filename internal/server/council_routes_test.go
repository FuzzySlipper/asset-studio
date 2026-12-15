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
	"github.com/FuzzySlipper/asset-studio/internal/novelist"
)

func TestCouncilRoutesLocalListDetailAndPromoteTask(t *testing.T) {
	tmp := t.TempDir()
	cDir := filepath.Join(tmp, ".asset-studio", "councils-store", "councils", "20261215-demo")
	if err := os.MkdirAll(cDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cDir, "meta.yml"), []byte(`id: 20261215-demo
created: 2026-12-15T06:00:00Z
topic: Character silhouette critique
rounds: 2
files:
  - wiki/characters/smoke-ranger.md
`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cDir, "brief.md"), []byte("# Brief\nCritique the Smoke Ranger silhouette."), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cDir, "transcript.md"), []byte(`# Council

## Shepherd Decision

1. **Increase cloak shoulder volume**: Improves readability at isometric zoom.
2. **Darken boot leather**: Separates legs from ground fog.
`), 0o644); err != nil {
		t.Fatal(err)
	}

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "demo",
		Title:   "Demo",
		RootDir: tmp,
		Stores: config.StoresConfig{
			SQLite:        filepath.Join(tmp, ".asset-studio", "studio.sqlite3"),
			ConceptImages: filepath.Join(tmp, ".asset-studio", "concepts"),
		},
	}

	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		HubStoreDir: filepath.Join(tmp, ".hub-reviews"),
	})
	if err != nil {
		t.Fatalf("New server: %v", err)
	}
	defer srv.Close()

	// 1. List councils
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/demo/councils", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET councils = %d: %s", rec.Code, rec.Body.String())
	}
	var listResp struct {
		Councils []novelist.CouncilSummary `json:"councils"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil {
		t.Fatal(err)
	}
	if len(listResp.Councils) != 1 || listResp.Councils[0].ID != "20261215-demo" {
		t.Fatalf("unexpected councils list: %#v", listResp.Councils)
	}

	// 2. Get council detail with extracted Shepherd action items
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/demo/councils/20261215-demo", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET council detail = %d: %s", rec.Code, rec.Body.String())
	}
	var detail novelist.CouncilDetail
	if err := json.Unmarshal(rec.Body.Bytes(), &detail); err != nil {
		t.Fatal(err)
	}
	if len(detail.ActionItems) != 2 || detail.ActionItems[0].Title != "Increase cloak shoulder volume" {
		t.Fatalf("unexpected action items: %#v", detail.ActionItems)
	}

	// 3. Promote Shepherd action item into a Studio PM task
	promotePayload := `{"title":"Increase cloak shoulder volume","description":"Improves readability at isometric zoom.","files":["wiki/characters/smoke-ranger.md"]}`
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/demo/councils/20261215-demo/promote-task", strings.NewReader(promotePayload)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST promote-task = %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"Increase cloak shoulder volume"`) || !strings.Contains(rec.Body.String(), `"wiki/characters/smoke-ranger.md"`) {
		t.Fatalf("unexpected promote-task response: %s", rec.Body.String())
	}
}
