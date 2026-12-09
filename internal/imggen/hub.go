package imggen

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/packstore"
)

// HubDirEnv overrides the centralized Image Gen hub library location for CLI and server.
const HubDirEnv = "ASSET_STUDIO_IMGGEN_HUB"

// ErrHubUnavailable is returned when a hub-backed entry is used without an attached/readable hub library.
var ErrHubUnavailable = errors.New("imggen hub library unavailable")

// DefaultHubDir returns ~/.local/share/asset-studio/imggen-hub (empty if no home dir).
func DefaultHubDir() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "share", "asset-studio", "imggen-hub")
}

// ResolveHubDir picks the hub library directory: explicit override > $ASSET_STUDIO_IMGGEN_HUB >
// project asset-studio.json imggen.hubDir > DefaultHubDir().
func ResolveHubDir(override string, cfg *config.ProjectConfig) string {
	expand := func(p string) string {
		p = strings.TrimSpace(p)
		if strings.HasPrefix(p, "~/") {
			if home, err := os.UserHomeDir(); err == nil {
				p = filepath.Join(home, p[2:])
			}
		}
		return p
	}
	if v := expand(override); v != "" {
		if abs, err := filepath.Abs(v); err == nil {
			return abs
		}
		return v
	}
	if v := expand(os.Getenv(HubDirEnv)); v != "" {
		if abs, err := filepath.Abs(v); err == nil {
			return abs
		}
		return v
	}
	if cfg != nil {
		if v := expand(cfg.ImageGen.HubDir); v != "" {
			return cfg.ResolvePath(v)
		}
	}
	return DefaultHubDir()
}

// OpenHubRepo opens the centralized hub library rooted at dir (workflows/, training/ directly under dir).
func OpenHubRepo(dir string) *Repo {
	r := NewRepo(dir, ".", packstore.New(dir))
	r.isHub = true
	return r
}

// AttachHub connects a project repo to the hub library so hub-backed stubs resolve and promotions work.
func (r *Repo) AttachHub(hub *Repo, project string) {
	if hub == r {
		return
	}
	r.hub = hub
	r.project = project
}

// Hub returns the attached hub library (nil if none).
func (r *Repo) Hub() *Repo { return r.hub }

// IsHub reports whether this repo is the hub library itself.
func (r *Repo) IsHub() bool { return r.isHub }

// RootDir returns the repo's root directory.
func (r *Repo) RootDir() string { return r.rootDir }

// --- kind specs ---

type hubKindSpec struct {
	Kind         string
	Sub          string // directory under the imggen base
	Identity     string // identity file name
	ChildDir     string // immutable children directory
	ChildIDField string // field in child JSON pointing back to the identity
}

var (
	kindWorkflow = hubKindSpec{"workflow", "workflows", "workflow.json", "versions", "workflowId"}
	kindDataset  = hubKindSpec{"dataset", "training/datasets", "dataset.json", "versions", "datasetId"}
	kindModel    = hubKindSpec{"model", "training/models", "lora.json", "runs", "modelId"}
)

// HubKinds lists the transferable kinds in promotion order.
var HubKinds = []string{"dataset", "model", "workflow"}

func kindSpec(kind string) (hubKindSpec, error) {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "", "workflow", "workflows", "wf":
		return kindWorkflow, nil
	case "dataset", "datasets", "ds":
		return kindDataset, nil
	case "model", "models", "lora", "loras", "training":
		return kindModel, nil
	}
	return hubKindSpec{}, fmt.Errorf("%w: unknown kind %q (expected workflow|dataset|model)", ErrInvalid, kind)
}

func (r *Repo) kindDirAbs(spec hubKindSpec, id string) string {
	return filepath.Join(r.BaseAbs(), filepath.FromSlash(spec.Sub), id)
}

