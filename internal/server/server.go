package server

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/catalog"
	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/crew"
	"github.com/FuzzySlipper/asset-studio/internal/docs"
	"github.com/FuzzySlipper/asset-studio/internal/feed"
	"github.com/FuzzySlipper/asset-studio/internal/fxworkspace"
	"github.com/FuzzySlipper/asset-studio/internal/imggen"
	"github.com/FuzzySlipper/asset-studio/internal/jobs"
	"github.com/FuzzySlipper/asset-studio/internal/novelist"
	"github.com/FuzzySlipper/asset-studio/internal/packstore"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines"
	"github.com/FuzzySlipper/asset-studio/internal/playtest"
	"github.com/FuzzySlipper/asset-studio/internal/plugins"
	"github.com/FuzzySlipper/asset-studio/internal/store"
	"github.com/FuzzySlipper/asset-studio/internal/style"
	"github.com/FuzzySlipper/asset-studio/internal/wardrobe"
)

func init() {
	_ = mime.AddExtensionType(".glb", "model/gltf-binary")
	_ = mime.AddExtensionType(".gltf", "model/gltf+json")
	_ = mime.AddExtensionType(".rvdtm", "application/octet-stream")
	_ = mime.AddExtensionType(".vdtm", "application/json")
	_ = mime.AddExtensionType(".vsplat", "application/octet-stream")
	_ = mime.AddExtensionType(".bbbin", "application/octet-stream")
	_ = mime.AddExtensionType(".spz", "application/octet-stream")
	_ = mime.AddExtensionType(".aspack", "application/octet-stream")
	_ = mime.AddExtensionType(".mjs", "text/javascript; charset=utf-8")
	_ = mime.AddExtensionType(".woff2", "font/woff2")
	_ = mime.AddExtensionType(".woff", "font/woff")
	_ = mime.AddExtensionType(".ttf", "font/ttf")
	_ = mime.AddExtensionType(".otf", "font/otf")
}

// ProjectRuntime bundles the live services for one registered project (or on-demand worktree instance).
type ProjectRuntime struct {
	Config        *config.ProjectConfig
	Indexer       *catalog.Indexer
	Store         *store.Store
	PackStore     *packstore.Store
	ImageGen      *imggen.Repo
	Docs          *docs.Repo
	Councils      *novelist.Runner
	Crew          *crew.Notifier
	Plugins       *plugins.Manager
	IsWorktree          bool
	WorktreeID          string
	MainProjectID       string
	ResolvedServiceArgs map[string]string
}

// Options configures the dual-mode Asset Studio HTTP server.
type Options struct {
	Projects       []*config.ProjectConfig
	RepoRoot       string // Asset Studio repo root (for node-worker / workers/py resolution)
	DevWebDir         string // Optional disk override instead of //go:embed webdist
	ParahumanPacks    string // Optional path to packages/parahuman-data/packs
	ParahumanWardrobe string // Optional path to packages/parahuman-data/wardrobe
	ParacritterPacks  string // Optional path to packages/paracritter-data/packs
	MotionPacks       string // Optional path to packages/motion-data/packs
	HubStoreDir    string // Optional directory for Hub-wide review batches & chronological media feed
	ImageGenHubDir string // Optional centralized Image Gen hub library (default: $ASSET_STUDIO_IMGGEN_HUB / imggen.hubDir / ~/.local/share/asset-studio/imggen-hub)
	PublicURL      string // Optional canonical public base URL for review/feed receipt links (e.g. http://192.168.1.10:7860)
	LocalAPIURL    string // Optional local loopback origin (e.g. http://127.0.0.1:7860) passed to sidecars as ASSET_STUDIO_API
	HubMode        bool
	HubFile        string
	HubConfig      *config.HubConfig
	Playtest       *playtest.Manager        // Optional override for Hub Playtest manager (defaults to XDG dirs)
	RustyWeb       *playtest.RustyWebManager // Optional override for generic `preset: "rusty-web"` builds
	OnRestart      func()                   // Optional callback invoked when POST /api/v1/hub/restart is requested
}

// Server serves one project (`studio serve ./dir`) or many (`studio serve --hub hub.json`).
type Server struct {
	mu                sync.RWMutex
	projects          map[string]*ProjectRuntime
	projectOrder      []string
	defaultProject    string
	hubMode           bool
	hubFile           string
	hubConfig         *config.HubConfig
	hubStoreDir       string
	repoRoot          string
	devWebDir         string
	parahumanPacks    string
	parahumanWardrobe string
	paracritterPacks  string
	motionPacks       string
	imageGenHubDir    string
	imggenHubs        map[string]*imggen.Repo
	publicURL         string
	localAPIURL       string
	batches           *store.BatchStore
	imggenHub         *imggenEventHub
	pmHub             *pmEventHub
	scheduler         *jobs.Scheduler
	pipelines         *pipelines.Runner
	playtest          *playtest.Manager
	rustyWeb          *playtest.RustyWebManager
	onRestart         func()
	restarting        atomic.Bool
	startedAt         time.Time
	mux               *http.ServeMux

	wtMu        sync.Mutex
	wtRuntimes  map[string]*worktreeRuntime
	wtOverrides map[string]map[string]string
	wtStopCh    chan struct{}
}

