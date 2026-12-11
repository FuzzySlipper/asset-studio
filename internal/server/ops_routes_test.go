package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestFreshnessEndpointDetectsCommitsDirtyAndConfigDrift(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	root := t.TempDir()
	run := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", append([]string{"-C", root}, args...)...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, string(out))
		}
		return strings.TrimSpace(string(out))
	}
	run("init", "-b", "main")
	run("config", "user.email", "test@example.com")
	run("config", "user.name", "Test")

	_ = os.MkdirAll(filepath.Join(root, "src/Game"), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "authoring/golden"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "src/Game/gen.cs"), []byte("// v1\n"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "authoring/golden-seed.json"), []byte(`{"seed":42,"size":551}`), 0o644)
	run("add", ".")
	run("commit", "-m", "initial gen")
	baseCommit := run("rev-parse", "HEAD")

	// Export manifest recorded at baseCommit
	manifest := `{"exportedAt":"2026-12-11T00:00:00Z","source":{"commit":"` + baseCommit + `","dirty":false},"world":{"fingerprint":"fp-1"},"config":{"seed":42,"size":551}}`
	_ = os.WriteFile(filepath.Join(root, "authoring/golden/manifest.json"), []byte(manifest), 0o644)

	// Commit a generator change after export, plus leave a dirty file and change config seed
	_ = os.WriteFile(filepath.Join(root, "src/Game/gen.cs"), []byte("// v2\n"), 0o644)
	run("add", "src/Game/gen.cs")
	run("commit", "-m", "bump gen")
	_ = os.WriteFile(filepath.Join(root, "src/Game/dirty.cs"), []byte("// wip\n"), 0o644)
	_ = os.WriteFile(filepath.Join(root, "authoring/golden-seed.json"), []byte(`{"seed":99,"size":551}`), 0o644)

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "fresh-demo",
		RootDir: root,
		Stores:  config.StoresConfig{SQLite: ".asset-studio/studio.sqlite3"},
		Freshness: []config.FreshnessCheckConfig{
			{
				ID:            "golden",
				Label:         "Golden Seed Export",
				ManifestPath:  "authoring/golden/manifest.json",
				WatchPaths:    []string{"src/Game"},
				ExporterPath:  "bin/missing-exporter.dll",
				ConfigPath:    "authoring/golden-seed.json",
				ConfigKeys:    []string{"seed", "size"},
				GeneratorNote: "Run golden-seed export",
			},
		},
	}

	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}, RepoRoot: root})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Close()

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/fresh-demo/freshness", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /freshness: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Checks []freshnessReport `json:"checks"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Checks) != 1 {
		t.Fatalf("expected 1 check, got %d", len(resp.Checks))
	}
	c := resp.Checks[0]
	if !c.ManifestFound || c.WatchedCommitsSince != 1 || !c.DirtyNow || !c.ConfigChanged || !c.Stale {
		t.Fatalf("unexpected freshness report: %+v", c)
	}
	if c.ExporterBuilt == nil || *c.ExporterBuilt {
		t.Fatalf("expected exporterBuilt=false, got %+v", c.ExporterBuilt)
	}
	if len(c.DirtyFiles) != 1 || c.DirtyFiles[0] != "src/Game/dirty.cs" {
		t.Fatalf("expected dirtyFiles=[src/Game/dirty.cs], got %+v", c.DirtyFiles)
	}
}

func TestToolJobsRejectAndQueueLocksAndArgValidation(t *testing.T) {
	root := t.TempDir()
	minSeed := 1.0
	maxSeed := 1000.0

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "tools-demo",
		RootDir: root,
		Stores:  config.StoresConfig{SQLite: ".asset-studio/studio.sqlite3"},
		ToolJobs: []config.ToolJobConfig{
			{
				ID:       "sketch",
				Label:    "WorldSketch",
				Command:  []string{"sh", "-c", "sleep 0.35 && echo sketch-ok \"$@\"", "--"},
				LockKey:  "worldsketch",
				LockMode: "reject",
				Args: []config.ToolJobArgConfig{
					{Key: "seed", Flag: "--seed", Kind: "int", Required: true, Min: &minSeed, Max: &maxSeed},
					{Key: "mode", Flag: "--mode", Kind: "choice", Choices: []string{"fast", "full"}, Default: "fast"},
				},
			},
			{
				ID:       "cave",
				Label:    "Cave View",
				Command:  []string{"sh", "-c", "sleep 0.15 && echo cave-ok \"$@\"", "--"},
				LockKey:  "cave",
				LockMode: "queue",
				Args: []config.ToolJobArgConfig{
					{Key: "poi", Kind: "string", Required: true, Pattern: `^poi:[0-9]+:[0-9]+$`},
				},
			},
		},
	}

	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}, RepoRoot: root})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer srv.Close()

	// 1. Out-of-bounds int arg -> 400
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/tools-demo/tools/sketch/run", bytes.NewBufferString(`{"args":{"seed":99999}}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for out-of-range seed, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Pattern mismatch on cave poi -> 400
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/p/tools-demo/tools/cave/run", bytes.NewBufferString(`{"args":{"poi":"../bad"}}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for bad poi pattern, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Reject lock mode: first run returns 202, immediate second returns 409 Conflict
	rec1 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec1, httptest.NewRequest(http.MethodPost, "/api/v1/p/tools-demo/tools/sketch/run", bytes.NewBufferString(`{"args":{"seed":42}}`)))
	if rec1.Code != http.StatusAccepted {
		t.Fatalf("expected 202 for first sketch run, got %d: %s", rec1.Code, rec1.Body.String())
	}
	rec2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec2, httptest.NewRequest(http.MethodPost, "/api/v1/p/tools-demo/tools/sketch/run", bytes.NewBufferString(`{"args":{"seed":43}}`)))
	if rec2.Code != http.StatusConflict {
		t.Fatalf("expected 409 for concurrent reject-mode sketch run, got %d: %s", rec2.Code, rec2.Body.String())
	}

	// 4. Queue lock mode: two concurrent cave jobs both return 202
	c1 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(c1, httptest.NewRequest(http.MethodPost, "/api/v1/p/tools-demo/tools/cave/run", bytes.NewBufferString(`{"args":{"poi":"poi:1:2"}}`)))
	c2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(c2, httptest.NewRequest(http.MethodPost, "/api/v1/p/tools-demo/tools/cave/run", bytes.NewBufferString(`{"args":{"poi":"poi:3:4"}}`)))
	if c1.Code != http.StatusAccepted || c2.Code != http.StatusAccepted {
		t.Fatalf("expected both queued cave jobs to return 202, got %d and %d", c1.Code, c2.Code)
	}

	// Wait briefly for jobs to finish cleanly before defer srv.Close()
	time.Sleep(500 * time.Millisecond)
}
