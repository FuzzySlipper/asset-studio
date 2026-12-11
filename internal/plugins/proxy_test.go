package plugins

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestSidecarSupervisionLogsAndCrashRecovery(t *testing.T) {
	projDir := t.TempDir()
	logDir := t.TempDir()

	// Tiny Python HTTP sidecar that serves /health and /hello and supports /die to simulate a crash.
	script := filepath.Join(projDir, "sidecar.py")
	pyCode := `import http.server, os, sys
port = int(sys.argv[1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/health':
            self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
        elif self.path == '/hello':
            self.send_response(200); self.end_headers(); self.wfile.write(f'pid={os.getpid()}'.encode())
        elif self.path == '/env':
            val = f"{os.environ.get('ASSET_STUDIO_API','')}|{os.environ.get('ASSET_STUDIO_PROJECT','')}|{os.environ.get('ASSET_STUDIO_HUB_URL','')}"
            self.send_response(200); self.end_headers(); self.wfile.write(val.encode())
        elif self.path == '/die':
            self.send_response(200); self.end_headers(); self.wfile.write(b'bye')
            os._exit(1)
        else:
            self.send_response(404); self.end_headers()
    def log_message(self, fmt, *args):
        print(fmt % args, flush=True)
print(f"booted pid={os.getpid()} port={port}", flush=True)
http.server.HTTPServer(('127.0.0.1', port), H).serve_forever()
`
	if err := os.WriteFile(script, []byte(pyCode), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager("test-proj", projDir, []config.PluginConfig{
		{
			ID:    "demo",
			Label: "Demo Sidecar",
			APIProxy: &config.PluginProxyConfig{
				Command:    []string{"python3", script, "{port}"},
				HealthPath: "/health",
			},
		},
	})
	mgr.SetLogDir(logDir)
	mgr.SetStudioURLs("http://127.0.0.1:7860", "http://192.168.1.10:7860")
	defer mgr.Close()

	// 1. First request lazily starts the sidecar and proxies /hello.
	rec1 := httptest.NewRecorder()
	mgr.ServePlugin("demo", "/hello", rec1, httptest.NewRequest(http.MethodGet, "/hello", nil))
	if rec1.Code != http.StatusOK || !strings.HasPrefix(rec1.Body.String(), "pid=") {
		t.Fatalf("first proxy failed: code=%d body=%q", rec1.Code, rec1.Body.String())
	}
	pid1 := rec1.Body.String()

	// Verify ASSET_STUDIO_API / PROJECT / HUB_URL were injected into the sidecar process env.
	recEnv := httptest.NewRecorder()
	mgr.ServePlugin("demo", "/env", recEnv, httptest.NewRequest(http.MethodGet, "/env", nil))
	wantEnv := "http://127.0.0.1:7860/api/v1/p/test-proj|test-proj|http://192.168.1.10:7860"
	if recEnv.Code != http.StatusOK || recEnv.Body.String() != wantEnv {
		t.Fatalf("sidecar env mismatch: code=%d got=%q want=%q", recEnv.Code, recEnv.Body.String(), wantEnv)
	}

	// Verify status is running and log file lives in logDir (NOT projDir).
	statuses := mgr.Statuses()
	if len(statuses) != 1 || statuses[0].State != "running" || statuses[0].PID == 0 {
		t.Fatalf("unexpected running status: %+v", statuses)
	}
	if !strings.HasPrefix(statuses[0].LogPath, logDir) {
		t.Fatalf("expected log path in %s, got %s", logDir, statuses[0].LogPath)
	}
	if !strings.Contains(statuses[0].LogTail, "booted pid=") {
		t.Fatalf("expected startup output in log tail, got %q", statuses[0].LogTail)
	}

	// 2. Crash the sidecar and wait for Wait() goroutine to mark it crashed.
	recDie := httptest.NewRecorder()
	mgr.ServePlugin("demo", "/die", recDie, httptest.NewRequest(http.MethodGet, "/die", nil))

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if mgr.Statuses()[0].State == "crashed" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if st := mgr.Statuses()[0]; st.State != "crashed" {
		t.Fatalf("expected crashed state after sidecar exit, got %+v", st)
	}

	// 3. After backoff elapses (~500ms), next request automatically restarts on a new PID.
	time.Sleep(650 * time.Millisecond)
	rec2 := httptest.NewRecorder()
	mgr.ServePlugin("demo", "/hello", rec2, httptest.NewRequest(http.MethodGet, "/hello", nil))
	if rec2.Code != http.StatusOK || !strings.HasPrefix(rec2.Body.String(), "pid=") {
		t.Fatalf("post-crash restart failed: code=%d body=%q", rec2.Code, rec2.Body.String())
	}
	if rec2.Body.String() == pid1 {
		t.Fatalf("expected a new PID after restart, still got %s", pid1)
	}
	if st := mgr.Statuses()[0]; st.State != "running" || st.Restarts < 2 {
		t.Fatalf("expected running with restarts>=2, got %+v", st)
	}

	// 4. Explicit Restart() immediately cycles PID without backoff wait.
	st3, err := mgr.Restart("demo")
	if err != nil || st3.State != "running" || st3.Restarts < 3 {
		t.Fatalf("explicit Restart failed: err=%v st=%+v", err, st3)
	}
}

func TestSharedSupervisedServiceAcrossMultiplePlugins(t *testing.T) {
	projDir := t.TempDir()
	logDir := t.TempDir()
	script := filepath.Join(projDir, "shared_sidecar.py")
	pyCode := `import http.server, os, sys
port = int(sys.argv[1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == '/health':
            self.send_response(200); self.end_headers(); self.wfile.write(b'ok')
        elif self.path == '/pid':
            self.send_response(200); self.end_headers(); self.wfile.write(str(os.getpid()).encode())
        else:
            self.send_response(404); self.end_headers()
    def log_message(self, fmt, *args):
        pass
http.server.HTTPServer(('127.0.0.1', port), H).serve_forever()
`
	if err := os.WriteFile(script, []byte(pyCode), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManagerWithServices(
		"wandering-test",
		projDir,
		map[string]config.ServiceConfig{
			"wandering-api": {
				Label:       "Wandering API",
				Command:     []string{"python3", script, "{port}"},
				HealthPath:  "/health",
				RestartNote: "Interrupts in-flight cave/WorldSketch runs",
			},
		},
		[]config.PluginConfig{
			{ID: "world", Label: "World", APIProxy: &config.PluginProxyConfig{Service: "wandering-api"}},
			{ID: "towns", Label: "Towns", APIProxy: &config.PluginProxyConfig{Service: "wandering-api"}},
			{ID: "globe", Label: "Globe", APIProxy: &config.PluginProxyConfig{Service: "wandering-api"}},
		},
	)
	mgr.SetLogDir(logDir)
	defer mgr.Close()

	// Requests via "world", "towns", and directly via service ID "wandering-api" must hit the exact same PID.
	r1 := httptest.NewRecorder()
	mgr.ServePlugin("world", "/pid", r1, httptest.NewRequest(http.MethodGet, "/pid", nil))
	r2 := httptest.NewRecorder()
	mgr.ServePlugin("towns", "/pid", r2, httptest.NewRequest(http.MethodGet, "/pid", nil))
	r3 := httptest.NewRecorder()
	mgr.ServePlugin("wandering-api", "/pid", r3, httptest.NewRequest(http.MethodGet, "/pid", nil))

	if r1.Code != 200 || r2.Code != 200 || r3.Code != 200 {
		t.Fatalf("unexpected status codes: %d %d %d", r1.Code, r2.Code, r3.Code)
	}
	pid := r1.Body.String()
	if pid == "" || r2.Body.String() != pid || r3.Body.String() != pid {
		t.Fatalf("expected shared PID across plugins and service, got world=%q towns=%q svc=%q", pid, r2.Body.String(), r3.Body.String())
	}

	statuses := mgr.Statuses()
	if len(statuses) != 3 {
		t.Fatalf("expected 3 plugin statuses, got %d", len(statuses))
	}
	for _, st := range statuses {
		if st.Service != "wandering-api" || st.State != "running" || st.RestartNote == "" || !strings.HasSuffix(st.LogPath, "service-wandering-api.log") {
			t.Fatalf("unexpected shared service status: %+v", st)
		}
	}

	// Restarting via one plugin restarts the shared service for all plugins.
	if _, err := mgr.Restart("globe"); err != nil {
		t.Fatalf("restart via shared plugin failed: %v", err)
	}
	r4 := httptest.NewRecorder()
	mgr.ServePlugin("world", "/pid", r4, httptest.NewRequest(http.MethodGet, "/pid", nil))
	if r4.Body.String() == pid {
		t.Fatalf("expected new PID after shared service restart, still got %s", pid)
	}
}
