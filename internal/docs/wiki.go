package docs

import (
	"fmt"
	"path"
	"regexp"
	"sort"
	"strings"
	"unicode"
)

// ConceptIndexEntry is the compact canonical lookup record sent to the UI for instant
// alias resolution, hover previews, and concept link highlighting.
type ConceptIndexEntry struct {
	ID      string   `json:"id"`
	Path    string   `json:"path"`
	Title   string   `json:"title"`
	Type    string   `json:"type"`
	Topic   string   `json:"topic,omitempty"`
	Summary string   `json:"summary,omitempty"`
	Aliases []string `json:"aliases,omitempty"`
}

// Relation represents one typed outbound relationship from a document to another concept/page.
type Relation struct {
	Kind        string `json:"kind"` // related | contradicts | links_to | pov | place | present | starts_at | parent
	TargetPath  string `json:"targetPath,omitempty"`
	TargetID    string `json:"targetId,omitempty"`
	TargetTitle string `json:"targetTitle,omitempty"`
	TargetType  string `json:"targetType,omitempty"`
	Raw         string `json:"raw"`
	Resolved    bool   `json:"resolved"`
}

// InboundRelation represents one typed inbound relationship from another page into this page.
type InboundRelation struct {
	SourcePath  string `json:"sourcePath"`
	SourceID    string `json:"sourceId,omitempty"`
	SourceTitle string `json:"sourceTitle"`
	SourceType  string `json:"sourceType"`
	Kind        string `json:"kind"` // links_to | related | contradicts | pov | place | present | starts_at | parent
	Label       string `json:"label,omitempty"`
}

// UnlinkedMention flags another page mentioning this concept's title or alias without linking yet.
type UnlinkedMention struct {
	SourcePath  string `json:"sourcePath"`
	SourceTitle string `json:"sourceTitle"`
	SourceType  string `json:"sourceType"`
	MatchedTerm string `json:"matchedTerm"`
	Snippet     string `json:"snippet"`
}

// LintIssue describes one wiki health finding (advisory by default, or gating under `studio doc lint --strict`).
type LintIssue struct {
	Kind     string `json:"kind"`     // broken_link | duplicate_id | duplicate_alias | missing_frontmatter | missing_topic | missing_summary | taxonomy_type | taxonomy_tag | taxonomy_topic | orphan
	Severity string `json:"severity"` // warning | info
	Path     string `json:"path"`
	Title    string `json:"title,omitempty"`
	Message  string `json:"message"`
	Target   string `json:"target,omitempty"`
}

// LintReport aggregates all advisory wiki health checks.
type LintReport struct {
	TotalIssues int         `json:"totalIssues"`
	Warnings    int         `json:"warnings"`
	Infos       int         `json:"infos"`
	Issues      []LintIssue `json:"issues"`
}

type conceptResolver struct {
	byPath  map[string]*cachedDoc
	bySlug  map[string]*cachedDoc
	byID    map[string][]*cachedDoc
	byTitle map[string][]*cachedDoc
	byAlias map[string][]*cachedDoc
	byBase  map[string][]*cachedDoc
}

func newConceptResolver(items []*cachedDoc) *conceptResolver {
	r := &conceptResolver{
		byPath:  make(map[string]*cachedDoc, len(items)),
		bySlug:  make(map[string]*cachedDoc, len(items)),
		byID:    make(map[string][]*cachedDoc, len(items)),
		byTitle: make(map[string][]*cachedDoc, len(items)),
		byAlias: make(map[string][]*cachedDoc, len(items)),
		byBase:  make(map[string][]*cachedDoc, len(items)),
	}
	for _, it := range items {
		r.byPath[strings.ToLower(it.relPath)] = it
		r.bySlug[strings.ToLower(it.summary.Slug)] = it
		if it.summary.ID != "" {
			k := strings.ToLower(it.summary.ID)
			r.byID[k] = append(r.byID[k], it)
		}
		if it.summary.Title != "" {
			k := strings.ToLower(strings.TrimSpace(it.summary.Title))
			r.byTitle[k] = append(r.byTitle[k], it)
		}
		for _, a := range it.summary.Aliases {
			k := strings.ToLower(strings.TrimSpace(a))
			if k != "" {
				r.byAlias[k] = append(r.byAlias[k], it)
			}
		}
		base := strings.ToLower(strings.TrimSuffix(path.Base(it.relPath), ".md"))
		r.byBase[base] = append(r.byBase[base], it)
	}
	return r
}

