// Package clothdrape settles the soft garments in orbit/vdtm/proxy.glb with NeDO (Neural Deformable
// Optimizer). The solver is nedo-web-sim, run by the Node worker on headless WebGPU: the same code
// Parahuman Studio runs in the browser. UVs, skinning and vertex order stay as exported.
package clothdrape

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// Config configures one cloth settle. Options holds only what was asked for: the solver owns the
// defaults, which differ between a loose and a fitted cut.
type Config struct {
	RepoRoot   string
	AssetDir   string
	Options    map[string]any
	NoCollider bool // collide with proxy.glb's own skin instead of a complete bare body
	NoProof    bool // skip the before/after picture
}

const (
	RecipeFile        = "parahuman.json"
	ProxyFile         = "orbit/vdtm/proxy.glb"
	PatternFile       = "orbit/vdtm/proxy_pre_nedo.glb"
	PartsFile         = "orbit/vdtm/parametric_parts.json"
	ColliderGLBFile   = "orbit/vdtm/cloth_collider.glb"
	ColliderPartsFile = "orbit/vdtm/cloth_collider.parts.json"
	ReportFile        = "orbit/vdtm/cloth_drape.json"
	ProofFile         = "orbit/vdtm/cloth_drape_proof.png"
)

// Flags lists the stage's command-line flags.
var Flags = []string{
	"--fit", "--looseness", "--fabric", "--steps", "--iters", "--damping", "--strain-damping", "--bodice-spring",
	"--bodice-feather", "--layer-clearance-mm", "--fold-stiffness", "--tack-stiffness", "--no-preserve-folds",
	"--no-collider", "--no-proof",
}

var choices = map[string]struct {
	option string
	values []string
}{
	"--fit":    {"fit", []string{"loose", "fitted"}},
	"--fabric": {"fabric", []string{"tailored", "linen", "cotton", "wool", "leather", "silk"}},
}

var numbers = map[string]struct {
	option   string
	min, max float64
	whole    bool
}{
	"--looseness":          {"looseness", 0, 2, false},
	"--steps":              {"steps", 1, 2000, true},
	"--iters":              {"iterations", 1, 100, true},
	"--damping":            {"damping", 0, 100, false},
	"--strain-damping":     {"strainDamping", 0, 1, false},
	"--bodice-spring":      {"bodiceSpring", 0, 1e5, false},
	"--bodice-feather":     {"bodiceFeather", 0.05, 0.85, false},
	"--layer-clearance-mm": {"layerClearanceMm", 3, 30, false},
	"--fold-stiffness":     {"foldStiffness", 0, 100, false},
	"--tack-stiffness":     {"tackStiffness", 0, 100, false},
}

// ParseArgs reads the stage's flags into cfg.
func ParseArgs(cfg *Config, args []string) error {
	cfg.Options = map[string]any{}
	for i := 0; i < len(args); i++ {
		flag := args[i]
		switch flag {
		case "--no-collider":
			cfg.NoCollider = true
			continue
		case "--no-proof":
			cfg.NoProof = true
			continue
		case "--no-preserve-folds":
			cfg.Options["preserveFolds"] = false
			continue
		}
		choice, isChoice := choices[flag]
		number, isNumber := numbers[flag]
		if !isChoice && !isNumber {
			return fmt.Errorf("cloth-drape: unknown argument %q (expected %s)", flag, strings.Join(Flags, ", "))
		}
		i++
		if i >= len(args) {
			return fmt.Errorf("cloth-drape: %s needs a value", flag)
		}
		if isChoice {
			if err := oneOf(flag, args[i], choice.values); err != nil {
				return err
			}
			cfg.Options[choice.option] = args[i]
			continue
		}
		v, err := strconv.ParseFloat(args[i], 64)
		if err != nil || !(v >= number.min && v <= number.max) || (number.whole && v != float64(int(v))) {
			return fmt.Errorf("cloth-drape: %s needs a number from %g to %g, got %q", flag, number.min, number.max, args[i])
		}
		cfg.Options[number.option] = v
	}
	return nil
}

func oneOf(flag, value string, allowed []string) error {
	for _, v := range allowed {
		if v == value {
			return nil
		}
	}
	return fmt.Errorf("cloth-drape: %s must be one of %s, got %q", flag, strings.Join(allowed, ", "), value)
}

// patternProxy returns the proxy as first exported, so a second run does not settle settled cloth.
// The saved copy is replaced whenever parahuman-proxy has exported since.
func patternProxy(assetDir string) (string, error) {
	proxy, saved := filepath.Join(assetDir, ProxyFile), filepath.Join(assetDir, PatternFile)
	if before, err := os.Stat(saved); err == nil {
		parts, err := os.Stat(filepath.Join(assetDir, PartsFile))
		if err != nil {
			return "", err
		}
		if !parts.ModTime().After(before.ModTime()) {
			a, errA := glb.ReadMeshFile(saved)
			b, errB := glb.ReadMeshFile(proxy)
			if errA == nil && errB == nil && len(a.Positions) == len(b.Positions) {
				return saved, nil
			}
		}
	}
	return saved, copyFile(proxy, saved)
}

