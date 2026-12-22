package catalog

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

// AssetFile describes one runtime or authoring file attached to a catalog record.
type AssetFile struct {
	Path      string `json:"path"`      // repo-relative forward-slash path
	Mount     string `json:"mount"`     // mount name (for /media/<mount>/...)
	MountPath string `json:"mountPath"` // relative path inside mount
	Kind      string `json:"kind"`      // vdtm | splat | mesh | image | audio | video | definition | text | other
	Bytes     int64  `json:"bytes"`
	SHA256    string `json:"sha256"`
}

// AssetRecord is the universal catalog item exposed to the Studio UI and CLI.
type AssetRecord struct {
	ID             string      `json:"id"`
	Category       string      `json:"category"`
	Kind           string      `json:"kind"`
	Name           string      `json:"name"`
	PrimaryFile    *AssetFile  `json:"primaryFile,omitempty"`
	ThumbnailFile  *AssetFile  `json:"thumbnailFile,omitempty"`
	RuntimeFiles   []AssetFile `json:"runtimeFiles"`
	AuthoringFiles []AssetFile `json:"authoringFiles,omitempty"`
	ContentHash    string      `json:"contentHash"`
	TotalBytes     int64       `json:"totalBytes"`
	ProvenanceRefs []string    `json:"provenanceRefs,omitempty"`
	Editor         string      `json:"editor,omitempty"`
	EditorItemID   string      `json:"editorItemId,omitempty"`
}

// CategorySummary summarizes counts and sizes per category.
type CategorySummary struct {
	ID             string `json:"id"`
	Label          string `json:"label"`
	Count          int    `json:"count"`
	TotalBytes     int64  `json:"totalBytes"`
	Unprovenanced  int    `json:"unprovenanced"`
}

// ProvenanceReport captures manifest coverage, dangling refs, and unprovenanced assets.
type ProvenanceReport struct {
	SourceFiles   []string `json:"sourceFiles"`
	DanglingPaths []string `json:"danglingPaths"`
	Unprovenanced []string `json:"unprovenanced"`
}

// Snapshot is a complete point-in-time catalog index.
type Snapshot struct {
	Project        string            `json:"project"`
	Title          string            `json:"title"`
	Categories     []CategorySummary `json:"categories"`
	Records        []AssetRecord     `json:"records"`
	UnclaimedFiles []string          `json:"unclaimedFiles,omitempty"`
	Provenance     ProvenanceReport  `json:"provenance"`
}

type hashStamp struct {
	mtimeNS int64
	size    int64
	sum     string
}

// Indexer builds content-SHA256 catalog snapshots with an mtime/size hash cache
// so unchanged files avoid re-hashing while mtime-only shifts never alter content hashes.
type Indexer struct {
	cfg *config.ProjectConfig

	mu    sync.Mutex
	cache map[string]hashStamp
}

func NewIndexer(cfg *config.ProjectConfig) *Indexer {
	return &Indexer{
		cfg:   cfg,
		cache: make(map[string]hashStamp),
	}
}

var defaultIgnoreDirs = map[string]bool{
	".git":          true,
	"node_modules":  true,
	".asset-studio": true,
	"__pycache__":   true,
	".runtime":      true,
	"target":        true,
	"bin":           true,
	"obj":           true,
}

var pathRefRe = regexp.MustCompile(`[A-Za-z0-9_.\-/]+\.(?:png|jpg|jpeg|webp|glb|gltf|rstatmsh|rvdtm|vdtm|vsplat|spz|wav|ogg|mp3|mp4|webm|json|txt)`)

