package docs

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestWikiGrepSectionEditHierarchyTaxonomyReportAndLint(t *testing.T) {
	tmp := t.TempDir()
	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(tmp, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	mustWrite("taxonomy.yml", `version: 1
types:
  - name: character
    description: Character canon
  - name: faction
    description: Group or guild
tags:
  - name: canon
    description: Canonical reference
topics:
  - name: world
    description: Worldbuilding umbrella
  - name: cast
    description: Characters
    parent: world
    overview: wiki/characters/mara.md
  - name: guilds
    description: Factions and houses
    parent: world
  - name: harbour-watch
    description: Sub-faction under guilds
    parent: guilds
`)

	mustWrite("wiki/characters/mara.md", `---
id: mara
title: Mara Solis
type: character
topic: cast
aliases: [Clerk Mara]
tags: [canon]
summary: Customs clerk from the mainland.
---

# Mara Solis

Intro paragraph.

## Appearance

Dark braided hair and brass spectacles.

### Coat Details

Heavy oiled wool coat with brass buttons.

` + "```bash\n# Not A Heading\necho \"brass\"\n```" + `

## Equipment

Carries a salt ledger and brass compass.
`)

	mustWrite("wiki/factions/watch.md", `---
id: watch
title: Harbour Watch
type: faction
topic: harbour-watch
tags: [canon, unlisted-tag]
summary: Dockside wardens.
---

# Harbour Watch

Patrols the quay with brass lanterns. See [[mara]].
`)

	mustWrite("wiki/unsorted.md", `---
id: unsorted-note
title: Unsorted Note
type: mystery-type
topic: ghost-topic
---

# Unsorted Note

Missing summary and uses unlisted type/topic.
`)

	mustWrite("wiki/no-frontmatter.md", `# Bare Wiki File

Just raw markdown dropped into wiki/.
`)

	cfg := &config.ProjectConfig{Project: "salt", RootDir: tmp}
	repo := NewRepo(cfg)

	// 1. Topic hierarchy traversal in List (parent topic "world" includes cast, guilds, harbour-watch)
	worldDocs, err := repo.List(ListFilter{Topic: "world"})
	if err != nil {
		t.Fatalf("List(Topic=world): %v", err)
	}
	if len(worldDocs.Docs) != 2 {
		t.Fatalf("expected 2 docs under world subtree (mara + watch), got %d: %#v", len(worldDocs.Docs), worldDocs.Docs)
	}
	exactWorld, err := repo.List(ListFilter{Topic: "world", ExactTopic: true})
	if err != nil {
		t.Fatalf("List(ExactTopic=true): %v", err)
	}
	if len(exactWorld.Docs) != 0 {
		t.Fatalf("expected 0 direct docs in topic world, got %d", len(exactWorld.Docs))
	}

	// 2. Full TaxonomyReport: tree order, subtree counts, unsorted, unlisted drift
	rep, err := repo.TaxonomyReport()
	if err != nil {
		t.Fatalf("TaxonomyReport: %v", err)
	}
	if !rep.HasTaxonomy || rep.WikiDocs != 4 {
		t.Fatalf("unexpected report header: %#v", rep)
	}
	topicByName := map[string]TaxonomyTopicCoverage{}
	for _, top := range rep.Topics {
		topicByName[top.Name] = top
	}
	if topicByName["world"].SubtreeCount != 2 || topicByName["world"].DirectCount != 0 || topicByName["world"].Depth != 0 {
		t.Fatalf("unexpected world topic coverage: %#v", topicByName["world"])
	}
	if topicByName["harbour-watch"].Depth != 2 || topicByName["harbour-watch"].DirectCount != 1 {
		t.Fatalf("unexpected harbour-watch topic coverage: %#v", topicByName["harbour-watch"])
	}
	if len(rep.Unsorted) != 1 || rep.Unsorted[0].Path != "wiki/no-frontmatter.md" {
		t.Fatalf("expected 1 unsorted wiki page (no-frontmatter.md), got %#v", rep.Unsorted)
	}
	if len(rep.UnlistedTypes) != 1 || rep.UnlistedTypes[0].Name != "mystery-type" {
		t.Fatalf("expected unlisted type mystery-type, got %#v", rep.UnlistedTypes)
	}
	if len(rep.UnlistedTags) != 1 || rep.UnlistedTags[0].Name != "unlisted-tag" {
		t.Fatalf("expected unlisted tag unlisted-tag, got %#v", rep.UnlistedTags)
	}
	if len(rep.UnlistedTopics) != 1 || rep.UnlistedTopics[0].Name != "ghost-topic" {
		t.Fatalf("expected unlisted topic ghost-topic, got %#v", rep.UnlistedTopics)
	}

	// 3. Passage grep scoped by parent topic "world" returns enclosing headings & context
	grepRes, err := repo.Grep(GrepOptions{
		Pattern: "brass",
		Topic:   "world",
		Context: 1,
	})
	if err != nil {
		t.Fatalf("Grep: %v", err)
	}
	if grepRes.TotalFiles != 2 {
		t.Fatalf("expected 2 scoped files under topic=world, got %d", grepRes.TotalFiles)
	}
	if len(grepRes.Matches) < 4 {
		t.Fatalf("expected >=4 matches for 'brass', got %d: %#v", len(grepRes.Matches), grepRes.Matches)
	}
	sawCoatHeading := false
	for _, m := range grepRes.Matches {
		if m.Path == "wiki/characters/mara.md" && m.Heading == "Mara Solis > Appearance > Coat Details" {
			sawCoatHeading = true
		}
		if strings.Contains(m.Heading, "Not A Heading") {
			t.Fatalf("fenced code comment leaked into heading stack: %#v", m)
		}
	}
	if !sawCoatHeading {
		t.Fatalf("expected nested breadcrumb 'Mara Solis > Appearance > Coat Details', got %#v", grepRes.Matches)
	}

	// Regex grep scoped to a single doc by alias
	reRes, err := repo.Grep(GrepOptions{
		Pattern: `salt\s+ledger`,
		Regex:   true,
		Path:    "Clerk Mara",
	})
	if err != nil {
		t.Fatalf("Regex Grep: %v", err)
	}
	if len(reRes.Matches) != 1 || reRes.Matches[0].HeadingText != "Equipment" {
		t.Fatalf("unexpected regex grep match: %#v", reRes.Matches)
	}

	// 4. Section extraction (exact, nested breadcrumb, stops at next equal-level heading)
	sec, err := repo.GetSection("Clerk Mara", "Mara Solis > Appearance")
	if err != nil {
		t.Fatalf("GetSection: %v", err)
	}
	if sec.Heading != "Appearance" || !strings.Contains(sec.Content, "### Coat Details") || strings.Contains(sec.Content, "## Equipment") {
		t.Fatalf("unexpected Appearance section:\n%s", sec.Content)
	}
	if _, err := repo.GetSection("mara", "Nonexistent"); !errors.Is(err, ErrSectionNotFound) {
		t.Fatalf("expected ErrSectionNotFound, got %v", err)
	}

	// 5. In-place body Edit preserves frontmatter & checks SHA256
	maraBefore, err := repo.Get("mara")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.Edit(EditDocRequest{
		Path:           "wiki/characters/mara.md",
		Find:           "brass spectacles",
		Replace:        "silver spectacles",
		ExpectedSHA256: "wrong-sha",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict, got %v", err)
	}
	edited, err := repo.Edit(EditDocRequest{
		Path:           "wiki/characters/mara.md",
		Find:           "brass spectacles",
		Replace:        "silver spectacles",
		ExpectedSHA256: maraBefore.SHA256,
	})
	if err != nil {
		t.Fatalf("Edit: %v", err)
	}
	if !strings.Contains(edited.Body, "silver spectacles") || edited.ID != "mara" || edited.Topic != "cast" {
		t.Fatalf("edit did not preserve frontmatter or update body: %#v", edited)
	}

	// 6. Stricter wiki lint catches missing_frontmatter (warning) and missing_summary (info)
	lint, err := repo.Lint()
	if err != nil {
		t.Fatalf("Lint: %v", err)
	}
	kinds := map[string]string{}
	for _, iss := range lint.Issues {
		kinds[iss.Kind+"@"+iss.Path] = iss.Severity
	}
	if kinds["missing_frontmatter@wiki/no-frontmatter.md"] != "warning" {
		t.Fatalf("expected missing_frontmatter warning on wiki/no-frontmatter.md, got %#v", lint.Issues)
	}
	if kinds["missing_summary@wiki/unsorted.md"] != "info" {
		t.Fatalf("expected missing_summary info on wiki/unsorted.md, got %#v", lint.Issues)
	}
}
