package playtest

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	WarmInstanceName = "hub-playtest"
	defaultSeed      = 42
)

// StageMetadata matches RustyTales.Cli's stage-meta.json written by `tales playtest stage`.
type StageMetadata struct {
	StagedAtUtc   string `json:"StagedAtUtc"`
	GitCommit     string `json:"GitCommit,omitempty"`
	GameProject   string `json:"GameProject"`
	BindHost      string `json:"BindHost"`
	Configuration string `json:"Configuration"`
	HostBinary    string `json:"HostBinary"`
}

// StageStatus reports whether a staged RustyTales.Game host is ready to spawn.
type StageStatus struct {
	Ready         bool           `json:"ready"`
	StageDir      string         `json:"stageDir"`
	ProductJSON   string         `json:"productJson"`
	HostBinary    string         `json:"hostBinary,omitempty"`
	Metadata      *StageMetadata `json:"metadata,omitempty"`
	Error         string         `json:"error,omitempty"`
	CanRefresh    bool           `json:"canRefresh"`
	RefreshSource string         `json:"refreshSource,omitempty"`
}

// StagedSessionRecord matches RustyTales.Cli's PlaytestCommand.StagedSessionRecord JSON schema
// (PascalCase keys so `tales live` / `tales playtest list` discover Hub-spawned hosts too).
type StagedSessionRecord struct {
	Id              string   `json:"Id"`
	Instance        string   `json:"Instance"`
	Label           string   `json:"Label"`
	Pid             int      `json:"Pid"`
	Port            int      `json:"Port"`
	Url             string   `json:"Url"`
	StageDir        string   `json:"StageDir"`
	Workspaces      []string `json:"Workspaces"`
	PersistenceRoot string   `json:"PersistenceRoot"`
	LogPath         string   `json:"LogPath"`
	StartedAtUtc    string   `json:"StartedAtUtc"`
}

// SessionSummary is the normalized session descriptor returned by Hub APIs.
type SessionSummary struct {
	ID              string   `json:"id"`
	Instance        string   `json:"instance"`
	Label           string   `json:"label"`
	Source          string   `json:"source"` // "hub-warm" | "hub-isolated" | "staged" | "rusty-dev"
	HubManaged      bool     `json:"hubManaged"`
	PID             int      `json:"pid"`
	Port            int      `json:"port"`
	OriginURL       string   `json:"originUrl"`
	StreamURL       string   `json:"streamUrl"`
	Workspaces      []string `json:"workspaces,omitempty"`
	PersistenceRoot string   `json:"persistenceRoot,omitempty"`
	LogPath         string   `json:"logPath,omitempty"`
	StartedAtUtc    string   `json:"startedAtUtc,omitempty"`
	ProjectID       string   `json:"projectId,omitempty"`
	Campaign        string   `json:"campaign,omitempty"`
}

// CampaignInfo describes a Tales campaign module discovered in a project/workspace.
type CampaignInfo struct {
	ID      string `json:"id"`
	Name    string `json:"name,omitempty"`
	Dir     string `json:"dir,omitempty"`
	BuiltIn bool   `json:"builtIn,omitempty"`
}

// ProjectPlaytestInfo describes auto-detected Tales Playtest capabilities for a Hub project.
type ProjectPlaytestInfo struct {
	Enabled         bool           `json:"enabled"`
	WorkspaceRoot   string         `json:"workspaceRoot,omitempty"`
	ModuleID        string         `json:"moduleId,omitempty"`
	ModuleKind      string         `json:"moduleKind,omitempty"`
	DefaultCampaign string         `json:"defaultCampaign,omitempty"`
	Campaigns       []CampaignInfo `json:"campaigns,omitempty"`
}

// StartRequest asks the Hub Playtest manager to start or hot-switch a Tales session.
type StartRequest struct {
	ProjectID      string `json:"projectId,omitempty"`
	ProjectTitle   string `json:"projectTitle,omitempty"`
	WorkspaceRoot  string `json:"workspaceRoot,omitempty"`
	Campaign       string `json:"campaign,omitempty"`
	Seed           int    `json:"seed,omitempty"`
	Isolated       bool   `json:"isolated,omitempty"`
	Reload         bool   `json:"reload,omitempty"`
	SkipAutoStart  bool   `json:"skipAutoStart,omitempty"`
	AttachInstance string `json:"attachInstance,omitempty"`
}

// StartResult reports the active session and stream URL after starting or switching.
type StartResult struct {
	Session        SessionSummary  `json:"session"`
	StreamURL      string          `json:"streamUrl"`
	ReusedWarmHost bool            `json:"reusedWarmHost"`
	ElapsedMs      int64           `json:"elapsedMs"`
	Campaigns      []string        `json:"campaigns,omitempty"`
	ActiveCampaign string          `json:"activeCampaign,omitempty"`
	Workspace      json.RawMessage `json:"workspace,omitempty"`
	State          json.RawMessage `json:"state,omitempty"`
	StartOutput    json.RawMessage `json:"startOutput,omitempty"`
	Warning        string          `json:"warning,omitempty"`
}

// CommandResult is the response from executing a live-debug command on a running host.
type CommandResult struct {
	OK       bool            `json:"ok"`
	Instance string          `json:"instance"`
	Command  string          `json:"command"`
	Output   json.RawMessage `json:"output,omitempty"`
	Raw      string          `json:"raw,omitempty"`
	Error    string          `json:"error,omitempty"`
}

// StatusPayload summarizes the staged host and all live playtest sessions.
type StatusPayload struct {
	Stage             StageStatus          `json:"stage"`
	Web               WebBuildStatus       `json:"web"`
	WarmSession       *SessionSummary      `json:"warmSession,omitempty"`
	Sessions          []SessionSummary     `json:"sessions"`
	Project           *ProjectPlaytestInfo `json:"project,omitempty"`
	ActiveCampaigns   []string             `json:"activeCampaigns,omitempty"`
	ActiveState       json.RawMessage      `json:"activeState,omitempty"`
	ActiveWorkspace   json.RawMessage      `json:"activeWorkspace,omitempty"`
	RefreshingStage      bool                 `json:"refreshingStage"`
	LastStageOutput      string               `json:"lastStageOutput,omitempty"`
	LastStageError       string               `json:"lastStageError,omitempty"`
	LastStageDuration    int64                `json:"lastStageDurationMs,omitempty"`
	RebuildingWeb        bool                 `json:"rebuildingWeb"`
	WebBuildStartedAtUtc string               `json:"webBuildStartedAtUtc,omitempty"`
	WebBuildElapsedMs    int64                `json:"webBuildElapsedMs,omitempty"`
	LastWebBuildOutput   string               `json:"lastWebBuildOutput,omitempty"`
	LastWebBuildError    string               `json:"lastWebBuildError,omitempty"`
	LastWebBuildDuration int64                `json:"lastWebBuildDurationMs,omitempty"`
}

