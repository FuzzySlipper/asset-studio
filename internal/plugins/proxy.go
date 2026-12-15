package plugins

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

// PluginStatus reports the live supervision state of one configured project plugin or shared service.
type PluginStatus struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Service     string `json:"service,omitempty"`
	RestartNote string `json:"restartNote,omitempty"`
	State       string `json:"state"` // idle | starting | running | crashed | external | ui-only
	PID         int    `json:"pid,omitempty"`
	Port        int    `json:"port,omitempty"`
	TargetURL   string `json:"targetUrl,omitempty"`
	Restarts    int    `json:"restarts"`
	StartedAt   string `json:"startedAt,omitempty"`
	LastExitAt  string `json:"lastExitAt,omitempty"`
	LastError   string `json:"lastError,omitempty"`
	LogPath     string `json:"logPath,omitempty"`
	LogTail     string `json:"logTail,omitempty"`
}

type sidecar struct {
	cfg           config.PluginConfig
	serviceID     string // non-empty when backed by ProjectConfig.Services[serviceID]
	logBaseName   string // e.g. "service-wandering-api.log" or "plugin-dagger.log"
	projectID     string
	rootDir       string
	logPath       string
	studioAPIBase string
	studioHubURL  string
	extraArgs     []string

	inFlight     atomic.Int64
	lastActiveNS atomic.Int64

	mu               sync.Mutex
	cmd              *exec.Cmd
	logFile          *os.File
	target           *url.URL
	proxy            *httputil.ReverseProxy
	port             int
	state            string
	restarts         int
	consecutiveFails int
	startedAt        time.Time
	lastExitAt       time.Time
	lastError        string
	nextRetryAt      time.Time
	closing          bool
}

// Manager lazily starts, supervises, and same-origin reverse-proxies project plugin sidecars
// (e.g. rusty-tales playtest stream, rusty-dagger CMS sidecar, GoldenSeed.dll).
type Manager struct {
	projectID      string
	rootDir        string
	logDir         string
	plugins        []config.PluginConfig
	services       map[string]*sidecar
	sidecars       map[string]*sidecar
	aliasMu        sync.Mutex
	aliasCache     map[string]string
	aliasFetchedAt time.Time
}

// DefaultLogDir returns `${XDG_STATE_HOME:-$HOME/.local/state}/asset-studio/logs/<projectID>`,
// keeping all runtime plugin logs strictly outside the project's working tree.
func DefaultLogDir(projectID string) string {
	stateBase := strings.TrimSpace(os.Getenv("XDG_STATE_HOME"))
	if stateBase == "" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			stateBase = filepath.Join(home, ".local", "state")
		} else {
			stateBase = os.TempDir()
		}
	}
	safeProj := sanitizePathToken(projectID)
	return filepath.Join(stateBase, "asset-studio", "logs", safeProj)
}

func sanitizePathToken(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return "default"
	}
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	return b.String()
}

func NewManager(projectID, rootDir string, pluginCfgs []config.PluginConfig) *Manager {
	return NewManagerWithServices(projectID, rootDir, nil, pluginCfgs)
}

