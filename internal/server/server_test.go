package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestDualModeServerCatalogReviewsConceptsAndMedia(t *testing.T) {
	p1Dir := t.TempDir()
	p2Dir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(p1Dir, "models"), 0o755)
	_ = os.WriteFile(filepath.Join(p1Dir, "models", "sword.glb"), []byte("glTF-data"), 0o644)
	_ = os.WriteFile(filepath.Join(p2Dir, "hero.png"), []byte("png-data"), 0o644)

	cfg1, err := config.LoadProject(p1Dir)
	if err != nil {
		t.Fatal(err)
	}
	cfg1.Project = "alpha"
	cfg2, err := config.LoadProject(p2Dir)
	if err != nil {
		t.Fatal(err)
	}
	cfg2.Project = "beta"

	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg1, cfg2}, HubMode: true})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Hub projects list
	resp, err := http.Get(ts.URL + "/api/v1/projects")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET /api/v1/projects failed: status=%v err=%v", resp.StatusCode, err)
	}
	var projList struct {
		HubMode  bool `json:"hubMode"`
		Projects []struct {
			ID string `json:"id"`
		} `json:"projects"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&projList)
	_ = resp.Body.Close()
	if !projList.HubMode || len(projList.Projects) != 2 {
		t.Fatalf("unexpected projects response: %+v", projList)
	}

	// 2. Project-scoped catalog
	resp, err = http.Get(ts.URL + "/api/v1/p/alpha/catalog")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET catalog failed: %v", err)
	}
	var catResp struct {
		Catalog struct {
			Records []struct {
				ID          string `json:"id"`
				ContentHash string `json:"contentHash"`
			} `json:"records"`
		} `json:"catalog"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&catResp)
	_ = resp.Body.Close()
	if len(catResp.Catalog.Records) != 1 {
		t.Fatalf("expected 1 record in alpha, got %+v", catResp.Catalog.Records)
	}
	rec := catResp.Catalog.Records[0]

	// 3. Upsert review + optimistic conflict check
	revBody, _ := json.Marshal(map[string]any{
		"scope":       "meshes",
		"assetId":     rec.ID,
		"status":      "approved",
		"rating":      "good",
		"marked":      true,
		"note":        "clean topology",
		"contentHash": rec.ContentHash,
	})
	resp, err = http.Post(ts.URL+"/api/v1/p/alpha/reviews", "application/json", bytes.NewReader(revBody))
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("POST review failed: status=%d err=%v", resp.StatusCode, err)
	}
	_ = resp.Body.Close()

	// 4. Immutable concept submission + approval
	cBody, _ := json.Marshal(map[string]any{
		"subject":     "paladin",
		"batch":       "b1",
		"name":        "front_01",
		"ext":         ".png",
		"imageBase64": base64.StdEncoding.EncodeToString([]byte("fake-png")),
		"details":     map[string]any{"prompt": "paladin front view", "seed": "777"},
	})
	resp, err = http.Post(ts.URL+"/api/v1/p/alpha/concepts", "application/json", bytes.NewReader(cBody))
	if err != nil || resp.StatusCode != 201 {
		t.Fatalf("POST concept failed: status=%d err=%v", resp.StatusCode, err)
	}
	_ = resp.Body.Close()

	// 5. Path-confined media serving + traversal rejection
	resp, err = http.Get(ts.URL + "/api/v1/p/alpha/media/workspace/models/sword.glb")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET media failed: status=%d err=%v", resp.StatusCode, err)
	}
	_ = resp.Body.Close()

	resp, err = http.Get(ts.URL + "/api/v1/p/alpha/media/workspace/../../etc/passwd")
	if err != nil || resp.StatusCode == 200 {
		t.Fatalf("expected traversal rejection, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()
}

func TestParacritterPacksServingAndConfinement(t *testing.T) {
	projDir := t.TempDir()
	packsDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(packsDir, "index.json"), []byte(`{"schema":"paracritter-pack-index/1","packs":[{"id":"hipparion","file":"hipparion.aspack"}]}`), 0o644)
	_ = os.WriteFile(filepath.Join(packsDir, "hipparion.aspack"), []byte("ASPK-test"), 0o644)

	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:         []*config.ProjectConfig{cfg},
		ParacritterPacks: packsDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/paracritter-data/packs/index.json")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET /paracritter-data/packs/index.json failed: status=%v err=%v", resp.StatusCode, err)
	}
	_ = resp.Body.Close()

	resp, err = http.Get(ts.URL + "/paracritter-data/packs/hipparion.aspack")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("GET /paracritter-data/packs/hipparion.aspack failed: status=%v err=%v", resp.StatusCode, err)
	}
	_ = resp.Body.Close()

	resp, err = http.Get(ts.URL + "/paracritter-data/packs/%2e%2e/%2e%2e/etc/passwd")
	if err != nil || resp.StatusCode == 200 {
		t.Fatalf("expected traversal rejection on /paracritter-data/packs/, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()
}
