package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// ── Data Contracts (aligned with packages/motion/src/authoring/pack-schemas.ts) ──────────────

type motionPackPropSpec struct {
	Preset     string    `json:"preset,omitempty"`
	Glb        string    `json:"glb,omitempty"`
	Hand       string    `json:"hand"`
	Recipe     string    `json:"recipe,omitempty"`
	WeaponRig  string    `json:"weaponRig,omitempty"` // "auto" or path
	Pick       []float64 `json:"pick,omitempty"`
	HandleAxis string    `json:"handleAxis,omitempty"`
	MuzzleAxis string    `json:"muzzleAxis,omitempty"`
	Stop       string    `json:"stop,omitempty"`
	Slide      float64   `json:"slide,omitempty"`
	Depth      float64   `json:"depth,omitempty"`
	Roll       float64   `json:"roll,omitempty"`
	Pitch      float64   `json:"pitch,omitempty"`
	Flip       bool      `json:"flip,omitempty"`
	FlipEdge   bool      `json:"flipEdge,omitempty"`
	Length     float64   `json:"length,omitempty"`
	Role       string    `json:"role,omitempty"`
}

type motionPackClipSource struct {
	Kind string `json:"kind"` // seed | spec | capture | kimodo | glb

	// kind=seed
	SeedID string `json:"seedId,omitempty"`

	// kind=spec / kind=glb
	Path              string  `json:"path,omitempty"`
	Strict            bool    `json:"strict,omitempty"`
	KeepDigitsNeutral bool    `json:"keepDigitsNeutral,omitempty"`
	SeatHeightM       float64 `json:"seatHeightM,omitempty"`
	Clip              string  `json:"clip,omitempty"`
	Canonical         *bool  `json:"canonical,omitempty"`
	HandPose          string `json:"handPose,omitempty"`

	// kind=capture
	Video            string   `json:"video,omitempty"`
	VideoURL         string   `json:"videoUrl,omitempty"`
	FromSmplNpz      string   `json:"fromSmplNpz,omitempty"`
	IngestDir        string   `json:"ingestDir,omitempty"`
	StartSec         float64  `json:"startSec,omitempty"`
	EndSec           float64  `json:"endSec,omitempty"`
	StaticCam        *bool    `json:"staticCam,omitempty"`
	SmoothHz         *float64 `json:"smoothHz,omitempty"`
	AlignFacing      string   `json:"alignFacing,omitempty"`
	YawOffsetDeg     float64  `json:"yawOffsetDeg,omitempty"`
	GroundClearanceM *float64 `json:"groundClearanceM,omitempty"`
	CenterMode       string   `json:"centerMode,omitempty"`
	Host             string   `json:"host,omitempty"`

	// kind=kimodo (and optional overrides on kind=seed)
	Choreo            string   `json:"choreo,omitempty"`
	Model             string   `json:"model,omitempty"`
	Seeds             []int    `json:"seeds,omitempty"`
	StartPoseFromClip string   `json:"startPoseFromClip,omitempty"`
	StartPoseTimeSec  *float64 `json:"startPoseTimeSec,omitempty"`
	EndPoseFromClip   string   `json:"endPoseFromClip,omitempty"`
	EndPoseTimeSec    *float64 `json:"endPoseTimeSec,omitempty"`
}

type motionPackFinishSpec struct {
	Enabled          *bool     `json:"enabled,omitempty"`
	Loop             *bool     `json:"loop,omitempty"`
	LoopBlendSec     float64   `json:"loopBlendSec,omitempty"`
	LoopTravel       string    `json:"loopTravel,omitempty"`
	HubIn            string    `json:"hubIn,omitempty"`
	HubOut           string    `json:"hubOut,omitempty"`
	HubBlendSec      float64   `json:"hubBlendSec,omitempty"`
	HubSnapFingers   *bool     `json:"hubSnapFingers,omitempty"`
	HubSnapLegs      *bool     `json:"hubSnapLegs,omitempty"`
	LegStretch       float64   `json:"legStretch,omitempty"`
	PinFeet          *bool     `json:"pinFeet,omitempty"`
	UseMarksContacts *bool     `json:"useMarksContacts,omitempty"`
	UpperBody        *bool     `json:"upperBody,omitempty"`
	RootOffset       []float64 `json:"rootOffset,omitempty"`
	HandPins         []string  `json:"handPins,omitempty"`
	TwoHandLock      string    `json:"twoHandLock,omitempty"`
	PropCarry        string    `json:"propCarry,omitempty"`
	LockPropFingers  *bool     `json:"lockPropFingers,omitempty"`
}

type motionPackHandLayerRef struct {
	Path string `json:"path"`
	As   string `json:"as,omitempty"`
}

type motionPackAuditSpec struct {
	StrictHumanoid  *bool     `json:"strictHumanoid,omitempty"`
	Loop            *bool     `json:"loop,omitempty"`
	ClipSpeedMps    float64   `json:"clipSpeedMps,omitempty"`
	ImpactTimesSec  []float64 `json:"impactTimesSec,omitempty"`
	PropTarget      []float64 `json:"propTarget,omitempty"`
	AuditProps      *bool     `json:"auditProps,omitempty"`
	AllowWarn       *bool     `json:"allowWarn,omitempty"`
	PoseKind        string    `json:"poseKind,omitempty"`
	FloorClipExempt *bool     `json:"floorClipExempt,omitempty"`
}

type motionPackCritiqueSpec struct {
	Video       *bool  `json:"video,omitempty"`
	LoopCycles  int    `json:"loopCycles,omitempty"`
	Views       string `json:"views,omitempty"`
	Size        int    `json:"size,omitempty"`
	Diagnostics bool   `json:"diagnostics,omitempty"`
}

type motionPackClipSpec struct {
	ID          string                   `json:"id"`
	Name        string                   `json:"name"`
	Description string                   `json:"description,omitempty"`
	DependsOn   []string                 `json:"dependsOn,omitempty"`
	Source      motionPackClipSource     `json:"source"`
	SeatHeightM float64                  `json:"seatHeightM,omitempty"`
	Station     *string                  `json:"station,omitempty"`
	Props       map[string]string        `json:"props,omitempty"`
	Finish      *motionPackFinishSpec    `json:"finish,omitempty"`
	HandLayers  []motionPackHandLayerRef `json:"handLayers,omitempty"`
	Audit       *motionPackAuditSpec     `json:"audit,omitempty"`
	Critique    *motionPackCritiqueSpec  `json:"critique,omitempty"`
}

type motionPackSequenceSpec struct {
	ID       string            `json:"id"`
	Name     string            `json:"name"`
	Station  string            `json:"station,omitempty"`
	Props    map[string]string `json:"props,omitempty"`
	Segments []map[string]any  `json:"segments"`
}

type motionPackSpec struct {
	Schema      string                        `json:"schema"`
	ID          string                        `json:"id"`
	Version     string                        `json:"version,omitempty"`
	Description string                        `json:"description,omitempty"`
	Rig         string                        `json:"rig,omitempty"`
	FPS         float64                       `json:"fps,omitempty"`
	Station     string                        `json:"station,omitempty"`
	Props       map[string]motionPackPropSpec `json:"props,omitempty"`
	Clips       []motionPackClipSpec          `json:"clips"`
	Sequences   []motionPackSequenceSpec      `json:"sequences,omitempty"`
}

type motionSeedSourceSpec struct {
	Kind         string   `json:"kind"` // spec | kimodo | capture_recipe | hand_layer
	Path         string   `json:"path,omitempty"`
	VideoURL     string   `json:"videoUrl,omitempty"`
	License      string   `json:"license,omitempty"`
	Attribution  string   `json:"attribution,omitempty"`
	StartSec     float64  `json:"startSec,omitempty"`
	EndSec       float64  `json:"endSec,omitempty"`
	FPS          float64  `json:"fps,omitempty"`
	StaticCam    *bool    `json:"staticCam,omitempty"`
	SmoothHz     *float64 `json:"smoothHz,omitempty"`
	AlignFacing  string   `json:"alignFacing,omitempty"`
	YawOffsetDeg float64  `json:"yawOffsetDeg,omitempty"`
}

type motionSeedEntry struct {
	ID                string                `json:"id"`
	Label             string                `json:"label"`
	Category          string                `json:"category"`
	Quality           string                `json:"quality"`
	OfflineReady      bool                  `json:"offlineReady"`
	Posture           string                `json:"posture"`
	DurationSec       float64               `json:"durationSec,omitempty"`
	StrideM           float64               `json:"strideM,omitempty"`
	Loop              bool                  `json:"loop,omitempty"`
	HubIn             string                `json:"hubIn,omitempty"`
	HubOut            string                `json:"hubOut,omitempty"`
	Station           string                `json:"station,omitempty"`
	Props             map[string]string     `json:"props,omitempty"`
	Source            motionSeedSourceSpec  `json:"source"`
	RecommendedFinish *motionPackFinishSpec `json:"recommendedFinish,omitempty"`
	RecommendedAudit  *motionPackAuditSpec  `json:"recommendedAudit,omitempty"`
	CaptureNotes      string                `json:"captureNotes,omitempty"`
	VerifiedMetrics   map[string]any        `json:"verifiedMetrics,omitempty"`
	Tags              []string              `json:"tags"`
}

type motionSeedStationEntry struct {
	ID                 string            `json:"id"`
	Label              string            `json:"label"`
	Path               string            `json:"path,omitempty"`
	WorkSurfaceHeightM float64           `json:"workSurfaceHeightM"`
	HubIn              string            `json:"hubIn,omitempty"`
	HubOut             string            `json:"hubOut,omitempty"`
	Props              map[string]string `json:"props,omitempty"`
	Description        string            `json:"description"`
	Tags               []string          `json:"tags"`
}

type motionSeedPackEntry struct {
	ID           string   `json:"id"`
	Label        string   `json:"label"`
	Path         string   `json:"path"`
	OfflineReady bool     `json:"offlineReady"`
	ClipCount    int      `json:"clipCount"`
	Station      string   `json:"station,omitempty"`
	Description  string   `json:"description"`
	Tags         []string `json:"tags"`
}

type motionSeedLibraryDoc struct {
	Schema           string                   `json:"schema"`
	Version          string                   `json:"version"`
	UpdatedAt        string                   `json:"updatedAt,omitempty"`
	Description      string                   `json:"description,omitempty"`
	CaptureGuidePath string                   `json:"captureGuidePath,omitempty"`
	Stations         []motionSeedStationEntry `json:"stations"`
	Packs            []motionSeedPackEntry    `json:"packs"`
	Seeds            []motionSeedEntry        `json:"seeds"`
}

// ── Pack Report Structs ──────────────────────────────────────────────────────────────────────

type packPropReport struct {
	Key              string  `json:"key"`
	Hand             string  `json:"hand"`
	Preset           string  `json:"preset,omitempty"`
	Glb              string  `json:"glb,omitempty"`
	WeaponRigPath    string  `json:"weaponRigPath"`
	Cached           bool    `json:"cached"`
	FitScore         float64 `json:"fitScore,omitempty"`
	TouchingCount    int     `json:"touchingCount,omitempty"`
	MaxPenetrationMm float64 `json:"maxPenetrationMm,omitempty"`
}

type packPropAuditSummary struct {
	ID                       string   `json:"id"`
	Side                     string   `json:"side"`
	Role                     string   `json:"role"`
	WorstFaceAngleDeg        *float64 `json:"worstFaceAngleDeg,omitempty"`
	WorstImpactShaftPitchDeg *float64 `json:"worstImpactShaftPitchDeg,omitempty"`
	WorstSwingEdgeAngleDeg   *float64 `json:"worstSwingEdgeAngleDeg,omitempty"`
	MaxStationClipMm         float64  `json:"maxStationClipMm"`
	MinHeadClearanceCm       *float64 `json:"minHeadClearanceCm,omitempty"`
	HoldAimAngleDeg          *float64 `json:"holdAimAngleDeg,omitempty"`
	SuggestedFix             string   `json:"suggestedFix,omitempty"`
}

