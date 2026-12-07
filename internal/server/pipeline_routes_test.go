package server

import (
	"bytes"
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

func TestPipelineStagesSplatCatalogAndJobSSE(t *testing.T) {
	dir := t.TempDir()
	assetDir := filepath.Join(dir, "hero_01")
	_ = os.MkdirAll(assetDir, 0o755)
	_ = os.WriteFile(filepath.Join(assetDir, "generation.json"), []byte(`{"prompt":"knight","seed":7}`), 0o644)

	cfg, err := config.LoadProject(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}, RepoRoot: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Canonical stages
	resp, err := http.Get(ts.URL + "/api/v1/pipeline/stages")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET /pipeline/stages: err=%v status=%v", err, resp)
	}
	_ = resp.Body.Close()

	// 2. Splat catalog
	resp, err = http.Get(ts.URL + "/api/v1/splat/catalog?kind=fix")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET /splat/catalog: err=%v", err)
	}
	var cat struct {
		Tools []any `json:"tools"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&cat)
	_ = resp.Body.Close()
	if len(cat.Tools) != 15 {
		t.Fatalf("expected 15 splat fix tools, got %d", len(cat.Tools))
	}

	// 3. Submit a refresh stage job and consume its SSE stream until completion
	body := bytes.NewBufferString(`{"dir":"hero_01","stageId":"concept"}`)
	resp, err = http.Post(ts.URL+"/api/v1/pipeline/run", "application/json", body)
	if err != nil || resp.StatusCode != http.StatusAccepted {
		t.Fatalf("POST /pipeline/run failed: err=%v status=%d", err, resp.StatusCode)
	}
	var job struct {
		ID string `json:"id"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&job)
	_ = resp.Body.Close()

	sseResp, err := http.Get(ts.URL + "/api/v1/jobs/" + job.ID + "/events")
	if err != nil || sseResp.StatusCode != 200 {
		t.Fatalf("GET /jobs/%s/events failed: err=%v", job.ID, err)
	}
	rawSSE, _ := io.ReadAll(sseResp.Body)
	_ = sseResp.Body.Close()
	if !strings.Contains(string(rawSSE), "event: done") {
		t.Fatalf("expected 'event: done' in SSE stream, got:\n%s", string(rawSSE))
	}
}
