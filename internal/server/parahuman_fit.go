package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/google/uuid"
)

// Preview in scratch space. Saving the editor recipe is the only operation
// that writes an identity into a project.
func (s *Server) handleGnmFit(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(16 << 20); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	defer r.MultipartForm.RemoveAll()
	dir, err := os.MkdirTemp("", "studio-gnm-")
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	defer os.RemoveAll(dir)
	args := []string{"--name", "character", "--device", "cpu", "--out-dir", dir}
	for _, key := range []string{"front", "side", "face"} {
		file, _, err := r.FormFile(key)
		if err == http.ErrMissingFile && key != "front" {
			continue
		}
		if err != nil {
			writeError(w, 400, "GNM fitting needs a front view")
			return
		}
		dst := filepath.Join(dir, key+".png")
		out, err := os.Create(dst)
		if err == nil {
			_, err = io.Copy(out, file)
			if closeErr := out.Close(); err == nil {
				err = closeErr
			}
		}
		file.Close()
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		flag := "--" + key + "-image"
		if key == "front" {
			flag = "--image"
		}
		args = append(args, flag, dst)
	}
	for _, field := range []string{"gender", "garment-slack", "side-facing", "target-height", "skull-prior"} {
		if v := r.FormValue(field); v != "" {
			args = append(args, "--"+field, v)
		}
	}
	if r.FormValue("fit-head") == "false" {
		args = append(args, "--no-face")
	}
	if r.FormValue("ortho") == "true" {
		args = append(args, "--ortho")
	}
	id := "gnm-fit-" + uuid.NewString()
	pack := filepath.Join(dir, "body.aspack")
	if err := s.runGnmWorker(r.Context(), "workers/py/gnm_fit/fit_gnm_body.py", args...); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	metaPath := filepath.Join(dir, "character_fit.json")
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	var meta struct {
		Height float64   `json:"heightM"`
		IoU    float64   `json:"silhouetteIoU"`
		Head   []float64 `json:"gmrHeadIdentity"`
	}
	if err := json.Unmarshal(raw, &meta); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	label := "GNM fit · " + strconv.FormatFloat(meta.Height, 'f', 2, 64) + " m · " + id[8:14]
	if err := s.runGnmWorker(r.Context(), "packages/parahuman/scripts/pack-gnm-body.py", "--identity-json", metaPath, "--id", id, "--label", label, "--out", pack); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	data, err := os.ReadFile(pack)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	diag, _ := os.ReadFile(filepath.Join(dir, "character_silhouette_diag.png"))
	writeJSON(w, http.StatusOK, map[string]any{"id": id, "heightM": meta.Height, "silhouetteIoU": meta.IoU, "headFit": len(meta.Head) > 0, "pack": base64.StdEncoding.EncodeToString(data), "diagnostic": base64.StdEncoding.EncodeToString(diag)})
}

func (s *Server) runGnmWorker(ctx context.Context, script string, args ...string) error {
	root, err := filepath.Abs(s.repoRoot)
	if err != nil {
		return err
	}
	python := filepath.Join(root, "workers/py/gnm_fit/.venv/bin/python")
	if _, err := os.Stat(python); err != nil {
		return fmt.Errorf("the GNM fit has no Python environment here. Run workers/py/gnm_fit/setup.sh once")
	}
	cmd := exec.CommandContext(ctx, python, append([]string{script}, args...)...)
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "OPENBLAS_NUM_THREADS=1", "OMP_NUM_THREADS=2", "MKL_NUM_THREADS=2")
	if log, err := cmd.CombinedOutput(); err != nil {
		detail := strings.TrimSpace(string(log))
		if len(detail) > 1000 {
			detail = detail[len(detail)-1000:]
		}
		return fmt.Errorf("GNM %s: %w %s", filepath.Base(script), err, detail)
	}
	return nil
}

// LoadGnmIdentity expands a saved recipe for browser consumers, including motion preview.
func LoadGnmIdentity(config string, doc map[string]any) error {
	if fit, ok := doc["gnmFit"].(map[string]any); ok {
		if data, _ := fit["pack"].(string); data != "" {
			return nil
		}
	}
	return gnmSidecar(config, doc, false)
}

// Keep the compressed body next to its recipe. Sending the pack with the
// editor value also makes clipboard copies independent of project URLs.
func gnmSidecar(config string, doc map[string]any, save bool) error {
	params, _ := doc["params"].(map[string]any)
	basis, _ := params["frame.basis"].(string)
	if !strings.HasPrefix(basis, "gnm-fit-") {
		delete(doc, "gnmFit")
		return nil
	}
	fit, _ := doc["gnmFit"].(map[string]any)
	if fit["id"] != basis || filepath.Base(basis) != basis {
		return fmt.Errorf("recipe needs the matching GNM identity for %s", basis)
	}
	path := filepath.Join(filepath.Dir(config), basis+".aspack")
	if save {
		payload, _ := fit["pack"].(string)
		if payload == "" {
			_, err := os.Stat(path)
			return err
		}
		data, err := base64.StdEncoding.DecodeString(payload)
		if err != nil {
			return err
		}
		delete(fit, "pack")
		delete(fit, "diagnostic")
		if err = os.WriteFile(path+".tmp", data, 0644); err != nil {
			return err
		}
		return os.Rename(path+".tmp", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("load fitted GNM body: %w", err)
	}
	fit["pack"] = base64.StdEncoding.EncodeToString(data)
	return nil
}
