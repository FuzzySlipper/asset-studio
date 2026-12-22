package pipeline

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"time"
)

const (
	SchemaVersion = 2
	ManifestFile  = "pipeline.json"
)

// Track classifies which pipeline branch a stage belongs to.
type Track string

const (
	TrackShared    Track = "shared"
	TrackVDTM      Track = "vdtm"
	TrackSplat     Track = "splat"
	TrackParahuman Track = "parahuman"
	TrackSprite    Track = "sprite"
	TrackProp3D    Track = "prop3d"
	TrackArt2D     Track = "art2d"
	TrackSurface   Track = "surface"
	TrackAudio     Track = "audio"
)

// AssetKind classifies the top-level pipeline recipe for an asset directory.
const (
	KindCharacterVDTM      = "character-vdtm"
	KindCharacterSplat     = "character-splat"
	KindCharacterHybrid    = "character-hybrid"
	KindCharacterParahuman = "character-parahuman"
	KindCharacterSprite    = "character-sprite"
	KindProp3D             = "prop-3d"
	KindArt2DBatch         = "art-2d-batch"
	KindTextureSurface     = "texture-surface"
	KindAudioPack          = "audio-pack"
)

// StageStatus is the execution state of one stage in pipeline.json.
type StageStatus string

const (
	StatusPending StageStatus = "pending"
	StatusRunning StageStatus = "running"
	StatusDone    StageStatus = "done"
	StatusWarn    StageStatus = "warn"
	StatusFailed  StageStatus = "failed"
	StatusSkipped StageStatus = "skipped"
)

// ArtifactKind tells the Studio Lineage UI how to preview a raw output file.
type ArtifactKind string

const (
	ArtifactImage        ArtifactKind = "image"
	ArtifactContactSheet ArtifactKind = "contact_sheet"
	ArtifactVideo        ArtifactKind = "video"
	ArtifactMesh         ArtifactKind = "mesh"
	ArtifactRvdtm        ArtifactKind = "rvdtm"
	ArtifactSplat        ArtifactKind = "splat"
	ArtifactAudio        ArtifactKind = "audio"
	ArtifactReport       ArtifactKind = "report"
	ArtifactJSON         ArtifactKind = "json"
	ArtifactText         ArtifactKind = "text"
	ArtifactDir          ArtifactKind = "dir"
	ArtifactFile         ArtifactKind = "file"
)

// StageDef describes a structured stage in the universal pipeline DAG.
type StageDef struct {
	ID          string   `json:"id"`
	Order       int      `json:"order"`
	Label       string   `json:"label"`
	Track       Track    `json:"track"`
	Summary     string   `json:"summary"`
	DependsOn   []string `json:"depends_on"`
	DefaultArgs []string `json:"default_args,omitempty"`
	Kernel      string   `json:"kernel,omitempty"`
	Doc         string   `json:"doc,omitempty"`
	KeyFlags    []string `json:"key_flags,omitempty"`
}

// Artifact records one concrete input or output file produced by a stage.
type Artifact struct {
	Key    string       `json:"key"`
	Label  string       `json:"label"`
	Path   string       `json:"path"` // relative to asset dir when inside it, or absolute
	Kind   ArtifactKind `json:"kind"`
	SHA256 string       `json:"sha256,omitempty"`
	Bytes  int64        `json:"bytes,omitempty"`
	Exists bool         `json:"exists"`
}

// RunRecord captures one historical invocation of a stage so regressions are traceable.
type RunRecord struct {
	RunID      string         `json:"run_id"`
	StartedAt  string         `json:"started_at"`
	FinishedAt string         `json:"finished_at,omitempty"`
	DurationS  float64        `json:"duration_s,omitempty"`
	Status     StageStatus    `json:"status"`
	Host       string         `json:"host,omitempty"`
	Command    []string       `json:"command,omitempty"`
	Args       map[string]any `json:"args,omitempty"`
	LogPath    string         `json:"log_path,omitempty"`
	Metrics    map[string]any `json:"metrics,omitempty"`
	Error      string         `json:"error,omitempty"`
}

