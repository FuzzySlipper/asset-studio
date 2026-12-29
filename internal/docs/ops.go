package docs

import (
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
)

var (
	ErrSectionNotFound = errors.New("section heading not found")
	ErrFindNotFound    = errors.New("find text not found in document body")
)

// GrepOptions scopes and tunes passage-level search across project docs and wiki pages.
type GrepOptions struct {
	Pattern       string
	Regex         bool
	CaseSensitive bool
	Context       int
	Limit         int
	PerFile       int
	Path          string // single page (path, canonical id, or alias)
	Folder        string // folder prefix, e.g. "wiki/characters"
	Topic         string // topic slug (automatically includes descendant subtopics)
}

// GrepMatch represents one matching line with surrounding context and its enclosing heading.
type GrepMatch struct {
	Path        string   `json:"path"`
	Title       string   `json:"title"`
	Type        string   `json:"type"`
	Topic       string   `json:"topic,omitempty"`
	Line        int      `json:"line"`
	Heading     string   `json:"heading,omitempty"`
	HeadingText string   `json:"headingText,omitempty"`
	HeadingSlug string   `json:"headingSlug,omitempty"`
	Text        string   `json:"text"`
	Before      []string `json:"before,omitempty"`
	After       []string `json:"after,omitempty"`
}

// GrepResult aggregates passage-level grep matches across scoped pages.
type GrepResult struct {
	Pattern    string      `json:"pattern"`
	Regex      bool        `json:"regex"`
	Scope      string      `json:"scope,omitempty"`
	TotalFiles int         `json:"totalFiles"`
	Matches    []GrepMatch `json:"matches"`
	Truncated  bool        `json:"truncated,omitempty"`
}

// SectionResult holds one extracted heading section from a Markdown document.
type SectionResult struct {
	Path      string `json:"path"`
	ID        string `json:"id,omitempty"`
	Title     string `json:"title"`
	Heading   string `json:"heading"`
	Slug      string `json:"slug"`
	Level     int    `json:"level"`
	StartLine int    `json:"startLine"`
	EndLine   int    `json:"endLine"`
	Content   string `json:"content"`
	SHA256    string `json:"sha256"`
}

// EditDocRequest replaces an exact occurrence of Find with Replace in a document's body.
type EditDocRequest struct {
	Path           string `json:"path"`
	Find           string `json:"find"`
	Replace        string `json:"replace"`
	Occurrence     int    `json:"occurrence,omitempty"`
	ExpectedSHA256 string `json:"expectedSha256,omitempty"`
}

