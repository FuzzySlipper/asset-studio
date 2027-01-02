package server

import (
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

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Test",
		"GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test",
		"GIT_COMMITTER_EMAIL=test@example.com",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}

func setupGitWorktreeFixture(t *testing.T, maxActive int) (mainDir, wt1Dir, wt2Dir string, srv *Server, ts *httptest.Server) {
	t.Helper()
	base := t.TempDir()
	mainDir = filepath.Join(base, "main-repo")
	wt1Dir = filepath.Join(base, "wt-one")
	wt2Dir = filepath.Join(base, "wt-two")
	hubDir := filepath.Join(base, "hub-store")

	if err := os.MkdirAll(filepath.Join(mainDir, "authoring/assets/golden-seed"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(mainDir, "authoring/tools/golden-seed/bin/Release/net10.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(mainDir, "authoring/assets/golden-seed/manifest.json"), []byte(`{"v":1}`), 0o644)
	_ = os.WriteFile(filepath.Join(mainDir, "authoring/tools/golden-seed/bin/Release/net10.0/GoldenSeed.dll"), []byte("main-dll"), 0o644)

	// Tiny sidecar that reports its argv and supports /slow?ms=... to test in-flight protection.
	sidecarScript := `import http.server, json, os, sys, time, urllib.parse
args = sys.argv[1:]
port = int(args[args.index('--port') + 1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == '/health':
            self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
        elif u.path == '/args':
            body = json.dumps({'pid': os.getpid(), 'cwd': os.getcwd(), 'args': args}).encode()
            self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers(); self.wfile.write(body)
        elif u.path == '/slow':
            qs = urllib.parse.parse_qs(u.query)
            ms = int((qs.get('ms') or ['400'])[0])
            time.sleep(ms / 1000.0)
            self.send_response(200); self.end_headers(); self.wfile.write(b'done')
        else:
            self.send_response(404); self.end_headers()
    def log_message(self, fmt, *args):
        pass
class S(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
S(('127.0.0.1', port), H).serve_forever()
`
	if err := os.WriteFile(filepath.Join(mainDir, "sidecar.py"), []byte(sidecarScript), 0o644); err != nil {
		t.Fatal(err)
	}

	manifest := map[string]any{
		"schema":  config.ProjectSchema,
		"project": "wandering-wt",
		"services": map[string]any{
			"wandering-api": map[string]any{
				"label":      "Wandering API",
				"command":    []string{"python3", "sidecar.py", "--host", "127.0.0.1", "--port", "{port}"},
				"healthPath": "/health",
			},
		},
		"plugins": []map[string]any{
			{
				"id":       "world",
				"label":    "World",
				"apiProxy": map[string]any{"service": "wandering-api"},
			},
		},
		"worktrees": map[string]any{
			"enabled":            true,
			"maxActive":          maxActive,
			"idleTimeoutMinutes": 10,
			"serviceArgs": []map[string]any{
				{
					"key":      "golden",
					"flag":     "--golden",
					"label":    "Golden Export",
					"kind":     "path",
					"service":  "wandering-api",
					"roots":    []string{"{worktree}/authoring/assets", "{main}/authoring/assets"},
					"default":  "{worktree}/authoring/assets/golden-seed",
					"fallback": "{main}/authoring/assets/golden-seed",
				},
				{
					"key":     "exporter",
					"flag":    "--exporter",
					"label":   "Exporter Build",
					"kind":    "choice",
					"service": "wandering-api",
					"default": "auto",
					"choices": []map[string]any{
						{"id": "auto", "label": "Auto (worktree if built, else main)"},
						{"id": "worktree", "label": "Worktree build", "path": "{worktree}/authoring/tools/golden-seed/bin/Release/net10.0/GoldenSeed.dll"},
						{"id": "main", "label": "Main build", "path": "{main}/authoring/tools/golden-seed/bin/Release/net10.0/GoldenSeed.dll"},
					},
				},
			},
		},
	}
	rawManifest, _ := json.MarshalIndent(manifest, "", "  ")
	if err := os.WriteFile(filepath.Join(mainDir, "asset-studio.json"), rawManifest, 0o644); err != nil {
		t.Fatal(err)
	}

	runGit(t, mainDir, "init")
	runGit(t, mainDir, "add", "asset-studio.json", "sidecar.py")
	runGit(t, mainDir, "commit", "-m", "init")
	// Add two detached-HEAD linked worktrees to verify path-derived IDs work without branch names.
	runGit(t, mainDir, "worktree", "add", "--detach", wt1Dir)
	runGit(t, mainDir, "worktree", "add", "--detach", wt2Dir)

	cfg, err := config.LoadProject(mainDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err = New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    mainDir,
		HubStoreDir: hubDir,
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	ts = httptest.NewServer(srv.Handler())
	t.Cleanup(func() {
		ts.Close()
		srv.Close()
	})
	return mainDir, wt1Dir, wt2Dir, srv, ts
}

func TestWorktreeArgValidationRejectsOutsideRootsAndSymlinkEscape(t *testing.T) {
	_, wt1Dir, _, _, ts := setupGitWorktreeFixture(t, 2)
	outsideDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(outsideDir, "secret.txt"), []byte("nope"), 0o644)

	// Create a valid subdir AND an evil symlink inside wt1's authoring/assets pointing outside allowed roots.
	wtAssets := filepath.Join(wt1Dir, "authoring/assets")
	validExport := filepath.Join(wtAssets, "golden-seed-scratch")
	_ = os.MkdirAll(validExport, 0o755)
	evilLink := filepath.Join(wtAssets, "evil-link")
	if err := os.Symlink(outsideDir, evilLink); err != nil {
		t.Fatal(err)
	}

	wt1ID := worktreeIDFromPath(wt1Dir)
	cfgURL := ts.URL + "/api/v1/p/wandering-wt/worktrees/" + wt1ID + "/configure"

	rejectCases := []struct {
		name string
		body string
	}{
		{"absolute outside root", `{"overrides":{"golden":"/etc/passwd"}}`},
		{"outside temp dir", `{"overrides":{"golden":"` + outsideDir + `"}}`},
		{"dot-dot traversal", `{"overrides":{"golden":"../../../etc"}}`},
		{"symlink escape inside root", `{"overrides":{"golden":"` + evilLink + `"}}`},
		{"symlink escape missing child", `{"overrides":{"golden":"` + filepath.Join(evilLink, "nested") + `"}}`},
		{"arbitrary binary path for choice arg", `{"overrides":{"exporter":"/bin/sh"}}`},
		{"unknown choice id", `{"overrides":{"exporter":"custom-evil"}}`},
		{"unknown override key", `{"overrides":{"unknown_flag":"/tmp"}}`},
	}

	for _, tc := range rejectCases {
		resp, err := http.Post(cfgURL, "application/json", strings.NewReader(tc.body))
		if err != nil {
			t.Fatalf("%s: request error: %v", tc.name, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: expected 400 Bad Request, got %d", tc.name, resp.StatusCode)
		}
	}

	// Valid path inside {worktree}/authoring/assets and valid fixed choice ("main") MUST succeed.
	okResp, err := http.Post(cfgURL, "application/json", strings.NewReader(`{"overrides":{"golden":"`+validExport+`","exporter":"main"}}`))
	if err != nil {
		t.Fatal(err)
	}
	defer okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK for valid constrained override, got %d", okResp.StatusCode)
	}
}

func TestWorktreeDefaultsInFlightProtectionCapAndDeletedPrune(t *testing.T) {
	mainDir, wt1Dir, wt2Dir, srv, ts := setupGitWorktreeFixture(t, 1)
	wt1ID := worktreeIDFromPath(wt1Dir)
	wt2ID := worktreeIDFromPath(wt2Dir)

	// 1. Fresh worktree lists main's golden export & main's exporter build as resolved defaults.
	listResp, err := http.Get(ts.URL + "/api/v1/p/wandering-wt/worktrees")
	if err != nil || listResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /worktrees failed: err=%v resp=%v", err, listResp)
	}
	var listPayload struct {
		Worktrees []WorktreeStatus `json:"worktrees"`
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listPayload)
	_ = listResp.Body.Close()
	if len(listPayload.Worktrees) != 3 {
		t.Fatalf("expected 3 worktrees (main + 2 linked), got %d", len(listPayload.Worktrees))
	}
	var wt1Status *WorktreeStatus
	for i := range listPayload.Worktrees {
		if listPayload.Worktrees[i].ID == wt1ID {
			wt1Status = &listPayload.Worktrees[i]
		}
	}
	if wt1Status == nil || !wt1Status.Detached || len(wt1Status.ResolvedArgs) != 2 {
		t.Fatalf("unexpected wt1 status: %+v", wt1Status)
	}
	if wt1Status.ResolvedArgs[0].Source != "main" || !wt1Status.ResolvedArgs[0].Exists {
		t.Fatalf("expected fresh worktree golden default to fall back to main, got %+v", wt1Status.ResolvedArgs[0])
	}
	if wt1Status.ResolvedArgs[1].Source != "main" || !wt1Status.ResolvedArgs[1].Exists {
		t.Fatalf("expected fresh worktree exporter auto choice to fall back to main, got %+v", wt1Status.ResolvedArgs[1])
	}

	// 2. Spawned sidecar on wt1 receives the defaulted main --golden and --exporter flags.
	argsResp, err := http.Get(ts.URL + "/api/v1/p/wandering-wt@" + wt1ID + "/ext/world/args")
	if err != nil || argsResp.StatusCode != http.StatusOK {
		t.Fatalf("GET wt1 /args failed: err=%v resp=%v", err, argsResp)
	}
	var argsBody struct {
		PID  int      `json:"pid"`
		Args []string `json:"args"`
	}
	_ = json.NewDecoder(argsResp.Body).Decode(&argsBody)
	_ = argsResp.Body.Close()
	joined := strings.Join(argsBody.Args, " ")
	if !strings.Contains(joined, "--golden "+filepath.Join(mainDir, "authoring/assets/golden-seed")) ||
		!strings.Contains(joined, "--exporter "+filepath.Join(mainDir, "authoring/tools/golden-seed/bin/Release/net10.0/GoldenSeed.dll")) {
		t.Fatalf("unexpected wt1 sidecar args: %v", argsBody.Args)
	}

	// 3. Reviews are read-only against main from a worktree (PUT -> 403, GET -> 200).
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/p/wandering-wt@"+wt1ID+"/reviews",
		strings.NewReader(`{"scope":"golden","assetId":"poi:1:2","rating":"good"}`))
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = putResp.Body.Close()
	if putResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 Forbidden writing review on worktree, got %d", putResp.StatusCode)
	}
	getRev, err := http.Get(ts.URL + "/api/v1/p/wandering-wt@" + wt1ID + "/reviews")
	if err != nil || getRev.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 reading main reviews from worktree, got err=%v resp=%v", err, getRev)
	}
	_ = getRev.Body.Close()

	// 4. In-flight protection: start a slow request on wt1; while active, maxActive=1 MUST return 429 on wt2
	//    and ReapWorktreesOnce MUST NOT stop wt1 even if lastActive is backdated.
	slowDone := make(chan int, 1)
	go func() {
		r, err := http.Get(ts.URL + "/api/v1/p/wandering-wt@" + wt1ID + "/ext/world/slow?ms=600")
		if err != nil {
			slowDone <- 0
			return
		}
		_ = r.Body.Close()
		slowDone <- r.StatusCode
	}()
	// Wait briefly until inFlight > 0
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		srv.wtMu.Lock()
		wr := srv.wtRuntimes["wandering-wt@"+wt1ID]
		inf := int64(0)
		if wr != nil {
			inf = wr.inFlight()
		}
		srv.wtMu.Unlock()
		if inf > 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Cap check: opening wt2 while wt1 has an in-flight request must return 429 Too Many Requests.
	capResp, err := http.Get(ts.URL + "/api/v1/p/wandering-wt@" + wt2ID + "/ext/world/args")
	if err != nil {
		t.Fatal(err)
	}
	_ = capResp.Body.Close()
	if capResp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 when cap reached with in-flight request, got %d", capResp.StatusCode)
	}

	// Stop check while in-flight -> 409 Conflict.
	stopBusy, err := http.Post(ts.URL+"/api/v1/p/wandering-wt/worktrees/"+wt1ID+"/stop", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	_ = stopBusy.Body.Close()
	if stopBusy.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict stopping in-flight worktree, got %d", stopBusy.StatusCode)
	}

	// Backdate lastActive and run reaper while in-flight: wt1 MUST survive!
	srv.wtMu.Lock()
	srv.wtRuntimes["wandering-wt@"+wt1ID].lastActiveNS.Store(time.Now().Add(-2 * time.Hour).UnixNano())
	srv.wtMu.Unlock()
	srv.ReapWorktreesOnce()
	srv.wtMu.Lock()
	_, stillThere := srv.wtRuntimes["wandering-wt@"+wt1ID]
	srv.wtMu.Unlock()
	if !stillThere {
		t.Fatal("reaper killed worktree with in-flight request!")
	}

	// Wait for slow request to finish cleanly.
	if code := <-slowDone; code != http.StatusOK {
		t.Fatalf("expected slow request 200 OK, got %d", code)
	}

	// 5. Now that wt1 is idle (inFlight == 0), opening wt2 cleanly evicts wt1 (maxActive=1).
	wt2Resp, err := http.Get(ts.URL + "/api/v1/p/wandering-wt@" + wt2ID + "/ext/world/args")
	if err != nil || wt2Resp.StatusCode != http.StatusOK {
		t.Fatalf("expected wt2 to open after wt1 finished, got err=%v resp=%v", err, wt2Resp)
	}
	_ = wt2Resp.Body.Close()
	srv.wtMu.Lock()
	_, wt1After := srv.wtRuntimes["wandering-wt@"+wt1ID]
	_, wt2After := srv.wtRuntimes["wandering-wt@"+wt2ID]
	srv.wtMu.Unlock()
	if wt1After || !wt2After {
		t.Fatalf("expected wt1 evicted and wt2 active, got wt1=%v wt2=%v", wt1After, wt2After)
	}

	// 6. Deleted worktree pruning: remove wt2 via git worktree remove, then ReapWorktreesOnce drops it immediately.
	runGit(t, mainDir, "worktree", "remove", "--force", wt2Dir)
	srv.ReapWorktreesOnce()
	srv.wtMu.Lock()
	_, wt2AfterPrune := srv.wtRuntimes["wandering-wt@"+wt2ID]
	srv.wtMu.Unlock()
	if wt2AfterPrune {
		t.Fatal("expected deleted worktree to be pruned immediately by ReapWorktreesOnce")
	}
}

