package docs

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

var (
	ErrNotFound     = errors.New("document not found")
	ErrConflict     = errors.New("document modified on disk since loaded")
	ErrExists       = errors.New("document already exists")
	ErrReadOnly     = errors.New("docs editing is disabled for this project")
	ErrInvalidPath  = errors.New("invalid document path")
	ErrUnsupported  = errors.New("unsupported media extension")
)

var defaultIgnoredDirs = map[string]bool{
	".git":          true,
	".hg":           true,
	".svn":          true,
	"node_modules":  true,
	"dist":          true,
	"target":        true,
	"bin":           true,
	".asset-studio": true,
	".runtime":      true,
	"vendor":        true,
	"webdist":       true,
	"tmp":           true,
	".venv":         true,
	"venv":          true,
	"__pycache__":   true,
	".gocache":      true,
}

var allowedDocMediaExts = map[string]bool{
	".png":  true,
	".jpg":  true,
	".jpeg": true,
	".webp": true,
	".gif":  true,
	".svg":  true,
	".avif": true,
	".bmp":  true,
	".mp4":  true,
	".webm": true,
	".mp3":  true,
	".wav":  true,
	".ogg":  true,
}

// DocSummary is the lightweight metadata card returned in listings and search results.
type DocSummary struct {
	ID             string   `json:"id"`
	Path           string   `json:"path"`
	Slug           string   `json:"slug"`
	Folder         string   `json:"folder"`
	Title          string   `json:"title"`
	Type           string   `json:"type"`
	Status         string   `json:"status"`
	Topic          string   `json:"topic,omitempty"`
	Aliases        []string `json:"aliases,omitempty"`
	Tags           []string `json:"tags,omitempty"`
	Summary        string   `json:"summary,omitempty"`
	Pinned         bool     `json:"pinned,omitempty"`
	Related        []string `json:"related,omitempty"`
	Contradicts    []string `json:"contradicts,omitempty"`
	Assets         []string `json:"assets,omitempty"`
	HasFrontmatter bool     `json:"hasFrontmatter"`
	WordCount      int      `json:"wordCount"`
	HeadingCount   int      `json:"headingCount"`
	LinkCount      int      `json:"linkCount"`
	BacklinkCount  int      `json:"backlinkCount"`
	SizeBytes      int64    `json:"sizeBytes"`
	SHA256         string   `json:"sha256"`
	UpdatedAt      string   `json:"updatedAt"`
	Snippet        string   `json:"snippet,omitempty"`
	Score          int      `json:"score,omitempty"`
}

// DocDetail is the full document payload including raw markdown, body, headings, links, relations, and mentions.
type DocDetail struct {
	DocSummary
	Frontmatter      Frontmatter       `json:"frontmatter"`
	Raw              string            `json:"raw"`
	Body             string            `json:"body"`
	Headings         []Heading         `json:"headings,omitempty"`
	Links            []DocLink         `json:"links,omitempty"`
	Relations        []Relation        `json:"relations,omitempty"`
	Inbound          []InboundRelation `json:"inbound,omitempty"`
	Backlinks        []Backlink        `json:"backlinks,omitempty"`
	UnlinkedMentions []UnlinkedMention `json:"unlinkedMentions,omitempty"`
	Taxonomy         *Taxonomy         `json:"taxonomy,omitempty"`
	Writable         bool              `json:"writable"`
}

// FacetCount pairs a facet value with its document count.
type FacetCount struct {
	Value string `json:"value"`
	Count int    `json:"count"`
}

// DocFacets aggregates filter counts across all indexed documents.
type DocFacets struct {
	Types    []FacetCount `json:"types"`
	Statuses []FacetCount `json:"statuses"`
	Topics   []FacetCount `json:"topics"`
	Tags     []FacetCount `json:"tags"`
	Folders  []FacetCount `json:"folders"`
}

// TemplateInfo describes a document creation template.
type TemplateInfo struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Type        string `json:"type"`
	Description string `json:"description"`
	DefaultDir  string `json:"defaultDir"`
	Custom      bool   `json:"custom,omitempty"`
}

// ListFilter narrows results returned by Repo.List.
type ListFilter struct {
	Query      string
	Type       string
	Status     string
	Topic      string
	ExactTopic bool
	Tag        string
	Folder     string
	PinnedOnly bool
	Refresh    bool
}

// ListResult is returned by Repo.List.
type ListResult struct {
	Enabled   bool                `json:"enabled"`
	Writable  bool                `json:"writable"`
	Total     int                 `json:"total"`
	Docs      []DocSummary        `json:"docs"`
	Concepts  []ConceptIndexEntry `json:"concepts"`
	Taxonomy  *Taxonomy           `json:"taxonomy,omitempty"`
	LintCount int                 `json:"lintCount"`
	Facets    DocFacets           `json:"facets"`
	Templates []TemplateInfo      `json:"templates"`
}

