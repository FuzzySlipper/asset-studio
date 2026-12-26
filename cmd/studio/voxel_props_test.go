package main

import (
	"encoding/json"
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
