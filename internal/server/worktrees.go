package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/catalog"
	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/docs"
	"github.com/FuzzySlipper/asset-studio/internal/packstore"
	"github.com/FuzzySlipper/asset-studio/internal/plugins"
)

const (
	defaultWorktreeMaxActive   = 2
	defaultWorktreeIdleTimeout = 20 * time.Minute
)

// gitWorktreeInfo describes one checkout reported by `git worktree list --porcelain`.
type gitWorktreeInfo struct {
	ID       string `json:"id"`
	Path     string `json:"path"`
	Branch   string `json:"branch,omitempty"`
	Head     string `json:"head,omitempty"`
	Detached bool   `json:"detached,omitempty"`
	IsMain   bool   `json:"isMain"`
}

// ResolvedWorktreeArg describes the validated, active value of one declared WorktreeServiceArg.
type ResolvedWorktreeArg struct {
	Key        string                     `json:"key"`
	Flag       string                     `json:"flag"`
	Label      string                     `json:"label"`
	Kind       string                     `json:"kind"` // path | choice
	Service    string                     `json:"service,omitempty"`
	Value      string                     `json:"value"`               // selected choice ID or configured path
	Resolved   string                     `json:"resolved"`            // concrete resolved filesystem path passed to the service
	Source     string                     `json:"source"`              // worktree | main | override | missing
	Exists     bool                       `json:"exists"`              // whether Resolved currently exists on disk
	Choices    []config.WorktreeArgChoice `json:"choices,omitempty"`   // fixed choices for kind=="choice"
	Candidates []WorktreePathCandidate    `json:"candidates,omitempty"` // discovered dirs under allowed roots for kind=="path"
}

// WorktreePathCandidate is one selectable directory discovered inside a path arg's allowed roots.
type WorktreePathCandidate struct {
	Path   string `json:"path"`
	Label  string `json:"label"`
	Source string `json:"source"` // worktree | main
}

// WorktreeStatus is returned by GET /api/v1/p/<project>/worktrees.
type WorktreeStatus struct {
	ID           string                `json:"id"`
	Path         string                `json:"path"`
	Branch       string                `json:"branch,omitempty"`
	Head         string                `json:"head,omitempty"`
	Detached     bool                  `json:"detached,omitempty"`
	IsMain       bool                  `json:"isMain"`
	Active       bool                  `json:"active"`
	InFlight     int64                 `json:"inFlight"`
	LastActiveAt string                `json:"lastActiveAt,omitempty"`
	Overrides    map[string]string     `json:"overrides,omitempty"`
	ResolvedArgs []ResolvedWorktreeArg `json:"resolvedArgs,omitempty"`
}

type worktreeRuntime struct {
	mainProjectID string
	wtID          string
	wtPath        string
	rt            *ProjectRuntime
	lastActiveNS  atomic.Int64
}

func (w *worktreeRuntime) touch() {
	w.lastActiveNS.Store(time.Now().UnixNano())
}

func (w *worktreeRuntime) lastActive() time.Time {
	t := time.Unix(0, w.lastActiveNS.Load())
	if w.rt != nil && w.rt.Plugins != nil {
		if pt := w.rt.Plugins.LastActive(); pt.After(t) {
			t = pt
		}
	}
	return t
}

func (w *worktreeRuntime) inFlight() int64 {
	if w.rt != nil && w.rt.Plugins != nil {
		return w.rt.Plugins.InFlight()
	}
	return 0
}

func (w *worktreeRuntime) close() {
	if w.rt != nil && w.rt.Plugins != nil {
		w.rt.Plugins.Close()
	}
}

func worktreeMaxActive(cfg *config.ProjectConfig) int {
	if cfg != nil && cfg.Worktrees != nil && cfg.Worktrees.MaxActive > 0 {
		return cfg.Worktrees.MaxActive
	}
	return defaultWorktreeMaxActive
}

func worktreeIdleTimeout(cfg *config.ProjectConfig) time.Duration {
	if cfg != nil && cfg.Worktrees != nil && cfg.Worktrees.IdleTimeoutMinutes > 0 {
		return time.Duration(cfg.Worktrees.IdleTimeoutMinutes) * time.Minute
	}
	return defaultWorktreeIdleTimeout
}

