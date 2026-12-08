package splat

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// NpcConfig mirrors `00-brief/npc.json` settings with canonical defaults.
type NpcConfig struct {
	Name         string         `json:"name,omitempty"`
	Walker       bool           `json:"walker,omitempty"`
	Creature     string         `json:"creature,omitempty"`
	Size         int            `json:"size,omitempty"`
	FitHeight    int            `json:"fit_height,omitempty"`
	Sizes        []int          `json:"sizes,omitempty"`
	Mesher       string         `json:"mesher,omitempty"`
	Rigger       string         `json:"rigger,omitempty"`
	Cutter       string         `json:"cutter,omitempty"`
	BakeTo       string         `json:"bake_to,omitempty"`
	CPUHost      string         `json:"cpu_host,omitempty"`
	GPUHost      string         `json:"gpu_host,omitempty"`
	Backdrop     string         `json:"backdrop,omitempty"`
	ExtraRing    string         `json:"extra_ring,omitempty"`
	FaceShare    float64        `json:"face_share,omitempty"`
	ViewYaw      float64        `json:"view_yaw,omitempty"`
	RustyHuman   map[string]any `json:"rusty_human,omitempty"`
	Skirt        bool           `json:"skirt,omitempty"`
	RigidProp    string         `json:"rigid_prop,omitempty"`
	UseMannequin *bool          `json:"use_mannequin,omitempty"`
	Raw          map[string]any `json:"-"`
}

// ArchetypeClass returns "creature", "walker", or "static".
func (c NpcConfig) ArchetypeClass() string {
	if c.Creature != "" {
		return "creature"
	}
	if c.Walker {
		return "walker"
	}
	return "static"
}

// RunID converts a character folder ID into its bake run ID (npc-467 -> 467, creature-021 -> c021).
func RunID(charID string) string {
	if strings.HasPrefix(charID, "npc-") {
		return strings.TrimPrefix(charID, "npc-")
	}
	if strings.HasPrefix(charID, "creature-") {
		return "c" + strings.TrimPrefix(charID, "creature-")
	}
	return charID
}

// LoadNpcConfig reads `<charDir>/00-brief/npc.json` and merges canonical defaults.
func LoadNpcConfig(charDir string) NpcConfig {
	cfg := NpcConfig{
		Size:      1920,
		FitHeight: 1675,
		Sizes:     []int{32000},
		Mesher:    "meshy",
		BakeTo:    "r1data",
		CPUHost:   "den-m5",
		GPUHost:   "gpu-lab",
		Raw:       map[string]any{},
	}
	raw, err := os.ReadFile(filepath.Join(charDir, "00-brief", "npc.json"))
	if err != nil {
		return cfg
	}
	_ = json.Unmarshal(raw, &cfg.Raw)
	_ = json.Unmarshal(raw, &cfg)
	if cfg.Walker && cfg.Raw["sizes"] == nil {
		cfg.Sizes = []int{16000}
	}
	if cfg.Size == 0 {
		cfg.Size = 1920
	}
	if len(cfg.Sizes) == 0 {
		if cfg.Walker {
			cfg.Sizes = []int{16000}
		} else {
			cfg.Sizes = []int{32000}
		}
	}
	return cfg
}

// StepStatus captures disk verification for one splat pipeline step.
type StepStatus struct {
	ID     string   `json:"id"`
	Kind   ToolKind `json:"kind"`
	Label  string   `json:"label"`
	Done   bool     `json:"done"`
	Output string   `json:"output"`
	Note   string   `json:"note,omitempty"`
}

// StatusReport is the structured result of `studio splat status <char-dir>`.
type StatusReport struct {
	ID             string       `json:"id"`
	RunID          string       `json:"run_id"`
	CharDir        string       `json:"char_dir"`
	Class          string       `json:"class"` // static | walker | creature
	Config         NpcConfig    `json:"config"`
	HasMannequin   bool         `json:"has_mannequin"`
	NextNormalStep string       `json:"next_normal_step,omitempty"`
	Shipped        bool         `json:"shipped"`
	Steps          []StepStatus `json:"steps"`
}

func fileExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// AppliesTo reports whether a catalog entry belongs to this character's route.
func AppliesTo(spec ToolSpec, cfg NpcConfig) bool {
	class := cfg.ArchetypeClass()
	switch spec.AppliesTo {
	case "", "all":
		return true
	case "humanoid":
		return class != "creature"
	default:
		return spec.AppliesTo == class
	}
}

// InspectStatus checks every normal and optional splat step on disk in native Go.
func InspectStatus(charDir string) (*StatusReport, error) {
	abs, err := filepath.Abs(charDir)
	if err != nil {
		return nil, err
	}
	if info, err := os.Stat(abs); err != nil || !info.IsDir() {
		return nil, fmt.Errorf("character directory does not exist: %s", abs)
	}
	id := filepath.Base(abs)
	rid := RunID(id)
	cfg := LoadNpcConfig(abs)
	kDir := filepath.Join(abs, "work", rid, "A")
	sizeStr := fmt.Sprintf("%d", cfg.Size)
	primaryK := cfg.Sizes[0] / 1000
	hasMannequin := fileExists(filepath.Join(abs, "orbit", "guide", "mannequin.json"))
	finalGLB := filepath.Join(abs, "09-game", "bound", "final", id+".glb")

	type checkDef struct {
		id    string
		kind  ToolKind
		label string
		path  string
		done  bool
		skip  bool
	}
	creature := cfg.ArchetypeClass() == "creature"
	var checks []checkDef
	if creature {
		checks = []checkDef{
			{"init", KindNormal, "Init Brief & Concepts", "01-concept/approved/front.png", fileExists(filepath.Join(abs, "01-concept/approved/front.png")), false},
			{"keys", KindNormal, "Cutouts & Keyframes", "01-concept/wip/keys-1920/front.png", fileExists(filepath.Join(abs, "01-concept/wip/keys-1920/front.png")), false},
			{"clay", KindNormal, "Clay Turnaround Views", "02-guide/wip/clay/front.png", fileExists(filepath.Join(abs, "02-guide/wip/clay/front.png")), false},
			{"mesh", KindNormal, "Clay Proxy Mesh", "02-guide/wip/mesh-clay/model.glb", fileExists(filepath.Join(abs, "02-guide/wip/mesh-clay/model.glb")), false},
			{"guide", KindNormal, "Orbit Guide Videos", "orbit/guide/guide.json", fileExists(filepath.Join(abs, "orbit/guide/guide.json")), false},
			{"clip", KindNormal, "H3 REF2VA Orbit Clip", relSlash(abs, filepath.Join(kDir, "guided", "stick-"+sizeStr, "review.mp4")), fileExists(filepath.Join(kDir, "guided", "stick-"+sizeStr, "review.mp4")), false},
			{"bake", KindNormal, "Orbit Cutouts, Cams & r1 Data", relSlash(abs, filepath.Join(kDir, "bake", "r1-data", "views.json")), fileExists(filepath.Join(kDir, "bake", "r1-data", "views.json")), false},
			{"r1", KindNormal, "Free Round-1 Fit", relSlash(abs, filepath.Join(kDir, "bake", "r1", "splat.npz")), fileExists(filepath.Join(kDir, "bake", "r1", "splat.npz")), false},
			{"ship", KindNormal, "Ship Engine GLB", relSlash(abs, finalGLB), fileExists(finalGLB), false},
		}
	} else {
		rigPath := filepath.Join(abs, "02-guide", "scaffold", "scaffold.glb")
		if !fileExists(rigPath) && fileExists(filepath.Join(abs, "rig", "scaffold.glb")) {
			rigPath = filepath.Join(abs, "rig", "scaffold.glb")
		}
		walkOut := filepath.Join(kDir, "bound", "sizes", fmt.Sprintf("%dk-graft-tidy", primaryK), "splat.npz")
		checks = []checkDef{
			{"init", KindNormal, "Init Brief & Concepts", "01-concept/approved/front.png", fileExists(filepath.Join(abs, "01-concept/approved/front.png")), false},
			{"keys", KindNormal, "Cutouts & Keyframes", "01-concept/wip/keys-1920/front.png", fileExists(filepath.Join(abs, "01-concept/wip/keys-1920/front.png")), false},
			{"clay", KindNormal, "Clay Turnaround Views", "02-guide/wip/clay/front.png", fileExists(filepath.Join(abs, "02-guide/wip/clay/front.png")), false},
			{"mesh", KindNormal, "Clay Proxy Mesh", "02-guide/wip/mesh-clay/model.glb", fileExists(filepath.Join(abs, "02-guide/wip/mesh-clay/model.glb")), false},
			{"rig", KindNormal, "Scaffold Rig", relSlash(abs, rigPath), fileExists(rigPath), false},
			{"mannequin", KindNormal, "3D Mannequin & Framing", "orbit/guide/mannequin.json", hasMannequin, false},
			{"guide", KindNormal, "Orbit Guide Videos", "orbit/guide/guide.json", fileExists(filepath.Join(abs, "orbit/guide/guide.json")), false},
			{"clip", KindNormal, "H3 REF2VA Orbit Clip", relSlash(abs, filepath.Join(kDir, "guided", "stick-"+sizeStr, "review.mp4")), fileExists(filepath.Join(kDir, "guided", "stick-"+sizeStr, "review.mp4")), false},
			{"bake", KindNormal, "Orbit Cutouts, Cams & r1 Data", relSlash(abs, filepath.Join(kDir, "bake", "r1-data", "views.json")), fileExists(filepath.Join(kDir, "bake", "r1-data", "views.json")), false},
			{"bound", KindNormal, "Bound 3DGS Bake & Distil", relSlash(abs, filepath.Join(kDir, "bound", "bound-cleaned", "splat.npz")), fileExists(filepath.Join(kDir, "bound", "bound-cleaned", "splat.npz")), false},
			{"walk", KindNormal, "Walker Clips, Skirt & Tidy", relSlash(abs, walkOut), fileExists(walkOut), !cfg.Walker},
			{"preview", KindNormal, "Static Idle & Look Preview", relSlash(abs, filepath.Join(kDir, "bound", "idle", "renders")), fileExists(filepath.Join(kDir, "bound", "idle", "renders")), cfg.Walker},
			{"publish", KindNormal, "Publish Playable Bundle", "09-game/bound/playable/character.json", fileExists(filepath.Join(abs, "09-game/bound/playable/character.json")), false},
			{"ship", KindNormal, "Ship Engine GLB", relSlash(abs, finalGLB), fileExists(finalGLB), false},
		}
	}

	steps := make([]StepStatus, 0, len(checks))
	for _, c := range checks {
		if c.skip {
			continue
		}
		steps = append(steps, StepStatus{
			ID:     c.id,
			Kind:   c.kind,
			Label:  c.label,
			Done:   c.done,
			Output: c.path,
		})
	}
	shipped := fileExists(finalGLB)
	nextStep := ""
	if !shipped {
		last := -1
		for i, st := range steps {
			if st.Kind == KindNormal && st.Done {
				last = i
			}
		}
		for i, st := range steps {
			if i > last && st.Kind == KindNormal && !st.Done {
				nextStep = st.ID
				break
			}
		}
	}

	return &StatusReport{
		ID:             id,
		RunID:          rid,
		CharDir:        abs,
		Class:          cfg.ArchetypeClass(),
		Config:         cfg,
		HasMannequin:   hasMannequin,
		NextNormalStep: nextStep,
		Shipped:        shipped,
		Steps:          steps,
	}, nil
}

func relSlash(base, target string) string {
	if !filepath.IsAbs(target) {
		return filepath.ToSlash(target)
	}
	if r, err := filepath.Rel(base, target); err == nil && !strings.HasPrefix(r, "..") {
		return filepath.ToSlash(r)
	}
	return filepath.ToSlash(target)
}
