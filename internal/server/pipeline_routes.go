package server

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/jobs"
	"github.com/FuzzySlipper/asset-studio/internal/pipeline"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/splat"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/sprite"
)

func (s *Server) dispatchPipelineAndJobRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	switch {
	case sub == "pipeline/stages" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"stages": pipeline.CanonicalStages})
		return true
	case sub == "pipeline/workspace" && r.Method == http.MethodGet:
		wsDir := s.projectWorkspaceDir(rt)
		items, err := pipeline.DiscoverWorkspace(wsDir)
		var readyDoc any
		if raw, rErr := os.ReadFile(filepath.Join(wsDir, "ready.json")); rErr == nil {
			_ = json.Unmarshal(raw, &readyDoc)
		}
		if err != nil {
			writeJSON(w, http.StatusOK, map[string]any{"workspace": wsDir, "assets": []pipeline.AssetSummary{}, "ready": readyDoc})
			return true
		}
		writeJSON(w, http.StatusOK, map[string]any{"workspace": wsDir, "assets": items, "ready": readyDoc})
		return true
	case sub == "pipeline/manifest" && r.Method == http.MethodGet:
		dir, err := s.resolveProjectAssetDir(rt, r.URL.Query().Get("dir"))
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		m, err := pipeline.Load(dir)
		if err != nil {
			m, err = pipeline.Adopt(dir)
			if err != nil {
				writeError(w, http.StatusNotFound, err.Error())
				return true
			}
		} else {
			pipeline.RefreshStaleness(dir, m)
		}
		var charDoc any
		var stageAssets map[string][]CharacterStageAsset
		if raw, cErr := os.ReadFile(filepath.Join(dir, "character.json")); cErr == nil {
			_ = json.Unmarshal(raw, &charDoc)
			stageAssets = collectCharacterStageAssets(dir, raw)
		}
		var spriteDoc any
		if raw, sErr := os.ReadFile(filepath.Join(dir, sprite.SpecFile)); sErr == nil {
			_ = json.Unmarshal(raw, &spriteDoc)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"manifest":    m,
			"stages":      pipeline.StagesForTracks(m.Tracks),
			"character":   charDoc,
			"stageAssets": stageAssets,
			"sprite":      spriteDoc,
		})
		return true
	case sub == "pipeline/init" && r.Method == http.MethodPost:
		var body struct {
			Dir          string  `json:"dir"`
			Kind         string  `json:"kind"`
			Name         string  `json:"name"`
			Concept      string  `json:"concept"`
			Style        string  `json:"style"`
			Prompt       string  `json:"prompt"`
			ImgGenRun    string  `json:"imggen_run"`
			HeightM      float64 `json:"height_m"`
			Poses        string  `json:"poses"`
			Ortho3DReady *bool   `json:"ortho_3d_ready"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return true
		}
		rawDir := strings.TrimSpace(body.Dir)
		if rawDir == "" || rawDir == "." {
			writeError(w, http.StatusBadRequest, "dir is required")
			return true
		}
		dir, err := s.resolveProjectAssetDir(rt, rawDir)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		conceptPath := strings.TrimSpace(body.Concept)
		if conceptPath != "" {
			if !filepath.IsAbs(conceptPath) {
				if resolved, rErr := s.resolveProjectAssetDir(rt, conceptPath); rErr == nil {
					conceptPath = resolved
				} else {
					writeError(w, http.StatusBadRequest, "concept path escapes workspace: "+body.Concept)
					return true
				}
			}
		}
		ortho := true
		if body.Ortho3DReady != nil {
			ortho = *body.Ortho3DReady
		}
		kind := strings.TrimSpace(body.Kind)
		if kind == "" {
			kind = pipeline.KindCharacterSprite
		}
		wsAbs, _ := filepath.Abs(s.projectWorkspaceDir(rt))
		relDir, _ := filepath.Rel(wsAbs, dir)
		relDir = filepath.ToSlash(relDir)

		if kind == pipeline.KindCharacterSprite || kind == "sprite" {
			spec, m, err := sprite.Init(dir, sprite.InitOptions{
				Name:         body.Name,
				ConceptPath:  conceptPath,
				Style:        body.Style,
				Prompt:       body.Prompt,
				ImgGenRun:    body.ImgGenRun,
				WorldHeightM: body.HeightM,
				Ortho3DReady: ortho,
				PosesCSV:     body.Poses,
			})
			if err != nil {
				writeError(w, http.StatusBadRequest, err.Error())
				return true
			}
			writeJSON(w, http.StatusCreated, map[string]any{
				"ok":       true,
				"dir":      relDir,
				"manifest": m,
				"sprite":   spec,
			})
			return true
		}

		if err := os.MkdirAll(dir, 0o755); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return true
		}
		tracks := []pipeline.Track{pipeline.TrackVDTM}
		switch kind {
		case pipeline.KindCharacterParahuman:
			tracks = []pipeline.Track{pipeline.TrackParahuman}
		case pipeline.KindCharacterSplat:
			tracks = []pipeline.Track{pipeline.TrackSplat}
		case pipeline.KindCharacterHybrid:
			tracks = []pipeline.Track{pipeline.TrackVDTM, pipeline.TrackSplat}
		}
		m := pipeline.NewManifest(filepath.Base(dir), kind, tracks)
		if strings.TrimSpace(body.Name) != "" {
			m.Name = strings.TrimSpace(body.Name)
		}
		m.Concept.Style = strings.TrimSpace(body.Style)
		m.Concept.Prompt = strings.TrimSpace(body.Prompt)
		if err := pipeline.Save(dir, m); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return true
		}
		writeJSON(w, http.StatusCreated, map[string]any{
			"ok":       true,
			"dir":      relDir,
			"manifest": m,
		})
		return true
	case sub == "pipeline/stage-review" && (r.Method == http.MethodPost || r.Method == http.MethodPut):
		var body struct {
			Dir   string `json:"dir"`
			Stage string `json:"stage"`
			State string `json:"state"`
			Note  string `json:"note"`
			Why   string `json:"why"`
			By    string `json:"by"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return true
		}
		if strings.TrimSpace(body.Stage) == "" || strings.TrimSpace(body.State) == "" {
			writeError(w, http.StatusBadRequest, "stage and state are required")
			return true
		}
		// Validate against dagger_char.py STATES so invalid states never corrupt character.json.
		validStates := map[string]bool{
			"empty": true, "running": true, "failed": true, "needs-check": true,
			"needs-Patch": true, "approved": true, "rejected": true, "on-hold": true, "skipped": true,
		}
		if !validStates[body.State] {
			writeError(w, http.StatusBadRequest, fmt.Sprintf("invalid stage state %q", body.State))
			return true
		}
		dir, err := s.resolveProjectAssetDir(rt, body.Dir)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		charPath := filepath.Join(dir, "character.json")
		if _, err := os.Stat(charPath); err != nil {
			writeError(w, http.StatusNotFound, "character.json not found in workspace dir")
			return true
		}
		by := strings.TrimSpace(body.By)
		if by == "" {
			by = "Patch"
		}
		daggerCharDir := filepath.Join(s.repoRoot, "workers", "py", "gsplat_suite", "character")
		daggerCharPy := filepath.Join(daggerCharDir, "dagger_char.py")
		if _, statErr := os.Stat(daggerCharPy); statErr == nil {
			// Route through dagger_char.patch + set_state for exact lock, STATES validation,
			// why reset, approved_by formatting, and {time, stage, event, by, note} history shape.
			pyScript := `import json, sys
sys.path.insert(0, sys.argv[1])
import dagger_char as dc
cid, stage, state, note, why, by = sys.argv[2:8]
def upd(m):
    extra = {}
    if state == 'approved':
        day = dc.dc_date()
        detail = note or 'Asset Studio'
        extra['approved_by'] = f'{by}, {day} ({detail})'
    dc.set_state(m, stage, state, note=note, by=by, why=why or '', **extra)
dc.patch(cid, upd)
`
			cmd := exec.Command("python3", "-c", pyScript, daggerCharDir, filepath.Base(dir), body.Stage, body.State, body.Note, body.Why, by)
			cmd.Env = append(os.Environ(), "DAGGER_CHAR_ROOT="+filepath.Dir(dir))
			if out, runErr := cmd.CombinedOutput(); runErr != nil {
				writeError(w, http.StatusBadRequest, fmt.Sprintf("dagger_char set_state failed: %v: %s", runErr, strings.TrimSpace(string(out))))
				return true
			}
		} else {
			// Standalone fallback (when workers/py is absent, e.g. isolated unit tests) matching dagger_char.set_state shape.
			raw, err := os.ReadFile(charPath)
			if err != nil {
				writeError(w, http.StatusInternalServerError, err.Error())
				return true
			}
			var doc map[string]any
			if err := json.Unmarshal(raw, &doc); err != nil {
				writeError(w, http.StatusInternalServerError, "parse character.json: "+err.Error())
				return true
			}
			stagesMap, ok := doc["stages"].(map[string]any)
			if !ok {
				stagesMap = map[string]any{}
				doc["stages"] = stagesMap
			}
			st, ok := stagesMap[body.Stage].(map[string]any)
			if !ok {
				st = map[string]any{"state": "empty"}
				stagesMap[body.Stage] = st
			}
			oldState, _ := st["state"].(string)
			if oldState == "" {
				oldState = "empty"
			}
			now := time.Now().Format(time.RFC3339)
			st["state"] = body.State
			st["updated"] = now
			st["why"] = body.Why
			if body.Note != "" {
				st["note"] = body.Note
			}
			if body.State == "approved" {
				detail := body.Note
				if detail == "" {
					detail = "Asset Studio"
				}
				st["approved_by"] = fmt.Sprintf("%s, %s (%s)", by, now[:10], detail)
			}
			hist, _ := doc["history"].([]any)
			hist = append(hist, map[string]any{
				"time":  now,
				"stage": body.Stage,
				"event": fmt.Sprintf("%s -> %s", oldState, body.State),
				"by":    by,
				"note":  body.Note,
			})
			doc["history"] = hist
			encoded, err := json.MarshalIndent(doc, "", "  ")
			if err != nil {
				writeError(w, http.StatusInternalServerError, err.Error())
				return true
			}
			encoded = append(encoded, '\n')
			tmp := charPath + ".tmp"
			if err := os.WriteFile(tmp, encoded, 0o644); err != nil {
				writeError(w, http.StatusInternalServerError, err.Error())
				return true
			}
			if err := os.Rename(tmp, charPath); err != nil {
				_ = os.Remove(tmp)
				writeError(w, http.StatusInternalServerError, err.Error())
				return true
			}
		}
		rawUpdated, err := os.ReadFile(charPath)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return true
		}
		var updatedDoc any
		_ = json.Unmarshal(rawUpdated, &updatedDoc)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "character": updatedDoc})
		return true
	case sub == "pipeline/file" && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		dir, err := s.resolveProjectAssetDir(rt, r.URL.Query().Get("dir"))
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		rel := r.URL.Query().Get("path")
		if strings.TrimSpace(rel) == "" {
			writeError(w, http.StatusBadRequest, "query param path is required")
			return true
		}
		serveConfinedFile(w, r, dir, rel)
		return true
	case sub == "pipeline/concept" && (r.Method == http.MethodPost || r.Method == http.MethodPut):
		var body struct {
			Dir            string   `json:"dir"`
			Prompt         string   `json:"prompt"`
			NegativePrompt string   `json:"negative_prompt"`
			Style          string   `json:"style"`
			Rig            string   `json:"rig"`
			Seed           *int64   `json:"seed"`
			Cloth          []string `json:"cloth"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return true
		}
		dir, err := s.resolveProjectAssetDir(rt, body.Dir)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		m, err := pipeline.Load(dir)
		if err != nil {
			m, err = pipeline.Adopt(dir)
			if err != nil {
				writeError(w, http.StatusNotFound, err.Error())
				return true
			}
		}
		m.Concept.Prompt = body.Prompt
		m.Concept.NegativePrompt = body.NegativePrompt
		m.Concept.Style = body.Style
		m.Concept.Rig = body.Rig
		m.Concept.Seed = body.Seed
		m.Concept.Cloth = body.Cloth
		if st := m.Stages["concept"]; st != nil {
			st.Status = pipeline.StatusDone
			st.FinishedAt = pipeline.NowISO()
		}
		pipeline.RefreshStaleness(dir, m)
		if err := pipeline.Save(dir, m); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return true
		}
		writeJSON(w, http.StatusOK, map[string]any{"manifest": m})
		return true
	case sub == "pipeline/adopt" && r.Method == http.MethodPost:
		var body struct {
			Dir string `json:"dir"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return true
		}
		dir, err := s.resolveProjectAssetDir(rt, body.Dir)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		m, err := pipeline.Adopt(dir)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		if err := pipeline.Save(dir, m); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return true
		}
		writeJSON(w, http.StatusOK, map[string]any{"manifest": m})
		return true
	case sub == "pipeline/run" && r.Method == http.MethodPost:
		var body struct {
			Dir       string         `json:"dir"`
			StageID   string         `json:"stageId"`
			Args      map[string]any `json:"args"`
			ExtraArgs []string       `json:"extraArgs"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return true
		}
		dir, err := s.resolveProjectAssetDir(rt, body.Dir)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		rec, err := s.pipelines.SubmitStage(pipelines.RunStageRequest{
			Project:   rt.Config.Project,
			AssetDir:  dir,
			StageID:   body.StageID,
			Args:      body.Args,
			ExtraArgs: body.ExtraArgs,
		})
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		writeJSON(w, http.StatusAccepted, rec)
		return true
	case sub == "splat/catalog" && r.Method == http.MethodGet:
		kind := splat.ToolKind(r.URL.Query().Get("kind"))
		writeJSON(w, http.StatusOK, map[string]any{"tools": splat.FilterByKind(kind)})
		return true
	case sub == "splat/status" && r.Method == http.MethodGet:
		dir, err := s.resolveProjectAssetDir(rt, r.URL.Query().Get("dir"))
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		rep, err := splat.InspectStatus(dir)
		if err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return true
		}
		writeJSON(w, http.StatusOK, rep)
		return true
	case sub == "splat/run" && r.Method == http.MethodPost:
		var body struct {
			Dir       string   `json:"dir"`
			ToolID    string   `json:"toolId"`
			ExtraArgs []string `json:"extraArgs"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return true
		}
		dir, err := s.resolveProjectAssetDir(rt, body.Dir)
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		plan, err := splat.PlanTool(s.repoRoot, dir, body.ToolID, splat.RunOptions{ExtraArgs: body.ExtraArgs})
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return true
		}
		if plan.Native {
			writeJSON(w, http.StatusOK, map[string]any{"plan": plan, "native": true})
			return true
		}
		rec, err := s.scheduler.SubmitCommand(jobs.CommandSpec{
			Project:  rt.Config.Project,
			AssetID:  plan.CharID,
			Stage:    plan.Tool.StageMap,
			Label:    "splat:" + plan.Tool.ID,
			Host:     plan.Tool.Host,
			WorkDir:  plan.WorkDir,
			LogDir:   filepath.Join(plan.CharDir, "runs"),
			Command:  plan.Command,
			Env:      plan.Env,
			LockHost: plan.Tool.Host != "local",
		})
		if err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return true
		}
		writeJSON(w, http.StatusAccepted, rec)
		return true
	case sub == "jobs" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"jobs": s.scheduler.List(rt.Config.Project)})
		return true
	case strings.HasPrefix(sub, "jobs/") && strings.HasSuffix(sub, "/events") && r.Method == http.MethodGet:
		jobID := strings.TrimSuffix(strings.TrimPrefix(sub, "jobs/"), "/events")
		s.handleJobSSE(jobID, w, r)
		return true
	case strings.HasPrefix(sub, "jobs/") && strings.HasSuffix(sub, "/cancel") && r.Method == http.MethodPost:
		jobID := strings.TrimSuffix(strings.TrimPrefix(sub, "jobs/"), "/cancel")
		if err := s.scheduler.Cancel(jobID); err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return true
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": jobID})
		return true
	case strings.HasPrefix(sub, "jobs/") && r.Method == http.MethodGet:
		jobID := strings.TrimPrefix(sub, "jobs/")
		rec, logs, ok := s.scheduler.Get(jobID)
		if !ok {
			writeError(w, http.StatusNotFound, "unknown job "+jobID)
			return true
		}
		writeJSON(w, http.StatusOK, map[string]any{"job": rec, "logs": logs})
		return true
	}
	return false
}

