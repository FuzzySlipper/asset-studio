package store

import (
	"path/filepath"
	"testing"
)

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
