package config

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const ProjectSchema = "asset-studio/1"

// MountUploadRule explicitly allowlists a mount-relative subdirectory for browser file uploads
// via POST /api/v1/p/:project/mounts/:mount/upload.
type MountUploadRule struct {
	Path        string   `json:"path"`                  // mount-relative subdir (e.g. "music/masters" or "." for mount root)
	Extensions  []string `json:"extensions,omitempty"`  // allowed extensions (case-insensitive, e.g. [".wav", ".flac", ".ogg", ".mp3"])
	MaxSizeMB   int64    `json:"maxSizeMB,omitempty"`   // per-file size cap in MiB (default 100 MiB if <= 0)
	AllowSubdir bool     `json:"allowSubdir,omitempty"` // allow nested subdirectories beneath Path (default false)
}

// MountConfig maps a named URL mount (/media/<name>/) to a directory inside a project.
type MountConfig struct {
	Path        string            `json:"path"`
	ReadOnly    bool              `json:"readonly,omitempty"`
	TextureBase string            `json:"textureBase,omitempty"` // explicit mount-relative texture base (e.g. "." for mount root) for .prop-mesh.json
	UploadDirs  []MountUploadRule `json:"uploadDirs,omitempty"`  // explicit allowlist of mount-relative dirs permitted for browser uploads
}