// Manager coordinates the Hub's staged RustyTales.Game warm host, isolated on-demand hosts,
// session discovery (staged CLI + rusty dev), and live-debug control.
type Manager struct {
	mu              sync.Mutex
	stageDir        string
	sessionsDir     string
	persistenceBase string
	webDir          string
	httpClient      *http.Client

	// hubManaged maps instance name -> metadata for processes spawned by this Hub process.
	hubManaged map[string]*managedInstance

	refreshingStage   bool
	lastStageOutput   string
	lastStageError    string
	lastStageDuration int64

	webRebuildCmdOverride []string
	rebuildingWeb         bool
	webBuildStartedAt     time.Time
	lastWebBuildOutput    string
	lastWebBuildError     string
	lastWebBuildDuration  int64
}

type managedInstance struct {
	pid        int
	port       int
	url        string
	projectID  string
	campaign   string
	workspaces []string
	isolated   bool
}

// NewManager creates a Hub Playtest manager using XDG/env conventions shared with `tales playtest`.
func NewManager() *Manager {
	return NewManagerWithDirs(DefaultStageDir(), DefaultSessionsDir(), DefaultPersistenceBaseDir())
}

// NewManagerWithDirs constructs a manager with explicit directories (used in tests).
func NewManagerWithDirs(stageDir, sessionsDir, persistenceBase string) *Manager {
	return &Manager{
		stageDir:        stageDir,
		sessionsDir:     sessionsDir,
		persistenceBase: persistenceBase,
		httpClient: &http.Client{
			Timeout: 15 * time.Second,
		},
		hubManaged: make(map[string]*managedInstance),
	}
}

// DefaultStageDir resolves $TALES_PLAYTEST_STAGE or ~/.local/share/rusty-tales/staged-host/current.
func DefaultStageDir() string {
	if env := strings.TrimSpace(os.Getenv("TALES_PLAYTEST_STAGE")); env != "" {
		if abs, err := filepath.Abs(env); err == nil {
			return abs
		}
		return env
	}
	dataHome := strings.TrimSpace(os.Getenv("XDG_DATA_HOME"))
	if dataHome == "" {
		home, _ := os.UserHomeDir()
		dataHome = filepath.Join(home, ".local", "share")
	}
	return filepath.Join(dataHome, "rusty-tales", "staged-host", "current")
}

// DefaultSessionsDir resolves $TALES_PLAYTEST_SESSIONS or ~/.local/state/rusty-tales/playtest-sessions.
func DefaultSessionsDir() string {
	if env := strings.TrimSpace(os.Getenv("TALES_PLAYTEST_SESSIONS")); env != "" {
		if abs, err := filepath.Abs(env); err == nil {
			return abs
		}
		return env
	}
	stateHome := strings.TrimSpace(os.Getenv("XDG_STATE_HOME"))
	if stateHome == "" {
		home, _ := os.UserHomeDir()
		stateHome = filepath.Join(home, ".local", "state")
	}
	return filepath.Join(stateHome, "rusty-tales", "playtest-sessions")
}

// DefaultPersistenceBaseDir resolves $TALES_PLAYTEST_PERSISTENCE or ~/.local/state/rusty-tales/playtest-persistence.
func DefaultPersistenceBaseDir() string {
	if env := strings.TrimSpace(os.Getenv("TALES_PLAYTEST_PERSISTENCE")); env != "" {
		if abs, err := filepath.Abs(env); err == nil {
			return abs
		}
		return env
	}
	stateHome := strings.TrimSpace(os.Getenv("XDG_STATE_HOME"))
	if stateHome == "" {
		home, _ := os.UserHomeDir()
		stateHome = filepath.Join(home, ".local", "state")
	}
	return filepath.Join(stateHome, "rusty-tales", "playtest-persistence")
}

type talesModuleManifest struct {
	ID       string            `json:"id"`
	Name     string            `json:"name"`
	Title    string            `json:"title"`
	Kind     string            `json:"kind"`
	Requires []json.RawMessage `json:"requires"`
}

func (m talesModuleManifest) displayName() string {
	if strings.TrimSpace(m.Title) != "" {
		return strings.TrimSpace(m.Title)
	}
	return strings.TrimSpace(m.Name)
}

func (m talesModuleManifest) requiredIDs() []string {
	out := make([]string, 0, len(m.Requires))
	for _, raw := range m.Requires {
		var s string
		if json.Unmarshal(raw, &s) == nil {
			if id := strings.Split(strings.TrimSpace(s), "@")[0]; id != "" {
				out = append(out, id)
			}
			continue
		}
		var obj struct {
			ID string `json:"id"`
		}
		if json.Unmarshal(raw, &obj) == nil && strings.TrimSpace(obj.ID) != "" {
			out = append(out, strings.TrimSpace(obj.ID))
		}
	}
	return out
}

type talesWorkspaceManifest struct {
	Modules   []string `json:"modules"`
	Authoring *struct {
		Modules []string `json:"modules"`
	} `json:"authoring"`
}

