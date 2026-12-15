package imggen

import (
	"regexp"
	"sort"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/docs"
)

// ConceptRef records one canonical Wiki/Doc page (and its content SHA-256) that fed a prompt render or run.
type ConceptRef struct {
	ID     string `json:"id"`
	Path   string `json:"path"`
	Title  string `json:"title,omitempty"`
	SHA256 string `json:"sha256"`
}

// StaleConceptInfo reports that a canonical Wiki/Doc page changed (or was deleted) since an image was generated.
type StaleConceptInfo struct {
	ID             string `json:"id"`
	Path           string `json:"path"`
	Title          string `json:"title,omitempty"`
	RecordedSHA256 string `json:"recordedSha256"`
	CurrentSHA256  string `json:"currentSha256,omitempty"`
	Missing        bool   `json:"missing,omitempty"`
}

var (
	reWikiLinkLabel = regexp.MustCompile(`\[\[[^\]|]+\|([^\]]+)\]\]`)
	reWikiLinkBare  = regexp.MustCompile(`\[\[([^\]]+)\]\]`)
	reMdLink        = regexp.MustCompile(`!?\[([^\]]*)\]\([^)]+\)`)
	reHeadingLine   = regexp.MustCompile(`^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$`)
	reBulletPrefix  = regexp.MustCompile(`^\s*[-*+]\s+`)
)

// ResolveConceptVars expands {{concept.*}} and {{concept.<id>.*}} placeholders across a PromptTemplate
// and user-supplied vars using the project's Wiki/Docs repo.
//
// Supported fields (bound via --concept or explicit <id>):
//   - title, summary, body (prompt-cleaned text), raw (markdown body), aliases, tags, id
//   - section.<heading-slug> (prompt-cleaned text under the matching Markdown heading)
func ResolveConceptVars(
	tmpl PromptTemplate,
	vars map[string]any,
	boundConcepts []string,
	docsRepo *docs.Repo,
) (mergedVars map[string]any, refs []ConceptRef, unresolved []string) {
	mergedVars = make(map[string]any, len(vars))
	for k, v := range vars {
		mergedVars[k] = v
	}
	if docsRepo == nil {
		return mergedVars, nil, nil
	}

	resolvedDocs := map[string]*docs.DocDetail{}
	refsByPath := map[string]ConceptRef{}
	unresolvedSet := map[string]bool{}

	lookupDoc := func(ref string) *docs.DocDetail {
		ref = strings.TrimSpace(ref)
		if ref == "" {
			return nil
		}
		if d, ok := resolvedDocs[ref]; ok {
			return d
		}
		d, err := docsRepo.Get(ref)
		if err != nil || d == nil {
			unresolvedSet[ref] = true
			resolvedDocs[ref] = nil
			return nil
		}
		resolvedDocs[ref] = d
		refsByPath[d.Path] = ConceptRef{
			ID:     d.ID,
			Path:   d.Path,
			Title:  d.Title,
			SHA256: d.SHA256,
		}
		return d
	}

	var primaryConcept *docs.DocDetail
	for _, bc := range boundConcepts {
		d := lookupDoc(bc)
		if d != nil && primaryConcept == nil {
			primaryConcept = d
		}
	}

	// Collect all placeholder tokens from template sections, negative prompt, and var string values.
	tokens := map[string]bool{}
	scanTokens := func(s string) {
		for _, m := range varPlaceholderRe.FindAllStringSubmatch(s, -1) {
			if len(m) >= 2 && strings.HasPrefix(m[1], "concept.") {
				tokens[m[1]] = true
			}
		}
	}
	for _, sec := range tmpl.Sections {
		scanTokens(sec.Text)
	}
	scanTokens(tmpl.NegativePrompt)
	for _, v := range mergedVars {
		if s, ok := v.(string); ok {
			scanTokens(s)
		}
	}

	resolveTokenValue := func(token string) (string, bool) {
		// Strip leading "concept."
		rest := strings.TrimPrefix(token, "concept.")
		parts := strings.Split(rest, ".")
		if len(parts) == 0 {
			return "", false
		}

		// Case 1: Bound concept shorthand: concept.title, concept.summary, concept.section.<slug>
		if isDirectConceptField(parts[0]) {
			if primaryConcept == nil {
				unresolvedSet["concept"] = true
				return "", false
			}
			return extractConceptField(primaryConcept, parts)
		}

		// Case 2: Explicit concept ID: concept.<id>.<field> or concept.<id>.section.<slug>
		if len(parts) >= 2 {
			targetID := parts[0]
			d := lookupDoc(targetID)
			if d == nil {
				return "", false
			}
			return extractConceptField(d, parts[1:])
		}
		return "", false
	}

	// Populate resolved concept values into mergedVars for RenderPrompt, and also expand inside string vars.
	resolvedValues := map[string]string{}
	for tok := range tokens {
		if val, ok := resolveTokenValue(tok); ok {
			mergedVars[tok] = val
			resolvedValues[tok] = val
		}
	}
	if len(resolvedValues) > 0 {
		for k, v := range mergedVars {
			s, ok := v.(string)
			if !ok || !strings.Contains(s, "{{") {
				continue
			}
			expanded := varPlaceholderRe.ReplaceAllStringFunc(s, func(m string) string {
				sub := varPlaceholderRe.FindStringSubmatch(m)
				if len(sub) < 2 {
					return m
				}
				if val, exists := resolvedValues[sub[1]]; exists {
					return val
				}
				return m
			})
			mergedVars[k] = expanded
		}
	}

	if len(refsByPath) > 0 {
		refs = make([]ConceptRef, 0, len(refsByPath))
		for _, r := range refsByPath {
			refs = append(refs, r)
		}
		sort.Slice(refs, func(i, j int) bool {
			return refs[i].Path < refs[j].Path
		})
	}
	if len(unresolvedSet) > 0 {
		unresolved = make([]string, 0, len(unresolvedSet))
		for k := range unresolvedSet {
			unresolved = append(unresolved, k)
		}
		sort.Strings(unresolved)
	}
	return mergedVars, refs, unresolved
}

