package server

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/imggen"
	"github.com/FuzzySlipper/asset-studio/internal/novelist"
	"github.com/FuzzySlipper/asset-studio/internal/store"
)

func findNovelistTarget(rt *ProjectRuntime) (string, bool) {
	if rt == nil || rt.Plugins == nil {
		return "", false
	}
	if rt.Plugins.HasTarget("novelist") {
		return "novelist", true
	}
	for _, p := range rt.Config.Plugins {
		if p.APIProxy != nil && strings.EqualFold(p.APIProxy.Service, "novelist") && rt.Plugins.HasTarget(p.ID) {
			return p.ID, true
		}
	}
	return "", false
}

func templateUsesCanonPlaceholder(tmpl imggen.PromptTemplate, vars map[string]any) bool {
	for _, s := range tmpl.Sections {
		if strings.Contains(s.Text, "{{canon.") {
			return true
		}
	}
	if strings.Contains(tmpl.NegativePrompt, "{{canon.") {
		return true
	}
	for _, v := range vars {
		if s, ok := v.(string); ok && strings.Contains(s, "{{canon.") {
			return true
		}
	}
	return false
}

func (s *Server) dispatchCouncilRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	if sub != "councils" && !strings.HasPrefix(sub, "councils/") {
		return false
	}
	if rt.Councils == nil {
		rt.Councils = novelist.NewRunner(rt.Config.RootDir)
	}

	switch {
	case sub == "councils/status" && r.Method == http.MethodGet:
		s.handleCouncilStatus(rt, w, r)
		return true
	case sub == "councils" && r.Method == http.MethodGet:
		s.handleListCouncils(rt, w, r)
		return true
	case sub == "councils/run" && r.Method == http.MethodPost:
		s.handleRunCouncil(rt, w, r)
		return true
	case strings.HasPrefix(sub, "councils/"):
		tail := strings.TrimPrefix(sub, "councils/")
		parts := strings.Split(tail, "/")
		if len(parts) == 1 && parts[0] != "" && r.Method == http.MethodGet {
			s.handleGetCouncil(rt, parts[0], w, r)
			return true
		}
		if len(parts) == 2 && parts[0] != "" && parts[1] == "promote-task" && r.Method == http.MethodPost {
			s.handlePromoteCouncilTask(rt, parts[0], w, r)
			return true
		}
		writeError(w, http.StatusMethodNotAllowed, "unsupported councils method/path")
		return true
	default:
		writeError(w, http.StatusMethodNotAllowed, "unsupported councils method/path")
		return true
	}
}

func (s *Server) handleCouncilStatus(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	bin := novelist.FindBinary()
	targetID, sidecarConfigured := findNovelistTarget(rt)
	var books []novelist.BookInfo
	sidecarReachable := false
	sidecarErr := ""
	if sidecarConfigured {
		client := novelist.NewSidecarClient(targetID, rt.Plugins.CallJSON)
		if b, err := client.Books(r.Context()); err == nil {
			books = b
			sidecarReachable = true
		} else {
			sidecarErr = err.Error()
		}
	}
	localList, _ := rt.Councils.ListLocalCouncils()
	proxyBase := ""
	if sidecarConfigured {
		proxyBase = fmt.Sprintf("/api/v1/p/%s/ext/%s", url.PathEscape(rt.Config.Project), url.PathEscape(targetID))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"novelistAvailable": bin != "",
		"binaryPath":        bin,
		"sidecarConfigured": sidecarConfigured,
		"sidecarReachable":  sidecarReachable,
		"sidecarPluginId":   targetID,
		"sidecarError":      sidecarErr,
		"proxyBase":         proxyBase,
		"books":             books,
		"localCount":        len(localList),
	})
}

func (s *Server) handleListCouncils(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	councils := make([]novelist.CouncilSummary, 0)
	localList, _ := rt.Councils.ListLocalCouncils()
	councils = append(councils, localList...)

	var books []novelist.BookInfo
	targetID, sidecarConfigured := findNovelistTarget(rt)
	if sidecarConfigured {
		client := novelist.NewSidecarClient(targetID, rt.Plugins.CallJSON)
		if b, err := client.Books(r.Context()); err == nil {
			books = b
			for _, bk := range books {
				if bk.Name == "" || bk.Error != "" {
					continue
				}
				if list, lerr := client.ListCouncils(r.Context(), bk.Name); lerr == nil {
					councils = append(councils, list...)
				}
			}
		}
	}

	sort.Slice(councils, func(i, j int) bool {
		if councils[i].Created != councils[j].Created {
			return councils[i].Created > councils[j].Created
		}
		return councils[i].ID > councils[j].ID
	})

	writeJSON(w, http.StatusOK, map[string]any{
		"novelistAvailable": novelist.FindBinary() != "",
		"sidecarConfigured": sidecarConfigured,
		"sidecarPluginId":   targetID,
		"books":             books,
		"councils":          councils,
		"jobs":              rt.Councils.ListJobs(),
	})
}

