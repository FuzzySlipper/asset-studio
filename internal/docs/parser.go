package docs

import (
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"
)

// Heading represents a Markdown heading extracted for TOC navigation.
type Heading struct {
	Level int    `json:"level"`
	Text  string `json:"text"`
	Slug  string `json:"slug"`
	Line  int    `json:"line"`
}

// DocLink represents an outbound link or Studio cross-reference inside a document.
type DocLink struct {
	Kind   string `json:"kind"`             // doc | asset | task | external | anchor
	Target string `json:"target"`           // normalized target (doc relPath/slug, asset ID, task ID, URL)
	Raw    string `json:"raw"`              // raw target text
	Label  string `json:"label,omitempty"`  // display text if present
	Line   int    `json:"line,omitempty"`
}

// Backlink represents another document linking to this document.
type Backlink struct {
	Path  string `json:"path"`
	Title string `json:"title"`
	Type  string `json:"type"`
	Label string `json:"label,omitempty"`
}

var (
	reHeadingLine = regexp.MustCompile(`^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$`)
	reMDLink      = regexp.MustCompile(`(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)`)
	reWikiLink    = regexp.MustCompile(`\[\[([^\]|]+)(?:\|([^\]]+))?\]\]`)
	reExplicitRef = regexp.MustCompile(`\b(doc|asset|concept):([A-Za-z0-9_./-]+)`)
	reInlineCode  = regexp.MustCompile("`[^`]*`")
)

// SlugifyHeading produces a GitHub-style heading anchor slug (mirrored in MarkdownView.tsx).
func SlugifyHeading(text string) string {
	clean := stripInlineMarkdown(text)
	var b strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(clean) {
		switch {
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			b.WriteRune(r)
			prevDash = false
		case r == '-' || r == '_' || unicode.IsSpace(r):
			if !prevDash && b.Len() > 0 {
				b.WriteByte('-')
				prevDash = true
			}
		}
	}
	slug := strings.Trim(b.String(), "-")
	if slug == "" {
		return "section"
	}
	return slug
}

func stripInlineMarkdown(s string) string {
	// Replace markdown links `[text](url)` with `text`
	s = reMDLink.ReplaceAllStringFunc(s, func(m string) string {
		parts := reMDLink.FindStringSubmatch(m)
		if len(parts) >= 3 {
			return parts[2]
		}
		return m
	})
	s = strings.NewReplacer("**", "", "__", "", "*", "", "_", "", "`", "", "~~", "").Replace(s)
	return strings.TrimSpace(s)
}