// CheckConceptStaleness compares recorded ConceptRefs against current on-disk Wiki/Doc SHA-256 hashes.
func CheckConceptStaleness(refs []ConceptRef, docsRepo *docs.Repo) []StaleConceptInfo {
	if len(refs) == 0 || docsRepo == nil {
		return nil
	}
	var stale []StaleConceptInfo
	for _, ref := range refs {
		lookupKey := ref.Path
		if lookupKey == "" {
			lookupKey = ref.ID
		}
		if lookupKey == "" {
			continue
		}
		cur, err := docsRepo.Get(lookupKey)
		if err != nil && ref.ID != "" && lookupKey != ref.ID {
			cur, err = docsRepo.Get(ref.ID)
		}
		if err != nil || cur == nil {
			stale = append(stale, StaleConceptInfo{
				ID:             ref.ID,
				Path:           ref.Path,
				Title:          ref.Title,
				RecordedSHA256: ref.SHA256,
				Missing:        true,
			})
			continue
		}
		if ref.SHA256 != "" && cur.SHA256 != ref.SHA256 {
			title := cur.Title
			if title == "" {
				title = ref.Title
			}
			stale = append(stale, StaleConceptInfo{
				ID:             cur.ID,
				Path:           cur.Path,
				Title:          title,
				RecordedSHA256: ref.SHA256,
				CurrentSHA256:  cur.SHA256,
			})
		}
	}
	return stale
}

func isDirectConceptField(name string) bool {
	switch strings.ToLower(name) {
	case "id", "title", "summary", "body", "raw", "aliases", "tags", "type", "topic", "section":
		return true
	default:
		return false
	}
}

func extractConceptField(d *docs.DocDetail, parts []string) (string, bool) {
	if len(parts) == 0 {
		return "", false
	}
	field := strings.ToLower(parts[0])
	switch field {
	case "id":
		return d.ID, true
	case "title":
		return d.Title, true
	case "summary":
		return strings.TrimSpace(d.Summary), true
	case "type":
		return d.Type, true
	case "topic":
		return d.Topic, true
	case "aliases":
		return strings.Join(d.Aliases, ", "), true
	case "tags":
		return strings.Join(d.Tags, ", "), true
	case "raw":
		return strings.TrimSpace(d.Body), true
	case "body":
		return markdownToPromptText(d.Body), true
	case "section":
		if len(parts) < 2 {
			return "", false
		}
		slug := strings.ToLower(strings.Join(parts[1:], "."))
		sec := extractMarkdownSection(d.Body, slug)
		return markdownToPromptText(sec), true
	default:
		return "", false
	}
}

// extractMarkdownSection extracts the body beneath the first heading whose slug matches targetSlug,
// stopping at the next heading of the same or higher level.
func extractMarkdownSection(body, targetSlug string) string {
	lines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	inFence := false
	capturing := false
	captureLevel := 0
	var out []string

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			if capturing {
				out = append(out, line)
			}
			continue
		}
		if !inFence {
			if m := reHeadingLine.FindStringSubmatch(trimmed); m != nil {
				lvl := len(m[1])
				slug := docs.SlugifyHeading(m[2])
				if capturing {
					if lvl <= captureLevel {
						break
					}
					out = append(out, line)
					continue
				}
				if slug == targetSlug {
					capturing = true
					captureLevel = lvl
					continue
				}
			}
		}
		if capturing {
			out = append(out, line)
		}
	}
	return strings.TrimSpace(strings.Join(out, "\n"))
}

// markdownToPromptText converts Markdown prose into clean prompt-ready text without markup noise.
func markdownToPromptText(md string) string {
	lines := strings.Split(strings.ReplaceAll(md, "\r\n", "\n"), "\n")
	inFence := false
	var cleaned []string
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence || trimmed == "" {
			continue
		}
		if m := reHeadingLine.FindStringSubmatch(trimmed); m != nil {
			// Skip top-level H1 title duplicate; keep subheadings as compact clauses
			if len(m[1]) == 1 {
				continue
			}
			cleaned = append(cleaned, strings.TrimSpace(m[2])+":")
			continue
		}
		s := reBulletPrefix.ReplaceAllString(trimmed, "")
		s = reWikiLinkLabel.ReplaceAllString(s, "$1")
		s = reWikiLinkBare.ReplaceAllString(s, "$1")
		s = reMdLink.ReplaceAllString(s, "$1")
		s = strings.NewReplacer("**", "", "__", "", "~~", "", "`", "").Replace(s)
		s = strings.TrimSpace(s)
		if s != "" {
			cleaned = append(cleaned, s)
		}
	}
	return strings.Join(cleaned, " ")
}
