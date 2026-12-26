package playtest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// RustyWebTarget describes one project plugin's Rusty Engine static browser build
// (`rusty build [--project <csproj>] --web <webDir> [--live-debug]`).
type RustyWebTarget struct {
	Key         string // unique manager key (e.g. "<projectId>/<pluginId>")
	ProjectRoot string // absolute project root
	WorkDir     string // absolute working directory inside ProjectRoot where `rusty build` runs
	ProjectFile string // optional relative .csproj path inside WorkDir
	WebDir      string // absolute static build output directory inside ProjectRoot
	LiveDebug   bool   // pass --live-debug when rebuilding
	PageURL     string // same-origin Studio URL serving WebDir (ends with "/")
}

// RustyWebStatus reports the freshness, readiness, and live rebuild progress of a generic
// Rusty Engine project's static browser build.
type RustyWebStatus struct {
	Ready               bool   `json:"ready"`
	PageURL             string `json:"pageUrl"`
	WebDir              string `json:"webDir,omitempty"`
	WorkDir             string `json:"workDir,omitempty"`
	ProjectFile         string `json:"projectFile,omitempty"`
	ProductID           string `json:"productId,omitempty"`
	ProductTitle        string `json:"productTitle,omitempty"`
	LiveDebug           bool   `json:"liveDebug"`
	WantLiveDebug       bool   `json:"wantLiveDebug"`
	BuiltCommit         string `json:"builtCommit,omitempty"`
	BuiltAtUtc          string `json:"builtAtUtc,omitempty"`
	EnginePair          string `json:"enginePair,omitempty"`
	RepoHeadCommit      string `json:"repoHeadCommit,omitempty"`
	Stale               bool   `json:"stale"`
	StaleReason         string `json:"staleReason,omitempty"`
	RebuildCommand      string `json:"rebuildCommand,omitempty"`
	CanRebuild          bool   `json:"canRebuild"`
	RebuildSource       string `json:"rebuildSource,omitempty"`
	Rebuilding          bool   `json:"rebuilding"`
	BuildStartedAtUtc   string `json:"buildStartedAtUtc,omitempty"`
	BuildElapsedMs      int64  `json:"buildElapsedMs,omitempty"`
	LastBuildOutput     string `json:"lastBuildOutput,omitempty"`
	LastBuildError      string `json:"lastBuildError,omitempty"`
	LastBuildDurationMs int64  `json:"lastBuildDurationMs,omitempty"`
	Error               string `json:"error,omitempty"`
}

type rustyWebBuildState struct {
	rebuilding   bool
	startedAt    time.Time
	lastOutput   string
	lastError    string
	lastDuration int64
}

// RustyWebManager tracks per-project/plugin static Rusty Engine browser builds (`preset: "rusty-web"`).
type RustyWebManager struct {
	mu           sync.Mutex
	builds       map[string]*rustyWebBuildState
	cmdOverrides map[string][]string
}

// NewRustyWebManager creates a manager for generic Rusty Engine browser builds.
func NewRustyWebManager() *RustyWebManager {
	return &RustyWebManager{
		builds:       make(map[string]*rustyWebBuildState),
		cmdOverrides: make(map[string][]string),
	}
}

// SetRebuildCommandOverride overrides the build argv for a target key (for tests).
func (m *RustyWebManager) SetRebuildCommandOverride(key string, argv []string) {
	m.mu.Lock()
	if len(argv) == 0 {
		delete(m.cmdOverrides, key)
	} else {
		m.cmdOverrides[key] = append([]string(nil), argv...)
	}
	m.mu.Unlock()
}

func (m *RustyWebManager) buildStateLocked(key string) *rustyWebBuildState {
	st, ok := m.builds[key]
	if !ok {
		st = &rustyWebBuildState{}
		m.builds[key] = st
	}
	return st
}

func (m *RustyWebManager) resolveCommand(target RustyWebTarget) ([]string, string) {
	m.mu.Lock()
	override := append([]string(nil), m.cmdOverrides[target.Key]...)
	m.mu.Unlock()
	if len(override) > 0 {
		return override, target.WorkDir
	}

	rustyBin := resolveRustyBin()
	if rustyBin == "" || strings.TrimSpace(target.WorkDir) == "" || strings.TrimSpace(target.WebDir) == "" {
		return nil, ""
	}
	webArg := target.WebDir
	if rel, err := filepath.Rel(target.WorkDir, target.WebDir); err == nil && !strings.HasPrefix(rel, "..") && rel != "" {
		webArg = filepath.ToSlash(rel)
	}
	argv := []string{rustyBin, "build"}
	if strings.TrimSpace(target.ProjectFile) != "" {
		argv = append(argv, "--project", target.ProjectFile)
	}
	argv = append(argv, "--web", webArg)
	if target.LiveDebug {
		argv = append(argv, "--live-debug")
	}
	return argv, target.WorkDir
}

