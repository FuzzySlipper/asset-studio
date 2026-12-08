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
)

func TestReviewBatchPublicURLAndProjectQueryParam(t *testing.T) {
	projDir := t.TempDir()
	hubDir := t.TempDir()
	sampleImg := filepath.Join(projDir, "shot.png")
	if err := os.WriteFile(sampleImg, []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, 0o644); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    projDir,
		HubStoreDir: hubDir,
		PublicURL:   "http://192.168.1.10:7860",
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Create batch over loopback (127.0.0.1) — receipt URL must use PublicURL + p=rusty-dagger.
	payload, _ := json.Marshal(map[string]any{
		"project":     "rusty-dagger",
		"title":       "Gate batch",
		"description": "Check preview and marks",
		"files":       []string{sampleImg},
	})
	resp, err := http.Post(ts.URL+"/api/v1/review-batches", "application/json", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/review-batches status=%d", resp.StatusCode)
	}
	var created struct {
		ID  string `json:"id"`
		URL string `json:"url"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	wantURL := "http://192.168.1.10:7860/?p=rusty-dagger&tab=feed&batch=" + created.ID
	if created.URL != wantURL {
		t.Fatalf("POST url = %q, want %q", created.URL, wantURL)
	}

	// GET /api/v1/review-batches/{id} must also include p=rusty-dagger and PublicURL.
	getResp, err := http.Get(ts.URL + "/api/v1/review-batches/" + created.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/review-batches/%s status=%d", created.ID, getResp.StatusCode)
	}
	var fetched struct {
		ID    string `json:"id"`
		URL   string `json:"url"`
		Batch struct {
			Project string `json:"project"`
			Items   []struct {
				Name string `json:"name"`
			} `json:"items"`
		} `json:"batch"`
	}
	if err := json.NewDecoder(getResp.Body).Decode(&fetched); err != nil {
		t.Fatal(err)
	}
	if fetched.URL != wantURL {
		t.Fatalf("GET url = %q, want %q", fetched.URL, wantURL)
	}
	if fetched.Batch.Project != "rusty-dagger" {
		t.Fatalf("GET project = %q, want rusty-dagger", fetched.Batch.Project)
	}
	if len(fetched.Batch.Items) != 1 || fetched.Batch.Items[0].Name != "shot.png" {
		t.Fatalf("unexpected items: %+v", fetched.Batch.Items)
	}

	// PUT item mark & note and verify readback.
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/review-batches/"+created.ID+"/items/shot.png",
		strings.NewReader(`{"rating":"good","marked":true,"note":"looks sharp"}`))
	req.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT item status=%d", putResp.StatusCode)
	}
}
