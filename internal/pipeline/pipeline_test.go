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

func TestUnifiedFourStageSpineOrderAndStaleness(t *testing.T) {
	stages := StagesForTracks([]Track{TrackParahuman, TrackVDTM, TrackSplat})
	orderOf := map[string]int{}
	trackOf := map[string]Track{}
	for idx, s := range stages {
		orderOf[s.ID] = idx
		trackOf[s.ID] = s.Track
	}
	wantSeq := []string{"parahuman-params", "parahuman-proxy", "orbit-guide", "orbit-bank", "rig", "vdtm-texture", "vdtm-pack", "splat-prep"}
	for i := 1; i < len(wantSeq); i++ {
		a, b := wantSeq[i-1], wantSeq[i]
		if orderOf[a] >= orderOf[b] {
			t.Fatalf("expected %s (idx=%d) before %s (idx=%d)", a, orderOf[a], b, orderOf[b])
		}
	}
	if trackOf["vdtm-texture"] != TrackShared {
		t.Fatalf("expected vdtm-texture on TrackShared as Stage 3 universal core, got %s", trackOf["vdtm-texture"])
	}
	down := DownstreamStages("parahuman-proxy", []Track{TrackParahuman, TrackVDTM, TrackSplat})
	has := map[string]bool{}
	for _, id := range down {
		has[id] = true
	}
	for _, expected := range []string{"orbit-guide", "orbit-bank", "rig", "vdtm-texture", "vdtm-pack", "splat-prep"} {
		if !has[expected] {
			t.Fatalf("expected %s downstream of parahuman-proxy, got %v", expected, down)
		}
	}
}