// StageState is the persisted state of one stage for one asset.
type StageState struct {
	Status     StageStatus    `json:"status"`
	Stale      bool           `json:"stale,omitempty"`
	StaleWhy   string         `json:"stale_why,omitempty"`
	Host       string         `json:"host,omitempty"`
	StartedAt  string         `json:"started_at,omitempty"`
	FinishedAt string         `json:"finished_at,omitempty"`
	DurationS  float64        `json:"duration_s,omitempty"`
	Command    []string       `json:"command,omitempty"`
	Args       map[string]any `json:"args,omitempty"`
	InputHash  string         `json:"input_hash,omitempty"`
	Inputs     []Artifact     `json:"inputs,omitempty"`
	Outputs    []Artifact     `json:"outputs,omitempty"`
	Metrics    map[string]any `json:"metrics,omitempty"`
	Gate       string         `json:"gate,omitempty"` // pass | warn | fail | ""
	LogPath    string         `json:"log_path,omitempty"`
	Error      string         `json:"error,omitempty"`
	Notes      string         `json:"notes,omitempty"`
	History    []RunRecord    `json:"history,omitempty"`
}

// ConceptSpec captures the top-of-funnel prompt, style, template, and seed provenance.
type ConceptSpec struct {
	Prompt         string   `json:"prompt,omitempty"`
	NegativePrompt string   `json:"negative_prompt,omitempty"`
	Style          string   `json:"style,omitempty"`
	Template       string   `json:"template,omitempty"`
	Rig            string   `json:"rig,omitempty"`
	Seed           *int64   `json:"seed,omitempty"`
	Model          string   `json:"model,omitempty"`
	Cloth          []string `json:"cloth,omitempty"`
}

// Manifest is the unified per-asset `pipeline.json` shared across character, prop, 2D batch, surface, and audio pipelines.
type Manifest struct {
	SchemaVersion int                    `json:"schema_version"`
	Kind          string                 `json:"kind"`
	ID            string                 `json:"id"`
	Name          string                 `json:"name,omitempty"`
	Tracks        []Track                `json:"tracks"`
	CreatedAt     string                 `json:"created_at"`
	UpdatedAt     string                 `json:"updated_at"`
	Concept       ConceptSpec            `json:"concept"`
	Recipe        map[string]any         `json:"recipe,omitempty"`
	Stages        map[string]*StageState `json:"stages"`
}

// NewManifest creates a fresh Manifest initialized with pending StageState entries for all stages on tracks.
func NewManifest(id, kind string, tracks []Track) *Manifest {
	now := NowISO()
	m := &Manifest{
		SchemaVersion: SchemaVersion,
		Kind:          kind,
		ID:            id,
		Name:          id,
		Tracks:        append([]Track{}, tracks...),
		CreatedAt:     now,
		UpdatedAt:     now,
		Stages:        map[string]*StageState{},
	}
	for _, s := range StagesForTracks(tracks) {
		m.Stages[s.ID] = &StageState{Status: StatusPending}
	}
	return m
}

