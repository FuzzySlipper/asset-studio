package server

import (
	"bytes"
	"encoding/base64"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestGnmSidecarRoundTrip(t *testing.T) {
	dir := t.TempDir()
	config := filepath.Join(dir, "parahuman.json")
	id := "gnm-fit-test"
	pack := base64.StdEncoding.EncodeToString([]byte("test identity"))
	fit := map[string]any{"id": id, "pack": pack, "heightM": 1.66, "diagnostic": "preview"}
	params := map[string]any{"frame.basis": id}
	doc := map[string]any{"params": params, "gnmFit": fit}
	if err := gnmSidecar(config, doc, true); err != nil {
		t.Fatal(err)
	}
	if fit["pack"] != nil || fit["diagnostic"] != nil || fit["heightM"] != 1.66 {
		t.Fatal("saved recipe should keep fit metadata without preview or binary")
	}
	if err := gnmSidecar(config, doc, false); err != nil || fit["pack"] != pack {
		t.Fatalf("loading sidecar: %v, %v", err, doc)
	}
	fit["id"], fit["pack"] = "gnm-fit-other", "d3Jvbmc="
	if err := gnmSidecar(config, doc, true); err == nil {
		t.Fatal("saving a different identity under the existing name would change the saved body")
	}
	data, err := os.ReadFile(filepath.Join(dir, id+".aspack"))
	if err != nil || string(data) != "test identity" {
		t.Fatalf("original body damaged: %v, %s", err, data)
	}
	params["frame.basis"] = "mpfb"
	if err := gnmSidecar(config, doc, true); err != nil || doc["gnmFit"] != nil {
		t.Fatal("switching back to MPFB should remove the fit from the recipe")
	}
}

func TestGnmFitNeedsFrontView(t *testing.T) {
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	form.WriteField("gender", "male")
	form.Close()
	req := httptest.NewRequest(http.MethodPost, "/", &body)
	req.Header.Set("Content-Type", form.FormDataContentType())
	rec := httptest.NewRecorder()
	new(Server).handleGnmFit(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing front image should be reported before starting worker, got %d", rec.Code)
	}
}
