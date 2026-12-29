package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/packstore"
	"github.com/FuzzySlipper/asset-studio/internal/voxelexport"
	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

// VoxelKitPreset is the plugin preset whose `config.files` the Voxel Lab may read and write.
const VoxelKitPreset = "voxel-kit"

const maxVoxelKitBody = 32 << 20

// voxelKitSaves is held from checking that nobody changed a file until it is written.
var voxelKitSaves sync.Mutex

type voxelExportRecord struct {
	exportedSig      string
	dirtySinceExport bool
}

var (
	voxelExportStateMu sync.Mutex
	voxelExportState   = map[string]voxelExportRecord{}
	// voxelMakePropSet defaults to voxelexport.MakePropSet and can be overridden in tests.
	voxelMakePropSet = voxelexport.MakePropSet
)

type voxelKitFileRef struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Path  string `json:"path"`
	// Surfaces is a file with the surface set, from the root of the project, where the file's own names do not lead to it.
	Surfaces string `json:"surfaces,omitempty"`
	// Export is the folder of the module that the file's prop sets are written to for the game, from the root of the
	// project. Without it the lab cannot write them.
	Export string `json:"export,omitempty"`
	// ExportOnSave optionally enables automatic export-prop-set right after Ctrl+S in Voxel Lab.
	ExportOnSave bool `json:"exportOnSave,omitempty"`
}

type voxelKitFileText struct {
	Path     string `json:"path"` // relative to the project
	Text     string `json:"text"`
	SHA256   string `json:"sha256,omitempty"`   // of the text on disk; a save names the one it started from
	ReadOnly bool   `json:"readonly,omitempty"` // read for its surfaces, and not written from here
}

type voxelKitTexture struct {
	Path    string `json:"path"` // relative to the project
	Nearest bool   `json:"nearest"`
}

// voxelKitFiles are the files a plugin declares: `"files": ["a.json", {"id": "b", "label": "B", "path": "b.json",
// "surfaces": "art/set.json", "export": "art"}]`.
func voxelKitFiles(plugin config.PluginConfig) []voxelKitFileRef {
	declared, _ := plugin.Config["files"].([]any)
	refs := make([]voxelKitFileRef, 0, len(declared))
	taken := map[string]bool{}
	for _, item := range declared {
		var ref voxelKitFileRef
		switch file := item.(type) {
		case string:
			ref.Path = file
		case map[string]any:
			ref.ID, _ = file["id"].(string)
			ref.Label, _ = file["label"].(string)
			ref.Path, _ = file["path"].(string)
			ref.Surfaces, _ = file["surfaces"].(string)
			if folder, _ := file["export"].(string); strings.TrimSpace(folder) != "" {
				ref.Export = filepath.ToSlash(filepath.Clean(strings.TrimSpace(folder)))
			}
			if onSave, ok := file["export_on_save"].(bool); ok {
				ref.ExportOnSave = onSave
			} else if onSave, ok := file["exportOnSave"].(bool); ok {
				ref.ExportOnSave = onSave
			}
		}
		if ref.Path = strings.TrimSpace(ref.Path); ref.Path == "" {
			continue
		}
		ref.Path = filepath.ToSlash(filepath.Clean(ref.Path))
		if ref.ID == "" {
			ref.ID = strings.TrimSuffix(filepath.Base(ref.Path), filepath.Ext(ref.Path))
		}
		// An id is one part of a URL, and two files may well have the same name.
		ref.ID = strings.ReplaceAll(ref.ID, "/", "-")
		for base, n := ref.ID, 2; taken[ref.ID]; n++ {
			ref.ID = fmt.Sprintf("%s-%d", base, n)
		}
		taken[ref.ID] = true
		if ref.Label == "" {
			ref.Label = ref.ID
		}
		refs = append(refs, ref)
	}
	return refs
}