// New initializes all project stores, catalog indexers, plugin proxies, job scheduler, and HTTP routes.
func New(opts Options) (*Server, error) {
	if len(opts.Projects) == 0 {
		return nil, errors.New("at least one project config is required")
	}
	repoRoot := opts.RepoRoot
	if repoRoot == "" {
		repoRoot = "."
	}
	parahumanWardrobe := opts.ParahumanWardrobe
	if parahumanWardrobe == "" {
		cand := wardrobe.ResolveDir(repoRoot)
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			parahumanWardrobe = cand
		}
	}
	motionPacks := opts.MotionPacks
	if motionPacks == "" {
		cand := filepath.Join(repoRoot, "packages", "motion-data", "packs")
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			motionPacks = cand
		}
	}
	paracritterPacks := opts.ParacritterPacks
	if paracritterPacks == "" {
		cand := filepath.Join(repoRoot, "packages", "paracritter-data", "packs")
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			paracritterPacks = cand
		}
	}
	publicURL := strings.TrimRight(strings.TrimSpace(opts.PublicURL), "/")
	if publicURL == "" {
		publicURL = strings.TrimRight(strings.TrimSpace(os.Getenv("ASSET_STUDIO_PUBLIC_URL")), "/")
	}
	localAPIURL := strings.TrimRight(strings.TrimSpace(opts.LocalAPIURL), "/")
	if localAPIURL == "" {
		localAPIURL = publicURL
	}
	sched := jobs.NewScheduler(2)
	ptMgr := opts.Playtest
	if ptMgr == nil {
		ptMgr = playtest.NewManager()
	}
	rwMgr := opts.RustyWeb
	if rwMgr == nil {
		rwMgr = playtest.NewRustyWebManager()
	}
	s := &Server{
		projects:          make(map[string]*ProjectRuntime, len(opts.Projects)),
		projectOrder:      make([]string, 0, len(opts.Projects)),
		defaultProject:    opts.Projects[0].Project,
		hubMode:           opts.HubMode || len(opts.Projects) > 1,
		hubFile:           opts.HubFile,
		hubConfig:         opts.HubConfig,
		repoRoot:          repoRoot,
		devWebDir:         opts.DevWebDir,
		parahumanPacks:    opts.ParahumanPacks,
		parahumanWardrobe: parahumanWardrobe,
		paracritterPacks:  paracritterPacks,
		motionPacks:       motionPacks,
		imageGenHubDir:    opts.ImageGenHubDir,
		imggenHubs:        map[string]*imggen.Repo{},
		publicURL:         publicURL,
		localAPIURL:       localAPIURL,
		imggenHub:         newImageGenEventHub(),
		pmHub:             newPMEventHub(),
		scheduler:         sched,
		pipelines:         pipelines.NewRunner(repoRoot, sched),
		playtest:          ptMgr,
		rustyWeb:          rwMgr,
		onRestart:         opts.OnRestart,
		startedAt:         time.Now().UTC(),
		mux:               http.NewServeMux(),
	}

	for _, cfg := range opts.Projects {
		st, err := store.Open(cfg.ResolvePath(cfg.Stores.SQLite), cfg.ResolvePath(cfg.Stores.ConceptImages))
		if err != nil {
			s.Close()
			return nil, fmt.Errorf("open store for project %q: %w", cfg.Project, err)
		}
		var crewCfg *config.CrewConfig
		if cfg.ProjectManagement != nil {
			crewCfg = cfg.ProjectManagement.Crew
		}
		crewNotifier := crew.NewNotifier(cfg.Project, cfg.Title, s.publicURL, crewCfg, st, nil)
		projectIDForEvents := cfg.Project
		st.AddTaskEventListener(func(ev store.TaskEvent) {
			s.pmHub.publish(projectIDForEvents, ev)
			if crewNotifier.Enabled() {
				crewNotifier.HandleEventAsync(ev)
			}
		})
		ps := packstore.New(cfg.RootDir)
		ps.SetReadOnlyPaths(cfg.ReadOnlyPaths())
		igRepo := imggen.NewRepo(cfg.RootDir, cfg.ImageGen.Dir, ps)
		if hubDir := imggen.ResolveHubDir(s.imageGenHubDir, cfg); hubDir != "" {
			hr, ok := s.imggenHubs[hubDir]
			if !ok {
				hr = imggen.OpenHubRepo(hubDir)
				s.imggenHubs[hubDir] = hr
			}
			igRepo.AttachHub(hr, cfg.Project)
		}
		pm := plugins.NewManagerWithServices(cfg.Project, cfg.RootDir, cfg.Services, cfg.Plugins)
		pm.SetStudioURLs(s.localAPIURL, s.publicURL)
		rt := &ProjectRuntime{
			Config:    cfg,
			Indexer:   catalog.NewIndexer(cfg),
			Store:     st,
			PackStore: ps,
			ImageGen:  igRepo,
			Docs:      docs.NewRepo(cfg),
			Councils:  novelist.NewRunner(cfg.RootDir),
			Crew:      crewNotifier,
			Plugins:   pm,
		}
		s.projects[cfg.Project] = rt
		s.projectOrder = append(s.projectOrder, cfg.Project)
	}

	hubStoreDir := strings.TrimSpace(opts.HubStoreDir)
	if hubStoreDir == "" {
		if s.hubMode {
			if home, err := os.UserHomeDir(); err == nil && home != "" {
				hubStoreDir = filepath.Join(home, ".local", "share", "asset-studio", "hub-reviews")
			}
		}
		if hubStoreDir == "" {
			hubStoreDir = filepath.Join(opts.Projects[0].RootDir, ".asset-studio", "reviews")
		}
	}
	s.hubStoreDir = hubStoreDir
	bs, err := store.OpenBatchStore(filepath.Join(hubStoreDir, "batches.sqlite3"), filepath.Join(hubStoreDir, "media"))
	if err != nil {
		s.Close()
		return nil, fmt.Errorf("open hub review batch store: %w", err)
	}
	s.batches = bs

	s.wtRuntimes = make(map[string]*worktreeRuntime)
	s.wtOverrides = make(map[string]map[string]string)
	s.startWorktreeReaper()
	s.registerRoutes()
	return s, nil
}

// Handler returns the root http.Handler.
func (s *Server) Handler() http.Handler {
	return s.mux
}

// Close shuts down all SQLite stores, plugin sidecars, worktrees, playtest hosts, and background jobs cleanly.
func (s *Server) Close() {
	if s.playtest != nil {
		s.playtest.Close()
	}
	s.closeAllWorktrees()
	if s.scheduler != nil {
		s.scheduler.Close()
	}
	if s.batches != nil {
		_ = s.batches.Close()
	}
	for _, rt := range s.projects {
		if rt.Plugins != nil {
			rt.Plugins.Close()
		}
		if rt.Store != nil {
			_ = rt.Store.Close()
		}
	}
}

func (s *Server) registerRoutes() {
	s.mux.HandleFunc("/health", s.handleHealth)
	s.mux.HandleFunc("/api/v1/health", s.handleHealth)
	s.mux.HandleFunc("/api/v1/projects", s.handleProjects)
	s.mux.HandleFunc("/api/v1/hub/overview", s.handleHubOverview)
	s.mux.HandleFunc("/api/v1/hub/settings", s.handleHubSettings)
	s.mux.HandleFunc("/api/v1/hub/restart", s.handleHubRestart)
	s.mux.HandleFunc("/crew-board", s.handleCrewBoardProxy)
	s.mux.HandleFunc("/crew-board/", s.handleCrewBoardProxy)
	s.registerPlaytestRoutes()
	s.registerRustyWebRoutes()
	s.registerBatchAndFeedRoutes()
	s.mux.HandleFunc("/face-study.html", s.handleFaceStudy)
	s.mux.HandleFunc("/face-study-data/", s.handleFaceStudyData)
	s.mux.HandleFunc("/parahuman-data/packs/", s.handleParahumanPack)
	s.mux.HandleFunc("/parahuman-data/wardrobe/", s.handleParahumanWardrobe)
	s.mux.HandleFunc("/parahuman-data/garments/", s.handleParahumanGarments)
	s.mux.HandleFunc("/parahuman-data/faces/", s.handleParahumanFaces)
	s.mux.HandleFunc("/paracritter-data/packs/", s.handleParacritterPack)
	s.mux.HandleFunc("/motion-data/packs/", s.handleMotionPack)
	s.mux.HandleFunc("/api/v1/p/", s.handleProjectAPI)
	s.mux.HandleFunc("/api/v1/", s.handleDefaultProjectAPI)
	s.mux.HandleFunc("/media/", s.handleDefaultMedia)
	s.mux.HandleFunc("/", s.handleWeb)
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"hubMode":        s.hubMode,
		"defaultProject": s.defaultProject,
		"projects":       s.projectOrder,
		"uptimeSec":      int(time.Since(s.startedAt).Seconds()),
	})
}

func (s *Server) getProject(id string) (*ProjectRuntime, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	rt, ok := s.projects[id]
	return rt, ok
}

