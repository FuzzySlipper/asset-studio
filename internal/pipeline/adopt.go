package pipeline

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const timeRFC3339 = "2006-01-02T15:04:05Z"

func readJSONMap(path string) (map[string]any, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, false
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, false
	}
	return out, true
}

func strVal(m map[string]any, keys ...string) string {
	if m == nil {
		return ""
	}
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func floatVal(m map[string]any, key string) (float64, bool) {
	if m == nil {
		return 0, false
	}
	v, ok := m[key]
	if !ok {
		return 0, false
	}
	switch n := v.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	}
	return 0, false
}

func int64Val(m map[string]any, key string) (int64, bool) {
	f, ok := floatVal(m, key)
	if !ok {
		return 0, false
	}
	return int64(f), true
}

func fileMtimeISO(absPath string) string {
	info, err := os.Stat(absPath)
	if err != nil {
		return ""
	}
	return info.ModTime().UTC().Format(timeRFC3339)
}

func firstExisting(assetDir string, candidates ...string) string {
	for _, c := range candidates {
		if _, err := os.Stat(ResolveArtifactPath(assetDir, c)); err == nil {
			return c
		}
	}
	return ""
}

func makeArtifact(assetDir, key, label, relOrAbs string, kind ArtifactKind) (Artifact, bool) {
	abs := ResolveArtifactPath(assetDir, relOrAbs)
	dg, sz, exists := FileDigest(abs)
	if !exists {
		return Artifact{}, false
	}
	rel := relOrAbs
	if filepath.IsAbs(relOrAbs) {
		if r, err := filepath.Rel(assetDir, relOrAbs); err == nil && !strings.HasPrefix(r, "..") {
			rel = filepath.ToSlash(r)
		}
	} else {
		rel = filepath.ToSlash(relOrAbs)
	}
	return Artifact{
		Key:    key,
		Label:  label,
		Path:   rel,
		Kind:   kind,
		SHA256: dg,
		Bytes:  sz,
		Exists: true,
	}, true
}

func appendUniqueArtifact(st *StageState, art Artifact) {
	for _, existing := range st.Outputs {
		if existing.Path == art.Path {
			return
		}
	}
	st.Outputs = append(st.Outputs, art)
}

func daggerRunID(id string) string {
	if strings.HasPrefix(id, "npc-") {
		return strings.TrimPrefix(id, "npc-")
	}
	if strings.HasPrefix(id, "creature-") {
		return "c" + strings.TrimPrefix(id, "creature-")
	}
	return id
}