// CreateDocRequest defines inputs for creating a new Markdown document or wiki page.
type CreateDocRequest struct {
	ID       string   `json:"id,omitempty"`
	Path     string   `json:"path"`
	Title    string   `json:"title,omitempty"`
	Type     string   `json:"type,omitempty"`
	Status   string   `json:"status,omitempty"`
	Topic    string   `json:"topic,omitempty"`
	Aliases  []string `json:"aliases,omitempty"`
	Tags     []string `json:"tags,omitempty"`
	Summary  string   `json:"summary,omitempty"`
	Pinned   bool     `json:"pinned,omitempty"`
	Template string   `json:"template,omitempty"`
	Body     string   `json:"body,omitempty"`
}

type cachedDoc struct {
	relPath        string
	modTime        time.Time
	sizeBytes      int64
	sha256         string
	raw            string
	body           string
	hasFrontmatter bool
	fm             Frontmatter
	summary        DocSummary
	headings       []Heading
	links          []DocLink
	searchLower    string
}

// Repo manages disk-first Markdown documents, frontmatter metadata, search, and backlinks for a project.
type Repo struct {
	rootDir             string
	enabledExplicit     *bool
	roots               []string
	includeRootMarkdown bool
	ignoreGlobs         []string
	writable            bool
	templatesDir        string

	mu    sync.RWMutex
	cache map[string]*cachedDoc
}

// NewRepo initializes a Markdown docs repository for a project config.
func NewRepo(cfg *config.ProjectConfig) *Repo {
	var docsCfg *config.DocsConfig
	if cfg != nil && cfg.ProjectManagement != nil {
		docsCfg = cfg.ProjectManagement.Docs
	}
	rootDir := "."
	if cfg != nil && strings.TrimSpace(cfg.RootDir) != "" {
		rootDir = cfg.RootDir
	}
	roots := []string{"wiki", "docs"}
	includeRootMD := true
	writable := true
	var enabledExplicit *bool
	var ignoreGlobs []string
	templatesDir := ""

	if docsCfg != nil {
		enabledExplicit = docsCfg.Enabled
		if len(docsCfg.Roots) > 0 {
			roots = append([]string(nil), docsCfg.Roots...)
		}
		if docsCfg.IncludeRootMarkdown != nil {
			includeRootMD = *docsCfg.IncludeRootMarkdown
		}
		if docsCfg.Writable != nil {
			writable = *docsCfg.Writable
		}
		ignoreGlobs = append([]string(nil), docsCfg.Ignore...)
		templatesDir = strings.TrimSpace(docsCfg.TemplatesDir)
	}

	return &Repo{
		rootDir:             rootDir,
		enabledExplicit:     enabledExplicit,
		roots:               roots,
		includeRootMarkdown: includeRootMD,
		ignoreGlobs:         ignoreGlobs,
		writable:            writable,
		templatesDir:        templatesDir,
		cache:               make(map[string]*cachedDoc),
	}
}

// Enabled reports whether docs browsing is enabled for this project.
func (r *Repo) Enabled() bool {
	if r.enabledExplicit != nil {
		return *r.enabledExplicit
	}
	return true
}

// Writable reports whether in-browser editing and creation are permitted.
func (r *Repo) Writable() bool {
	return r.Enabled() && r.writable
}

// List scans/refreshes Markdown docs, builds taxonomy/concepts/facets/relations, and applies filters.
func (r *Repo) List(filter ListFilter) (ListResult, error) {
	if !r.Enabled() {
		return ListResult{
			Enabled:   false,
			Writable:  false,
			Docs:      []DocSummary{},
			Concepts:  []ConceptIndexEntry{},
			Facets:    DocFacets{Types: []FacetCount{}, Statuses: []FacetCount{}, Topics: []FacetCount{}, Tags: []FacetCount{}, Folders: []FacetCount{}},
			Templates: []TemplateInfo{},
		}, nil
	}

	items, resolver, outbound, inbound, backlinksMap, tax, err := r.scanGraph(filter.Refresh)
	if err != nil {
		return ListResult{}, err
	}
	_ = resolver

	facets := buildFacets(items)
	concepts := buildConceptIndex(items)
	lintRep := computeWikiLint(items, tax, outbound, inbound)

	qTokens := tokenizeQuery(filter.Query)
	wantType := normalizeSlugToken(filter.Type)
	wantStatus := normalizeStatus(filter.Status)
	wantTopic := normalizeSlugToken(filter.Topic)
	var topicSet map[string]bool
	if wantTopic != "" && wantTopic != "all" {
		if filter.ExactTopic {
			topicSet = map[string]bool{wantTopic: true}
		} else {
			topicSet = tax.SubtreeTopics(wantTopic)
		}
	}
	wantTag := strings.ToLower(strings.TrimSpace(filter.Tag))
	wantFolder := strings.Trim(filepath.ToSlash(strings.TrimSpace(filter.Folder)), "/")

	out := make([]DocSummary, 0, len(items))
	for _, it := range items {
		sum := it.summary
		sum.BacklinkCount = len(backlinksMap[it.relPath])

		if filter.PinnedOnly && !sum.Pinned {
			continue
		}
		if wantType != "" && wantType != "all" && sum.Type != wantType {
			continue
		}
		if wantStatus != "" && wantStatus != "all" && sum.Status != wantStatus {
			continue
		}
		if len(topicSet) > 0 && !topicSet[sum.Topic] {
			continue
		}
		if wantTag != "" && !containsString(sum.Tags, wantTag) {
			continue
		}
		if wantFolder != "" {
			if wantFolder == "(root)" {
				if sum.Folder != "" {
					continue
				}
			} else if sum.Folder != wantFolder && !strings.HasPrefix(sum.Folder, wantFolder+"/") {
				continue
			}
		}
		if len(qTokens) > 0 {
			score, snippet := scoreDoc(it, qTokens)
			if score == 0 {
				continue
			}
			sum.Score = score
			sum.Snippet = snippet
		}
		out = append(out, sum)
	}

	sort.Slice(out, func(i, j int) bool {
		if len(qTokens) > 0 && out[i].Score != out[j].Score {
			return out[i].Score > out[j].Score
		}
		if out[i].Pinned != out[j].Pinned {
			return out[i].Pinned
		}
		return out[i].Path < out[j].Path
	})

	return ListResult{
		Enabled:   true,
		Writable:  r.Writable(),
		Total:     len(items),
		Docs:      out,
		Concepts:  concepts,
		Taxonomy:  tax,
		LintCount: lintRep.TotalIssues,
		Facets:    facets,
		Templates: r.listTemplates(tax),
	}, nil
}

