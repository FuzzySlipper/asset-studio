package docs

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestWikiTaxonomyAliasesRelationsUnlinkedMentionsAndLint(t *testing.T) {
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

	// den-wiki / novel-crew compatible taxonomy.yml
	mustWrite("taxonomy.yml", `version: 1
types:
  - name: character
    description: Who someone is and their starting state.
  - name: place
    description: One location in the world.
  - name: scene
    description: One scene spec.
tags:
  - name: protagonist
    description: Lead character.
  - name: harbour
    description: Kell harbour district.
topics:
  - name: cast
    description: Characters
    overview: wiki/characters/mara.md
  - name: locations
    description: Places in Kell
`)

	mustWrite("wiki/characters/mara.md", `---
id: mara
type: character
title: Mara
topic: cast
aliases: [Clerk Mara, the mainland auditor]
tags: [protagonist]
related: [bond-store]
assets: [portraits/mara_base]
start:
  at: bond-store
  wants: "For her brother's boat to come home."
---

# Mara

A clerk from the mainland sent to audit Kell's books.
`)

	mustWrite("wiki/places/bond-store.md", `---
id: bond-store
type: place
title: Bond Store
topic: locations
aliases: [the quay warehouse]
tags: [harbour]
---

# Bond Store

A timber warehouse on the quay where Clerk Mara inspects the salt ledgers.
`)

	mustWrite("wiki/scenes/s01.md", `---
id: s01
type: scene
title: Mara Lands at Kell
pov: mara
place: bond-store
present: [mara]
tags: [harbour]
---

# Mara Lands at Kell

See [[the quay warehouse]] and [[missing-page]].
`)

	cfg := &config.ProjectConfig{Project: "salt-ledger", RootDir: tmp}
	repo := NewRepo(cfg)

	// 1. List discovers wiki/, taxonomy.yml, concepts, and topics
	res, err := repo.List(ListFilter{})
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if res.Total != 3 {
		t.Fatalf("expected 3 wiki docs, got %d", res.Total)
	}
	if res.Taxonomy == nil || len(res.Taxonomy.Types) != 3 || len(res.Taxonomy.Topics) != 2 {
		t.Fatalf("unexpected taxonomy: %#v", res.Taxonomy)
	}
	if len(res.Concepts) != 3 {
		t.Fatalf("expected 3 concepts, got %d", len(res.Concepts))
	}

	// 2. Canonical resolution by alias & ID
	byAlias, err := repo.Get("Clerk Mara")
	if err != nil || byAlias.Path != "wiki/characters/mara.md" {
		t.Fatalf("Get by alias failed: %#v err=%v", byAlias, err)
	}
	byID, err := repo.Get("bond-store")
	if err != nil || byID.Path != "wiki/places/bond-store.md" {
		t.Fatalf("Get by id failed: %#v err=%v", byID, err)
	}

	// 3. Typed outbound & inbound relations (including novel-crew start.at / pov / place / present!)
	if len(byAlias.Relations) < 2 {
		t.Fatalf("expected related + starts_at relations on mara, got %#v", byAlias.Relations)
	}
	sawPOV := false
	for _, in := range byAlias.Inbound {
		if in.SourcePath == "wiki/scenes/s01.md" && in.Kind == "pov" {
			sawPOV = true
		}
	}
	if !sawPOV {
		t.Fatalf("expected inbound pov relation from s01, got %#v", byAlias.Inbound)
	}

	// 4. Unlinked mention of "Clerk Mara" inside bond-store.md (bond-store doesn't link to mara yet!)
	if len(byAlias.UnlinkedMentions) != 1 || byAlias.UnlinkedMentions[0].SourcePath != "wiki/places/bond-store.md" {
		t.Fatalf("expected 1 unlinked mention from bond-store.md, got %#v", byAlias.UnlinkedMentions)
	}

	// 5. LinkMention turns "Clerk Mara" into [[Mara|Clerk Mara]] cleanly!
	afterLink, err := repo.LinkMention("wiki/places/bond-store.md", "mara", "Clerk Mara")
	if err != nil {
		t.Fatalf("LinkMention: %v", err)
	}
	if len(afterLink.UnlinkedMentions) != 0 {
		t.Fatalf("expected 0 unlinked mentions after LinkMention, got %#v", afterLink.UnlinkedMentions)
	}
	bsAfter, err := repo.Get("bond-store")
	if err != nil || !strings.Contains(bsAfter.Body, "[[Mara|Clerk Mara]]") {
		t.Fatalf("expected [[Mara|Clerk Mara]] in bond-store body, got:\n%s", bsAfter.Body)
	}

	// 6. Patching frontmatter on mara preserves nested novel-crew `start:` block verbatim!
	newSum := "Auditing clerk from the mainland."
	patched, err := repo.PatchMeta("wiki/characters/mara.md", FrontmatterPatch{Summary: &newSum}, "")
	if err != nil {
		t.Fatalf("PatchMeta: %v", err)
	}
	if !strings.Contains(patched.Raw, "at: bond-store") || !strings.Contains(patched.Raw, "brother's boat") {
		t.Fatalf("expected nested start: block preserved, got:\n%s", patched.Raw)
	}

	// 7. Advisory lint catches broken link [[missing-page]]
	lint, err := repo.Lint()
	if err != nil {
		t.Fatalf("Lint: %v", err)
	}
	sawBroken := false
	for _, iss := range lint.Issues {
		if iss.Kind == "broken_link" && iss.Target == "missing-page" {
			sawBroken = true
		}
	}
	if !sawBroken {
		t.Fatalf("expected broken_link for missing-page, got %#v", lint.Issues)
	}
}
