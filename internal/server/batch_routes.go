package server

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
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

func isAudioReviewBatch(batch *store.ReviewBatch) bool {
	return batch != nil && batch.Metadata != nil && batch.Metadata["audioReview"] != nil
}

func (s *Server) batchFeedPath(batch *store.ReviewBatch) string {
	if batch != nil && batch.Project != "" {
		return fmt.Sprintf("/?p=%s&tab=feed&batch=%s", url.QueryEscape(batch.Project), url.QueryEscape(batch.ID))
	}
	return fmt.Sprintf("/?tab=feed&batch=%s", url.QueryEscape(batch.ID))
}

func (s *Server) batchFeedURL(r *http.Request, batch *store.ReviewBatch) string {
	return s.batchBaseURL(r) + s.batchFeedPath(batch)
}

func (s *Server) batchListenURL(r *http.Request, batch *store.ReviewBatch) string {
	base := s.batchBaseURL(r)
	return fmt.Sprintf("%s/listen/%s", base, url.PathEscape(batch.ID))
}

func (s *Server) batchWebURL(r *http.Request, batch *store.ReviewBatch) string {
	if isAudioReviewBatch(batch) {
		return s.batchListenURL(r, batch)
	}
	return s.batchFeedURL(r, batch)
}

func formatSecondsParam(sec float64) string {
	if sec < 0 {
		sec = 0
	}
	s := strconv.FormatFloat(sec, 'f', 2, 64)
	s = strings.TrimRight(s, "0")
	s = strings.TrimRight(s, ".")
	if s == "" {
		return "0"
	}
	return s
}

func (s *Server) batchNoteReplayURL(r *http.Request, batch *store.ReviewBatch, n *store.ReviewBatchNote) string {
	if batch == nil || n == nil {
		return ""
	}
	u := s.batchListenURL(r, batch)
	q := url.Values{}
	if n.GroupID != "" {
		q.Set("group", n.GroupID)
	}
	if n.TakeID != "" {
		q.Set("take", n.TakeID)
	}
	q.Set("t", formatSecondsParam(n.SongTime))
	if n.LoopStart != nil && n.LoopEnd != nil && *n.LoopEnd > *n.LoopStart {
		q.Set("loop", formatSecondsParam(*n.LoopStart)+".."+formatSecondsParam(*n.LoopEnd))
	}
	if enc := q.Encode(); enc != "" {
		return u + "?" + enc
	}
	return u
}

func (s *Server) populateDefectURLs(batchID string, d *store.ReviewBatchDefect) {
	if d == nil {
		return
	}
	prefix := fmt.Sprintf("/api/v1/review-batches/%s/media/", url.PathEscape(batchID))
	if d.OverlayRel != "" {
		d.OverlayURL = prefix + d.OverlayRel
	}
	if d.BeforeRel != "" {
		d.BeforeURL = prefix + d.BeforeRel
	}
	if d.TargetMaskRel != "" {
		d.TargetMaskURL = prefix + d.TargetMaskRel
	}
	if d.SampleMaskRel != "" {
		d.SampleMaskURL = prefix + d.SampleMaskRel
	}
}

