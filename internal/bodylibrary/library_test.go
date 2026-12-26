package bodylibrary

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func openGame(t *testing.T, dir string) *Library {
	t.Helper()
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	lib, err := Open(root, dir)
	if err != nil {
		t.Fatal(err)
	}
	return lib
}

func TestApprovalSetIsExplicitAndLocal(t *testing.T) {
	a, b := t.TempDir(), t.TempDir()
	lib := openGame(t, a)
	list := lib.List(false)
	if !list.Inherited || len(list.Approved) != 162 || len(lib.Frames) != 18 {
		t.Fatal("expected 18 frames and all 162 presets")
	}
	if _, err := os.Stat(lib.File); !os.IsNotExist(err) {
		t.Fatal("listing wrote a project file")
	}
	first30 := slices.Clone(list.Approved[:30])
	if err := lib.Change("select", first30); err != nil {
		t.Fatal(err)
	}
	lib = openGame(t, a)
	if got := lib.List(false); got.Inherited || !slices.Equal(got.Approved, first30) || len(got.Bodies) != 30 {
		t.Fatal("selection didn't survive reopen")
	}
	if err := lib.Change("select", []string{first30[0], "typo"}); err == nil {
		t.Fatal("a typo would silently drop approved bodies")
	}
	if got := openGame(t, a).List(false); len(got.Approved) != 30 {
		t.Fatal("bad edit changed prior selection")
	}
	if err := lib.Change("remove", first30); err != nil {
		t.Fatal(err)
	}
	if got := openGame(t, a).List(false); got.Inherited || got.Approved == nil || len(got.Bodies) != 0 {
		t.Fatal("empty selection reverted to defaults")
	}
	if got := openGame(t, b).List(false); !got.Inherited || len(got.Bodies) != 162 {
		t.Fatal("editing one game changed another")
	}
}

func TestCustomBodyRoundTripAndRestoration(t *testing.T) {
	game := t.TempDir()
	lib := openGame(t, game)
	if err := lib.Change("select", nil); err != nil {
		t.Fatal(err)
	}
	save := SaveRequest{Key: "dockhand", Name: "Dock hand", From: "m_med_nrw-heavy", Recipe: Recipe{"support": 0.4, "gravity": false}}
	b, err := lib.Save(save)
	if err != nil {
		t.Fatal(err)
	}
	if b.Frame != "m_med_nrw" || b.Recipe["litres"] != 4.0 || b.Recipe["support"] != 0.4 || b.Recipe["gravity"] != false {
		t.Fatal("incomplete preset snapshot")
	}
	if _, err := lib.Save(save); err == nil {
		t.Fatal("duplicate key would replace an existing body")
	}
	if _, err := lib.Save(SaveRequest{Key: save.From, Replace: true}); err == nil {
		t.Fatal("overwrote shared preset")
	}
	if _, err := lib.Save(SaveRequest{Key: "bad", From: b.Key, Recipe: Recipe{"quads": 1.7}}); err == nil {
		t.Fatal("accepted a value the viewer cannot display")
	}
	if err := lib.Change("remove", []string{b.Key}); err != nil {
		t.Fatal(err)
	}
	lib = openGame(t, game)
	if len(lib.List(false).Bodies) != 0 || len(lib.List(true).Bodies) != 163 {
		t.Fatal("removal should preserve the editable definition")
	}
	if err := lib.Change("add", []string{b.Key, b.Key}); err != nil {
		t.Fatal(err)
	}
	edited, err := lib.Save(SaveRequest{Key: b.Key, Replace: true, Recipe: Recipe{"glutes": 0.4}})
	if err != nil {
		t.Fatal(err)
	}
	if edited.Name != b.Name || edited.Recipe["support"] != 0.4 || len(openGame(t, game).List(false).Bodies) != 1 {
		t.Fatal("replace duplicated or reset the custom body")
	}
}

