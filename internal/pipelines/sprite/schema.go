// Package sprite implements the character-sprite track stages:
// sprite-poses (Nano Banana 3 / ComfyUI / adopt), sprite-align (split, normalize
// world-meter scale & floor baseline, contact sheet & stepped MP4 previews), and
// sprite-export (tight-union runtime atlas in Rusty Tales' frame = pose * views + view order).
package sprite

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/pipeline"
)

const (
	SpecSchema      = "character-sprite/1"
	SpecFile        = "sprite.json"
	RuntimeSchema   = "directional-sprite/1"
	DefaultProvider = "gemini-api"
	DefaultModel    = "gemini-nano-banana-3"
)

// DefaultViews defines the canonical 4-cardinal orthographic view order (3D/VDTM-upgradeable).
var DefaultViews = []string{"front", "right", "back", "left"}

// PoseSpec describes one named pose or multi-frame animation loop sheet for a character.
type PoseSpec struct {
	ID            string  `json:"id"`
	Label         string  `json:"label,omitempty"`
	Layout        string  `json:"layout"`                    // "2x2" (4 cardinal views) or "4x4" (4 views x 4 frames)
	FramesPerView int     `json:"frames_per_view,omitempty"` // 1 for 2x2, 4 for 4x4
	HeightRatio   float64 `json:"height_ratio,omitempty"`    // relative to standing height (1.0 stand, ~0.68 crouch, ~0.32 fallen)
	FPS           float64 `json:"fps,omitempty"`
	Loop          bool    `json:"loop"`
	Prompt        string  `json:"prompt,omitempty"`
	ParentPose    string  `json:"parent_pose,omitempty"`
	Provider      string  `json:"provider,omitempty"`
	Model         string  `json:"model,omitempty"`
	InteractionID string  `json:"interaction_id,omitempty"`
	SourcePath    string  `json:"source_path,omitempty"`
	CreatedAt     string  `json:"created_at,omitempty"`
}

// SpriteSpec is the per-character `<assetDir>/sprite.json` specification.
type SpriteSpec struct {
	Schema          string     `json:"schema"`
	ID              string     `json:"id"`
	Name            string     `json:"name,omitempty"`
	WorldHeightM    float64    `json:"world_height_m"`
	Views           []string   `json:"views"`
	Ortho3DReady    bool       `json:"ortho_3d_ready"`
	ConceptRef      string     `json:"concept_ref,omitempty"`
	ImgGenRun       string     `json:"imggen_run,omitempty"`
	StylePrompt     string     `json:"style_prompt,omitempty"`
	DefaultProvider string     `json:"default_provider,omitempty"`
	DefaultModel    string     `json:"default_model,omitempty"`
	Poses           []PoseSpec `json:"poses"`
	UpdatedAt       string     `json:"updated_at,omitempty"`
}

// InitOptions configures initializing a new character-sprite directory.
type InitOptions struct {
	ID           string
	Name         string
	ConceptPath  string // optional path to existing concept PNG (copied to source.png if outside dir)
	Style        string
	Prompt       string
	ImgGenRun    string
	WorldHeightM float64
	Ortho3DReady bool
	PosesCSV     string // e.g. "stand_ready:2x2,walk:4x4,crouch_aim:2x2"
}

// ParseLayout returns (cols, rows, framesPerView) for a pose sheet layout string.
//   - "2x2": 2 cols x 2 rows = 4 cardinal views (TL=front, TR=right, BL=back, BR=left), 1 frame/view.
//   - "4x4": 4 cols (frames) x 4 rows (views: front, right, back, left), 4 frames/view.
//   - "4x1": 4 cols (views) x 1 row, 1 frame/view.
//   - "NxM": general N cols x M rows (when rows == numViews, cols = framesPerView).
func ParseLayout(layout string, numViews int) (cols, rows, framesPerView int, err error) {
	if numViews <= 0 {
		numViews = 4
	}
	l := strings.ToLower(strings.TrimSpace(layout))
	if l == "" || l == "2x2" {
		return 2, 2, 1, nil
	}
	if l == "4x4" {
		return 4, 4, 4, nil
	}
	parts := strings.Split(l, "x")
	if len(parts) != 2 {
		return 0, 0, 0, fmt.Errorf("invalid sprite layout %q (want 2x2, 4x4, or COLSxROWS)", layout)
	}
	c, err1 := strconv.Atoi(strings.TrimSpace(parts[0]))
	r, err2 := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err1 != nil || err2 != nil || c <= 0 || r <= 0 {
		return 0, 0, 0, fmt.Errorf("invalid sprite layout %q", layout)
	}
	total := c * r
	if total%numViews != 0 {
		return 0, 0, 0, fmt.Errorf("layout %q (%d cells) is not divisible by %d views", layout, total, numViews)
	}
	return c, r, total / numViews, nil
}

