package imggen

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

func (r *Repo) datasetDirRel(id string) string {
	return filepath.ToSlash(filepath.Join(r.baseRel, "training", "datasets", id))
}

func (r *Repo) modelDirRel(id string) string {
	return filepath.ToSlash(filepath.Join(r.baseRel, "training", "models", id))
}

// CreateDatasetInput defines inputs for creating a new versioned training dataset.
type CreateDatasetInput struct {
	ID                 string          `json:"id"`
	Name               string          `json:"name"`
	Description        string          `json:"description,omitempty"`
	TriggerToken       string          `json:"triggerToken,omitempty"`
	CaptionInstruction string          `json:"captionInstruction,omitempty"`
	BannedCaptionTerms []string        `json:"bannedCaptionTerms,omitempty"`
	Tags               []string        `json:"tags,omitempty"`
	Label              string          `json:"label,omitempty"`
	Changelog          string          `json:"changelog,omitempty"`
	Storage            DatasetStorage  `json:"storage"`
	Sources            []DatasetSource `json:"sources,omitempty"`
	HoldoutPrompts     []HoldoutPrompt `json:"holdoutPrompts,omitempty"`
}

// CreateDatasetVersionInput appends v(N+1) to an existing Dataset.
type CreateDatasetVersionInput struct {
	Label              string          `json:"label,omitempty"`
	ParentVersion      int             `json:"parentVersion,omitempty"`
	Changelog          string          `json:"changelog,omitempty"`
	SetActive          bool            `json:"setActive,omitempty"`
	TriggerToken       *string         `json:"triggerToken,omitempty"`
	CaptionInstruction *string         `json:"captionInstruction,omitempty"`
	BannedCaptionTerms []string        `json:"bannedCaptionTerms,omitempty"`
	Storage            *DatasetStorage `json:"storage,omitempty"`
	Sources            []DatasetSource `json:"sources,omitempty"`
	HoldoutPrompts     []HoldoutPrompt `json:"holdoutPrompts,omitempty"`
	ExcludedFiles      []string        `json:"excludedFiles,omitempty"`
}

// DatasetDetail bundles a dataset's identity and all its immutable version snapshots.
type DatasetDetail struct {
	Dataset
	Versions []DatasetVersion `json:"versions"`
}

// ListDatasets returns all versioned training datasets in the repo.
func (r *Repo) ListDatasets() ([]Dataset, error) {
	root := filepath.Join(r.BaseAbs(), "training", "datasets")
	entries, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return []Dataset{}, nil
		}
		return nil, err
	}
	out := make([]Dataset, 0, len(entries))
	for _, de := range entries {
		if !de.IsDir() || strings.HasPrefix(de.Name(), ".") {
			continue
		}
		ds, err := r.GetDataset(de.Name())
		if err != nil {
			var stub Dataset
			if lerr := r.packStore.ReadJSON(filepath.ToSlash(filepath.Join(r.datasetDirRel(de.Name()), "dataset.json")), &stub); lerr == nil && stub.HubRef != "" {
				stub.Scope = "hub"
				out = append(out, stub)
			}
			continue
		}
		out = append(out, *ds)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

// GetDataset loads datasets/<id>/dataset.json (resolving hub-backed stubs).
func (r *Repo) GetDataset(id string) (*Dataset, error) {
	if err := validateSlug(id); err != nil {
		return nil, err
	}
	var ds Dataset
	if err := r.packStore.ReadJSON(filepath.ToSlash(filepath.Join(r.datasetDirRel(id), "dataset.json")), &ds); err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: dataset %q", ErrNotFound, id)
		}
		return nil, err
	}
	if ds.HubRef == "" {
		return &ds, nil
	}
	if r.hub == nil {
		return nil, fmt.Errorf("%w: dataset %q references hub dataset %q but no hub library is attached", ErrHubUnavailable, id, ds.HubRef)
	}
	hubDS, err := r.hub.GetDataset(ds.HubRef)
	if err != nil {
		return nil, fmt.Errorf("%w: dataset %q -> hub:%s: %v", ErrHubUnavailable, id, ds.HubRef, err)
	}
	merged := *hubDS
	merged.ID = ds.ID
	merged.HubRef = ds.HubRef
	merged.PinnedVersion = ds.PinnedVersion
	merged.Scope = "hub"
	merged.HubActiveVersion = hubDS.ActiveVersion
	if ds.PinnedVersion > 0 {
		merged.ActiveVersion = ds.PinnedVersion
	}
	if ds.PromotedAt != "" {
		merged.PromotedAt = ds.PromotedAt
	}
	return &merged, nil
}

