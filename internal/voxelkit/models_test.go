package voxelkit

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const soundModel = `{
  "type": "voxel_model", "id": "drum", "surfaces": "set", "cube": 0.0625, "size": [3, 2, 3],
  "legend": {"s": "stone", "l": {"surface": "iron", "part": "lid"}},
  "layers": [{"times": 2, "rows": ["sss", "s.s"]}, {"rows": [" l ", "..."]}],
  "parts": {"lid": {"pivot": [0, 0, 2]}},
  "clips": {"idle": {"motions": [{"motion": "bob", "part": "lid"}, {"motion": "pulse", "part": "lid", "amount": 0.5}]}, "death": {"seconds": 1, "motions": [{"motion": "shatter"}]}}
}`

const soundArea = `{
  "type": "generator", "id": "deck", "emit": {"area": {"voxels": {"surfaces": "art:set", "resolution": 8, "detail": 2, "walls": {}, "prop_shapes": {
    "crate": [
      {"min": [-0.5, -0.5, 0], "max": [0.5, 0.5, 1], "surface": "stone"},
      {"min": [-0.25, -0.25, 0.5], "max": [0.25, 0.25, 1]},
      {"min": [0, 0, 0], "max": [0.0625, 0.0625, 0.0625], "surface": "iron", "repeat": {"by": [0.125, 0, 0], "times": 3}}
    ]
  }}}}
}`

func TestSoundModelsAndPropsHaveNoProblems(t *testing.T) {
	doc := read(t, soundModel, soundArea, soundSet)
	report := doc.Validate()
	if len(report.Problems)+len(report.Warnings) != 0 {
		t.Fatalf("%+v", report)
	}
	if counts := doc.Count(); counts.Models != 1 || counts.Shapes != 1 {
		t.Errorf("counts: %+v", counts)
	}
	if shapes := doc.Shapes[0]; shapes.Owner != "deck" || shapes.Resolution != 16 || shapes.Where != "$[1].emit.area.voxels.prop_shapes" {
		t.Errorf("shapes: %+v", shapes)
	}
}

func TestProblemsOfModels(t *testing.T) {
	for _, test := range []struct{ from, to, path, says string }{
		{`"size": [3, 2, 3]`, `"size": [3, 2, 300]`, ".size", "1 to 128"},
		{`"size": [3, 2, 3]`, `"size": [4, 2, 3]`, ".layers[0].rows[0]", "4, not 3"},
		{`"size": [3, 2, 3]`, `"size": [3, 3, 3]`, ".layers[0].rows", "3, not 2"},
		{`"times": 2`, `"times": 3`, ".layers", "4 high"},
		{`"s": "stone"`, `"s": "stoen"`, ".legend['s']", "not a surface of set"},
		{`"s": "stone"`, `"ss": "stone"`, ".legend['ss']", "one character"},
		{`["sss", "s.s"]`, `["sxs", "s.s"]`, ".layers[0].rows[0]", "'x' is not in the model's legend"},
		{`"parts": {"lid": {`, `"parts": {"lid": {"parent": "lid", `, ".parts.lid.parent", "hangs on itself"},
		{`"parts": {"lid": {`, `"parts": {"lid": {"parent": "arm", `, ".parts.lid.parent", "not a part"},
		{`"motion": "pulse"`, `"motion": "wave"`, ".clips.idle.motions[1].motion", "not a motion"},
		{`"motion": "pulse"`, `"motion": "bob"`, ".clips.idle.motions[1]", "moves the same"},
		{`"seconds": 1`, `"seconds": 0`, ".clips.death.seconds", "more than 0"},
		{`"cube": 0.0625`, `"cube": 6.25`, ".cube", "metres"},
		{`"surfaces": "set"`, `"surfaces": "sets"`, ".surfaces", "no surface set 'sets'"},
	} {
		if !strings.Contains(soundModel, test.from) {
			t.Fatalf("the model has no %s", test.from)
		}
		report := read(t, strings.Replace(soundModel, test.from, test.to, 1), soundSet).Validate()
		found := false
		for _, problem := range report.Problems {
			found = found || (strings.HasSuffix(problem.Path, "drum"+test.path) || strings.HasSuffix(problem.Path, test.path)) && strings.Contains(problem.Message, test.says)
		}
		if !found {
			t.Errorf("%s -> %s: %+v", test.from, test.to, report.Problems)
		}
	}
}

