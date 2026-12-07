package fxworkspace

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	CurrentFormat     = 1
	DefaultTargetFile = "fx.json"
)

var (
	Templates        = []string{"embers", "impact", "projectile", "aura", "beam"}
	StandardFlagTags = []string{"too-noisy", "style-drift", "bad-timing", "regen-flipbook", "color-off", "scale-off"}

	idPattern       = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)
	hexColorPattern = regexp.MustCompile(`^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$`)
	hexRgbPattern   = regexp.MustCompile(`^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$`)
)

// DraftCandidate represents one generated flipbook/mask/decal candidate in generation.json.
type DraftCandidate struct {
	ID        string   `json:"id"`
	File      string   `json:"file"`
	Label     string   `json:"label,omitempty"`
	Round     *int     `json:"round,omitempty"`
	Seed      *int64   `json:"seed,omitempty"`
	Prompt    string   `json:"prompt,omitempty"`
	Model     string   `json:"model,omitempty"`
	Frames    *int     `json:"frames,omitempty"`
	FPS       *float64 `json:"fps,omitempty"`
	Verdict   string   `json:"verdict"`
	Note      string   `json:"note,omitempty"`
	CreatedAt string   `json:"created_at,omitempty"`
}

// GenerationLog represents source/fx/<id>/generation.json.
type GenerationLog struct {
	Format   int              `json:"format"`
	FxID     string           `json:"fx_id"`
	Kind     string           `json:"kind"`
	Selected *string          `json:"selected"`
	Drafts   []DraftCandidate `json:"drafts"`
}

// ReviewFlag represents one human-to-agent flag in source/fx/<id>/review-flags.json.
type ReviewFlag struct {
	ID         string `json:"id"`
	Tag        string `json:"tag"`
	Note       string `json:"note"`
	Status     string `json:"status"`
	Author     string `json:"author,omitempty"`
	CreatedAt  string `json:"created_at"`
	ResolvedAt string `json:"resolved_at,omitempty"`
	Resolution string `json:"resolution,omitempty"`
}

type flagsFile struct {
	Format int          `json:"format"`
	FxID   string       `json:"fx_id"`
	Flags  []ReviewFlag `json:"flags"`
}

// ExportRecord represents source/fx/<id>/tales-export.json.
type ExportRecord struct {
	Format     int    `json:"format"`
	FxID       string `json:"fx_id"`
	TargetFile string `json:"target_file"`
	SourceHash string `json:"source_hash,omitempty"`
	ExportedAt string `json:"exported_at,omitempty"`
}

// Diagnostic represents a validation error with rule, file, and JSON path.
type Diagnostic struct {
	Module  string `json:"module"`
	File    string `json:"file"`
	Path    string `json:"path"`
	Rule    string `json:"rule"`
	Message string `json:"message"`
}

// StyleAdvisory represents a non-fatal style consistency hint against source/style.json.
type StyleAdvisory struct {
	Rule    string `json:"rule"`
	AssetID string `json:"assetId"`
	Message string `json:"message"`
	File    string `json:"file,omitempty"`
	Path    string `json:"jsonPath,omitempty"`
}

// ValidationResult holds validation diagnostics and style advisories for one FX workspace.
type ValidationResult struct {
	FxID        string          `json:"fxId"`
	File        string          `json:"file"`
	OK          bool            `json:"ok"`
	Diagnostics []Diagnostic    `json:"diagnostics"`
	Advisories  []StyleAdvisory `json:"advisories"`
}

// Summary describes one discovered source/fx/<id>/ workspace.
type Summary struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	ModuleID       string  `json:"moduleId"`
	ModuleDir      string  `json:"moduleDir"`
	WorkspaceDir   string  `json:"workspaceDir"`
	FxFile         string  `json:"fxFile"`
	TargetFile     string  `json:"targetFile"`
	HasExport      bool    `json:"hasExport"`
	IsDirty        bool    `json:"isDirty"`
	IsBurst        bool    `json:"isBurst"`
	ParticleLayers int     `json:"particleLayers"`
	SpriteLayers   int     `json:"spriteLayers"`
	LightLayers    int     `json:"lightLayers"`
	DecalLayers    int     `json:"decalLayers"`
	OpenFlags      int     `json:"openFlags"`
	TotalFlags     int     `json:"totalFlags"`
	DraftCount     int     `json:"draftCount"`
	SelectedDraft  *string `json:"selectedDraft,omitempty"`
}

// Detail holds the full editable FX workspace state.
type Detail struct {
	Summary      Summary          `json:"summary"`
	FX           map[string]any   `json:"fx"`
	FxJSON       string           `json:"fxJson"`
	Generation   *GenerationLog   `json:"generation"`
	Flags        []ReviewFlag     `json:"flags"`
	ExportRecord *ExportRecord    `json:"exportRecord"`
	Style        map[string]any   `json:"style,omitempty"`
	Validation   ValidationResult `json:"validation"`
}

// ExportResult reports the outcome of exporting one FX workspace.
type ExportResult struct {
	FxID         string `json:"fxId"`
	SourceFile   string `json:"sourceFile"`
	TargetFile   string `json:"targetFile"`
	SourceHash   string `json:"sourceHash"`
	CreatedEntry bool   `json:"createdEntry"`
	UpdatedEntry bool   `json:"updatedEntry"`
}

// Discover scans <rootDir>/source/fx/* for valid FX workspaces.
func Discover(rootDir, projectID string) ([]Summary, error) {
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	if projectID == "" {
		projectID = readModuleID(absRoot)
	}
	fxRoot := filepath.Join(absRoot, "source", "fx")
	entries, err := os.ReadDir(fxRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return []Summary{}, nil
		}
		return nil, err
	}

	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	out := make([]Summary, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		id := e.Name()
		wsDir := filepath.Join(fxRoot, id)
		fxPath := filepath.Join(wsDir, "fx.json")
		raw, readErr := readFileClean(fxPath)
		if readErr != nil {
			continue
		}
		var obj map[string]any
		if json.Unmarshal(raw, &obj) != nil || obj == nil {
			continue
		}
		out = append(out, summarize(absRoot, projectID, wsDir, id, obj))
	}
	return out, nil
}