// Adopt inspects an asset directory on disk and synthesizes (or refreshes)
// a unified `pipeline.json` without modifying or duplicating existing files.
func Adopt(assetDir string) (*Manifest, error) {
	absDir, err := filepath.Abs(assetDir)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(absDir)
	if err != nil || !info.IsDir() {
		return nil, fmt.Errorf("asset directory does not exist: %s", absDir)
	}

	existing, _ := Load(absDir)
	now := NowISO()
	m := &Manifest{
		SchemaVersion: SchemaVersion,
		ID:            filepath.Base(absDir),
		Name:          filepath.Base(absDir),
		CreatedAt:     now,
		UpdatedAt:     now,
		Recipe:        map[string]any{},
		Stages:        map[string]*StageState{},
	}
	if existing != nil {
		if existing.CreatedAt != "" {
			m.CreatedAt = existing.CreatedAt
		}
		if existing.Name != "" {
			m.Name = existing.Name
		}
		if existing.ID != "" {
			m.ID = existing.ID
		}
		for k, v := range existing.Recipe {
			m.Recipe[k] = v
		}
	}

	// Detect non-character asset pipelines first if explicitly marked.
	if _, hasBatch := readJSONMap(filepath.Join(absDir, "batch-spec.json")); hasBatch {
		m.Kind = KindArt2DBatch
		m.Tracks = []Track{TrackArt2D}
		initStages(m, existing)
		adoptArt2DBatch(absDir, m)
		RefreshStaleness(absDir, m)
		return m, nil
	}
	if _, hasProp := readJSONMap(filepath.Join(absDir, "prop.json")); hasProp {
		m.Kind = KindProp3D
		m.Tracks = []Track{TrackProp3D}
		initStages(m, existing)
		adoptProp3D(absDir, m)
		RefreshStaleness(absDir, m)
		return m, nil
	}
	if _, hasSound := readJSONMap(filepath.Join(absDir, "sound_bank.json")); hasSound {
		m.Kind = KindAudioPack
		m.Tracks = []Track{TrackAudio}
		initStages(m, existing)
		adoptAudioPack(absDir, m)
		RefreshStaleness(absDir, m)
		return m, nil
	}

	// Character pipelines: VDTM, Splat, Parahuman, Sprite, or Hybrid.
	hasSplat := false
	hasVDTM := false
	hasParahuman := firstExisting(absDir, "parahuman.json") != ""
	hasSprite := firstExisting(absDir, "sprite.json", "sprites/poses", "sprites/export") != "" ||
		(existing != nil && (existing.Kind == KindCharacterSprite || hasTrack(existing.Tracks, TrackSprite)))

	npcDoc, hasDaggerNpc := readJSONMap(filepath.Join(absDir, "00-brief", "npc.json"))
	daggerCharDoc, hasDaggerChar := readJSONMap(filepath.Join(absDir, "character.json"))
	isDaggerSplat := hasDaggerNpc || (hasDaggerChar && strVal(daggerCharDoc, "recipe") == "bound-scaffold") ||
		firstExisting(absDir, "02-guide/scaffold/scaffold.glb", "09-game/bound/final", "09-game/bound/playable/character.json") != ""
	isUnifiedSplat := firstExisting(absDir,
		"orbit/splat/splat_init.npz",
		"orbit/splat/splat_baked.npz",
		"orbit/splat/character.json",
		"orbit/splat/character.vsplat",
		"orbit/splat/hybrid.glb",
	) != ""
	if isDaggerSplat || isUnifiedSplat || firstExisting(absDir, "splat_pipeline.json") != "" {
		hasSplat = true
	}
	if firstExisting(absDir,
		"orbit/vdtm/proxy.glb",
		"orbit/bank/manifest.json",
		"orbit/guide/guide.json",
		"build/vdtm.rvdtm",
		"orbit/vdtm/vdtm.rvdtm",
	) != "" {
		hasVDTM = true
	}
	// A bare generation.json only implies the VDTM track when this is not already
	// a standalone Parahuman or Sprite recipe workspace.
	if !hasParahuman && !hasSprite && firstExisting(absDir, "generation.json") != "" {
		hasVDTM = true
	}
	if !hasVDTM && !hasSplat && !hasParahuman && !hasSprite {
		hasVDTM = true
	}

	tracks := []Track{}
	if hasParahuman {
		tracks = append(tracks, TrackParahuman)
	}
	if hasSprite {
		tracks = append(tracks, TrackSprite)
	}
	if hasVDTM || hasSplat {
		tracks = append(tracks, TrackShared)
	}
	if hasVDTM {
		tracks = append(tracks, TrackVDTM)
	}
	if hasSplat {
		tracks = append(tracks, TrackSplat)
	}
	m.Tracks = tracks
	switch {
	case hasVDTM && hasSplat:
		m.Kind = KindCharacterHybrid
	case hasSplat:
		m.Kind = KindCharacterSplat
	case hasSprite && !hasVDTM && !hasParahuman:
		m.Kind = KindCharacterSprite
	case hasParahuman && !hasVDTM:
		m.Kind = KindCharacterParahuman
	default:
		m.Kind = KindCharacterVDTM
	}

	initStages(m, existing)

	if hasParahuman {
		adoptParahuman(absDir, m)
	}
	if hasSprite {
		adoptSprite(absDir, m)
	}
	if hasVDTM {
		adoptVDTM(absDir, m)
	}
	if isUnifiedSplat {
		adoptUnifiedSplat(absDir, m)
	}
	if isDaggerSplat {
		adoptDaggerSplat(absDir, npcDoc, daggerCharDoc, m)
	}

	// Preserve existing input hashes & compute fresh ones for completed stages without one.
	for _, def := range StagesForTracks(m.Tracks) {
		st := m.Stages[def.ID]
		if existing != nil {
			if prev, ok := existing.Stages[def.ID]; ok {
				if len(st.History) == 0 {
					st.History = prev.History
				}
				if st.InputHash == "" {
					st.InputHash = prev.InputHash
				}
				if st.Notes == "" {
					st.Notes = prev.Notes
				}
			}
		}
		if (st.Status == StatusDone || st.Status == StatusWarn) && st.InputHash == "" {
			st.InputHash = ComputeStageInputHash(m, def.ID)
		}
	}

	RefreshStaleness(absDir, m)
	return m, nil
}

func initStages(m *Manifest, existing *Manifest) {
	for _, def := range StagesForTracks(m.Tracks) {
		st := &StageState{
			Status:  StatusPending,
			Args:    map[string]any{},
			Metrics: map[string]any{},
		}
		if existing != nil {
			if prev, ok := existing.Stages[def.ID]; ok {
				st.History = prev.History
				st.Notes = prev.Notes
			}
		}
		m.Stages[def.ID] = st
	}
}

func hasTrack(tracks []Track, target Track) bool {
	for _, t := range tracks {
		if t == target {
			return true
		}
	}
	return false
}