// Taxonomy returns the project's optional taxonomy.yml (nil if absent).
func (r *Repo) Taxonomy() (*Taxonomy, error) {
	if !r.Enabled() {
		return nil, nil
	}
	return LoadTaxonomy(r.rootDir)
}

// TaxonomyReport returns taxonomy.yml along with full page coverage, topic hierarchy counts,
// unsorted pages, and unlisted type/tag/topic drift.
func (r *Repo) TaxonomyReport() (TaxonomyReport, error) {
	if !r.Enabled() {
		return TaxonomyReport{
			Topics: []TaxonomyTopicCoverage{},
			Types:  []TaxonomyTermCoverage{},
			Tags:   []TaxonomyTermCoverage{},
		}, nil
	}
	items, _, outbound, inbound, _, tax, err := r.scanGraph(false)
	if err != nil {
		return TaxonomyReport{}, err
	}
	lint := computeWikiLint(items, tax, outbound, inbound)
	return computeTaxonomyReport(items, tax, lint), nil
}

// Lint runs non-blocking advisory wiki health checks (broken links, alias/id collisions, taxonomy hints, orphans).
func (r *Repo) Lint() (LintReport, error) {
	if !r.Enabled() {
		return LintReport{Issues: []LintIssue{}}, nil
	}
	items, _, outbound, inbound, _, tax, err := r.scanGraph(false)
	if err != nil {
		return LintReport{}, err
	}
	return computeWikiLint(items, tax, outbound, inbound), nil
}

// Get loads a single Markdown document by relative path OR canonical ID/slug/alias,
// returning full content, headings, typed relations, inbound links, and unlinked mentions.
func (r *Repo) Get(pathOrRef string) (*DocDetail, error) {
	if !r.Enabled() {
		return nil, ErrNotFound
	}
	items, resolver, outbound, inbound, backlinksMap, tax, err := r.scanGraph(false)
	if err != nil {
		return nil, err
	}

	var found *cachedDoc
	var cleanRel string

	// Try direct confined path first when it ends in .md, then fall back to canonical concept resolution.
	trimmed := strings.TrimSpace(pathOrRef)
	if strings.HasSuffix(strings.ToLower(trimmed), ".md") {
		if cr, absPath, cerr := r.confineDocPath(trimmed); cerr == nil {
			cleanRel = cr
			for _, it := range items {
				if it.relPath == cleanRel {
					found = it
					break
				}
			}
			if found == nil {
				if info, serr := os.Stat(absPath); serr == nil && !info.IsDir() {
					if loaded, lerr := loadDocFile(cleanRel, absPath, info); lerr == nil {
						found = loaded
					}
				}
			}
		} else if !strings.Contains(trimmed, "..") {
			// Fall through to resolver
		} else {
			return nil, cerr
		}
	}

	if found == nil {
		if resolved := resolver.resolve(trimmed); resolved != nil {
			found = resolved
			cleanRel = resolved.relPath
		}
	}
	if found == nil {
		if strings.Contains(trimmed, "..") {
			return nil, ErrInvalidPath
		}
		return nil, ErrNotFound
	}

	bl := backlinksMap[cleanRel]
	inRels := inbound[cleanRel]
	outRels := outbound[cleanRel]
	mentions := computeUnlinkedMentions(found, items, inRels)

	sum := found.summary
	sum.BacklinkCount = len(bl)
	return &DocDetail{
		DocSummary:       sum,
		Frontmatter:      found.fm,
		Raw:              found.raw,
		Body:             found.body,
		Headings:         found.headings,
		Links:            found.links,
		Relations:        outRels,
		Inbound:          inRels,
		Backlinks:        bl,
		UnlinkedMentions: mentions,
		Taxonomy:         tax,
		Writable:         r.Writable(),
	}, nil
}

