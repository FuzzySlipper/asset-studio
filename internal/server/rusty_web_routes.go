package server

import (
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/playtest"
)

// RustyWebPreset is the built-in Studio plugin preset that gives any non-Tales Rusty Engine
// project a same-origin Play in Browser tab with staleness checks, one-click `rusty build --web`
// rebuilds, and an optional live-debug console (`window.rustyDebug.execute`).
const RustyWebPreset = "rusty-web"

func (s *Server) registerRustyWebRoutes() {
	s.mux.HandleFunc("/rusty-web/", s.handleRustyWebStatic)
}

func resolveConfinedSubpath(rootDir, baseDir, rawRel string) (string, error) {
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", fmt.Errorf("invalid project root: %w", err)
	}
	rel := strings.TrimSpace(rawRel)
	if rel == "" || rel == "." {
		return baseDir, nil
	}
	if filepath.IsAbs(rel) {
		return "", fmt.Errorf("path %q must be relative to project root", rel)
	}
	cand := filepath.Join(baseDir, filepath.Clean(rel))
	absCand, err := filepath.Abs(cand)
	if err != nil {
		return "", fmt.Errorf("invalid path %q: %w", rel, err)
	}
	check, err := filepath.Rel(absRoot, absCand)
	if err != nil || check == ".." || strings.HasPrefix(check, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("path %q escapes project root", rel)
	}
	return absCand, nil
}

func resolveRustyWebTarget(rt *ProjectRuntime, plugin config.PluginConfig) (playtest.RustyWebTarget, error) {
	absRoot, err := filepath.Abs(rt.Config.RootDir)
	if err != nil {
		return playtest.RustyWebTarget{}, fmt.Errorf("invalid project root: %w", err)
	}

	rawWorkDir, _ := plugin.Config["workDir"].(string)
	workDir, err := resolveConfinedSubpath(absRoot, absRoot, rawWorkDir)
	if err != nil {
		return playtest.RustyWebTarget{}, fmt.Errorf("invalid config.workDir: %w", err)
	}

	rawWebDir, _ := plugin.Config["webDir"].(string)
	if strings.TrimSpace(rawWebDir) == "" {
		rawWebDir = ".runtime/web-preview"
	}
	webDir, err := resolveConfinedSubpath(absRoot, workDir, rawWebDir)
	if err != nil {
		return playtest.RustyWebTarget{}, fmt.Errorf("invalid config.webDir: %w", err)
	}

	rawProj, _ := plugin.Config["project"].(string)
	projectFile := ""
	if strings.TrimSpace(rawProj) != "" {
		absProj, err := resolveConfinedSubpath(absRoot, workDir, rawProj)
		if err != nil {
			return playtest.RustyWebTarget{}, fmt.Errorf("invalid config.project: %w", err)
		}
		if rel, err := filepath.Rel(workDir, absProj); err == nil {
			projectFile = filepath.ToSlash(rel)
		} else {
			projectFile = strings.TrimSpace(rawProj)
		}
	}

	liveDebug := true
	if v, ok := plugin.Config["liveDebug"].(bool); ok {
		liveDebug = v
	}

	pageURL := "/rusty-web/" + url.PathEscape(rt.Config.Project) + "/" + url.PathEscape(plugin.ID) + "/"
	return playtest.RustyWebTarget{
		Key:         rt.Config.Project + "/" + plugin.ID,
		ProjectRoot: absRoot,
		WorkDir:     workDir,
		ProjectFile: projectFile,
		WebDir:      webDir,
		LiveDebug:   liveDebug,
		PageURL:     pageURL,
	}, nil
}