// worktreeIDFromPath derives a deterministic, path-based worktree ID that remains stable
// across branch switches and detached HEADs.
func worktreeIDFromPath(absPath string) string {
	clean := filepath.Clean(absPath)
	base := filepath.Base(clean)
	var b strings.Builder
	for _, r := range strings.ToLower(base) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	stem := strings.Trim(b.String(), "-")
	if stem == "" {
		stem = "wt"
	}
	if len(stem) > 24 {
		stem = stem[:24]
	}
	sum := sha256.Sum256([]byte(clean))
	return stem + "-" + hex.EncodeToString(sum[:])[:6]
}

// evalSymlinksWithMissingTail resolves symlinks on the deepest existing ancestor of p
// and appends any non-existent trailing path components. Prevents symlink escape attacks
// even when the target path itself does not yet exist.
func evalSymlinksWithMissingTail(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	cur := filepath.Clean(abs)
	var tail []string
	for {
		realPath, err := filepath.EvalSymlinks(cur)
		if err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				realPath = filepath.Join(realPath, tail[i])
			}
			return filepath.Clean(realPath), nil
		}
		if !os.IsNotExist(err) {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return filepath.Clean(abs), nil
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func expandWorktreeTemplate(tpl, wtRoot, mainRoot string) string {
	s := strings.ReplaceAll(tpl, "{worktree}", wtRoot)
	s = strings.ReplaceAll(s, "{main}", mainRoot)
	return filepath.Clean(s)
}

func pathWithinRoot(candidateReal, rootReal string) bool {
	rel, err := filepath.Rel(rootReal, candidateReal)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

// validateConstrainedPath resolves symlinks on both the requested path and every declared root,
// rejecting any path that escapes all declared roots.
func validateConstrainedPath(rawPath string, rootTemplates []string, wtRoot, mainRoot string) (string, string, error) {
	rawPath = strings.TrimSpace(rawPath)
	if rawPath == "" {
		return "", "", errors.New("empty path")
	}
	if len(rootTemplates) == 0 {
		return "", "", errors.New("no allowed roots declared for path argument")
	}
	expanded := rawPath
	if strings.Contains(expanded, "{worktree}") || strings.Contains(expanded, "{main}") {
		expanded = expandWorktreeTemplate(expanded, wtRoot, mainRoot)
	} else if !filepath.IsAbs(expanded) {
		expanded = filepath.Join(wtRoot, expanded)
	}
	candReal, err := evalSymlinksWithMissingTail(expanded)
	if err != nil {
		return "", "", fmt.Errorf("resolve path: %w", err)
	}

	wtReal, _ := evalSymlinksWithMissingTail(wtRoot)
	mainReal, _ := evalSymlinksWithMissingTail(mainRoot)

	for _, rtTpl := range rootTemplates {
		rtExpanded := expandWorktreeTemplate(rtTpl, wtRoot, mainRoot)
		rtReal, rErr := evalSymlinksWithMissingTail(rtExpanded)
		if rErr != nil {
			continue
		}
		if pathWithinRoot(candReal, rtReal) {
			src := "override"
			if wtReal != "" && pathWithinRoot(candReal, wtReal) {
				src = "worktree"
			} else if mainReal != "" && pathWithinRoot(candReal, mainReal) {
				src = "main"
			}
			return candReal, src, nil
		}
	}
	return "", "", fmt.Errorf("path %q is outside declared allowed roots", rawPath)
}

func discoverPathCandidates(rootTemplates []string, wtRoot, mainRoot string) []WorktreePathCandidate {
	seen := map[string]bool{}
	var out []WorktreePathCandidate
	wtReal, _ := evalSymlinksWithMissingTail(wtRoot)

	for _, rtTpl := range rootTemplates {
		rtExpanded := expandWorktreeTemplate(rtTpl, wtRoot, mainRoot)
		rtReal, err := evalSymlinksWithMissingTail(rtExpanded)
		if err != nil {
			continue
		}
		entries, err := os.ReadDir(rtReal)
		if err != nil {
			continue
		}
		source := "main"
		if wtReal != "" && pathWithinRoot(rtReal, wtReal) {
			source = "worktree"
		}
		for _, ent := range entries {
			if strings.HasPrefix(ent.Name(), ".") {
				continue
			}
			child := filepath.Join(rtReal, ent.Name())
			childReal, cerr := evalSymlinksWithMissingTail(child)
			if cerr != nil || !pathWithinRoot(childReal, rtReal) {
				continue
			}
			fi, serr := os.Stat(childReal)
			if serr != nil || !fi.IsDir() {
				continue
			}
			if seen[childReal] {
				continue
			}
			seen[childReal] = true
			out = append(out, WorktreePathCandidate{
				Path:   childReal,
				Label:  fmt.Sprintf("%s (%s)", ent.Name(), source),
				Source: source,
			})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Source != out[j].Source {
			return out[i].Source == "worktree"
		}
		return out[i].Label < out[j].Label
	})
	return out
}

// resolveWorktreeServiceArgs validates overrides and resolves defaults/fallbacks for all declared
// WorktreeServiceArg entries. Returns resolved metadata and per-service extra CLI args.
func resolveWorktreeServiceArgs(
	specs []config.WorktreeServiceArg,
	overrides map[string]string,
	wtRoot, mainRoot string,
	includeCandidates bool,
) ([]ResolvedWorktreeArg, map[string][]string, error) {
	// Reject unknown override keys upfront.
	specByKey := make(map[string]config.WorktreeServiceArg, len(specs))
	for _, sp := range specs {
		specByKey[sp.Key] = sp
	}
	for k := range overrides {
		if _, ok := specByKey[k]; !ok {
			return nil, nil, fmt.Errorf("unknown worktree service arg %q", k)
		}
	}

	resolvedList := make([]ResolvedWorktreeArg, 0, len(specs))
	cliArgsByService := make(map[string][]string)

	for _, sp := range specs {
		label := sp.Label
		if label == "" {
			label = sp.Key
		}
		ov := strings.TrimSpace(overrides[sp.Key])
		item := ResolvedWorktreeArg{
			Key:     sp.Key,
			Flag:    sp.Flag,
			Label:   label,
			Kind:    sp.Kind,
			Service: sp.Service,
		}

		switch strings.ToLower(strings.TrimSpace(sp.Kind)) {
		case "path":
			if includeCandidates {
				item.Candidates = discoverPathCandidates(sp.Roots, wtRoot, mainRoot)
			}
			if ov != "" {
				realPath, src, err := validateConstrainedPath(ov, sp.Roots, wtRoot, mainRoot)
				if err != nil {
					return nil, nil, fmt.Errorf("arg %q: %w", sp.Key, err)
				}
				_, statErr := os.Stat(realPath)
				item.Value = realPath
				item.Resolved = realPath
				item.Source = src
				item.Exists = statErr == nil
			} else {
				// Smart fresh-worktree default: prefer Default if it exists on disk, else Fallback.
				var chosenPath, chosenSrc string
				var exists bool
				for _, tpl := range []string{sp.Default, sp.Fallback} {
					if strings.TrimSpace(tpl) == "" {
						continue
					}
					realPath, src, err := validateConstrainedPath(tpl, sp.Roots, wtRoot, mainRoot)
					if err != nil {
						continue
					}
					if _, serr := os.Stat(realPath); serr == nil {
						chosenPath, chosenSrc, exists = realPath, src, true
						break
					}
					if chosenPath == "" {
						chosenPath, chosenSrc = realPath, "missing"
					}
				}
				item.Value = chosenPath
				item.Resolved = chosenPath
				item.Source = chosenSrc
				item.Exists = exists
			}
			if item.Resolved != "" && sp.Flag != "" {
				cliArgsByService[sp.Service] = append(cliArgsByService[sp.Service], sp.Flag, item.Resolved)
			}

		case "choice":
			item.Choices = sp.Choices
			wanted := ov
			if wanted == "" {
				wanted = strings.TrimSpace(sp.Default)
			}
			if wanted == "" {
				wanted = "auto"
			}
			var matchedChoice *config.WorktreeArgChoice
			for i := range sp.Choices {
				if sp.Choices[i].ID == wanted {
					matchedChoice = &sp.Choices[i]
					break
				}
			}
			if wanted != "auto" && matchedChoice == nil {
				return nil, nil, fmt.Errorf("arg %q: invalid choice %q", sp.Key, wanted)
			}

			var resolvedPath, resolvedSrc string
			var exists bool
			if wanted == "auto" || (matchedChoice != nil && strings.TrimSpace(matchedChoice.Path) == "") {
				// Auto-select the first concrete choice whose path exists on disk (e.g. worktree -> main).
				for _, ch := range sp.Choices {
					if ch.ID == "auto" || strings.TrimSpace(ch.Path) == "" {
						continue
					}
					exp := expandWorktreeTemplate(ch.Path, wtRoot, mainRoot)
					realPath, err := evalSymlinksWithMissingTail(exp)
					if err != nil {
						continue
					}
					if _, serr := os.Stat(realPath); serr == nil {
						resolvedPath = realPath
						resolvedSrc = ch.ID
						exists = true
						break
					}
					if resolvedPath == "" {
						resolvedPath = realPath
						resolvedSrc = "missing"
					}
				}
			} else {
				exp := expandWorktreeTemplate(matchedChoice.Path, wtRoot, mainRoot)
				realPath, err := evalSymlinksWithMissingTail(exp)
				if err != nil {
					return nil, nil, fmt.Errorf("arg %q: %w", sp.Key, err)
				}
				_, serr := os.Stat(realPath)
				resolvedPath = realPath
				resolvedSrc = matchedChoice.ID
				exists = serr == nil
			}
			item.Value = wanted
			item.Resolved = resolvedPath
			item.Source = resolvedSrc
			item.Exists = exists
			if item.Resolved != "" && sp.Flag != "" {
				cliArgsByService[sp.Service] = append(cliArgsByService[sp.Service], sp.Flag, item.Resolved)
			}

		default:
			return nil, nil, fmt.Errorf("arg %q: unsupported kind %q (must be path or choice)", sp.Key, sp.Kind)
		}

		resolvedList = append(resolvedList, item)
	}

	return resolvedList, cliArgsByService, nil
}

// discoverGitWorktrees enumerates all git worktrees belonging to the repository at mainRoot.
func discoverGitWorktrees(mainRoot string) ([]gitWorktreeInfo, error) {
	mainReal, err := evalSymlinksWithMissingTail(mainRoot)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command("git", "worktree", "list", "--porcelain")
	cmd.Dir = mainReal
	out, err := cmd.Output()
	if err != nil {
		// Not a git repo or git unavailable: still return main checkout cleanly.
		return []gitWorktreeInfo{{ID: "main", Path: mainReal, IsMain: true}}, nil
	}

	var list []gitWorktreeInfo
	var cur *gitWorktreeInfo
	flush := func() {
		if cur == nil || cur.Path == "" {
			return
		}
		realP, rerr := evalSymlinksWithMissingTail(cur.Path)
		if rerr == nil {
			cur.Path = realP
		}
		if cur.Path == mainReal {
			cur.IsMain = true
			cur.ID = "main"
		} else {
			cur.ID = worktreeIDFromPath(cur.Path)
		}
		list = append(list, *cur)
		cur = nil
	}

	for _, rawLine := range strings.Split(string(out), "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			flush()
			continue
		}
		switch {
		case strings.HasPrefix(line, "worktree "):
			flush()
			cur = &gitWorktreeInfo{Path: strings.TrimSpace(strings.TrimPrefix(line, "worktree "))}
		case cur != nil && strings.HasPrefix(line, "HEAD "):
			h := strings.TrimSpace(strings.TrimPrefix(line, "HEAD "))
			if len(h) > 12 {
				h = h[:12]
			}
			cur.Head = h
		case cur != nil && strings.HasPrefix(line, "branch "):
			br := strings.TrimSpace(strings.TrimPrefix(line, "branch "))
			cur.Branch = strings.TrimPrefix(br, "refs/heads/")
		case cur != nil && line == "detached":
			cur.Detached = true
		}
	}
	flush()

	// Ensure main checkout is always first.
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].IsMain != list[j].IsMain {
			return list[i].IsMain
		}
		return list[i].ID < list[j].ID
	})
	return list, nil
}

