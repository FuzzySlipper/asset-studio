package playtest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// WebBuildStatus reports the state and freshness of Rusty Tales' static browser build
// (`rusty build --web .runtime/web-preview --live-debug`).
type WebBuildStatus struct {
	Ready          bool   `json:"ready"`
	WebDir         string `json:"webDir,omitempty"`
	PageURL        string `json:"pageUrl"`
	LiveDebug      bool   `json:"liveDebug"`
	BuiltCommit    string `json:"builtCommit,omitempty"`
	BuiltAtUtc     string `json:"builtAtUtc,omitempty"`
	EnginePair     string `json:"enginePair,omitempty"`
	RepoRoot       string `json:"repoRoot,omitempty"`
	RepoHeadCommit string `json:"repoHeadCommit,omitempty"`
	Stale          bool   `json:"stale"`
	StaleReason    string `json:"staleReason,omitempty"`
	RebuildCommand string `json:"rebuildCommand,omitempty"`
	CanRebuild     bool   `json:"canRebuild"`
	RebuildSource  string `json:"rebuildSource,omitempty"`
	CanPack        bool   `json:"canPack"`
	PackSource     string `json:"packSource,omitempty"`
	Error          string `json:"error,omitempty"`
}

// WebPackResult is returned by POST /api/v1/playtest/web/pack.
type WebPackResult struct {
	OK               bool     `json:"ok"`
	HasWarnings      bool     `json:"hasWarnings,omitempty"`
	ProjectID        string   `json:"projectId"`
	WorkspaceRoot    string   `json:"workspaceRoot"`
	OutDir           string   `json:"outDir"`
	WorkspaceBaseURL string   `json:"workspaceBaseUrl"`
	Modules          []string `json:"modules"`
	Dependencies     []string `json:"dependencies,omitempty"`
	Notes            []string `json:"notes,omitempty"`
	ElapsedMs        int64    `json:"elapsedMs"`
	Output           string   `json:"output,omitempty"`
}

type webProductBootstrap struct {
	LiveDebug bool `json:"liveDebug"`
	Engine    struct {
		Pair string `json:"pair"`
	} `json:"engine"`
	Product struct {
		ID     string `json:"id"`
		Title  string `json:"title"`
		Commit string `json:"commit"`
	} `json:"product"`
}

type pageWorkspaceManifest struct {
	Modules      []string `json:"modules"`
	Dependencies []string `json:"dependencies"`
	Notes        []string `json:"notes"`
}

// SetWebDir overrides the static web build directory (primarily for tests).
func (m *Manager) SetWebDir(dir string) {
	m.mu.Lock()
	m.webDir = strings.TrimSpace(dir)
	m.mu.Unlock()
}

// SetWebRebuildCommand overrides the command executed by RebuildWeb/StartRebuildWeb (for tests).
func (m *Manager) SetWebRebuildCommand(argv []string) {
	m.mu.Lock()
	if len(argv) == 0 {
		m.webRebuildCmdOverride = nil
	} else {
		m.webRebuildCmdOverride = append([]string(nil), argv...)
	}
	m.mu.Unlock()
}

// resolveTalesRepoRoot derives the Rusty Tales repo root from stage-meta.json's GameProject
// (<repo>/src/RustyTales.Game/RustyTales.Game.csproj) without hardcoding any sibling path.
func (m *Manager) resolveTalesRepoRoot(meta *StageMetadata) string {
	if meta == nil || strings.TrimSpace(meta.GameProject) == "" {
		return ""
	}
	// <repo>/src/RustyTales.Game/RustyTales.Game.csproj -> <repo>
	repoRoot := filepath.Dir(filepath.Dir(filepath.Dir(meta.GameProject)))
	if repoRoot != "" && repoRoot != "." && dirExists(repoRoot) {
		return repoRoot
	}
	return ""
}