// GetDatasetDetail loads a dataset and all its version snapshots (newest first).
func (r *Repo) GetDatasetDetail(id string) (*DatasetDetail, error) {
	ds, err := r.GetDataset(id)
	if err != nil {
		return nil, err
	}
	versions, err := r.ListDatasetVersions(id)
	if err != nil {
		return nil, err
	}
	return &DatasetDetail{Dataset: *ds, Versions: versions}, nil
}

// ListDatasetVersions returns all versions for a dataset sorted descending.
func (r *Repo) ListDatasetVersions(id string) ([]DatasetVersion, error) {
	if err := validateSlug(id); err != nil {
		return nil, err
	}
	if tr, tid, err := r.hubTarget(kindDataset, id); err != nil {
		return nil, err
	} else if tr != r {
		list, err := tr.ListDatasetVersions(tid)
		for i := range list {
			list[i].DatasetID = id
		}
		return list, err
	}
	verDir := filepath.Join(r.BaseAbs(), "training", "datasets", id, "versions")
	entries, err := os.ReadDir(verDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []DatasetVersion{}, nil
		}
		return nil, err
	}
	out := make([]DatasetVersion, 0)
	for _, de := range entries {
		if de.IsDir() {
			continue
		}
		name := de.Name()
		if !strings.HasPrefix(name, "v") || !strings.HasSuffix(name, ".json") {
			continue
		}
		numStr := strings.TrimSuffix(strings.TrimPrefix(name, "v"), ".json")
		vNum, err := strconv.Atoi(numStr)
		if err != nil || vNum <= 0 {
			continue
		}
		v, err := r.GetDatasetVersion(id, vNum)
		if err != nil {
			continue
		}
		out = append(out, *v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Version > out[j].Version })
	return out, nil
}

// GetDatasetVersion loads datasets/<id>/versions/vN.json.
func (r *Repo) GetDatasetVersion(id string, version int) (*DatasetVersion, error) {
	if err := validateSlug(id); err != nil {
		return nil, err
	}
	if version <= 0 {
		ds, err := r.GetDataset(id)
		if err != nil {
			return nil, err
		}
		version = ds.ActiveVersion
		if version <= 0 {
			version = ds.LatestVersion
		}
	}
	if tr, tid, err := r.hubTarget(kindDataset, id); err != nil {
		return nil, err
	} else if tr != r {
		ver, err := tr.GetDatasetVersion(tid, version)
		if err != nil {
			return nil, err
		}
		cp := *ver
		cp.DatasetID = id
		return &cp, nil
	}
	rel := filepath.ToSlash(filepath.Join(r.datasetDirRel(id), "versions", fmt.Sprintf("v%d.json", version)))
	var ver DatasetVersion
	if err := r.packStore.ReadJSON(rel, &ver); err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: dataset %s@v%d", ErrNotFound, id, version)
		}
		return nil, err
	}
	return &ver, nil
}

// CreateDataset creates a new dataset identity and writes its initial v1 snapshot.
func (r *Repo) CreateDataset(in CreateDatasetInput) (*Dataset, *DatasetVersion, error) {
	id := sanitizeSlug(in.ID)
	if id == "" {
		id = sanitizeSlug(in.Name)
	}
	if err := validateSlug(id); err != nil {
		return nil, nil, err
	}
	if _, err := r.GetDataset(id); err == nil {
		return nil, nil, fmt.Errorf("%w: dataset %q already exists", ErrExists, id)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = id
	}
	now := nowISO()
	ds := Dataset{
		Schema:             SchemaDataset,
		ID:                 id,
		Name:               name,
		Description:        strings.TrimSpace(in.Description),
		TriggerToken:       strings.TrimSpace(in.TriggerToken),
		CaptionInstruction: strings.TrimSpace(in.CaptionInstruction),
		BannedCaptionTerms: dedupStrings(in.BannedCaptionTerms),
		Tags:               dedupStrings(in.Tags),
		ActiveVersion:      1,
		LatestVersion:      1,
		CreatedAt:          now,
		UpdatedAt:          now,
	}

	ver := DatasetVersion{
		Schema:             SchemaDatasetVersion,
		DatasetID:          id,
		Version:            1,
		Label:              strings.TrimSpace(in.Label),
		Changelog:          strings.TrimSpace(in.Changelog),
		CreatedAt:          now,
		TriggerToken:       ds.TriggerToken,
		CaptionInstruction: ds.CaptionInstruction,
		BannedCaptionTerms: ds.BannedCaptionTerms,
		Storage:            in.Storage,
		Sources:            in.Sources,
		HoldoutPrompts:     in.HoldoutPrompts,
	}
	if strings.TrimSpace(ver.Storage.LocalDir) != "" {
		absDir := r.resolveDatasetDir(ver.Storage.LocalDir)
		if val, err := ScanAndValidateDatasetDir(absDir, ver.TriggerToken, ver.BannedCaptionTerms, nil); err == nil {
			ver.Stats = val.Stats
			ver.Buckets = val.Buckets
		}
	}
	if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(r.datasetDirRel(id), "versions", "v1.json")), ver, nil); err != nil {
		return nil, nil, err
	}
	if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(r.datasetDirRel(id), "dataset.json")), ds, nil); err != nil {
		return nil, nil, err
	}
	return &ds, &ver, nil
}