func formatRustyWebShellCommand(target RustyWebTarget) string {
	webArg := ".runtime/web-preview"
	if target.WorkDir != "" && target.WebDir != "" {
		if rel, err := filepath.Rel(target.WorkDir, target.WebDir); err == nil && !strings.HasPrefix(rel, "..") && rel != "" {
			webArg = filepath.ToSlash(rel)
		} else {
			webArg = target.WebDir
		}
	}
	parts := []string{"rusty", "build"}
	if strings.TrimSpace(target.ProjectFile) != "" {
		parts = append(parts, "--project", target.ProjectFile)
	}
	parts = append(parts, "--web", webArg)
	if target.LiveDebug {
		parts = append(parts, "--live-debug")
	}
	cmd := strings.Join(parts, " ")
	if target.WorkDir != "" {
		return fmt.Sprintf("cd %s && %s", target.WorkDir, cmd)
	}
	return cmd
}

// Status inspects the target's built browser page, git freshness, rebuild availability, and live build state.
func (m *RustyWebManager) Status(target RustyWebTarget) RustyWebStatus {
	st := RustyWebStatus{
		PageURL:        target.PageURL,
		WebDir:         target.WebDir,
		WorkDir:        target.WorkDir,
		ProjectFile:    target.ProjectFile,
		WantLiveDebug:  target.LiveDebug,
		RebuildCommand: formatRustyWebShellCommand(target),
	}

	if argv, _ := m.resolveCommand(target); len(argv) > 0 {
		st.CanRebuild = true
		st.RebuildSource = strings.Join(argv, " ")
	}

	m.mu.Lock()
	if bs, ok := m.builds[target.Key]; ok {
		st.Rebuilding = bs.rebuilding
		if !bs.startedAt.IsZero() {
			st.BuildStartedAtUtc = bs.startedAt.UTC().Format(time.RFC3339)
			if bs.rebuilding {
				st.BuildElapsedMs = time.Since(bs.startedAt).Milliseconds()
			}
		}
		st.LastBuildOutput = bs.lastOutput
		st.LastBuildError = bs.lastError
		st.LastBuildDurationMs = bs.lastDuration
	}
	m.mu.Unlock()

	indexPath := filepath.Join(target.WebDir, "index.html")
	bootPath := filepath.Join(target.WebDir, "product-bootstrap.json")
	info, err := os.Stat(indexPath)
	if err != nil || info.IsDir() {
		st.Error = fmt.Sprintf("browser build not found at %s (run `%s`)", target.WebDir, st.RebuildCommand)
		return st
	}
	st.BuiltAtUtc = info.ModTime().UTC().Format(time.RFC3339)

	rawBoot, err := os.ReadFile(bootPath)
	if err != nil {
		st.Error = fmt.Sprintf("product-bootstrap.json missing at %s (run `%s`)", target.WebDir, st.RebuildCommand)
		return st
	}
	var boot webProductBootstrap
	if err := json.Unmarshal(rawBoot, &boot); err != nil {
		st.Error = fmt.Sprintf("invalid product-bootstrap.json: %v", err)
		return st
	}
	st.LiveDebug = boot.LiveDebug
	st.ProductID = strings.TrimSpace(boot.Product.ID)
	st.ProductTitle = strings.TrimSpace(boot.Product.Title)
	st.BuiltCommit = strings.TrimSpace(boot.Product.Commit)
	st.EnginePair = strings.TrimSpace(boot.Engine.Pair)
	st.Ready = true

	// Freshness check against the project's git repository HEAD (walking up from WorkDir if needed).
	gitDir := target.WorkDir
	if gitDir == "" {
		gitDir = target.ProjectRoot
	}
	if gitDir != "" && dirExists(gitDir) {
		headSHA := gitOutputShort(gitDir, "rev-parse", "HEAD")
		st.RepoHeadCommit = headSHA
		cleanBuilt := strings.TrimSuffix(st.BuiltCommit, "-dirty")
		if headSHA != "" && cleanBuilt != "" && !strings.HasPrefix(headSHA, cleanBuilt) && !strings.HasPrefix(cleanBuilt, headSHA) {
			st.Stale = true
			shortBuilt := cleanBuilt
			if len(shortBuilt) > 10 {
				shortBuilt = shortBuilt[:10]
			}
			shortHead := headSHA
			if len(shortHead) > 10 {
				shortHead = shortHead[:10]
			}
			st.StaleReason = fmt.Sprintf("built from %s; repo is at %s", shortBuilt, shortHead)
		} else if headTimeStr := gitOutputShort(gitDir, "log", "-1", "--format=%ct"); headTimeStr != "" {
			if sec, convErr := strconv.ParseInt(headTimeStr, 10, 64); convErr == nil {
				headTime := time.Unix(sec, 0)
				if headTime.After(info.ModTime().Add(2 * time.Second)) {
					st.Stale = true
					st.StaleReason = fmt.Sprintf("built %s; newer commit at %s", info.ModTime().UTC().Format("2006-01-02 15:04 UTC"), headTime.UTC().Format("2006-01-02 15:04 UTC"))
				}
			}
		}
	}

	return st
}