func (s *Server) handleProjects(w http.ResponseWriter, _ *http.Request) {
	s.mu.RLock()
	list := make([]map[string]any, 0, len(s.projectOrder))
	for _, id := range s.projectOrder {
		rt := s.projects[id]
		roMounts := make([]string, 0)
		mountTextureBases := make(map[string]string)
		for name, mc := range rt.Config.Mounts {
			if mc.ReadOnly {
				roMounts = append(roMounts, name)
			}
			if tb := strings.TrimSpace(mc.TextureBase); tb != "" {
				mountTextureBases[name] = resolveTextureBaseURL(rt.Config, name, tb)
			}
		}
		categoryTextureBases := make(map[string]string)
		for _, rule := range rt.Config.Catalog.Categories {
			if tb := strings.TrimSpace(rule.TextureBase); tb != "" {
				categoryTextureBases[rule.ID] = resolveTextureBaseURL(rt.Config, "", tb)
			}
		}
		sort.Strings(roMounts)
		ptInfo := playtest.DetectProject(rt.Config.RootDir)
		entry := map[string]any{
			"id":                      rt.Config.Project,
			"title":                   rt.Config.Title,
			"shortTitle":              rt.Config.ShortTitle,
			"rootDir":                 rt.Config.RootDir,
			"style":                   rt.Config.Style,
			"plugins":                 rt.Config.Plugins,
			"dataCollections":         rt.Config.DataCollections,
			"linkifiers":              rt.Config.Linkifiers,
			"freshnessCount":          len(rt.Config.Freshness),
			"toolJobs":                rt.Config.ToolJobs,
			"hasFeed":                 true,
			"readOnlyMounts":          roMounts,
			"mountTextureBases":       mountTextureBases,
			"categoryTextureBases":    categoryTextureBases,
			"worktreesEnabled":        rt.Config.Worktrees != nil && rt.Config.Worktrees.Enabled,
			"docsEnabled":             rt.Docs != nil && rt.Docs.Enabled(),
			"docsWritable":            rt.Docs != nil && rt.Docs.Writable(),
			"tasksEnabled":            tasksEnabledFor(rt.Config),
			"crewEnabled":             rt.Crew != nil && rt.Crew.Enabled(),
			"crewScope":               crewScopeFor(rt.Config),
			"crewBoard":               s.crewBoardInfoFor(rt.Config),
			"projectManagement":       rt.Config.ProjectManagement,
			"playtestEnabled":         ptInfo.Enabled,
			"playtestWorkspace":       ptInfo.WorkspaceRoot,
			"playtestDefaultCampaign": ptInfo.DefaultCampaign,
			"playtestCampaigns":       ptInfo.Campaigns,
		}
		if rt.Config.ExternalCMS != nil && rt.Config.ExternalCMS.BaseURL != "" {
			entry["externalCms"] = rt.Config.ExternalCMS
		}
		list = append(list, entry)
	}
	s.mu.RUnlock()
	resp := map[string]any{
		"hubMode":        s.hubMode,
		"defaultProject": s.defaultProject,
		"projects":       list,
	}
	if s.hubConfig != nil && (strings.TrimSpace(s.hubConfig.Theme) != "" || len(s.hubConfig.ThemeOverrides) > 0) {
		resp["hubTheme"] = map[string]any{
			"theme":     strings.TrimSpace(s.hubConfig.Theme),
			"overrides": s.hubConfig.ThemeOverrides,
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleParahumanPack(w http.ResponseWriter, r *http.Request) {
	if s.parahumanPacks == "" {
		http.Error(w, "parahuman packs directory not configured", http.StatusNotFound)
		return
	}
	rel := strings.TrimPrefix(r.URL.Path, "/parahuman-data/packs/")
	w.Header().Set("Cache-Control", "no-cache")
	serveConfinedFile(w, r, s.parahumanPacks, rel)
}

func (s *Server) handleParacritterPack(w http.ResponseWriter, r *http.Request) {
	dir := s.paracritterPacks
	if dir == "" {
		cand := filepath.Join(s.repoRoot, "packages", "paracritter-data", "packs")
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			dir = cand
		}
	}
	if dir == "" {
		http.Error(w, "paracritter packs directory not configured", http.StatusNotFound)
		return
	}
	rel := strings.TrimPrefix(r.URL.Path, "/paracritter-data/packs/")
	w.Header().Set("Cache-Control", "no-cache")
	serveConfinedFile(w, r, dir, rel)
}

func (s *Server) handleParahumanWardrobe(w http.ResponseWriter, r *http.Request) {
	dir := s.parahumanWardrobe
	if dir == "" {
		cand := wardrobe.ResolveDir(s.repoRoot)
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			dir = cand
		}
	}
	if dir == "" {
		http.Error(w, "parahuman wardrobe directory not configured", http.StatusNotFound)
		return
	}
	rel := strings.TrimPrefix(r.URL.Path, "/parahuman-data/wardrobe/")
	if strings.HasSuffix(strings.ToLower(rel), ".json") {
		w.Header().Set("Cache-Control", "no-cache")
	}
	serveConfinedFile(w, r, dir, rel)
}

func (s *Server) handleParahumanGarments(w http.ResponseWriter, r *http.Request) {
	dir := filepath.Join(s.repoRoot, "packages", "parahuman-data", "garments")
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		http.Error(w, "parahuman garments directory not found", http.StatusNotFound)
		return
	}
	rel := strings.TrimPrefix(r.URL.Path, "/parahuman-data/garments/")
	if strings.HasSuffix(strings.ToLower(rel), ".json") {
		w.Header().Set("Cache-Control", "no-cache")
	}
	serveConfinedFile(w, r, dir, rel)
}

func (s *Server) handleParahumanFaces(w http.ResponseWriter, r *http.Request) {
	dir := filepath.Join(s.repoRoot, "packages", "parahuman-data", "faces")
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		http.Error(w, "parahuman faces directory not found", http.StatusNotFound)
		return
	}
	rel := strings.TrimPrefix(r.URL.Path, "/parahuman-data/faces/")
	if strings.HasSuffix(strings.ToLower(rel), ".json") {
		w.Header().Set("Cache-Control", "no-cache")
	}
	serveConfinedFile(w, r, dir, rel)
}