func TestProblemsOfProps(t *testing.T) {
	for _, test := range []struct {
		from, to, path, says string
		warning              bool
	}{
		{`"surface": "iron"`, `"surface": "irn"`, ".crate[2].surface", "not a surface", false},
		{`"times": 3`, `"times": 65`, ".crate[2].repeat.times", "1 to 64", false},
		{`"max": [0.25, 0.25, 1]`, `"max": [0.25, 0.25]`, ".crate[1].max", "three numbers", false},
		{`"max": [0.25, 0.25, 1]`, `"max": [0.25, -0.25, 1]`, ".crate[1]", "it is nothing", true},
		{`"max": [0.25, 0.25, 1]`, `"max": [0.26, 0.25, 1]`, ".crate[1]", "inside a cube", true},
		{`"surfaces": "art:set"`, `"surfaces": "art:other"`, ".prop_shapes", "not found", true},
	} {
		report := read(t, strings.Replace(soundArea, test.from, test.to, 1), soundSet).Validate()
		list := report.Problems
		if test.warning {
			list = report.Warnings
		}
		if len(list) != 1 || !strings.HasSuffix(list[0].Path, test.path) || !strings.Contains(list[0].Message, test.says) {
			t.Errorf("%s -> %s: %+v", test.from, test.to, report)
		}
	}
}

func writeFiles(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, text := range files {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSurfaceSetsAreFoundWhereTheGameWouldAndBesideModels(t *testing.T) {
	dir := t.TempDir()
	writeFiles(t, dir, map[string]string{
		"modules/art/module.json":                `{"id": "art"}`,
		"modules/art/relief.json":                "[" + soundSet + "]",
		"modules/art/assets.json":                `[{"type": "asset", "id": "wall", "file": "wall.png"}]`,
		"modules/art/source/props/drum.json":     "[" + soundModel + "]",
		"modules/game/module.json":               `{"id": "game"}`,
		"modules/game/areas/deck.json":           "[" + soundArea + "]",
		"elsewhere/drum.json":                    "[" + strings.Replace(soundModel, `"surfaces": "set"`, `"surfaces": "set", "surfaces_file": "../modules/art/relief.json"`, 1) + "]",
		"elsewhere/lost.json":                    "[" + soundModel + "]",
		"modules/art/source/broken/drum.json":    "[" + soundModel + "]",
		"modules/art/source/broken/unsound.json": "[",
	})
	relief := filepath.Join(dir, "modules/art/relief.json")
	for _, name := range []string{"modules/art/source/props/drum.json", "modules/game/areas/deck.json", "elsewhere/drum.json", "modules/art/source/broken/drum.json"} {
		doc, err := Load(filepath.Join(dir, filepath.FromSlash(name)))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if len(doc.Files) != 2 || doc.Files[1].Path != relief || !doc.Files[1].Away || doc.Files[0].Away {
			t.Errorf("%s: files %+v", name, doc.Files)
		}
		if got := doc.TexturesInUse(); !reflect.DeepEqual(got, []string{"wall"}) {
			t.Errorf("%s: textures %v", name, got)
		}
		if doc.FileOf("art:set") != relief {
			t.Errorf("%s: the set is in %q", name, doc.FileOf("art:set"))
		}
	}
	lost, err := Load(filepath.Join(dir, "elsewhere/lost.json"))
	if err != nil {
		t.Fatal(err)
	}
	if problems := lost.ProblemsOf("drum"); len(problems) != 1 || !strings.Contains(problems[0].Message, "no surface set") {
		t.Errorf("without its set: %+v", problems)
	}
	given, err := LoadWith(filepath.Join(dir, "elsewhere/lost.json"), Options{Surfaces: relief})
	if err != nil {
		t.Fatal(err)
	}
	if problems := given.ProblemsOf(""); len(problems) != 0 {
		t.Errorf("with its set given: %+v", problems)
	}
}

func TestNothingIsReadOutsideTheRoot(t *testing.T) {
	dir := t.TempDir()
	writeFiles(t, dir, map[string]string{
		"art/module.json":          `{"id": "art"}`,
		"art/relief.json":          "[" + soundSet + "]",
		"project/module.json":      `{"id": "game"}`,
		"project/deck.json":        "[" + soundArea + "]",
		"project/away.json":        "[" + strings.Replace(soundModel, `"surfaces": "set"`, `"surfaces": "set", "surfaces_file": "../art/relief.json"`, 1) + "]",
		"project/sub/also/up.json": "[" + soundArea + "]",
	})
	root := filepath.Join(dir, "project")
	for _, name := range []string{"deck.json", "sub/also/up.json"} {
		text := "[" + soundArea + "]"
		doc, err := ReadWith(File{Path: filepath.Join(root, filepath.FromSlash(name)), Text: []byte(text)}, Options{Root: root})
		if err != nil {
			t.Fatal(err)
		}
		if len(doc.Files) != 1 || len(doc.Sets) != 0 {
			t.Errorf("%s read %+v", name, doc.Files)
		}
	}
	if _, err := LoadWith(filepath.Join(root, "away.json"), Options{Root: root}); err == nil || !strings.Contains(err.Error(), "outside of") {
		t.Errorf("a surfaces_file outside of the root: %v", err)
	}
	if _, err := LoadWith(filepath.Join(root, "deck.json"), Options{Root: root, Surfaces: filepath.Join(dir, "art/relief.json")}); err == nil {
		t.Error("a surface file outside of the root was read")
	}
}
