package docs

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

// StoryRef captures a structured entity reference extracted from nested/custom frontmatter
// (such as novel-crew's pov, place, present, or start.at) without mutating those keys.
type StoryRef struct {
	Kind   string `json:"kind"` // pov | place | present | starts_at | parent
	Target string `json:"target"`
}

// Frontmatter represents normalized YAML frontmatter metadata for a Markdown doc or canonical wiki page.
type Frontmatter struct {
	ID          string            `json:"id,omitempty"`
	Title       string            `json:"title,omitempty"`
	Type        string            `json:"type,omitempty"`
	Status      string            `json:"status,omitempty"`
	Topic       string            `json:"topic,omitempty"`
	Aliases     []string          `json:"aliases,omitempty"`
	Tags        []string          `json:"tags,omitempty"`
	Summary     string            `json:"summary,omitempty"`
	Pinned      bool              `json:"pinned,omitempty"`
	Related     []string          `json:"related,omitempty"`
	Contradicts []string          `json:"contradicts,omitempty"`
	Assets      []string          `json:"assets,omitempty"`
	Updated     string            `json:"updated,omitempty"`
	Extra       map[string]string `json:"extra,omitempty"`
	StoryRefs   []StoryRef        `json:"storyRefs,omitempty"`
}

// FrontmatterPatch selectively updates managed frontmatter fields.
// Nil pointer fields are left untouched; empty strings clear optional scalar fields.
type FrontmatterPatch struct {
	ID          *string   `json:"id,omitempty"`
	Title       *string   `json:"title,omitempty"`
	Type        *string   `json:"type,omitempty"`
	Status      *string   `json:"status,omitempty"`
	Topic       *string   `json:"topic,omitempty"`
	Aliases     *[]string `json:"aliases,omitempty"`
	Tags        *[]string `json:"tags,omitempty"`
	Summary     *string   `json:"summary,omitempty"`
	Pinned      *bool     `json:"pinned,omitempty"`
	Related     *[]string `json:"related,omitempty"`
	Contradicts *[]string `json:"contradicts,omitempty"`
	Assets      *[]string `json:"assets,omitempty"`
	Updated     *string   `json:"updated,omitempty"`
}

// ParsedFrontmatter holds the extracted frontmatter and Markdown body.
type ParsedFrontmatter struct {
	HasFrontmatter bool
	RawBlock       string
	Frontmatter    Frontmatter
	Body           string
	BodyStartLine  int // 1-based line number in original raw file where Body starts
}

// ParseFrontmatter extracts an optional leading YAML frontmatter block (`--- ... ---`).
func ParseFrontmatter(raw string) ParsedFrontmatter {
	text := strings.TrimPrefix(raw, "\uFEFF")
	norm := strings.ReplaceAll(text, "\r\n", "\n")

	if !strings.HasPrefix(norm, "---\n") && norm != "---" {
		return ParsedFrontmatter{
			HasFrontmatter: false,
			Body:           norm,
			BodyStartLine:  1,
		}
	}

	lines := strings.Split(norm, "\n")
	endIdx := -1
	for i := 1; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == "---" || trimmed == "..." {
			endIdx = i
			break
		}
	}
	if endIdx == -1 {
		return ParsedFrontmatter{
			HasFrontmatter: false,
			Body:           norm,
			BodyStartLine:  1,
		}
	}

	fmLines := lines[1:endIdx]
	fm := parseFrontmatterLines(fmLines)
	bodyLines := lines[endIdx+1:]
	body := strings.Join(bodyLines, "\n")
	bodyStart := endIdx + 2
	if strings.HasPrefix(body, "\n") {
		body = body[1:]
		bodyStart++
	}

	return ParsedFrontmatter{
		HasFrontmatter: true,
		RawBlock:       strings.Join(fmLines, "\n"),
		Frontmatter:    fm,
		Body:           body,
		BodyStartLine:  bodyStart,
	}
}

