package imggen

const (
	SchemaWorkflow        = "asset-studio/imggen-workflow/1"
	SchemaWorkflowVersion = "asset-studio/imggen-workflow-version/1"
	SchemaDataset         = "asset-studio/imggen-dataset/1"
	SchemaDatasetVersion  = "asset-studio/imggen-dataset-version/1"
	SchemaTrainingModel   = "asset-studio/imggen-lora/1"
	SchemaTrainingRun     = "asset-studio/imggen-training-run/1"
)

// Workflow is the stable identity for a versioned image-gen recipe (workflow.json).
type Workflow struct {
	Schema             string   `json:"schema"`
	ID                 string   `json:"id"`
	Name               string   `json:"name"`
	Description        string   `json:"description,omitempty"`
	Category           string   `json:"category,omitempty"`
	Engine             string   `json:"engine"` // comfyui | external
	Tags               []string `json:"tags,omitempty"`
	Status             string   `json:"status"` // draft | active | deprecated | archived
	ActiveVersion      int      `json:"activeVersion"`
	RecommendedVersion int      `json:"recommendedVersion,omitempty"`
	LatestVersion      int      `json:"latestVersion"`
	ForkedFrom         string   `json:"forkedFrom,omitempty"`
	CreatedAt          string   `json:"createdAt"`
	UpdatedAt          string   `json:"updatedAt"`
	HubFields
}

// HubFields marks a project entry as a reference ("stub") to centralized hub data, or records hub provenance.
// A project stub keeps its local ID (so SQLite links/runs keyed by that ID stay valid) while versions,
// graphs, and assets live in the hub library.
type HubFields struct {
	HubRef           string `json:"hubRef,omitempty"`           // hub entry ID this project entry delegates to
	PinnedVersion    int    `json:"pinnedVersion,omitempty"`    // project-level pin (0 = follow hub activeVersion)
	Scope            string `json:"scope,omitempty"`            // "" project-local | "hub" (resolved hub-backed view)
	HubActiveVersion int    `json:"hubActiveVersion,omitempty"` // hub's own activeVersion when resolved through a stub
	PromotedFrom     string `json:"promotedFrom,omitempty"`     // "<project>/<localId>" that was promoted into the hub
	PromotedAt       string `json:"promotedAt,omitempty"`
	DetachedFrom     string `json:"detachedFrom,omitempty"` // "hub:<id>" when a stub was converted back to a local copy
}

// PromptSection is one composable block of a workflow's prompt template.
type PromptSection struct {
	ID    string `json:"id"`
	Label string `json:"label,omitempty"`
	Role  string `json:"role"` // generic | variable
	Text  string `json:"text"`
}

// PromptVariable declares a per-image slot interpolated via {{name}}.
type PromptVariable struct {
	Name        string   `json:"name"`
	Label       string   `json:"label,omitempty"`
	Type        string   `json:"type"` // string | enum | image | number
	Default     any      `json:"default,omitempty"`
	Options     []string `json:"options,omitempty"`
	Required    bool     `json:"required,omitempty"`
	Example     string   `json:"example,omitempty"`
	Description string   `json:"description,omitempty"`
}

// PromptTarget binds assembled prompt sections into one ComfyUI node input.
type PromptTarget struct {
	NodeID     string   `json:"nodeId"`
	Input      string   `json:"input"`
	SectionIDs []string `json:"sectionIds,omitempty"` // empty means all sections in order
	IsNegative bool     `json:"isNegative,omitempty"`
}

// PromptTemplate separates reusable generic style boilerplate from per-image slots.
type PromptTemplate struct {
	Joiner         string           `json:"joiner,omitempty"`
	Sections       []PromptSection  `json:"sections,omitempty"`
	NegativePrompt string           `json:"negativePrompt,omitempty"`
	Variables      []PromptVariable `json:"variables,omitempty"`
	Targets        []PromptTarget   `json:"targets,omitempty"`
}

// ParameterBinding maps a logical generation parameter to one ComfyUI node input.
type ParameterBinding struct {
	NodeID string `json:"nodeId"`
	Input  string `json:"input"`
	Var    string `json:"var,omitempty"`
}

// AuxiliaryAsset references a static workflow-owned helper image (pose skeleton, depth map, border mask, style ref).
type AuxiliaryAsset struct {
	Name   string `json:"name"`
	Path   string `json:"path"` // relative to workflow dir, e.g. assets/dwpose-832x1216.png
	Role   string `json:"role,omitempty"`
	NodeID string `json:"nodeId,omitempty"`
	Input  string `json:"input,omitempty"`
	SHA256 string `json:"sha256,omitempty"`
}