// CanonicalStages defines the structured stage DAG across all supported asset tracks.
var CanonicalStages = []StageDef{
	// --- Stage 1: Concept & Structural Proxy (Parahuman / Mannequin / Image-to-Mesh) ---
	{
		ID:        "concept",
		Order:     1,
		Label:     "1. Concept",
		Track:     TrackShared,
		Summary:   "Prompt, style, template, rig kind, and seed provenance",
		DependsOn: nil,
	},
	{
		ID:        "reference",
		Order:     2,
		Label:     "2. Reference",
		Track:     TrackShared,
		Summary:   "Generated draft candidates, chosen source painting, and alpha cutout",
		DependsOn: []string{"concept"},
	},
	{
		ID:        "parahuman-params",
		Order:     3,
		Label:     "3a. Parahuman Recipe",
		Track:     TrackParahuman,
		Summary:   "MPFB2 123-bone parametric preset, macro/detail sliders, wardrobe, hair, and pose",
		DependsOn: nil,
	},
	{
		ID:        "parahuman-proxy",
		Order:     4,
		Label:     "3b. Parahuman Proxy",
		Track:     TrackParahuman,
		Summary:   "Warm Node worker export of skinned proxy.glb (canonical packed UVs) + parametric_parts.json",
		DependsOn: []string{"parahuman-params"},
		Kernel:    "apps/node-worker (parahuman.export_vdtm)",
		Doc:       "docs/pipelines/parahuman-proxy.md",
	},
	{
		ID:        "cloth-drape",
		Order:     5,
		Label:     "3c. Cloth Drape (NeDO)",
		Track:     TrackParahuman,
		Summary:   "Optional: coupled multi-layer GPU cloth simulation (NeDO on RX 9070/CUDA) refining soft garments in proxy.glb over the un-culled posed body",
		DependsOn: []string{"parahuman-proxy"},
		Kernel:    "internal/pipelines/clothdrape (Go) + workers/py/nedo_drape/nedo_drape.py",
		Doc:       "docs/pipelines/cloth-drape.md",
		KeyFlags:  []string{"--fabric", "--steps", "--iters", "--damping", "--no-collider", "--no-proof"},
	},
	{
		ID:        "mannequin",
		Order:     6,
		Label:     "3c. Mannequin",
		Track:     TrackShared,
		Summary:   "Editable 3D stick-figure / proc-mesh mannequin pose, proportions, and orbit camera framing",
		DependsOn: []string{"reference"},
	},
	{
		ID:        "proxy-mesh",
		Order:     7,
		Label:     "4. Proxy Mesh",
		Track:     TrackShared,
		Summary:   "Structural 3D proxy mesh (Parahuman, proc-mesh, or multi-view image-to-mesh reconstruction)",
		DependsOn: []string{"mannequin", "parahuman-proxy"},
	},

	// --- Stage 2: Shared Multi-View Paint Engine ---
	{
		ID:        "orbit-guide",
		Order:     8,
		Label:     "5. Orbit Guide",
		Track:     TrackShared,
		Summary:   "Calibrated orbit guide cameras, 16-bit rest depth maps, and shaded reference turntable",
		DependsOn: []string{"mannequin", "parahuman-proxy", "proxy-mesh"},
		Kernel:    "workers/py/vdtm_math/orbit_guide.py",
	},
	{
		ID:        "orbit-bank",
		Order:     9,
		Label:     "6. Orbit Bank",
		Track:     TrackShared,
		Summary:   "Multi-view H3 REF2VA orbit paintings, cutouts, and contact sheet proofs",
		DependsOn: []string{"orbit-guide", "reference"},
		Kernel:    "internal/pipelines/registry.go (orbit-bank)",
		Doc:       "docs/pipelines/orbit-bank.md",
	},
	{
		ID:        "proxy-fit",
		Order:     10,
		Label:     "6b. Proxy Fit",
		Track:     TrackParahuman,
		Summary:   "Optional: fit parahuman body sliders and arm angles to the turnaround's silhouettes so the baked paint sits on a matching build",
		DependsOn: []string{"parahuman-proxy", "orbit-bank"},
		Kernel:    "internal/pipelines/proxyfit (Go) + apps/node-worker (parahuman.export_vdtm)",
		Doc:       "docs/pipelines/proxy-fit.md",
		KeyFlags:  []string{"--apply", "--reg"},
	},
	{
		ID:        "face-landmarks",
		Order:     11,
		Label:     "6c. Face Landmarks",
		Track:     TrackShared,
		Summary:   "Optional: SAM 3.1 masks of the eyes, brows, nose, mouth and ears in every face-seeing turnaround view, so vdtm-texture pins the art's features onto the mesh's",
		DependsOn: []string{"orbit-bank"},
		Kernel:    "internal/pipelines/facelandmarks (Go) + SAM 3.1 on lab ComfyUI",
		Doc:       "docs/pipelines/face-landmarks.md",
		KeyFlags:  []string{"--crop", "--threshold"},
	},

	// --- Stage 3: Universal Intermediate Core (Rigged & Baked Skinned Mesh) ---
	{
		ID:        "rig",
		Order:     12,
		Label:     "7. Rig & Cloth",
		Track:     TrackShared,
		Summary:   "Skeleton fit, Laplacian/MPFB2 skinning weights, sockets, and optional cloth/hair chains",
		DependsOn: []string{"proxy-mesh", "parahuman-proxy"},
		Kernel:    "workers/py/vdtm_math/laplacian_skin.py",
		Doc:       "docs/pipelines/parahuman-proxy.md",
	},
	{
		ID:        "vdtm-texture",
		Order:     13,
		Label:     "8. Baked Mesh (GLB)",
		Track:     TrackShared,
		Summary:   "Universal skinned GLB with canonical-UV baked albedo, delighting, landmark TPS, and layer airbrush",
		DependsOn: []string{"rig", "orbit-bank"},
		Kernel:    "workers/py/vdtm_math/uv_texture_bake.py",
		Doc:       "docs/pipelines/vdtm-texture.md",
		KeyFlags: []string{
			"--landmark-anchor",
			"--landmark-masks-dir",
			"--drop-parts",
			"--no-isolate-ears",
			"--facepaint-image",
			"--layer-isolated",
			"--seethrough-root",
			"--splat-reconcile",
			"--erode-px",
			"--delight",
			"--size",
		},
	},
	{
		ID:        "paracritter-texture",
		Order:     23,
		Label:     "8c. Creature Multi-View Paint",
		Track:     TrackShared,
		Summary:   "Stage 3 multi-view orthographic texture bake for creature bodies feeding Workstream E's coat paint layer",
		DependsOn: []string{"orbit-bank"},
		Kernel:    "workers/py/vdtm_math/critter_texture_bake.py",
		Doc:       "docs/pipelines/paracritter.md",
		KeyFlags: []string{
			"--glb",
			"--views-dir",
			"--guide-dir",
			"--out",
			"--proof-out",
			"--size",
			"--delight",
			"--erode-px",
			"--blend-power",
		},
	},

	{
		ID:        "skin-base",
		Order:     14,
		Label:     "8b. Skin Base",
		Track:     TrackParahuman,
		Summary:   "Optional: paint the body's skin by rule (shading, blush, underwear, drawn lines) from its sliders, a seed and a style; the skin tone and the head come from the baked art when there is some",
		DependsOn: []string{"parahuman-proxy"},
		Kernel:    "internal/pipelines/skinbase (Go) + apps/node-worker (parahuman.skin_paint, packages/parahuman/src/skin)",
		Doc:       "docs/pipelines/skin-base.md",
		KeyFlags:  []string{"--seed", "--underwear", "--tone", "--lines", "--style", "--size", "--lift-lines"},
	},

	// --- Stage 4a: Character VDTM Finish ---
	{
		ID:        "vdtm-pack",
		Order:     15,
		Label:     "9a. VDTM Pack",
		Track:     TrackVDTM,
		Summary:   "Portable .rvdtm binary container with calibrated views, 16-bit depth, and skeletal clips",
		DependsOn: []string{"rig", "orbit-bank"},
		Kernel:    "workers/py/vdtm_math/pack_rvdtm.py",
	},
	{
		ID:        "vdtm-export",
		Order:     16,
		Label:     "10a. VDTM Export",
		Track:     TrackVDTM,
		Summary:   "Engine-native .vdtm descriptor, GPU-skinned .vdtm.glb, or offline wgpu sprite sheets",
		DependsOn: []string{"vdtm-pack"},
	},

	// --- Stage 4b: Canonical Selective Hybrid Character Splat Pipeline (Green Happy Path) ---
	{
		ID:        "splat-prep",
		Order:     17,
		Label:     "9b. Splat Prep (Green Path)",
		Track:     TrackSplat,
		Summary:   "4-view NB3 clay -> Meshy 50K scaffold -> 44-view L2 NB3 paint, #30343b RGBA cutout gate & local 2K face check",
		DependsOn: []string{"vdtm-texture", "orbit-bank"},
		Kernel:    "workers/py/gsplat_suite/painted/painted_views.py + workers/py/gsplat_suite/hybrid/meshy_hybrid_pipeline.py",
		Doc:       "docs/pipelines/splat-prep.md",
		KeyFlags:  []string{"--project", "--preset hair-and-hem", "--recondition", "--stabilize", "--no-face-tps"},
	},
	{
		ID:        "splat-bake",
		Order:     18,
		Label:     "10b. Selective Hybrid Bake (Green Path)",
		Track:     TrackSplat,
		Summary:   "2K PBR body bake + Colab T4 3,072x16x16 direct-trained BBSplat accents (or 6,144x16x16 Direct BBSplat for creatures)",
		DependsOn: []string{"splat-prep"},
		Kernel:    "workers/py/bbsplat/bbsplat_gsplat/body_mesh_bake.py + workers/py/gsplat_suite/hosts/colab/run_humanoid_trial.sh",
		Doc:       "docs/pipelines/splat-bake.md",
		KeyFlags:  []string{"--preset hair-and-hem", "--tex-size 2048", "--gpu T4", "--accent-cap 3072", "--hybrid-steps 5000", "--hybrid-only"},
	},
	{
		ID:        "splat-export",
		Order:     19,
		Label:     "11b. Hybrid Rig & Export (Green Path)",
		Track:     TrackSplat,
		Summary:   "Canonical 125-bone Parahuman rig (+ Meshy-Walk/Run) or Static 5-bone Idle + blinks -> Hub review & 3D defect local polish",
		DependsOn: []string{"splat-bake"},
		Kernel:    "workers/py/bbsplat/bbsplat_gsplat/parahuman_rig.py",
		Doc:       "docs/pipelines/splat-export.md",
		KeyFlags:  []string{"--rig-mode parahuman|static-idle", "--meshy-clip", "--clip-pack"},
	},

	// --- Stage 4c: Character Directional 2D Sprite Track ---
	{
		ID:        "sprite-poses",
		Order:     20,
		Label:     "3s. Sprite Poses",
		Track:     TrackSprite,
		Summary:   "Named directional pose & loop sheets (2x2 cardinal poses or 4x4 4-dir x 4-frame loops) via Nano Banana 3 or ComfyUI",
		DependsOn: []string{"reference"},
		Kernel:    "internal/pipelines/sprite (Go) + gemini-api (gemini-nano-banana-3) / ComfyUI",
		Doc:       "docs/pipelines/sprite-poses.md",
		KeyFlags:  []string{"--pose", "--layout", "--provider", "--model", "--parent", "--prompt", "--res", "--force"},
	},
	{
		ID:        "sprite-align",
		Order:     21,
		Label:     "4s. Sprite Align & Audit",
		Track:     TrackSprite,
		Summary:   "Split 2x2/4x4 sheets into normalized per-view frames with shared world-meter height & floor baseline (y=0), contact sheet proofs, and stepped MP4 previews",
		DependsOn: []string{"sprite-poses"},
		Kernel:    "internal/pipelines/sprite (Go) + imgops + ffmpeg",
		Doc:       "docs/pipelines/sprite-align.md",
		KeyFlags:  []string{"--height-m", "--frame-size", "--fps", "--tol", "--no-video"},
	},
	{
		ID:        "sprite-export",
		Order:     22,
		Label:     "5s. Sprite Atlas Export",
		Track:     TrackSprite,
		Summary:   "Pack tight-union directional runtime sprite atlas (frame = pose * views + view) + directional_stills metadata JSON",
		DependsOn: []string{"sprite-align"},
		Kernel:    "internal/pipelines/sprite (Go) + imgops",
		Doc:       "docs/pipelines/sprite-export.md",
		KeyFlags:  []string{"--cell-size", "--padding", "--cols", "--out-name"},
	},

	// --- 3D Prop Track ---
	{
		ID:        "prop-concept",
		Order:     30,
		Label:     "1. Prop Concept",
		Track:     TrackProp3D,
		Summary:   "Prop concept paintings or multi-view references",
		DependsOn: nil,
	},
	{
		ID:        "prop-mesh",
		Order:     31,
		Label:     "2. Prop Mesh",
		Track:     TrackProp3D,
		Summary:   "Meshy/Tripo/proc-mesh 3D reconstruction, remesh, and winding verification",
		DependsOn: []string{"prop-concept"},
	},
	{
		ID:        "prop-bake",
		Order:     32,
		Label:     "3. Prop Export",
		Track:     TrackProp3D,
		Summary:   "UV/PBR texture bake, socket metadata, and final Engine GLB",
		DependsOn: []string{"prop-mesh"},
	},

	// --- 2D Art Batch Track ---
	{
		ID:        "batch-spec",
		Order:     40,
		Label:     "1. Batch Spec",
		Track:     TrackArt2D,
		Summary:   "Declarative batch-spec/1 prompt, style, palette, and seed matrix",
		DependsOn: nil,
	},
	{
		ID:        "batch-generate",
		Order:     41,
		Label:     "2. Generate Candidates",
		Track:     TrackArt2D,
		Summary:   "Native Go ComfyUI batch generation with Comfy PNG metadata provenance",
		DependsOn: []string{"batch-spec"},
	},
	{
		ID:        "batch-postprocess",
		Order:     42,
		Label:     "3. Cutout & Grade",
		Track:     TrackArt2D,
		Summary:   "Deterministic flood cutout, despeckle, pixel_reduce, and OKLab palette grading",
		DependsOn: []string{"batch-generate"},
	},
	{
		ID:        "batch-sheet",
		Order:     43,
		Label:     "4. Pack Sheet & Montage",
		Track:     TrackArt2D,
		Summary:   "Tight-union sprite sheet packing, contact sheet montage, and ledger update",
		DependsOn: []string{"batch-postprocess"},
	},

	// --- Seamless Texture Surface Track ---
	{
		ID:        "surface-generate",
		Order:     50,
		Label:     "1. Surface Albedo",
		Track:     TrackSurface,
		Summary:   "Tileable albedo generation and seam audit",
		DependsOn: nil,
	},
	{
		ID:        "surface-pbr",
		Order:     51,
		Label:     "2. PBR Maps",
		Track:     TrackSurface,
		Summary:   "Normal, roughness, height, and AO map derivation",
		DependsOn: []string{"surface-generate"},
	},

	// --- Audio Bank Track ---
	{
		ID:        "audio-generate",
		Order:     60,
		Label:     "1. Audio Variants",
		Track:     TrackAudio,
		Summary:   "Source SFX/foley variant clips and loudness normalization",
		DependsOn: nil,
	},
	{
		ID:        "audio-pack",
		Order:     61,
		Label:     "2. Sound Bank Pack",
		Track:     TrackAudio,
		Summary:   "Canonical sound_bank.json manifest with pitch/volume ranges and preview metadata",
		DependsOn: []string{"audio-generate"},
	},
}

