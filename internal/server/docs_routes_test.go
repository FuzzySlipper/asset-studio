package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/docs"
)

func TestDocsRoutesListGetPatchSaveCreateAndMedia(t *testing.T) {
	tmp := t.TempDir()
	docsDir := filepath.Join(tmp, "docs")
	if err := os.MkdirAll(docsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tmp, "README.md"), []byte("# Demo Project\n\nSee [Guide](docs/guide.md).\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(docsDir, "guide.md"), []byte("---\ntitle: Guide\ntype: spec\ntags: [core]\n---\n\n# Guide\n\n![img](./pic.png)\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(docsDir, "pic.png"), []byte("\x89PNG\r\n\x1a\n"), 0o644); err != nil {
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

	// 1. List docs
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/demo/docs", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET docs = %d: %s", rec.Code, rec.Body.String())
	}
	var listRes docs.ListResult
	if err := json.Unmarshal(rec.Body.Bytes(), &listRes); err != nil {
		t.Fatal(err)
	}
	if listRes.Total != 2 || !listRes.Writable {
		t.Fatalf("unexpected list result: total=%d writable=%v", listRes.Total, listRes.Writable)
	}

	// 2. Get doc with backlinks
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/demo/docs/get?path=docs/guide.md", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET doc = %d: %s", rec.Code, rec.Body.String())
	}
	var detail docs.DocDetail
	if err := json.Unmarshal(rec.Body.Bytes(), &detail); err != nil {
		t.Fatal(err)
	}
	if len(detail.Backlinks) != 1 || detail.Backlinks[0].Path != "README.md" {
		t.Fatalf("expected README backlink, got %#v", detail.Backlinks)
	}

	// 3. Patch frontmatter metadata
	patchPayload := `{"path":"docs/guide.md","expectedSha256":"` + detail.SHA256 + `","patch":{"pinned":true,"tags":["core","ui"]}}`
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPatch, "/api/v1/p/demo/docs/meta", strings.NewReader(patchPayload)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH meta = %d: %s", rec.Code, rec.Body.String())
	}
	var patched docs.DocDetail
	if err := json.Unmarshal(rec.Body.Bytes(), &patched); err != nil {
		t.Fatal(err)
	}
	if !patched.Pinned || len(patched.Tags) != 2 {
		t.Fatalf("unexpected patched meta: %#v", patched.DocSummary)
	}

	// 4. Conflict check on stale SHA
	staleSave := `{"path":"docs/guide.md","expectedSha256":"` + detail.SHA256 + `","raw":"# Stale"}`
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/v1/p/demo/docs/save", strings.NewReader(staleSave)))
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict on stale SHA, got %d: %s", rec.Code, rec.Body.String())
	}

	// 5. Create new doc
	createPayload := bytes.NewBufferString(`{"path":"docs/adr/001-choice","title":"ADR 001","template":"adr","tags":["arch"]}`)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/demo/docs/create", createPayload))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST create = %d: %s", rec.Code, rec.Body.String())
	}

	// 6. Serve relative doc media asset
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/demo/docs/asset?doc=docs/guide.md&ref=./pic.png", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET doc asset = %d: %s", rec.Code, rec.Body.String())
	}
}