// DefaultPoses returns the starter pose list for a new directional sprite character.
func DefaultPoses() []PoseSpec {
	return []PoseSpec{
		{
			ID:            "stand_ready",
			Label:         "Stand Ready",
			Layout:        "2x2",
			FramesPerView: 1,
			HeightRatio:   1.0,
			FPS:           4,
			Loop:          true,
			SourcePath:    "sprites/poses/stand_ready.png",
		},
		{
			ID:            "walk",
			Label:         "Walk Cycle",
			Layout:        "4x4",
			FramesPerView: 4,
			HeightRatio:   1.0,
			FPS:           8,
			Loop:          true,
			ParentPose:    "stand_ready",
			SourcePath:    "sprites/poses/walk.png",
		},
	}
}

// ParsePosesCSV parses "stand_ready:2x2,walk:4x4,crouch_aim:2x2:0.68" into PoseSpec entries.
func ParsePosesCSV(spec string) ([]PoseSpec, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return DefaultPoses(), nil
	}
	var out []PoseSpec
	for i, raw := range strings.Split(spec, ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		parts := strings.Split(raw, ":")
		id := strings.TrimSpace(parts[0])
		if id == "" {
			continue
		}
		layout := "2x2"
		if len(parts) >= 2 && strings.TrimSpace(parts[1]) != "" {
			layout = strings.TrimSpace(parts[1])
		}
		_, _, fpv, err := ParseLayout(layout, 4)
		if err != nil {
			return nil, fmt.Errorf("pose %q: %w", id, err)
		}
		hr := 1.0
		if len(parts) >= 3 && strings.TrimSpace(parts[2]) != "" {
			if v, pErr := strconv.ParseFloat(strings.TrimSpace(parts[2]), 64); pErr == nil && v > 0.1 && v <= 1.5 {
				hr = v
			}
		} else {
			low := strings.ToLower(id)
			switch {
			case strings.Contains(low, "crouch") || strings.Contains(low, "kneel"):
				hr = 0.72
			case strings.Contains(low, "death") || strings.Contains(low, "fallen") || strings.Contains(low, "prone"):
				hr = 0.36
			}
		}
		fps := 6.0
		if fpv > 1 {
			fps = 8.0
		}
		parent := ""
		if i > 0 && len(out) > 0 {
			parent = out[0].ID
		}
		out = append(out, PoseSpec{
			ID:            id,
			Label:         humanizeID(id),
			Layout:        layout,
			FramesPerView: fpv,
			HeightRatio:   hr,
			FPS:           fps,
			Loop:          !strings.Contains(strings.ToLower(id), "death") && !strings.Contains(strings.ToLower(id), "hit"),
			ParentPose:    parent,
			SourcePath:    filepath.ToSlash(filepath.Join("sprites", "poses", id+".png")),
		})
	}
	if len(out) == 0 {
		return DefaultPoses(), nil
	}
	return out, nil
}

func humanizeID(id string) string {
	words := strings.FieldsFunc(id, func(r rune) bool { return r == '_' || r == '-' })
	for i, w := range words {
		if len(w) > 0 {
			words[i] = strings.ToUpper(w[:1]) + w[1:]
		}
	}
	return strings.Join(words, " ")
}