// DetectProject inspects a Hub project directory to see whether it is a Tales workspace or module.
func DetectProject(rootDir string) ProjectPlaytestInfo {
	if strings.TrimSpace(rootDir) == "" {
		return ProjectPlaytestInfo{}
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return ProjectPlaytestInfo{}
	}

	var info ProjectPlaytestInfo

	// Case 1: project root itself is a Tales workspace (`tales.json`).
	if fileExists(filepath.Join(absRoot, "tales.json")) {
		info.Enabled = true
		info.WorkspaceRoot = absRoot
	}

	// Case 2: project root itself is a Tales module (`module.json`).
	if mod, ok := readTalesModule(filepath.Join(absRoot, "module.json")); ok {
		info.Enabled = true
		info.ModuleID = mod.ID
		info.ModuleKind = mod.Kind
		if info.WorkspaceRoot == "" {
			if ws := findParentTalesWorkspace(absRoot, 3); ws != "" {
				info.WorkspaceRoot = ws
			} else {
				info.WorkspaceRoot = absRoot
			}
		}
	}

	// Case 3: project root contains a `modules/*/module.json` layout (e.g. rusty-tales itself or uninitialized repo).
	if !info.Enabled {
		if mods := scanModuleDirs(filepath.Join(absRoot, "modules")); len(mods) > 0 {
			info.Enabled = true
			info.WorkspaceRoot = absRoot
		}
	}

	if !info.Enabled {
		return info
	}

	campaigns, requiresMatch := discoverCampaigns(absRoot, info.WorkspaceRoot, info.ModuleID)
	info.Campaigns = campaigns
	if info.ModuleKind == "campaign" && info.ModuleID != "" {
		info.DefaultCampaign = info.ModuleID
	} else if requiresMatch != "" {
		info.DefaultCampaign = requiresMatch
	} else if len(campaigns) > 0 {
		info.DefaultCampaign = campaigns[0].ID
	}

	return info
}

func findParentTalesWorkspace(start string, maxDepth int) string {
	cur := filepath.Dir(start)
	for i := 0; i < maxDepth; i++ {
		if cur == "" || cur == string(filepath.Separator) {
			break
		}
		if fileExists(filepath.Join(cur, "tales.json")) || dirExists(filepath.Join(cur, "src", "RustyTales.Game")) {
			return cur
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return ""
}

func readTalesModule(manifestPath string) (talesModuleManifest, bool) {
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return talesModuleManifest{}, false
	}
	var m talesModuleManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return talesModuleManifest{}, false
	}
	m.ID = strings.TrimSpace(m.ID)
	m.Kind = strings.ToLower(strings.TrimSpace(m.Kind))
	if m.ID == "" || m.Kind == "" {
		return talesModuleManifest{}, false
	}
	switch m.Kind {
	case "campaign", "ruleset", "assets", "asset", "extension", "world":
		return m, true
	default:
		return talesModuleManifest{}, false
	}
}

func scanModuleDirs(parentDir string) []string {
	entries, err := os.ReadDir(parentDir)
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		dir := filepath.Join(parentDir, e.Name())
		if fileExists(filepath.Join(dir, "module.json")) {
			out = append(out, dir)
		}
	}
	sort.Strings(out)
	return out
}

func discoverCampaigns(projectRoot, workspaceRoot, focusModuleID string) ([]CampaignInfo, string) {
	candidates := make([]string, 0, 16)
	seenDir := map[string]bool{}
	addDir := func(dir string) {
		if dir == "" {
			return
		}
		abs, err := filepath.Abs(dir)
		if err != nil || seenDir[abs] {
			return
		}
		seenDir[abs] = true
		candidates = append(candidates, abs)
	}

	addDir(projectRoot)
	for _, d := range scanModuleDirs(filepath.Join(projectRoot, "modules")) {
		addDir(d)
	}

	if workspaceRoot != "" {
		// Read explicit module paths from tales.json if present.
		if raw, err := os.ReadFile(filepath.Join(workspaceRoot, "tales.json")); err == nil {
			var ws talesWorkspaceManifest
			if json.Unmarshal(raw, &ws) == nil {
				for _, rel := range ws.Modules {
					addDir(filepath.Join(workspaceRoot, rel))
				}
				if ws.Authoring != nil {
					for _, rel := range ws.Authoring.Modules {
						addDir(filepath.Join(workspaceRoot, rel))
					}
				}
			}
		}
		for _, d := range scanModuleDirs(filepath.Join(workspaceRoot, "modules")) {
			addDir(d)
		}
		for _, d := range scanModuleDirs(workspaceRoot) {
			addDir(d)
		}
	}

	seenID := map[string]bool{}
	campaigns := make([]CampaignInfo, 0)
	requiresMatches := make([]string, 0)
	for _, dir := range candidates {
		mod, ok := readTalesModule(filepath.Join(dir, "module.json"))
		if !ok || mod.Kind != "campaign" || seenID[mod.ID] {
			continue
		}
		seenID[mod.ID] = true
		campaigns = append(campaigns, CampaignInfo{
			ID:   mod.ID,
			Name: mod.displayName(),
			Dir:  dir,
		})
		if focusModuleID != "" {
			for _, reqID := range mod.requiredIDs() {
				if reqID == focusModuleID {
					requiresMatches = append(requiresMatches, mod.ID)
					break
				}
			}
		}
	}

	sort.Slice(campaigns, func(i, j int) bool {
		return campaigns[i].ID < campaigns[j].ID
	})
	requiresMatch := ""
	if len(requiresMatches) > 0 {
		sort.Strings(requiresMatches)
		requiresMatch = requiresMatches[0]
		stem := strings.TrimSuffix(focusModuleID, "-art")
		for _, cand := range requiresMatches {
			if cand == stem || cand == stem+"-cover" || cand == stem+"-world" {
				requiresMatch = cand
				break
			}
		}
	}
	return campaigns, requiresMatch
}

// ReadStageStatus checks the staged RustyTales.Game host directory and stage-meta.json.
func (m *Manager) ReadStageStatus() StageStatus {
	st := StageStatus{
		StageDir:    m.stageDir,
		ProductJSON: filepath.Join(m.stageDir, "product.json"),
	}
	metaPath := filepath.Join(m.stageDir, "stage-meta.json")
	if raw, err := os.ReadFile(metaPath); err == nil {
		var meta StageMetadata
		if err := json.Unmarshal(raw, &meta); err == nil {
			st.Metadata = &meta
			st.HostBinary = strings.TrimSpace(meta.HostBinary)
		}
	}

	if src := m.resolveRefreshCommand(st.Metadata); len(src) > 0 {
		st.CanRefresh = true
		st.RefreshSource = strings.Join(src, " ")
	}

	if !fileExists(st.ProductJSON) {
		st.Error = fmt.Sprintf("staged host not found at %s (run `tales playtest stage`)", st.StageDir)
		return st
	}
	if st.HostBinary == "" {
		if bin, err := exec.LookPath("rusty-product-host"); err == nil {
			st.HostBinary = bin
		}
	}
	if st.HostBinary == "" || !fileExists(st.HostBinary) {
		st.Error = fmt.Sprintf("rusty-product-host binary not found (%q); run `tales playtest stage`", st.HostBinary)
		return st
	}
	st.Ready = true
	return st
}