// CreateDatasetVersion appends v(N+1) under an existing dataset.
func (r *Repo) CreateDatasetVersion(id string, in CreateDatasetVersionInput) (*Dataset, *DatasetVersion, error) {
	if tr, tid, err := r.hubTarget(kindDataset, id); err != nil {
		return nil, nil, err
	} else if tr != r {
		if in.Storage != nil && in.Storage.LocalDir != "" && !filepath.IsAbs(in.Storage.LocalDir) {
			// Relative dirs are given from the project's point of view; anchor them before handing to the hub.
			st := *in.Storage
			st.LocalDir = r.resolveDatasetDir(st.LocalDir)
			in.Storage = &st
		}
		_, ver, err := tr.CreateDatasetVersion(tid, in)
		if err != nil {
			return nil, nil, err
		}
		ds, err := r.GetDataset(id)
		if err != nil {
			return nil, nil, err
		}
		cp := *ver
		cp.DatasetID = id
		return ds, &cp, nil
	}
	ds, err := r.GetDataset(id)
	if err != nil {
		return nil, nil, err
	}
	parentNum := in.ParentVersion
	if parentNum <= 0 {
		parentNum = ds.ActiveVersion
		if parentNum <= 0 {
			parentNum = ds.LatestVersion
		}
	}
	parentVer, _ := r.GetDatasetVersion(id, parentNum)
	nextNum := ds.LatestVersion + 1
	now := nowISO()

	ver := DatasetVersion{
		Schema:        SchemaDatasetVersion,
		DatasetID:     id,
		Version:       nextNum,
		Label:         strings.TrimSpace(in.Label),
		ParentVersion: parentNum,
		Changelog:     strings.TrimSpace(in.Changelog),
		CreatedAt:     now,
	}
	if parentVer != nil {
		ver.TriggerToken = parentVer.TriggerToken
		ver.CaptionInstruction = parentVer.CaptionInstruction
		ver.BannedCaptionTerms = parentVer.BannedCaptionTerms
		ver.Storage = parentVer.Storage
		ver.Sources = parentVer.Sources
		ver.HoldoutPrompts = parentVer.HoldoutPrompts
		ver.ExcludedFiles = parentVer.ExcludedFiles
	} else {
		ver.TriggerToken = ds.TriggerToken
		ver.CaptionInstruction = ds.CaptionInstruction
		ver.BannedCaptionTerms = ds.BannedCaptionTerms
	}
	if in.TriggerToken != nil {
		ver.TriggerToken = strings.TrimSpace(*in.TriggerToken)
	}
	if in.CaptionInstruction != nil {
		ver.CaptionInstruction = strings.TrimSpace(*in.CaptionInstruction)
	}
	if in.BannedCaptionTerms != nil {
		ver.BannedCaptionTerms = dedupStrings(in.BannedCaptionTerms)
	}
	if in.Storage != nil {
		ver.Storage = *in.Storage
	}
	if in.Sources != nil {
		ver.Sources = in.Sources
	}
	if in.HoldoutPrompts != nil {
		ver.HoldoutPrompts = in.HoldoutPrompts
	}
	if in.ExcludedFiles != nil {
		ver.ExcludedFiles = dedupStrings(in.ExcludedFiles)
	}
	if strings.TrimSpace(ver.Storage.LocalDir) != "" {
		absDir := r.resolveDatasetDir(ver.Storage.LocalDir)
		if val, err := ScanAndValidateDatasetDir(absDir, ver.TriggerToken, ver.BannedCaptionTerms, ver.ExcludedFiles); err == nil {
			ver.Stats = val.Stats
			ver.Buckets = val.Buckets
		}
	}
	if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(r.datasetDirRel(id), "versions", fmt.Sprintf("v%d.json", nextNum))), ver, nil); err != nil {
		return nil, nil, err
	}
	ds.LatestVersion = nextNum
	if in.SetActive || ds.ActiveVersion == 0 {
		ds.ActiveVersion = nextNum
	}
	ds.UpdatedAt = now
	if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(r.datasetDirRel(id), "dataset.json")), ds, nil); err != nil {
		return nil, nil, err
	}
	return ds, &ver, nil
}

