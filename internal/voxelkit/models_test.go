package voxelkit

import (
	"fmt"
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

const soundLamp = `{
  "type": "voxel_model", "id": "drum", "surfaces": "set", "cube": 0.03125, "size": [3, 2, 3], "stands": "wall", "min": [-1, 0, -1],
  "legend": {"s": {"surface": "stone", "held": true, "turn": 1, "variant": 2}, "l": {"surface": "iron", "part": "arm"}, "d": {"surface": "stone", "part": "arm"}},
  "layers": [{"times": 3, "rows": ["sss", ".l."]}],
  "parts": {"arm": {"pivot": [0, 1, 0], "joint": {"hinge": "up", "from": -90, "to": 90, "drag": 0.1}}},
  "lamps": {"light": {"marks": ["l"], "color": "#ffd9a0", "candela": 20, "reach": 6, "aim": [0, 1, 0], "angle": 60, "spent": {"l": "d"}}},
  "pictures": {"badge": {"side": "top", "marks": ["l"], "shows": "crest", "turn": 1}, "plate": {"side": "south", "marks": ["s"]}}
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

func TestFullSizeModel(t *testing.T) {
	// A filled corner in the last column, row and layer must survive validation.
	rows := strings.Repeat(`"`+strings.Repeat(".", 256)+`",`, 255) + `"` + strings.Repeat(".", 255) + `s"`
	model := fmt.Sprintf(`{"type":"voxel_model","id":"house","surfaces":"set","cube":0.0625,
		"size":[256,256,256],"legend":{"s":"stone"},"layers":[{"times":256,"rows":[%s]}]}`, rows)
	if report := read(t, model, soundSet).Validate(); len(report.Problems) != 0 {
		t.Fatalf("full size: %+v", report.Problems)
	}
}

func TestProblemsOfModels(t *testing.T) {
	for _, test := range []struct{ from, to, path, says string }{
		{`"size": [3, 2, 3]`, `"size": [3, 2, 257]`, ".size", "1 to 256"},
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

func TestThingsOfTheGame(t *testing.T) {
	if report := read(t, soundLamp, soundSet).Validate(); len(report.Problems)+len(report.Warnings) != 0 {
		t.Fatalf("%+v", report)
	}
	// One cube deep, it begins at the wall with no "min" said.
	thin := strings.Replace(strings.Replace(soundLamp, `"size": [3, 2, 3]`, `"size": [3, 1, 3]`, 1), `, "min": [-1, 0, -1]`, ``, 1)
	thin = strings.Replace(thin, `["sss", ".l."]`, `["sls"]`, 1)
	if report := read(t, thin, soundSet).Validate(); len(report.Problems)+len(report.Warnings) != 0 {
		t.Fatalf("%+v", report)
	}
	for _, test := range []struct {
		from, to, path, says string
		warning              bool
	}{
		{`"stands": "wall"`, `"stands": "roof"`, ".stands", "nothing to stand on", false},
		{`"min": [-1, 0, -1]`, `"min": [-1, -1, -1]`, ".min", "to the north", true},
		{`"stands": "wall"`, `"stands": "ceiling"`, ".min", "do not end there", true},
		{`"held": true`, `"held": false`, ".legend", "nothing holds it", true},
		{`"held": true, "turn": 1, "variant": 2}, `, `"turn": 1, "variant": 2}, "h": {"surface": "stone", "held": true}, `, ".legend", "nothing holds it", true},
		{`{"hinge": "up", "from": -90, "to": 90, "drag": 0.1}`, `{"hinge": "up", "to": 90, "glue": 0.4}`, ".parts.arm.joint", "one of them", false},
		{`"aim": [0, 1, 0], `, ``, ".lamps.light.angle", "does nothing", true},
		{`"held": true`, `"held": 1`, ".legend['s'].held", "true or false", false},
		{`"turn": 1`, `"turn": 4`, ".legend['s'].turn", "0 to 3", false},
		{`"variant": 2`, `"variant": 8192`, ".legend['s'].variant", "0 to 8191", false},
		{`{"hinge": "up", "from": -90, "to": 90, "drag": 0.1}`, `"nailed"`, ".parts.arm.joint", "not a joint", false},
		{`{"hinge": "up", "from": -90, "to": 90, "drag": 0.1}`, `{"glue": 2}`, ".parts.arm.joint.glue", "0 to 1", false},
		{`"hinge": "up"`, `"hinge": "north"`, ".parts.arm.joint.hinge", "no way for an axis", false},
		{`"from": -90`, `"from": 10`, ".parts.arm.joint", "between them", false},
		{`"to": 90, `, ``, ".parts.arm.joint.to", "missing", false},
		{`"pivot": [0, 1, 0], `, ``, ".parts.arm.pivot", "turns about", false},
		{`"arm": {"pivot"`, `"body": {"joint": "loose"}, "arm": {"pivot"`, ".parts.body.joint", "no joint of its own", false},
		{`"marks": ["l"]`, `"marks": ["d"]`, ".lamps.light.marks", "No cube", false},
		{`"marks": ["l"]`, `"marks": ["l", "x"]`, ".lamps.light.marks[1]", "not a mark", false},
		{`"spent": {"l": "d"}`, `"spent": {"l": "x"}`, ".lamps.light.spent['l']", "not a mark", false},
		{`"#ffd9a0"`, `"warm"`, ".lamps.light.color", "#rrggbb", false},
		{`"candela": 20`, `"candela": 0`, ".lamps.light.candela", "more than 0", false},
		{`"aim": [0, 1, 0]`, `"aim": [0, 0, 0]`, ".lamps.light.aim", "none", false},
		{`"angle": 60`, `"angle": 180`, ".lamps.light.angle", "less than 180", false},
		{`"side": "top"`, `"side": "front"`, ".pictures.badge.side", "no side", false},
		{`"side": "top"`, `"side": "east"`, ".pictures.badge.turn", "Turn the image", false},
		{`"turn": 1}, "plate"`, `"turn": 4}, "plate"`, ".pictures.badge.turn", "0 to 3", false},
		{`"marks": ["s"]}`, `"marks": ["d"]}`, ".pictures.plate.marks", "No cube", false},
		{`"marks": ["s"]}`, `"marks": ["s", "x"]}`, ".pictures.plate.marks[1]", "not a mark", false},
		{`"side": "south", "marks": ["s"]`, `"side": "top", "marks": ["s", "l"]`, ".pictures.plate.marks[1]", "show 'badge'", false},
		{`"shows": "crest"`, `"image": "none.png"`, ".pictures.badge.image", "no image at", true},
		{`"shows": "crest"`, `"region": [0, 0, 4]`, ".pictures.badge.region", "left, top, width and height", false},
		{`"shows": "crest"`, `"region": [0, 0, 4, 4]`, ".pictures.badge", "cut-pictures", true},
		{`"pictures": {`, `"references": {"views": {"front": {"image": "none.png"}}}, "pictures": {`, ".references.views.front.image", "no image at", true},
		{`"pictures": {`, `"references": {"views": {"left": {"image": "none.png"}}}, "pictures": {`, ".references.views.left", "a front, a side", true},
	} {
		if !strings.Contains(soundLamp, test.from) {
			t.Fatalf("the lamp has no %s", test.from)
		}
		report := read(t, strings.Replace(soundLamp, test.from, test.to, 1), soundSet).Validate()
		list := report.Problems
		if test.warning {
			list = report.Warnings
		}
		found := false
		for _, one := range list {
			found = found || strings.HasSuffix(one.Path, test.path) && strings.Contains(one.Message, test.says)
		}
		if !found {
			t.Errorf("%s -> %s: %+v", test.from, test.to, report)
		}
	}
}

func TestPicturesOnTopAndUnderTheSameCubesGoAlongEachOther(t *testing.T) {
	for _, test := range []struct {
		layers      string
		high        int
		top, under  int
		goes        bool
		description string
	}{
		{`{"rows": ["aa"]}`, 1, 0, 0, true, "as they are"},
		{`{"rows": ["aa"]}`, 1, 1, 3, true, "both turned"},
		{`{"rows": ["aa"]}`, 1, 1, 0, false, "one turned"},
		{`{"times": 2, "rows": ["aa"]}`, 2, 1, 0, true, "on cubes of their own"},
		{`{"rows": ["a."]}, {"rows": ["aa"]}`, 2, 0, 1, false, "on one in common"},
	} {
		tray := fmt.Sprintf(`{"type": "voxel_model", "id": "tray", "surfaces": "set", "size": [2, 1, %d], "legend": {"a": "stone"}, "layers": [%s],
			"pictures": {"over": {"side": "top", "marks": ["a"], "turn": %d}, "foot": {"side": "under", "marks": ["a"], "turn": %d}}}`, test.high, test.layers, test.top, test.under)
		problems := read(t, tray, soundSet).Validate().Problems
		refused := len(problems) == 1 && strings.HasSuffix(problems[0].Path, ".pictures.foot.turn")
		if test.goes && len(problems) != 0 || !test.goes && !refused {
			t.Errorf("%s: %+v", test.description, problems)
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
