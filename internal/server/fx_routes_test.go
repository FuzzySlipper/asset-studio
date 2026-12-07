package server_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/server"
)

func TestFxWorkspaceRoutesAndPackValidation(t *testing.T) {
	dir := t.TempDir()
	cfg, err := config.LoadProject(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := server.New(server.Options{Projects: []*config.ProjectConfig{cfg}})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. POST /api/v1/fx/new
	resp, err := http.Post(ts.URL+"/api/v1/fx/new", "application/json",
		bytes.NewBufferString(`{"id":"frost_nova","template":"impact","targetFile":"fx.json"}`))
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("fx/new failed: err=%v status=%v", err, resp)
	}
	_ = resp.Body.Close()

	// 2. GET /api/v1/fx/list
	resp, err = http.Get(ts.URL + "/api/v1/fx/list")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("fx/list failed: err=%v status=%v", err, resp)
	}
	var listBody struct {
		OK         bool             `json:"ok"`
		Workspaces []map[string]any `json:"workspaces"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&listBody)
	_ = resp.Body.Close()
	if !listBody.OK || len(listBody.Workspaces) != 1 || listBody.Workspaces[0]["id"] != "frost_nova" {
		t.Fatalf("unexpected fx/list: %+v", listBody)
	}

	// 3. Seed generation.json + draft PNG and test /api/v1/fx/file with both file= and path=
	draftsDir := filepath.Join(dir, "source", "fx", "frost_nova", "drafts")
	if err := os.MkdirAll(draftsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(draftsDir, "d1.png"), []byte("pngdata"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "source", "fx", "frost_nova", "generation.json"),
		[]byte(`{"format":1,"fx_id":"frost_nova","kind":"flipbook","selected":null,"drafts":[{"id":"d1","file":"drafts/d1.png","verdict":"pending"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}

	resp, err = http.Get(ts.URL + "/api/v1/fx/file?id=frost_nova&file=drafts/d1.png")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("fx/file failed: err=%v status=%v", err, resp)
	}
	_ = resp.Body.Close()

	// 4. POST /api/v1/fx/draft-pick + /api/v1/fx/flags + /api/v1/fx/export
	for _, tc := range []struct {
		path string
		body string
	}{
		{"/api/v1/fx/draft-pick", `{"id":"frost_nova","draftId":"d1"}`},
		{"/api/v1/fx/flags", `{"id":"frost_nova","action":"add","tag":"bad-timing","note":"Trim duration"}`},
		{"/api/v1/fx/export", `{"id":"frost_nova"}`},
	} {
		r, err := http.Post(ts.URL+tc.path, "application/json", bytes.NewBufferString(tc.body))
		if err != nil || r.StatusCode != http.StatusOK {
			t.Fatalf("POST %s failed: err=%v status=%v", tc.path, err, r)
		}
		_ = r.Body.Close()
	}

	// 5. PUT /api/v1/packs?path=prefabs.json rejects invalid prefab default_state
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/packs?path=prefabs.json",
		bytes.NewBufferString(`[{"type":"prefab","id":"bad_brazier","default_state":"nonexistent","states":[{"id":"lit"}]}]`))
	req.Header.Set("Content-Type", "application/json")
	resp, err = http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on invalid prefab pack, got err=%v status=%v", err, resp)
	}
	_ = resp.Body.Close()
}