// LoadSpec reads `<assetDir>/sprite.json`.
func LoadSpec(assetDir string) (*SpriteSpec, error) {
	path := filepath.Join(assetDir, SpecFile)
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var spec SpriteSpec
	if err := json.Unmarshal(raw, &spec); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	if spec.Schema == "" {
		spec.Schema = SpecSchema
	}
	if spec.WorldHeightM <= 0 {
		spec.WorldHeightM = 1.75
	}
	if len(spec.Views) == 0 {
		spec.Views = append([]string{}, DefaultViews...)
	}
	if spec.DefaultProvider == "" {
		spec.DefaultProvider = DefaultProvider
	}
	if spec.DefaultModel == "" {
		spec.DefaultModel = DefaultModel
	}
	for i := range spec.Poses {
		if spec.Poses[i].Layout == "" {
			spec.Poses[i].Layout = "2x2"
		}
		if spec.Poses[i].FramesPerView <= 0 {
			if _, _, fpv, err := ParseLayout(spec.Poses[i].Layout, len(spec.Views)); err == nil {
				spec.Poses[i].FramesPerView = fpv
			} else {
				spec.Poses[i].FramesPerView = 1
			}
		}
		if spec.Poses[i].HeightRatio <= 0 {
			spec.Poses[i].HeightRatio = 1.0
		}
		if spec.Poses[i].FPS <= 0 {
			spec.Poses[i].FPS = 8
		}
		if spec.Poses[i].SourcePath == "" && spec.Poses[i].ID != "" {
			spec.Poses[i].SourcePath = filepath.ToSlash(filepath.Join("sprites", "poses", spec.Poses[i].ID+".png"))
		}
	}
	return &spec, nil
}

// SaveSpec atomically writes `<assetDir>/sprite.json`.
func SaveSpec(assetDir string, spec *SpriteSpec) error {
	if err := os.MkdirAll(assetDir, 0o755); err != nil {
		return err
	}
	if spec.Schema == "" {
		spec.Schema = SpecSchema
	}
	spec.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	raw, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	path := filepath.Join(assetDir, SpecFile)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// Init creates a new `character-sprite` directory with `sprite.json`, optional `source.png`, and `pipeline.json`.
func Init(assetDir string, opts InitOptions) (*SpriteSpec, *pipeline.Manifest, error) {
	absDir, err := filepath.Abs(assetDir)
	if err != nil {
		return nil, nil, err
	}
	for _, sub := range []string{"sprites/poses", "sprites/aligned", "sprites/export"} {
		if err := os.MkdirAll(filepath.Join(absDir, sub), 0o755); err != nil {
			return nil, nil, err
		}
	}
	id := strings.TrimSpace(opts.ID)
	if id == "" {
		id = filepath.Base(absDir)
	}
	name := strings.TrimSpace(opts.Name)
	if name == "" {
		name = humanizeID(id)
	}
	heightM := opts.WorldHeightM
	if heightM <= 0 {
		heightM = 1.75
	}
	poses, err := ParsePosesCSV(opts.PosesCSV)
	if err != nil {
		return nil, nil, err
	}

	conceptRef := ""
	if strings.TrimSpace(opts.ConceptPath) != "" {
		srcAbs, err := filepath.Abs(opts.ConceptPath)
		if err != nil {
			return nil, nil, err
		}
		if _, err := os.Stat(srcAbs); err != nil {
			return nil, nil, fmt.Errorf("concept image not found: %w", err)
		}
		dst := filepath.Join(absDir, "source.png")
		if srcAbs != dst {
			if err := copyFile(srcAbs, dst); err != nil {
				return nil, nil, fmt.Errorf("copy concept image: %w", err)
			}
		}
		conceptRef = "source.png"
	} else if _, err := os.Stat(filepath.Join(absDir, "source.png")); err == nil {
		conceptRef = "source.png"
	}

	spec := &SpriteSpec{
		Schema:          SpecSchema,
		ID:              id,
		Name:            name,
		WorldHeightM:    heightM,
		Views:           append([]string{}, DefaultViews...),
		Ortho3DReady:    opts.Ortho3DReady,
		ConceptRef:      conceptRef,
		ImgGenRun:       strings.TrimSpace(opts.ImgGenRun),
		StylePrompt:     strings.TrimSpace(opts.Prompt),
		DefaultProvider: DefaultProvider,
		DefaultModel:    DefaultModel,
		Poses:           poses,
	}
	if err := SaveSpec(absDir, spec); err != nil {
		return nil, nil, err
	}

	m, err := pipeline.Adopt(absDir)
	if err != nil {
		return nil, nil, err
	}
	m.Kind = pipeline.KindCharacterSprite
	m.Name = name
	if opts.Style != "" {
		m.Concept.Style = opts.Style
	}
	if opts.Prompt != "" {
		m.Concept.Prompt = opts.Prompt
	}
	m.Concept.Rig = "directional_stills"
	if err := pipeline.Save(absDir, m); err != nil {
		return nil, nil, err
	}
	return spec, m, nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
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