func parseFrontmatterLines(lines []string) Frontmatter {
	var fm Frontmatter
	extra := map[string]string{}
	var storyRefs []StoryRef
	seenStory := map[string]bool{}
	addStoryRef := func(kind, target string) {
		target = strings.TrimSpace(target)
		if target == "" {
			return
		}
		k := kind + "|" + target
		if seenStory[k] {
			return
		}
		seenStory[k] = true
		storyRefs = append(storyRefs, StoryRef{Kind: kind, Target: target})
	}

	for i := 0; i < len(lines); i++ {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(line, " ") || strings.HasPrefix(line, "\t") {
			continue
		}
		colon := strings.IndexByte(line, ':')
		if colon <= 0 {
			continue
		}
		rawKey := strings.TrimSpace(line[:colon])
		key := strings.ToLower(rawKey)
		val := strings.TrimSpace(line[colon+1:])

		var listItems []string
		var nestedLines []string
		if val == "" {
			for i+1 < len(lines) {
				next := lines[i+1]
				nt := strings.TrimSpace(next)
				if nt == "" {
					i++
					continue
				}
				if strings.HasPrefix(next, " ") || strings.HasPrefix(next, "\t") || strings.HasPrefix(nt, "- ") {
					nestedLines = append(nestedLines, next)
					if strings.HasPrefix(nt, "- ") {
						item := unquoteYAML(strings.TrimSpace(nt[2:]))
						if item != "" {
							listItems = append(listItems, item)
						}
					}
					i++
					continue
				}
				break
			}
		} else if val == "|" || val == "|-" || val == ">" || val == ">-" {
			var block []string
			for i+1 < len(lines) {
				next := lines[i+1]
				if strings.TrimSpace(next) == "" {
					block = append(block, "")
					i++
					continue
				}
				if strings.HasPrefix(next, " ") || strings.HasPrefix(next, "\t") {
					block = append(block, strings.TrimSpace(next))
					i++
					continue
				}
				break
			}
			sep := "\n"
			if strings.HasPrefix(val, ">") {
				sep = " "
			}
			val = strings.TrimSpace(strings.Join(block, sep))
		}

		switch key {
		case "id":
			fm.ID = normalizeSlugToken(unquoteYAML(val))
		case "title":
			fm.Title = unquoteYAML(val)
		case "type", "doc_type", "doctype":
			fm.Type = normalizeSlugToken(unquoteYAML(val))
		case "status":
			fm.Status = normalizeStatus(unquoteYAML(val))
		case "topic":
			fm.Topic = normalizeSlugToken(unquoteYAML(val))
		case "updated":
			fm.Updated = unquoteYAML(val)
		case "summary", "description":
			if fm.Summary == "" || key == "summary" {
				fm.Summary = unquoteYAML(val)
			}
		case "pinned":
			if b, err := strconv.ParseBool(strings.ToLower(unquoteYAML(val))); err == nil {
				fm.Pinned = b
			}
		case "aliases":
			if len(listItems) > 0 {
				fm.Aliases = normalizePreserveCaseList(listItems)
			} else {
				fm.Aliases = normalizePreserveCaseList(parseInlineYAMLList(val))
			}
		case "tags":
			if len(listItems) > 0 {
				fm.Tags = normalizeStringList(listItems, true)
			} else {
				fm.Tags = normalizeStringList(parseInlineYAMLList(val), true)
			}
		case "related":
			if len(listItems) > 0 {
				fm.Related = normalizeStringList(listItems, false)
			} else {
				fm.Related = normalizeStringList(parseInlineYAMLList(val), false)
			}
		case "contradicts":
			if len(listItems) > 0 {
				fm.Contradicts = normalizeStringList(listItems, false)
			} else {
				fm.Contradicts = normalizeStringList(parseInlineYAMLList(val), false)
			}
		case "assets":
			if len(listItems) > 0 {
				fm.Assets = normalizeStringList(listItems, false)
			} else {
				fm.Assets = normalizeStringList(parseInlineYAMLList(val), false)
			}
		default:
			// Extract structured story/entity refs (e.g. novel-crew canon keys) read-only while preserving them in Extra.
			switch key {
			case "pov":
				addStoryRef("pov", unquoteYAML(val))
			case "place":
				addStoryRef("place", unquoteYAML(val))
			case "parent":
				addStoryRef("parent", unquoteYAML(val))
			case "present":
				items := listItems
				if len(items) == 0 {
					items = parseInlineYAMLList(val)
				}
				for _, p := range items {
					addStoryRef("present", p)
				}
			case "start":
				for _, nl := range nestedLines {
					nt := strings.TrimSpace(nl)
					if strings.HasPrefix(strings.ToLower(nt), "at:") {
						addStoryRef("starts_at", unquoteYAML(strings.TrimSpace(nt[3:])))
					}
				}
			}

			if len(listItems) > 0 {
				extra[rawKey] = strings.Join(listItems, ", ")
			} else if val != "" {
				extra[rawKey] = unquoteYAML(val)
			}
		}
	}

	if len(extra) > 0 {
		fm.Extra = extra
	}
	if len(storyRefs) > 0 {
		fm.StoryRefs = storyRefs
	}
	return fm
}