func TestAdoptStage3TexturedGLBArtifacts(t *testing.T) {
	dir := t.TempDir()
	vdtmDir := filepath.Join(dir, "orbit", "vdtm")
	if err := os.MkdirAll(vdtmDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"proxy.glb", "textured.glb", "texture.png", "orm.png", "texture_proof.png"} {
		if err := os.WriteFile(filepath.Join(vdtmDir, f), []byte("stub-"+f), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	m, err := Adopt(dir)
	if err != nil {
		t.Fatalf("Adopt failed: %v", err)
	}
	st := m.Stages["vdtm-texture"]
	if st == nil || st.Status != StatusDone {
		t.Fatalf("expected vdtm-texture stage done, got %+v", st)
	}
	got := map[string]bool{}
	for _, o := range st.Outputs {
		got[o.Key] = true
	}
	for _, want := range []string{"textured_glb", "texture_png", "orm_png", "texture_proof"} {
		if !got[want] {
			t.Fatalf("expected Stage 3 artifact %q adopted on vdtm-texture, got %+v", want, st.Outputs)
		}
	}
}

func TestAdoptStage4UnifiedSplatArtifacts(t *testing.T) {
	dir := t.TempDir()
	vdtmDir := filepath.Join(dir, "orbit", "vdtm")
	splatDir := filepath.Join(dir, "orbit", "splat")
	if err := os.MkdirAll(vdtmDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(splatDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"proxy.glb", "textured.glb", "texture.png"} {
		if err := os.WriteFile(filepath.Join(vdtmDir, f), []byte("stub-"+f), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range []string{"splat_init.npz", "transforms.json", "splat_baked.npz", "bake_metrics.json", "character.json", "character.vsplat", "hybrid.glb", "splat_proof.png", "core.glb", "normals.bin"} {
		if err := os.WriteFile(filepath.Join(splatDir, f), []byte("stub-"+f), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	m, err := Adopt(dir)
	if err != nil {
		t.Fatalf("Adopt failed: %v", err)
	}
	if m.Kind != KindCharacterHybrid {
		t.Fatalf("expected KindCharacterHybrid when both vdtm and orbit/splat exist, got %s", m.Kind)
	}
	for _, stageID := range []string{"splat-prep", "splat-bake", "splat-export"} {
		st := m.Stages[stageID]
		if st == nil || st.Status != StatusDone {
			t.Fatalf("expected %s stage done, got %+v", stageID, st)
		}
	}
	exp := m.Stages["splat-export"]
	got := map[string]bool{}
	for _, o := range exp.Outputs {
		got[o.Key] = true
	}
	for _, want := range []string{"character_json", "character_vsplat", "hybrid_glb", "splat_proof"} {
		if !got[want] {
			t.Fatalf("expected Stage 4b artifact %q adopted on splat-export, got %+v", want, exp.Outputs)
		}
	}
}

func TestAdoptParahumanOnlyWorkspace(t *testing.T) {
	ws := t.TempDir()
	charDir := filepath.Join(ws, "amiga_acolyte")
	if err := os.MkdirAll(charDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(charDir, "parahuman.json"), []byte(`{"preset":"adult_f"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(charDir, "generation.json"), []byte(`{"prompt":"amiga rpg acolyte","style":"amiga","seed":123}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(charDir, "source.png"), []byte("png-stub"), 0o644); err != nil {
		t.Fatal(err)
	}

	m, err := Adopt(charDir)
	if err != nil {
		t.Fatalf("Adopt failed: %v", err)
	}
	if m.Kind != KindCharacterParahuman {
		t.Fatalf("expected kind %s, got %s (tracks=%v)", KindCharacterParahuman, m.Kind, m.Tracks)
	}
	if len(m.Tracks) != 1 || m.Tracks[0] != TrackParahuman {
		t.Fatalf("expected tracks [%s], got %v", TrackParahuman, m.Tracks)
	}
	if m.Concept.Prompt != "amiga rpg acolyte" {
		t.Fatalf("expected prompt populated from generation.json, got %q", m.Concept.Prompt)
	}
	st := m.Stages["parahuman-params"]
	if st == nil || st.Status != StatusDone {
		t.Fatalf("expected parahuman-params done, got %+v", st)
	}

	items, err := DiscoverWorkspace(ws)
	if err != nil {
		t.Fatalf("DiscoverWorkspace failed: %v", err)
	}
	if len(items) != 1 || items[0].Kind != KindCharacterParahuman {
		t.Fatalf("unexpected workspace discovery: %+v", items)
	}
	if items[0].ThumbnailPath != "amiga_acolyte/source.png" {
		t.Fatalf("expected source.png thumbnail, got %q", items[0].ThumbnailPath)
	}
}

func TestSpriteTrackStagesAndAdopt(t *testing.T) {
	stages := StagesForTracks([]Track{TrackSprite})
	got := make([]string, 0, len(stages))
	for _, s := range stages {
		got = append(got, s.ID)
	}
	want := []string{"concept", "reference", "sprite-poses", "sprite-align", "sprite-export"}
	if len(got) != len(want) {
		t.Fatalf("StagesForTracks([sprite]) = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("stage[%d] = %q, want %q (all=%v)", i, got[i], want[i], got)
		}
	}

	ws := t.TempDir()
	dir := filepath.Join(ws, "guard_sprite")
	if err := os.MkdirAll(filepath.Join(dir, "sprites", "poses"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sprite.json"), []byte(`{"schema":"character-sprite/1","id":"guard_sprite","name":"Guard","world_height_m":1.75,"style_prompt":"retro guard","poses":[{"id":"stand_ready","layout":"2x2","source_path":"sprites/poses/stand_ready.png"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sprites", "poses", "stand_ready.png"), []byte("png"), 0o644); err != nil {
		t.Fatal(err)
	}

	m, err := Adopt(dir)
	if err != nil {
		t.Fatalf("Adopt failed: %v", err)
	}
	if m.Kind != KindCharacterSprite {
		t.Fatalf("expected KindCharacterSprite, got %s", m.Kind)
	}
	if len(m.Tracks) != 1 || m.Tracks[0] != TrackSprite {
		t.Fatalf("expected [sprite] track, got %v", m.Tracks)
	}
	if m.Stages["sprite-poses"] == nil || m.Stages["sprite-poses"].Status != StatusDone {
		t.Fatalf("expected sprite-poses done, got %+v", m.Stages["sprite-poses"])
	}

	items, err := DiscoverWorkspace(ws)
	if err != nil {
		t.Fatalf("DiscoverWorkspace failed: %v", err)
	}
	if len(items) != 1 || items[0].Kind != KindCharacterSprite {
		t.Fatalf("unexpected workspace discovery: %+v", items)
	}
}
