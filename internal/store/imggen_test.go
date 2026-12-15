package store

import (
	"path/filepath"
	"testing"
)

func TestImageGenLinksAndRuns(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(filepath.Join(dir, "studio.sqlite3"), filepath.Join(dir, "concepts"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	run, err := st.SaveImageGenRun(ImageGenRun{
		WorkflowID:      "rd-character-front",
		WorkflowVersion: 3,
		Status:          "running",
		HostID:          "gpu-lab",
		HostURL:         "http://192.168.1.20:8188",
		ComfyPromptID:   "prompt-abc",
		Vars:            map[string]any{"brief": "Breton scholar"},
		RenderedPrompt:  "rd_gouache, Breton scholar",
		Seeds:           []string{"1", "2"},
		ConceptRefs:     []ConceptRef{{ID: "mara", Path: "wiki/characters/mara.md", Title: "Mara Solis", SHA256: "sha-mara-1"}},
	})
	if err != nil {
		t.Fatalf("SaveImageGenRun: %v", err)
	}

	run.Status = "completed"
	run.DurationMS = 6400
	run.Outputs = []ImageGenRunOutput{{Path: "portraits/scholar.png", SHA256: "abc123", Seed: "1"}}
	if _, err := st.SaveImageGenRun(*run); err != nil {
		t.Fatalf("update run: %v", err)
	}

	gotRun, err := st.GetImageGenRun(run.ID)
	if err != nil || gotRun.Status != "completed" || len(gotRun.Outputs) != 1 || len(gotRun.ConceptRefs) != 1 || gotRun.ConceptRefs[0].ID != "mara" {
		t.Fatalf("unexpected run: %+v (err=%v)", gotRun, err)
	}

	link, err := st.UpsertImageGenLink(ImageGenLink{
		WorkflowID:      "rd-character-front",
		WorkflowVersion: 3,
		RunID:           run.ID,
		TargetKind:      "catalog_asset",
		TargetRef:       "portraits/scholar",
		FilePath:        "portraits/scholar.png",
		SHA256:          "abc123",
		Seed:            "1",
		Vars:            map[string]any{"brief": "Breton scholar"},
		RenderedPrompt:  "rd_gouache, Breton scholar",
		ConceptRefs:     []ConceptRef{{ID: "mara", Path: "wiki/characters/mara.md", Title: "Mara Solis", SHA256: "sha-mara-1"}},
		MatchSource:     "run",
		Featured:        true,
	})
	if err != nil {
		t.Fatalf("UpsertImageGenLink: %v", err)
	}

	// Reverse lookup by target
	byAsset, err := st.ListImageGenLinks(ImageGenLinkFilter{TargetKind: "catalog_asset", TargetRef: "portraits/scholar"})
	if err != nil || len(byAsset) != 1 || byAsset[0].WorkflowID != "rd-character-front" {
		t.Fatalf("unexpected reverse lookup: %+v (err=%v)", byAsset, err)
	}

	// Reverse lookup by canonical concept ID and path
	byConceptID, err := st.ListImageGenLinks(ImageGenLinkFilter{ConceptRef: "mara"})
	if err != nil || len(byConceptID) != 1 || byConceptID[0].ConceptRefs[0].SHA256 != "sha-mara-1" {
		t.Fatalf("unexpected concept ID lookup: %+v (err=%v)", byConceptID, err)
	}
	byConceptPath, err := st.ListImageGenLinks(ImageGenLinkFilter{ConceptRef: "wiki/characters/mara.md"})
	if err != nil || len(byConceptPath) != 1 {
		t.Fatalf("unexpected concept path lookup: %+v (err=%v)", byConceptPath, err)
	}

	// Stats summary
	stats, err := st.CountImageGenLinksByWorkflow()
	if err != nil || stats["rd-character-front"].Total != 1 || stats["rd-character-front"].ByVersion[3] != 1 {
		t.Fatalf("unexpected stats: %+v (err=%v)", stats, err)
	}

	if err := st.SetImageGenLinkFeatured(link.ID, false); err != nil {
		t.Fatalf("SetImageGenLinkFeatured: %v", err)
	}
	if err := st.DeleteImageGenLink(link.ID); err != nil {
		t.Fatalf("DeleteImageGenLink: %v", err)
	}
}