func (s *Server) startWorktreeReaper() {
	s.wtStopCh = make(chan struct{})
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-s.wtStopCh:
				return
			case <-ticker.C:
				s.ReapWorktreesOnce()
			}
		}
	}()
}

// ReapWorktreesOnce prunes any active worktree whose directory was deleted / removed from
// `git worktree list`, or that has been idle past its idleTimeoutMinutes while having 0 in-flight requests.
func (s *Server) ReapWorktreesOnce() {
	s.wtMu.Lock()
	keys := make([]string, 0, len(s.wtRuntimes))
	for k := range s.wtRuntimes {
		keys = append(keys, k)
	}
	s.wtMu.Unlock()
	if len(keys) == 0 {
		return
	}

	// Cache `git worktree list` per main project root.
	liveByMain := map[string]map[string]bool{}
	var toClose []*worktreeRuntime

	s.wtMu.Lock()
	for _, key := range keys {
		w, ok := s.wtRuntimes[key]
		if !ok {
			continue
		}
		// Never stop a worktree service while proxied requests (e.g. 300s cave/WorldSketch runs) are in flight.
		if w.inFlight() > 0 {
			continue
		}
		mainRT, ok := s.getProject(w.mainProjectID)
		if !ok {
			delete(s.wtRuntimes, key)
			toClose = append(toClose, w)
			continue
		}

		// Check whether worktree directory still exists and is still registered in git.
		deleted := false
		if fi, err := os.Stat(w.wtPath); err != nil || !fi.IsDir() {
			deleted = true
		} else {
			liveSet, cached := liveByMain[mainRT.Config.RootDir]
			if !cached {
				liveSet = map[string]bool{}
				if wts, gerr := discoverGitWorktrees(mainRT.Config.RootDir); gerr == nil {
					for _, info := range wts {
						liveSet[info.ID] = true
					}
				}
				liveByMain[mainRT.Config.RootDir] = liveSet
			}
			if !liveSet[w.wtID] {
				deleted = true
			}
		}

		idleLimit := worktreeIdleTimeout(mainRT.Config)
		idleExpired := time.Since(w.lastActive()) >= idleLimit
		if deleted || idleExpired {
			delete(s.wtRuntimes, key)
			toClose = append(toClose, w)
		}
	}
	s.wtMu.Unlock()

	for _, w := range toClose {
		w.close()
	}
}