func (r *conceptResolver) resolve(rawTarget string) *cachedDoc {
	t := strings.TrimSpace(rawTarget)
	if t == "" {
		return nil
	}
	t = strings.TrimPrefix(t, "concept:")
	t = strings.TrimPrefix(t, "doc:")
	if idx := strings.IndexByte(t, '#'); idx >= 0 {
		t = strings.TrimSpace(t[:idx])
	}
	if t == "" {
		return nil
	}
	lt := strings.ToLower(strings.TrimPrefix(t, "/"))

	if d, ok := r.byPath[lt]; ok {
		return d
	}
	if d, ok := r.byPath[lt+".md"]; ok {
		return d
	}
	if d, ok := r.bySlug[lt]; ok {
		return d
	}
	if d, ok := r.bySlug[strings.TrimSuffix(lt, ".md")]; ok {
		return d
	}
	slugTok := normalizeSlugToken(strings.TrimSuffix(lt, ".md"))
	if cands := r.byID[slugTok]; len(cands) > 0 {
		return preferWikiDoc(cands)
	}
	if cands := r.byTitle[lt]; len(cands) > 0 {
		return preferWikiDoc(cands)
	}
	if cands := r.byAlias[lt]; len(cands) > 0 {
		return preferWikiDoc(cands)
	}
	base := strings.TrimSuffix(path.Base(lt), ".md")
	if cands := r.byBase[base]; len(cands) == 1 {
		return cands[0]
	}
	return nil
}

func preferWikiDoc(cands []*cachedDoc) *cachedDoc {
	for _, c := range cands {
		if strings.HasPrefix(c.relPath, "wiki/") {
			return c
		}
	}
	return cands[0]
}

func buildConceptIndex(items []*cachedDoc) []ConceptIndexEntry {
	out := make([]ConceptIndexEntry, 0, len(items))
	for _, it := range items {
		out = append(out, ConceptIndexEntry{
			ID:      it.summary.ID,
			Path:    it.relPath,
			Title:   it.summary.Title,
			Type:    it.summary.Type,
			Topic:   it.summary.Topic,
			Summary: it.summary.Summary,
			Aliases: it.summary.Aliases,
		})
	}
	return out
}

func computeRelationsGraph(items []*cachedDoc, resolver *conceptResolver) (outbound map[string][]Relation, inbound map[string][]InboundRelation, backlinks map[string][]Backlink) {
	outbound = make(map[string][]Relation, len(items))
	inbound = make(map[string][]InboundRelation, len(items))
	backlinks = make(map[string][]Backlink, len(items))

	for _, src := range items {
		seenOut := map[string]bool{}
		seenBL := map[string]bool{}

		addRel := func(kind, rawTarget, label string) {
			rawTarget = strings.TrimSpace(rawTarget)
			if rawTarget == "" {
				return
			}
			dest := resolver.resolve(rawTarget)
			if dest != nil && dest.relPath == src.relPath {
				return
			}
			key := kind + "|" + rawTarget
			if dest != nil {
				key = kind + "|" + dest.relPath
			}
			if seenOut[key] {
				return
			}
			seenOut[key] = true

			rel := Relation{
				Kind:     kind,
				Raw:      rawTarget,
				Resolved: dest != nil,
			}
			if dest != nil {
				rel.TargetPath = dest.relPath
				rel.TargetID = dest.summary.ID
				rel.TargetTitle = dest.summary.Title
				rel.TargetType = dest.summary.Type

				inbound[dest.relPath] = append(inbound[dest.relPath], InboundRelation{
					SourcePath:  src.relPath,
					SourceID:    src.summary.ID,
					SourceTitle: src.summary.Title,
					SourceType:  src.summary.Type,
					Kind:        kind,
					Label:       label,
				})
				if !seenBL[dest.relPath] {
					seenBL[dest.relPath] = true
					backlinks[dest.relPath] = append(backlinks[dest.relPath], Backlink{
						Path:  src.relPath,
						Title: src.summary.Title,
						Type:  src.summary.Type,
						Label: label,
					})
				}
			}
			outbound[src.relPath] = append(outbound[src.relPath], rel)
		}

		// 1. Explicit frontmatter relations
		for _, r := range src.fm.Related {
			addRel("related", r, "")
		}
		for _, c := range src.fm.Contradicts {
			addRel("contradicts", c, "")
		}
		// 2. Structured story/entity frontmatter refs (novel-crew compatible)
		for _, sr := range src.fm.StoryRefs {
			addRel(sr.Kind, sr.Target, "")
		}
		// 3. Inline markdown & wikilinks
		for _, l := range src.links {
			if l.Kind != "doc" {
				continue
			}
			addRel("links_to", l.Target, l.Label)
		}
	}

	for k := range inbound {
		sort.Slice(inbound[k], func(i, j int) bool {
			if inbound[k][i].Kind != inbound[k][j].Kind {
				return inbound[k][i].Kind < inbound[k][j].Kind
			}
			return inbound[k][i].SourcePath < inbound[k][j].SourcePath
		})
	}
	for k := range backlinks {
		sort.Slice(backlinks[k], func(i, j int) bool {
			return backlinks[k][i].Path < backlinks[k][j].Path
		})
	}
	return outbound, inbound, backlinks
}

