package server

import (
	"encoding/json"
	"net/http"
	"sort"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/docs"
	"github.com/FuzzySlipper/asset-studio/internal/store"
)

type projectPMOverviewResponse struct {
	Project         string                   `json:"project"`
	Title           string                   `json:"title"`
	Meta            *config.ProjectMetaConfig `json:"meta,omitempty"`
	Handoff         *store.ProjectHandoff    `json:"handoff"`
	HandoffWritable bool                     `json:"handoffWritable"`
	DocsEnabled     bool                     `json:"docsEnabled"`
	DocsTotal       int                      `json:"docsTotal"`
	PinnedDocs      []docs.DocSummary        `json:"pinnedDocs"`
	RecentDocs      []docs.DocSummary        `json:"recentDocs"`
	TasksEnabled    bool                     `json:"tasksEnabled"`
	TaskCounts      store.TaskCounts         `json:"taskCounts"`
	Milestones      []store.MilestoneSummary `json:"milestones"`
	InProgress      []store.TaskSummary      `json:"inProgress"`
	InReview        []store.TaskSummary      `json:"inReview"`
	Blocked         []store.TaskSummary      `json:"blocked"`
	NextAvailable   []store.TaskSummary      `json:"nextAvailable"`
}

type hubProjectOverview struct {
	ID               string                   `json:"id"`
	Title            string                   `json:"title"`
	RootDir          string                   `json:"rootDir"`
	Meta             *config.ProjectMetaConfig `json:"meta,omitempty"`
	DocsEnabled      bool                     `json:"docsEnabled"`
	DocsTotal        int                      `json:"docsTotal"`
	PinnedDocsCount  int                      `json:"pinnedDocsCount"`
	TasksEnabled     bool                     `json:"tasksEnabled"`
	TaskCounts       store.TaskCounts         `json:"taskCounts"`
	Milestones       []store.MilestoneSummary `json:"milestones"`
	HandoffSnippet   string                   `json:"handoffSnippet,omitempty"`
	HandoffUpdatedAt string                   `json:"handoffUpdatedAt,omitempty"`
	HandoffUpdatedBy string                   `json:"handoffUpdatedBy,omitempty"`
}

type hubTaskItem struct {
	ProjectID    string            `json:"projectId"`
	ProjectTitle string            `json:"projectTitle"`
	Task         store.TaskSummary `json:"task"`
}

type hubOverviewTotals struct {
	Projects             int `json:"projects"`
	TasksEnabledProjects int `json:"tasksEnabledProjects"`
	OpenTasks            int `json:"openTasks"`
	InProgress           int `json:"inProgress"`
	Review               int `json:"review"`
	Blocked              int `json:"blocked"`
	Available            int `json:"available"`
	TotalDocs            int `json:"totalDocs"`
}

type hubOverviewResponse struct {
	HubMode     bool                 `json:"hubMode"`
	Totals      hubOverviewTotals    `json:"totals"`
	Projects    []hubProjectOverview `json:"projects"`
	ActiveTasks []hubTaskItem        `json:"activeTasks"`
}

func (s *Server) handleGetHandoff(rt *ProjectRuntime, w http.ResponseWriter) {
	h, err := rt.Store.GetHandoff()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"content":   h.Content,
		"updatedBy": h.UpdatedBy,
		"updatedAt": h.UpdatedAt,
		"writable":  !rt.IsWorktree,
	})
}