// Load reads full workspace details for one FX ID, or returns os.ErrNotExist.
func Load(rootDir, projectID, fxID string) (*Detail, error) {
	if err := validateFxID(fxID); err != nil {
		return nil, err
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	if projectID == "" {
		projectID = readModuleID(absRoot)
	}
	wsDir := filepath.Join(absRoot, "source", "fx", fxID)
	fxPath := filepath.Join(wsDir, "fx.json")
	raw, err := readFileClean(fxPath)
	if err != nil {
		return nil, err
	}
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil || obj == nil {
		return nil, fmt.Errorf("parse %s: expected JSON object", fxPath)
	}

	style := readStyleMap(absRoot)
	gen := readGeneration(wsDir, fxID)
	flags := readFlags(wsDir)
	exp := readExportRecord(wsDir)
	val := validateRecipe(projectID, fxID, fxPath, obj, style)
	sum := summarize(absRoot, projectID, wsDir, fxID, obj)

	return &Detail{
		Summary:      sum,
		FX:           obj,
		FxJSON:       string(raw),
		Generation:   gen,
		Flags:        flags,
		ExportRecord: exp,
		Style:        style,
		Validation:   val,
	}, nil
}

// Create scaffolds a new source/fx/<fxID>/ workspace inheriting source/style.json defaults.
func Create(rootDir, projectID, fxID, template, targetFile, name string, overwrite bool) (*Detail, error) {
	if err := validateFxID(fxID); err != nil {
		return nil, err
	}
	tpl := strings.ToLower(strings.TrimSpace(template))
	if tpl == "" {
		tpl = "embers"
	}
	if !contains(Templates, tpl) {
		return nil, fmt.Errorf("unknown FX template %q (expected one of %s)", template, strings.Join(Templates, ", "))
	}
	if targetFile == "" {
		targetFile = DefaultTargetFile
	}
	normTarget, err := normalizeTargetFile(targetFile)
	if err != nil {
		return nil, err
	}

	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	wsDir := filepath.Join(absRoot, "source", "fx", fxID)
	fxPath := filepath.Join(wsDir, "fx.json")
	if _, statErr := os.Stat(fxPath); statErr == nil && !overwrite {
		return nil, fmt.Errorf("FX workspace %q already exists at %s (pass --overwrite to replace)", fxID, fxPath)
	}

	style := readStyleMap(absRoot)
	displayName := strings.TrimSpace(name)
	if displayName == "" {
		displayName = humanizeID(fxID)
	}
	recipe := buildTemplateRecipe(fxID, displayName, tpl, style)

	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		return nil, err
	}
	if err := writeAtomicJSON(fxPath, recipe); err != nil {
		return nil, err
	}
	if err := writeAtomicJSON(filepath.Join(wsDir, "tales-export.json"), ExportRecord{
		Format:     CurrentFormat,
		FxID:       fxID,
		TargetFile: normTarget,
	}); err != nil {
		return nil, err
	}
	flagsPath := filepath.Join(wsDir, "review-flags.json")
	if _, statErr := os.Stat(flagsPath); os.IsNotExist(statErr) || overwrite {
		if err := writeFlags(wsDir, fxID, []ReviewFlag{}); err != nil {
			return nil, err
		}
	}
	return Load(absRoot, projectID, fxID)
}

// SaveFX writes an updated fx.json recipe for a workspace and returns refreshed details.
func SaveFX(rootDir, projectID, fxID string, recipe map[string]any) (*Detail, error) {
	if err := validateFxID(fxID); err != nil {
		return nil, err
	}
	if recipe == nil {
		return nil, errors.New("fx recipe object is required")
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	wsDir := filepath.Join(absRoot, "source", "fx", fxID)
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		return nil, err
	}
	recipe["type"] = "fx"
	recipe["id"] = fxID
	if err := writeAtomicJSON(filepath.Join(wsDir, "fx.json"), recipe); err != nil {
		return nil, err
	}
	return Load(absRoot, projectID, fxID)
}

// Validate checks one FX workspace (or all workspaces when fxID == "").
func Validate(rootDir, projectID, fxID string) ([]ValidationResult, error) {
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	if projectID == "" {
		projectID = readModuleID(absRoot)
	}
	style := readStyleMap(absRoot)

	var ids []string
	if strings.TrimSpace(fxID) != "" {
		ids = []string{strings.TrimSpace(fxID)}
	} else {
		sums, err := Discover(absRoot, projectID)
		if err != nil {
			return nil, err
		}
		for _, s := range sums {
			ids = append(ids, s.ID)
		}
	}

	results := make([]ValidationResult, 0, len(ids))
	for _, id := range ids {
		fxPath := filepath.Join(absRoot, "source", "fx", id, "fx.json")
		raw, readErr := readFileClean(fxPath)
		if readErr != nil {
			results = append(results, ValidationResult{
				FxID: id,
				File: fxPath,
				OK:   false,
				Diagnostics: []Diagnostic{{
					Module:  projectID,
					File:    fxPath,
					Path:    "$",
					Rule:    "fx.missing",
					Message: fmt.Sprintf("FX workspace %q has no fx.json file.", id),
				}},
				Advisories: []StyleAdvisory{},
			})
			continue
		}
		var obj map[string]any
		if jsonErr := json.Unmarshal(raw, &obj); jsonErr != nil || obj == nil {
			results = append(results, ValidationResult{
				FxID: id,
				File: fxPath,
				OK:   false,
				Diagnostics: []Diagnostic{{
					Module:  projectID,
					File:    fxPath,
					Path:    "$",
					Rule:    "fx.json",
					Message: fmt.Sprintf("Could not parse fx.json: %v", jsonErr),
				}},
				Advisories: []StyleAdvisory{},
			})
			continue
		}
		results = append(results, validateRecipe(projectID, id, fxPath, obj, style))
	}
	return results, nil
}

// ValidateDocument validates an FX or Prefab pack document (array or single object) before writing.
func ValidateDocument(relPath string, doc any) error {
	base := strings.ToLower(filepath.Base(relPath))
	if !strings.HasSuffix(base, ".json") {
		return nil
	}
	var entries []any
	switch v := doc.(type) {
	case []any:
		entries = v
	case map[string]any:
		entries = []any{v}
	default:
		return nil
	}

	for i, item := range entries {
		obj, ok := item.(map[string]any)
		if !ok {
			continue
		}
		typ, _ := obj["type"].(string)
		id, _ := obj["id"].(string)
		switch typ {
		case "fx":
			if id == "" {
				return fmt.Errorf("%s[%d]: fx entry requires non-empty id", relPath, i)
			}
			res := validateRecipe("", id, relPath, obj, nil)
			if !res.OK && len(res.Diagnostics) > 0 {
				d := res.Diagnostics[0]
				return fmt.Errorf("%s[%d] (%s): %s at %s — %s", relPath, i, id, d.Rule, d.Path, d.Message)
			}
		case "prefab":
			if err := ValidatePrefabObject(relPath, i, obj); err != nil {
				return err
			}
		}
	}
	return nil
}

