package imggen

import (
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

	"github.com/FuzzySlipper/asset-studio/internal/packstore"
)

var (
	ErrNotFound = errors.New("imggen record not found")
	ErrExists   = errors.New("imggen record already exists")
	ErrInvalid  = errors.New("invalid imggen input")
	slugRe      = regexp.MustCompile(`^[a-z0-9][a-z0-9\-_]{0,63}$`)
)

// Repo manages git-tracked versioned workflows and training manifests under `<rootDir>/<baseRel>` via PackStore.
type Repo struct {
	rootDir   string
	baseRel   string // forward-slash relative path inside rootDir (e.g. "source/imggen" or "authoring/imggen")
	packStore *packstore.Store

	hub     *Repo  // optional centralized hub library this project repo can reference/promote into
	isHub   bool   // true when this Repo *is* the hub library
	project string // project ID (recorded in hub consumer registry and promotedFrom)
}

// NewRepo constructs an imggen Repo anchored at rootDir/baseRel.
func NewRepo(rootDir, baseRel string, ps *packstore.Store) *Repo {
	if strings.TrimSpace(baseRel) == "" {
		baseRel = filepath.Join("source", "imggen")
	}
	if ps == nil {
		ps = packstore.New(rootDir)
	}
	return &Repo{
		rootDir:   rootDir,
		baseRel:   filepath.ToSlash(filepath.Clean(baseRel)),
		packStore: ps,
	}
}

// BaseRel returns the repo-relative base directory (e.g. "source/imggen").
func (r *Repo) BaseRel() string {
	return r.baseRel
}

// BaseAbs returns the absolute path to the imggen directory.
func (r *Repo) BaseAbs() string {
	if filepath.IsAbs(r.baseRel) {
		return filepath.Clean(r.baseRel)
	}
	return filepath.Join(r.rootDir, filepath.FromSlash(r.baseRel))
}

func sanitizeSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, ch := range s {
		if (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' {
			b.WriteRune(ch)
		} else if ch == ' ' || ch == '.' || ch == '/' {
			b.WriteByte('-')
		}
	}
	res := strings.Trim(b.String(), "-_")
	for strings.Contains(res, "--") {
		res = strings.ReplaceAll(res, "--", "-")
	}
	if len(res) > 64 {
		res = res[:64]
	}
	return res
}

func validateSlug(id string) error {
	if !slugRe.MatchString(id) {
		return fmt.Errorf("%w: slug %q must match ^[a-z0-9][a-z0-9-_]{0,63}$", ErrInvalid, id)
	}
	return nil
}

func nowISO() string {
	return time.Now().UTC().Format(time.RFC3339)
}

func (r *Repo) wfDirRel(id string) string {
	return filepath.ToSlash(filepath.Join(r.baseRel, "workflows", id))
}

// WorkflowListItem bundles a workflow's identity with its active version summary for list views.
type WorkflowListItem struct {
	Workflow
	ActiveSummary *GraphSummary `json:"activeSummary,omitempty"`
	ActiveLabel   string        `json:"activeLabel,omitempty"`
	VersionCount  int           `json:"versionCount"`
}

// WorkflowDetail bundles a workflow, all its version metadata, and the selected version's graphs.
type WorkflowDetail struct {
	Workflow
	Versions []WorkflowVersion `json:"versions"`
}

// CreateWorkflowInput defines inputs for creating a new named workflow (initial v1).
type CreateWorkflowInput struct {
	ID              string           `json:"id"`
	Name            string           `json:"name"`
	Description     string           `json:"description,omitempty"`
	Category        string           `json:"category,omitempty"`
	Engine          string           `json:"engine,omitempty"` // comfyui | external
	Tags            []string         `json:"tags,omitempty"`
	Status          string           `json:"status,omitempty"`
	ForkedFrom      string           `json:"forkedFrom,omitempty"`
	Label           string           `json:"label,omitempty"`
	Changelog       string           `json:"changelog,omitempty"`
	Author          string           `json:"author,omitempty"`
	PromptTemplate  PromptTemplate   `json:"promptTemplate"`
	APIGraph        map[string]any   `json:"apiGraph,omitempty"`
	UIGraph         map[string]any   `json:"uiGraph,omitempty"`
	Notes           string           `json:"notes,omitempty"`
	PreferredHosts  []string         `json:"preferredHosts,omitempty"`
	Provider        string           `json:"provider,omitempty"`
	AuxiliaryAssets []AuxiliaryAsset `json:"auxiliaryAssets,omitempty"`
}