// ResolveWebDir locates the built Tales browser page directory.
func (m *Manager) ResolveWebDir(stage StageStatus) (string, string) {
	m.mu.Lock()
	override := m.webDir
	m.mu.Unlock()

	repoRoot := m.resolveTalesRepoRoot(stage.Metadata)
	if override != "" {
		return override, repoRoot
	}
	for _, envName := range []string{"TALES_WEB_PAGE", "TALES_WEB_PREVIEW"} {
		if env := strings.TrimSpace(os.Getenv(envName)); env != "" {
			if abs, err := filepath.Abs(env); err == nil {
				return abs, repoRoot
			}
			return env, repoRoot
		}
	}
	if repoRoot != "" {
		cand := filepath.Join(repoRoot, ".runtime", "web-preview")
		if dirExists(cand) {
			return cand, repoRoot
		}
	}
	dataHome := strings.TrimSpace(os.Getenv("XDG_DATA_HOME"))
	if dataHome == "" {
		home, _ := os.UserHomeDir()
		dataHome = filepath.Join(home, ".local", "share")
	}
	xdgCand := filepath.Join(dataHome, "rusty-tales", "web-preview")
	if dirExists(xdgCand) {
		return xdgCand, repoRoot
	}
	if repoRoot != "" {
		return filepath.Join(repoRoot, ".runtime", "web-preview"), repoRoot
	}
	return xdgCand, repoRoot
}

// ReadWebStatus inspects the static Tales browser build, checks `--live-debug`, and detects staleness vs Tales HEAD.
func (m *Manager) ReadWebStatus(stage StageStatus) WebBuildStatus {
	webDir, repoRoot := m.ResolveWebDir(stage)
	st := WebBuildStatus{
		WebDir:   webDir,
		PageURL:  "/playtest-web/",
		RepoRoot: repoRoot,
	}

	targetArg := ".runtime/web-preview"
	if repoRoot != "" {
		if rel, err := filepath.Rel(repoRoot, webDir); err == nil && !strings.HasPrefix(rel, "..") && rel != "" {
			targetArg = rel
		} else if webDir != "" {
			targetArg = webDir
		}
		st.RebuildCommand = fmt.Sprintf("cd %s && rusty build --web %s --live-debug", repoRoot, targetArg)
	} else {
		st.RebuildCommand = "rusty build --web .runtime/web-preview --live-debug"
	}

	if rebuildArgv, _ := m.resolveWebRebuildCommand(stage); len(rebuildArgv) > 0 {
		st.CanRebuild = true
		st.RebuildSource = strings.Join(rebuildArgv, " ")
	}

	if packCmd := m.resolvePackCommand(stage.Metadata, "<workspace>", "<out>"); len(packCmd) > 0 {
		st.CanPack = true
		st.PackSource = strings.Join(packCmd[:minInt(3, len(packCmd))], " ")
	}

	indexPath := filepath.Join(webDir, "index.html")
	bootPath := filepath.Join(webDir, "product-bootstrap.json")
	info, err := os.Stat(indexPath)
	if err != nil || info.IsDir() {
		st.Error = fmt.Sprintf("browser build not found at %s (run `%s`)", webDir, st.RebuildCommand)
		return st
	}
	st.BuiltAtUtc = info.ModTime().UTC().Format(time.RFC3339)

	rawBoot, err := os.ReadFile(bootPath)
	if err != nil {
		st.Error = fmt.Sprintf("product-bootstrap.json missing at %s (run `%s`)", webDir, st.RebuildCommand)
		return st
	}
	var boot webProductBootstrap
	if err := json.Unmarshal(rawBoot, &boot); err != nil {
		st.Error = fmt.Sprintf("invalid product-bootstrap.json: %v", err)
		return st
	}
	st.LiveDebug = boot.LiveDebug
	st.BuiltCommit = strings.TrimSpace(boot.Product.Commit)
	st.EnginePair = strings.TrimSpace(boot.Engine.Pair)

	if !boot.LiveDebug {
		st.Error = fmt.Sprintf("browser build at %s was built without --live-debug (rebuild with `%s`)", webDir, st.RebuildCommand)
		return st
	}

	st.Ready = true

	// Freshness check against Tales git repo HEAD (when available).
	if repoRoot != "" && dirExists(filepath.Join(repoRoot, ".git")) {
		headSHA := gitOutputShort(repoRoot, "rev-parse", "HEAD")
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
			st.StaleReason = fmt.Sprintf("built from %s; Tales repo is at %s", shortBuilt, shortHead)
		} else if headTimeStr := gitOutputShort(repoRoot, "log", "-1", "--format=%ct"); headTimeStr != "" {
			if sec, convErr := strconv.ParseInt(headTimeStr, 10, 64); convErr == nil {
				headTime := time.Unix(sec, 0)
				if headTime.After(info.ModTime().Add(2 * time.Second)) {
					st.Stale = true
					st.StaleReason = fmt.Sprintf("built %s; newer Tales commit at %s", info.ModTime().UTC().Format("2006-01-02 15:04 UTC"), headTime.UTC().Format("2006-01-02 15:04 UTC"))
				}
			}
		}
	}

	return st
}

