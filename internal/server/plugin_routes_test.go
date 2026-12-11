package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestPluginDiskUIModuleAndProjectReload(t *testing.T) {
	projDir := t.TempDir()
	hubDir := t.TempDir()

	// Start with an empty manifest (no plugins).
	initialManifest := `{"schema":"asset-studio/1","project":"demo-proj","title":"Demo"}`
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(initialManifest), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    projDir,
		HubStoreDir: hubDir,
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. Update asset-studio.json on disk to add a plugin + write plugin/demo.mjs.
	if err := os.MkdirAll(filepath.Join(projDir, "plugin"), 0o755); err != nil {
		t.Fatal(err)
	}
	modBody := `export function mount(el, ctx) { el.textContent = ctx.route; }`
	if err := os.WriteFile(filepath.Join(projDir, "plugin", "demo.mjs"), []byte(modBody), 0o644); err != nil {
		t.Fatal(err)
	}
	updatedManifest := `{
		"schema": "asset-studio/1",
		"project": "demo-proj",
		"title": "Demo Reloaded",
		"plugins": [{
			"id": "demo",
			"label": "Demo Plugin",
			"uiModule": "plugin/demo.mjs",
			"slots": ["tab", "inspector"]
		}]
	}`
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(updatedManifest), 0o644); err != nil {
		t.Fatal(err)
	}

	// 2. POST /api/v1/p/demo-proj/reload swaps the project config without restarting the Hub.
	relResp, err := http.Post(ts.URL+"/api/v1/p/demo-proj/reload", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer relResp.Body.Close()
	if relResp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(relResp.Body)
		t.Fatalf("reload failed status=%d body=%s", relResp.StatusCode, string(raw))
	}

	// 3. GET /api/v1/p/demo-proj/plugins/status lists the newly loaded plugin.
	stResp, err := http.Get(ts.URL + "/api/v1/p/demo-proj/plugins/status")
	if err != nil {
		t.Fatal(err)
	}
	defer stResp.Body.Close()
	var stPayload struct {
		Plugins []struct {
			ID    string `json:"id"`
			State string `json:"state"`
		} `json:"plugins"`
	}
	if err := json.NewDecoder(stResp.Body).Decode(&stPayload); err != nil {
		t.Fatal(err)
	}
	if len(stPayload.Plugins) != 1 || stPayload.Plugins[0].ID != "demo" || stPayload.Plugins[0].State != "ui-only" {
		t.Fatalf("unexpected plugin status after reload: %+v", stPayload.Plugins)
	}

	// 4. GET /api/v1/p/demo-proj/ext/demo/plugin/demo.mjs serves directly from disk (no sidecar required).
	modResp, err := http.Get(ts.URL + "/api/v1/p/demo-proj/ext/demo/plugin/demo.mjs")
	if err != nil {
		t.Fatal(err)
	}
	defer modResp.Body.Close()
	rawMod, _ := io.ReadAll(modResp.Body)
	if modResp.StatusCode != http.StatusOK || !strings.Contains(string(rawMod), "export function mount") {
		t.Fatalf("disk uiModule serving failed: status=%d body=%q", modResp.StatusCode, string(rawMod))
	}
}

