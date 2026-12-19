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

func TestCrewBoardProxyAndProjectMetadata(t *testing.T) {
	// Mock upstream crew-board web server with frame-ancestors 'none' and root-relative links.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/b/demo-board":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'")
			w.Header().Set("X-Frame-Options", "DENY")
			_, _ = w.Write([]byte(`<!doctype html><link rel="stylesheet" href="/static/style.css"><a href="/t/den-01TEST">Thread</a><form action="/go"></form><script src="/static/app.js"></script>`))
		case "/redirect":
			w.Header().Set("Location", "/b/demo-board")
			w.WriteHeader(http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	tmp := t.TempDir()
	projDir := filepath.Join(tmp, "demo-proj")
	if err := os.MkdirAll(projDir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := `{
		"project": "demo",
		"title": "Demo Project",
		"projectManagement": {
			"crew": {
				"enabled": true,
				"scope": "demo",
				"board": "demo-board",
				"thread": "den-01TEST",
				"feedbackThread": "den-01FEEDBACK"
			}
		}
	}`
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}

	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		HubMode:     true,
		HubStoreDir: filepath.Join(tmp, "hub-reviews"),
		HubConfig: &config.HubConfig{
			CrewBoardURL:       upstream.URL,
			CrewBoardPublicURL: "https://board.example.test",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	// 1. /api/v1/projects includes crewBoard links
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/projects", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/projects status=%d", rec.Code)
	}
	var projResp struct {
		Projects []struct {
			ID        string             `json:"id"`
			CrewBoard *crewBoardLinkInfo `json:"crewBoard"`
		} `json:"projects"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &projResp); err != nil {
		t.Fatal(err)
	}
	if len(projResp.Projects) != 1 || projResp.Projects[0].CrewBoard == nil {
		t.Fatalf("expected crewBoard metadata, got %+v", projResp.Projects)
	}
	cb := projResp.Projects[0].CrewBoard
	if cb.Board != "demo-board" || cb.Thread != "den-01TEST" || cb.FeedbackThread != "den-01FEEDBACK" {
		t.Fatalf("unexpected crewBoard fields: %+v", cb)
	}
	if cb.BoardEmbedPath != "/crew-board/b/demo-board" || cb.ThreadEmbedPath != "/crew-board/t/den-01TEST" || cb.FeedbackEmbedPath != "/crew-board/t/den-01FEEDBACK" {
		t.Fatalf("unexpected embed paths: %+v", cb)
	}
	if cb.ExternalURL != "https://board.example.test/b/demo-board" {
		t.Fatalf("unexpected externalUrl: %s", cb.ExternalURL)
	}

	// 2. /crew-board/b/demo-board rewrites CSP, removes X-Frame-Options, and prefixes HTML links
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/crew-board/b/demo-board", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /crew-board/b/demo-board status=%d body=%s", rec.Code, rec.Body.String())
	}
	if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "frame-ancestors 'self'") || strings.Contains(csp, "frame-ancestors 'none'") {
		t.Fatalf("unexpected CSP header: %q", csp)
	}
	if xfo := rec.Header().Get("X-Frame-Options"); xfo != "" {
		t.Fatalf("expected X-Frame-Options removed, got %q", xfo)
	}
	body := rec.Body.String()
	for _, want := range []string{`href="/crew-board/static/style.css"`, `href="/crew-board/t/den-01TEST"`, `action="/crew-board/go"`, `src="/crew-board/static/app.js"`} {
		if !strings.Contains(body, want) {
			t.Errorf("expected rewritten HTML to contain %q, got %s", want, body)
		}
	}

	// 3. 3xx Location header is rewritten to stay inside /crew-board/
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/crew-board/redirect", nil))
	if rec.Code != http.StatusFound || rec.Header().Get("Location") != "/crew-board/b/demo-board" {
		t.Fatalf("expected 302 -> /crew-board/b/demo-board, got %d Location=%q", rec.Code, rec.Header().Get("Location"))
	}
}