// StartRebuildWeb launches `rusty build --web <webDir> --live-debug` asynchronously in the background
// so reverse proxies (such as Cloudflare's 100s timeout) never abort long Mono AOT wasm builds.
// Returns started=false, err=nil if a rebuild is already in progress.
func (m *Manager) StartRebuildWeb() (bool, error) {
	stage := m.ReadStageStatus()
	argv, workDir := m.resolveWebRebuildCommand(stage)
	if len(argv) == 0 {
		return false, errors.New("cannot rebuild browser page: `rusty` CLI or Rusty Tales repo root (from stage-meta.json) not found")
	}

	m.mu.Lock()
	if m.rebuildingWeb {
		m.mu.Unlock()
		return false, nil
	}
	m.rebuildingWeb = true
	m.webBuildStartedAt = time.Now()
	m.lastWebBuildError = ""
	m.lastWebBuildOutput = fmt.Sprintf("$ %s\n", strings.Join(argv, " "))
	m.mu.Unlock()

	go func() {
		// Cold Mono AOT wasm builds compile 46+ assemblies through LLVM/Emscripten and can take 15-30 minutes under load.
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Minute)
		defer cancel()
		_, _ = m.execWebRebuildLocked(ctx, argv, workDir)
	}()

	return true, nil
}

// RebuildWeb runs `rusty build --web <webDir> --live-debug` synchronously until completion.
func (m *Manager) RebuildWeb(ctx context.Context) (WebBuildStatus, string, error) {
	stage := m.ReadStageStatus()
	argv, workDir := m.resolveWebRebuildCommand(stage)
	if len(argv) == 0 {
		err := errors.New("cannot rebuild browser page: `rusty` CLI or Rusty Tales repo root (from stage-meta.json) not found")
		return m.ReadWebStatus(stage), "", err
	}

	m.mu.Lock()
	if m.rebuildingWeb {
		m.mu.Unlock()
		return m.ReadWebStatus(stage), "", errors.New("browser page rebuild already in progress")
	}
	m.rebuildingWeb = true
	m.webBuildStartedAt = time.Now()
	m.lastWebBuildError = ""
	m.lastWebBuildOutput = fmt.Sprintf("$ %s\n", strings.Join(argv, " "))
	m.mu.Unlock()

	cmdCtx, cancel := context.WithTimeout(ctx, 45*time.Minute)
	defer cancel()
	out, err := m.execWebRebuildLocked(cmdCtx, argv, workDir)
	return m.ReadWebStatus(m.ReadStageStatus()), out, err
}

func (m *Manager) execWebRebuildLocked(ctx context.Context, argv []string, workDir string) (string, error) {
	started := time.Now()
	defer func() {
		m.mu.Lock()
		m.rebuildingWeb = false
		m.lastWebBuildDuration = time.Since(started).Milliseconds()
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
		m.lastWebBuildOutput = snapshot
		m.mu.Unlock()
	})
	_, _ = lw.Write([]byte(fmt.Sprintf("$ %s\n", strings.Join(argv, " "))))
	cmd.Stdout = lw
	cmd.Stderr = lw

	err := cmd.Run()
	output := strings.TrimSpace(lw.String())

	m.mu.Lock()
	m.lastWebBuildOutput = output
	if err != nil {
		m.lastWebBuildError = err.Error()
	} else {
		m.lastWebBuildError = ""
	}
	m.mu.Unlock()

	if err != nil {
		return output, fmt.Errorf("browser page rebuild failed: %w", err)
	}
	return output, nil
}

func (m *Manager) resolveWebRebuildCommand(stage StageStatus) ([]string, string) {
	m.mu.Lock()
	override := append([]string(nil), m.webRebuildCmdOverride...)
	m.mu.Unlock()
	if len(override) > 0 {
		return override, m.resolveTalesRepoRoot(stage.Metadata)
	}

	webDir, repoRoot := m.ResolveWebDir(stage)
	if repoRoot == "" || webDir == "" {
		return nil, ""
	}
	rustyBin := resolveRustyBin()
	if rustyBin == "" {
		return nil, ""
	}
	target := webDir
	if rel, err := filepath.Rel(repoRoot, webDir); err == nil && !strings.HasPrefix(rel, "..") && rel != "" {
		target = rel
	}
	return []string{rustyBin, "build", "--web", target, "--live-debug"}, repoRoot
}

