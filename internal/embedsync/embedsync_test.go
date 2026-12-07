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
		"vdtm-viewer.bundle.mjs":  "export const vdtm = 1;\n",
		"vdtm-viewer.css":         ".as-vdtm-host{}\n",
		"mesh-viewer.bundle.mjs":  "export const mesh = 2;\n",
		"mesh-viewer.css":         ".as-mesh-host{}\n",
		"all-viewers.bundle.mjs":  "export const all = 3;\n",
		"all-viewers.css":         ".all{}\n",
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
			"vdtm": {JS: "vdtm-viewer.bundle.mjs", CSS: "vdtm-viewer.css"},
			"mesh": {JS: "mesh-viewer.bundle.mjs", CSS: "mesh-viewer.css"},
			"all":  {JS: "all-viewers.bundle.mjs", CSS: "all-viewers.css"},
		},
	}
	raw, _ := json.Marshal(manifest)
	if err := os.WriteFile(filepath.Join(src, "embed-manifest.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}

	// Default export excludes "all" and copies modular bundles
	res, err := Export(ExportOptions{SourceDir: src, TargetDir: dst})
	if err != nil {
		t.Fatalf("Export failed: %v", err)
	}
	if len(res.Bundles) != 2 || res.Bundles[0] != "mesh" || res.Bundles[1] != "vdtm" {
		t.Fatalf("unexpected bundles: %+v", res.Bundles)
	}
	if len(res.Files) != 4 {
		t.Fatalf("expected 4 files, got %d", len(res.Files))
	}
	if _, err := os.Stat(filepath.Join(dst, "asset-studio-embed.json")); err != nil {
		t.Fatalf("missing stamped target manifest: %v", err)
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
