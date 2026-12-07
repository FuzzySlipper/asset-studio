package comfy

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestComfyClientUploadQueueAndDownload(t *testing.T) {
	var polls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/upload/image":
			_ = r.ParseMultipartForm(1 << 20)
			_, hdr, err := r.FormFile("image")
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"name": "uploaded_" + hdr.Filename})
		case "/prompt":
			_ = json.NewEncoder(w).Encode(map[string]any{"prompt_id": "p-123"})
		case "/history/p-123":
			if polls.Add(1) < 2 {
				_ = json.NewEncoder(w).Encode(map[string]any{})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"p-123": map[string]any{
					"status": map[string]any{"status_str": "success"},
					"outputs": map[string]any{
						"save": map[string]any{
							"images": []map[string]any{
								{"filename": "out.png", "subfolder": "", "type": "output"},
							},
						},
					},
				},
			})
		case "/view":
			_, _ = w.Write([]byte("PNG-DATA"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	client := NewClient(srv.URL)
	client.PollInterval = 10 * time.Millisecond

	tmp := t.TempDir()
	inPath := filepath.Join(tmp, "init.png")
	_ = os.WriteFile(inPath, []byte("INIT"), 0o644)

	uploaded, err := client.UploadImage(context.Background(), inPath, 2)
	if err != nil || uploaded != "uploaded_init.png" {
		t.Fatalf("UploadImage got (%q, %v)", uploaded, err)
	}

	graph := BuildImg2ImgGraph(StyleSpec{UNet: "u", CLIP: "c", CLIPType: "flux", VAE: "v", Steps: 20, CFG: 4, Sampler: "euler", Scheduler: "normal"}, uploaded, "a lantern", 42, 0.7)
	outPath := filepath.Join(tmp, "result.png")
	img, err := client.RunGraph(context.Background(), graph, outPath)
	if err != nil {
		t.Fatalf("RunGraph: %v", err)
	}
	if img.Filename != "out.png" {
		t.Fatalf("unexpected image %+v", img)
	}
	raw, err := os.ReadFile(outPath)
	if err != nil || string(raw) != "PNG-DATA" {
		t.Fatalf("unexpected output bytes: %q, err=%v", string(raw), err)
	}
}