// LinkMention wraps the first unlinked occurrence of matchedTerm inside sourcePath with a [[wikilink]]
// pointing to targetPathOrID, saving atomically.
func (r *Repo) LinkMention(sourcePath, targetPathOrID, matchedTerm string) (*DocDetail, error) {
	if !r.Writable() {
		return nil, ErrReadOnly
	}
	targetDoc, err := r.Get(targetPathOrID)
	if err != nil {
		return nil, err
	}
	cleanSrc, absSrc, err := r.confineDocPath(sourcePath)
	if err != nil {
		return nil, err
	}
	rawBytes, err := os.ReadFile(absSrc)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	term := strings.TrimSpace(matchedTerm)
	if term == "" {
		term = targetDoc.Title
	}
	updated, ok := replaceFirstUnlinkedMention(string(rawBytes), targetDoc.Title, term)
	if !ok {
		return nil, fmt.Errorf("no unlinked mention of %q found in %s", term, cleanSrc)
	}
	if err := writeFileAtomic(absSrc, []byte(updated)); err != nil {
		return nil, err
	}
	r.invalidatePath(cleanSrc)
	return r.Get(targetDoc.Path)
}

// Save writes full Markdown content atomically with optimistic SHA-256 conflict detection.
func (r *Repo) Save(relPath, raw, expectedSHA256 string) (*DocDetail, error) {
	if !r.Writable() {
		return nil, ErrReadOnly
	}
	cleanRel, absPath, err := r.confineDocPath(relPath)
	if err != nil {
		return nil, err
	}
	existing, err := os.ReadFile(absPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if expectedSHA256 != "" && sha256Hex(existing) != strings.TrimSpace(expectedSHA256) {
		return nil, ErrConflict
	}
	if err := writeFileAtomic(absPath, []byte(raw)); err != nil {
		return nil, err
	}
	r.invalidatePath(cleanRel)
	return r.Get(cleanRel)
}

// PatchMeta updates frontmatter fields cleanly without altering the Markdown body.
func (r *Repo) PatchMeta(relPath string, patch FrontmatterPatch, expectedSHA256 string) (*DocDetail, error) {
	if !r.Writable() {
		return nil, ErrReadOnly
	}
	cleanRel, absPath, err := r.confineDocPath(relPath)
	if err != nil {
		return nil, err
	}
	existing, err := os.ReadFile(absPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if expectedSHA256 != "" && sha256Hex(existing) != strings.TrimSpace(expectedSHA256) {
		return nil, ErrConflict
	}
	updated := ApplyFrontmatterPatch(string(existing), patch)
	if err := writeFileAtomic(absPath, []byte(updated)); err != nil {
		return nil, err
	}
	r.invalidatePath(cleanRel)
	return r.Get(cleanRel)
}

// Create creates a new Markdown document from a built-in or project template.
func (r *Repo) Create(req CreateDocRequest) (*DocDetail, error) {
	if !r.Writable() {
		return nil, ErrReadOnly
	}
	rawPath := strings.TrimSpace(req.Path)
	if rawPath == "" {
		return nil, fmt.Errorf("%w: path is required", ErrInvalidPath)
	}
	if !strings.HasSuffix(strings.ToLower(rawPath), ".md") {
		rawPath += ".md"
	}
	cleanRel, absPath, err := r.confineDocPath(rawPath)
	if err != nil {
		return nil, err
	}
	if _, err := os.Stat(absPath); err == nil {
		return nil, ErrExists
	}

	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = humanizeFilename(cleanRel)
	}
	docType := normalizeSlugToken(req.Type)
	tplID := normalizeSlugToken(req.Template)
	if docType == "" {
		if tplID != "" {
			docType = tplID
		} else {
			docType = inferTypeFromPath(cleanRel)
		}
	}
	status := normalizeStatus(req.Status)
	if status == "" {
		status = "draft"
	}

	body := strings.TrimSpace(req.Body)
	if body == "" {
		body = r.renderTemplateBody(tplID, title)
	}

	fm := Frontmatter{
		ID:      normalizeSlugToken(req.ID),
		Title:   title,
		Type:    docType,
		Status:  status,
		Topic:   normalizeSlugToken(req.Topic),
		Aliases: normalizePreserveCaseList(req.Aliases),
		Tags:    normalizeStringList(req.Tags, true),
		Summary: strings.TrimSpace(req.Summary),
		Pinned:  req.Pinned,
		Updated: time.Now().UTC().Format("2006-01-02"),
	}
	if fm.ID == "" && strings.HasPrefix(cleanRel, "wiki/") {
		fm.ID = normalizeSlugToken(strings.TrimSuffix(path.Base(cleanRel), ".md"))
	}
	full := RenderFrontmatterBlock(fm) + "\n" + body + "\n"

	if err := os.MkdirAll(filepath.Dir(absPath), 0o755); err != nil {
		return nil, err
	}
	if err := writeFileAtomic(absPath, []byte(full)); err != nil {
		return nil, err
	}
	r.invalidatePath(cleanRel)
	return r.Get(cleanRel)
}

// ResolveMediaPath resolves a relative image/media path referenced inside a Markdown document.
func (r *Repo) ResolveMediaPath(docRelPath, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", ErrInvalidPath
	}
	if idx := strings.IndexAny(ref, "?#"); idx >= 0 {
		ref = ref[:idx]
	}
	ext := strings.ToLower(filepath.Ext(ref))
	if !allowedDocMediaExts[ext] {
		return "", fmt.Errorf("%w: %s", ErrUnsupported, ext)
	}

	rootAbs, err := filepath.Abs(r.rootDir)
	if err != nil {
		return "", err
	}

	var candidate string
	if strings.HasPrefix(ref, "/") {
		candidate = filepath.Join(rootAbs, filepath.FromSlash(strings.TrimPrefix(ref, "/")))
	} else {
		docDir := ""
		if strings.TrimSpace(docRelPath) != "" {
			cleanDoc, _, err := r.confineDocPath(docRelPath)
			if err != nil {
				return "", err
			}
			docDir = path.Dir(cleanDoc)
			if docDir == "." {
				docDir = ""
			}
		}
		joined := path.Clean(path.Join(docDir, filepath.ToSlash(ref)))
		if strings.HasPrefix(joined, "..") {
			return "", ErrInvalidPath
		}
		candidate = filepath.Join(rootAbs, filepath.FromSlash(joined))
	}

	candAbs, err := filepath.Abs(candidate)
	if err != nil {
		return "", ErrInvalidPath
	}
	if candAbs != rootAbs && !strings.HasPrefix(candAbs, rootAbs+string(filepath.Separator)) {
		return "", ErrInvalidPath
	}
	info, err := os.Stat(candAbs)
	if err != nil || info.IsDir() {
		return "", ErrNotFound
	}
	return candAbs, nil
}