func (s *Server) closeAllWorktrees() {
	if s.wtStopCh != nil {
		select {
		case <-s.wtStopCh:
		default:
			close(s.wtStopCh)
		}
	}
	s.wtMu.Lock()
	var toClose []*worktreeRuntime
	for k, w := range s.wtRuntimes {
		toClose = append(toClose, w)
		delete(s.wtRuntimes, k)
	}
	s.wtMu.Unlock()
	for _, w := range toClose {
		w.close()
	}
}

// resolveProjectOrWorktree resolves `<project>` (main) or `<project>@<wtId>` (on-demand worktree).
// Returns (runtime, httpStatusOnError, error).
func (s *Server) resolveProjectOrWorktree(rawID string) (*ProjectRuntime, int, error) {
	if !strings.Contains(rawID, "@") {
		rt, ok := s.getProject(rawID)
		if !ok {
			return nil, http.StatusNotFound, fmt.Errorf("unknown project %q", rawID)
		}
		return rt, http.StatusOK, nil
	}

	parts := strings.SplitN(rawID, "@", 2)
	mainID, wtID := parts[0], parts[1]
	if wtID == "" || wtID == "main" {
		rt, ok := s.getProject(mainID)
		if !ok {
			return nil, http.StatusNotFound, fmt.Errorf("unknown project %q", mainID)
		}
		return rt, http.StatusOK, nil
	}

	mainRT, ok := s.getProject(mainID)
	if !ok {
		return nil, http.StatusNotFound, fmt.Errorf("unknown project %q", mainID)
	}

	key := mainID + "@" + wtID
	s.wtMu.Lock()
	if existing, exists := s.wtRuntimes[key]; exists {
		existing.touch()
		rt := existing.rt
		s.wtMu.Unlock()
		return rt, http.StatusOK, nil
	}
	s.wtMu.Unlock()

	// Verify wtID is a live git worktree of mainRT.
	wts, err := discoverGitWorktrees(mainRT.Config.RootDir)
	if err != nil {
		return nil, http.StatusInternalServerError, err
	}
	var target *gitWorktreeInfo
	for i := range wts {
		if wts[i].ID == wtID && !wts[i].IsMain {
			target = &wts[i]
			break
		}
	}
	if target == nil {
		return nil, http.StatusNotFound, fmt.Errorf("unknown worktree %q for project %q", wtID, mainID)
	}

	// Resolve overrides & validate against declared roots/choices.
	s.wtMu.Lock()
	overrides := copyStringMap(s.wtOverrides[key])
	s.wtMu.Unlock()
	var specs []config.WorktreeServiceArg
	if mainRT.Config.Worktrees != nil {
		specs = mainRT.Config.Worktrees.ServiceArgs
	}
	resolvedArgs, cliArgsByService, err := resolveWorktreeServiceArgs(specs, overrides, target.Path, mainRT.Config.RootDir, false)
	if err != nil {
		return nil, http.StatusBadRequest, err
	}

	// Enforce maxActive cap, evicting the oldest idle worktree with 0 in-flight requests if needed.
	maxActive := worktreeMaxActive(mainRT.Config)
	var evicted *worktreeRuntime

	s.wtMu.Lock()
	if existing, exists := s.wtRuntimes[key]; exists {
		existing.touch()
		rt := existing.rt
		s.wtMu.Unlock()
		return rt, http.StatusOK, nil
	}
	activeForProj := make([]*worktreeRuntime, 0)
	for _, w := range s.wtRuntimes {
		if w.mainProjectID == mainID {
			activeForProj = append(activeForProj, w)
		}
	}
	if len(activeForProj) >= maxActive {
		var oldest *worktreeRuntime
		for _, w := range activeForProj {
			if w.inFlight() > 0 {
				continue
			}
			if oldest == nil || w.lastActive().Before(oldest.lastActive()) {
				oldest = w
			}
		}
		if oldest == nil {
			s.wtMu.Unlock()
			return nil, http.StatusTooManyRequests, fmt.Errorf(
				"worktree cap (%d) reached for %q and all active worktree services have requests in flight; stop a worktree or wait for completion",
				maxActive, mainID,
			)
		}
		delete(s.wtRuntimes, oldest.mainProjectID+"@"+oldest.wtID)
		evicted = oldest
	}

	wtRT := s.buildWorktreeRuntime(mainRT, wtID, target.Path, resolvedArgs, cliArgsByService)
	wr := &worktreeRuntime{
		mainProjectID: mainID,
		wtID:          wtID,
		wtPath:        target.Path,
		rt:            wtRT,
	}
	wr.touch()
	s.wtRuntimes[key] = wr
	s.wtMu.Unlock()

	if evicted != nil {
		evicted.close()
	}
	return wtRT, http.StatusOK, nil
}

