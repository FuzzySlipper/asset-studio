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

func TestBatchItemRatingSetsMarkedAndCounts(t *testing.T) {
	dir := t.TempDir()
	bs, err := OpenBatchStore(filepath.Join(dir, "batches.sqlite3"), filepath.Join(dir, "media"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = bs.Close() }()

	batch, err := bs.CreateBatch(CreateBatchInput{
		Project: "rusty-dagger",
		Title:   "Rating/Marked consistency",
		Files: []BatchFileInput{
			{Name: "a.png", Bytes: []byte("png-a")},
			{Name: "b.png", Bytes: []byte("png-b")},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	good := "good"
	it, err := bs.UpdateBatchItem(batch.ID, "a.png", &good, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if it.Rating != "good" || !it.Marked {
		t.Fatalf("expected rating=good and marked=true, got %+v", it)
	}

	summaries, err := bs.ListBatches("rusty-dagger", "", 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(summaries) != 1 || summaries[0].GoodCount != 1 || summaries[0].MarkedCount != 1 {
		t.Fatalf("expected goodCount=1 markedCount=1, got %+v", summaries)
	}

	// Clearing rating without explicit marked flag clears marked back to false.
	empty := ""
	it, err = bs.UpdateBatchItem(batch.ID, "a.png", &empty, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if it.Rating != "" || it.Marked {
		t.Fatalf("expected rating='' and marked=false after clear, got %+v", it)
	}
}

func TestNotesAndDefectsStayInTheOrderTheyWereAdded(t *testing.T) {
	dir := t.TempDir()
	bs, err := OpenBatchStore(filepath.Join(dir, "batches.sqlite3"), filepath.Join(dir, "media"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = bs.Close() }()
	batch, err := bs.CreateBatch(CreateBatchInput{Project: "p", Title: "t", Files: []BatchFileInput{{Name: "a.mp3", Bytes: []byte("a")}}})
	if err != nil {
		t.Fatal(err)
	}
	// All within a second or two, which is as fine as their times are.
	const many = 12
	var notes, defects []string
	for range many {
		note, err := bs.AddBatchNote(batch.ID, CreateBatchNoteInput{Text: "note"})
		if err != nil {
			t.Fatal(err)
		}
		defect, err := bs.AddBatchDefect(batch.ID, CreateBatchDefectInput{ItemName: "a.mp3", Note: "defect"})
		if err != nil {
			t.Fatal(err)
		}
		notes, defects = append(notes, note.ID), append(defects, defect.ID)
	}
	gotNotes, err := bs.ListBatchNotes(batch.ID)
	if err != nil || len(gotNotes) != many {
		t.Fatalf("%d notes, %v", len(gotNotes), err)
	}
	gotDefects, err := bs.ListBatchDefects(batch.ID)
	if err != nil || len(gotDefects) != many {
		t.Fatalf("%d defects, %v", len(gotDefects), err)
	}
	for i := range many {
		if gotNotes[i].ID != notes[i] || gotDefects[i].ID != defects[i] {
			t.Fatalf("at %d: note %s, not %s; defect %s, not %s", i, gotNotes[i].ID, notes[i], gotDefects[i].ID, defects[i])
		}
	}
}

func TestBatchDuplicateFilenamesAndTimedNotes(t *testing.T) {
	dir := t.TempDir()
	bs, err := OpenBatchStore(filepath.Join(dir, "batches.sqlite3"), filepath.Join(dir, "media"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = bs.Close() }()

	// Three files with the exact same basename must all ingest cleanly without colliding.
	batch, err := bs.CreateBatch(CreateBatchInput{
		Project: "rusty-wandering",
		Title:   "Duplicate guitar takes",
		Files: []BatchFileInput{
			{Name: "guitar.mp3", Bytes: []byte("take-1")},
			{Name: "guitar.mp3", Bytes: []byte("take-2")},
			{Name: "guitar.mp3", Bytes: []byte("take-3")},
		},
	})
	if err != nil {
		t.Fatalf("CreateBatch with 3 duplicate names: %v", err)
	}
	if len(batch.Items) != 3 {
		t.Fatalf("expected 3 items, got %d", len(batch.Items))
	}
	wantNames := []string{"guitar.mp3", "guitar-2.mp3", "guitar-3.mp3"}
	for i, want := range wantNames {
		if batch.Items[i].Name != want {
			t.Fatalf("item[%d].Name = %q, want %q", i, batch.Items[i].Name, want)
		}
	}

	ls, le := 78.0, 94.0
	n1, err := bs.AddBatchNote(batch.ID, CreateBatchNoteInput{
		GroupID:   "handoff",
		TakeID:    "softer",
		ItemName:  "guitar-2.mp3",
		SongTime:  84.2,
		LoopStart: &ls,
		LoopEnd:   &le,
		Text:      "I lose the fiddle here",
		Author:    "patch",
	})
	if err != nil {
		t.Fatalf("AddBatchNote 1: %v", err)
	}
	n2, err := bs.AddBatchNote(batch.ID, CreateBatchNoteInput{
		GroupID:  "handoff",
		TakeID:   "softer",
		ItemName: "guitar-2.mp3",
		SongTime: 91.5,
		Text:     "Nice swell recovery",
	})
	if err != nil {
		t.Fatalf("AddBatchNote 2: %v", err)
	}

	got, err := bs.GetBatch(batch.ID)
	if err != nil {
		t.Fatalf("GetBatch: %v", err)
	}
	if len(got.Notes) != 2 || got.Notes[0].ID != n1.ID || got.Notes[1].ID != n2.ID {
		t.Fatalf("unexpected notes: %+v", got.Notes)
	}
	if got.Notes[0].LoopStart == nil || *got.Notes[0].LoopStart != 78.0 || got.Notes[0].LoopEnd == nil || *got.Notes[0].LoopEnd != 94.0 {
		t.Fatalf("expected loop range persisted, got %+v", got.Notes[0])
	}

	summaries, err := bs.ListBatches("rusty-wandering", "", 10)
	if err != nil || len(summaries) != 1 || summaries[0].NoteCount != 2 {
		t.Fatalf("expected noteCount=2, got err=%v summaries=%+v", err, summaries)
	}

	if err := bs.DeleteBatchNote(batch.ID, n1.ID); err != nil {
		t.Fatalf("DeleteBatchNote: %v", err)
	}
	notesAfter, err := bs.ListBatchNotes(batch.ID)
	if err != nil || len(notesAfter) != 1 || notesAfter[0].ID != n2.ID {
		t.Fatalf("expected 1 note remaining, got err=%v notes=%+v", err, notesAfter)
	}
}

func TestBatchStore_BillboardSplatManifestAndCompanions(t *testing.T) {
	dir := t.TempDir()
	srcDir := filepath.Join(dir, "src")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(srcDir, "npc-151.bbsplat.json")
	if err := os.WriteFile(manifestPath, []byte(`{"schema":"bbsplat-character/1","body":"cards.bbbin","atlas":"cards_atlas.png","core":"body_2k.glb"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, fn := range []string{"cards.bbbin", "cards_atlas.png", "body_2k.glb"} {
		if err := os.WriteFile(filepath.Join(srcDir, fn), []byte("stub-"+fn), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	bs, err := OpenBatchStore(filepath.Join(dir, "batches.sqlite3"), filepath.Join(dir, "media"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = bs.Close() }()

	batch, err := bs.CreateBatch(CreateBatchInput{
		Project: "studio-demo",
		Title:   "BBSplat hybrid check",
		Files:   []BatchFileInput{{Name: "npc-151.bbsplat.json", Path: manifestPath}},
	})
	if err != nil {
		t.Fatalf("CreateBatch: %v", err)
	}
	if len(batch.Items) != 1 {
		t.Fatalf("expected 1 sidebar item, got %d", len(batch.Items))
	}
	if batch.Items[0].MediaKind != "splat" {
		t.Fatalf("expected MediaKind=splat for .bbsplat.json, got %q", batch.Items[0].MediaKind)
	}
	for _, comp := range []string{"cards.bbbin", "cards_atlas.png", "body_2k.glb"} {
		if _, err := os.Stat(filepath.Join(bs.MediaDir(), batch.ID, comp)); err != nil {
			t.Fatalf("expected companion %s copied into batch dir: %v", comp, err)
		}
	}
}

func TestBatchStore_DefectsLifecycle(t *testing.T) {
	dir := t.TempDir()
	bs, err := OpenBatchStore(filepath.Join(dir, "batches.sqlite3"), filepath.Join(dir, "media"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = bs.Close() }()

	batch, err := bs.CreateBatch(CreateBatchInput{
		Project: "studio-demo",
		Title:   "Defect lifecycle check",
		Files:   []BatchFileInput{{Name: "npc-147.bbsplat.json", Bytes: []byte(`{"schema":"bbsplat-character/1"}`)}},
	})
	if err != nil {
		t.Fatalf("CreateBatch: %v", err)
	}

	tinyPNG := "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
	d, err := bs.AddBatchDefect(batch.ID, CreateBatchDefectInput{
		ItemName:   "npc-147.bbsplat.json",
		Kind:       "color_smear",
		Note:       "under chin crease",
		OverlayPNG: tinyPNG,
		BeforePNG:  tinyPNG,
		Payload: map[string]any{
			"camera": map[string]any{"position": []float64{0, 1.5, 0.8}, "target": []float64{0, 1.45, 0}},
			"anchors": []map[string]any{
				{"kind": "defect", "world": []float64{0.01, 1.44, 0.08}, "uv": []float64{0.48, 0.72}, "jointName": "Head"},
			},
			"overlayPng": tinyPNG, // must be stripped from payload JSON
		},
	})
	if err != nil {
		t.Fatalf("AddBatchDefect: %v", err)
	}
	if d.OverlayRel == "" || d.BeforeRel == "" {
		t.Fatalf("expected overlay & before rel paths saved, got %+v", d)
	}
	if _, hasRaw := d.Payload["overlayPng"]; hasRaw {
		t.Fatalf("expected raw base64 overlayPng stripped from payload")
	}
	if _, err := os.Stat(filepath.Join(bs.MediaDir(), batch.ID, d.OverlayRel)); err != nil {
		t.Fatalf("expected overlay PNG on disk: %v", err)
	}
	if _, err := os.Stat(filepath.Join(bs.MediaDir(), batch.ID, "defects", d.ID, "ticket.json")); err != nil {
		t.Fatalf("expected ticket.json on disk: %v", err)
	}

	got, err := bs.GetBatch(batch.ID)
	if err != nil || len(got.Defects) != 1 || got.Defects[0].ID != d.ID {
		t.Fatalf("expected 1 defect on GetBatch, err=%v got=%+v", err, got)
	}
	summaries, err := bs.ListBatches("studio-demo", "", 10)
	if err != nil || len(summaries) != 1 || summaries[0].DefectCount != 1 {
		t.Fatalf("expected defectCount=1, err=%v summaries=%+v", err, summaries)
	}

	if err := bs.UpdateBatchDefectStatus(batch.ID, d.ID, "resolved"); err != nil {
		t.Fatalf("UpdateBatchDefectStatus: %v", err)
	}
	summaries2, err := bs.ListBatches("studio-demo", "", 10)
	if err != nil || summaries2[0].DefectCount != 0 {
		t.Fatalf("expected open defectCount=0 after resolve, err=%v summaries=%+v", err, summaries2)
	}

	if err := bs.DeleteBatchDefect(batch.ID, d.ID); err != nil {
		t.Fatalf("DeleteBatchDefect: %v", err)
	}
	if _, err := os.Stat(filepath.Join(bs.MediaDir(), batch.ID, "defects", d.ID)); !os.IsNotExist(err) {
		t.Fatalf("expected defect dir removed on delete, err=%v", err)
	}
}
