package server

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

func (s *Server) dispatchTextureRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	switch {
	case sub == "texture/review" && r.Method == http.MethodGet:
		s.handleTextureReviewGet(rt, w, r)
		return true
	case sub == "texture/review" && r.Method == http.MethodPost:
		s.handleTextureReviewSave(rt, w, r)
		return true
	case sub == "texture/apply-smooth" && r.Method == http.MethodPost:
		s.handleTextureApplySmooth(rt, w, r)
		return true
	case sub == "texture/edits" && r.Method == http.MethodPost:
		s.handleTextureEditsAction(rt, w, r)
		return true
	default:
		return false
	}
}

func (s *Server) resolveAssetDirFromQueryOrBody(rt *ProjectRuntime, assetID string) (string, error) {
	id := strings.TrimSpace(assetID)
	if id == "" {
		return "", fmt.Errorf("missing asset id")
	}
	// Resolve catalog asset id (e.g. "characters/vdtm_smoke_ranger") inside workspace or project root
	if dir, err := s.resolveProjectAssetDir(rt, id); err == nil {
		if st, sErr := os.Stat(dir); sErr == nil && st.IsDir() {
			return dir, nil
		}
	}
	// Fallback: check directly under project RootDir
	absRoot, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		return "", err
	}
	cand := filepath.Join(absRoot, filepath.Clean("/"+id))
	if st, sErr := os.Stat(cand); sErr == nil && st.IsDir() {
		return cand, nil
	}
	return "", fmt.Errorf("asset directory not found for %q", id)
}

func (s *Server) handleTextureReviewGet(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	assetID := strings.TrimSpace(r.URL.Query().Get("asset"))
	if assetID == "" {
		writeError(w, http.StatusBadRequest, "missing asset id")
		return
	}
	dir, err := s.resolveAssetDirFromQueryOrBody(rt, assetID)
	if err != nil {
		// Runtime-only catalog meshes (e.g. content/game/creatures/*) don't have a writable
		// orbit/vdtm review directory; report supported=false with 200 instead of noisy 404s.
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":        true,
			"asset":     assetID,
			"supported": false,
			"hasMask":   false,
			"ops":       []any{},
		})
		return
	}
	vdtmDir := filepath.Join(dir, "orbit", "vdtm")
	maskPath := filepath.Join(vdtmDir, "review_mask.png")
	notesPath := filepath.Join(vdtmDir, "review_notes.json")
	editsPath := filepath.Join(vdtmDir, "texture_edits.json")

	resp := map[string]any{
		"ok":        true,
		"asset":     assetID,
		"supported": true,
		"hasMask":   false,
		"ops":       []any{},
	}
	if raw, err := os.ReadFile(maskPath); err == nil && len(raw) > 0 {
		resp["hasMask"] = true
		resp["maskDataUrl"] = "data:image/png;base64," + base64.StdEncoding.EncodeToString(raw)
	}
	if raw, err := os.ReadFile(notesPath); err == nil {
		var notes any
		if json.Unmarshal(raw, &notes) == nil {
			resp["notes"] = notes
		}
	}
	if raw, err := os.ReadFile(editsPath); err == nil {
		var edits map[string]any
		if json.Unmarshal(raw, &edits) == nil {
			if ops, ok := edits["ops"]; ok {
				resp["ops"] = ops
			}
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

type textureReviewPayload struct {
	Asset       string `json:"asset"`
	Glb         string `json:"glb,omitempty"`
	MaskDataURL string `json:"maskDataUrl"`
	Note        string `json:"note,omitempty"`
	Marks       any    `json:"marks,omitempty"`
	Strength    float64 `json:"strength,omitempty"`
	Radius      float64 `json:"radius,omitempty"`
}

func decodePNGDataURL(dataURL string) ([]byte, error) {
	const prefix = "data:image/png;base64,"
	raw := strings.TrimSpace(dataURL)
	if strings.HasPrefix(raw, prefix) {
		raw = raw[len(prefix):]
	}
	if raw == "" {
		return nil, fmt.Errorf("empty mask data")
	}
	return base64.StdEncoding.DecodeString(raw)
}

func (s *Server) saveReviewMaskAndNotes(dir string, p textureReviewPayload) (string, string, error) {
	vdtmDir := filepath.Join(dir, "orbit", "vdtm")
	if err := os.MkdirAll(vdtmDir, 0o755); err != nil {
		return "", "", err
	}
	pngBytes, err := decodePNGDataURL(p.MaskDataURL)
	if err != nil {
		return "", "", fmt.Errorf("invalid mask PNG: %w", err)
	}
	maskPath := filepath.Join(vdtmDir, "review_mask.png")
	if err := os.WriteFile(maskPath, pngBytes, 0o644); err != nil {
		return "", "", err
	}
	notesPath := filepath.Join(vdtmDir, "review_notes.json")
	notesDoc := map[string]any{
		"schema":     "texture-review/1",
		"asset":      p.Asset,
		"glb":        p.Glb,
		"updated_at": time.Now().UTC().Format(time.RFC3339),
		"note":       p.Note,
		"marks":      p.Marks,
		"mask_file":  "orbit/vdtm/review_mask.png",
	}
	b, _ := json.MarshalIndent(notesDoc, "", "  ")
	if err := os.WriteFile(notesPath, append(b, '\n'), 0o644); err != nil {
		return "", "", err
	}
	return maskPath, notesPath, nil
}

func (s *Server) handleTextureReviewSave(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var p textureReviewPayload
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	dir, err := s.resolveAssetDirFromQueryOrBody(rt, p.Asset)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	maskPath, notesPath, err := s.saveReviewMaskAndNotes(dir, p)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"maskPath":  maskPath,
		"notesPath": notesPath,
	})
}

