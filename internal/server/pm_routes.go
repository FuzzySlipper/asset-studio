package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/store"
)

type pmEventHub struct {
	mu   sync.Mutex
	subs map[string]map[chan store.TaskEvent]struct{}
}

func newPMEventHub() *pmEventHub {
	return &pmEventHub{
		subs: make(map[string]map[chan store.TaskEvent]struct{}),
	}
}

func (h *pmEventHub) subscribe(projectID string) chan store.TaskEvent {
	ch := make(chan store.TaskEvent, 32)
	h.mu.Lock()
	if h.subs[projectID] == nil {
		h.subs[projectID] = make(map[chan store.TaskEvent]struct{})
	}
	h.subs[projectID][ch] = struct{}{}
	h.mu.Unlock()
	return ch
}

func (h *pmEventHub) unsubscribe(projectID string, ch chan store.TaskEvent) {
	h.mu.Lock()
	if m := h.subs[projectID]; m != nil {
		delete(m, ch)
		if len(m) == 0 {
			delete(h.subs, projectID)
		}
	}
	h.mu.Unlock()
	close(ch)
}

func (h *pmEventHub) publish(projectID string, ev store.TaskEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs[projectID] {
		select {
		case ch <- ev:
		default:
		}
	}
}

func tasksEnabledFor(cfg *config.ProjectConfig) bool {
	if cfg != nil && cfg.ProjectManagement != nil && cfg.ProjectManagement.Tasks != nil && cfg.ProjectManagement.Tasks.Enabled != nil {
		return *cfg.ProjectManagement.Tasks.Enabled
	}
	return true
}

func crewScopeFor(cfg *config.ProjectConfig) string {
	if cfg != nil && cfg.ProjectManagement != nil && cfg.ProjectManagement.Crew != nil {
		return strings.TrimSpace(cfg.ProjectManagement.Crew.Scope)
	}
	return ""
}

func (s *Server) dispatchPMRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	if sub == "handoff" {
		switch r.Method {
		case http.MethodGet:
			s.handleGetHandoff(rt, w)
		case http.MethodPut, http.MethodPost:
			s.handleSetHandoff(rt, w, r)
		default:
			writeError(w, http.StatusMethodNotAllowed, "unsupported handoff method")
		}
		return true
	}
	if sub == "pm-overview" && r.Method == http.MethodGet {
		s.handlePMOverview(rt, w)
		return true
	}
	if sub == "crew/status" && r.Method == http.MethodGet {
		s.handleCrewStatus(rt, w, r)
		return true
	}

	isTasks := sub == "tasks" || strings.HasPrefix(sub, "tasks/")
	isMilestones := sub == "milestones" || strings.HasPrefix(sub, "milestones/")
	if !isTasks && !isMilestones {
		return false
	}

	enabled := tasksEnabledFor(rt.Config)
	isWrite := r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch || r.Method == http.MethodDelete
	if isWrite && rt.IsWorktree {
		writeError(w, http.StatusForbidden, "worktree instances are read-only for tasks and milestones; switch to the main checkout to make edits")
		return true
	}
	if !enabled {
		if isWrite {
			writeError(w, http.StatusForbidden, "tasks are disabled for this project (projectManagement.tasks.enabled is false in asset-studio.json)")
			return true
		}
		if sub == "tasks" && r.Method == http.MethodGet {
			writeJSON(w, http.StatusOK, map[string]any{
				"enabled":    false,
				"counts":     store.TaskCounts{},
				"milestones": []store.MilestoneSummary{},
				"tasks":      []store.TaskSummary{},
			})
			return true
		}
		if sub == "tasks/next" && r.Method == http.MethodGet {
			writeJSON(w, http.StatusOK, map[string]any{"enabled": false, "task": nil})
			return true
		}
		if sub == "milestones" && r.Method == http.MethodGet {
			writeJSON(w, http.StatusOK, map[string]any{"enabled": false, "milestones": []store.MilestoneSummary{}})
			return true
		}
		writeError(w, http.StatusNotFound, "tasks are not enabled for this project")
		return true
	}

	if isMilestones {
		s.handleMilestoneRoutes(rt, sub, w, r)
		return true
	}

	switch {
	case sub == "tasks" && r.Method == http.MethodGet:
		s.handleListTasks(rt, w, r)
	case sub == "tasks" && r.Method == http.MethodPost:
		s.handleCreateTask(rt, w, r)
	case sub == "tasks/next" && r.Method == http.MethodGet:
		s.handleNextTask(rt, w, r)
	case sub == "tasks/events" && r.Method == http.MethodGet:
		s.handleTaskEventsSSE(rt, w, r)
	default:
		s.handleSingleTaskRoutes(rt, strings.TrimPrefix(sub, "tasks/"), w, r)
	}
	return true
}