func (s *Server) resolveParahumanConfigPath(rt *ProjectRuntime, relAsset string) (string, error) {
	cleaned := filepath.Clean(strings.TrimPrefix(strings.TrimSpace(relAsset), "/"))
	if cleaned == "" || cleaned == "." || strings.HasPrefix(cleaned, "..") {
		return "", fmt.Errorf("invalid asset path")
	}
	// Candidate confined roots: configured mounts (source, runtime, others) + project rootDir
	roots := make([]string, 0, len(rt.Config.Mounts)+1)
	seen := map[string]bool{}
	addRoot := func(dir string) {
		if dir == "" {
			return
		}
		abs, err := filepath.Abs(dir)
		if err != nil || seen[abs] {
			return
		}
		seen[abs] = true
		roots = append(roots, abs)
	}
	for _, pref := range []string{"source", "runtime"} {
		if mc, ok := rt.Config.Mounts[pref]; ok && mc.Path != "" {
			addRoot(rt.Config.ResolvePath(mc.Path))
		}
	}
	for _, mc := range rt.Config.Mounts {
		if mc.Path != "" {
			addRoot(rt.Config.ResolvePath(mc.Path))
		}
	}
	addRoot(rt.Config.RootDir)
	addRoot(s.projectWorkspaceDir(rt))

	var fallback string
	for _, rootAbs := range roots {
		targetAbs, err := filepath.Abs(filepath.Join(rootAbs, cleaned, "parahuman.json"))
		if err != nil || !strings.HasPrefix(targetAbs, rootAbs+string(filepath.Separator)) {
			continue
		}
		if _, err := os.Stat(targetAbs); err == nil {
			return targetAbs, nil
		}
		if fallback == "" {
			if info, err := os.Stat(filepath.Dir(targetAbs)); err == nil && info.IsDir() {
				fallback = targetAbs
			}
		}
	}
	if fallback != "" {
		return fallback, nil
	}
	if len(roots) > 0 {
		targetAbs, err := filepath.Abs(filepath.Join(roots[0], cleaned, "parahuman.json"))
		if err == nil && strings.HasPrefix(targetAbs, roots[0]+string(filepath.Separator)) {
			return targetAbs, nil
		}
	}
	return "", fmt.Errorf("asset path escapes project root")
}

func (s *Server) handleGetParahumanConfig(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	asset := r.URL.Query().Get("asset")
	cfgPath, err := s.resolveParahumanConfigPath(rt, asset)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	raw, err := os.ReadFile(cfgPath)
	if os.IsNotExist(err) {
		writeError(w, http.StatusNotFound, "parahuman.json not found for asset")
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		writeError(w, http.StatusInternalServerError, "invalid parahuman.json: "+err.Error())
		return
	}
	if err := LoadGnmIdentity(cfgPath, doc); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, doc)
}

func (s *Server) handleSaveParahumanConfig(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	asset := r.URL.Query().Get("asset")
	cfgPath, err := s.resolveParahumanConfigPath(rt, asset)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	var incoming map[string]any
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20)).Decode(&incoming); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	// Preserve existing pipeline metadata keys (like gender, mittenHands, bakeHelmet) unless overwritten
	merged := map[string]any{}
	if existingRaw, rErr := os.ReadFile(cfgPath); rErr == nil {
		_ = json.Unmarshal(existingRaw, &merged)
	}
	for k, v := range incoming {
		if v == nil {
			delete(merged, k)
			continue
		}
		if k == "surfaceMode" {
			merged["surface"] = v
		}
		merged[k] = v
	}
	if err := os.MkdirAll(filepath.Dir(cfgPath), 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := gnmSidecar(cfgPath, merged, true); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	pretty, err := json.MarshalIndent(merged, "", "  ")
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	pretty = append(pretty, '\n')
	tmp := cfgPath + ".tmp"
	if err := os.WriteFile(tmp, pretty, 0o644); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := os.Rename(tmp, cfgPath); err != nil {
		_ = os.Remove(tmp)
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": cfgPath, "config": merged})
}

func (s *Server) handleGetParahumanOverlays(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	wDirs := rt.Config.ParahumanWardrobeOverlayDirs()
	gDirs := rt.Config.ParahumanGarmentsOverlayDirs()
	fDirs := rt.Config.ParahumanFacesOverlayDirs()
	prefix := fmt.Sprintf("/api/v1/p/%s/parahuman-overlay", rt.Config.Project)
	if !strings.HasPrefix(r.URL.Path, "/api/v1/p/") {
		prefix = "/api/v1/parahuman-overlay"
	}
	wardrobeUrls := make([]string, 0, len(wDirs))
	for i := range wDirs {
		wardrobeUrls = append(wardrobeUrls, fmt.Sprintf("%s/%d/wardrobe", prefix, i))
	}
	garmentsUrls := make([]string, 0, len(gDirs))
	for i := range gDirs {
		garmentsUrls = append(garmentsUrls, fmt.Sprintf("%s/%d/garments", prefix, i))
	}
	facesUrls := make([]string, 0, len(fDirs))
	for i := range fDirs {
		facesUrls = append(facesUrls, fmt.Sprintf("%s/%d/faces", prefix, i))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"wardrobeUrls": wardrobeUrls,
		"garmentsUrls": garmentsUrls,
		"facesUrls":    facesUrls,
		"overlayDirs":  rt.Config.ParahumanOverlayDirs(),
	})
}

func (s *Server) handleServeParahumanOverlay(rt *ProjectRuntime, tail string, w http.ResponseWriter, r *http.Request) {
	// Expected tail: "<idx>/(wardrobe|garments|faces)/<rel>"
	parts := strings.SplitN(strings.TrimPrefix(tail, "/"), "/", 3)
	if len(parts) < 3 {
		http.Error(w, "invalid parahuman overlay path", http.StatusBadRequest)
		return
	}
	idx, err := strconv.Atoi(parts[0])
	if err != nil || idx < 0 {
		http.Error(w, "invalid overlay index", http.StatusBadRequest)
		return
	}
	kind := parts[1]
	rel := parts[2]
	var dirs []string
	switch kind {
	case "wardrobe":
		dirs = rt.Config.ParahumanWardrobeOverlayDirs()
	case "garments":
		dirs = rt.Config.ParahumanGarmentsOverlayDirs()
	case "faces":
		dirs = rt.Config.ParahumanFacesOverlayDirs()
	default:
		http.Error(w, "unsupported overlay kind", http.StatusNotFound)
		return
	}
	if idx >= len(dirs) {
		http.Error(w, "overlay index out of range", http.StatusNotFound)
		return
	}
	serveConfinedFile(w, r, dirs[idx], rel)
}

func (s *Server) handleListParahumanArchetypes(rt *ProjectRuntime, w http.ResponseWriter, _ *http.Request) {
	dirs := rt.Config.ParahumanArchetypesDirs()
	byID := map[string]map[string]any{}
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(strings.ToLower(e.Name()), ".json") {
				continue
			}
			raw, rErr := os.ReadFile(filepath.Join(dir, e.Name()))
			if rErr != nil {
				continue
			}
			var doc map[string]any
			if json.Unmarshal(raw, &doc) != nil {
				continue
			}
			if schema, _ := doc["schema"].(string); schema != "parahuman-archetype/1" {
				continue
			}
			id, _ := doc["id"].(string)
			if strings.TrimSpace(id) == "" {
				id = strings.TrimSuffix(e.Name(), filepath.Ext(e.Name()))
				doc["id"] = id
			}
			byID[id] = doc
		}
	}
	ids := make([]string, 0, len(byID))
	for id := range byID {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	list := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		list = append(list, byID[id])
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"archetypes": list,
		"dirs":       dirs,
	})
}

func (s *Server) handleSaveParahumanArchetype(rt *ProjectRuntime, rawID string, w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(strings.Trim(rawID, "/"))
	if id == "" || strings.ContainsAny(id, "/\\..") {
		writeError(w, http.StatusBadRequest, "invalid archetype id")
		return
	}
	var doc map[string]any
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20)).Decode(&doc); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	doc["schema"] = "parahuman-archetype/1"
	doc["id"] = id
	var targetDir string
	if overlays := rt.Config.ParahumanOverlayDirs(); len(overlays) > 0 {
		targetDir = filepath.Join(overlays[0], "archetypes")
	} else {
		targetDir = filepath.Join(rt.Config.RootDir, "archetypes")
	}
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	outPath := filepath.Join(targetDir, id+".json")
	pretty, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if err := os.WriteFile(outPath, append(pretty, '\n'), 0o644); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": outPath, "archetype": doc})
}