func (s *Server) buildWorktreeRuntime(
	mainRT *ProjectRuntime,
	wtID, wtPath string,
	resolvedArgs []ResolvedWorktreeArg,
	cliArgsByService map[string][]string,
) *ProjectRuntime {
	// Prefer the worktree's own asset-studio.json if present; otherwise clone main's config rooted at wtPath.
	var wtCfg *config.ProjectConfig
	if loaded, err := config.LoadProject(wtPath); err == nil && loaded.ConfigPath != "" {
		wtCfg = loaded
	} else {
		cp := *mainRT.Config
		wtCfg = &cp
	}
	wtCfg.RootDir = wtPath
	wtCfg.Project = mainRT.Config.Project + "@" + wtID
	wtCfg.Stores = mainRT.Config.Stores

	pm := plugins.NewManagerWithServices(wtCfg.Project, wtPath, wtCfg.Services, wtCfg.Plugins)
	pm.SetStudioURLs(s.localAPIURL, s.publicURL)
	for svcID, extraArgs := range cliArgsByService {
		if len(extraArgs) > 0 {
			pm.SetServiceExtraArgs(svcID, extraArgs)
		}
	}

	wtPS := packstore.New(wtPath)
	wtPS.SetReadOnlyPaths(wtCfg.ReadOnlyPaths())

	argMap := make(map[string]string, len(resolvedArgs))
	for _, ra := range resolvedArgs {
		if strings.TrimSpace(ra.Resolved) != "" {
			argMap[ra.Key] = ra.Resolved
		}
	}

	return &ProjectRuntime{
		Config:              wtCfg,
		Indexer:             catalog.NewIndexer(wtCfg), // lazy: Build() runs only if /catalog is requested
		Store:               mainRT.Store,              // shared read-only against main
		PackStore:           wtPS,
		ImageGen:            mainRT.ImageGen,
		Docs:                docs.NewRepo(wtCfg),
		Plugins:             pm,
		IsWorktree:          true,
		WorktreeID:          wtID,
		MainProjectID:       mainRT.Config.Project,
		ResolvedServiceArgs: argMap,
	}
}

