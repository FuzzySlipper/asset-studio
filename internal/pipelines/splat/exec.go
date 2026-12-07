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
	ExtraArgs []string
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

	if strings.HasPrefix(spec.Script, "native:") {
		return &Plan{
			Tool:    spec,
			CharID:  charID,
			CharDir: absChar,
			WorkDir: absChar,
			Native:  true,
		}, nil
	}

	ref := spec.Script
	extra := append([]string(nil), opts.ExtraArgs...)
	if len(spec.Tools) > 1 {
		names := make([]string, 0, len(spec.Tools))
		matched := ""
		for _, t := range spec.Tools {
			f := strings.Fields(t)[0]
			names = append(names, filepath.Base(f))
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
		Env: map[string]string{
			"ASSET_STUDIO_ROOT": absRoot,
			"PYTHONPATH":        filepath.Join(absRoot, "workers", "py"),
		},
	}, nil
}