func (s *Server) handleMotionPack(w http.ResponseWriter, r *http.Request) {
	if s.motionPacks == "" {
		http.Error(w, "motion packs directory not configured", http.StatusNotFound)
		return
	}
	rel := strings.TrimPrefix(r.URL.Path, "/motion-data/packs/")
	serveConfinedFile(w, r, s.motionPacks, rel)
}

func (s *Server) handleDefaultMedia(w http.ResponseWriter, r *http.Request) {
	rt, _ := s.getProject(s.defaultProject)
	rest := strings.TrimPrefix(r.URL.Path, "/media/")
	s.serveProjectMedia(rt, rest, w, r)
}

func (s *Server) handleDefaultProjectAPI(w http.ResponseWriter, r *http.Request) {
	rt, _ := s.getProject(s.defaultProject)
	sub := strings.TrimPrefix(r.URL.Path, "/api/v1/")
	s.dispatchProjectAPI(rt, sub, w, r)
}

func (s *Server) handleProjectAPI(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/v1/p/")
	parts := strings.SplitN(rest, "/", 2)
	if len(parts) < 2 || parts[0] == "" {
		writeError(w, http.StatusNotFound, "missing project route")
		return
	}
	rt, errStatus, err := s.resolveProjectOrWorktree(parts[0])
	if err != nil {
		writeError(w, errStatus, err.Error())
		return
	}
	s.dispatchProjectAPI(rt, parts[1], w, r)
}

func (s *Server) dispatchProjectAPI(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) {
	// S-A5: Worktree discovery, constrained arg configuration, and stop routes operate on the main project.
	if sub == "worktrees" && r.Method == http.MethodGet {
		mainRT := rt
		if rt.IsWorktree {
			if m, ok := s.getProject(rt.MainProjectID); ok {
				mainRT = m
			}
		}
		s.handleListWorktrees(mainRT, w)
		return
	}
	if strings.HasPrefix(sub, "worktrees/") && r.Method == http.MethodPost {
		mainRT := rt
		if rt.IsWorktree {
			if m, ok := s.getProject(rt.MainProjectID); ok {
				mainRT = m
			}
		}
		wtRest := strings.TrimPrefix(sub, "worktrees/")
		if strings.HasSuffix(wtRest, "/configure") {
			wtID := strings.TrimSuffix(wtRest, "/configure")
			s.handleConfigureWorktree(mainRT, wtID, w, r)
			return
		}
		if strings.HasSuffix(wtRest, "/stop") {
			wtID := strings.TrimSuffix(wtRest, "/stop")
			s.handleStopWorktree(mainRT, wtID, w, r)
			return
		}
	}
	// Worktree instances read main's review/concept SQLite store read-only.
	if rt.IsWorktree && (r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodDelete) {
		if sub == "reviews" || sub == "reviews/clear-marks" ||
			sub == "annotations" || (strings.HasPrefix(sub, "annotations/") && strings.HasSuffix(sub, "/resolve")) ||
			sub == "concepts" || sub == "concepts/approve" || sub == "concepts/unapprove" {
			writeError(w, http.StatusForbidden, "worktree instances are read-only for reviews and concepts; switch to the main checkout to make edits")
			return
		}
	}
	if s.dispatchPipelineAndJobRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchTextureRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchFxRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchAuthoringRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchDataRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchOpsRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchImageGenRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchVoxelKitRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchRustyWebRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchMotionRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchDocRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchCouncilRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchPMRoutes(rt, sub, w, r) {
		return
	}
	if s.dispatchExternalCMSRoutes(rt, sub, w, r) {
		return
	}
	switch {
	case sub == "catalog" && r.Method == http.MethodGet:
		s.handleCatalog(rt, w, r)
	case sub == "reviews" && r.Method == http.MethodGet:
		s.handleListReviews(rt, w, r)
	case sub == "reviews" && (r.Method == http.MethodPut || r.Method == http.MethodPost):
		s.handleUpsertReview(rt, w, r)
	case sub == "reviews/clear-marks" && r.Method == http.MethodPost:
		s.handleClearMarks(rt, w, r)
	case sub == "reviews/ledger" && r.Method == http.MethodGet:
		s.handleExportLedger(rt, w, r)
	case sub == "annotations" && r.Method == http.MethodGet:
		s.handleListAnnotations(rt, w, r)
	case sub == "parahuman-bodies" || strings.HasPrefix(sub, "parahuman-bodies/"):
		s.handleBodies(rt, strings.TrimPrefix(sub, "parahuman-bodies"), w, r)
	case sub == "parahuman-nedo" && r.Method == http.MethodPost:
		s.handleNedoSettle(w, r)
	case sub == "parahuman-gnm-fit" && r.Method == http.MethodPost:
		s.handleGnmFit(w, r)
	case sub == "parahuman-config" && r.Method == http.MethodGet:
		s.handleGetParahumanConfig(rt, w, r)
	case sub == "parahuman-config" && (r.Method == http.MethodPut || r.Method == http.MethodPost):
		s.handleSaveParahumanConfig(rt, w, r)
	case sub == "parahuman-overlays" && r.Method == http.MethodGet:
		s.handleGetParahumanOverlays(rt, w, r)
	case sub == "parahuman-archetypes" && r.Method == http.MethodGet:
		s.handleListParahumanArchetypes(rt, w, r)
	case strings.HasPrefix(sub, "parahuman-archetypes/") && (r.Method == http.MethodPut || r.Method == http.MethodPost):
		s.handleSaveParahumanArchetype(rt, strings.TrimPrefix(sub, "parahuman-archetypes/"), w, r)
	case strings.HasPrefix(sub, "parahuman-overlay/") && r.Method == http.MethodGet:
		s.handleServeParahumanOverlay(rt, strings.TrimPrefix(sub, "parahuman-overlay/"), w, r)
	case sub == "annotations" && r.Method == http.MethodPost:
		s.handleAddAnnotation(rt, w, r)
	case strings.HasPrefix(sub, "annotations/") && strings.HasSuffix(sub, "/resolve") && r.Method == http.MethodPost:
		id := strings.TrimSuffix(strings.TrimPrefix(sub, "annotations/"), "/resolve")
		if err := rt.Store.ResolveAnnotation(id); err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id})
	case sub == "concepts" && r.Method == http.MethodGet:
		s.handleListConcepts(rt, w, r)
	case sub == "concepts" && r.Method == http.MethodPost:
		s.handleSubmitConcept(rt, w, r)
	case sub == "concepts/approve" && r.Method == http.MethodPost:
		s.handleApproveConcept(rt, w, r)
	case sub == "concepts/unapprove" && (r.Method == http.MethodPost || r.Method == http.MethodDelete):
		s.handleUnapproveConcept(rt, w, r)
	case sub == "packs" && r.Method == http.MethodGet:
		s.handleReadPack(rt, w, r)
	case sub == "packs" && (r.Method == http.MethodPut || r.Method == http.MethodPost):
		s.handleWritePack(rt, w, r)
	case sub == "feed/publish" && r.Method == http.MethodPost:
		s.handleFeedPublish(rt, w, r)
	case strings.HasPrefix(sub, "media/"):
		s.serveProjectMedia(rt, strings.TrimPrefix(sub, "media/"), w, r)
	case strings.HasPrefix(sub, "mounts/") && strings.HasSuffix(sub, "/upload") && (r.Method == http.MethodGet || r.Method == http.MethodPost):
		mountName := strings.TrimSuffix(strings.TrimPrefix(sub, "mounts/"), "/upload")
		s.handleMountUpload(rt, mountName, w, r)
	case strings.HasPrefix(sub, "concept-images/"):
		rel := strings.TrimPrefix(sub, "concept-images/")
		serveConfinedFile(w, r, rt.Config.ResolvePath(rt.Config.Stores.ConceptImages), rel)
	case sub == "reload" && r.Method == http.MethodPost:
		s.handleReloadProject(rt, w, r)
	case sub == "plugins" && r.Method == http.MethodGet:
		// The checkout's own manifest: a worktree may declare tabs main does not have yet.
		writeJSON(w, http.StatusOK, map[string]any{"project": rt.Config.Project, "plugins": rt.Config.Plugins})
	case sub == "plugins/status" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"plugins": rt.Plugins.Statuses()})
	case strings.HasPrefix(sub, "plugins/") && strings.HasSuffix(sub, "/restart") && r.Method == http.MethodPost:
		pluginID := strings.TrimSuffix(strings.TrimPrefix(sub, "plugins/"), "/restart")
		st, err := rt.Plugins.Restart(pluginID)
		if err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"ok": false, "error": err.Error(), "plugin": st})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "plugin": st})
	case strings.HasPrefix(sub, "plugin-assets/") && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		s.servePluginDiskAsset(rt, strings.TrimPrefix(sub, "plugin-assets/"), w, r)
	case strings.HasPrefix(sub, "ext/"):
		extRest := strings.TrimPrefix(sub, "ext/")
		parts := strings.SplitN(extRest, "/", 2)
		subPath := "/"
		if len(parts) == 2 {
			subPath = "/" + parts[1]
		}
		// Serve project-relative uiModule assets directly from disk when present so plugin UIs load
		// cleanly even while their sidecar is starting or restarting.
		if (r.Method == http.MethodGet || r.Method == http.MethodHead) && s.tryServePluginDiskModule(rt, parts[0], subPath, w, r) {
			return
		}
		rt.Plugins.ServePlugin(parts[0], subPath, w, r)
	default:
		writeError(w, http.StatusNotFound, fmt.Sprintf("unknown route %s %s", r.Method, sub))
	}
}