// CreateVersionInput defines inputs for appending immutable vN+1 under an existing workflow.
type CreateVersionInput struct {
	Label           string                        `json:"label,omitempty"`
	ParentVersion   int                           `json:"parentVersion,omitempty"`
	Changelog       string                        `json:"changelog,omitempty"`
	Author          string                        `json:"author,omitempty"`
	Status          string                        `json:"status,omitempty"`
	SetActive       bool                          `json:"setActive,omitempty"`
	SetRecommended  bool                          `json:"setRecommended,omitempty"`
	PromptTemplate  *PromptTemplate               `json:"promptTemplate,omitempty"`
	APIGraph        map[string]any                `json:"apiGraph,omitempty"`
	UIGraph         map[string]any                `json:"uiGraph,omitempty"`
	ParameterBinds  map[string][]ParameterBinding `json:"parameterBindings,omitempty"`
	AuxiliaryAssets []AuxiliaryAsset              `json:"auxiliaryAssets,omitempty"`
	Notes           *string                       `json:"notes,omitempty"`
	PreferredHosts  []string                      `json:"preferredHosts,omitempty"`
	Provider        string                        `json:"provider,omitempty"`
}

// WorkflowMetaPatch updates mutable metadata on workflow.json without mutating any version snapshot.
type WorkflowMetaPatch struct {
	Name               *string  `json:"name,omitempty"`
	Description        *string  `json:"description,omitempty"`
	Category           *string  `json:"category,omitempty"`
	Tags               []string `json:"tags,omitempty"`
	Status             *string  `json:"status,omitempty"`
	ActiveVersion      *int     `json:"activeVersion,omitempty"`
	RecommendedVersion *int     `json:"recommendedVersion,omitempty"`
}

// ListWorkflows returns all workflows under <imggen.dir>/workflows/.
func (r *Repo) ListWorkflows() ([]WorkflowListItem, error) {
	wfRoot := filepath.Join(r.BaseAbs(), "workflows")
	entries, err := os.ReadDir(wfRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return []WorkflowListItem{}, nil
		}
		return nil, err
	}
	out := make([]WorkflowListItem, 0, len(entries))
	for _, de := range entries {
		if !de.IsDir() || strings.HasPrefix(de.Name(), ".") {
			continue
		}
		wf, err := r.GetWorkflow(de.Name())
		if err != nil {
			// Surface broken hub references instead of silently hiding them.
			if stub, lerr := r.readLocalWorkflow(de.Name()); lerr == nil && stub.HubRef != "" {
				stub.Status = "hub-unavailable"
				stub.Scope = "hub"
				out = append(out, WorkflowListItem{Workflow: *stub})
			}
			continue
		}
		item := WorkflowListItem{
			Workflow:     *wf,
			VersionCount: wf.LatestVersion,
		}
		if ver, err := r.GetVersion(wf.ID, wf.ActiveVersion); err == nil {
			sum := ver.Summary
			item.ActiveSummary = &sum
			item.ActiveLabel = ver.Label
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// GetWorkflow loads workflow.json for id. Hub-backed stubs are resolved into the hub entry's
// metadata while keeping the project-local ID, pin, and promotion info.
func (r *Repo) GetWorkflow(id string) (*Workflow, error) {
	local, err := r.readLocalWorkflow(id)
	if err != nil {
		return nil, err
	}
	if local.HubRef == "" {
		return local, nil
	}
	if r.hub == nil {
		return nil, fmt.Errorf("%w: workflow %q references hub workflow %q but no hub library is attached", ErrHubUnavailable, id, local.HubRef)
	}
	hubWF, err := r.hub.GetWorkflow(local.HubRef)
	if err != nil {
		return nil, fmt.Errorf("%w: workflow %q -> hub:%s: %v", ErrHubUnavailable, id, local.HubRef, err)
	}
	merged := *hubWF
	merged.ID = local.ID
	merged.HubRef = local.HubRef
	merged.PinnedVersion = local.PinnedVersion
	merged.Scope = "hub"
	merged.HubActiveVersion = hubWF.ActiveVersion
	if local.PinnedVersion > 0 {
		merged.ActiveVersion = local.PinnedVersion
	}
	if local.PromotedAt != "" {
		merged.PromotedAt = local.PromotedAt
	}
	return &merged, nil
}

func (r *Repo) readLocalWorkflow(id string) (*Workflow, error) {
	if err := validateSlug(id); err != nil {
		return nil, err
	}
	var wf Workflow
	if err := r.packStore.ReadJSON(filepath.ToSlash(filepath.Join(r.wfDirRel(id), "workflow.json")), &wf); err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: workflow %q", ErrNotFound, id)
		}
		return nil, err
	}
	return &wf, nil
}