func TestEmptyExportRetiresOwnedMeshes(t *testing.T) {
	lib := openGame(t, t.TempDir())
	if err := lib.Change("select", nil); err != nil {
		t.Fatal(err)
	}
	out := t.TempDir()
	for file, content := range map[string]string{
		"index.json": `{"format":"parahuman-body-library/1","bodies":[{"key":"old","mesh":"old.glb"}]}`,
		"old.glb":    "library asset", "hero.glb": "unrelated"} {
		if err := os.WriteFile(filepath.Join(out, file), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := lib.Export(t.Context(), out); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(out, "old.glb")); !os.IsNotExist(err) {
		t.Fatal("stale body left on disk")
	}
	if raw, _ := os.ReadFile(filepath.Join(out, "hero.glb")); string(raw) != "unrelated" {
		t.Fatal("removed an independent asset")
	}
	raw, err := os.ReadFile(filepath.Join(out, "index.json"))
	var index Index
	if err != nil || json.Unmarshal(raw, &index) != nil || index.Bodies == nil || len(index.Bodies) != 0 {
		t.Fatal("expected a valid empty library")
	}
}

func TestShapeTemplatesAreOptInAndSaveTheirValues(t *testing.T) {
	game := t.TempDir()
	l := openGame(t, game)
	if len(l.List(true).Bodies) != 162 {
		t.Fatal("shape templates must not add approved defaults")
	}
	if err := l.Change("select", nil); err != nil {
		t.Fatal(err)
	}
	for _, choice := range []struct{ key, frame, template, control string }{
		{"champion", "m_tal_nrw", "Titan", "shoulderSpan"},
		{"rider", "f_med_unw", "Hourglass", "hipSpan"},
		{"tailor", "f_med_unw", "Corset", "waistCinch"},
	} {
		b, err := l.Save(SaveRequest{Key: choice.key, Frame: choice.frame, Template: choice.template, Recipe: Recipe{"bustLift": .45}})
		if err != nil {
			t.Fatal(err)
		}
		saved, err := openGame(t, game).Lookup(b.Key)
		if err != nil || saved.Recipe["bustLift"] != .45 || saved.Recipe[choice.control].(float64) < .8 {
			t.Fatalf("lost template or individual override: %+v, %v", saved, err)
		}
		if saved.Recipe["hipFat"] != 0.0 || saved.Recipe["litres"] != 0.0 || saved.Recipe["chestFat"] != 0.0 {
			t.Fatal("variation should not require added fat")
		}
	}
	if got := openGame(t, game).List(false).Approved; !slices.Equal(got, []string{"champion", "rider", "tailor"}) {
		t.Fatal(got)
	}
	if _, err := l.Save(SaveRequest{Key: "oops", Frame: "f_med_unw", Template: "typo"}); err == nil {
		t.Fatal("unknown template silently produced an original")
	}
	if _, err := l.Save(SaveRequest{Key: "oops", Frame: "f_med_unw", Recipe: Recipe{"hipSpan": 1.1}}); err == nil {
		t.Fatal("saved a shape outside the slider range")
	}
}

func TestEarlierBodyRecipesKeepTheirShapeAndApproval(t *testing.T) {
	dir := t.TempDir()
	l := openGame(t, dir)
	b, err := l.Lookup("m_med_nrw-power")
	if err != nil {
		t.Fatal(err)
	}
	b.Key = "original-guard"
	b.Custom = true
	controls := []string{"shoulderSpan", "upperMass", "hipSpan", "bust", "bustSupport", "bustLift", "waistCinch"}
	for _, k := range controls {
		delete(b.Recipe, k)
	}
	delete(b.Recipe, "bustGravity")
	delete(b.Recipe, "bustPattern")
	delete(b.Recipe, "bustProjection")
	delete(b.Recipe, "bustDrape")
	doc := project{Schema: schema, Approved: []string{b.Key}, Custom: []Body{b}}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(l.File, raw, 0644); err != nil {
		t.Fatal(err)
	}
	bodies := openGame(t, dir).List(false).Bodies
	if len(bodies) != 1 || bodies[0].Key != b.Key || bodies[0].Recipe["deltoid"] != b.Recipe["deltoid"] {
		t.Fatal("earlier approval or muscle settings changed")
	}
	for _, k := range controls {
		if bodies[0].Recipe[k] != 0.0 {
			t.Fatalf("%s must default to zero", k)
		}
	}
	if got, _ := os.ReadFile(l.File); string(got) != string(raw) {
		t.Fatal("opening the file rewrote the project")
	}
	if bodies[0].Recipe["bustGravity"] != true || bodies[0].Recipe["bustPattern"] != "natural" {
		t.Fatal("missing defaults for a legacy recipe")
	}
	if bodies[0].Recipe["bustProjection"] != .35 || bodies[0].Recipe["bustDrape"] != .75 {
		t.Fatal("legacy bodies should inherit the same tissue settings as the editor")
	}
}

func TestBustAndAbdomenSettingsRoundTripIndependently(t *testing.T) {
	dir := t.TempDir()
	l := openGame(t, dir)
	edits := Recipe{
		"bust": 2.0, "bustProjection": .2, "bustDrape": .95, "bustPattern": "wide", "bustSupport": .35, "bustLift": .45, "bustGravity": false,
		"litres": 1.4, "pattern": "flanks", "support": .65, "gravity": true,
	}
	_, err := l.Save(SaveRequest{Key: "fitted", Frame: "f_med_unw", Template: "Corset", Recipe: edits})
	if err != nil {
		t.Fatal(err)
	}
	saved, err := openGame(t, dir).Lookup("fitted")
	if err != nil {
		t.Fatal(err)
	}
	for key, value := range edits {
		if saved.Recipe[key] != value {
			t.Fatalf("%s changed from %v to %v", key, value, saved.Recipe[key])
		}
	}
	for field, value := range (Recipe{"bust": 2.1, "bustProjection": 1.1, "bustDrape": -.1, "bustPattern": "flanks", "bustSupport": 1.1, "bustGravity": "off"}) {
		if _, err := l.Save(SaveRequest{Key: "fitted", Replace: true, Recipe: Recipe{field: value}}); err == nil {
			t.Fatalf("accepted %s=%v, which the viewer cannot display", field, value)
		}
	}
}
