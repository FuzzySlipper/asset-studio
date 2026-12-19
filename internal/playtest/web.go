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
	CanPack        bool   `json:"canPack"`
	PackSource     string `json:"packSource,omitempty"`
	Error          string `json:"error,omitempty"`
}

// WebPackResult is returned by POST /api/v1/playtest/web/pack.
type WebPackResult struct {
	OK               bool     `json:"ok"`
	ProjectID        string   `json:"projectId"`
	WorkspaceRoot    string   `json:"workspaceRoot"`
	OutDir           string   `json:"outDir"`
	WorkspaceBaseURL string   `json:"workspaceBaseUrl"`
	Modules          []string `json:"modules"`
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
	Modules []string `json:"modules"`
	Notes   []string `json:"notes"`
}

// SetWebDir overrides the static web build directory (primarily for tests).
func (m *Manager) SetWebDir(dir string) {
	m.mu.Lock()
	m.webDir = strings.TrimSpace(dir)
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

	if repoRoot != "" {
		st.RebuildCommand = fmt.Sprintf("cd %s && rusty build --web .runtime/web-preview --live-debug", repoRoot)
	} else {
		st.RebuildCommand = "rusty build --web .runtime/web-preview --live-debug"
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
		return nil, errors.New("cannot pack workspace: neither `tales` CLI on PATH nor RustyTales.Cli.csproj found")
	}

	started := time.Now()
	cmdCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(cmdCtx, argv[0], argv[1:]...)
	var outBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf
	runErr := cmd.Run()
	rawOut := strings.TrimSpace(outBuf.String())
	elapsed := time.Since(started).Milliseconds()

	var manifest pageWorkspaceManifest
	if rawManifest, readErr := os.ReadFile(filepath.Join(outDir, "workspace.json")); readErr == nil {
		_ = json.Unmarshal(rawManifest, &manifest)
	}
	if manifest.Modules == nil {
		manifest.Modules = []string{}
	}

	res := &WebPackResult{
		OK:               runErr == nil,
		ProjectID:        safeProj,
		WorkspaceRoot:    absWS,
		OutDir:           outDir,
		WorkspaceBaseURL: "/playtest-web-ws/" + url.PathEscape(safeProj) + "/",
		Modules:          manifest.Modules,
		Notes:            manifest.Notes,
		ElapsedMs:        elapsed,
		Output:           rawOut,
	}
	if runErr != nil {
		// If workspace.json still exists (last good containers kept), return the diagnostic details cleanly.
		if rawOut != "" {
			return res, fmt.Errorf("tales workspace pack failed: %s", rawOut)
		}
		return res, fmt.Errorf("tales workspace pack failed: %w", runErr)
	}
	return res, nil
}

func (m *Manager) resolvePackCommand(meta *StageMetadata, workspaceDir, outDir string) []string {
	// Prefer prebuilt `tales` CLI on PATH (fast ~0.4s) when available, else fall back to RustyTales.Cli.csproj.
	if talesBin, err := exec.LookPath("tales"); err == nil {
		return []string{talesBin, "workspace", "pack", workspaceDir, "--out", outDir}
	}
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