// ValidatePrefabObject checks a declarative `type: "prefab"` definition.
func ValidatePrefabObject(file string, index int, obj map[string]any) error {
	id, _ := obj["id"].(string)
	if strings.TrimSpace(id) == "" {
		return fmt.Errorf("%s[%d]: prefab requires non-empty \"id\"", file, index)
	}
	if anchor, ok := obj["anchor"].(string); ok && anchor != "" {
		if anchor != "floor" && anchor != "wall" && anchor != "ceiling" {
			return fmt.Errorf("%s[%d] (%s): prefab anchor %q must be floor, wall, or ceiling", file, index, id, anchor)
		}
	}
	if sc, has := obj["scale"]; has {
		if f, ok := asFloat(sc); !ok || f <= 0 {
			return fmt.Errorf("%s[%d] (%s): prefab scale must be > 0", file, index, id)
		}
	}
	statesRaw, hasStates := obj["states"]
	if hasStates {
		states, ok := statesRaw.([]any)
		if !ok {
			return fmt.Errorf("%s[%d] (%s): prefab states must be an array", file, index, id)
		}
		seen := map[string]bool{}
		for si, sItem := range states {
			so, ok := sItem.(map[string]any)
			if !ok {
				return fmt.Errorf("%s[%d] (%s).states[%d]: must be an object", file, index, id, si)
			}
			sid, _ := so["id"].(string)
			if strings.TrimSpace(sid) == "" {
				return fmt.Errorf("%s[%d] (%s).states[%d]: requires non-empty \"id\"", file, index, id, si)
			}
			if seen[sid] {
				return fmt.Errorf("%s[%d] (%s).states[%d]: duplicate state id %q", file, index, id, si, sid)
			}
			seen[sid] = true
			if lightObj, ok := so["light"].(map[string]any); ok {
				if col, _ := lightObj["color"].(string); !hexRgbPattern.MatchString(col) {
					return fmt.Errorf("%s[%d] (%s).states[%d].light.color: invalid hex RGB %q", file, index, id, si, col)
				}
			}
		}
		if defState, ok := obj["default_state"].(string); ok && defState != "" && len(seen) > 0 && !seen[defState] {
			return fmt.Errorf("%s[%d] (%s): default_state %q does not match any state id", file, index, id, defState)
		}
	}
	return nil
}

