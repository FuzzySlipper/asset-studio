package packstore

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestPackStoreAtomicWriteAndConfinement(t *testing.T) {
	root := t.TempDir()
	ps := New(root)

	// Path traversal blocked
	if err := ps.WriteJSON("../escape.json", map[string]int{"a": 1}, nil); err == nil {
		t.Fatalf("expected path escape error")
	}

	// Validator rejection leaves no file written
	if err := ps.WriteJSON("prefabs.json", map[string]int{"bad": 1}, func(any) error {
		return errors.New("invalid schema")
	}); err == nil {
		t.Fatalf("expected validation error")
	}

	// Valid atomic write + round-trip read
	want := map[string]any{"type": "prefab", "id": "brazier"}
	if err := ps.WriteJSON(filepath.Join("defs", "prefabs.json"), want, nil); err != nil {
		t.Fatalf("WriteJSON failed: %v", err)
	}
	var got map[string]any
	if err := ps.ReadJSON(filepath.Join("defs", "prefabs.json"), &got); err != nil {
		t.Fatalf("ReadJSON failed: %v", err)
	}
	if got["id"] != "brazier" {
		t.Fatalf("unexpected doc: %+v", got)
	}

	// Read-only mount refuses writes while permitting reads
	ps.SetReadOnlyPaths([]string{filepath.Join(root, "defs")})
	if err := ps.WriteJSON(filepath.Join("defs", "prefabs.json"), want, nil); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly on write inside readonly mount, got: %v", err)
	}
	var gotAgain map[string]any
	if err := ps.ReadJSON(filepath.Join("defs", "prefabs.json"), &gotAgain); err != nil || gotAgain["id"] != "brazier" {
		t.Fatalf("expected ReadJSON to succeed inside readonly mount, got err=%v doc=%+v", err, gotAgain)
	}
}
