package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/store"
)

func (s *Server) registerBatchAndFeedRoutes() {
	s.mux.HandleFunc("/api/v1/review-batches", s.handleReviewBatchesCollection)
	s.mux.HandleFunc("/api/v1/review-batches/", s.handleReviewBatchItemOrMedia)
	s.mux.HandleFunc("/api/v1/feed", s.handleHubFeed)
	s.mux.HandleFunc("/api/feed", s.handleHubFeed)
}

func (s *Server) batchBaseURL(r *http.Request) string {
	if s.publicURL != "" {
		return s.publicURL
	}
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	host := r.Host
	if host == "" {
		host = "127.0.0.1:7860"
	}
	return scheme + "://" + host
}

func (s *Server) batchWebURL(r *http.Request, batch *store.ReviewBatch) string {
	base := s.batchBaseURL(r)
	if batch != nil && batch.Project != "" {
		return fmt.Sprintf("%s/?p=%s&tab=feed&batch=%s", base, url.QueryEscape(batch.Project), url.QueryEscape(batch.ID))
	}
	return fmt.Sprintf("%s/?tab=feed&batch=%s", base, url.QueryEscape(batch.ID))
}

func (s *Server) handleReviewBatchesCollection(w http.ResponseWriter, r *http.Request) {
	if s.batches == nil {
		writeError(w, http.StatusServiceUnavailable, "hub review batch store not initialized")
		return
	}
	switch r.Method {
	case http.MethodGet:
		project := r.URL.Query().Get("project")
		kind := r.URL.Query().Get("kind")
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		list, err := s.batches.ListBatches(project, kind, limit)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"batches": list})

	case http.MethodPost:
		s.handleCreateReviewBatch(w, r, "batch")

	default:
		writeError(w, http.StatusMethodNotAllowed, "GET or POST required")
	}
}

func (s *Server) handleHubFeed(w http.ResponseWriter, r *http.Request) {
	if s.batches == nil {
		writeError(w, http.StatusServiceUnavailable, "hub feed store not initialized")
		return
	}
	switch r.Method {
	case http.MethodGet:
		project := r.URL.Query().Get("project")
		limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
		list, err := s.batches.ListBatches(project, "", limit)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"drops": list})

	case http.MethodPost:
		s.handleCreateReviewBatch(w, r, "feed")

	default:
		writeError(w, http.StatusMethodNotAllowed, "GET or POST required")
	}
}

func (s *Server) handleCreateReviewBatch(w http.ResponseWriter, r *http.Request, defaultKind string) {
	ct := r.Header.Get("Content-Type")
	var in store.CreateBatchInput
	in.Kind = defaultKind

	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(256 << 20); err != nil {
			writeError(w, http.StatusBadRequest, "invalid multipart form: "+err.Error())
			return
		}
		in.Title = r.FormValue("title")
		in.Description = r.FormValue("description")
		if in.Description == "" {
			in.Description = r.FormValue("note")
		}
		in.Project = r.FormValue("project")
		in.Mode = r.FormValue("mode")
		if k := r.FormValue("kind"); k != "" {
			in.Kind = k
		}
		for _, field := range []string{"files", "file"} {
			for _, fh := range r.MultipartForm.File[field] {
				f, err := fh.Open()
				if err != nil {
					continue
				}
				raw, err := io.ReadAll(io.LimitReader(f, 256<<20))
				_ = f.Close()
				if err != nil {
					continue
				}
				in.Files = append(in.Files, store.BatchFileInput{
					Name:  filepath.Base(fh.Filename),
					Bytes: raw,
				})
			}
		}
	} else {
		var body struct {
			Project     string         `json:"project"`
			Kind        string         `json:"kind"`
			Title       string         `json:"title"`
			Description string         `json:"description"`
			Note        string         `json:"note"`
			Mode        string         `json:"mode"`
			Dir         string         `json:"dir"`
			Files       []string       `json:"files"`
			Metadata    map[string]any `json:"metadata"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		in.Project = body.Project
		if body.Kind != "" {
			in.Kind = body.Kind
		}
		in.Title = body.Title
		in.Description = body.Description
		if in.Description == "" {
			in.Description = body.Note
		}
		in.Mode = body.Mode
		in.SourceDir = body.Dir
		in.Metadata = body.Metadata
		for _, fp := range body.Files {
			if strings.TrimSpace(fp) != "" {
				in.Files = append(in.Files, store.BatchFileInput{
					Name: filepath.Base(fp),
					Path: fp,
				})
			}
		}
	}

	batch, err := s.batches.CreateBatch(in)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, store.ErrInvalid) {
			status = http.StatusBadRequest
		}
		writeError(w, status, err.Error())
		return
	}

	viewURL := s.batchWebURL(r, batch)
	writeJSON(w, http.StatusCreated, map[string]any{
		"ok":    true,
		"id":    batch.ID,
		"url":   viewURL,
		"batch": batch,
	})
}

func (s *Server) handleReviewBatchItemOrMedia(w http.ResponseWriter, r *http.Request) {
	if s.batches == nil {
		writeError(w, http.StatusServiceUnavailable, "hub review batch store not initialized")
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/review-batches/")
	parts := strings.Split(rest, "/")
	if len(parts) == 0 || parts[0] == "" {
		writeError(w, http.StatusNotFound, "missing batch id")
		return
	}
	batchID := parts[0]

	// GET/PUT /api/v1/review-batches/{id}
	if len(parts) == 1 {
		switch r.Method {
		case http.MethodGet:
			batch, err := s.batches.GetBatch(batchID)
			if err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					writeError(w, http.StatusNotFound, "review batch not found")
					return
				}
				writeError(w, http.StatusInternalServerError, err.Error())
				return
			}
			viewURL := s.batchWebURL(r, batch)
			writeJSON(w, http.StatusOK, map[string]any{
				"id":    batch.ID,
				"url":   viewURL,
				"batch": batch,
			})
		case http.MethodPut, http.MethodPatch:
			var body struct {
				Status string `json:"status"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
				writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
				return
			}
			if err := s.batches.UpdateBatchStatus(batchID, body.Status); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					writeError(w, http.StatusNotFound, "review batch not found")
					return
				}
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": batchID, "status": body.Status})
		default:
			writeError(w, http.StatusMethodNotAllowed, "GET or PUT required")
		}
		return
	}

	// GET /api/v1/review-batches/{id}/media/{name}
	if len(parts) >= 3 && parts[1] == "media" && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
		rel := filepath.Join(batchID, strings.Join(parts[2:], "/"))
		serveConfinedFile(w, r, s.batches.MediaDir(), rel)
		return
	}

	// PUT /api/v1/review-batches/{id}/items/{name}
	if len(parts) >= 3 && parts[1] == "items" && (r.Method == http.MethodPut || r.Method == http.MethodPost) {
		itemName, _ := url.PathUnescape(strings.Join(parts[2:], "/"))
		var body struct {
			Rating *string `json:"rating"`
			Marked *bool   `json:"marked"`
			Note   *string `json:"note"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		updated, err := s.batches.UpdateBatchItem(batchID, itemName, body.Rating, body.Marked, body.Note)
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				writeError(w, http.StatusNotFound, "batch item not found")
				return
			}
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, updated)
		return
	}

	writeError(w, http.StatusNotFound, "unknown review-batch route")
}