// GetWorkflowDetail loads workflow.json and all versions sorted newest-first.
func (r *Repo) GetWorkflowDetail(id string) (*WorkflowDetail, error) {
	wf, err := r.GetWorkflow(id)
	if err != nil {
		return nil, err
	}
	versions, err := r.ListVersions(id)
	if err != nil {
		return nil, err
	}
	return &WorkflowDetail{
		Workflow: *wf,
		Versions: versions,
	}, nil
}

// ListVersions returns all immutable version snapshots for workflow id (sorted descending).
func (r *Repo) ListVersions(id string) ([]WorkflowVersion, error) {
	if err := validateSlug(id); err != nil {
		return nil, err
	}
	if tr, tid, err := r.hubTarget(kindWorkflow, id); err != nil {
		return nil, err
	} else if tr != r {
		list, err := tr.ListVersions(tid)
		for i := range list {
			list[i].WorkflowID = id
		}
		return list, err
	}
	verDir := filepath.Join(r.BaseAbs(), "workflows", id, "versions")
	entries, err := os.ReadDir(verDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []WorkflowVersion{}, nil
		}
		return nil, err
	}
	out := make([]WorkflowVersion, 0)
	for _, de := range entries {
		if de.IsDir() {
			continue
		}
		name := de.Name()
		if !strings.HasPrefix(name, "v") || !strings.HasSuffix(name, ".json") {
			continue
		}
		if strings.HasSuffix(name, ".api.json") || strings.HasSuffix(name, ".ui.json") {
			continue
		}
		numStr := strings.TrimSuffix(strings.TrimPrefix(name, "v"), ".json")
		vNum, err := strconv.Atoi(numStr)
		if err != nil || vNum <= 0 {
			continue
		}
		v, err := r.GetVersion(id, vNum)
		if err != nil {
			continue
		}
		out = append(out, *v)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Version > out[j].Version })
	return out, nil
}

// GetVersion loads versions/vN.json for workflow id (if version <= 0, loads activeVersion).
func (r *Repo) GetVersion(id string, version int) (*WorkflowVersion, error) {
	if err := validateSlug(id); err != nil {
		return nil, err
	}
	if version <= 0 {
		wf, err := r.GetWorkflow(id)
		if err != nil {
			return nil, err
		}
		version = wf.ActiveVersion
		if version <= 0 {
			version = wf.LatestVersion
		}
	}
	if tr, tid, err := r.hubTarget(kindWorkflow, id); err != nil {
		return nil, err
	} else if tr != r {
		ver, err := tr.GetVersion(tid, version)
		if err != nil {
			return nil, err
		}
		cp := *ver
		cp.WorkflowID = id
		return &cp, nil
	}
	rel := filepath.ToSlash(filepath.Join(r.wfDirRel(id), "versions", fmt.Sprintf("v%d.json", version)))
	var ver WorkflowVersion
	if err := r.packStore.ReadJSON(rel, &ver); err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: workflow %s@v%d", ErrNotFound, id, version)
		}
		return nil, err
	}
	return &ver, nil
}

// GetAPIGraph loads the ComfyUI API graph JSON for workflow@version (nil if external engine).
func (r *Repo) GetAPIGraph(id string, version int) (map[string]any, error) {
	ver, err := r.GetVersion(id, version)
	if err != nil {
		return nil, err
	}
	if tr, tid, err := r.hubTarget(kindWorkflow, id); err != nil {
		return nil, err
	} else if tr != r {
		return tr.GetAPIGraph(tid, ver.Version)
	}
	if ver.Graph.APIFile == "" {
		return nil, nil
	}
	rel := filepath.ToSlash(filepath.Join(r.wfDirRel(id), ver.Graph.APIFile))
	var graph map[string]any
	if err := r.packStore.ReadJSON(rel, &graph); err != nil {
		return nil, err
	}
	return graph, nil
}

