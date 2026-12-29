package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const voxelTestModels = `[
  {"type": "asset", "id": "wall", "file": "wall.png", "sampling": "nearest"},
  {"type": "surface_set", "id": "set", "surfaces": {"steel": {"texture": "wall"}, "acid": {"color": "#40ff40", "glow": "#40ff40"}}},
  {"type": "voxel_model", "id": "drum", "surfaces": "set", "cube": 0.0625, "size": [4, 4, 5],
    "legend": {"s": "steel", "a": {"surface": "acid", "part": "acid"}},
    "layers": [{"times": 4, "rows": ["ssss", "ssss", "ssss", "ssss"]}, {"rows": ["....", ".aa.", ".aa.", "...."]}],
    "clips": {"idle": {"motions": [{"motion": "pulse", "part": "acid"}]}, "death": {"motions": [{"motion": "shatter"}]}}}
]
`

func TestVoxelModelCommands(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	if _, err := os.Stat(filepath.Join(repoRoot, "apps", "node-worker", "dist", "main.js")); err != nil {
		t.Skip("the Node worker is not built")
	}
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }
	run := func(wantOK bool, args ...string) map[string]any {
		t.Helper()
		cmd := exec.Command(bin, append([]string{"voxel"}, append(args, "--json")...)...)
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot) // this checkout's worker, not an installed one's
		var said bytes.Buffer
		cmd.Stderr = &said
		out, err := cmd.Output()
		if (err == nil) != wantOK {
			t.Fatalf("voxel %v: %v\n%s%s", args, err, out, said.String())
		}
		var result map[string]any
		if wantOK {
			if err := json.Unmarshal(out, &result); err != nil {
				t.Fatalf("voxel %v: %v\n%s", args, err, out)
			}
		}
		return result
	}

	wall := image.NewNRGBA(image.Rect(0, 0, 16, 16))
	for i := 0; i < 256; i++ {
		wall.Set(i%16, i/16, color.NRGBA{uint8(90 + i%7), 96, 104, 255})
	}
	file, err := os.Create(at("wall.png"))
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(file, wall); err != nil {
		t.Fatal(err)
	}
	_ = file.Close()
	if err := os.WriteFile(at("drum.json"), []byte(voxelTestModels), 0o644); err != nil {
		t.Fatal(err)
	}

	if report := run(true, "validate", at("drum.json")); report["ok"] != true || report["counts"].(map[string]any)["models"] != 1.0 {
		t.Errorf("validate: %v", report)
	}

	still := run(true, "export-glb", at("drum.json"), "--out", at("still.glb"), "--scale", "0.125")
	size, _ := still["size"].([]any)
	if len(size) != 3 || size[2] != 0.625 || still["rigged"] != false {
		t.Errorf("static: %v", still)
	}
	if root := glbJSON(t, at("still.glb")); root["skins"] != nil || root["animations"] != nil {
		t.Errorf("a static mesh has a skin or clips")
	}
	rigged := run(true, "export-glb", at("drum.json"), "--out", at("rigged.glb"), "--rigged", "--file", "props/drum.glb")
	asset, _ := rigged["asset"].(map[string]any)
	if asset["media"] != "model" || asset["file"] != "props/drum.glb" {
		t.Errorf("asset: %v", asset)
	}
	clips, _ := glbJSON(t, at("rigged.glb"))["animations"].([]any)
	if len(clips) != 2 {
		t.Errorf("%d clips", len(clips))
	}

	// A model taken apart into boxes and read back again is the same cubes.
	boxes := run(true, "export-props", at("drum.json"), "--out", at("boxes.json"), "--name", "barrel")
	if boxes["boxes"] != 2.0 || boxes["cubes"] != 68.0 {
		t.Errorf("boxes: %v", boxes)
	}
	back := run(true, "import-props", at("boxes.json"), "--surfaces", at("drum.json"), "--out", at("back.json"))
	if back["cubes"] != 68.0 || back["id"] != "barrel" {
		t.Errorf("import: %v", back)
	}
	run(true, "validate", at("back.json"))
	run(false, "import-props", at("boxes.json"), "--surfaces", at("drum.json"), "--out", at("back.json")) // there already

	// Half cubes keep to themselves in a file of their own, whatever is asked for.
	half := strings.Replace(voxelTestModels, `"cube": 0.0625`, `"cube": 0.03125`, 1)
	if err := os.WriteFile(at("half.json"), []byte(half), 0o644); err != nil {
		t.Fatal(err)
	}
	for i, args := range [][]string{{}, {"--resolution", "16"}, {"--resolution", "32"}, {"--cell", "3"}} {
		boxes, back := at(fmt.Sprintf("half%d.boxes.json", i)), at(fmt.Sprintf("half%d.json", i))
		run(true, append([]string{"export-props", at("half.json"), "--out", boxes}, args...)...)
		if got := run(true, "import-props", boxes, "--surfaces", at("drum.json"), "--out", back); got["cubes"] != 68.0 {
			t.Errorf("half cubes with %v: %v", args, got)
		}
		if raw, _ := os.ReadFile(back); !strings.Contains(string(raw), `"cube": 0.03125`) {
			t.Errorf("half cubes with %v are now %s", args, raw)
		}
	}

	started := run(true, "new", at("crate.json"), "--surfaces", at("drum.json"), "--size", "8,8,12", "--surface", "steel")
	if started["id"] != "crate" {
		t.Errorf("new: %v", started)
	}
	run(true, "validate", at("crate.json"))

	// What is not sound is not exported.
	if err := os.WriteFile(at("bad.json"), []byte(`[{"type": "surface_set", "id": "set", "surfaces": {"steel": {}}},
		{"type": "voxel_model", "id": "bad", "surfaces": "set", "size": [1, 1, 1], "legend": {"s": "gold"}, "layers": [{"rows": ["s"]}]}]`), 0o644); err != nil {
		t.Fatal(err)
	}
	run(false, "validate", at("bad.json"))
	run(false, "export-glb", at("bad.json"), "--out", at("bad.glb"))
	if _, err := os.Stat(at("bad.glb")); err == nil {
		t.Error("a GLB was written of a model that is not sound")
	}
}