// Build scans the project according to its asset-studio.json rules and returns a fresh Snapshot.
func (idx *Indexer) Build() (*Snapshot, error) {
	provByPath, provFiles, dangling := idx.scanProvenance()
	claimed := map[string]bool{}
	records := make([]AssetRecord, 0)
	catLabels := map[string]string{}

	// Implicit motions/ rule: authored motion sources (<id>.motion.json) and their baked
	// clips (<id>.glb) group into one record per motion, whatever the configured layout.
	if rule, ok := idx.implicitMotionsRule(); ok {
		if recs := idx.scanCategoryRule(rule, claimed, provByPath); len(recs) > 0 {
			catLabels[rule.ID] = rule.Label
			records = append(records, recs...)
		}
	}

	if len(idx.cfg.Catalog.Categories) > 0 {
		for _, rule := range idx.cfg.Catalog.Categories {
			label := rule.Label
			if label == "" {
				label = strings.Title(rule.ID)
			}
			catLabels[rule.ID] = label
			recs := idx.scanCategoryRule(rule, claimed, provByPath)
			records = append(records, recs...)
		}
	} else {
		// Default zero-config auto-discovery across all mounts
		recs := idx.scanDefaultMounts(claimed, provByPath, catLabels)
		records = append(records, recs...)
	}

	// Discover pack-defined editor assets (vignettes, prefabs, attachments, sound banks, FX)
	// and annotate directory-scanned records in those categories with their matching editor.
	records = idx.enrichAndScanEditorPackAssets(records, claimed, provByPath, catLabels)

	sort.Slice(records, func(i, j int) bool {
		if records[i].Category != records[j].Category {
			return records[i].Category < records[j].Category
		}
		return records[i].ID < records[j].ID
	})

	// Build category summaries & unprovenanced list
	summaryMap := map[string]*CategorySummary{}
	for id, lbl := range catLabels {
		summaryMap[id] = &CategorySummary{ID: id, Label: lbl}
	}
	unprovenanced := make([]string, 0)
	for _, r := range records {
		cs, ok := summaryMap[r.Category]
		if !ok {
			cs = &CategorySummary{ID: r.Category, Label: strings.Title(r.Category)}
			summaryMap[r.Category] = cs
		}
		cs.Count++
		cs.TotalBytes += r.TotalBytes
		if len(r.ProvenanceRefs) == 0 && len(provFiles) > 0 {
			cs.Unprovenanced++
			if r.PrimaryFile != nil {
				unprovenanced = append(unprovenanced, r.PrimaryFile.Path)
			}
		}
	}
	categories := make([]CategorySummary, 0, len(summaryMap))
	for _, cs := range summaryMap {
		categories = append(categories, *cs)
	}
	sort.Slice(categories, func(i, j int) bool { return categories[i].ID < categories[j].ID })
	sort.Strings(unprovenanced)

	// Optional full-coverage unclaimed runtime audit
	var unclaimed []string
	if idx.cfg.Catalog.EnforceFullCoverage {
		if rtMount, ok := idx.cfg.Mounts["runtime"]; ok {
			rtDir := idx.cfg.ResolvePath(rtMount.Path)
			_ = filepath.WalkDir(rtDir, func(p string, d fs.DirEntry, err error) error {
				if err != nil {
					return nil
				}
				if d.IsDir() {
					if defaultIgnoreDirs[d.Name()] {
						return filepath.SkipDir
					}
					return nil
				}
				rel, rerr := filepath.Rel(idx.cfg.RootDir, p)
				if rerr != nil {
					return nil
				}
				rel = filepath.ToSlash(rel)
				relMount, _ := filepath.Rel(rtDir, p)
				relMount = filepath.ToSlash(relMount)
				if matchesIgnore(rel, relMount, idx.cfg.Catalog.Ignore) {
					return nil
				}
				if !claimed[rel] {
					unclaimed = append(unclaimed, rel)
				}
				return nil
			})
			sort.Strings(unclaimed)
		}
	}

	return &Snapshot{
		Project:        idx.cfg.Project,
		Title:          idx.cfg.Title,
		Categories:     categories,
		Records:        records,
		UnclaimedFiles: unclaimed,
		Provenance: ProvenanceReport{
			SourceFiles:   provFiles,
			DanglingPaths: dangling,
			Unprovenanced: unprovenanced,
		},
	}, nil
}

func (idx *Indexer) implicitMotionsRule() (config.CategoryRule, bool) {
	for _, r := range idx.cfg.Catalog.Categories {
		if r.ID == "motions" || filepath.Clean(r.Runtime) == "motions" {
			return config.CategoryRule{}, false
		}
	}
	if info, err := os.Stat(idx.cfg.ResolvePath("motions")); err != nil || !info.IsDir() {
		return config.CategoryRule{}, false
	}
	return config.CategoryRule{ID: "motions", Label: "Motions", Runtime: "motions", GroupBy: "file"}, true
}

