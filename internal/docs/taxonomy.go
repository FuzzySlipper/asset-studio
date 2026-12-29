package docs

import (
	"os"
	"path/filepath"
	"sort"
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

// SubtreeTopics returns the set containing topic and all descendant topics whose parent
// chains back to topic. Cycle-safe and nil-safe.
func (t *Taxonomy) SubtreeTopics(topic string) map[string]bool {
	root := normalizeSlugToken(topic)
	if root == "" {
		return nil
	}
	set := map[string]bool{root: true}
	if t == nil || len(t.Topics) == 0 {
		return set
	}
	children := make(map[string][]string, len(t.Topics))
	for _, top := range t.Topics {
		if top.Name != "" && top.Parent != "" {
			children[top.Parent] = append(children[top.Parent], top.Name)
		}
	}
	queue := []string{root}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, ch := range children[cur] {
			if !set[ch] {
				set[ch] = true
				queue = append(queue, ch)
			}
		}
	}
	return set
}

// OrderedTopics returns topics in DFS pre-order (parents before children) along with each topic's depth.
// Orphaned parents or cycles are safely attached at depth 0 without infinite loops.
func (t *Taxonomy) OrderedTopics() ([]TaxonomyTopic, map[string]int, map[string][]string) {
	if t == nil || len(t.Topics) == 0 {
		return nil, map[string]int{}, map[string][]string{}
	}
	byName := make(map[string]TaxonomyTopic, len(t.Topics))
	children := make(map[string][]string, len(t.Topics))
	orderIdx := make(map[string]int, len(t.Topics))
	for i, top := range t.Topics {
		if top.Name == "" {
			continue
		}
		if _, exists := byName[top.Name]; !exists {
			byName[top.Name] = top
			orderIdx[top.Name] = i
		}
	}
	var roots []string
	for _, top := range t.Topics {
		if top.Name == "" {
			continue
		}
		if top.Parent != "" && top.Parent != top.Name {
			if _, ok := byName[top.Parent]; ok {
				children[top.Parent] = append(children[top.Parent], top.Name)
				continue
			}
		}
		roots = append(roots, top.Name)
	}

	depths := make(map[string]int, len(byName))
	visited := make(map[string]bool, len(byName))
	ordered := make([]TaxonomyTopic, 0, len(byName))

	var walk func(name string, depth int)
	walk = func(name string, depth int) {
		if visited[name] {
			return
		}
		visited[name] = true
		depths[name] = depth
		ordered = append(ordered, byName[name])
		for _, ch := range children[name] {
			walk(ch, depth+1)
		}
	}

	for _, r := range roots {
		walk(r, 0)
	}
	// Any remaining nodes were part of a cycle; append them deterministically in declaration order.
	var leftovers []string
	for name := range byName {
		if !visited[name] {
			leftovers = append(leftovers, name)
		}
	}
	sort.Slice(leftovers, func(i, j int) bool { return orderIdx[leftovers[i]] < orderIdx[leftovers[j]] })
	for _, name := range leftovers {
		walk(name, 0)
	}

	return ordered, depths, children
}

// TaxonomyPageRef is a compact reference to a page inside a TaxonomyReport.
type TaxonomyPageRef struct {
	Path   string `json:"path"`
	ID     string `json:"id,omitempty"`
	Title  string `json:"title"`
	Type   string `json:"type"`
	Status string `json:"status"`
}

// TaxonomyTopicCoverage reports declared topic hierarchy along with direct and subtree page usage.
type TaxonomyTopicCoverage struct {
	Name         string            `json:"name"`
	Description  string            `json:"description,omitempty"`
	Parent       string            `json:"parent,omitempty"`
	Depth        int               `json:"depth"`
	Overview     string            `json:"overview,omitempty"`
	Children     []string          `json:"children,omitempty"`
	DirectCount  int               `json:"directCount"`
	SubtreeCount int               `json:"subtreeCount"`
	Pages        []TaxonomyPageRef `json:"pages,omitempty"`
}

// TaxonomyTermCoverage reports a type, tag, or unlisted value along with the pages using it.
type TaxonomyTermCoverage struct {
	Name        string            `json:"name"`
	Description string            `json:"description,omitempty"`
	Parent      string            `json:"parent,omitempty"`
	Count       int               `json:"count"`
	Pages       []TaxonomyPageRef `json:"pages,omitempty"`
}

// TaxonomyReport combines taxonomy.yml declarations with live page coverage, unsorted pages, and drift.
type TaxonomyReport struct {
	Taxonomy       *Taxonomy               `json:"taxonomy"`
	HasTaxonomy    bool                    `json:"hasTaxonomy"`
	TotalDocs      int                     `json:"totalDocs"`
	WikiDocs       int                     `json:"wikiDocs"`
	Topics         []TaxonomyTopicCoverage `json:"topics"`
	Types          []TaxonomyTermCoverage  `json:"types"`
	Tags           []TaxonomyTermCoverage  `json:"tags"`
	Unsorted       []TaxonomyPageRef       `json:"unsorted,omitempty"`
	UnlistedTypes  []TaxonomyTermCoverage  `json:"unlistedTypes,omitempty"`
	UnlistedTags   []TaxonomyTermCoverage  `json:"unlistedTags,omitempty"`
	UnlistedTopics []TaxonomyTermCoverage  `json:"unlistedTopics,omitempty"`
	LintWarnings   int                     `json:"lintWarnings"`
	LintInfos      int                     `json:"lintInfos"`
}