func (r *Repo) confineDocPath(relPath string) (string, string, error) {
	clean := path.Clean(strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(relPath)), "/"))
	if clean == "" || clean == "." || strings.HasPrefix(clean, "../") || clean == ".." {
		return "", "", fmt.Errorf("%w: %q", ErrInvalidPath, relPath)
	}
	if !strings.HasSuffix(strings.ToLower(clean), ".md") {
		return "", "", fmt.Errorf("%w: only .md files are supported", ErrInvalidPath)
	}
	rootAbs, err := filepath.Abs(r.rootDir)
	if err != nil {
		return "", "", err
	}
	absPath, err := filepath.Abs(filepath.Join(rootAbs, filepath.FromSlash(clean)))
	if err != nil {
		return "", "", err
	}
	if !strings.HasPrefix(absPath, rootAbs+string(filepath.Separator)) {
		return "", "", fmt.Errorf("%w: path escapes project root", ErrInvalidPath)
	}
	return clean, absPath, nil
}

func (r *Repo) invalidatePath(cleanRel string) {
	r.mu.Lock()
	delete(r.cache, cleanRel)
	r.mu.Unlock()
}

func (r *Repo) scanGraph(forceRefresh bool) ([]*cachedDoc, *conceptResolver, map[string][]Relation, map[string][]InboundRelation, map[string][]Backlink, *Taxonomy, error) {
	items, err := r.scanItems(forceRefresh)
	if err != nil {
		return nil, nil, nil, nil, nil, nil, err
	}
	tax, _ := LoadTaxonomy(r.rootDir)
	resolver := newConceptResolver(items)
	outbound, inbound, backlinks := computeRelationsGraph(items, resolver)
	return items, resolver, outbound, inbound, backlinks, tax, nil
}

