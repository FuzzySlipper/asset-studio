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
