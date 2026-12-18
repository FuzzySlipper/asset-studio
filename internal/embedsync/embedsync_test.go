package embedsync

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestExportSelectedBundlesAndManifest(t *testing.T) {
	src := t.TempDir()
	dst := filepath.Join(t.TempDir(), "vendor", "asset-studio")

	files := map[string]string{
		"vdtm-viewer.bundle.mjs":   "export const vdtm = 1;\n",
		"vdtm-viewer.css":          ".as-vdtm-host{}\n",
		"mesh-viewer.bundle.mjs":   "export const mesh = 2;\n",
		"mesh-viewer.css":          ".as-mesh-host{}\n",
		"splat-viewer.bundle.mjs":  "export const splat = 4;\n",
		"splat-viewer.css":         ".as-splat-host{}\n",
		"binary-gsplat-worker.js":  "self.onmessage = () => {};\n",
		"sog-worker.js":            "self.onmessage = () => {};\n",
		"all-viewers.bundle.mjs":   "export const all = 3;\n",
		"all-viewers.css":          ".all{}\n",
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(src, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	commit := "abc123def456"
	manifest := EmbedManifest{
		Schema:  "asset-studio-embed/1",
		BuiltAt: "2026-12-06T20:00:00Z",
		Source:  SourceMeta{Commit: &commit, Dirty: false},
		Bundles: map[string]BundleInfo{
			"vdtm":  {JS: "vdtm-viewer.bundle.mjs", CSS: "vdtm-viewer.css"},
			"mesh":  {JS: "mesh-viewer.bundle.mjs", CSS: "mesh-viewer.css"},
			"splat": {JS: "splat-viewer.bundle.mjs", CSS: "splat-viewer.css", Assets: []string{"binary-gsplat-worker.js", "sog-worker.js"}},
			"all":   {JS: "all-viewers.bundle.mjs", CSS: "all-viewers.css", Assets: []string{"binary-gsplat-worker.js", "sog-worker.js"}},
		},
	}
	raw, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(src, "embed-manifest.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	// Default export excludes "all" and copies modular bundles + worker assets
	res, err := Export(ExportOptions{SourceDir: src, TargetDir: dst})
	if err != nil {
		t.Fatalf("Export failed: %v", err)
	}
	if len(res.Bundles) != 3 || res.Bundles[0] != "mesh" || res.Bundles[1] != "splat" || res.Bundles[2] != "vdtm" {
		t.Fatalf("unexpected bundles: %+v", res.Bundles)
	}
	if len(res.Files) != 8 {
		t.Fatalf("expected 8 files (6 bundle js/css + 2 workers), got %d", len(res.Files))
	}
	for _, worker := range []string{"binary-gsplat-worker.js", "sog-worker.js"} {
		if _, err := os.Stat(filepath.Join(dst, worker)); err != nil {
			t.Fatalf("missing exported worker asset %s: %v", worker, err)
		}
	}
	if _, err := os.Stat(filepath.Join(dst, "asset-studio-embed.json")); err != nil {
		t.Fatalf("missing stamped target manifest: %v", err)
	}

	// Filtered export with --only splat includes worker sidecars
	dstSplat := filepath.Join(t.TempDir(), "only-splat")
	resSplat, err := Export(ExportOptions{SourceDir: src, TargetDir: dstSplat, Only: []string{"splat"}})
	if err != nil {
		t.Fatalf("splat Export failed: %v", err)
	}
	if len(resSplat.Files) != 4 {
		t.Fatalf("expected 4 files for --only splat, got %d: %+v", len(resSplat.Files), resSplat.Files)
	}

	// Combining splat + all deduplicates shared worker assets
	dstBoth := filepath.Join(t.TempDir(), "splat-and-all")
	resBoth, err := Export(ExportOptions{SourceDir: src, TargetDir: dstBoth, Only: []string{"splat", "all"}})
	if err != nil {
		t.Fatalf("splat+all Export failed: %v", err)
	}
	if len(resBoth.Files) != 6 {
		t.Fatalf("expected 6 deduplicated files for splat+all, got %d: %+v", len(resBoth.Files), resBoth.Files)
	}

	// Filtered export with --only vdtm
	dst2 := filepath.Join(t.TempDir(), "only-vdtm")
	res2, err := Export(ExportOptions{SourceDir: src, TargetDir: dst2, Only: []string{"vdtm"}})
	if err != nil {
		t.Fatalf("filtered Export failed: %v", err)
	}
	if len(res2.Bundles) != 1 || res2.Bundles[0] != "vdtm" {
		t.Fatalf("unexpected filtered bundles: %+v", res2.Bundles)
	}

	// Unknown bundle fails cleanly
	if _, err := Export(ExportOptions{SourceDir: src, TargetDir: dst2, Only: []string{"bogus"}}); err == nil {
		t.Fatalf("expected error for unknown bundle")
	}
}

func TestExportParacritterEditorBundle(t *testing.T) {
	src := t.TempDir()
	dst := filepath.Join(t.TempDir(), "vendor", "paracritter")
	_ = os.WriteFile(filepath.Join(src, "paracritter-editor.bundle.mjs"), []byte("export const paracritter = 1;\n"), 0o644)
	_ = os.WriteFile(filepath.Join(src, "paracritter-editor.css"), []byte(".as-ed{}\n"), 0o644)
	manifest := EmbedManifest{
		Schema:  "asset-studio-embed/1",
		BuiltAt: "2026-12-18T00:00:00Z",
		Bundles: map[string]BundleInfo{
			"paracritter-editor": {JS: "paracritter-editor.bundle.mjs", CSS: "paracritter-editor.css"},
		},
	}
	raw, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(src, "embed-manifest.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := Export(ExportOptions{SourceDir: src, TargetDir: dst, Only: []string{"paracritter-editor"}})
	if err != nil {
		t.Fatalf("paracritter-editor Export failed: %v", err)
	}
	if len(res.Bundles) != 1 || res.Bundles[0] != "paracritter-editor" || len(res.Files) != 2 {
		t.Fatalf("unexpected export result: %+v", res)
	}
	if _, err := os.Stat(filepath.Join(dst, "paracritter-editor.bundle.mjs")); err != nil {
		t.Fatalf("missing exported bundle js: %v", err)
	}
}