// dispatchVoxelKitRoutes serves `voxel-kit/<plugin>` (its files), and under `voxel-kit/<plugin>/<file>` GET, PUT, GET
// `images` and `prefabs`, and POST `validate` and `export`.
func (s *Server) dispatchVoxelKitRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	rest, ours := strings.CutPrefix(sub, "voxel-kit/")
	if !ours {
		return false
	}
	parts := strings.Split(rest, "/")
	plugin, ok := rt.Plugins.PluginByID(parts[0])
	if !ok || !strings.EqualFold(strings.TrimSpace(plugin.Preset), VoxelKitPreset) {
		writeError(w, http.StatusNotFound, fmt.Sprintf("no plugin %q with the preset %q", parts[0], VoxelKitPreset))
		return true
	}
	files := voxelKitFiles(plugin)
	if len(parts) == 1 && r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, map[string]any{"files": files})
		return true
	}
	if len(parts) < 2 {
		writeError(w, http.StatusMethodNotAllowed, "GET only")
		return true
	}
	var ref *voxelKitFileRef
	for i := range files {
		if files[i].ID == parts[1] {
			ref = &files[i]
			break
		}
	}
	if ref == nil {
		writeError(w, http.StatusNotFound, fmt.Sprintf("plugin %q declares no file %q", plugin.ID, parts[1]))
		return true
	}
	switch {
	case len(parts) == 2 && r.Method == http.MethodGet:
		s.handleGetVoxelKit(rt, *ref, w, r)
	case len(parts) == 2 && r.Method == http.MethodPut:
		s.handleSaveVoxelKit(rt, *ref, w, r)
	case len(parts) == 3 && parts[2] == "images" && r.Method == http.MethodGet:
		handleVoxelKitImages(rt, *ref, w)
	case len(parts) == 3 && parts[2] == "prefabs" && r.Method == http.MethodGet:
		handleVoxelKitPrefabs(rt, *ref, w, r)
	case len(parts) == 3 && parts[2] == "validate" && r.Method == http.MethodPost:
		s.handleValidateVoxelKit(rt, *ref, w, r)
	case len(parts) == 3 && parts[2] == "export" && r.Method == http.MethodPost:
		s.handleExportVoxelProps(rt, *ref, w, r)
	default:
		writeError(w, http.StatusMethodNotAllowed, "GET or PUT a file, GET its images or prefabs, or POST to its validate or export")
	}
	return true
}

// readVoxelKit reads a declared file with what its kits use, with texts of the lab's in place of those on disk.
func readVoxelKit(rt *ProjectRuntime, ref voxelKitFileRef, texts []voxelKitFileText) (*voxelkit.Document, error) {
	raw, err := rt.PackStore.ReadRaw(ref.Path) // which also keeps the path inside the project
	if errors.Is(err, fs.ErrNotExist) && ref.Surfaces != "" {
		raw, err = nil, nil // a file of models that is still to be made; the first save writes it
	}
	if err != nil {
		return nil, err
	}
	root, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		return nil, err
	}
	abs := func(rel string) string { return filepath.Join(root, filepath.FromSlash(rel)) }
	main := voxelkit.File{Path: abs(ref.Path), Text: raw}
	if raw == nil {
		main.Text = []byte("[]\n")
	}
	var others []voxelkit.File
	for _, given := range texts {
		if given.Path == ref.Path {
			main.Text = []byte(given.Text)
		} else {
			others = append(others, voxelkit.File{Path: abs(given.Path), Text: []byte(given.Text)})
		}
	}
	options := voxelkit.Options{Others: others, Root: root}
	if ref.Surfaces != "" {
		options.Surfaces = abs(ref.Surfaces)
	}
	return voxelkit.ReadWith(main, options)
}

func projectRelative(rt *ProjectRuntime, abs string) (string, bool) {
	root, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		return "", false
	}
	rel, err := filepath.Rel(root, abs)
	if err != nil || !filepath.IsLocal(rel) {
		return "", false
	}
	return filepath.ToSlash(rel), true
}

func voxelKitReport(rt *ProjectRuntime, doc *voxelkit.Document) voxelkit.Report {
	report := doc.Validate()
	for _, found := range [][]voxelkit.Problem{report.Problems, report.Warnings} {
		for i := range found {
			if rel, ok := projectRelative(rt, found[i].File); ok {
				found[i].File = rel
			}
		}
	}
	return report
}

func voxelKitWriteStatus(rt *ProjectRuntime, doc *voxelkit.Document, allowMainEdit bool) (writable bool, reason string, mainGuard bool) {
	mainGuard = rt.Config.Worktrees != nil && rt.Config.Worktrees.Enabled && !rt.IsWorktree
	if mainGuard && !allowMainEdit {
		return false, "Shared main checkout is read-only by default; switch to a worktree (&wt=) to edit or unlock main editing", mainGuard
	}
	if rel, ok := projectRelative(rt, doc.Files[0].Path); !ok || rt.PackStore.IsReadOnlyPath(rel) {
		return false, "This file is in a read-only mount", mainGuard
	}
	return true, "", mainGuard
}