// GraphRef locates the API/UI graph JSONs and parameter bindings for a ComfyUI version.
type GraphRef struct {
	APIFile           string                        `json:"apiFile,omitempty"`
	UIFile            string                        `json:"uiFile,omitempty"`
	ParameterBindings map[string][]ParameterBinding `json:"parameterBindings,omitempty"`
	AuxiliaryAssets   []AuxiliaryAsset              `json:"auxiliaryAssets,omitempty"`
}

// Resolution captures width x height dimensions.
type Resolution struct {
	Width  int `json:"width"`
	Height int `json:"height"`
}

// StageSummary describes one sampling stage extracted from a ComfyUI graph.
type StageSummary struct {
	Name      string  `json:"name"`
	NodeID    string  `json:"nodeId,omitempty"`
	UNet      string  `json:"unet,omitempty"`
	CLIP      string  `json:"clip,omitempty"`
	VAE       string  `json:"vae,omitempty"`
	Steps     int     `json:"steps,omitempty"`
	CFG       float64 `json:"cfg,omitempty"`
	Sampler   string  `json:"sampler,omitempty"`
	Scheduler string  `json:"scheduler,omitempty"`
	Denoise   float64 `json:"denoise,omitempty"`
}

// LoRAUsage describes one LoRA node in a ComfyUI workflow graph.
type LoRAUsage struct {
	Name            string  `json:"name"`
	StrengthModel   float64 `json:"strengthModel"`
	StrengthClip    float64 `json:"strengthClip,omitempty"`
	NodeID          string  `json:"nodeId,omitempty"`
	TrainingModelID string  `json:"trainingModelId,omitempty"`
}

// GraphSummary is auto-extracted from a ComfyUI API graph for quick inspection & diffing.
type GraphSummary struct {
	Provider    string         `json:"provider,omitempty"`
	Stages      []StageSummary `json:"stages,omitempty"`
	Resolution  *Resolution    `json:"resolution,omitempty"`
	Models      []string       `json:"models,omitempty"`
	LoRAs       []LoRAUsage    `json:"loras,omitempty"`
	ControlNets []string       `json:"controlnets,omitempty"`
	CustomNodes []string       `json:"customNodes,omitempty"`
	NodeCount   int            `json:"nodeCount,omitempty"`
}

// WorkflowVersion is an immutable numbered revision of a Workflow (versions/vN.json).
type WorkflowVersion struct {
	Schema         string         `json:"schema"`
	WorkflowID     string         `json:"workflowId"`
	Version        int            `json:"version"`
	Label          string         `json:"label,omitempty"`
	ParentVersion  int            `json:"parentVersion,omitempty"`
	Changelog      string         `json:"changelog,omitempty"`
	Status         string         `json:"status,omitempty"` // active | deprecated | draft
	Author         string         `json:"author,omitempty"`
	CreatedAt      string         `json:"createdAt"`
	ContentHash    string         `json:"contentHash"`
	StructureHash  string         `json:"structureHash,omitempty"`
	PromptTemplate PromptTemplate `json:"promptTemplate"`
	Graph          GraphRef       `json:"graph,omitempty"`
	Summary        GraphSummary   `json:"summary"`
	Notes          string         `json:"notes,omitempty"`
	PreferredHosts []string       `json:"preferredHosts,omitempty"`
}

// LoRADelta reports a LoRA change between two workflow versions.
type LoRADelta struct {
	Name      string   `json:"name"`
	Change    string   `json:"change"` // added | removed | modified
	FromModel *float64 `json:"fromStrengthModel,omitempty"`
	ToModel   *float64 `json:"toStrengthModel,omitempty"`
	FromClip  *float64 `json:"fromStrengthClip,omitempty"`
	ToClip    *float64 `json:"toStrengthClip,omitempty"`
}

// PromptSectionDelta reports changes in a named prompt section.
type PromptSectionDelta struct {
	ID       string `json:"id"`
	Label    string `json:"label,omitempty"`
	Change   string `json:"change"` // added | removed | modified
	FromText string `json:"fromText,omitempty"`
	ToText   string `json:"toText,omitempty"`
}

// FieldDelta reports a simple scalar change between two versions.
type FieldDelta struct {
	Field string `json:"field"`
	From  any    `json:"from,omitempty"`
	To    any    `json:"to,omitempty"`
}