func adoptSprite(absDir string, m *Manifest) {
	spriteDoc, hasSpec := readJSONMap(filepath.Join(absDir, "sprite.json"))
	if hasSpec {
		if m.Name == "" || m.Name == m.ID {
			if nm := strVal(spriteDoc, "name"); nm != "" {
				m.Name = nm
			}
		}
		if m.Concept.Prompt == "" {
			if p := strVal(spriteDoc, "style_prompt"); p != "" {
				m.Concept.Prompt = p
			}
		}
		if m.Concept.Model == "" {
			if md := strVal(spriteDoc, "default_model"); md != "" {
				m.Concept.Model = md
			}
		}
		if m.Concept.Rig == "" {
			m.Concept.Rig = "directional_stills"
		}
	}
	if genDoc, ok := readJSONMap(filepath.Join(absDir, "generation.json")); ok {
		if m.Concept.Prompt == "" {
			if p := strVal(genDoc, "prompt"); p != "" {
				m.Concept.Prompt = p
			}
		}
		if m.Concept.Style == "" {
			if s := strVal(genDoc, "style"); s != "" {
				m.Concept.Style = s
			}
		}
		if m.Concept.Seed == nil {
			if seed, ok := int64Val(genDoc, "seed"); ok {
				m.Concept.Seed = &seed
			}
		}
	}

	// Stage 1: concept
	if cSt := m.Stages["concept"]; cSt != nil {
		if art, ok := makeArtifact(absDir, "sprite_spec", "Sprite Character Spec (sprite.json)", "sprite.json", ArtifactJSON); ok {
			appendUniqueArtifact(cSt, art)
			cSt.Status = StatusDone
			cSt.FinishedAt = fileMtimeISO(filepath.Join(absDir, "sprite.json"))
		}
		if art, ok := makeArtifact(absDir, "generation_json", "Concept Generation Metadata", "generation.json", ArtifactJSON); ok {
			appendUniqueArtifact(cSt, art)
			cSt.Status = StatusDone
			if mt := fileMtimeISO(filepath.Join(absDir, "generation.json")); mt > cSt.FinishedAt {
				cSt.FinishedAt = mt
			}
		}
		if m.Concept.Prompt != "" && cSt.Status == StatusPending {
			cSt.Status = StatusDone
		}
	}

	// Stage 2: reference (approved concept art)
	if rSt := m.Stages["reference"]; rSt != nil {
		refCandidates := []string{}
		if hasSpec {
			if cr := strVal(spriteDoc, "concept_ref"); cr != "" {
				refCandidates = append(refCandidates, cr)
			}
		}
		refCandidates = append(refCandidates, "source.png", "concept.png", "front.png")
		for _, cand := range refCandidates {
			if art, ok := makeArtifact(absDir, "source", "Approved Concept Art ("+filepath.Base(cand)+")", cand, ArtifactImage); ok {
				appendUniqueArtifact(rSt, art)
				rSt.Status = StatusDone
				rSt.FinishedAt = fileMtimeISO(ResolveArtifactPath(absDir, cand))
				break
			}
		}
	}

	// Stage 3s: sprite-poses
	if pSt := m.Stages["sprite-poses"]; pSt != nil {
		poseCount := 0
		if hasSpec {
			if posesRaw, ok := spriteDoc["poses"].([]any); ok {
				for _, item := range posesRaw {
					pm, ok := item.(map[string]any)
					if !ok {
						continue
					}
					pid := strVal(pm, "id")
					sp := strVal(pm, "source_path")
					if sp == "" && pid != "" {
						sp = filepath.ToSlash(filepath.Join("sprites", "poses", pid+".png"))
					}
					if sp == "" {
						continue
					}
					label := strVal(pm, "label")
					if label == "" {
						label = pid
					}
					layout := strVal(pm, "layout")
					if layout != "" {
						label = fmt.Sprintf("%s (%s)", label, layout)
					}
					if art, ok := makeArtifact(absDir, "pose_"+pid, label, sp, ArtifactImage); ok {
						appendUniqueArtifact(pSt, art)
						poseCount++
						if mt := fileMtimeISO(ResolveArtifactPath(absDir, sp)); mt > pSt.FinishedAt {
							pSt.FinishedAt = mt
						}
					}
				}
			}
		}
		// Also pick up any additional PNGs dropped in sprites/poses/
		posesDir := filepath.Join(absDir, "sprites", "poses")
		if entries, err := os.ReadDir(posesDir); err == nil {
			for _, e := range entries {
				if e.IsDir() || strings.ToLower(filepath.Ext(e.Name())) != ".png" {
					continue
				}
				pid := strings.TrimSuffix(e.Name(), filepath.Ext(e.Name()))
				rel := filepath.ToSlash(filepath.Join("sprites", "poses", e.Name()))
				if art, ok := makeArtifact(absDir, "pose_"+pid, "Pose Sheet ("+pid+")", rel, ArtifactImage); ok {
					prevLen := len(pSt.Outputs)
					appendUniqueArtifact(pSt, art)
					if len(pSt.Outputs) > prevLen {
						poseCount++
					}
					if mt := fileMtimeISO(filepath.Join(posesDir, e.Name())); mt > pSt.FinishedAt {
						pSt.FinishedAt = mt
					}
				}
			}
		}
		if poseCount > 0 {
			pSt.Status = StatusDone
			if pSt.Metrics == nil {
				pSt.Metrics = map[string]any{}
			}
			pSt.Metrics["pose_sheets"] = poseCount
		}
	}

	// Stage 4s: sprite-align
	if aSt := m.Stages["sprite-align"]; aSt != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"contact_sheet", "Aligned Sprite Contact Sheet", "sprites/aligned/contact_sheet.png", ArtifactContactSheet},
			{"preview_mp4", "Stepped 4-View Animated Preview", "sprites/aligned/preview.mp4", ArtifactVideo},
			{"alignment_audit", "Alignment & Baseline Audit JSON", "sprites/aligned/alignment_audit.json", ArtifactJSON},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(aSt, art)
				aSt.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > aSt.FinishedAt {
					aSt.FinishedAt = mt
				}
			}
		}
		// Also adopt per-pose animated MP4 previews if present
		alignedDir := filepath.Join(absDir, "sprites", "aligned")
		if entries, err := os.ReadDir(alignedDir); err == nil {
			for _, e := range entries {
				if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), "_preview.mp4") {
					continue
				}
				rel := filepath.ToSlash(filepath.Join("sprites", "aligned", e.Name()))
				stem := strings.TrimSuffix(e.Name(), "_preview.mp4")
				if art, ok := makeArtifact(absDir, "preview_"+stem, "Loop Preview ("+stem+")", rel, ArtifactVideo); ok {
					appendUniqueArtifact(aSt, art)
				}
			}
		}
		if auditDoc, ok := readJSONMap(filepath.Join(absDir, "sprites", "aligned", "alignment_audit.json")); ok {
			if aSt.Metrics == nil {
				aSt.Metrics = map[string]any{}
			}
			if v, ok := auditDoc["frame_count"]; ok {
				aSt.Metrics["frame_count"] = v
			}
			if v, ok := auditDoc["world_height_m"]; ok {
				aSt.Metrics["world_height_m"] = v
			}
			if v, ok := auditDoc["px_per_meter"]; ok {
				aSt.Metrics["px_per_meter"] = v
			}
		}
	}

	// Stage 5s: sprite-export
	if eSt := m.Stages["sprite-export"]; eSt != nil {
		exportDir := filepath.Join(absDir, "sprites", "export")
		if entries, err := os.ReadDir(exportDir); err == nil {
			for _, e := range entries {
				if e.IsDir() {
					continue
				}
				name := e.Name()
				lower := strings.ToLower(name)
				rel := filepath.ToSlash(filepath.Join("sprites", "export", name))
				switch {
				case strings.HasSuffix(lower, "_atlas.png") || lower == "atlas.png":
					if art, ok := makeArtifact(absDir, "atlas_png", "Runtime Directional Atlas ("+name+")", rel, ArtifactImage); ok {
						appendUniqueArtifact(eSt, art)
						eSt.Status = StatusDone
						if mt := fileMtimeISO(filepath.Join(exportDir, name)); mt > eSt.FinishedAt {
							eSt.FinishedAt = mt
						}
					}
				case strings.HasSuffix(lower, "_sprite.json") || lower == "sprite_manifest.json":
					if art, ok := makeArtifact(absDir, "sprite_manifest", "Runtime Sprite Metadata ("+name+")", rel, ArtifactJSON); ok {
						appendUniqueArtifact(eSt, art)
						eSt.Status = StatusDone
						if mt := fileMtimeISO(filepath.Join(exportDir, name)); mt > eSt.FinishedAt {
							eSt.FinishedAt = mt
						}
					}
				}
			}
		}
	}
}