func resolveRustyBin() string {
	if bin, err := exec.LookPath("rusty"); err == nil {
		return bin
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		cand := filepath.Join(home, ".local", "bin", "rusty")
		if isExecutableFile(cand) {
			return cand
		}
	}
	return ""
}

// WebWorkspaceDir returns the directory where packed browser containers (.rpak + workspace.json) live for a project.
func (m *Manager) WebWorkspaceDir(projectID string) string {
	safe := sanitizeInstanceName(projectID)
	if safe == "" {
		safe = "default"
	}
	return filepath.Join(m.persistenceBase, "web-workspaces", safe)
}

// PackWorkspaceForWeb runs `tales workspace pack <workspaceRoot> --out <outDir>` so the browser page
// can fetch and install updated module containers without rebuilding the page.
func (m *Manager) PackWorkspaceForWeb(ctx context.Context, projectID, workspaceRoot string) (*WebPackResult, error) {
	ws := strings.TrimSpace(workspaceRoot)
	if ws == "" {
		return nil, errors.New("workspaceRoot is required")
	}
	absWS, err := filepath.Abs(ws)
	if err != nil || !dirExists(absWS) {
		return nil, fmt.Errorf("workspace directory not found: %s", ws)
	}
	safeProj := sanitizeInstanceName(projectID)
	if safeProj == "" {
		safeProj = sanitizeInstanceName(filepath.Base(absWS))
	}
	outDir := m.WebWorkspaceDir(safeProj)
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return nil, fmt.Errorf("create web workspace dir: %w", err)
	}

	stage := m.ReadStageStatus()
	argv := m.resolvePackCommand(stage.Metadata, absWS, outDir)
	if len(argv) == 0 {
		return nil, errors.New("cannot pack workspace: neither `tales` CLI on PATH nor RustyTales.Cli found")
	}

	started := time.Now()
	cmdCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, argv[0], argv[1:]...)
	configureDotnetCmd(cmd, m.resolveTalesRepoRoot(stage.Metadata))
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	runErr := cmd.Run()
	rawOut := strings.TrimSpace(outBuf.String())
	elapsed := time.Since(started).Milliseconds()

	manifestPath := filepath.Join(outDir, "workspace.json")
	var manifest pageWorkspaceManifest
	manifestFresh := false
	if info, statErr := os.Stat(manifestPath); statErr == nil && !info.IsDir() {
		if rawManifest, readErr := os.ReadFile(manifestPath); readErr == nil && json.Unmarshal(rawManifest, &manifest) == nil {
			manifestFresh = !info.ModTime().Before(started.Add(-2 * time.Second))
		}
	}
	if manifest.Modules == nil {
		manifest.Modules = []string{}
	}

	// `tales workspace pack` exits with code 1 (`TalesCli.Invalid`) when one or more modules
	// had validation/script errors, while STILL writing workspace.json with all valid and
	// last-good containers plus diagnostic `notes`. Surface that as partial success so the
	// browser keeps last-good containers playing and displays the exact desktop notes.
	partialSuccess := runErr != nil && manifestFresh && len(manifest.Notes) > 0 && (len(manifest.Modules) > 0 || len(manifest.Dependencies) > 0)

	res := &WebPackResult{
		OK:               runErr == nil || partialSuccess,
		HasWarnings:      partialSuccess || len(manifest.Notes) > 0,
		ProjectID:        safeProj,
		WorkspaceRoot:    absWS,
		OutDir:           outDir,
		WorkspaceBaseURL: "/playtest-web-ws/" + url.PathEscape(safeProj) + "/",
		Modules:          manifest.Modules,
		Dependencies:     manifest.Dependencies,
		Notes:            manifest.Notes,
		ElapsedMs:        elapsed,
		Output:           rawOut,
	}
	if runErr != nil && !partialSuccess {
		if rawOut != "" {
			return res, fmt.Errorf("tales workspace pack failed: %s", rawOut)
		}
		return res, fmt.Errorf("tales workspace pack failed: %w", runErr)
	}
	return res, nil
}

