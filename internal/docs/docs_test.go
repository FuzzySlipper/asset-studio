package docs

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestParseAndPatchFrontmatterPreservesExtraAndBody(t *testing.T) {
	raw := `---
title: "Tavern Lighting"
type: art-direction
status: draft
tags:
  - act-1
  - Lighting
owner: patch
# keep this comment
pinned: false
---

# Tavern Lighting

Warm hearth glow and cool shadows.
`
	parsed := ParseFrontmatter(raw)
	if !parsed.HasFrontmatter {
		t.Fatalf("expected HasFrontmatter=true")
	}
	if parsed.Frontmatter.Title != "Tavern Lighting" {
		t.Fatalf("title = %q", parsed.Frontmatter.Title)
	}
	if parsed.Frontmatter.Type != "art-direction" {
		t.Fatalf("type = %q", parsed.Frontmatter.Type)
	}
	if len(parsed.Frontmatter.Tags) != 2 || parsed.Frontmatter.Tags[0] != "act-1" || parsed.Frontmatter.Tags[1] != "lighting" {
		t.Fatalf("tags = %#v", parsed.Frontmatter.Tags)
	}
	if parsed.Frontmatter.Extra["owner"] != "patch" {
		t.Fatalf("extra owner = %q", parsed.Frontmatter.Extra["owner"])
	}

	status := "active"
	pinned := true
	tags := []string{"act-1", "props"}
	patched := ApplyFrontmatterPatch(raw, FrontmatterPatch{
		Status: &status,
		Pinned: &pinned,
		Tags:   &tags,
	})

	if !strings.Contains(patched, "owner: patch") {
		t.Fatalf("expected unknown key 'owner' preserved, got:\n%s", patched)
	}
	if !strings.Contains(patched, "# keep this comment") {
		t.Fatalf("expected comment preserved, got:\n%s", patched)
	}
	if !strings.Contains(patched, "pinned: true") || !strings.Contains(patched, "status: active") {
		t.Fatalf("expected updated status/pinned, got:\n%s", patched)
	}
	if !strings.Contains(patched, "Warm hearth glow and cool shadows.") {
		t.Fatalf("expected body preserved, got:\n%s", patched)
	}

	re := ParseFrontmatter(patched)
	if !re.Frontmatter.Pinned || re.Frontmatter.Status != "active" || len(re.Frontmatter.Tags) != 2 {
		t.Fatalf("re-parsed frontmatter mismatch: %#v", re.Frontmatter)
	}
}

func TestPatchFrontmatterOnPlainMarkdown(t *testing.T) {
	raw := "# Hello World\n\nJust plain markdown.\n"
	typ := "spec"
	tags := []string{"ui"}
	patched := ApplyFrontmatterPatch(raw, FrontmatterPatch{
		Type: &typ,
		Tags: &tags,
	})
	re := ParseFrontmatter(patched)
	if !re.HasFrontmatter || re.Frontmatter.Type != "spec" || len(re.Frontmatter.Tags) != 1 || re.Frontmatter.Tags[0] != "ui" {
		t.Fatalf("unexpected patched frontmatter: %#v", re.Frontmatter)
	}
	if !strings.Contains(re.Body, "# Hello World") || !strings.Contains(re.Body, "Just plain markdown.") {
		t.Fatalf("body lost:\n%s", re.Body)
	}
}

func TestExtractHeadingsSkipsCodeBlocksAndDeduplicatesSlugs(t *testing.T) {
	body := strings.Join([]string{
		"# Title",
		"```bash",
		"# not a heading",
		"```",
		"## Overview",
		"Some prose explaining the [[tavern-guide]] and [spec](./spec.md) and asset:props/lantern.",
		"## Overview",
	}, "\n")

	headings, links, firstH1, summary, _ := ExtractBodyMetadata("docs/index.md", body, 1)
	if firstH1 != "Title" {
		t.Fatalf("firstH1 = %q", firstH1)
	}
	if len(headings) != 3 {
		t.Fatalf("expected 3 headings, got %#v", headings)
	}
	if headings[1].Slug != "overview" || headings[2].Slug != "overview-1" {
		t.Fatalf("unexpected heading slugs: %#v", headings)
	}
	if !strings.Contains(summary, "Some prose explaining") {
		t.Fatalf("unexpected summary: %q", summary)
	}
	if len(links) != 3 {
		t.Fatalf("expected 3 links, got %#v", links)
	}
}