// resolveRefreshCommand derives how to rebuild the staged host without hardcoding any repo path:
// 1) sibling RustyTales.Cli.csproj next to stage-meta.json's GameProject, or
// 2) `tales` binary on PATH.
func (m *Manager) resolveRefreshCommand(meta *StageMetadata) []string {
	if meta != nil && strings.TrimSpace(meta.GameProject) != "" {
		srcDir := filepath.Dir(filepath.Dir(meta.GameProject))
		cliProj := filepath.Join(srcDir, "RustyTales.Cli", "RustyTales.Cli.csproj")
		if fileExists(cliProj) {
			if dotnet, err := exec.LookPath("dotnet"); err == nil {
				return []string{dotnet, "run", "--project", cliProj, "--", "playtest", "stage", "--configuration", "Release", "--dir", m.stageDir, "--json"}
			}
		}
	}
	if talesBin, err := exec.LookPath("tales"); err == nil {
		return []string{talesBin, "playtest", "stage", "--configuration", "Release", "--dir", m.stageDir, "--json"}
	}
	return nil
}

// ListSessions returns all currently live playtest sessions across staged sessions
// (including Hub-managed warm & isolated instances and external CLI/agent instances)
// and any active `rusty dev` sessions.
func (m *Manager) ListSessions() []SessionSummary {
	m.mu.Lock()
	managedSnapshot := make(map[string]managedInstance, len(m.hubManaged))
	for k, v := range m.hubManaged {
		managedSnapshot[k] = *v
	}
	m.mu.Unlock()

	byInstance := make(map[string]SessionSummary)
	seenOrigin := make(map[string]bool)

	// 1. Read staged session records from SessionsDir.
	if entries, err := os.ReadDir(m.sessionsDir); err == nil {
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
				continue
			}
			full := filepath.Join(m.sessionsDir, e.Name())
			raw, err := os.ReadFile(full)
			if err != nil {
				continue
			}
			var rec StagedSessionRecord
			if err := json.Unmarshal(raw, &rec); err != nil || rec.Instance == "" || rec.Port <= 0 {
				continue
			}
			if !isProcessAndPortAlive(rec.Pid, rec.Port) {
				// Clean stale record only if the PID itself is dead.
				if !isPIDAlive(rec.Pid) {
					_ = os.Remove(full)
				}
				continue
			}
			origin := normalizeOrigin(rec.Url, rec.Port)
			source := "staged"
			hubManaged := false
			projectID := ""
			campaign := ""
			if mi, ok := managedSnapshot[rec.Instance]; ok && mi.pid == rec.Pid {
				hubManaged = true
				projectID = mi.projectID
				campaign = mi.campaign
				if mi.isolated {
					source = "hub-isolated"
				} else {
					source = "hub-warm"
				}
			} else if rec.Instance == WarmInstanceName {
				source = "hub-warm"
				hubManaged = true
			}
			byInstance[rec.Instance] = SessionSummary{
				ID:              rec.Id,
				Instance:        rec.Instance,
				Label:           rec.Label,
				Source:          source,
				HubManaged:      hubManaged,
				PID:             rec.Pid,
				Port:            rec.Port,
				OriginURL:       origin,
				StreamURL:       "/playtest-stream/" + url.PathEscape(rec.Instance) + "/",
				Workspaces:      rec.Workspaces,
				PersistenceRoot: rec.PersistenceRoot,
				LogPath:         rec.LogPath,
				StartedAtUtc:    rec.StartedAtUtc,
				ProjectID:       projectID,
				Campaign:        campaign,
			}
			seenOrigin[origin] = true
		}
	}

	// 2. Discover external `rusty dev` sessions (best-effort, short timeout).
	for _, devSess := range discoverRustyDevSessions() {
		if seenOrigin[devSess.OriginURL] {
			continue
		}
		key := devSess.Instance
		if _, exists := byInstance[key]; exists {
			key = "dev-" + devSess.Instance
			devSess.Instance = key
			devSess.StreamURL = "/playtest-stream/" + url.PathEscape(key) + "/"
		}
		byInstance[key] = devSess
		seenOrigin[devSess.OriginURL] = true
	}

	out := make([]SessionSummary, 0, len(byInstance))
	for _, s := range byInstance {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Instance == WarmInstanceName {
			return true
		}
		if out[j].Instance == WarmInstanceName {
			return false
		}
		if out[i].HubManaged != out[j].HubManaged {
			return out[i].HubManaged
		}
		return out[i].Instance < out[j].Instance
	})
	return out
}

// ResolveInstanceURL returns the live loopback origin URL (e.g. "http://127.0.0.1:41234")
// for the named instance, or ok=false if not found/not running.
func (m *Manager) ResolveInstanceURL(instance string) (string, bool) {
	instance = strings.TrimSpace(instance)
	if instance == "" {
		return "", false
	}

	// Fast path: check Hub-managed map first.
	m.mu.Lock()
	if mi, ok := m.hubManaged[instance]; ok && mi.url != "" && isPIDAlive(mi.pid) {
		u := mi.url
		m.mu.Unlock()
		return u, true
	}
	m.mu.Unlock()

	// Fast path: check session record file directly.
	recPath := filepath.Join(m.sessionsDir, sanitizeInstanceName(instance)+".json")
	if raw, err := os.ReadFile(recPath); err == nil {
		var rec StagedSessionRecord
		if json.Unmarshal(raw, &rec) == nil && rec.Port > 0 && isProcessAndPortAlive(rec.Pid, rec.Port) {
			return normalizeOrigin(rec.Url, rec.Port), true
		}
	}

	// Fallback: full session scan (includes rusty dev sessions).
	for _, sess := range m.ListSessions() {
		if sess.Instance == instance {
			return sess.OriginURL, true
		}
	}
	return "", false
}