// GetUIGraph loads the optional ComfyUI UI workflow JSON for workflow@version.
func (r *Repo) GetUIGraph(id string, version int) (map[string]any, error) {
	ver, err := r.GetVersion(id, version)
	if err != nil {
		return nil, err
	}
	if tr, tid, err := r.hubTarget(kindWorkflow, id); err != nil {
		return nil, err
	} else if tr != r {
		return tr.GetUIGraph(tid, ver.Version)
	}
	if ver.Graph.UIFile == "" {
		return nil, nil
	}
	rel := filepath.ToSlash(filepath.Join(r.wfDirRel(id), ver.Graph.UIFile))
	var graph map[string]any
	if err := r.packStore.ReadJSON(rel, &graph); err != nil {
		return nil, err
	}
	return graph, nil
}

// CreateWorkflow creates a brand-new named workflow entry and writes its immutable v1 snapshot.
func (r *Repo) CreateWorkflow(in CreateWorkflowInput) (*Workflow, *WorkflowVersion, error) {
	id := sanitizeSlug(in.ID)
	if id == "" {
		id = sanitizeSlug(in.Name)
	}
	if err := validateSlug(id); err != nil {
		return nil, nil, err
	}
	if _, err := r.GetWorkflow(id); err == nil {
		return nil, nil, fmt.Errorf("%w: workflow %q already exists (use CreateVersion to add a new version)", ErrExists, id)
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = id
	}
	engine := strings.ToLower(strings.TrimSpace(in.Engine))
	if engine == "" {
		if len(in.APIGraph) > 0 || len(in.UIGraph) > 0 {
			engine = "comfyui"
		} else {
			engine = "external"
		}
	}
	if engine != "comfyui" && engine != "external" {
		return nil, nil, fmt.Errorf("%w: engine must be 'comfyui' or 'external'", ErrInvalid)
	}
	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = "active"
	}
	now := nowISO()
	wf := Workflow{
		Schema:             SchemaWorkflow,
		ID:                 id,
		Name:               name,
		Description:        strings.TrimSpace(in.Description),
		Category:           strings.TrimSpace(in.Category),
		Engine:             engine,
		Tags:               dedupStrings(in.Tags),
		Status:             status,
		ActiveVersion:      1,
		RecommendedVersion: 1,
		LatestVersion:      1,
		ForkedFrom:         strings.TrimSpace(in.ForkedFrom),
		CreatedAt:          now,
		UpdatedAt:          now,
	}

	ver, err := r.writeVersionFiles(wf.ID, 1, 0, in.Label, in.Changelog, in.Author, "active", in.PromptTemplate, in.APIGraph, in.UIGraph, nil, in.AuxiliaryAssets, in.Notes, in.PreferredHosts, in.Provider, now)
	if err != nil {
		return nil, nil, err
	}
	if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(r.wfDirRel(id), "workflow.json")), wf, nil); err != nil {
		return nil, nil, err
	}
	return &wf, ver, nil
}