// dispatchRustyWebRoutes serves per-project preset API endpoints:
//   - GET  /api/v1/p/<project>/rusty-web/<plugin>/status
//   - POST /api/v1/p/<project>/rusty-web/<plugin>/rebuild[?sync=1]
func (s *Server) dispatchRustyWebRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	rest, ours := strings.CutPrefix(sub, "rusty-web/")
	if !ours {
		return false
	}
	parts := strings.Split(strings.Trim(rest, "/"), "/")
	if len(parts) < 2 {
		writeError(w, http.StatusNotFound, "rusty-web plugin and action required")
		return true
	}
	pluginID := parts[0]
	action := parts[1]

	plugin, ok := rt.Plugins.PluginByID(pluginID)
	if !ok || !strings.EqualFold(strings.TrimSpace(plugin.Preset), RustyWebPreset) {
		writeError(w, http.StatusNotFound, fmt.Sprintf("no plugin %q with preset %q", pluginID, RustyWebPreset))
		return true
	}
	target, err := resolveRustyWebTarget(rt, plugin)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return true
	}

	switch {
	case action == "status" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, s.rustyWeb.Status(target))
		return true
	case action == "rebuild" && r.Method == http.MethodPost:
		if r.URL.Query().Get("sync") == "1" {
			st, output, err := s.rustyWeb.Rebuild(r.Context(), target)
			if err != nil {
				writeJSON(w, http.StatusBadGateway, map[string]any{
					"ok":     false,
					"error":  err.Error(),
					"output": output,
					"status": st,
				})
				return true
			}
			writeJSON(w, http.StatusOK, map[string]any{
				"ok":     true,
				"output": output,
				"status": st,
			})
			return true
		}
		started, err := s.rustyWeb.StartRebuild(target)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{
				"ok":    false,
				"error": err.Error(),
			})
			return true
		}
		writeJSON(w, http.StatusAccepted, map[string]any{
			"ok":             true,
			"started":        started,
			"alreadyRunning": !started,
			"rebuilding":     true,
			"status":         s.rustyWeb.Status(target),
		})
		return true
	default:
		writeError(w, http.StatusMethodNotAllowed, "unsupported rusty-web route or method")
		return true
	}
}

// handleRustyWebStatic serves `/rusty-web/<project>/<plugin>/<rel>` with an isolated
// per-plugin Service Worker scope and ETag + no-cache revalidation.
func (s *Server) handleRustyWebStatic(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeError(w, http.StatusMethodNotAllowed, "GET required")
		return
	}
	trimmed := strings.TrimPrefix(r.URL.Path, "/rusty-web/")
	slash1 := strings.IndexByte(trimmed, '/')
	if slash1 <= 0 {
		http.Error(w, "project and plugin required", http.StatusNotFound)
		return
	}
	projectID, err := url.PathUnescape(trimmed[:slash1])
	if err != nil || strings.TrimSpace(projectID) == "" {
		http.Error(w, "invalid project", http.StatusBadRequest)
		return
	}
	afterProj := trimmed[slash1+1:]
	if afterProj == "" {
		http.Error(w, "plugin required", http.StatusNotFound)
		return
	}
	slash2 := strings.IndexByte(afterProj, '/')
	if slash2 < 0 {
		// Redirect `/rusty-web/<project>/<plugin>` -> `/rusty-web/<project>/<plugin>/`
		// so relative assets (`./main.mjs`, `product-bootstrap.json`, `./files.sw.js`) resolve cleanly.
		target := "/rusty-web/" + url.PathEscape(projectID) + "/" + afterProj + "/"
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		http.Redirect(w, r, target, http.StatusTemporaryRedirect)
		return
	}
	pluginID, err := url.PathUnescape(afterProj[:slash2])
	if err != nil || strings.TrimSpace(pluginID) == "" {
		http.Error(w, "invalid plugin", http.StatusBadRequest)
		return
	}
	rel := afterProj[slash2+1:]
	if rel == "" || strings.HasSuffix(rel, "/") {
		rel += "index.html"
	}

	rt, ok := s.getProject(projectID)
	if !ok || rt == nil {
		http.Error(w, "unknown project", http.StatusNotFound)
		return
	}
	plugin, ok := rt.Plugins.PluginByID(pluginID)
	if !ok || !strings.EqualFold(strings.TrimSpace(plugin.Preset), RustyWebPreset) {
		http.Error(w, "rusty-web plugin not found", http.StatusNotFound)
		return
	}
	target, err := resolveRustyWebTarget(rt, plugin)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	lower := strings.ToLower(rel)
	switch {
	case strings.HasSuffix(lower, ".mjs"), strings.HasSuffix(lower, ".js"):
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	case strings.HasSuffix(lower, ".wasm"):
		w.Header().Set("Content-Type", "application/wasm")
	case strings.HasSuffix(lower, ".rpak"):
		w.Header().Set("Content-Type", "application/octet-stream")
	}

	if lower == "files.sw.js" {
		w.Header().Set("Service-Worker-Allowed", target.PageURL)
	}

	w.Header().Set("Cache-Control", "no-cache")
	if absRoot, err := filepath.Abs(target.WebDir); err == nil {
		cand := filepath.Join(absRoot, filepath.Clean("/"+rel))
		if absCand, err := filepath.Abs(cand); err == nil {
			if relCheck, err := filepath.Rel(absRoot, absCand); err == nil && !strings.HasPrefix(relCheck, "..") {
				if info, err := os.Stat(absCand); err == nil && !info.IsDir() {
					w.Header().Set("ETag", fmt.Sprintf(`"%x-%x"`, info.ModTime().UnixNano(), info.Size()))
				}
			}
		}
	}

	serveConfinedFile(w, r, target.WebDir, rel)
}
