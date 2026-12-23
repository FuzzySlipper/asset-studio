// Package clothdrape runs NeDO (Neural Deformable Optimizer) multi-layer GPU cloth simulation
// over Parahuman's 2D sewing-panel garments in orbit/vdtm/proxy.glb, replacing coarse XPBD
// drape with coupled StVK + bending + BVH/DAT contact while preserving UVs and 123-bone skinning.
package clothdrape

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// Config configures one NeDO cloth-drape run.
type Config struct {
	RepoRoot      string
	AssetDir      string
	Fabric        string   // tailored (default), linen, cotton, wool, leather, silk
	Steps         int      // simulation steps (default 120)
	Iters         int      // NeDO optimizer iterations per step (default 12)
	Damping       float64  // velocity damping rate (default 2.0)
	StrainDamping *float64 // optional rotation-invariant Rayleigh strain damping (s); nil = fabric preset
	BodiceSpring  *float64 // optional graded cubic-feathered AnimDrive bodice spring stiffness (N/m); nil = fabric preset
	BodiceFeather float64  // fraction of garment height from top over which bodice spring feathers to 0 (default 0.42)
	NoCollider    bool     // skip exporting un-culled bare body collider (fallback to proxy body.skin)
	NoProof       bool     // skip rendering before/after proof PNG
}

const (
	RecipeFile        = "parahuman.json"
	ProxyFile         = "orbit/vdtm/proxy.glb"
	PartsFile         = "orbit/vdtm/parametric_parts.json"
	ColliderGLBFile   = "orbit/vdtm/cloth_collider.glb"
	ColliderPartsFile = "orbit/vdtm/cloth_collider.parts.json"
	ReportFile        = "orbit/vdtm/cloth_drape.json"
	ProofFile         = "orbit/vdtm/cloth_drape_proof.png"
)

// ValidFabric reports whether s names a supported fabric material preset.
func ValidFabric(s string) bool {
	switch s {
	case "tailored", "linen", "cotton", "wool", "leather", "silk":
		return true
	default:
		return false
	}
}

func resolvePython(repoRoot string) (string, error) {
	venvPy := filepath.Join(repoRoot, "workers", "py", "nedo_drape", ".venv", "bin", "python")
	if st, err := os.Stat(venvPy); err == nil && !st.IsDir() {
		return venvPy, nil
	}
	return "", fmt.Errorf("NeDO runtime not installed at %s; run workers/py/nedo_drape/setup_rocm.sh first", venvPy)
}

func buildKernelArgs(cfg Config, colliderPath string) ([]string, error) {
	fabric := cfg.Fabric
	if fabric == "" {
		fabric = "tailored"
	}
	if !ValidFabric(fabric) {
		return nil, fmt.Errorf("cloth-drape: unknown fabric %q (expected tailored, linen, cotton, wool, leather or silk)", fabric)
	}
	steps := cfg.Steps
	if steps <= 0 {
		steps = 120
	}
	iters := cfg.Iters
	if iters <= 0 {
		iters = 12
	}
	damping := cfg.Damping
	if damping <= 0 {
		if fabric == "tailored" {
			damping = 3.2
		} else {
			damping = 2.0
		}
	}
	script := filepath.Join(cfg.RepoRoot, "workers", "py", "nedo_drape", "nedo_drape.py")
	args := []string{
		script,
		"--asset-dir", cfg.AssetDir,
		"--fabric", fabric,
		"--steps", strconv.Itoa(steps),
		"--iters", strconv.Itoa(iters),
		"--damping", strconv.FormatFloat(damping, 'f', 2, 64),
	}
	if cfg.StrainDamping != nil {
		args = append(args, "--strain-damping", strconv.FormatFloat(*cfg.StrainDamping, 'f', 5, 64))
	}
	if cfg.BodiceSpring != nil {
		args = append(args, "--bodice-spring", strconv.FormatFloat(*cfg.BodiceSpring, 'f', 2, 64))
	}
	if cfg.BodiceFeather > 0 {
		args = append(args, "--bodice-feather", strconv.FormatFloat(cfg.BodiceFeather, 'f', 3, 64))
	}
	if colliderPath != "" {
		args = append(args, "--collider", colliderPath)
	}
	if !cfg.NoProof {
		args = append(args, "--proof-out", filepath.Join(cfg.AssetDir, ProofFile))
	}
	return args, nil
}