func TestPluginReviewAliasesAndConceptUnapprove(t *testing.T) {
	projDir := t.TempDir()
	hubDir := t.TempDir()

	// Fake plugin sidecar serving /api/review-aliases
	aliasSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/review-aliases" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"aliases":{"npc-old":"npc-canon"}}`))
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer aliasSrv.Close()

	manifest := `{
		"schema": "asset-studio/1",
		"project": "alias-proj",
		"plugins": [{
			"id": "dagger",
			"label": "Dagger",
			"aliasEndpoint": "/api/review-aliases",
			"apiProxy": {"targetUrl": "` + aliasSrv.URL + `"}
		}]
	}`
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    projDir,
		HubStoreDir: hubDir,
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. S6-6: Review upserted on aliased ID "npc-old" lands on canonical "npc-canon".
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/p/alias-proj/reviews",
		strings.NewReader(`{"scope":"splat-people","assetId":"npc-old","rating":"good","status":"approved"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT review failed: err=%v resp=%v", err, resp)
	}
	var savedRev struct {
		AssetID string   `json:"assetId"`
		Rating  string   `json:"rating"`
		Aliases []string `json:"aliases"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&savedRev)
	_ = resp.Body.Close()
	if savedRev.AssetID != "npc-canon" || savedRev.Rating != "good" {
		t.Fatalf("expected canonical review on npc-canon, got %+v", savedRev)
	}

	// 2. S6-7: Concept uploaded on alias "npc-old" with approve:"front" lands on "npc-canon",
	//    and POST /concepts/unapprove clears the view while keeping the candidate.
	pngBase64 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
	subResp, err := http.Post(ts.URL+"/api/v1/p/alias-proj/concepts", "application/json", strings.NewReader(`{
		"subject":"npc-old","batch":"b1","name":"front_v1","ext":".png",
		"imageBase64":"`+pngBase64+`",
		"details":{"prompt":"medieval guard"},
		"approve":"front"
	}`))
	if err != nil || subResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST concept failed: err=%v resp=%v", err, subResp)
	}
	_ = subResp.Body.Close()

	listResp, err := http.Get(ts.URL + "/api/v1/p/alias-proj/concepts?subject=npc-canon")
	if err != nil {
		t.Fatal(err)
	}
	var listed struct {
		Candidates []any `json:"candidates"`
		Approvals  []any `json:"approvals"`
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listed)
	_ = listResp.Body.Close()
	if len(listed.Candidates) != 1 || len(listed.Approvals) != 1 {
		t.Fatalf("expected 1 candidate and 1 approval on npc-canon, got %+v", listed)
	}

	unResp, err := http.Post(ts.URL+"/api/v1/p/alias-proj/concepts/unapprove", "application/json",
		strings.NewReader(`{"subject":"npc-old","view":"front"}`))
	if err != nil || unResp.StatusCode != http.StatusOK {
		t.Fatalf("POST unapprove failed: err=%v resp=%v", err, unResp)
	}
	_ = unResp.Body.Close()

	listResp2, _ := http.Get(ts.URL + "/api/v1/p/alias-proj/concepts?subject=npc-canon")
	var listed2 struct {
		Candidates []any `json:"candidates"`
		Approvals  []any `json:"approvals"`
	}
	_ = json.NewDecoder(listResp2.Body).Decode(&listed2)
	_ = listResp2.Body.Close()
	if len(listed2.Candidates) != 1 || len(listed2.Approvals) != 0 {
		t.Fatalf("expected 1 candidate and 0 approvals after unapprove, got %+v", listed2)
	}
}

