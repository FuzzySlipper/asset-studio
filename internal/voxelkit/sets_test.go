package voxelkit

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const soundTiles = `{"type": "surface_set", "id": "base", "reliefs": {"nicks": {"picture": [".#", "##"]}}, "surfaces": {"stone": {"relief": "nicks"}, "trim": {}}}`

const soundMoss = `{"type": "surface_set", "id": "moss", "extends": "base", "surfaces": {"trim": {}, "oak": {}}}`

const soundCommon = `{"type": "voxel_kit", "id": "common", "surfaces": "base", "resolution": 2, "pieces": {
  "panel": {"rows": ["##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "trim"}]}, "repeat": {"columns": [0, 1], "rows": [0, 1]}},
  "kerb": {"rows": ["#"], "legend": {"#": [{"from": 0, "to": 1}]}},
  "slab": {"rows": ["##", "##"], "legend": {"#": [{"from": 0, "to": 1}]}},
  "frame": {"rows": ["###", "# #"], "legend": {"#": [{"from": 0, "to": 1}]}, "repeat": {"columns": [1, 1], "rows": [1, 1]}}
}, "styles": {"plain": {"panels": [{"piece": "panel"}]}}}`

const soundRuin = `{"type": "voxel_kit", "id": "ruin", "extends": ["common"], "surfaces": "moss", "pieces": {}, "styles": {"hall": {"panels": [{"piece": "panel"}]}},
  "themes": {"crypt": {"name": "Crypt", "tags": ["undead"], "surfaces": {"walls": "stone", "doors": "oak"}, "roles": {"hall": "hall", "passage": "plain"}}}}`

const soundTileset = `{"type": "voxel_tileset", "id": "cellar", "name": "Cellar", "kit": "ruin", "tags": ["damp"], "resolution": 4, "height": 2.5, "door_height": 2, "door_motion": "lift",
  "surfaces": {"wall": "stone", "door": "oak"}, "wall": [{"piece": "panel", "weight": 2}], "floor": "slab", "base": "kerb", "pillar": "panel", "bay": 2,
  "door": {"frame": "frame", "surface": "oak"}, "lamp": {"piece": "slab", "every": 2}}`

const soundThings = `{"type": "prop_set", "id": "things", "name": "Things", "surfaces": "moss", "props": {
  "crate": {"object": "drum", "breakable": true, "on_break": "smash", "tags": ["crypt"], "materials": {"stone": "oak"}, "footprint": [1, 2]},
  "drum": {"mesh": "drum_model", "anchor": "wall", "yaw": "wall", "weight": 0.5, "spacing": 2},
  "bench": {"shapes": [{"min": [0, 0, 0], "max": [1, 1, 1], "surface": "oak"}], "anchor": "corner"}
}}`

func TestSoundThemesTilesetsAndPropSetsHaveNoProblems(t *testing.T) {
	doc := read(t, soundThings, soundTileset, soundRuin, soundCommon, soundMoss, soundTiles, soundModel, soundSet)
	if report := doc.Validate(); len(report.Problems)+len(report.Warnings) != 0 {
		t.Fatalf("%+v", report)
	}
	counts := doc.Count()
	if counts.Themes != 1 || counts.Tilesets != 1 || counts.PropSets != 1 || counts.Props != 3 || counts.Shapes != 1 {
		t.Errorf("counts: %+v", counts)
	}
	whole := doc.Whole(*doc.find(kindKit, "ruin"))
	if pieces, _ := whole["pieces"].(map[string]any); len(pieces) != 4 || resolutionOf(whole) != 2 {
		t.Errorf("the kit has not what it extends: %v", whole)
	}
	if surfaces := doc.surfacesIn(doc.find(kindSet, "moss")); len(surfaces) != 3 {
		t.Errorf("surfaces: %v", surfaces)
	}
}

