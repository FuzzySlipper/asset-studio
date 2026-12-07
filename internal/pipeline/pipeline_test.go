package pipeline

import (
	"os"
	"path/filepath"
	"testing"
)

func TestAdoptAndStalenessPropagation(t *testing.T) {
	dir := t.TempDir()
	charDir := filepath.Join(dir, "hero_01")
	if err := os.MkdirAll(filepath.Join(charDir, "orbit", "vdtm"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(charDir, "generation.json"), []byte(`{"prompt":"knight","seed":42}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(charDir, "orbit", "vdtm", "proxy.glb"), []byte("glTF-fake-v1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(charDir, "orbit", "vdtm", "rig.json"), []byte(`{"bones":14}`), 0o644); err != nil {
		t.Fatal(err)
	}

	m, err := Adopt(charDir)
	if err != nil {
		t.Fatalf("Adopt failed: %v", err)
	}
	if m.Kind != KindCharacterVDTM {
		t.Fatalf("expected kind %s, got %s", KindCharacterVDTM, m.Kind)
	}
	if m.Stages["proxy-mesh"].Status != StatusDone || m.Stages["rig"].Status != StatusDone {
		t.Fatalf("expected proxy-mesh and rig done, got %v / %v", m.Stages["proxy-mesh"].Status, m.Stages["rig"].Status)
	}
	if err := Save(charDir, m); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	// Mutate proxy.glb and refresh proxy-mesh output hash; rig should become stale!
	if err := os.WriteFile(filepath.Join(charDir, "orbit", "vdtm", "proxy.glb"), []byte("glTF-fake-v2-modified"), 0o644); err != nil {
		t.Fatal(err)
	}
	reloaded, err := Load(charDir)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	dg, _, _ := FileDigest(filepath.Join(charDir, "orbit", "vdtm", "proxy.glb"))
	reloaded.Stages["proxy-mesh"].Outputs[0].SHA256 = dg
	RefreshStaleness(charDir, reloaded)

	if !reloaded.Stages["rig"].Stale {
		t.Fatalf("expected rig to be marked stale when upstream proxy.glb hash changed")
	}
}

func TestAdoptArt2DBatchAndDiscover(t *testing.T) {
	ws := t.TempDir()
	batchDir := filepath.Join(ws, "potion_icons")
	if err := os.MkdirAll(batchDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(batchDir, "batch-spec.json"), []byte(`{"schema":"asset-studio/batch-spec/1"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(batchDir, "sheet.png"), []byte("png"), 0o644); err != nil {
		t.Fatal(err)
	}

	list, err := DiscoverWorkspace(ws)
	if err != nil {
		t.Fatalf("DiscoverWorkspace failed: %v", err)
	}
	if len(list) != 1 || list[0].Kind != KindArt2DBatch {
		t.Fatalf("unexpected discovery result: %+v", list)
	}
	down := DownstreamStages("batch-spec", []Track{TrackArt2D})
	if len(down) != 4 {
		t.Fatalf("expected 4 downstream stages for batch-spec, got %v", down)
	}
}