func adoptParahuman(absDir string, m *Manifest) {
	if genDoc, ok := readJSONMap(filepath.Join(absDir, "generation.json")); ok {
		if m.Concept.Prompt == "" {
			if p := strVal(genDoc, "prompt"); p != "" {
				m.Concept.Prompt = p
			}
		}
		if m.Concept.Style == "" {
			if s := strVal(genDoc, "style"); s != "" {
				m.Concept.Style = s
			}
		}
		if m.Concept.Seed == nil {
			if seed, ok := int64Val(genDoc, "seed"); ok {
				m.Concept.Seed = &seed
			}
		}
	}
	pSt := m.Stages["parahuman-params"]
	if pSt != nil {
		if art, ok := makeArtifact(absDir, "parahuman_json", "Parahuman Recipe (parahuman.json)", "parahuman.json", ArtifactJSON); ok {
			appendUniqueArtifact(pSt, art)
			pSt.Status = StatusDone
			pSt.FinishedAt = fileMtimeISO(filepath.Join(absDir, "parahuman.json"))
		}
		// On pure Parahuman workspaces (no shared concept/reference stages), attach
		// concept painting & generation metadata directly so thumbnails and provenance surface cleanly.
		if m.Stages["reference"] == nil {
			for _, refName := range []string{"source.png", "front.png", "concept.png"} {
				if art, ok := makeArtifact(absDir, "source", "Concept Reference ("+refName+")", refName, ArtifactImage); ok {
					appendUniqueArtifact(pSt, art)
					break
				}
			}
		}
		if m.Stages["concept"] == nil {
			if art, ok := makeArtifact(absDir, "generation_json", "Generation Metadata (generation.json)", "generation.json", ArtifactJSON); ok {
				appendUniqueArtifact(pSt, art)
			}
		}
	}
	xSt := m.Stages["parahuman-proxy"]
	if xSt != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"proxy_glb", "Parahuman Proxy GLB", "orbit/vdtm/proxy.glb", ArtifactMesh},
			{"parts_json", "Parametric Parts Manifest", "orbit/vdtm/parametric_parts.json", ArtifactJSON},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(xSt, art)
				xSt.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > xSt.FinishedAt {
					xSt.FinishedAt = mt
				}
			}
		}
	}
	// proxy-fit is optional: it counts as run only when its report exists.
	if fSt := m.Stages["proxy-fit"]; fSt != nil {
		if _, err := os.Stat(filepath.Join(absDir, "orbit", "fit", "fit.json")); err == nil {
			for _, spec := range []struct {
				key, label, path string
				kind             ArtifactKind
			}{
				{"fit_json", "Proxy Fit Report", "orbit/fit/fit.json", ArtifactJSON},
				{"fit_overlay", "Silhouette Overlay (before / after)", "orbit/fit/fit_overlay.png", ArtifactContactSheet},
				{"fit_proxy_glb", "Fitted Proxy GLB", "orbit/fit/proxy.glb", ArtifactMesh},
				{"fit_parts_json", "Fitted Parametric Parts", "orbit/fit/parametric_parts.json", ArtifactJSON},
			} {
				if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
					appendUniqueArtifact(fSt, art)
				}
			}
			fSt.Status = StatusDone
			fSt.FinishedAt = fileMtimeISO(filepath.Join(absDir, "orbit", "fit", "fit.json"))
		}
	}
	// skin-base is optional: it counts as run only when its report exists.
	if sSt := m.Stages["skin-base"]; sSt != nil {
		if _, err := os.Stat(filepath.Join(absDir, "orbit", "skin", "skin.json")); err == nil {
			for _, spec := range []struct {
				key, label, path string
				kind             ArtifactKind
			}{
				{"skin_json", "Skin Base Report", "orbit/skin/skin.json", ArtifactJSON},
				{"skin_base", "Skin Painted By Rule", "orbit/skin/skin_base.png", ArtifactImage},
				{"skin_texture", "Skin By Rule, Head From Art", "orbit/skin/skin_texture.png", ArtifactImage},
				{"skin_art_mask", "Where Art Is Kept (mask)", "orbit/skin/art_mask.png", ArtifactImage},
			} {
				if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
					appendUniqueArtifact(sSt, art)
				}
			}
			sSt.Status = StatusDone
			sSt.FinishedAt = fileMtimeISO(filepath.Join(absDir, "orbit", "skin", "skin.json"))
		}
	}
	// face-landmarks is optional: it counts as run only when its report exists.
	if lSt := m.Stages["face-landmarks"]; lSt != nil {
		if _, err := os.Stat(filepath.Join(absDir, "orbit", "landmarks", "landmarks.json")); err == nil {
			for _, spec := range []struct {
				key, label, path string
				kind             ArtifactKind
			}{
				{"landmarks_json", "Face Landmarks Report", "orbit/landmarks/landmarks.json", ArtifactJSON},
				{"landmarks_proof", "Feature Masks per View", "orbit/landmarks/landmarks_proof.png", ArtifactContactSheet},
			} {
				if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
					appendUniqueArtifact(lSt, art)
				}
			}
			lSt.Status = StatusDone
			lSt.FinishedAt = fileMtimeISO(filepath.Join(absDir, "orbit", "landmarks", "landmarks.json"))
		}
	}
	// cloth-drape is optional: counts as run when orbit/vdtm/cloth_drape.json exists.
	if cSt := m.Stages["cloth-drape"]; cSt != nil {
		if _, err := os.Stat(filepath.Join(absDir, "orbit", "vdtm", "cloth_drape.json")); err == nil {
			for _, spec := range []struct {
				key, label, path string
				kind             ArtifactKind
			}{
				{"cloth_drape_json", "NeDO Cloth Drape Report", "orbit/vdtm/cloth_drape.json", ArtifactJSON},
				{"cloth_drape_proof", "NeDO Cloth Drape Proof (before / after)", "orbit/vdtm/cloth_drape_proof.png", ArtifactContactSheet},
			} {
				if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
					appendUniqueArtifact(cSt, art)
				}
			}
			cSt.Status = StatusDone
			cSt.FinishedAt = fileMtimeISO(filepath.Join(absDir, "orbit", "vdtm", "cloth_drape.json"))
		}
	}
}