func (s *Server) handleJobSSE(jobID string, w http.ResponseWriter, r *http.Request) {
	replay, ch, unsub, err := s.scheduler.Subscribe(jobID)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	defer unsub()

	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)

	writeEvent := func(ev jobs.Event) {
		raw, err := json.Marshal(ev)
		if err != nil {
			return
		}
		_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, raw)
		flusher.Flush()
	}

	for _, ev := range replay {
		writeEvent(ev)
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case ev, open := <-ch:
			if !open {
				return
			}
			writeEvent(ev)
		}
	}
}

func (s *Server) projectWorkspaceDir(rt *ProjectRuntime) string {
	if rt.Config.Pipelines.Workspace != "" {
		return rt.Config.ResolvePath(rt.Config.Pipelines.Workspace)
	}
	return rt.Config.RootDir
}

func (s *Server) resolveProjectAssetDir(rt *ProjectRuntime, rel string) (string, error) {
	ws := s.projectWorkspaceDir(rt)
	if strings.TrimSpace(rel) == "" || rel == "." {
		return ws, nil
	}
	absWs, err := filepath.Abs(ws)
	if err != nil {
		return "", err
	}
	target := filepath.Join(absWs, filepath.Clean("/"+rel))
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	check, err := filepath.Rel(absWs, absTarget)
	if err != nil || strings.HasPrefix(check, "..") {
		return "", fmt.Errorf("asset path escapes workspace: %s", rel)
	}
	return absTarget, nil
}