func (s *Server) servePluginDiskAsset(rt *ProjectRuntime, rest string, w http.ResponseWriter, r *http.Request) {
	parts := strings.SplitN(rest, "/", 2)
	if len(parts) < 2 || parts[0] == "" || parts[1] == "" {
		writeError(w, http.StatusNotFound, "missing plugin asset path")
		return
	}
	if _, ok := rt.Plugins.PluginByID(parts[0]); !ok {
		writeError(w, http.StatusNotFound, fmt.Sprintf("unknown plugin %q", parts[0]))
		return
	}
	w.Header().Set("Cache-Control", "no-cache")
	serveConfinedFile(w, r, rt.Config.RootDir, parts[1])
}

func (s *Server) tryServePluginDiskModule(rt *ProjectRuntime, pluginID, subPath string, w http.ResponseWriter, r *http.Request) bool {
	pCfg, ok := rt.Plugins.PluginByID(pluginID)
	if !ok {
		return false
	}
	uiMod := strings.TrimLeft(strings.TrimSpace(pCfg.UIModule), "/")
	if uiMod == "" || strings.HasPrefix(uiMod, "http://") || strings.HasPrefix(uiMod, "https://") {
		return false
	}
	rel := strings.TrimLeft(filepath.ToSlash(filepath.Clean(subPath)), "/")
	if rel == "" || strings.HasPrefix(rel, "..") {
		return false
	}
	modDir := filepath.ToSlash(filepath.Dir(uiMod))
	inModuleDir := rel == uiMod || (modDir != "." && strings.HasPrefix(rel, modDir+"/"))
	if !inModuleDir {
		return false
	}
	abs := filepath.Join(rt.Config.RootDir, filepath.FromSlash(rel))
	info, err := os.Stat(abs)
	if err != nil || info.IsDir() {
		return false
	}
	w.Header().Set("Cache-Control", "no-cache")
	serveConfinedFile(w, r, rt.Config.RootDir, rel)
	return true
}

func (s *Server) handleReloadProject(rt *ProjectRuntime, w http.ResponseWriter, _ *http.Request) {
	// Worktree instances live in s.wtRuntimes (never s.projects); reload them cleanly
	// without touching s.projects or risking nil-pointer panics under s.mu.
	if rt.IsWorktree {
		nextRT, err := s.reloadWorktreeRuntime(rt)
		if err != nil {
			writeError(w, http.StatusInternalServerError, fmt.Sprintf("reload worktree manifest: %v", err))
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"project": nextRT.Config.Project,
			"plugins": nextRT.Config.Plugins,
		})
		return
	}

	projectID := rt.Config.Project
	rootDir := rt.Config.RootDir

	nextCfg, err := config.LoadProject(rootDir)
	if err != nil {
		writeError(w, http.StatusInternalServerError, fmt.Sprintf("reload manifest: %v", err))
		return
	}
	// Keep the registered Hub project key stable even if manifest omits project.
	if nextCfg.Project == "" {
		nextCfg.Project = projectID
	}

	ps := packstore.New(nextCfg.RootDir)
	ps.SetReadOnlyPaths(nextCfg.ReadOnlyPaths())

	var oldRT *ProjectRuntime
	func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		oldRT = s.projects[projectID]
		storeRef := rt.Store
		if oldRT != nil && oldRT.Store != nil {
			storeRef = oldRT.Store
		}
		igRepo := imggen.NewRepo(nextCfg.RootDir, nextCfg.ImageGen.Dir, ps)
		if hubDir := imggen.ResolveHubDir(s.imageGenHubDir, nextCfg); hubDir != "" {
			hr, ok := s.imggenHubs[hubDir]
			if !ok {
				hr = imggen.OpenHubRepo(hubDir)
				s.imggenHubs[hubDir] = hr
			}
			igRepo.AttachHub(hr, nextCfg.Project)
		}
		pm := plugins.NewManagerWithServices(nextCfg.Project, nextCfg.RootDir, nextCfg.Services, nextCfg.Plugins)
		pm.SetStudioURLs(s.localAPIURL, s.publicURL)
		var nextCrewCfg *config.CrewConfig
		if nextCfg.ProjectManagement != nil {
			nextCrewCfg = nextCfg.ProjectManagement.Crew
		}
		nextCrew := crew.NewNotifier(nextCfg.Project, nextCfg.Title, s.publicURL, nextCrewCfg, storeRef, nil)
		nextRT := &ProjectRuntime{
			Config:    nextCfg,
			Indexer:   catalog.NewIndexer(nextCfg),
			Store:     storeRef,
			PackStore: ps,
			ImageGen:  igRepo,
			Docs:      docs.NewRepo(nextCfg),
			Crew:      nextCrew,
			Plugins:   pm,
		}
		s.projects[projectID] = nextRT
	}()

	// Shut down only this project's previous sidecars after swapping.
	if oldRT != nil && oldRT.Plugins != nil {
		oldRT.Plugins.Close()
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"project": projectID,
		"plugins": nextCfg.Plugins,
	})
}