// ExtractBodyMetadata extracts headings, outbound links, fallback title/summary, and word count.
func ExtractBodyMetadata(relPath, body string, bodyStartLine int) (headings []Heading, links []DocLink, firstH1 string, fallbackSummary string, wordCount int) {
	lines := strings.Split(body, "\n")
	slugCounts := map[string]int{}
	inFence := false
	fenceChar := byte(0)
	fenceLen := 0

	docDir := path.Dir(filepath.ToSlash(relPath))
	if docDir == "." {
		docDir = ""
	}

	seenLinks := map[string]bool{}
	addLink := func(l DocLink) {
		key := l.Kind + "|" + l.Target
		if seenLinks[key] {
			return
		}
		seenLinks[key] = true
		links = append(links, l)
	}

	for idx, line := range lines {
		trimmed := strings.TrimSpace(line)
		lineNo := bodyStartLine + idx

		// Track fenced code blocks (``` or ~~~) so code comments aren't mistaken for headings/links.
		if isFenceToggle(trimmed, &inFence, &fenceChar, &fenceLen) {
			continue
		}
		if inFence {
			continue
		}

		// Headings
		if m := reHeadingLine.FindStringSubmatch(trimmed); len(m) == 3 {
			level := len(m[1])
			hText := stripInlineMarkdown(m[2])
			baseSlug := SlugifyHeading(hText)
			count := slugCounts[baseSlug]
			slugCounts[baseSlug] = count + 1
			slug := baseSlug
			if count > 0 {
				slug = baseSlug + "-" + itoa(count)
			}
			headings = append(headings, Heading{
				Level: level,
				Text:  hText,
				Slug:  slug,
				Line:  lineNo,
			})
			if level == 1 && firstH1 == "" {
				firstH1 = hText
			}
			wordCount += len(strings.Fields(hText))
			continue
		}

		wordCount += len(strings.Fields(trimmed))

		// Fallback summary: first meaningful prose line
		if fallbackSummary == "" && isSummaryCandidate(trimmed) {
			cand := stripInlineMarkdown(strings.TrimPrefix(trimmed, "> "))
			if len(cand) > 180 {
				cand = strings.TrimSpace(cand[:177]) + "…"
			}
			fallbackSummary = cand
		}

		// Strip inline code before scanning for links/refs
		scanLine := reInlineCode.ReplaceAllString(line, " ")

		// Markdown links `[label](target)` (ignore images `![alt](src)`)
		for _, m := range reMDLink.FindAllStringSubmatch(scanLine, -1) {
			if m[1] == "!" {
				continue
			}
			label := strings.TrimSpace(m[2])
			rawTarget := strings.TrimSpace(m[3])
			if rawTarget == "" {
				continue
			}
			switch {
			case strings.HasPrefix(rawTarget, "#"):
				addLink(DocLink{Kind: "anchor", Target: rawTarget, Raw: rawTarget, Label: label, Line: lineNo})
			case strings.HasPrefix(rawTarget, "http://") || strings.HasPrefix(rawTarget, "https://") || strings.HasPrefix(rawTarget, "mailto:"):
				addLink(DocLink{Kind: "external", Target: rawTarget, Raw: rawTarget, Label: label, Line: lineNo})
			case strings.HasPrefix(rawTarget, "asset:"):
				addLink(DocLink{Kind: "asset", Target: strings.TrimPrefix(rawTarget, "asset:"), Raw: rawTarget, Label: label, Line: lineNo})
			case strings.HasPrefix(rawTarget, "doc:"):
				addLink(DocLink{Kind: "doc", Target: strings.TrimPrefix(rawTarget, "doc:"), Raw: rawTarget, Label: label, Line: lineNo})
			case strings.HasPrefix(rawTarget, "concept:"):
				addLink(DocLink{Kind: "doc", Target: strings.TrimPrefix(rawTarget, "concept:"), Raw: rawTarget, Label: label, Line: lineNo})
			default:
				cleanTarget := rawTarget
				if hashIdx := strings.IndexByte(cleanTarget, '#'); hashIdx >= 0 {
					cleanTarget = cleanTarget[:hashIdx]
				}
				if strings.HasSuffix(strings.ToLower(cleanTarget), ".md") {
					resolved := resolveRelDocPath(docDir, cleanTarget)
					addLink(DocLink{Kind: "doc", Target: resolved, Raw: rawTarget, Label: label, Line: lineNo})
				}
			}
		}

		// Wikilinks `[[target]]` or `[[target|label]]`
		for _, m := range reWikiLink.FindAllStringSubmatch(scanLine, -1) {
			rawTarget := strings.TrimSpace(m[1])
			label := strings.TrimSpace(m[2])
			if rawTarget == "" {
				continue
			}
			if hashIdx := strings.IndexByte(rawTarget, '#'); hashIdx >= 0 {
				rawTarget = strings.TrimSpace(rawTarget[:hashIdx])
			}
			if rawTarget == "" {
				continue
			}
			addLink(DocLink{Kind: "doc", Target: rawTarget, Raw: rawTarget, Label: label, Line: lineNo})
		}

		// Explicit inline refs `doc:path`, `concept:id`, and `asset:id`
		for _, m := range reExplicitRef.FindAllStringSubmatch(scanLine, -1) {
			kind := m[1]
			if kind == "concept" {
				kind = "doc"
			}
			target := strings.TrimRight(m[2], ".,;:!?)")
			if target == "" {
				continue
			}
			addLink(DocLink{Kind: kind, Target: target, Raw: m[0], Line: lineNo})
		}
	}

	return headings, links, firstH1, fallbackSummary, wordCount
}

