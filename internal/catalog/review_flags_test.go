package catalog

import (
	"os"
	"path/filepath"
	"testing"
)

func TestScanAndResolveReviewFlagsWithBOM(t *testing.T) {
	tmp := t.TempDir()

	// Empty project returns non-nil empty slice (marshals to [] rather than null)
	if flags := ScanReviewFlags(tmp); flags == nil || len(flags) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", flags)
	}

	dir := filepath.Join(tmp, "source", "fx", "firebolt")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	bom := []byte{0xEF, 0xBB, 0xBF}
	payload := append(bom, []byte(`{"spec":"fx-review-flags/1","flags":[{"id":"f1","tag":"color","note":"too bright","status":"open"}]}`)...)
	if err := os.WriteFile(filepath.Join(dir, "review-flags.json"), payload, 0o644); err != nil {
		t.Fatal(err)
	}

	flags := ScanReviewFlags(tmp)
	if len(flags) != 1 || flags[0].ID != "f1" || flags[0].Status != "open" || flags[0].Kind != "fx" {
		t.Fatalf("unexpected scanned flags: %+v", flags)
	}

	if err := ResolveReviewFlag(tmp, flags[0].SourceFile, "f1"); err != nil {
		t.Fatalf("ResolveReviewFlag: %v", err)
	}
	after := ScanReviewFlags(tmp)
	if len(after) != 1 || after[0].Status != "resolved" {
		t.Fatalf("expected resolved status after ResolveReviewFlag, got %+v", after)
	}
}