// ValidateDatasetVersion scans the local directory for dataset@version and returns health stats & item list.
func (r *Repo) ValidateDatasetVersion(id string, version int) (*DatasetValidation, error) {
	ver, err := r.GetDatasetVersion(id, version)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(ver.Storage.LocalDir) == "" {
		return nil, fmt.Errorf("%w: dataset %s@v%d has no storage.localDir configured", ErrInvalid, id, ver.Version)
	}
	absDir, err := r.DatasetDataDir(id, ver.Version)
	if err != nil {
		return nil, err
	}
	return ScanAndValidateDatasetDir(absDir, ver.TriggerToken, ver.BannedCaptionTerms, ver.ExcludedFiles)
}

// DatasetDataDir resolves the absolute image+caption directory for dataset@version
// (relative dirs of hub-backed datasets resolve against the hub library root).
func (r *Repo) DatasetDataDir(id string, version int) (string, error) {
	ver, err := r.GetDatasetVersion(id, version)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(ver.Storage.LocalDir) == "" {
		return "", fmt.Errorf("%w: dataset %s@v%d has no storage.localDir configured", ErrInvalid, id, ver.Version)
	}
	tr, _, err := r.hubTarget(kindDataset, id)
	if err != nil {
		return "", err
	}
	return tr.resolveDatasetDir(ver.Storage.LocalDir), nil
}

// ResolveDatasetDir resolves a dataset version's localDir to an absolute path.
func (r *Repo) ResolveDatasetDir(localDir string) string {
	return r.resolveDatasetDir(localDir)
}

func (r *Repo) resolveDatasetDir(localDir string) string {
	if filepath.IsAbs(localDir) {
		return filepath.Clean(localDir)
	}
	return filepath.Join(r.rootDir, filepath.FromSlash(localDir))
}