func TestWorktreeListsItsOwnPlugins(t *testing.T) {
	_, wt1Dir, _, _, ts := setupGitWorktreeFixture(t, 2)
	manifest := `{"schema":"` + config.ProjectSchema + `","project":"wandering-wt","plugins":[{"id":"world","label":"World"},{"id":"branch-only","label":"Branch only","uiModule":"tab.mjs"}]}`
	if err := os.WriteFile(filepath.Join(wt1Dir, "asset-studio.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	get := func(path string, out any) {
		t.Helper()
		res, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("GET %s: %d", path, res.StatusCode)
		}
		if err := json.NewDecoder(res.Body).Decode(out); err != nil {
			t.Fatal(err)
		}
	}
	var list struct {
		Worktrees []struct {
			ID   string `json:"id"`
			Path string `json:"path"`
		} `json:"worktrees"`
	}
	get("/api/v1/p/wandering-wt/worktrees", &list)
	wtID := ""
	for _, w := range list.Worktrees {
		if filepath.Base(w.Path) == filepath.Base(wt1Dir) {
			wtID = w.ID
		}
	}
	if wtID == "" {
		t.Fatalf("worktree not listed: %+v", list)
	}
	ids := func(project string) string {
		var got struct {
			Plugins []struct {
				ID string `json:"id"`
			} `json:"plugins"`
		}
		get("/api/v1/p/"+project+"/plugins", &got)
		out := make([]string, 0, len(got.Plugins))
		for _, p := range got.Plugins {
			out = append(out, p.ID)
		}
		return strings.Join(out, ",")
	}
	if got := ids("wandering-wt"); got != "world" {
		t.Errorf("main plugins = %q, want world", got)
	}
	if got := ids("wandering-wt@" + wtID); got != "world,branch-only" && got != "branch-only,world" {
		t.Errorf("worktree plugins = %q, want world and branch-only", got)
	}
}
