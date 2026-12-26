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
	"github.com/FuzzySlipper/asset-studio/internal/playtest"
)

func TestPlaytestWebRoutesAndStatus(t *testing.T) {
	tmp := t.TempDir()
	projDir := filepath.Join(tmp, "demo-proj")
	webDir := filepath.Join(tmp, "web-preview")
	stageDir := filepath.Join(tmp, "stage")
	sessDir := filepath.Join(tmp, "sessions")
	persistDir := filepath.Join(tmp, "persist")
	for _, d := range []string{projDir, webDir, stageDir, sessDir, persistDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(`{"project":"demo","title":"Demo"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte(`<!doctype html><title>Tales</title>`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "files.sw.js"), []byte(`self.addEventListener('fetch', () => {});`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "game.wasm"), []byte{0x00, 0x61, 0x73, 0x6d}, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "product-bootstrap.json"), []byte(`{"liveDebug":true,"engine":{"pair":"0.1.0-dev.abc"},"product":{"id":"rusty-tales","title":"Rusty Tales","commit":"deadbeef1234"}}`), 0o644); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	ptMgr := playtest.NewManagerWithDirs(stageDir, sessDir, persistDir)
	ptMgr.SetWebDir(webDir)

	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		HubMode:     true,
		HubStoreDir: filepath.Join(tmp, "hub-reviews"),
		Playtest:    ptMgr,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	// 1. GET /api/v1/playtest/status reports ready web build
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/playtest/status?project=demo", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET playtest status: %d %s", rec.Code, rec.Body.String())
	}
	var st struct {
		Web playtest.WebBuildStatus `json:"web"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if !st.Web.Ready || !st.Web.LiveDebug || st.Web.BuiltCommit != "deadbeef1234" || st.Web.PageURL != "/playtest-web/" {
		t.Fatalf("unexpected web build status: %+v", st.Web)
	}

	// 2. /playtest-web redirects to /playtest-web/
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/playtest-web", nil))
	if rec.Code != http.StatusTemporaryRedirect || rec.Header().Get("Location") != "/playtest-web/" {
		t.Fatalf("expected 307 -> /playtest-web/, got %d Location=%q", rec.Code, rec.Header().Get("Location"))
	}

	// 3. /playtest-web/ serves index.html with no-cache
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/playtest-web/", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "<title>Tales</title>") {
		t.Fatalf("GET /playtest-web/ failed: %d %s", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("expected no-cache on index.html, got %q", cc)
	}

	// 4. /playtest-web/files.sw.js has Service-Worker-Allowed & JS MIME
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/playtest-web/files.sw.js", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Service-Worker-Allowed") != "/playtest-web/" {
		t.Fatalf("files.sw.js headers wrong: %d %v", rec.Code, rec.Header())
	}
	if !strings.Contains(rec.Header().Get("Content-Type"), "javascript") {
		t.Fatalf("expected javascript content-type, got %q", rec.Header().Get("Content-Type"))
	}

	// 5. /playtest-web/game.wasm has application/wasm, ETag, no-cache, and returns 304 on matching If-None-Match
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/playtest-web/game.wasm", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/wasm" {
		t.Fatalf("game.wasm wrong: %d ct=%q", rec.Code, rec.Header().Get("Content-Type"))
	}
	if rec.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("expected no-cache on wasm for immediate rebuild invalidation, got %q", rec.Header().Get("Cache-Control"))
	}
	etag := rec.Header().Get("ETag")
	if etag == "" {
		t.Fatalf("expected ETag header on wasm")
	}
	req304 := httptest.NewRequest(http.MethodGet, "/playtest-web/game.wasm", nil)
	req304.Header.Set("If-None-Match", etag)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req304)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified on matching ETag, got %d", rec.Code)
	}

	// 6. /playtest-web-ws/demo/workspace.json serves packed workspace files with no-store
	wsDir := ptMgr.WebWorkspaceDir("demo")
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "workspace.json"), []byte(`{"modules":["mod.rpak"]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/playtest-web-ws/demo/workspace.json", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" || !strings.Contains(rec.Body.String(), "mod.rpak") {
		t.Fatalf("workspace.json serve failed: %d cc=%q body=%s", rec.Code, rec.Header().Get("Cache-Control"), rec.Body.String())
	}

	// 7. Build without liveDebug is reported not ready
	if err := os.WriteFile(filepath.Join(webDir, "product-bootstrap.json"), []byte(`{"liveDebug":false,"product":{"id":"rusty-tales"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/playtest/status?project=demo", nil))
	var st2 struct {
		Web playtest.WebBuildStatus `json:"web"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &st2)
	if st2.Web.Ready || st2.Web.LiveDebug || !strings.Contains(st2.Web.Error, "--live-debug") {
		t.Fatalf("expected liveDebug error, got %+v", st2.Web)
	}

	// 8. POST /api/v1/playtest/web/rebuild?sync=1 runs configured rebuild command and restores ready status
	ptMgr.SetWebRebuildCommand([]string{
		"sh", "-c",
		`printf '{"liveDebug":true,"engine":{"pair":"0.1.0-dev.new"},"product":{"id":"rusty-tales","title":"Rusty Tales","commit":"cafebabe9999"}}' > "` + filepath.Join(webDir, "product-bootstrap.json") + `" && echo "rebuilt ok"`,
	})
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/playtest/web/rebuild?sync=1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST web/rebuild?sync=1 failed: %d %s", rec.Code, rec.Body.String())
	}
	var rebuildResp struct {
		OK     bool                    `json:"ok"`
		Output string                  `json:"output"`
		Web    playtest.WebBuildStatus `json:"web"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &rebuildResp); err != nil {
		t.Fatal(err)
	}
	if !rebuildResp.OK || !rebuildResp.Web.Ready || rebuildResp.Web.BuiltCommit != "cafebabe9999" || !strings.Contains(rebuildResp.Output, "rebuilt ok") {
		t.Fatalf("unexpected rebuild response: %+v", rebuildResp)
	}
}
