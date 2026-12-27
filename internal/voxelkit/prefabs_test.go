package voxelkit

import (
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const soundPrefabs = `[
  {"type": "prefab", "id": "quill", "sprite": "quill_sheet"},
  {"type": "prefab", "id": "leaves", "mesh": "prefabs/leaves.glb", "materials": {"foliage": {"texture": "atlas"}}, "fx": ["art:puffs", "fire:sparks"],
   "states": [{"id": "bare", "sprite": "lost_sheet"}]},
  {"type": "fx", "id": "puffs", "sprites": [{"asset": "puff"}]},
  {"type": "asset", "id": "unused", "file": "unused.png"}
]`

func prefabModule(t *testing.T, overlays string) string {
	t.Helper()
	dir := t.TempDir()
	writeFiles(t, dir, map[string]string{
		"modules/art/module.json":            `{"id": "art"}`,
		"modules/art/relief.json":            "[" + soundSet + "]",
		"modules/art/prefabs.json":           soundPrefabs,
		"modules/art/assets.json":            `[{"type": "asset", "id": "quill_sheet", "file": "quill.png"}, {"type": "asset", "id": "atlas", "file": "atlas.png"}, {"type": "asset", "id": "puff", "file": "../../../outside.png"}]`,
		"modules/art/quill.png":              "x",
		"modules/art/atlas.png":              "x",
		"modules/art/prefabs/leaves.glb":     "x",
		"modules/fire/module.json":           `{"id": "fire"}`,
		"modules/fire/fx.json":               `{"type": "fx", "id": "sparks", "sprites": [{"asset": "spark"}]}`,
		"modules/fire/assets.json":           `[{"type": "asset", "id": "spark", "file": "spark.png"}]`,
		"modules/fire/spark.png":             "x",
		"modules/art/source/props/drum.json": "[" + strings.Replace(soundModel, `"surfaces": "set"`, `"surfaces": "set", "overlays": `+overlays, 1) + "]",
	})
	return dir
}

func TestPrefabsAreReadWithAllTheyShow(t *testing.T) {
	dir := prefabModule(t, `[{"prefab": "quill", "file": "../../prefabs.json"}]`)
	path := filepath.Join(dir, "modules/art/prefabs.json")
	read, err := ReadPrefabs(path, dir)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, one := range read.Definitions {
		got = append(got, filepath.Base(one.Folder)+"/"+text(one.JSON["id"]))
	}
	if want := []string{"art/quill", "art/quill_sheet", "art/leaves", "art/puffs", "art/puff", "fire/sparks", "fire/spark", "art/atlas"}; !reflect.DeepEqual(got, want) {
		t.Errorf("definitions %v, not %v", got, want)
	}
	files := read.Files()
	for i, file := range files {
		files[i], _ = filepath.Rel(dir, file)
	}
	// The one outside of its module is not among them.
	if want := []string{"modules/art/atlas.png", "modules/art/prefabs/leaves.glb", "modules/art/quill.png", "modules/fire/spark.png"}; !reflect.DeepEqual(files, want) {
		t.Errorf("files %v, not %v", files, want)
	}
	if found := PrefabFiles(filepath.Join(dir, "modules/art/source/props"), dir); !reflect.DeepEqual(found, []string{path}) {
		t.Errorf("files with prefabs: %v", found)
	}
	if _, err := ReadPrefabs(path, filepath.Join(dir, "modules/fire")); err == nil {
		t.Error("a file outside of the root was read")
	}
}

func TestOverlaysOnlyWarn(t *testing.T) {
	for overlays, want := range map[string][]string{
		`[{"prefab": "quill", "file": "../../prefabs.json", "offset": [-0.05, 0.3, 0.1], "scale": 1.5, "cell_size": 3, "facing": "east"}]`: nil,
		`{"prefab": "quill"}`: {"are a list"},
		`[{"file": "../../prefabs.json"}, {"prefab": "quill"}, {"prefab": "quill", "file": "../../gone.json"}]`:                                          {"names a \"prefab\"", "named from the folder", "cannot read it"},
		`[{"prefab": "pen", "file": "../../prefabs.json"}, {"fx": "quill", "file": "../../prefabs.json"}]`:                                               {"no prefab 'pen'", "no fx 'quill'"},
		`[{"prefab": "quill", "file": "../../prefabs.json", "offset": [1, 2], "scale": 0, "cell_size": "3", "facing": "up", "turn": 4, "state": "wet"}]`: {"above 0", "above 0", "three numbers", "It faces", "0 to 3", "no state 'wet'"},
		`[{"prefab": "leaves", "file": "../../prefabs.json", "state": "bare"}]`:                                                                          {"'lost_sheet'"},
	} {
		dir := prefabModule(t, overlays)
		doc, err := LoadWith(filepath.Join(dir, "modules/art/source/props/drum.json"), Options{Root: dir})
		if err != nil {
			t.Fatal(err)
		}
		report := doc.Validate()
		if len(report.Problems) != 0 {
			t.Errorf("%s: problems %+v", overlays, report.Problems)
		}
		var got []string
		for _, warning := range report.Warnings {
			if strings.Contains(warning.Path, ".overlays") {
				got = append(got, warning.Message)
			}
		}
		if len(got) != len(want) {
			t.Errorf("%s: warnings %q, not %q", overlays, got, want)
			continue
		}
		for i := range want {
			if !strings.Contains(got[i], want[i]) {
				t.Errorf("%s: warning %q has no %q", overlays, got[i], want[i])
			}
		}
	}
}