func TestPipelineStageReviewHistoryShapeAndValidation(t *testing.T) {
	projDir := t.TempDir()
	hubDir := t.TempDir()
	charDir := filepath.Join(projDir, "chars", "npc-019")
	if err := os.MkdirAll(charDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(charDir, "character.json"), []byte(`{
		"id": "npc-019",
		"name": "Guard",
		"stages": {"concept": {"state": "needs-Patch", "why": "awaiting signoff"}},
		"history": []
	}`), 0o644); err != nil {
		t.Fatal(err)
	}
	manifest := `{
		"schema": "asset-studio/1",
		"project": "pipe-proj",
		"pipelines": {"workspace": "chars"}
	}`
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    projDir,
		HubStoreDir: hubDir,
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Invalid state must return 400.
	badResp, err := http.Post(ts.URL+"/api/v1/p/pipe-proj/pipeline/stage-review", "application/json",
		strings.NewReader(`{"dir":"npc-019","stage":"concept","state":"bogus-state"}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid state, got %d", badResp.StatusCode)
	}

	// Valid state writes dagger_char.py-compatible history ({time, stage, event: "old -> new", by, note}) and approved_by.
	okResp, err := http.Post(ts.URL+"/api/v1/p/pipe-proj/pipeline/stage-review", "application/json",
		strings.NewReader(`{"dir":"npc-019","stage":"concept","state":"approved","note":"looks sharp","by":"Patch"}`))
	if err != nil || okResp.StatusCode != http.StatusOK {
		t.Fatalf("stage-review failed: err=%v resp=%v", err, okResp)
	}
	_ = okResp.Body.Close()

	raw, err := os.ReadFile(filepath.Join(charDir, "character.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Stages map[string]struct {
			State      string `json:"state"`
			Why        string `json:"why"`
			ApprovedBy string `json:"approved_by"`
		} `json:"stages"`
		History []map[string]any `json:"history"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	st := doc.Stages["concept"]
	if st.State != "approved" || st.Why != "" || !strings.HasPrefix(st.ApprovedBy, "Patch, ") {
		t.Fatalf("unexpected stage state after approve: %+v", st)
	}
	if len(doc.History) != 1 {
		t.Fatalf("expected 1 history entry, got %+v", doc.History)
	}
	h := doc.History[0]
	if h["event"] != "needs-Patch -> approved" || h["stage"] != "concept" || h["by"] != "Patch" || h["note"] != "looks sharp" || h["time"] == "" {
		t.Fatalf("unexpected history entry shape: %+v", h)
	}
}

func TestPipelineManifestCharacterStageAssets(t *testing.T) {
	projDir := t.TempDir()
	hubDir := t.TempDir()
	charDir := filepath.Join(projDir, "chars", "017")
	for _, sub := range []string{
		"01-concept/approved",
		"02-guide/scaffold",
		"04-cutouts/work",
		"08-final/bound/review/turnaround",
	} {
		if err := os.MkdirAll(filepath.Join(charDir, sub), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(charDir, "01-concept/approved/front.png"), []byte("png"), 0o644)
	_ = os.WriteFile(filepath.Join(charDir, "01-concept/approved/back.webp"), []byte("webp"), 0o644)
	_ = os.WriteFile(filepath.Join(charDir, "02-guide/scaffold/scaffold.glb"), []byte("glb"), 0o644)
	_ = os.WriteFile(filepath.Join(charDir, "04-cutouts/work/debug.png"), []byte("png"), 0o644)
	_ = os.WriteFile(filepath.Join(charDir, "08-final/bound/review/clip.mp4"), []byte("mp4"), 0o644)
	_ = os.WriteFile(filepath.Join(charDir, "08-final/bound/review/turnaround/sheet.jpg"), []byte("jpg"), 0o644)

	if err := os.WriteFile(filepath.Join(charDir, "character.json"), []byte(`{
		"id": "017",
		"name": "Nulfaga",
		"stages": {
			"01-concept": {"state": "approved"},
			"02-guide": {
				"state": "approved",
				"items": [{"name": "rigged scaffold", "path": "02-guide/scaffold", "role": "final"}],
				"outputs": {"scaffold": {"path": "02-guide/scaffold/scaffold.glb"}}
			},
			"04-cutouts": {
				"state": "approved",
				"items": [{"name": "temp debug", "path": "04-cutouts/work/debug.png", "role": "intermediate"}]
			},
			"08-final": {"state": "needs-Patch"}
		}
	}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(`{
		"schema": "asset-studio/1",
		"project": "stage-assets-proj",
		"pipelines": {"workspace": "chars"}
	}`), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    projDir,
		HubStoreDir: hubDir,
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/api/v1/p/stage-assets-proj/pipeline/manifest?dir=017")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET manifest failed: err=%v resp=%v", err, resp)
	}
	defer resp.Body.Close()
	var body struct {
		StageAssets map[string][]CharacterStageAsset `json:"stageAssets"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if got := body.StageAssets["01-concept"]; len(got) != 2 || got[0].Kind != "image" || got[1].Kind != "image" {
		t.Fatalf("expected 2 concept images, got %+v", got)
	}
	if got := body.StageAssets["02-guide"]; len(got) != 1 || got[0].Kind != "model" || got[0].Source != "item" {
		t.Fatalf("expected 1 deduped scaffold model from item, got %+v", got)
	}
	if got := body.StageAssets["04-cutouts"]; len(got) != 0 {
		t.Fatalf("expected intermediate item skipped, got %+v", got)
	}
	if got := body.StageAssets["08-final"]; len(got) != 2 || got[0].Kind != "video" || got[1].Kind != "image" {
		t.Fatalf("expected video + subfolder image in 08-final, got %+v", got)
	}
}

func TestTextureBasesAndNonCatalogReviews(t *testing.T) {
	projDir := t.TempDir()
	hubDir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(projDir, "content/game/models"), 0o755)
	_ = os.WriteFile(filepath.Join(projDir, "asset-studio.json"), []byte(`{
		"schema": "asset-studio/1",
		"project": "wandering-unit",
		"mounts": {
			"runtime": {"path": "content/game", "readonly": true, "textureBase": "."}
		},
		"catalog": {
			"categories": [
				{"id": "models", "runtime": "content/game/models", "textureBase": "runtime"}
			]
		}
	}`), 0o644)

	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    projDir,
		HubStoreDir: hubDir,
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// 1. S-A3: GET /api/v1/projects resolves explicit mount & category textureBases deterministically.
	pResp, err := http.Get(ts.URL + "/api/v1/projects")
	if err != nil || pResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/projects failed: err=%v resp=%v", err, pResp)
	}
	var projPayload struct {
		Projects []struct {
			ID                   string            `json:"id"`
			MountTextureBases    map[string]string `json:"mountTextureBases"`
			CategoryTextureBases map[string]string `json:"categoryTextureBases"`
		} `json:"projects"`
	}
	_ = json.NewDecoder(pResp.Body).Decode(&projPayload)
	_ = pResp.Body.Close()
	wantBase := "/api/v1/p/wandering-unit/media/runtime/"
	if len(projPayload.Projects) != 1 ||
		projPayload.Projects[0].MountTextureBases["runtime"] != wantBase ||
		projPayload.Projects[0].CategoryTextureBases["models"] != wantBase {
		t.Fatalf("unexpected textureBases: %+v", projPayload.Projects)
	}

	// 2. S-A4: Non-catalog review subjects (e.g. scope=golden, assetId=poi:-459:128) persist & project staleness via liveHash.
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/p/wandering-unit/reviews",
		strings.NewReader(`{"scope":"golden","assetId":"poi:-459:128","rating":"good","marked":true,"note":"nice cove","contentHash":"fp-v1"}`))
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT non-catalog review failed: err=%v resp=%v", err, putResp)
	}
	_ = putResp.Body.Close()

	// Matching liveHash -> stale: false
	rFresh, err := http.Get(ts.URL + "/api/v1/p/wandering-unit/reviews?scope=golden&assetId=poi:-459:128&liveHash=fp-v1")
	if err != nil {
		t.Fatal(err)
	}
	var listFresh struct {
		Reviews []struct {
			Scope   string `json:"scope"`
			AssetID string `json:"assetId"`
			Note    string `json:"note"`
			Stale   bool   `json:"stale"`
		} `json:"reviews"`
	}
	_ = json.NewDecoder(rFresh.Body).Decode(&listFresh)
	_ = rFresh.Body.Close()
	if len(listFresh.Reviews) != 1 || listFresh.Reviews[0].Stale || listFresh.Reviews[0].Note != "nice cove" {
		t.Fatalf("expected 1 fresh golden review, got %+v", listFresh.Reviews)
	}

	// Bumped generator fingerprint -> stale: true
	rStale, err := http.Get(ts.URL + "/api/v1/p/wandering-unit/reviews?scope=golden&liveHash=fp-v2")
	if err != nil {
		t.Fatal(err)
	}
	var listStale struct {
		Reviews []struct {
			AssetID string `json:"assetId"`
			Stale   bool   `json:"stale"`
		} `json:"reviews"`
	}
	_ = json.NewDecoder(rStale.Body).Decode(&listStale)
	_ = rStale.Body.Close()
	if len(listStale.Reviews) != 1 || !listStale.Reviews[0].Stale {
		t.Fatalf("expected 1 stale golden review on fp-v2, got %+v", listStale.Reviews)
	}
}
