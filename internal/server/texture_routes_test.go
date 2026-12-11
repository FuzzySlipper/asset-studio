package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestTextureReviewGetQuietForRuntimeOnlyMesh(t *testing.T) {
	root := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root, "characters/hero/orbit/vdtm"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "characters/hero/orbit/vdtm/texture_edits.json"), []byte(`{"ops":[{"id":"op-1","type":"smooth"}]}`), 0o644)

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "demo",
		Title:   "Demo",
		RootDir: root,
		Stores: config.StoresConfig{
			SQLite: ".asset-studio/studio.sqlite3",
		},
	}
	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}, RepoRoot: root})
	if err != nil {
		t.Fatalf("New server: %v", err)
	}
	defer srv.Close()

	// Missing asset query param -> 400
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/demo/texture/review", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty asset, got %d: %s", rec.Code, rec.Body.String())
	}

	// Runtime-only mesh without matching asset directory -> 200 with supported=false (no noisy 404)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/demo/texture/review?asset=creatures/bear", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for runtime-only mesh, got %d: %s", rec.Code, rec.Body.String())
	}
	var unsupported struct {
		OK        bool  `json:"ok"`
		Supported bool  `json:"supported"`
		HasMask   bool  `json:"hasMask"`
		Ops       []any `json:"ops"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &unsupported); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !unsupported.OK || unsupported.Supported || unsupported.HasMask || len(unsupported.Ops) != 0 {
		t.Fatalf("unexpected unsupported payload: %+v", unsupported)
	}

	// Existing pipeline asset directory -> 200 with supported=true and ops populated
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/demo/texture/review?asset=characters/hero", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for pipeline asset, got %d: %s", rec.Code, rec.Body.String())
	}
	var supported struct {
		OK        bool  `json:"ok"`
		Supported bool  `json:"supported"`
		Ops       []any `json:"ops"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &supported); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !supported.OK || !supported.Supported || len(supported.Ops) != 1 {
		t.Fatalf("unexpected supported payload: %+v", supported)
	}

	// POST to non-existent asset dir still returns 404
	rec = httptest.NewRecorder()
	body := bytes.NewBufferString(`{"asset":"creatures/bear","maskDataUrl":"data:image/png;base64,AA=="}`)
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/demo/texture/review", body))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for POST to missing asset dir, got %d: %s", rec.Code, rec.Body.String())
	}
}
