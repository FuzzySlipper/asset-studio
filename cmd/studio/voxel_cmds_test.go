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

	// Model with authored foliage (domed, seed 42, grid 2x2) and wood (prune_floating: false, outward_normal_blend: 0.25):
	// build-tree without override flags must preserve authored settings instead of overriding them with defaults,
	// while explicit --seed / --foliage-grid flags override model-provided atlases in both build-tree and export-glb.
	const authoredTreeModel = `[
  {"type": "surface_set", "id": "forest", "surfaces": {"bark": {"color": "#6b4a2f", "roughness": 0.92}}},
  {"type": "voxel_model", "id": "oak", "surfaces": "forest", "cube": 0.0625, "size": [4, 4, 8],
    "legend": {"b": "bark"},
    "wood": {"prune_floating": false, "outward_normal_blend": 0.25, "root_heel_ao": 0.72, "under_canopy_ao": 0.66},
    "foliage": {"atlas": "leaf_atlas.png", "grid": [2, 2], "style": "domed", "cards_per_clump": 8, "seed": 42},
    "layers": [
      {"times": 2, "rows": [".bb.", "bbbb", "bbbb", ".bb."]},
      {"times": 2, "rows": ["....", ".bb.", ".bb.", "...."]},
      {"times": 1, "rows": ["b...", ".bb.", ".bb.", "...."]},
      {"times": 3, "rows": ["....", ".bb.", ".bb.", "...."]}
    ]}
]`
	if err := os.WriteFile(at("oak_authored.json"), []byte(authoredTreeModel), 0o644); err != nil {
		t.Fatal(err)
	}
	builtAuthored := runCLI("voxel", "build-tree", at("oak_authored.json"), "--out", at("oak_bt.glb"))
	exportedAuthored := runCLI("voxel", "export-glb", at("oak_authored.json"), "--out", at("oak_eg.glb"))
	if builtAuthored["prunedVoxels"] != nil && builtAuthored["prunedVoxels"] != 0.0 {
		t.Fatalf("build-tree overrode authored wood.prune_floating=false: %+v", builtAuthored)
	}
	btBytes, err := os.ReadFile(at("oak_bt.glb"))
	if err != nil {
		t.Fatal(err)
	}
	egBytes, err := os.ReadFile(at("oak_eg.glb"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(btBytes, egBytes) {
		t.Fatalf("build-tree without override flags differed from authored export-glb (%d vs %d bytes); expected authored style/seed/wood preserved", len(btBytes), len(egBytes))
	}
	_ = exportedAuthored

	// Explicit --seed and --foliage-grid overrides on model-provided atlas must take effect in BOTH build-tree and export-glb.
	runCLI("voxel", "build-tree", at("oak_authored.json"), "--out", at("oak_bt_override.glb"), "--seed", "99", "--foliage-grid", "1x1")
	runCLI("voxel", "export-glb", at("oak_authored.json"), "--out", at("oak_eg_override.glb"), "--seed", "99", "--foliage-grid", "1x1")
	btOver, _ := os.ReadFile(at("oak_bt_override.glb"))
	egOver, _ := os.ReadFile(at("oak_eg_override.glb"))
	if bytes.Equal(btBytes, btOver) {
		t.Fatalf("build-tree --seed 99 --foliage-grid 1x1 had no effect on model-provided atlas")
	}
	if !bytes.Equal(btOver, egOver) {
		t.Fatalf("build-tree and export-glb produced different GLBs for identical --seed 99 --foliage-grid 1x1 overrides")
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

		// Explicit --alpha-proof on a JSON file with both surface_set and voxel_model (no --model flag)
		// must select the default model and include the sky + checkerboard/black alpha panels (not overview).
		cmd2 := exec.Command(bin, "voxel", "render", at("oak_authored.json"), "--alpha-proof", "--out", at("oak_alpha.png"), "--json")
		cmd2.Dir = repoRoot
		cmd2.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out2, err := cmd2.CombinedOutput()
		if err != nil {
			t.Fatalf("voxel render oak_authored.json --alpha-proof failed: %v\n%s", err, out2)
		}
		var rdoc2 map[string]any
		if err := json.Unmarshal(out2, &rdoc2); err != nil {
			t.Fatalf("alpha-proof JSON: %v\n%s", err, out2)
		}
		if rdoc2["kind"] != "model" || rdoc2["subject"] != "oak" {
			t.Fatalf("expected --alpha-proof on oak_authored.json to render model 'oak', got %+v", rdoc2)
		}
		// Alpha proof sheet has 4 rows of 380px tiles: 2 standard model rows + sky row + alpha checkerboard/black/silhouette row (height = 1772px).
		if h, _ := rdoc2["height"].(float64); h < 1600 {
			t.Fatalf("expected --alpha-proof sheet to include sky + alpha proof rows (height >= 1600), got height=%v (%+v)", h, rdoc2)
		}
		// Directly verify the zoomed checkerboard (#b8bcc4 / #6c737e) and pure-black (#000000) alpha proof panels appear on the bottom row.
		alphaRaw, err := os.ReadFile(at("oak_alpha.png"))
		if err != nil {
			t.Fatal(err)
		}
		alphaImg, err := png.Decode(bytes.NewReader(alphaRaw))
		if err != nil {
			t.Fatal(err)
		}
		ab := alphaImg.Bounds()
		rowTop := ab.Max.Y - 16 - 380
		foundCheckerLight, foundCheckerDark, foundPureBlack := false, false, false
		for y := rowTop + 4; y < rowTop+36; y++ {
			for x := 16 + 4; x < 16+36; x++ {
				r, g, b, _ := alphaImg.At(x, y).RGBA()
				r8, g8, b8 := uint8(r>>8), uint8(g>>8), uint8(b>>8)
				if r8 == 0xb8 && g8 == 0xbc && b8 == 0xc4 {
					foundCheckerLight = true
				}
				if r8 == 0x6c && g8 == 0x73 && b8 == 0x7e {
					foundCheckerDark = true
				}
			}
			for x := 16 + 380 + 16 + 4; x < 16+380+16+36; x++ {
				r, g, b, _ := alphaImg.At(x, y).RGBA()
				if r == 0 && g == 0 && b == 0 {
					foundPureBlack = true
				}
			}
		}
		if !foundCheckerLight || !foundCheckerDark || !foundPureBlack {
			t.Fatalf("expected checkerboard and pure-black alpha proof panels in bottom row (light=%v dark=%v black=%v)", foundCheckerLight, foundCheckerDark, foundPureBlack)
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

	// 2. studio voxel synth-tile from explicit palette with 3x3 clusters, plus explicit --dither 0 comparison.
	voxOut := runCLI("voxel", "synth-tile", "--palette", "#1e2430,#384862,#627c9e,#c8ddf0",
		"--size", "48", "--cluster", "3", "--pattern", "water", "--out", at("pond.png"))
	if voxTile, _ := voxOut["tile"].(map[string]any); voxTile["cluster"] != 3.0 {
		t.Fatalf("unexpected voxel synth-tile output: %+v", voxOut)
	}
	runCLI("voxel", "synth-tile", "--palette", "#1e2430,#384862,#627c9e,#c8ddf0",
		"--size", "48", "--cluster", "3", "--pattern", "water", "--dither", "0", "--out", at("pond_nodither.png"))
	pondDithered, _ := os.ReadFile(at("pond.png"))
	pondFlat, _ := os.ReadFile(at("pond_nodither.png"))
	if bytes.Equal(pondDithered, pondFlat) {
		t.Fatalf("expected --dither 0 tile to differ from default dithered tile")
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

	// 4. studio voxel render --calibrate measures only the clean rendered view, never the --ref image.
	if _, err := os.Stat(filepath.Join(repoRoot, "dist", "embed", "voxel-kit-lab.bundle.mjs")); err == nil {
		const simpleModel = `[
  {"type": "surface_set", "id": "s", "surfaces": {"clay": {"color": "#7a6856", "roughness": 0.92}}},
  {"type": "voxel_model", "id": "cube", "surfaces": "s", "cube": 0.0625, "size": [2, 2, 2],
    "legend": {"c": "clay"}, "layers": [{"times": 2, "rows": ["cc", "cc"]}]}
]`
		if err := os.WriteFile(at("cube.json"), []byte(simpleModel), 0o644); err != nil {
			t.Fatal(err)
		}
		writeSolid := func(name string, c color.NRGBA) string {
			im := image.NewNRGBA(image.Rect(0, 0, 32, 32))
			for y := 0; y < 32; y++ {
				for x := 0; x < 32; x++ {
					im.SetNRGBA(x, y, c)
				}
			}
			p := at(name)
			fp, err := os.Create(p)
			if err != nil {
				t.Fatal(err)
			}
			if err := png.Encode(fp, im); err != nil {
				t.Fatal(err)
			}
			_ = fp.Close()
			return p
		}
		darkRef := writeSolid("ref_dark.png", color.NRGBA{10, 12, 14, 255})
		whiteRef := writeSolid("ref_white.png", color.NRGBA{255, 255, 255, 255})

		renderCal := func(refPath, outName string) map[string]any {
			cmd := exec.Command(bin, "voxel", "render", at("cube.json"), "--model", "cube",
				"--ref", refPath, "--calibrate", "--out", at(outName), "--json")
			cmd.Dir = repoRoot
			cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
			out, err := cmd.CombinedOutput()
			if err != nil {
				if strings.Contains(strings.ToLower(string(out)), "chrom") {
					t.Skip("no browser available for voxel render --calibrate test")
				}
				t.Fatalf("voxel render --calibrate (%s) failed: %v\n%s", refPath, err, out)
			}
			var doc map[string]any
			if err := json.Unmarshal(out, &doc); err != nil {
				t.Fatalf("render --calibrate JSON: %v\n%s", err, out)
			}
			return doc
		}
		calDark := renderCal(darkRef, "cal_dark.png")
		calWhite := renderCal(whiteRef, "cal_white.png")
		hDark, _ := json.Marshal(calDark["calibration"].(map[string]any)["histogram"])
		hWhite, _ := json.Marshal(calWhite["calibration"].(map[string]any)["histogram"])
		if string(hDark) != string(hWhite) {
			t.Fatalf("changing --ref from dark to white altered voxel render --calibrate histogram:\ndark:  %s\nwhite: %s", hDark, hWhite)
		}
	}
}

func TestVoxelRenderScaleDisplayFloorAndPointLight(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	if _, err := os.Stat(filepath.Join(repoRoot, "dist", "embed", "voxel-kit-lab.bundle.mjs")); err != nil {
		t.Skip("embed bundle not built")
	}
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }

	const kitJSON = `[
  {"type": "surface_set", "id": "w7_set",
    "reliefs": {"ashlar": {"picture": ["########", "#......#", "#..##..#", "#......#", "########"], "border": 1, "wear": 0.1}},
    "surfaces": {
      "town_wall": {"color": "#888078", "roughness": 0.92, "relief": "ashlar"},
      "town_grass": {"color": "#447a38", "roughness": 0.95},
      "lantern_iron": {"color": "#30343a", "roughness": 0.55},
      "lantern_glow": {"color": "#ffd28a", "glow": "#ffbe70", "glow_strength": 2.0, "tones": {}}
    }
  },
  {"type": "voxel_kit", "id": "w7_town_kit_80", "surfaces": "w7_set", "resolution": 80,
    "materials": {"main": "town_wall"},
    "pieces": {
      "lantern": {
        "rows": ["   ", " I ", " G ", " I "],
        "legend": {
          "I": [{"from": 0, "to": 2, "surface": "lantern_iron"}],
          "G": [{"from": 1, "to": 3, "surface": "lantern_glow"}]
        },
        "light": {"at": [1, 1], "out": 3, "color": "#ffbe78", "intensity": 2.0, "range": 3.0}
      }
    },
    "styles": {
      "w7_town": {
        "inserts": [{"piece": "lantern", "every": 3, "stand": "middle"}]
      }
    }
  },
  {"type": "voxel_tileset", "id": "w7_town_ts_80", "name": "Town 80", "kit": "w7_town_kit_80", "cell_size": 3,
    "surfaces": {"wall": "town_wall"}}
]`
	if err := os.WriteFile(at("town80.json"), []byte(kitJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	runRender := func(args ...string) map[string]any {
		t.Helper()
		cmd := exec.Command(bin, append([]string{"voxel", "render", at("town80.json")}, append(args, "--json")...)...)
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		if err != nil {
			if strings.Contains(strings.ToLower(string(out)), "chrom") {
				t.Skip("no browser available for voxel render test")
			}
			t.Fatalf("voxel render %v failed: %v\n%s", args, err, out)
		}
		var doc map[string]any
		if err := json.Unmarshal(out, &doc); err != nil {
			t.Fatalf("render JSON %v: %v\n%s", args, err, out)
		}
		return doc
	}

	// 1. Relief render inferring 3.75 cm from 80-res kit + 3 m tileset at 1600p -> SmallestCube=2px cutoff ~12.99 m.
	rel := runRender("--relief", "ashlar", "--kit", "w7_town_kit_80", "--display-height", "1600", "--out", at("ashlar_1600.png"))
	if rel["voxelCm"] != 3.75 {
		t.Fatalf("expected inferred voxelCm=3.75 for 80-res kit, got %+v", rel)
	}
	if rel["displayHeight"] != 1600.0 {
		t.Fatalf("expected displayHeight=1600, got %+v", rel)
	}
	reach, _ := rel["reliefReachM"].(float64)
	if reach < 12.8 || reach > 13.2 {
		t.Fatalf("expected reliefReachM ~12.99m for 3.75cm @ 1600p, got %v (%+v)", reach, rel)
	}

	// 1b. Sub-0.5 cm explicit --voxel-cm 0.4 at 2160p preserves exact 0.4 cm scale & 1.87 m cutoff (no 0.5 cm clamp).
	relFine := runRender("--relief", "ashlar", "--voxel-cm", "0.4", "--display-height", "2160", "--out", at("ashlar_04cm_2160.png"))
	if relFine["voxelCm"] != 0.4 || relFine["displayHeight"] != 2160.0 {
		t.Fatalf("expected voxelCm=0.4 displayHeight=2160, got %+v", relFine)
	}
	if fineReach, _ := relFine["reliefReachM"].(float64); fineReach < 1.85 || fineReach > 1.89 {
		t.Fatalf("expected reliefReachM ~1.87m for 0.4cm @ 2160p, got %v (%+v)", fineReach, relFine)
	}

	// 2. Style render with explicit --floor town_grass and --point-light night grazing preview (honouring piece lamp).
	stNight := runRender("--style", "w7_town", "--kit", "w7_town_kit_80", "--floor", "town_grass", "--point-light", "--out", at("town_night.png"))
	if stNight["floor"] != "town_grass" || stNight["voxelCm"] != 3.75 {
		t.Fatalf("unexpected --style --floor --point-light result: %+v", stNight)
	}
	// 3. Style render without --floor when tileset omits surfaces.floor falls back to neutral matte ground (not town_wall).
	stDefault := runRender("--style", "w7_town", "--kit", "w7_town_kit_80", "--out", at("town_day.png"))
	if stDefault["floor"] != "neutral" {
		t.Fatalf("expected neutral floor fallback when tileset has no floor surface, got %+v", stDefault)
	}
	// Night grazing preview adds 2 extra rows compared to day-only render.
	if hNight, hDay := stNight["height"].(float64), stDefault["height"].(float64); hNight <= hDay+800 {
		t.Fatalf("expected --point-light sheet to include night grazing rows (nightH=%v vs dayH=%v)", hNight, hDay)
	}
}

func TestVoxelSynthReliefAndValidateBudgetStrictCLI(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }

	runJSON := func(wantOK bool, args ...string) map[string]any {
		t.Helper()
		cmd := exec.Command(bin, append([]string{"voxel"}, append(args, "--json")...)...)
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		if (err == nil) != wantOK {
			t.Fatalf("voxel %v: err=%v wantOK=%v\n%s", args, err, wantOK, out)
		}
		var doc map[string]any
		if err := json.Unmarshal(out, &doc); err != nil {
			t.Fatalf("voxel %v JSON: %v\n%s", args, err, out)
		}
		return doc
	}

	// 1. studio voxel synth-relief generates validated voronoi-stone JSON with continuous seams.
	sr := runJSON(true, "synth-relief", "--pattern", "voronoi-stone", "--size", "32x32", "--seed", "5", "--wear", "0.15", "--out", at("fieldstone.json"))
	if sr["ok"] != true || sr["name"] != "voronoi_stone" {
		t.Fatalf("unexpected synth-relief output: %+v", sr)
	}
	rep, _ := sr["report"].(map[string]any)
	if rep["continuousSeams"] != true {
		t.Fatalf("expected continuousSeams=true on voronoi-stone, got %+v", rep)
	}
	if warns, _ := rep["warnings"].([]any); len(warns) != 0 {
		t.Fatalf("expected 0 warnings on synthesized voronoi-stone, got %+v", warns)
	}
	if _, err := os.Stat(at("fieldstone.json")); err != nil {
		t.Fatalf("fieldstone.json not written: %v", err)
	}
	if _, err := os.Stat(filepath.Join(repoRoot, "dist", "embed", "voxel-kit-lab.bundle.mjs")); err == nil {
		cmd := exec.Command(bin, "voxel", "synth-relief", "--pattern", "ashlar", "--size", "32x32",
			"--seed", "3", "--voxel-cm", "3.75", "--display-height", "1600",
			"--preview", at("ashlar_preview.png"), "--json")
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		if err != nil {
			if !strings.Contains(strings.ToLower(string(out)), "chrom") {
				t.Fatalf("synth-relief --preview failed: %v\n%s", err, out)
			}
		} else {
			var pdoc map[string]any
			if err := json.Unmarshal(out, &pdoc); err != nil {
				t.Fatalf("synth-relief --preview JSON: %v\n%s", err, out)
			}
			prev, _ := pdoc["preview"].(map[string]any)
			if prev["voxelCm"] != 3.75 || prev["displayHeight"] != 1600.0 {
				t.Fatalf("unexpected synth-relief --preview metadata: %+v", pdoc)
			}
			if _, err := os.Stat(at("ashlar_preview.png")); err != nil {
				t.Fatalf("ashlar_preview.png not written: %v", err)
			}
		}
	}

	// 2. studio voxel validate on warning-level area (92.0% of Array.MaxLength): passes normally, fails with --strict.
	if err := os.WriteFile(at("warn_area.json"), []byte(`{"type":"area","id":"city96","cols":40,"rows":40,"voxels":{"resolution":96,"detail":1,"ceiling":132}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	vWarn := runJSON(true, "validate", at("warn_area.json"))
	if vWarn["ok"] != true {
		t.Fatalf("expected non-strict validate to pass on 92%% area warning, got %+v", vWarn)
	}
	if budgets, _ := vWarn["areaBudgets"].([]any); len(budgets) != 1 {
		t.Fatalf("expected 1 areaBudget in validate JSON, got %+v", vWarn)
	}
	vStrict := runJSON(false, "validate", "--strict", at("warn_area.json"))
	if vStrict["ok"] != false {
		t.Fatalf("expected --strict validate to fail on 92%% area warning, got %+v", vStrict)
	}

	// 3. studio voxel validate on >100% overflow area fails even without --strict.
	if err := os.WriteFile(at("overflow_area.json"), []byte(`{"type":"area","id":"mega","width":144,"height":144,"voxels":{"resolution":8,"detail":5,"ceiling":16}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	vOver := runJSON(false, "validate", at("overflow_area.json"))
	if probs, _ := vOver["problems"].([]any); len(probs) == 0 {
		t.Fatalf("expected overflow area to report problems, got %+v", vOver)
	}
}

func TestVoxelScaleKitAndAreaPieceValidationCLI(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }

	runJSON := func(wantOK bool, args ...string) map[string]any {
		t.Helper()
		cmd := exec.Command(bin, append([]string{"voxel"}, append(args, "--json")...)...)
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		if (err == nil) != wantOK {
			t.Fatalf("voxel %v: err=%v wantOK=%v\n%s", args, err, wantOK, out)
		}
		var doc map[string]any
		if err := json.Unmarshal(out, &doc); err != nil {
			t.Fatalf("voxel %v JSON: %v\n%s", args, err, out)
		}
		return doc
	}

	// Write a 64-res kit with a lantern bracket, doorway frame, plinth/cornice bands, and floor tile.
	tileRow := strings.Repeat("#", 64)
	tileRows := make([]string, 64)
	for i := range tileRows {
		tileRows[i] = tileRow
	}
	lanternRows := []string{"P#####  ", "PAAAA#  "}
	for i := 0; i < 21; i++ {
		lanternRows = append(lanternRows, "     S  ")
	}
	lanternRows = append(lanternRows, "    LLL ", "    LGL ", "    LLL ")

	kitPayload := []any{
		map[string]any{
			"type": "surface_set",
			"id":   "w7_set",
			"surfaces": map[string]any{
				"stone": map[string]any{"color": "#8b857b"},
				"trim":  map[string]any{"color": "#6f6960"},
				"iron":  map[string]any{"color": "#2f3238"},
				"glow":  map[string]any{"color": "#ffd98c"},
			},
		},
		map[string]any{
			"type":       "voxel_kit",
			"id":         "w7_town_64",
			"surfaces":   "w7_set",
			"resolution": 64,
			"materials":  map[string]any{"main": "stone"},
			"pieces": map[string]any{
				"plinth": map[string]any{
					"rows": []string{"####", "####", "####", "####"},
					"legend": map[string]any{"#": []any{map[string]any{"from": 0, "to": 2, "surface": "trim"}}},
					"repeat": map[string]any{"columns": []int{1, 2}},
				},
				"cornice": map[string]any{
					"rows": []string{"####", "####", "####", "####"},
					"legend": map[string]any{"#": []any{map[string]any{"from": 0, "to": 2, "surface": "trim"}}},
					"repeat": map[string]any{"columns": []int{1, 2}},
				},
				"town_window": map[string]any{
					"rows": []string{"########", "#......#", "#......#", "########", "#......#", "#......#", "########", "########"},
					"legend": map[string]any{
						"#": []any{map[string]any{"from": 0, "to": 2, "surface": "iron"}},
						".": []any{map[string]any{"from": -2, "to": 0}},
					},
				},
				"lantern": map[string]any{
					"rows": lanternRows,
					"legend": map[string]any{
						"P": []any{map[string]any{"from": 0, "to": 2, "surface": "iron"}},
						"#": []any{map[string]any{"from": 0, "to": 4, "surface": "iron"}},
						"A": []any{map[string]any{"from": 1, "to": 4, "surface": "iron"}},
						"S": []any{map[string]any{"from": 2, "to": 4, "surface": "iron"}},
						"L": []any{map[string]any{"from": 1, "to": 5, "surface": "iron"}},
						"G": []any{map[string]any{"from": 2, "to": 4, "surface": "glow"}},
					},
					"light": map[string]any{"at": []int{5, len(lanternRows) - 2}, "out": 4},
				},
				"door_frame": map[string]any{
					"rows":   []string{"########", "########", "##    ##", "##    ##", "##    ##"},
					"legend": map[string]any{"#": []any{map[string]any{"from": 0, "to": 2, "surface": "trim"}}},
					"repeat": map[string]any{"columns": []int{2, 5}, "rows": []int{2, 4}},
				},
				"floor_tile": map[string]any{
					"rows":   tileRows,
					"legend": map[string]any{"#": []any{map[string]any{"from": 0, "to": 1, "surface": "stone"}}},
				},
			},
			"styles": map[string]any{
				"street": map[string]any{
					"bands": []any{
						map[string]any{"id": "base", "piece": "plinth", "at": 0},
						map[string]any{"id": "top", "piece": "cornice", "at": -4},
					},
					"panel_width": 16,
					"doorway":     map[string]any{"frame": "door_frame"},
					"floor": map[string]any{
						"rows":  []string{"."},
						"tiles": map[string]any{".": []any{map[string]any{"piece": "floor_tile", "weight": 1}}},
					},
				},
			},
		},
	}
	kitBytes, err := json.MarshalIndent(kitPayload, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(at("w7_town_64.json"), kitBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. Scale 64 -> 80 and verify strict validation passes cleanly with 0 problems & 0 warnings.
	sc80 := runJSON(true, "scale-kit", at("w7_town_64.json"), "--kit", "w7_town_64", "--to-resolution", "80", "--new-id", "w7_town_80", "--out", at("w7_town_80.json"))
	if sc80["ok"] != true {
		t.Fatalf("scale-kit 64->80 not ok: %+v", sc80)
	}
	v80 := runJSON(true, "validate", "--strict", at("w7_town_80.json"))
	if v80["ok"] != true {
		t.Fatalf("validate --strict failed on scaled 80-res kit: %+v", v80)
	}

	// 2. Scale 64 -> 24 downscale and verify strict validation also passes cleanly.
	sc24 := runJSON(true, "scale-kit", at("w7_town_64.json"), "--to-resolution", "24", "--out", at("w7_town_24.json"))
	if sc24["ok"] != true {
		t.Fatalf("scale-kit 64->24 not ok: %+v", sc24)
	}
	v24 := runJSON(true, "validate", "--strict", at("w7_town_24.json"))
	if v24["ok"] != true {
		t.Fatalf("validate --strict failed on scaled 24-res kit: %+v", v24)
	}

	// 3. Validate an area with an out-of-bounds piece height (fails) vs clean height (passes).
	badArea := `{"type":"area","id":"bad_plaza","cols":12,"rows":12,"voxels":{"kit":"w7_town_64","style":"street","resolution":64,"detail":1,"ceiling":64,"pieces":[{"piece":"town_window","height":60}]}}`
	if err := os.WriteFile(at("bad_area.json"), []byte(badArea), 0o644); err != nil {
		t.Fatal(err)
	}
	vBad := runJSON(false, "validate", at("bad_area.json"))
	if probs, _ := vBad["problems"].([]any); len(probs) == 0 {
		t.Fatalf("expected out-of-bounds area piece height problem, got %+v", vBad)
	}

	goodArea := `{"type":"area","id":"good_plaza","cols":12,"rows":12,"voxels":{"kit":"w7_town_64","style":"street","resolution":64,"detail":1,"ceiling":64,"pieces":[{"piece":"town_window","height":18}]}}`
	if err := os.WriteFile(at("good_area.json"), []byte(goodArea), 0o644); err != nil {
		t.Fatal(err)
	}
	vGood := runJSON(true, "validate", "--strict", at("good_area.json"))
	if vGood["ok"] != true {
		t.Fatalf("expected valid area piece placement to pass --strict, got %+v", vGood)
	}
}

func TestVoxelRenderMultiKitAutoMatch(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }

	const multiKitJSON = `[
  {"type": "surface_set", "id": "set16", "surfaces": {"stone": {"color": "#888078"}}},
  {"type": "surface_set", "id": "set32", "surfaces": {"marble": {"color": "#d8d4cc"}}},
  {"type": "voxel_kit", "id": "kit16", "surfaces": "set16", "resolution": 16,
    "materials": {"main": "stone"},
    "pieces": {
      "plinth16": {"rows": ["##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "stone"}]}},
      "shared":   {"rows": ["##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "stone"}]}}
    },
    "styles": {"hall16": {}, "shared_style": {}}
  },
  {"type": "voxel_kit", "id": "kit32", "surfaces": "set32", "resolution": 32,
    "materials": {"main": "marble"},
    "pieces": {
      "banner32": {"rows": ["##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "marble"}]}},
      "shared":   {"rows": ["##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "marble"}]}}
    },
    "styles": {"street32": {}, "shared_style": {}}
  }
]`
	if err := os.WriteFile(at("multi.json"), []byte(multiKitJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	runErr := func(args ...string) string {
		t.Helper()
		cmd := exec.Command(bin, append([]string{"voxel", "render", at("multi.json")}, args...)...)
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("expected error for render %v, got ok:\n%s", args, out)
		}
		return string(out)
	}

	// 1. Ambiguous --piece / --style across kits names matching kits and hints --kit.
	if msg := runErr("--piece", "shared", "--out", at("amb_p.png")); !strings.Contains(msg, "kit16, kit32") || !strings.Contains(msg, "--kit") {
		t.Fatalf("unexpected ambiguous piece error: %s", msg)
	}
	if msg := runErr("--style", "shared_style", "--out", at("amb_s.png")); !strings.Contains(msg, "kit16, kit32") || !strings.Contains(msg, "--kit") {
		t.Fatalf("unexpected ambiguous style error: %s", msg)
	}
	// 2. Missing piece lists kits and hints --kit; explicit wrong --kit points directly to the kit defining it.
	if msg := runErr("--piece", "missing", "--out", at("miss.png")); !strings.Contains(msg, "kit16") || !strings.Contains(msg, "kit32") || !strings.Contains(msg, "--kit") {
		t.Fatalf("unexpected missing piece error: %s", msg)
	}
	if msg := runErr("--kit", "kit16", "--piece", "banner32", "--out", at("wrongkit.png")); !strings.Contains(msg, "defined in kit32") || !strings.Contains(msg, "--kit kit32") {
		t.Fatalf("unexpected explicit wrong-kit hint: %s", msg)
	}

	// 3. Unique --piece and --style in the second kit auto-select kit32 (and its surface_set set32) without --kit!
	if _, err := os.Stat(filepath.Join(repoRoot, "dist", "embed", "voxel-kit-lab.bundle.mjs")); err != nil {
		t.Skip("embed bundle not built")
	}
	runRender := func(args ...string) map[string]any {
		t.Helper()
		cmd := exec.Command(bin, append([]string{"voxel", "render", at("multi.json")}, append(args, "--json")...)...)
		cmd.Dir = repoRoot
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		if err != nil {
			if strings.Contains(strings.ToLower(string(out)), "chrom") {
				t.Skip("no browser available for voxel render test")
			}
			t.Fatalf("render %v failed: %v\n%s", args, err, out)
		}
		var doc map[string]any
		if err := json.Unmarshal(out, &doc); err != nil {
			t.Fatalf("render JSON %v: %v\n%s", args, err, out)
		}
		return doc
	}
	pRes := runRender("--piece", "banner32", "--out", at("banner32.png"))
	if pRes["kit"] != "kit32" || pRes["subject"] != "banner32" || pRes["surface"] != "marble" {
		t.Fatalf("expected auto-matched kit32/marble for --piece banner32, got %+v", pRes)
	}
	sRes := runRender("--style", "street32", "--out", at("street32.png"))
	if sRes["kit"] != "kit32" || sRes["subject"] != "street32" || sRes["surface"] != "marble" {
		t.Fatalf("expected auto-matched kit32/marble for --style street32, got %+v", sRes)
	}
}

func TestVoxelSlopeCommands(t *testing.T) {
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
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		if (err == nil) != wantOK {
			t.Fatalf("voxel %v: %v\n%s%s", args, err, out, stderr.String())
		}
		if !wantOK {
			return nil
		}
		var doc map[string]any
		if err := json.Unmarshal(out, &doc); err != nil {
			t.Fatalf("voxel %v JSON: %v\n%s", args, err, out)
		}
		return doc
	}

	if err := os.WriteFile(at("set.json"), []byte(`[{"type":"surface_set","id":"set","surfaces":{"oak":{"color":"#9c6e44"}}}]`), 0o644); err != nil {
		t.Fatal(err)
	}

	// new --slope creates a valid sloped starter model.
	created := run(true, "new", at("roof.json"), "--surfaces", at("set.json"), "--size", "6,6,4", "--slope", "top")
	if created["slope"] != "top" {
		t.Fatalf("new --slope: %+v", created)
	}
	run(true, "validate", at("roof.json"))

	// inspect mode works and reports resolved sloped cubes.
	inspected := run(true, "slope", at("roof.json"))
	if inspected["slopedCubes"].(float64) == 0 {
		t.Fatalf("expected sloped cubes > 0: %+v", inspected)
	}

	// export-glb includes slopedCubes count.
	glb := run(true, "export-glb", at("roof.json"), "--out", at("roof.glb"))
	if glb["slopedCubes"].(float64) != inspected["slopedCubes"].(float64) {
		t.Fatalf("export-glb slopedCubes=%v, inspect=%v", glb["slopedCubes"], inspected["slopedCubes"])
	}

	// export-props notes that slopes are left out on box props.
	props := run(true, "export-props", at("roof.json"), "--out", at("roof.props.json"))
	foundNote := false
	for _, n := range props["notes"].([]any) {
		if strings.Contains(n.(string), "slopes are left out") {
			foundNote = true
		}
	}
	if !foundNote {
		t.Fatalf("expected export-props slope note, got %+v", props["notes"])
	}

	// slope --mark --set with a comma-separated list, then --clear.
	setList := run(true, "slope", at("roof.json"), "--mark", "#", "--set", "top north, top south")
	if setList["editedMark"] != "#" || setList["cleared"] != false {
		t.Fatalf("unexpected set list response: %+v", setList)
	}
	run(true, "validate", at("roof.json"))

	cleared := run(true, "slope", at("roof.json"), "--mark", "#", "--clear")
	if cleared["slopedCubes"].(float64) != 0 || cleared["cleared"] != true {
		t.Fatalf("expected 0 sloped cubes after clear: %+v", cleared)
	}

	// Invalid slope rejected.
	run(false, "slope", at("roof.json"), "--mark", "#", "--set", "top top")
	run(false, "new", at("bad.json"), "--surfaces", at("set.json"), "--slope", "bogus")
}