// CreateVersion appends a new immutable version v(N+1) to an existing workflow entry.
func (r *Repo) CreateVersion(id string, in CreateVersionInput) (*Workflow, *WorkflowVersion, error) {
	// Hub-backed: new versions are published to the hub (the source of truth) so every consumer sees them.
	if tr, tid, err := r.hubTarget(kindWorkflow, id); err != nil {
		return nil, nil, err
	} else if tr != r {
		_, ver, err := tr.CreateVersion(tid, in)
		if err != nil {
			return nil, nil, err
		}
		wf, err := r.GetWorkflow(id)
		if err != nil {
			return nil, nil, err
		}
		cp := *ver
		cp.WorkflowID = id
		return wf, &cp, nil
	}
	wf, err := r.GetWorkflow(id)
	if err != nil {
		return nil, nil, err
	}
	parentNum := in.ParentVersion
	if parentNum <= 0 {
		parentNum = wf.ActiveVersion
		if parentNum <= 0 {
			parentNum = wf.LatestVersion
		}
	}
	parentVer, _ := r.GetVersion(id, parentNum)

	nextNum := wf.LatestVersion + 1
	if nextNum < 1 {
		nextNum = 1
	}

	// Inherit promptTemplate, apiGraph, uiGraph, notes, preferredHosts, auxiliaryAssets from parent if omitted
	var pt PromptTemplate
	if in.PromptTemplate != nil {
		pt = *in.PromptTemplate
	} else if parentVer != nil {
		pt = parentVer.PromptTemplate
	}

	apiGraph := in.APIGraph
	if apiGraph == nil && parentVer != nil && parentVer.Graph.APIFile != "" {
		apiGraph, _ = r.GetAPIGraph(id, parentVer.Version)
	}
	uiGraph := in.UIGraph
	if uiGraph == nil && parentVer != nil && parentVer.Graph.UIFile != "" {
		uiGraph, _ = r.GetUIGraph(id, parentVer.Version)
	}

	var notes string
	if in.Notes != nil {
		notes = *in.Notes
	} else if parentVer != nil {
		notes = parentVer.Notes
	}

	hosts := in.PreferredHosts
	if hosts == nil && parentVer != nil {
		hosts = parentVer.PreferredHosts
	}

	aux := in.AuxiliaryAssets
	if aux == nil && parentVer != nil {
		aux = parentVer.Graph.AuxiliaryAssets
	}

	provider := in.Provider
	if provider == "" && parentVer != nil {
		provider = parentVer.Summary.Provider
	}

	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = "active"
	}

	now := nowISO()
	ver, err := r.writeVersionFiles(id, nextNum, parentNum, in.Label, in.Changelog, in.Author, status, pt, apiGraph, uiGraph, in.ParameterBinds, aux, notes, hosts, provider, now)
	if err != nil {
		return nil, nil, err
	}

	wf.LatestVersion = nextNum
	if in.SetActive || wf.ActiveVersion == 0 {
		wf.ActiveVersion = nextNum
	}
	if in.SetRecommended {
		wf.RecommendedVersion = nextNum
	}
	if len(apiGraph) > 0 && wf.Engine == "external" {
		wf.Engine = "comfyui"
	}
	wf.UpdatedAt = now
	if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(r.wfDirRel(id), "workflow.json")), wf, nil); err != nil {
		return nil, nil, err
	}
	return wf, ver, nil
}

func (r *Repo) writeVersionFiles(
	id string,
	versionNum, parentNum int,
	label, changelog, author, status string,
	pt PromptTemplate,
	apiGraph, uiGraph map[string]any,
	paramBinds map[string][]ParameterBinding,
	aux []AuxiliaryAsset,
	notes string,
	hosts []string,
	provider string,
	createdAt string,
) (*WorkflowVersion, error) {
	wfRel := r.wfDirRel(id)
	graphRef := GraphRef{
		AuxiliaryAssets: aux,
	}
	summary := GraphSummary{Provider: provider}
	structHash := ""

	if len(apiGraph) > 0 {
		apiRel := fmt.Sprintf("versions/v%d.api.json", versionNum)
		if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(wfRel, apiRel)), apiGraph, nil); err != nil {
			return nil, err
		}
		graphRef.APIFile = apiRel

		analyzedSum, sh, autoBinds, autoTargets := AnalyzeGraph(apiGraph)
		summary = analyzedSum
		structHash = sh
		if len(paramBinds) > 0 {
			graphRef.ParameterBindings = paramBinds
		} else if len(autoBinds) > 0 {
			graphRef.ParameterBindings = autoBinds
		}
		if len(pt.Targets) == 0 && len(autoTargets) > 0 {
			pt.Targets = autoTargets
		}
		// If prompt template has no sections yet, bootstrap one from the graph's embedded prompt text
		if len(pt.Sections) == 0 {
			pos, neg, _ := ExtractPromptAndSeedFromGraph(apiGraph)
			if pos != "" {
				pt.Sections = []PromptSection{
					{ID: "style", Label: "Base Prompt", Role: "generic", Text: pos},
				}
			}
			if pt.NegativePrompt == "" && neg != "" {
				pt.NegativePrompt = neg
			}
		}
	} else if summary.Provider == "" {
		summary.Provider = "external"
	}

	if len(uiGraph) > 0 {
		uiRel := fmt.Sprintf("versions/v%d.ui.json", versionNum)
		if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(wfRel, uiRel)), uiGraph, nil); err != nil {
			return nil, err
		}
		graphRef.UIFile = uiRel
	}

	ver := WorkflowVersion{
		Schema:         SchemaWorkflowVersion,
		WorkflowID:     id,
		Version:        versionNum,
		Label:          strings.TrimSpace(label),
		ParentVersion:  parentNum,
		Changelog:      strings.TrimSpace(changelog),
		Status:         status,
		Author:         strings.TrimSpace(author),
		CreatedAt:      createdAt,
		StructureHash:  structHash,
		PromptTemplate: pt,
		Graph:          graphRef,
		Summary:        summary,
		Notes:          strings.TrimSpace(notes),
		PreferredHosts: dedupStrings(hosts),
	}

	// Compute deterministic contentHash over version payload + API graph
	hashInput, _ := json.Marshal(map[string]any{
		"promptTemplate": ver.PromptTemplate,
		"graph":          ver.Graph,
		"apiGraph":       apiGraph,
		"notes":          ver.Notes,
	})
	sum := sha256.Sum256(hashInput)
	ver.ContentHash = "sha256:" + hex.EncodeToString(sum[:])[:16]

	verRel := filepath.ToSlash(filepath.Join(wfRel, "versions", fmt.Sprintf("v%d.json", versionNum)))
	if err := r.packStore.WriteJSON(verRel, ver, nil); err != nil {
		return nil, err
	}
	return &ver, nil
}

