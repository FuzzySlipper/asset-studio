package server

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/imggen"
)

func makeTestPNGWithComfy(t *testing.T, graph map[string]any, tag *imggen.PNGTag) []byte {
	t.Helper()
	im := image.NewRGBA(image.Rect(0, 0, 8, 8))
	im.Set(0, 0, color.RGBA{R: 48, G: 52, B: 59, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, im); err != nil {
		t.Fatal(err)
	}
	out := buf.Bytes()
	if graph != nil {
		raw, _ := json.Marshal(graph)
		out = imggen.InjectPNGTextChunk(out, "prompt", string(raw))
	}
	if tag != nil {
		raw, _ := json.Marshal(tag)
		out = imggen.InjectPNGTextChunk(out, "asset_studio", string(raw))
	}
	return out
}

func TestImageGenHTTPRoutesEndToEnd(t *testing.T) {
	projDir := t.TempDir()
	portraitsDir := filepath.Join(projDir, "portraits")
	if err := os.MkdirAll(portraitsDir, 0o755); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:       []*config.ProjectConfig{cfg},
		HubStoreDir:    filepath.Join(projDir, ".hub"),
		ImageGenHubDir: filepath.Join(projDir, ".imggen-hub"),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	sampleGraph := map[string]any{
		"unet":   map[string]any{"class_type": "UNETLoader", "inputs": map[string]any{"unet_name": "krea2_turbo_fp8_scaled.safetensors"}},
		"lora0":  map[string]any{"class_type": "LoraLoaderModelOnly", "inputs": map[string]any{"model": []any{"unet", 0}, "lora_name": "rd_style.safetensors", "strength_model": 0.6}},
		"text":   map[string]any{"class_type": "CLIPTextEncode", "inputs": map[string]any{"text": "rd_gouache, warrior"}},
		"latent": map[string]any{"class_type": "EmptyLatentImage", "inputs": map[string]any{"width": 832, "height": 1216}},
		"sample": map[string]any{"class_type": "KSampler", "inputs": map[string]any{"model": []any{"lora0", 0}, "positive": []any{"text", 0}, "latent_image": []any{"latent", 0}, "seed": 7, "steps": 8, "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0}},
	}

	// 1. Create workflow v1
	createBody, _ := json.Marshal(map[string]any{
		"id":       "rd-front",
		"name":     "RD Front",
		"category": "character-concept",
		"label":    "Initial",
		"promptTemplate": map[string]any{
			"sections": []map[string]any{
				{"id": "trigger", "label": "Trigger", "role": "generic", "text": "rd_gouache,"},
				{"id": "subject", "label": "Subject", "role": "variable", "text": "{{brief}}"},
			},
			"variables": []map[string]any{
				{"name": "brief", "type": "string", "required": true},
			},
		},
		"apiGraph": sampleGraph,
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v1/imggen/workflows", bytes.NewReader(createBody))
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create workflow expected 201, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Append v2 with modified LoRA strength
	g2 := map[string]any{
		"unet":   map[string]any{"class_type": "UNETLoader", "inputs": map[string]any{"unet_name": "krea2_turbo_fp8_scaled.safetensors"}},
		"lora0":  map[string]any{"class_type": "LoraLoaderModelOnly", "inputs": map[string]any{"model": []any{"unet", 0}, "lora_name": "rd_style.safetensors", "strength_model": 0.55}},
		"text":   map[string]any{"class_type": "CLIPTextEncode", "inputs": map[string]any{"text": "rd_gouache, warrior"}},
		"latent": map[string]any{"class_type": "EmptyLatentImage", "inputs": map[string]any{"width": 832, "height": 1216}},
		"sample": map[string]any{"class_type": "KSampler", "inputs": map[string]any{"model": []any{"lora0", 0}, "positive": []any{"text", 0}, "latent_image": []any{"latent", 0}, "seed": 7, "steps": 8, "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0}},
	}
	v2Body, _ := json.Marshal(map[string]any{
		"label":     "Tuned 0.55",
		"changelog": "Lowered LoRA strength to 0.55",
		"setActive": true,
		"apiGraph":  g2,
	})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/imggen/workflows/rd-front/versions", bytes.NewReader(v2Body))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create v2 expected 201, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Semantic diff v1 vs v2
	req = httptest.NewRequest(http.MethodGet, "/api/v1/imggen/workflows/rd-front/diff?from=1&to=2", nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("diff expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var diffResp struct {
		Diff imggen.VersionDiff `json:"diff"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &diffResp)
	if len(diffResp.Diff.LoRAs) != 1 || diffResp.Diff.LoRAs[0].Change != "modified" {
		t.Fatalf("expected 1 modified lora in diff, got %+v", diffResp.Diff)
	}

	// 4. Dry-run render preview
	renderBody, _ := json.Marshal(map[string]any{"vars": map[string]any{"brief": "Nord smith"}, "seed": 99})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/imggen/workflows/rd-front/versions/2/render", bytes.NewReader(renderBody))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("render expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	// 5. Upload PNG example with embedded asset_studio tag -> auto-detects workflow & version!
	pngBytes := makeTestPNGWithComfy(t, g2, &imggen.PNGTag{Schema: 1, Workflow: "rd-front", Version: 2, Vars: map[string]any{"brief": "Nord smith"}})
	linkBody, _ := json.Marshal(map[string]any{
		"filename":    "nord_smith.png",
		"imageBase64": base64.StdEncoding.EncodeToString(pngBytes),
		"featured":    true,
	})
	req = httptest.NewRequest(http.MethodPost, "/api/v1/imggen/links", bytes.NewReader(linkBody))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("link upload expected 201, got %d: %s", rec.Code, rec.Body.String())
	}

	// 6. Drop a tagged PNG in portraits/ and run /imggen/scan with apply=true
	if err := os.WriteFile(filepath.Join(portraitsDir, "guard.png"), pngBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodPost, "/api/v1/imggen/scan", bytes.NewReader([]byte(`{"apply":true}`)))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("scan expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var scanResp struct {
		Matched int `json:"matched"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &scanResp)
	if scanResp.Matched != 1 {
		t.Fatalf("expected 1 scanned match, got %+v (%s)", scanResp, rec.Body.String())
	}

	// 7. Create Training Model + import JSONL + promote
	req = httptest.NewRequest(http.MethodPost, "/api/v1/imggen/training/models", bytes.NewReader([]byte(`{"id":"rd-krea2","name":"RD Krea2","baseModel":"krea2-raw","triggerToken":"rd_gouache"}`)))
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create model expected 201, got %d: %s", rec.Code, rec.Body.String())
	}
}