// NewManagerWithServices creates a plugin Manager where multiple plugins can share
// a single supervised sidecar process declared in `services` via `apiProxy.service`.
func NewManagerWithServices(
	projectID, rootDir string,
	serviceCfgs map[string]config.ServiceConfig,
	pluginCfgs []config.PluginConfig,
) *Manager {
	logDir := DefaultLogDir(projectID)
	m := &Manager{
		projectID: projectID,
		rootDir:   rootDir,
		logDir:    logDir,
		plugins:   append([]config.PluginConfig(nil), pluginCfgs...),
		services:  make(map[string]*sidecar),
		sidecars:  make(map[string]*sidecar),
	}

	// 1. Initialize shared supervised services (one *sidecar per named service).
	for svcID, svc := range serviceCfgs {
		initState := "idle"
		if svc.TargetURL != "" {
			initState = "external"
		}
		label := svc.Label
		if label == "" {
			label = svcID
		}
		logBase := "service-" + sanitizePathToken(svcID) + ".log"
		m.services[svcID] = &sidecar{
			cfg: config.PluginConfig{
				ID:    svcID,
				Label: label,
				APIProxy: &config.PluginProxyConfig{
					Command:     svc.Command,
					TargetURL:   svc.TargetURL,
					HealthPath:  svc.HealthPath,
					RestartNote: svc.RestartNote,
				},
			},
			serviceID:   svcID,
			logBaseName: logBase,
			projectID:   projectID,
			rootDir:     rootDir,
			logPath:     filepath.Join(logDir, logBase),
			state:       initState,
		}
	}

	// 2. Wire each plugin to either a shared service or its own dedicated sidecar.
	for _, p := range pluginCfgs {
		if p.APIProxy == nil {
			continue
		}
		if svcID := strings.TrimSpace(p.APIProxy.Service); svcID != "" {
			if sc, ok := m.services[svcID]; ok {
				m.sidecars[p.ID] = sc
				continue
			}
		}
		initState := "idle"
		if p.APIProxy.TargetURL != "" {
			initState = "external"
		}
		logBase := "plugin-" + sanitizePathToken(p.ID) + ".log"
		m.sidecars[p.ID] = &sidecar{
			cfg:         p,
			logBaseName: logBase,
			projectID:   projectID,
			rootDir:     rootDir,
			logPath:     filepath.Join(logDir, logBase),
			state:       initState,
		}
	}
	return m
}

func (m *Manager) uniqueSidecars() []*sidecar {
	seen := make(map[*sidecar]bool, len(m.sidecars)+len(m.services))
	out := make([]*sidecar, 0, len(m.sidecars)+len(m.services))
	for _, sc := range m.services {
		if !seen[sc] {
			seen[sc] = true
			out = append(out, sc)
		}
	}
	for _, sc := range m.sidecars {
		if !seen[sc] {
			seen[sc] = true
			out = append(out, sc)
		}
	}
	return out
}

// SetStudioURLs configures ASSET_STUDIO_API (project API base) and ASSET_STUDIO_HUB_URL
// injected into spawned plugin sidecar processes.
func (m *Manager) SetStudioURLs(localOrigin, hubOrigin string) {
	localOrigin = strings.TrimRight(strings.TrimSpace(localOrigin), "/")
	hubOrigin = strings.TrimRight(strings.TrimSpace(hubOrigin), "/")
	projAPI := ""
	if localOrigin != "" {
		projAPI = localOrigin + "/api/v1/p/" + url.PathEscape(m.projectID)
	}
	for _, sc := range m.uniqueSidecars() {
		sc.mu.Lock()
		sc.studioAPIBase = projAPI
		sc.studioHubURL = hubOrigin
		sc.mu.Unlock()
	}
}

// SetLogDir overrides where sidecar log files are written (primarily for tests).
func (m *Manager) SetLogDir(dir string) {
	m.logDir = dir
	for _, sc := range m.uniqueSidecars() {
		sc.mu.Lock()
		base := sc.logBaseName
		if base == "" {
			base = "plugin-" + sanitizePathToken(sc.cfg.ID) + ".log"
		}
		sc.logPath = filepath.Join(dir, base)
		sc.mu.Unlock()
	}
}

// PluginByID looks up a configured plugin definition by ID.
func (m *Manager) PluginByID(pluginID string) (config.PluginConfig, bool) {
	for _, p := range m.plugins {
		if p.ID == pluginID {
			return p, true
		}
	}
	return config.PluginConfig{}, false
}