// ScanAndValidateDatasetDir inspects a directory of training image + .txt caption pairs.
func ScanAndValidateDatasetDir(absDir, trigger string, bannedTerms []string, excluded []string) (*DatasetValidation, error) {
	info, err := os.Stat(absDir)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%s is not a directory", absDir)
	}

	exclSet := make(map[string]bool, len(excluded))
	for _, f := range excluded {
		exclSet[filepath.ToSlash(f)] = true
	}
	normTrigger := strings.ToLower(strings.TrimSpace(trigger))
	normBanned := make([]string, 0, len(bannedTerms))
	for _, t := range bannedTerms {
		t = strings.ToLower(strings.TrimSpace(t))
		if t != "" {
			normBanned = append(normBanned, t)
		}
	}

	val := &DatasetValidation{
		Dir: absDir,
		Stats: DatasetStats{
			Resolutions: map[string]int{},
		},
		Items: []DatasetItem{},
	}
	bucketCounts := map[string]int{}

	err = filepath.WalkDir(absDir, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.IsDir() {
			if strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		ext := strings.ToLower(filepath.Ext(d.Name()))
		if ext != ".png" && ext != ".jpg" && ext != ".jpeg" && ext != ".webp" {
			return nil
		}
		rel, rerr := filepath.Rel(absDir, p)
		if rerr != nil {
			return nil
		}
		rel = filepath.ToSlash(rel)
		item := DatasetItem{
			Filename: d.Name(),
			RelPath:  rel,
			Bucket:   inferDatasetBucket(rel),
			Excluded: exclSet[rel] || exclSet[d.Name()],
		}
		if f, err := os.Open(p); err == nil {
			if cfg, _, derr := image.DecodeConfig(f); derr == nil && cfg.Width > 0 && cfg.Height > 0 {
				item.Width = cfg.Width
				item.Height = cfg.Height
			}
			_ = f.Close()
		}
		capPath := strings.TrimSuffix(p, filepath.Ext(p)) + ".txt"
		if rawCap, cerr := os.ReadFile(capPath); cerr == nil {
			capText := strings.TrimSpace(string(rawCap))
			if capText != "" {
				item.HasCaption = true
				item.Caption = capText
				lowCap := strings.ToLower(capText)
				if normTrigger != "" && !strings.Contains(lowCap, normTrigger) {
					item.MissingTrigger = true
				}
				for _, bt := range normBanned {
					if strings.Contains(lowCap, bt) {
						item.BannedHits = append(item.BannedHits, bt)
					}
				}
			}
		}

		val.Items = append(val.Items, item)
		if !item.Excluded {
			val.Stats.ImageCount++
			if item.HasCaption {
				val.Stats.CaptionedCount++
			} else {
				val.Stats.MissingCaptionCount++
			}
			if item.MissingTrigger {
				val.Stats.MissingTriggerCount++
			}
			if len(item.BannedHits) > 0 {
				val.Stats.BannedTermHits++
			}
			if item.Width > 0 && item.Height > 0 {
				resKey := fmt.Sprintf("%dx%d", item.Width, item.Height)
				val.Stats.Resolutions[resKey]++
			}
			if item.Bucket != "" {
				bucketCounts[item.Bucket]++
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	sort.Slice(val.Items, func(i, j int) bool { return val.Items[i].RelPath < val.Items[j].RelPath })
	for bID, cnt := range bucketCounts {
		val.Buckets = append(val.Buckets, DatasetBucket{ID: bID, Label: bID, Count: cnt})
	}
	sort.Slice(val.Buckets, func(i, j int) bool { return val.Buckets[i].ID < val.Buckets[j].ID })

	if val.Stats.ImageCount == 0 {
		val.Issues = append(val.Issues, "no active images found in dataset directory")
	}
	if val.Stats.MissingCaptionCount > 0 {
		val.Issues = append(val.Issues, fmt.Sprintf("%d images are missing .txt captions", val.Stats.MissingCaptionCount))
	}
	if val.Stats.MissingTriggerCount > 0 {
		val.Issues = append(val.Issues, fmt.Sprintf("%d captions are missing trigger token %q", val.Stats.MissingTriggerCount, trigger))
	}
	if val.Stats.BannedTermHits > 0 {
		val.Issues = append(val.Issues, fmt.Sprintf("%d captions contain banned style terms", val.Stats.BannedTermHits))
	}
	val.OK = len(val.Issues) == 0
	return val, nil
}

func inferDatasetBucket(relPath string) string {
	// Subfolder takes precedence
	if idx := strings.IndexByte(relPath, '/'); idx > 0 {
		return relPath[:idx]
	}
	// Prefix pattern like "rusty-dagger-style-v1__01_argonian_02_m..." or "fp01-cliff-waterfall-145.png"
	base := strings.TrimSuffix(filepath.Base(relPath), filepath.Ext(relPath))
	if parts := strings.SplitN(base, "__", 2); len(parts) == 2 {
		seg := strings.Split(parts[1], "_")
		if len(seg) >= 2 {
			return seg[0] + "_" + seg[1]
		}
		return parts[1]
	}
	if parts := strings.SplitN(base, "-", 2); len(parts) == 2 && len(parts[0]) <= 12 {
		return parts[0]
	}
	return "default"
}

// --- LoRA / Training Model & Run Management ---

// CreateTrainingModelInput defines inputs for creating a new LoRA / model entry.
type CreateTrainingModelInput struct {
	ID               string   `json:"id"`
	Name             string   `json:"name"`
	Family           string   `json:"family,omitempty"`
	Description      string   `json:"description,omitempty"`
	BaseModel        string   `json:"baseModel"`
	BaseUNet         string   `json:"baseUnet,omitempty"`
	InferenceTargets []string `json:"inferenceTargets,omitempty"`
	TriggerToken     string   `json:"triggerToken,omitempty"`
	Status           string   `json:"status,omitempty"`
	Tags             []string `json:"tags,omitempty"`
}

// TrainingModelDetail bundles a model with its runs and reverse workflow usages.
type TrainingModelDetail struct {
	TrainingModel
	Runs   []TrainingRun      `json:"runs"`
	UsedBy []WorkflowUsageRef `json:"usedBy,omitempty"`
}

// ListTrainingModels returns all LoRA/model entries under training/models/.
func (r *Repo) ListTrainingModels() ([]TrainingModel, error) {
	root := filepath.Join(r.BaseAbs(), "training", "models")
	entries, err := os.ReadDir(root)
	if err != nil {
		if os.IsNotExist(err) {
			return []TrainingModel{}, nil
		}
		return nil, err
	}
	out := make([]TrainingModel, 0, len(entries))
	for _, de := range entries {
		if !de.IsDir() || strings.HasPrefix(de.Name(), ".") {
			continue
		}
		m, err := r.GetTrainingModel(de.Name())
		if err != nil {
			var stub TrainingModel
			if lerr := r.packStore.ReadJSON(filepath.ToSlash(filepath.Join(r.modelDirRel(de.Name()), "lora.json")), &stub); lerr == nil && stub.HubRef != "" {
				stub.Scope = "hub"
				stub.Status = "hub-unavailable"
				out = append(out, stub)
			}
			continue
		}
		out = append(out, *m)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

// GetTrainingModel loads training/models/<id>/lora.json (resolving hub-backed stubs).
func (r *Repo) GetTrainingModel(id string) (*TrainingModel, error) {
	if err := validateSlug(id); err != nil {
		return nil, err
	}
	var m TrainingModel
	if err := r.packStore.ReadJSON(filepath.ToSlash(filepath.Join(r.modelDirRel(id), "lora.json")), &m); err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: training model %q", ErrNotFound, id)
		}
		return nil, err
	}
	if m.HubRef == "" {
		return &m, nil
	}
	if r.hub == nil {
		return nil, fmt.Errorf("%w: training model %q references hub model %q but no hub library is attached", ErrHubUnavailable, id, m.HubRef)
	}
	hubM, err := r.hub.GetTrainingModel(m.HubRef)
	if err != nil {
		return nil, fmt.Errorf("%w: training model %q -> hub:%s: %v", ErrHubUnavailable, id, m.HubRef, err)
	}
	merged := *hubM
	merged.ID = m.ID
	merged.HubRef = m.HubRef
	merged.Scope = "hub"
	if m.PromotedAt != "" {
		merged.PromotedAt = m.PromotedAt
	}
	return &merged, nil
}

// GetTrainingModelDetail loads a model, all its training runs, and workflows using it.
func (r *Repo) GetTrainingModelDetail(id string) (*TrainingModelDetail, error) {
	m, err := r.GetTrainingModel(id)
	if err != nil {
		return nil, err
	}
	runs, err := r.ListTrainingRuns(id)
	if err != nil {
		return nil, err
	}
	lookupNames := []string{m.ID}
	if m.Promoted != nil {
		if m.Promoted.PublishedFilename != "" {
			lookupNames = append(lookupNames, m.Promoted.PublishedFilename)
		}
		if m.Promoted.SourceFilename != "" {
			lookupNames = append(lookupNames, m.Promoted.SourceFilename)
		}
	}
	for _, run := range runs {
		for _, seg := range run.Segments {
			if seg.Saved != "" {
				lookupNames = append(lookupNames, seg.Saved)
			}
		}
	}
	usedBy, _ := r.WorkflowsUsingLoRA(lookupNames...)
	return &TrainingModelDetail{
		TrainingModel: *m,
		Runs:          runs,
		UsedBy:        usedBy,
	}, nil
}

// CreateTrainingModel creates training/models/<id>/lora.json.
func (r *Repo) CreateTrainingModel(in CreateTrainingModelInput) (*TrainingModel, error) {
	id := sanitizeSlug(in.ID)
	if id == "" {
		id = sanitizeSlug(in.Name)
	}
	if err := validateSlug(id); err != nil {
		return nil, err
	}
	if _, err := r.GetTrainingModel(id); err == nil {
		return nil, fmt.Errorf("%w: training model %q already exists", ErrExists, id)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = id
	}
	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = "active"
	}
	now := nowISO()
	m := TrainingModel{
		Schema:           SchemaTrainingModel,
		ID:               id,
		Name:             name,
		Family:           strings.TrimSpace(in.Family),
		Description:      strings.TrimSpace(in.Description),
		BaseModel:        strings.TrimSpace(in.BaseModel),
		BaseUNet:         strings.TrimSpace(in.BaseUNet),
		InferenceTargets: dedupStrings(in.InferenceTargets),
		TriggerToken:     strings.TrimSpace(in.TriggerToken),
		Status:           status,
		Tags:             dedupStrings(in.Tags),
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(r.modelDirRel(id), "lora.json")), m, nil); err != nil {
		return nil, err
	}
	return &m, nil
}

// ListTrainingRuns returns all runs for a training model sorted newest-first.
func (r *Repo) ListTrainingRuns(modelID string) ([]TrainingRun, error) {
	if err := validateSlug(modelID); err != nil {
		return nil, err
	}
	if tr, tid, err := r.hubTarget(kindModel, modelID); err != nil {
		return nil, err
	} else if tr != r {
		list, err := tr.ListTrainingRuns(tid)
		for i := range list {
			list[i].ModelID = modelID
		}
		return list, err
	}
	runDir := filepath.Join(r.BaseAbs(), "training", "models", modelID, "runs")
	entries, err := os.ReadDir(runDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []TrainingRun{}, nil
		}
		return nil, err
	}
	out := make([]TrainingRun, 0, len(entries))
	for _, de := range entries {
		if de.IsDir() || !strings.HasSuffix(de.Name(), ".json") {
			continue
		}
		runID := strings.TrimSuffix(de.Name(), ".json")
		run, err := r.GetTrainingRun(modelID, runID)
		if err != nil {
			continue
		}
		out = append(out, *run)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out, nil
}

// GetTrainingRun loads training/models/<modelID>/runs/<runID>.json.
func (r *Repo) GetTrainingRun(modelID, runID string) (*TrainingRun, error) {
	if err := validateSlug(modelID); err != nil {
		return nil, err
	}
	if err := validateSlug(runID); err != nil {
		return nil, err
	}
	if tr, tid, err := r.hubTarget(kindModel, modelID); err != nil {
		return nil, err
	} else if tr != r {
		run, err := tr.GetTrainingRun(tid, runID)
		if err != nil {
			return nil, err
		}
		cp := *run
		cp.ModelID = modelID
		return &cp, nil
	}
	var run TrainingRun
	if err := r.packStore.ReadJSON(filepath.ToSlash(filepath.Join(r.modelDirRel(modelID), "runs", runID+".json")), &run); err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: training run %s/%s", ErrNotFound, modelID, runID)
		}
		return nil, err
	}
	return &run, nil
}