// ApplyFrontmatterPatch updates managed frontmatter keys while preserving unknown/nested keys and the Markdown body.
func ApplyFrontmatterPatch(raw string, patch FrontmatterPatch) string {
	hasBOM := strings.HasPrefix(raw, "\uFEFF")
	text := strings.TrimPrefix(raw, "\uFEFF")
	useCRLF := strings.Contains(text, "\r\n")
	norm := strings.ReplaceAll(text, "\r\n", "\n")

	parsed := ParseFrontmatter(norm)

	type kvEntry struct {
		key   string
		lines []string
	}
	var preserved []kvEntry
	managedKeys := map[string]bool{
		"id": true, "title": true, "type": true, "doc_type": true, "doctype": true,
		"status": true, "topic": true, "aliases": true, "tags": true,
		"summary": true, "pinned": true, "related": true, "contradicts": true,
		"assets": true, "updated": true,
	}

	if parsed.HasFrontmatter {
		fmLines := strings.Split(parsed.RawBlock, "\n")
		for i := 0; i < len(fmLines); i++ {
			line := fmLines[i]
			trimmed := strings.TrimSpace(line)
			if trimmed == "" {
				continue
			}
			if strings.HasPrefix(trimmed, "#") {
				preserved = append(preserved, kvEntry{key: "", lines: []string{line}})
				continue
			}
			colon := strings.IndexByte(line, ':')
			if colon <= 0 {
				preserved = append(preserved, kvEntry{key: "", lines: []string{line}})
				continue
			}
			rawKey := strings.TrimSpace(line[:colon])
			key := strings.ToLower(rawKey)
			block := []string{line}
			for i+1 < len(fmLines) {
				next := fmLines[i+1]
				nt := strings.TrimSpace(next)
				if nt == "" {
					break
				}
				if strings.HasPrefix(next, " ") || strings.HasPrefix(next, "\t") || strings.HasPrefix(nt, "- ") {
					block = append(block, next)
					i++
					continue
				}
				break
			}
			if !managedKeys[key] {
				preserved = append(preserved, kvEntry{key: rawKey, lines: block})
			}
		}
	}

	fm := parsed.Frontmatter
	if patch.ID != nil {
		fm.ID = normalizeSlugToken(*patch.ID)
	}
	if patch.Title != nil {
		fm.Title = strings.TrimSpace(*patch.Title)
	}
	if patch.Type != nil {
		fm.Type = normalizeSlugToken(*patch.Type)
	}
	if patch.Status != nil {
		fm.Status = normalizeStatus(*patch.Status)
	}
	if patch.Topic != nil {
		fm.Topic = normalizeSlugToken(*patch.Topic)
	}
	if patch.Aliases != nil {
		fm.Aliases = normalizePreserveCaseList(*patch.Aliases)
	}
	if patch.Tags != nil {
		fm.Tags = normalizeStringList(*patch.Tags, true)
	}
	if patch.Summary != nil {
		fm.Summary = strings.TrimSpace(*patch.Summary)
	}
	if patch.Pinned != nil {
		fm.Pinned = *patch.Pinned
	}
	if patch.Related != nil {
		fm.Related = normalizeStringList(*patch.Related, false)
	}
	if patch.Contradicts != nil {
		fm.Contradicts = normalizeStringList(*patch.Contradicts, false)
	}
	if patch.Assets != nil {
		fm.Assets = normalizeStringList(*patch.Assets, false)
	}
	if patch.Updated != nil {
		fm.Updated = strings.TrimSpace(*patch.Updated)
	} else if fm.Updated != "" {
		fm.Updated = time.Now().UTC().Format("2006-01-02")
	}

	var outLines []string
	if fm.ID != "" {
		outLines = append(outLines, "id: "+formatYAMLScalar(fm.ID))
	}
	if fm.Title != "" {
		outLines = append(outLines, "title: "+formatYAMLScalar(fm.Title))
	}
	if fm.Type != "" {
		outLines = append(outLines, "type: "+formatYAMLScalar(fm.Type))
	}
	if fm.Status != "" {
		outLines = append(outLines, "status: "+formatYAMLScalar(fm.Status))
	}
	if fm.Topic != "" {
		outLines = append(outLines, "topic: "+formatYAMLScalar(fm.Topic))
	}
	if len(fm.Aliases) > 0 {
		outLines = append(outLines, "aliases: "+formatYAMLInlineList(fm.Aliases))
	}
	if len(fm.Tags) > 0 {
		outLines = append(outLines, "tags: "+formatYAMLInlineList(fm.Tags))
	}
	if fm.Summary != "" {
		outLines = append(outLines, "summary: "+formatYAMLScalar(fm.Summary))
	}
	if fm.Pinned {
		outLines = append(outLines, "pinned: true")
	}
	if len(fm.Related) > 0 {
		outLines = append(outLines, "related: "+formatYAMLInlineList(fm.Related))
	}
	if len(fm.Contradicts) > 0 {
		outLines = append(outLines, "contradicts: "+formatYAMLInlineList(fm.Contradicts))
	}
	if len(fm.Assets) > 0 {
		outLines = append(outLines, "assets: "+formatYAMLInlineList(fm.Assets))
	}
	if fm.Updated != "" {
		outLines = append(outLines, "updated: "+formatYAMLScalar(fm.Updated))
	}
	for _, entry := range preserved {
		outLines = append(outLines, entry.lines...)
	}

	body := parsed.Body
	var result string
	if len(outLines) == 0 {
		result = body
	} else {
		var b strings.Builder
		b.WriteString("---\n")
		b.WriteString(strings.Join(outLines, "\n"))
		b.WriteString("\n---\n")
		if body != "" {
			if !strings.HasPrefix(body, "\n") {
				b.WriteString("\n")
			}
			b.WriteString(body)
		}
		result = b.String()
	}

	if useCRLF {
		result = strings.ReplaceAll(result, "\n", "\r\n")
	}
	if hasBOM {
		result = "\uFEFF" + result
	}
	return result
}