// StartRebuild launches `rusty build --web` asynchronously in the background for target.
// Returns started=false, err=nil if a rebuild for this target is already running.
func (m *RustyWebManager) StartRebuild(target RustyWebTarget) (bool, error) {
	argv, workDir := m.resolveCommand(target)
	if len(argv) == 0 {
		return false, errors.New("cannot rebuild browser page: `rusty` CLI not found on PATH or ~/.local/bin/rusty")
	}

	m.mu.Lock()
	bs := m.buildStateLocked(target.Key)
	if bs.rebuilding {
		m.mu.Unlock()
		return false, nil
	}
	bs.rebuilding = true
	bs.startedAt = time.Now()
	bs.lastError = ""
	bs.lastOutput = fmt.Sprintf("$ %s\n", strings.Join(argv, " "))
	m.mu.Unlock()

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Minute)
		defer cancel()
		_, _ = m.execRebuildLocked(ctx, target.Key, argv, workDir)
	}()
	return true, nil
}

// Rebuild runs `rusty build --web` synchronously until completion.
func (m *RustyWebManager) Rebuild(ctx context.Context, target RustyWebTarget) (RustyWebStatus, string, error) {
	argv, workDir := m.resolveCommand(target)
	if len(argv) == 0 {
		err := errors.New("cannot rebuild browser page: `rusty` CLI not found on PATH or ~/.local/bin/rusty")
		return m.Status(target), "", err
	}

	m.mu.Lock()
	bs := m.buildStateLocked(target.Key)
	if bs.rebuilding {
		m.mu.Unlock()
		return m.Status(target), "", errors.New("browser page rebuild already in progress")
	}
	bs.rebuilding = true
	bs.startedAt = time.Now()
	bs.lastError = ""
	bs.lastOutput = fmt.Sprintf("$ %s\n", strings.Join(argv, " "))
	m.mu.Unlock()

	cmdCtx, cancel := context.WithTimeout(ctx, 45*time.Minute)
	defer cancel()
	out, err := m.execRebuildLocked(cmdCtx, target.Key, argv, workDir)
	return m.Status(target), out, err
}

func (m *RustyWebManager) execRebuildLocked(ctx context.Context, key string, argv []string, workDir string) (string, error) {
	started := time.Now()
	defer func() {
		m.mu.Lock()
		bs := m.buildStateLocked(key)
		bs.rebuilding = false
		bs.lastDuration = time.Since(started).Milliseconds()
		m.mu.Unlock()
	}()

	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	configureDotnetCmd(cmd, workDir)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process != nil {
			return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		return nil
	}

	lw := newCappedLogWriter(64*1024, func(snapshot string) {
		m.mu.Lock()
		bs := m.buildStateLocked(key)
		bs.lastOutput = snapshot
		m.mu.Unlock()
	})
	_, _ = lw.Write([]byte(fmt.Sprintf("$ %s\n", strings.Join(argv, " "))))
	cmd.Stdout = lw
	cmd.Stderr = lw

	err := cmd.Run()
	output := strings.TrimSpace(lw.String())

	m.mu.Lock()
	bs := m.buildStateLocked(key)
	bs.lastOutput = output
	if err != nil {
		bs.lastError = err.Error()
	} else {
		bs.lastError = ""
	}
	m.mu.Unlock()

	if err != nil {
		return output, fmt.Errorf("browser page rebuild failed: %w", err)
	}
	return output, nil
}
