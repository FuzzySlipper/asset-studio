package imggen

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestHubPromoteUsePinDetachLifecycle(t *testing.T) {
	hubDir := t.TempDir()
	hub := OpenHubRepo(hubDir)

	// --- Project A authors a workflow (v1, v2), a dataset, and a LoRA model locally ---
	projA := t.TempDir()
	a := NewRepo(projA, "source/imggen", nil)
	a.AttachHub(hub, "rusty-dagger")

	if _, _, err := a.CreateWorkflow(CreateWorkflowInput{
		ID: "rd-front", Name: "RD Front", Label: "New B",
		PromptTemplate: PromptTemplate{Sections: []PromptSection{{ID: "subject", Role: "variable", Text: "{{brief}}"}}},
		APIGraph:       sampleSingleStageGraph(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(projA, "source", "imggen", "workflows", "rd-front", "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(projA, "source", "imggen", "workflows", "rd-front", "assets", "pose.png"), makeTinyPNG(t, 4, 4), 0o644)
	_, v2, err := a.CreateVersion("rd-front", CreateVersionInput{Label: "2-stage", SetActive: true, APIGraph: sampleTwoStageGraph()})
	if err != nil {
		t.Fatal(err)
	}

	dsDir := filepath.Join(projA, "local", "training", "rd-v1")
	_ = os.MkdirAll(dsDir, 0o755)
	_ = os.WriteFile(filepath.Join(dsDir, "a.png"), makeTinyPNG(t, 8, 8), 0o644)
	_ = os.WriteFile(filepath.Join(dsDir, "a.txt"), []byte("rd_gouache, scholar"), 0o644)
	if _, _, err := a.CreateDataset(CreateDatasetInput{ID: "rd-style", TriggerToken: "rd_gouache", Storage: DatasetStorage{LocalDir: "local/training/rd-v1"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := a.CreateTrainingModel(CreateTrainingModelInput{ID: "rd-style-krea2", BaseModel: "krea2-raw"}); err != nil {
		t.Fatal(err)
	}

	// --- Promote everything from project A into the hub ---
	results, err := a.PromoteAllToHub(PromoteOptions{CopyData: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 3 {
		t.Fatalf("expected 3 promotions, got %+v", results)
	}
	for _, r := range results {
		if r.Skipped || r.Mode != "promoted" {
			t.Fatalf("unexpected result %+v", r)
		}
	}

	// Project A still resolves the same IDs + version numbers (links keyed by rd-front@v2 stay valid).
	wfA, err := a.GetWorkflow("rd-front")
	if err != nil || wfA.HubRef != "rd-front" || wfA.Scope != "hub" || wfA.ActiveVersion != 2 {
		t.Fatalf("project A stub resolution: %+v err=%v", wfA, err)
	}
	gotV2, err := a.GetVersion("rd-front", 2)
	if err != nil || gotV2.ContentHash != v2.ContentHash || gotV2.WorkflowID != "rd-front" {
		t.Fatalf("v2 via stub: %+v err=%v", gotV2, err)
	}
	if g, err := a.GetAPIGraph("rd-front", 1); err != nil || len(g) == 0 {
		t.Fatalf("api graph v1 via stub: err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(a.WorkflowAssetsDir("rd-front"), "pose.png")); err != nil {
		t.Fatalf("assets should live in hub: %v", err)
	}
	if _, err := os.Stat(filepath.Join(projA, "source", "imggen", "workflows", "rd-front", "versions")); !os.IsNotExist(err) {
		t.Fatalf("local versions should be collapsed into stub")
	}
	if c := hub.Consumers("workflow", "rd-front"); len(c) != 1 || c[0].Mode != "promoted" || c[0].Project != "rusty-dagger" {
		t.Fatalf("consumers: %+v", c)
	}

	// Dataset data was copied into the hub and still validates through the project stub.
	val, err := a.ValidateDatasetVersion("rd-style", 0)
	if err != nil || val.Stats.ImageCount != 1 || !strings.HasPrefix(val.Dir, hubDir) {
		t.Fatalf("dataset via stub: %+v err=%v", val, err)
	}

	// Training writes through the stub land in the hub.
	jsonl := `{"segment":1,"steps":500,"total_steps":500,"saved":["x_500.safetensors"],"host":"h","rank":32}`
	if _, err := a.ImportTrainJSONL("rd-style-krea2", "r1", "rd-style@v1", []byte(jsonl)); err != nil {
		t.Fatal(err)
	}
	if runs, _ := hub.ListTrainingRuns("rd-style-krea2"); len(runs) != 1 {
		t.Fatalf("expected hub run, got %+v", runs)
	}

	// --- Project B references the hub workflow and pins v1 ---
	projB := t.TempDir()
	b := NewRepo(projB, "authoring/imggen", nil)
	b.AttachHub(hub, "rusty-riders")
	if _, err := b.UseHub("workflow", "rd-front", "", 1); err != nil {
		t.Fatal(err)
	}
	if v, err := b.GetVersion("rd-front", 0); err != nil || v.Version != 1 {
		t.Fatalf("project B pin v1: %+v err=%v", v, err)
	}

	// Project A publishes v3 through its stub -> hub; B stays pinned, A follows.
	if _, v3, err := a.CreateVersion("rd-front", CreateVersionInput{Label: "v3", SetActive: true}); err != nil || v3.Version != 3 {
		t.Fatalf("publish v3: %+v err=%v", v3, err)
	}
	if wf, _ := a.GetWorkflow("rd-front"); wf.ActiveVersion != 3 {
		t.Fatalf("A should follow hub active v3, got %d", wf.ActiveVersion)
	}
	if wf, _ := b.GetWorkflow("rd-front"); wf.ActiveVersion != 1 || wf.HubActiveVersion != 3 {
		t.Fatalf("B should stay pinned to v1 (hub v3), got %+v", wf)
	}
	// Unpin B via meta patch (0 = follow hub).
	zero := 0
	if wf, err := b.UpdateWorkflowMeta("rd-front", WorkflowMetaPatch{ActiveVersion: &zero}); err != nil || wf.ActiveVersion != 3 {
		t.Fatalf("unpin B: %+v err=%v", wf, err)
	}
	if c := hub.Consumers("workflow", "rd-front"); len(c) != 2 {
		t.Fatalf("expected 2 consumers, got %+v", c)
	}

	// PNG tags made through B's stub resolve via hub ID even if local IDs differ.
	if id, ver, ok := b.ResolveTagWorkflow(&PNGTag{Workflow: "other-local-id", Hub: "rd-front", Version: 3}); !ok || id != "rd-front" || ver != 3 {
		t.Fatalf("tag resolution: %s %d %v", id, ver, ok)
	}

	// Collision: promoting a second local "rd-front" from B is refused (already a stub).
	if _, err := b.PromoteToHub("workflow", "rd-front", PromoteOptions{}); err == nil {
		t.Fatalf("expected promote of stub to fail")
	}

	// --- Project B detaches: becomes an independent local copy with all 3 versions ---
	if res, err := b.DetachFromHub("workflow", "rd-front"); err != nil || res.Mode != "detached" {
		t.Fatalf("detach: %+v err=%v", res, err)
	}
	wfB, err := b.GetWorkflow("rd-front")
	if err != nil || wfB.HubRef != "" || wfB.LatestVersion != 3 || wfB.DetachedFrom != "hub:rd-front" {
		t.Fatalf("detached wf: %+v err=%v", wfB, err)
	}
	if vers, _ := b.ListVersions("rd-front"); len(vers) != 3 || vers[0].WorkflowID != "rd-front" {
		t.Fatalf("detached versions: %+v", vers)
	}
	if c := hub.Consumers("workflow", "rd-front"); len(c) != 1 {
		t.Fatalf("expected consumer removed on detach, got %+v", c)
	}

	// Without a hub attached, stubs report ErrHubUnavailable rather than silently vanishing.
	orphan := NewRepo(projA, "source/imggen", nil)
	if _, err := orphan.GetWorkflow("rd-front"); err == nil {
		t.Fatalf("expected hub unavailable error")
	}
	if list, _ := orphan.ListWorkflows(); len(list) != 1 || list[0].Status != "hub-unavailable" {
		t.Fatalf("orphan list: %+v", list)
	}
}
