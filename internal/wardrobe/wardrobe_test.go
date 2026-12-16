package wardrobe

import (
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/providers/comfy"
)

func TestLoadIndexAndReadAssetWardrobe(t *testing.T) {
	tmp := t.TempDir()
	// Empty dir returns empty index without error
	idx, err := LoadIndex(tmp)
	if err != nil {
		t.Fatalf("LoadIndex empty: %v", err)
	}
	if len(idx.Pieces) != 0 {
		t.Fatalf("expected 0 pieces, got %d", len(idx.Pieces))
	}

	// Write index.json and verify filtering
	idxDoc := Index{
		Schema: IndexSchema,
		Pieces: []PieceEntry{
			{ID: "riding-cuffed", Slot: "boots", Label: "Riding Cuffed", File: "boots/riding-cuffed.glb", Tris: 2400},
			{ID: "scout-3plate", Slot: "pauldrons", Label: "Scout 3-Plate", File: "pauldrons/scout-3plate.glb", Tris: 1998},
		},
	}
	raw, _ := json.Marshal(idxDoc)
	if err := os.WriteFile(filepath.Join(tmp, "index.json"), raw, 0o644); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadIndex(tmp)
	if err != nil {
		t.Fatalf("LoadIndex populated: %v", err)
	}
	if got := len(FilterBySlot(loaded.Pieces, "boots")); got != 1 {
		t.Fatalf("expected 1 boot, got %d", got)
	}

	// Verify ReadAssetWardrobe ignores "none"/"procedural" and validates slots
	assetDir := filepath.Join(tmp, "asset")
	if err := os.MkdirAll(assetDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ph := `{"preset":"mpfb-soldier","wardrobe":{"boots":"riding-cuffed","pauldrons":"scout-3plate","belt":"procedural","helmet":"none"}}`
	if err := os.WriteFile(filepath.Join(assetDir, "parahuman.json"), []byte(ph), 0o644); err != nil {
		t.Fatal(err)
	}
	wm, err := ReadAssetWardrobe(assetDir)
	if err != nil {
		t.Fatalf("ReadAssetWardrobe: %v", err)
	}
	if len(wm) != 2 || wm["boots"] != "riding-cuffed" || wm["pauldrons"] != "scout-3plate" {
		t.Fatalf("unexpected wardrobe map: %+v", wm)
	}
}

func TestBuildBLIP3DGraphModes(t *testing.T) {
	// Text mode
	gText := comfy.BuildBLIP3DGraph(comfy.BLIP3DOptions{
		Prompt:         "a leather riding boot",
		Seed:           42,
		FilenamePrefix: "test_boot",
	})
	n10 := gText["10"].(map[string]any)["inputs"].(map[string]any)
	if n10["input_mode"] != "text" {
		t.Fatalf("expected text mode, got %v", n10["input_mode"])
	}
	if _, ok := gText["11"]; !ok {
		t.Fatalf("expected SaveGLB node 11")
	}

	// Multi-image mode
	gMulti := comfy.BuildBLIP3DGraph(comfy.BLIP3DOptions{
		Prompt:         "<Picture 1> is front, <Picture 2> is side",
		Images:         []string{"a.png", "b.png"},
		Seed:           7,
		FilenamePrefix: "test_pauldron",
	})
	m10 := gMulti["10"].(map[string]any)["inputs"].(map[string]any)
	if m10["input_mode"] != "multiple images" {
		t.Fatalf("expected multiple images mode, got %v", m10["input_mode"])
	}
	if _, ok := m10["mask_2"]; !ok {
		t.Fatalf("expected mask_2 wired to LoadImage 2")
	}
}

func TestMultiview3DBackendGraphsAndViewPrep(t *testing.T) {
	for _, b := range []string{"blip3d", "pixal3d-mv", "hunyuan-mv"} {
		if !IsValidBackend(b) {
			t.Fatalf("expected %q to be a valid backend", b)
		}
	}
	if IsValidBackend("unknown-3d") {
		t.Fatalf("expected unknown-3d to be rejected")
	}

	// Pixal3D MV graph must include RemeshMesh between dec_shape and decimate
	gp := comfy.BuildPixal3DMVGraph(comfy.Pixal3DMVOptions{
		Front: "f.png", Left: "l.png", Back: "b.png", Right: "r.png", Seed: 42, FilenamePrefix: "test_p3d",
	})
	remesh := gp["remesh"].(map[string]any)
	if remesh["class_type"] != "RemeshMesh" {
		t.Fatalf("expected RemeshMesh node, got %v", remesh["class_type"])
	}
	remeshIn := remesh["inputs"].(map[string]any)
	if remeshIn["sign_mode"] != "solid" || remeshIn["sign_mode.fill"] != 20.0 {
		t.Fatalf("unexpected RemeshMesh sign_mode inputs: %+v", remeshIn)
	}
	decIn := gp["decimate"].(map[string]any)["inputs"].(map[string]any)
	if ref := decIn["mesh"].([]any); ref[0] != "remesh" {
		t.Fatalf("expected decimate to consume remesh output, got %v", ref)
	}
	condIn := gp["cond"].(map[string]any)["inputs"].(map[string]any)
	for _, dir := range []string{"front", "left", "back", "right"} {
		if _, ok := condIn[dir]; !ok {
			t.Fatalf("expected Pixal3DMultiViewConditioning to wire %s", dir)
		}
	}

	// Hunyuan3D v2 MV graph must wire CLIPVisionEncode for each view + VoxelToMesh -> SaveGLB
	gh := comfy.BuildHunyuan3DMVGraph(comfy.Hunyuan3DMVOptions{
		Front: "f.png", Left: "l.png", Back: "b.png", Right: "r.png", Seed: 42, FilenamePrefix: "test_hy",
	})
	hCond := gh["cond"].(map[string]any)["inputs"].(map[string]any)
	for _, dir := range []string{"front", "left", "back", "right"} {
		if _, ok := hCond[dir]; !ok {
			t.Fatalf("expected Hunyuan3Dv2ConditioningMultiView to wire %s", dir)
		}
	}
	if gh["mesh"].(map[string]any)["class_type"] != "VoxelToMesh" {
		t.Fatalf("expected VoxelToMesh node")
	}

	// PrepareMultiviewImages: tight alpha crop + background composite + mirrorSide Left -> Right
	tmp := t.TempDir()
	writeCutout := func(name string, fill color.NRGBA) string {
		im := image.NewNRGBA(image.Rect(0, 0, 128, 128))
		for y := 24; y < 104; y++ {
			for x := 40; x < 88; x++ {
				// Asymmetric bright marker on left side (x < 50) to verify horizontal mirror
				c := fill
				if x < 50 {
					c = color.NRGBA{R: 250, G: 10, B: 10, A: 255}
				}
				im.SetNRGBA(x, y, c)
			}
		}
		p := filepath.Join(tmp, name)
		f, err := os.Create(p)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if err := png.Encode(f, im); err != nil {
			t.Fatal(err)
		}
		return p
	}
	fPath := writeCutout("front.png", color.NRGBA{R: 40, G: 120, B: 200, A: 255})
	lPath := writeCutout("left.png", color.NRGBA{R: 40, G: 200, B: 120, A: 255})
	bPath := writeCutout("back.png", color.NRGBA{R: 200, G: 120, B: 40, A: 255})

	prep, err := PrepareMultiviewImages(
		MultiviewSet{Front: fPath, Left: lPath, Back: bPath},
		filepath.Join(tmp, "out"),
		"bracer",
		color.RGBA{R: 0, G: 0, B: 0, A: 255},
		1.10,
		true, // mirror Left -> Right
	)
	if err != nil {
		t.Fatalf("PrepareMultiviewImages: %v", err)
	}
	if prep.Front == "" || prep.Left == "" || prep.Back == "" || prep.Right == "" {
		t.Fatalf("expected all 4 prepped views including mirrored right, got %+v", prep)
	}
	// Verify output size is 1024x1024 and corners are pure black
	rf, err := os.Open(prep.Right)
	if err != nil {
		t.Fatal(err)
	}
	defer rf.Close()
	rImg, err := png.Decode(rf)
	if err != nil {
		t.Fatal(err)
	}
	if rImg.Bounds().Dx() != 1024 || rImg.Bounds().Dy() != 1024 {
		t.Fatalf("expected 1024x1024 output, got %v", rImg.Bounds())
	}
	cr, cg, cb, _ := rImg.At(2, 2).RGBA()
	if cr != 0 || cg != 0 || cb != 0 {
		t.Fatalf("expected black background corner, got (%d,%d,%d)", cr, cg, cb)
	}
}

func TestOpenSlotsAndOverlayMerge(t *testing.T) {
	for _, good := range []string{"boots", "hat", "horns", "neck", "pack", "satchel", "bandolier", "wings", "tail", "holster", "cloak-pin", "slot_2"} {
		if !IsValidSlot(good) {
			t.Fatalf("expected slot %q to be valid", good)
		}
	}
	for _, bad := range []string{"", "Upper", "../escape", "bad slot", "-leading"} {
		if IsValidSlot(bad) {
			t.Fatalf("expected slot %q to be rejected", bad)
		}
	}

	base := filepath.Join(t.TempDir(), "base")
	overlay := filepath.Join(t.TempDir(), "overlay")
	if err := os.MkdirAll(filepath.Join(base, "boots"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(overlay, "boots"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(overlay, "hat"), 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(base, "boots", "shared.glb"), []byte("base"), 0o644)
	_ = os.WriteFile(filepath.Join(overlay, "boots", "shared.glb"), []byte("overlay"), 0o644)
	_ = os.WriteFile(filepath.Join(overlay, "hat", "slouch.glb"), []byte("hat"), 0o644)

	baseIdx, _ := json.Marshal(Index{
		Schema: IndexSchema,
		Pieces: []PieceEntry{{ID: "shared", Slot: "boots", Label: "Base Boot", File: "boots/shared.glb"}},
	})
	overIdx, _ := json.Marshal(Index{
		Schema: IndexSchema,
		Pieces: []PieceEntry{
			{ID: "shared", Slot: "boots", Label: "Overlay Boot", File: "boots/shared.glb"},
			{ID: "slouch", Slot: "hat", Label: "Slouch Hat", File: "hat/slouch.glb"},
		},
	})
	_ = os.WriteFile(filepath.Join(base, "index.json"), baseIdx, 0o644)
	_ = os.WriteFile(filepath.Join(overlay, "index.json"), overIdx, 0o644)

	merged, err := LoadMergedIndex(base, overlay)
	if err != nil {
		t.Fatalf("LoadMergedIndex: %v", err)
	}
	if len(merged.Pieces) != 2 {
		t.Fatalf("expected 2 merged pieces, got %d", len(merged.Pieces))
	}
	for _, p := range merged.Pieces {
		if p.Slot == "boots" && p.Label != "Overlay Boot" {
			t.Fatalf("expected overlay to override boots/shared, got %+v", p)
		}
	}
	if gotDir, ok := ResolvePieceDir([]string{base, overlay}, "boots", "shared"); !ok || gotDir != overlay {
		t.Fatalf("expected ResolvePieceDir to prefer overlay, got (%q, %v)", gotDir, ok)
	}
	if gotDir, ok := ResolvePieceDir([]string{base, overlay}, "hat", "slouch"); !ok || gotDir != overlay {
		t.Fatalf("expected ResolvePieceDir to resolve hat/slouch from overlay, got (%q, %v)", gotDir, ok)
	}
}