// Grep searches Markdown bodies for matching lines with context and enclosing heading breadcrumbs.
func (r *Repo) Grep(opts GrepOptions) (GrepResult, error) {
	if !r.Enabled() {
		return GrepResult{Pattern: opts.Pattern, Regex: opts.Regex, Matches: []GrepMatch{}}, nil
	}
	if opts.Pattern == "" {
		return GrepResult{}, fmt.Errorf("grep pattern is required")
	}

	ctxLines := opts.Context
	if ctxLines < 0 {
		ctxLines = 0
	}
	if ctxLines > 20 {
		ctxLines = 20
	}
	limit := opts.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}
	perFile := opts.PerFile
	if perFile <= 0 {
		perFile = 10
	}
	if perFile > 200 {
		perFile = 200
	}

	var re *regexp.Regexp
	var err error
	if opts.Regex {
		pat := opts.Pattern
		if !opts.CaseSensitive {
			pat = "(?i)" + pat
		}
		re, err = regexp.Compile(pat)
		if err != nil {
			return GrepResult{}, fmt.Errorf("invalid regex %q: %w", opts.Pattern, err)
		}
	}

	items, resolver, _, _, _, tax, err := r.scanGraph(false)
	if err != nil {
		return GrepResult{}, err
	}

	scopeLabel := ""
	var candidates []*cachedDoc

	if p := strings.TrimSpace(opts.Path); p != "" {
		scopeLabel = "path:" + p
		doc := resolver.resolve(p)
		if doc == nil {
			return GrepResult{}, ErrNotFound
		}
		candidates = []*cachedDoc{doc}
	} else {
		wantFolder := strings.Trim(strings.ReplaceAll(strings.TrimSpace(opts.Folder), "\\", "/"), "/")
		wantTopic := normalizeSlugToken(opts.Topic)
		var topicSet map[string]bool
		if wantTopic != "" && wantTopic != "all" {
			topicSet = tax.SubtreeTopics(wantTopic)
			scopeLabel = "topic:" + wantTopic
		}
		if wantFolder != "" {
			if scopeLabel != "" {
				scopeLabel += " "
			}
			scopeLabel += "folder:" + wantFolder
		}
		for _, it := range items {
			if wantFolder != "" {
				if wantFolder == "(root)" {
					if it.summary.Folder != "" {
						continue
					}
				} else if it.summary.Folder != wantFolder && !strings.HasPrefix(it.summary.Folder, wantFolder+"/") {
					continue
				}
			}
			if len(topicSet) > 0 && !topicSet[it.summary.Topic] {
				continue
			}
			candidates = append(candidates, it)
		}
	}

	patLower := strings.ToLower(opts.Pattern)
	matchesLine := func(line string) bool {
		if re != nil {
			return re.MatchString(line)
		}
		if opts.CaseSensitive {
			return strings.Contains(line, opts.Pattern)
		}
		return strings.Contains(strings.ToLower(line), patLower)
	}

	matches := make([]GrepMatch, 0)
	truncated := false

	for _, doc := range candidates {
		if len(matches) >= limit {
			truncated = true
			break
		}
		parsed := ParseFrontmatter(doc.raw)
		lines := strings.Split(parsed.Body, "\n")

		type hEntry struct {
			level int
			text  string
			slug  string
		}
		var hStack []hEntry
		slugCounts := map[string]int{}
		inFence := false
		fenceChar := byte(0)
		fenceLen := 0
		fileMatches := 0

		for idx, line := range lines {
			trimmed := strings.TrimSpace(line)
			toggled := isFenceToggle(trimmed, &inFence, &fenceChar, &fenceLen)
			if !toggled && !inFence {
				if m := reHeadingLine.FindStringSubmatch(trimmed); len(m) == 3 {
					level := len(m[1])
					hText := stripInlineMarkdown(m[2])
					baseSlug := SlugifyHeading(hText)
					cnt := slugCounts[baseSlug]
					slugCounts[baseSlug] = cnt + 1
					slug := baseSlug
					if cnt > 0 {
						slug = baseSlug + "-" + itoa(cnt)
					}
					for len(hStack) > 0 && hStack[len(hStack)-1].level >= level {
						hStack = hStack[:len(hStack)-1]
					}
					hStack = append(hStack, hEntry{level: level, text: hText, slug: slug})
				}
			}

			if !matchesLine(line) {
				continue
			}
			if fileMatches >= perFile {
				truncated = true
				break
			}
			if len(matches) >= limit {
				truncated = true
				break
			}

			var before, after []string
			if ctxLines > 0 {
				start := idx - ctxLines
				if start < 0 {
					start = 0
				}
				if start < idx {
					before = append(before, lines[start:idx]...)
				}
				end := idx + 1 + ctxLines
				if end > len(lines) {
					end = len(lines)
				}
				if idx+1 < end {
					after = append(after, lines[idx+1:end]...)
				}
			}

			var breadcrumb, leafText, leafSlug string
			if len(hStack) > 0 {
				parts := make([]string, len(hStack))
				for i, h := range hStack {
					parts[i] = h.text
				}
				breadcrumb = strings.Join(parts, " > ")
				leafText = hStack[len(hStack)-1].text
				leafSlug = hStack[len(hStack)-1].slug
			}

			matches = append(matches, GrepMatch{
				Path:        doc.relPath,
				Title:       doc.summary.Title,
				Type:        doc.summary.Type,
				Topic:       doc.summary.Topic,
				Line:        parsed.BodyStartLine + idx,
				Heading:     breadcrumb,
				HeadingText: leafText,
				HeadingSlug: leafSlug,
				Text:        line,
				Before:      before,
				After:       after,
			})
			fileMatches++
		}
	}

	return GrepResult{
		Pattern:    opts.Pattern,
		Regex:      opts.Regex,
		Scope:      scopeLabel,
		TotalFiles: len(candidates),
		Matches:    matches,
		Truncated:  truncated,
	}, nil
}

// GetSection extracts a single heading and its body (up to the next heading of equal or higher level).
func (r *Repo) GetSection(pathOrRef, sectionQuery string) (*SectionResult, error) {
	detail, err := r.Get(pathOrRef)
	if err != nil {
		return nil, err
	}
	return ExtractSection(detail, sectionQuery)
}

