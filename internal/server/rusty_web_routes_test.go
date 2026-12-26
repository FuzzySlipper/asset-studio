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

func TestRustyWebPresetRoutesAndRebuild(t *testing.T) {
	tmp := t.TempDir()
	projDir := filepath.Join(tmp, "my-game")
	workDir := filepath.Join(projDir, "game-sub")
	webDir := filepath.Join(workDir, ".runtime", "web-preview")
	for _, d := range []string{projDir, workDir, webDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	manifest := `{
		"schema": "asset-studio/1",
		"project": "my-game",
		"title": "My Rusty Game",
		"plugins": [
			{
				"id": "web-play",
				"label": "Play in Browser",
				"preset": "rusty-web",
				"slots": ["tab"],
				"config": {
					"workDir": "game-sub",
					"webDir": ".runtime/web-preview",
					"liveDebug": true
				}
			},
			{
				"id": "escaped",
				"label": "Bad Escape",
				"preset": "rusty-web",
				"slots": ["tab"],
				"config": {
					"webDir": "../../outside"
				}
			},
			{
				"id": "other",
				"label": "Other Plugin",
				"preset": "voxel-kit",
				"slots": ["tab"]
			}
		]
	}`
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "index.html"), []byte(`<!doctype html><title>My Game</title>`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "files.sw.js"), []byte(`self.addEventListener('fetch', () => {});`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "game.wasm"), []byte{0x00, 0x61, 0x73, 0x6d}, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDir, "product-bootstrap.json"), []byte(`{"liveDebug":true,"engine":{"pair":"0.1.0-dev.abc"},"product":{"id":"my-game","title":"My Rusty Game","commit":"112233445566"}}`), 0o644); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	rwMgr := playtest.NewRustyWebManager()

	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		HubMode:     true,
		HubStoreDir: filepath.Join(tmp, "hub-reviews"),
		RustyWeb:    rwMgr,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	// 1. GET status reports ready generic Rusty Engine build with isolated pageUrl
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/my-game/rusty-web/web-play/status", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET rusty-web status: %d %s", rec.Code, rec.Body.String())
	}
	var st playtest.RustyWebStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if !st.Ready || !st.LiveDebug || st.BuiltCommit != "112233445566" || st.PageURL != "/rusty-web/my-game/web-play/" {
		t.Fatalf("unexpected rusty-web status: %+v", st)
	}

	// 2. Non-rusty-web plugin returns 404
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/my-game/rusty-web/other/status", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for non-rusty-web plugin, got %d", rec.Code)
	}

	// 3. Path escape in config.webDir is rejected
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/my-game/rusty-web/escaped/status", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for escaped webDir, got %d %s", rec.Code, rec.Body.String())
	}

	// 4. /rusty-web/my-game/web-play redirects to trailing slash
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/rusty-web/my-game/web-play", nil))
	if rec.Code != http.StatusTemporaryRedirect || rec.Header().Get("Location") != "/rusty-web/my-game/web-play/" {
		t.Fatalf("expected 307 -> /rusty-web/my-game/web-play/, got %d Location=%q", rec.Code, rec.Header().Get("Location"))
	}

	// 5. /rusty-web/my-game/web-play/ serves index.html with no-cache
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/rusty-web/my-game/web-play/", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "<title>My Game</title>") {
		t.Fatalf("GET index.html failed: %d %s", rec.Code, rec.Body.String())
	}

	// 6. files.sw.js has isolated Service-Worker-Allowed scope for this project/plugin
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/rusty-web/my-game/web-play/files.sw.js", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Service-Worker-Allowed") != "/rusty-web/my-game/web-play/" {
		t.Fatalf("files.sw.js headers wrong: %d %v", rec.Code, rec.Header())
	}

	// 7. game.wasm has application/wasm, no-cache, ETag, and 304 Not Modified on matching If-None-Match
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/rusty-web/my-game/web-play/game.wasm", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "application/wasm" || rec.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("game.wasm wrong: %d ct=%q cc=%q", rec.Code, rec.Header().Get("Content-Type"), rec.Header().Get("Cache-Control"))
	}
	etag := rec.Header().Get("ETag")
	if etag == "" {
		t.Fatalf("expected ETag header")
	}
	req304 := httptest.NewRequest(http.MethodGet, "/rusty-web/my-game/web-play/game.wasm", nil)
	req304.Header.Set("If-None-Match", etag)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req304)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified on matching ETag, got %d", rec.Code)
	}

	// 8. POST rebuild?sync=1 runs rebuild command and updates product-bootstrap.json status
	rwMgr.SetRebuildCommandOverride("my-game/web-play", []string{
		"sh", "-c",
		`printf '{"liveDebug":false,"engine":{"pair":"0.1.0-dev.new"},"product":{"id":"my-game","title":"My Rusty Game","commit":"abcdef987654"}}' > "` + filepath.Join(webDir, "product-bootstrap.json") + `" && echo "game web built"`,
	})
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/my-game/rusty-web/web-play/rebuild?sync=1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST rebuild?sync=1 failed: %d %s", rec.Code, rec.Body.String())
	}
	var rb struct {
		OK     bool                    `json:"ok"`
		Output string                  `json:"output"`
		Status playtest.RustyWebStatus `json:"status"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &rb); err != nil {
		t.Fatal(err)
	}
	// Note: generic rusty-web builds are still Ready even when liveDebug is false.
	if !rb.OK || !rb.Status.Ready || rb.Status.LiveDebug || rb.Status.BuiltCommit != "abcdef987654" || !strings.Contains(rb.Output, "game web built") {
		t.Fatalf("unexpected rebuild response: %+v", rb)
	}
}
