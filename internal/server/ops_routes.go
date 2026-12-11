package server

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/jobs"
)

// dispatchOpsRoutes handles generic generated-data freshness (`/freshness`) and serialized
// long-running project tool jobs (`/tools`, `/tools/:id/run`) backed by internal/jobs.
func (s *Server) dispatchOpsRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	switch {
	case sub == "freshness" && r.Method == http.MethodGet:
		s.handleFreshnessGet(rt, w, r)
		return true
	case sub == "tools" && r.Method == http.MethodGet:
		s.handleToolsList(rt, w, r)
		return true
	case strings.HasPrefix(sub, "tools/") && strings.HasSuffix(sub, "/run") && r.Method == http.MethodPost:
		rawID := strings.TrimSuffix(strings.TrimPrefix(sub, "tools/"), "/run")
		toolID, _ := url.PathUnescape(rawID)
		s.handleToolRun(rt, toolID, w, r)
		return true
	default:
		return false
	}
}

type freshnessReport struct {
	ID                  string   `json:"id"`
	Label               string   `json:"label"`
	ManifestPath        string   `json:"manifestPath"`
	ManifestResolved    string   `json:"manifestResolved,omitempty"`
	ManifestSource      string   `json:"manifestSource,omitempty"` // "worktree" | "main"
	ManifestFound       bool     `json:"manifestFound"`
	RecordedCommit      string   `json:"recordedCommit,omitempty"`
	HeadCommit          string   `json:"headCommit,omitempty"`
	ExportedAt          string   `json:"exportedAt,omitempty"`
	Fingerprint         string   `json:"fingerprint,omitempty"`
	CommitsSince        int      `json:"commitsSince"`
	WatchedCommitsSince int      `json:"watchedCommitsSince"`
	DirtyAtExport       bool     `json:"dirtyAtExport"`
	DirtyNow            bool     `json:"dirtyNow"`
	DirtyFiles          []string `json:"dirtyFiles,omitempty"`
	ExporterBuilt       *bool    `json:"exporterBuilt,omitempty"`
	ConfigChanged       bool     `json:"configChanged"`
	Stale               bool     `json:"stale"`
	GeneratorNote       string   `json:"generatorNote,omitempty"`
	Error               string   `json:"error,omitempty"`
}

func jsonPathValue(doc any, dotPath string) (any, bool) {
	p := strings.TrimSpace(dotPath)
	if p == "" {
		return nil, false
	}
	cur := doc
	for _, seg := range strings.Split(p, ".") {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		next, exists := m[seg]
		if !exists {
			return nil, false
		}
		cur = next
	}
	return cur, true
}

