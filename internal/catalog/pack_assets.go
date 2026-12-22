package catalog

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type packAssetSpec struct {
	packFiles   []string
	entryType   string
	categoryID  string
	categoryLbl string
	editor      string
}

var editorPackSpecs = []packAssetSpec{
	{
		packFiles:   []string{"vignettes.json"},
		entryType:   "vignette",
		categoryID:  "vignettes",
		categoryLbl: "Vignettes",
		editor:      "editor-vignette",
	},
	{
		packFiles:   []string{"prefabs.json"},
		entryType:   "prefab",
		categoryID:  "prefabs",
		categoryLbl: "Prefabs",
		editor:      "editor-prefab",
	},
	{
		packFiles:   []string{"attachments.json"},
		entryType:   "attachment",
		categoryID:  "attachments",
		categoryLbl: "Socket Attachments",
		editor:      "editor-attachment",
	},
	{
		packFiles:   []string{"audio.json", "sound_banks.json"},
		entryType:   "sound_bank",
		categoryID:  "sound-banks",
		categoryLbl: "Sound Banks",
		editor:      "editor-soundbank",
	},
	{
		packFiles:   []string{"fx.json", "combat_fx.json"},
		entryType:   "fx",
		categoryID:  "fx",
		categoryLbl: "Spell & Combat FX",
		editor:      "editor-fx",
	},
}

func editorForCategory(category string) string {
	switch strings.ToLower(strings.TrimSpace(category)) {
	case "vignettes":
		return "editor-vignette"
	case "prefabs":
		return "editor-prefab"
	case "attachments":
		return "editor-attachment"
	case "sound-banks":
		return "editor-soundbank"
	case "fx":
		return "editor-fx"
	default:
		return ""
	}
}