func (s *Server) handleCatalog(rt *ProjectRuntime, w http.ResponseWriter, _ *http.Request) {
	snap, err := rt.Indexer.Build()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	liveHashes := make(map[string]string, len(snap.Records))
	for _, rec := range snap.Records {
		liveHashes[rec.ID] = rec.ContentHash
	}
	reviews, err := rt.Store.ListReviews("", liveHashes)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	reviewMap := make(map[string]store.Review, len(reviews))
	for _, rev := range reviews {
		reviewMap[rev.AssetID] = rev
	}
	// S6-6: Resolve merged/aliased asset IDs through the project's alias plugin so aliases inherit canonical marks.
	for _, rec := range snap.Records {
		if _, hasDirect := reviewMap[rec.ID]; hasDirect {
			continue
		}
		if canon := rt.Plugins.ResolveAlias(rec.ID); canon != rec.ID {
			if canonRev, ok := reviewMap[canon]; ok {
				cp := canonRev
				cp.AssetID = rec.ID
				reviewMap[rec.ID] = cp
			}
		}
	}
	var styleDoc any
	if rt.Config.Style != "" {
		if raw, readErr := os.ReadFile(rt.Config.ResolvePath(rt.Config.Style)); readErr == nil {
			_ = json.Unmarshal(raw, &styleDoc)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"catalog":  snap,
		"reviews":  reviewMap,
		"plugins":  rt.Config.Plugins,
		"style":    rt.Config.Style,
		"styleDoc": styleDoc,
	})
}

func (s *Server) handleListReviews(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	scope := r.URL.Query().Get("scope")
	assetID := strings.TrimSpace(r.URL.Query().Get("assetId"))
	liveHash := strings.TrimSpace(r.URL.Query().Get("liveHash"))
	var liveHashes map[string]string
	if liveHash != "" {
		liveHashes = map[string]string{"*": liveHash}
	}
	reviews, err := rt.Store.ListReviews(scope, liveHashes)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if assetID != "" {
		filtered := make([]store.Review, 0, 1)
		for _, rev := range reviews {
			if rev.AssetID == assetID {
				filtered = append(filtered, rev)
			}
		}
		reviews = filtered
	}
	writeJSON(w, http.StatusOK, map[string]any{"reviews": reviews})
}

func (s *Server) handleUpsertReview(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var patch store.ReviewPatch
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&patch); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	origID := patch.AssetID
	if canon := rt.Plugins.ResolveAlias(patch.AssetID); canon != patch.AssetID {
		patch.AssetID = canon
		if origID != "" {
			patch.Aliases = append(patch.Aliases, origID)
		}
	}
	rev, err := rt.Store.UpsertReview(patch)
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			writeError(w, http.StatusConflict, err.Error())
			return
		}
		if errors.Is(err, store.ErrInvalid) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, rev)
}

func (s *Server) handleClearMarks(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Scope string `json:"scope"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body)
	n, err := rt.Store.ClearMarks(body.Scope)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"cleared": n})
}

func (s *Server) handleExportLedger(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	scope := r.URL.Query().Get("scope")
	ledger, err := rt.Store.ExportLedger(scope)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ledger)
}

func (s *Server) handleListAnnotations(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	assetID := r.URL.Query().Get("assetId")
	status := r.URL.Query().Get("status")
	list, err := rt.Store.ListAnnotations(assetID, status)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"annotations": list})
}

func (s *Server) handleAddAnnotation(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var ann store.Annotation
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&ann); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	saved, err := rt.Store.AddAnnotation(ann)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, saved)
}

func (s *Server) handleListConcepts(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	subject := rt.Plugins.ResolveAlias(r.URL.Query().Get("subject"))
	cands, approvals, err := rt.Store.ListConcepts(subject)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"subject":    subject,
		"candidates": cands,
		"approvals":  approvals,
	})
}

func (s *Server) handleSubmitConcept(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Subject     string         `json:"subject"`
		Batch       string         `json:"batch"`
		Name        string         `json:"name"`
		Ext         string         `json:"ext"`
		ImageBase64 string         `json:"imageBase64"`
		Details     map[string]any `json:"details"`
		Approve     any            `json:"approve"` // optional string or []string of views (front|left|right|back)
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 24<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	body.Subject = rt.Plugins.ResolveAlias(body.Subject)
	imgBytes, err := base64.StdEncoding.DecodeString(body.ImageBase64)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid imageBase64: "+err.Error())
		return
	}
	cand, err := rt.Store.SubmitConcept(body.Subject, body.Batch, body.Name, body.Ext, imgBytes, body.Details)
	if err != nil {
		if errors.Is(err, store.ErrConflict) {
			writeError(w, http.StatusConflict, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	var approvedViews []string
	switch v := body.Approve.(type) {
	case string:
		if strings.TrimSpace(v) != "" {
			if _, aErr := rt.Store.ApproveConcept(body.Subject, strings.TrimSpace(v), cand.ID); aErr == nil {
				approvedViews = append(approvedViews, strings.TrimSpace(v))
			}
		}
	case []any:
		for _, raw := range v {
			if sv, ok := raw.(string); ok && strings.TrimSpace(sv) != "" {
				if _, aErr := rt.Store.ApproveConcept(body.Subject, strings.TrimSpace(sv), cand.ID); aErr == nil {
					approvedViews = append(approvedViews, strings.TrimSpace(sv))
				}
			}
		}
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"id":            cand.ID,
		"subject":       cand.Subject,
		"batch":         cand.Batch,
		"name":          cand.Name,
		"file":          cand.File,
		"sha256":        cand.SHA256,
		"details":       cand.Details,
		"createdAt":     cand.CreatedAt,
		"approvedViews": approvedViews,
	})
}

func (s *Server) handleApproveConcept(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Subject     string `json:"subject"`
		View        string `json:"view"`
		CandidateID int64  `json:"candidateId"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	body.Subject = rt.Plugins.ResolveAlias(body.Subject)
	app, err := rt.Store.ApproveConcept(body.Subject, body.View, body.CandidateID)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, app)
}