func (r *Repo) scanItems(forceRefresh bool) ([]*cachedDoc, error) {
	rootAbs, err := filepath.Abs(r.rootDir)
	if err != nil {
		return nil, err
	}

	discovered := map[string]fs.FileInfo{}
	addFile := func(abs string, info fs.FileInfo) {
		rel, err := filepath.Rel(rootAbs, abs)
		if err != nil {
			return
		}
		relSlash := filepath.ToSlash(rel)
		if relSlash == "" || strings.HasPrefix(relSlash, "..") {
			return
		}
		if r.isIgnored(relSlash) {
			return
		}
		discovered[relSlash] = info
	}

	// 1. Optional top-level *.md files (README.md, AGENTS.md, ARCHITECTURE.md, etc.)
	if r.includeRootMarkdown {
		if entries, err := os.ReadDir(rootAbs); err == nil {
			for _, ent := range entries {
				if ent.IsDir() {
					continue
				}
				if strings.HasSuffix(strings.ToLower(ent.Name()), ".md") {
					if info, err := ent.Info(); err == nil {
						addFile(filepath.Join(rootAbs, ent.Name()), info)
					}
				}
			}
		}
	}

	// 2. Configured roots (default ["docs"]) walked recursively
	for _, root := range r.roots {
		cleanRoot := strings.TrimSpace(root)
		if cleanRoot == "" {
			continue
		}
		startAbs := filepath.Join(rootAbs, filepath.FromSlash(cleanRoot))
		info, err := os.Stat(startAbs)
		if err != nil || !info.IsDir() {
			continue
		}
		_ = filepath.WalkDir(startAbs, func(p string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return nil
			}
			if d.IsDir() {
				name := d.Name()
				if p != startAbs && defaultIgnoredDirs[name] {
					return filepath.SkipDir
				}
				if rel, err := filepath.Rel(rootAbs, p); err == nil {
					if r.isIgnored(filepath.ToSlash(rel)) {
						return filepath.SkipDir
					}
				}
				return nil
			}
			if !strings.HasSuffix(strings.ToLower(d.Name()), ".md") {
				return nil
			}
			if fi, err := d.Info(); err == nil {
				addFile(p, fi)
			}
			return nil
		})
	}

	r.mu.Lock()
	// Drop removed files from cache
	for k := range r.cache {
		if _, ok := discovered[k]; !ok {
			delete(r.cache, k)
		}
	}

	items := make([]*cachedDoc, 0, len(discovered))
	for relSlash, info := range discovered {
		if !forceRefresh {
			if prev, ok := r.cache[relSlash]; ok && prev.sizeBytes == info.Size() && prev.modTime.Equal(info.ModTime().UTC()) {
				items = append(items, prev)
				continue
			}
		}
		absPath := filepath.Join(rootAbs, filepath.FromSlash(relSlash))
		loaded, err := loadDocFile(relSlash, absPath, info)
		if err != nil {
			continue
		}
		r.cache[relSlash] = loaded
		items = append(items, loaded)
	}
	r.mu.Unlock()

	sort.Slice(items, func(i, j int) bool {
		return items[i].relPath < items[j].relPath
	})

	return items, nil
}

func (r *Repo) isIgnored(relSlash string) bool {
	parts := strings.Split(relSlash, "/")
	for _, seg := range parts[:len(parts)-1] {
		if defaultIgnoredDirs[seg] {
			return true
		}
	}
	for _, pat := range r.ignoreGlobs {
		pat = strings.TrimSpace(filepath.ToSlash(pat))
		if pat == "" {
			continue
		}
		if matchSimpleGlob(pat, relSlash) {
			return true
		}
	}
	return false
}

func matchSimpleGlob(pattern, target string) bool {
	if strings.HasSuffix(pattern, "/**") {
		prefix := strings.TrimSuffix(pattern, "/**")
		return target == prefix || strings.HasPrefix(target, prefix+"/")
	}
	if ok, _ := path.Match(pattern, target); ok {
		return true
	}
	if ok, _ := path.Match(pattern, path.Base(target)); ok {
		return true
	}
	return false
}

func loadDocFile(relSlash, absPath string, info fs.FileInfo) (*cachedDoc, error) {
	rawBytes, err := os.ReadFile(absPath)
	if err != nil {
		return nil, err
	}
	raw := string(rawBytes)
	parsed := ParseFrontmatter(raw)
	headings, links, firstH1, fallbackSummary, wordCount := ExtractBodyMetadata(relSlash, parsed.Body, parsed.BodyStartLine)

	title := parsed.Frontmatter.Title
	if title == "" {
		title = firstH1
	}
	if title == "" {
		title = humanizeFilename(relSlash)
	}
	docType := parsed.Frontmatter.Type
	if docType == "" {
		docType = inferTypeFromPath(relSlash)
	}
	status := parsed.Frontmatter.Status
	if status == "" {
		status = "active"
	}
	summaryText := parsed.Frontmatter.Summary
	if summaryText == "" {
		summaryText = fallbackSummary
	}

	folder := path.Dir(relSlash)
	if folder == "." {
		folder = ""
	}
	slug := strings.TrimSuffix(relSlash, path.Ext(relSlash))
	canonicalID := parsed.Frontmatter.ID
	if canonicalID == "" {
		canonicalID = normalizeSlugToken(strings.TrimSuffix(path.Base(relSlash), path.Ext(relSlash)))
	}
	hash := sha256Hex(rawBytes)
	modTime := info.ModTime().UTC()

	sum := DocSummary{
		ID:             canonicalID,
		Path:           relSlash,
		Slug:           slug,
		Folder:         folder,
		Title:          title,
		Type:           docType,
		Status:         status,
		Topic:          parsed.Frontmatter.Topic,
		Aliases:        parsed.Frontmatter.Aliases,
		Tags:           parsed.Frontmatter.Tags,
		Summary:        summaryText,
		Pinned:         parsed.Frontmatter.Pinned,
		Related:        parsed.Frontmatter.Related,
		Contradicts:    parsed.Frontmatter.Contradicts,
		Assets:         parsed.Frontmatter.Assets,
		HasFrontmatter: parsed.HasFrontmatter,
		WordCount:      wordCount,
		HeadingCount:   len(headings),
		LinkCount:      len(links),
		SizeBytes:      info.Size(),
		SHA256:         hash,
		UpdatedAt:      modTime.Format(time.RFC3339),
	}

	return &cachedDoc{
		relPath:        relSlash,
		modTime:        modTime,
		sizeBytes:      info.Size(),
		sha256:         hash,
		raw:            raw,
		body:           parsed.Body,
		hasFrontmatter: parsed.HasFrontmatter,
		fm:             parsed.Frontmatter,
		summary:        sum,
		headings:       headings,
		links:          links,
		searchLower:    strings.ToLower(parsed.Body),
	}, nil
}