var unlinkedMentionStopTerms = map[string]bool{
	"readme": true, "index": true, "overview": true, "notes": true, "note": true,
	"style": true, "timeline": true, "outline": true, "spec": true, "design": true,
	"guide": true, "agents": true, "license": true, "changelog": true, "todo": true,
}

func computeUnlinkedMentions(target *cachedDoc, items []*cachedDoc, inbound []InboundRelation) []UnlinkedMention {
	// Collect candidate terms (title + aliases) that are specific enough to avoid noisy matches.
	var terms []string
	seenTerm := map[string]bool{}
	addTerm := func(s string) {
		s = strings.TrimSpace(s)
		lower := strings.ToLower(s)
		if len([]rune(s)) < 3 || unlinkedMentionStopTerms[lower] || seenTerm[lower] {
			return
		}
		seenTerm[lower] = true
		terms = append(terms, s)
	}
	addTerm(target.summary.Title)
	for _, a := range target.summary.Aliases {
		addTerm(a)
	}
	if len(terms) == 0 {
		return nil
	}
	// Match longer terms first
	sort.Slice(terms, func(i, j int) bool { return len(terms[i]) > len(terms[j]) })

	alreadyLinked := map[string]bool{target.relPath: true}
	for _, in := range inbound {
		alreadyLinked[in.SourcePath] = true
	}

	var out []UnlinkedMention
	for _, src := range items {
		if alreadyLinked[src.relPath] {
			continue
		}
		plain := stripCodeAndLinks(src.body)
		for _, term := range terms {
			if idx := findWholeWordCI(plain, term); idx >= 0 {
				out = append(out, UnlinkedMention{
					SourcePath:  src.relPath,
					SourceTitle: src.summary.Title,
					SourceType:  src.summary.Type,
					MatchedTerm: term,
					Snippet:     extractSnippet(plain, idx, 140),
				})
				break
			}
		}
		if len(out) >= 20 {
			break
		}
	}
	return out
}

func stripCodeAndLinks(body string) string {
	lines := strings.Split(body, "\n")
	var kept []string
	inFence := false
	fenceChar := byte(0)
	fenceLen := 0
	for _, line := range lines {
		t := strings.TrimSpace(line)
		if isFenceToggle(t, &inFence, &fenceChar, &fenceLen) {
			continue
		}
		if inFence {
			continue
		}
		clean := reInlineCode.ReplaceAllString(line, " ")
		clean = reWikiLink.ReplaceAllString(clean, " ")
		clean = reMDLink.ReplaceAllString(clean, " ")
		kept = append(kept, clean)
	}
	return strings.Join(kept, "\n")
}

func findWholeWordCI(haystack, needle string) int {
	hLower := strings.ToLower(haystack)
	nLower := strings.ToLower(needle)
	offset := 0
	for {
		idx := strings.Index(hLower[offset:], nLower)
		if idx < 0 {
			return -1
		}
		abs := offset + idx
		end := abs + len(nLower)
		leftOK := abs == 0 || !isWordCharByte(hLower, abs-1)
		rightOK := end >= len(hLower) || !isWordCharByte(hLower, end)
		if leftOK && rightOK {
			return abs
		}
		offset = abs + 1
	}
}

func isWordCharByte(s string, idx int) bool {
	if idx < 0 || idx >= len(s) {
		return false
	}
	r := rune(s[idx])
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_'
}