func TestProblemsOfThemesTilesetsAndPropSets(t *testing.T) {
	all := strings.Join([]string{soundThings, soundTileset, soundRuin, soundCommon, soundMoss, soundTiles, soundModel, soundSet}, ",\n")
	for _, test := range []struct{ from, to, path, says string }{
		{`"passage": "plain"`, `"passage": "plane"`, "$[2].themes.crypt.roles.passage", "'plane' is not a style of this kit, which has hall, plain"},
		{`"doors": "oak"`, `"doors": "elm"`, "$[2].themes.crypt.surfaces.doors", "not a surface of moss"},
		{`["undead"]`, `["Un dead"]`, "$[2].themes.crypt.tags[0]", "not a tag"},
		{`"extends": ["common"]`, `"extends": ["comon"]`, "$[2].extends[0]", "no voxel_kit 'comon'"},
		{`"extends": ["common"]`, `"extends": ["common"], "resolution": 3`, "$[2].extends[0]", "one resolution"},
		{`"extends": "base"`, `"extends": "moss"`, "$[4].extends", "leads back"},
		// Only the two together are wrong.
		{`"extends": ["common"], "surfaces": "moss"`, `"extends": ["common"], "surfaces": "set"`, "$[2].extends", "With what it extends, pieces.panel"},
		{`"resolution": 4`, `"resolution": 3`, "$[1].resolution", "whole multiple"},
		{`"door_height": 2`, `"door_height": 3`, "$[1].door_height", "does not go into walls of 2.5"},
		{`"lift"`, `"fly"`, "$[1].door_motion", "swing, slide, lift, none"},
		{`"floor": "slab"`, `"floor": "kerb"`, "$[1].floor", "2 by 2 cubes, and this piece is 1 by 1"},
		{`"floor": "slab"`, `"floor": []`, "$[1].floor", "one piece at least"},
		{`"weight": 2}]`, `"weight": 0}]`, "$[1].wall[0].weight", "above 0"},
		{`"pillar": "panel"`, `"pillar": "kerb"`, "$[1].pillar", "floor to ceiling"},
		{`"frame": "frame"`, `"frame": "panel"`, "$[1].door.frame", "blank"},
		{`"every": 2`, `"every": 0`, "$[1].lamp.every", "at least 1"},
		{`"kit": "ruin"`, `"surface_set": "moss"`, "$[1].lamp.piece", "names none in \"kit\""},
		{`"wall": "stone", "door"`, `"wall": "stoen", "door"`, "$[1].surfaces.wall", "not a surface of moss"},
		{`"mesh": "drum_model"`, `"mesh": "drum_model", "object": "drum"`, "$[0].props.drum", "object and mesh"},
		{`"mesh": "drum_model", `, ``, "$[0].props.drum", "has none"},
		{`"id": "things"`, `"id": "../things"`, "$[0].id", "not an id"},
		{`"id": "cellar"`, `"id": "Cellar"`, "$[1].id", "not an id"},
		{`"anchor": "wall"`, `"anchor": "roof"`, "$[0].props.drum.anchor", "alcove"},
		{`"footprint": [1, 2]`, `"footprint": [0, 2]`, "$[0].props.crate.footprint", "one cell"},
		{`{"stone": "oak"}`, `{"stone": "elm"}`, "$[0].props.crate.materials.stone", "not a surface of moss"},
		{`"max": [1, 1, 1], "surface": "oak"`, `"max": [1, 1, 1], "surface": "elm"`, "$[0].props.bench.shapes[0].surface", "not a surface"},
	} {
		if strings.Count(all, test.from) != 1 {
			t.Fatalf("%d times %s", strings.Count(all, test.from), test.from)
		}
		report := read(t, strings.Replace(all, test.from, test.to, 1)).Validate()
		found := false
		for _, problem := range report.Problems {
			found = found || problem.Path == test.path && strings.Contains(problem.Message, test.says)
		}
		if !found {
			t.Errorf("%s -> %s: %+v", test.from, test.to, report.Problems)
		}
	}
}

func TestPropsThatDoLessThanTheySay(t *testing.T) {
	for _, test := range []struct{ from, to, path, says string }{
		{`"mesh": "drum_model"`, `"mesh": "drum_model", "breakable": true`, "$[0].props.drum.breakable", "does not break"},
		{`"mesh": "drum_model"`, `"mesh": "durm_model"`, "$[0].props.drum.mesh", "no model"},
		{`"breakable": true, `, ``, "$[0].props.crate.on_break", "never happens"},
		{`"mesh": "drum_model"`, `"mesh": "drum_model", "light": {}`, "$[0].props.drum.light", "props of shapes"},
	} {
		report := read(t, strings.Replace(soundThings, test.from, test.to, 1), soundMoss, soundTiles, soundModel, soundSet).Validate()
		if len(report.Problems) != 0 || len(report.Warnings) != 1 || report.Warnings[0].Path != test.path || !strings.Contains(report.Warnings[0].Message, test.says) {
			t.Errorf("%s -> %s: %+v", test.from, test.to, report)
		}
	}
}

func TestWhatOneExtendsMayLeadFromFileToFile(t *testing.T) {
	dir := t.TempDir()
	// Each is in a file before the one that leads to it.
	for name, text := range map[string]string{
		"a.json": soundTiles, "b.json": soundMoss, "c.json": soundCommon, "d.json": soundRuin, "tiles.json": soundTileset,
		"unused.json": `{"type": "voxel_kit", "id": "other"}`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	doc, err := Load(filepath.Join(dir, "tiles.json"))
	if err != nil {
		t.Fatal(err)
	}
	if report := doc.Validate(); len(report.Problems)+len(report.Warnings) != 0 {
		t.Errorf("%+v", report)
	}
	if len(doc.Files) != 5 || len(doc.Kits) != 0 {
		t.Errorf("%d files, %d kits", len(doc.Files), len(doc.Kits))
	}
}
