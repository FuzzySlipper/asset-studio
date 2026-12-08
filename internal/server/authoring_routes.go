package server

import (
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/catalog"
	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/style"
)

func (s *Server) dispatchAuthoringRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	switch {
	case sub == "review-flags" && r.Method == http.MethodGet:
		flags := catalog.ScanReviewFlags(rt.Config.RootDir)
		writeJSON(w, http.StatusOK, map[string]any{"flags": flags})
		return true

	case sub == "review-flags/resolve" && r.Method == http.MethodPost:
		var body struct {
			SourceFile string `json:"sourceFile"`
			ID         string `json:"id"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return true
		}
		if err := catalog.ResolveReviewFlag(rt.Config.RootDir, body.SourceFile, body.ID); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return true

	case sub == "style" && r.Method == http.MethodGet:
		stylePath := rt.Config.Style
		if stylePath == "" {
			stylePath = "source/style.json"
		}
		var doc map[string]any
		exists := false
		if err := rt.PackStore.ReadJSON(stylePath, &doc); err == nil && doc != nil {
			exists = true
		}
		if doc == nil {
			doc = style.DefaultStyleTemplate(rt.Config.Project)
		}
		val := style.ValidateStyle(doc)
		snap, _ := rt.Indexer.Build()
		drift := style.AuditDrift(rt.Config, doc, snap)
		writeJSON(w, http.StatusOK, map[string]any{
			"path":       stylePath,
			"exists":     exists,
			"style":      doc,
			"validation": val,
			"drift":      drift,
		})
		return true

	case sub == "style" && (r.Method == http.MethodPut || r.Method == http.MethodPost):
		stylePath := rt.Config.Style
		if stylePath == "" {
			stylePath = "source/style.json"
		}
		var doc map[string]any
		if err := json.NewDecoder(io.LimitReader(r.Body, 2<<20)).Decode(&doc); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return true
		}
		val := style.ValidateStyle(doc)
		if !val.OK {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": strings.Join(val.Errors, "; "), "validation": val})
			return true
		}
		if err := rt.PackStore.WriteJSON(stylePath, doc, nil); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return true
		}
		snap, _ := rt.Indexer.Build()
		drift := style.AuditDrift(rt.Config, doc, snap)
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"path":       stylePath,
			"style":      doc,
			"validation": val,
			"drift":      drift,
		})
		return true

	case sub == "icons/audit" && r.Method == http.MethodGet:
		snap, err := rt.Indexer.Build()
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return true
		}
		results := make([]imgops.IconAuditResult, 0)
		for _, rec := range snap.Records {
			if rec.Category != "icons" || rec.PrimaryFile == nil || rec.PrimaryFile.Kind != "image" {
				continue
			}
			abs := rt.Config.ResolvePath(rec.PrimaryFile.Path)
			im, err := imgops.ReadPNG(abs)
			if err != nil {
				continue
			}
			results = append(results, imgops.AuditIcon(rec.PrimaryFile.Path, im))
		}
		writeJSON(w, http.StatusOK, map[string]any{"results": results})
		return true

	case sub == "portraits/states" && r.Method == http.MethodPost:
		var body struct {
			Path   string   `json:"path"`
			States []string `json:"states"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return true
		}
		if strings.TrimSpace(body.Path) == "" {
			writeError(w, http.StatusBadRequest, "path is required")
			return true
		}
		if rt.Config.IsPathReadOnly(body.Path) {
			writeError(w, http.StatusForbidden, "cannot generate portraits inside a read-only mount")
			return true
		}
		absIn := rt.Config.ResolvePath(body.Path)
		relCheck, err := filepath.Rel(rt.Config.RootDir, absIn)
		if err != nil || strings.HasPrefix(relCheck, "..") {
			writeError(w, http.StatusForbidden, "path escapes project root")
			return true
		}
		written, err := imgops.GenerateAllPortraitStates(absIn, filepath.Dir(absIn), body.States)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		rels := make([]string, 0, len(written))
		for _, p := range written {
			if rpath, err := filepath.Rel(rt.Config.RootDir, p); err == nil {
				rels = append(rels, filepath.ToSlash(rpath))
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "written": rels})
		return true
	}
	return false
}
