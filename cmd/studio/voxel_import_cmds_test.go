package main

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestReadVoxelImage(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sheet.png")
	writeTestPNG(t, path, []string{"rrggbb", "rrggbb"})
	for given, want := range map[string][]int{path: nil, path + "#2/3": {2, 0, 2, 2}, path + "@1,0,3,1": {1, 0, 3, 1}} {
		img, err := readVoxelImage("test", given)
		if err != nil || len(img.region) != len(want) {
			t.Errorf("%s: %v %+v", given, err, img)
			continue
		}
		for i := range want {
			if img.region[i] != want[i] {
				t.Errorf("%s: %v, want %v", given, img.region, want)
			}
		}
	}
	for _, given := range []string{path + "#4/3", path + "#0/3", path + "@4,0,3,1", path + "@0,0,0,1", path + "x"} {
		if _, err := readVoxelImage("test", given); err == nil {
			t.Errorf("%s was taken", given)
		}
	}
}

func writeTestPNG(t *testing.T, path string, rows []string) {
	t.Helper()
	inks := map[rune]color.NRGBA{'r': {200, 30, 30, 255}, 'g': {30, 160, 40, 255}, 'b': {30, 50, 220, 255}, 'w': {224, 224, 224, 255}, 'd': {40, 24, 14, 255}, 'k': {0, 0, 0, 255}}
	img := image.NewNRGBA(image.Rect(0, 0, len(rows[0]), len(rows)))
	for y, row := range rows {
		for x, ink := range row {
			img.SetNRGBA(x, y, inks[ink])
		}
	}
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, img); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buffer.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestVoxelImports(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	if _, err := os.Stat(filepath.Join(repoRoot, "apps", "node-worker", "dist", "main.js")); err != nil {
		t.Skip("the Node worker is not built")
	}
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, filepath.FromSlash(name)) }
	run := func(wantOK bool, args ...string) map[string]any {
		t.Helper()
		cmd := exec.Command(bin, append([]string{"voxel"}, append(args, "--json")...)...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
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
	read := func(name string) string {
		t.Helper()
		raw, err := os.ReadFile(at(name))
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	const kit = `[
  {"type": "asset", "id": "grey", "file": "grey.png"},
  {"type": "surface_set", "id": "set", "surfaces": {"red": {"color": "#c81e1e"}, "green": {"color": "#1ea028"}, "blue": {"color": "#1e32dc"}, "white": {"texture": "grey"}}},
  {"type": "voxel_kit", "id": "kit", "surfaces": "set", "resolution": 8, "pieces": {}, "styles": {}}
]
`
	if err := os.WriteFile(at("kit.json"), []byte(kit), 0o644); err != nil {
		t.Fatal(err)
	}
	writeTestPNG(t, at("grey.png"), []string{"ww", "ww"})
	// A chair from the front, from its side as seen from the west, and the shadow under it.
	writeTestPNG(t, at("chair.png"), []string{".rr...r.", ".rr...r.", "bbbbbbb.", "bkkbbkb."})
	writeTestPNG(t, at("banner.png"), []string{"kkkk", "kbbk", "kbwk", "kkbk"})

	made := run(true, "import-views", "--front", "chair.png@0,0,4,4", "--side", "chair.png@4,0,3,4", "--flip", "side", "--surfaces", "kit.json", "--out", "chair.json", "--ignore", "#000000", "--size", "4,3,4", "--pictures")
	if size, _ := made["size"].([]any); len(size) != 3 || size[0] != 4.0 || size[1] != 3.0 || size[2] != 4.0 || made["id"] != "chair" {
		t.Errorf("import-views: %v", made)
	}
	if report := run(true, "validate", "chair.json"); report["ok"] != true {
		t.Errorf("chair: %v", report)
	}
	var models []struct {
		References struct {
			Views map[string]struct {
				Image  string `json:"image"`
				Region []int  `json:"region"`
				Flip   bool   `json:"flip"`
			} `json:"views"`
		} `json:"references"`
		Pictures map[string]map[string]any `json:"pictures"`
	}
	if err := json.Unmarshal([]byte(read("chair.json")), &models); err != nil {
		t.Fatal(err)
	}
	if side := models[0].References.Views["side"]; side.Image != "chair.png" || !side.Flip || len(side.Region) != 4 || side.Region[0] != 4 {
		t.Errorf("references: %+v", models[0].References)
	}
	if len(models[0].Pictures) == 0 {
		t.Error("no pictures lie over it")
	}
	run(false, "import-views", "--front", "chair.png", "--surfaces", "kit.json", "--out", "chair.json") // there already
	run(false, "import-views", "--front", "chair.png#9/2", "--surfaces", "kit.json", "--out", "other.json")
	round := run(true, "import-views", "--front", "chair.png@0,0,4,4", "--lathe", "--surfaces", "kit.json", "--out", "round.json", "--id", "round", "--ignore", "#000", "--size", "8,0,8", "--most", "2")
	if surfaces, _ := round["surfaces"].([]any); len(surfaces) != 2 {
		t.Errorf("--most: %v", round)
	}

	// A picture that shows a part of a sheet becomes a file of its own.
	parted := strings.Replace(read("round.json"), `"references"`, `"pictures": {"sign": {"side": "south", "marks": ["b"], "image": "chair.png", "region": [0, 0, 4, 2]}}, "references"`, 1)
	if err := os.WriteFile(at("round.json"), []byte(parted), 0o644); err != nil {
		t.Fatal(err)
	}
	if cut := run(true, "cut-pictures", "round.json"); len(cut["cut"].([]any)) != 1 {
		t.Errorf("cut: %v", cut)
	}
	if text := read("round.json"); !strings.Contains(text, `"pictures/round_sign.png"`) || strings.Contains(text, `"region": [0, 0, 4, 2]`) {
		t.Errorf("after the cut: %s", text)
	}
	// R13232-1: Adding a second transparent sprite and running cut-pictures --picture-bg must skip the already
	// opaque standalone round_sign.png and cut only the new transparent sprite composited over #204060.
	signBytesBefore, err := os.ReadFile(at("pictures/round_sign.png"))
	if err != nil {
		t.Fatal(err)
	}
	if len(signBytesBefore) < 26 || signBytesBefore[24] != 8 || signBytesBefore[25] != 6 {
		t.Fatalf("round_sign.png: PNG IHDR bitDepth=%d colorType=%d; want 8-bit RGBA (8, 6)", signBytesBefore[24], signBytesBefore[25])
	}
	writeTestPNG(t, at("emblem.png"), []string{"..", ".r"})
	withEmblem := strings.Replace(read("round.json"), `"sign": {`, `"emblem": {"side": "north", "marks": ["b"], "image": "emblem.png"}, "sign": {`, 1)
	if err := os.WriteFile(at("round.json"), []byte(withEmblem), 0o644); err != nil {
		t.Fatal(err)
	}
	cut2 := run(true, "cut-pictures", "round.json", "--picture-bg", "#204060")
	if gotCut, _ := cut2["cut"].([]any); len(gotCut) != 1 || gotCut[0] != "emblem" {
		t.Fatalf("expected only emblem to be cut on second pass with --picture-bg, got %v", cut2)
	}
	if signBytesAfter, err := os.ReadFile(at("pictures/round_sign.png")); err != nil || !bytes.Equal(signBytesAfter, signBytesBefore) {
		t.Fatalf("already-opaque round_sign.png was modified or unreadable: err=%v", err)
	}
	emblemRaw, err := os.ReadFile(at("pictures/round_emblem.png"))
	if err != nil {
		t.Fatal(err)
	}
	if len(emblemRaw) < 26 || emblemRaw[24] != 8 || emblemRaw[25] != 6 {
		t.Fatalf("round_emblem.png: PNG IHDR bitDepth=%d colorType=%d; want 8-bit RGBA (8, 6)", emblemRaw[24], emblemRaw[25])
	}
	emblemImg, err := png.Decode(bytes.NewReader(emblemRaw))
	if err != nil {
		t.Fatal(err)
	}
	if bg := color.NRGBAModel.Convert(emblemImg.At(0, 0)).(color.NRGBA); bg != (color.NRGBA{32, 64, 96, 255}) {
		t.Fatalf("round_emblem.png (0,0): got %+v, want {32 64 96 255}", bg)
	}
	if fg := color.NRGBAModel.Convert(emblemImg.At(1, 1)).(color.NRGBA); fg != (color.NRGBA{200, 30, 30, 255}) {
		t.Fatalf("round_emblem.png (1,1): got %+v, want {200 30 30 255}", fg)
	}

	piece := run(true, "import-piece", "banner.png", "--into", "kit.json", "--size", "2,3", "--ignore", "#000000", "--depth", "2", "--texture", "--foot", "1")
	if files, _ := piece["files"].([]any); len(files) != 3 || piece["kit"] != "kit" {
		t.Errorf("import-piece: %v", piece)
	}
	if text := read("kit.json"); !strings.HasPrefix(text, "[\n  {\"type\": \"asset\", \"id\": \"banner_picture\"") || !strings.Contains(text, `"red": {"color": "#c81e1e"}, "green"`) {
		t.Errorf("the rest of the kit is not as it was: %s", text)
	}
	if !strings.Contains(read("kit.voxelrefs"), "banner.png") || strings.Contains(read("kit.json"), "references") {
		t.Error("the reference is not beside the kit")
	}
	if report := run(true, "validate", "kit.json"); report["ok"] != true || len(report["warnings"].([]any)) != 0 {
		t.Errorf("kit: %v", report)
	}
	run(false, "import-piece", "banner.png", "--into", "kit.json", "--size", "2,3") // there already
	run(false, "import-piece", "banner.png", "--into", "kit.json", "--size", "2,3", "--ignore", "#000000", "--depth", "2", "--texture", "--foot", "1") // texture + piece there already

	// --force rebuilds idempotently in place (identical kit.json, kit.voxelrefs, and texture PNG).
	kitBefore := read("kit.json")
	refsBefore := read("kit.voxelrefs")
	texBefore, err := os.ReadFile(at("surfaces/banner.png"))
	if err != nil {
		t.Fatal(err)
	}
	run(true, "import-piece", "banner.png", "--into", "kit.json", "--size", "2,3", "--ignore", "#000000", "--depth", "2", "--texture", "--foot", "1", "--force")
	if read("kit.json") != kitBefore || read("kit.voxelrefs") != refsBefore {
		t.Errorf("--force idempotent rebuild altered kit/refs:\nkit=%s\nrefs=%s", read("kit.json"), read("kit.voxelrefs"))
	}
	if texAfter, err := os.ReadFile(at("surfaces/banner.png")); err != nil || !bytes.Equal(texAfter, texBefore) {
		t.Errorf("--force idempotent rebuild altered texture PNG: err=%v", err)
	}
	// --force also updates piece, surface, and texture cleanly when parameters or source image change.
	writeTestPNG(t, at("banner_v2.png"), []string{"kkkk", "krrk", "krwk", "kkrk"})
	run(true, "import-piece", "banner_v2.png", "--into", "kit.json", "--id", "banner", "--size", "2,3", "--ignore", "#000000", "--depth", "1", "--texture", "--foot", "2", "--force")
	if strings.Count(read("kit.json"), `"banner_picture"`) != 2 { // 1 asset id + 1 surface texture ref (no duplicates)
		t.Errorf("expected exactly one banner_picture asset and one surface ref after --force update, got:\n%s", read("kit.json"))
	}
	if !strings.Contains(read("kit.voxelrefs"), "banner_v2.png") {
		t.Errorf("expected kit.voxelrefs to update to banner_v2.png, got:\n%s", read("kit.voxelrefs"))
	}
	if texV2, err := os.ReadFile(at("surfaces/banner.png")); err != nil || bytes.Equal(texV2, texBefore) {
		t.Errorf("expected surfaces/banner.png to be overwritten with new image on --force")
	}
	if report := run(true, "validate", "kit.json"); report["ok"] != true || len(report["warnings"].([]any)) != 0 {
		t.Errorf("kit after --force: %v", report)
	}

	writeTestPNG(t, at("mask.png"), []string{"wwww", "wwww", "kkkk", "kkkk"})
	run(true, "import-piece", "banner.png", "--surfaces", "kit.json", "--out", "own.json", "--id", "own", "--size", "4,4", "--depth", "-2", "--depth-mask", "mask.png", "--resolution", "8")
	run(false, "import-piece", "banner.png", "--surfaces", "kit.json", "--out", "own.json", "--id", "own", "--size", "4,4", "--depth", "-2", "--depth-mask", "mask.png", "--resolution", "8") // exists
	run(true, "import-piece", "banner.png", "--surfaces", "kit.json", "--out", "own.json", "--id", "own", "--size", "4,4", "--depth", "-2", "--depth-mask", "mask.png", "--resolution", "8", "--force")
	if report := run(true, "validate", "own.json"); report["ok"] != true {
		t.Errorf("own: %v", report)
	}
	// Standalone --out + --texture with --force also overwrites cleanly.
	run(true, "import-piece", "banner.png", "--surfaces", "kit.json", "--out", "own_tex.json", "--id", "own_tex", "--size", "2,3", "--ignore", "#000000", "--depth", "1", "--texture", "--resolution", "8")
	run(false, "import-piece", "banner.png", "--surfaces", "kit.json", "--out", "own_tex.json", "--id", "own_tex", "--size", "2,3", "--ignore", "#000000", "--depth", "1", "--texture", "--resolution", "8")
	run(true, "import-piece", "banner.png", "--surfaces", "kit.json", "--out", "own_tex.json", "--id", "own_tex", "--size", "2,3", "--ignore", "#000000", "--depth", "1", "--texture", "--resolution", "8", "--force")
	if report := run(true, "validate", "own_tex.json"); report["ok"] != true {
		t.Errorf("own_tex after --force: %v", report)
	}

	// R13231-1: Multi-piece textured batch (apple then banner into a stone-only kit) keeps stable stone backing
	// and produces identical kit.json across both passes (neither piece's backing switches to another piece's art).
	const stoneKit = `[
  {"type": "surface_set", "id": "stone_set", "surfaces": {"stone": {"color": "#888888"}}},
  {"type": "voxel_kit", "id": "stone_kit", "surfaces": "stone_set", "resolution": 16, "pieces": {}, "styles": {}}
]
`
	if err := os.WriteFile(at("batch.json"), []byte(stoneKit), 0o644); err != nil {
		t.Fatal(err)
	}
	writeTestPNG(t, at("red_sq.png"), []string{"rr", "rr"})
	runBatch := func() {
		run(true, "import-piece", "red_sq.png", "--into", "batch.json", "--id", "apple", "--size", "2,2", "--depth", "2", "--texture", "--force")
		run(true, "import-piece", "red_sq.png", "--into", "batch.json", "--id", "banner", "--size", "2,2", "--depth", "2", "--texture", "--force")
	}
	runBatch()
	batchPass1 := read("batch.json")
	runBatch()
	batchPass2 := read("batch.json")
	if batchPass1 != batchPass2 {
		t.Fatalf("multi-piece --force batch drifted between pass 1 and pass 2:\n--- pass 1 ---\n%s\n--- pass 2 ---\n%s", batchPass1, batchPass2)
	}
	if !strings.Contains(batchPass2, `"surface": "stone"`) || strings.Contains(batchPass2, `"from": 0, "to": 1, "surface": "apple"`) || strings.Contains(batchPass2, `"from": 0, "to": 1, "surface": "banner"`) {
		t.Fatalf("expected both apple and banner backings to stay on stone, got:\n%s", batchPass2)
	}
	if report := run(true, "validate", "batch.json"); report["ok"] != true {
		t.Errorf("batch.json validation failed: %v", report)
	}

	palette := run(true, "sample-palette", "banner.png", "--colors", "2", "--ignore", "#000000", "--neutral", "pale.png")
	colors, _ := palette["surfaces"].(map[string]any)
	if len(colors) != 2 || colors["blue"] == nil || palette["asset"].(map[string]any)["id"] != "pale" {
		t.Errorf("palette: %v", palette)
	}
	run(true, "sample-palette", "banner.png", "--texture", "grey", "--surfaces", "kit.json")
	run(false, "sample-palette", "banner.png", "--texture", "none", "--surfaces", "kit.json")
}

func TestVoxelRenderTakesReferences(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	if _, err := os.Stat(filepath.Join(repoRoot, "dist", "embed", "voxel-kit-lab.bundle.mjs")); err != nil {
		t.Skip("the lab's bundle is not built")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "drum.json"), []byte(voxelTestModels), 0o644); err != nil {
		t.Fatal(err)
	}
	writeTestPNG(t, filepath.Join(dir, "wall.png"), []string{"dd", "dd"})
	writeTestPNG(t, filepath.Join(dir, "sprite.png"), []string{"rrgg", "rrgg"})
	kit := `[{"type": "surface_set", "id": "set", "surfaces": {"red": {"color": "#c81e1e"}}},
  {"type": "voxel_kit", "id": "kit", "surfaces": "set", "styles": {},
   "pieces": {"box": {"rows": ["bb", "bb"], "legend": {"b": [{"from": 0, "to": 2, "surface": "red"}]}}}}]`
	if err := os.WriteFile(filepath.Join(dir, "kit.json"), []byte(kit), 0o644); err != nil {
		t.Fatal(err)
	}
	from := "drum.json"
	run := func(args ...string) (string, error) {
		cmd := exec.Command(bin, append([]string{"voxel", "render", from}, args...)...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot)
		out, err := cmd.CombinedOutput()
		return string(out), err
	}
	if out, err := run("--model", "drum", "--refs", "--out", "none.png"); err == nil || !strings.Contains(out, "no references") {
		t.Errorf("%v %s", err, out)
	}
	if out, err := run("--ref", "sprite.png", "--out", "none.png"); err == nil || !strings.Contains(out, "--model or --piece") {
		t.Errorf("%v %s", err, out)
	}
	height := func(name string, args ...string) int {
		t.Helper()
		if out, err := run(append([]string{"--out", name}, args...)...); err != nil {
			if strings.Contains(strings.ToLower(out), "chrom") {
				t.Skip("no browser here: ", out)
			}
			t.Fatalf("%v\n%s", err, out)
		}
		file, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = file.Close() }()
		size, err := png.DecodeConfig(file)
		if err != nil {
			t.Fatal(err)
		}
		return size.Height
	}
	if plain, paired := height("plain.png", "--model", "drum"), height("paired.png", "--model", "drum", "--ref", "sprite.png#1/2"); paired <= plain {
		t.Errorf("the sheet with a reference is %d high, and %d without", paired, plain)
	}
	// A side by itself has a row of its own over the usual four views, and a front takes the place of one of these.
	from = "kit.json"
	plain, side, front := height("box.png", "--piece", "box"), height("side.png", "--piece", "box", "--ref-side", "sprite.png"), height("front.png", "--piece", "box", "--ref", "sprite.png")
	if side <= plain || side != front {
		t.Errorf("the sheets of a piece are %d high, %d with a side and %d with a front", plain, side, front)
	}
}