// replaceFirstUnlinkedMention wraps the first prose occurrence of matchedTerm outside
// frontmatter, fenced code blocks, inline code, and existing links with a wikilink.
func replaceFirstUnlinkedMention(raw, targetTitle, matchedTerm string) (string, bool) {
	parsed := ParseFrontmatter(raw)
	linkText := fmt.Sprintf("[[%s]]", targetTitle)
	if !strings.EqualFold(strings.TrimSpace(targetTitle), strings.TrimSpace(matchedTerm)) {
		linkText = fmt.Sprintf("[[%s|%s]]", targetTitle, matchedTerm)
	}

	reSkip := regexp.MustCompile("(`[^`]*`|\\[\\[[^\\]]+\\]\\]|!?\\[[^\\]]*\\]\\([^)]+\\))")
	lines := strings.Split(strings.ReplaceAll(parsed.Body, "\r\n", "\n"), "\n")
	inFence := false
	fenceChar := byte(0)
	fenceLen := 0
	replaced := false

	for i, line := range lines {
		t := strings.TrimSpace(line)
		if isFenceToggle(t, &inFence, &fenceChar, &fenceLen) {
			continue
		}
		if inFence || strings.HasPrefix(t, "#") {
			continue
		}
		// Scan non-skipped spans in this line
		locs := reSkip.FindAllStringIndex(line, -1)
		cursor := 0
		var rebuilt strings.Builder
		for _, loc := range locs {
			seg := line[cursor:loc[0]]
			if !replaced {
				if idx := findWholeWordCI(seg, matchedTerm); idx >= 0 {
					rebuilt.WriteString(seg[:idx])
					rebuilt.WriteString(linkText)
					rebuilt.WriteString(seg[idx+len(matchedTerm):])
					replaced = true
				} else {
					rebuilt.WriteString(seg)
				}
			} else {
				rebuilt.WriteString(seg)
			}
			rebuilt.WriteString(line[loc[0]:loc[1]])
			cursor = loc[1]
		}
		tail := line[cursor:]
		if !replaced {
			if idx := findWholeWordCI(tail, matchedTerm); idx >= 0 {
				rebuilt.WriteString(tail[:idx])
				rebuilt.WriteString(linkText)
				rebuilt.WriteString(tail[idx+len(matchedTerm):])
				replaced = true
			} else {
				rebuilt.WriteString(tail)
			}
		} else {
			rebuilt.WriteString(tail)
		}
		if replaced {
			lines[i] = rebuilt.String()
			break
		}
	}

	if !replaced {
		return raw, false
	}

	newBody := strings.Join(lines, "\n")
	if !parsed.HasFrontmatter {
		return newBody, true
	}
	return "---\n" + parsed.RawBlock + "\n---\n\n" + newBody, true
}