func jsonPathString(doc any, dotPath string) string {
	if v, ok := jsonPathValue(doc, dotPath); ok {
		if s, ok := v.(string); ok {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func jsonPathBool(doc any, dotPath string) bool {
	if v, ok := jsonPathValue(doc, dotPath); ok {
		if b, ok := v.(bool); ok {
			return b
		}
	}
	return false
}

func (s *Server) computeFreshnessReport(rt *ProjectRuntime, check config.FreshnessCheckConfig) freshnessReport {
	rep := freshnessReport{
		ID:            check.ID,
		Label:         check.Label,
		ManifestPath:  check.ManifestPath,
		GeneratorNote: check.GeneratorNote,
	}
	if rep.Label == "" {
		rep.Label = rep.ID
	}
	root := rt.Config.RootDir
	mainRoot := s.mainRootDirFor(rt)
	svcArgs := s.serviceArgMap(rt)

	if headOut, err := runDataGit(root, "rev-parse", "HEAD"); err == nil {
		rep.HeadCommit = strings.TrimSpace(headOut)
	}

	// Resolve a check path supporting {worktree}, {main}, {serviceArg:<key>}, plus automatic
	// worktree fallback to matching resolved serviceArgs or mainRoot when worktree lacks the file.
	resolveCheckPath := func(raw string) (string, string) {
		expanded := expandToolTemplate(strings.TrimSpace(raw), root, mainRoot, svcArgs)
		if filepath.IsAbs(expanded) {
			src := "worktree"
			if rt.IsWorktree && strings.HasPrefix(filepath.Clean(expanded), filepath.Clean(mainRoot)+string(filepath.Separator)) {
				src = "main"
			}
			return expanded, src
		}
		wtCand := rt.Config.ResolvePath(expanded)
		if _, err := os.Stat(wtCand); err == nil {
			return wtCand, "worktree"
		}
		if rt.IsWorktree {
			// Check if any resolved serviceArg directory/file matches this path (e.g. golden -> main's golden-seed, exporter -> main's GoldenSeed.dll)
			base := filepath.Base(expanded)
			parentBase := filepath.Base(filepath.Dir(expanded))
			for _, v := range svcArgs {
				if v == "" {
					continue
				}
				if filepath.Base(v) == base {
					if _, err := os.Stat(v); err == nil {
						return v, "main"
					}
				}
				if parentBase != "." && parentBase != "/" && filepath.Base(v) == parentBase {
					cand := filepath.Join(v, base)
					if _, err := os.Stat(cand); err == nil {
						return cand, "main"
					}
				}
			}
			mainCand := filepath.Join(mainRoot, filepath.FromSlash(expanded))
			if _, err := os.Stat(mainCand); err == nil {
				return mainCand, "main"
			}
		}
		return wtCand, "worktree"
	}

	// Exporter built check (works even when manifest isn't generated yet)
	if strings.TrimSpace(check.ExporterPath) != "" {
		expAbs, _ := resolveCheckPath(check.ExporterPath)
		_, err := os.Stat(expAbs)
		built := err == nil
		rep.ExporterBuilt = &built
	}

	// Dirty files under watched paths
	statusArgs := []string{"status", "--porcelain=v1", "--untracked-files=all"}
	if len(check.WatchPaths) > 0 {
		statusArgs = append(statusArgs, "--")
		statusArgs = append(statusArgs, check.WatchPaths...)
	}
	if stOut, err := runDataGit(root, statusArgs...); err == nil {
		for _, line := range strings.Split(stOut, "\n") {
			if len(line) < 4 {
				continue
			}
			rep.DirtyNow = true
			if len(rep.DirtyFiles) < 40 {
				p := strings.TrimSpace(line[3:])
				p = strings.Trim(p, `"`)
				rep.DirtyFiles = append(rep.DirtyFiles, filepath.ToSlash(p))
			}
		}
	}

	// Read export manifest JSON
	manifestAbs, manifestSource := resolveCheckPath(check.ManifestPath)
	rep.ManifestResolved = manifestAbs
	rep.ManifestSource = manifestSource
	raw, err := os.ReadFile(manifestAbs)
	if err != nil {
		rep.ManifestFound = false
		rep.Stale = true
		return rep
	}
	rep.ManifestFound = true
	var doc any
	if err := json.Unmarshal(raw, &doc); err != nil {
		rep.Error = "invalid manifest JSON: " + err.Error()
		rep.Stale = true
		return rep
	}

	commitPath := check.CommitPath
	if commitPath == "" {
		commitPath = "source.commit"
	}
	dirtyPath := check.DirtyAtExportPath
	if dirtyPath == "" {
		dirtyPath = "source.dirty"
	}
	exportedAtPath := check.ExportedAtPath
	if exportedAtPath == "" {
		exportedAtPath = "exportedAt"
	}
	fpPath := check.FingerprintPath
	if fpPath == "" {
		fpPath = "world.fingerprint"
	}

	rep.RecordedCommit = jsonPathString(doc, commitPath)
	rep.DirtyAtExport = jsonPathBool(doc, dirtyPath)
	rep.ExportedAt = jsonPathString(doc, exportedAtPath)
	rep.Fingerprint = jsonPathString(doc, fpPath)

	if rep.RecordedCommit != "" && rep.HeadCommit != "" {
		if cntOut, err := runDataGit(root, "rev-list", "--count", rep.RecordedCommit+"..HEAD"); err == nil {
			rep.CommitsSince, _ = strconv.Atoi(strings.TrimSpace(cntOut))
		}
		if len(check.WatchPaths) > 0 {
			args := append([]string{"rev-list", "--count", rep.RecordedCommit + "..HEAD", "--"}, check.WatchPaths...)
			if wOut, err := runDataGit(root, args...); err == nil {
				rep.WatchedCommitsSince, _ = strconv.Atoi(strings.TrimSpace(wOut))
			}
		} else {
			rep.WatchedCommitsSince = rep.CommitsSince
		}
	}

	// Optional config drift check (compare current configPath against manifest.config on ConfigKeys)
	if strings.TrimSpace(check.ConfigPath) != "" {
		if cfgRaw, err := os.ReadFile(rt.Config.ResolvePath(check.ConfigPath)); err == nil {
			var curCfg map[string]any
			if json.Unmarshal(cfgRaw, &curCfg) == nil {
				if manCfgRaw, ok := jsonPathValue(doc, "config"); ok {
					if manCfg, ok := manCfgRaw.(map[string]any); ok {
						keys := check.ConfigKeys
						if len(keys) == 0 {
							for k := range curCfg {
								keys = append(keys, k)
							}
						}
						for _, k := range keys {
							if !reflect.DeepEqual(curCfg[k], manCfg[k]) {
								rep.ConfigChanged = true
								break
							}
						}
					}
				}
			}
		}
	}

	rep.Stale = rep.WatchedCommitsSince > 0 || rep.DirtyNow || rep.DirtyAtExport || rep.ConfigChanged || (rep.ExporterBuilt != nil && !*rep.ExporterBuilt)
	return rep
}

func (s *Server) handleFreshnessGet(rt *ProjectRuntime, w http.ResponseWriter, _ *http.Request) {
	reports := make([]freshnessReport, 0, len(rt.Config.Freshness))
	for _, check := range rt.Config.Freshness {
		reports = append(reports, s.computeFreshnessReport(rt, check))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"project":    rt.Config.Project,
		"isWorktree": rt.IsWorktree,
		"worktreeId": rt.WorktreeID,
		"checks":     reports,
	})
}

func toolLockHostKey(projectID string, tool config.ToolJobConfig) string {
	lk := strings.TrimSpace(tool.LockKey)
	if lk == "" {
		lk = tool.ID
	}
	return "lock:" + projectID + ":" + lk
}

func (s *Server) findActiveLockJob(hostKey string) (jobs.JobRecord, bool) {
	for _, j := range s.scheduler.List("") {
		if j.Host == hostKey && (j.Status == jobs.StatusRunning || j.Status == jobs.StatusQueued) {
			return j, true
		}
	}
	return jobs.JobRecord{}, false
}

func (s *Server) handleToolsList(rt *ProjectRuntime, w http.ResponseWriter, _ *http.Request) {
	out := make([]map[string]any, 0, len(rt.Config.ToolJobs))
	for _, tj := range rt.Config.ToolJobs {
		hostKey := toolLockHostKey(rt.Config.Project, tj)
		active, busy := s.findActiveLockJob(hostKey)
		mode := strings.TrimSpace(tj.LockMode)
		if mode == "" {
			mode = "queue"
		}
		entry := map[string]any{
			"id":             tj.ID,
			"label":          tj.Label,
			"lockKey":        tj.LockKey,
			"lockMode":       mode,
			"timeoutSeconds": tj.TimeoutSeconds,
			"args":           tj.Args,
			"busy":           busy,
		}
		if busy {
			entry["activeJobId"] = active.ID
			entry["activeStatus"] = active.Status
		}
		out = append(out, entry)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"project":    rt.Config.Project,
		"isWorktree": rt.IsWorktree,
		"tools":      out,
	})
}

func (s *Server) mainRootDirFor(rt *ProjectRuntime) string {
	if !rt.IsWorktree || rt.MainProjectID == "" {
		return rt.Config.RootDir
	}
	s.mu.RLock()
	mainRT := s.projects[rt.MainProjectID]
	s.mu.RUnlock()
	if mainRT != nil {
		return mainRT.Config.RootDir
	}
	return rt.Config.RootDir
}

func (s *Server) serviceArgMap(rt *ProjectRuntime) map[string]string {
	if len(rt.ResolvedServiceArgs) > 0 {
		return rt.ResolvedServiceArgs
	}
	mainRoot := s.mainRootDirFor(rt)
	var specs []config.WorktreeServiceArg
	if rt.Config.Worktrees != nil {
		specs = rt.Config.Worktrees.ServiceArgs
	}
	if len(specs) == 0 && rt.IsWorktree && rt.MainProjectID != "" {
		s.mu.RLock()
		mainRT := s.projects[rt.MainProjectID]
		s.mu.RUnlock()
		if mainRT != nil && mainRT.Config.Worktrees != nil {
			specs = mainRT.Config.Worktrees.ServiceArgs
		}
	}
	if len(specs) == 0 {
		return nil
	}
	resolved, _, err := resolveWorktreeServiceArgs(specs, nil, rt.Config.RootDir, mainRoot, false)
	if err != nil {
		return nil
	}
	out := make(map[string]string, len(resolved))
	for _, ra := range resolved {
		if strings.TrimSpace(ra.Resolved) != "" {
			out[ra.Key] = ra.Resolved
		}
	}
	return out
}

func expandToolTemplate(raw, wtRoot, mainRoot string, serviceArgs map[string]string) string {
	r := strings.ReplaceAll(raw, "{worktree}", wtRoot)
	r = strings.ReplaceAll(r, "{main}", mainRoot)
	for k, v := range serviceArgs {
		r = strings.ReplaceAll(r, "{serviceArg:"+k+"}", v)
	}
	return r
}

func validateToolArgs(rt *ProjectRuntime, mainRoot string, serviceArgs map[string]string, specs []config.ToolJobArgConfig, provided map[string]any) ([]string, error) {
	var cli []string
	wtRoot := rt.Config.RootDir
	for _, spec := range specs {
		val, exists := provided[spec.Key]
		if !exists || val == nil {
			if spec.Default != nil {
				val = spec.Default
				exists = true
			} else if spec.Required {
				return nil, fmt.Errorf("missing required argument %q", spec.Key)
			} else {
				continue
			}
		}

		appendArg := func(rendered string) {
			if strings.TrimSpace(spec.Flag) != "" {
				cli = append(cli, spec.Flag, rendered)
			} else {
				cli = append(cli, rendered)
			}
		}

		switch spec.Kind {
		case "bool":
			b, ok := val.(bool)
			if !ok {
				return nil, fmt.Errorf("argument %q must be boolean", spec.Key)
			}
			if b && strings.TrimSpace(spec.Flag) != "" {
				cli = append(cli, spec.Flag)
			}
		case "int":
			f, ok := val.(float64)
			if !ok || math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f {
				return nil, fmt.Errorf("argument %q must be an integer", spec.Key)
			}
			if spec.Min != nil && f < *spec.Min {
				return nil, fmt.Errorf("argument %q (%v) below minimum %v", spec.Key, f, *spec.Min)
			}
			if spec.Max != nil && f > *spec.Max {
				return nil, fmt.Errorf("argument %q (%v) exceeds maximum %v", spec.Key, f, *spec.Max)
			}
			appendArg(strconv.FormatInt(int64(f), 10))
		case "float":
			f, ok := val.(float64)
			if !ok || math.IsNaN(f) || math.IsInf(f, 0) {
				return nil, fmt.Errorf("argument %q must be a finite number", spec.Key)
			}
			if spec.Min != nil && f < *spec.Min {
				return nil, fmt.Errorf("argument %q (%v) below minimum %v", spec.Key, f, *spec.Min)
			}
			if spec.Max != nil && f > *spec.Max {
				return nil, fmt.Errorf("argument %q (%v) exceeds maximum %v", spec.Key, f, *spec.Max)
			}
			appendArg(strconv.FormatFloat(f, 'f', -1, 64))
		case "choice":
			str, ok := val.(string)
			if !ok {
				return nil, fmt.Errorf("argument %q must be a string choice", spec.Key)
			}
			allowed := false
			for _, c := range spec.Choices {
				if c == str {
					allowed = true
					break
				}
			}
			if !allowed {
				return nil, fmt.Errorf("argument %q value %q not in allowed choices %v", spec.Key, str, spec.Choices)
			}
			appendArg(str)
		case "path":
			str, ok := val.(string)
			if !ok || strings.TrimSpace(str) == "" {
				return nil, fmt.Errorf("argument %q must be a non-empty path", spec.Key)
			}
			expanded := expandToolTemplate(strings.TrimSpace(str), wtRoot, mainRoot, serviceArgs)
			if !filepath.IsAbs(expanded) {
				expanded = filepath.Join(wtRoot, expanded)
			}
			resolved, err := evalSymlinksWithMissingTail(expanded)
			if err != nil {
				return nil, fmt.Errorf("argument %q invalid path: %w", spec.Key, err)
			}
			roots := spec.Roots
			if len(roots) == 0 {
				roots = []string{"{worktree}"}
			}
			confined := false
			for _, rTpl := range roots {
				rAbs := expandToolTemplate(rTpl, wtRoot, mainRoot, serviceArgs)
				if !filepath.IsAbs(rAbs) {
					rAbs = filepath.Join(wtRoot, rAbs)
				}
				rReal, rErr := evalSymlinksWithMissingTail(rAbs)
				if rErr != nil {
					continue
				}
				rel, relErr := filepath.Rel(rReal, resolved)
				if relErr == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
					confined = true
					break
				}
			}
			if !confined {
				return nil, fmt.Errorf("argument %q path %q escapes allowed roots", spec.Key, str)
			}
			appendArg(resolved)
		default: // "string"
			str, ok := val.(string)
			if !ok {
				return nil, fmt.Errorf("argument %q must be a string", spec.Key)
			}
			if strings.HasPrefix(str, "-") && strings.TrimSpace(spec.Flag) == "" {
				return nil, fmt.Errorf("positional string argument %q must not start with '-'", spec.Key)
			}
			if spec.Pattern != "" {
				re, err := regexp.Compile(spec.Pattern)
				if err != nil {
					return nil, fmt.Errorf("invalid pattern on argument %q: %w", spec.Key, err)
				}
				if !re.MatchString(str) {
					return nil, fmt.Errorf("argument %q value %q does not match pattern %q", spec.Key, str, spec.Pattern)
				}
			}
			appendArg(str)
		}
	}
	return cli, nil
}

