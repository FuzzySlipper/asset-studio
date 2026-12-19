package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func buildStudioForParabotTest(t *testing.T) (string, string) {
	t.Helper()
	repoRoot, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	bin := filepath.Join(t.TempDir(), "studio")
	cmd := exec.Command("go", "build", "-o", bin, ".")
	cmd.Dir = filepath.Join(repoRoot, "cmd", "studio")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build studio: %v\n%s", err, string(out))
	}
	return bin, repoRoot
}

func TestParabotCLIListAssembleExportValidate(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	tmp := t.TempDir()

	// 1. studio parabot list-parts --family biped-bot --json
	cmd := exec.Command(bin, "parabot", "list-parts", "--family", "biped-bot", "--json")
	cmd.Dir = repoRoot
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("list-parts failed: %v\n%s", err, string(out))
	}
	var listRes map[string]any
	if err := json.Unmarshal(out, &listRes); err != nil {
		t.Fatalf("parse list-parts json: %v\n%s", err, string(out))
	}
	if cnt, _ := listRes["count"].(float64); cnt != 15 {
		t.Fatalf("expected 15 biped-bot starter parts, got %v", cnt)
	}

	// 2. studio parabot assemble <recipe.json> --out <out.glb> --manifest-out <m.json> --json
	recipePath := filepath.Join(repoRoot, "packages", "parabot-data", "samples", "biped-bot.recipe.json")
	assembledGlb := filepath.Join(tmp, "bot.glb")
	manifestOut := filepath.Join(tmp, "bot.manifest.json")
	cmd = exec.Command(bin, "parabot", "assemble", recipePath, "--out", assembledGlb, "--manifest-out", manifestOut, "--json")
	cmd.Dir = repoRoot
	out, err = cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("assemble failed: %v\n%s", err, string(out))
	}
	var asmRes map[string]any
	if err := json.Unmarshal(out, &asmRes); err != nil {
		t.Fatalf("parse assemble json: %v\n%s", err, string(out))
	}
	if ok, _ := asmRes["ok"].(bool); !ok {
		t.Fatalf("expected assemble ok=true, got %s", string(out))
	}
	if _, err := os.Stat(assembledGlb); err != nil {
		t.Fatalf("expected assembled GLB at %s: %v", assembledGlb, err)
	}
	if _, err := os.Stat(manifestOut); err != nil {
		t.Fatalf("expected manifest at %s: %v", manifestOut, err)
	}

	// 3. studio parabot export-glb <recipe.json> --out <anim.glb> --clips builtin --json
	animGlb := filepath.Join(tmp, "bot-anim.glb")
	cmd = exec.Command(bin, "parabot", "export-glb", recipePath, "--out", animGlb, "--clips", "builtin", "--json")
	cmd.Dir = repoRoot
	out, err = cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("export-glb failed: %v\n%s", err, string(out))
	}
	var expRes map[string]any
	if err := json.Unmarshal(out, &expRes); err != nil {
		t.Fatalf("parse export-glb json: %v\n%s", err, string(out))
	}
	clips, _ := expRes["clipNames"].([]any)
	if len(clips) != 6 {
		t.Fatalf("expected 6 builtin biped-bot clips (Standing-Idle, Walk, Wave, Point, Limp, Crawl), got %v", clips)
	}

	// 4. studio parabot validate <anim.glb> --rig mixamo-22 --motion-audit --json
	cmd = exec.Command(bin, "parabot", "validate", animGlb, "--rig", "mixamo-22", "--motion-audit", "--json")
	cmd.Dir = repoRoot
	out, err = cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("validate failed: %v\n%s", err, string(out))
	}
	var valRes map[string]any
	if err := json.Unmarshal(out, &valRes); err != nil {
		t.Fatalf("parse validate json: %v\n%s", err, string(out))
	}
	if ok, _ := valRes["ok"].(bool); !ok {
		t.Fatalf("expected validate ok=true, got %s", string(out))
	}

	// 5. studio parabot export-glb --headless --clips fps + validate --motion-audit (#11960)
	fpsGlb := filepath.Join(tmp, "bot-fps-headless.glb")
	cmd = exec.Command(bin, "parabot", "export-glb", recipePath, "--headless", "--clips", "fps", "--out", fpsGlb, "--json")
	cmd.Dir = repoRoot
	out, err = cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("headless fps export-glb failed: %v\n%s", err, string(out))
	}
	var fpsRes map[string]any
	if err := json.Unmarshal(out, &fpsRes); err != nil {
		t.Fatalf("parse headless fps export-glb json: %v\n%s", err, string(out))
	}
	if hl, _ := fpsRes["headless"].(bool); !hl {
		t.Fatalf("expected headless=true in export-glb output, got %s", string(out))
	}
	if eye, ok := fpsRes["eyeMidpoint"].([]any); !ok || len(eye) != 3 {
		t.Fatalf("expected 3-element eyeMidpoint in export-glb output, got %s", string(out))
	}
	fpsClips, _ := fpsRes["clipNames"].([]any)
	if len(fpsClips) != 7 {
		t.Fatalf("expected 7 FPS weapon clips, got %v", fpsClips)
	}
	cmd = exec.Command(bin, "parabot", "validate", fpsGlb, "--rig", "mixamo-22", "--motion-audit", "--json")
	cmd.Dir = repoRoot
	out, err = cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("headless fps validate failed: %v\n%s", err, string(out))
	}
	var fpsVal map[string]any
	if err := json.Unmarshal(out, &fpsVal); err != nil {
		t.Fatalf("parse headless fps validate json: %v\n%s", err, string(out))
	}
	if ok, _ := fpsVal["ok"].(bool); !ok {
		t.Fatalf("expected headless fps validate ok=true, got %s", string(out))
	}

	// 5. studio parabot compile-part <single .sand3d.py> --out-dir <tmp> --json (when Blender is installed)
	if _, err := exec.LookPath("blender"); err == nil {
		scriptPath := filepath.Join(repoRoot, "packages", "parabot-data", "sources", "biped-bot", "head-visor-box.sand3d.py")
		compileOutDir := filepath.Join(tmp, "compiled")
		cmd = exec.Command(bin, "parabot", "compile-part", scriptPath, "--out-dir", compileOutDir, "--json")
		cmd.Dir = repoRoot
		out, err = cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("compile-part failed: %v\n%s", err, string(out))
		}
		var compRes map[string]any
		if err := json.Unmarshal(out, &compRes); err != nil {
			t.Fatalf("parse compile-part json: %v\n%s", err, string(out))
		}
		if ok, _ := compRes["ok"].(bool); !ok {
			t.Fatalf("expected compile-part ok=true, got %s", string(out))
		}
		if _, err := os.Stat(filepath.Join(compileOutDir, "head-visor-box.glb")); err != nil {
			t.Fatalf("expected compiled GLB: %v", err)
		}
		if _, err := os.Stat(filepath.Join(compileOutDir, "head-visor-box.part.json")); err != nil {
			t.Fatalf("expected compiled part.json: %v", err)
		}
	}
}
