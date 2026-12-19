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

func TestMotionSaveListGetRoutes(t *testing.T) {
	root := t.TempDir()
	cfg, err := config.LoadProject(root)
	if err != nil {
		t.Fatal(err)
	}
	cfg.Project = "motion-srv-test"
	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}, HubMode: true})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	glbFake := []byte("glTF-baked-clip")
	payload, _ := json.Marshal(map[string]any{
		"spec":      map[string]any{"schema": "motion-spec/1", "rig": "parahuman-mpfb-123-v1", "name": "Wave", "duration": 2.0, "layers": []any{}},
		"glbBase64": base64.StdEncoding.EncodeToString(glbFake),
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/p/motion-srv-test/motions/wave", bytes.NewReader(payload))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("save failed: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Verify files written on disk.
	gotGLB, err := os.ReadFile(filepath.Join(root, "motions", "wave.glb"))
	if err != nil || !bytes.Equal(gotGLB, glbFake) {
		t.Fatalf("expected wave.glb on disk, err=%v got=%q", err, string(gotGLB))
	}

	// List motions.
	reqList := httptest.NewRequest(http.MethodGet, "/api/v1/p/motion-srv-test/motions", nil)
	recList := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recList, reqList)
	if recList.Code != http.StatusOK {
		t.Fatalf("list failed: %d", recList.Code)
	}
	var listResp struct {
		Motions []struct {
			ID     string `json:"id"`
			Name   string `json:"name"`
			HasGLB bool   `json:"hasGlb"`
		} `json:"motions"`
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &listResp); err != nil {
		t.Fatal(err)
	}
	if len(listResp.Motions) != 1 || listResp.Motions[0].ID != "wave" || !listResp.Motions[0].HasGLB {
		t.Fatalf("unexpected list: %+v", listResp)
	}

	// Get motion spec.
	reqGet := httptest.NewRequest(http.MethodGet, "/api/v1/p/motion-srv-test/motions/wave", nil)
	recGet := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recGet, reqGet)
	if recGet.Code != http.StatusOK {
		t.Fatalf("get failed: %d", recGet.Code)
	}

	// Reject traversal id.
	reqBad := httptest.NewRequest(http.MethodPost, "/api/v1/p/motion-srv-test/motions/..%2Fevil", bytes.NewReader(payload))
	recBad := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recBad, reqBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid id, got %d", recBad.Code)
	}

	// Scoped module directory (`?dir=modules/fps/source` + underscores + separate bakedDir).
	scopedPayload, _ := json.Marshal(map[string]any{
		"spec":      map[string]any{"schema": "motion-spec/1", "rig": "parahuman-mpfb-123-v1", "name": "FPS_Rifle_Fire", "duration": 0.5, "layers": []any{}},
		"glbBase64": base64.StdEncoding.EncodeToString(glbFake),
		"bakedDir":  "modules/fps/baked",
	})
	reqScopedSave := httptest.NewRequest(http.MethodPost, "/api/v1/p/motion-srv-test/motions/fps_rifle_fire?dir=modules/fps/source", bytes.NewReader(scopedPayload))
	recScopedSave := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recScopedSave, reqScopedSave)
	if recScopedSave.Code != http.StatusOK {
		t.Fatalf("scoped save failed: status=%d body=%s", recScopedSave.Code, recScopedSave.Body.String())
	}
	if _, err := os.Stat(filepath.Join(root, "modules", "fps", "source", "fps_rifle_fire.motion.json")); err != nil {
		t.Fatalf("expected scoped spec file: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "modules", "fps", "baked", "fps_rifle_fire.glb")); err != nil {
		t.Fatalf("expected baked GLB in bakedDir: %v", err)
	}

	reqScopedList := httptest.NewRequest(http.MethodGet, "/api/v1/p/motion-srv-test/motions?dir=modules/fps/source", nil)
	recScopedList := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recScopedList, reqScopedList)
	if recScopedList.Code != http.StatusOK {
		t.Fatalf("scoped list failed: %d", recScopedList.Code)
	}
	var scopedResp struct {
		Motions []struct {
			ID   string `json:"id"`
			Name string `json:"name"`
			Path string `json:"path"`
		} `json:"motions"`
	}
	if err := json.Unmarshal(recScopedList.Body.Bytes(), &scopedResp); err != nil {
		t.Fatal(err)
	}
	if len(scopedResp.Motions) != 1 || scopedResp.Motions[0].ID != "fps_rifle_fire" || scopedResp.Motions[0].Path != "modules/fps/source/fps_rifle_fire.motion.json" {
		t.Fatalf("unexpected scoped list: %+v", scopedResp)
	}

	// Reject directory traversal in `?dir=`
	reqDirEsc := httptest.NewRequest(http.MethodGet, "/api/v1/p/motion-srv-test/motions?dir=../outside", nil)
	recDirEsc := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recDirEsc, reqDirEsc)
	if recDirEsc.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for escaping dir, got %d", recDirEsc.Code)
	}
}