func glbJSON(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) < 20 || string(raw[:4]) != "glTF" || int(binary.LittleEndian.Uint32(raw[8:])) != len(raw) {
		t.Fatalf("%s is not a GLB", path)
	}
	var root map[string]any
	if err := json.Unmarshal(raw[20:20+binary.LittleEndian.Uint32(raw[12:])], &root); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestVoxelValidateGlbAtlasAndImgOpsLintDilate(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }

	// 1. Create a 2x2 leaf atlas with boundary bleed, isolated 1px island, and undilated black edges.
	atlas := image.NewNRGBA(image.Rect(0, 0, 32, 32))
	leaf := color.NRGBA{R: 50, G: 140, B: 45, A: 255}
	for y := 4; y < 12; y++ {
		for x := 4; x < 12; x++ {
			atlas.SetNRGBA(x, y, leaf)
		}
	}
	atlas.SetNRGBA(16, 6, leaf) // touches quadrant x=16 AND isolated
	f, err := os.Create(at("leaves.png"))
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, atlas); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()

	runCLI := func(args ...string) map[string]any {
		t.Helper()
		cmd := exec.Command(bin, append(args, "--json")...)
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v failed: %v\n%s", args, err, out)
		}
		var doc map[string]any
		if err := json.Unmarshal(out, &doc); err != nil {
			t.Fatalf("%v JSON: %v\n%s", args, err, out)
		}
		return doc
	}

	// studio voxel validate leaves.png --grid 2x2 --gutter 2 flags warnings.
	vAtlas := runCLI("voxel", "validate", at("leaves.png"), "--grid", "2x2", "--gutter", "2")
	if warns, _ := vAtlas["warnings"].([]any); len(warns) < 2 {
		t.Fatalf("expected atlas lint warnings from voxel validate, got %+v", vAtlas)
	}

	// studio imgops lint-atlas --despeckle --dilate-rgb fixes it.
	fixed := runCLI("imgops", "lint-atlas", at("leaves.png"), "--grid", "2x2", "--gutter", "2", "--despeckle", "--dilate-rgb", "--out", at("leaves_fixed.png"))
	if fixed["removedIslands"] != 1.0 || fixed["dilated"] != true {
		t.Fatalf("unexpected lint-atlas fix result: %+v", fixed)
	}
	vFixed := runCLI("voxel", "validate", at("leaves_fixed.png"), "--grid", "2x2", "--gutter", "2")
	if vFixed["pass"] != true {
		t.Fatalf("expected fixed atlas to pass voxel validate, got %+v", vFixed)
	}

	// 2. Write a minimal GLB with non-matte alpha-masked foliage material and verify voxel validate catches it.
	jsonBody := []byte(`{"asset":{"version":"2.0"},"materials":[{"name":"foliage","alphaMode":"MASK","pbrMetallicRoughness":{"roughnessFactor":0.6,"metallicFactor":0.2}}]}`)
	for len(jsonBody)%4 != 0 {
		jsonBody = append(jsonBody, ' ')
	}
	var glbBuf bytes.Buffer
	_ = binary.Write(&glbBuf, binary.LittleEndian, uint32(0x46546C67))
	_ = binary.Write(&glbBuf, binary.LittleEndian, uint32(2))
	_ = binary.Write(&glbBuf, binary.LittleEndian, uint32(12+8+len(jsonBody)))
	_ = binary.Write(&glbBuf, binary.LittleEndian, uint32(len(jsonBody)))
	_ = binary.Write(&glbBuf, binary.LittleEndian, uint32(0x4E4F534A))
	glbBuf.Write(jsonBody)
	if err := os.WriteFile(at("shiny_tree.glb"), glbBuf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	vGlb := runCLI("voxel", "validate", at("shiny_tree.glb"))
	if warns, _ := vGlb["warnings"].([]any); len(warns) != 2 {
		t.Fatalf("expected 2 matte foliage warnings for shiny_tree.glb, got %+v", vGlb)
	}
}