type packClipReport struct {
	ID                string                 `json:"id"`
	Name              string                 `json:"name"`
	SourceKind        string                 `json:"sourceKind"`
	SeedID            string                 `json:"seedId,omitempty"`
	Status            string                 `json:"status"` // PASS | WARN | FAIL | CACHED | PLANNED
	OK                bool                   `json:"ok"`
	Cached            bool                   `json:"cached"`
	ElapsedSec        float64                `json:"elapsedSec"`
	CacheKey          string                 `json:"cacheKey,omitempty"`
	GlbPath           string                 `json:"glbPath,omitempty"`
	MarksPath         string                 `json:"marksPath,omitempty"`
	CritiqueDir       string                 `json:"critiqueDir,omitempty"`
	FootMinMm         float64                `json:"footMinMm"`
	FootSlideMmPerSec float64                `json:"footSlideMmPerSec"`
	LoopVelCliffMps   float64                `json:"loopVelCliffMps"`
	MaxSpikeDeg       float64                `json:"maxSpikeDeg"`
	ErrorCount        int                    `json:"errorCount"`
	WarnCount         int                    `json:"warnCount"`
	PropAudits        []packPropAuditSummary `json:"propAudits,omitempty"`
	Issues            []string               `json:"issues,omitempty"`
	Error             string                 `json:"error,omitempty"`
}

type packSequenceReport struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	SequencePath string `json:"sequencePath"`
	CritiqueDir  string `json:"critiqueDir,omitempty"`
}

type packBuildReport struct {
	Schema       string               `json:"schema"`
	PackID       string               `json:"packId"`
	PackPath     string               `json:"packPath"`
	OutDir       string               `json:"outDir"`
	Rig          string               `json:"rig"`
	FPS          float64              `json:"fps"`
	ReferenceRig string               `json:"referenceRig,omitempty"`
	DryRun       bool                 `json:"dryRun,omitempty"`
	OK           bool                 `json:"ok"`
	ElapsedSec   float64              `json:"elapsedSec"`
	MergedGlb    string               `json:"mergedGlb,omitempty"`
	MergedMarks  string               `json:"mergedMarks,omitempty"`
	ManifestPath string               `json:"manifestPath,omitempty"`
	Props        []packPropReport     `json:"props,omitempty"`
	Clips        []packClipReport     `json:"clips"`
	Sequences    []packSequenceReport `json:"sequences,omitempty"`
	Errors       []string             `json:"errors,omitempty"`
}

// ── Library Helpers ──────────────────────────────────────────────────────────────────────────

func defaultSeedLibraryPath(repoRoot string) string {
	return filepath.Join(repoRoot, "docs", "motion", "library", "index.json")
}

func loadSeedLibrary(path string) (*motionSeedLibraryDoc, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read seed library %s: %w", path, err)
	}
	var doc motionSeedLibraryDoc
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parse seed library %s: %w", path, err)
	}
	if doc.Schema != "motion-seed-library/1" {
		return nil, fmt.Errorf("%s: expected schema \"motion-seed-library/1\", got %q", path, doc.Schema)
	}
	return &doc, nil
}

func resolvePathRelOrRepo(raw, baseDir, repoRoot string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if filepath.IsAbs(raw) {
		return raw
	}
	if baseDir != "" {
		cand := filepath.Join(baseDir, raw)
		if _, err := os.Stat(cand); err == nil {
			abs, _ := filepath.Abs(cand)
			return abs
		}
	}
	if repoRoot != "" {
		cand := filepath.Join(repoRoot, raw)
		if _, err := os.Stat(cand); err == nil {
			abs, _ := filepath.Abs(cand)
			return abs
		}
	}
	abs, _ := filepath.Abs(raw)
	return abs
}

func collectPackClipDeps(c motionPackClipSpec) []string {
	seen := map[string]bool{}
	var out []string
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		out = append(out, id)
	}
	for _, d := range c.DependsOn {
		add(d)
	}
	add(c.Source.StartPoseFromClip)
	add(c.Source.EndPoseFromClip)
	return out
}

func topoSortPackClipsGo(clips []motionPackClipSpec) ([]motionPackClipSpec, error) {
	indexByID := make(map[string]int, len(clips))
	clipByID := make(map[string]motionPackClipSpec, len(clips))
	for i, c := range clips {
		indexByID[c.ID] = i
		clipByID[c.ID] = c
	}
	inDeg := make(map[string]int, len(clips))
	dependents := make(map[string][]string, len(clips))
	for _, c := range clips {
		inDeg[c.ID] = 0
	}
	for _, c := range clips {
		for _, dep := range collectPackClipDeps(c) {
			if dep == c.ID {
				return nil, fmt.Errorf("clip %q cannot depend on itself", c.ID)
			}
			if _, ok := clipByID[dep]; !ok {
				return nil, fmt.Errorf("clip %q references unknown dependency %q", c.ID, dep)
			}
			inDeg[c.ID]++
			dependents[dep] = append(dependents[dep], c.ID)
		}
	}

	var ready []string
	for _, c := range clips {
		if inDeg[c.ID] == 0 {
			ready = append(ready, c.ID)
		}
	}
	order := make([]motionPackClipSpec, 0, len(clips))
	for len(ready) > 0 {
		best := 0
		for i := 1; i < len(ready); i++ {
			if indexByID[ready[i]] < indexByID[ready[best]] {
				best = i
			}
		}
		id := ready[best]
		ready = append(ready[:best], ready[best+1:]...)
		order = append(order, clipByID[id])
		for _, nxt := range dependents[id] {
			inDeg[nxt]--
			if inDeg[nxt] == 0 {
				ready = append(ready, nxt)
			}
		}
	}
	if len(order) != len(clips) {
		var cyc []string
		for _, c := range clips {
			if inDeg[c.ID] > 0 {
				cyc = append(cyc, c.ID)
			}
		}
		return nil, fmt.Errorf("clip dependency cycle detected involving: %s", strings.Join(cyc, ", "))
	}
	return order, nil
}

func validateMotionPackGo(p *motionPackSpec) []string {
	var errs []string
	if p.Schema != "motion-pack/1" {
		errs = append(errs, fmt.Sprintf("expected schema \"motion-pack/1\", got %q", p.Schema))
	}
	if strings.TrimSpace(p.ID) == "" {
		errs = append(errs, "pack requires non-empty \"id\"")
	}
	if p.Rig != "" && p.Rig != "ue5-core-82" && p.Rig != "ue5-fps-72" && p.Rig != "mpfb-123" && p.Rig != "mpfb-57-fps" && p.Rig != "mixamo-22" {
		errs = append(errs, fmt.Sprintf("unsupported rig %q", p.Rig))
	}
	for k, prop := range p.Props {
		if strings.TrimSpace(prop.Preset) == "" && strings.TrimSpace(prop.Glb) == "" {
			errs = append(errs, fmt.Sprintf("props.%s requires preset or glb", k))
		}
		if prop.Hand != "R" && prop.Hand != "L" {
			errs = append(errs, fmt.Sprintf("props.%s.hand must be R or L", k))
		}
	}
	if len(p.Clips) == 0 {
		errs = append(errs, "pack requires at least one clip")
		return errs
	}
	clipIDs := map[string]bool{}
	clipNames := map[string]bool{}
	for i, c := range p.Clips {
		if strings.TrimSpace(c.ID) == "" {
			errs = append(errs, fmt.Sprintf("clips[%d].id is required", i))
		} else if clipIDs[c.ID] {
			errs = append(errs, fmt.Sprintf("duplicate clip id %q", c.ID))
		} else {
			clipIDs[c.ID] = true
		}
		if strings.TrimSpace(c.Name) == "" {
			errs = append(errs, fmt.Sprintf("clips[%d].name is required", i))
		} else if clipNames[c.Name] {
			errs = append(errs, fmt.Sprintf("duplicate clip name %q", c.Name))
		} else {
			clipNames[c.Name] = true
		}
		switch c.Source.Kind {
		case "seed":
			if strings.TrimSpace(c.Source.SeedID) == "" {
				errs = append(errs, fmt.Sprintf("clip %q: source.seedId is required", c.ID))
			}
		case "spec":
			if strings.TrimSpace(c.Source.Path) == "" {
				errs = append(errs, fmt.Sprintf("clip %q: source.path is required", c.ID))
			}
		case "capture":
			if strings.TrimSpace(c.Source.Video) == "" && strings.TrimSpace(c.Source.VideoURL) == "" &&
				strings.TrimSpace(c.Source.FromSmplNpz) == "" && strings.TrimSpace(c.Source.IngestDir) == "" {
				errs = append(errs, fmt.Sprintf("clip %q: capture source requires video, videoUrl, fromSmplNpz, or ingestDir", c.ID))
			}
		case "kimodo":
			if strings.TrimSpace(c.Source.Choreo) == "" {
				errs = append(errs, fmt.Sprintf("clip %q: kimodo source requires choreo", c.ID))
			}
		case "glb":
			if strings.TrimSpace(c.Source.Path) == "" {
				errs = append(errs, fmt.Sprintf("clip %q: glb source requires path", c.ID))
			}
		default:
			errs = append(errs, fmt.Sprintf("clip %q: unsupported source.kind %q", c.ID, c.Source.Kind))
		}
		for side, key := range c.Props {
			if side != "R" && side != "L" {
				errs = append(errs, fmt.Sprintf("clip %q: prop side %q must be R or L", c.ID, side))
			}
			if _, ok := p.Props[key]; !ok {
				errs = append(errs, fmt.Sprintf("clip %q: references unknown prop %q", c.ID, key))
			}
		}
		if c.Audit != nil && c.Audit.PoseKind != "" {
			pk := strings.ToLower(strings.TrimSpace(c.Audit.PoseKind))
			if pk != "standing" && pk != "kneel" && pk != "prone" {
				errs = append(errs, fmt.Sprintf("clip %q: audit.poseKind must be standing|kneel|prone (got %q)", c.ID, c.Audit.PoseKind))
			}
		}
	}
	if len(errs) == 0 {
		if _, err := topoSortPackClipsGo(p.Clips); err != nil {
			errs = append(errs, err.Error())
		}
	}
	for i, seq := range p.Sequences {
		if strings.TrimSpace(seq.ID) == "" || strings.TrimSpace(seq.Name) == "" {
			errs = append(errs, fmt.Sprintf("sequences[%d] requires id and name", i))
		}
		for side, key := range seq.Props {
			if side != "R" && side != "L" {
				errs = append(errs, fmt.Sprintf("sequence %q: prop side %q must be R or L", seq.ID, side))
			}
			if _, ok := p.Props[key]; !ok {
				errs = append(errs, fmt.Sprintf("sequence %q: references unknown prop %q", seq.ID, key))
			}
		}
		for j, seg := range seq.Segments {
			cn, _ := seg["clip"].(string)
			sg, _ := seg["glb"].(string)
			if strings.TrimSpace(cn) == "" {
				errs = append(errs, fmt.Sprintf("sequence %q segments[%d] requires clip", seq.ID, j))
			} else if !clipNames[cn] && strings.TrimSpace(sg) == "" {
				errs = append(errs, fmt.Sprintf("sequence %q segments[%d] references unknown clip %q", seq.ID, j, cn))
			}
		}
	}
	return errs
}