// Status returns the Hub Playtest status, optionally enriched with project info and
// live state from the warm host (or specified instance).
func (m *Manager) Status(projectInfo *ProjectPlaytestInfo, inspectInstance string) StatusPayload {
	stage := m.ReadStageStatus()
	sessions := m.ListSessions()

	m.mu.Lock()
	refreshing := m.refreshingStage
	lastOut := m.lastStageOutput
	lastErr := m.lastStageError
	lastDur := m.lastStageDuration
	rebuildingWeb := m.rebuildingWeb
	webStartedAt := m.webBuildStartedAt
	lastWebOut := m.lastWebBuildOutput
	lastWebErr := m.lastWebBuildError
	lastWebDur := m.lastWebBuildDuration
	m.mu.Unlock()

	var webStartedStr string
	var webElapsedMs int64
	if !webStartedAt.IsZero() {
		webStartedStr = webStartedAt.UTC().Format(time.RFC3339)
		if rebuildingWeb {
			webElapsedMs = time.Since(webStartedAt).Milliseconds()
		}
	}

	payload := StatusPayload{
		Stage:                stage,
		Web:                  m.ReadWebStatus(stage),
		Sessions:             sessions,
		Project:              projectInfo,
		RefreshingStage:      refreshing,
		LastStageOutput:      lastOut,
		LastStageError:       lastErr,
		LastStageDuration:    lastDur,
		RebuildingWeb:        rebuildingWeb,
		WebBuildStartedAtUtc: webStartedStr,
		WebBuildElapsedMs:    webElapsedMs,
		LastWebBuildOutput:   lastWebOut,
		LastWebBuildError:    lastWebErr,
		LastWebBuildDuration: lastWebDur,
	}

	var target *SessionSummary
	for i := range sessions {
		if sessions[i].Instance == WarmInstanceName {
			s := sessions[i]
			payload.WarmSession = &s
		}
		if inspectInstance != "" && sessions[i].Instance == inspectInstance {
			s := sessions[i]
			target = &s
		}
	}
	if target == nil {
		target = payload.WarmSession
	}

	if target != nil {
		if wsOut, err := m.execRawDebug(target.OriginURL, "tales.workspace status"); err == nil {
			payload.ActiveWorkspace = wsOut
		}
		if campOut, err := m.execRawDebug(target.OriginURL, "tales.campaigns"); err == nil {
			payload.ActiveCampaigns = extractCampaignIDs(campOut)
		}
		if stateOut, err := m.execRawDebug(target.OriginURL, "tales.state"); err == nil {
			payload.ActiveState = stateOut
		}
	}

	return payload
}

// StartOrSwitch ensures a staged host is running, binds it to the requested Tales workspace,
// and optionally starts the requested campaign. By default reuses the single warm `hub-playtest`
// slot and hot-switches workspace + campaign in <1s; set req.Isolated=true for a dedicated host.
func (m *Manager) StartOrSwitch(ctx context.Context, req StartRequest) (*StartResult, error) {
	started := time.Now()

	// Attach-only mode: return an existing live session (e.g. spectating an agent).
	if attach := strings.TrimSpace(req.AttachInstance); attach != "" {
		for _, s := range m.ListSessions() {
			if s.Instance == attach {
				res := &StartResult{
					Session:        s,
					StreamURL:      s.StreamURL,
					ReusedWarmHost: true,
					ElapsedMs:      time.Since(started).Milliseconds(),
				}
				if campOut, err := m.execRawDebug(s.OriginURL, "tales.campaigns"); err == nil {
					res.Campaigns = extractCampaignIDs(campOut)
				}
				if wsOut, err := m.execRawDebug(s.OriginURL, "tales.workspace status"); err == nil {
					res.Workspace = wsOut
				}
				if stateOut, err := m.execRawDebug(s.OriginURL, "tales.state"); err == nil {
					res.State = stateOut
					res.ActiveCampaign = extractActiveCampaign(stateOut)
				}
				return res, nil
			}
		}
		return nil, fmt.Errorf("playtest session %q is not running", attach)
	}

	stage := m.ReadStageStatus()
	if !stage.Ready {
		return nil, errors.New(stage.Error)
	}

	// Determine whether workspaceRoot is the staged host's own built-in repo root;
	// if so, clear extra workspace overlays so built-in modules aren't duplicated.
	workspaces := make([]string, 0, 1)
	if ws := strings.TrimSpace(req.WorkspaceRoot); ws != "" {
		if absWS, err := filepath.Abs(ws); err == nil {
			ws = absWS
		}
		if !isStageBuiltinRepoRoot(stage.Metadata, ws) {
			workspaces = append(workspaces, ws)
		}
	}

	instance := WarmInstanceName
	if req.Isolated {
		base := sanitizeInstanceName(req.ProjectID)
		if base == "" {
			base = "session"
		}
		instance = fmt.Sprintf("hub-%s-%s", base, randomShortHex(3))
	}

	label := strings.TrimSpace(req.ProjectTitle)
	if label == "" {
		label = strings.TrimSpace(req.ProjectID)
	}
	if label == "" {
		label = instance
	}

	reusedWarm := false
	var sess SessionSummary

	// Check if target instance is already live (warm reuse).
	if !req.Isolated {
		for _, existing := range m.ListSessions() {
			if existing.Instance == instance {
				sess = existing
				reusedWarm = true
				break
			}
		}
	}

	if !reusedWarm {
		spawned, err := m.spawnHost(ctx, stage, instance, label, workspaces, req.ProjectID, req.Isolated)
		if err != nil {
			return nil, err
		}
		sess = spawned
	} else {
		// Hot-switch workspace if changed (or reload on request).
		if !sameStringSlices(sess.Workspaces, workspaces) {
			cmd := "tales.workspace clear"
			if len(workspaces) > 0 {
				cmd = "tales.workspace " + formatWorkspaceArg(workspaces)
			}
			if _, err := m.execRawDebug(sess.OriginURL, cmd); err != nil {
				// If live-debug failed on a wedged warm host, recycle and respawn cleanly.
				_ = m.Stop(instance)
				spawned, spawnErr := m.spawnHost(ctx, stage, instance, label, workspaces, req.ProjectID, false)
				if spawnErr != nil {
					return nil, fmt.Errorf("workspace switch failed (%v) and respawn failed: %w", err, spawnErr)
				}
				sess = spawned
				reusedWarm = false
			} else {
				sess.Workspaces = workspaces
				sess.Label = label
				sess.ProjectID = req.ProjectID
				m.updateSessionMetadata(sess)
			}
		} else if req.Reload {
			if _, err := m.execRawDebug(sess.OriginURL, "tales.reload"); err != nil {
				return nil, fmt.Errorf("reload failed: %w", err)
			}
		}
	}

	res := &StartResult{
		Session:        sess,
		StreamURL:      sess.StreamURL,
		ReusedWarmHost: reusedWarm,
	}

	if wsOut, err := m.execRawDebug(sess.OriginURL, "tales.workspace status"); err == nil {
		res.Workspace = wsOut
	}
	if campOut, err := m.execRawDebug(sess.OriginURL, "tales.campaigns"); err == nil {
		res.Campaigns = extractCampaignIDs(campOut)
	}

	campaign := strings.TrimSpace(req.Campaign)
	if !req.SkipAutoStart && campaign != "" {
		seed := req.Seed
		if seed == 0 {
			seed = defaultSeed
		}
		startCmd := fmt.Sprintf("tales.start %s %d", campaign, seed)
		if out, err := m.execRawDebug(sess.OriginURL, startCmd); err != nil {
			res.Warning = fmt.Sprintf("campaign start failed: %v", err)
		} else {
			res.StartOutput = out
			res.ActiveCampaign = campaign
			sess.Campaign = campaign
			m.mu.Lock()
			if mi, ok := m.hubManaged[sess.Instance]; ok {
				mi.campaign = campaign
				mi.projectID = req.ProjectID
				mi.workspaces = workspaces
			}
			m.mu.Unlock()
			res.Session = sess
		}
	}

	if stateOut, err := m.execRawDebug(sess.OriginURL, "tales.state"); err == nil {
		res.State = stateOut
		if res.ActiveCampaign == "" {
			res.ActiveCampaign = extractActiveCampaign(stateOut)
		}
	}

	res.ElapsedMs = time.Since(started).Milliseconds()
	return res, nil
}