func (s *Server) handleListTasks(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := store.TaskFilter{
		Status:          q.Get("status"),
		Assignee:        q.Get("assignee"),
		Tag:             q.Get("tag"),
		TargetKind:      q.Get("targetKind"),
		TargetRef:       q.Get("targetRef"),
		Query:           q.Get("q"),
		AvailableOnly:   q.Get("available") == "1" || strings.EqualFold(q.Get("available"), "true"),
		IncludeTerminal: q.Get("includeClosed") == "1" || strings.EqualFold(q.Get("includeClosed"), "true") || q.Get("all") == "1",
	}
	if pStr := strings.TrimSpace(q.Get("priority")); pStr != "" {
		if p, err := strconv.Atoi(pStr); err == nil {
			f.Priority = p
		}
	}
	if mStr := strings.TrimSpace(q.Get("milestone")); mStr != "" {
		if m, err := strconv.ParseInt(mStr, 10, 64); err == nil {
			f.MilestoneID = &m
		}
	}
	if pStr := strings.TrimSpace(q.Get("parent")); pStr != "" {
		if p, err := strconv.ParseInt(pStr, 10, 64); err == nil {
			f.ParentID = &p
		}
	}

	tasks, counts, err := rt.Store.ListTasks(f)
	if err != nil {
		writePMError(w, err)
		return
	}
	milestones, err := rt.Store.ListMilestones()
	if err != nil {
		writePMError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":    true,
		"counts":     counts,
		"milestones": milestones,
		"tasks":      tasks,
	})
}

func (s *Server) handleNextTask(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f := store.TaskFilter{
		Assignee: q.Get("assignee"),
		Tag:      q.Get("tag"),
	}
	if mStr := strings.TrimSpace(q.Get("milestone")); mStr != "" {
		if m, err := strconv.ParseInt(mStr, 10, 64); err == nil {
			f.MilestoneID = &m
		}
	}
	task, err := rt.Store.NextTask(f)
	if err != nil {
		writePMError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled": true,
		"task":    task,
	})
}

func (s *Server) handleCreateTask(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var in store.CreateTaskInput
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20)).Decode(&in); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	detail, err := rt.Store.CreateTask(in)
	if err != nil {
		writePMError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, detail)
}