func writeVoxelKitError(w http.ResponseWriter, err error) {
	status := http.StatusUnprocessableEntity
	switch {
	case errors.Is(err, fs.ErrNotExist):
		status = http.StatusNotFound
	case errors.Is(err, packstore.ErrReadOnly):
		status = http.StatusForbidden
	}
	writeError(w, status, err.Error())
}

func (s *Server) handleGetVoxelKit(rt *ProjectRuntime, ref voxelKitFileRef, w http.ResponseWriter, r *http.Request) {
	doc, err := readVoxelKit(rt, ref, nil)
	if err != nil {
		writeVoxelKitError(w, err)
		return
	}
	files := make([]voxelKitFileText, 0, len(doc.Files))
	for _, file := range doc.Files {
		if rel, ok := projectRelative(rt, file.Path); ok {
			files = append(files, voxelKitFileText{
				Path: rel, Text: string(file.Text), SHA256: file.SHA256(),
				ReadOnly: file.Away || rt.PackStore.IsReadOnlyPath(rel),
			})
		}
	}
	textures := map[string]voxelKitTexture{}
	for id, texture := range doc.Textures {
		if rel, ok := projectRelative(rt, texture.Path); ok {
			textures[id] = voxelKitTexture{Path: rel, Nearest: texture.Nearest}
		}
	}
	writable, reason, mainGuard := voxelKitWriteStatus(rt, doc, allowMainEditFromRequest(r))
	resp := map[string]any{
		"file":              ref,
		"files":             files,
		"module":            doc.Module,
		"textures":          textures,
		"report":            voxelKitReport(rt, doc),
		"writable":          writable,
		"writeReason":       reason,
		"mainCheckoutGuard": mainGuard,
	}
	if needed := voxelKitExportNeeded(rt, ref, doc); len(needed) > 0 {
		resp["exportNeeded"] = needed
	}
	writeJSON(w, http.StatusOK, resp)
}

func voxelExportKey(root, refPath, setID string) string {
	return root + "\x00" + refPath + "\x00" + setID
}