// SaveTrainingRun creates or updates a training run file under models/<modelID>/runs/<runID>.json.
func (r *Repo) SaveTrainingRun(run TrainingRun) (*TrainingRun, error) {
	if _, err := r.GetTrainingModel(run.ModelID); err != nil {
		return nil, err
	}
	if tr, tid, err := r.hubTarget(kindModel, run.ModelID); err != nil {
		return nil, err
	} else if tr != r {
		localID := run.ModelID
		run.ModelID = tid
		saved, err := tr.SaveTrainingRun(run)
		if err != nil {
			return nil, err
		}
		cp := *saved
		cp.ModelID = localID
		return &cp, nil
	}
	run.ID = sanitizeSlug(run.ID)
	if err := validateSlug(run.ID); err != nil {
		return nil, err
	}
	if run.Schema == "" {
		run.Schema = SchemaTrainingRun
	}
	if run.Status == "" {
		run.Status = "completed"
	}
	if run.Algorithm == "" {
		run.Algorithm = "LoRA"
	}
	now := nowISO()
	if run.CreatedAt == "" {
		run.CreatedAt = now
	}
	run.UpdatedAt = now
	rel := filepath.ToSlash(filepath.Join(r.modelDirRel(run.ModelID), "runs", run.ID+".json"))
	if err := r.packStore.WriteJSON(rel, run, nil); err != nil {
		return nil, err
	}
	return &run, nil
}

