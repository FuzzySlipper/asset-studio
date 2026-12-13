package pipeline

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Load reads `<assetDir>/pipeline.json`.
func Load(assetDir string) (*Manifest, error) {
	path := filepath.Join(assetDir, ManifestFile)
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	if m.Stages == nil {
		m.Stages = map[string]*StageState{}
	}
	if m.Recipe == nil {
		m.Recipe = map[string]any{}
	}
	return &m, nil
}

// Save atomically writes `<assetDir>/pipeline.json` with fsync + rename.
func Save(assetDir string, m *Manifest) error {
	if err := os.MkdirAll(assetDir, 0o755); err != nil {
		return err
	}
	if m.SchemaVersion == 0 {
		m.SchemaVersion = SchemaVersion
	}
	m.UpdatedAt = NowISO()
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	path := filepath.Join(assetDir, ManifestFile)
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(raw); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Rename(tmp, path)
}

// AssetSummary is a lightweight card summary for the Studio Pipelines sidebar and CLI list.
type AssetSummary struct {
	ID            string         `json:"id"`
	Name          string         `json:"name"`
	Kind          string         `json:"kind"`
	Dir           string         `json:"dir"`
	Tracks        []Track        `json:"tracks"`
	Rig           string         `json:"rig,omitempty"`
	Cloth         []string       `json:"cloth,omitempty"`
	HasManifest   bool           `json:"has_manifest"`
	ThumbnailPath string         `json:"thumbnail_path,omitempty"`
	RvdtmPath     string         `json:"rvdtm_path,omitempty"`
	StageCounts   map[string]int `json:"stage_counts"`
	StaleCount    int            `json:"stale_count"`
	UpdatedAt     string         `json:"updated_at,omitempty"`
}

// IsPipelineDir reports whether dir looks like a managed character, prop, 2D batch, surface, or audio pipeline workspace.
func IsPipelineDir(dir string) bool {
	markers := []string{
		ManifestFile,
		"splat_pipeline.json",
		"00-brief/npc.json",
		"generation.json",
		"character.json",
		"parahuman.json",
		"sprite.json",
		"batch-spec.json",
		"prop.json",
		"sound_bank.json",
		"orbit/bank/manifest.json",
		"orbit/vdtm/proxy.glb",
		"orbit/guide/guide.json",
		"build/vdtm.rvdtm",
	}
	for _, mk := range markers {
		if _, err := os.Stat(filepath.Join(dir, mk)); err == nil {
			return true
		}
	}
	return false
}

// DiscoverWorkspace finds all pipeline asset directories under workspaceDir (or workspaceDir itself
// if it is already a single pipeline asset directory) and returns sorted summaries.
func DiscoverWorkspace(workspaceDir string) ([]AssetSummary, error) {
	absRoot, err := filepath.Abs(workspaceDir)
	if err != nil {
		return nil, err
	}
	var dirs []string
	if IsPipelineDir(absRoot) {
		dirs = append(dirs, absRoot)
	} else {
		entries, err := os.ReadDir(absRoot)
		if err != nil {
			return nil, err
		}
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			cand := filepath.Join(absRoot, e.Name())
			if IsPipelineDir(cand) {
				dirs = append(dirs, cand)
			}
		}
	}
	sort.Strings(dirs)
	out := make([]AssetSummary, 0, len(dirs))
	for _, d := range dirs {
		var m *Manifest
		hasManifest := false
		if loaded, err := Load(d); err == nil {
			m = loaded
			hasManifest = true
			RefreshStaleness(d, m)
		} else if adopted, err := Adopt(d); err == nil {
			m = adopted
		} else {
			continue
		}
		out = append(out, Summarize(absRoot, d, m, hasManifest))
	}
	return out, nil
}

// Summarize builds an AssetSummary for one pipeline manifest.
func Summarize(wsRoot, assetDir string, m *Manifest, hasManifest bool) AssetSummary {
	counts := map[string]int{"done": 0, "warn": 0, "failed": 0, "running": 0, "pending": 0}
	staleCount := 0
	var thumb, rvdtm string

	for _, def := range StagesForTracks(m.Tracks) {
		st := m.Stages[def.ID]
		if st == nil {
			counts["pending"]++
			continue
		}
		counts[string(st.Status)]++
		if st.Stale {
			staleCount++
		}
		for _, art := range st.Outputs {
			if !art.Exists {
				continue
			}
			if art.Kind == ArtifactRvdtm && rvdtm == "" {
				rvdtm = relToRoot(wsRoot, ResolveArtifactPath(assetDir, art.Path))
			}
			if thumb == "" && (art.Key == "source" || art.Key == "front_approved" || art.Key == "ref_front" || art.Key == "contact_sheet" || art.Key == "sheet_png") {
				thumb = relToRoot(wsRoot, ResolveArtifactPath(assetDir, art.Path))
			}
		}
	}
	if thumb == "" {
		for _, def := range StagesForTracks(m.Tracks) {
			if st := m.Stages[def.ID]; st != nil {
				for _, art := range st.Outputs {
					if art.Exists && (art.Kind == ArtifactImage || art.Kind == ArtifactContactSheet) {
						thumb = relToRoot(wsRoot, ResolveArtifactPath(assetDir, art.Path))
						break
					}
				}
			}
			if thumb != "" {
				break
			}
		}
	}

	return AssetSummary{
		ID:            m.ID,
		Name:          m.Name,
		Kind:          m.Kind,
		Dir:           relToRoot(wsRoot, assetDir),
		Tracks:        m.Tracks,
		Rig:           m.Concept.Rig,
		Cloth:         m.Concept.Cloth,
		HasManifest:   hasManifest,
		ThumbnailPath: thumb,
		RvdtmPath:     rvdtm,
		StageCounts:   counts,
		StaleCount:    staleCount,
		UpdatedAt:     m.UpdatedAt,
	}
}

func relToRoot(root, abs string) string {
	if r, err := filepath.Rel(root, abs); err == nil && !strings.HasPrefix(r, "..") {
		return filepath.ToSlash(r)
	}
	return filepath.ToSlash(abs)
}
