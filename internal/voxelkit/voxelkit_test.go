package voxelkit

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const soundKit = `{
  "type": "voxel_kit", "id": "kit", "surfaces": "art:set", "resolution": 4,
  "materials": {"trim": "iron"},
  "pieces": {
    "kerb": {"rows": ["##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "trim"}]}},
    "rib": {"rows": ["#", "#", "#"], "legend": {"#": [{"from": 0, "to": 1, "surface": "main"}]}, "repeat": {"rows": [1, 1]}},
    "plate": {"rows": ["###", "#.#", "###"], "legend": {"#": [{"from": 0, "to": 1, "surface": "trim"}], ".": [{"from": -1, "to": 0}]},
      "repeat": {"columns": [1, 1], "rows": [1, 1]}, "size": [5, 5], "light": {"at": [1, 1]}},
    "frame": {"rows": ["###", "# #", "# #"], "legend": {"#": [{"from": 0, "to": 1, "surface": "trim"}]}, "repeat": {"columns": [1, 1], "rows": [1, 1]}},
    "tile": {"rows": ["####", "####", "####", "####"], "legend": {"#": [{"from": 0, "to": 1, "surface": "stone"}]}}
  },
  "styles": {
    "hall": {
      "bands": [{"id": "kerb", "piece": "kerb"}],
      "bay": 2, "rib": "rib", "panels": [{"piece": "plate", "weight": 2, "over": "kerb"}], "panel_width": 3,
      "inserts": [{"piece": "plate", "every": 3, "stand": "top"}],
      "doorway": {"frame": "frame"},
      "floor": {"rows": ["t "], "tiles": {"t": [{"piece": "tile"}]}}
    }
  }
}`

const soundSet = `{
  "type": "surface_set", "id": "set",
  "reliefs": {"plate": {"picture": ["####", "#..#", "####"], "border": 1, "wear": 0.5}},
  "surfaces": {
    "stone": {"texture": "wall", "relief": "plate", "worn": "stone_worn"},
    "stone_worn": {"relief": {"picture": ["####", "#..#", "####"], "border": 1, "wear": 0.5}},
    "iron": {}
  }
}`