// Reload sends `tales.reload` to the target instance (defaulting to the warm hub instance).
func (m *Manager) Reload(instance string) (*CommandResult, error) {
	if strings.TrimSpace(instance) == "" {
		instance = WarmInstanceName
	}
	return m.ExecuteCommand(instance, "tales.reload")
}

// ExecuteCommand runs a single live-debug command against the named instance over HTTP.
func (m *Manager) ExecuteCommand(instance, command string) (*CommandResult, error) {
	if strings.TrimSpace(instance) == "" {
		instance = WarmInstanceName
	}
	command = strings.TrimSpace(command)
	if command == "" {
		return nil, errors.New("command is required")
	}
	origin, ok := m.ResolveInstanceURL(instance)
	if !ok {
		return nil, fmt.Errorf("playtest session %q is not running", instance)
	}
	raw, err := m.execRawDebug(origin, command)
	if err != nil {
		return &CommandResult{
			OK:       false,
			Instance: instance,
			Command:  command,
			Error:    err.Error(),
		}, err
	}
	return &CommandResult{
		OK:       true,
		Instance: instance,
		Command:  command,
		Output:   raw,
		Raw:      string(raw),
	}, nil
}

// Stop terminates a running staged session (Hub-managed or CLI-staged) and removes its record.
func (m *Manager) Stop(instance string) error {
	if strings.TrimSpace(instance) == "" {
		instance = WarmInstanceName
	}
	safe := sanitizeInstanceName(instance)
	recPath := filepath.Join(m.sessionsDir, safe+".json")

	var pid int
	if raw, err := os.ReadFile(recPath); err == nil {
		var rec StagedSessionRecord
		if json.Unmarshal(raw, &rec) == nil {
			pid = rec.Pid
		}
	}
	m.mu.Lock()
	if mi, ok := m.hubManaged[instance]; ok {
		if pid == 0 {
			pid = mi.pid
		}
		delete(m.hubManaged, instance)
	}
	m.mu.Unlock()

	if pid > 0 && isPIDAlive(pid) {
		_ = syscall.Kill(pid, syscall.SIGTERM)
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) && isPIDAlive(pid) {
			time.Sleep(50 * time.Millisecond)
		}
		if isPIDAlive(pid) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	}
	_ = os.Remove(recPath)
	return nil
}

// RefreshStage rebuilds the staged RustyTales.Game host via `tales playtest stage`
// and stops the warm host so the next Start picks up the refreshed binary.
func (m *Manager) RefreshStage(ctx context.Context) (StageStatus, string, error) {
	m.mu.Lock()
	if m.refreshingStage {
		m.mu.Unlock()
		return m.ReadStageStatus(), "", errors.New("staged host refresh already in progress")
	}
	m.refreshingStage = true
	m.mu.Unlock()

	started := time.Now()
	defer func() {
		m.mu.Lock()
		m.refreshingStage = false
		m.lastStageDuration = time.Since(started).Milliseconds()
		m.mu.Unlock()
	}()

	current := m.ReadStageStatus()
	argv := m.resolveRefreshCommand(current.Metadata)
	if len(argv) == 0 {
		err := errors.New("cannot refresh staged host: neither stage-meta.json GameProject nor `tales` CLI on PATH found")
		m.mu.Lock()
		m.lastStageError = err.Error()
		m.mu.Unlock()
		return current, "", err
	}

	cmdCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, argv[0], argv[1:]...)
	configureDotnetCmd(cmd, m.resolveTalesRepoRoot(current.Metadata))
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	err := cmd.Run()
	output := strings.TrimSpace(outBuf.String())

	m.mu.Lock()
	m.lastStageOutput = output
	if err != nil {
		m.lastStageError = err.Error()
	} else {
		m.lastStageError = ""
	}
	m.mu.Unlock()

	if err != nil {
		return m.ReadStageStatus(), output, fmt.Errorf("stage refresh failed: %w", err)
	}

	// Stop the warm host so the next launch boots the refreshed staged binary.
	_ = m.Stop(WarmInstanceName)
	return m.ReadStageStatus(), output, nil
}