// voxelKitSourceSignature computes a stable hash of the editable source files and model picture assets.
func voxelKitSourceSignature(doc *voxelkit.Document) string {
	h := sha256.New()
	for _, f := range doc.Files {
		if f.Away {
			continue
		}
		_, _ = h.Write([]byte(f.Path))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write(f.Text)
		_, _ = h.Write([]byte{0})
	}
	pics := doc.PictureImages()
	keys := make([]string, 0, len(pics))
	for k := range pics {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		p := pics[k]
		if info, err := os.Stat(p); err == nil {
			_, _ = fmt.Fprintf(h, "%s:%d:%d\x00", k, info.Size(), info.ModTime().UnixNano())
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func voxelKitNewestSourceModTime(doc *voxelkit.Document) time.Time {
	var newest time.Time
	for _, f := range doc.Files {
		if f.Away {
			continue
		}
		if info, err := os.Stat(f.Path); err == nil && info.ModTime().After(newest) {
			newest = info.ModTime()
		}
	}
	for _, p := range doc.PictureImages() {
		if info, err := os.Stat(p); err == nil && info.ModTime().After(newest) {
			newest = info.ModTime()
		}
	}
	return newest
}

// exportedAssetsMissing checks whether any asset file declared inside an exported <set>.json is absent on disk.
func exportedAssetsMissing(exportDir string, raw []byte) bool {
	var root any
	if err := json.Unmarshal(raw, &root); err != nil {
		return true
	}
	items, ok := root.([]any)
	if !ok {
		items = []any{root}
	}
	for _, item := range items {
		def, ok := item.(map[string]any)
		if !ok || def["type"] != "asset" {
			continue
		}
		file, _ := def["file"].(string)
		if file == "" || !filepath.IsLocal(filepath.FromSlash(file)) {
			continue
		}
		if _, err := os.Stat(filepath.Join(exportDir, filepath.FromSlash(file))); err != nil {
			return true
		}
	}
	return false
}

// voxelKitExportNeeded reports, for each prop_set in doc when ref.Export is configured, whether the exported output
// is missing or older than the saved source.
func voxelKitExportNeeded(rt *ProjectRuntime, ref voxelKitFileRef, doc *voxelkit.Document) map[string]bool {
	if ref.Export == "" || len(doc.PropSets) == 0 {
		return nil
	}
	root, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		return nil
	}
	exportDir := filepath.Join(root, filepath.FromSlash(ref.Export))
	sig := voxelKitSourceSignature(doc)
	newestSrc := voxelKitNewestSourceModTime(doc)
	needed := make(map[string]bool, len(doc.PropSets))

	voxelExportStateMu.Lock()
	defer voxelExportStateMu.Unlock()

	for _, ps := range doc.PropSets {
		setPath := filepath.Join(exportDir, ps.ID+".json")
		info, statErr := os.Stat(setPath)
		if statErr != nil {
			needed[ps.ID] = true
			continue
		}
		raw, readErr := os.ReadFile(setPath)
		if readErr != nil || exportedAssetsMissing(exportDir, raw) {
			needed[ps.ID] = true
			continue
		}
		key := voxelExportKey(root, ref.Path, ps.ID)
		if rec, ok := voxelExportState[key]; ok {
			if rec.dirtySinceExport || (rec.exportedSig != "" && rec.exportedSig != sig) {
				needed[ps.ID] = true
				continue
			}
			needed[ps.ID] = false
			continue
		}
		needed[ps.ID] = !newestSrc.IsZero() && newestSrc.After(info.ModTime())
	}
	return needed
}

func markVoxelSetsDirtyForExport(rt *ProjectRuntime, ref voxelKitFileRef, doc *voxelkit.Document) {
	if ref.Export == "" || len(doc.PropSets) == 0 {
		return
	}
	root, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		return
	}
	voxelExportStateMu.Lock()
	defer voxelExportStateMu.Unlock()
	for _, ps := range doc.PropSets {
		key := voxelExportKey(root, ref.Path, ps.ID)
		rec := voxelExportState[key]
		rec.dirtySinceExport = true
		voxelExportState[key] = rec
	}
}

func voxelSetAlreadyExportedSig(rt *ProjectRuntime, ref voxelKitFileRef, setID, sig string) bool {
	if ref.Export == "" || setID == "" || sig == "" {
		return false
	}
	root, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		return false
	}
	voxelExportStateMu.Lock()
	defer voxelExportStateMu.Unlock()
	rec, ok := voxelExportState[voxelExportKey(root, ref.Path, setID)]
	return ok && !rec.dirtySinceExport && rec.exportedSig == sig
}

func markVoxelSetExported(rt *ProjectRuntime, ref voxelKitFileRef, exportedSig, currentSig, setID string) {
	if ref.Export == "" || setID == "" {
		return
	}
	root, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		return
	}
	voxelExportStateMu.Lock()
	defer voxelExportStateMu.Unlock()
	voxelExportState[voxelExportKey(root, ref.Path, setID)] = voxelExportRecord{
		exportedSig:      exportedSig,
		dirtySinceExport: currentSig != exportedSig,
	}
}

// How many images the lab is offered to choose from, and how many entries of folders are looked at for them.
const (
	maxVoxelKitImages  = 2000
	maxVoxelKitEntries = 50000
)

// handleVoxelKitImages lists the images of the project, those nearest to the file first, for its pictures and references.
func handleVoxelKitImages(rt *ProjectRuntime, ref voxelKitFileRef, w http.ResponseWriter) {
	root, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		writeVoxelKitError(w, err)
		return
	}
	images := []string{}
	taken := map[string]bool{}
	looked := 0
	// From the file's own folder outwards, so that the limits leave out what is far away.
	for folder := filepath.Dir(filepath.Join(root, filepath.FromSlash(ref.Path))); ; folder = filepath.Dir(folder) {
		rel, inside := projectRelative(rt, folder)
		if !inside || taken[rel] {
			break
		}
		_ = filepath.WalkDir(folder, func(path string, entry fs.DirEntry, err error) error {
			if looked++; looked > maxVoxelKitEntries || len(images) >= maxVoxelKitImages {
				return fs.SkipAll
			}
			if err != nil {
				return nil // what cannot be read is not offered
			}
			at, _ := projectRelative(rt, path)
			if entry.IsDir() {
				name := entry.Name()
				if path != folder && (strings.HasPrefix(name, ".") || name == "node_modules" || name == "bin" || name == "obj" || name == "target" || taken[at]) {
					return fs.SkipDir
				}
				return nil
			}
			switch strings.ToLower(filepath.Ext(path)) {
			case ".png", ".jpg", ".jpeg":
				images = append(images, at)
			}
			return nil
		})
		taken[rel] = true
		if folder == root {
			break
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"images": images})
}

