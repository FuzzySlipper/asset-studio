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