// reloadWorktreeRuntime reloads a worktree's manifest & sidecars safely under s.wtMu
// without touching s.projects or stranding s.mu.
func (s *Server) reloadWorktreeRuntime(rt *ProjectRuntime) (*ProjectRuntime, error) {
	s.mu.RLock()
	mainRT := s.projects[rt.MainProjectID]
	s.mu.RUnlock()
	if mainRT == nil {
		return nil, fmt.Errorf("main project %q not found", rt.MainProjectID)
	}
	key := rt.MainProjectID + "@" + rt.WorktreeID
	s.wtMu.Lock()
	overrides := copyStringMap(s.wtOverrides[key])
	s.wtMu.Unlock()

	var specs []config.WorktreeServiceArg
	if mainRT.Config.Worktrees != nil {
		specs = mainRT.Config.Worktrees.ServiceArgs
	}
	resolvedArgs, cliArgsByService, err := resolveWorktreeServiceArgs(specs, overrides, rt.Config.RootDir, mainRT.Config.RootDir, false)
	if err != nil {
		return nil, err
	}
	nextRT := s.buildWorktreeRuntime(mainRT, rt.WorktreeID, rt.Config.RootDir, resolvedArgs, cliArgsByService)

	var oldRT *ProjectRuntime
	s.wtMu.Lock()
	if wr, exists := s.wtRuntimes[key]; exists {
		oldRT = wr.rt
		wr.rt = nextRT
		wr.touch()
	} else {
		wr := &worktreeRuntime{
			mainProjectID: rt.MainProjectID,
			wtID:          rt.WorktreeID,
			wtPath:        rt.Config.RootDir,
			rt:            nextRT,
		}
		wr.touch()
		s.wtRuntimes[key] = wr
	}
	s.wtMu.Unlock()

	if oldRT != nil && oldRT.Plugins != nil {
		oldRT.Plugins.Close()
	}
	return nextRT, nil
}