// VersionDiff is the semantic diff between two revisions of the same workflow.
type VersionDiff struct {
	WorkflowID         string               `json:"workflowId"`
	FromVersion        int                  `json:"fromVersion"`
	ToVersion          int                  `json:"toVersion"`
	StructureChanged   bool                 `json:"structureChanged"`
	LoRAs              []LoRADelta          `json:"loras,omitempty"`
	PromptSections     []PromptSectionDelta `json:"promptSections,omitempty"`
	NegativeChanged    bool                 `json:"negativeChanged,omitempty"`
	FromNegative       string               `json:"fromNegative,omitempty"`
	ToNegative         string               `json:"toNegative,omitempty"`
	ScalarChanges      []FieldDelta         `json:"scalarChanges,omitempty"`
	AddedModels        []string             `json:"addedModels,omitempty"`
	RemovedModels      []string             `json:"removedModels,omitempty"`
	AddedControlNets   []string             `json:"addedControlNets,omitempty"`
	RemovedControlNets []string             `json:"removedControlNets,omitempty"`
	AddedCustomNodes   []string             `json:"addedCustomNodes,omitempty"`
	RemovedCustomNodes []string             `json:"removedCustomNodes,omitempty"`
}

// PNGTag is the structured Asset Studio provenance embedded in ComfyUI extra_pnginfo.asset_studio.
type PNGTag struct {
	Schema      int            `json:"schema"`
	Project     string         `json:"project,omitempty"`
	Workflow    string         `json:"workflow"`
	Version     int            `json:"version"`
	VersionHash string         `json:"versionHash,omitempty"`
	RunID       string         `json:"runId,omitempty"`
	Hub         string         `json:"hub,omitempty"` // hub workflow ID when generated through a hub-backed entry
	Vars        map[string]any `json:"vars,omitempty"`
	Concepts    []ConceptRef   `json:"concepts,omitempty"`
}

// ExtractedPNGProvenance holds everything parsed from a PNG's tEXt/iTXt metadata chunks.
type ExtractedPNGProvenance struct {
	HasAssetStudioTag bool           `json:"hasAssetStudioTag"`
	Tag               *PNGTag        `json:"tag,omitempty"`
	HasComfyPrompt    bool           `json:"hasComfyPrompt"`
	Prompt            string         `json:"prompt,omitempty"`
	NegativePrompt    string         `json:"negativePrompt,omitempty"`
	Seed              string         `json:"seed,omitempty"`
	StructureHash     string         `json:"structureHash,omitempty"`
	Summary           *GraphSummary  `json:"summary,omitempty"`
	APIGraph          map[string]any `json:"apiGraph,omitempty"`
	UIGraph           map[string]any `json:"uiGraph,omitempty"`
}

// HostStatus captures live read-only ComfyUI telemetry for one configured host.
type HostStatus struct {
	ID           string   `json:"id"`
	Label        string   `json:"label"`
	URL          string   `json:"url"`
	Role         string   `json:"role,omitempty"`
	Reachable    bool     `json:"reachable"`
	Error        string   `json:"error,omitempty"`
	RunningCount int      `json:"runningCount"`
	PendingCount int      `json:"pendingCount"`
	RunningIDs   []string `json:"runningIds,omitempty"`
	PendingIDs   []string `json:"pendingIds,omitempty"`
	GPUName      string   `json:"gpuName,omitempty"`
	VRAMTotalMB  int64    `json:"vramTotalMb,omitempty"`
	VRAMFreeMB   int64    `json:"vramFreeMb,omitempty"`
	LoRACount    int      `json:"loraCount,omitempty"`
	MissingLoRAs []string `json:"missingLoras,omitempty"`
	PresentLoRAs []string `json:"presentLoras,omitempty"`
	CheckedAt    string   `json:"checkedAt"`
}

// --- Training Management Types ---

// Dataset is the stable identity for a versioned LoRA training dataset (datasets/<slug>/dataset.json).
type Dataset struct {
	Schema             string   `json:"schema"`
	ID                 string   `json:"id"`
	Name               string   `json:"name"`
	Description        string   `json:"description,omitempty"`
	TriggerToken       string   `json:"triggerToken,omitempty"`
	CaptionInstruction string   `json:"captionInstruction,omitempty"`
	BannedCaptionTerms []string `json:"bannedCaptionTerms,omitempty"`
	Tags               []string `json:"tags,omitempty"`
	ActiveVersion      int      `json:"activeVersion"`
	LatestVersion      int      `json:"latestVersion"`
	CreatedAt          string   `json:"createdAt"`
	UpdatedAt          string   `json:"updatedAt"`
	HubFields
}