func adoptVDTM(absDir string, m *Manifest) {
	if genDoc, ok := readJSONMap(filepath.Join(absDir, "generation.json")); ok {
		if p := strVal(genDoc, "prompt"); p != "" {
			m.Concept.Prompt = p
		}
		if s := strVal(genDoc, "style"); s != "" {
			m.Concept.Style = s
		}
		if seed, ok := int64Val(genDoc, "seed"); ok {
			m.Concept.Seed = &seed
		}
		if st := m.Stages["concept"]; st != nil {
			if art, ok := makeArtifact(absDir, "generation_json", "Generation Metadata", "generation.json", ArtifactJSON); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "generation.json"))
			}
		}
	}
	if st := m.Stages["reference"]; st != nil {
		for _, c := range []string{"source.png", "source_rgba.png", "reference.png", "reference_check.png", "cutout.png"} {
			kind := ArtifactImage
			if c == "reference_check.png" {
				kind = ArtifactContactSheet
			}
			if art, ok := makeArtifact(absDir, strings.TrimSuffix(c, ".png"), "Reference "+c, c, kind); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, c)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
		if entries, err := os.ReadDir(filepath.Join(absDir, "candidates")); err == nil {
			added := 0
			for _, e := range entries {
				if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".png") {
					continue
				}
				rel := filepath.ToSlash(filepath.Join("candidates", e.Name()))
				if art, ok := makeArtifact(absDir, "cand_"+strings.TrimSuffix(e.Name(), ".png"), "Draft "+e.Name(), rel, ArtifactImage); ok {
					appendUniqueArtifact(st, art)
					st.Status = StatusDone
					added++
					if added >= 8 {
						break
					}
				}
			}
		}
	}
	if st := m.Stages["mannequin"]; st != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"mannequin_json", "3D Mannequin JSON", "orbit/guide/mannequin.json", ArtifactJSON},
			{"mannequin_check", "Mannequin Gate Sheet", "orbit/guide/mannequin_check.png", ArtifactContactSheet},
			{"mannequin_png", "Mannequin Shaded", "mannequin.png", ArtifactImage},
			{"mannequin_depth", "Mannequin Depth", "mannequin_depth.png", ArtifactImage},
			{"pose_json", "Pose Spec (pose.json)", "pose.json", ArtifactJSON},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
	if st := m.Stages["orbit-guide"]; st != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"guide_json", "Orbit Guide Manifest", "orbit/guide/guide.json", ArtifactJSON},
			{"proxy_audit", "Proxy Close-Up Audit", "orbit/guide/proxy_audit.png", ArtifactContactSheet},
			{"guide_contact", "Orbit Guide Contact Sheet", "orbit/guide/contact_sheet.png", ArtifactContactSheet},
			{"guide_video", "Orbit Guide Video", "orbit/guide/guide.mp4", ArtifactVideo},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
	if st := m.Stages["orbit-bank"]; st != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"bank_manifest", "Orbit Bank Manifest", "orbit/bank/manifest.json", ArtifactJSON},
			{"align_cutout_audit", "Silhouette & Halo Audit", "orbit/bank/align_cutout_audit.png", ArtifactContactSheet},
			{"bank_contact", "Orbit Bank Contact Sheet", "orbit/bank/contact_sheet.png", ArtifactContactSheet},
			{"bank_video", "Orbit Bank Video", "orbit/bank/orbit.mp4", ArtifactVideo},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
	if st := m.Stages["proxy-mesh"]; st != nil {
		if art, ok := makeArtifact(absDir, "proxy_glb", "Proxy Mesh (.glb)", "orbit/vdtm/proxy.glb", ArtifactMesh); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "orbit/vdtm/proxy.glb"))
		}
	}
	if st := m.Stages["rig"]; st != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"rig_json", "Rig Summary", "orbit/vdtm/rig.json", ArtifactJSON},
			{"fitted_joints", "Fitted Joints", "orbit/vdtm/fitted_joints.json", ArtifactJSON},
			{"rig_weights", "Laplacian Skin Weights", "orbit/vdtm/rig_weights.npz", ArtifactFile},
			{"label_overlay", "Part Label Overlay", "label_overlay.png", ArtifactImage},
			{"audit_json", "Rig Audit Report", "audit.json", ArtifactReport},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
	if st := m.Stages["vdtm-pack"]; st != nil {
		for _, c := range []string{"build/vdtm.rvdtm", "orbit/vdtm/vdtm.rvdtm"} {
			if art, ok := makeArtifact(absDir, "vdtm_rvdtm", "VDTM Container (.rvdtm)", c, ArtifactRvdtm); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				st.FinishedAt = fileMtimeISO(filepath.Join(absDir, c))
				break
			}
		}
		if art, ok := makeArtifact(absDir, "closeup_proof", "VDTM 1:1 Close-Up Proof", "orbit/vdtm/closeup_proof.png", ArtifactContactSheet); ok {
			appendUniqueArtifact(st, art)
		}
		if art, ok := makeArtifact(absDir, "vdtm_frames", "VDTM Preview Strip", "vdtm_frames.png", ArtifactContactSheet); ok {
			appendUniqueArtifact(st, art)
		}
	}
	if st := m.Stages["vdtm-export"]; st != nil {
		matches, _ := filepath.Glob(filepath.Join(absDir, "export", "*.vdtm"))
		matches2, _ := filepath.Glob(filepath.Join(absDir, "build", "engine", "*.vdtm"))
		allExp := append(matches, matches2...)
		for _, abs := range allExp {
			rel, _ := filepath.Rel(absDir, abs)
			if art, ok := makeArtifact(absDir, "engine_vdtm", "Engine VDTM ("+filepath.Base(abs)+")", filepath.ToSlash(rel), ArtifactRvdtm); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				st.FinishedAt = fileMtimeISO(abs)
			}
		}
	}
	if st := m.Stages["vdtm-texture"]; st != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"textured_glb", "Textured PBR GLB", "orbit/vdtm/textured.glb", ArtifactMesh},
			{"texture_proof", "Stage 3 Baked Texture Proof", "orbit/vdtm/texture_proof.png", ArtifactImage},
			{"texture_png", "Delighted UV Albedo Atlas", "orbit/vdtm/texture.png", ArtifactImage},
			{"orm_png", "Stylized ORM Map", "orbit/vdtm/orm.png", ArtifactImage},
			{"baked_glb", "Baked Texture GLB", "orbit/vdtm/baked.glb", ArtifactMesh},
			{"baked_png", "Baked UV Atlas", "orbit/vdtm/baked.png", ArtifactImage},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
}