func copyFile(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(to + ".tmp")
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Rename(to+".tmp", to)
}

func readRecipe(assetDir string) (map[string]any, error) {
	path := filepath.Join(assetDir, RecipeFile)
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var rec map[string]any
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	return rec, nil
}

// exportCollider writes the same body in the same pose with nothing on. proxy.glb has the skin under
// its clothes cut away.
func exportCollider(ctx context.Context, w *nodeworker.Client, cfg Config, rec map[string]any) error {
	preset, _ := rec["preset"].(string)
	if preset == "" {
		preset = "mpfb-wayfarer"
	}
	quality, _ := rec["quality"].(string)
	if quality == "" {
		quality = "medium"
	}
	surface, _ := rec["surface"].(string)
	if surface == "" {
		surface = "styled"
	}
	pose := rec["pose"]
	if pose == nil {
		pose = "portrait"
	}
	mittenHands, _ := rec["mittenHands"].(bool)

	params := map[string]any{}
	if orig, ok := rec["params"].(map[string]any); ok {
		for k, v := range orig {
			params[k] = v
		}
	}
	params["outfit.top"] = "none"
	params["outfit.bottom"] = "none"
	params["outfit.cloak"] = "none"
	params["outfit.waistcoat"] = "none"
	params["outfit.belt"] = "none"
	params["outfit.armor"] = "none"
	params["outfit.shoes"] = "barefoot"
	params["style.hairStyle"] = "bald"

	colReq := map[string]any{
		"assetDir":    cfg.AssetDir,
		"preset":      preset,
		"quality":     "medium",
		"surface":     surface,
		"pose":        pose,
		"mittenHands": mittenHands,
		"params":      params,
		"out":         filepath.Join(cfg.AssetDir, ColliderGLBFile),
		"partsOut":    filepath.Join(cfg.AssetDir, ColliderPartsFile),
	}
	if g, ok := rec["gender"].(string); ok && g != "" {
		colReq["gender"] = g
	}
	if ag, ok := rec["allowGenderGradient"].(bool); ok && ag {
		colReq["allowGenderGradient"] = true
	}
	if err := w.Call(ctx, "parahuman.export_vdtm", colReq, nil); err != nil {
		return fmt.Errorf("export the bare body: %w", err)
	}
	return nil
}

// Run settles every soft garment in orbit/vdtm/proxy.glb and writes orbit/vdtm/cloth_drape.json.
func Run(ctx context.Context, cfg Config, emit func(frac float64, msg string)) (map[string]any, error) {
	t0 := time.Now()
	for _, f := range []string{ProxyFile, PartsFile} {
		if _, err := os.Stat(filepath.Join(cfg.AssetDir, f)); err != nil {
			return nil, fmt.Errorf("cloth-drape needs %s (run parahuman-proxy first): %w", f, err)
		}
	}
	rec, err := readRecipe(cfg.AssetDir)
	if err != nil {
		return nil, err
	}
	if rec["nedoDrape"] != nil {
		return nil, fmt.Errorf("this character's cloth was already settled in Studio, and proxy.glb was exported with it. To settle it here instead, use Reset drape in Studio, save, and run parahuman-proxy again")
	}
	source, err := patternProxy(cfg.AssetDir)
	if err != nil {
		return nil, err
	}
	w := nodeworker.New(cfg.RepoRoot)
	defer func() { _ = w.Close() }()
	at := func(f string) string { return filepath.Join(cfg.AssetDir, f) }
	req := map[string]any{"source": source, "parts": at(PartsFile), "out": at(ProxyFile), "options": cfg.Options}
	if !cfg.NoCollider && rec != nil {
		emit(0.15, "exporting the bare body in the same pose")
		if err := exportCollider(ctx, w, cfg, rec); err != nil {
			return nil, err
		}
		req["collider"], req["colliderParts"] = at(ColliderGLBFile), at(ColliderPartsFile)
	}
	if !cfg.NoProof {
		req["proof"] = at(ProofFile)
	}
	emit(0.35, "settling the cloth")
	var doc map[string]any
	if err := w.Call(ctx, "parahuman.settle_proxy", req, &doc); err != nil {
		return nil, err
	}
	doc["stageSeconds"] = time.Since(t0).Seconds()
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(at(ReportFile), append(b, '\n'), 0o644); err != nil {
		return nil, err
	}
	emit(1.0, "cloth settled")
	return doc, nil
}