// enrichAndScanEditorPackAssets tags directory-scanned records in editor-owned categories and
// adds catalog records for pack-defined items (vignettes.json, prefabs.json, attachments.json,
// audio.json/sound_banks.json, fx.json/combat_fx.json, and source/fx/* workspaces) so they
// appear in Asset Categories and open straight into their editor.
func (idx *Indexer) enrichAndScanEditorPackAssets(
	records []AssetRecord,
	claimed map[string]bool,
	provByPath map[string][]string,
	catLabels map[string]string,
) []AssetRecord {
	existingByID := make(map[string]int, len(records))
	for i := range records {
		existingByID[records[i].ID] = i
		if records[i].Editor == "" {
			if ed := editorForCategory(records[i].Category); ed != "" {
				records[i].Editor = ed
				itemID := strings.TrimPrefix(records[i].ID, records[i].Category+"/")
				if itemID != "" {
					records[i].EditorItemID = itemID
				}
			}
		}
	}

	// Candidate search dirs for pack JSONs: project RootDir, runtime mount dir, and any
	// grouped member runtime mounts (<member>__runtime), deduplicated and sorted.
	type packSearchDir struct {
		dir       string
		keyPrefix string
	}
	searchDirs := []packSearchDir{{dir: idx.cfg.RootDir}}
	seenDir := map[string]bool{filepath.Clean(idx.cfg.RootDir): true}
	if rt, ok := idx.cfg.Mounts["runtime"]; ok && strings.TrimSpace(rt.Path) != "" {
		rtDir := filepath.Clean(idx.cfg.ResolvePath(rt.Path))
		if !seenDir[rtDir] {
			seenDir[rtDir] = true
			searchDirs = append(searchDirs, packSearchDir{dir: rtDir})
		}
	}
	var groupedRuntimeMounts []string
	for mn := range idx.cfg.Mounts {
		if strings.HasSuffix(mn, "__runtime") {
			groupedRuntimeMounts = append(groupedRuntimeMounts, mn)
		}
	}
	sort.Strings(groupedRuntimeMounts)
	for _, mn := range groupedRuntimeMounts {
		mc := idx.cfg.Mounts[mn]
		if strings.TrimSpace(mc.Path) == "" {
			continue
		}
		rtDir := filepath.Clean(idx.cfg.ResolvePath(mc.Path))
		if !seenDir[rtDir] {
			seenDir[rtDir] = true
			searchDirs = append(searchDirs, packSearchDir{
				dir:       rtDir,
				keyPrefix: strings.TrimSuffix(mn, "__runtime"),
			})
		}
	}

	seenPackPath := map[string]bool{}
	for _, spec := range editorPackSpecs {
		for _, sd := range searchDirs {
			baseDir := sd.dir
			for _, packName := range spec.packFiles {
				absPath := filepath.Join(baseDir, packName)
				cleanAbs := filepath.Clean(absPath)
				if seenPackPath[cleanAbs] {
					continue
				}
				raw, err := os.ReadFile(absPath)
				if err != nil {
					continue
				}
				seenPackPath[cleanAbs] = true

				var entries []map[string]any
				if err := json.Unmarshal(raw, &entries); err != nil {
					continue
				}

				// Map logical asset IDs to file paths inside this pack for thumbnail resolution.
				assetFiles := map[string]string{}
				for _, e := range entries {
					if strField(e, "type") == "asset" {
						if id := strField(e, "id"); id != "" {
							if file := strField(e, "file"); file != "" {
								assetFiles[id] = file
							}
						}
					}
				}

				packAF, ok := idx.buildAssetFile(absPath)
				if ok {
					claimed[packAF.Path] = true
				}

				for _, e := range entries {
					if strField(e, "type") != spec.entryType {
						continue
					}
					entryID := strField(e, "id")
					if entryID == "" {
						continue
					}
					recID := spec.categoryID + "/" + entryID
					if sd.keyPrefix != "" {
						recID = spec.categoryID + "/" + sd.keyPrefix + "/" + entryID
					}
					if pos, exists := existingByID[recID]; exists {
						if records[pos].Editor == "" {
							records[pos].Editor = spec.editor
						}
						records[pos].EditorItemID = entryID
						continue
					}

					name := strField(e, "name")
					if name == "" {
						name = entryID
					}

					// Deterministic per-entry content hash
					entryBytes, _ := json.Marshal(e)
					h := sha256.Sum256(entryBytes)
					entryHash := hex.EncodeToString(h[:])

					rec := AssetRecord{
						ID:           recID,
						Category:     spec.categoryID,
						Kind:         "definition",
						Name:         name,
						ContentHash:  entryHash,
						TotalBytes:   int64(len(entryBytes)),
						Editor:       spec.editor,
						EditorItemID: entryID,
					}
					if ok {
						pf := packAF
						rec.PrimaryFile = &pf
						rec.RuntimeFiles = []AssetFile{pf}
						if refs := provByPath[pf.Path]; len(refs) > 0 {
							rec.ProvenanceRefs = append([]string(nil), refs...)
						}
					}
					if thumb := idx.resolvePackEntryThumb(baseDir, e, assetFiles); thumb != nil {
						rec.ThumbnailFile = thumb
					}

					if _, hasLbl := catLabels[spec.categoryID]; !hasLbl {
						catLabels[spec.categoryID] = spec.categoryLbl
					}
					existingByID[recID] = len(records)
					records = append(records, rec)
				}
			}
		}
	}

	// Also discover source/fx/<id>/fx.json authoring workspaces if not already listed under fx/.
	fxRoot := filepath.Join(idx.cfg.RootDir, "source", "fx")
	if ents, err := os.ReadDir(fxRoot); err == nil {
		for _, ent := range ents {
			if !ent.IsDir() {
				continue
			}
			fxJSON := filepath.Join(fxRoot, ent.Name(), "fx.json")
			raw, err := os.ReadFile(fxJSON)
			if err != nil {
				continue
			}
			var doc map[string]any
			if err := json.Unmarshal(raw, &doc); err != nil {
				continue
			}
			entryID := strField(doc, "id")
			if entryID == "" {
				entryID = ent.Name()
			}
			recID := "fx/" + entryID
			if pos, exists := existingByID[recID]; exists {
				records[pos].Editor = "editor-fx"
				records[pos].EditorItemID = entryID
				continue
			}
			name := strField(doc, "name")
			if name == "" {
				name = entryID
			}
			rec := AssetRecord{
				ID:           recID,
				Category:     "fx",
				Kind:         "definition",
				Name:         name,
				Editor:       "editor-fx",
				EditorItemID: entryID,
			}
			if af, ok := idx.buildAssetFile(fxJSON); ok {
				rec.PrimaryFile = &af
				rec.AuthoringFiles = []AssetFile{af}
				rec.ContentHash = af.SHA256
				rec.TotalBytes = af.Bytes
			}
			if _, hasLbl := catLabels["fx"]; !hasLbl {
				catLabels["fx"] = "Spell & Combat FX"
			}
			existingByID[recID] = len(records)
			records = append(records, rec)
		}
	}

	return records
}

