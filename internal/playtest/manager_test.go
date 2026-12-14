package playtest

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"testing"
)

func TestDetectProject_WorkspaceAndNestedArtModule(t *testing.T) {
	tmp := t.TempDir()

	// Create a Tales workspace with an art module and a campaign requiring it.
	wsDir := filepath.Join(tmp, "classic-tales")
	artDir := filepath.Join(wsDir, "modules", "britannia-art")
	campDir := filepath.Join(wsDir, "modules", "britannia-cover")
	if err := os.MkdirAll(artDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(campDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "tales.json"), []byte(`{"modules":["modules/britannia-art","modules/britannia-cover"]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(artDir, "module.json"), []byte(`{"id":"britannia-art","name":"Britannia Art","kind":"assets"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(campDir, "module.json"), []byte(`{"id":"britannia-cover","title":"Britannia Cover","kind":"campaign","requires":[{"id":"britannia-art","version":"^0.1.0"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}

	// Workspace root detection
	wsInfo := DetectProject(wsDir)
	if !wsInfo.Enabled {
		t.Fatalf("expected workspace root to be Playtest-enabled")
	}
	if wsInfo.WorkspaceRoot != wsDir {
		t.Fatalf("expected workspaceRoot=%q, got %q", wsDir, wsInfo.WorkspaceRoot)
	}
	if wsInfo.DefaultCampaign != "britannia-cover" {
		t.Fatalf("expected defaultCampaign=britannia-cover, got %q", wsInfo.DefaultCampaign)
	}

	// Nested art module detection walks up to workspace and matches campaign requiring it.
	artInfo := DetectProject(artDir)
	if !artInfo.Enabled {
		t.Fatalf("expected nested art module to be Playtest-enabled")
	}
	if artInfo.WorkspaceRoot != wsDir {
		t.Fatalf("expected art module workspaceRoot=%q, got %q", wsDir, artInfo.WorkspaceRoot)
	}
	if artInfo.DefaultCampaign != "britannia-cover" {
		t.Fatalf("expected art module defaultCampaign=britannia-cover, got %q", artInfo.DefaultCampaign)
	}

	// Non-Tales project should not be enabled.
	otherDir := filepath.Join(tmp, "other-game")
	if err := os.MkdirAll(otherDir, 0o755); err != nil {
		t.Fatal(err)
	}
	otherInfo := DetectProject(otherDir)
	if otherInfo.Enabled {
		t.Fatalf("expected non-Tales project not to be Playtest-enabled")
	}
}

func TestManager_SessionDiscoveryAndDebugCommand(t *testing.T) {
	// Mock a running rusty-product-host debug endpoint.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/__rusty/product/runtime/debug/execute" && r.Method == http.MethodPost {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"campaigns":[{"id":"doom-e1m1"},{"id":"enroth-world"}]}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil {
		t.Fatal(err)
	}

	tmp := t.TempDir()
	stageDir := filepath.Join(tmp, "stage")
	sessDir := filepath.Join(tmp, "sessions")
	persDir := filepath.Join(tmp, "persist")
	if err := os.MkdirAll(sessDir, 0o755); err != nil {
		t.Fatal(err)
	}

	rec := StagedSessionRecord{
		Id:       "staged-agent-1",
		Instance: "agent-1",
		Label:    "Agent Doom Run",
		Pid:      os.Getpid(),
		Port:     port,
		Url:      srv.URL,
	}
	if err := writeSessionRecord(filepath.Join(sessDir, "agent-1.json"), rec); err != nil {
		t.Fatal(err)
	}

	mgr := NewManagerWithDirs(stageDir, sessDir, persDir)
	sessions := mgr.ListSessions()
	var found bool
	for _, s := range sessions {
		if s.Instance == "agent-1" {
			found = true
			if s.StreamURL != "/playtest-stream/agent-1/" {
				t.Fatalf("unexpected streamUrl %q", s.StreamURL)
			}
		}
	}
	if !found {
		t.Fatalf("expected agent-1 in discovered sessions, got %+v", sessions)
	}

	origin, ok := mgr.ResolveInstanceURL("agent-1")
	if !ok || origin != srv.URL {
		t.Fatalf("expected ResolveInstanceURL=%q, got %q (ok=%v)", srv.URL, origin, ok)
	}

	res, err := mgr.ExecuteCommand("agent-1", "tales.campaigns")
	if err != nil {
		t.Fatalf("ExecuteCommand failed: %v", err)
	}
	ids := extractCampaignIDs(res.Output)
	if len(ids) != 2 || ids[0] != "doom-e1m1" || ids[1] != "enroth-world" {
		t.Fatalf("unexpected campaign IDs: %+v (raw=%s)", ids, string(res.Output))
	}

	// Verify JSON marshaling of StatusPayload doesn't fail.
	st := mgr.Status(nil, "agent-1")
	if _, err := json.Marshal(st); err != nil {
		t.Fatalf("marshal status: %v", err)
	}
}
