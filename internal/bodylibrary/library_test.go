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