// Close cleanly terminates all Hub-spawned playtest hosts when Asset Studio shuts down.
// External CLI/agent sessions are left untouched.
func (m *Manager) Close() {
	m.mu.Lock()
	instances := make([]string, 0, len(m.hubManaged))
	for k := range m.hubManaged {
		instances = append(instances, k)
	}
	m.mu.Unlock()
	for _, inst := range instances {
		_ = m.Stop(inst)
	}
}

var listeningLineRe = regexp.MustCompile(`listening at (https?://[^\s]+)`)

func (m *Manager) spawnHost(
	ctx context.Context,
	stage StageStatus,
	instance, label string,
	workspaces []string,
	projectID string,
	isolated bool,
) (SessionSummary, error) {
	if err := os.MkdirAll(m.sessionsDir, 0o755); err != nil {
		return SessionSummary{}, fmt.Errorf("create sessions dir: %w", err)
	}
	safe := sanitizeInstanceName(instance)
	persistenceRoot := filepath.Join(m.persistenceBase, safe)
	if err := os.MkdirAll(persistenceRoot, 0o755); err != nil {
		return SessionSummary{}, fmt.Errorf("create persistence dir: %w", err)
	}
	logPath := filepath.Join(persistenceRoot, "host.log")
	logFile, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return SessionSummary{}, fmt.Errorf("open host log: %w", err)
	}

	cmd := exec.Command(
		stage.HostBinary,
		"--product", stage.StageDir,
		"--loader", "coreclr",
		"--persistence-root", persistenceRoot,
	)
	cmd.Stdin = nil
	cmd.Stdout = logFile
	cmd.Stderr = logFile
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}

	sessionLogsDir := filepath.Join(persistenceRoot, "logs")
	_ = os.MkdirAll(sessionLogsDir, 0o755)
	env := make([]string, 0, len(os.Environ())+3)
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "TALES_WORKSPACES=") || strings.HasPrefix(kv, "TALES_SESSION_LOG_DIR=") {
			continue
		}
		env = append(env, kv)
	}
	env = append(env, "TALES_SESSION_LOG_DIR="+sessionLogsDir)
	if len(workspaces) > 0 {
		env = append(env, "TALES_WORKSPACES="+strings.Join(workspaces, string(os.PathListSeparator)))
	}
	cmd.Env = env

	if err := cmd.Start(); err != nil {
		_ = logFile.Close()
		return SessionSummary{}, fmt.Errorf("start rusty-product-host: %w", err)
	}
	pid := cmd.Process.Pid
	_ = logFile.Close()

	// Reap child in background so stopped hosts don't linger as zombies.
	exited := make(chan error, 1)
	go func() {
		exited <- cmd.Wait()
	}()

	// Poll host.log for the listening URL.
	deadline := time.Now().Add(15 * time.Second)
	var originURL string
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			_ = syscall.Kill(pid, syscall.SIGTERM)
			return SessionSummary{}, ctx.Err()
		case waitErr := <-exited:
			tail := readTail(logPath, 1500)
			return SessionSummary{}, fmt.Errorf("rusty-product-host exited early (%v): %s", waitErr, tail)
		default:
		}
		if raw, err := os.ReadFile(logPath); err == nil {
			if match := listeningLineRe.FindStringSubmatch(string(raw)); len(match) == 2 {
				originURL = strings.TrimRight(match[1], "/")
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if originURL == "" {
		_ = syscall.Kill(pid, syscall.SIGTERM)
		tail := readTail(logPath, 1500)
		return SessionSummary{}, fmt.Errorf("timed out waiting for rusty-product-host to listen; log: %s", tail)
	}

	parsed, err := url.Parse(originURL)
	if err != nil {
		_ = syscall.Kill(pid, syscall.SIGTERM)
		return SessionSummary{}, fmt.Errorf("parse listening url %q: %w", originURL, err)
	}
	port, _ := strconv.Atoi(parsed.Port())
	if port <= 0 {
		_ = syscall.Kill(pid, syscall.SIGTERM)
		return SessionSummary{}, fmt.Errorf("listening url %q has no valid port", originURL)
	}

	// Wait briefly for the live-debug endpoint to accept commands.
	readyDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(readyDeadline) {
		if _, err := m.execRawDebug(originURL, "tales.workspace status"); err == nil {
			break
		}
		time.Sleep(60 * time.Millisecond)
	}

	startedAt := time.Now().UTC().Format(time.RFC3339Nano)
	rec := StagedSessionRecord{
		Id:              "staged-" + safe,
		Instance:        instance,
		Label:           label,
		Pid:             pid,
		Port:            port,
		Url:             originURL,
		StageDir:        m.stageDir,
		Workspaces:      workspaces,
		PersistenceRoot: persistenceRoot,
		LogPath:         logPath,
		StartedAtUtc:    startedAt,
	}
	if err := writeSessionRecord(filepath.Join(m.sessionsDir, safe+".json"), rec); err != nil {
		return SessionSummary{}, err
	}

	m.mu.Lock()
	m.hubManaged[instance] = &managedInstance{
		pid:        pid,
		port:       port,
		url:        originURL,
		projectID:  projectID,
		workspaces: append([]string(nil), workspaces...),
		isolated:   isolated,
	}
	m.mu.Unlock()

	source := "hub-warm"
	if isolated {
		source = "hub-isolated"
	}
	return SessionSummary{
		ID:              rec.Id,
		Instance:        rec.Instance,
		Label:           rec.Label,
		Source:          source,
		HubManaged:      true,
		PID:             rec.Pid,
		Port:            rec.Port,
		OriginURL:       originURL,
		StreamURL:       "/playtest-stream/" + url.PathEscape(rec.Instance) + "/",
		Workspaces:      rec.Workspaces,
		PersistenceRoot: rec.PersistenceRoot,
		LogPath:         rec.LogPath,
		StartedAtUtc:    rec.StartedAtUtc,
		ProjectID:       projectID,
	}, nil
}

func (m *Manager) updateSessionMetadata(sess SessionSummary) {
	safe := sanitizeInstanceName(sess.Instance)
	recPath := filepath.Join(m.sessionsDir, safe+".json")
	if raw, err := os.ReadFile(recPath); err == nil {
		var rec StagedSessionRecord
		if json.Unmarshal(raw, &rec) == nil {
			rec.Workspaces = sess.Workspaces
			rec.Label = sess.Label
			_ = writeSessionRecord(recPath, rec)
		}
	}
	m.mu.Lock()
	if mi, ok := m.hubManaged[sess.Instance]; ok {
		mi.workspaces = append([]string(nil), sess.Workspaces...)
		mi.projectID = sess.ProjectID
	}
	m.mu.Unlock()
}

func (m *Manager) execRawDebug(originURL, command string) (json.RawMessage, error) {
	endpoint := strings.TrimRight(originURL, "/") + "/__rusty/product/runtime/debug/execute"
	req, err := http.NewRequest(http.MethodPost, endpoint, strings.NewReader(command))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "text/plain; charset=utf-8")
	resp, err := m.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	trimmed := bytes.TrimSpace(body)
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("debug command %q failed (%d): %s", command, resp.StatusCode, string(trimmed))
	}
	if len(trimmed) == 0 {
		return json.RawMessage("null"), nil
	}
	if !json.Valid(trimmed) {
		quoted, _ := json.Marshal(string(trimmed))
		return json.RawMessage(quoted), nil
	}
	return json.RawMessage(trimmed), nil
}