func (s *Server) handleTextureApplySmooth(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var p textureReviewPayload
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	dir, err := s.resolveAssetDirFromQueryOrBody(rt, p.Asset)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	maskPath, _, err := s.saveReviewMaskAndNotes(dir, p)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	strength := p.Strength
	if strength <= 0 {
		strength = 0.85
	}
	radius := p.Radius
	if radius <= 0 {
		radius = 6.0
	}
	note := strings.TrimSpace(p.Note)
	if note == "" {
		note = "Orbit review smooth (blue channel)"
	}
	pyScript := filepath.Join(s.repoRoot, "workers", "py", "vdtm_math", "texture_edits.py")
	kArgs := []string{
		pyScript, "smooth",
		"--asset-dir", dir,
		"--mask", maskPath,
		"--channel", "blue",
		"--mode", "harmonic",
		"--strength", fmt.Sprintf("%.2f", strength),
		"--radius", fmt.Sprintf("%.1f", radius),
		"--note", note,
	}
	if p.Glb != "" {
		kArgs = append(kArgs, "--glb", filepath.Base(p.Glb))
	}
	out, err := exec.Command("python3", kArgs...).CombinedOutput()
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("smooth failed: %v (%s)", err, strings.TrimSpace(string(out))))
		return
	}
	var doc map[string]any
	if err := json.Unmarshal(out, &doc); err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "raw": strings.TrimSpace(string(out))})
		return
	}
	writeJSON(w, http.StatusOK, doc)
}

func (s *Server) handleTextureEditsAction(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var p struct {
		Asset  string `json:"asset"`
		Glb    string `json:"glb,omitempty"`
		Action string `json:"action"` // pop | toggle | apply
		ID     string `json:"id,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	dir, err := s.resolveAssetDirFromQueryOrBody(rt, p.Asset)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	pyScript := filepath.Join(s.repoRoot, "workers", "py", "vdtm_math", "texture_edits.py")
	kArgs := []string{pyScript, p.Action, "--asset-dir", dir}
	if p.Action == "toggle" && p.ID != "" {
		kArgs = append(kArgs, "--id", p.ID)
	}
	if p.Glb != "" {
		kArgs = append(kArgs, "--glb", filepath.Base(p.Glb))
	}
	out, err := exec.Command("python3", kArgs...).CombinedOutput()
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("edits %s failed: %v (%s)", p.Action, err, strings.TrimSpace(string(out))))
		return
	}
	var doc map[string]any
	if err := json.Unmarshal(out, &doc); err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	writeJSON(w, http.StatusOK, doc)
}
