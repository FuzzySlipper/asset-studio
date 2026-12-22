package splat

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// Plan describes a resolved OS or native command ready for `jobs.Scheduler` or dry-run inspection.
type Plan struct {
	Tool    ToolSpec          `json:"tool"`
	CharID  string            `json:"char_id"`
	CharDir string            `json:"char_dir"`
	WorkDir string            `json:"work_dir"`
	Native  bool              `json:"native,omitempty"`
	Command []string          `json:"command,omitempty"`
	Env     map[string]string `json:"env,omitempty"`
}

// RunOptions configures how `PlanTool` resolves a command inside asset-studio.
type RunOptions struct {
	Python    string
	Blender   string
	GPU       string
	Size      string
	OutDir    string
	Said      string
	DryRun    bool
	ExtraArgs []string
}

// NoGPULabSteps lists splat training stages that MUST NEVER run on gpu-lab (ComfyUI-only on 5090).
var NoGPULabSteps = map[string]bool{
	"bake": true, "r1": true, "bound": true, "walk": true, "preview": true, "csize": true,
	"meshy-hybrid": true, "hybrid-bake": true, "direct-bbsplat": true,
}

// StaticNPCSteps lists green-path and optional steps orchestrated by `workers/py/gsplat_suite/static-npc/static-npc`.
var StaticNPCSteps = map[string]bool{
	"init": true, "keys": true, "clay": true, "mesh": true, "rig": true,
	"guide": true, "clip": true, "bake": true, "r1": true, "bound": true,
	"graft": true, "hands": true, "walk": true, "preview": true,
	"publish": true, "ship": true, "csize": true,
}

func resolvePython(py string) string {
	if py != "" {
		return py
	}
	if env := os.Getenv("ASSET_STUDIO_PYTHON"); env != "" {
		return env
	}
	if p, err := exec.LookPath("python3"); err == nil {
		return p
	}
	return "python3"
}

func resolveBlender(bl string) string {
	if bl != "" {
		return bl
	}
	if env := os.Getenv("ASSET_STUDIO_BLENDER"); env != "" {
		return env
	}
	if p, err := exec.LookPath("blender"); err == nil {
		return p
	}
	return "blender"
}