// UpdateWorkflowMeta updates workflow-level mutable fields (name, tags, activeVersion, etc.).
func (r *Repo) UpdateWorkflowMeta(id string, patch WorkflowMetaPatch) (*Workflow, error) {
	if tr, tid, err := r.hubTarget(kindWorkflow, id); err != nil {
		return nil, err
	} else if tr != r {
		// activeVersion on a hub-backed entry is a project-level pin (0 = follow hub); the rest edits the hub entry.
		if patch.ActiveVersion != nil {
			pin := *patch.ActiveVersion
			if pin > 0 {
				if _, err := tr.GetVersion(tid, pin); err != nil {
					return nil, err
				}
			}
			stub, err := r.readLocalWorkflow(id)
			if err != nil {
				return nil, err
			}
			stub.PinnedVersion = pin
			stub.UpdatedAt = nowISO()
			if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(r.wfDirRel(id), "workflow.json")), stub, nil); err != nil {
				return nil, err
			}
			patch.ActiveVersion = nil
		}
		if patch.Name != nil || patch.Description != nil || patch.Category != nil || patch.Tags != nil || patch.Status != nil || patch.RecommendedVersion != nil {
			if _, err := tr.UpdateWorkflowMeta(tid, patch); err != nil {
				return nil, err
			}
		}
		return r.GetWorkflow(id)
	}
	wf, err := r.GetWorkflow(id)
	if err != nil {
		return nil, err
	}
	if patch.Name != nil && strings.TrimSpace(*patch.Name) != "" {
		wf.Name = strings.TrimSpace(*patch.Name)
	}
	if patch.Description != nil {
		wf.Description = strings.TrimSpace(*patch.Description)
	}
	if patch.Category != nil {
		wf.Category = strings.TrimSpace(*patch.Category)
	}
	if patch.Tags != nil {
		wf.Tags = dedupStrings(patch.Tags)
	}
	if patch.Status != nil {
		st := strings.TrimSpace(*patch.Status)
		switch st {
		case "draft", "active", "deprecated", "archived":
			wf.Status = st
		default:
			return nil, fmt.Errorf("%w: invalid status %q", ErrInvalid, st)
		}
	}
	if patch.ActiveVersion != nil {
		if _, err := r.GetVersion(id, *patch.ActiveVersion); err != nil {
			return nil, err
		}
		wf.ActiveVersion = *patch.ActiveVersion
	}
	if patch.RecommendedVersion != nil {
		if *patch.RecommendedVersion > 0 {
			if _, err := r.GetVersion(id, *patch.RecommendedVersion); err != nil {
				return nil, err
			}
		}
		wf.RecommendedVersion = *patch.RecommendedVersion
	}
	wf.UpdatedAt = nowISO()
	if err := r.packStore.WriteJSON(filepath.ToSlash(filepath.Join(r.wfDirRel(id), "workflow.json")), wf, nil); err != nil {
		return nil, err
	}
	return wf, nil
}

// StructureMatch identifies a workflow version whose structural fingerprint matches a PNG/graph.
type StructureMatch struct {
	WorkflowID   string `json:"workflowId"`
	WorkflowName string `json:"workflowName"`
	Version      int    `json:"version"`
	IsActive     bool   `json:"isActive"`
}

