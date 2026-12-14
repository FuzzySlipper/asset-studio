package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/docs"
)

func (s *Server) dispatchDocRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	if sub != "docs" && !strings.HasPrefix(sub, "docs/") {
		return false
	}
	if rt.Docs == nil {
		writeError(w, http.StatusNotFound, "docs repository is not initialized for this project")
		return true
	}

	switch {
	case sub == "docs" && r.Method == http.MethodGet:
		s.handleListDocs(rt, w, r)
		return true
	case sub == "docs/get" && r.Method == http.MethodGet:
		s.handleGetDoc(rt, w, r)
		return true
	case sub == "docs/save" && (r.Method == http.MethodPut || r.Method == http.MethodPost):
		s.handleSaveDoc(rt, w, r)
		return true
	case sub == "docs/meta" && (r.Method == http.MethodPatch || r.Method == http.MethodPost):
		s.handlePatchDocMeta(rt, w, r)
		return true
	case sub == "docs/create" && r.Method == http.MethodPost:
		s.handleCreateDoc(rt, w, r)
		return true
	case sub == "docs/asset" && r.Method == http.MethodGet:
		s.handleDocMediaAsset(rt, w, r)
		return true
	default:
		writeError(w, http.StatusMethodNotAllowed, "unsupported docs method/path")
		return true
	}
}

func (s *Server) handleListDocs(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	pinned := q.Get("pinned") == "1" || strings.EqualFold(q.Get("pinned"), "true")
	refresh := q.Get("refresh") == "1" || strings.EqualFold(q.Get("refresh"), "true")
	res, err := rt.Docs.List(docs.ListFilter{
		Query:      q.Get("q"),
		Type:       q.Get("type"),
		Status:     q.Get("status"),
		Tag:        q.Get("tag"),
		Folder:     q.Get("folder"),
		PinnedOnly: pinned,
		Refresh:    refresh,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleGetDoc(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	relPath := strings.TrimSpace(r.URL.Query().Get("path"))
	if relPath == "" {
		writeError(w, http.StatusBadRequest, "path query parameter is required")
		return
	}
	detail, err := rt.Docs.Get(relPath)
	if err != nil {
		writeDocError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleSaveDoc(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path           string `json:"path"`
		Raw            string `json:"raw"`
		ExpectedSHA256 string `json:"expectedSha256"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if strings.TrimSpace(body.Path) == "" {
		writeError(w, http.StatusBadRequest, "path is required")
		return
	}
	detail, err := rt.Docs.Save(body.Path, body.Raw, body.ExpectedSHA256)
	if err != nil {
		writeDocError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handlePatchDocMeta(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Path           string                `json:"path"`
		ExpectedSHA256 string                `json:"expectedSha256"`
		Patch          docs.FrontmatterPatch `json:"patch"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if strings.TrimSpace(body.Path) == "" {
		writeError(w, http.StatusBadRequest, "path is required")
		return
	}
	detail, err := rt.Docs.PatchMeta(body.Path, body.Patch, body.ExpectedSHA256)
	if err != nil {
		writeDocError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleCreateDoc(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var req docs.CreateDocRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	detail, err := rt.Docs.Create(req)
	if err != nil {
		writeDocError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, detail)
}

func (s *Server) handleDocMediaAsset(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	docPath := r.URL.Query().Get("doc")
	ref := r.URL.Query().Get("ref")
	absPath, err := rt.Docs.ResolveMediaPath(docPath, ref)
	if err != nil {
		writeDocError(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, absPath)
}

func writeDocError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, docs.ErrNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, docs.ErrConflict), errors.Is(err, docs.ErrExists):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, docs.ErrReadOnly):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, docs.ErrInvalidPath), errors.Is(err, docs.ErrUnsupported):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, err.Error())
	}
}