func formatYAMLScalar(v string) string {
	v = strings.ReplaceAll(v, "\r", "")
	v = strings.ReplaceAll(v, "\n", " ")
	v = strings.TrimSpace(v)
	if v == "" {
		return `""`
	}
	needsQuote := strings.HasPrefix(v, " ") || strings.HasSuffix(v, " ") ||
		strings.ContainsAny(v, ":#{}[]&*?|>!%@`\"'\\,") ||
		v == "true" || v == "false" || v == "null" || v == "~" ||
		strings.HasPrefix(v, "-")
	if !needsQuote {
		return v
	}
	return strconv.Quote(v)
}

func formatYAMLInlineList(items []string) string {
	parts := make([]string, 0, len(items))
	for _, item := range items {
		parts = append(parts, formatYAMLScalar(item))
	}
	return "[" + strings.Join(parts, ", ") + "]"
}

func parseInlineYAMLList(val string) []string {
	val = strings.TrimSpace(val)
	if val == "" {
		return nil
	}
	if strings.HasPrefix(val, "[") && strings.HasSuffix(val, "]") {
		val = strings.TrimSpace(val[1 : len(val)-1])
		if val == "" {
			return nil
		}
	}
	var out []string
	var cur strings.Builder
	inQuote := byte(0)
	escaped := false
	for i := 0; i < len(val); i++ {
		ch := val[i]
		if escaped {
			cur.WriteByte(ch)
			escaped = false
			continue
		}
		if ch == '\\' && inQuote == '"' {
			escaped = true
			continue
		}
		if inQuote != 0 {
			if ch == inQuote {
				inQuote = 0
			} else {
				cur.WriteByte(ch)
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			inQuote = ch
			continue
		}
		if ch == ',' {
			if s := strings.TrimSpace(cur.String()); s != "" {
				out = append(out, s)
			}
			cur.Reset()
			continue
		}
		cur.WriteByte(ch)
	}
	if s := strings.TrimSpace(cur.String()); s != "" {
		out = append(out, s)
	}
	return out
}

func unquoteYAML(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 {
		if s[0] == '"' && s[len(s)-1] == '"' {
			if u, err := strconv.Unquote(s); err == nil {
				return u
			}
			return s[1 : len(s)-1]
		}
		if s[0] == '\'' && s[len(s)-1] == '\'' {
			return strings.ReplaceAll(s[1:len(s)-1], "''", "'")
		}
	}
	if idx := strings.Index(s, " #"); idx >= 0 {
		s = strings.TrimSpace(s[:idx])
	}
	return s
}

func normalizeStringList(items []string, lowercase bool) []string {
	seen := make(map[string]bool, len(items))
	out := make([]string, 0, len(items))
	for _, raw := range items {
		v := strings.TrimSpace(raw)
		if lowercase {
			v = strings.ToLower(v)
		}
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	sort.Strings(out)
	return out
}

func normalizePreserveCaseList(items []string) []string {
	seen := make(map[string]bool, len(items))
	out := make([]string, 0, len(items))
	for _, raw := range items {
		v := strings.TrimSpace(raw)
		key := strings.ToLower(v)
		if v == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, v)
	}
	return out
}

func normalizeSlugToken(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.ReplaceAll(s, "_", "-")
	s = strings.ReplaceAll(s, " ", "-")
	return s
}

func normalizeStatus(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	switch s {
	case "", "active", "draft", "superseded", "archived":
		return s
	default:
		return normalizeSlugToken(s)
	}
}

// RenderFrontmatterBlock builds a canonical YAML frontmatter block for newly created docs.
func RenderFrontmatterBlock(fm Frontmatter) string {
	patch := FrontmatterPatch{
		ID:          &fm.ID,
		Title:       &fm.Title,
		Type:        &fm.Type,
		Status:      &fm.Status,
		Topic:       &fm.Topic,
		Aliases:     &fm.Aliases,
		Tags:        &fm.Tags,
		Summary:     &fm.Summary,
		Pinned:      &fm.Pinned,
		Related:     &fm.Related,
		Contradicts: &fm.Contradicts,
		Assets:      &fm.Assets,
		Updated:     &fm.Updated,
	}
	return ApplyFrontmatterPatch("", patch)
}

// FormatFrontmatterError wraps frontmatter validation failures cleanly.
func FormatFrontmatterError(field, reason string) error {
	return fmt.Errorf("invalid frontmatter %s: %s", field, reason)
}