func TestVoxelBuildTreeAndGlbProofing(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	if _, err := os.Stat(filepath.Join(repoRoot, "apps", "node-worker", "dist", "main.js")); err != nil {
		t.Skip("the Node worker is not built")
	}
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }

	// Clean 2x2 leaf atlas with 3px gutters.
	atlas := image.NewNRGBA(image.Rect(0, 0, 32, 32))
	leaf := color.NRGBA{R: 54, G: 138, B: 46, A: 255}
	for row := 0; row < 2; row++ {
		for col := 0; col < 2; col++ {
			for y := row*16 + 3; y < row*16+13; y++ {
				for x := col*16 + 3; x < col*16+13; x++ {
					atlas.SetNRGBA(x, y, leaf)
				}
			}
		}
	}
	f, err := os.Create(at("leaf_atlas.png"))
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, atlas); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()

	const treeModel = `[
  {"type": "surface_set", "id": "forest", "surfaces": {"bark": {"color": "#6b4a2f", "roughness": 0.92}}},
  {"type": "voxel_model", "id": "oak", "surfaces": "forest", "cube": 0.0625, "size": [4, 4, 8],
    "legend": {"b": "bark"},
    "layers": [
      {"times": 2, "rows": [".bb.", "bbbb", "bbbb", ".bb."]},
      {"times": 2, "rows": ["....", ".bb.", ".bb.", "...."]},
      {"times": 1, "rows": ["b...", ".bb.", ".bb.", "...."]},
      {"times": 3, "rows": ["....", ".bb.", ".bb.", "...."]}
    ]}
]`
	if err := os.WriteFile(at("oak.json"), []byte(treeModel), 0o644); err != nil {
		t.Fatal(err)
	}

	runCLI := func(args ...string) map[string]any {
		t.Helper()
		cmd := exec.Command(bin, append(args, "--json")...)
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v failed: %v\n%s", args, err, out)
		}
		var doc map[string]any
		if err := json.Unmarshal(out, &doc); err != nil {
			t.Fatalf("%v JSON: %v\n%s", args, err, out)
		}
		return doc
	}

	built := runCLI("voxel", "build-tree", at("oak.json"), "--out", at("oak.glb"),
		"--foliage-atlas", at("leaf_atlas.png"), "--foliage-grid", "2x2",
		"--style", "cascading", "--cards-per-clump", "8", "--ground-skirt")
	if built["primitives"] != 3.0 {
		t.Fatalf("expected 3 primitives (wood + foliage + skirt), got %+v", built)
	}
	if built["prunedVoxels"] != 1.0 {
		t.Fatalf("expected 1 floating voxel pruned, got %+v", built)
	}
	if fc, _ := built["foliageCards"].(float64); fc < 8 {
		t.Fatalf("expected >=8 foliage cards, got %+v", built)
	}

	// Generated tree GLB must pass matte foliage validation with ZERO warnings!
	validated := runCLI("voxel", "validate", at("oak.glb"))
	if warns, _ := validated["warnings"].([]any); len(warns) != 0 {
		t.Fatalf("expected 0 foliage matte warnings on generated tree GLB, got %+v", validated)
	}

	// Verify alpha & silhouette proofing when embed bundle + headless browser are available.
	if _, err := os.Stat(filepath.Join(repoRoot, "dist", "embed", "voxel-kit-lab.bundle.mjs")); err == nil {
		cmd := exec.Command(bin, "voxel", "render", at("oak.glb"), "--out", at("oak_proof.png"), "--json")
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		if err != nil {
			if strings.Contains(strings.ToLower(string(out)), "chrom") {
				t.Skip("no browser available for GLB render proof")
			}
			t.Fatalf("voxel render oak.glb failed: %v\n%s", err, out)
		}
		var rdoc map[string]any
		if err := json.Unmarshal(out, &rdoc); err != nil {
			t.Fatalf("render JSON: %v\n%s", err, out)
		}
		if rdoc["kind"] != "glb" || rdoc["ok"] != true {
			t.Fatalf("unexpected glb proof result: %+v", rdoc)
		}
	}
}