func (s *Server) handleUnapproveConcept(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Subject string `json:"subject"`
		View    string `json:"view"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	body.Subject = rt.Plugins.ResolveAlias(body.Subject)
	if err := rt.Store.UnapproveConcept(body.Subject, body.View); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "subject": body.Subject, "view": body.View})
}

func (s *Server) handleReadPack(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	rel := r.URL.Query().Get("path")
	if rel == "" {
		writeError(w, http.StatusBadRequest, "query param path is required")
		return
	}
	var doc any
	if err := rt.PackStore.ReadJSON(rel, &doc); err != nil {
		if os.IsNotExist(err) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"path": rel, "data": doc})
}

func (s *Server) handleWritePack(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	rel := r.URL.Query().Get("path")
	if rel == "" {
		writeError(w, http.StatusBadRequest, "query param path is required")
		return
	}
	var doc any
	if err := json.NewDecoder(io.LimitReader(r.Body, 8<<20)).Decode(&doc); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	if err := rt.PackStore.WriteJSON(rel, doc, func(v any) error {
		if err := fxworkspace.ValidateDocument(rel, v); err != nil {
			return err
		}
		return style.ValidatePackEntries(rel, v)
	}); err != nil {
		if errors.Is(err, packstore.ErrReadOnly) {
			writeError(w, http.StatusForbidden, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": rel})
}

func (s *Server) handleFeedPublish(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Title string   `json:"title"`
		Note  string   `json:"note"`
		Mode  string   `json:"mode"`
		Files []string `json:"files"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	feedURL := ""
	if rt.Config.Feed != nil {
		feedURL = rt.Config.Feed.URL
	}
	if feedURL == "" {
		// Native Hub Feed: store directly in built-in BatchStore (Hub replaces Workbench).
		files := make([]store.BatchFileInput, 0, len(body.Files))
		for _, f := range body.Files {
			resolvedPath := rt.Config.ResolvePath(f)
			files = append(files, store.BatchFileInput{Name: filepath.Base(resolvedPath), Path: resolvedPath})
		}
		batch, err := s.batches.CreateBatch(store.CreateBatchInput{
			Project:     rt.Config.Project,
			Kind:        "feed",
			Title:       body.Title,
			Description: body.Note,
			Mode:        body.Mode,
			Files:       files,
		})
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		viewURL := fmt.Sprintf("%s/?p=%s&tab=feed&batch=%s", s.batchBaseURL(r), rt.Config.Project, batch.ID)
		writeJSON(w, http.StatusCreated, map[string]any{"ok": true, "id": batch.ID, "url": viewURL, "batch": batch})
		return
	}
	resolved := make([]string, 0, len(body.Files))
	for _, f := range body.Files {
		resolved = append(resolved, rt.Config.ResolvePath(f))
	}
	resp, err := feed.Publish(r.Context(), feed.PublishRequest{
		FeedURL: feedURL,
		Title:   body.Title,
		Note:    body.Note,
		Mode:    body.Mode,
		Files:   resolved,
	})
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) serveProjectMedia(rt *ProjectRuntime, rest string, w http.ResponseWriter, r *http.Request) {
	parts := strings.SplitN(rest, "/", 2)
	if len(parts) < 2 || parts[0] == "" {
		http.Error(w, "missing mount path", http.StatusNotFound)
		return
	}
	mc, ok := rt.Config.Mounts[parts[0]]
	if !ok {
		mounts := make([]string, 0, len(rt.Config.Mounts))
		for k := range rt.Config.Mounts {
			mounts = append(mounts, k)
		}
		sort.Strings(mounts)
		http.Error(w, fmt.Sprintf("unknown mount %q (available: %s)", parts[0], strings.Join(mounts, ", ")), http.StatusNotFound)
		return
	}
	serveConfinedFile(w, r, rt.Config.ResolvePath(mc.Path), parts[1])
}

func serveConfinedFile(w http.ResponseWriter, r *http.Request, rootDir, rel string) {
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		http.Error(w, "invalid mount root", http.StatusInternalServerError)
		return
	}
	target := filepath.Join(absRoot, filepath.Clean("/"+rel))
	absTarget, err := filepath.Abs(target)
	if err != nil {
		http.Error(w, "invalid path", http.StatusBadRequest)
		return
	}
	relCheck, err := filepath.Rel(absRoot, absTarget)
	if err != nil || strings.HasPrefix(relCheck, "..") {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}

	// Transparent pre-gzipped tile/file pass-through (e.g. .json.gz / .i16.gz)
	if strings.HasSuffix(strings.ToLower(absTarget), ".gz") && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		if info, statErr := os.Stat(absTarget); statErr == nil && !info.IsDir() {
			inner := strings.TrimSuffix(absTarget, ".gz")
			if ct := mime.TypeByExtension(filepath.Ext(inner)); ct != "" {
				w.Header().Set("Content-Type", ct)
			}
			w.Header().Set("Content-Encoding", "gzip")
			http.ServeFile(w, r, absTarget)
			return
		}
	}

	info, err := os.Stat(absTarget)
	if err != nil || info.IsDir() {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	http.ServeFile(w, r, absTarget)
}

func (s *Server) handleWeb(w http.ResponseWriter, r *http.Request) {
	var fsys fs.FS
	if s.devWebDir != "" {
		fsys = os.DirFS(s.devWebDir)
	} else {
		fsys = getEmbeddedWebFS()
	}

	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		w.Header().Set("Access-Control-Allow-Origin", "*")
	}
	clean := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if clean == "" {
		clean = "index.html"
	}
	if f, err := fsys.Open(clean); err == nil {
		_ = f.Close()
		http.FileServer(http.FS(fsys)).ServeHTTP(w, r)
		return
	}
	// SPA fallback to index.html
	r2 := r.Clone(r.Context())
	r2.URL.Path = "/"
	http.FileServer(http.FS(fsys)).ServeHTTP(w, r2)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}

// resolveTextureBaseURL deterministically converts a MountConfig.TextureBase or CategoryRule.TextureBase
// into a trailing-slash URL for <as-mesh-viewer texture-base="..."> (zero fallback probing).
func resolveTextureBaseURL(cfg *config.ProjectConfig, mountName, raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if strings.HasPrefix(raw, "http://") || strings.HasPrefix(raw, "https://") || strings.HasPrefix(raw, "/") {
		return strings.TrimRight(raw, "/") + "/"
	}
	apiPrefix := "/api/v1/p/" + url.PathEscape(cfg.Project) + "/media/"
	if mountName != "" {
		clean := strings.Trim(filepath.ToSlash(filepath.Clean(raw)), "/")
		if clean == "" || clean == "." {
			return apiPrefix + url.PathEscape(mountName) + "/"
		}
		return apiPrefix + url.PathEscape(mountName) + "/" + clean + "/"
	}
	// Category-level textureBase: exact mount name OR repo-relative path resolved against deepest mount.
	if _, ok := cfg.Mounts[raw]; ok {
		return apiPrefix + url.PathEscape(raw) + "/"
	}
	absTarget := cfg.ResolvePath(raw)
	bestMount := ""
	bestRel := ""
	bestDepth := -1
	for name, mc := range cfg.Mounts {
		mRoot := cfg.ResolvePath(mc.Path)
		rel, err := filepath.Rel(mRoot, absTarget)
		if err != nil || strings.HasPrefix(rel, "..") {
			continue
		}
		if len(mRoot) > bestDepth {
			bestDepth = len(mRoot)
			bestMount = name
			bestRel = strings.Trim(filepath.ToSlash(rel), "/")
		}
	}
	if bestMount == "" {
		return ""
	}
	if bestRel == "" || bestRel == "." {
		return apiPrefix + url.PathEscape(bestMount) + "/"
	}
	return apiPrefix + url.PathEscape(bestMount) + "/" + bestRel + "/"
}