func (s *Server) handleGetCouncil(rt *ProjectRuntime, id string, w http.ResponseWriter, r *http.Request) {
	book := strings.TrimSpace(r.URL.Query().Get("book"))
	if book != "" {
		targetID, ok := findNovelistTarget(rt)
		if !ok {
			writeError(w, http.StatusBadRequest, "novelist sidecar is not configured for this project")
			return
		}
		client := novelist.NewSidecarClient(targetID, rt.Plugins.CallJSON)
		detail, err := client.GetCouncil(r.Context(), book, id)
		if err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, detail)
		return
	}

	detail, err := rt.Councils.GetLocalCouncil(id)
	if err == nil {
		writeJSON(w, http.StatusOK, detail)
		return
	}
	// Fallback: search attached novelist sidecar books if book param was omitted
	if targetID, ok := findNovelistTarget(rt); ok {
		client := novelist.NewSidecarClient(targetID, rt.Plugins.CallJSON)
		if books, berr := client.Books(r.Context()); berr == nil {
			for _, bk := range books {
				if d, derr := client.GetCouncil(r.Context(), bk.Name, id); derr == nil && d != nil {
					writeJSON(w, http.StatusOK, d)
					return
				}
			}
		}
	}
	if os.IsNotExist(err) {
		writeError(w, http.StatusNotFound, fmt.Sprintf("council %q not found", id))
		return
	}
	writeError(w, http.StatusInternalServerError, err.Error())
}

func (s *Server) handleRunCouncil(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	if rt.IsWorktree {
		writeError(w, http.StatusForbidden, "worktree instances cannot launch council runs")
		return
	}
	var req novelist.CouncilRunRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	job, err := rt.Councils.StartCouncil(req)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{"job": job})
}

func (s *Server) handlePromoteCouncilTask(rt *ProjectRuntime, councilID string, w http.ResponseWriter, r *http.Request) {
	if rt.IsWorktree {
		writeError(w, http.StatusForbidden, "worktree instances are read-only for tasks")
		return
	}
	if !tasksEnabledFor(rt.Config) {
		writeError(w, http.StatusForbidden, "tasks are disabled for this project")
		return
	}
	var body struct {
		Title       string   `json:"title"`
		Description string   `json:"description,omitempty"`
		Priority    int      `json:"priority,omitempty"`
		Assignee    string   `json:"assignee,omitempty"`
		Book        string   `json:"book,omitempty"`
		Files       []string `json:"files,omitempty"`
		Pages       []string `json:"pages,omitempty"`
		Tags        []string `json:"tags,omitempty"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	title := strings.TrimSpace(body.Title)
	if title == "" {
		writeError(w, http.StatusBadRequest, "task title is required")
		return
	}

	desc := strings.TrimSpace(body.Description)
	sourceNote := fmt.Sprintf("Promoted from council `%s`", councilID)
	if body.Book != "" {
		sourceNote += fmt.Sprintf(" (book: `%s`)", body.Book)
	}
	if desc == "" {
		desc = sourceNote
	} else {
		desc = desc + "\n\n---\n" + sourceNote
	}

	tags := append([]string{"council"}, body.Tags...)
	links := make([]store.TaskLinkInput, 0, len(body.Files)+len(body.Pages))
	for _, f := range body.Files {
		f = strings.TrimSpace(f)
		if f != "" {
			links = append(links, store.TaskLinkInput{TargetKind: "doc", TargetRef: f, Label: "Council source doc"})
		}
	}
	for _, p := range body.Pages {
		p = strings.TrimSpace(p)
		if p != "" {
			links = append(links, store.TaskLinkInput{TargetKind: "concept", TargetRef: p, Label: "Council canon page"})
		}
	}
	priority := body.Priority
	if priority <= 0 {
		priority = 2
	}

	created, err := rt.Store.CreateTask(store.CreateTaskInput{
		Title:       title,
		Description: desc,
		Status:      store.TaskStatusPlanned,
		Priority:    priority,
		Assignee:    strings.TrimSpace(body.Assignee),
		Tags:        tags,
		CreatedBy:   "council:" + councilID,
		Links:       links,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"task": created})
}