func (s *Server) handleSetHandoff(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	if rt.IsWorktree {
		writeError(w, http.StatusForbidden, "worktree instances are read-only for project handoff; switch to the main checkout to edit")
		return
	}
	var body struct {
		Content   string `json:"content"`
		UpdatedBy string `json:"updatedBy"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	h, err := rt.Store.SetHandoff(body.Content, body.UpdatedBy)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"content":   h.Content,
		"updatedBy": h.UpdatedBy,
		"updatedAt": h.UpdatedAt,
		"writable":  true,
	})
}

func (s *Server) handlePMOverview(rt *ProjectRuntime, w http.ResponseWriter) {
	h, err := rt.Store.GetHandoff()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	var meta *config.ProjectMetaConfig
	if rt.Config != nil && rt.Config.ProjectManagement != nil {
		meta = rt.Config.ProjectManagement.Meta
	}

	resp := projectPMOverviewResponse{
		Project:         rt.Config.Project,
		Title:           rt.Config.Title,
		Meta:            meta,
		Handoff:         h,
		HandoffWritable: !rt.IsWorktree,
		DocsEnabled:     rt.Docs != nil && rt.Docs.Enabled(),
		PinnedDocs:      []docs.DocSummary{},
		RecentDocs:      []docs.DocSummary{},
		TasksEnabled:    tasksEnabledFor(rt.Config),
		Milestones:      []store.MilestoneSummary{},
		InProgress:      []store.TaskSummary{},
		InReview:        []store.TaskSummary{},
		Blocked:         []store.TaskSummary{},
		NextAvailable:   []store.TaskSummary{},
	}

	if resp.DocsEnabled {
		if listRes, err := rt.Docs.List(docs.ListFilter{}); err == nil {
			resp.DocsTotal = listRes.Total
			for _, d := range listRes.Docs {
				if d.Pinned {
					resp.PinnedDocs = append(resp.PinnedDocs, d)
				}
			}
			recent := append([]docs.DocSummary(nil), listRes.Docs...)
			sort.Slice(recent, func(i, j int) bool {
				if recent[i].UpdatedAt != recent[j].UpdatedAt {
					return recent[i].UpdatedAt > recent[j].UpdatedAt
				}
				return recent[i].Path < recent[j].Path
			})
			if len(recent) > 6 {
				recent = recent[:6]
			}
			resp.RecentDocs = recent
		}
	}

	if resp.TasksEnabled {
		if tasks, counts, err := rt.Store.ListTasks(store.TaskFilter{IncludeTerminal: false}); err == nil {
			resp.TaskCounts = counts
			for _, t := range tasks {
				switch t.Status {
				case store.TaskStatusInProgress:
					if len(resp.InProgress) < 6 {
						resp.InProgress = append(resp.InProgress, t)
					}
				case store.TaskStatusReview:
					if len(resp.InReview) < 6 {
						resp.InReview = append(resp.InReview, t)
					}
				case store.TaskStatusBlocked:
					if len(resp.Blocked) < 6 {
						resp.Blocked = append(resp.Blocked, t)
					}
				case store.TaskStatusPlanned:
					if t.UnfinishedDependencyCount == 0 && len(resp.NextAvailable) < 6 {
						resp.NextAvailable = append(resp.NextAvailable, t)
					}
				}
			}
		}
		if ms, err := rt.Store.ListMilestones(); err == nil {
			resp.Milestones = ms
		}
	}

	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleHubOverview(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "GET required")
		return
	}

	s.mu.RLock()
	runtimes := make([]*ProjectRuntime, 0, len(s.projectOrder))
	for _, id := range s.projectOrder {
		if rt := s.projects[id]; rt != nil {
			runtimes = append(runtimes, rt)
		}
	}
	hubMode := s.hubMode
	s.mu.RUnlock()

	resp := hubOverviewResponse{
		HubMode:     hubMode,
		Projects:    make([]hubProjectOverview, 0, len(runtimes)),
		ActiveTasks: make([]hubTaskItem, 0),
	}
	resp.Totals.Projects = len(runtimes)

	for _, rt := range runtimes {
		var meta *config.ProjectMetaConfig
		if rt.Config.ProjectManagement != nil {
			meta = rt.Config.ProjectManagement.Meta
		}

		po := hubProjectOverview{
			ID:           rt.Config.Project,
			Title:        rt.Config.Title,
			RootDir:      rt.Config.RootDir,
			Meta:         meta,
			DocsEnabled:  rt.Docs != nil && rt.Docs.Enabled(),
			TasksEnabled: tasksEnabledFor(rt.Config),
			Milestones:   []store.MilestoneSummary{},
		}

		if h, err := rt.Store.GetHandoff(); err == nil && h != nil && strings.TrimSpace(h.Content) != "" {
			po.HandoffSnippet = extractHandoffSnippet(h.Content, 180)
			po.HandoffUpdatedAt = h.UpdatedAt
			po.HandoffUpdatedBy = h.UpdatedBy
		}

		if po.DocsEnabled {
			if listRes, err := rt.Docs.List(docs.ListFilter{}); err == nil {
				po.DocsTotal = listRes.Total
				resp.Totals.TotalDocs += listRes.Total
				for _, d := range listRes.Docs {
					if d.Pinned {
						po.PinnedDocsCount++
					}
				}
			}
		}

		if po.TasksEnabled {
			resp.Totals.TasksEnabledProjects++
			if tasks, counts, err := rt.Store.ListTasks(store.TaskFilter{IncludeTerminal: false}); err == nil {
				po.TaskCounts = counts
				resp.Totals.OpenTasks += counts.Open
				resp.Totals.InProgress += counts.InProgress
				resp.Totals.Review += counts.Review
				resp.Totals.Blocked += counts.Blocked
				resp.Totals.Available += counts.Available

				availAdded := 0
				for _, t := range tasks {
					switch t.Status {
					case store.TaskStatusBlocked, store.TaskStatusInProgress, store.TaskStatusReview:
						resp.ActiveTasks = append(resp.ActiveTasks, hubTaskItem{
							ProjectID:    rt.Config.Project,
							ProjectTitle: rt.Config.Title,
							Task:         t,
						})
					case store.TaskStatusPlanned:
						if t.UnfinishedDependencyCount == 0 && availAdded < 3 {
							resp.ActiveTasks = append(resp.ActiveTasks, hubTaskItem{
								ProjectID:    rt.Config.Project,
								ProjectTitle: rt.Config.Title,
								Task:         t,
							})
							availAdded++
						}
					}
				}
			}
			if ms, err := rt.Store.ListMilestones(); err == nil {
				po.Milestones = ms
			}
		}

		resp.Projects = append(resp.Projects, po)
	}

	sort.Slice(resp.ActiveTasks, func(i, j int) bool {
		ui := hubTaskUrgency(resp.ActiveTasks[i].Task.Status)
		uj := hubTaskUrgency(resp.ActiveTasks[j].Task.Status)
		if ui != uj {
			return ui < uj
		}
		if resp.ActiveTasks[i].Task.Priority != resp.ActiveTasks[j].Task.Priority {
			return resp.ActiveTasks[i].Task.Priority < resp.ActiveTasks[j].Task.Priority
		}
		if resp.ActiveTasks[i].ProjectID != resp.ActiveTasks[j].ProjectID {
			return resp.ActiveTasks[i].ProjectID < resp.ActiveTasks[j].ProjectID
		}
		return resp.ActiveTasks[i].Task.ID < resp.ActiveTasks[j].Task.ID
	})

	writeJSON(w, http.StatusOK, resp)
}

func hubTaskUrgency(status string) int {
	switch status {
	case store.TaskStatusBlocked:
		return 0
	case store.TaskStatusInProgress:
		return 1
	case store.TaskStatusReview:
		return 2
	case store.TaskStatusPlanned:
		return 3
	default:
		return 4
	}
}

func extractHandoffSnippet(md string, maxLen int) string {
	lines := strings.Split(strings.ReplaceAll(md, "\r\n", "\n"), "\n")
	var parts []string
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "#") || strings.HasPrefix(t, "---") {
			continue
		}
		t = strings.TrimPrefix(t, "- [ ] ")
		t = strings.TrimPrefix(t, "- [x] ")
		t = strings.TrimPrefix(t, "- ")
		t = strings.TrimPrefix(t, "* ")
		if t != "" {
			parts = append(parts, t)
		}
		if len(strings.Join(parts, " · ")) >= maxLen {
			break
		}
	}
	joined := strings.Join(parts, " · ")
	if len(joined) > maxLen {
		return strings.TrimSpace(joined[:maxLen-1]) + "…"
	}
	return joined
}