func buildFacets(items []*cachedDoc) DocFacets {
	types := map[string]int{}
	statuses := map[string]int{}
	topics := map[string]int{}
	tags := map[string]int{}
	folders := map[string]int{}

	for _, it := range items {
		types[it.summary.Type]++
		statuses[it.summary.Status]++
		if it.summary.Topic != "" {
			topics[it.summary.Topic]++
		}
		for _, t := range it.summary.Tags {
			tags[t]++
		}
		f := it.summary.Folder
		if f == "" {
			f = "(root)"
		}
		folders[f]++
	}

	return DocFacets{
		Types:    sortFacets(types),
		Statuses: sortFacets(statuses),
		Topics:   sortFacets(topics),
		Tags:     sortFacets(tags),
		Folders:  sortFacets(folders),
	}
}

func sortFacets(m map[string]int) []FacetCount {
	out := make([]FacetCount, 0, len(m))
	for k, v := range m {
		out = append(out, FacetCount{Value: k, Count: v})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Count != out[j].Count {
			return out[i].Count > out[j].Count
		}
		return out[i].Value < out[j].Value
	})
	return out
}

func tokenizeQuery(q string) []string {
	fields := strings.Fields(strings.ToLower(strings.TrimSpace(q)))
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		if f != "" {
			out = append(out, f)
		}
	}
	return out
}

func scoreDoc(it *cachedDoc, tokens []string) (int, string) {
	titleLower := strings.ToLower(it.summary.Title)
	idLower := strings.ToLower(it.summary.ID)
	aliasesLower := strings.ToLower(strings.Join(it.summary.Aliases, " "))
	pathLower := strings.ToLower(it.summary.Path)
	summaryLower := strings.ToLower(it.summary.Summary)
	typeLower := strings.ToLower(it.summary.Type)
	topicLower := strings.ToLower(it.summary.Topic)
	tagsJoined := strings.ToLower(strings.Join(it.summary.Tags, " "))

	var headingText strings.Builder
	for _, h := range it.headings {
		headingText.WriteString(strings.ToLower(h.Text))
		headingText.WriteByte(' ')
	}
	headingsLower := headingText.String()

	total := 0
	firstBodyIdx := -1
	for _, tok := range tokens {
		tokScore := 0
		if strings.Contains(titleLower, tok) || (idLower != "" && strings.Contains(idLower, tok)) {
			tokScore += 40
		}
		if aliasesLower != "" && strings.Contains(aliasesLower, tok) {
			tokScore += 36
		}
		if strings.Contains(pathLower, tok) {
			tokScore += 25
		}
		if strings.Contains(tagsJoined, tok) || strings.Contains(typeLower, tok) || (topicLower != "" && strings.Contains(topicLower, tok)) {
			tokScore += 30
		}
		if strings.Contains(summaryLower, tok) {
			tokScore += 20
		}
		if strings.Contains(headingsLower, tok) {
			tokScore += 18
		}
		if idx := strings.Index(it.searchLower, tok); idx >= 0 {
			tokScore += 10
			if firstBodyIdx == -1 || idx < firstBodyIdx {
				firstBodyIdx = idx
			}
		}
		if tokScore == 0 {
			return 0, ""
		}
		total += tokScore
	}

	snippet := ""
	if firstBodyIdx >= 0 && len(it.body) > 0 {
		snippet = extractSnippet(it.body, firstBodyIdx, 180)
	}
	return total, snippet
}

