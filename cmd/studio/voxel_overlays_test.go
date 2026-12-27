package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

// A file that the prefabs were moved out of is still a list for the page, which looks through it.
func TestProofJobKeepsAnEmptyPrefabFile(t *testing.T) {
	dir := t.TempDir()
	for name, text := range map[string]string{
		"moved.json": `[]`,
		"art.json":   `[{"type": "prefab", "id": "quill", "sprite": "quill_sheet"}]`,
		"desk.json": `[{"type": "voxel_model", "id": "desk", "overlays": [
			{"prefab": "quill", "file": "moved.json"}, {"prefab": "quill", "file": "art.json"}, {"prefab": "quill", "file": "gone.json"}]}]`,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	doc, err := voxelkit.LoadWith(filepath.Join(dir, "desk.json"), voxelkit.Options{Root: dir})
	if err != nil {
		t.Fatal(err)
	}
	var job voxelKitProofJob
	job.addPrefabs(doc, map[string]string{})
	got, err := json.Marshal(job.Prefabs)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"art.json":{"definitions":[{"folder":".","spec":{"id":"quill","sprite":"quill_sheet","type":"prefab"}}]},"moved.json":{"definitions":[]}}`
	if string(got) != want {
		t.Errorf("prefabs %s, not %s", got, want)
	}
}