// StageByID returns the canonical StageDef for an ID.
func StageByID(id string) (StageDef, bool) {
	for _, s := range CanonicalStages {
		if s.ID == id {
			return s, true
		}
	}
	return StageDef{}, false
}

// StagesForTracks returns the ordered canonical stages belonging to any of the enabled tracks.
// If any 3D character track (vdtm/splat) is present, all of TrackShared is enabled.
// If TrackSprite is present without 3D tracks, only shared concept & reference stages are included.
func StagesForTracks(tracks []Track) []StageDef {
	enabled := map[Track]bool{}
	for _, t := range tracks {
		enabled[t] = true
		if t == TrackVDTM || t == TrackSplat {
			enabled[TrackShared] = true
		}
	}
	if len(enabled) == 0 {
		enabled[TrackShared] = true
	}
	spriteOnlyShared := enabled[TrackSprite] && !enabled[TrackShared]
	out := make([]StageDef, 0, len(CanonicalStages))
	for _, s := range CanonicalStages {
		if enabled[s.Track] || (spriteOnlyShared && (s.ID == "concept" || s.ID == "reference")) {
			out = append(out, s)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Order < out[j].Order })
	return out
}

// DownstreamStages returns all stages in the given tracks that transitively depend on startID (including startID).
func DownstreamStages(startID string, tracks []Track) []string {
	stages := StagesForTracks(tracks)
	reachable := map[string]bool{startID: true}
	changed := true
	for changed {
		changed = false
		for _, s := range stages {
			if reachable[s.ID] {
				continue
			}
			for _, dep := range s.DependsOn {
				if reachable[dep] {
					reachable[s.ID] = true
					changed = true
					break
				}
			}
		}
	}
	var out []string
	for _, s := range stages {
		if reachable[s.ID] {
			out = append(out, s.ID)
		}
	}
	return out
}