func read(t *testing.T, texts ...string) *Document {
	t.Helper()
	dir := t.TempDir()
	doc, err := Read(File{Path: filepath.Join(dir, "main.json"), Text: []byte("[" + strings.Join(texts, ",") + "]")})
	if err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestSoundDefinitionsHaveNoProblems(t *testing.T) {
	report := read(t, soundKit, soundSet).Validate()
	if len(report.Problems) != 0 {
		t.Errorf("problems: %+v", report.Problems)
	}
	// The set gives the worn stone a relief of its own that is equal, but as an object, which is not the same words.
	for _, warning := range report.Warnings {
		t.Errorf("warning: %+v", warning)
	}
}

func TestProblemsAreFoundWhereTheyAre(t *testing.T) {
	cases := []struct {
		name     string
		old, new string
		path     string
		says     string
	}{
		{"border too wide", `["####", "#..#", "####"], "border": 1, "wear": 0.5}},
  "surfaces"`, `["####"], "border": 9}},
  "surfaces"`, "$[1].reliefs.plate.border", "0 to 8"},
		{"border in parts", `["####", "#..#", "####"], "border": 1, "wear": 0.5}},
  "surfaces"`, `["####"], "border": 1.5}},
  "surfaces"`, "$[1].reliefs.plate.border", "whole number"},
		{"wear above 1", `["####", "#..#", "####"], "border": 1, "wear": 0.5}},
  "surfaces"`, `["####"], "wear": 1.5}},
  "surfaces"`, "$[1].reliefs.plate.wear", "0 (crisp) to 1"},
		{"blank picture", `{"plate": {"picture": ["####", "#..#", "####"]`, `{"plate": {"picture": ["", "  "]`, "$[1].reliefs.plate.picture", "at least one row"},
		{"no picture", `{"plate": {"picture": ["####", "#..#", "####"], `, `{"plate": {`, "$[1].reliefs.plate", "missing"},
		{"unknown relief", `"relief": "plate"`, `"relief": "plates"`, "$[1].surfaces.stone.relief", "defines plate"},
		{"relief of its own", `"stone_worn": {"relief": {"picture": ["####", "#..#", "####"]`, `"stone_worn": {"relief": {"picture": []`, "$[1].surfaces.stone_worn.relief.picture", "at least one row"},
		{"unknown worn", `"worn": "stone_worn"`, `"worn": "gone"`, "$[1].surfaces.stone.worn", "'gone'"},
		{"resolution", `"resolution": 4`, `"resolution": 0`, "$[0].resolution", "at least 1"},
		{"ragged piece", `["##"]`, `["##", "#"]`, "$[0].pieces.kerb.rows[1]", "as long as its first, 2; this one is 1"},
		{"unknown mark", `["##"]`, `["#x"]`, "$[0].pieces.kerb.rows[0]", "'x'"},
		{"long mark", `{"#": [{"from": 0, "to": 1, "surface": "main"}]}`, `{"#": [{"from": 0, "to": 1, "surface": "main"}], "ab": []}`, "$[0].pieces.rib.legend['ab']", "one character"},
		{"layer upside down", `{"from": -1, "to": 0}`, `{"from": 0, "to": 0}`, "$[0].pieces.plate.legend['.'][0]", "isn't below"},
		{"unknown surface", `"surface": "stone"`, `"surface": "ston"`, "$[0].pieces.tile.legend['#'][0].surface", "'ston'"},
		{"repeat outside", `"repeat": {"rows": [1, 1]}}`, `"repeat": {"rows": [1, 3]}}`, "$[0].pieces.rib.repeat.rows", "0 to 2"},
		{"size without repeat", `"rows": ["##"],`, `"rows": ["##"], "size": [4, 1],`, "$[0].pieces.kerb.size[0]", "repeat.columns"},
		{"light outside", `"light": {"at": [1, 1]}`, `"light": {"at": [3, 1]}`, "$[0].pieces.plate.light.at", "outside"},
		{"unknown piece", `"rib": "rib"`, `"rib": "ribs"`, "$[0].styles.hall.rib", "'ribs'"},
		{"rib that does not grow", `"rib": "rib"`, `"rib": "kerb"`, "$[0].styles.hall.rib", "floor to ceiling"},
		{"panel that does not grow", `"panels": [{"piece": "plate"`, `"panels": [{"piece": "rib"`, "$[0].styles.hall.panels[0].piece", "both columns and rows"},
		{"no weight", `"weight": 2`, `"weight": 0`, "$[0].styles.hall.panels[0].weight", "above 0"},
		{"unknown band", `"over": "kerb"`, `"over": "belt"`, "$[0].styles.hall.panels[0].over", "'belt'"},
		{"band twice", `[{"id": "kerb", "piece": "kerb"}]`, `[{"id": "kerb", "piece": "kerb"}, {"id": "kerb", "piece": "kerb"}]`, "$[0].styles.hall.bands[1].id", "Another band"},
		{"panel width", `"panel_width": 3`, `"panel_width": 0`, "$[0].styles.hall.panel_width", "at least 1"},
		{"insert never", `"every": 3`, `"every": 0`, "$[0].styles.hall.inserts[0].every", "above 0"},
		{"insert too wide", `"bay": 2`, `"bay": 0.4`, "$[0].styles.hall.inserts[0].piece", "wider"},
		{"insert stands nowhere", `"stand": "top"`, `"stand": "left"`, "$[0].styles.hall.inserts[0].stand", "'left'"},
		{"frame in its opening", `["###", "# #", "# #"]`, `["###", "# #", "###"]`, "$[0].styles.hall.doorway.frame", "opening itself"},
		{"tile of another size", `[{"piece": "tile"}]`, `[{"piece": "kerb"}]`, "$[0].styles.hall.floor.tiles['t'][0].piece", "4 by 4"},
		{"unknown tile", `"rows": ["t "]`, `"rows": ["tu"]`, "$[0].styles.hall.floor.rows[0]", "'u'"},
		{"unknown material", `{"trim": "iron"}`, `{"trim": "irn"}`, "$[0].materials.trim", "'irn'"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			text := soundKit + "," + soundSet
			if strings.Count(text, c.old) != 1 {
				t.Fatalf("%q is there %d times", c.old, strings.Count(text, c.old))
			}
			report := read(t, strings.Replace(text, c.old, c.new, 1)).Validate()
			for _, problem := range report.Problems {
				if problem.Path == c.path && strings.Contains(problem.Message, c.says) {
					return
				}
			}
			t.Errorf("no problem at %s that says %q in %+v", c.path, c.says, report.Problems)
		})
	}
}