// CharacterStageAsset describes one filed image, video, or model belonging to a character.json stage.
type CharacterStageAsset struct {
	Path   string `json:"path"`
	Name   string `json:"name"`
	Kind   string `json:"kind"`   // image | video | model
	Source string `json:"source"` // item | output | folder
}

func classifyStageMediaKind(p string) string {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".png", ".jpg", ".jpeg", ".webp", ".gif":
		return "image"
	case ".mp4", ".webm":
		return "video"
	case ".glb", ".vsplat":
		return "model"
	default:
		return ""
	}
}

// collectCharacterStageAssets collects filed images, clips, and models for each stage in character.json:
//   - stage items[] (skipping role: intermediate|superseded; directory items list their children), labelled by item name
//   - stage outputs{} paths
//   - conventional folders <stage>/{approved,candidates,review,bound/final,bound/review} (one level of subfolders)
func collectCharacterStageAssets(charDir string, charRaw []byte) map[string][]CharacterStageAsset {
	var doc struct {
		Stages map[string]struct {
			Items []struct {
				Name string `json:"name"`
				Path string `json:"path"`
				Role string `json:"role"`
			} `json:"items"`
			Outputs map[string]any `json:"outputs"`
		} `json:"stages"`
	}
	if err := json.Unmarshal(charRaw, &doc); err != nil || len(doc.Stages) == 0 {
		return nil
	}

	absCharDir, err := filepath.Abs(charDir)
	if err != nil {
		return nil
	}

	convFolders := []string{"approved", "candidates", "review", "bound/final", "bound/review"}
	result := make(map[string][]CharacterStageAsset, len(doc.Stages))

	for stageKey, st := range doc.Stages {
		seen := map[string]bool{}
		var assets []CharacterStageAsset

		addFile := func(relPath, label, source string) {
			clean := strings.TrimPrefix(path.Clean("/"+filepath.ToSlash(relPath)), "/")
			if clean == "" || clean == "." {
				return
			}
			abs := filepath.Join(absCharDir, filepath.FromSlash(clean))
			relCheck, rerr := filepath.Rel(absCharDir, abs)
			if rerr != nil || strings.HasPrefix(relCheck, "..") {
				return
			}
			fi, serr := os.Stat(abs)
			if serr != nil || fi.IsDir() {
				return
			}
			kind := classifyStageMediaKind(clean)
			if kind == "" {
				return
			}
			if seen[clean] {
				return
			}
			seen[clean] = true
			name := strings.TrimSpace(label)
			if name == "" {
				name = path.Base(clean)
			}
			assets = append(assets, CharacterStageAsset{
				Path:   clean,
				Name:   name,
				Kind:   kind,
				Source: source,
			})
		}

		addPath := func(relPath, label, source string, allowSubdirs bool) {
			raw := strings.TrimSpace(filepath.ToSlash(relPath))
			if raw == "" {
				return
			}
			clean := strings.TrimPrefix(path.Clean("/"+raw), "/")
			if clean == "" || clean == "." {
				return
			}
			abs := filepath.Join(absCharDir, filepath.FromSlash(clean))
			relCheck, rerr := filepath.Rel(absCharDir, abs)
			if rerr != nil || strings.HasPrefix(relCheck, "..") {
				return
			}
			fi, serr := os.Stat(abs)
			if serr != nil {
				return
			}
			if !fi.IsDir() {
				addFile(clean, label, source)
				return
			}
			entries, rerr := os.ReadDir(abs)
			if rerr != nil {
				return
			}
			sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
			for _, ent := range entries {
				if strings.HasPrefix(ent.Name(), ".") {
					continue
				}
				childRel := path.Join(clean, ent.Name())
				if !ent.IsDir() {
					childLbl := ent.Name()
					if label != "" {
						childLbl = label + " · " + ent.Name()
					}
					addFile(childRel, childLbl, source)
					continue
				}
				if !allowSubdirs {
					continue
				}
				subEntries, subErr := os.ReadDir(filepath.Join(abs, ent.Name()))
				if subErr != nil {
					continue
				}
				sort.Slice(subEntries, func(i, j int) bool { return subEntries[i].Name() < subEntries[j].Name() })
				for _, subEnt := range subEntries {
					if subEnt.IsDir() || strings.HasPrefix(subEnt.Name(), ".") {
						continue
					}
					grandRel := path.Join(childRel, subEnt.Name())
					addFile(grandRel, ent.Name()+"/"+subEnt.Name(), source)
				}
			}
		}

		// 1. items[] (skip intermediate/superseded; directories list their children)
		for _, item := range st.Items {
			role := strings.ToLower(strings.TrimSpace(item.Role))
			if role == "intermediate" || role == "superseded" {
				continue
			}
			addPath(item.Path, item.Name, "item", false)
		}

		// 2. outputs{} paths (string or {path: "..."})
		outKeys := make([]string, 0, len(st.Outputs))
		for k := range st.Outputs {
			outKeys = append(outKeys, k)
		}
		sort.Strings(outKeys)
		for _, k := range outKeys {
			switch v := st.Outputs[k].(type) {
			case string:
				addPath(v, k, "output", false)
			case map[string]any:
				if p, ok := v["path"].(string); ok {
					addPath(p, k, "output", false)
				}
			}
		}

		// 3. conventional folders (one level of subfolders)
		for _, sub := range convFolders {
			addPath(path.Join(stageKey, sub), "", "folder", true)
		}

		if len(assets) > 0 {
			result[stageKey] = assets
		}
	}

	return result
}