func computeWikiLint(items []*cachedDoc, tax *Taxonomy, outbound map[string][]Relation, inbound map[string][]InboundRelation) LintReport {
	issues := make([]LintIssue, 0)

	// 1. Duplicate explicit IDs and alias collisions
	explicitIDs := map[string][]*cachedDoc{}
	aliasOwners := map[string][]*cachedDoc{}
	for _, it := range items {
		if it.fm.ID != "" {
			explicitIDs[it.fm.ID] = append(explicitIDs[it.fm.ID], it)
		}
		for _, a := range it.summary.Aliases {
			k := strings.ToLower(strings.TrimSpace(a))
			if k != "" {
				aliasOwners[k] = append(aliasOwners[k], it)
			}
		}
	}
	for id, docs := range explicitIDs {
		if len(docs) > 1 {
			paths := make([]string, 0, len(docs))
			for _, d := range docs {
				paths = append(paths, d.relPath)
			}
			for _, d := range docs {
				issues = append(issues, LintIssue{
					Kind:     "duplicate_id",
					Severity: "warning",
					Path:     d.relPath,
					Title:    d.summary.Title,
					Message:  fmt.Sprintf("Duplicate canonical id %q shared across: %s", id, strings.Join(paths, ", ")),
					Target:   id,
				})
			}
		}
	}
	for alias, docs := range aliasOwners {
		if len(docs) > 1 {
			paths := make([]string, 0, len(docs))
			for _, d := range docs {
				paths = append(paths, d.relPath)
			}
			issues = append(issues, LintIssue{
				Kind:     "duplicate_alias",
				Severity: "warning",
				Path:     docs[0].relPath,
				Title:    docs[0].summary.Title,
				Message:  fmt.Sprintf("Alias %q is claimed by multiple pages: %s", alias, strings.Join(paths, ", ")),
				Target:   alias,
			})
		}
	}

	// 2. Taxonomy integrity checks (missing or cyclic topic parents)
	if tax != nil && len(tax.Topics) > 0 {
		topicSet := make(map[string]TaxonomyTopic, len(tax.Topics))
		for _, top := range tax.Topics {
			if top.Name != "" {
				topicSet[top.Name] = top
			}
		}
		for _, top := range tax.Topics {
			if top.Parent == "" {
				continue
			}
			if _, ok := topicSet[top.Parent]; !ok {
				issues = append(issues, LintIssue{
					Kind:     "taxonomy_topic",
					Severity: "warning",
					Path:     tax.Path,
					Title:    top.Name,
					Message:  fmt.Sprintf("Topic %q declares unknown parent %q", top.Name, top.Parent),
					Target:   top.Parent,
				})
				continue
			}
			seen := map[string]bool{top.Name: true}
			cur := top.Parent
			for cur != "" {
				if seen[cur] {
					issues = append(issues, LintIssue{
						Kind:     "taxonomy_topic",
						Severity: "warning",
						Path:     tax.Path,
						Title:    top.Name,
						Message:  fmt.Sprintf("Topic %q has a cyclic parent chain through %q", top.Name, cur),
						Target:   cur,
					})
					break
				}
				seen[cur] = true
				cur = topicSet[cur].Parent
			}
		}
	}

	// 3. Per-doc checks: broken links, wiki hygiene, taxonomy alignment, orphans (for wiki/ pages)
	for _, it := range items {
		for _, rel := range outbound[it.relPath] {
			if !rel.Resolved {
				issues = append(issues, LintIssue{
					Kind:     "broken_link",
					Severity: "warning",
					Path:     it.relPath,
					Title:    it.summary.Title,
					Message:  fmt.Sprintf("Unresolved %s reference: %q", rel.Kind, rel.Raw),
					Target:   rel.Raw,
				})
			}
		}

		isWikiPage := strings.HasPrefix(it.relPath, "wiki/")
		if isWikiPage {
			if !it.hasFrontmatter {
				issues = append(issues, LintIssue{
					Kind:     "missing_frontmatter",
					Severity: "warning",
					Path:     it.relPath,
					Title:    it.summary.Title,
					Message:  "Wiki page is missing YAML frontmatter (add id, title, type, topic, summary)",
				})
			} else {
				if tax != nil && len(tax.Topics) > 0 && it.fm.Topic == "" {
					issues = append(issues, LintIssue{
						Kind:     "missing_topic",
						Severity: "info",
						Path:     it.relPath,
						Title:    it.summary.Title,
						Message:  fmt.Sprintf("Wiki page has no topic assigned (see %s)", tax.Path),
					})
				}
				if strings.TrimSpace(it.fm.Summary) == "" {
					issues = append(issues, LintIssue{
						Kind:     "missing_summary",
						Severity: "info",
						Path:     it.relPath,
						Title:    it.summary.Title,
						Message:  "Wiki page has no frontmatter summary (used in hover tooltips and indexes)",
					})
				}
			}
		}
		if tax != nil && (isWikiPage || it.hasFrontmatter) {
			if it.fm.Type != "" && !tax.hasType(it.fm.Type) {
				issues = append(issues, LintIssue{
					Kind:     "taxonomy_type",
					Severity: "info",
					Path:     it.relPath,
					Title:    it.summary.Title,
					Message:  fmt.Sprintf("Type %q is not listed in %s", it.fm.Type, tax.Path),
					Target:   it.fm.Type,
				})
			}
			if it.fm.Topic != "" && !tax.hasTopic(it.fm.Topic) {
				issues = append(issues, LintIssue{
					Kind:     "taxonomy_topic",
					Severity: "info",
					Path:     it.relPath,
					Title:    it.summary.Title,
					Message:  fmt.Sprintf("Topic %q is not listed in %s", it.fm.Topic, tax.Path),
					Target:   it.fm.Topic,
				})
			}
			for _, tg := range it.summary.Tags {
				if !tax.hasTag(tg) {
					issues = append(issues, LintIssue{
						Kind:     "taxonomy_tag",
						Severity: "info",
						Path:     it.relPath,
						Title:    it.summary.Title,
						Message:  fmt.Sprintf("Tag %q is not listed in %s", tg, tax.Path),
						Target:   tg,
					})
				}
			}
		}

		if isWikiPage && len(inbound[it.relPath]) == 0 && !it.summary.Pinned && !tax.isTopicOverview(it.relPath) {
			issues = append(issues, LintIssue{
				Kind:     "orphan",
				Severity: "info",
				Path:     it.relPath,
				Title:    it.summary.Title,
				Message:  "Wiki page has no inbound links yet",
			})
		}
	}

	sort.Slice(issues, func(i, j int) bool {
		if issues[i].Severity != issues[j].Severity {
			return issues[i].Severity == "warning"
		}
		if issues[i].Path != issues[j].Path {
			return issues[i].Path < issues[j].Path
		}
		return issues[i].Kind < issues[j].Kind
	})

	rep := LintReport{
		TotalIssues: len(issues),
		Issues:      issues,
	}
	for _, iss := range issues {
		if iss.Severity == "warning" {
			rep.Warnings++
		} else {
			rep.Infos++
		}
	}
	return rep
}