// hubTarget returns which repo + ID actually owns the data for a project entry.
// Project-local entries (or missing ones, so callers keep their normal not-found errors) return (r, id).
func (r *Repo) hubTarget(spec hubKindSpec, id string) (*Repo, string, error) {
	if r.isHub {
		return r, id, nil
	}
	ident, err := readJSONFileMap(filepath.Join(r.kindDirAbs(spec, id), spec.Identity))
	if err != nil {
		return r, id, nil
	}
	ref, _ := ident["hubRef"].(string)
	if strings.TrimSpace(ref) == "" {
		return r, id, nil
	}
	if r.hub == nil {
		return nil, "", fmt.Errorf("%w: %s %q references hub:%s but no hub library is attached", ErrHubUnavailable, spec.Kind, id, ref)
	}
	return r.hub, ref, nil
}

// WorkflowAssetsDir returns the absolute assets/ directory for a workflow (hub dir for hub-backed entries).
func (r *Repo) WorkflowAssetsDir(id string) string {
	tr, tid, err := r.hubTarget(kindWorkflow, id)
	if err != nil || tr == nil {
		return filepath.Join(r.kindDirAbs(kindWorkflow, id), "assets")
	}
	return filepath.Join(tr.kindDirAbs(kindWorkflow, tid), "assets")
}

// FindStubForHub returns the local ID of a project entry referencing hub:<hubID>, or "".
func (r *Repo) FindStubForHub(kind, hubID string) string {
	spec, err := kindSpec(kind)
	if err != nil {
		return ""
	}
	entries, err := os.ReadDir(filepath.Join(r.BaseAbs(), filepath.FromSlash(spec.Sub)))
	if err != nil {
		return ""
	}
	for _, de := range entries {
		if !de.IsDir() {
			continue
		}
		ident, err := readJSONFileMap(filepath.Join(r.kindDirAbs(spec, de.Name()), spec.Identity))
		if err != nil {
			continue
		}
		if ref, _ := ident["hubRef"].(string); ref == hubID {
			return de.Name()
		}
	}
	return ""
}

// ResolveTagWorkflow maps an embedded asset_studio PNG tag to a workflow ID in this project.
func (r *Repo) ResolveTagWorkflow(tag *PNGTag) (string, int, bool) {
	if tag == nil || strings.TrimSpace(tag.Workflow) == "" {
		return "", 0, false
	}
	if tag.Hub != "" {
		if local := r.FindStubForHub("workflow", tag.Hub); local != "" {
			return local, tag.Version, true
		}
	}
	if _, err := r.GetWorkflow(tag.Workflow); err == nil {
		return tag.Workflow, tag.Version, true
	}
	return "", 0, false
}

// --- consumer registry (hub side) ---

// HubConsumer records a project that promoted or references a hub entry.
type HubConsumer struct {
	Project     string `json:"project"`
	ProjectRoot string `json:"projectRoot,omitempty"`
	LocalID     string `json:"localId"`
	Mode        string `json:"mode"` // promoted | referenced
	Since       string `json:"since"`
}

func (r *Repo) consumersPath(spec hubKindSpec, id string) string {
	return filepath.Join(r.kindDirAbs(spec, id), "consumers.json")
}

// Consumers lists the projects using hub entry kind/id.
func (r *Repo) Consumers(kind, id string) []HubConsumer {
	spec, err := kindSpec(kind)
	if err != nil {
		return nil
	}
	raw, err := os.ReadFile(r.consumersPath(spec, id))
	if err != nil {
		return nil
	}
	var doc struct {
		Consumers []HubConsumer `json:"consumers"`
	}
	_ = json.Unmarshal(raw, &doc)
	return doc.Consumers
}

func (r *Repo) writeConsumers(spec hubKindSpec, id string, list []HubConsumer) error {
	sort.Slice(list, func(i, j int) bool {
		if list[i].Project != list[j].Project {
			return list[i].Project < list[j].Project
		}
		return list[i].LocalID < list[j].LocalID
	})
	return writeJSONFile(r.consumersPath(spec, id), map[string]any{"consumers": list})
}

func sameConsumer(a, b HubConsumer) bool {
	if a.LocalID != b.LocalID {
		return false
	}
	if a.ProjectRoot != "" && b.ProjectRoot != "" {
		return a.ProjectRoot == b.ProjectRoot
	}
	return a.Project == b.Project
}