// ImportTrainJSONL parses a `tools/lora-training/train.py --record *.jsonl` file into a TrainingRun.
func (r *Repo) ImportTrainJSONL(modelID, runID, datasetRef string, raw []byte) (*TrainingRun, error) {
	if _, err := r.GetTrainingModel(modelID); err != nil {
		return nil, err
	}
	type jsonlRow struct {
		Segment           int      `json:"segment"`
		Of                int      `json:"of"`
		PromptID          string   `json:"prompt_id"`
		Host              string   `json:"host"`
		Dataset           string   `json:"dataset"`
		CachedDataset     string   `json:"cached_dataset"`
		Steps             int      `json:"steps"`
		TotalSteps        int      `json:"total_steps"`
		From              string   `json:"from"`
		Saved             []string `json:"saved"`
		Seconds           int      `json:"seconds"`
		Finished          string   `json:"finished"`
		Model             string   `json:"model"`
		Rank              int      `json:"rank"`
		LearningRate      float64  `json:"learning_rate"`
		Batch             int      `json:"batch"`
		TrainingDType     string   `json:"training_dtype"`
		CheckpointDepth   int      `json:"checkpoint_depth"`
		Offload           bool     `json:"offload"`
		QuantizedBackward bool     `json:"quantized_backward"`
		Algorithm         string   `json:"algorithm"`
		Bucket            bool     `json:"bucket"`
	}

	var rows []jsonlRow
	sc := bufio.NewScanner(bytes.NewReader(raw))
	sc.Buffer(make([]byte, 0, 64<<10), 4<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var row jsonlRow
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			return nil, fmt.Errorf("%w: parse train jsonl line: %v", ErrInvalid, err)
		}
		rows = append(rows, row)
	}
	if len(rows) == 0 {
		return nil, fmt.Errorf("%w: jsonl file contains no records", ErrInvalid)
	}

	first := rows[0]
	if runID == "" {
		if len(first.Finished) >= 10 {
			runID = first.Finished[:10] + "-import"
		} else {
			runID = "run-import"
		}
	}
	if datasetRef == "" {
		datasetRef = first.Dataset
	}

	run := TrainingRun{
		Schema:     SchemaTrainingRun,
		ID:         sanitizeSlug(runID),
		ModelID:    modelID,
		DatasetRef: datasetRef,
		Status:     "completed",
		Host:       first.Host,
		Algorithm:  first.Algorithm,
		Hyperparams: TrainingHyperparams{
			Rank:              first.Rank,
			LearningRate:      first.LearningRate,
			BatchSize:         first.Batch,
			TrainingDType:     first.TrainingDType,
			CheckpointDepth:   first.CheckpointDepth,
			Bucket:            first.Bucket,
			Offload:           first.Offload,
			QuantizedBackward: first.QuantizedBackward,
			CachedDataset:     first.CachedDataset,
		},
		Segments: make([]TrainingSegment, 0, len(rows)),
	}

	cumSteps := 0
	for i, row := range rows {
		// Handle resumed runs where segment numbering resets (e.g. seg1 -> r2_seg1..r2_seg5)
		cumSteps += row.Steps
		totalSteps := row.TotalSteps
		if cumSteps > totalSteps {
			totalSteps = cumSteps
		}
		saved := ""
		if len(row.Saved) > 0 {
			saved = row.Saved[0]
		}
		run.Segments = append(run.Segments, TrainingSegment{
			Segment:     i + 1,
			Steps:       row.Steps,
			TotalSteps:  totalSteps,
			From:        row.From,
			Saved:       saved,
			PromptID:    row.PromptID,
			DurationSec: row.Seconds,
			FinishedAt:  row.Finished,
		})
	}
	if len(run.Segments) > 0 {
		run.Hyperparams.TotalSteps = run.Segments[len(run.Segments)-1].TotalSteps
	}
	return r.SaveTrainingRun(run)
}

