package server

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

var safeMotionIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,127}$`)

func (s *Server) dispatchMotionRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	if sub == "motions" && r.Method == http.MethodGet {
		s.handleListMotions(rt, w)
		return true
	}
	if strings.HasPrefix(sub, "motions/") {
		id := strings.TrimPrefix(sub, "motions/")
		if !safeMotionIDRe.MatchString(id) {
			writeError(w, http.StatusBadRequest, "invalid motion id (expected lowercase slug)")
			return true
		}
		switch r.Method {
		case http.MethodGet:
			s.handleGetMotion(rt, id, w)
			return true
		case http.MethodPost, http.MethodPut:
			s.handleSaveMotion(rt, id, w, r)
			return true
		}
	}
	return false
}

func (s *Server) handleListMotions(rt *ProjectRuntime, w http.ResponseWriter) {
	dir := filepath.Join(rt.Config.RootDir, "motions")
	entries, err := os.ReadDir(dir)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"motions": []any{}})
		return
	}
	type item struct {
		ID     string `json:"id"`
		Name   string `json:"name"`
		HasGLB bool   `json:"hasGlb"`
	}
	out := make([]item, 0)
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".motion.json") {
			continue
		}
		id := strings.TrimSuffix(e.Name(), ".motion.json")
		name := id
		if raw, err := os.ReadFile(filepath.Join(dir, e.Name())); err == nil {
			var doc struct {
				Name string `json:"name"`
			}
			if json.Unmarshal(raw, &doc) == nil && doc.Name != "" {
				name = doc.Name
			}
		}
		_, glbErr := os.Stat(filepath.Join(dir, id+".glb"))
		out = append(out, item{ID: id, Name: name, HasGLB: glbErr == nil})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	writeJSON(w, http.StatusOK, map[string]any{"motions": out})
}

func (s *Server) handleGetMotion(rt *ProjectRuntime, id string, w http.ResponseWriter) {
	specPath := filepath.Join(rt.Config.RootDir, "motions", id+".motion.json")
	raw, err := os.ReadFile(specPath)
	if err != nil {
		writeError(w, http.StatusNotFound, "motion not found: "+id)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

func (s *Server) handleSaveMotion(rt *ProjectRuntime, id string, w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<20)
	var body struct {
		Spec      json.RawMessage `json:"spec"`
		GLBBase64 string          `json:"glbBase64,omitempty"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	if len(body.Spec) == 0 {
		writeError(w, http.StatusBadRequest, "spec is required")
		return
	}
	// Pretty-print spec JSON and verify valid JSON object.
	var parsed map[string]any
	if err := json.Unmarshal(body.Spec, &parsed); err != nil {
		writeError(w, http.StatusBadRequest, "spec must be a JSON object: "+err.Error())
		return
	}
	pretty, err := json.MarshalIndent(parsed, "", "  ")
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	pretty = append(pretty, '\n')

	dir := filepath.Join(rt.Config.RootDir, "motions")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	specPath := filepath.Join(dir, id+".motion.json")
	if err := os.WriteFile(specPath, pretty, 0o644); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	glbPath := ""
	glbBytes := 0
	if strings.TrimSpace(body.GLBBase64) != "" {
		rawGLB, err := base64.StdEncoding.DecodeString(body.GLBBase64)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid glbBase64: "+err.Error())
			return
		}
		glbPath = filepath.Join(dir, id+".glb")
		if err := os.WriteFile(glbPath, rawGLB, 0o644); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		glbBytes = len(rawGLB)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"id":       id,
		"specPath": "motions/" + id + ".motion.json",
		"glbPath":  "motions/" + id + ".glb",
		"glbBytes": glbBytes,
	})
}
