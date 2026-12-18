package server

import (
	"net/http"
	"runtime"
	"sort"
	"strings"
	"time"
)

type hubSettingsProject struct {
	ID                  string   `json:"id"`
	Title               string   `json:"title"`
	RootDir             string   `json:"rootDir"`
	ConfigPath          string   `json:"configPath,omitempty"`
	WorktreesEnabled    bool     `json:"worktreesEnabled"`
	ActiveWorktrees     int      `json:"activeWorktrees"`
	PluginCount         int      `json:"pluginCount"`
	DataCollectionCount int      `json:"dataCollectionCount"`
	DocsEnabled         bool     `json:"docsEnabled"`
	TasksEnabled        bool     `json:"tasksEnabled"`
	CrewEnabled         bool     `json:"crewEnabled"`
	CrewScope           string   `json:"crewScope,omitempty"`
	Services            []string `json:"services,omitempty"`
}

type hubSettingsScanDir struct {
	Path                string   `json:"path"`
	TitlePrefix         string   `json:"titlePrefix,omitempty"`
	Kinds               []string `json:"kinds,omitempty"`
	IncludeMediaModules bool     `json:"includeMediaModules"`
	StoreDir            string   `json:"storeDir,omitempty"`
}

func (s *Server) handleHubSettings(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "GET required")
		return
	}

	s.wtMu.Lock()
	wtCounts := map[string]int{}
	for _, wrt := range s.wtRuntimes {
		if wrt != nil && wrt.mainProjectID != "" {
			wtCounts[wrt.mainProjectID]++
		}
	}
	s.wtMu.Unlock()

	s.mu.RLock()
	projects := make([]hubSettingsProject, 0, len(s.projectOrder))
	for _, id := range s.projectOrder {
		rt := s.projects[id]
		if rt == nil {
			continue
		}
		var services []string
		for name := range rt.Config.Services {
			services = append(services, name)
		}
		sort.Strings(services)
		projects = append(projects, hubSettingsProject{
			ID:                  rt.Config.Project,
			Title:               rt.Config.Title,
			RootDir:             rt.Config.RootDir,
			ConfigPath:          rt.Config.ConfigPath,
			WorktreesEnabled:    rt.Config.Worktrees != nil && rt.Config.Worktrees.Enabled,
			ActiveWorktrees:     wtCounts[rt.Config.Project],
			PluginCount:         len(rt.Config.Plugins),
			DataCollectionCount: len(rt.Config.DataCollections),
			DocsEnabled:         rt.Docs != nil && rt.Docs.Enabled(),
			TasksEnabled:        tasksEnabledFor(rt.Config),
			CrewEnabled:         rt.Crew != nil && rt.Crew.Enabled(),
			CrewScope:           crewScopeFor(rt.Config),
			Services:            services,
		})
	}
	hubMode := s.hubMode
	defaultProject := s.defaultProject
	hubFile := s.hubFile
	hubCfg := s.hubConfig
	s.mu.RUnlock()

	defaultTheme := "obsidian-gold"
	var themeOverrides map[string]string
	scanDirs := make([]hubSettingsScanDir, 0)
	if hubCfg != nil {
		if strings.TrimSpace(hubCfg.Theme) != "" {
			defaultTheme = strings.TrimSpace(hubCfg.Theme)
		}
		if len(hubCfg.ThemeOverrides) > 0 {
			themeOverrides = make(map[string]string, len(hubCfg.ThemeOverrides))
			for k, v := range hubCfg.ThemeOverrides {
				themeOverrides[k] = v
			}
		}
		for _, sd := range hubCfg.ScanDirs {
			scanDirs = append(scanDirs, hubSettingsScanDir{
				Path:                sd.Path,
				TitlePrefix:         sd.TitlePrefix,
				Kinds:               sd.Kinds,
				IncludeMediaModules: sd.IncludeMediaModules,
				StoreDir:            sd.StoreDir,
			})
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"hubMode":        hubMode,
		"canRestart":     s.onRestart != nil,
		"defaultProject": defaultProject,
		"uptimeSec":      int(time.Since(s.startedAt).Seconds()),
		"startedAt":      s.startedAt.Format(time.RFC3339),
		"platform":       runtime.GOOS + "/" + runtime.GOARCH,
		"goVersion":      runtime.Version(),
		"publicUrl":      s.publicURL,
		"localApiUrl":    s.localAPIURL,
		"hubFile":        hubFile,
		"repoRoot":       s.repoRoot,
		"hubStoreDir":    s.hubStoreDir,
		"imageGenHubDir": s.imageGenHubDir,
		"parahumanPacks": s.parahumanPacks,
		"motionPacks":    s.motionPacks,
		"theme": map[string]any{
			"defaultTheme": defaultTheme,
			"overrides":    themeOverrides,
		},
		"scanDirs": scanDirs,
		"projects": projects,
	})
}

func (s *Server) handleHubRestart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "POST required")
		return
	}
	if s.onRestart == nil {
		writeError(w, http.StatusNotImplemented, "hub self-restart is not enabled for this server instance")
		return
	}
	if !s.restarting.CompareAndSwap(false, true) {
		writeJSON(w, http.StatusAccepted, map[string]any{
			"ok":         true,
			"restarting": true,
			"message":    "Hub restart already in progress",
		})
		return
	}

	writeJSON(w, http.StatusAccepted, map[string]any{
		"ok":         true,
		"restarting": true,
		"message":    "Hub restart initiated",
	})
	if flusher, ok := w.(http.Flusher); ok {
		flusher.Flush()
	}

	go func() {
		time.Sleep(150 * time.Millisecond)
		s.onRestart()
	}()
}