func verifySeedLibrary(repoRoot, libPath string) ([]string, map[string]any) {
	var errs []string
	doc, err := loadSeedLibrary(libPath)
	if err != nil {
		return []string{err.Error()}, map[string]any{"ok": false, "library": libPath}
	}
	if doc.CaptureGuidePath != "" {
		gp := resolvePathRelOrRepo(doc.CaptureGuidePath, filepath.Dir(libPath), repoRoot)
		if _, err := os.Stat(gp); err != nil {
			errs = append(errs, fmt.Sprintf("captureGuidePath missing: %s", doc.CaptureGuidePath))
		}
	}

	// Verify stations
	for _, st := range doc.Stations {
		if st.Path == "" {
			continue
		}
		p := resolvePathRelOrRepo(st.Path, filepath.Dir(libPath), repoRoot)
		raw, err := os.ReadFile(p)
		if err != nil {
			errs = append(errs, fmt.Sprintf("station %q missing file %s", st.ID, st.Path))
			continue
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			errs = append(errs, fmt.Sprintf("station %q invalid JSON (%s): %v", st.ID, st.Path, err))
			continue
		}
		if m["schema"] != "station-spec/1" {
			errs = append(errs, fmt.Sprintf("station %q (%s) expected schema station-spec/1, got %v", st.ID, st.Path, m["schema"]))
		}
	}

	// Verify seeds
	seedIDs := map[string]bool{}
	for _, s := range doc.Seeds {
		if seedIDs[s.ID] {
			errs = append(errs, fmt.Sprintf("duplicate seed id %q", s.ID))
		}
		seedIDs[s.ID] = true
		if s.Source.Kind == "capture_recipe" {
			if strings.TrimSpace(s.Source.VideoURL) == "" && strings.TrimSpace(s.Source.Path) == "" {
				errs = append(errs, fmt.Sprintf("seed %q (capture_recipe) missing videoUrl or path", s.ID))
			}
			continue
		}
		p := resolvePathRelOrRepo(s.Source.Path, filepath.Dir(libPath), repoRoot)
		raw, err := os.ReadFile(p)
		if err != nil {
			errs = append(errs, fmt.Sprintf("seed %q missing source %s", s.ID, s.Source.Path))
			continue
		}
		var m map[string]any
		if err := json.Unmarshal(raw, &m); err != nil {
			errs = append(errs, fmt.Sprintf("seed %q invalid JSON (%s): %v", s.ID, s.Source.Path, err))
			continue
		}
		expected := map[string]string{
			"spec":       "motion-spec/1",
			"kimodo":     "motion-choreo/1",
			"hand_layer": "hand-layer/1",
		}[s.Source.Kind]
		if expected != "" && m["schema"] != expected {
			errs = append(errs, fmt.Sprintf("seed %q (%s) expected schema %s, got %v", s.ID, s.Source.Path, expected, m["schema"]))
		}
	}

	// Verify packs
	for _, pk := range doc.Packs {
		p := resolvePathRelOrRepo(pk.Path, filepath.Dir(libPath), repoRoot)
		raw, err := os.ReadFile(p)
		if err != nil {
			errs = append(errs, fmt.Sprintf("pack %q missing file %s", pk.ID, pk.Path))
			continue
		}
		var spec motionPackSpec
		if err := json.Unmarshal(raw, &spec); err != nil {
			errs = append(errs, fmt.Sprintf("pack %q invalid JSON (%s): %v", pk.ID, pk.Path, err))
			continue
		}
		for _, pe := range validateMotionPackGo(&spec) {
			errs = append(errs, fmt.Sprintf("pack %q: %s", pk.ID, pe))
		}
		for _, c := range spec.Clips {
			if c.Source.Kind == "seed" && !seedIDs[c.Source.SeedID] {
				errs = append(errs, fmt.Sprintf("pack %q clip %q references unknown seedId %q", pk.ID, c.ID, c.Source.SeedID))
			}
		}
	}

	summary := map[string]any{
		"ok":       len(errs) == 0,
		"library":  libPath,
		"version":  doc.Version,
		"stations": len(doc.Stations),
		"packs":    len(doc.Packs),
		"seeds":    len(doc.Seeds),
		"errors":   errs,
	}
	return errs, summary
}

// ── CLI: `studio motion library <list|describe|verify>` ──────────────────────────────────────

func runMotionLibrary(args []string) error {
	const usage = `usage: studio motion library <list|describe|verify> [flags]

  list [--category craft|locomotion|social|carry|idle|hand_layer] [--quality golden|verified|template]
       [--tag TAG] [--offline] [--packs] [--stations] [--library index.json] [--json]
      List curated Golden Motion Seeds (plus starter packs and stations) from docs/motion/library/index.json.

  describe <seedId> [--library index.json] [--json]
      Show full metadata, recommended finish pins, audit settings, capture caveats, and pack snippet for a seed.

  verify [--library index.json] [--json]
      Validate every seed, station, capture guide, and starter pack referenced by the Golden Seed Library.

  Happy-path playbook: docs/motion/AGENT_HAPPY_PATH.md`
	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	repoRoot := findRepoRoot()
	sub := args[0]
	subArgs := args[1:]

	switch sub {
	case "list":
		takes := map[string]bool{
			"--category": true, "-category": true,
			"--quality": true, "-quality": true,
			"--tag": true, "-tag": true,
			"--library": true, "-library": true,
		}
		flags, _ := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion library list", flag.ExitOnError)
		category := fs.String("category", "", "Filter by category")
		quality := fs.String("quality", "", "Filter by quality tier (golden|verified|template)")
		tag := fs.String("tag", "", "Filter by tag")
		offlineOnly := fs.Bool("offline", false, "Only show offline-ready seeds (no GPU/network)")
		showPacks := fs.Bool("packs", false, "Show starter profession packs only")
		showStations := fs.Bool("stations", false, "Show stations only")
		libPath := fs.String("library", defaultSeedLibraryPath(repoRoot), "Path to motion-seed-library/1 index.json")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		doc, err := loadSeedLibrary(*libPath)
		if err != nil {
			return err
		}
		filtered := make([]motionSeedEntry, 0, len(doc.Seeds))
		for _, s := range doc.Seeds {
			if *category != "" && !strings.EqualFold(s.Category, *category) {
				continue
			}
			if *quality != "" && !strings.EqualFold(s.Quality, *quality) {
				continue
			}
			if *offlineOnly && !s.OfflineReady {
				continue
			}
			if *tag != "" {
				found := false
				for _, t := range s.Tags {
					if strings.EqualFold(t, *tag) {
						found = true
						break
					}
				}
				if !found {
					continue
				}
			}
			filtered = append(filtered, s)
		}
		if *asJSON {
			return writeJSON(map[string]any{
				"schema":           doc.Schema,
				"version":          doc.Version,
				"captureGuidePath": doc.CaptureGuidePath,
				"stations":         doc.Stations,
				"packs":            doc.Packs,
				"seeds":            filtered,
			})
		}
		if !*showPacks && !*showStations {
			fmt.Printf("Golden Motion Seed Library v%s (%d matching seed(s)):\n", doc.Version, len(filtered))
			fmt.Printf("  %-36s %-8s %-7s %-10s %-8s %-14s %s\n", "SEED ID", "QUALITY", "OFFLINE", "CATEGORY", "POSTURE", "SOURCE", "STATION")
			for _, s := range filtered {
				off := "gpu/net"
				if s.OfflineReady {
					off = "local"
				}
				st := s.Station
				if st == "" {
					st = "-"
				}
				fmt.Printf("  %-36s %-8s %-7s %-10s %-8s %-14s %s\n", s.ID, s.Quality, off, s.Category, s.Posture, s.Source.Kind, st)
			}
		}
		if *showPacks || (!*showStations && *category == "" && *quality == "" && *tag == "") {
			fmt.Printf("\nStarter Profession Packs (%d):\n", len(doc.Packs))
			for _, pk := range doc.Packs {
				off := "gpu/hybrid"
				if pk.OfflineReady {
					off = "offline-ready"
				}
				fmt.Printf("  %-18s [%-13s %2d clips]  %s\n", pk.ID, off, pk.ClipCount, pk.Path)
			}
		}
		if *showStations || (!*showPacks && *category == "" && *quality == "" && *tag == "") {
			fmt.Printf("\nStations (%d):\n", len(doc.Stations))
			for _, st := range doc.Stations {
				fmt.Printf("  %-20s (workY=%.2fm)  %s\n", st.ID, st.WorkSurfaceHeightM, st.Label)
			}
		}
		return nil

	case "describe":
		takes := map[string]bool{"--library": true, "-library": true}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion library describe", flag.ExitOnError)
		libPath := fs.String("library", defaultSeedLibraryPath(repoRoot), "Path to motion-seed-library/1 index.json")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 {
			return fmt.Errorf("usage: studio motion library describe <seedId> [--json]")
		}
		doc, err := loadSeedLibrary(*libPath)
		if err != nil {
			return err
		}
		var found *motionSeedEntry
		for i := range doc.Seeds {
			if doc.Seeds[i].ID == pos[0] {
				found = &doc.Seeds[i]
				break
			}
		}
		if found == nil {
			return fmt.Errorf("motion library: unknown seed %q (run `studio motion library list`)", pos[0])
		}
		if *asJSON {
			return writeJSON(found)
		}
		fmt.Printf("Seed: %s — %s\n", found.ID, found.Label)
		fmt.Printf("  quality:   %s · category: %s · posture: %s · offlineReady: %v\n", found.Quality, found.Category, found.Posture, found.OfflineReady)
		if found.DurationSec > 0 {
			fmt.Printf("  duration:  %.3fs · loop: %v · hubIn: %s · hubOut: %s\n", found.DurationSec, found.Loop, nonEmptyOrDash(found.HubIn), nonEmptyOrDash(found.HubOut))
		}
		if found.Station != "" {
			fmt.Printf("  station:   %s\n", found.Station)
		}
		if len(found.Props) > 0 {
			fmt.Printf("  props:     %v\n", found.Props)
		}
		fmt.Printf("  source:    kind=%s", found.Source.Kind)
		if found.Source.Path != "" {
			fmt.Printf(" path=%s", found.Source.Path)
		}
		if found.Source.VideoURL != "" {
			fmt.Printf(" videoUrl=%s (%.1fs..%.1fs, %s)", found.Source.VideoURL, found.Source.StartSec, found.Source.EndSec, found.Source.License)
		}
		fmt.Println()
		if found.CaptureNotes != "" {
			fmt.Printf("  notes:     %s\n", found.CaptureNotes)
		}
		if found.RecommendedFinish != nil && len(found.RecommendedFinish.HandPins) > 0 {
			fmt.Println("  recommended handPins:")
			for _, hp := range found.RecommendedFinish.HandPins {
				fmt.Printf("    - %s\n", hp)
			}
		}
		fmt.Printf("  tags:      %s\n", strings.Join(found.Tags, ", "))
		return nil

	case "verify":
		takes := map[string]bool{"--library": true, "-library": true}
		flags, _ := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion library verify", flag.ExitOnError)
		libPath := fs.String("library", defaultSeedLibraryPath(repoRoot), "Path to motion-seed-library/1 index.json")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		errs, summary := verifySeedLibrary(repoRoot, *libPath)
		if *asJSON {
			if err := writeJSON(summary); err != nil {
				return err
			}
		} else {
			if len(errs) == 0 {
				fmt.Printf("OK  Golden Motion Seed Library verified (%v seeds, %v stations, %v packs) -> %s\n",
					summary["seeds"], summary["stations"], summary["packs"], *libPath)
			} else {
				fmt.Printf("FAIL  Golden Motion Seed Library verification failed (%d error(s)):\n", len(errs))
				for _, e := range errs {
					fmt.Printf("  - %s\n", e)
				}
			}
		}
		if len(errs) > 0 {
			return fmt.Errorf("motion library verify: %d error(s)", len(errs))
		}
		return nil

	default:
		return fmt.Errorf("unknown motion library subcommand %q\n\n%s", sub, usage)
	}
}

func nonEmptyOrDash(s string) string {
	if strings.TrimSpace(s) == "" {
		return "-"
	}
	return s
}

// ── CLI: `studio motion build-pack <pack.json>` ──────────────────────────────────────────────

