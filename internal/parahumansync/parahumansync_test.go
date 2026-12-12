package parahumansync

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestExportParahumanData(t *testing.T) {
	src := t.TempDir()
	dst := filepath.Join(t.TempDir(), "bundle")

	write := func(rel, content string) {
		t.Helper()
		p := filepath.Join(src, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	write("bone-map.json", `{"schema":"parahuman-bone-map/1"}`)
	write("packs/mesh.aspack", "ASPK-mesh")
	write("packs/skeleton.aspack", "ASPK-skel")
	write("packs/targets-macro.aspack", "ASPK-macro")
	write("packs/targets-detail.aspack", "ASPK-detail")
	write("packs/garments.aspack", "ASPK-garments")
	write("faces/index.json", `{"schema":"parahuman-faces-index/1","layers":[]}`)
	write("garments/index.json", `{"schema":"parahuman-garments-index/1","textures":[]}`)
	write("wardrobe/index.json", `{"schema":"parahuman-wardrobe-index/1","pieces":[]}`)
	write("wardrobe/sources/raw.png", "should-be-skipped")
	write("wardrobe/audits/check.png", "should-be-skipped")

	res, err := Export(ExportOptions{SourceDir: src, TargetDir: dst})
	if err != nil {
		t.Fatalf("Export failed: %v", err)
	}
	if res.Schema != "parahuman-data/1" {
		t.Fatalf("unexpected schema %q", res.Schema)
	}
	if res.FileCount != 9 {
		t.Fatalf("expected 9 runtime files (sources/audits skipped), got %d", res.FileCount)
	}
	if _, err := os.Stat(filepath.Join(dst, "wardrobe", "sources", "raw.png")); !os.IsNotExist(err) {
		t.Fatalf("expected wardrobe/sources to be excluded by default")
	}

	raw, err := os.ReadFile(filepath.Join(dst, "manifest.json"))
	if err != nil {
		t.Fatalf("manifest.json missing: %v", err)
	}
	var m BundleManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("invalid manifest.json: %v", err)
	}
	if m.FacesIndex != "faces/index.json" || m.Garments != "garments/index.json" || m.GarmentsPack != "packs/garments.aspack" || m.Wardrobe != "wardrobe/index.json" {
		t.Fatalf("unexpected catalog pointers: %+v", m)
	}
	for _, f := range m.Files {
		if len(f.SHA256) != 64 {
			t.Fatalf("bad sha256 for %s: %q", f.Path, f.SHA256)
		}
	}
}

func TestExportParahumanOverlay(t *testing.T) {
	src := t.TempDir()
	dst := filepath.Join(t.TempDir(), "overlay")
	if err := os.MkdirAll(filepath.Join(src, "wardrobe", "hat"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "wardrobe", "index.json"), []byte(`{"schema":"parahuman-wardrobe-index/1","pieces":[]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "wardrobe", "hat", "slouch.glb"), []byte("GLB"), 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := Export(ExportOptions{SourceDir: src, TargetDir: dst, Overlay: true})
	if err != nil {
		t.Fatalf("Export overlay failed: %v", err)
	}
	if res.Schema != "parahuman-overlay/1" {
		t.Fatalf("expected parahuman-overlay/1 schema, got %q", res.Schema)
	}
	if res.FileCount != 2 || res.Wardrobe != "wardrobe/index.json" {
		t.Fatalf("unexpected overlay export summary: %+v", res)
	}
}