// NowISO returns an RFC3339 UTC timestamp.
func NowISO() string {
	return time.Now().UTC().Format(time.RFC3339)
}

// FileDigest returns the truncated SHA-256 hex digest (16 chars) and byte size for a file.
// For directories it hashes the sorted list of direct child names and sizes.
func FileDigest(absPath string) (string, int64, bool) {
	info, err := os.Stat(absPath)
	if err != nil {
		return "", 0, false
	}
	h := sha256.New()
	if info.IsDir() {
		entries, err := os.ReadDir(absPath)
		if err != nil {
			return "", 0, true
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		var total int64
		for _, e := range entries {
			ei, err := e.Info()
			if err != nil {
				continue
			}
			total += ei.Size()
			_, _ = io.WriteString(h, fmt.Sprintf("%s:%d\x00", e.Name(), ei.Size()))
		}
		return hex.EncodeToString(h.Sum(nil))[:16], total, true
	}
	f, err := os.Open(absPath)
	if err != nil {
		return "", info.Size(), true
	}
	defer func() { _ = f.Close() }()
	_, _ = io.WriteString(h, fmt.Sprintf("%d:", info.Size()))
	_, _ = io.CopyN(h, f, 256*1024)
	return hex.EncodeToString(h.Sum(nil))[:16], info.Size(), true
}

// ComputeStageInputHash hashes all upstream dependency output hashes.
func ComputeStageInputHash(m *Manifest, stageID string) string {
	def, ok := StageByID(stageID)
	if !ok {
		return ""
	}
	h := sha256.New()
	for _, depID := range def.DependsOn {
		dep, ok := m.Stages[depID]
		if !ok {
			continue
		}
		_, _ = io.WriteString(h, depID+"="+string(dep.Status)+":")
		for _, out := range dep.Outputs {
			_, _ = io.WriteString(h, out.Key+"="+out.Path+"@"+out.SHA256+";")
		}
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

// RefreshStaleness inspects artifact existence/hashes on disk and marks stages stale when
// an upstream stage finished later or changed outputs since this stage ran.
func RefreshStaleness(assetDir string, m *Manifest) {
	if m.Stages == nil {
		m.Stages = map[string]*StageState{}
	}
	stages := StagesForTracks(m.Tracks)
	for _, def := range stages {
		st, ok := m.Stages[def.ID]
		if !ok {
			st = &StageState{Status: StatusPending}
			m.Stages[def.ID] = st
		}
		for i := range st.Outputs {
			abs := ResolveArtifactPath(assetDir, st.Outputs[i].Path)
			dg, sz, exists := FileDigest(abs)
			st.Outputs[i].Exists = exists
			if exists {
				st.Outputs[i].Bytes = sz
				if st.Outputs[i].SHA256 == "" {
					st.Outputs[i].SHA256 = dg
				}
			}
		}
	}
	for _, def := range stages {
		st := m.Stages[def.ID]
		st.Stale = false
		st.StaleWhy = ""
		if st.Status != StatusDone && st.Status != StatusWarn {
			continue
		}
		for _, out := range st.Outputs {
			if !out.Exists {
				st.Stale = true
				st.StaleWhy = "missing output: " + out.Path
				break
			}
		}
		if st.Stale {
			continue
		}
		for _, depID := range def.DependsOn {
			dep, ok := m.Stages[depID]
			if !ok {
				continue
			}
			if dep.Stale {
				st.Stale = true
				st.StaleWhy = "upstream stage '" + depID + "' is stale"
				break
			}
			if st.FinishedAt != "" && dep.FinishedAt != "" && dep.FinishedAt > st.FinishedAt {
				st.Stale = true
				st.StaleWhy = "upstream stage '" + depID + "' ran more recently"
				break
			}
		}
		if !st.Stale && st.InputHash != "" {
			cur := ComputeStageInputHash(m, def.ID)
			if cur != "" && cur != st.InputHash {
				st.Stale = true
				st.StaleWhy = "upstream outputs changed since last run"
			}
		}
	}
}

// ResolveArtifactPath resolves a relative artifact path against assetDir, leaving absolute paths untouched.
func ResolveArtifactPath(assetDir, p string) string {
	if filepath.IsAbs(p) {
		return p
	}
	return filepath.Join(assetDir, p)
}