// DatasetStorage points to where the dataset image+caption pairs live on disk and on ComfyUI hosts.
type DatasetStorage struct {
	LocalDir      string            `json:"localDir,omitempty"`
	CachedAliases map[string]string `json:"cachedAliases,omitempty"` // hostId -> cached dataset name
}

// DatasetSource records provenance of images included in a dataset version.
type DatasetSource struct {
	Kind       string `json:"kind"` // workflow | concepts | review_batch | directory | legacy
	WorkflowID string `json:"workflowId,omitempty"`
	Version    int    `json:"version,omitempty"`
	Path       string `json:"path,omitempty"`
	Note       string `json:"note,omitempty"`
}

// DatasetBucket summarizes one category/bucket inside a dataset.
type DatasetBucket struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Count int    `json:"count"`
}

// DatasetStats summarizes health checks and resolution distribution of a dataset version.
type DatasetStats struct {
	ImageCount          int            `json:"imageCount"`
	CaptionedCount      int            `json:"captionedCount"`
	MissingCaptionCount int            `json:"missingCaptionCount"`
	MissingTriggerCount int            `json:"missingTriggerCount"`
	BannedTermHits      int            `json:"bannedTermHits"`
	Resolutions         map[string]int `json:"resolutions,omitempty"`
}

// HoldoutPrompt defines a fixed evaluation prompt for comparing checkpoints apples-to-apples.
type HoldoutPrompt struct {
	ID     string  `json:"id"`
	Label  string  `json:"label,omitempty"`
	Prompt string  `json:"prompt"`
	Seeds  []int64 `json:"seeds,omitempty"`
	Note   string  `json:"note,omitempty"`
}

// DatasetVersion is an immutable snapshot of a training dataset (datasets/<slug>/versions/vN.json).
type DatasetVersion struct {
	Schema             string          `json:"schema"`
	DatasetID          string          `json:"datasetId"`
	Version            int             `json:"version"`
	Label              string          `json:"label,omitempty"`
	ParentVersion      int             `json:"parentVersion,omitempty"`
	Changelog          string          `json:"changelog,omitempty"`
	CreatedAt          string          `json:"createdAt"`
	TriggerToken       string          `json:"triggerToken,omitempty"`
	CaptionInstruction string          `json:"captionInstruction,omitempty"`
	BannedCaptionTerms []string        `json:"bannedCaptionTerms,omitempty"`
	Storage            DatasetStorage  `json:"storage"`
	Sources            []DatasetSource `json:"sources,omitempty"`
	Buckets            []DatasetBucket `json:"buckets,omitempty"`
	Stats              DatasetStats    `json:"stats"`
	HoldoutPrompts     []HoldoutPrompt `json:"holdoutPrompts,omitempty"`
	ExcludedFiles      []string        `json:"excludedFiles,omitempty"`
}

// DatasetItem describes one image+caption pair discovered when scanning a dataset folder.
type DatasetItem struct {
	Filename       string   `json:"filename"`
	RelPath        string   `json:"relPath"`
	Bucket         string   `json:"bucket,omitempty"`
	Width          int      `json:"width,omitempty"`
	Height         int      `json:"height,omitempty"`
	Caption        string   `json:"caption,omitempty"`
	HasCaption     bool     `json:"hasCaption"`
	MissingTrigger bool     `json:"missingTrigger"`
	BannedHits     []string `json:"bannedHits,omitempty"`
	Excluded       bool     `json:"excluded,omitempty"`
}

// DatasetValidation holds the full scan & validation output for a dataset directory.
type DatasetValidation struct {
	OK      bool            `json:"ok"`
	Dir     string          `json:"dir"`
	Stats   DatasetStats    `json:"stats"`
	Buckets []DatasetBucket `json:"buckets"`
	Items   []DatasetItem   `json:"items"`
	Issues  []string        `json:"issues,omitempty"`
}

// StrengthRange records tested inference LoRA strength recommendations.
type StrengthRange struct {
	Min     float64 `json:"min"`
	Max     float64 `json:"max"`
	Default float64 `json:"default"`
}

// PromotedCheckpoint records the chosen winning checkpoint for a LoRA model.
type PromotedCheckpoint struct {
	RunID               string         `json:"runId"`
	CheckpointStep      int            `json:"checkpointStep"`
	SourceFilename      string         `json:"sourceFilename"`
	PublishedFilename   string         `json:"publishedFilename"`
	SHA256              string         `json:"sha256,omitempty"`
	RecommendedStrength *StrengthRange `json:"recommendedStrength,omitempty"`
	Gotchas             string         `json:"gotchas,omitempty"`
	SyncedHosts         []string       `json:"syncedHosts,omitempty"`
	PromotedAt          string         `json:"promotedAt"`
}