func extractSnippet(body string, matchIdx, maxLen int) string {
	if matchIdx < 0 || matchIdx >= len(body) {
		return ""
	}
	start := matchIdx - 50
	if start < 0 {
		start = 0
	}
	// Advance to UTF-8 rune boundary & word start
	for start > 0 && start < len(body) && (body[start]&0xC0) == 0x80 {
		start++
	}
	end := start + maxLen
	if end > len(body) {
		end = len(body)
	}
	for end < len(body) && (body[end]&0xC0) == 0x80 {
		end--
	}
	seg := strings.ReplaceAll(body[start:end], "\n", " ")
	seg = strings.Join(strings.Fields(seg), " ")
	if start > 0 {
		seg = "…" + seg
	}
	if end < len(body) {
		seg = seg + "…"
	}
	return seg
}

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func writeFileAtomic(absPath string, data []byte) error {
	dir := filepath.Dir(absPath)
	tmp, err := os.CreateTemp(dir, ".studio-doc-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, absPath); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

var builtinTemplates = []TemplateInfo{
	{ID: "concept", Label: "Concept", Type: "concept", Description: "Canonical definition of a concept, mechanic, or rule", DefaultDir: "wiki/concepts"},
	{ID: "entity", Label: "Entity", Type: "entity", Description: "Character, place, faction, or item canon page", DefaultDir: "wiki/entities"},
	{ID: "note", Label: "Note", Type: "note", Description: "General working note or scratchpad", DefaultDir: "docs"},
	{ID: "spec", Label: "Design Spec", Type: "spec", Description: "Feature or system specification with goals and plan", DefaultDir: "docs/specs"},
	{ID: "adr", Label: "Decision (ADR)", Type: "adr", Description: "Architecture or art-direction decision record", DefaultDir: "docs/adr"},
	{ID: "art-direction", Label: "Art Direction", Type: "art-direction", Description: "Visual style, palette, lighting, and reference guide", DefaultDir: "docs/art"},
	{ID: "reference", Label: "Reference", Type: "reference", Description: "Stable reference or conventions guide", DefaultDir: "docs"},
	{ID: "playbook", Label: "Playbook", Type: "playbook", Description: "Operational workflow, commands, and dev log", DefaultDir: "docs/pipelines"},
}

func (r *Repo) listTemplates(tax *Taxonomy) []TemplateInfo {
	out := make([]TemplateInfo, 0, len(builtinTemplates)+8)
	seen := map[string]int{}

	// Taxonomy types appear first so wiki/novel-crew projects get first-class templates for character, place, world, etc.
	if tax != nil {
		for _, t := range tax.Types {
			if t.Name == "" {
				continue
			}
			dir := "wiki/" + t.Name + "s"
			if strings.HasSuffix(t.Name, "s") || t.Name == "world" || t.Name == "style" || t.Name == "timeline" || t.Name == "outline" {
				dir = "wiki"
			}
			info := TemplateInfo{
				ID:          t.Name,
				Label:       humanizeFilename(t.Name + ".md"),
				Type:        t.Name,
				Description: t.Description,
				DefaultDir:  dir,
			}
			seen[t.Name] = len(out)
			out = append(out, info)
		}
	}

	for _, b := range builtinTemplates {
		if _, ok := seen[b.ID]; !ok {
			seen[b.ID] = len(out)
			out = append(out, b)
		}
	}

	if r.templatesDir == "" {
		return out
	}
	rootAbs, err := filepath.Abs(r.rootDir)
	if err != nil {
		return out
	}
	tplAbs := filepath.Join(rootAbs, filepath.FromSlash(r.templatesDir))
	entries, err := os.ReadDir(tplAbs)
	if err != nil {
		return out
	}
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(strings.ToLower(ent.Name()), ".md") {
			continue
		}
		id := normalizeSlugToken(strings.TrimSuffix(ent.Name(), path.Ext(ent.Name())))
		info := TemplateInfo{
			ID:          id,
			Label:       humanizeFilename(ent.Name()),
			Type:        id,
			Description: "Project template (" + path.Join(r.templatesDir, ent.Name()) + ")",
			DefaultDir:  "docs",
			Custom:      true,
		}
		if idx, ok := seen[id]; ok {
			out[idx] = info
		} else {
			seen[id] = len(out)
			out = append(out, info)
		}
	}
	return out
}

func (r *Repo) renderTemplateBody(tplID, title string) string {
	// Check project custom templates dir first.
	if r.templatesDir != "" && tplID != "" {
		rootAbs, err := filepath.Abs(r.rootDir)
		if err == nil {
			cand := filepath.Join(rootAbs, filepath.FromSlash(r.templatesDir), tplID+".md")
			if raw, err := os.ReadFile(cand); err == nil {
				parsed := ParseFrontmatter(string(raw))
				return strings.ReplaceAll(strings.TrimSpace(parsed.Body), "{{title}}", title)
			}
		}
	}

	switch tplID {
	case "concept":
		return fmt.Sprintf("# %s\n\n## Canonical Definition\n\n## Rules & Constraints\n\n- \n\n## Related Concepts\n\n- ", title)
	case "entity", "character":
		return fmt.Sprintf("# %s\n\n## Overview\n\n## Appearance & Visual Cues\n\n- \n\n## Relationships & Role\n\n- ", title)
	case "place", "world":
		return fmt.Sprintf("# %s\n\n## Overview\n\n## Atmosphere & Visual Notes\n\n- \n\n## Connected Locations\n\n- ", title)
	case "spec":
		return fmt.Sprintf("# %s\n\n## Goals\n\n- \n\n## Non-Goals\n\n- \n\n## Design\n\n## Open Questions\n\n- ", title)
	case "adr":
		return fmt.Sprintf("# %s\n\n## Context\n\n## Decision\n\n## Consequences\n\n- ", title)
	case "art-direction":
		return fmt.Sprintf("# %s\n\n## Visual Pillars\n\n- \n\n## Palette & Lighting\n\n## Reference Assets\n\n- ", title)
	case "playbook":
		return fmt.Sprintf("# %s\n\n## Workflow\n\n## Commands & Flags\n\n## Dev Log\n\n- ", title)
	default:
		return fmt.Sprintf("# %s\n\n", title)
	}
}