func runMotionBuildPack(args []string) error {
	const usage = `usage: studio motion build-pack <pack.json> --out-dir <dir> [flags]

  Declarative Motion Foundry pack runner: validates a motion-pack/1 manifest, auto-fits prop sockets
  for the target character body, builds clips in topological dependency order with SHA-256 caching,
  runs the shared Clip Finisher + strict humanoid & 6-check prop orientation audit gates, merges
  <packId>.glb + <packId>.marks.json + <packId>.pack-manifest.json, and writes pack-report.json.

  Flags:
    --out-dir DIR                Output directory for pack artifacts, cache, and scoreboard
    --reference-rig char.glb     Fitted skinned Parahuman GLB for proportions, sole & prop grip fitting
    --rig PROFILE                Override pack rig (ue5-core-82|mpfb-123|mpfb-57-fps|mixamo-22)
    --only id1,id2               Build only specified clip IDs (auto-includes transitive dependsOn)
    --force                      Bypass incremental SHA-256 cache and rebuild selected props & clips
    --dry-run                    Validate pack, resolve seeds, and print execution/cache plan only
    --host colab|gpu-lab|local   Remote host override for kimodo / capture clips
    --colab-session NAME         Colab CLI session name for Kimodo when --host colab (default: motion-gpu)
    --colab-host ALIAS           SSH alias for capture when --host colab (default: colab-bake)
    --critique                   Render clean 2x2 critique.mp4 + prompt.md for built clips (and sequences)
    --critique-sequences         Render clean 2x2 critique.mp4 + prompt.md for pack sequences only
    --no-merge                   Skip final multi-clip GLB merge
    --fail-fast                  Stop immediately on the first clip error/audit failure
    --library index.json         Custom motion-seed-library/1 index path
    --json                       Emit structured JSON pack-report/1

  Happy-path playbook: docs/motion/AGENT_HAPPY_PATH.md`
	if len(args) == 0 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}

	takes := map[string]bool{}
	for _, k := range []string{
		"out-dir", "reference-rig", "rig", "only", "host", "colab-host", "colab-session", "library",
	} {
		takes["--"+k], takes["-"+k] = true, true
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("motion build-pack", flag.ExitOnError)

	repoRoot := findRepoRoot()
	outDirFlag := fs.String("out-dir", "", "Output directory")
	refRigFlag := fs.String("reference-rig", "", "Target fitted character GLB")
	rigOverride := fs.String("rig", "", "Optional rig profile override")
	onlyFlag := fs.String("only", "", "Comma-separated clip IDs to build")
	force := fs.Bool("force", false, "Bypass incremental SHA-256 cache")
	dryRun := fs.Bool("dry-run", false, "Print resolved build plan without executing")
	hostOverride := fs.String("host", "", "Optional host override for kimodo/capture clips")
	colabHost := fs.String("colab-host", "colab-bake", "SSH alias when --host colab (capture)")
	colabSession := fs.String("colab-session", "motion-gpu", "Colab CLI session name when --host colab (kimodo)")
	wantCritique := fs.Bool("critique", false, "Render 2x2 critique MP4 + prompt.md for clips & sequences")
	wantCritiqueSeq := fs.Bool("critique-sequences", false, "Render 2x2 critique MP4 + prompt.md for sequences")
	noMerge := fs.Bool("no-merge", false, "Skip final multi-clip GLB merge")
	failFast := fs.Bool("fail-fast", false, "Abort on first clip failure")
	libPath := fs.String("library", defaultSeedLibraryPath(repoRoot), "Golden Seed Library index.json path")
	asJSON := fs.Bool("json", false, "Emit JSON report")
	_ = fs.Parse(flags)

	if len(pos) != 1 {
		return fmt.Errorf("motion build-pack: expected one <pack.json> path\n\n%s", usage)
	}
	report, err := executeMotionBuildPack(motionBuildPackOpts{
		PackPath:        pos[0],
		OutDir:          *outDirFlag,
		ReferenceRig:    *refRigFlag,
		RigOverride:     *rigOverride,
		Only:            *onlyFlag,
		Force:           *force,
		DryRun:          *dryRun,
		HostOverride:    *hostOverride,
		ColabHost:       *colabHost,
		ColabSession:    *colabSession,
		WantCritique:    *wantCritique,
		WantCritiqueSeq: *wantCritiqueSeq,
		NoMerge:         *noMerge,
		FailFast:        *failFast,
		LibraryPath:     *libPath,
		Quiet:           *asJSON,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		if err := writeJSON(report); err != nil {
			return err
		}
	} else {
		printPackBuildReport(report)
	}
	if !report.OK {
		return fmt.Errorf("motion build-pack %q failed (%d error(s))", report.PackID, len(report.Errors))
	}
	return nil
}

type motionBuildPackOpts struct {
	PackPath        string
	OutDir          string
	ReferenceRig    string
	RigOverride     string
	Only            string
	Force           bool
	DryRun          bool
	HostOverride    string
	ColabHost       string
	ColabSession    string
	WantCritique    bool
	WantCritiqueSeq bool
	NoMerge         bool
	FailFast        bool
	LibraryPath     string
	Quiet           bool
	Worker          *nodeworker.Client
}

func executeMotionBuildPack(opts motionBuildPackOpts) (*packBuildReport, error) {
	repoRoot := findRepoRoot()
	if strings.TrimSpace(opts.LibraryPath) == "" {
		opts.LibraryPath = defaultSeedLibraryPath(repoRoot)
	}
	if strings.TrimSpace(opts.ColabHost) == "" {
		opts.ColabHost = "colab-bake"
	}
	if strings.TrimSpace(opts.ColabSession) == "" {
		opts.ColabSession = "motion-gpu"
	}
	outDirFlag := &opts.OutDir
	refRigFlag := &opts.ReferenceRig
	rigOverride := &opts.RigOverride
	onlyFlag := &opts.Only
	force := &opts.Force
	dryRun := &opts.DryRun
	hostOverride := &opts.HostOverride
	colabHost := &opts.ColabHost
	colabSession := &opts.ColabSession
	wantCritique := &opts.WantCritique
	wantCritiqueSeq := &opts.WantCritiqueSeq
	noMerge := &opts.NoMerge
	failFast := &opts.FailFast
	libPath := &opts.LibraryPath
	asJSON := &opts.Quiet

	packAbs, err := filepath.Abs(opts.PackPath)
	if err != nil {
		return nil, err
	}
	rawPack, err := os.ReadFile(packAbs)
	if err != nil {
		return nil, fmt.Errorf("motion build-pack: read %s: %w", packAbs, err)
	}
	var pack motionPackSpec
	if err := json.Unmarshal(rawPack, &pack); err != nil {
		return nil, fmt.Errorf("motion build-pack: parse %s: %w", packAbs, err)
	}
	if valErrs := validateMotionPackGo(&pack); len(valErrs) > 0 {
		return nil, fmt.Errorf("motion build-pack: invalid pack %s:\n  - %s", packAbs, strings.Join(valErrs, "\n  - "))
	}

	outDir := strings.TrimSpace(*outDirFlag)
	if outDir == "" {
		if *dryRun {
			outDir = filepath.Join(repoRoot, "local", "motion-packs", pack.ID)
		} else {
			return nil, fmt.Errorf("motion build-pack: --out-dir DIR is required")
		}
	}
	outAbs, err := filepath.Abs(outDir)
	if err != nil {
		return nil, err
	}

	var refAbs, refHash string
	if strings.TrimSpace(*refRigFlag) != "" {
		refAbs, err = filepath.Abs(strings.TrimSpace(*refRigFlag))
		if err != nil {
			return nil, err
		}
		if _, err := os.Stat(refAbs); err != nil {
			return nil, fmt.Errorf("motion build-pack: --reference-rig %s: %w", refAbs, err)
		}
		refHash, err = sha256File(refAbs)
		if err != nil {
			return nil, err
		}
	}

	rigProfile := pack.Rig
	if rigProfile == "" {
		rigProfile = "ue5-core-82"
	}
	if strings.TrimSpace(*rigOverride) != "" {
		rigProfile = strings.TrimSpace(*rigOverride)
	}
	fps := pack.FPS
	if fps <= 0 {
		fps = 30
	}

	// Load Golden Seed Library if any clip uses kind="seed" (or if index exists)
	var seedByID map[string]motionSeedEntry
	if libDoc, lErr := loadSeedLibrary(*libPath); lErr == nil {
		seedByID = make(map[string]motionSeedEntry, len(libDoc.Seeds))
		for _, s := range libDoc.Seeds {
			seedByID[s.ID] = s
		}
	}

	// Topological sort
	orderedClips, err := topoSortPackClipsGo(pack.Clips)
	if err != nil {
		return nil, fmt.Errorf("motion build-pack: %w", err)
	}

	// Optional `--only` filter with automatic transitive dependency closure
	selectedSet := map[string]bool{}
	if strings.TrimSpace(*onlyFlag) != "" {
		clipMap := make(map[string]motionPackClipSpec, len(orderedClips))
		for _, c := range orderedClips {
			clipMap[c.ID] = c
		}
		var queue []string
		for _, rawID := range strings.Split(*onlyFlag, ",") {
			id := strings.TrimSpace(rawID)
			if id == "" {
				continue
			}
			if _, ok := clipMap[id]; !ok {
				return nil, fmt.Errorf("motion build-pack: --only references unknown clip id %q", id)
			}
			if !selectedSet[id] {
				selectedSet[id] = true
				queue = append(queue, id)
			}
		}
		for len(queue) > 0 {
			cur := queue[0]
			queue = queue[1:]
			for _, dep := range collectPackClipDeps(clipMap[cur]) {
				if !selectedSet[dep] {
					selectedSet[dep] = true
					queue = append(queue, dep)
				}
			}
		}
	} else {
		for _, c := range orderedClips {
			selectedSet[c.ID] = true
		}
	}

	activeClips := make([]motionPackClipSpec, 0, len(orderedClips))
	for _, c := range orderedClips {
		if selectedSet[c.ID] {
			activeClips = append(activeClips, c)
		}
	}

	packDir := filepath.Dir(packAbs)
	startTime := time.Now()
	report := packBuildReport{
		Schema:       "motion-pack-report/1",
		PackID:       pack.ID,
		PackPath:     packAbs,
		OutDir:       outAbs,
		Rig:          rigProfile,
		FPS:          fps,
		ReferenceRig: refAbs,
		DryRun:       *dryRun,
		OK:           true,
	}

	// Expand seeds up front so dry-run & cache keys see exact resolved sources
	expandedClips := make([]motionPackClipSpec, len(activeClips))
	for i, c := range activeClips {
		ec, err := expandPackClipSeed(c, seedByID, packDir, repoRoot)
		if err != nil {
			return nil, fmt.Errorf("motion build-pack: clip %q: %w", c.ID, err)
		}
		expandedClips[i] = ec
	}

	// Determine which props are needed
	neededProps := map[string]bool{}
	for _, c := range expandedClips {
		for _, pk := range c.Props {
			neededProps[pk] = true
		}
	}
	for _, seq := range pack.Sequences {
		for _, pk := range seq.Props {
			neededProps[pk] = true
		}
	}
	var propKeys []string
	for k := range neededProps {
		propKeys = append(propKeys, k)
	}
	sort.Strings(propKeys)

	// Dry-run mode: print resolved DAG, props, and cache status without running any tools
	if *dryRun {
		propHashes := map[string]string{}
		for _, pk := range propKeys {
			ps := pack.Props[pk]
			wrPath := filepath.Join(outAbs, "props", pk+".weapon-rig.json")
			if ps.WeaponRig != "" && ps.WeaponRig != "auto" {
				wrPath = resolvePathRelOrRepo(ps.WeaponRig, packDir, repoRoot)
			}
			cacheKey := computePropCacheKey(pk, ps, refHash, rigProfile, packDir, repoRoot)
			cached := !*force && checkCacheFile(wrPath, filepath.Join(outAbs, "props", pk+".sha256"), cacheKey)
			propHashes[pk] = cacheKey
			report.Props = append(report.Props, packPropReport{
				Key:           pk,
				Hand:          ps.Hand,
				Preset:        ps.Preset,
				Glb:           ps.Glb,
				WeaponRigPath: wrPath,
				Cached:        cached,
			})
		}
		clipKeys := map[string]string{}
		for _, c := range expandedClips {
			stationRes := resolveClipStation(&pack, &c, packDir, repoRoot)
			ck := computeClipCacheKey(&c, stationRes, rigProfile, fps, refHash, propHashes, clipKeys, packDir, repoRoot)
			clipKeys[c.ID] = ck
			clipDir := filepath.Join(outAbs, "clips", c.ID)
			cached := !*force && checkCacheFile(filepath.Join(clipDir, "final.glb"), filepath.Join(clipDir, "cache.sha256"), ck)
			status := "PLANNED"
			if cached {
				status = "CACHED"
			}
			report.Clips = append(report.Clips, packClipReport{
				ID:         c.ID,
				Name:       c.Name,
				SourceKind: c.Source.Kind,
				SeedID:     c.Source.SeedID,
				Status:     status,
				OK:         true,
				Cached:     cached,
				CacheKey:   ck[:12],
				GlbPath:    filepath.Join(clipDir, "final.glb"),
			})
		}
		report.ElapsedSec = round2(time.Since(startTime).Seconds())
		return &report, nil
	}

	// Real execution
	if err := os.MkdirAll(filepath.Join(outAbs, "props"), 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(outAbs, "clips"), 0o755); err != nil {
		return nil, err
	}

	worker := opts.Worker
	if worker == nil {
		worker = nodeworker.New(repoRoot)
		defer func() { _ = worker.Close() }()
	}

	// Step 1: Resolve / auto-fit prop weapon-rigs
	propRigPath := map[string]string{}
	propRigHash := map[string]string{}
	for _, pk := range propKeys {
		ps := pack.Props[pk]
		if ps.WeaponRig != "" && ps.WeaponRig != "auto" {
			abs := resolvePathRelOrRepo(ps.WeaponRig, packDir, repoRoot)
			h, err := sha256File(abs)
			if err != nil {
				return nil, fmt.Errorf("motion build-pack: prop %q weaponRig %s: %w", pk, abs, err)
			}
			propRigPath[pk] = abs
			propRigHash[pk] = h
			report.Props = append(report.Props, packPropReport{
				Key: pk, Hand: ps.Hand, Preset: ps.Preset, Glb: ps.Glb,
				WeaponRigPath: abs, Cached: true,
			})
			continue
		}

		wrOut := filepath.Join(outAbs, "props", pk+".weapon-rig.json")
		shaPath := filepath.Join(outAbs, "props", pk+".sha256")
		metaPath := filepath.Join(outAbs, "props", pk+".grip-meta.json")
		cacheKey := computePropCacheKey(pk, ps, refHash, rigProfile, packDir, repoRoot)

		if !*force && checkCacheFile(wrOut, shaPath, cacheKey) {
			h, _ := sha256File(wrOut)
			propRigPath[pk] = wrOut
			propRigHash[pk] = h
			pr := packPropReport{
				Key: pk, Hand: ps.Hand, Preset: ps.Preset, Glb: ps.Glb,
				WeaponRigPath: wrOut, Cached: true,
			}
			if rawMeta, err := os.ReadFile(metaPath); err == nil {
				var m map[string]any
				if json.Unmarshal(rawMeta, &m) == nil {
					pr.FitScore = jsonFloat(m["score"])
					pr.TouchingCount = int(jsonFloat(m["touchingCount"]))
					pr.MaxPenetrationMm = jsonFloat(m["maxPenetrationMm"])
				}
			}
			report.Props = append(report.Props, pr)
			continue
		}

		params := map[string]any{
			"hand":         ps.Hand,
			"surfaceFit":   true,
			"flip":         ps.Flip,
			"flipEdge":     ps.FlipEdge,
			"rollDeg":      ps.Roll,
			"pitchDeg":     ps.Pitch,
			"slideM":       ps.Slide,
			"depthM":       ps.Depth,
			"rig":          rigProfile,
			"outWeaponRig": wrOut,
		}
		if ps.Glb != "" {
			params["weaponGlb"] = resolvePathRelOrRepo(ps.Glb, packDir, repoRoot)
		} else if ps.Preset != "" {
			params["prop"] = ps.Preset
		}
		if ps.Recipe != "" {
			params["recipe"] = ps.Recipe
		}
		if refAbs != "" {
			params["rigGlb"] = refAbs
		}
		if ps.Stop != "" {
			params["stop"] = ps.Stop
		}
		if ps.Length > 0 {
			params["lengthM"] = ps.Length
		}
		if len(ps.Pick) == 3 {
			params["pick"] = ps.Pick
		}
		if ps.HandleAxis != "" {
			if v, err := parseAxisShorthandGo(ps.HandleAxis); err == nil {
				params["handleAxis"] = v
			}
		}
		if ps.MuzzleAxis != "" {
			if v, err := parseAxisShorthandGo(ps.MuzzleAxis); err == nil {
				params["muzzleAxis"] = v
			}
		}
		ctxG, cancelG := context.WithTimeout(context.Background(), 120*time.Second)
		var gOut map[string]any
		err := worker.Call(ctxG, "motion.grip", params, &gOut)
		cancelG()
		if err != nil {
			return nil, fmt.Errorf("motion build-pack: auto-fit prop %q failed: %w", pk, err)
		}
		_ = os.WriteFile(shaPath, []byte(cacheKey+"\n"), 0o644)
		metaBytes, _ := json.MarshalIndent(map[string]any{
			"score":            jsonFloat(gOut["score"]),
			"touchingCount":    int(jsonFloat(gOut["touchingCount"])),
			"maxPenetrationMm": jsonFloat(gOut["maxPenetrationMm"]),
		}, "", "  ")
		_ = os.WriteFile(metaPath, metaBytes, 0o644)

		h, _ := sha256File(wrOut)
		propRigPath[pk] = wrOut
		propRigHash[pk] = h
		report.Props = append(report.Props, packPropReport{
			Key:              pk,
			Hand:             ps.Hand,
			Preset:           ps.Preset,
			Glb:              ps.Glb,
			WeaponRigPath:    wrOut,
			Cached:           false,
			FitScore:         jsonFloat(gOut["score"]),
			TouchingCount:    int(jsonFloat(gOut["touchingCount"])),
			MaxPenetrationMm: jsonFloat(gOut["maxPenetrationMm"]),
		})
	}

	// Step 2: Execute clips in topological order
	builtGlbByID := map[string]string{}
	clipKeyByID := map[string]string{}

	for _, c := range expandedClips {
		clipStart := time.Now()
		clipDir := filepath.Join(outAbs, "clips", c.ID)
		if err := os.MkdirAll(clipDir, 0o755); err != nil {
			return nil, err
		}
		finalGlb := filepath.Join(clipDir, "final.glb")
		finalMarks := filepath.Join(clipDir, "final.marks.json")
		auditPath := filepath.Join(clipDir, "audit.json")
		shaPath := filepath.Join(clipDir, "cache.sha256")

		stationRes := resolveClipStation(&pack, &c, packDir, repoRoot)
		cacheKey := computeClipCacheKey(&c, stationRes, rigProfile, fps, refHash, propRigHash, clipKeyByID, packDir, repoRoot)
		clipKeyByID[c.ID] = cacheKey

		cr := packClipReport{
			ID:         c.ID,
			Name:       c.Name,
			SourceKind: c.Source.Kind,
			SeedID:     c.Source.SeedID,
			CacheKey:   cacheKey[:12],
			GlbPath:    finalGlb,
		}

		// Incremental cache hit check
		if !*force && checkCacheFile(finalGlb, shaPath, cacheKey) {
			if rawAudit, err := os.ReadFile(auditPath); err == nil {
				var auditDoc map[string]any
				if json.Unmarshal(rawAudit, &auditDoc) == nil {
					populateClipReportFromAudit(&cr, auditDoc, &c)
					cr.Cached = true
					if cr.OK {
						cr.Status = "CACHED"
					}
					if _, stErr := os.Stat(finalMarks); stErr == nil {
						cr.MarksPath = finalMarks
					}
					cr.ElapsedSec = round2(time.Since(clipStart).Seconds())
					builtGlbByID[c.ID] = finalGlb

					if *wantCritique {
						if cd, cErr := renderPackClipCritique(&pack, &c, finalGlb, outAbs, refAbs, stationRes, propRigPath, *asJSON); cErr == nil {
							cr.CritiqueDir = cd
						} else {
							cr.Issues = append(cr.Issues, "critique render failed: "+cErr.Error())
						}
					}
					report.Clips = append(report.Clips, cr)
					continue
				}
			}
		}

		// Stage A: Source -> raw.glb
		rawGlb := filepath.Join(clipDir, "raw.glb")
		if err := buildPackClipSource(worker, &c, rawGlb, clipDir, outAbs, packDir, repoRoot, rigProfile, fps, refAbs, stationRes, *hostOverride, *colabHost, *colabSession, builtGlbByID); err != nil {
			cr.Status = "FAIL"
			cr.OK = false
			cr.Error = err.Error()
			cr.ElapsedSec = round2(time.Since(clipStart).Seconds())
			report.Clips = append(report.Clips, cr)
			report.OK = false
			report.Errors = append(report.Errors, fmt.Sprintf("clip %s: %v", c.ID, err))
			if *failFast {
				break
			}
			continue
		}

		// Stage B: Shared Clip Finisher -> finished.glb
		finishedGlb := filepath.Join(clipDir, "finished.glb")
		if shouldRunFinish(&c) {
			if err := runPackClipFinish(worker, &c, rawGlb, finishedGlb, rigProfile, fps, refAbs, stationRes, propRigPath); err != nil {
				cr.Status = "FAIL"
				cr.OK = false
				cr.Error = "finish: " + err.Error()
				cr.ElapsedSec = round2(time.Since(clipStart).Seconds())
				report.Clips = append(report.Clips, cr)
				report.OK = false
				report.Errors = append(report.Errors, fmt.Sprintf("clip %s finish: %v", c.ID, err))
				if *failFast {
					break
				}
				continue
			}
		} else {
			if err := copyFile(rawGlb, finishedGlb); err != nil {
				return nil, err
			}
			_ = copyFileIfExists(strings.TrimSuffix(rawGlb, ".glb")+".marks.json", strings.TrimSuffix(finishedGlb, ".glb")+".marks.json")
		}

		// Stage C: Optional hand-layer/1 overlays -> final.glb
		if len(c.HandLayers) > 0 {
			curIn := finishedGlb
			for idx, hl := range c.HandLayers {
				layerAbs := resolvePathRelOrRepo(hl.Path, packDir, repoRoot)
				nextOut := filepath.Join(clipDir, fmt.Sprintf("hands_%d.glb", idx))
				if idx == len(c.HandLayers)-1 {
					nextOut = finalGlb
				}
				ctxH, cancelH := context.WithTimeout(context.Background(), 90*time.Second)
				var hOut map[string]any
				hErr := worker.Call(ctxH, "motion.hands", map[string]any{
					"inGlb": curIn,
					"clip":  c.Name,
					"layer": layerAbs,
					"out":   nextOut,
					"as":    hl.As,
				}, &hOut)
				cancelH()
				if hErr != nil {
					cr.Status = "FAIL"
					cr.OK = false
					cr.Error = fmt.Sprintf("handLayer %s: %v", hl.Path, hErr)
					break
				}
				curIn = nextOut
			}
			if cr.Error != "" {
				cr.ElapsedSec = round2(time.Since(clipStart).Seconds())
				report.Clips = append(report.Clips, cr)
				report.OK = false
				report.Errors = append(report.Errors, fmt.Sprintf("clip %s: %s", c.ID, cr.Error))
				if *failFast {
					break
				}
				continue
			}
			_ = copyFileIfExists(strings.TrimSuffix(finishedGlb, ".glb")+".marks.json", finalMarks)
		} else {
			if err := copyFile(finishedGlb, finalGlb); err != nil {
				return nil, err
			}
			_ = copyFileIfExists(strings.TrimSuffix(finishedGlb, ".glb")+".marks.json", finalMarks)
		}
		if _, stErr := os.Stat(finalMarks); stErr == nil {
			cr.MarksPath = finalMarks
		}

		// Stage D: Automated Strict Humanoid + 6-Check Prop Orientation Audit
		auditDoc, aErr := runPackClipAudit(worker, &c, finalGlb, rigProfile, fps, refAbs, stationRes, propRigPath)
		if aErr != nil {
			cr.Status = "FAIL"
			cr.OK = false
			cr.Error = "audit: " + aErr.Error()
			cr.ElapsedSec = round2(time.Since(clipStart).Seconds())
			report.Clips = append(report.Clips, cr)
			report.OK = false
			report.Errors = append(report.Errors, fmt.Sprintf("clip %s audit: %v", c.ID, aErr))
			if *failFast {
				break
			}
			continue
		}
		if ab, err := json.MarshalIndent(auditDoc, "", "  "); err == nil {
			_ = os.WriteFile(auditPath, append(ab, '\n'), 0o644)
		}
		populateClipReportFromAudit(&cr, auditDoc, &c)
		if cr.OK {
			_ = os.WriteFile(shaPath, []byte(cacheKey+"\n"), 0o644)
			builtGlbByID[c.ID] = finalGlb
		} else {
			report.OK = false
			report.Errors = append(report.Errors, fmt.Sprintf("clip %s failed audit (%d errors)", c.ID, cr.ErrorCount))
		}

		// Optional per-clip 2x2 critique render
		if *wantCritique && cr.OK {
			if cd, cErr := renderPackClipCritique(&pack, &c, finalGlb, outAbs, refAbs, stationRes, propRigPath, *asJSON); cErr == nil {
				cr.CritiqueDir = cd
			} else {
				cr.Issues = append(cr.Issues, "critique render failed: "+cErr.Error())
			}
		}

		cr.ElapsedSec = round2(time.Since(clipStart).Seconds())
		report.Clips = append(report.Clips, cr)
		if !cr.OK && *failFast {
			break
		}
	}

	// Step 3: Multi-clip merge (<packId>.glb + <packId>.marks.json)
	var mergeInputs []string
	for _, orig := range pack.Clips {
		p := filepath.Join(outAbs, "clips", orig.ID, "final.glb")
		if _, err := os.Stat(p); err == nil {
			mergeInputs = append(mergeInputs, p+"="+orig.Name)
		}
	}
	if !*noMerge && len(mergeInputs) > 0 {
		mergedGlb := filepath.Join(outAbs, pack.ID+".glb")
		mParams := map[string]any{
			"inputs": mergeInputs,
			"out":    mergedGlb,
			"rig":    rigProfile,
			"fps":    fps,
		}
		if refAbs != "" {
			mParams["referenceRig"] = refAbs
		}
		ctxM, cancelM := context.WithTimeout(context.Background(), 180*time.Second)
		var mOut map[string]any
		mErr := worker.Call(ctxM, "motion.merge", mParams, &mOut)
		cancelM()
		if mErr != nil {
			report.OK = false
			report.Errors = append(report.Errors, "merge: "+mErr.Error())
		} else {
			report.MergedGlb = mergedGlb
			marksCand := strings.TrimSuffix(mergedGlb, ".glb") + ".marks.json"
			if _, err := os.Stat(marksCand); err == nil {
				report.MergedMarks = marksCand
			}
		}
	}

	// Step 4: Materialize pack sequences + optional sequence critique videos
	if len(pack.Sequences) > 0 && report.MergedGlb != "" {
		seqDir := filepath.Join(outAbs, "sequences")
		_ = os.MkdirAll(seqDir, 0o755)
		for _, seq := range pack.Sequences {
			st := seq.Station
			if st == "" {
				st = pack.Station
			}
			seqDoc := map[string]any{
				"schema":   "motion-sequence/1",
				"name":     seq.Name,
				"glb":      report.MergedGlb,
				"fps":      fps,
				"segments": seq.Segments,
			}
			if st != "" && st != "none" {
				if _, err := os.Stat(resolvePathRelOrRepo(st, packDir, repoRoot)); err == nil {
					seqDoc["stationPath"] = resolvePathRelOrRepo(st, packDir, repoRoot)
				} else {
					seqDoc["stationId"] = st
				}
			}
			seqFile := filepath.Join(seqDir, seq.ID+".sequence.json")
			if sb, err := json.MarshalIndent(seqDoc, "", "  "); err == nil {
				_ = os.WriteFile(seqFile, append(sb, '\n'), 0o644)
			}
			sr := packSequenceReport{ID: seq.ID, Name: seq.Name, SequencePath: seqFile}
			if (*wantCritique || *wantCritiqueSeq) && report.OK {
				critSeqDir := filepath.Join(outAbs, "critique", "seq_"+seq.ID)
				cArgs := []string{report.MergedGlb, "--sequence", seqFile, "--out-dir", critSeqDir, "--video", "--views", "quad-2x2"}
				if refAbs != "" {
					cArgs = append(cArgs, "--character-glb", refAbs)
				}
				if st != "" && st != "none" {
					cArgs = append(cArgs, "--station", resolveStationArg(st, packDir, repoRoot))
				}
				if rKey := seq.Props["R"]; rKey != "" {
					ps := pack.Props[rKey]
					if ps.Glb != "" {
						cArgs = append(cArgs, "--prop", resolvePathRelOrRepo(ps.Glb, packDir, repoRoot))
					} else if ps.Preset != "" {
						cArgs = append(cArgs, "--prop", ps.Preset)
					}
					if wr := propRigPath[rKey]; wr != "" {
						cArgs = append(cArgs, "--weapon-rig", wr)
					}
				}
				if lKey := seq.Props["L"]; lKey != "" {
					ps := pack.Props[lKey]
					if ps.Glb != "" {
						cArgs = append(cArgs, "--prop-l", resolvePathRelOrRepo(ps.Glb, packDir, repoRoot))
					} else if ps.Preset != "" {
						cArgs = append(cArgs, "--prop-l", ps.Preset)
					}
					if wr := propRigPath[lKey]; wr != "" {
						cArgs = append(cArgs, "--weapon-rig-l", wr)
					}
				}
				if *asJSON {
					cArgs = append(cArgs, "--quiet")
				}
				if err := runMotionCritique(cArgs); err == nil {
					sr.CritiqueDir = critSeqDir
				} else {
					report.Errors = append(report.Errors, fmt.Sprintf("sequence %s critique: %v", seq.ID, err))
				}
			}
			report.Sequences = append(report.Sequences, sr)
		}
	}

	// Step 5: Write engine handoff manifest + scoreboard report
	manifestPath := filepath.Join(outAbs, pack.ID+".pack-manifest.json")
	manifestDoc := map[string]any{
		"schema":       "motion-pack-manifest/1",
		"packId":       pack.ID,
		"version":      pack.Version,
		"rig":          rigProfile,
		"fps":          fps,
		"station":      pack.Station,
		"glb":          report.MergedGlb,
		"marks":        report.MergedMarks,
		"referenceRig": refAbs,
		"props":        report.Props,
		"clips":        report.Clips,
		"sequences":    report.Sequences,
	}
	if mb, err := json.MarshalIndent(manifestDoc, "", "  "); err == nil {
		_ = os.WriteFile(manifestPath, append(mb, '\n'), 0o644)
		report.ManifestPath = manifestPath
	}

	report.ElapsedSec = round2(time.Since(startTime).Seconds())
	reportPath := filepath.Join(outAbs, "pack-report.json")
	if rb, err := json.MarshalIndent(report, "", "  "); err == nil {
		_ = os.WriteFile(reportPath, append(rb, '\n'), 0o644)
	}
	return &report, nil
}

// ── Internal Build-Pack Helpers ──────────────────────────────────────────────────────────────

func expandPackClipSeed(c motionPackClipSpec, seedByID map[string]motionSeedEntry, packDir, repoRoot string) (motionPackClipSpec, error) {
	if c.Source.Kind != "seed" {
		return c, nil
	}
	if seedByID == nil {
		return c, fmt.Errorf("seedId %q requested but seed library index could not be loaded", c.Source.SeedID)
	}
	seed, ok := seedByID[c.Source.SeedID]
	if !ok {
		return c, fmt.Errorf("unknown seedId %q in Golden Seed Library", c.Source.SeedID)
	}

	out := c
	src := c.Source
	switch seed.Source.Kind {
	case "spec":
		out.Source = motionPackClipSource{
			Kind:              "spec",
			SeedID:            seed.ID,
			Path:              seed.Source.Path,
			Strict:            src.Strict,
			KeepDigitsNeutral: src.KeepDigitsNeutral,
			SeatHeightM:       src.SeatHeightM,
		}
	case "kimodo":
		out.Source = motionPackClipSource{
			Kind:              "kimodo",
			SeedID:            seed.ID,
			Choreo:            seed.Source.Path,
			Model:             src.Model,
			Seeds:             src.Seeds,
			Host:              src.Host,
			IngestDir:         src.IngestDir,
			StartPoseFromClip: src.StartPoseFromClip,
			StartPoseTimeSec:  src.StartPoseTimeSec,
			EndPoseFromClip:   src.EndPoseFromClip,
			EndPoseTimeSec:    src.EndPoseTimeSec,
		}
	case "capture_recipe":
		out.Source = motionPackClipSource{
			Kind:         "capture",
			SeedID:       seed.ID,
			Video:        seed.Source.Path,
			VideoURL:     seed.Source.VideoURL,
			FromSmplNpz:  src.FromSmplNpz,
			IngestDir:    src.IngestDir,
			StartSec:     seed.Source.StartSec,
			EndSec:       seed.Source.EndSec,
			StaticCam:    seed.Source.StaticCam,
			SmoothHz:     seed.Source.SmoothHz,
			AlignFacing:  seed.Source.AlignFacing,
			YawOffsetDeg: seed.Source.YawOffsetDeg,
			Host:         src.Host,
		}
	case "glb":
		out.Source = motionPackClipSource{
			Kind:      "glb",
			SeedID:    seed.ID,
			Path:      seed.Source.Path,
			Clip:      src.Clip,
			Canonical: src.Canonical,
			HandPose:  src.HandPose,
		}
	default:
		return c, fmt.Errorf("seed %q has source kind %q which cannot be used as a base clip source", seed.ID, seed.Source.Kind)
	}

	// Merge recommendedFinish & recommendedAudit as defaults when clip omits them
	if out.Finish == nil && seed.RecommendedFinish != nil {
		cp := *seed.RecommendedFinish
		out.Finish = &cp
	}
	if out.Audit == nil && seed.RecommendedAudit != nil {
		cp := *seed.RecommendedAudit
		out.Audit = &cp
	}
	if out.Station == nil && seed.Station != "" {
		st := seed.Station
		out.Station = &st
	}
	return out, nil
}

func resolveClipStation(pack *motionPackSpec, c *motionPackClipSpec, packDir, repoRoot string) string {
	st := pack.Station
	if c.Station != nil {
		st = strings.TrimSpace(*c.Station)
	}
	if st == "" || strings.EqualFold(st, "none") {
		return ""
	}
	return resolveStationArg(st, packDir, repoRoot)
}

func resolveStationArg(st, packDir, repoRoot string) string {
	if builtinStationSpecMap(st) != nil {
		return st
	}
	return resolvePathRelOrRepo(st, packDir, repoRoot)
}

func shouldRunFinish(c *motionPackClipSpec) bool {
	if c.Finish != nil && c.Finish.Enabled != nil {
		return *c.Finish.Enabled
	}
	return c.Finish != nil || len(c.Props) > 0
}

func buildPackClipSource(
	worker *nodeworker.Client,
	c *motionPackClipSpec,
	rawGlb, clipDir, outAbs, packDir, repoRoot, rigProfile string,
	fps float64,
	refAbs, stationRes, hostOverride, colabHost, colabSession string,
	builtGlbByID map[string]string,
) error {
	switch c.Source.Kind {
	case "spec":
		specAbs := resolvePathRelOrRepo(c.Source.Path, packDir, repoRoot)
		specDoc, err := readMotionSpec(specAbs)
		if err != nil {
			return err
		}
		params := map[string]any{
			"spec":              specDoc,
			"specPath":          specAbs,
			"out":               rawGlb,
			"skeletonOnly":      true,
			"rig":               rigProfile,
			"strict":            c.Source.Strict,
			"diagnostics":       false,
			"keepDigitsNeutral": c.Source.KeepDigitsNeutral,
		}
		if refAbs != "" {
			params["referenceRig"] = refAbs
		}
		seatH := c.Source.SeatHeightM
		if seatH <= 0 {
			seatH = c.SeatHeightM
		}
		if seatH > 0 {
			params["seatHeightM"] = seatH
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		var out motionRunOutput
		err = worker.Call(ctx, "motion.bake", params, &out)
		cancel()
		if err != nil {
			return err
		}
		if !out.Report.OK {
			return fmt.Errorf("spec %s failed bake: %s", specAbs, strings.Join(out.Report.Errors, "; "))
		}
		return nil

	case "glb":
		inAbs := resolvePathRelOrRepo(c.Source.Path, packDir, repoRoot)
		params := map[string]any{
			"inGlb":      inAbs,
			"out":        rawGlb,
			"rig":        rigProfile,
			"targetRig":  rigProfile,
			"fps":        fps,
			"writeMarks": true,
		}
		if c.Source.Clip != "" {
			params["clip"] = c.Source.Clip
		}
		if c.Source.Canonical == nil || *c.Source.Canonical {
			params["canonical"] = true
		}
		if c.Source.HandPose != "" {
			params["handMode"] = c.Source.HandPose
		}
		if refAbs != "" {
			params["referenceRig"] = refAbs
		}
		if stationRes != "" {
			params["stationPath"] = stationRes
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		var out map[string]any
		err := worker.Call(ctx, "motion.retarget", params, &out)
		cancel()
		return err

	case "capture":
		capArgs := []string{
			"--out", rawGlb,
			"--work-dir", filepath.Join(clipDir, "capture"),
			"--rig", rigProfile,
			"--fps", fmtNum(fps),
			"--clip-name", c.Name,
		}
		if refAbs != "" {
			capArgs = append(capArgs, "--reference-rig", refAbs)
		}
		if stationRes != "" {
			capArgs = append(capArgs, "--station", stationRes)
		}
		host := c.Source.Host
		if hostOverride != "" {
			host = hostOverride
		}
		if host != "" {
			capArgs = append(capArgs, "--host", host)
		}
		if colabHost != "" {
			capArgs = append(capArgs, "--colab-host", colabHost)
		}
		if c.Source.StartSec > 0 {
			capArgs = append(capArgs, "--start", fmtNum(c.Source.StartSec))
		}
		if c.Source.EndSec > c.Source.StartSec {
			capArgs = append(capArgs, "--end", fmtNum(c.Source.EndSec))
		}
		if c.Source.StaticCam != nil && !*c.Source.StaticCam {
			capArgs = append(capArgs, "--static-cam=false")
		}
		if c.Source.SmoothHz != nil {
			capArgs = append(capArgs, "--smooth-hz", fmtNum(*c.Source.SmoothHz))
		}
		if c.Source.AlignFacing != "" {
			capArgs = append(capArgs, "--align-facing", c.Source.AlignFacing)
		}
		if c.Source.YawOffsetDeg != 0 {
			capArgs = append(capArgs, "--yaw-offset", fmtNum(c.Source.YawOffsetDeg))
		}
		if c.Source.GroundClearanceM != nil {
			capArgs = append(capArgs, "--ground-clearance", fmtNum(*c.Source.GroundClearanceM))
		}
		if c.Source.CenterMode != "" {
			capArgs = append(capArgs, "--center-mode", c.Source.CenterMode)
		}
		switch {
		case c.Source.IngestDir != "":
			capArgs = append(capArgs, "--ingest-result", resolvePathRelOrRepo(c.Source.IngestDir, packDir, repoRoot))
		case c.Source.FromSmplNpz != "":
			capArgs = append(capArgs, "--from-smpl-npz", resolvePathRelOrRepo(c.Source.FromSmplNpz, packDir, repoRoot))
		case c.Source.Video != "":
			capArgs = append(capArgs, resolvePathRelOrRepo(c.Source.Video, packDir, repoRoot))
		case c.Source.VideoURL != "":
			vidFile, err := downloadCachedVideo(c.Source.VideoURL, filepath.Join(outAbs, "downloads"))
			if err != nil {
				return err
			}
			capArgs = append(capArgs, vidFile)
		}
		return runMotionCapture(capArgs)

	case "kimodo":
		choreoAbs := resolvePathRelOrRepo(c.Source.Choreo, packDir, repoRoot)
		effectiveChoreo := choreoAbs
		if c.Source.StartPoseFromClip != "" || c.Source.EndPoseFromClip != "" {
			rawC, err := os.ReadFile(choreoAbs)
			if err != nil {
				return err
			}
			var doc map[string]any
			if err := json.Unmarshal(rawC, &doc); err != nil {
				return err
			}
			if c.Source.StartPoseFromClip != "" {
				depGlb := builtGlbByID[c.Source.StartPoseFromClip]
				if depGlb == "" {
					return fmt.Errorf("startPoseFromClip %q has not been built", c.Source.StartPoseFromClip)
				}
				tSec := 0.0
				if c.Source.StartPoseTimeSec != nil {
					tSec = *c.Source.StartPoseTimeSec
				}
				doc["startPoseFrom"] = map[string]any{"path": depGlb, "timeSec": tSec}
			}
			if c.Source.EndPoseFromClip != "" {
				depGlb := builtGlbByID[c.Source.EndPoseFromClip]
				if depGlb == "" {
					return fmt.Errorf("endPoseFromClip %q has not been built", c.Source.EndPoseFromClip)
				}
				tSec := 0.0
				if c.Source.EndPoseTimeSec != nil {
					tSec = *c.Source.EndPoseTimeSec
				}
				doc["endPoseFrom"] = map[string]any{"path": depGlb, "timeSec": tSec}
			}
			effectiveChoreo = filepath.Join(clipDir, "choreo.resolved.json")
			b, _ := json.MarshalIndent(doc, "", "  ")
			if err := os.WriteFile(effectiveChoreo, append(b, '\n'), 0o644); err != nil {
				return err
			}
		}
		genArgs := []string{
			effectiveChoreo,
			"--out", rawGlb,
			"--out-dir", filepath.Join(clipDir, "kimodo"),
			"--rig", rigProfile,
			"--fps", strconv.Itoa(int(fps)),
		}
		if refAbs != "" {
			genArgs = append(genArgs, "--reference-rig", refAbs)
		}
		if stationRes != "" {
			genArgs = append(genArgs, "--station", stationRes)
		}
		if c.Source.Model != "" {
			genArgs = append(genArgs, "--model", c.Source.Model)
		}
		if len(c.Source.Seeds) > 0 {
			ss := make([]string, len(c.Source.Seeds))
			for i, n := range c.Source.Seeds {
				ss[i] = strconv.Itoa(n)
			}
			genArgs = append(genArgs, "--seeds", strings.Join(ss, ","))
		}
		host := c.Source.Host
		if hostOverride != "" {
			host = hostOverride
		}
		if host != "" {
			genArgs = append(genArgs, "--host", host)
		}
		if strings.EqualFold(host, "colab") && colabSession != "" {
			genArgs = append(genArgs, "--colab-session", colabSession)
		}
		if c.Source.IngestDir != "" {
			genArgs = append(genArgs, "--ingest-result", resolvePathRelOrRepo(c.Source.IngestDir, packDir, repoRoot))
		}
		return runMotionGenerate(genArgs)
	}
	return fmt.Errorf("unsupported source kind %q", c.Source.Kind)
}

func runPackClipFinish(
	worker *nodeworker.Client,
	c *motionPackClipSpec,
	inGlb, outGlb, rigProfile string,
	fps float64,
	refAbs, stationRes string,
	propRigPath map[string]string,
) error {
	fin := c.Finish
	if fin == nil {
		fin = &motionPackFinishSpec{}
	}
	loop := fin.Loop != nil && *fin.Loop
	upperBody := fin.UpperBody != nil && *fin.UpperBody
	pinFeet := !upperBody
	if fin.PinFeet != nil {
		pinFeet = *fin.PinFeet
	}
	loopTravel := fin.LoopTravel
	if loopTravel == "" {
		loopTravel = "auto"
	}
	params := map[string]any{
		"inGlb":            inGlb,
		"out":              outGlb,
		"rename":           c.Name,
		"rig":              rigProfile,
		"fps":              fps,
		"loop":             loop,
		"loopTravelMode":   loopTravel,
		"pinFeet":          pinFeet,
		"useMarksContacts": fin.UseMarksContacts != nil && *fin.UseMarksContacts,
		"hubSnapFingers":   fin.HubSnapFingers != nil && *fin.HubSnapFingers,
		"hubSnapLegs":      fin.HubSnapLegs != nil && *fin.HubSnapLegs,
		"upperBody":        upperBody,
	}
	if fin.LoopBlendSec > 0 {
		params["loopBlendSec"] = fin.LoopBlendSec
	}
	if fin.HubIn != "" {
		params["hubIn"] = fin.HubIn
	}
	if fin.HubOut != "" {
		params["hubOut"] = fin.HubOut
	}
	if fin.HubBlendSec > 0 {
		params["hubBlendSec"] = fin.HubBlendSec
	}
	if fin.LegStretch > 0 {
		params["legStretch"] = fin.LegStretch
	}
	if len(fin.RootOffset) == 3 {
		params["rootOffset"] = fmt.Sprintf("%s,%s,%s", fmtNum(fin.RootOffset[0]), fmtNum(fin.RootOffset[1]), fmtNum(fin.RootOffset[2]))
	}
	if len(fin.HandPins) > 0 {
		params["handPins"] = fin.HandPins
	}
	if fin.TwoHandLock != "" {
		params["twoHandLock"] = fin.TwoHandLock
	}
	if fin.PropCarry != "" {
		params["propCarry"] = fin.PropCarry
	}
	if refAbs != "" {
		params["referenceRig"] = refAbs
	}
	if stationRes != "" {
		params["stationPath"] = stationRes
	}
	rawMarks := strings.TrimSuffix(inGlb, ".glb") + ".marks.json"
	if _, err := os.Stat(rawMarks); err == nil {
		params["marksPath"] = rawMarks
	}

	lockFingers := fin.LockPropFingers == nil || *fin.LockPropFingers
	if rKey := c.Props["R"]; rKey != "" {
		if wr := propRigPath[rKey]; wr != "" {
			params["weaponRigPath"] = wr
			if lockFingers {
				params["fingerRigPath"] = wr
			}
		}
	}
	if lKey := c.Props["L"]; lKey != "" {
		if wr := propRigPath[lKey]; wr != "" {
			params["weaponRigLPath"] = wr
			if lockFingers {
				params["fingerRigLPath"] = wr
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	var out map[string]any
	err := worker.Call(ctx, "motion.finish", params, &out)
	cancel()
	return err
}

func runPackClipAudit(
	worker *nodeworker.Client,
	c *motionPackClipSpec,
	glbPath, rigProfile string,
	fps float64,
	refAbs, stationRes string,
	propRigPath map[string]string,
) (map[string]any, error) {
	aud := c.Audit
	if aud == nil {
		aud = &motionPackAuditSpec{}
	}
	strictH := aud.StrictHumanoid == nil || *aud.StrictHumanoid
	loop := false
	if aud.Loop != nil {
		loop = *aud.Loop
	} else if c.Finish != nil && c.Finish.Loop != nil {
		loop = *c.Finish.Loop
	}
	auditProps := len(c.Props) > 0 && (aud.AuditProps == nil || *aud.AuditProps)

	params := map[string]any{
		"glbPath":        glbPath,
		"targetRig":      rigProfile,
		"fps":            fps,
		"loop":           loop,
		"strictHumanoid": strictH,
	}
	if refAbs != "" {
		params["referenceRig"] = refAbs
	}
	if aud.ClipSpeedMps > 0 {
		params["clipSpeedMps"] = aud.ClipSpeedMps
	}
	if len(aud.ImpactTimesSec) > 0 {
		params["impactTimesSec"] = aud.ImpactTimesSec
	}
	if len(aud.PropTarget) == 3 {
		params["propTarget"] = aud.PropTarget
	}
	if pk := strings.ToLower(strings.TrimSpace(aud.PoseKind)); pk != "" {
		params["poseKind"] = pk
	}
	if aud.FloorClipExempt != nil && *aud.FloorClipExempt {
		params["floorClipExempt"] = true
	}
	if auditProps {
		if stationRes != "" {
			params["stationPath"] = stationRes
		}
		if rKey := c.Props["R"]; rKey != "" {
			if wr := propRigPath[rKey]; wr != "" {
				params["weaponRigPath"] = wr
			}
		}
		if lKey := c.Props["L"]; lKey != "" {
			if wr := propRigPath[lKey]; wr != "" {
				params["weaponRigLPath"] = wr
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	var out map[string]any
	err := worker.Call(ctx, "motion.auditGlb", params, &out)
	cancel()
	return out, err
}

func populateClipReportFromAudit(cr *packClipReport, audit map[string]any, c *motionPackClipSpec) {
	loop := c.Finish != nil && c.Finish.Loop != nil && *c.Finish.Loop
	_, rc := scoreHumanoidAudit(audit, loop)
	cr.OK = rc.OK
	cr.FootMinMm = rc.FootMinMm
	cr.FootSlideMmPerSec = rc.FootSlideMmPerS
	cr.LoopVelCliffMps = rc.LoopVelCliffMps
	cr.MaxSpikeDeg = rc.MaxSpikeDeg
	cr.ErrorCount = rc.ErrorCount
	cr.WarnCount = rc.WarnCount

	allowWarn := c.Audit == nil || c.Audit.AllowWarn == nil || *c.Audit.AllowWarn
	if !allowWarn && cr.WarnCount > 0 {
		cr.OK = false
	}
	switch {
	case !cr.OK:
		cr.Status = "FAIL"
	case cr.WarnCount > 0:
		cr.Status = "WARN"
	default:
		cr.Status = "PASS"
	}

	if issues, ok := audit["issues"].([]any); ok {
		for _, raw := range issues {
			im, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			sev, _ := im["severity"].(string)
			code, _ := im["code"].(string)
			msg, _ := im["message"].(string)
			if sev == "error" || sev == "warn" {
				cr.Issues = append(cr.Issues, fmt.Sprintf("[%s] %s: %s", sev, code, msg))
			}
		}
	}

	// Extract 6-check prop orientation results if present (`clips[0].props`)
	if clips, ok := audit["clips"].([]any); ok && len(clips) > 0 {
		if c0, ok := clips[0].(map[string]any); ok {
			var plist []any
			if direct, ok := c0["props"].([]any); ok {
				plist = direct
			} else if pr, ok := c0["propAudit"].(map[string]any); ok {
				plist, _ = pr["props"].([]any)
			}
			for _, raw := range plist {
				pm, ok := raw.(map[string]any)
				if !ok {
					continue
				}
				ps := packPropAuditSummary{
					ID:               fmt.Sprint(pm["id"]),
					Side:             fmt.Sprint(pm["side"]),
					Role:             fmt.Sprint(pm["role"]),
					MaxStationClipMm: jsonFloat(pm["maxStationClipMm"]),
				}
				if v, ok := pm["worstFaceAngleDeg"].(float64); ok {
					ps.WorstFaceAngleDeg = &v
				}
				if v, ok := pm["worstImpactShaftPitchDeg"].(float64); ok {
					ps.WorstImpactShaftPitchDeg = &v
				}
				if v, ok := pm["worstSwingEdgeAngleDeg"].(float64); ok {
					ps.WorstSwingEdgeAngleDeg = &v
				}
				if v, ok := pm["minHeadClearanceCm"].(float64); ok {
					ps.MinHeadClearanceCm = &v
				}
				if v, ok := pm["holdAimAngleDeg"].(float64); ok {
					ps.HoldAimAngleDeg = &v
				}
				if s, ok := pm["suggestedFix"].(string); ok {
					ps.SuggestedFix = s
				}
				cr.PropAudits = append(cr.PropAudits, ps)
			}
		}
	}
}

func renderPackClipCritique(
	pack *motionPackSpec,
	c *motionPackClipSpec,
	glbPath, outAbs, refAbs, stationRes string,
	propRigPath map[string]string,
	quiet bool,
) (string, error) {
	critDir := filepath.Join(outAbs, "critique", c.ID)
	views := "quad-2x2"
	size := 480
	loopCycles := 1
	if c.Finish != nil && c.Finish.Loop != nil && *c.Finish.Loop {
		loopCycles = 3
	}
	if c.Critique != nil {
		if c.Critique.Views != "" {
			views = c.Critique.Views
		}
		if c.Critique.Size > 0 {
			size = c.Critique.Size
		}
		if c.Critique.LoopCycles > 0 {
			loopCycles = c.Critique.LoopCycles
		}
	}
	cArgs := []string{
		glbPath, "--clip", c.Name,
		"--out-dir", critDir,
		"--video", "--views", views,
		"--size", strconv.Itoa(size),
	}
	if loopCycles > 1 {
		cArgs = append(cArgs, "--loop-cycles", strconv.Itoa(loopCycles))
	}
	if c.Critique != nil && c.Critique.Diagnostics {
		cArgs = append(cArgs, "--diagnostics")
	}
	if refAbs != "" {
		cArgs = append(cArgs, "--character-glb", refAbs)
	}
	if stationRes != "" {
		cArgs = append(cArgs, "--station", stationRes)
	}
	if rKey := c.Props["R"]; rKey != "" {
		ps := pack.Props[rKey]
		if ps.Glb != "" {
			cArgs = append(cArgs, "--prop", ps.Glb)
		} else if ps.Preset != "" {
			cArgs = append(cArgs, "--prop", ps.Preset)
		}
		if wr := propRigPath[rKey]; wr != "" {
			cArgs = append(cArgs, "--weapon-rig", wr)
		}
	}
	if lKey := c.Props["L"]; lKey != "" {
		ps := pack.Props[lKey]
		if ps.Glb != "" {
			cArgs = append(cArgs, "--prop-l", ps.Glb)
		} else if ps.Preset != "" {
			cArgs = append(cArgs, "--prop-l", ps.Preset)
		}
		if wr := propRigPath[lKey]; wr != "" {
			cArgs = append(cArgs, "--weapon-rig-l", wr)
		}
	}
	if quiet {
		cArgs = append(cArgs, "--quiet")
	}
	if err := runMotionCritique(cArgs); err != nil {
		return "", err
	}
	return critDir, nil
}

// ── Caching & File Utilities ─────────────────────────────────────────────────────────────────

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func computePropCacheKey(key string, ps motionPackPropSpec, refHash, rigProfile, packDir, repoRoot string) string {
	h := sha256.New()
	b, _ := json.Marshal(ps)
	// Raise the number when motion.grip changes its answers, so packs solve their grips again.
	h.Write([]byte("prop-cache/2:" + key + ":" + rigProfile + ":" + refHash + ":"))
	h.Write(b)
	if ps.Glb != "" {
		if fh, err := sha256File(resolvePathRelOrRepo(ps.Glb, packDir, repoRoot)); err == nil {
			h.Write([]byte(":glb=" + fh))
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

func computeClipCacheKey(
	c *motionPackClipSpec,
	stationRes, rigProfile string,
	fps float64,
	refHash string,
	propHashes map[string]string,
	depKeys map[string]string,
	packDir, repoRoot string,
) string {
	h := sha256.New()
	b, _ := json.Marshal(c)
	fmt.Fprintf(h, "clip-cache/1:%s:%.3f:%s:%s:", rigProfile, fps, refHash, stationRes)
	h.Write(b)
	for _, p := range []string{c.Source.Path, c.Source.Choreo, c.Source.Video, c.Source.FromSmplNpz} {
		if p != "" {
			if fh, err := sha256File(resolvePathRelOrRepo(p, packDir, repoRoot)); err == nil {
				h.Write([]byte(":src=" + fh))
			}
		}
	}
	if stationRes != "" {
		if fh, err := sha256File(stationRes); err == nil {
			h.Write([]byte(":st=" + fh))
		}
	}
	for _, hl := range c.HandLayers {
		if fh, err := sha256File(resolvePathRelOrRepo(hl.Path, packDir, repoRoot)); err == nil {
			h.Write([]byte(":hl=" + fh))
		}
	}
	for _, side := range []string{"R", "L"} {
		if pk := c.Props[side]; pk != "" {
			h.Write([]byte(":" + side + "=" + propHashes[pk]))
		}
	}
	for _, dep := range collectPackClipDeps(*c) {
		h.Write([]byte(":dep=" + dep + ":" + depKeys[dep]))
	}
	return hex.EncodeToString(h.Sum(nil))
}

func checkCacheFile(targetFile, shaFile, expectedKey string) bool {
	if _, err := os.Stat(targetFile); err != nil {
		return false
	}
	b, err := os.ReadFile(shaFile)
	if err != nil {
		return false
	}
	return strings.TrimSpace(string(b)) == expectedKey
}

func copyFileIfExists(src, dst string) error {
	if _, err := os.Stat(src); err != nil {
		return nil
	}
	return copyFile(src, dst)
}

func downloadCachedVideo(videoURL, dlDir string) (string, error) {
	if err := os.MkdirAll(dlDir, 0o755); err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(videoURL))
	ext := filepath.Ext(strings.Split(videoURL, "?")[0])
	if ext == "" || len(ext) > 6 {
		ext = ".mp4"
	}
	dst := filepath.Join(dlDir, hex.EncodeToString(sum[:8])+ext)
	if st, err := os.Stat(dst); err == nil && st.Size() > 1024 {
		return dst, nil
	}
	req, err := http.NewRequest("GET", videoURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "AssetStudio-MotionFoundry/1.0")
	client := &http.Client{Timeout: 180 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("download video %s: %w", videoURL, err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("download video %s: HTTP %d", videoURL, resp.StatusCode)
	}
	tmp := dst + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return "", err
	}
	if _, err := io.Copy(f, resp.Body); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return "", err
	}
	if err := f.Close(); err != nil {
		return "", err
	}
	if err := os.Rename(tmp, dst); err != nil {
		return "", err
	}
	return dst, nil
}

func round2(v float64) float64 {
	return float64(int(v*100+0.5)) / 100
}

func printPackBuildReport(r *packBuildReport) {
	hdr := "OK"
	if r.DryRun {
		hdr = "DRY-RUN"
	} else if !r.OK {
		hdr = "FAIL"
	}
	fmt.Printf("%s  motion build-pack %q (rig=%s, %.0f fps, %.2fs) -> %s\n", hdr, r.PackID, r.Rig, r.FPS, r.ElapsedSec, r.OutDir)
	if len(r.Props) > 0 {
		fmt.Println("  Props:")
		for _, p := range r.Props {
			tag := "fitted"
			if p.Cached {
				tag = "cached"
			}
			scoreStr := ""
			if p.FitScore > 0 {
				scoreStr = fmt.Sprintf(" score=%.0f/100 contact=%d/5 pen=%.1fmm", p.FitScore, p.TouchingCount, p.MaxPenetrationMm)
			}
			fmt.Printf("    %-10s [%s %s]%s -> %s\n", p.Key, p.Hand, tag, scoreStr, p.WeaponRigPath)
		}
	}
	fmt.Println("  Clips:")
	for _, c := range r.Clips {
		propStr := ""
		if len(c.PropAudits) > 0 {
			var parts []string
			for _, pa := range c.PropAudits {
				var bits []string
				if pa.WorstFaceAngleDeg != nil {
					bits = append(bits, fmt.Sprintf("face=%.1f°", *pa.WorstFaceAngleDeg))
				}
				if pa.WorstImpactShaftPitchDeg != nil {
					bits = append(bits, fmt.Sprintf("pitch=%.1f°", *pa.WorstImpactShaftPitchDeg))
				}
				if pa.HoldAimAngleDeg != nil {
					bits = append(bits, fmt.Sprintf("aim=%.1f°", *pa.HoldAimAngleDeg))
				}
				if pa.MinHeadClearanceCm != nil {
					bits = append(bits, fmt.Sprintf("head=%.1fcm", *pa.MinHeadClearanceCm))
				}
				bits = append(bits, fmt.Sprintf("clip=%.0fmm", pa.MaxStationClipMm))
				parts = append(parts, fmt.Sprintf("%s(%s)", pa.ID, strings.Join(bits, ",")))
			}
			propStr = " | " + strings.Join(parts, " ")
		}
		if r.DryRun {
			fmt.Printf("    [%-7s] %-28s src=%-8s key=%s\n", c.Status, c.Name, c.SourceKind, c.CacheKey)
		} else {
			fmt.Printf("    [%-6s] %-28s %.2fs  footMin=%5.1fmm slide=%4.1fmm/s cliff=%.2fm/s%s\n",
				c.Status, c.Name, c.ElapsedSec, c.FootMinMm, c.FootSlideMmPerSec, c.LoopVelCliffMps, propStr)
		}
		if c.Error != "" {
			fmt.Printf("             ERROR: %s\n", c.Error)
		}
		for _, iss := range c.Issues {
			fmt.Printf("             %s\n", iss)
		}
	}
	if r.MergedGlb != "" {
		fmt.Printf("  Merged GLB:  %s\n", r.MergedGlb)
	}
	if r.MergedMarks != "" {
		fmt.Printf("  Merged Marks: %s\n", r.MergedMarks)
	}
	if r.ManifestPath != "" {
		fmt.Printf("  Manifest:    %s\n", r.ManifestPath)
	}
	for _, s := range r.Sequences {
		line := fmt.Sprintf("  Sequence %-14s -> %s", s.ID, s.SequencePath)
		if s.CritiqueDir != "" {
			line += fmt.Sprintf(" (critique: %s)", s.CritiqueDir)
		}
		fmt.Println(line)
	}
}
