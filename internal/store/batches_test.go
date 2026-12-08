package store

import (
	"os"
	"path/filepath"
	"testing"
)

func TestBatchStoreLifecycle(t *testing.T) {
	tmp := t.TempDir()
	srcDir := filepath.Join(tmp, "batch-src")
	_ = os.MkdirAll(srcDir, 0o755)
	_ = os.WriteFile(filepath.Join(srcDir, "00-views.png"), []byte("png-bytes-1"), 0o644)
	_ = os.WriteFile(filepath.Join(srcDir, "npc-019-bound.glb"), []byte("glb-bytes"), 0o644)

	bs, err := OpenBatchStore(filepath.Join(tmp, "batches.sqlite3"), filepath.Join(tmp, "media"))
	if err != nil {
		t.Fatalf("OpenBatchStore: %v", err)
	}
	defer func() { _ = bs.Close() }()

	created, err := bs.CreateBatch(CreateBatchInput{
		Project:     "rusty-dagger",
		Kind:        "batch",
		Title:       "npc-019 final splat",
		Description: "Check face close-up",
		SourceDir:   srcDir,
	})
	if err != nil {
		t.Fatalf("CreateBatch: %v", err)
	}
	if len(created.Items) != 2 {
		t.Fatalf("expected 2 items, got %d", len(created.Items))
	}
	if created.Items[0].MediaKind != "image" || created.Items[1].MediaKind != "splat" {
		t.Fatalf("unexpected media kinds: %+v", created.Items)
	}

	// Update item mark & note (as Patch would in Hub UI)
	good := "good"
	marked := true
	note := "Ship her"
	updated, err := bs.UpdateBatchItem(created.ID, "00-views.png", &good, &marked, &note)
	if err != nil {
		t.Fatalf("UpdateBatchItem: %v", err)
	}
	if updated.Rating != "good" || !updated.Marked || updated.Note != "Ship her" {
		t.Fatalf("unexpected updated item: %+v", updated)
	}

	// Read back batch (as `studio review show` does)
	fetched, err := bs.GetBatch(created.ID)
	if err != nil {
		t.Fatalf("GetBatch: %v", err)
	}
	if fetched.Items[0].Rating != "good" || fetched.Items[0].Note != "Ship her" {
		t.Fatalf("expected persisted mark/note, got %+v", fetched.Items[0])
	}

	if err := bs.UpdateBatchStatus(created.ID, "approved"); err != nil {
		t.Fatalf("UpdateBatchStatus: %v", err)
	}

	list, err := bs.ListBatches("rusty-dagger", "", 20)
	if err != nil || len(list) != 1 || list[0].Status != "approved" || list[0].GoodCount != 1 {
		t.Fatalf("unexpected list summary: err=%v list=%+v", err, list)
	}
}