func computeTaxonomyReport(items []*cachedDoc, tax *Taxonomy, lint LintReport) TaxonomyReport {
	rep := TaxonomyReport{
		Taxonomy:     tax,
		HasTaxonomy:  tax != nil,
		TotalDocs:    len(items),
		Topics:       []TaxonomyTopicCoverage{},
		Types:        []TaxonomyTermCoverage{},
		Tags:         []TaxonomyTermCoverage{},
		LintWarnings: lint.Warnings,
		LintInfos:    lint.Infos,
	}

	byTopic := map[string][]TaxonomyPageRef{}
	byType := map[string][]TaxonomyPageRef{}
	byTag := map[string][]TaxonomyPageRef{}
	unlistedTopicsMap := map[string][]TaxonomyPageRef{}
	unlistedTypesMap := map[string][]TaxonomyPageRef{}
	unlistedTagsMap := map[string][]TaxonomyPageRef{}

	for _, it := range items {
		isWiki := strings.HasPrefix(it.relPath, "wiki/")
		if isWiki {
			rep.WikiDocs++
		}
		ref := TaxonomyPageRef{
			Path:   it.relPath,
			ID:     it.summary.ID,
			Title:  it.summary.Title,
			Type:   it.summary.Type,
			Status: it.summary.Status,
		}

		if it.summary.Topic != "" {
			byTopic[it.summary.Topic] = append(byTopic[it.summary.Topic], ref)
			if tax != nil && !tax.hasTopic(it.summary.Topic) {
				unlistedTopicsMap[it.summary.Topic] = append(unlistedTopicsMap[it.summary.Topic], ref)
			}
		} else if isWiki {
			rep.Unsorted = append(rep.Unsorted, ref)
		}

		if it.summary.Type != "" {
			byType[it.summary.Type] = append(byType[it.summary.Type], ref)
			if tax != nil && (isWiki || it.hasFrontmatter) && it.fm.Type != "" && !tax.hasType(it.fm.Type) {
				unlistedTypesMap[it.fm.Type] = append(unlistedTypesMap[it.fm.Type], ref)
			}
		}
		for _, tg := range it.summary.Tags {
			byTag[tg] = append(byTag[tg], ref)
			if tax != nil && (isWiki || it.hasFrontmatter) && !tax.hasTag(tg) {
				unlistedTagsMap[tg] = append(unlistedTagsMap[tg], ref)
			}
		}
	}

	// If the project has no wiki/ directory yet but declares taxonomy topics, surface all untopiced docs as unsorted.
	if rep.WikiDocs == 0 && tax != nil && len(tax.Topics) > 0 {
		for _, it := range items {
			if it.summary.Topic == "" {
				rep.Unsorted = append(rep.Unsorted, TaxonomyPageRef{
					Path:   it.relPath,
					ID:     it.summary.ID,
					Title:  it.summary.Title,
					Type:   it.summary.Type,
					Status: it.summary.Status,
				})
			}
		}
	}

	if tax != nil {
		ordered, depths, children := tax.OrderedTopics()
		for _, top := range ordered {
			direct := byTopic[top.Name]
			subSet := tax.SubtreeTopics(top.Name)
			subCount := 0
			for name := range subSet {
				subCount += len(byTopic[name])
			}
			rep.Topics = append(rep.Topics, TaxonomyTopicCoverage{
				Name:         top.Name,
				Description:  top.Description,
				Parent:       top.Parent,
				Depth:        depths[top.Name],
				Overview:     top.Overview,
				Children:     children[top.Name],
				DirectCount:  len(direct),
				SubtreeCount: subCount,
				Pages:        direct,
			})
		}
		for _, tp := range tax.Types {
			pages := byType[tp.Name]
			rep.Types = append(rep.Types, TaxonomyTermCoverage{
				Name:        tp.Name,
				Description: tp.Description,
				Parent:      tp.Parent,
				Count:       len(pages),
				Pages:       pages,
			})
		}
		for _, tg := range tax.Tags {
			pages := byTag[tg.Name]
			rep.Tags = append(rep.Tags, TaxonomyTermCoverage{
				Name:        tg.Name,
				Description: tg.Description,
				Parent:      tg.Parent,
				Count:       len(pages),
				Pages:       pages,
			})
		}
	} else {
		// No taxonomy.yml: still provide live topic/type/tag coverage from frontmatter.
		for _, k := range sortedMapKeys(byTopic) {
			pages := byTopic[k]
			rep.Topics = append(rep.Topics, TaxonomyTopicCoverage{
				Name:         k,
				DirectCount:  len(pages),
				SubtreeCount: len(pages),
				Pages:        pages,
			})
		}
		for _, k := range sortedMapKeys(byType) {
			pages := byType[k]
			rep.Types = append(rep.Types, TaxonomyTermCoverage{
				Name:  k,
				Count: len(pages),
				Pages: pages,
			})
		}
		for _, k := range sortedMapKeys(byTag) {
			pages := byTag[k]
			rep.Tags = append(rep.Tags, TaxonomyTermCoverage{
				Name:  k,
				Count: len(pages),
				Pages: pages,
			})
		}
	}

	for _, k := range sortedMapKeys(unlistedTopicsMap) {
		pages := unlistedTopicsMap[k]
		rep.UnlistedTopics = append(rep.UnlistedTopics, TaxonomyTermCoverage{Name: k, Count: len(pages), Pages: pages})
	}
	for _, k := range sortedMapKeys(unlistedTypesMap) {
		pages := unlistedTypesMap[k]
		rep.UnlistedTypes = append(rep.UnlistedTypes, TaxonomyTermCoverage{Name: k, Count: len(pages), Pages: pages})
	}
	for _, k := range sortedMapKeys(unlistedTagsMap) {
		pages := unlistedTagsMap[k]
		rep.UnlistedTags = append(rep.UnlistedTags, TaxonomyTermCoverage{Name: k, Count: len(pages), Pages: pages})
	}

	return rep
}

func sortedMapKeys(m map[string][]TaxonomyPageRef) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