// FetchAliases queries the first plugin declaring `aliasEndpoint` for `{aliases: {alias: canonical}}`
// (cached in memory for 30s). Returns nil gracefully if no alias plugin is configured or reachable.
func (m *Manager) FetchAliases() map[string]string {
	var targetPlugin *config.PluginConfig
	for i := range m.plugins {
		if strings.TrimSpace(m.plugins[i].AliasEndpoint) != "" && m.plugins[i].APIProxy != nil {
			targetPlugin = &m.plugins[i]
			break
		}
	}
	if targetPlugin == nil {
		return nil
	}

	m.aliasMu.Lock()
	if m.aliasCache != nil && time.Since(m.aliasFetchedAt) < 30*time.Second {
		cp := m.aliasCache
		m.aliasMu.Unlock()
		return cp
	}
	m.aliasMu.Unlock()

	sc, ok := m.sidecars[targetPlugin.ID]
	if !ok {
		return nil
	}
	if _, err := sc.ensureProxy(); err != nil {
		return nil
	}
	sc.mu.Lock()
	target := sc.target
	sc.mu.Unlock()
	if target == nil {
		return nil
	}
	ep := strings.TrimSpace(targetPlugin.AliasEndpoint)
	if !strings.HasPrefix(ep, "/") {
		ep = "/" + ep
	}
	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(strings.TrimRight(target.String(), "/") + ep)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var payload struct {
		Aliases map[string]string `json:"aliases"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&payload); err != nil {
		return nil
	}
	if payload.Aliases == nil {
		payload.Aliases = map[string]string{}
	}
	m.aliasMu.Lock()
	m.aliasCache = payload.Aliases
	m.aliasFetchedAt = time.Now()
	m.aliasMu.Unlock()
	return payload.Aliases
}

// ResolveAlias maps an asset ID or concept subject ID through the project's alias plugin, if any.
// Supports both exact key matches and `<category>/<stem>` matches where the alias map keys on `<stem>`.
func (m *Manager) ResolveAlias(id string) string {
	if id == "" || m == nil {
		return id
	}
	aliases := m.FetchAliases()
	if len(aliases) == 0 {
		return id
	}
	if canon, ok := aliases[id]; ok && canon != "" {
		return canon
	}
	if idx := strings.LastIndex(id, "/"); idx > 0 {
		prefix := id[:idx+1]
		stem := id[idx+1:]
		if canon, ok := aliases[stem]; ok && canon != "" {
			if strings.Contains(canon, "/") {
				return canon
			}
			return prefix + canon
		}
	}
	return id
}

// SetServiceExtraArgs configures additional CLI arguments appended to a service or plugin command
// (used by worktree instances for constrained per-instance overrides like --golden / --exporter).
// If targetID is empty, args apply to every unique sidecar managed by this Manager.
func (m *Manager) SetServiceExtraArgs(targetID string, args []string) {
	cp := append([]string(nil), args...)
	for _, sc := range m.uniqueSidecars() {
		if targetID != "" && sc.serviceID != targetID && sc.cfg.ID != targetID {
			continue
		}
		sc.mu.Lock()
		changed := len(sc.extraArgs) != len(cp)
		if !changed {
			for i := range cp {
				if sc.extraArgs[i] != cp[i] {
					changed = true
					break
				}
			}
		}
		sc.extraArgs = append([]string(nil), cp...)
		sc.mu.Unlock()
		if changed {
			sc.stop(false)
		}
	}
}

// InFlight returns the total number of proxied HTTP requests currently active across all sidecars.
func (m *Manager) InFlight() int64 {
	var total int64
	for _, sc := range m.uniqueSidecars() {
		total += sc.inFlight.Load()
	}
	return total
}

// LastActive returns the most recent proxied request timestamp across all sidecars.
func (m *Manager) LastActive() time.Time {
	var latest int64
	for _, sc := range m.uniqueSidecars() {
		if v := sc.lastActiveNS.Load(); v > latest {
			latest = v
		}
	}
	if latest == 0 {
		return time.Time{}
	}
	return time.Unix(0, latest)
}

// HasTarget reports whether a plugin or shared service with this ID has an API proxy / sidecar configured.
func (m *Manager) HasTarget(targetID string) bool {
	if m == nil {
		return false
	}
	if _, ok := m.sidecars[targetID]; ok {
		return true
	}
	_, ok := m.services[targetID]
	return ok
}

// ServePlugin proxies `/api/v1/p/<project>/ext/<pluginOrServiceId>/<rest>` to the TargetURL or supervised sidecar.
func (m *Manager) ServePlugin(pluginID, subPath string, w http.ResponseWriter, r *http.Request) {
	sc, ok := m.sidecars[pluginID]
	if !ok {
		sc, ok = m.services[pluginID]
	}
	if !ok {
		http.Error(w, fmt.Sprintf("unknown plugin %q", pluginID), http.StatusNotFound)
		return
	}
	sc.inFlight.Add(1)
	sc.lastActiveNS.Store(time.Now().UnixNano())
	defer func() {
		sc.inFlight.Add(-1)
		sc.lastActiveNS.Store(time.Now().UnixNano())
	}()
	proxy, err := sc.ensureProxy()
	if err != nil {
		http.Error(w, fmt.Sprintf("plugin %q unavailable: %v", pluginID, err), http.StatusBadGateway)
		return
	}
	r2 := r.Clone(r.Context())
	if !strings.HasPrefix(subPath, "/") {
		subPath = "/" + subPath
	}
	if r2.Header.Get("X-Forwarded-Prefix") == "" {
		origPath := r.URL.Path
		var prefix string
		if subPath == "/" {
			prefix = strings.TrimRight(origPath, "/")
		} else if strings.HasSuffix(origPath, subPath) {
			prefix = strings.TrimRight(strings.TrimSuffix(origPath, subPath), "/")
		}
		if prefix != "" {
			r2.Header.Set("X-Forwarded-Prefix", prefix)
		}
	}
	r2.URL.Path = subPath
	proxy.ServeHTTP(w, r2)
}

// CallJSON sends an HTTP request with an optional JSON body to a plugin or shared service sidecar,
// starting it on demand if needed and tracking in-flight activity.
func (m *Manager) CallJSON(ctx context.Context, targetID, method, subPath string, body []byte) (int, []byte, error) {
	sc, ok := m.sidecars[targetID]
	if !ok {
		sc, ok = m.services[targetID]
	}
	if !ok {
		return 0, nil, fmt.Errorf("unknown plugin or service %q", targetID)
	}
	sc.inFlight.Add(1)
	sc.lastActiveNS.Store(time.Now().UnixNano())
	defer func() {
		sc.inFlight.Add(-1)
		sc.lastActiveNS.Store(time.Now().UnixNano())
	}()
	if _, err := sc.ensureProxy(); err != nil {
		return 0, nil, fmt.Errorf("plugin/service %q unavailable: %w", targetID, err)
	}
	sc.mu.Lock()
	target := sc.target
	sc.mu.Unlock()
	if target == nil {
		return 0, nil, fmt.Errorf("plugin/service %q has no target URL", targetID)
	}
	if !strings.HasPrefix(subPath, "/") {
		subPath = "/" + subPath
	}
	u := strings.TrimRight(target.String(), "/") + subPath
	var rdr io.Reader
	if len(body) > 0 {
		rdr = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, rdr)
	if err != nil {
		return 0, nil, err
	}
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Timeout: 60 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	out, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	return resp.StatusCode, out, err
}

// Statuses returns live supervision status for every plugin registered on this project.
func (m *Manager) Statuses() []PluginStatus {
	out := make([]PluginStatus, 0, len(m.plugins))
	for _, p := range m.plugins {
		sc, ok := m.sidecars[p.ID]
		if !ok {
			out = append(out, PluginStatus{
				ID:    p.ID,
				Label: p.Label,
				State: "ui-only",
			})
			continue
		}
		st := sc.status()
		st.ID = p.ID
		st.Label = p.Label
		if p.APIProxy != nil && p.APIProxy.RestartNote != "" {
			st.RestartNote = p.APIProxy.RestartNote
		}
		out = append(out, st)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// Restart stops a running sidecar (if any), clears backoff, and starts it fresh immediately.
// Accepts either a plugin ID or a shared service ID.
func (m *Manager) Restart(pluginID string) (PluginStatus, error) {
	sc, ok := m.sidecars[pluginID]
	if !ok {
		sc, ok = m.services[pluginID]
	}
	if !ok {
		return PluginStatus{}, fmt.Errorf("plugin %q has no apiProxy sidecar", pluginID)
	}
	sc.stop(false)
	sc.mu.Lock()
	sc.consecutiveFails = 0
	sc.nextRetryAt = time.Time{}
	sc.lastError = ""
	sc.mu.Unlock()
	if _, err := sc.ensureProxy(); err != nil {
		st := sc.status()
		st.ID = pluginID
		return st, err
	}
	st := sc.status()
	st.ID = pluginID
	return st, nil
}

func (s *sidecar) status() PluginStatus {
	s.mu.Lock()
	restartNote := ""
	if s.cfg.APIProxy != nil {
		restartNote = s.cfg.APIProxy.RestartNote
	}
	st := PluginStatus{
		ID:          s.cfg.ID,
		Label:       s.cfg.Label,
		Service:     s.serviceID,
		RestartNote: restartNote,
		State:       s.state,
		Port:        s.port,
		Restarts:    s.restarts,
		LastError:   s.lastError,
		LogPath:     s.logPath,
	}
	if s.cmd != nil && s.cmd.Process != nil {
		st.PID = s.cmd.Process.Pid
	}
	if s.target != nil {
		st.TargetURL = s.target.String()
	}
	if !s.startedAt.IsZero() {
		st.StartedAt = s.startedAt.UTC().Format(time.RFC3339)
	}
	if !s.lastExitAt.IsZero() {
		st.LastExitAt = s.lastExitAt.UTC().Format(time.RFC3339)
	}
	logPath := s.logPath
	s.mu.Unlock()

	if logPath != "" {
		st.LogTail = readTail(logPath, 2048)
	}
	return st
}

func (s *sidecar) ensureProxy() (*httputil.ReverseProxy, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.closing {
		return nil, fmt.Errorf("plugin %q is shutting down", s.cfg.ID)
	}
	if s.proxy != nil && (s.cmd == nil || s.state == "running") {
		return s.proxy, nil
	}

	pCfg := s.cfg.APIProxy
	if pCfg.TargetURL != "" {
		u, err := url.Parse(pCfg.TargetURL)
		if err != nil {
			return nil, err
		}
		s.target = u
		s.proxy = httputil.NewSingleHostReverseProxy(u)
		s.state = "external"
		return s.proxy, nil
	}
	if len(pCfg.Command) == 0 {
		return nil, fmt.Errorf("plugin %q has neither targetUrl nor command", s.cfg.ID)
	}

	if !s.nextRetryAt.IsZero() && time.Now().Before(s.nextRetryAt) {
		wait := time.Until(s.nextRetryAt).Round(100 * time.Millisecond)
		return nil, fmt.Errorf("sidecar exited (%s); backoff retry in %s (see %s)", s.lastError, wait, s.logPath)
	}

	s.state = "starting"
	port, err := pickFreePort()
	if err != nil {
		s.state = "crashed"
		s.lastError = err.Error()
		return nil, err
	}
	args := make([]string, 0, len(pCfg.Command)+len(s.extraArgs))
	for _, a := range pCfg.Command {
		args = append(args, strings.ReplaceAll(a, "{port}", strconv.Itoa(port)))
	}
	for _, a := range s.extraArgs {
		args = append(args, strings.ReplaceAll(a, "{port}", strconv.Itoa(port)))
	}

	if err := os.MkdirAll(filepath.Dir(s.logPath), 0o755); err != nil {
		s.state = "crashed"
		s.lastError = err.Error()
		return nil, fmt.Errorf("create plugin log dir: %w", err)
	}
	lf, err := os.OpenFile(s.logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		s.state = "crashed"
		s.lastError = err.Error()
		return nil, fmt.Errorf("open plugin log %s: %w", s.logPath, err)
	}
	_, _ = fmt.Fprintf(lf, "\n=== [%s] starting plugin %s (port %d): %s ===\n",
		time.Now().UTC().Format(time.RFC3339), s.cfg.ID, port, strings.Join(args, " "))

	cmd := exec.Command(args[0], args[1:]...)
	cmd.Dir = s.rootDir
	cmd.Env = append([]string(nil), os.Environ()...)
	if s.projectID != "" {
		cmd.Env = append(cmd.Env, "ASSET_STUDIO_PROJECT="+s.projectID)
	}
	if s.studioAPIBase != "" {
		cmd.Env = append(cmd.Env, "ASSET_STUDIO_API="+s.studioAPIBase)
	}
	if s.studioHubURL != "" {
		cmd.Env = append(cmd.Env, "ASSET_STUDIO_HUB_URL="+s.studioHubURL)
	}
	cmd.Stdout = lf
	cmd.Stderr = lf
	if err := cmd.Start(); err != nil {
		_ = lf.Close()
		s.recordFailure(fmt.Errorf("start plugin sidecar: %w", err))
		return nil, fmt.Errorf("start plugin sidecar: %w", err)
	}

	// Supervise process exit immediately so we never proxy to a dead port.
	exitedCh := make(chan error, 1)
	go func(c *exec.Cmd, f *os.File) {
		waitErr := c.Wait()
		exitedCh <- waitErr
		s.onProcessExit(c, f, waitErr)
	}(cmd, lf)

	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	healthPath := pCfg.HealthPath
	if healthPath == "" {
		healthPath = "/health"
	}
	if err := waitReadyOrExit(baseURL+healthPath, 15*time.Second, exitedCh); err != nil {
		_ = cmd.Process.Kill()
		s.recordFailure(err)
		return nil, fmt.Errorf("%w (log: %s)", err, s.logPath)
	}

	u, _ := url.Parse(baseURL)
	proxy := httputil.NewSingleHostReverseProxy(u)
	proxy.ErrorHandler = func(rw http.ResponseWriter, _ *http.Request, proxyErr error) {
		http.Error(rw, fmt.Sprintf("plugin %q proxy error: %v", s.cfg.ID, proxyErr), http.StatusBadGateway)
	}

	s.cmd = cmd
	s.logFile = lf
	s.target = u
	s.proxy = proxy
	s.port = port
	s.state = "running"
	s.startedAt = time.Now().UTC()
	s.restarts++
	s.consecutiveFails = 0
	s.lastError = ""
	s.nextRetryAt = time.Time{}
	return s.proxy, nil
}

func (s *sidecar) onProcessExit(c *exec.Cmd, f *os.File, waitErr error) {
	exitMsg := "exited cleanly (status 0)"
	if waitErr != nil {
		exitMsg = waitErr.Error()
	}
	_, _ = fmt.Fprintf(f, "=== [%s] plugin %s exited: %s ===\n",
		time.Now().UTC().Format(time.RFC3339), s.cfg.ID, exitMsg)
	_ = f.Close()

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cmd != c {
		return // already replaced or stopped cleanly
	}
	s.cmd = nil
	s.logFile = nil
	s.proxy = nil
	s.target = nil
	s.port = 0
	s.lastExitAt = time.Now().UTC()
	if s.closing {
		s.state = "idle"
		return
	}
	s.recordFailure(fmt.Errorf("process exited: %s", exitMsg))
}

// recordFailure updates failure state and exponential backoff (caller holds s.mu).
func (s *sidecar) recordFailure(err error) {
	s.state = "crashed"
	s.lastError = err.Error()
	s.lastExitAt = time.Now().UTC()
	s.consecutiveFails++
	backoff := 500 * time.Millisecond
	for i := 1; i < s.consecutiveFails && backoff < 10*time.Second; i++ {
		backoff *= 2
	}
	if backoff > 10*time.Second {
		backoff = 10 * time.Second
	}
	s.nextRetryAt = time.Now().Add(backoff)
}

func (s *sidecar) stop(closing bool) {
	s.mu.Lock()
	if closing {
		s.closing = true
	}
	cmd := s.cmd
	lf := s.logFile
	s.cmd = nil
	s.logFile = nil
	s.proxy = nil
	s.target = nil
	s.port = 0
	if s.cfg.APIProxy != nil && s.cfg.APIProxy.TargetURL != "" {
		s.state = "external"
	} else {
		s.state = "idle"
	}
	s.mu.Unlock()

	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	if lf != nil {
		_ = lf.Close()
	}
}

// Close terminates all spawned plugin sidecar child processes cleanly.
func (m *Manager) Close() {
	for _, sc := range m.uniqueSidecars() {
		sc.stop(true)
	}
}

func pickFreePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func waitReadyOrExit(healthURL string, timeout time.Duration, exitedCh <-chan error) error {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 500 * time.Millisecond}
	for time.Now().Before(deadline) {
		select {
		case exitErr := <-exitedCh:
			if exitErr != nil {
				return fmt.Errorf("sidecar exited before ready: %w", exitErr)
			}
			return fmt.Errorf("sidecar exited before ready (status 0)")
		default:
		}
		resp, err := client.Get(healthURL)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode < 500 {
				return nil
			}
		}
		time.Sleep(150 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for plugin sidecar %s", healthURL)
}

func readTail(path string, maxBytes int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() == 0 {
		return ""
	}
	start := info.Size() - maxBytes
	if start < 0 {
		start = 0
	}
	if _, err := f.Seek(start, io.SeekStart); err != nil {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes))
	if err != nil {
		return ""
	}
	return string(raw)
}