func TestWarnings(t *testing.T) {
	report := read(t, `{"type": "surface_set", "id": "set", "reliefs": {
		"spare": {"picture": ["###", "#.#", "###"]},
		"ragged": {"picture": ["###", "#."], "border": 4},
		"whole": {"picture": ["##"]}, "gone": {"picture": [".."]}
	}, "surfaces": {
		"a": {"relief": "ragged", "worn": "b"}, "b": {"relief": "whole"}, "c": {"relief": "gone"}
	}}`).Validate()
	if len(report.Problems) != 0 {
		t.Fatalf("problems: %+v", report.Problems)
	}
	got := map[string]int{}
	for _, warning := range report.Warnings {
		got[warning.Path]++
	}
	want := map[string]int{
		"$[0].reliefs.spare": 1, "$[0].reliefs.ragged.picture": 1, "$[0].reliefs.ragged.border": 1,
		"$[0].reliefs.whole.picture": 1, "$[0].reliefs.gone.picture": 1, "$[0].surfaces.a.worn": 1,
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

func TestATintOverADarkTextureIsWarnedOf(t *testing.T) {
	dir := t.TempDir()
	paint := func(name string, c color.NRGBA) {
		img := image.NewNRGBA(image.Rect(0, 0, 8, 8))
		for i := range 64 {
			img.SetNRGBA(i%8, i/8, c)
		}
		file, err := os.Create(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if err := errors.Join(png.Encode(file, img), file.Close()); err != nil {
			t.Fatal(err)
		}
	}
	paint("wood.png", color.NRGBA{40, 24, 14, 255})
	paint("grey.png", color.NRGBA{224, 224, 224, 255})
	paint("blue.png", color.NRGBA{40, 60, 220, 255})
	path := filepath.Join(dir, "set.json")
	text := `[{"type": "asset", "id": "wood", "file": "wood.png"}, {"type": "asset", "id": "grey", "file": "grey.png"}, {"type": "asset", "id": "blue", "file": "blue.png"},
		{"type": "surface_set", "id": "set", "surfaces": {
			"gold": {"texture": "wood", "color": "#f0c040"}, "brass": {"texture": "blue", "color": "#f0c040"}, "good": {"texture": "grey", "color": "#f0c040"},
			"plain": {"texture": "wood"}, "lit": {"texture": "wood", "color": "#f0c040", "glow": "#f0c040"}, "dim": {"texture": "wood", "color": "#403010"}
		}}]`
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
	doc, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	report := doc.Validate()
	got := map[string]string{}
	for _, one := range report.Warnings {
		got[one.Path] = one.Message
	}
	if len(got) != 2 || !strings.Contains(got["$[3].surfaces.gold.color"], "dark") || !strings.Contains(got["$[3].surfaces.brass.color"], "strongly coloured") {
		t.Errorf("%+v", report)
	}
}

func TestReferencesOfPiecesAreInAFileOfTheirOwn(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "kit.json")
	for name, text := range map[string]string{
		"kit.json": "[" + soundKit + "," + soundSet + "]", "art.png": "not read here",
		"kit.voxelrefs": `{"type": "voxel_references", "pieces": {"kit/one": {"views": {"front": {"image": "art.png", "region": [1, 2, 3, 4], "flip": true}, "side": {"image": "gone.png"}}}}}`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	doc, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if last := doc.Files[len(doc.Files)-1]; last.Path != ReferencesFile(path) || last.New {
		t.Errorf("last file: %+v", last)
	}
	want := map[string]Reference{"front": {Path: filepath.Join(dir, "art.png"), Region: []int{1, 2, 3, 4}, Flip: true}}
	if got := doc.ReferencesOf("", "kit/one"); !reflect.DeepEqual(got, want) {
		t.Errorf("%+v", got)
	}
	if got := doc.Images(); len(got) != 1 || got["art.png"] == "" {
		t.Errorf("images: %v", got)
	}
	if report := doc.Validate(); len(report.Problems) != 0 {
		t.Errorf("%+v", report.Problems)
	}
}

func TestTheSetOfAKitMayBeInAFileBesideIt(t *testing.T) {
	dir := t.TempDir()
	write := func(name, text string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	kit := write("kit.json", soundKit) // a single definition, not a list
	write("surfaces.json", "["+soundSet+"]")
	write("other.json", `[{"type": "surface_set", "id": "other", "surfaces": {}}]`)
	write("assets.json", `[{"type": "asset", "id": "wall", "file": "textures/wall.png", "sampling": "nearest"}]`)
	write("broken.json", `{`)

	doc, err := Load(kit)
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Files) != 3 || filepath.Base(doc.Files[1].Path) != "surfaces.json" || !doc.Files[2].New {
		t.Fatalf("files: %v", len(doc.Files))
	}
	if want := (Texture{Path: filepath.Join(dir, "textures", "wall.png"), Nearest: true}); doc.Textures["wall"] != want {
		t.Errorf("textures: %+v", doc.Textures)
	}
	report := doc.Validate()
	if len(report.Problems) != 0 {
		t.Errorf("problems: %+v", report.Problems)
	}
	if len(report.Warnings) != 1 || !strings.Contains(report.Warnings[0].Message, "wall.png") {
		t.Errorf("warnings: %+v", report.Warnings)
	}
	if got := doc.Count(); got != (Counts{Kits: 1, Pieces: 5, Styles: 1, Sets: 1, Surfaces: 3, Reliefs: 1}) {
		t.Errorf("counts: %+v", got)
	}

	changed := File{Path: doc.Files[1].Path, Text: []byte(strings.Replace(soundSet, `"iron": {}`, `"steel": {}`, 1))}
	doc, err = Read(doc.Files[0], changed)
	if err != nil {
		t.Fatal(err)
	}
	if report := doc.Validate(); len(report.Problems) != 1 || report.Problems[0].Path != "$.materials.trim" {
		t.Errorf("the text given for a file beside it is not the one read: %+v", report.Problems)
	}
}

func TestASetThatIsNotThere(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "kit.json")
	validate := func(reference string) Report {
		t.Helper()
		text := "[" + strings.Replace(soundKit, `"art:set"`, `"`+reference+`"`, 1) + "," + soundSet + "]"
		doc, err := Read(File{Path: path, Text: []byte(text)})
		if err != nil {
			t.Fatal(err)
		}
		return doc.Validate()
	}
	check := func(when, reference string, problems, warnings int) {
		t.Helper()
		report := validate(reference)
		if len(report.Problems) != problems || len(report.Warnings) != warnings {
			t.Errorf("%s, %s: %+v", when, reference, report)
			return
		}
		for _, found := range append(report.Problems, report.Warnings...) {
			if found.Path != "$[0].surfaces" || !strings.Contains(found.Message, "'"+reference+"'") {
				t.Errorf("%s, %s: %+v", when, reference, found)
			}
		}
	}
	check("no module", "set", 0, 0)
	check("no module", "sett", 1, 0)     // the game would refuse it
	check("no module", "art:sett", 0, 1) // it may well be there, out of sight

	if err := os.WriteFile(filepath.Join(dir, "module.json"), []byte(`{"format": 1, "id": "art"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	check("module art", "art:set", 0, 0)
	check("module art", "art:sett", 1, 0)
	check("module art", "stone-art:sett", 0, 1)
}

func TestFilesThatAreNoKit(t *testing.T) {
	for text, says := range map[string]string{`{`: "EOF", `[] []`: "after the end", `[{"type": "asset"}]`: "no voxel_kit"} {
		if _, err := Read(File{Path: filepath.Join(t.TempDir(), "x.json"), Text: []byte(text)}); err == nil || !strings.Contains(err.Error(), says) {
			t.Errorf("%s: %v", text, err)
		}
	}
}

// The lab makes pictures of the same images in the browser, and is held to the same file.
func TestImportMakesTheSamePictureAsTheLab(t *testing.T) {
	raw, err := os.ReadFile("../../packages/editor-voxel-kit/test/fixtures/import-relief.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name          string
		Pixels        []string
		Width, Height int
		Threshold     float64
		Invert        bool
		Picture       []string
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			img := image.NewNRGBA(image.Rect(0, 0, len(c.Pixels[0])/8, len(c.Pixels)))
			for y, row := range c.Pixels {
				part, err := hex.DecodeString(row)
				if err != nil {
					t.Fatal(err)
				}
				copy(img.Pix[y*img.Stride:], part)
			}
			path := filepath.Join(t.TempDir(), "mask.png")
			file, err := os.Create(path)
			if err != nil {
				t.Fatal(err)
			}
			if err := png.Encode(file, img); err != nil {
				t.Fatal(err)
			}
			_ = file.Close()
			got, err := ImportPNG(path, ImportOptions{Width: c.Width, Height: c.Height, Threshold: c.Threshold, Invert: c.Invert})
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, c.Picture) {
				t.Errorf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(c.Picture, "\n"))
			}
		})
	}
}

func TestImportRefusesWhatItCannotMake(t *testing.T) {
	img := image.NewGray(image.Rect(3, 3, 5, 5)) // a corner that is not 0, 0
	img.SetGray(3, 3, color.Gray{Y: 255})
	rows, err := ImportImage(img, ImportOptions{Width: 2, Height: 2, Threshold: 0.5})
	if err != nil || !reflect.DeepEqual(rows, []string{"#.", ".."}) {
		t.Errorf("%v, %v", rows, err)
	}
	for _, options := range []ImportOptions{{Width: 0, Height: 4}, {Width: 4, Height: MaxPicture + 1}, {Width: 4, Height: 4, Threshold: 1.5}} {
		if _, err := ImportImage(img, options); err == nil {
			t.Errorf("%+v was taken", options)
		}
	}
	if _, err := ImportPNG("voxelkit_test.go", ImportOptions{Width: 4, Height: 4}); err == nil {
		t.Error("a file that is no image was taken")
	}
}

func TestSnippetIsAnEntryOfASet(t *testing.T) {
	relief := Relief{Picture: []string{"####", "#..#"}, Border: 4, Wear: 0.25}
	var reliefs map[string]Relief
	if err := json.Unmarshal([]byte("{"+relief.Snippet("plate")+"}"), &reliefs); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(reliefs, map[string]Relief{"plate": relief}) {
		t.Errorf("got %+v", reliefs)
	}
	if warnings := relief.Warnings(); len(warnings) != 1 || !strings.Contains(warnings[0], "room for a border of 0") {
		t.Errorf("warnings: %q", warnings)
	}
	for name, want := range map[string]string{"Bolted Plate-2": "bolted_plate_2", "__x": "x", "??": "relief"} {
		if got := ReliefID(name); got != want {
			t.Errorf("%q gives %q, not %q", name, got, want)
		}
	}
}

func TestSurfaceSetTonesMetalnessParity(t *testing.T) {
	// Surfaces setting metalness or glow_strength without "tones" must fail validation (matching tales module validate).
	bad := read(t, `{"type": "surface_set", "id": "w7", "surfaces": {
		"window_glass": {"color": "#88aacc", "roughness": 0.2, "metalness": 0.15},
		"potion_cyan": {"color": "#40ffff", "glow": "#40ffff", "glow_strength": 1.8},
		"bad_rough": {"roughness": 1.4},
		"bad_color": {"color": "not_hex"},
		"bad_tones": {"metalness": 0.2, "tones": {"cube": -0.5, "odd_share": 2, "patch_size": [0, 1], "dark": "xyz"}}
	}}`).Validate()
	expectProblem := func(path, substr string) {
		t.Helper()
		for _, p := range bad.Problems {
			if p.Path == path && strings.Contains(p.Message, substr) {
				return
			}
		}
		t.Errorf("expected problem at %s containing %q; got %+v", path, substr, bad.Problems)
	}
	expectProblem("$[0].surfaces.window_glass.metalness", `Only a surface with "tones" reads "metalness"`)
	expectProblem("$[0].surfaces.potion_cyan.glow_strength", `Only a surface with "tones" reads "glow_strength". Add "tones": {}, or remove it.`)
	expectProblem("$[0].surfaces.bad_rough.roughness", "0 to 1")
	expectProblem("$[0].surfaces.bad_color.color", "#rgb or #rrggbb")
	expectProblem("$[0].surfaces.bad_tones.tones.cube", "0 or more")
	expectProblem("$[0].surfaces.bad_tones.tones.odd_share", "0 to 1")
	expectProblem("$[0].surfaces.bad_tones.tones.patch_size", "[1, 1]")
	expectProblem("$[0].surfaces.bad_tones.tones.dark", "#rgb or #rrggbb")

	// Surfaces setting metalness or glow_strength WITH "tones": {} are valid.
	good := read(t, `{"type": "surface_set", "id": "w7", "surfaces": {
		"window_glass": {"color": "#88aacc", "roughness": 0.2, "metalness": 0.15, "tones": {}},
		"potion_cyan": {"color": "#40ffff", "glow": "#40ffff", "glow_strength": 1.8, "tones": {}}
	}}`).Validate()
	if len(good.Problems) != 0 || len(good.Warnings) != 0 {
		t.Fatalf("expected valid tones+metalness/glow_strength surfaces, got problems=%+v warnings=%+v", good.Problems, good.Warnings)
	}
}