func (m *Manager) resolvePackCommand(meta *StageMetadata, workspaceDir, outDir string) []string {
	// 1. Prefer `tales` CLI on PATH (fast ~0.35s).
	if talesBin, err := exec.LookPath("tales"); err == nil {
		return []string{talesBin, "workspace", "pack", workspaceDir, "--out", outDir}
	}
	// 2. Prefer an already-built `tales` binary in RustyTales.Cli/bin/{Release,Debug}/net*/tales
	//    (fast ~0.35s, avoids MSBuild overhead & node-reuse hangs).
	if prebuilt := resolvePrebuiltTalesBin(meta); prebuilt != "" {
		return []string{prebuilt, "workspace", "pack", workspaceDir, "--out", outDir}
	}
	// 3. Fallback: `dotnet run --project RustyTales.Cli.csproj`.
	if meta != nil && strings.TrimSpace(meta.GameProject) != "" {
		srcDir := filepath.Dir(filepath.Dir(meta.GameProject))
		cliProj := filepath.Join(srcDir, "RustyTales.Cli", "RustyTales.Cli.csproj")
		if fileExists(cliProj) {
			if dotnet, err := exec.LookPath("dotnet"); err == nil {
				return []string{dotnet, "run", "--project", cliProj, "--", "workspace", "pack", workspaceDir, "--out", outDir}
			}
		}
	}
	return nil
}

func resolvePrebuiltTalesBin(meta *StageMetadata) string {
	if meta == nil || strings.TrimSpace(meta.GameProject) == "" {
		return ""
	}
	srcDir := filepath.Dir(filepath.Dir(meta.GameProject))
	cliBin := filepath.Join(srcDir, "RustyTales.Cli", "bin")
	if !dirExists(cliBin) {
		return ""
	}
	patterns := []string{
		filepath.Join(cliBin, "Release", "net*", "tales"),
		filepath.Join(cliBin, "Debug", "net*", "tales"),
	}
	var bestPath string
	var bestTime time.Time
	for _, pat := range patterns {
		matches, _ := filepath.Glob(pat)
		for _, cand := range matches {
			info, err := os.Stat(cand)
			if err != nil || info.IsDir() || info.Mode()&0o111 == 0 {
				continue
			}
			if bestPath == "" || info.ModTime().After(bestTime) {
				bestPath = cand
				bestTime = info.ModTime()
			}
		}
	}
	return bestPath
}

// configureDotnetCmd prevents MSBuild background worker nodes from inheriting Go's stdout/stderr
// pipes and hanging exec.Cmd.Run() until timeout.
func configureDotnetCmd(cmd *exec.Cmd, dir string) {
	if strings.TrimSpace(dir) != "" && dirExists(dir) {
		cmd.Dir = dir
	}
	cmd.WaitDelay = 5 * time.Second
	baseEnv := os.Environ()
	env := make([]string, 0, len(baseEnv)+2)
	for _, kv := range baseEnv {
		if strings.HasPrefix(kv, "MSBUILDDISABLENODEREUSE=") || strings.HasPrefix(kv, "DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER=") {
			continue
		}
		env = append(env, kv)
	}
	env = append(env,
		"MSBUILDDISABLENODEREUSE=1",
		"DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER=1",
	)
	cmd.Env = env
}

func isExecutableFile(p string) bool {
	info, err := os.Stat(p)
	return err == nil && !info.IsDir() && info.Mode()&0o111 != 0
}

type cappedLogWriter struct {
	mu       sync.Mutex
	maxBytes int
	buf      []byte
	onUpdate func(string)
}

func newCappedLogWriter(maxBytes int, onUpdate func(string)) *cappedLogWriter {
	return &cappedLogWriter{maxBytes: maxBytes, onUpdate: onUpdate}
}

func (w *cappedLogWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	w.buf = append(w.buf, p...)
	if w.maxBytes > 0 && len(w.buf) > w.maxBytes {
		w.buf = append([]byte(nil), w.buf[len(w.buf)-w.maxBytes:]...)
	}
	snap := string(w.buf)
	w.mu.Unlock()
	if w.onUpdate != nil {
		w.onUpdate(snap)
	}
	return len(p), nil
}

func (w *cappedLogWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return string(w.buf)
}

func gitOutputShort(repoRoot string, args ...string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	fullArgs := append([]string{"-C", repoRoot}, args...)
	out, err := exec.CommandContext(ctx, "git", fullArgs...).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
