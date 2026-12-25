package server

import (
	"encoding/json"
	"net/http"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// Settle an unsaved editor pose for a browser without WebGPU, without touching any project file. The
// scene goes to the Node worker as sent, and carries the complete skin with its hidden triangles.
func (s *Server) handleNedoSettle(w http.ResponseWriter, r *http.Request) {
	var scene map[string]any
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<20)).Decode(&scene); err != nil {
		writeError(w, 400, "NeDO needs the current mesh and parts: "+err.Error())
		return
	}
	worker := nodeworker.New(s.repoRoot)
	defer func() { _ = worker.Close() }()
	var result json.RawMessage
	if err := worker.Call(r.Context(), "parahuman.settle_cloth", scene, &result); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, result)
}