func (s *Server) audioGroupURLs(r *http.Request, batch *store.ReviewBatch) map[string]string {
	if !isAudioReviewBatch(batch) {
		return nil
	}
	ar, ok := batch.Metadata["audioReview"].(map[string]any)
	if !ok {
		return nil
	}
	rawGroups, ok := ar["groups"].([]any)
	if !ok || len(rawGroups) == 0 {
		return nil
	}
	base := s.batchListenURL(r, batch)
	out := make(map[string]string, len(rawGroups))
	for _, rg := range rawGroups {
		gm, ok := rg.(map[string]any)
		if !ok {
			continue
		}
		gid, _ := gm["id"].(string)
		if gid == "" {
			continue
		}
		q := url.Values{}
		q.Set("group", gid)
		out[gid] = base + "?" + q.Encode()
	}
	return out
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

	var cleanupDir string
	defer func() {
		if cleanupDir != "" {
			_ = os.RemoveAll(cleanupDir)
		}
	}()

	if strings.HasPrefix(ct, "multipart/form-data") {
		mr, err := r.MultipartReader()
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid multipart stream: "+err.Error())
			return
		}
		tmpDir, err := os.MkdirTemp("", "studio-batch-upload-*")
		if err != nil {
			writeError(w, http.StatusInternalServerError, "create upload temp dir: "+err.Error())
			return
		}
		cleanupDir = tmpDir

		const maxFileBytes = 512 << 20
		fileSeq := 0
		for {
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				writeError(w, http.StatusBadRequest, "read multipart stream: "+err.Error())
				return
			}
			fieldName := part.FormName()
			fileName := part.FileName()
			if fileName != "" || fieldName == "files" || fieldName == "file" {
				fileSeq++
				dstName := filepath.Base(strings.TrimSpace(fileName))
				if dstName == "" || dstName == "." || dstName == "/" {
					dstName = fmt.Sprintf("upload-%03d.bin", fileSeq)
				}
				tmpPath := filepath.Join(tmpDir, fmt.Sprintf("%03d-%s", fileSeq, dstName))
				outFile, err := os.Create(tmpPath)
				if err != nil {
					_ = part.Close()
					writeError(w, http.StatusInternalServerError, "stage uploaded file: "+err.Error())
					return
				}
				n, cpErr := io.Copy(outFile, io.LimitReader(part, maxFileBytes+1))
				closeErr := outFile.Close()
				_ = part.Close()
				if cpErr != nil {
					writeError(w, http.StatusBadRequest, "stream file "+dstName+": "+cpErr.Error())
					return
				}
				if closeErr != nil {
					writeError(w, http.StatusInternalServerError, "close staged file "+dstName+": "+closeErr.Error())
					return
				}
				if n > maxFileBytes {
					writeError(w, http.StatusRequestEntityTooLarge, "uploaded file exceeds 512 MiB limit: "+dstName)
					return
				}
				in.Files = append(in.Files, store.BatchFileInput{
					Name: dstName,
					Path: tmpPath,
				})
				continue
			}

			valBytes, readErr := io.ReadAll(io.LimitReader(part, 8<<20))
			_ = part.Close()
			if readErr != nil {
				writeError(w, http.StatusBadRequest, "read form field "+fieldName+": "+readErr.Error())
				return
			}
			val := string(valBytes)
			switch fieldName {
			case "title":
				in.Title = val
			case "description":
				in.Description = val
			case "note":
				if in.Description == "" {
					in.Description = val
				}
			case "project":
				in.Project = val
			case "mode":
				in.Mode = val
			case "kind":
				if val != "" {
					in.Kind = val
				}
			case "metadata":
				if strings.TrimSpace(val) != "" {
					var meta map[string]any
					if err := json.Unmarshal([]byte(val), &meta); err != nil {
						writeError(w, http.StatusBadRequest, "invalid metadata JSON: "+err.Error())
						return
					}
					in.Metadata = meta
				}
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
			Directory   string         `json:"directory"`
			Files       []string       `json:"files"`
			Paths       []string       `json:"paths"`
			Sender      string         `json:"sender"`
			Harness     string         `json:"harness"`
			Tags        []string       `json:"tags"`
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
		in.SourceDir = strings.TrimSpace(body.Dir)
		if in.SourceDir == "" {
			in.SourceDir = strings.TrimSpace(body.Directory)
		}
		if body.Metadata != nil {
			in.Metadata = make(map[string]any, len(body.Metadata)+3)
			for k, v := range body.Metadata {
				in.Metadata[k] = v
			}
		}
		if strings.TrimSpace(body.Sender) != "" {
			if in.Metadata == nil {
				in.Metadata = map[string]any{}
			}
			in.Metadata["sender"] = strings.TrimSpace(body.Sender)
		}
		if strings.TrimSpace(body.Harness) != "" {
			if in.Metadata == nil {
				in.Metadata = map[string]any{}
			}
			in.Metadata["harness"] = strings.TrimSpace(body.Harness)
		}
		if len(body.Tags) > 0 {
			if in.Metadata == nil {
				in.Metadata = map[string]any{}
			}
			in.Metadata["tags"] = body.Tags
		}
		rawPaths := make([]string, 0, len(body.Files)+len(body.Paths))
		rawPaths = append(rawPaths, body.Files...)
		rawPaths = append(rawPaths, body.Paths...)
		for _, fp := range rawPaths {
			fp = strings.TrimSpace(fp)
			if fp == "" {
				continue
			}
			if st, err := os.Stat(fp); err == nil && st.IsDir() {
				if entries, err := os.ReadDir(fp); err == nil {
					sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
					for _, de := range entries {
						if de.IsDir() || strings.HasPrefix(de.Name(), ".") {
							continue
						}
						in.Files = append(in.Files, store.BatchFileInput{
							Name: de.Name(),
							Path: filepath.Join(fp, de.Name()),
						})
					}
				}
				continue
			}
			in.Files = append(in.Files, store.BatchFileInput{
				Name: filepath.Base(fp),
				Path: fp,
			})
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
	feedPath := s.batchFeedPath(batch)
	respPayload := map[string]any{
		"ok":       true,
		"id":       batch.ID,
		"url":      viewURL,
		"feedUrl":  s.batchFeedURL(r, batch),
		"feedPath": feedPath,
		"batch":    batch,
		"entry":    batch,
	}
	if isAudioReviewBatch(batch) {
		respPayload["listenUrl"] = s.batchListenURL(r, batch)
		if gUrls := s.audioGroupURLs(r, batch); len(gUrls) > 0 {
			respPayload["groupUrls"] = gUrls
		}
	}
	writeJSON(w, http.StatusCreated, respPayload)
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
			for i := range batch.Notes {
				batch.Notes[i].ReplayURL = s.batchNoteReplayURL(r, batch, &batch.Notes[i])
			}
			for i := range batch.Defects {
				s.populateDefectURLs(batch.ID, &batch.Defects[i])
			}
			viewURL := s.batchWebURL(r, batch)
			respPayload := map[string]any{
				"id":      batch.ID,
				"url":     viewURL,
				"feedUrl": s.batchFeedURL(r, batch),
				"batch":   batch,
			}
			if isAudioReviewBatch(batch) {
				respPayload["listenUrl"] = s.batchListenURL(r, batch)
				if gUrls := s.audioGroupURLs(r, batch); len(gUrls) > 0 {
					respPayload["groupUrls"] = gUrls
				}
			}
			writeJSON(w, http.StatusOK, respPayload)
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

	// GET/POST /api/v1/review-batches/{id}/notes
	if len(parts) == 2 && parts[1] == "notes" {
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
			for i := range batch.Notes {
				batch.Notes[i].ReplayURL = s.batchNoteReplayURL(r, batch, &batch.Notes[i])
			}
			writeJSON(w, http.StatusOK, map[string]any{"notes": batch.Notes})
		case http.MethodPost:
			var body struct {
				GroupID   string   `json:"groupId"`
				TakeID    string   `json:"takeId"`
				ItemName  string   `json:"itemName"`
				SongTime  float64  `json:"songTime"`
				LoopStart *float64 `json:"loopStart"`
				LoopEnd   *float64 `json:"loopEnd"`
				Text      string   `json:"text"`
				Author    string   `json:"author"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&body); err != nil {
				writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
				return
			}
			note, err := s.batches.AddBatchNote(batchID, store.CreateBatchNoteInput{
				GroupID:   body.GroupID,
				TakeID:    body.TakeID,
				ItemName:  body.ItemName,
				SongTime:  body.SongTime,
				LoopStart: body.LoopStart,
				LoopEnd:   body.LoopEnd,
				Text:      body.Text,
				Author:    body.Author,
			})
			if err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					writeError(w, http.StatusNotFound, "review batch not found")
					return
				}
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			if batch, bErr := s.batches.GetBatch(batchID); bErr == nil {
				note.ReplayURL = s.batchNoteReplayURL(r, batch, note)
			}
			writeJSON(w, http.StatusCreated, note)
		default:
			writeError(w, http.StatusMethodNotAllowed, "GET or POST required")
		}
		return
	}

	// DELETE /api/v1/review-batches/{id}/notes/{noteId}
	if len(parts) == 3 && parts[1] == "notes" && r.Method == http.MethodDelete {
		noteID, _ := url.PathUnescape(parts[2])
		if err := s.batches.DeleteBatchNote(batchID, noteID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				writeError(w, http.StatusNotFound, "batch note not found")
				return
			}
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": noteID})
		return
	}

	// GET/POST /api/v1/review-batches/{id}/defects
	if len(parts) == 2 && parts[1] == "defects" {
		switch r.Method {
		case http.MethodGet:
			list, err := s.batches.ListBatchDefects(batchID)
			if err != nil {
				writeError(w, http.StatusInternalServerError, err.Error())
				return
			}
			for i := range list {
				s.populateDefectURLs(batchID, &list[i])
			}
			writeJSON(w, http.StatusOK, map[string]any{"defects": list})
		case http.MethodPost:
			var raw map[string]any
			if err := json.NewDecoder(io.LimitReader(r.Body, 24<<20)).Decode(&raw); err != nil {
				writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
				return
			}
			strField := func(k string) string {
				if v, ok := raw[k].(string); ok {
					return v
				}
				return ""
			}
			itemName := strField("itemName")
			if itemName == "" {
				itemName = strField("title")
			}
			defect, err := s.batches.AddBatchDefect(batchID, store.CreateBatchDefectInput{
				ItemName:      itemName,
				Kind:          strField("kind"),
				Note:          strField("note"),
				Payload:       raw,
				OverlayPNG:    strField("overlayPng"),
				BeforePNG:     strField("beforePng"),
				TargetMaskPNG: strField("targetMaskPng"),
				SampleMaskPNG: strField("sampleMaskPng"),
			})
			if err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					writeError(w, http.StatusNotFound, "review batch not found")
					return
				}
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			s.populateDefectURLs(batchID, defect)
			writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "defect": defect, "ticket": defect})
		default:
			writeError(w, http.StatusMethodNotAllowed, "GET or POST required")
		}
		return
	}

	// PATCH/PUT/DELETE /api/v1/review-batches/{id}/defects/{defectId}
	if len(parts) == 3 && parts[1] == "defects" {
		defectID, _ := url.PathUnescape(parts[2])
		switch r.Method {
		case http.MethodPatch, http.MethodPut:
			var body struct {
				Status string `json:"status"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
				writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
				return
			}
			if err := s.batches.UpdateBatchDefectStatus(batchID, defectID, body.Status); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					writeError(w, http.StatusNotFound, "batch defect not found")
					return
				}
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": defectID, "status": body.Status})
		case http.MethodDelete:
			if err := s.batches.DeleteBatchDefect(batchID, defectID); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					writeError(w, http.StatusNotFound, "batch defect not found")
					return
				}
				writeError(w, http.StatusInternalServerError, err.Error())
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": defectID})
		default:
			writeError(w, http.StatusMethodNotAllowed, "PATCH, PUT, or DELETE required")
		}
		return
	}

	writeError(w, http.StatusNotFound, "unknown review-batch route")
}