func (idx *Indexer) scanCategoryRule(
	rule config.CategoryRule,
	claimed map[string]bool,
	provByPath map[string][]string,
) []AssetRecord {
	if rule.Runtime == "" {
		return nil
	}
	rtDir := idx.cfg.ResolvePath(rule.Runtime)
	info, err := os.Stat(rtDir)
	if err != nil || !info.IsDir() {
		return nil
	}
	extFilter := map[string]bool{}
	for _, e := range rule.Extensions {
		extFilter[strings.ToLower(e)] = true
	}

	grouped := map[string][]AssetFile{}
	_ = filepath.WalkDir(rtDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if defaultIgnoreDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		if len(extFilter) > 0 && !extFilter[strings.ToLower(filepath.Ext(p))] {
			return nil
		}
		af, ok := idx.makeAssetFile(p)
		if !ok {
			return nil
		}
		if claimed[af.Path] {
			return nil
		}
		claimed[af.Path] = true
		relToCat, _ := filepath.Rel(rtDir, p)
		relToCat = filepath.ToSlash(relToCat)
		key := categoryAssetKey(relToCat, rule.GroupBy)
		grouped[key] = append(grouped[key], af)
		return nil
	})

	// Optional sibling authoring directory linkage
	authGrouped := map[string][]AssetFile{}
	if rule.Authoring != "" {
		authDir := idx.cfg.ResolvePath(rule.Authoring)
		if ai, aerr := os.Stat(authDir); aerr == nil && ai.IsDir() {
			_ = filepath.WalkDir(authDir, func(p string, d fs.DirEntry, err error) error {
				if err != nil {
					return nil
				}
				if d.IsDir() {
					if defaultIgnoreDirs[d.Name()] {
						return filepath.SkipDir
					}
					return nil
				}
				af, ok := idx.makeAssetFile(p)
				if !ok {
					return nil
				}
				relToAuth, _ := filepath.Rel(authDir, p)
				relToAuth = filepath.ToSlash(relToAuth)
				key := categoryAssetKey(relToAuth, rule.GroupBy)
				authGrouped[key] = append(authGrouped[key], af)
				return nil
			})
		}
	}

	out := make([]AssetRecord, 0, len(grouped))
	for key, files := range grouped {
		recordKey := key
		if rule.KeyPrefix != "" {
			recordKey = rule.KeyPrefix + "/" + key
		}
		out = append(out, buildRecord(rule.ID, recordKey, files, authGrouped[key], provByPath))
	}
	return out
}

func (idx *Indexer) scanDefaultMounts(
	claimed map[string]bool,
	provByPath map[string][]string,
	catLabels map[string]string,
) []AssetRecord {
	var out []AssetRecord
	for mountName, mc := range idx.cfg.Mounts {
		root := idx.cfg.ResolvePath(mc.Path)
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if d.IsDir() {
				if defaultIgnoreDirs[d.Name()] {
					return filepath.SkipDir
				}
				return nil
			}
			kind := classifyKind(p)
			if kind == "other" || kind == "text" {
				return nil
			}
			af, ok := idx.makeAssetFile(p)
			if !ok {
				return nil
			}
			if claimed[af.Path] {
				return nil
			}
			claimed[af.Path] = true
			cat := kindToCategory(kind)
			if _, exists := catLabels[cat]; !exists {
				catLabels[cat] = strings.Title(cat)
			}
			id := strings.TrimSuffix(filepath.ToSlash(af.MountPath), filepath.Ext(af.MountPath))
			if mountName != "workspace" {
				id = mountName + "/" + id
			}
			out = append(out, buildRecord(cat, id, []AssetFile{af}, nil, provByPath))
			return nil
		})
	}
	return out
}

func buildRecord(
	category string,
	localKey string,
	runtimeFiles []AssetFile,
	authoringFiles []AssetFile,
	provByPath map[string][]string,
) AssetRecord {
	sort.Slice(runtimeFiles, func(i, j int) bool { return runtimeFiles[i].Path < runtimeFiles[j].Path })
	sort.Slice(authoringFiles, func(i, j int) bool { return authoringFiles[i].Path < authoringFiles[j].Path })

	primary := pickPrimary(runtimeFiles)
	thumb := pickThumbnail(primary, runtimeFiles, authoringFiles)
	kind := "other"
	if primary != nil {
		kind = primary.Kind
	}

	h := sha256.New()
	var totalBytes int64
	provSet := map[string]bool{}
	for _, f := range runtimeFiles {
		totalBytes += f.Bytes
		_, _ = io.WriteString(h, f.Path+":"+f.SHA256+"\n")
		for _, pref := range provByPath[f.Path] {
			provSet[pref] = true
		}
	}
	provRefs := make([]string, 0, len(provSet))
	for k := range provSet {
		provRefs = append(provRefs, k)
	}
	sort.Strings(provRefs)

	name := filepath.Base(localKey)
	return AssetRecord{
		ID:             category + "/" + localKey,
		Category:       category,
		Kind:           kind,
		Name:           name,
		PrimaryFile:    primary,
		ThumbnailFile:  thumb,
		RuntimeFiles:   runtimeFiles,
		AuthoringFiles: authoringFiles,
		ContentHash:    hex.EncodeToString(h.Sum(nil))[:16],
		TotalBytes:     totalBytes,
		ProvenanceRefs: provRefs,
	}
}