func (idx *Indexer) resolvePackEntryThumb(baseDir string, e map[string]any, assetFiles map[string]string) *AssetFile {
	var candidates []string
	if fb := strField(e, "fallback"); fb != "" {
		candidates = append(candidates, fb)
	}
	if sp := strField(e, "sprite"); sp != "" {
		candidates = append(candidates, sp)
	}
	if layers, ok := e["layers"].([]any); ok {
		for _, l := range layers {
			if lm, ok := l.(map[string]any); ok {
				if a := strField(lm, "asset"); a != "" {
					candidates = append(candidates, a)
				}
			}
		}
	}
	if parts, ok := e["parts"].([]any); ok {
		for _, p := range parts {
			if pm, ok := p.(map[string]any); ok {
				if a := strField(pm, "asset"); a != "" {
					candidates = append(candidates, a)
				}
			}
		}
	}

	for _, ref := range candidates {
		rel := ref
		if mapped, ok := assetFiles[ref]; ok {
			rel = mapped
		}
		if idxColon := strings.LastIndexByte(rel, ':'); idxColon >= 0 {
			short := rel[idxColon+1:]
			if mapped, ok := assetFiles[short]; ok {
				rel = mapped
			}
		}
		abs := filepath.Join(baseDir, filepath.FromSlash(rel))
		if af, ok := idx.buildAssetFile(abs); ok && af.Kind == "image" {
			return &af
		}
	}
	return nil
}

func (idx *Indexer) buildAssetFile(absPath string) (AssetFile, bool) {
	info, err := os.Stat(absPath)
	if err != nil || info.IsDir() {
		return AssetFile{}, false
	}
	mountName, mountPath := idx.findMount(absPath)
	rel, err := filepath.Rel(idx.cfg.RootDir, absPath)
	var relSlash string
	if err != nil || strings.HasPrefix(rel, "..") {
		if mountName == "" {
			return AssetFile{}, false
		}
		relSlash = mountName + "/" + mountPath
	} else {
		relSlash = filepath.ToSlash(rel)
		if mountName == "" {
			mountName, mountPath = idx.resolveMountForPath(absPath, relSlash)
		}
	}
	hash, err := idx.hashFile(absPath, info)
	if err != nil {
		return AssetFile{}, false
	}
	return AssetFile{
		Path:      relSlash,
		Mount:     mountName,
		MountPath: mountPath,
		Kind:      classifyKind(absPath),
		Bytes:     info.Size(),
		SHA256:    hash,
	}, true
}

func (idx *Indexer) resolveMountForPath(absPath, relSlash string) (string, string) {
	for _, pref := range []string{"runtime", "source"} {
		if mc, ok := idx.cfg.Mounts[pref]; ok && strings.TrimSpace(mc.Path) != "" {
			mDir := idx.cfg.ResolvePath(mc.Path)
			if r, err := filepath.Rel(mDir, absPath); err == nil && !strings.HasPrefix(r, "..") {
				return pref, filepath.ToSlash(r)
			}
		}
	}
	for name, mc := range idx.cfg.Mounts {
		if strings.TrimSpace(mc.Path) == "" {
			continue
		}
		mDir := idx.cfg.ResolvePath(mc.Path)
		if r, err := filepath.Rel(mDir, absPath); err == nil && !strings.HasPrefix(r, "..") {
			return name, filepath.ToSlash(r)
		}
	}
	return "runtime", relSlash
}

func strField(m map[string]any, key string) string {
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok {
			return strings.TrimSpace(s)
		}
	}
	return ""
}