// ListFlags returns review flags for one workspace.
func ListFlags(rootDir, fxID string) ([]ReviewFlag, error) {
	if err := validateFxID(fxID); err != nil {
		return nil, err
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	return readFlags(filepath.Join(absRoot, "source", "fx", fxID)), nil
}

// AddFlag appends a new open review flag to review-flags.json.
func AddFlag(rootDir, fxID, tag, note, author string) (ReviewFlag, error) {
	if err := validateFxID(fxID); err != nil {
		return ReviewFlag{}, err
	}
	tag = strings.ToLower(strings.TrimSpace(tag))
	note = strings.TrimSpace(note)
	if tag == "" {
		return ReviewFlag{}, errors.New("flag tag is required")
	}
	if note == "" {
		return ReviewFlag{}, errors.New("flag note is required")
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return ReviewFlag{}, err
	}
	wsDir := filepath.Join(absRoot, "source", "fx", fxID)
	if info, statErr := os.Stat(wsDir); statErr != nil || !info.IsDir() {
		return ReviewFlag{}, fmt.Errorf("FX workspace %q does not exist under %s", fxID, absRoot)
	}

	flags := readFlags(wsDir)
	nextNum := 1
	for _, f := range flags {
		if strings.HasPrefix(f.ID, "flag-") {
			if n, convErr := strconv.Atoi(f.ID[5:]); convErr == nil && n >= nextNum {
				nextNum = n + 1
			}
		}
	}
	if strings.TrimSpace(author) == "" {
		author = "human"
	}
	added := ReviewFlag{
		ID:        fmt.Sprintf("flag-%03d", nextNum),
		Tag:       tag,
		Note:      note,
		Status:    "open",
		Author:    strings.TrimSpace(author),
		CreatedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	flags = append(flags, added)
	if err := writeFlags(wsDir, fxID, flags); err != nil {
		return ReviewFlag{}, err
	}
	return added, nil
}

// ResolveFlag marks an existing flag resolved.
func ResolveFlag(rootDir, fxID, flagID, resolution string) (ReviewFlag, error) {
	if err := validateFxID(fxID); err != nil {
		return ReviewFlag{}, err
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return ReviewFlag{}, err
	}
	wsDir := filepath.Join(absRoot, "source", "fx", fxID)
	flags := readFlags(wsDir)
	idx := -1
	for i, f := range flags {
		if strings.EqualFold(f.ID, flagID) {
			idx = i
			break
		}
	}
	if idx < 0 {
		return ReviewFlag{}, fmt.Errorf("review flag %q not found in FX workspace %q", flagID, fxID)
	}
	if strings.TrimSpace(resolution) == "" {
		resolution = "Resolved"
	}
	flags[idx].Status = "resolved"
	flags[idx].ResolvedAt = time.Now().UTC().Format(time.RFC3339Nano)
	flags[idx].Resolution = strings.TrimSpace(resolution)
	if err := writeFlags(wsDir, fxID, flags); err != nil {
		return ReviewFlag{}, err
	}
	return flags[idx], nil
}

// LoadDrafts reads generation.json for one workspace (returns nil if absent).
func LoadDrafts(rootDir, fxID string) (*GenerationLog, error) {
	if err := validateFxID(fxID); err != nil {
		return nil, err
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	return readGeneration(filepath.Join(absRoot, "source", "fx", fxID), fxID), nil
}

// PickDraft marks one draft candidate picked in generation.json.
func PickDraft(rootDir, fxID, draftID, note string) (*GenerationLog, error) {
	if err := validateFxID(fxID); err != nil {
		return nil, err
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, err
	}
	wsDir := filepath.Join(absRoot, "source", "fx", fxID)
	gen := readGeneration(wsDir, fxID)
	if gen == nil {
		return nil, fmt.Errorf("FX workspace %q has no generation.json draft history", fxID)
	}
	canonical := ""
	for _, d := range gen.Drafts {
		if strings.EqualFold(d.ID, draftID) {
			canonical = d.ID
			break
		}
	}
	if canonical == "" {
		return nil, fmt.Errorf("draft %q not found in generation.json for %q", draftID, fxID)
	}
	for i := range gen.Drafts {
		if strings.EqualFold(gen.Drafts[i].ID, draftID) {
			gen.Drafts[i].Verdict = "picked"
			if strings.TrimSpace(note) != "" {
				gen.Drafts[i].Note = strings.TrimSpace(note)
			}
		} else if strings.EqualFold(gen.Drafts[i].Verdict, "picked") {
			gen.Drafts[i].Verdict = "pending"
		}
	}
	gen.Selected = &canonical
	if err := writeAtomicJSON(filepath.Join(wsDir, "generation.json"), gen); err != nil {
		return nil, err
	}
	return gen, nil
}

// Export deterministically upserts source/fx/<fxID>/fx.json into the module runtime file (zero GPU).
func Export(rootDir, projectID, fxID, targetFile string) (ExportResult, error) {
	if err := validateFxID(fxID); err != nil {
		return ExportResult{}, err
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return ExportResult{}, err
	}
	if projectID == "" {
		projectID = readModuleID(absRoot)
	}
	wsDir := filepath.Join(absRoot, "source", "fx", fxID)
	fxPath := filepath.Join(wsDir, "fx.json")
	raw, err := readFileClean(fxPath)
	if err != nil {
		return ExportResult{}, err
	}
	var recipe map[string]any
	if err := json.Unmarshal(raw, &recipe); err != nil || recipe == nil {
		return ExportResult{}, fmt.Errorf("parse %s: expected JSON object", fxPath)
	}
	recipe["type"] = "fx"
	recipe["id"] = fxID

	style := readStyleMap(absRoot)
	val := validateRecipe(projectID, fxID, fxPath, recipe, style)
	if !val.OK && len(val.Diagnostics) > 0 {
		d := val.Diagnostics[0]
		return ExportResult{}, fmt.Errorf("cannot export FX %q: %s at %s — %s", fxID, d.Rule, d.Path, d.Message)
	}

	existingRec := readExportRecord(wsDir)
	resolvedTarget := targetFile
	if strings.TrimSpace(resolvedTarget) == "" {
		if existingRec != nil && existingRec.TargetFile != "" {
			resolvedTarget = existingRec.TargetFile
		} else {
			resolvedTarget = DefaultTargetFile
		}
	}
	normTarget, err := normalizeTargetFile(resolvedTarget)
	if err != nil {
		return ExportResult{}, err
	}

	targetPath := filepath.Join(absRoot, filepath.FromSlash(normTarget))
	var arr []any
	if existingRaw, readErr := readFileClean(targetPath); readErr == nil {
		var parsed any
		if err := json.Unmarshal(existingRaw, &parsed); err != nil {
			return ExportResult{}, fmt.Errorf("parse target %s: %w", normTarget, err)
		}
		switch v := parsed.(type) {
		case []any:
			arr = v
		case map[string]any:
			arr = []any{v}
		default:
			return ExportResult{}, fmt.Errorf("target %s must contain a JSON array or definition object", normTarget)
		}
	} else if !os.IsNotExist(readErr) {
		return ExportResult{}, readErr
	}

	matchIdx := -1
	for i, item := range arr {
		if obj, ok := item.(map[string]any); ok {
			if obj["type"] == "fx" && obj["id"] == fxID {
				matchIdx = i
				break
			}
		}
	}

	created := false
	updated := false
	if matchIdx >= 0 {
		arr[matchIdx] = recipe
		updated = true
	} else {
		arr = append(arr, recipe)
		created = true
	}

	if err := writeAtomicJSON(targetPath, arr); err != nil {
		return ExportResult{}, err
	}

	hash := HashRecipe(recipe)
	rec := ExportRecord{
		Format:     CurrentFormat,
		FxID:       fxID,
		TargetFile: normTarget,
		SourceHash: hash,
		ExportedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	if err := writeAtomicJSON(filepath.Join(wsDir, "tales-export.json"), rec); err != nil {
		return ExportResult{}, err
	}

	return ExportResult{
		FxID:         fxID,
		SourceFile:   fxPath,
		TargetFile:   normTarget,
		SourceHash:   hash,
		CreatedEntry: created,
		UpdatedEntry: updated,
	}, nil
}

// RebuildAll deterministically exports every source/fx/* workspace with zero GPU.
func RebuildAll(rootDir, projectID string) ([]ExportResult, error) {
	sums, err := Discover(rootDir, projectID)
	if err != nil {
		return nil, err
	}
	results := make([]ExportResult, 0, len(sums))
	for _, s := range sums {
		res, err := Export(rootDir, projectID, s.ID, "")
		if err != nil {
			return nil, err
		}
		results = append(results, res)
	}
	return results, nil
}

// HashRecipe computes a deterministic SHA-256 hex digest of a canonical JSON recipe.
func HashRecipe(recipe map[string]any) string {
	b, _ := json.Marshal(recipe)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// ResolveWorkspaceFile confines a relative file inside source/fx/<fxID>/.
func ResolveWorkspaceFile(rootDir, fxID, relFile string) (string, error) {
	if err := validateFxID(fxID); err != nil {
		return "", err
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return "", err
	}
	wsRoot := filepath.Join(absRoot, "source", "fx", fxID)
	cand := filepath.Clean(filepath.Join(wsRoot, filepath.FromSlash(relFile)))
	rel, err := filepath.Rel(wsRoot, cand)
	if err != nil || strings.HasPrefix(rel, "..") || rel == "." {
		return "", fmt.Errorf("file %q escapes FX workspace %q", relFile, fxID)
	}
	return cand, nil
}

func validateFxID(id string) error {
	if !idPattern.MatchString(id) {
		return fmt.Errorf("FX id %q must match ^[a-z0-9][a-z0-9_-]*$", id)
	}
	return nil
}

func normalizeTargetFile(target string) (string, error) {
	norm := strings.ReplaceAll(strings.TrimSpace(target), "\\", "/")
	if norm == "" || strings.HasPrefix(norm, "/") || strings.Contains(norm, "..") {
		return "", fmt.Errorf("target file %q must be a relative path inside the project", target)
	}
	if strings.HasPrefix(strings.ToLower(norm), "source/") {
		return "", fmt.Errorf("target file %q must live outside source/", target)
	}
	if !strings.HasSuffix(strings.ToLower(norm), ".json") {
		return "", fmt.Errorf("target file %q must be a .json file", target)
	}
	return norm, nil
}

func readFileClean(path string) ([]byte, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}), nil
}

func readModuleID(absRoot string) string {
	for _, name := range []string{"module.json", "asset-studio.json"} {
		raw, err := readFileClean(filepath.Join(absRoot, name))
		if err != nil {
			continue
		}
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil {
			if id, ok := m["id"].(string); ok && id != "" {
				return id
			}
			if p, ok := m["project"].(string); ok && p != "" {
				return p
			}
		}
	}
	return filepath.Base(absRoot)
}

func readStyleMap(absRoot string) map[string]any {
	raw, err := readFileClean(filepath.Join(absRoot, "source", "style.json"))
	if err != nil {
		return nil
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return nil
	}
	return m
}

func readExportRecord(wsDir string) *ExportRecord {
	raw, err := readFileClean(filepath.Join(wsDir, "tales-export.json"))
	if err != nil {
		return nil
	}
	var rec ExportRecord
	if json.Unmarshal(raw, &rec) != nil {
		return nil
	}
	if rec.Format == 0 {
		rec.Format = CurrentFormat
	}
	if rec.TargetFile == "" {
		rec.TargetFile = DefaultTargetFile
	}
	return &rec
}

func readFlags(wsDir string) []ReviewFlag {
	raw, err := readFileClean(filepath.Join(wsDir, "review-flags.json"))
	if err != nil {
		return []ReviewFlag{}
	}
	var ff flagsFile
	if json.Unmarshal(raw, &ff) != nil || ff.Flags == nil {
		return []ReviewFlag{}
	}
	return ff.Flags
}

func writeFlags(wsDir, fxID string, flags []ReviewFlag) error {
	if flags == nil {
		flags = []ReviewFlag{}
	}
	return writeAtomicJSON(filepath.Join(wsDir, "review-flags.json"), flagsFile{
		Format: CurrentFormat,
		FxID:   fxID,
		Flags:  flags,
	})
}

func readGeneration(wsDir, fxID string) *GenerationLog {
	raw, err := readFileClean(filepath.Join(wsDir, "generation.json"))
	if err != nil {
		return nil
	}
	var gen GenerationLog
	if json.Unmarshal(raw, &gen) != nil {
		return nil
	}
	if gen.Format == 0 {
		gen.Format = CurrentFormat
	}
	if gen.FxID == "" {
		gen.FxID = fxID
	}
	if gen.Kind == "" {
		gen.Kind = "flipbook"
	}
	if gen.Drafts == nil {
		gen.Drafts = []DraftCandidate{}
	}
	return &gen
}

func summarize(absRoot, projectID, wsDir, id string, obj map[string]any) Summary {
	name, _ := obj["name"].(string)
	if name == "" {
		name = humanizeID(id)
	}
	pArr, _ := obj["particles"].([]any)
	sArr, _ := obj["sprites"].([]any)
	lArr, _ := obj["lights"].([]any)
	dArr, _ := obj["decals"].([]any)

	isBurst := false
	for _, item := range pArr {
		if pm, ok := item.(map[string]any); ok {
			if m, _ := pm["mode"].(string); strings.EqualFold(m, "burst") {
				isBurst = true
				break
			}
		}
	}

	rec := readExportRecord(wsDir)
	targetFile := DefaultTargetFile
	if rec != nil && rec.TargetFile != "" {
		targetFile = rec.TargetFile
	}
	curHash := HashRecipe(obj)
	_, targetStatErr := os.Stat(filepath.Join(absRoot, filepath.FromSlash(targetFile)))
	hasExport := rec != nil && rec.SourceHash != "" && targetStatErr == nil
	isDirty := !hasExport || rec.SourceHash != curHash

	flags := readFlags(wsDir)
	openFlags := 0
	for _, f := range flags {
		if strings.EqualFold(f.Status, "open") {
			openFlags++
		}
	}

	gen := readGeneration(wsDir, id)
	draftCount := 0
	var selectedDraft *string
	if gen != nil {
		draftCount = len(gen.Drafts)
		selectedDraft = gen.Selected
	}

	return Summary{
		ID:             id,
		Name:           name,
		ModuleID:       projectID,
		ModuleDir:      absRoot,
		WorkspaceDir:   wsDir,
		FxFile:         filepath.Join(wsDir, "fx.json"),
		TargetFile:     targetFile,
		HasExport:      hasExport,
		IsDirty:        isDirty,
		IsBurst:        isBurst,
		ParticleLayers: len(pArr),
		SpriteLayers:   len(sArr),
		LightLayers:    len(lArr),
		DecalLayers:    len(dArr),
		OpenFlags:      openFlags,
		TotalFlags:     len(flags),
		DraftCount:     draftCount,
		SelectedDraft:  selectedDraft,
	}
}

func validateRecipe(moduleID, fxID, fxFile string, obj map[string]any, style map[string]any) ValidationResult {
	diags := []Diagnostic{}
	advs := []StyleAdvisory{}
	addErr := func(path, rule, msg string) {
		diags = append(diags, Diagnostic{Module: moduleID, File: fxFile, Path: path, Rule: rule, Message: msg})
	}

	if typ, _ := obj["type"].(string); typ != "fx" {
		addErr("$.type", "fx.type", fmt.Sprintf(`FX recipe must declare "type": "fx" (found %q).`, typ))
	}
	if id, _ := obj["id"].(string); id != fxID {
		addErr("$.id", "fx.id", fmt.Sprintf(`FX recipe "id" (%q) must match workspace directory %q.`, id, fxID))
	}

	allowedRoot := map[string]bool{
		"type": true, "id": true, "name": true, "duration": true,
		"particles": true, "sprites": true, "lights": true, "decals": true,
		"shader": true, "sound": true,
	}
	for k := range obj {
		if !allowedRoot[k] {
			addErr("$."+k, "fx.unknown_field", fmt.Sprintf("Unknown field %q on FX definition.", k))
		}
	}

	if dur, has := obj["duration"]; has {
		if d, ok := asFloat(dur); !ok || d <= 0 {
			addErr("$.duration", "fx.duration", "duration must be a number > 0.")
		}
	}

	hasVisual := false
	snapFxTexels := false
	if style != nil {
		if pix, ok := style["pixelation"].(map[string]any); ok {
			snapFxTexels, _ = pix["snap_fx_texels"].(bool)
		}
	}

	if pRaw, has := obj["particles"]; has {
		pArr, ok := pRaw.([]any)
		if !ok {
			addErr("$.particles", "fx.particles", "particles must be an array.")
		} else {
			if len(pArr) > 0 {
				hasVisual = true
			}
			for i, item := range pArr {
				pPath := fmt.Sprintf("$.particles[%d]", i)
				po, ok := item.(map[string]any)
				if !ok {
					addErr(pPath, "fx.particle.object", "Each particle layer must be a JSON object.")
					continue
				}
				validateParticleLayer(po, pPath, addErr, fxID, fxFile, snapFxTexels, &advs)
			}
		}
	}

	if sRaw, has := obj["sprites"]; has {
		sArr, ok := sRaw.([]any)
		if !ok {
			addErr("$.sprites", "fx.sprites", "sprites must be an array.")
		} else {
			if len(sArr) > 0 {
				hasVisual = true
			}
			for i, item := range sArr {
				sPath := fmt.Sprintf("$.sprites[%d]", i)
				so, ok := item.(map[string]any)
				if !ok {
					addErr(sPath, "fx.sprite.object", "Each sprite layer must be a JSON object.")
					continue
				}
				if asset, _ := so["asset"].(string); strings.TrimSpace(asset) == "" {
					addErr(sPath+".asset", "fx.sprite.asset", `Sprite layer requires logical picture asset "asset".`)
				}
				if tint, ok := so["tint"].(string); ok && !hexColorPattern.MatchString(tint) {
					addErr(sPath+".tint", "fx.color", "Sprite tint must be a hex color.")
				}
				if em, ok := so["emission_color"].(string); ok && !hexRgbPattern.MatchString(em) {
					addErr(sPath+".emission_color", "fx.color", "Sprite emission_color must be a hex RGB color.")
				}
			}
		}
	}

	if lRaw, has := obj["lights"]; has {
		lArr, ok := lRaw.([]any)
		if !ok {
			addErr("$.lights", "fx.lights", "lights must be an array.")
		} else {
			if len(lArr) > 0 {
				hasVisual = true
			}
			for i, item := range lArr {
				lPath := fmt.Sprintf("$.lights[%d]", i)
				lo, ok := item.(map[string]any)
				if !ok {
					addErr(lPath, "fx.light.object", "Each light layer must be a JSON object.")
					continue
				}
				if col, _ := lo["color"].(string); !hexRgbPattern.MatchString(col) {
					addErr(lPath+".color", "fx.light.color", `Light layer requires a hex RGB "color".`)
				}
				if inten, has := lo["intensity"]; has {
					if f, ok := asFloat(inten); !ok || f < 0 {
						addErr(lPath+".intensity", "fx.light.intensity", "Light intensity must be >= 0.")
					}
				}
				if rng, has := lo["range"]; has {
					if f, ok := asFloat(rng); !ok || f <= 0 {
						addErr(lPath+".range", "fx.light.range", "Light range must be > 0.")
					}
				}
				if fa, has := lo["flicker_amount"]; has {
					if f, ok := asFloat(fa); !ok || f < 0 || f > 1 {
						addErr(lPath+".flicker_amount", "fx.light.flicker_amount", "flicker_amount must be between 0 and 1.")
					}
				}
			}
		}
	}

	if dRaw, has := obj["decals"]; has {
		dArr, ok := dRaw.([]any)
		if !ok {
			addErr("$.decals", "fx.decals", "decals must be an array.")
		} else {
			if len(dArr) > 0 {
				hasVisual = true
			}
			for i, item := range dArr {
				dPath := fmt.Sprintf("$.decals[%d]", i)
				dec, ok := item.(map[string]any)
				if !ok {
					addErr(dPath, "fx.decal.object", "Each decal layer must be a JSON object.")
					continue
				}
				if asset, _ := dec["asset"].(string); strings.TrimSpace(asset) == "" {
					addErr(dPath+".asset", "fx.decal.asset", `Decal layer requires logical picture asset "asset".`)
				}
				if col, ok := dec["color"].(string); ok && !hexColorPattern.MatchString(col) {
					addErr(dPath+".color", "fx.color", "Decal color must be a hex color.")
				}
				if em, ok := dec["emission"].(string); ok && !hexRgbPattern.MatchString(em) {
					addErr(dPath+".emission", "fx.color", "Decal emission must be a hex RGB color.")
				}
			}
		}
	}

	if !hasVisual && obj["sound"] == nil && obj["shader"] == nil {
		addErr("$", "fx.empty", "FX definition should declare at least one particle, sprite, light, decal, shader, or sound layer.")
	}

	return ValidationResult{
		FxID:        fxID,
		File:        fxFile,
		OK:          len(diags) == 0,
		Diagnostics: diags,
		Advisories:  advs,
	}
}

func validateParticleLayer(po map[string]any, pPath string, addErr func(string, string, string), fxID, fxFile string, snapFxTexels bool, advs *[]StyleAdvisory) {
	if mode, has := po["mode"]; has {
		if m, ok := mode.(string); !ok || (m != "loop" && m != "burst") {
			addErr(pPath+".mode", "fx.particle.mode", `Particle mode must be "loop" or "burst".`)
		}
	}
	if blend, has := po["blend"]; has {
		if b, ok := blend.(string); !ok || (b != "alpha" && b != "additive") {
			addErr(pPath+".blend", "fx.particle.blend", `Particle blend must be "alpha" or "additive".`)
		}
	}
	if samp, has := po["sampling"]; has {
		if s, ok := samp.(string); !ok || (s != "nearest" && s != "linear") {
			addErr(pPath+".sampling", "fx.particle.sampling", `Particle sampling must be "nearest" or "linear".`)
		} else if snapFxTexels && s != "nearest" {
			*advs = append(*advs, StyleAdvisory{
				Rule:    "style.fx.sampling",
				AssetID: fxID,
				Message: fmt.Sprintf(`Style profile sets pixelation.snap_fx_texels=true, but particle layer uses sampling=%q instead of "nearest".`, s),
				File:    fxFile,
				Path:    pPath + ".sampling",
			})
		}
	}
	if rate, has := po["rate"]; has {
		if f, ok := asFloat(rate); !ok || f < 0 {
			addErr(pPath+".rate", "fx.particle.rate", "Particle rate must be >= 0.")
		}
	}
	if burst, has := po["burst"]; has {
		if f, ok := asFloat(burst); !ok || f < 0 {
			addErr(pPath+".burst", "fx.particle.burst", "Particle burst must be >= 0.")
		}
	}
	if mp, has := po["max_particles"]; has {
		if f, ok := asFloat(mp); !ok || f < 1 || f > 1024 {
			addErr(pPath+".max_particles", "fx.particle.max_particles", "max_particles must be between 1 and 1024.")
		}
	}
	if life, has := po["lifetime"]; has {
		arr, ok := life.([]any)
		if !ok || len(arr) != 2 {
			addErr(pPath+".lifetime", "fx.particle.lifetime", "lifetime must be [min, max].")
		} else {
			l0, ok0 := asFloat(arr[0])
			l1, ok1 := asFloat(arr[1])
			if !ok0 || !ok1 || l0 <= 0 || l1 < l0 {
				addErr(pPath+".lifetime", "fx.particle.lifetime", "lifetime must satisfy 0 < min <= max.")
			}
		}
	}
	for _, vf := range []string{"velocity_min", "velocity_max", "acceleration", "offset"} {
		if vRaw, has := po[vf]; has {
			arr, ok := vRaw.([]any)
			if !ok || len(arr) != 3 {
				addErr(pPath+"."+vf, "fx.vec3", vf+" must be a 3-number [x, y, z] vector.")
			} else {
				for _, elem := range arr {
					if _, ok := asFloat(elem); !ok {
						addErr(pPath+"."+vf, "fx.vec3", vf+" must contain numbers.")
						break
					}
				}
			}
		}
	}
	if scRaw, has := po["size_curve"]; has {
		arr, ok := scRaw.([]any)
		if !ok || len(arr) == 0 {
			addErr(pPath+".size_curve", "fx.particle.size_curve", "size_curve must be a non-empty array.")
		} else {
			prev := -1.0
			for k, item := range arr {
				km, ok := item.(map[string]any)
				if !ok {
					addErr(fmt.Sprintf("%s.size_curve[%d]", pPath, k), "fx.particle.size_curve", "size_curve key must be an object.")
					continue
				}
				age, okA := asFloat(km["age"])
				val, okV := asFloat(km["value"])
				if !okA || age < 0 || age > 1 || !okV || val < 0 {
					addErr(fmt.Sprintf("%s.size_curve[%d]", pPath, k), "fx.particle.size_curve", "size_curve requires age in [0,1] and value >= 0.")
				} else if age < prev {
					addErr(fmt.Sprintf("%s.size_curve[%d].age", pPath, k), "fx.particle.size_curve", "size_curve ages must be non-decreasing.")
				} else {
					prev = age
				}
			}
		}
	}
	if ccRaw, has := po["color_curve"]; has {
		arr, ok := ccRaw.([]any)
		if !ok || len(arr) == 0 {
			addErr(pPath+".color_curve", "fx.particle.color_curve", "color_curve must be a non-empty array.")
		} else {
			prev := -1.0
			for k, item := range arr {
				km, ok := item.(map[string]any)
				if !ok {
					addErr(fmt.Sprintf("%s.color_curve[%d]", pPath, k), "fx.particle.color_curve", "color_curve key must be an object.")
					continue
				}
				age, okA := asFloat(km["age"])
				col, _ := km["color"].(string)
				if !okA || age < 0 || age > 1 || !hexColorPattern.MatchString(col) {
					addErr(fmt.Sprintf("%s.color_curve[%d]", pPath, k), "fx.particle.color_curve", "color_curve requires age in [0,1] and hex color.")
				} else if age < prev {
					addErr(fmt.Sprintf("%s.color_curve[%d].age", pPath, k), "fx.particle.color_curve", "color_curve ages must be non-decreasing.")
				} else {
					prev = age
				}
			}
		}
	}
}

func buildTemplateRecipe(fxID, displayName, template string, style map[string]any) map[string]any {
	sampling := "linear"
	if style != nil {
		if s, ok := style["sampling"].(string); ok && (s == "nearest" || s == "linear") {
			sampling = s
		}
		if pix, ok := style["pixelation"].(map[string]any); ok {
			if snap, _ := pix["snap_fx_texels"].(bool); snap {
				sampling = "nearest"
			}
		}
	}
	c0, c1, c2, lightHex := pickPaletteColors(template, style)

	switch template {
	case "impact":
		return map[string]any{
			"type":     "fx",
			"id":       fxID,
			"name":     displayName,
			"duration": 0.55,
			"particles": []any{map[string]any{
				"mode":          "burst",
				"burst":         32,
				"max_particles": 48,
				"blend":         "additive",
				"sampling":      sampling,
				"lifetime":      []any{0.25, 0.65},
				"velocity_min":  []any{-1.1, 0.2, -1.1},
				"velocity_max":  []any{1.1, 1.7, 1.1},
				"acceleration":  []any{0.0, -1.8, 0.0},
				"softness":      0.12,
				"size_curve":    []any{map[string]any{"age": 0.0, "value": 0.14}, map[string]any{"age": 0.5, "value": 0.08}, map[string]any{"age": 1.0, "value": 0.01}},
				"color_curve":   []any{map[string]any{"age": 0.0, "color": withAlpha(c0, "ff")}, map[string]any{"age": 0.45, "color": withAlpha(c1, "ee")}, map[string]any{"age": 1.0, "color": withAlpha(c2, "00")}},
			}},
			"lights": []any{map[string]any{
				"color": lightHex, "intensity": 2.8, "range": 4.6, "offset": []any{0.0, 0.45, 0.0},
			}},
		}
	case "projectile":
		return map[string]any{
			"type": "fx",
			"id":   fxID,
			"name": displayName,
			"particles": []any{map[string]any{
				"mode":          "loop",
				"rate":          38,
				"max_particles": 48,
				"blend":         "additive",
				"sampling":      sampling,
				"lifetime":      []any{0.18, 0.36},
				"velocity_min":  []any{-0.22, 0.04, -0.22},
				"velocity_max":  []any{0.22, 0.38, 0.22},
				"acceleration":  []any{0.0, 0.12, 0.0},
				"softness":      0.10,
				"size_curve":    []any{map[string]any{"age": 0.0, "value": 0.11}, map[string]any{"age": 0.6, "value": 0.06}, map[string]any{"age": 1.0, "value": 0.01}},
				"color_curve":   []any{map[string]any{"age": 0.0, "color": withAlpha(c0, "ff")}, map[string]any{"age": 0.5, "color": withAlpha(c1, "dd")}, map[string]any{"age": 1.0, "color": withAlpha(c2, "00")}},
			}},
			"lights": []any{map[string]any{
				"color": lightHex, "intensity": 2.2, "range": 4.0, "offset": []any{0.0, 0.35, 0.0}, "flicker_speed": 8.0, "flicker_amount": 0.14,
			}},
		}
	case "aura":
		return map[string]any{
			"type": "fx",
			"id":   fxID,
			"name": displayName,
			"particles": []any{map[string]any{
				"mode":          "loop",
				"rate":          12,
				"max_particles": 32,
				"blend":         "additive",
				"sampling":      sampling,
				"lifetime":      []any{0.85, 1.75},
				"offset":        []any{0.0, 0.15, 0.0},
				"velocity_min":  []any{-0.22, 0.14, -0.22},
				"velocity_max":  []any{0.22, 0.44, 0.22},
				"acceleration":  []any{0.0, 0.05, 0.0},
				"softness":      0.18,
				"size_curve":    []any{map[string]any{"age": 0.0, "value": 0.02}, map[string]any{"age": 0.45, "value": 0.08}, map[string]any{"age": 1.0, "value": 0.01}},
				"color_curve":   []any{map[string]any{"age": 0.0, "color": withAlpha(c0, "00")}, map[string]any{"age": 0.35, "color": withAlpha(c0, "cc")}, map[string]any{"age": 0.75, "color": withAlpha(c1, "aa")}, map[string]any{"age": 1.0, "color": withAlpha(c2, "00")}},
			}},
			"lights": []any{map[string]any{
				"color": lightHex, "intensity": 1.25, "range": 3.4, "offset": []any{0.0, 0.55, 0.0}, "flicker_speed": 1.8, "flicker_amount": 0.12,
			}},
		}
	case "beam":
		return map[string]any{
			"type":     "fx",
			"id":       fxID,
			"name":     displayName,
			"duration": 0.45,
			"particles": []any{map[string]any{
				"mode":          "burst",
				"burst":         40,
				"max_particles": 56,
				"blend":         "additive",
				"sampling":      sampling,
				"lifetime":      []any{0.20, 0.42},
				"velocity_min":  []any{1.6, -0.18, -0.18},
				"velocity_max":  []any{3.4, 0.18, 0.18},
				"acceleration":  []any{0.0, 0.0, 0.0},
				"softness":      0.08,
				"size_curve":    []any{map[string]any{"age": 0.0, "value": 0.12}, map[string]any{"age": 0.7, "value": 0.07}, map[string]any{"age": 1.0, "value": 0.01}},
				"color_curve":   []any{map[string]any{"age": 0.0, "color": withAlpha(c0, "ff")}, map[string]any{"age": 0.5, "color": withAlpha(c1, "ee")}, map[string]any{"age": 1.0, "color": withAlpha(c2, "00")}},
			}},
			"lights": []any{map[string]any{
				"color": lightHex, "intensity": 2.6, "range": 4.5, "offset": []any{0.0, 0.55, 0.0},
			}},
		}
	default: // embers
		return map[string]any{
			"type": "fx",
			"id":   fxID,
			"name": displayName,
			"particles": []any{map[string]any{
				"mode":          "loop",
				"rate":          14,
				"max_particles": 36,
				"blend":         "additive",
				"sampling":      sampling,
				"lifetime":      []any{0.55, 1.35},
				"offset":        []any{0.0, 0.08, 0.0},
				"velocity_min":  []any{-0.14, 0.24, -0.14},
				"velocity_max":  []any{0.14, 0.62, 0.14},
				"acceleration":  []any{0.0, 0.09, 0.0},
				"softness":      0.12,
				"size_curve":    []any{map[string]any{"age": 0.0, "value": 0.075}, map[string]any{"age": 0.45, "value": 0.05}, map[string]any{"age": 1.0, "value": 0.01}},
				"color_curve":   []any{map[string]any{"age": 0.0, "color": withAlpha(c0, "f0")}, map[string]any{"age": 0.4, "color": withAlpha(c1, "dd")}, map[string]any{"age": 1.0, "color": withAlpha(c2, "00")}},
			}},
			"lights": []any{map[string]any{
				"color": lightHex, "intensity": 1.55, "range": 3.9, "offset": []any{0.0, 0.12, 0.0}, "flicker_speed": 5.5, "flicker_amount": 0.18,
			}},
		}
	}
}

func pickPaletteColors(template string, style map[string]any) (string, string, string, string) {
	if style != nil {
		if pal, ok := style["palette"].(map[string]any); ok {
			if ramps, ok := pal["ramps"].(map[string]any); ok {
				pref := "fire"
				if template == "aura" || template == "beam" {
					pref = "arcane"
				}
				var ramp []any
				if r, ok := ramps[pref].([]any); ok && len(r) >= 3 {
					ramp = r
				} else {
					for _, v := range ramps {
						if r, ok := v.([]any); ok && len(r) >= 3 {
							ramp = r
							break
						}
					}
				}
				if len(ramp) >= 3 {
					deep, _ := ramp[0].(string)
					mid, _ := ramp[len(ramp)/2].(string)
					bright, _ := ramp[len(ramp)-1].(string)
					if deep != "" && mid != "" && bright != "" {
						return normalizeRGB(bright), normalizeRGB(mid), normalizeRGB(deep), normalizeRGB(mid)
					}
				}
			}
		}
	}
	if template == "aura" || template == "beam" {
		return "#e8f4ff", "#88c4ff", "#203868", "#9ec6f2"
	}
	return "#fff0b8", "#f29438", "#3a1006", "#ff9e42"
}

func normalizeRGB(hexStr string) string {
	raw := strings.TrimPrefix(strings.TrimSpace(hexStr), "#")
	if len(raw) == 3 {
		return strings.ToLower(fmt.Sprintf("#%c%c%c%c%c%c", raw[0], raw[0], raw[1], raw[1], raw[2], raw[2]))
	}
	if len(raw) >= 6 {
		return strings.ToLower("#" + raw[:6])
	}
	return "#ffaa44"
}

func withAlpha(rgb, alphaHex string) string {
	return normalizeRGB(rgb) + strings.ToLower(alphaHex)
}

func writeAtomicJSON(path string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	b = append(b, '\n')
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".as-fx-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(b); err != nil {
		_ = tmp.Close()
		return err
	}
	_ = tmp.Sync()
	_ = tmp.Chmod(0o644)
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func asFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}

func contains(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

func humanizeID(id string) string {
	parts := strings.FieldsFunc(id, func(r rune) bool { return r == '_' || r == '-' })
	for i, p := range parts {
		if len(p) > 0 {
			parts[i] = strings.ToUpper(p[:1]) + p[1:]
		}
	}
	return strings.Join(parts, " ")
}
