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

var safeMotionIDRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)

func resolveMotionDir(rt *ProjectRuntime, raw string) (absDir string, relDir string, ok bool) {
	rel := strings.TrimSpace(raw)
	if rel == "" {
		rel = "motions"
	}
	rel = filepath.ToSlash(filepath.Clean(rel))
	if rel == "." || rel == "/" || strings.HasPrefix(rel, "/") || strings.HasPrefix(rel, "..") || strings.Contains(rel, "/../") || filepath.IsAbs(raw) {
		return "", "", false
	}
	rootAbs, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		return "", "", false
	}
	targetAbs, err := filepath.Abs(filepath.Join(rootAbs, filepath.FromSlash(rel)))
	if err != nil {
		return "", "", false
	}
	if targetAbs != rootAbs && !strings.HasPrefix(targetAbs, rootAbs+string(filepath.Separator)) {
		return "", "", false
	}
	return targetAbs, rel, true
}

func (s *Server) dispatchMotionRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	if sub == "motions" && r.Method == http.MethodGet {
		s.handleListMotions(rt, w, r)
		return true
	}
	if strings.HasPrefix(sub, "motions/") {
		id := strings.TrimPrefix(sub, "motions/")
		if !safeMotionIDRe.MatchString(id) || strings.Contains(id, "..") {
			writeError(w, http.StatusBadRequest, "invalid motion id")
			return true
		}
		switch r.Method {
		case http.MethodGet:
			s.handleGetMotion(rt, id, w, r)
			return true
		case http.MethodPost, http.MethodPut:
			s.handleSaveMotion(rt, id, w, r)
			return true
		}
	}
	return false
}

func (s *Server) handleListMotions(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	dir, relDir, ok := resolveMotionDir(rt, r.URL.Query().Get("dir"))
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid motion dir")
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"dir": relDir, "motions": []any{}})
		return
	}
	type item struct {
		ID     string `json:"id"`
		Name   string `json:"name"`
		HasGLB bool   `json:"hasGlb"`
		Path   string `json:"path"`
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
		out = append(out, item{
			ID:     id,
			Name:   name,
			HasGLB: glbErr == nil,
			Path:   relDir + "/" + e.Name(),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	writeJSON(w, http.StatusOK, map[string]any{"dir": relDir, "motions": out})
}

func (s *Server) handleGetMotion(rt *ProjectRuntime, id string, w http.ResponseWriter, r *http.Request) {
	dir, _, ok := resolveMotionDir(rt, r.URL.Query().Get("dir"))
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid motion dir")
		return
	}
	specPath := filepath.Join(dir, id+".motion.json")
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
	dir, relDir, ok := resolveMotionDir(rt, r.URL.Query().Get("dir"))
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid motion dir")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<20)
	var body struct {
		Spec      json.RawMessage `json:"spec"`
		GLBBase64 string          `json:"glbBase64,omitempty"`
		BakedDir  string          `json:"bakedDir,omitempty"`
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

	if err := os.MkdirAll(dir, 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	specPath := filepath.Join(dir, id+".motion.json")
	if err := os.WriteFile(specPath, pretty, 0o644); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	glbRelPath := relDir + "/" + id + ".glb"
	glbBytes := 0
	if strings.TrimSpace(body.GLBBase64) != "" {
		rawGLB, err := base64.StdEncoding.DecodeString(body.GLBBase64)
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid glbBase64: "+err.Error())
			return
		}
		glbDir := dir
		if strings.TrimSpace(body.BakedDir) != "" {
			bdAbs, bdRel, bdOk := resolveMotionDir(rt, body.BakedDir)
			if !bdOk {
				writeError(w, http.StatusBadRequest, "invalid bakedDir")
				return
			}
			if err := os.MkdirAll(bdAbs, 0o755); err != nil {
				writeError(w, http.StatusInternalServerError, err.Error())
				return
			}
			glbDir = bdAbs
			glbRelPath = bdRel + "/" + id + ".glb"
		}
		glbPath := filepath.Join(glbDir, id+".glb")
		if err := os.WriteFile(glbPath, rawGLB, 0o644); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		glbBytes = len(rawGLB)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"id":       id,
		"specPath": relDir + "/" + id + ".motion.json",
		"glbPath":  glbRelPath,
		"glbBytes": glbBytes,
	})
}