func adoptUnifiedSplat(absDir string, m *Manifest) {
	if st := m.Stages["splat-prep"]; st != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"splat_init", "Surface-Seeded Surfels (.npz)", "orbit/splat/splat_init.npz", ArtifactSplat},
			{"transforms_json", "Calibrated Splat Cameras", "orbit/splat/transforms.json", ArtifactJSON},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
	if st := m.Stages["splat-bake"]; st != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"splat_baked", "Refined Bound Splat (.npz)", "orbit/splat/splat_baked.npz", ArtifactSplat},
			{"bake_metrics", "Splat Bake Metrics", "orbit/splat/bake_metrics.json", ArtifactReport},
			{"cuda_anchors", "CUDA Splat Target vs Render Proof", "orbit/splat/cuda_anchors.png", ArtifactContactSheet},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
	if st := m.Stages["splat-export"]; st != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"character_json", "Playable Splat Manifest", "orbit/splat/character.json", ArtifactSplat},
			{"character_vsplat", "Bound Splat Body (.vsplat)", "orbit/splat/character.vsplat", ArtifactSplat},
			{"hybrid_glb", "Engine Hybrid GLB", "orbit/splat/hybrid.glb", ArtifactMesh},
			{"splat_proof", "Stage 4b Splat Proof Sheet", "orbit/splat/splat_proof.png", ArtifactContactSheet},
			{"core_glb", "Inset Matte Core (.glb)", "orbit/splat/core.glb", ArtifactMesh},
			{"normals_bin", "Splat Outward Normals", "orbit/splat/normals.bin", ArtifactFile},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
}

