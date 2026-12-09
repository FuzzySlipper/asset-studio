package server

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/jobs"
	"github.com/FuzzySlipper/asset-studio/internal/pipeline"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/splat"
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
		if raw, cErr := os.ReadFile(filepath.Join(dir, "character.json")); cErr == nil {
			_ = json.Unmarshal(raw, &charDoc)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"manifest":  m,
			"stages":    pipeline.StagesForTracks(m.Tracks),
			"character": charDoc,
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
