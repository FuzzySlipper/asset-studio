package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/docs"
	"github.com/FuzzySlipper/asset-studio/internal/store"
)

type docDetailResponse struct {
	*docs.DocDetail
	LinkedTasks     []store.TaskSummary    `json:"linkedTasks,omitempty"`
	GeneratedImages []enrichedImageGenLink `json:"generatedImages,omitempty"`
}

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
	case sub == "docs/grep" && r.Method == http.MethodGet:
		s.handleGrepDocs(rt, w, r)
		return true
	case sub == "docs/lint" && r.Method == http.MethodGet:
		s.handleLintDocs(rt, w, r)
		return true
	case sub == "docs/taxonomy" && r.Method == http.MethodGet:
		s.handleDocsTaxonomy(rt, w, r)
		return true
	case sub == "docs/link-mention" && r.Method == http.MethodPost:
		s.handleLinkMention(rt, w, r)
		return true
	case sub == "docs/edit" && r.Method == http.MethodPost:
		s.handleEditDoc(rt, w, r)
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
	exactTopic := q.Get("exactTopic") == "1" || strings.EqualFold(q.Get("exactTopic"), "true")
	res, err := rt.Docs.List(docs.ListFilter{
		Query:      q.Get("q"),
		Type:       q.Get("type"),
		Status:     q.Get("status"),
		Topic:      q.Get("topic"),
		ExactTopic: exactTopic,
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
	q := r.URL.Query()
	ref := strings.TrimSpace(q.Get("path"))
	if ref == "" {
		ref = strings.TrimSpace(q.Get("id"))
	}
	if ref == "" {
		ref = strings.TrimSpace(q.Get("ref"))
	}
	if ref == "" {
		writeError(w, http.StatusBadRequest, "path, id, or ref query parameter is required")
		return
	}
	if sec := strings.TrimSpace(q.Get("section")); sec != "" {
		res, err := rt.Docs.GetSection(ref, sec)
		if err != nil {
			writeDocError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
		return
	}
	detail, err := rt.Docs.Get(ref)
	if err != nil {
		writeDocError(w, err)
		return
	}
	if q.Get("contentOnly") == "1" || strings.EqualFold(q.Get("contentOnly"), "true") {
		writeJSON(w, http.StatusOK, map[string]any{
			"path":    detail.Path,
			"id":      detail.ID,
			"title":   detail.Title,
			"sha256":  detail.SHA256,
			"content": detail.Raw,
		})
		return
	}
	writeJSON(w, http.StatusOK, s.enrichDocDetail(rt, detail))
}

func (s *Server) handleGrepDocs(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	pattern := q.Get("pattern")
	if pattern == "" {
		pattern = q.Get("q")
	}
	if pattern == "" {
		writeError(w, http.StatusBadRequest, "pattern query parameter is required")
		return
	}
	parseInt := func(key string, def int) int {
		if raw := strings.TrimSpace(q.Get(key)); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil {
				return n
			}
		}
		return def
	}
	res, err := rt.Docs.Grep(docs.GrepOptions{
		Pattern:       pattern,
		Regex:         q.Get("regex") == "1" || strings.EqualFold(q.Get("regex"), "true"),
		CaseSensitive: q.Get("case") == "1" || strings.EqualFold(q.Get("case"), "true"),
		Context:       parseInt("context", 2),
		Limit:         parseInt("limit", 50),
		PerFile:       parseInt("perFile", 10),
		Path:          q.Get("path"),
		Folder:        q.Get("folder"),
		Topic:         q.Get("topic"),
	})
	if err != nil {
		writeDocError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleLintDocs(rt *ProjectRuntime, w http.ResponseWriter, _ *http.Request) {
	report, err := rt.Docs.Lint()
	if err != nil {
		writeDocError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, report)
}

func (s *Server) handleDocsTaxonomy(rt *ProjectRuntime, w http.ResponseWriter, _ *http.Request) {
	report, err := rt.Docs.TaxonomyReport()
	if err != nil {
		writeDocError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, report)
}

func (s *Server) handleEditDoc(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var req docs.EditDocRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if strings.TrimSpace(req.Path) == "" || req.Find == "" {
		writeError(w, http.StatusBadRequest, "path and find are required")
		return
	}
	detail, err := rt.Docs.Edit(req)
	if err != nil {
		writeDocError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.enrichDocDetail(rt, detail))
}

func (s *Server) handleLinkMention(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		SourcePath  string `json:"sourcePath"`
		Target      string `json:"target"`
		MatchedTerm string `json:"matchedTerm"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if strings.TrimSpace(body.SourcePath) == "" || strings.TrimSpace(body.Target) == "" {
		writeError(w, http.StatusBadRequest, "sourcePath and target are required")
		return
	}
	detail, err := rt.Docs.LinkMention(body.SourcePath, body.Target, body.MatchedTerm)
	if err != nil {
		writeDocError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.enrichDocDetail(rt, detail))
}

func (s *Server) enrichDocDetail(rt *ProjectRuntime, detail *docs.DocDetail) docDetailResponse {
	resp := docDetailResponse{DocDetail: detail}
	if rt == nil || rt.Store == nil || detail == nil {
		return resp
	}
	if tasksEnabledFor(rt.Config) {
		seen := map[int64]bool{}
		appendMatches := func(kind, ref string) {
			if strings.TrimSpace(ref) == "" {
				return
			}
			tasks, _, err := rt.Store.ListTasks(store.TaskFilter{
				TargetKind:      kind,
				TargetRef:       ref,
				IncludeTerminal: true,
			})
			if err != nil {
				return
			}
			for _, t := range tasks {
				if seen[t.ID] {
					continue
				}
				seen[t.ID] = true
				resp.LinkedTasks = append(resp.LinkedTasks, t)
			}
		}
		appendMatches("doc", detail.Path)
		if detail.ID != "" {
			appendMatches("concept", detail.ID)
		}
	}

	// Reverse-lookup Image Gen outputs tied to this canonical concept or its declared assets
	seenLinks := map[string]bool{}
	var rawLinks []store.ImageGenLink
	addLinks := func(list []store.ImageGenLink) {
		for _, l := range list {
			if seenLinks[l.ID] {
				continue
			}
			seenLinks[l.ID] = true
			rawLinks = append(rawLinks, l)
		}
	}
	if detail.ID != "" {
		if list, err := rt.Store.ListImageGenLinks(store.ImageGenLinkFilter{ConceptRef: detail.ID, Limit: 40}); err == nil {
			addLinks(list)
		}
	}
	if detail.Path != "" {
		if list, err := rt.Store.ListImageGenLinks(store.ImageGenLinkFilter{ConceptRef: detail.Path, Limit: 40}); err == nil {
			addLinks(list)
		}
	}
	for _, assetID := range detail.Assets {
		if list, err := rt.Store.ListImageGenLinks(store.ImageGenLinkFilter{TargetKind: "catalog_asset", TargetRef: assetID, Limit: 10}); err == nil {
			addLinks(list)
		}
	}
	if len(rawLinks) > 0 {
		snap, _ := rt.Indexer.Build()
		resp.GeneratedImages = make([]enrichedImageGenLink, 0, len(rawLinks))
		for _, l := range rawLinks {
			resp.GeneratedImages = append(resp.GeneratedImages, s.enrichImageGenLink(rt, l, snap))
		}
	}
	return resp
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
	writeJSON(w, http.StatusOK, s.enrichDocDetail(rt, detail))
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
	writeJSON(w, http.StatusOK, s.enrichDocDetail(rt, detail))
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
	writeJSON(w, http.StatusCreated, s.enrichDocDetail(rt, detail))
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
	case errors.Is(err, docs.ErrNotFound), errors.Is(err, docs.ErrSectionNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, docs.ErrConflict), errors.Is(err, docs.ErrExists):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, docs.ErrReadOnly):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, docs.ErrInvalidPath), errors.Is(err, docs.ErrUnsupported), errors.Is(err, docs.ErrFindNotFound):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, err.Error())
	}
}
