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

func TestPipelineInitCharacterSprite(t *testing.T) {
	dir := t.TempDir()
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

	payload := `{"dir":"sprites/watchman","kind":"character-sprite","name":"Watchman","height_m":1.78,"poses":"stand_ready:2x2,walk:4x4","prompt":"amiga watchman"}`
	resp, err := http.Post(ts.URL+"/api/v1/pipeline/init", "application/json", bytes.NewBufferString(payload))
	if err != nil || resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /pipeline/init failed: err=%v status=%v", err, resp)
	}
	var initRes struct {
		OK       bool   `json:"ok"`
		Dir      string `json:"dir"`
		Manifest struct {
			Kind   string   `json:"kind"`
			Tracks []string `json:"tracks"`
		} `json:"manifest"`
		Sprite struct {
			WorldHeightM float64 `json:"world_height_m"`
			Poses        []any   `json:"poses"`
		} `json:"sprite"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&initRes); err != nil {
		t.Fatalf("decode init response: %v", err)
	}
	_ = resp.Body.Close()
	if !initRes.OK || initRes.Dir != "sprites/watchman" || initRes.Manifest.Kind != "character-sprite" || len(initRes.Sprite.Poses) != 2 {
		t.Fatalf("unexpected init response: %+v", initRes)
	}

	mResp, err := http.Get(ts.URL + "/api/v1/pipeline/manifest?dir=sprites/watchman")
	if err != nil || mResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /pipeline/manifest failed: err=%v status=%v", err, mResp)
	}
	var manRes struct {
		Stages []struct {
			ID string `json:"id"`
		} `json:"stages"`
		Sprite map[string]any `json:"sprite"`
	}
	if err := json.NewDecoder(mResp.Body).Decode(&manRes); err != nil {
		t.Fatalf("decode manifest response: %v", err)
	}
	_ = mResp.Body.Close()
	if len(manRes.Stages) != 5 || manRes.Sprite == nil {
		t.Fatalf("expected 5 sprite stages and sprite spec in manifest response, got stages=%d sprite=%v", len(manRes.Stages), manRes.Sprite != nil)
	}
}
