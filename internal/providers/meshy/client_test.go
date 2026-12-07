package meshy

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestMeshyMultiImageTo3D(t *testing.T) {
	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/multi-image-to-3d":
			_ = json.NewEncoder(w).Encode(map[string]any{"result": "task-99"})
		case r.Method == http.MethodGet && r.URL.Path == "/multi-image-to-3d/task-99":
			_ = json.NewEncoder(w).Encode(TaskResult{
				ID:       "task-99",
				Status:   "SUCCEEDED",
				Progress: 100,
				ModelURLs: map[string]string{
					"glb": srvURL + "/files/model.glb",
				},
			})
		case r.URL.Path == "/files/model.glb":
			_, _ = w.Write([]byte("glTF-BINARY"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	tmp := t.TempDir()
	img := filepath.Join(tmp, "front.png")
	_ = os.WriteFile(img, []byte("PNG"), 0o644)

	c := NewClient("test-token")
	c.BaseURL = srv.URL
	c.PollInterval = 10 * time.Millisecond

	outDir := filepath.Join(tmp, "out")
	res, err := c.MultiImageTo3D(context.Background(), MultiImageRequest{
		Images: []string{img},
		OutDir: outDir,
	}, nil)
	if err != nil {
		t.Fatalf("MultiImageTo3D failed: %v", err)
	}
	if res.Status != "SUCCEEDED" {
		t.Fatalf("expected SUCCEEDED, got %s", res.Status)
	}
	raw, err := os.ReadFile(filepath.Join(outDir, "model.glb"))
	if err != nil || string(raw) != "glTF-BINARY" {
		t.Fatalf("unexpected model.glb: %q err=%v", string(raw), err)
	}
}