func (s *Server) handleSingleTaskRoutes(rt *ProjectRuntime, rest string, w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.Trim(rest, "/"), "/")
	if len(parts) == 0 || parts[0] == "" {
		writeError(w, http.StatusNotFound, "missing task id")
		return
	}
	taskID, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || taskID <= 0 {
		writeError(w, http.StatusBadRequest, "invalid task id")
		return
	}

	if len(parts) == 1 {
		switch r.Method {
		case http.MethodGet:
			detail, err := rt.Store.GetTaskDetail(taskID)
			if err != nil {
				writePMError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, detail)
		case http.MethodPatch, http.MethodPut:
			var patch store.TaskPatch
			if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20)).Decode(&patch); err != nil {
				writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
				return
			}
			detail, err := rt.Store.UpdateTask(taskID, patch)
			if err != nil {
				writePMError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, detail)
		case http.MethodDelete:
			if err := rt.Store.DeleteTask(taskID); err != nil {
				writePMError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": taskID})
		default:
			writeError(w, http.StatusMethodNotAllowed, "unsupported method")
		}
		return
	}

	action := parts[1]
	switch {
	case action == "deps" && len(parts) == 2 && r.Method == http.MethodPost:
		var body struct {
			DependsOn int64  `json:"dependsOn"`
			Actor     string `json:"actor"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		detail, err := rt.Store.AddTaskDependency(taskID, body.DependsOn, body.Actor)
		if err != nil {
			writePMError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, detail)

	case action == "deps" && len(parts) == 3 && r.Method == http.MethodDelete:
		depID, err := strconv.ParseInt(parts[2], 10, 64)
		if err != nil || depID <= 0 {
			writeError(w, http.StatusBadRequest, "invalid dependency id")
			return
		}
		detail, err := rt.Store.RemoveTaskDependency(taskID, depID, r.URL.Query().Get("actor"))
		if err != nil {
			writePMError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, detail)

	case action == "links" && len(parts) == 2 && r.Method == http.MethodPost:
		var body struct {
			TargetKind string `json:"targetKind"`
			TargetRef  string `json:"targetRef"`
			Label      string `json:"label"`
			Actor      string `json:"actor"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		detail, err := rt.Store.AddTaskLink(taskID, store.TaskLinkInput{
			TargetKind: body.TargetKind,
			TargetRef:  body.TargetRef,
			Label:      body.Label,
		}, body.Actor)
		if err != nil {
			writePMError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, detail)

	case action == "links" && len(parts) == 3 && r.Method == http.MethodDelete:
		linkID, err := strconv.ParseInt(parts[2], 10, 64)
		if err != nil || linkID <= 0 {
			writeError(w, http.StatusBadRequest, "invalid link id")
			return
		}
		detail, err := rt.Store.RemoveTaskLink(taskID, linkID, r.URL.Query().Get("actor"))
		if err != nil {
			writePMError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, detail)

	case action == "comments" && len(parts) == 2 && r.Method == http.MethodPost:
		var body struct {
			Actor string `json:"actor"`
			Body  string `json:"body"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		ev, err := rt.Store.AddTaskComment(taskID, body.Actor, body.Body)
		if err != nil {
			writePMError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, ev)

	case action == "review" && len(parts) == 3 && parts[2] == "request" && r.Method == http.MethodPost:
		var in store.RequestReviewInput
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		detail, err := rt.Store.RequestTaskReview(taskID, in)
		if err != nil {
			writePMError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, detail)

	case action == "review" && len(parts) == 3 && parts[2] == "submit" && r.Method == http.MethodPost:
		var in store.SubmitReviewInput
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		detail, err := rt.Store.SubmitTaskReview(taskID, in)
		if err != nil {
			writePMError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, detail)

	case action == "nudge" && len(parts) == 2 && r.Method == http.MethodPost:
		if rt.Crew == nil || !rt.Crew.Enabled() {
			writeError(w, http.StatusForbidden, "crew integration is not enabled for this project (set projectManagement.crew.enabled: true)")
			return
		}
		var body struct {
			To     string `json:"to"`
			Policy string `json:"policy"`
			Note   string `json:"note"`
			Actor  string `json:"actor"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		deliv, sendErr := rt.Crew.SendManualNudge(r.Context(), taskID, body.Actor, body.To, body.Policy, body.Note)
		if deliv == nil && sendErr != nil {
			writeError(w, http.StatusBadRequest, sendErr.Error())
			return
		}
		detail, _ := rt.Store.GetTaskDetail(taskID)
		resp := map[string]any{
			"delivery": deliv,
			"task":     detail,
		}
		if sendErr != nil {
			resp["error"] = sendErr.Error()
			writeJSON(w, http.StatusBadGateway, resp)
			return
		}
		writeJSON(w, http.StatusOK, resp)

	default:
		writeError(w, http.StatusNotFound, "unknown task sub-route")
	}
}

func (s *Server) handleMilestoneRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) {
	if sub == "milestones" {
		switch r.Method {
		case http.MethodGet:
			list, err := rt.Store.ListMilestones()
			if err != nil {
				writePMError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"enabled": true, "milestones": list})
		case http.MethodPost:
			var in store.CreateMilestoneInput
			if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
				writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
				return
			}
			ms, err := rt.Store.CreateMilestone(in)
			if err != nil {
				writePMError(w, err)
				return
			}
			writeJSON(w, http.StatusCreated, ms)
		default:
			writeError(w, http.StatusMethodNotAllowed, "unsupported method")
		}
		return
	}

	idStr := strings.Trim(strings.TrimPrefix(sub, "milestones/"), "/")
	id, err := strconv.ParseInt(idStr, 10, 64)
	if err != nil || id <= 0 {
		writeError(w, http.StatusBadRequest, "invalid milestone id")
		return
	}
	switch r.Method {
	case http.MethodPatch, http.MethodPut:
		var patch store.MilestonePatch
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&patch); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		ms, err := rt.Store.UpdateMilestone(id, patch)
		if err != nil {
			writePMError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, ms)
	case http.MethodDelete:
		if err := rt.Store.DeleteMilestone(id); err != nil {
			writePMError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id})
	default:
		writeError(w, http.StatusMethodNotAllowed, "unsupported method")
	}
}

func (s *Server) handleTaskEventsSSE(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	projectKey := rt.Config.Project
	if rt.IsWorktree && rt.MainProjectID != "" {
		projectKey = rt.MainProjectID
	}
	ch := s.pmHub.subscribe(projectKey)
	defer s.pmHub.unsubscribe(projectKey, ch)

	_, _ = fmt.Fprintf(w, "event: ready\ndata: {\"project\":%q}\n\n", projectKey)
	flusher.Flush()

	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()

	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_, _ = fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				return
			}
			raw, err := json.Marshal(ev)
			if err != nil {
				continue
			}
			_, _ = fmt.Fprintf(w, "event: task\ndata: %s\n\n", raw)
			flusher.Flush()
		}
	}
}

func (s *Server) handleCrewStatus(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	if rt.Crew == nil || !rt.Crew.Enabled() {
		writeJSON(w, http.StatusOK, map[string]any{
			"enabled":   false,
			"available": false,
			"seats":     []any{},
		})
		return
	}
	cfg := rt.Crew.Config()
	seats := rt.Crew.ListSeats(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":       true,
		"available":     rt.Crew.Available(),
		"scope":         cfg.Scope,
		"sender":        cfg.Sender,
		"defaultPolicy": rt.Crew.DefaultPolicy(),
		"seats":         seats,
	})
}

func writePMError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, store.ErrCycle), errors.Is(err, store.ErrConflict):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, store.ErrInvalid):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, err.Error())
	}
}