// UnmarshalJSON accepts both "readonly" and "readOnly" spellings in asset-studio.json.
func (m *MountConfig) UnmarshalJSON(data []byte) error {
	var raw struct {
		Path          string            `json:"path"`
		ReadOnlyLower *bool             `json:"readonly"`
		ReadOnlyCamel *bool             `json:"readOnly"`
		TextureBase   string            `json:"textureBase"`
		UploadDirs    []MountUploadRule `json:"uploadDirs"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	m.Path = raw.Path
	m.TextureBase = raw.TextureBase
	m.UploadDirs = raw.UploadDirs
	if raw.ReadOnlyLower != nil {
		m.ReadOnly = *raw.ReadOnlyLower
	} else if raw.ReadOnlyCamel != nil {
		m.ReadOnly = *raw.ReadOnlyCamel
	}
	return nil
}

// ExternalCMSConfig configures an optional read-only HTTP bridge to a game-specific CMS
// (such as Rusty Dagger's authoring CMS) whose SQLite stores remain authoritative for domain marks/concepts.
type ExternalCMSConfig struct {
	BaseURL          string `json:"baseUrl"`
	Label            string `json:"label,omitempty"`
	ReviewsEndpoint  string `json:"reviewsEndpoint,omitempty"`
	ConceptsEndpoint string `json:"conceptsEndpoint,omitempty"`
	ReadOnly         bool   `json:"readOnly,omitempty"`
}

// StoresConfig controls where gitignored SQLite and concept image blobs live.
type StoresConfig struct {
	SQLite        string `json:"sqlite,omitempty"`
	ConceptImages string `json:"conceptImages,omitempty"`
}

// FeedConfig configures optional proof publishing to art-proof-viewer /feed.
type FeedConfig struct {
	URL string `json:"url"`
}

// CategoryRule maps runtime and authoring directories into a logical catalog category.
type CategoryRule struct {
	ID          string   `json:"id"`
	Label       string   `json:"label,omitempty"`
	Runtime     string   `json:"runtime,omitempty"`
	Authoring   string   `json:"authoring,omitempty"`
	Extensions  []string `json:"extensions,omitempty"`
	GroupBy     string   `json:"groupBy,omitempty"`     // "top" (default) | "file" | "leaf"
	TextureBase string   `json:"textureBase,omitempty"` // explicit texture base (mount name or repo-relative path) for .prop-mesh.json
	KeyPrefix   string   `json:"keyPrefix,omitempty"`   // optional prefix added to record IDs (used when combining multiple modules into one HubGroup)
}

// CatalogConfig configures asset discovery and provenance auditing.
type CatalogConfig struct {
	EnforceFullCoverage bool           `json:"enforceFullCoverage,omitempty"`
	Categories          []CategoryRule `json:"categories,omitempty"`
	ProvenanceGlobs     []string       `json:"provenanceGlobs,omitempty"`
	Ignore              []string       `json:"ignore,omitempty"`
}

// PipelinesConfig configures pipeline workspace and generation hosts.
type PipelinesConfig struct {
	Workspace string   `json:"workspace,omitempty"`
	ComfyURL  string   `json:"comfyUrl,omitempty"`
	GPUHosts  []string `json:"gpuHosts,omitempty"`
}

// ParahumanConfig configures optional project-local `parahuman-overlay/1` directories
// containing product-specific `wardrobe/`, `garments/`, and/or `faces/` subdirectories.
type ParahumanConfig struct {
	OverlayDir  string   `json:"overlayDir,omitempty"`
	OverlayDirs []string `json:"overlayDirs,omitempty"`
}

// ImageGenHostConfig defines one ComfyUI host for CLI execution and read-only web observability.
type ImageGenHostConfig struct {
	ID    string `json:"id"`
	Label string `json:"label,omitempty"`
	URL   string `json:"url"`
	Role  string `json:"role,omitempty"` // inference | training | both
}

// ImageGenConfig configures where git-tracked image-gen workflows/training manifests and local example blobs live.
type ImageGenConfig struct {
	Dir         string               `json:"dir,omitempty"`
	HubDir      string               `json:"hubDir,omitempty"` // centralized hub library (overridden by --hub-dir / ASSET_STUDIO_IMGGEN_HUB)
	ExamplesDir string               `json:"examplesDir,omitempty"`
	Hosts       []ImageGenHostConfig `json:"hosts,omitempty"`
}

// ServiceConfig defines a named project-level supervised sidecar HTTP service
// shared by one or more plugins via `apiProxy.service`.
type ServiceConfig struct {
	Label       string   `json:"label,omitempty"`
	Command     []string `json:"command,omitempty"`
	TargetURL   string   `json:"targetUrl,omitempty"`
	HealthPath  string   `json:"healthPath,omitempty"`
	RestartNote string   `json:"restartNote,omitempty"` // optional warning shown on restart (e.g. interrupts in-flight tool runs)
}

// PluginProxyConfig configures an optional lazy-started sidecar HTTP service for a game plugin.
type PluginProxyConfig struct {
	Prefix      string   `json:"prefix,omitempty"`
	Service     string   `json:"service,omitempty"`     // name of a shared service in ProjectConfig.Services
	Command     []string `json:"command,omitempty"`
	TargetURL   string   `json:"targetUrl,omitempty"`
	HealthPath  string   `json:"healthPath,omitempty"`
	RestartNote string   `json:"restartNote,omitempty"`
}

// PluginConfig registers a game-specific UI extension and optional API sidecar.
type PluginConfig struct {
	ID            string             `json:"id"`
	Label         string             `json:"label"`
	TabLabel      string             `json:"tabLabel,omitempty"`
	Icon          string             `json:"icon,omitempty"`
	Group         string             `json:"group,omitempty"`       // optional sidebar group heading (e.g. "World", "Towns")
	PinToTopBar   *bool              `json:"pinToTopBar,omitempty"` // explicit top-bar pinning override for multi-plugin projects
	Preset        string             `json:"preset,omitempty"`      // built-in Studio UI preset (e.g. "motion-fps", "motion-workspace", "voxel-kit", "rusty-web")
	Config        map[string]any     `json:"config,omitempty"`      // declarative config passed to built-in preset or custom uiModule via ctx.config
	UIModule      string             `json:"uiModule,omitempty"`
	Preload       bool               `json:"preload,omitempty"` // eagerly import uiModule on project load (otherwise lazy-loaded on tab/inspector/custom-mesh use)
	Slots         []string           `json:"slots,omitempty"`
	AliasEndpoint string             `json:"aliasEndpoint,omitempty"`
	APIProxy      *PluginProxyConfig `json:"apiProxy,omitempty"`
}

// WorktreeArgChoice defines one allowed fixed option for a `kind: "choice"` worktree service argument
// (e.g. choosing between worktree vs main exporter binary without ever accepting an arbitrary executable path).
type WorktreeArgChoice struct {
	ID    string `json:"id"`
	Label string `json:"label,omitempty"`
	Path  string `json:"path,omitempty"` // template using {worktree} and/or {main}
}

// WorktreeServiceArg declares one whitelisted, constrained CLI argument override for worktree-spawned services.
type WorktreeServiceArg struct {
	Key      string              `json:"key"`
	Flag     string              `json:"flag"`
	Label    string              `json:"label,omitempty"`
	Kind     string              `json:"kind"`              // "path" | "choice"
	Service  string              `json:"service,omitempty"` // target service/plugin ID; empty applies to all services
	Roots    []string            `json:"roots,omitempty"`   // kind=="path": allowed root templates ({worktree}/..., {main}/...)
	Default  string              `json:"default,omitempty"` // default path template or choice ID
	Fallback string              `json:"fallback,omitempty"`
	Choices  []WorktreeArgChoice `json:"choices,omitempty"` // kind=="choice"
}

// WorktreesConfig configures on-demand Hub worktree/scratch checkout instances for a project.
type WorktreesConfig struct {
	Enabled            bool                 `json:"enabled,omitempty"`
	MaxActive          int                  `json:"maxActive,omitempty"`          // default 2
	IdleTimeoutMinutes int                  `json:"idleTimeoutMinutes,omitempty"` // default 20
	ServiceArgs        []WorktreeServiceArg `json:"serviceArgs,omitempty"`
}

// LinkifierConfig maps inline reference tokens (e.g. #12345, DEC-01, CNT-012) to clickable URLs.
type LinkifierConfig struct {
	Name    string `json:"name,omitempty"`
	Pattern string `json:"pattern"`         // regex pattern with capture group(s)
	URL     string `json:"url"`             // URL template using $1, $2...
	Label   string `json:"label,omitempty"` // optional tooltip label
}

// DataCollectionSource describes where a declarative data collection's records are stored or served.
type DataCollectionSource struct {
	Kind           string   `json:"kind"`                     // "pack" | "glob" | "plugin"
	Path           string   `json:"path,omitempty"`           // kind=="pack": project-relative JSON file path
	CollectionPath string   `json:"collectionPath,omitempty"` // kind=="pack": dot-path to array or ID-keyed map (empty = root)
	SettingsKeys   []string `json:"settingsKeys,omitempty"`   // kind=="pack": sibling top-level keys edited in a Settings tab
	Glob           string   `json:"glob,omitempty"`           // kind=="glob": project-relative glob for one-file-per-record JSON
	Plugin         string   `json:"plugin,omitempty"`         // kind=="plugin": plugin ID
	Service        string   `json:"service,omitempty"`        // kind=="plugin": shared service ID
	Endpoint       string   `json:"endpoint,omitempty"`       // kind=="plugin": REST endpoint prefix (e.g. "/records/people")
}

// DataFieldHint supplies optional UI-only metadata for a field (never a competing validation schema).
type DataFieldHint struct {
	Path        string   `json:"path"`                  // field name or dot-path
	Label       string   `json:"label,omitempty"`
	Widget      string   `json:"widget,omitempty"`      // text|multiline|number|slider|boolean|select|tags|color|json|assetRef|conceptRef|pipelineRef|editorRef|recordRef|pluginRef|drawer
	Drawer      string   `json:"drawer,omitempty"`      // registered PropertyDrawer name when widget=="drawer"
	ReadOnly    bool     `json:"readOnly,omitempty"`
	Unit        string   `json:"unit,omitempty"`        // explicit unit badge (else inferred from field name suffix)
	Options     []string `json:"options,omitempty"`     // widget=="select"
	Min         *float64 `json:"min,omitempty"`
	Max         *float64 `json:"max,omitempty"`
	Step        *float64 `json:"step,omitempty"`
	Category    string   `json:"category,omitempty"`    // widget=="assetRef": catalog category filter
	Target      string   `json:"target,omitempty"`      // recordRef: target collection ID; editorRef: editor ID; pluginRef: plugin ID
	RoutePrefix string   `json:"routePrefix,omitempty"` // pluginRef: route prefix (e.g. "/town-blocks/")
	Help        string   `json:"help,omitempty"`
}

// DataValidateConfig wires save-time validation to a project plugin/service endpoint (real game loader).
type DataValidateConfig struct {
	Plugin   string `json:"plugin,omitempty"`
	Service  string `json:"service,omitempty"`
	Endpoint string `json:"endpoint"` // e.g. "/validate"
}

// DataCollectionConfig declares a structured game-data collection in asset-studio.json.
type DataCollectionConfig struct {
	ID           string               `json:"id"`
	Label        string               `json:"label"`
	Description  string               `json:"description,omitempty"`
	Icon         string               `json:"icon,omitempty"`
	Group        string               `json:"group,omitempty"`        // sidebar group heading
	Sidebar      bool                 `json:"sidebar,omitempty"`      // promote to first-class sidebar entry
	Source       DataCollectionSource `json:"source"`
	IDField      string               `json:"idField,omitempty"`      // default "id"
	TitleField   string               `json:"titleField,omitempty"`   // default "name" / "title" / idField
	ListColumns  []string             `json:"listColumns,omitempty"`  // summary columns shown in list
	Writable     bool                 `json:"writable,omitempty"`     // explicit allowlist (can override readonly:true mount)
	GeneratedBy  string               `json:"generatedBy,omitempty"`  // optional generator note for read-only generated files
	SaveWarning  string               `json:"saveWarning,omitempty"`  // optional warning shown on save (e.g. affectsGoldens)
	Wiki         []string             `json:"wiki,omitempty"`         // optional den-wiki / doc links
	EditorPlugin string               `json:"editorPlugin,omitempty"` // optional plugin ID providing collectionEditors / propertyDrawers
	Validate     *DataValidateConfig  `json:"validate,omitempty"`
	Fields       []DataFieldHint      `json:"fields,omitempty"`
}

// FreshnessCheckConfig declares a generated-data export whose freshness/drift Studio monitors
// against the active checkout's HEAD (main or &wt= worktree).
type FreshnessCheckConfig struct {
	ID                string   `json:"id"`
	Label             string   `json:"label"`
	ManifestPath      string   `json:"manifestPath"`                // project-relative export manifest JSON (e.g. "authoring/assets/golden-seed/manifest.json")
	CommitPath        string   `json:"commitPath,omitempty"`        // dot-path to recorded git commit (default "source.commit")
	DirtyAtExportPath string   `json:"dirtyAtExportPath,omitempty"` // dot-path to bool dirty flag (default "source.dirty")
	ExportedAtPath    string   `json:"exportedAtPath,omitempty"`    // dot-path to timestamp (default "exportedAt")
	FingerprintPath   string   `json:"fingerprintPath,omitempty"`   // dot-path to revision/fingerprint (default "world.fingerprint")
	WatchPaths        []string `json:"watchPaths,omitempty"`        // repo-relative generator paths watched for drift
	ExporterPath      string   `json:"exporterPath,omitempty"`      // optional binary/DLL checked for existence (exporterBuilt)
	ConfigPath        string   `json:"configPath,omitempty"`        // optional current config JSON compared against manifest.config
	ConfigKeys        []string `json:"configKeys,omitempty"`        // keys to compare between configPath and manifest.config
	GeneratorNote     string   `json:"generatorNote,omitempty"`     // rerun hint shown in drift banner
}

// ToolJobArgConfig defines one whitelisted, validated CLI argument for a serialized tool job.
type ToolJobArgConfig struct {
	Key      string   `json:"key"`
	Flag     string   `json:"flag,omitempty"`     // CLI flag (e.g. "--seed"); empty passes value positionally
	Kind     string   `json:"kind"`               // "string" | "int" | "float" | "bool" | "choice" | "path"
	Required bool     `json:"required,omitempty"`
	Min      *float64 `json:"min,omitempty"`
	Max      *float64 `json:"max,omitempty"`
	Pattern  string   `json:"pattern,omitempty"`  // regex constraint for string args
	Choices  []string `json:"choices,omitempty"`  // allowed values for choice args
	Roots    []string `json:"roots,omitempty"`    // allowed root dirs for path args (supports {worktree} and {main})
	Default  any      `json:"default,omitempty"`
}

// ToolJobConfig registers a long-running project tool executed via Studio's internal/jobs scheduler
// with per-lock serialization, live SSE logs, and cancellation.
type ToolJobConfig struct {
	ID             string             `json:"id"`
	Label          string             `json:"label"`
	Command        []string           `json:"command"`                  // base argv; supports {worktree} and {main}
	Cwd            string             `json:"cwd,omitempty"`            // relative working dir (default project RootDir)
	LockKey        string             `json:"lockKey,omitempty"`        // serialization lock key (default tool ID)
	LockMode       string             `json:"lockMode,omitempty"`       // "queue" (default, blocking) | "reject" (409 single-flight)
	TimeoutSeconds int                `json:"timeoutSeconds,omitempty"` // default 300
	Args           []ToolJobArgConfig `json:"args,omitempty"`
}

// ProjectMetaConfig stores optional descriptive metadata for a project.
type ProjectMetaConfig struct {
	Description    string   `json:"description,omitempty"`
	Status         string   `json:"status,omitempty"`         // active | paused | archived
	Tags           []string `json:"tags,omitempty"`
	RepoURL        string   `json:"repoUrl,omitempty"`
	ExternalDenURL string   `json:"externalDenUrl,omitempty"`
}

// DocsConfig configures Markdown document discovery, frontmatter, and in-browser editing.
type DocsConfig struct {
	Enabled             *bool    `json:"enabled,omitempty"`             // nil = auto-enable when markdown docs exist
	Roots               []string `json:"roots,omitempty"`               // default ["docs"]
	IncludeRootMarkdown *bool    `json:"includeRootMarkdown,omitempty"` // default true (top-level *.md like README.md)
	Ignore              []string `json:"ignore,omitempty"`              // additional project-relative ignore globs
	Writable            *bool    `json:"writable,omitempty"`            // default true
	TemplatesDir        string   `json:"templatesDir,omitempty"`        // optional custom templates directory
}

// TasksConfig configures project-scoped SQLite task tracking (enabled by default; set enabled: false to opt out).
type TasksConfig struct {
	Enabled             *bool `json:"enabled,omitempty"` // nil = enabled by default; false = opt out
	DefaultReviewStatus bool  `json:"defaultReviewStatus,omitempty"`
}

// CrewNotifyRuleConfig configures one crew notification routing rule (Phase 4).
type CrewNotifyRuleConfig struct {
	ToAssignee bool     `json:"toAssignee,omitempty"`
	ToReviewer bool     `json:"toReviewer,omitempty"`
	Addresses  []string `json:"addresses,omitempty"`
	Policy     string   `json:"policy,omitempty"` // no_wake | next_turn
}

// CrewConfig configures optional Phase 4 crew-services messaging & crew-board integration.
type CrewConfig struct {
	Enabled        bool                            `json:"enabled,omitempty"`
	Scope          string                          `json:"scope,omitempty"`
	Sender         string                          `json:"sender,omitempty"`
	DefaultPolicy  string                          `json:"defaultPolicy,omitempty"`  // no_wake | next_turn
	Board          string                          `json:"board,omitempty"`          // linked crew-board board slug (e.g. "rusty-dagger", "gamedev")
	Thread         string                          `json:"thread,omitempty"`         // linked primary crew-board thread ID (e.g. "den-01M9...")
	FeedbackThread string                          `json:"feedbackThread,omitempty"` // optional dedicated feedback thread ID (falls back to Thread)
	BoardURL       string                          `json:"boardUrl,omitempty"`       // optional external web URL override
	Notify         map[string]CrewNotifyRuleConfig `json:"notify,omitempty"`
}

// ProjectManagementConfig configures Studio's mini-Den docs, tasks, handoff, and crew hooks.
type ProjectManagementConfig struct {
	Meta  *ProjectMetaConfig `json:"meta,omitempty"`
	Docs  *DocsConfig        `json:"docs,omitempty"`
	Tasks *TasksConfig       `json:"tasks,omitempty"`
	Crew  *CrewConfig        `json:"crew,omitempty"`
}

// ProjectConfig represents an `asset-studio.json` project manifest.
type ProjectConfig struct {
	Schema            string                   `json:"schema"`
	Project           string                   `json:"project"`
	Title             string                   `json:"title,omitempty"`
	ShortTitle        string                   `json:"shortTitle,omitempty"` // optional compact name for browser tabs & project switcher
	Mounts            map[string]MountConfig   `json:"mounts,omitempty"`
	Stores            StoresConfig             `json:"stores,omitempty"`
	Style             string                   `json:"style,omitempty"`
	Feed              *FeedConfig              `json:"feed,omitempty"`
	ExternalCMS       *ExternalCMSConfig       `json:"externalCms,omitempty"`
	Catalog           CatalogConfig            `json:"catalog,omitempty"`
	Pipelines         PipelinesConfig          `json:"pipelines,omitempty"`
	Parahuman         *ParahumanConfig         `json:"parahuman,omitempty"`
	ImageGen          ImageGenConfig           `json:"imggen,omitempty"`
	Services          map[string]ServiceConfig `json:"services,omitempty"`
	Worktrees         *WorktreesConfig         `json:"worktrees,omitempty"`
	Plugins           []PluginConfig           `json:"plugins,omitempty"`
	DataCollections   []DataCollectionConfig   `json:"dataCollections,omitempty"`
	Linkifiers        []LinkifierConfig        `json:"linkifiers,omitempty"`
	Freshness         []FreshnessCheckConfig   `json:"freshness,omitempty"`
	ToolJobs          []ToolJobConfig          `json:"toolJobs,omitempty"`
	ProjectManagement *ProjectManagementConfig `json:"projectManagement,omitempty"`

	// Runtime resolved fields (not serialized into asset-studio.json)
	RootDir      string   `json:"-"`
	ConfigPath   string   `json:"-"`
	GroupMembers []string `json:"-"` // member project IDs if synthesized from a HubGroup
}

// HubProjectEntry references one project inside a multi-project hub.json.
type HubProjectEntry struct {
	ID   string `json:"id,omitempty"`
	Path string `json:"path"`
}

// HubScanDir configures automatic discovery of project/module subdirectories under Path.
type HubScanDir struct {
	Path                string         `json:"path"`
	TitlePrefix         string         `json:"titlePrefix,omitempty"`
	Kinds               []string       `json:"kinds,omitempty"`
	IncludeMediaModules bool           `json:"includeMediaModules,omitempty"`
	FeedURL             string         `json:"feedUrl,omitempty"`
	StoreDir            string         `json:"storeDir,omitempty"`
	DefaultPlugins      []PluginConfig `json:"defaultPlugins,omitempty"`
}

// HubGroup combines multiple projects and/or scanDirs into a single virtual Hub project entry
// so their assets, categories, and media can be browsed together without cluttering the project dropdown.
type HubGroup struct {
	ID       string            `json:"id"`
	Title    string            `json:"title,omitempty"`
	StoreDir string            `json:"storeDir,omitempty"`
	FeedURL  string            `json:"feedUrl,omitempty"`
	Projects []HubProjectEntry `json:"projects,omitempty"`
	ScanDirs []HubScanDir      `json:"scanDirs,omitempty"`
}

// HubConfig defines multiple projects served under one `studio serve --hub` instance.
type HubConfig struct {
	Schema             string            `json:"schema"`
	Theme              string            `json:"theme,omitempty"`
	ThemeOverrides     map[string]string `json:"themeOverrides,omitempty"`
	CrewBoardURL       string            `json:"crewBoardUrl,omitempty"`       // upstream crew-board web URL for same-origin iframe proxy (default http://127.0.0.1:8795)
	CrewBoardPublicURL string            `json:"crewBoardPublicUrl,omitempty"` // external crew-board base URL for "Open in new tab" links (default https://board.dragonden.stream)
	Projects           []HubProjectEntry `json:"projects,omitempty"`
	ScanDirs           []HubScanDir      `json:"scanDirs,omitempty"`
	Groups             []HubGroup        `json:"groups,omitempty"`
}

type talesModuleManifest struct {
	ID    string `json:"id"`
	Kind  string `json:"kind"`
	Title string `json:"title"`
}

var talesStandardCategories = []CategoryRule{
	{ID: "concept-art", Label: "Concept Art", Runtime: "concept-art", Authoring: "source/concept-art"},
	{ID: "puppets", Label: "Puppets & VDTM", Runtime: "puppets", Authoring: "source/puppets"},
	{ID: "portraits", Label: "Portraits", Runtime: "portraits"},
	{ID: "icons", Label: "Icons", Runtime: "icons", Authoring: "source/icons"},
	{ID: "backdrops", Label: "Backdrops", Runtime: "backdrops"},
	{ID: "walls", Label: "Walls & Tiles", Runtime: "walls"},
	{ID: "tiles", Label: "Tiles", Runtime: "tiles"},
	{ID: "pictures", Label: "Pictures", Runtime: "pictures"},
	{ID: "vignettes", Label: "Vignettes", Runtime: "vignettes", Authoring: "source/vignettes"},
	{ID: "sprites", Label: "Sprites", Runtime: "sprites"},
	{ID: "skins", Label: "UI Skins", Runtime: "skins"},
	{ID: "prefabs", Label: "Prefabs", Runtime: "prefabs", Authoring: "source/prefabs"},
	{ID: "attachments", Label: "Attachments", Runtime: "attachments", Authoring: "source/attachments"},
	{ID: "fx", Label: "Spell & Combat FX", Runtime: "fx", Authoring: "source/fx"},
	{ID: "fonts", Label: "Fonts", Runtime: "fonts"},
	{ID: "sounds", Label: "Sounds & Audio", Runtime: "sounds"},
}

func readTalesModuleManifest(dir string) (*talesModuleManifest, bool) {
	raw, err := os.ReadFile(filepath.Join(dir, "module.json"))
	if err != nil {
		return nil, false
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	var m talesModuleManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, false
	}
	if strings.TrimSpace(m.ID) == "" && strings.TrimSpace(m.Kind) == "" {
		return nil, false
	}
	return &m, true
}

func dirExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.IsDir()
}

func fileExists(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

func detectTalesCategories(absDir string) []CategoryRule {
	out := make([]CategoryRule, 0)
	for _, tmpl := range talesStandardCategories {
		hasRuntime := tmpl.Runtime != "" && dirExists(filepath.Join(absDir, tmpl.Runtime))
		hasAuth := tmpl.Authoring != "" && dirExists(filepath.Join(absDir, tmpl.Authoring))
		if !hasRuntime && !hasAuth {
			continue
		}
		rule := CategoryRule{ID: tmpl.ID, Label: tmpl.Label}
		if hasRuntime {
			rule.Runtime = tmpl.Runtime
		}
		if hasAuth {
			rule.Authoring = tmpl.Authoring
		}
		out = append(out, rule)
	}
	return out
}

// LoadProject loads `asset-studio.json` from dir (or synthesizes a Tales module or default workspace config if absent).
func LoadProject(dir string) (*ProjectConfig, error) {
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(absDir)
	if err != nil {
		return nil, fmt.Errorf("project directory %s: %w", absDir, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%s is not a directory", absDir)
	}

	cfgPath := filepath.Join(absDir, "asset-studio.json")
	cfg := &ProjectConfig{}
	if raw, readErr := os.ReadFile(cfgPath); readErr == nil {
		raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
		if err := json.Unmarshal(raw, cfg); err != nil {
			return nil, fmt.Errorf("parse %s: %w", cfgPath, err)
		}
		cfg.ConfigPath = cfgPath
	} else if !os.IsNotExist(readErr) {
		return nil, readErr
	} else if mod, ok := readTalesModuleManifest(absDir); ok {
		cfg.Project = sanitizeID(mod.ID)
		if strings.TrimSpace(mod.Title) != "" {
			cfg.Title = strings.TrimSpace(mod.Title)
		}
		cfg.Mounts = map[string]MountConfig{
			"runtime": {Path: "."},
			"source":  {Path: "source"},
		}
		cfg.Catalog = CatalogConfig{
			Ignore:     []string{".asset-studio", "source/.asset-studio", ".tales", "build", "baked", "runs"},
			Categories: detectTalesCategories(absDir),
		}
		if fileExists(filepath.Join(absDir, "source", "style.json")) {
			cfg.Style = "source/style.json"
		}
		if dirExists(filepath.Join(absDir, "source", "puppets")) {
			cfg.Pipelines.Workspace = "source/puppets"
		}
	}

	if cfg.Schema == "" {
		cfg.Schema = ProjectSchema
	}
	if strings.TrimSpace(cfg.Project) == "" {
		cfg.Project = sanitizeID(filepath.Base(absDir))
	}
	if cfg.Title == "" {
		cfg.Title = cfg.Project
	}
	if len(cfg.Mounts) == 0 {
		cfg.Mounts = map[string]MountConfig{
			"workspace": {Path: "."},
		}
	}
	if cfg.Stores.SQLite == "" {
		cfg.Stores.SQLite = filepath.Join(".asset-studio", "studio.sqlite3")
	}
	if cfg.Stores.ConceptImages == "" {
		cfg.Stores.ConceptImages = filepath.Join(".asset-studio", "concept-images")
	}
	if cfg.ImageGen.Dir == "" {
		cfg.ImageGen.Dir = filepath.Join("source", "imggen")
	}
	if cfg.ImageGen.ExamplesDir == "" {
		cfg.ImageGen.ExamplesDir = filepath.Join(".asset-studio", "imggen-examples")
	}
	cfg.RootDir = absDir
	return cfg, nil
}

// LoadHub loads a hub.json file and resolves every listed project and scanned module root.
func LoadHub(hubFile string) ([]*ProjectConfig, error) {
	_, projects, err := LoadHubWithConfig(hubFile)
	return projects, err
}

// LoadHubWithConfig loads a hub.json file and returns both the parsed HubConfig and all resolved projects.
func LoadHubWithConfig(hubFile string) (*HubConfig, []*ProjectConfig, error) {
	absHub, err := filepath.Abs(hubFile)
	if err != nil {
		return nil, nil, err
	}
	raw, err := os.ReadFile(absHub)
	if err != nil {
		return nil, nil, fmt.Errorf("read hub config %s: %w", absHub, err)
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	var hub HubConfig
	if err := json.Unmarshal(raw, &hub); err != nil {
		return nil, nil, fmt.Errorf("parse hub config %s: %w", absHub, err)
	}
	hubDir := filepath.Dir(absHub)
	out, err := resolveHubEntries(hubDir, absHub, hub.Projects, hub.ScanDirs)
	if err != nil {
		return nil, nil, err
	}
	seen := make(map[string]bool, len(out))
	for _, p := range out {
		seen[p.Project] = true
	}

	for _, grp := range hub.Groups {
		gid := sanitizeID(grp.ID)
		if gid == "" {
			return nil, nil, fmt.Errorf("hub group in %s is missing an id", absHub)
		}
		if seen[gid] {
			return nil, nil, fmt.Errorf("duplicate project/group id %q in hub %s", gid, absHub)
		}
		members, err := resolveHubEntries(hubDir, absHub, grp.Projects, grp.ScanDirs)
		if err != nil {
			return nil, nil, fmt.Errorf("load hub group %q: %w", gid, err)
		}
		if len(members) == 0 {
			continue
		}
		merged, err := mergeHubGroup(hubDir, grp, members)
		if err != nil {
			return nil, nil, fmt.Errorf("merge hub group %q: %w", gid, err)
		}
		seen[merged.Project] = true
		out = append(out, merged)
	}

	if len(out) == 0 {
		return nil, nil, fmt.Errorf("hub config %s resolved no projects", absHub)
	}
	return &hub, out, nil
}

func resolveHubEntries(hubDir, absHub string, entries []HubProjectEntry, scanDirs []HubScanDir) ([]*ProjectConfig, error) {
	seen := map[string]bool{}
	out := make([]*ProjectConfig, 0, len(entries))

	for _, entry := range entries {
		p := entry.Path
		if !filepath.IsAbs(p) {
			p = filepath.Join(hubDir, p)
		}
		proj, err := LoadProject(p)
		if err != nil {
			return nil, fmt.Errorf("load hub project %q (%s): %w", entry.ID, p, err)
		}
		if entry.ID != "" {
			proj.Project = sanitizeID(entry.ID)
		}
		if seen[proj.Project] {
			return nil, fmt.Errorf("duplicate project id %q in hub %s", proj.Project, absHub)
		}
		seen[proj.Project] = true
		out = append(out, proj)
	}

	for _, scan := range scanDirs {
		scanPath := scan.Path
		if !filepath.IsAbs(scanPath) {
			scanPath = filepath.Join(hubDir, scanPath)
		}
		dirEntries, err := os.ReadDir(scanPath)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, fmt.Errorf("scan hub dir %s: %w", scanPath, err)
		}
		sort.Slice(dirEntries, func(i, j int) bool { return dirEntries[i].Name() < dirEntries[j].Name() })

		allowedKinds := map[string]bool{}
		if len(scan.Kinds) > 0 {
			for _, k := range scan.Kinds {
				allowedKinds[strings.ToLower(strings.TrimSpace(k))] = true
			}
		} else {
			allowedKinds["assets"] = true
		}

		storeRoot := scan.StoreDir
		if storeRoot != "" && !filepath.IsAbs(storeRoot) {
			storeRoot = filepath.Join(hubDir, storeRoot)
		}

		for _, de := range dirEntries {
			if !de.IsDir() || strings.HasPrefix(de.Name(), ".") {
				continue
			}
			subDir := filepath.Join(scanPath, de.Name())
			hasManifest := fileExists(filepath.Join(subDir, "asset-studio.json"))
			mod, hasModule := readTalesModuleManifest(subDir)
			if !hasManifest {
				if !hasModule {
					continue
				}
				kindMatch := allowedKinds[strings.ToLower(strings.TrimSpace(mod.Kind))]
				mediaMatch := scan.IncludeMediaModules && len(detectTalesCategories(subDir)) > 0
				if !kindMatch && !mediaMatch {
					continue
				}
			}
			proj, err := LoadProject(subDir)
			if err != nil {
				return nil, fmt.Errorf("load scanned project %s: %w", subDir, err)
			}
			if seen[proj.Project] {
				continue
			}
			if scan.TitlePrefix != "" && !strings.HasPrefix(proj.Title, scan.TitlePrefix) {
				proj.Title = scan.TitlePrefix + " — " + proj.Title
			}
			if scan.FeedURL != "" && (proj.Feed == nil || proj.Feed.URL == "") {
				proj.Feed = &FeedConfig{URL: scan.FeedURL}
			}
			// Keep scanned repos without an explicit asset-studio.json git-clean by placing SQLite/concepts in storeRoot.
			if !hasManifest && storeRoot != "" {
				projStore := filepath.Join(storeRoot, proj.Project)
				proj.Stores.SQLite = filepath.Join(projStore, "studio.sqlite3")
				proj.Stores.ConceptImages = filepath.Join(projStore, "concept-images")
			}
			// Attach defaultPlugins from scanDir (expanding {id}) if not already declared on the project.
			for _, dp := range scan.DefaultPlugins {
				already := false
				for _, ep := range proj.Plugins {
					if ep.ID == dp.ID {
						already = true
						break
					}
				}
				if already {
					continue
				}
				cloned := dp
				cloned.UIModule = strings.ReplaceAll(dp.UIModule, "{id}", proj.Project)
				if dp.Slots != nil {
					cloned.Slots = append([]string(nil), dp.Slots...)
				}
				if dp.APIProxy != nil {
					cp := *dp.APIProxy
					cp.TargetURL = strings.ReplaceAll(cp.TargetURL, "{id}", proj.Project)
					cp.Prefix = strings.ReplaceAll(cp.Prefix, "{id}", proj.Project)
					if dp.APIProxy.Command != nil {
						cp.Command = make([]string, len(dp.APIProxy.Command))
						for i, arg := range dp.APIProxy.Command {
							cp.Command[i] = strings.ReplaceAll(arg, "{id}", proj.Project)
						}
					}
					cloned.APIProxy = &cp
				}
				proj.Plugins = append(proj.Plugins, cloned)
			}
			seen[proj.Project] = true
			out = append(out, proj)
		}
	}

	return out, nil
}

func mergeHubGroup(hubDir string, grp HubGroup, members []*ProjectConfig) (*ProjectConfig, error) {
	gid := sanitizeID(grp.ID)
	title := strings.TrimSpace(grp.Title)
	if title == "" {
		title = gid
	}
	storeDir := strings.TrimSpace(grp.StoreDir)
	if storeDir == "" {
		storeDir = filepath.Join(hubDir, ".asset-studio", "groups", gid)
	} else if !filepath.IsAbs(storeDir) {
		storeDir = filepath.Join(hubDir, storeDir)
	}
	storeDir = filepath.Clean(storeDir)
	if err := os.MkdirAll(storeDir, 0o755); err != nil {
		return nil, fmt.Errorf("create group store dir %s: %w", storeDir, err)
	}

	merged := &ProjectConfig{
		Schema:  ProjectSchema,
		Project: gid,
		Title:   title,
		RootDir: storeDir,
		Mounts:  make(map[string]MountConfig),
		Stores: StoresConfig{
			SQLite:        filepath.Join(storeDir, "studio.sqlite3"),
			ConceptImages: filepath.Join(storeDir, "concept-images"),
		},
		ImageGen: ImageGenConfig{
			Dir:         filepath.Join(storeDir, "imggen"),
			ExamplesDir: filepath.Join(storeDir, "imggen-examples"),
		},
		GroupMembers: make([]string, 0, len(members)),
	}
	if strings.TrimSpace(grp.FeedURL) != "" {
		merged.Feed = &FeedConfig{URL: strings.TrimSpace(grp.FeedURL)}
	}

	seenHosts := map[string]bool{}
	memberLabels := make([]string, 0, len(members))

	for _, m := range members {
		merged.GroupMembers = append(merged.GroupMembers, m.Project)
		memberLabels = append(memberLabels, m.Project)

		if merged.Feed == nil && m.Feed != nil && strings.TrimSpace(m.Feed.URL) != "" {
			merged.Feed = &FeedConfig{URL: strings.TrimSpace(m.Feed.URL)}
		}
		for _, host := range m.ImageGen.Hosts {
			if host.ID != "" && !seenHosts[host.ID] {
				seenHosts[host.ID] = true
				merged.ImageGen.Hosts = append(merged.ImageGen.Hosts, host)
			}
		}

		// Register member mounts with a deterministic non-slash prefix so /media/<mount>/<rel>
		// continues to work out of the box with zero path collisions across members.
		mountNames := make([]string, 0, len(m.Mounts))
		for mn := range m.Mounts {
			mountNames = append(mountNames, mn)
		}
		sort.Strings(mountNames)
		for _, mn := range mountNames {
			mc := m.Mounts[mn]
			absMountPath := m.ResolvePath(mc.Path)
			cloned := MountConfig{
				Path:        absMountPath,
				TextureBase: mc.TextureBase,
			}
			if cloned.TextureBase != "" {
				if baseMount, ok := m.Mounts[cloned.TextureBase]; ok {
					cloned.TextureBase = m.ResolvePath(baseMount.Path)
				} else {
					cloned.TextureBase = m.ResolvePath(cloned.TextureBase)
				}
			}
			merged.Mounts[m.Project+"__"+mn] = cloned
		}

		if len(m.Catalog.Categories) > 0 {
			for _, rule := range m.Catalog.Categories {
				cr := CategoryRule{
					ID:         rule.ID,
					Label:      rule.Label,
					Extensions: append([]string(nil), rule.Extensions...),
					GroupBy:    rule.GroupBy,
					KeyPrefix:  m.Project,
				}
				if rule.Runtime != "" {
					cr.Runtime = m.ResolvePath(rule.Runtime)
				}
				if rule.Authoring != "" {
					cr.Authoring = m.ResolvePath(rule.Authoring)
				}
				if rule.TextureBase != "" {
					if baseMount, ok := m.Mounts[rule.TextureBase]; ok {
						cr.TextureBase = m.ResolvePath(baseMount.Path)
					} else {
						cr.TextureBase = m.ResolvePath(rule.TextureBase)
					}
				}
				merged.Catalog.Categories = append(merged.Catalog.Categories, cr)
			}
		} else {
			// Zero-config member fallback: expose its root under a category named after the member.
			merged.Catalog.Categories = append(merged.Catalog.Categories, CategoryRule{
				ID:        m.Project,
				Label:     m.Title,
				Runtime:   m.RootDir,
				KeyPrefix: m.Project,
			})
		}
	}

	merged.ProjectManagement = &ProjectManagementConfig{
		Meta: &ProjectMetaConfig{
			Description: fmt.Sprintf("Combined collection (%d modules): %s", len(members), strings.Join(memberLabels, ", ")),
			Status:      "active",
			Tags:        []string{"combined", "modules"},
		},
	}

	return merged, nil
}

// ResolvePath resolves a project-relative path inside cfg.RootDir.
// For grouped projects with external mounts (whose paths are absolute), mount-prefixed paths
// of the form "<mountName>/<subpath>" resolve directly under that mount's root.
func (c *ProjectConfig) ResolvePath(rel string) string {
	if filepath.IsAbs(rel) {
		return filepath.Clean(rel)
	}
	slash := filepath.ToSlash(rel)
	if idx := strings.IndexByte(slash, '/'); idx > 0 {
		prefix := slash[:idx]
		if mc, ok := c.Mounts[prefix]; ok && filepath.IsAbs(mc.Path) {
			return filepath.Join(filepath.Clean(mc.Path), filepath.FromSlash(slash[idx+1:]))
		}
	}
	return filepath.Join(c.RootDir, rel)
}

// ParahumanOverlayDirs returns resolved project-local `parahuman-overlay/1` root directories.
// If none are explicitly listed under `parahuman.overlayDir` / `parahuman.overlayDirs` in
// `asset-studio.json`, well-known conventions (`authoring/assets/parahuman-overlay`,
// `parahuman-overlay`) are auto-discovered when present on disk.
func (c *ProjectConfig) ParahumanOverlayDirs() []string {
	var raw []string
	if c.Parahuman != nil {
		if strings.TrimSpace(c.Parahuman.OverlayDir) != "" {
			raw = append(raw, strings.TrimSpace(c.Parahuman.OverlayDir))
		}
		for _, d := range c.Parahuman.OverlayDirs {
			if strings.TrimSpace(d) != "" {
				raw = append(raw, strings.TrimSpace(d))
			}
		}
	}
	if len(raw) == 0 && c.RootDir != "" {
		for _, candidate := range []string{"authoring/assets/parahuman-overlay", "parahuman-overlay"} {
			abs := c.ResolvePath(candidate)
			if st, err := os.Stat(abs); err == nil && st.IsDir() {
				raw = append(raw, abs)
			}
		}
	}
	seen := map[string]bool{}
	var out []string
	for _, entry := range raw {
		abs := c.ResolvePath(entry)
		if seen[abs] {
			continue
		}
		if st, err := os.Stat(abs); err == nil && st.IsDir() {
			seen[abs] = true
			out = append(out, abs)
		}
	}
	return out
}

// ParahumanWardrobeOverlayDirs returns resolved wardrobe overlay directories (containing `index.json`
// and `<slot>/<id>.glb`) for each configured or auto-discovered project overlay.
func (c *ProjectConfig) ParahumanWardrobeOverlayDirs() []string {
	return c.parahumanOverlaySubdirs("wardrobe", true)
}

// ParahumanGarmentsOverlayDirs returns resolved garment texture overlay directories (containing
// `index.json` and `<garment>/<id>.png`) for each configured or auto-discovered project overlay.
func (c *ProjectConfig) ParahumanGarmentsOverlayDirs() []string {
	return c.parahumanOverlaySubdirs("garments", false)
}

// ParahumanFacesOverlayDirs returns resolved face layer overlay directories (containing
// `index.json` and `<slot>/<id>.png`) for each configured or auto-discovered project overlay.
func (c *ProjectConfig) ParahumanFacesOverlayDirs() []string {
	return c.parahumanOverlaySubdirs("faces", false)
}

// ParahumanArchetypesDirs returns resolved directories containing `parahuman-archetype/1` JSON files
// (`<overlayRoot>/archetypes`, plus `<RootDir>/archetypes` if present).
func (c *ProjectConfig) ParahumanArchetypesDirs() []string {
	out := c.parahumanOverlaySubdirs("archetypes", false)
	if c.RootDir != "" {
		cand := filepath.Join(c.RootDir, "archetypes")
		if st, err := os.Stat(cand); err == nil && st.IsDir() {
			found := false
			for _, d := range out {
				if d == cand {
					found = true
					break
				}
			}
			if !found {
				out = append(out, cand)
			}
		}
	}
	return out
}

func (c *ProjectConfig) parahumanOverlaySubdirs(sub string, allowDirectIndex bool) []string {
	seen := map[string]bool{}
	var out []string
	for _, root := range c.ParahumanOverlayDirs() {
		cand := filepath.Join(root, sub)
		if st, err := os.Stat(cand); err == nil && st.IsDir() {
			if !seen[cand] {
				seen[cand] = true
				out = append(out, cand)
			}
			continue
		}
		if allowDirectIndex {
			if _, err := os.Stat(filepath.Join(root, "index.json")); err == nil {
				if !seen[root] {
					seen[root] = true
					out = append(out, root)
				}
			}
		}
	}
	return out
}

// DiscoverProjectOverlayWardrobeDirs walks upward from assetDir to find the nearest
// `asset-studio.json` (or `parahuman-overlay/wardrobe` directory) and returns any
// project-local wardrobe overlay directories in priority order.
func DiscoverProjectOverlayWardrobeDirs(assetDir string) []string {
	cur, err := filepath.Abs(assetDir)
	if err != nil {
		return nil
	}
	for i := 0; i < 8; i++ {
		if _, err := os.Stat(filepath.Join(cur, "asset-studio.json")); err == nil {
			if cfg, lErr := LoadProject(cur); lErr == nil {
				return cfg.ParahumanWardrobeOverlayDirs()
			}
			break
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return nil
}

// ReadOnlyPaths returns the resolved absolute paths of every mount marked readonly=true.
func (c *ProjectConfig) ReadOnlyPaths() []string {
	var out []string
	for _, m := range c.Mounts {
		if m.ReadOnly && strings.TrimSpace(m.Path) != "" {
			out = append(out, filepath.Clean(c.ResolvePath(m.Path)))
		}
	}
	sort.Strings(out)
	return out
}

// IsPathReadOnly reports whether targetPath (relative to RootDir or absolute) falls inside any read-only mount.
func (c *ProjectConfig) IsPathReadOnly(targetPath string) bool {
	abs := filepath.Clean(c.ResolvePath(targetPath))
	for _, ro := range c.ReadOnlyPaths() {
		rel, err := filepath.Rel(ro, abs)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

func sanitizeID(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == ' ' || r == '.' {
			b.WriteByte('-')
		}
	}
	res := strings.Trim(b.String(), "-")
	if res == "" {
		return "workspace"
	}
	return res
}
