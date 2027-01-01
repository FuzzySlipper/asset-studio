package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestHoldsAuthoredJSON(t *testing.T) {
	dir := t.TempDir()
	for name, c := range map[string]struct {
		body string
		want bool
	}{
		"rig.json":     {`{"schema":"asset-studio.weapon-rig/1"}`, true},
		"sidecar.json": {`{"ok":true,"out":"rig.png"}`, false},
		"broken.json":  {`{`, false},
	} {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(c.body), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := holdsAuthoredJSON(p); got != c.want {
			t.Errorf("%s: got %v, want %v", name, got, c.want)
		}
	}
	if holdsAuthoredJSON(filepath.Join(dir, "missing.json")) {
		t.Error("a missing file is not authored")
	}
}
