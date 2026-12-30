package main

import (
	"bytes"
	"encoding/json"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// packerStandIn takes what `rusty asset cube-objects` does and packs nothing but each model's id.
const packerStandIn = `#!/bin/sh
if [ "$2" = "--help" ]; then echo "usage: rusty asset cube-objects <file.json>"; exit 0; fi
grep -q '"id":"loose"' "$3" && { echo '{"models":[{"id":"loose","packed":false,"errors":["it is 2 pieces"],"warnings":[]}]}'; exit 1; }
mkdir -p "$5" && echo packed > "$5/drum.cubeobject"
echo '{"models":[{"id":"drum","packed":true,"errors":[],"warnings":["it is top heavy"]}]}'
`

func TestExportPropSet(t *testing.T) {
	bin, repoRoot := buildStudioForParabotTest(t)
	if _, err := os.Stat(filepath.Join(repoRoot, "apps", "node-worker", "dist", "main.js")); err != nil {
		t.Skip("the Node worker is not built")
	}
	dir := t.TempDir()
	put := func(name, text string, mode os.FileMode) string {
		at := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(at, []byte(text), mode); err != nil {
			t.Fatal(err)
		}
		return at
	}
	rusty := put("bin/rusty", packerStandIn, 0o755)
	old := put("bin/old", "#!/bin/sh\necho usage: rusty asset check\n", 0o755)
	set := `{"type": "prop_set", "id": "things", "name": "Things", "surfaces": "set", "props": {
		"drum": {"object": "drum", "breakable": true, "tags": ["lab"]}, "still": {"mesh": "drum_model"}, "sign": {"mesh": "signs:exit"}}}`
	source := put("art/source/props.json", strings.TrimSuffix(strings.TrimSpace(voxelTestModels), "]")+","+set+"]", 0o644)
	put("art/module.json", `{"id": "art"}`, 0o644)
	run := func(args ...string) (map[string]any, string) {
		t.Helper()
		cmd := exec.Command(bin, append([]string{"voxel", "export-prop-set"}, append(args, "--json")...)...)
		cmd.Env = append(os.Environ(), "ASSET_STUDIO_ROOT="+repoRoot, "STUDIO_RUSTY="+rusty)
		var said strings.Builder
		cmd.Stderr = &said
		out, err := cmd.Output()
		if err != nil {
			return nil, said.String() + string(out)
		}
		var result map[string]any
		if err := json.Unmarshal(out, &result); err != nil {
			t.Fatalf("%v: %v\n%s", args, err, out)
		}
		return result, ""
	}
	definitions := func(name string) []map[string]any {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(name)))
		var out []map[string]any
		if err == nil {
			err = json.Unmarshal(raw, &out)
		}
		if err != nil {
			t.Fatal(err)
		}
		return out
	}

	art := filepath.Join(dir, "art")
	result, said := run(source, "--output", art)
	if said != "" || len(result["files"].([]any)) != 3 || len(result["warnings"].([]any)) != 1 || result["elsewhere"].([]any)[0] != "signs:exit" {
		t.Fatalf("export: %v %s", result, said)
	}
	if got := definitions("art/things.json"); len(got) != 3 || got[0]["media"] != "cube_object" || got[1]["id"] != "drum_model" || got[2]["surfaces"] != "set" {
		t.Errorf("definitions: %v", got)
	}
	if packed, err := os.ReadFile(filepath.Join(art, "objects", "drum.cubeobject")); err != nil || string(packed) != "packed\n" {
		t.Errorf("object: %q %v", packed, err)
	}
	glbJSON(t, filepath.Join(art, "meshes", "props", "drum.glb"))
	if _, said := run(source, "--output", art); said != "" {
		t.Errorf("its own export is written over: %s", said)
	}

	// In another module the set still finds what stays behind.
	put("game/module.json", `{"id": "game"}`, 0o644)
	if _, said := run(source, "--output", filepath.Join(dir, "game")); said != "" {
		t.Error(said)
	}
	if got := definitions("game/things.json"); got[2]["surfaces"] != "art:set" {
		t.Errorf("surfaces: %v", got[2]["surfaces"])
	}

	refused := func(what, says string, args ...string) {
		t.Helper()
		if _, said := run(args...); !strings.Contains(said, says) {
			t.Errorf("%s: %q", what, said)
		}
	}
	put("taken/things.json", `[{"type": "prop_set", "id": "things"}, {"type": "voxel_kit", "id": "kit"}]`, 0o644)
	refused("over the work of others", "write over", source, "--output", filepath.Join(dir, "taken"))
	if _, said := run(source, "--output", filepath.Join(dir, "taken"), "--force"); said != "" {
		t.Error(said)
	}
	put("twice/other.json", `[{"type": "asset", "id": "drum"}]`, 0o644)
	refused("twice in a module", "twice", source, "--output", filepath.Join(dir, "twice"))

	// What others made stays, though it lies where exports go.
	sign := `{"type": "asset", "id": "sign", "media": "mesh", "file": "meshes/props/sign.glb"}`
	keeps := func(what, module, says string, more ...string) {
		t.Helper()
		folder := filepath.Join(dir, module)
		was := map[string]string{}
		_ = filepath.WalkDir(folder, func(at string, entry os.DirEntry, _ error) error {
			if entry != nil && !entry.IsDir() {
				raw, _ := os.ReadFile(at)
				was[at] = string(raw)
			}
			return nil
		})
		refused(what, says, append([]string{source, "--output", folder}, more...)...)
		for at, text := range was {
			if raw, err := os.ReadFile(at); err != nil || string(raw) != text {
				t.Errorf("%s: %s was changed", what, at)
			}
		}
	}
	put("signs/things.json", "["+sign+"]", 0o644)
	keeps("an asset of others where exports go", "signs", `"asset sign"`)
	put("signs/things.json", "["+sign+`, {"type": "prop_set", "id": "things", "props": {"still": {"mesh": "drum_model"}}}]`, 0o644)
	keeps("an asset that the set before never named", "signs", `"asset sign"`)
	put("same/things.json", `[{"type": "asset", "id": "drum_model", "media": "mesh", "file": "meshes/props/drum.glb"}]`, 0o644)
	keeps("an asset of the same name that no export made", "same", `"asset drum_model"`)
	put("path/other.json", `[{"type": "asset", "id": "barrel", "file": "./meshes/props/drum.glb"}, 7]`, 0o644)
	put("path/meshes/props/drum.glb", "theirs", 0o644)
	keeps("the file of another's asset", "path", `"asset barrel"`)
	keeps("the file of another's asset, even when told to", "path", `"asset barrel"`, "--force")
	put("loose-file/meshes/props/drum.glb", "theirs", 0o644)
	keeps("a file that nobody defines", "loose-file", "is there already")

	// A prop that lost its model: the export before still has the asset, which would go.
	lost := put("art/source/lost/props.json", `[{"type": "surface_set", "id": "set", "surfaces": {}}, `+strings.Replace(set, `"object": "drum", "breakable": true, `, `"mesh": "signs:exit", `, 1)+"]", 0o644)
	refused("an asset that is still named", "no model here makes", lost, "--output", art)

	// The models may be in the file that has the surfaces.
	put("art/source/kit/models.json", voxelTestModels, 0o644)
	apart := put("art/source/apart/props.json", "["+strings.Replace(set, `"things"`, `"apart"`, 1)+"]", 0o644)
	if result, said := run(apart, "--surfaces", filepath.Join(dir, "art/source/kit/models.json"), "--output", filepath.Join(dir, "apart")); said != "" || len(result["meshes"].([]any)) != 1 {
		t.Errorf("models of a companion: %v %s", result, said)
	}

	// A model of the same name here is not the asset of another module.
	far := put("art/source/far.json", strings.TrimSuffix(strings.TrimSpace(voxelTestModels), "]")+","+strings.NewReplacer(`"things"`, `"far"`, `"mesh": "drum_model"`, `"mesh": "signs:drum_model"`).Replace(set)+"]", 0o644)
	if result, said := run(far, "--output", filepath.Join(dir, "far")); said != "" || len(result["meshes"].([]any)) != 0 || len(result["elsewhere"].([]any)) != 2 {
		t.Errorf("an asset of another module: %v %s", result, said)
	}
	// A prop goes from a mesh to cubes and back, with its model changed between, and at last to another module's asset.
	cycle := func(prop, models string) (map[string]any, string) {
		t.Helper()
		text := strings.TrimSuffix(strings.TrimSpace(models), "]") + `, {"type": "prop_set", "id": "cycle", "name": "Cycle", "surfaces": "set", "props": {"drum": ` + prop + "}}]"
		return run(put("turns/source/props.json", text, 0o644), "--output", filepath.Join(dir, "turns"))
	}
	put("turns/module.json", `{"id": "turns"}`, 0o644)
	const cubes, glb = "objects/drum.cubeobject", "meshes/props/drum.glb"
	changed := strings.Replace(voxelTestModels, `"cube": 0.0625`, `"cube": 0.125`, 1)
	for _, step := range []struct{ what, prop, models, has, removed string }{
		{"a mesh", `{"mesh": "drum_model"}`, voxelTestModels, glb, ""},
		{"cubes", `{"object": "drum"}`, voxelTestModels, cubes, glb},
		{"a mesh again, of another size", `{"mesh": "drum_model"}`, changed, glb, cubes},
		{"cubes again", `{"object": "drum"}`, changed, cubes, glb},
		{"a mesh for the third time", `{"mesh": "drum_model"}`, voxelTestModels, glb, cubes},
		{"an asset of another module", `{"mesh": "other:drum_model"}`, voxelTestModels, "", glb},
	} {
		result, said := cycle(step.prop, step.models)
		if said != "" {
			t.Errorf("%s: %s", step.what, said)
			continue
		}
		if removed := result["removed"].([]any); len(removed) != min(1, len(step.removed)) || len(removed) == 1 && removed[0] != step.removed {
			t.Errorf("%s: removed %v", step.what, removed)
		}
		for _, file := range []string{cubes, glb} {
			if _, err := os.Stat(filepath.Join(dir, "turns", file)); (err == nil) != (file == step.has) {
				t.Errorf("%s: %s: %v", step.what, file, err)
			}
		}
	}
	// One that names its own module's asset, which nothing makes any more, is told so.
	if _, said := cycle(`{"mesh": "drum_model"}`, voxelTestModels); said != "" {
		t.Error(said)
	}
	for _, name := range []string{"drum_model", "turns:drum_model"} {
		if _, said := cycle(`{"mesh": "`+name+`"}`, `[{"type": "surface_set", "id": "set", "surfaces": {}}]`); !strings.Contains(said, "no model here makes") {
			t.Errorf("%s without its model: %q", name, said)
		}
	}
	// A GLB of the same name that something else wrote is neither written over nor removed.
	put("turns/"+glb, "theirs", 0o644)
	for _, prop := range []string{`{"mesh": "drum_model"}`, `{"object": "drum"}`} {
		if _, said := cycle(prop, voxelTestModels); !strings.Contains(said, "no earlier export") {
			t.Errorf("over a GLB of others: %q", said)
		}
	}
	if raw, _ := os.ReadFile(filepath.Join(dir, "turns", glb)); string(raw) != "theirs" {
		t.Error("the GLB of others was changed")
	}

	// What a picture shows goes with the object that has it, and away with the picture.
	pictured := func(picture string) string {
		return strings.Replace(voxelTestModels, `"clips":`, `"pictures": {"sign": `+picture+`}, "clips":`, 1)
	}
	put("pictured/module.json", `{"id": "pictured"}`, 0o644)
	writeTestPNG(t, put("pictured/source/signs.png", "", 0o644), []string{"rrgg", "rrgg"})
	show := func(models string) (map[string]any, string) {
		t.Helper()
		text := strings.TrimSuffix(strings.TrimSpace(models), "]") + `, {"type": "prop_set", "id": "shown", "name": "Shown", "surfaces": "set", "props": {"drum": {"object": "drum"}}}]`
		return run(put("pictured/source/props.json", text, 0o644), "--output", filepath.Join(dir, "pictured"))
	}
	const exitSign = "objects/drum_exit.png"
	for range 2 { // the second time over its own
		if result, said := show(pictured(`{"side": "south", "marks": ["s"], "shows": "exit", "image": "signs.png", "region": [2, 0, 2, 2]}`)); said != "" || len(result["images"].([]any)) != 1 {
			t.Fatalf("a picture: %v %s", result, said)
		}
	}
	if got := definitions("pictured/shown.json"); got[0]["file"] != exitSign || got[1]["pictures"].(map[string]any)["exit"] != "drum_exit" {
		t.Errorf("a picture's asset: %v", got)
	}
	assertRGBA8Opaque := func(rel string) (imgColor func(x, y int) color.NRGBA, dx, dy int) {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(dir, "pictured", rel))
		if err != nil {
			t.Fatal(err)
		}
		if len(raw) < 26 || string(raw[:8]) != "\x89PNG\r\n\x1a\n" || string(raw[12:16]) != "IHDR" {
			t.Fatalf("%s: not a valid PNG header", rel)
		}
		// #13248: Exported picture PNGs must always be 8-bit RGBA (bit depth 8, color type 6) so `tales module validate` admits them.
		if raw[24] != 8 || raw[25] != 6 {
			t.Fatalf("%s: PNG IHDR bitDepth=%d colorType=%d; want 8-bit RGBA (8, 6)", rel, raw[24], raw[25])
		}
		img, err := png.Decode(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		// #13232: Every pixel must remain strictly opaque (alpha == 255).
		b := img.Bounds()
		for py := b.Min.Y; py < b.Max.Y; py++ {
			for px := b.Min.X; px < b.Max.X; px++ {
				if c := color.NRGBAModel.Convert(img.At(px, py)).(color.NRGBA); c.A != 255 {
					t.Fatalf("%s (%d,%d) has transparent alpha=%d; expected opaque", rel, px, py, c.A)
				}
			}
		}
		return func(x, y int) color.NRGBA {
			return color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
		}, b.Dx(), b.Dy()
	}
	exitPixel, exitW, _ := assertRGBA8Opaque(exitSign)
	if exitW != 2 || exitPixel(0, 0) != (color.NRGBA{30, 160, 40, 255}) {
		t.Errorf("a picture is the part that it shows: w=%d pixel=%+v", exitW, exitPixel(0, 0))
	}
	if _, said := show(pictured(`{"side": "south", "marks": ["s"]}`)); !strings.Contains(said, `picture "sign" has no image`) {
		t.Errorf("a picture without an image: %q", said)
	}
	// Transparent RGBA sprites in voxel_model.pictures auto-composite opaque over the underlying surface/texture colour,
	// or over an explicit --picture-bg hex colour (#13232), while still writing 8-bit RGBA PNGs (#13248).
	writeTestPNG(t, put("pictured/source/wall.png", "", 0o644), []string{"bb", "bb"}) // steel texture average = blue (30,50,220)
	writeTestPNG(t, put("pictured/source/ankh.png", "", 0o644), []string{"..", ".r"}) // transparent corners + red emblem
	showArgs := func(models string, extra ...string) (map[string]any, string) {
		t.Helper()
		text := strings.TrimSuffix(strings.TrimSpace(models), "]") + `, {"type": "prop_set", "id": "shown", "name": "Shown", "surfaces": "set", "props": {"drum": {"object": "drum"}}}]`
		return run(append([]string{put("pictured/source/props.json", text, 0o644), "--output", filepath.Join(dir, "pictured")}, extra...)...)
	}
	ankhModel := pictured(`{"side": "south", "marks": ["s"], "shows": "ankh", "image": "ankh.png"}`)
	if result, said := showArgs(ankhModel); said != "" || len(result["images"].([]any)) != 1 {
		t.Fatalf("transparent RGBA picture auto-composite: %v %s", result, said)
	}
	checkPixel := func(rel string, x, y int, want color.NRGBA) {
		t.Helper()
		pixelAt, _, _ := assertRGBA8Opaque(rel)
		if got := pixelAt(x, y); got != want {
			t.Errorf("%s (%d,%d): got %+v, want %+v", rel, x, y, got, want)
		}
	}
	// Transparent corner (0,0) auto-composited onto underlying steel texture (wall.png = blue 30,50,220); opaque (1,1) stays red.
	checkPixel("objects/drum_ankh.png", 0, 0, color.NRGBA{30, 50, 220, 255})
	checkPixel("objects/drum_ankh.png", 1, 1, color.NRGBA{200, 30, 30, 255})
	// Explicit --picture-bg #204060 overrides the backdrop colour.
	if result, said := showArgs(ankhModel, "--picture-bg", "#204060"); said != "" || len(result["images"].([]any)) != 1 {
		t.Fatalf("transparent RGBA picture with --picture-bg: %v %s", result, said)
	}
	checkPixel("objects/drum_ankh.png", 0, 0, color.NRGBA{32, 64, 96, 255})
	checkPixel("objects/drum_ankh.png", 1, 1, color.NRGBA{200, 30, 30, 255})
	// Invalid --picture-bg is refused with a hex colour diagnostic.
	if _, said := showArgs(ankhModel, "--picture-bg", "nothex"); !strings.Contains(said, "--picture-bg") {
		t.Errorf("invalid --picture-bg: %q", said)
	}
	// Restore exitSign before the remaining asset-sharing checks.
	if result, said := show(pictured(`{"side": "south", "marks": ["s"], "shows": "exit", "image": "signs.png", "region": [2, 0, 2, 2]}`)); said != "" || len(result["images"].([]any)) != 1 {
		t.Fatalf("restore exit picture: %v %s", result, said)
	}
	// The same object with other pictures is an asset of the module's own, which uses the file and keeps it.
	put("pictured/more.json", `[{"type": "asset", "id": "drum_way_in", "media": "cube_object", "file": "objects/drum.cubeobject", "pictures": {"exit": "way_in"}}]`, 0o644)
	if _, said := show(pictured(`{"side": "south", "marks": ["s"], "shows": "exit", "image": "signs.png"}`)); said != "" {
		t.Errorf("an object that another asset shows too: %s", said)
	}
	if result, said := show(voxelTestModels); said != "" || len(result["removed"].([]any)) != 1 || result["removed"].([]any)[0] != exitSign {
		t.Errorf("a picture that is gone: %v %s", result, said)
	}

	fresh := filepath.Join(dir, "fresh")
	refused("an old packer", "does not pack", source, "--output", fresh, "--rusty", old)
	refused("no such set", "it has things", source, "--output", fresh, "--set", "thing")
	loose := put("art/source/loose.json", strings.NewReplacer(`"id": "drum"`, `"id": "loose"`, `"object": "drum"`, `"object": "loose"`).Replace(strings.TrimSuffix(strings.TrimSpace(voxelTestModels), "]")+","+set+"]"), 0o644)
	refused("what the Engine refuses", "loose: it is 2 pieces", loose, "--output", fresh)
	wrong := put("art/source/wrong.json", strings.TrimSuffix(strings.TrimSpace(voxelTestModels), "]")+","+strings.Replace(set, `"breakable": true`, `"anchor": "sky"`, 1)+"]", 0o644)
	refused("a set with problems", "things.props.drum.anchor", wrong, "--output", fresh)
	if _, err := os.Stat(fresh); !os.IsNotExist(err) {
		t.Error("something was written by an export that was refused")
	}
}