type voxelKitPrefab struct {
	Folder string         `json:"folder"` // relative to the project; its files are named from there
	Spec   map[string]any `json:"spec"`
}

// handleVoxelKitPrefabs lists the files with prefabs of the module that a file is in, or gives the prefabs of the one at
// `path` with all they show, to be seen on models.
func handleVoxelKitPrefabs(rt *ProjectRuntime, ref voxelKitFileRef, w http.ResponseWriter, r *http.Request) {
	root, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		writeVoxelKitError(w, err)
		return
	}
	path := r.URL.Query().Get("path")
	if path == "" {
		files := []string{}
		for _, file := range voxelkit.PrefabFiles(filepath.Dir(filepath.Join(root, filepath.FromSlash(ref.Path))), root) {
			if rel, ok := projectRelative(rt, file); ok {
				files = append(files, rel)
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{"files": files})
		return
	}
	if _, err := rt.PackStore.ReadRaw(path); err != nil { // which keeps the path inside the project
		writeVoxelKitError(w, err)
		return
	}
	read, err := voxelkit.ReadPrefabs(filepath.Join(root, filepath.FromSlash(path)), root)
	if err != nil {
		writeVoxelKitError(w, err)
		return
	}
	definitions := []voxelKitPrefab{}
	for _, one := range read.Definitions {
		if folder, ok := projectRelative(rt, one.Folder); ok {
			definitions = append(definitions, voxelKitPrefab{Folder: folder, Spec: one.JSON})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"definitions": definitions})
}

