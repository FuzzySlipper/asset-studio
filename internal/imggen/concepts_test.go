package imggen

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/docs"
)

func TestResolveConceptVarsAndStaleness(t *testing.T) {
	tmp := t.TempDir()
	charDir := filepath.Join(tmp, "wiki", "characters")
	if err := os.MkdirAll(charDir, 0o755); err != nil {
		t.Fatal(err)
	}
	maraPath := filepath.Join(charDir, "mara.md")
	initialMD := `---
id: mara
title: Mara Solis
type: character
aliases: [The Ledger Clerk]
tags: [cast, harbor]
summary: Weathered customs clerk with a salt-stained wool coat.
---

# Mara Solis

Canonical profile for Mara.

## Appearance

Dark braided hair, brass spectacles, patched oilskin satchel, holding a [[salt-ledger|Salt Ledger]].

## Personality

Methodical and guarded.
`
	if err := os.WriteFile(maraPath, []byte(initialMD), 0o644); err != nil {
		t.Fatal(err)
	}

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "novel",
		RootDir: tmp,
	}
	docsRepo := docs.NewRepo(cfg)

	// 1. Bound concept shorthand ({{concept.title}}, {{concept.section.appearance}})
	tmpl := PromptTemplate{
		Joiner: ", ",
		Sections: []PromptSection{
			{ID: "style", Role: "generic", Text: "painterly gouache portrait"},
			{ID: "subject", Role: "variable", Text: "{{concept.title}}, {{concept.section.appearance}}"},
			{ID: "extra", Role: "variable", Text: "{{brief}}"},
		},
	}
	merged, refs, unresolved := ResolveConceptVars(
		tmpl,
		map[string]any{"brief": "inspired by {{concept.mara.summary}}"},
		[]string{"The Ledger Clerk"}, // resolved by alias!
		docsRepo,
	)
	if len(unresolved) != 0 {
		t.Fatalf("unexpected unresolved concepts: %v", unresolved)
	}
	if len(refs) != 1 || refs[0].ID != "mara" || refs[0].Path != "wiki/characters/mara.md" || refs[0].SHA256 == "" {
		t.Fatalf("unexpected concept refs: %#v", refs)
	}

	full, _, _, missing := RenderPrompt(tmpl, merged)
	if len(missing) != 0 {
		t.Fatalf("unexpected missing vars: %v", missing)
	}
	if !strings.Contains(full, "Mara Solis") {
		t.Fatalf("expected title in prompt, got: %q", full)
	}
	if !strings.Contains(full, "brass spectacles") || !strings.Contains(full, "Salt Ledger") {
		t.Fatalf("expected appearance section with cleaned wikilink in prompt, got: %q", full)
	}
	if strings.Contains(full, "Methodical and guarded") {
		t.Fatalf("should not leak Personality section into Appearance: %q", full)
	}
	if !strings.Contains(full, "salt-stained wool coat") {
		t.Fatalf("expected explicit {{concept.mara.summary}} expanded inside var, got: %q", full)
	}

	// 2. Fresh staleness check -> clean
	if stale := CheckConceptStaleness(refs, docsRepo); len(stale) != 0 {
		t.Fatalf("expected no stale concepts before edit, got %#v", stale)
	}

	// 3. Edit Mara's canonical page -> staleness check flags changed SHA
	editedMD := strings.Replace(initialMD, "brass spectacles", "silver spectacles", 1)
	if err := os.WriteFile(maraPath, []byte(editedMD), 0o644); err != nil {
		t.Fatal(err)
	}
	stale := CheckConceptStaleness(refs, docsRepo)
	if len(stale) != 1 || stale[0].ID != "mara" || stale[0].Missing || stale[0].CurrentSHA256 == stale[0].RecordedSHA256 {
		t.Fatalf("expected mara to be flagged stale, got %#v", stale)
	}
}