// LinkCheckpointEval attaches a Review Batch / evaluation verdict to a training checkpoint step.
func (r *Repo) LinkCheckpointEval(modelID, runID string, step int, eval CheckpointEval) (*TrainingRun, error) {
	run, err := r.GetTrainingRun(modelID, runID)
	if err != nil {
		return nil, err
	}
	if eval.CreatedAt == "" {
		eval.CreatedAt = nowISO()
	}
	found := false
	for i := range run.Segments {
		if run.Segments[i].TotalSteps == step || run.Segments[i].Segment == step {
			run.Segments[i].Evals = append(run.Segments[i].Evals, eval)
			found = true
			break
		}
	}
	if !found {
		return nil, fmt.Errorf("%w: no segment with totalSteps=%d in run %s/%s", ErrNotFound, step, modelID, runID)
	}
	return r.SaveTrainingRun(*run)
}

// PromoteInput specifies checkpoint promotion metadata for a TrainingModel.
type PromoteInput struct {
	RunID               string         `json:"runId"`
	CheckpointStep      int            `json:"checkpointStep"`
	PublishedFilename   string         `json:"publishedFilename,omitempty"`
	SHA256              string         `json:"sha256,omitempty"`
	RecommendedStrength *StrengthRange `json:"recommendedStrength,omitempty"`
	Gotchas             string         `json:"gotchas,omitempty"`
	SyncedHosts         []string       `json:"syncedHosts,omitempty"`
}

// PromoteCheckpoint marks a specific training checkpoint as the promoted LoRA on lora.json.
func (r *Repo) PromoteCheckpoint(modelID string, in PromoteInput) (*TrainingModel, error) {
	if tr, tid, err := r.hubTarget(kindModel, modelID); err != nil {
		return nil, err
	} else if tr != r {
		if _, err := tr.PromoteCheckpoint(tid, in); err != nil {
			return nil, err
		}
		return r.GetTrainingModel(modelID)
	}
	m, err := r.GetTrainingModel(modelID)
	if err != nil {
		return nil, err
	}
	run, err := r.GetTrainingRun(modelID, in.RunID)
	if err != nil {
		return nil, err
	}
	var srcFile string
	var matchedStep int
	for _, seg := range run.Segments {
		if seg.TotalSteps == in.CheckpointStep || seg.Segment == in.CheckpointStep {
			srcFile = seg.Saved
			matchedStep = seg.TotalSteps
			break
		}
	}
	if srcFile == "" {
		return nil, fmt.Errorf("%w: checkpoint step %d not found in run %s/%s", ErrNotFound, in.CheckpointStep, modelID, in.RunID)
	}
	pub := strings.TrimSpace(in.PublishedFilename)
	if pub == "" {
		pub = srcFile
	}
	now := nowISO()
	m.Promoted = &PromotedCheckpoint{
		RunID:               run.ID,
		CheckpointStep:      matchedStep,
		SourceFilename:      srcFile,
		PublishedFilename:   pub,
		SHA256:              strings.TrimSpace(in.SHA256),
		RecommendedStrength: in.RecommendedStrength,
		Gotchas:             strings.TrimSpace(in.Gotchas),
		SyncedHosts:         dedupStrings(in.SyncedHosts),
		PromotedAt:          now,
	}
	m.UpdatedAt = now
	if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(r.modelDirRel(modelID), "lora.json")), m, nil); err != nil {
		return nil, err
	}
	return m, nil
}
