package store

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestReviewsStalenessAndOptimisticLocking(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(filepath.Join(dir, "studio.sqlite3"), filepath.Join(dir, "concepts"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()

	status := "approved"
	rating := "good"
	marked := true
	note := "crisp silhouette"
	rev, err := s.UpsertReview(ReviewPatch{
		Scope:       "creatures",
		AssetID:     "creatures/sloth",
		Status:      &status,
		Rating:      &rating,
		Marked:      &marked,
		Note:        &note,
		ContentHash: "hash_v1",
	})
	if err != nil {
		t.Fatalf("UpsertReview failed: %v", err)
	}
	if rev.Stale || rev.Rating != "good" || !rev.Marked {
		t.Fatalf("unexpected review: %+v", rev)
	}

	// Optimistic lock mismatch must return ErrConflict
	_, err = s.UpsertReview(ReviewPatch{
		Scope:        "creatures",
		AssetID:      "creatures/sloth",
		ContentHash:  "hash_v2",
		ExpectedHash: "hash_v1",
	})
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict, got %v", err)
	}

	// When live file bytes change (hash_v2 != hash_v1), rating demotes to previousRating + Stale=true
	list, err := s.ListReviews("creatures", map[string]string{"creatures/sloth": "hash_v2"})
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || !list[0].Stale || list[0].Rating != "" || list[0].PreviousRating != "good" {
		t.Fatalf("expected stale demotion, got %+v", list)
	}

	// Canonical ledger export
	ledger, err := s.ExportLedger("creatures")
	if err != nil {
		t.Fatal(err)
	}
	if ledger["creatures/sloth"]["status"] != "approved" {
		t.Fatalf("unexpected ledger: %+v", ledger)
	}
}

func TestAnnotationsAndImmutableConcepts(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(filepath.Join(dir, "studio.sqlite3"), filepath.Join(dir, "concepts"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()

	ann, err := s.AddAnnotation(Annotation{
		AssetID: "vdtm/bone_guard",
		Kind:    "bbox_2d",
		Tag:     "seam",
		Note:    "neck seam visible on right turn",
		BBox:    map[string]any{"x": 0.4, "y": 0.2, "w": 0.1, "h": 0.1},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.ResolveAnnotation(ann.ID); err != nil {
		t.Fatal(err)
	}
	resolved, err := s.ListAnnotations("vdtm/bone_guard", "resolved")
	if err != nil || len(resolved) != 1 {
		t.Fatalf("expected 1 resolved annotation, got %+v (err=%v)", resolved, err)
	}

	// Concept missing prompt/seed fails validation
	if _, err := s.SubmitConcept("guard", "b1", "v1", ".png", []byte("pngbytes"), map[string]any{"prompt": ""}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for missing seed/prompt, got %v", err)
	}

	details := map[string]any{"prompt": "dark fantasy guard", "seed": "12345"}
	cand, err := s.SubmitConcept("guard", "b1", "v1", ".png", []byte("pngbytes"), details)
	if err != nil {
		t.Fatal(err)
	}
	// Identical retry succeeds idempotently
	cand2, err := s.SubmitConcept("guard", "b1", "v1", ".png", []byte("pngbytes"), details)
	if err != nil || cand2.ID != cand.ID {
		t.Fatalf("idempotent retry failed: %+v err=%v", cand2, err)
	}
	// Mutated retry with different bytes fails with ErrConflict
	if _, err := s.SubmitConcept("guard", "b1", "v1", ".png", []byte("different"), details); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict on immutable candidate mutation, got %v", err)
	}

	if _, err := s.ApproveConcept("guard", "front", cand.ID); err != nil {
		t.Fatal(err)
	}
	cands, approvals, err := s.ListConcepts("guard")
	if err != nil || len(cands) != 1 || len(approvals) != 1 || approvals[0].View != "front" {
		t.Fatalf("unexpected concept listing: cands=%+v approvals=%+v err=%v", cands, approvals, err)
	}
}