func (r *Repo) upsertConsumer(spec hubKindSpec, id string, c HubConsumer) error {
	list := r.Consumers(spec.Kind, id)
	for i := range list {
		if sameConsumer(list[i], c) {
			if list[i].Mode == "promoted" {
				c.Mode = "promoted"
				c.Since = list[i].Since
			}
			list[i] = c
			return r.writeConsumers(spec, id, list)
		}
	}
	return r.writeConsumers(spec, id, append(list, c))
}

func (r *Repo) removeConsumer(spec hubKindSpec, id string, c HubConsumer) error {
	list := r.Consumers(spec.Kind, id)
	out := list[:0]
	for _, x := range list {
		if !sameConsumer(x, c) {
			out = append(out, x)
		}
	}
	return r.writeConsumers(spec, id, out)
}

// --- transfers ---

// PromoteOptions configures moving project data into the hub library.
type PromoteOptions struct {
	HubID    string // target ID in hub (default: local ID)
	CopyData bool   // datasets: copy image+caption folders into the hub (default: re-point at absolute project paths)
	DryRun   bool
}

// HubTransferResult reports one promote/use/detach operation.
type HubTransferResult struct {
	Kind        string `json:"kind"`
	LocalID     string `json:"localId"`
	HubID       string `json:"hubId"`
	HubDir      string `json:"hubDir"`
	Mode        string `json:"mode"` // promoted | referenced | detached
	FilesCopied int    `json:"filesCopied"`
	DataCopied  int    `json:"dataFilesCopied,omitempty"`
	DryRun      bool   `json:"dryRun,omitempty"`
	Skipped     bool   `json:"skipped,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

func (r *Repo) requireHub() error {
	if r.isHub {
		return fmt.Errorf("%w: this repo is the hub library itself", ErrInvalid)
	}
	if r.hub == nil || strings.TrimSpace(r.hub.rootDir) == "" {
		return fmt.Errorf("%w: no hub library attached (set --hub-dir, $%s, or imggen.hubDir)", ErrHubUnavailable, HubDirEnv)
	}
	return nil
}

func (r *Repo) consumerFor(localID, mode string) HubConsumer {
	return HubConsumer{
		Project:     r.project,
		ProjectRoot: r.rootDir,
		LocalID:     localID,
		Mode:        mode,
		Since:       nowISO(),
	}
}

// PromoteToHub moves a project-local workflow/dataset/model into the hub library. Every version keeps its
// number, and the project entry becomes a hub-backed stub under the same local ID, so project SQLite links,
// runs, PNG tags, and example galleries keyed by "<localId>@vN" keep resolving unchanged.
func (r *Repo) PromoteToHub(kind, localID string, opts PromoteOptions) (*HubTransferResult, error) {
	spec, err := kindSpec(kind)
	if err != nil {
		return nil, err
	}
	if err := r.requireHub(); err != nil {
		return nil, err
	}
	if err := validateSlug(localID); err != nil {
		return nil, err
	}
	hubID := sanitizeSlug(opts.HubID)
	if hubID == "" {
		hubID = localID
	}
	if err := validateSlug(hubID); err != nil {
		return nil, err
	}

	srcAbs := r.kindDirAbs(spec, localID)
	identAbs := filepath.Join(srcAbs, spec.Identity)
	ident, err := readJSONFileMap(identAbs)
	if err != nil {
		return nil, fmt.Errorf("%w: %s %q", ErrNotFound, spec.Kind, localID)
	}
	if ref, _ := ident["hubRef"].(string); ref != "" {
		return nil, fmt.Errorf("%w: %s %q is already hub-backed (hub:%s)", ErrInvalid, spec.Kind, localID, ref)
	}
	dstAbs := r.hub.kindDirAbs(spec, hubID)
	if _, err := os.Stat(dstAbs); err == nil {
		return nil, fmt.Errorf("%w: hub already has %s %q (use --as <id> to promote under another ID, or `hub use` to reference it)", ErrExists, spec.Kind, hubID)
	}

	res := &HubTransferResult{Kind: spec.Kind, LocalID: localID, HubID: hubID, HubDir: r.hub.rootDir, Mode: "promoted", DryRun: opts.DryRun}
	if opts.DryRun {
		res.FilesCopied = countFiles(srcAbs)
		return res, nil
	}

	n, err := copyTree(srcAbs, dstAbs, skipHubMeta)
	if err != nil {
		return nil, err
	}
	res.FilesCopied = n
	now := nowISO()

	// Rewrite hub identity.
	origCreated, _ := ident["createdAt"].(string)
	hubIdent := cloneMap(ident)
	hubIdent["id"] = hubID
	from := localID
	if r.project != "" {
		from = r.project + "/" + localID
	}
	hubIdent["promotedFrom"] = from
	hubIdent["promotedAt"] = now
	hubIdent["updatedAt"] = now
	for _, k := range []string{"hubRef", "pinnedVersion", "scope", "hubActiveVersion"} {
		delete(hubIdent, k)
	}
	if err := writeJSONFile(filepath.Join(dstAbs, spec.Identity), hubIdent); err != nil {
		return nil, err
	}

	// Rewrite children (versions / runs) to point at the hub ID; re-anchor dataset storage.
	dataCopies := map[string]string{}
	if err := rewriteChildren(filepath.Join(dstAbs, spec.ChildDir), func(m map[string]any) {
		m[spec.ChildIDField] = hubID
		if spec.Kind != "dataset" {
			return
		}
		st, _ := m["storage"].(map[string]any)
		if st == nil {
			return
		}
		ld, _ := st["localDir"].(string)
		if strings.TrimSpace(ld) == "" {
			return
		}
		srcData := r.resolveDatasetDir(ld)
		if !opts.CopyData {
			st["localDir"] = srcData
			return
		}
		if rel, ok := dataCopies[srcData]; ok {
			st["localDir"] = rel
			return
		}
		vNum := 0
		if f, ok := m["version"].(float64); ok {
			vNum = int(f)
		}
		rel := filepath.ToSlash(filepath.Join(spec.Sub, hubID, "data", fmt.Sprintf("v%d", vNum)))
		if cnt, cerr := copyTree(srcData, filepath.Join(r.hub.BaseAbs(), filepath.FromSlash(rel)), nil); cerr == nil {
			res.DataCopied += cnt
			dataCopies[srcData] = rel
			st["localDir"] = rel
		} else {
			st["localDir"] = srcData
		}
	}); err != nil {
		return nil, err
	}

	// Collapse the project entry into a stub (hub is now the source of truth).
	entries, _ := os.ReadDir(srcAbs)
	for _, de := range entries {
		if de.Name() == spec.Identity {
			continue
		}
		if err := os.RemoveAll(filepath.Join(srcAbs, de.Name())); err != nil {
			return nil, err
		}
	}
	stub := map[string]any{
		"schema":     ident["schema"],
		"id":         localID,
		"name":       ident["name"],
		"hubRef":     hubID,
		"status":     "active",
		"promotedAt": now,
		"createdAt":  origCreated,
		"updatedAt":  now,
	}
	if err := writeJSONFile(identAbs, stub); err != nil {
		return nil, err
	}
	if err := r.hub.upsertConsumer(spec, hubID, r.consumerFor(localID, "promoted")); err != nil {
		return nil, err
	}
	return res, nil
}

// PromoteAllToHub promotes every project-local dataset, model, and workflow (already hub-backed entries
// and ID collisions are reported as skipped).
func (r *Repo) PromoteAllToHub(opts PromoteOptions) ([]HubTransferResult, error) {
	if err := r.requireHub(); err != nil {
		return nil, err
	}
	opts.HubID = ""
	var out []HubTransferResult
	for _, kind := range HubKinds {
		spec, _ := kindSpec(kind)
		entries, err := os.ReadDir(filepath.Join(r.BaseAbs(), filepath.FromSlash(spec.Sub)))
		if err != nil {
			continue
		}
		for _, de := range entries {
			if !de.IsDir() || strings.HasPrefix(de.Name(), ".") {
				continue
			}
			ident, err := readJSONFileMap(filepath.Join(r.kindDirAbs(spec, de.Name()), spec.Identity))
			if err != nil {
				continue
			}
			if ref, _ := ident["hubRef"].(string); ref != "" {
				out = append(out, HubTransferResult{Kind: spec.Kind, LocalID: de.Name(), HubID: ref, HubDir: r.hub.rootDir, Skipped: true, Reason: "already hub-backed"})
				continue
			}
			res, err := r.PromoteToHub(kind, de.Name(), opts)
			if err != nil {
				out = append(out, HubTransferResult{Kind: spec.Kind, LocalID: de.Name(), HubID: de.Name(), HubDir: r.hub.rootDir, Skipped: true, Reason: err.Error()})
				continue
			}
			out = append(out, *res)
		}
	}
	return out, nil
}

// UseHub references an existing hub entry from this project under localID (default: hub ID).
// pin > 0 pins workflows/datasets to a specific hub version (0 follows the hub's activeVersion).
// Calling it again for an existing stub of the same hub entry just updates the pin.
func (r *Repo) UseHub(kind, hubID, localID string, pin int) (*HubTransferResult, error) {
	spec, err := kindSpec(kind)
	if err != nil {
		return nil, err
	}
	if err := r.requireHub(); err != nil {
		return nil, err
	}
	if err := validateSlug(hubID); err != nil {
		return nil, err
	}
	hubIdent, err := readJSONFileMap(filepath.Join(r.hub.kindDirAbs(spec, hubID), spec.Identity))
	if err != nil {
		return nil, fmt.Errorf("%w: hub has no %s %q", ErrNotFound, spec.Kind, hubID)
	}
	if localID == "" {
		localID = hubID
	}
	localID = sanitizeSlug(localID)
	if err := validateSlug(localID); err != nil {
		return nil, err
	}
	if pin > 0 {
		switch spec.Kind {
		case "workflow":
			if _, err := r.hub.GetVersion(hubID, pin); err != nil {
				return nil, err
			}
		case "dataset":
			if _, err := r.hub.GetDatasetVersion(hubID, pin); err != nil {
				return nil, err
			}
		default:
			pin = 0
		}
	}

	identAbs := filepath.Join(r.kindDirAbs(spec, localID), spec.Identity)
	now := nowISO()
	stub := map[string]any{
		"schema":    hubIdent["schema"],
		"id":        localID,
		"name":      hubIdent["name"],
		"hubRef":    hubID,
		"status":    "active",
		"createdAt": now,
		"updatedAt": now,
	}
	if existing, err := readJSONFileMap(identAbs); err == nil {
		if ref, _ := existing["hubRef"].(string); ref != hubID {
			return nil, fmt.Errorf("%w: project already has %s %q (choose another local ID with --as)", ErrExists, spec.Kind, localID)
		}
		stub = existing
		stub["updatedAt"] = now
	}
	if pin > 0 {
		stub["pinnedVersion"] = pin
	} else {
		delete(stub, "pinnedVersion")
	}
	if err := writeJSONFile(identAbs, stub); err != nil {
		return nil, err
	}
	if err := r.hub.upsertConsumer(spec, hubID, r.consumerFor(localID, "referenced")); err != nil {
		return nil, err
	}
	return &HubTransferResult{Kind: spec.Kind, LocalID: localID, HubID: hubID, HubDir: r.hub.rootDir, Mode: "referenced"}, nil
}

// DetachFromHub converts a hub-backed stub back into an independent project-local copy (all versions keep
// their numbers, so project links stay valid). The hub entry is left untouched for other consumers.
func (r *Repo) DetachFromHub(kind, localID string) (*HubTransferResult, error) {
	spec, err := kindSpec(kind)
	if err != nil {
		return nil, err
	}
	if err := r.requireHub(); err != nil {
		return nil, err
	}
	localAbs := r.kindDirAbs(spec, localID)
	identAbs := filepath.Join(localAbs, spec.Identity)
	stub, err := readJSONFileMap(identAbs)
	if err != nil {
		return nil, fmt.Errorf("%w: %s %q", ErrNotFound, spec.Kind, localID)
	}
	ref, _ := stub["hubRef"].(string)
	if ref == "" {
		return nil, fmt.Errorf("%w: %s %q is not hub-backed", ErrInvalid, spec.Kind, localID)
	}
	hubAbs := r.hub.kindDirAbs(spec, ref)
	hubIdent, err := readJSONFileMap(filepath.Join(hubAbs, spec.Identity))
	if err != nil {
		return nil, fmt.Errorf("%w: hub:%s missing", ErrHubUnavailable, ref)
	}

	n, err := copyTree(hubAbs, localAbs, skipHubMeta)
	if err != nil {
		return nil, err
	}
	local := cloneMap(hubIdent)
	local["id"] = localID
	local["detachedFrom"] = "hub:" + ref
	local["updatedAt"] = nowISO()
	if pin, ok := stub["pinnedVersion"].(float64); ok && pin > 0 && (spec.Kind == "workflow" || spec.Kind == "dataset") {
		local["activeVersion"] = int(pin)
	}
	if spec.Kind == "workflow" {
		if fk, _ := local["forkedFrom"].(string); fk == "" {
			local["forkedFrom"] = "hub:" + ref
		}
	}
	for _, k := range []string{"hubRef", "pinnedVersion", "scope", "hubActiveVersion"} {
		delete(local, k)
	}
	if err := writeJSONFile(identAbs, local); err != nil {
		return nil, err
	}
	hubRoot := r.hub.BaseAbs()
	if err := rewriteChildren(filepath.Join(localAbs, spec.ChildDir), func(m map[string]any) {
		m[spec.ChildIDField] = localID
		if spec.Kind != "dataset" {
			return
		}
		if st, _ := m["storage"].(map[string]any); st != nil {
			if ld, _ := st["localDir"].(string); ld != "" && !filepath.IsAbs(ld) {
				st["localDir"] = filepath.Join(hubRoot, filepath.FromSlash(ld))
			}
		}
	}); err != nil {
		return nil, err
	}
	_ = r.hub.removeConsumer(spec, ref, r.consumerFor(localID, ""))
	return &HubTransferResult{Kind: spec.Kind, LocalID: localID, HubID: ref, HubDir: r.hub.rootDir, Mode: "detached", FilesCopied: n}, nil
}

// --- file helpers ---

func skipHubMeta(rel string) bool {
	return filepath.Base(rel) == "consumers.json"
}

func readJSONFileMap(path string) (map[string]any, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	return m, nil
}

func writeJSONFile(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(raw, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func cloneMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// rewriteChildren applies fn to every metadata JSON (not *.api.json / *.ui.json graphs) directly in dir.
func rewriteChildren(dir string, fn func(m map[string]any)) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	for _, de := range entries {
		name := de.Name()
		if de.IsDir() || !strings.HasSuffix(name, ".json") || strings.HasSuffix(name, ".api.json") || strings.HasSuffix(name, ".ui.json") {
			continue
		}
		p := filepath.Join(dir, name)
		m, err := readJSONFileMap(p)
		if err != nil {
			continue
		}
		fn(m)
		if err := writeJSONFile(p, m); err != nil {
			return err
		}
	}
	return nil
}

func copyTree(src, dst string, skip func(rel string) bool) (int, error) {
	info, err := os.Stat(src)
	if err != nil {
		return 0, err
	}
	if !info.IsDir() {
		return 0, fmt.Errorf("%s is not a directory", src)
	}
	count := 0
	err = filepath.WalkDir(src, func(p string, d os.DirEntry, werr error) error {
		if werr != nil {
			return werr
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		if rel != "." && skip != nil && skip(rel) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		if err := copyFile(p, target); err != nil {
			return err
		}
		count++
		return nil
	})
	return count, err
}

func copyFile(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func countFiles(dir string) int {
	n := 0
	_ = filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			n++
		}
		return nil
	})
	return n
}
