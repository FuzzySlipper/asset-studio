package pipeline

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDescribeAndAppendNote(t *testing.T) {
	tmp := t.TempDir()

	// Describe canonical stage without existing doc
	desc, err := DescribeStage(tmp, "vdtm-texture")
	if err != nil {
		t.Fatalf("DescribeStage(vdtm-texture): %v", err)
	}
	if desc.Stage == nil || desc.Stage.ID != "vdtm-texture" {
		t.Fatalf("expected StageDef for vdtm-texture, got %+v", desc.Stage)
	}
	if desc.DocExists {
		t.Fatalf("expected DocExists=false in empty temp dir")
	}
	if desc.Stage.Kernel == "" || len(desc.Stage.KeyFlags) == 0 {
		t.Fatalf("expected Kernel and KeyFlags populated on vdtm-texture StageDef")
	}

	// Append note creates stub + Dev Log entry
	rel, entry, err := AppendNote(tmp, "vdtm-texture", "Test TPS benchmark -15.1% head std")
	if err != nil {
		t.Fatalf("AppendNote 1: %v", err)
	}
	if rel != "docs/pipelines/vdtm-texture.md" {
		t.Fatalf("unexpected rel path %q", rel)
	}
	if !strings.Contains(entry, "Test TPS benchmark") {
		t.Fatalf("unexpected entry %q", entry)
	}

	// Second note prepends newest entry right under ## Dev Log
	_, _, err = AppendNote(tmp, "vdtm-texture", "Second newest note")
	if err != nil {
		t.Fatalf("AppendNote 2: %v", err)
	}

	desc2, err := DescribeStage(tmp, "vdtm-texture")
	if err != nil {
		t.Fatalf("DescribeStage after append: %v", err)
	}
	if !desc2.DocExists {
		t.Fatalf("expected DocExists=true after AppendNote")
	}
	idxNew := strings.Index(desc2.Markdown, "Second newest note")
	idxOld := strings.Index(desc2.Markdown, "Test TPS benchmark")
	if idxNew < 0 || idxOld < 0 || idxNew > idxOld {
		t.Fatalf("expected newest note before older note in Dev Log:\n%s", desc2.Markdown)
	}

	// Standalone topic playbook shows up in ListDocs
	if err := os.WriteFile(filepath.Join(tmp, "docs/pipelines/custom-topic.md"), []byte("# Custom\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	docs := ListDocs(tmp)
	foundCustom := false
	for _, d := range docs {
		if d.ID == "custom-topic" && d.DocExists {
			foundCustom = true
		}
	}
	if !foundCustom {
		t.Fatalf("expected standalone custom-topic playbook in ListDocs")
	}
}