func writeSessionRecord(path string, rec StagedSessionRecord) error {
	if rec.Workspaces == nil {
		rec.Workspaces = []string{}
	}
	raw, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func discoverRustyDevSessions() []SessionSummary {
	rustyBin, err := exec.LookPath("rusty")
	if err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(ctx, rustyBin, "dev", "list", "--json").Output()
	if err != nil {
		return nil
	}
	var parsed struct {
		Sessions []struct {
			ID       string `json:"id"`
			Instance string `json:"instance"`
			Label    string `json:"label"`
			URL      string `json:"url"`
			Origin   string `json:"origin"`
			Port     int    `json:"port"`
			PID      int    `json:"pid"`
		} `json:"sessions"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return nil
	}
	result := make([]SessionSummary, 0, len(parsed.Sessions))
	for _, s := range parsed.Sessions {
		origin := strings.TrimRight(s.URL, "/")
		if origin == "" {
			origin = strings.TrimRight(s.Origin, "/")
		}
		if origin == "" && s.Port > 0 {
			origin = fmt.Sprintf("http://127.0.0.1:%d", s.Port)
		}
		if origin == "" {
			continue
		}
		port := s.Port
		if port <= 0 {
			if u, err := url.Parse(origin); err == nil {
				port, _ = strconv.Atoi(u.Port())
			}
		}
		if port <= 0 || !isPortListening(port) {
			continue
		}
		inst := strings.TrimSpace(s.Instance)
		if inst == "" {
			inst = strings.TrimSpace(s.ID)
		}
		if inst == "" {
			inst = fmt.Sprintf("dev-%d", port)
		}
		inst = sanitizeInstanceName(inst)
		label := strings.TrimSpace(s.Label)
		if label == "" {
			label = inst
		}
		result = append(result, SessionSummary{
			ID:        s.ID,
			Instance:  inst,
			Label:     label,
			Source:    "rusty-dev",
			PID:       s.PID,
			Port:      port,
			OriginURL: origin,
			StreamURL: "/playtest-stream/" + url.PathEscape(inst) + "/",
		})
	}
	return result
}

func extractCampaignIDs(raw json.RawMessage) []string {
	// `tales.campaigns` returns either { "campaigns": [ { "id": "..." } | "..." ] } or { "result": { ... } } or array.
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil
	}
	if inner, ok := obj["result"].(map[string]any); ok {
		obj = inner
	}
	list, ok := obj["campaigns"].([]any)
	if !ok {
		return nil
	}
	ids := make([]string, 0, len(list))
	for _, item := range list {
		switch v := item.(type) {
		case string:
			if v != "" {
				ids = append(ids, v)
			}
		case map[string]any:
			if id, ok := v["id"].(string); ok && id != "" {
				ids = append(ids, id)
			}
		}
	}
	return ids
}

func extractActiveCampaign(raw json.RawMessage) string {
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		return ""
	}
	if inner, ok := obj["result"].(map[string]any); ok {
		obj = inner
	}
	for _, key := range []string{"campaignId", "campaign"} {
		if v, ok := obj[key].(string); ok && v != "" {
			return v
		}
	}
	return ""
}

func isStageBuiltinRepoRoot(meta *StageMetadata, ws string) bool {
	if meta == nil || strings.TrimSpace(meta.GameProject) == "" || ws == "" {
		return false
	}
	// <repo>/src/RustyTales.Game/RustyTales.Game.csproj -> <repo>
	repoRoot := filepath.Dir(filepath.Dir(filepath.Dir(meta.GameProject)))
	absRepo, err1 := filepath.Abs(repoRoot)
	absWS, err2 := filepath.Abs(ws)
	return err1 == nil && err2 == nil && absRepo == absWS
}

func formatWorkspaceArg(workspaces []string) string {
	parts := make([]string, 0, len(workspaces))
	for _, w := range workspaces {
		if strings.ContainsAny(w, " \t") {
			parts = append(parts, strconv.Quote(w))
		} else {
			parts = append(parts, w)
		}
	}
	return strings.Join(parts, ";")
}

func sameStringSlices(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func normalizeOrigin(raw string, port int) string {
	u := strings.TrimRight(strings.TrimSpace(raw), "/")
	if u != "" {
		return u
	}
	return fmt.Sprintf("http://127.0.0.1:%d", port)
}

func sanitizeInstanceName(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" {
		return "session"
	}
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := strings.Trim(b.String(), "-.")
	if out == "" {
		return "session"
	}
	return out
}

func randomShortHex(nBytes int) string {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return strconv.FormatInt(time.Now().UnixNano()%100000, 16)
	}
	return hex.EncodeToString(buf)
}

func isPIDAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

func isPortListening(port int) bool {
	if port <= 0 {
		return false
	}
	conn, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 150*time.Millisecond)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func isProcessAndPortAlive(pid, port int) bool {
	if pid > 0 && !isPIDAlive(pid) {
		return false
	}
	return isPortListening(port)
}

func fileExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && !info.IsDir()
}

func dirExists(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}

func readTail(path string, maxBytes int) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	if len(raw) > maxBytes {
		raw = raw[len(raw)-maxBytes:]
	}
	return strings.TrimSpace(string(raw))
}