func categoryAssetKey(relSlash, groupBy string) string {
	switch strings.ToLower(strings.TrimSpace(groupBy)) {
	case "file":
		dir := filepath.ToSlash(filepath.Dir(relSlash))
		base := logicalAssetKey(filepath.Base(relSlash))
		base = stripTextureMapSuffix(base)
		if dir == "." || dir == "" {
			return base
		}
		return dir + "/" + base
	case "leaf":
		dir := filepath.ToSlash(filepath.Dir(relSlash))
		if dir == "." || dir == "" {
			return logicalAssetKey(filepath.Base(relSlash))
		}
		return dir
	default:
		parts := strings.Split(relSlash, "/")
		return logicalAssetKey(parts[0])
	}
}

func stripTextureMapSuffix(stem string) string {
	lower := strings.ToLower(stem)
	for _, suf := range []string{
		"-normal", "_normal",
		"-roughness", "_roughness", "-rough", "_rough",
		"-metallic", "_metallic", "-metal", "_metal",
		"-ao", "_ao",
		"-emissive", "_emissive",
		"-height", "_height",
		"-depth", "_depth",
	} {
		if strings.HasSuffix(lower, suf) && len(stem) > len(suf) {
			return stem[:len(stem)-len(suf)]
		}
	}
	return stem
}

func isAuxImageMap(path string) bool {
	base := strings.ToLower(filepath.Base(path))
	stem := strings.TrimSuffix(base, filepath.Ext(base))
	return stripTextureMapSuffix(stem) != stem || strings.HasSuffix(stem, "_mask") || strings.HasSuffix(stem, "-mask")
}

func logicalAssetKey(firstSegment string) string {
	lower := strings.ToLower(firstSegment)
	for _, suf := range []string{
		".vdtm_fallback.png",
		".vdtm_color.png",
		".vdtm_depth.png",
		".vdtm_face.png",
		".vdtm.glb",
		".vdtm",
		".prop-mesh.json",
		".motion.json",
		".sources.json",
	} {
		if strings.HasSuffix(lower, suf) {
			return firstSegment[:len(firstSegment)-len(suf)]
		}
	}
	return strings.TrimSuffix(firstSegment, filepath.Ext(firstSegment))
}

func pickThumbnail(primary *AssetFile, runtimeFiles, authoringFiles []AssetFile) *AssetFile {
	if primary != nil && primary.Kind == "image" {
		cp := *primary
		return &cp
	}
	scoreImage := func(f AssetFile, isAuthoring bool) int {
		if f.Kind != "image" {
			return -1
		}
		base := strings.ToLower(filepath.Base(f.Path))
		if strings.Contains(base, "depth") || strings.Contains(base, "mask") || strings.Contains(base, "normal") || strings.Contains(base, "rough") {
			return 5
		}
		switch base {
		case "source.png", "front.png", "reference.png", "cutout.png", "preview.png", "thumb.png", "thumbnail.png":
			return 100
		}
		if strings.HasSuffix(base, "_front.png") || strings.Contains(base, "portrait") || strings.Contains(base, "approved") {
			return 90
		}
		if strings.HasSuffix(base, ".vdtm_fallback.png") {
			return 80
		}
		if strings.HasSuffix(base, ".vdtm_color.png") {
			return 75
		}
		if strings.Contains(base, "sheet") || strings.Contains(base, "contact") {
			return 60
		}
		if !isAuthoring {
			return 70
		}
		return 40
	}
	var best *AssetFile
	bestScore := -1
	for _, f := range runtimeFiles {
		if sc := scoreImage(f, false); sc > bestScore {
			bestScore = sc
			cp := f
			best = &cp
		}
	}
	for _, f := range authoringFiles {
		if sc := scoreImage(f, true); sc > bestScore {
			bestScore = sc
			cp := f
			best = &cp
		}
	}
	return best
}

