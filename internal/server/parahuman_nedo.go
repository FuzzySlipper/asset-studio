package server

import (
	"bytes"
	"encoding/binary"
	"io"
	"net/http"
	"os"
	"path/filepath"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/clothdrape"
)

// Settle an unsaved editor pose without modifying any project files. The
// uploaded proxy contains a complete body.skin, including the hidden triangles.
func (s *Server) handleNedoSettle(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(16 << 20); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	defer r.MultipartForm.RemoveAll()
	dir, err := os.MkdirTemp("", "studio-nedo-")
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	defer os.RemoveAll(dir)
	proxy := filepath.Join(dir, clothdrape.ProxyFile)
	if err := os.MkdirAll(filepath.Dir(proxy), 0755); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	for key, file := range map[string]string{"mesh": proxy, "parts": filepath.Join(dir, clothdrape.PartsFile)} {
		f, _, err := r.FormFile(key)
		if err != nil {
			writeError(w, 400, "NeDO needs the current mesh and parts")
			return
		}
		data, err := io.ReadAll(f)
		f.Close()
		if err == nil {
			err = os.WriteFile(file, data, 0644)
		}
		if err != nil {
			writeError(w, 500, err.Error())
			return
		}
	}
	report, err := clothdrape.Run(r.Context(), clothdrape.Config{
		RepoRoot: s.repoRoot, AssetDir: dir, Fabric: r.FormValue("fabric"), NoCollider: true, NoProof: true,
	}, func(float64, string) {})
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	if report["skipped"] == true || report["ok"] != true {
		writeError(w, 422, "NeDO did not settle any clothing")
		return
	}
	mesh, err := glb.ReadMeshFile(proxy)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	var pos bytes.Buffer
	if err := binary.Write(&pos, binary.LittleEndian, mesh.Positions); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	for _, k := range []string{"outGlb", "backupGlb", "proofOut"} {
		delete(report, k)
	}
	writeJSON(w, 200, map[string]any{"positions": pos.Bytes(), "report": report})
}
