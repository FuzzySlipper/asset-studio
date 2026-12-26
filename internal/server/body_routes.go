package server

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"slices"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/bodylibrary"
)

// The study is an optional, self-contained authoring asset shared between
// projects. A HEAD request lets the editor hide the link until installed.
func (s *Server) handleFaceStudy(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, filepath.Join(bodylibrary.PackDir(s.repoRoot), "face-study.html"))
}

// The installed study streams the selected frame and skin. Body packs are
// compressed binary inputs and must reach the browser without HTTP decoding.
func (s *Server) handleFaceStudyData(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/face-study-data/")
	dir := "inputs"
	if strings.HasSuffix(name, ".jpg") {
		dir = "skin"
	} else if name == "speech-v4.onnx" || name == "speech-ort.wasm" ||
		strings.HasSuffix(name, ".primary.gz") || strings.HasSuffix(name, ".physique.gz") {
		w.Header().Set("Content-Type", "application/octet-stream")
	} else {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	http.ServeFile(w, r, filepath.Join(bodylibrary.PackDir(s.repoRoot), dir, filepath.Base(name)))
}

// Project consumers get only approved bodies. The editor explicitly requests
// the full catalog when curating the selection or authoring a new body.
func (s *Server) handleBodies(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) {
	lib, err := bodylibrary.Open(s.repoRoot, rt.Config.RootDir)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	pack := bodylibrary.PackDir(s.repoRoot)
	switch {
	case r.Method == "GET" && (sub == "" || sub == "/catalog"):
		writeJSON(w, 200, lib.List(sub == "/catalog"))
		return
	case r.Method == "PUT" && sub == "/approved":
		var edit struct {
			Keys []string `json:"keys"`
		}
		if err = json.NewDecoder(r.Body).Decode(&edit); err != nil || edit.Keys == nil {
			writeError(w, 400, "Supply a keys array to set the approved bodies")
			return
		}
		err = lib.Change("select", edit.Keys)
	case r.Method == "POST" && sub == "/save":
		var req bodylibrary.SaveRequest
		if err = json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeError(w, 400, err.Error())
			return
		}
		_, err = lib.Save(req)
	case r.Method == "GET" && sub == "/custom-cards":
		cards, err := lib.CustomCards(r.Context())
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, cards)
		return
	case r.Method == "GET" && strings.HasPrefix(sub, "/cards/"):
		b, err := lib.Lookup(strings.TrimPrefix(sub, "/cards/"))
		if err != nil || b.Custom {
			http.NotFound(w, r)
			return
		}
		http.ServeFile(w, r, filepath.Join(pack, "cards", b.Key+".png"))
		return
	case r.Method == "GET" && strings.HasPrefix(sub, "/frames/"):
		id, part, _ := strings.Cut(strings.TrimPrefix(sub, "/frames/"), "/")
		if !slices.Contains(lib.Frames, id) || (part != "primary" && part != "physique") {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		http.ServeFile(w, r, filepath.Join(pack, "inputs", id+"."+part+".gz"))
		return
	default:
		http.NotFound(w, r)
		return
	}
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, lib.List(true))
}