func TestRepoScanSearchBacklinksAndConflictGuard(t *testing.T) {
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

	mustWrite("README.md", "# My Game\n\nSee [Art Guide](docs/art/lighting.md) and [[roadmap]].\n")
	mustWrite("docs/art/lighting.md", "---\ntitle: Lighting Guide\ntype: art-direction\ntags: [lighting, act-1]\npinned: true\n---\n\n# Lighting Guide\n\nAmber candlelight against slate stone.\n")
	mustWrite("docs/roadmap.md", "# Roadmap\n\nLink back to [README](../README.md).\n")
	mustWrite("docs/art/ref.png", "fake-png")

	cfg := &config.ProjectConfig{Project: "demo", RootDir: tmp}
	repo := NewRepo(cfg)

	res, err := repo.List(ListFilter{})
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if res.Total != 3 || len(res.Docs) != 3 {
		t.Fatalf("expected 3 docs, got total=%d len=%d", res.Total, len(res.Docs))
	}
	// Pinned doc sorts first
	if res.Docs[0].Path != "docs/art/lighting.md" {
		t.Fatalf("expected pinned doc first, got %q", res.Docs[0].Path)
	}

	// Backlinks on lighting.md and roadmap.md
	lighting, err := repo.Get("docs/art/lighting.md")
	if err != nil {
		t.Fatalf("Get lighting: %v", err)
	}
	if len(lighting.Backlinks) != 1 || lighting.Backlinks[0].Path != "README.md" {
		t.Fatalf("expected backlink from README.md, got %#v", lighting.Backlinks)
	}

	roadmap, err := repo.Get("docs/roadmap.md")
	if err != nil {
		t.Fatalf("Get roadmap: %v", err)
	}
	if len(roadmap.Backlinks) != 1 || roadmap.Backlinks[0].Path != "README.md" {
		t.Fatalf("expected wikilink backlink from README.md, got %#v", roadmap.Backlinks)
	}

	// Full-text search
	searchRes, err := repo.List(ListFilter{Query: "candlelight"})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if len(searchRes.Docs) != 1 || searchRes.Docs[0].Path != "docs/art/lighting.md" || searchRes.Docs[0].Snippet == "" {
		t.Fatalf("unexpected search result: %#v", searchRes.Docs)
	}

	// Save conflict detection
	if _, err := repo.Save("docs/roadmap.md", "# Roadmap\n\nChanged\n", "bad-sha"); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict, got %v", err)
	}
	saved, err := repo.Save("docs/roadmap.md", "# Roadmap\n\nUpdated body.\n", roadmap.SHA256)
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if !strings.Contains(saved.Body, "Updated body.") {
		t.Fatalf("saved body not updated: %q", saved.Body)
	}

	// Create new doc from template
	created, err := repo.Create(CreateDocRequest{
		Path:     "docs/adr/001-shading",
		Title:    "Use Stylized Shading",
		Template: "adr",
		Tags:     []string{"rendering", "art"},
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if created.Path != "docs/adr/001-shading.md" || created.Type != "adr" || !strings.Contains(created.Body, "## Decision") {
		t.Fatalf("unexpected created doc: %#v", created)
	}

	// Media path resolution & traversal protection
	resolvedMedia, err := repo.ResolveMediaPath("docs/art/lighting.md", "./ref.png")
	if err != nil || filepath.Base(resolvedMedia) != "ref.png" {
		t.Fatalf("ResolveMediaPath failed: %q err=%v", resolvedMedia, err)
	}
	if _, err := repo.ResolveMediaPath("docs/art/lighting.md", "../../../../etc/passwd"); err == nil {
		t.Fatalf("expected traversal rejection")
	}
	if _, err := repo.Get("../escape.md"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected ErrInvalidPath for traversal, got %v", err)
	}
}