func pickPrimary(files []AssetFile) *AssetFile {
	if len(files) == 0 {
		return nil
	}
	priority := map[string]int{
		"splat":      1,
		"vdtm":       2,
		"mesh":       3,
		"video":      4,
		"image":      5,
		"audio":      6,
		"definition": 7,
		"text":       8,
		"other":      9,
	}
	bestIdx := 0
	bestRank := priority[files[0].Kind]
	isManifest := func(f AssetFile) bool {
		return strings.EqualFold(filepath.Base(f.Path), "character.json")
	}
	meshSubRank := func(f AssetFile) int {
		base := strings.ToLower(filepath.Base(f.Path))
		switch {
		case base == "textured.glb" || base == "final.glb":
			return 0
		case strings.HasPrefix(base, "cloth_collider") ||
			strings.HasPrefix(base, "proxy") ||
			strings.HasPrefix(base, "bare_base_body") ||
			strings.Contains(base, "_pre_") ||
			strings.HasPrefix(base, "raw_"):
			return 2
		default:
			return 1
		}
	}
	for i := 1; i < len(files); i++ {
		r := priority[files[i].Kind]
		better := r < bestRank
		if !better && r == bestRank {
			switch files[i].Kind {
			case "splat":
				better = isManifest(files[i]) && !isManifest(files[bestIdx])
			case "mesh":
				better = meshSubRank(files[i]) < meshSubRank(files[bestIdx])
			case "image":
				better = !isAuxImageMap(files[i].Path) && isAuxImageMap(files[bestIdx].Path)
			}
		}
		if better {
			bestRank = r
			bestIdx = i
		}
	}
	cp := files[bestIdx]
	return &cp
}

func (idx *Indexer) makeAssetFile(absPath string) (AssetFile, bool) {
	info, err := os.Stat(absPath)
	if err != nil || info.IsDir() {
		return AssetFile{}, false
	}
	mountName, mountRel := idx.findMount(absPath)
	relRoot, err := filepath.Rel(idx.cfg.RootDir, absPath)
	if err != nil || strings.HasPrefix(relRoot, "..") {
		if mountName == "" {
			return AssetFile{}, false
		}
		relRoot = mountName + "/" + mountRel
	} else {
		relRoot = filepath.ToSlash(relRoot)
	}
	sum, err := idx.hashFile(absPath, info)
	if err != nil {
		return AssetFile{}, false
	}
	return AssetFile{
		Path:      relRoot,
		Mount:     mountName,
		MountPath: mountRel,
		Kind:      classifyKind(absPath),
		Bytes:     info.Size(),
		SHA256:    sum,
	}, true
}

func (idx *Indexer) findMount(absPath string) (string, string) {
	bestMount := ""
	bestRel := ""
	bestDepth := -1
	for name, mc := range idx.cfg.Mounts {
		mRoot := idx.cfg.ResolvePath(mc.Path)
		rel, err := filepath.Rel(mRoot, absPath)
		if err != nil || strings.HasPrefix(rel, "..") {
			continue
		}
		depth := len(mRoot)
		if depth > bestDepth {
			bestDepth = depth
			bestMount = name
			bestRel = filepath.ToSlash(rel)
		}
	}
	return bestMount, bestRel
}

func (idx *Indexer) hashFile(absPath string, info os.FileInfo) (string, error) {
	mtime := info.ModTime().UnixNano()
	size := info.Size()

	idx.mu.Lock()
	if st, ok := idx.cache[absPath]; ok && st.mtimeNS == mtime && st.size == size {
		idx.mu.Unlock()
		return st.sum, nil
	}
	idx.mu.Unlock()

	f, err := os.Open(absPath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	sum := hex.EncodeToString(h.Sum(nil))

	idx.mu.Lock()
	idx.cache[absPath] = hashStamp{mtimeNS: mtime, size: size, sum: sum}
	idx.mu.Unlock()
	return sum, nil
}

func (idx *Indexer) scanProvenance() (map[string][]string, []string, []string) {
	byPath := map[string][]string{}
	sourceFiles := make([]string, 0)
	danglingSet := map[string]bool{}

	for _, pattern := range idx.cfg.Catalog.ProvenanceGlobs {
		fullPattern := idx.cfg.ResolvePath(pattern)
		matches, _ := filepath.Glob(fullPattern)
		for _, m := range matches {
			raw, err := os.ReadFile(m)
			if err != nil {
				continue
			}
			relSrc, _ := filepath.Rel(idx.cfg.RootDir, m)
			relSrc = filepath.ToSlash(relSrc)
			sourceFiles = append(sourceFiles, relSrc)

			found := pathRefRe.FindAllString(string(raw), -1)
			for _, ref := range found {
				clean := filepath.ToSlash(filepath.Clean(ref))
				if strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
					continue
				}
				byPath[clean] = append(byPath[clean], relSrc)
				if _, statErr := os.Stat(idx.cfg.ResolvePath(clean)); os.IsNotExist(statErr) {
					danglingSet[clean] = true
				}
			}
		}
	}
	sort.Strings(sourceFiles)
	dangling := make([]string, 0, len(danglingSet))
	for p := range danglingSet {
		dangling = append(dangling, p)
	}
	sort.Strings(dangling)
	return byPath, sourceFiles, dangling
}

