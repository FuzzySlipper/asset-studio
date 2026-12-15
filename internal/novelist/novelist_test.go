package novelist

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFormatEntityStateAndExtractActionItems(t *testing.T) {
	state := map[string]any{
		"location": map[string]any{"value": "Bond Store", "event": "e01"},
		"holding":  []any{"Salt Ledger", "Brass Lantern"},
		"injury":   "sprained wrist",
		"at":       "s01",
	}
	got := FormatEntityState(state)
	if !strings.Contains(got, "location: Bond Store") || !strings.Contains(got, "Salt Ledger, Brass Lantern") || !strings.Contains(got, "sprained wrist") {
		t.Fatalf("unexpected formatted state: %q", got)
	}
	if strings.Contains(got, "e01") || strings.Contains(got, "s01") {
		t.Fatalf("should omit internal event metadata from prompt text: %q", got)
	}

	transcript := `# Council Transcript

## Round 1 — Member A

- Draft feels atmospheric.

## Shepherd Decision

### Concrete Edit Plan

1. **Fix lantern continuity**: Mara drops the brass lantern in s01 before entering the vault.
2. **Tighten silhouette contrast**: Increase rim light on Smoke Ranger cloak edge.
- [ ] Update wiki/characters/mara.md with salt-stained coat note.

## Appendix
- Not an action item.
`
	items := ExtractActionItems(transcript)
	if len(items) != 3 {
		t.Fatalf("expected 3 Shepherd action items, got %d: %#v", len(items), items)
	}
	if items[0].Title != "Fix lantern continuity" || !strings.Contains(items[0].Description, "brass lantern") {
		t.Fatalf("unexpected item[0]: %#v", items[0])
	}
	if items[2].Title != "Update wiki/characters/mara.md with salt-stained coat note." {
		t.Fatalf("unexpected item[2]: %#v", items[2])
	}
}

func TestSidecarClientAndLocalCouncilStore(t *testing.T) {
	// 1. Mock SidecarClient calls
	client := NewSidecarClient("novelist", func(_ context.Context, targetID, method, subPath string, _ []byte) (int, []byte, error) {
		switch {
		case subPath == "/api/books":
			return 200, []byte(`{"books":[{"name":"builder","title":"The Builder"}]}`), nil
		case strings.HasPrefix(subPath, "/api/b/builder/entities"):
			return 200, []byte(`{"book":"builder","canon":"abc1234","at":"s01","entities":[{"id":"mara","type":"character","title":"Mara Solis","voice":"terse","state":{"location":{"value":"Kell Dock"}}}]}`), nil
		case subPath == "/api/b/builder/councils":
			return 200, []byte(`{"book":"builder","councils":[{"id":"20261214-1","created":"2026-12-14T12:00:00Z","config":{"topic":"Act 1 pacing","rounds":2}}]}`), nil
		case subPath == "/api/b/builder/councils/20261214-1":
			return 200, []byte(`{"id":"20261214-1","book":"builder","created":"2026-12-14T12:00:00Z","config":{"topic":"Act 1 pacing","rounds":2},"brief":"Brief text","transcript":"## Shepherd Decision\n- **Cut scene 2 intro**: Start in media res.\n"}`), nil
		default:
			return 404, []byte(`{"error":"not found"}`), nil
		}
	})

	books, err := client.Books(context.Background())
	if err != nil || len(books) != 1 || books[0].Name != "builder" {
		t.Fatalf("unexpected books: %#v (err=%v)", books, err)
	}
	ents, err := client.Entities(context.Background(), "builder", "", "mara", "s01", "HEAD")
	if err != nil || len(ents.Entities) != 1 || ents.Canon != "abc1234" {
		t.Fatalf("unexpected entities: %#v (err=%v)", ents, err)
	}
	detail, err := client.GetCouncil(context.Background(), "builder", "20261214-1")
	if err != nil || len(detail.ActionItems) != 1 || detail.ActionItems[0].Title != "Cut scene 2 intro" {
		t.Fatalf("unexpected council detail: %#v (err=%v)", detail, err)
	}

	// 2. Project-local council archive reading
	tmp := t.TempDir()
	cDir := filepath.Join(tmp, ".asset-studio", "councils-store", "councils", "20261215-1")
	if err := os.MkdirAll(cDir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(cDir, "meta.yml"), []byte("id: 20261215-1\ncreated: 2026-12-15T05:00:00Z\ntopic: Smoke Ranger silhouette review\nrounds: 2\nfiles:\n  - wiki/characters/smoke-ranger.md\n"), 0o644)
	_ = os.WriteFile(filepath.Join(cDir, "brief.md"), []byte("# Brief\nReview cloak shape."), 0o644)
	_ = os.WriteFile(filepath.Join(cDir, "transcript.md"), []byte("## Shepherd Decision\n1. **Widen shoulder cape**: Improves top-down read.\n"), 0o644)

	runner := NewRunner(tmp)
	list, err := runner.ListLocalCouncils()
	if err != nil || len(list) != 1 || list[0].Config.Topic != "Smoke Ranger silhouette review" {
		t.Fatalf("unexpected local councils: %#v (err=%v)", list, err)
	}
	locDetail, err := runner.GetLocalCouncil("20261215-1")
	if err != nil || len(locDetail.ActionItems) != 1 || locDetail.ActionItems[0].Title != "Widen shoulder cape" {
		t.Fatalf("unexpected local council detail: %#v (err=%v)", locDetail, err)
	}
}