func (s *Server) handleListWorktrees(mainRT *ProjectRuntime, w http.ResponseWriter) {
	wts, err := discoverGitWorktrees(mainRT.Config.RootDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	var specs []config.WorktreeServiceArg
	if mainRT.Config.Worktrees != nil {
		specs = mainRT.Config.Worktrees.ServiceArgs
	}

	out := make([]WorktreeStatus, 0, len(wts))
	for _, info := range wts {
		key := mainRT.Config.Project + "@" + info.ID
		s.wtMu.Lock()
		activeWR := s.wtRuntimes[key]
		overrides := copyStringMap(s.wtOverrides[key])
		s.wtMu.Unlock()

		var resolved []ResolvedWorktreeArg
		if !info.IsMain && len(specs) > 0 {
			resolved, _, _ = resolveWorktreeServiceArgs(specs, overrides, info.Path, mainRT.Config.RootDir, true)
		}

		st := WorktreeStatus{
			ID:           info.ID,
			Path:         info.Path,
			Branch:       info.Branch,
			Head:         info.Head,
			Detached:     info.Detached,
			IsMain:       info.IsMain,
			Active:       info.IsMain || activeWR != nil,
			Overrides:    overrides,
			ResolvedArgs: resolved,
		}
		if activeWR != nil {
			st.InFlight = activeWR.inFlight()
			if la := activeWR.lastActive(); !la.IsZero() {
				st.LastActiveAt = la.UTC().Format(time.RFC3339)
			}
		}
		out = append(out, st)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"project":            mainRT.Config.Project,
		"enabled":            (mainRT.Config.Worktrees != nil && mainRT.Config.Worktrees.Enabled) || len(wts) > 1,
		"maxActive":          worktreeMaxActive(mainRT.Config),
		"idleTimeoutMinutes": int(worktreeIdleTimeout(mainRT.Config) / time.Minute),
		"worktrees":          out,
	})
}