func classifyKind(path string) string {
	lower := strings.ToLower(path)
	base := filepath.Base(lower)
	switch {
	case strings.HasSuffix(lower, ".rvdtm") || strings.HasSuffix(lower, ".vdtm"):
		return "vdtm"
	case strings.HasSuffix(lower, ".vsplat") || strings.HasSuffix(lower, ".spz") || strings.HasSuffix(lower, ".bbbin") || strings.HasSuffix(lower, ".bbsplat.json") || base == "character.json":
		return "splat"
	case strings.HasSuffix(lower, ".glb") || strings.HasSuffix(lower, ".gltf") || strings.HasSuffix(lower, ".prop-mesh.json") || strings.HasSuffix(lower, ".rstatmsh"):
		return "mesh"
	case strings.HasSuffix(lower, ".png") || strings.HasSuffix(lower, ".jpg") || strings.HasSuffix(lower, ".jpeg") || strings.HasSuffix(lower, ".webp"):
		return "image"
	case strings.HasSuffix(lower, ".wav") || strings.HasSuffix(lower, ".ogg") || strings.HasSuffix(lower, ".mp3") || strings.HasSuffix(lower, ".flac"):
		return "audio"
	case strings.HasSuffix(lower, ".mp4") || strings.HasSuffix(lower, ".webm"):
		return "video"
	case strings.HasSuffix(lower, ".ttf") || strings.HasSuffix(lower, ".otf") || strings.HasSuffix(lower, ".woff") || strings.HasSuffix(lower, ".woff2"):
		return "font"
	case base == "prefabs.json" || base == "attachments.json" || base == "fx.json" || base == "combat_fx.json" || base == "style.json" || base == "sound_banks.json" || base == "audio.json" || base == "vignettes.json":
		return "definition"
	case strings.HasSuffix(lower, ".json") || strings.HasSuffix(lower, ".txt") || strings.HasSuffix(lower, ".md"):
		return "text"
	default:
		return "other"
	}
}

func kindToCategory(kind string) string {
	switch kind {
	case "vdtm":
		return "vdtm"
	case "splat":
		return "splats"
	case "mesh":
		return "meshes"
	case "image":
		return "images"
	case "audio":
		return "audio"
	case "video":
		return "video"
	case "font":
		return "fonts"
	case "definition":
		return "definitions"
	default:
		return "other"
	}
}

// matchesIgnore reports whether relToRoot or relToMount matches any glob/path pattern in catalog.ignore.
func matchesIgnore(relToRoot, relToMount string, patterns []string) bool {
	if len(patterns) == 0 {
		return false
	}
	base := filepath.Base(relToRoot)
	candidates := []string{relToRoot, relToMount}
	for _, raw := range patterns {
		pat := strings.TrimSpace(filepath.ToSlash(raw))
		if pat == "" {
			continue
		}
		pat = strings.TrimPrefix(pat, "./")
		// Support trailing "/**" directory prefix wildcard.
		if strings.HasSuffix(pat, "/**") {
			prefix := strings.TrimSuffix(pat, "/**")
			for _, c := range candidates {
				if c == prefix || strings.HasPrefix(c, prefix+"/") {
					return true
				}
			}
			continue
		}
		// Support leading "**/" suffix match.
		if strings.HasPrefix(pat, "**/") {
			sub := strings.TrimPrefix(pat, "**/")
			if ok, _ := filepath.Match(sub, base); ok {
				return true
			}
			for _, c := range candidates {
				if c == sub || strings.HasSuffix(c, "/"+sub) {
					return true
				}
				if ok, _ := filepath.Match(sub, c); ok {
					return true
				}
			}
			continue
		}
		// Exact or glob match against root-relative, mount-relative, or basename (when pattern has no '/').
		for _, c := range candidates {
			if c == pat {
				return true
			}
			if ok, _ := filepath.Match(pat, c); ok {
				return true
			}
		}
		if !strings.Contains(pat, "/") {
			if ok, _ := filepath.Match(pat, base); ok {
				return true
			}
		}
	}
	return false
}
