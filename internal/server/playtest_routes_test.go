package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/playtest"
)

func TestPlaytestStreamProxy_RewritesEngineJSAndRoutesRuntime(t *testing.T) {
	// Mock a rusty-product-host HTTP server.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(`<!doctype html><script type="module" src="./main.js"></script>`))
		case "/engine/product-browser-host.js":
			if gotOrigin := r.Header.Get("Origin"); gotOrigin != "" && gotOrigin != "http://"+r.Host {
				http.Error(w, `{"code":"PRODUCT_HOST_ORIGIN"}`, http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			_, _ = w.Write([]byte(`var s = "/__rusty/product/runtime/frames", l = '/__rusty/product/runtime/audio';`))
		case "/__rusty/product/runtime/debug/catalog":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"commands":[{"name":"tales.start"}]}`))
		case "/__rusty/product/runtime/debug/execute":
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"echo":` + strconv.Quote(strings.TrimSpace(string(body))) + `}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	u, err := url.Parse(upstream.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, _ := strconv.Atoi(u.Port())

	tmp := t.TempDir()
	projDir := filepath.Join(tmp, "tales-demo")
	campDir := filepath.Join(projDir, "modules", "demo-camp")
	if err := os.MkdirAll(campDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "tales.json"), []byte(`{"modules":["modules/demo-camp"]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(campDir, "module.json"), []byte(`{"id":"demo-camp","name":"Demo Campaign","kind":"campaign"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	sessDir := filepath.Join(tmp, "sessions")
	if err := os.MkdirAll(sessDir, 0o755); err != nil {
		t.Fatal(err)
	}
	recJSON, _ := json.Marshal(playtest.StagedSessionRecord{
		Id:       "staged-hub-playtest",
		Instance: "hub-playtest",
		Label:    "Tales Demo",
		Pid:      os.Getpid(),
		Port:     port,
		Url:      upstream.URL,
	})
	if err := os.WriteFile(filepath.Join(sessDir, "hub-playtest.json"), recJSON, 0o644); err != nil {
		t.Fatal(err)
	}

	ptMgr := playtest.NewManagerWithDirs(filepath.Join(tmp, "stage"), sessDir, filepath.Join(tmp, "persist"))
	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "tales-demo",
		Title:   "Tales Demo",
		RootDir: projDir,
		Stores: config.StoresConfig{
			SQLite:        filepath.Join(tmp, "demo.sqlite3"),
			ConceptImages: filepath.Join(tmp, "concepts"),
		},
	}

	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		HubStoreDir: filepath.Join(tmp, "hub"),
		Playtest:    ptMgr,
	})
	if err != nil {
		t.Fatalf("New server failed: %v", err)
	}
	defer srv.Close()

	// 1. /api/v1/projects auto-enables Playtest for Tales projects.
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/projects", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/projects returned %d", rec.Code)
	}
	var projectsResp struct {
		Projects []struct {
			ID                      string `json:"id"`
			PlaytestEnabled         bool   `json:"playtestEnabled"`
			PlaytestDefaultCampaign string `json:"playtestDefaultCampaign"`
		} `json:"projects"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &projectsResp); err != nil {
		t.Fatal(err)
	}
	if len(projectsResp.Projects) != 1 || !projectsResp.Projects[0].PlaytestEnabled || projectsResp.Projects[0].PlaytestDefaultCampaign != "demo-camp" {
		t.Fatalf("expected playtest auto-enabled with demo-camp, got %+v", projectsResp.Projects)
	}

	// 2. /playtest-stream/hub-playtest redirects to trailing slash.
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/playtest-stream/hub-playtest", nil))
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/playtest-stream/hub-playtest/" {
		t.Fatalf("expected 302 to /playtest-stream/hub-playtest/, got %d %q", rec.Code, rec.Header().Get("Location"))
	}

	// 3. /playtest-stream/hub-playtest/engine/product-browser-host.js rewrites /__rusty/product/runtime paths
	// and rewrites Origin to upstream loopback so PRODUCT_HOST_ORIGIN passes.
	jsReq := httptest.NewRequest(http.MethodGet, "/playtest-stream/hub-playtest/engine/product-browser-host.js", nil)
	jsReq.Header.Set("Origin", "https://asset-studio.dragonden.stream")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, jsReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET engine JS returned %d: %s", rec.Code, rec.Body.String())
	}
	jsBody := rec.Body.String()
	if !strings.Contains(jsBody, `"/playtest-stream/hub-playtest/__rusty/product/runtime/frames"`) ||
		!strings.Contains(jsBody, `'/playtest-stream/hub-playtest/__rusty/product/runtime/audio'`) {
		t.Fatalf("expected rewritten runtime paths in JS, got: %s", jsBody)
	}

	// 4. Proxied /playtest-stream/hub-playtest/__rusty/product/runtime/debug/catalog reaches upstream.
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/playtest-stream/hub-playtest/__rusty/product/runtime/debug/catalog", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "tales.start") {
		t.Fatalf("expected catalog response, got %d %s", rec.Code, rec.Body.String())
	}

	// 5. Root /__rusty/ fallback routes by Referer cleanly.
	req := httptest.NewRequest(http.MethodGet, "/__rusty/product/runtime/debug/catalog", nil)
	req.Header.Set("Referer", "https://asset-studio.dragonden.stream/playtest-stream/hub-playtest/")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "tales.start") {
		t.Fatalf("expected root fallback catalog response, got %d %s", rec.Code, rec.Body.String())
	}

	// 6. /api/v1/playtest/cmd executes live-debug command.
	cmdReq := httptest.NewRequest(http.MethodPost, "/api/v1/playtest/cmd", strings.NewReader(`{"instance":"hub-playtest","command":"tales.state"}`))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, cmdReq)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"echo": "tales.state"`) {
		t.Fatalf("expected cmd echo, got %d %s", rec.Code, rec.Body.String())
	}
}