// FindByStructureHash finds all workflow versions matching the given ComfyUI structureHash.
func (r *Repo) FindByStructureHash(hash string) ([]StructureMatch, error) {
	if strings.TrimSpace(hash) == "" {
		return nil, nil
	}
	list, err := r.ListWorkflows()
	if err != nil {
		return nil, err
	}
	var out []StructureMatch
	for _, wf := range list {
		versions, err := r.ListVersions(wf.ID)
		if err != nil {
			continue
		}
		for _, v := range versions {
			if v.StructureHash == hash {
				out = append(out, StructureMatch{
					WorkflowID:   wf.ID,
					WorkflowName: wf.Name,
					Version:      v.Version,
					IsActive:     v.Version == wf.ActiveVersion,
				})
			}
		}
	}
	return out, nil
}

// WorkflowsUsingLoRA finds all workflow versions referencing any of the given LoRA filenames or training model IDs.
func (r *Repo) WorkflowsUsingLoRA(names ...string) ([]WorkflowUsageRef, error) {
	want := map[string]bool{}
	for _, n := range names {
		s := strings.TrimSpace(n)
		if s != "" {
			want[s] = true
			want[filepath.Base(s)] = true
		}
	}
	if len(want) == 0 {
		return nil, nil
	}
	list, err := r.ListWorkflows()
	if err != nil {
		return nil, err
	}
	var out []WorkflowUsageRef
	for _, wf := range list {
		versions, err := r.ListVersions(wf.ID)
		if err != nil {
			continue
		}
		for _, v := range versions {
			for _, l := range v.Summary.LoRAs {
				if want[l.Name] || want[filepath.Base(l.Name)] || (l.TrainingModelID != "" && want[l.TrainingModelID]) {
					out = append(out, WorkflowUsageRef{
						WorkflowID:    wf.ID,
						WorkflowName:  wf.Name,
						Version:       v.Version,
						IsActive:      v.Version == wf.ActiveVersion,
						LoRAName:      l.Name,
						StrengthModel: l.StrengthModel,
					})
				}
			}
		}
	}
	return out, nil
}

func dedupStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(in))
	for _, s := range in {
		s = strings.TrimSpace(s)
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}

// StageWorkflowAssets copies static helper images (pose maps, masks, style refs) into the workflow's assets/
// directory (the hub's for hub-backed entries) and returns AuxiliaryAsset records for a version.
// Each spec is "FILE[:role[:nodeId[:input]]]". When nodeId is omitted, apiGraph LoadImage nodes whose image
// input equals the file name are bound automatically.
func (r *Repo) StageWorkflowAssets(id string, specs []string, apiGraph map[string]any) ([]AuxiliaryAsset, error) {
	id = sanitizeSlug(id)
	if err := validateSlug(id); err != nil {
		return nil, err
	}
	dir := r.WorkflowAssetsDir(id)
	out := make([]AuxiliaryAsset, 0, len(specs))
	for _, spec := range specs {
		parts := strings.Split(spec, ":")
		src := parts[0]
		raw, err := os.ReadFile(src)
		if err != nil {
			return nil, fmt.Errorf("asset %s: %w", src, err)
		}
		name := filepath.Base(src)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, err
		}
		if err := os.WriteFile(filepath.Join(dir, name), raw, 0o644); err != nil {
			return nil, err
		}
		sum := sha256.Sum256(raw)
		a := AuxiliaryAsset{Name: name, Path: "assets/" + name, SHA256: hex.EncodeToString(sum[:])}
		if len(parts) > 1 {
			a.Role = parts[1]
		}
		if len(parts) > 2 {
			a.NodeID = parts[2]
		}
		if len(parts) > 3 {
			a.Input = parts[3]
		}
		if a.NodeID == "" {
			for nid, rawNode := range apiGraph {
				node, _ := rawNode.(map[string]any)
				inputs, _ := node["inputs"].(map[string]any)
				if img, _ := inputs["image"].(string); img == name {
					a.NodeID, a.Input = nid, "image"
					break
				}
			}
		}
		out = append(out, a)
	}
	return out, nil
}

// MergeAuxiliaryAssets returns base with add appended, replacing entries that share a name.
func MergeAuxiliaryAssets(base, add []AuxiliaryAsset) []AuxiliaryAsset {
	out := make([]AuxiliaryAsset, 0, len(base)+len(add))
	seen := map[string]bool{}
	for _, a := range add {
		seen[a.Name] = true
	}
	for _, b := range base {
		if !seen[b.Name] {
			out = append(out, b)
		}
	}
	return append(out, add...)
}