func adoptDaggerSplat(absDir string, npcDoc, charDoc map[string]any, m *Manifest) {
	m.Recipe["layout"] = "rusty-dagger"
	if charDoc != nil {
		if n := strVal(charDoc, "name"); n != "" {
			m.Name = n
		}
	}
	rid := daggerRunID(m.ID)
	sizeStr := "1920"
	if npcDoc != nil {
		if n := strVal(npcDoc, "name"); n != "" && (m.Name == "" || m.Name == m.ID) {
			m.Name = n
		}
		if sz, ok := int64Val(npcDoc, "size"); ok && sz > 0 {
			sizeStr = fmt.Sprintf("%d", sz)
		}
		if cr := strVal(npcDoc, "creature"); cr != "" {
			m.Recipe["class"] = "creature:" + cr
			m.Concept.Rig = cr
		} else if w, ok := npcDoc["walker"].(bool); ok && w {
			m.Recipe["class"] = "walker"
		} else {
			m.Recipe["class"] = "static"
		}
	}
	if st := m.Stages["concept"]; st != nil {
		if art, ok := makeArtifact(absDir, "npc_json", "NPC Brief Config", "00-brief/npc.json", ArtifactJSON); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "00-brief/npc.json"))
		}
		if raw, err := os.ReadFile(filepath.Join(absDir, "00-brief/orbit.txt")); err == nil && m.Concept.Prompt == "" {
			m.Concept.Prompt = strings.TrimSpace(string(raw))
		}
	}
	if st := m.Stages["reference"]; st != nil {
		for _, p := range []string{"01-concept/approved/front.png", "01-concept/approved/back.png", "02-guide/wip/clay/front.png"} {
			if art, ok := makeArtifact(absDir, strings.ReplaceAll(filepath.Base(p), ".", "_"), p, p, ArtifactImage); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, p)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
	if st := m.Stages["proxy-mesh"]; st != nil {
		if art, ok := makeArtifact(absDir, "clay_mesh_glb", "Clay Proxy Mesh", "02-guide/wip/mesh-clay/model.glb", ArtifactMesh); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "02-guide/wip/mesh-clay/model.glb"))
		}
	}
	if st := m.Stages["rig"]; st != nil {
		if art, ok := makeArtifact(absDir, "scaffold_glb", "Rigged Scaffold (.glb)", "02-guide/scaffold/scaffold.glb", ArtifactMesh); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "02-guide/scaffold/scaffold.glb"))
		}
	}
	if st := m.Stages["orbit-bank"]; st != nil {
		clipRel := fmt.Sprintf("work/%s/A/guided/stick-%s/review.mp4", rid, sizeStr)
		if art, ok := makeArtifact(absDir, "orbit_clip_mp4", "H3 Orbit Clip", clipRel, ArtifactVideo); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, clipRel))
		}
	}
	if st := m.Stages["splat-prep"]; st != nil {
		p := fmt.Sprintf("work/%s/A/bake/r1-data/views.json", rid)
		if art, ok := makeArtifact(absDir, "r1_views", "Solv3R Views", p, ArtifactJSON); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, p))
		}
	}
	if st := m.Stages["splat-bake"]; st != nil {
		p := fmt.Sprintf("work/%s/A/bound/bound-cleaned/splat.npz", rid)
		if art, ok := makeArtifact(absDir, "bound_splat", "Bound Splat (.npz)", p, ArtifactSplat); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, p))
		}
	}
	if st := m.Stages["splat-export"]; st != nil {
		for _, p := range []string{
			"09-game/bound/playable/character.json",
			fmt.Sprintf("09-game/bound/final/%s.glb", m.ID),
		} {
			if art, ok := makeArtifact(absDir, filepath.Base(p), p, p, ArtifactSplat); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, p)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
}