func isFenceToggle(trimmed string, inFence *bool, fenceChar *byte, fenceLen *int) bool {
	if len(trimmed) < 3 {
		return false
	}
	ch := trimmed[0]
	if ch != '`' && ch != '~' {
		return false
	}
	n := 0
	for n < len(trimmed) && trimmed[n] == ch {
		n++
	}
	if n < 3 {
		return false
	}
	if !*inFence {
		*inFence = true
		*fenceChar = ch
		*fenceLen = n
		return true
	}
	if ch == *fenceChar && n >= *fenceLen && strings.TrimSpace(trimmed[n:]) == "" {
		*inFence = false
		*fenceChar = 0
		*fenceLen = 0
		return true
	}
	return false
}

func isSummaryCandidate(trimmed string) bool {
	if trimmed == "" || strings.HasPrefix(trimmed, "#") || strings.HasPrefix(trimmed, "```") ||
		strings.HasPrefix(trimmed, "---") || strings.HasPrefix(trimmed, "***") ||
		strings.HasPrefix(trimmed, "|") || strings.HasPrefix(trimmed, "![") ||
		strings.HasPrefix(trimmed, "> [!") || strings.HasPrefix(trimmed, "- ") ||
		strings.HasPrefix(trimmed, "* ") || strings.HasPrefix(trimmed, "<") {
		return false
	}
	return len(trimmed) >= 12
}

func resolveRelDocPath(docDir, target string) string {
	target = strings.TrimPrefix(filepath.ToSlash(target), "/")
	if docDir == "" || strings.HasPrefix(target, "docs/") {
		return path.Clean(target)
	}
	return path.Clean(path.Join(docDir, target))
}

func inferTypeFromPath(relPath string) string {
	lower := strings.ToLower(filepath.ToSlash(relPath))
	base := strings.ToLower(path.Base(lower))
	switch {
	case strings.Contains(lower, "/adr/") || strings.HasPrefix(lower, "adr/") || strings.Contains(base, "adr"):
		return "adr"
	case strings.Contains(lower, "/pipelines/") || strings.HasPrefix(lower, "pipelines/"):
		return "playbook"
	case strings.Contains(lower, "/specs/") || strings.HasPrefix(lower, "specs/") || strings.Contains(base, "spec"):
		return "spec"
	case strings.Contains(lower, "/art/") || strings.Contains(base, "art-direction") || strings.Contains(base, "style"):
		return "art-direction"
	case strings.Contains(lower, "/lore/") || strings.HasPrefix(lower, "lore/"):
		return "lore"
	case strings.Contains(lower, "/design/") || strings.Contains(base, "design"):
		return "design"
	case base == "readme.md" || base == "agents.md" || base == "architecture.md":
		return "reference"
	default:
		return "note"
	}
}

func humanizeFilename(relPath string) string {
	base := path.Base(filepath.ToSlash(relPath))
	stem := strings.TrimSuffix(base, path.Ext(base))
	stem = strings.NewReplacer("-", " ", "_", " ").Replace(stem)
	words := strings.Fields(stem)
	for i, w := range words {
		if len(w) > 0 {
			r := []rune(w)
			r[0] = unicode.ToUpper(r[0])
			words[i] = string(r)
		}
	}
	if len(words) == 0 {
		return base
	}
	return strings.Join(words, " ")
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var digits [20]byte
	i := len(digits)
	for n > 0 {
		i--
		digits[i] = byte('0' + n%10)
		n /= 10
	}
	return string(digits[i:])
}
