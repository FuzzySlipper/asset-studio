package server

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/fxworkspace"
)

func (s *Server) dispatchFxRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	if sub != "fx" && !strings.HasPrefix(sub, "fx/") {
		return false
	}

	switch {
	case sub == "fx/list" && r.Method == http.MethodGet:
		s.handleFxList(rt, w)
	case sub == "fx/show" && r.Method == http.MethodGet:
		s.handleFxShow(rt, w, r)
	case sub == "fx/file" && r.Method == http.MethodGet:
		s.handleFxFile(rt, w, r)
	case sub == "fx/validate" && r.Method == http.MethodGet:
		s.handleFxValidate(rt, w, r)
	case sub == "fx/new" && r.Method == http.MethodPost:
		s.handleFxNew(rt, w, r)
	case sub == "fx/save" && r.Method == http.MethodPost:
		s.handleFxSave(rt, w, r)
	case sub == "fx/export" && r.Method == http.MethodPost:
		s.handleFxExport(rt, w, r)
	case sub == "fx/rebuild" && r.Method == http.MethodPost:
		s.handleFxRebuild(rt, w)
	case sub == "fx/flags" && r.Method == http.MethodPost:
		s.handleFxFlags(rt, w, r)
	case sub == "fx/draft-pick" && r.Method == http.MethodPost:
		s.handleFxDraftPick(rt, w, r)
	default:
		writeError(w, http.StatusNotFound, "unknown fx endpoint "+r.Method+" "+sub)
	}
	return true
}

func (s *Server) handleFxList(rt *ProjectRuntime, w http.ResponseWriter) {
	workspaces, err := fxworkspace.Discover(rt.Config.RootDir, rt.Config.Project)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":            true,
		"defaultModule": rt.Config.Project,
		"templates":     fxworkspace.Templates,
		"flagTags":      fxworkspace.StandardFlagTags,
		"workspaces":    workspaces,
	})
}

func (s *Server) handleFxShow(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeError(w, http.StatusBadRequest, "query parameter 'id' is required")
		return
	}
	detail, err := fxworkspace.Load(rt.Config.RootDir, rt.Config.Project, id)
	if err != nil {
		if os.IsNotExist(err) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "detail": detail})
}

func (s *Server) handleFxFile(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	rel := strings.TrimSpace(r.URL.Query().Get("file"))
	if rel == "" {
		rel = strings.TrimSpace(r.URL.Query().Get("path"))
	}
	if id == "" || rel == "" {
		writeError(w, http.StatusBadRequest, "query parameters 'id' and 'file' are required")
		return
	}
	absPath, err := fxworkspace.ResolveWorkspaceFile(rt.Config.RootDir, id, rel)
	if err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}
	if _, statErr := os.Stat(absPath); statErr != nil {
		http.NotFound(w, r)
		return
	}
	http.ServeFile(w, r, absPath)
}

func (s *Server) handleFxValidate(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	results, err := fxworkspace.Validate(rt.Config.RootDir, rt.Config.Project, id)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	allOK := true
	for _, res := range results {
		if !res.OK {
			allOK = false
			break
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           allOK,
		"checkedCount": len(results),
		"results":      results,
	})
}

func (s *Server) handleFxNew(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID         string `json:"id"`
		Template   string `json:"template"`
		TargetFile string `json:"targetFile"`
		Name       string `json:"name"`
		Overwrite  bool   `json:"overwrite"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	detail, err := fxworkspace.Create(rt.Config.RootDir, rt.Config.Project, body.ID, body.Template, body.TargetFile, body.Name, body.Overwrite)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "detail": detail})
}

func (s *Server) handleFxSave(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID string         `json:"id"`
		FX map[string]any `json:"fx"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	detail, err := fxworkspace.SaveFX(rt.Config.RootDir, rt.Config.Project, body.ID, body.FX)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "detail": detail})
}

func (s *Server) handleFxExport(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID         string `json:"id"`
		TargetFile string `json:"targetFile"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	res, err := fxworkspace.Export(rt.Config.RootDir, rt.Config.Project, body.ID, body.TargetFile)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	detail, _ := fxworkspace.Load(rt.Config.RootDir, rt.Config.Project, body.ID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "exported": res, "detail": detail})
}

func (s *Server) handleFxRebuild(rt *ProjectRuntime, w http.ResponseWriter) {
	results, err := fxworkspace.RebuildAll(rt.Config.RootDir, rt.Config.Project)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "count": len(results), "exported": results})
}

func (s *Server) handleFxFlags(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID         string `json:"id"`
		Action     string `json:"action"`
		Tag        string `json:"tag"`
		Note       string `json:"note"`
		Author     string `json:"author"`
		FlagID     string `json:"flagId"`
		Resolution string `json:"resolution"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	var (
		flag fxworkspace.ReviewFlag
		err  error
	)
	if strings.EqualFold(body.Action, "resolve") {
		flag, err = fxworkspace.ResolveFlag(rt.Config.RootDir, body.ID, body.FlagID, body.Resolution)
	} else {
		flag, err = fxworkspace.AddFlag(rt.Config.RootDir, body.ID, body.Tag, body.Note, body.Author)
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	detail, _ := fxworkspace.Load(rt.Config.RootDir, rt.Config.Project, body.ID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "flag": flag, "detail": detail})
}

func (s *Server) handleFxDraftPick(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID      string `json:"id"`
		DraftID string `json:"draftId"`
		Note    string `json:"note"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	gen, err := fxworkspace.PickDraft(rt.Config.RootDir, body.ID, body.DraftID, body.Note)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	detail, _ := fxworkspace.Load(rt.Config.RootDir, rt.Config.Project, body.ID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "generation": gen, "detail": detail})
}