func (s *Server) handleToolRun(rt *ProjectRuntime, toolID string, w http.ResponseWriter, r *http.Request) {
	var tool *config.ToolJobConfig
	for i := range rt.Config.ToolJobs {
		if rt.Config.ToolJobs[i].ID == toolID {
			tool = &rt.Config.ToolJobs[i]
			break
		}
	}
	if tool == nil {
		writeError(w, http.StatusNotFound, fmt.Sprintf("unknown tool job %q", toolID))
		return
	}
	if len(tool.Command) == 0 {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("tool job %q has empty command", toolID))
		return
	}

	var body struct {
		Args  map[string]any `json:"args"`
		Label string         `json:"label,omitempty"`
	}
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(strings.TrimSpace(string(rawBody))) > 0 {
		if err := json.Unmarshal(rawBody, &body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
	}

	mainRoot := s.mainRootDirFor(rt)
	wtRoot := rt.Config.RootDir
	serviceArgs := s.serviceArgMap(rt)
	extraArgs, err := validateToolArgs(rt, mainRoot, serviceArgs, tool.Args, body.Args)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	hostKey := toolLockHostKey(rt.Config.Project, *tool)
	if strings.EqualFold(strings.TrimSpace(tool.LockMode), "reject") {
		if active, busy := s.findActiveLockJob(hostKey); busy {
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":       fmt.Sprintf("tool %q is already running (%s)", tool.ID, active.ID),
				"activeJobId": active.ID,
				"status":      active.Status,
			})
			return
		}
	}

	cmd := make([]string, 0, len(tool.Command)+len(extraArgs))
	for _, part := range tool.Command {
		cmd = append(cmd, expandToolTemplate(part, wtRoot, mainRoot, serviceArgs))
	}
	cmd = append(cmd, extraArgs...)

	workDir := wtRoot
	if strings.TrimSpace(tool.Cwd) != "" {
		workDir = rt.Config.ResolvePath(expandToolTemplate(tool.Cwd, wtRoot, mainRoot, serviceArgs))
	}
	label := strings.TrimSpace(body.Label)
	if label == "" {
		label = tool.Label
	}
	if label == "" {
		label = tool.ID
	}

	rec, err := s.scheduler.SubmitCommand(jobs.CommandSpec{
		Project: rt.Config.Project,
		Stage:   "tool:" + tool.ID,
		Label:   label,
		Host:    hostKey,
		WorkDir: workDir,
		LogDir:  filepath.Join(rt.Config.RootDir, ".asset-studio", "job-logs"),
		Command: cmd,
		Env: map[string]string{
			"ASSET_STUDIO_API":     s.localAPIURL,
			"ASSET_STUDIO_PROJECT": rt.Config.Project,
			"ASSET_STUDIO_HUB_URL": s.publicURL,
		},
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]any{
		"ok":  true,
		"job": rec,
	})
}