// TrainingModel represents one LoRA / fine-tuned model identity (models/<slug>/lora.json).
type TrainingModel struct {
	Schema           string              `json:"schema"`
	ID               string              `json:"id"`
	Name             string              `json:"name"`
	Family           string              `json:"family,omitempty"`
	Description      string              `json:"description,omitempty"`
	BaseModel        string              `json:"baseModel"` // krea2-raw | qwen21 | zimage | moss-base | ...
	BaseUNet         string              `json:"baseUnet,omitempty"`
	InferenceTargets []string            `json:"inferenceTargets,omitempty"`
	TriggerToken     string              `json:"triggerToken,omitempty"`
	Status           string              `json:"status"` // active | experimental | superseded | archived
	Promoted         *PromotedCheckpoint `json:"promoted,omitempty"`
	Tags             []string            `json:"tags,omitempty"`
	CreatedAt        string              `json:"createdAt"`
	UpdatedAt        string              `json:"updatedAt"`
	HubFields
}

// TrainingHyperparams records LoRA training configuration.
type TrainingHyperparams struct {
	Rank              int     `json:"rank,omitempty"`
	LearningRate      float64 `json:"learningRate,omitempty"`
	BatchSize         int     `json:"batchSize,omitempty"`
	TrainingDType     string  `json:"trainingDtype,omitempty"`
	CheckpointDepth   int     `json:"checkpointDepth,omitempty"`
	Bucket            bool    `json:"bucket,omitempty"`
	Offload           bool    `json:"offload,omitempty"`
	QuantizedBackward bool    `json:"quantizedBackward,omitempty"`
	TotalSteps        int     `json:"totalSteps,omitempty"`
	Seed              int64   `json:"seed,omitempty"`
	CachedDataset     string  `json:"cachedDataset,omitempty"`
}

// CheckpointEval links an evaluation review batch or blind test result to a training segment/checkpoint.
type CheckpointEval struct {
	ReviewBatchID string `json:"reviewBatchId,omitempty"`
	Summary       string `json:"summary,omitempty"`
	Verdict       string `json:"verdict,omitempty"` // winner | competitive | rejected | note
	RejectedCount *int   `json:"rejectedCount,omitempty"`
	TotalCount    *int   `json:"totalCount,omitempty"`
	CreatedAt     string `json:"createdAt,omitempty"`
}

// TrainingSegment records one chained training segment and its saved checkpoint.
type TrainingSegment struct {
	Segment     int              `json:"segment"`
	Steps       int              `json:"steps"`
	TotalSteps  int              `json:"totalSteps"`
	From        string           `json:"from,omitempty"`
	Saved       string           `json:"saved"`
	PromptID    string           `json:"promptId,omitempty"`
	DurationSec int              `json:"durationSec,omitempty"`
	FinishedAt  string           `json:"finishedAt,omitempty"`
	Evals       []CheckpointEval `json:"evals,omitempty"`
}

// TrainingRun records a complete (or segmented) training run for a TrainingModel (models/<slug>/runs/<run>.json).
type TrainingRun struct {
	Schema         string              `json:"schema"`
	ID             string              `json:"id"`
	ModelID        string              `json:"modelId"`
	DatasetRef     string              `json:"datasetRef,omitempty"` // e.g. rd-style@v1
	Status         string              `json:"status"`               // planned | running | completed | stopped | failed
	Host           string              `json:"host,omitempty"`
	Algorithm      string              `json:"algorithm,omitempty"`
	Hyperparams    TrainingHyperparams `json:"hyperparams"`
	Segments       []TrainingSegment   `json:"segments,omitempty"`
	TrainGraphFile string              `json:"trainGraphFile,omitempty"`
	Notes          string              `json:"notes,omitempty"`
	CreatedAt      string              `json:"createdAt"`
	UpdatedAt      string              `json:"updatedAt"`
}

// WorkflowUsageRef identifies a workflow version that references a trained LoRA.
type WorkflowUsageRef struct {
	WorkflowID    string  `json:"workflowId"`
	WorkflowName  string  `json:"workflowName"`
	Version       int     `json:"version"`
	IsActive      bool    `json:"isActive"`
	LoRAName      string  `json:"loraName"`
	StrengthModel float64 `json:"strengthModel"`
}