// PlanTool resolves any splat catalog step, check, or repair tool strictly within `repoRoot` (zero sibling repo deps).
// Enforces archetype guards, GPU-lab refusal for splat training steps, and `--said` ship guard.
func PlanTool(repoRoot, charDir, toolID string, opts RunOptions) (*Plan, error) {
	spec, ok := ByID(toolID)
	if !ok {
		return nil, fmt.Errorf("unknown splat tool %q", toolID)
	}
	absRoot, err := filepath.Abs(repoRoot)
	if err != nil {
		return nil, err
	}
	absChar, err := filepath.Abs(charDir)
	if err != nil {
		return nil, err
	}
	charID := filepath.Base(absChar)
	cfg := LoadNpcConfig(absChar)

	// 1. Archetype guard (humanoid steps refused on creatures, creature steps refused on humanoids)
	if !AppliesTo(spec, cfg) {
		return nil, fmt.Errorf("splat tool %q applies to %s, but %s is %s", spec.ID, spec.AppliesTo, charID, cfg.ArchetypeClass())
	}

	// 2. GPU-lab refusal guard for splat training/export steps (bake, r1, bound, walk, preview, csize)
	effectiveGPU := strings.TrimSpace(opts.GPU)
	if effectiveGPU == "" {
		effectiveGPU = strings.TrimSpace(cfg.GPUHost)
	}
	if NoGPULabSteps[spec.ID] && effectiveGPU == "gpu-lab" {
		return nil, fmt.Errorf("splat step %q refuses gpu-lab (ComfyUI-only on gpu-lab): pass --gpu den-m5|den-nimo|runpod-*|colab-* or set npc.json gpu_host", spec.ID)
	}

	// 3. Ship guard: require Patch's explicit words via --said
	if spec.ID == "ship" && strings.TrimSpace(opts.Said) == "" {
		hasSaid := false
		for _, a := range opts.ExtraArgs {
			if a == "--said" || strings.HasPrefix(a, "--said=") {
				hasSaid = true
				break
			}
		}
		if !hasSaid {
			return nil, fmt.Errorf("splat ship requires --said \"<Patch's words>\" (ship only after review)")
		}
	}

	env := map[string]string{
		"ASSET_STUDIO_ROOT": absRoot,
		"DAGGER_CHAR_ROOT":  filepath.Dir(absChar),
		"PYTHONPATH":        filepath.Join(absRoot, "workers", "py") + string(os.PathListSeparator) + filepath.Join(absRoot, "workers", "py", "gsplat") + string(os.PathListSeparator) + filepath.Join(absRoot, "workers", "py", "gsplat_suite", "scaffold"),
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		env["ASSET_STUDIO_BIN"] = exe
	}

	// 4. Orchestrated static-npc steps route cleanly to `workers/py/gsplat_suite/static-npc/static-npc`
	// with the explicit character directory path (zero DAGGER_CHAR_ROOT inference).
	staticNpc := filepath.Join(absRoot, "workers", "py", "gsplat_suite", "static-npc", "static-npc")
	if StaticNPCSteps[spec.ID] {
		if _, err := os.Stat(staticNpc); err == nil {
			cmd := []string{resolvePython(opts.Python), staticNpc, spec.ID, absChar}
			if strings.TrimSpace(opts.GPU) != "" {
				cmd = append(cmd, "--gpu", strings.TrimSpace(opts.GPU))
			}
			if strings.TrimSpace(opts.Size) != "" {
				cmd = append(cmd, "--size", strings.TrimSpace(opts.Size))
			}
			if strings.TrimSpace(opts.Said) != "" {
				cmd = append(cmd, "--said", opts.Said)
			}
			cmd = append(cmd, opts.ExtraArgs...)
			return &Plan{
				Tool:    spec,
				CharID:  charID,
				CharDir: absChar,
				WorkDir: absRoot,
				Command: cmd,
				Env:     env,
			}, nil
		}
	}

	// 4b. `hybrid` routes to `workers/py/gsplat_suite/hybrid/build_hybrid.sh <char-dir> [--out DIR] [--host HOST] [...]`.
	if spec.ID == "hybrid" {
		hybridSh := filepath.Join(absRoot, "workers", "py", "gsplat_suite", "hybrid", "build_hybrid.sh")
		if _, err := os.Stat(hybridSh); err == nil {
			cmd := []string{"bash", hybridSh, absChar}
			if strings.TrimSpace(opts.OutDir) != "" {
				absOut, outErr := filepath.Abs(strings.TrimSpace(opts.OutDir))
				if outErr != nil {
					absOut = strings.TrimSpace(opts.OutDir)
				}
				cmd = append(cmd, "--out", absOut)
			}
			if strings.TrimSpace(opts.GPU) != "" {
				cmd = append(cmd, "--host", strings.TrimSpace(opts.GPU))
			}
			cmd = append(cmd, opts.ExtraArgs...)
			return &Plan{
				Tool:    spec,
				CharID:  charID,
				CharDir: absChar,
				WorkDir: absRoot,
				Command: cmd,
				Env:     env,
			}, nil
		}
	}

	// 4b2. `meshy-hybrid` routes to the locked Meshy 4-View Clay -> 40-View L2 -> Selective Hybrid pipeline.
	if spec.ID == "meshy-hybrid" {
		scriptAbs := filepath.Join(absRoot, "workers", "py", "gsplat_suite", "hybrid", "meshy_hybrid_pipeline.py")
		cmd := []string{resolvePython(opts.Python), scriptAbs, "--subject", charID, "--workspace", absChar}
		if g := strings.TrimSpace(opts.GPU); g != "" {
			cmd = append(cmd, "--gpu", g)
		}
		cmd = append(cmd, opts.ExtraArgs...)
		return &Plan{
			Tool:    spec,
			CharID:  charID,
			CharDir: absChar,
			WorkDir: absRoot,
			Command: cmd,
			Env:     env,
		}, nil
	}

	// 4c. `eye-mask` with no manual args delegates to `dagger_char.py bound <id> --step eyes`
	// so it reads character/eye_picks.json, preserves <id>.pre-eyes.glb, and updates 09-game/bound/final/<id>.glb.
	if spec.ID == "eye-mask" && len(opts.ExtraArgs) == 0 {
		daggerCharPy := filepath.Join(absRoot, "workers", "py", "gsplat_suite", "character", "dagger_char.py")
		if _, err := os.Stat(daggerCharPy); err == nil {
			return &Plan{
				Tool:    spec,
				CharID:  charID,
				CharDir: absChar,
				WorkDir: absRoot,
				Command: []string{resolvePython(opts.Python), daggerCharPy, "bound", charID, "--step", "eyes"},
				Env:     env,
			}, nil
		}
	}

	if strings.HasPrefix(spec.Script, "native:") {
		return &Plan{
			Tool:    spec,
			CharID:  charID,
			CharDir: absChar,
			WorkDir: absChar,
			Native:  true,
			Env:     env,
		}, nil
	}

	ref := spec.Script
	extra := append([]string(nil), opts.ExtraArgs...)
	if len(spec.Tools) > 1 {
		matched := ""
		for _, t := range spec.Tools {
			f := strings.Fields(t)[0]
			if len(extra) > 0 && filepath.Base(f) == extra[0] {
				matched = t
			}
		}
		if matched != "" {
			ref = matched
			extra = extra[1:]
		}
	}

	parts := strings.Fields(ref)
	scriptAbs := filepath.Join(absRoot, filepath.FromSlash(parts[0]))
	prefixArgs := parts[1:]

	var cmd []string
	if strings.HasPrefix(parts[0], "workers/py/blender/") {
		cmd = []string{resolveBlender(opts.Blender), "-b", "-P", scriptAbs, "--"}
	} else {
		cmd = []string{resolvePython(opts.Python), scriptAbs}
	}
	cmd = append(cmd, prefixArgs...)
	cmd = append(cmd, extra...)

	return &Plan{
		Tool:    spec,
		CharID:  charID,
		CharDir: absChar,
		WorkDir: absChar,
		Command: cmd,
		Env:     env,
	}, nil
}