func TestSynthTileAndCalibrationSheetCLI(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }

	// Create a DOS-style reference sprite with 4 distinct colors + black border.
	ref := image.NewNRGBA(image.Rect(0, 0, 16, 16))
	cols := []color.NRGBA{
		{32, 68, 28, 255},
		{58, 108, 42, 255},
		{98, 146, 62, 255},
		{232, 210, 82, 255},
	}
	for y := 0; y < 16; y++ {
		for x := 0; x < 16; x++ {
			ref.SetNRGBA(x, y, cols[(x/4+y/4)%len(cols)])
		}
	}
	f, err := os.Create(at("forest_ref.png"))
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(f, ref); err != nil {
		t.Fatal(err)
	}
	_ = f.Close()

	runCLI := func(args ...string) map[string]any {
		t.Helper()
		cmd := exec.Command(bin, append(args, "--json")...)
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v failed: %v\n%s", args, err, out)
		}
		var doc map[string]any
		if err := json.Unmarshal(out, &doc); err != nil {
			t.Fatalf("%v JSON: %v\n%s", args, err, out)
		}
		return doc
	}

	// 1. studio texture synth-tile from reference sprite with 2x2 clusters
	texOut := runCLI("texture", "synth-tile", "--ref", at("forest_ref.png"), "--colors", "4",
		"--size", "64", "--cluster", "2", "--pattern", "forest", "--surface-name", "forest_floor",
		"--out", at("forest_floor.png"))
	tileMeta, _ := texOut["tile"].(map[string]any)
	if tileMeta["width"] != 64.0 || tileMeta["cluster"] != 2.0 || texOut["snippet"] == nil {
		t.Fatalf("unexpected texture synth-tile output: %+v", texOut)
	}

	// 2. studio voxel synth-tile from explicit palette with 3x3 clusters
	voxOut := runCLI("voxel", "synth-tile", "--palette", "#1e2430,#384862,#627c9e,#c8ddf0",
		"--size", "48", "--cluster", "3", "--pattern", "water", "--out", at("pond.png"))
	if voxTile, _ := voxOut["tile"].(map[string]any); voxTile["cluster"] != 3.0 {
		t.Fatalf("unexpected voxel synth-tile output: %+v", voxOut)
	}

	// 3. studio review calibrate pairing reference + rendered tile + zoomed atlas + ruler + histogram
	calOut := runCLI("review", "calibrate", "--ref", at("forest_ref.png"), "--render", at("forest_floor.png"),
		"--atlas", at("forest_floor.png"), "--voxel-cm", "6.25", "--tile-world-m", "1.0", "--cluster", "2",
		"--title", "Forest Floor Calibration", "--out", at("calibration.png"))
	cal, _ := calOut["calibration"].(map[string]any)
	if cal["texelsPerVoxel"] != 4.0 || cal["effectiveClusterCm"] != 3.125 {
		t.Fatalf("unexpected calibration report: %+v", calOut)
	}
	if _, err := os.Stat(at("calibration.png")); err != nil {
		t.Fatalf("calibration sheet not written: %v", err)
	}
}
