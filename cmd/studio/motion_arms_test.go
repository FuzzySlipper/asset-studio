package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeArmsRecipe(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "arms.json")
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestArmsSetGoesOverTheBaseBody(t *testing.T) {
	recipe, err := readArmsRecipe(writeArmsRecipe(t, `{"schema": "first-person-arms/1", "skeleton": "coat",
		"base": {"quality": "medium", "params": {"body.muscle": 0.5, "outfit.armor": "none"}},
		"sets": {"coat": {}, "mail": {"params": {"outfit.armor": "mail"}, "wardrobe": {"top": "hauberk"}}}}`))
	if err != nil {
		t.Fatal(err)
	}
	mail := recipe.body("mail")
	params := mail["params"].(map[string]any)
	if mail["quality"] != "medium" || params["body.muscle"] != 0.5 || params["outfit.armor"] != "mail" {
		t.Fatalf("mail = %v", mail)
	}
	if mail["wardrobe"].(map[string]any)["top"] != "hauberk" {
		t.Fatalf("mail wardrobe = %v", mail["wardrobe"])
	}
	if got := recipe.body("coat")["params"].(map[string]any)["outfit.armor"]; got != "none" {
		t.Fatalf("mail changed the coat: armor is %v", got)
	}
}

func TestArmsRecipeRefusesWhatItCannotBuild(t *testing.T) {
	for _, c := range []struct{ body, says string }{
		{`{"schema": "first-person-arms/2", "skeleton": "coat", "sets": {"coat": {}}}`, "schema"},
		{`{"schema": "first-person-arms/1", "skeleton": "cloak", "sets": {"coat": {}}}`, "not one of its sets"},
		{`{"schema": "first-person-arms/1", "skeleton": "coat", "eye": [0, 1.6], "sets": {"coat": {}}}`, "three numbers"},
		{`{"schema": "first-person-arms/1", "skeleton": "coat", "stance": "nobody.glb", "sets": {"coat": {}}}`, "stance"},
	} {
		if _, err := readArmsRecipe(writeArmsRecipe(t, c.body)); err == nil || !strings.Contains(err.Error(), c.says) {
			t.Fatalf("%s: %v", c.body, err)
		}
	}
}

func TestArmsStanceStartsAtTheRecipe(t *testing.T) {
	path := writeArmsRecipe(t, `{"schema": "first-person-arms/1", "skeleton": "coat", "stance": "stance.glb", "sets": {"coat": {}}}`)
	stance := filepath.Join(filepath.Dir(path), "stance.glb")
	if err := os.WriteFile(stance, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	recipe, err := readArmsRecipe(path)
	if err != nil || recipe.Stance != stance {
		t.Fatalf("stance = %q, %v", recipe.Stance, err)
	}
}
