package docs

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// TaxonomyEntry represents one allowed type or tag in an optional den-wiki / novel-crew taxonomy.yml.
type TaxonomyEntry struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Parent      string `json:"parent,omitempty"`
}

// TaxonomyTopic represents one subject node in taxonomy.yml's optional topic tree.
type TaxonomyTopic struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Parent      string `json:"parent,omitempty"`
	Overview    string `json:"overview,omitempty"`
}

// Taxonomy is the parsed optional taxonomy.yml file (compatible with den-wiki & novel-crew).
type Taxonomy struct {
	Path    string          `json:"path"`
	Version int             `json:"version"`
	Types   []TaxonomyEntry `json:"types"`
	Tags    []TaxonomyEntry `json:"tags"`
	Topics  []TaxonomyTopic `json:"topics"`
}

// LoadTaxonomy searches for taxonomy.yml at project root or wiki/taxonomy.yml.
// Returns (nil, nil) if the project does not define one.
func LoadTaxonomy(rootDir string) (*Taxonomy, error) {
	candidates := []string{
		"taxonomy.yml",
		"taxonomy.yaml",
		filepath.Join("wiki", "taxonomy.yml"),
		filepath.Join("wiki", "taxonomy.yaml"),
	}
	for _, rel := range candidates {
		abs := filepath.Join(rootDir, rel)
		raw, err := os.ReadFile(abs)
		if err != nil {
			continue
		}
		tax := ParseTaxonomyYAML(filepath.ToSlash(rel), string(raw))
		return tax, nil
	}
	return nil, nil
}

// ParseTaxonomyYAML parses the den-wiki / novel-crew taxonomy.yml subset without external YAML deps.
func ParseTaxonomyYAML(relPath, raw string) *Taxonomy {
	tax := &Taxonomy{
		Path:    relPath,
		Version: 1,
		Types:   []TaxonomyEntry{},
		Tags:    []TaxonomyEntry{},
		Topics:  []TaxonomyTopic{},
	}

	norm := strings.ReplaceAll(strings.TrimPrefix(raw, "\uFEFF"), "\r\n", "\n")
	lines := strings.Split(norm, "\n")

	section := ""
	var curEntry *TaxonomyEntry
	var curTopic *TaxonomyTopic
	inListMode := false

	flush := func() {
		if curEntry != nil {
			if curEntry.Name != "" {
				if section == "types" {
					tax.Types = append(tax.Types, *curEntry)
				} else if section == "tags" {
					tax.Tags = append(tax.Tags, *curEntry)
				}
			}
			curEntry = nil
		}
		if curTopic != nil {
			if curTopic.Name != "" {
				tax.Topics = append(tax.Topics, *curTopic)
			}
			curTopic = nil
		}
	}

	leadingIndent := func(s string) int {
		n := 0
		for _, ch := range s {
			if ch == ' ' {
				n++
			} else if ch == '\t' {
				n += 2
			} else {
				break
			}
		}
		return n
	}

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		indent := leadingIndent(line)
		isTopLevel := indent == 0 && !strings.HasPrefix(trimmed, "-")
		if isTopLevel {
			flush()
			inListMode = false
			colon := strings.IndexByte(trimmed, ':')
			if colon <= 0 {
				continue
			}
			k := strings.ToLower(strings.TrimSpace(trimmed[:colon]))
			v := strings.TrimSpace(trimmed[colon+1:])
			switch k {
			case "version":
				if n, err := strconv.Atoi(unquoteYAML(v)); err == nil {
					tax.Version = n
				}
				section = ""
			case "types", "tags", "topics":
				section = k
				if v == "[]" || v == "{}" {
					section = ""
				}
			default:
				section = ""
			}
			continue
		}

		if section == "" {
			continue
		}

		if strings.HasPrefix(trimmed, "- ") {
			flush()
			inListMode = true
			rest := strings.TrimSpace(trimmed[2:])
			if section == "topics" {
				curTopic = &TaxonomyTopic{}
				applyTopicKV(curTopic, rest)
			} else {
				curEntry = &TaxonomyEntry{}
				applyEntryKV(curEntry, rest)
			}
			continue
		}

		if inListMode {
			if section == "topics" && curTopic != nil {
				applyTopicKV(curTopic, trimmed)
			} else if curEntry != nil {
				applyEntryKV(curEntry, trimmed)
			}
			continue
		}

		// Map-style shorthand support:
		//   types:
		//     character: Character sheet
		//   topics:
		//     cast:
		//       description: Main cast
		if indent <= 2 {
			colon := strings.IndexByte(trimmed, ':')
			if colon > 0 {
				flush()
				name := normalizeSlugToken(unquoteYAML(strings.TrimSpace(trimmed[:colon])))
				val := unquoteYAML(strings.TrimSpace(trimmed[colon+1:]))
				if section == "topics" {
					curTopic = &TaxonomyTopic{Name: name, Description: val}
				} else {
					curEntry = &TaxonomyEntry{Name: name, Description: val}
				}
			}
			continue
		}
		if section == "topics" && curTopic != nil {
			applyTopicKV(curTopic, trimmed)
		} else if curEntry != nil {
			applyEntryKV(curEntry, trimmed)
		}
	}
	flush()
	return tax
}

func applyEntryKV(e *TaxonomyEntry, kv string) {
	colon := strings.IndexByte(kv, ':')
	if colon <= 0 {
		// Handle bare string list item `- foo`
		if e.Name == "" {
			e.Name = normalizeSlugToken(unquoteYAML(kv))
		}
		return
	}
	k := strings.ToLower(strings.TrimSpace(kv[:colon]))
	v := unquoteYAML(strings.TrimSpace(kv[colon+1:]))
	switch k {
	case "name":
		e.Name = normalizeSlugToken(v)
	case "description":
		e.Description = v
	case "parent":
		e.Parent = normalizeSlugToken(v)
	}
}

func applyTopicKV(t *TaxonomyTopic, kv string) {
	colon := strings.IndexByte(kv, ':')
	if colon <= 0 {
		if t.Name == "" {
			t.Name = normalizeSlugToken(unquoteYAML(kv))
		}
		return
	}
	k := strings.ToLower(strings.TrimSpace(kv[:colon]))
	v := unquoteYAML(strings.TrimSpace(kv[colon+1:]))
	switch k {
	case "name":
		t.Name = normalizeSlugToken(v)
	case "description":
		t.Description = v
	case "parent":
		t.Parent = normalizeSlugToken(v)
	case "overview":
		t.Overview = strings.TrimPrefix(filepath.ToSlash(v), "/")
	}
}

func (t *Taxonomy) hasType(name string) bool {
	if t == nil {
		return true
	}
	for _, e := range t.Types {
		if e.Name == name {
			return true
		}
	}
	return false
}

func (t *Taxonomy) hasTag(name string) bool {
	if t == nil || len(t.Tags) == 0 {
		return true
	}
	for _, e := range t.Tags {
		if e.Name == name {
			return true
		}
	}
	return false
}

func (t *Taxonomy) hasTopic(name string) bool {
	if t == nil || len(t.Topics) == 0 {
		return true
	}
	for _, e := range t.Topics {
		if e.Name == name {
			return true
		}
	}
	return false
}

func (t *Taxonomy) isTopicOverview(relPath string) bool {
	if t == nil {
		return false
	}
	for _, top := range t.Topics {
		if top.Overview != "" && strings.EqualFold(top.Overview, relPath) {
			return true
		}
	}
	return false
}