func decodeVoxelKitTexts(w http.ResponseWriter, r *http.Request) ([]voxelKitFileText, bool) {
	var body struct {
		Files []voxelKitFileText `json:"files"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxVoxelKitBody)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body: "+err.Error())
		return nil, false
	}
	return body.Files, true
}

func (s *Server) handleValidateVoxelKit(rt *ProjectRuntime, ref voxelKitFileRef, w http.ResponseWriter, r *http.Request) {
	texts, ok := decodeVoxelKitTexts(w, r)
	if !ok {
		return
	}
	doc, err := readVoxelKit(rt, ref, texts)
	if err != nil {
		writeVoxelKitError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, voxelKitReport(rt, doc))
}

func (s *Server) handleSaveVoxelKit(rt *ProjectRuntime, ref voxelKitFileRef, w http.ResponseWriter, r *http.Request) {
	texts, ok := decodeVoxelKitTexts(w, r)
	if !ok {
		return
	}
	if len(texts) == 0 {
		writeError(w, http.StatusBadRequest, "no files to save")
		return
	}
	voxelKitSaves.Lock()
	defer voxelKitSaves.Unlock()

	// Only the declared file and the ones beside it that it uses may be written, none in other folders, and only over what the lab started from.
	onDisk, err := readVoxelKit(rt, ref, nil)
	if err != nil {
		writeVoxelKitError(w, err)
		return
	}
	if writable, reason, _ := voxelKitWriteStatus(rt, onDisk, allowMainEditFromRequest(r)); !writable {
		writeError(w, http.StatusForbidden, reason)
		return
	}
	hashes := map[string]string{}
	for _, file := range onDisk.Files {
		if rel, ok := projectRelative(rt, file.Path); ok && !file.Away {
			hashes[rel] = file.SHA256()
		}
	}
	for _, given := range texts {
		hash, known := hashes[given.Path]
		if !known {
			writeError(w, http.StatusForbidden, fmt.Sprintf("%q is not %s or a file it uses", given.Path, ref.Path))
			return
		}
		if hash != given.SHA256 {
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":    fmt.Sprintf("%s changed on disk since it was opened", given.Path),
				"conflict": given.Path,
			})
			return
		}
		if rt.PackStore.IsReadOnlyPath(given.Path) {
			writeError(w, http.StatusForbidden, given.Path+" is in a read-only mount")
			return
		}
	}
	doc, err := readVoxelKit(rt, ref, texts) // refuses what is not JSON or has no kit left
	if err != nil {
		writeVoxelKitError(w, err)
		return
	}
	saved := make([]voxelKitFileText, 0, len(texts))
	changedAny := false
	for _, given := range texts {
		newHash := voxelkit.File{Text: []byte(given.Text)}.SHA256()
		if newHash != hashes[given.Path] {
			changedAny = true
		}
		if err := rt.PackStore.WriteRaw(given.Path, []byte(given.Text), false); err != nil {
			writeVoxelKitError(w, err)
			return
		}
		saved = append(saved, voxelKitFileText{Path: given.Path, SHA256: newHash})
	}
	if changedAny {
		markVoxelSetsDirtyForExport(rt, ref, doc)
	}
	resp := map[string]any{"ok": true, "files": saved, "report": voxelKitReport(rt, doc)}
	if needed := voxelKitExportNeeded(rt, ref, doc); len(needed) > 0 {
		resp["exportNeeded"] = needed
	}
	writeJSON(w, http.StatusOK, resp)
}

// handleExportVoxelProps writes a prop set of the file as it is on disk into the folder that the plugin names for it.
func (s *Server) handleExportVoxelProps(rt *ProjectRuntime, ref voxelKitFileRef, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Set string `json:"set"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body: "+err.Error())
		return
	}
	if ref.Export == "" {
		writeError(w, http.StatusForbidden, fmt.Sprintf(`the plugin names no folder to write to; give %s an "export" in asset-studio.json`, ref.Path))
		return
	}
	root, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		writeVoxelKitError(w, err)
		return
	}
	folder := filepath.Join(root, filepath.FromSlash(ref.Export))
	if rel, inside := projectRelative(rt, folder); !inside || rt.PackStore.IsReadOnlyPath(rel) {
		writeError(w, http.StatusForbidden, ref.Export+" is outside the project or in a read-only mount")
		return
	}
	doc, err := readVoxelKit(rt, ref, nil)
	if err != nil {
		writeVoxelKitError(w, err)
		return
	}
	if writable, reason, _ := voxelKitWriteStatus(rt, doc, allowMainEditFromRequest(r)); !writable {
		writeError(w, http.StatusForbidden, reason)
		return
	}
	exportedSig := voxelKitSourceSignature(doc)
	made, err := voxelMakePropSet(r.Context(), doc, voxelexport.Options{RepoRoot: s.repoRoot, Set: body.Set, Folder: folder})
	if err != nil {
		writeVoxelKitError(w, err)
		return
	}
	voxelKitSaves.Lock()
	defer voxelKitSaves.Unlock()
	// Re-read the current on-disk source under voxelKitSaves so a newer PUT that landed
	// while MakePropSet was packing is never cleared by this older snapshot's response,
	// and a stale export never clobbers files from a newer export that already finished.
	currentDoc, err := readVoxelKit(rt, ref, nil)
	if err != nil {
		currentDoc = doc
	}
	currentSig := voxelKitSourceSignature(currentDoc)
	superseded := currentSig != exportedSig && voxelSetAlreadyExportedSig(rt, ref, made.ID, currentSig)
	if !superseded {
		for _, file := range made.Files {
			if err := rt.PackStore.WriteRaw(ref.Export+"/"+file.Path, file.Data, false); err != nil {
				writeVoxelKitError(w, err)
				return
			}
		}
		for _, file := range made.Removed {
			if err := rt.PackStore.Remove(ref.Export + "/" + file); err != nil {
				writeVoxelKitError(w, err)
				return
			}
		}
		markVoxelSetExported(rt, ref, exportedSig, currentSig, made.ID)
	}
	resp := map[string]any{
		"ok": true, "set": made.ID, "folder": ref.Export, "files": made.Paths(), "objects": made.Objects, "meshes": made.Meshes, "images": made.Images,
		"elsewhere": made.Elsewhere, "removed": made.Removed, "warnings": made.Warnings,
	}
	if needed := voxelKitExportNeeded(rt, ref, currentDoc); len(needed) > 0 {
		resp["exportNeeded"] = needed
	}
	writeJSON(w, http.StatusOK, resp)
}