func exportUnculledCollider(ctx context.Context, cfg Config) (string, error) {
	recipePath := filepath.Join(cfg.AssetDir, RecipeFile)
	raw, err := os.ReadFile(recipePath)
	if err != nil {
		return "", nil // no parahuman.json; caller falls back to proxy.glb body.skin
	}
	var rec map[string]any
	if err := json.Unmarshal(raw, &rec); err != nil {
		return "", fmt.Errorf("parse %s: %w", recipePath, err)
	}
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

	// Clone params and strip all outfit/hair parts so body.skin is 100% un-culled in the exact same pose
	params := map[string]any{}
	if orig, ok := rec["params"].(map[string]any); ok {
		for k, v := range orig {
			params[k] = v
		}
	}
	params["outfit.top"] = "none"
	params["outfit.bottom"] = "none"
	params["outfit.cloak"] = "none"
	params["outfit.belt"] = "none"
	params["outfit.armor"] = "none"
	params["outfit.shoes"] = "barefoot"
	params["style.hairStyle"] = "bald"

	colGLB := filepath.Join(cfg.AssetDir, ColliderGLBFile)
	colParts := filepath.Join(cfg.AssetDir, ColliderPartsFile)
	w := nodeworker.New(cfg.RepoRoot)
	defer func() { _ = w.Close() }()
	var res map[string]any
	colReq := map[string]any{
		"assetDir":    cfg.AssetDir,
		"preset":      preset,
		"quality":     "medium",
		"surface":     surface,
		"pose":        pose,
		"mittenHands": mittenHands,
		"params":      params,
		"out":         colGLB,
		"partsOut":    colParts,
	}
	if g, ok := rec["gender"].(string); ok && g != "" {
		colReq["gender"] = g
	}
	if ag, ok := rec["allowGenderGradient"].(bool); ok && ag {
		colReq["allowGenderGradient"] = true
	}
	err = w.Call(ctx, "parahuman.export_vdtm", colReq, &res)
	if err != nil {
		return "", fmt.Errorf("export un-culled cloth collider: %w", err)
	}
	return colGLB, nil
}

// Run refines all soft-cloth layers in orbit/vdtm/proxy.glb via NeDO and writes orbit/vdtm/cloth_drape.json.
func Run(ctx context.Context, cfg Config, emit func(frac float64, msg string)) (map[string]any, error) {
	t0 := time.Now()
	if _, err := os.Stat(filepath.Join(cfg.AssetDir, ProxyFile)); err != nil {
		return nil, fmt.Errorf("cloth-drape needs %s (run parahuman-proxy first): %w", ProxyFile, err)
	}
	if _, err := os.Stat(filepath.Join(cfg.AssetDir, PartsFile)); err != nil {
		return nil, fmt.Errorf("cloth-drape needs %s (run parahuman-proxy first): %w", PartsFile, err)
	}
	pyBin, err := resolvePython(cfg.RepoRoot)
	if err != nil {
		return nil, err
	}

	var colliderPath string
	if !cfg.NoCollider {
		emit(0.15, "exporting un-culled posed body collider")
		colliderPath, err = exportUnculledCollider(ctx, cfg)
		if err != nil {
			return nil, err
		}
	}

	args, err := buildKernelArgs(cfg, colliderPath)
	if err != nil {
		return nil, err
	}
	emit(0.35, fmt.Sprintf("running NeDO GPU cloth drape (%s, %d steps)", cfg.Fabric, cfg.Steps))
	cmd := exec.CommandContext(ctx, pyBin, args...)
	cmd.Dir = cfg.RepoRoot
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("nedo_drape failed: %w\n%s", err, strings.TrimSpace(string(out)))
	}

	// Parse the final JSON line printed by nedo_drape.py (Warp/ROCm prints init lines earlier on stdout/stderr)
	var doc map[string]any
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if strings.HasPrefix(line, "{") && json.Unmarshal([]byte(line), &doc) == nil {
			break
		}
	}
	if doc == nil {
		return nil, fmt.Errorf("nedo_drape produced no JSON summary:\n%s", strings.TrimSpace(string(out)))
	}
	doc["stageSeconds"] = time.Since(t0).Seconds()

	reportPath := filepath.Join(cfg.AssetDir, ReportFile)
	if b, mErr := json.MarshalIndent(doc, "", "  "); mErr == nil {
		_ = os.WriteFile(reportPath, append(b, '\n'), 0o644)
	}
	emit(1.0, "NeDO cloth drape complete")
	return doc, nil
}