func (s *Server) handleConfigureWorktree(mainRT *ProjectRuntime, wtID string, w http.ResponseWriter, r *http.Request) {
	if wtID == "" || wtID == "main" {
		writeError(w, http.StatusBadRequest, "cannot configure main checkout as a worktree override")
		return
	}
	var body struct {
		Overrides map[string]string `json:"overrides"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 128<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	wts, err := discoverGitWorktrees(mainRT.Config.RootDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	var target *gitWorktreeInfo
	for i := range wts {
		if wts[i].ID == wtID && !wts[i].IsMain {
			target = &wts[i]
			break
		}
	}
	if target == nil {
		writeError(w, http.StatusNotFound, fmt.Sprintf("unknown worktree %q", wtID))
		return
	}

	var specs []config.WorktreeServiceArg
	if mainRT.Config.Worktrees != nil {
		specs = mainRT.Config.Worktrees.ServiceArgs
	}
	cleanOverrides := make(map[string]string)
	for k, v := range body.Overrides {
		if strings.TrimSpace(v) != "" {
			cleanOverrides[k] = strings.TrimSpace(v)
		}
	}
	resolved, cliArgsByService, err := resolveWorktreeServiceArgs(specs, cleanOverrides, target.Path, mainRT.Config.RootDir, true)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	key := mainRT.Config.Project + "@" + wtID
	s.wtMu.Lock()
	if s.wtOverrides == nil {
		s.wtOverrides = map[string]map[string]string{}
	}
	s.wtOverrides[key] = cleanOverrides
	activeWR := s.wtRuntimes[key]
	s.wtMu.Unlock()

	// If this worktree runtime is currently active, apply updated extra args to its services
	// (respecting any in-flight requests).
	if activeWR != nil {
		if activeWR.inFlight() > 0 {
			writeError(w, http.StatusConflict, "worktree service has requests in flight; wait for completion before changing args")
			return
		}
		for svcID, extraArgs := range cliArgsByService {
			activeWR.rt.Plugins.SetServiceExtraArgs(svcID, extraArgs)
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":           true,
		"worktreeId":   wtID,
		"overrides":    cleanOverrides,
		"resolvedArgs": resolved,
	})
}

func (s *Server) handleStopWorktree(mainRT *ProjectRuntime, wtID string, w http.ResponseWriter, r *http.Request) {
	key := mainRT.Config.Project + "@" + wtID
	force := r.URL.Query().Get("force") == "true"
	s.wtMu.Lock()
	wr, ok := s.wtRuntimes[key]
	if !ok {
		s.wtMu.Unlock()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "stopped": false})
		return
	}
	if wr.inFlight() > 0 && !force {
		s.wtMu.Unlock()
		writeError(w, http.StatusConflict, fmt.Sprintf("worktree %q has %d request(s) in flight", wtID, wr.inFlight()))
		return
	}
	delete(s.wtRuntimes, key)
	s.wtMu.Unlock()

	wr.close()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "stopped": true})
}

func copyStringMap(m map[string]string) map[string]string {
	if len(m) == 0 {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}