func adoptArt2DBatch(absDir string, m *Manifest) {
	if st := m.Stages["batch-spec"]; st != nil {
		if art, ok := makeArtifact(absDir, "batch_spec", "Batch Spec (batch-spec.json)", "batch-spec.json", ArtifactJSON); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "batch-spec.json"))
		}
	}
	if st := m.Stages["batch-generate"]; st != nil {
		if art, ok := makeArtifact(absDir, "raw_dir", "Raw Candidates", "raw", ArtifactDir); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "raw"))
		}
	}
	if st := m.Stages["batch-postprocess"]; st != nil {
		if art, ok := makeArtifact(absDir, "processed_dir", "Cutout & Graded Frames", "processed", ArtifactDir); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "processed"))
		}
	}
	if st := m.Stages["batch-sheet"]; st != nil {
		for _, spec := range []struct {
			key, label, path string
			kind             ArtifactKind
		}{
			{"sheet_png", "Packed Sprite Sheet", "sheet.png", ArtifactImage},
			{"sheet_json", "Sprite Sheet Atlas JSON", "sheet.json", ArtifactJSON},
			{"contact_sheet", "Contact Sheet Montage", "contact_sheet.png", ArtifactContactSheet},
		} {
			if art, ok := makeArtifact(absDir, spec.key, spec.label, spec.path, spec.kind); ok {
				appendUniqueArtifact(st, art)
				st.Status = StatusDone
				if mt := fileMtimeISO(filepath.Join(absDir, spec.path)); mt > st.FinishedAt {
					st.FinishedAt = mt
				}
			}
		}
	}
}

func adoptProp3D(absDir string, m *Manifest) {
	if st := m.Stages["prop-concept"]; st != nil {
		if art, ok := makeArtifact(absDir, "prop_json", "Prop Spec", "prop.json", ArtifactJSON); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "prop.json"))
		}
	}
	if st := m.Stages["prop-mesh"]; st != nil {
		if art, ok := makeArtifact(absDir, "prop_mesh", "Prop Mesh (.glb)", "mesh.glb", ArtifactMesh); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "mesh.glb"))
		}
	}
	if st := m.Stages["prop-bake"]; st != nil {
		if art, ok := makeArtifact(absDir, "prop_final", "Final Prop GLB", "final.glb", ArtifactMesh); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "final.glb"))
		}
	}
}

func adoptAudioPack(absDir string, m *Manifest) {
	if st := m.Stages["audio-pack"]; st != nil {
		if art, ok := makeArtifact(absDir, "sound_bank", "Sound Bank Manifest", "sound_bank.json", ArtifactJSON); ok {
			appendUniqueArtifact(st, art)
			st.Status = StatusDone
			st.FinishedAt = fileMtimeISO(filepath.Join(absDir, "sound_bank.json"))
		}
	}
}