// ExtractSection extracts a single heading section from a loaded DocDetail.
func ExtractSection(detail *DocDetail, sectionQuery string) (*SectionResult, error) {
	q := strings.TrimSpace(sectionQuery)
	if q == "" {
		return nil, fmt.Errorf("%w: section heading is required", ErrSectionNotFound)
	}
	// Accept grep breadcrumbs like "Title > Subsection" by checking the leaf segment as well.
	leafQ := q
	if idx := strings.LastIndex(q, ">"); idx >= 0 {
		if tail := strings.TrimSpace(q[idx+1:]); tail != "" {
			leafQ = tail
		}
	}
	qLower := strings.ToLower(q)
	leafLower := strings.ToLower(leafQ)
	qSlug := SlugifyHeading(leafQ)

	parsed := ParseFrontmatter(detail.Raw)
	lines := strings.Split(parsed.Body, "\n")

	type foundHeading struct {
		idx   int
		level int
		text  string
		slug  string
	}
	var all []foundHeading
	slugCounts := map[string]int{}
	inFence := false
	fenceChar := byte(0)
	fenceLen := 0

	for idx, line := range lines {
		trimmed := strings.TrimSpace(line)
		if isFenceToggle(trimmed, &inFence, &fenceChar, &fenceLen) {
			continue
		}
		if inFence {
			continue
		}
		if m := reHeadingLine.FindStringSubmatch(trimmed); len(m) == 3 {
			level := len(m[1])
			hText := stripInlineMarkdown(m[2])
			baseSlug := SlugifyHeading(hText)
			cnt := slugCounts[baseSlug]
			slugCounts[baseSlug] = cnt + 1
			slug := baseSlug
			if cnt > 0 {
				slug = baseSlug + "-" + itoa(cnt)
			}
			all = append(all, foundHeading{idx: idx, level: level, text: hText, slug: slug})
		}
	}

	matchPos := -1
	for i, h := range all {
		hl := strings.ToLower(h.text)
		if hl == qLower || hl == leafLower || h.slug == qLower || h.slug == leafLower || h.slug == qSlug {
			matchPos = i
			break
		}
	}
	if matchPos == -1 {
		// Secondary fallback: case-insensitive substring match when unambiguous.
		var partial []int
		for i, h := range all {
			if strings.Contains(strings.ToLower(h.text), leafLower) {
				partial = append(partial, i)
			}
		}
		if len(partial) == 1 {
			matchPos = partial[0]
		}
	}

	if matchPos == -1 {
		avail := make([]string, 0, len(all))
		for _, h := range all {
			avail = append(avail, h.text)
		}
		if len(avail) == 0 {
			return nil, fmt.Errorf("%w: %q (document %s has no headings)", ErrSectionNotFound, sectionQuery, detail.Path)
		}
		return nil, fmt.Errorf("%w: %q in %s (available: %s)", ErrSectionNotFound, sectionQuery, detail.Path, strings.Join(avail, ", "))
	}

	target := all[matchPos]
	endIdx := len(lines)
	for i := matchPos + 1; i < len(all); i++ {
		if all[i].level <= target.level {
			endIdx = all[i].idx
			break
		}
	}
	// Trim trailing blank lines inside the extracted section.
	for endIdx > target.idx+1 && strings.TrimSpace(lines[endIdx-1]) == "" {
		endIdx--
	}

	content := strings.Join(lines[target.idx:endIdx], "\n")
	return &SectionResult{
		Path:      detail.Path,
		ID:        detail.ID,
		Title:     detail.Title,
		Heading:   target.text,
		Slug:      target.slug,
		Level:     target.level,
		StartLine: parsed.BodyStartLine + target.idx,
		EndLine:   parsed.BodyStartLine + endIdx - 1,
		Content:   content,
		SHA256:    detail.SHA256,
	}, nil
}

// Edit replaces the Nth exact occurrence of req.Find with req.Replace in the document's Markdown body,
// keeping YAML frontmatter untouched and saving atomically with optional SHA-256 conflict detection.
func (r *Repo) Edit(req EditDocRequest) (*DocDetail, error) {
	if !r.Writable() {
		return nil, ErrReadOnly
	}
	if req.Find == "" {
		return nil, fmt.Errorf("find text is required")
	}
	cleanRel, absPath, err := r.confineDocPath(req.Path)
	if err != nil {
		return nil, err
	}
	existingBytes, err := os.ReadFile(absPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if req.ExpectedSHA256 != "" && sha256Hex(existingBytes) != strings.TrimSpace(req.ExpectedSHA256) {
		return nil, ErrConflict
	}

	raw := string(existingBytes)
	hasBOM := strings.HasPrefix(raw, "\uFEFF")
	text := strings.TrimPrefix(raw, "\uFEFF")
	useCRLF := strings.Contains(text, "\r\n")
	norm := strings.ReplaceAll(text, "\r\n", "\n")

	parsed := ParseFrontmatter(norm)
	findNorm := strings.ReplaceAll(req.Find, "\r\n", "\n")
	replaceNorm := strings.ReplaceAll(req.Replace, "\r\n", "\n")

	occ := req.Occurrence
	if occ <= 0 {
		occ = 1
	}

	pos := -1
	searchFrom := 0
	for n := 0; n < occ; n++ {
		idx := strings.Index(parsed.Body[searchFrom:], findNorm)
		if idx < 0 {
			if n == 0 {
				return nil, fmt.Errorf("%w in %s", ErrFindNotFound, cleanRel)
			}
			return nil, fmt.Errorf("%w: occurrence %d not found in %s (only %d match(es))", ErrFindNotFound, occ, cleanRel, n)
		}
		pos = searchFrom + idx
		searchFrom = pos + len(findNorm)
	}

	newBody := parsed.Body[:pos] + replaceNorm + parsed.Body[pos+len(findNorm):]
	var updated string
	if !parsed.HasFrontmatter {
		updated = newBody
	} else {
		var b strings.Builder
		b.WriteString("---\n")
		b.WriteString(parsed.RawBlock)
		b.WriteString("\n---\n")
		if newBody != "" {
			if !strings.HasPrefix(newBody, "\n") {
				b.WriteString("\n")
			}
			b.WriteString(newBody)
		}
		updated = b.String()
	}

	if useCRLF {
		updated = strings.ReplaceAll(updated, "\n", "\r\n")
	}
	if hasBOM {
		updated = "\uFEFF" + updated
	}

	if err := writeFileAtomic(absPath, []byte(updated)); err != nil {
		return nil, err
	}
	r.invalidatePath(cleanRel)
	return r.Get(cleanRel)
}
