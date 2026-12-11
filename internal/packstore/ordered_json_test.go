package packstore

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDetectJSONC(t *testing.T) {
	if !DetectJSONC([]byte("// leading comment\n{\"a\": 1}\n")) {
		t.Fatal("expected // comment to be detected as JSONC")
	}
	if !DetectJSONC([]byte("{\n  /* block */ \"a\": 1\n}\n")) {
		t.Fatal("expected /* comment to be detected as JSONC")
	}
	if DetectJSONC([]byte("{\"url\": \"https://example.com/a/*b*/\", \"note\": \"foo // bar\"}\n")) {
		t.Fatal("strings containing // or /* must not trigger JSONC detection")
	}
}

func TestByteStableOrderedJSONRoundTrip1SpaceAnd2Space(t *testing.T) {
	// 1-space indent, non-alphabetical key order, $comment header, float with trailing .0, and < > & characters
	oneSpace := "{\n \"$comment\": \"Task #10567 & <test>\",\n \"z_first\": 1.0,\n \"a_second\": [\n  {\n   \"id\": \"wolf\",\n   \"speedMetres\": 4.50\n  },\n  {\n   \"id\": \"bear\",\n   \"speedMetres\": 3.0\n  }\n ],\n \"emptyArr\": [],\n \"emptyObj\": {}\n}\n"

	indent := DetectIndent([]byte(oneSpace))
	if indent != " " {
		t.Fatalf("expected 1-space indent, got %q", indent)
	}
	doc, err := ParseOrderedJSON([]byte(oneSpace))
	if err != nil {
		t.Fatalf("ParseOrderedJSON: %v", err)
	}
	hdr := ExtractDocHeader(doc)
	if hdr["$comment"] != "Task #10567 & <test>" {
		t.Fatalf("unexpected doc header: %+v", hdr)
	}

	// Update ONLY bear's speedMetres via a reordered incoming object; wolf and $comment must remain byte-for-byte identical.
	inRec, err := ParseOrderedJSON([]byte(`{"speedMetres": 3.25, "id": "bear", "tag": "heavy"}`))
	if err != nil {
		t.Fatal(err)
	}
	arrVal, _ := GetAtDotPath(doc, "a_second")
	arr := arrVal.([]any)
	arr[1] = MergeOrderedUpdate(arr[1], inRec)
	doc, err = SetAtDotPath(doc, "a_second", arr)
	if err != nil {
		t.Fatal(err)
	}

	out, err := FormatOrderedJSON(doc, indent, HasTrailingNewline([]byte(oneSpace)))
	if err != nil {
		t.Fatal(err)
	}
	want := "{\n \"$comment\": \"Task #10567 & <test>\",\n \"z_first\": 1.0,\n \"a_second\": [\n  {\n   \"id\": \"wolf\",\n   \"speedMetres\": 4.50\n  },\n  {\n   \"id\": \"bear\",\n   \"speedMetres\": 3.25,\n   \"tag\": \"heavy\"\n  }\n ],\n \"emptyArr\": [],\n \"emptyObj\": {}\n}\n"
	if string(out) != want {
		t.Fatalf("byte-stable output mismatch:\nGOT:\n%s\nWANT:\n%s", string(out), want)
	}
}

func TestWriteRawAllowReadOnlyGuard(t *testing.T) {
	root := t.TempDir()
	roDir := filepath.Join(root, "content/game")
	_ = os.MkdirAll(roDir, 0o755)
	ps := New(root)
	ps.SetReadOnlyPaths([]string{roDir})

	// Refused by default on read-only mount
	if err := ps.WriteRaw("content/game/birds.json", []byte("{}\n"), false); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("expected ErrReadOnly, got %v", err)
	}
	// Allowed when collection explicitly allowlisted with allowReadOnly=true
	if err := ps.WriteRaw("content/game/birds.json", []byte("{\"ok\":true}\n"), true); err != nil {
		t.Fatalf("expected allowReadOnly write to succeed, got %v", err)
	}
	got, err := ps.ReadRaw("content/game/birds.json")
	if err != nil || strings.TrimSpace(string(got)) != `{"ok":true}` {
		t.Fatalf("unexpected file contents: %q (err=%v)", string(got), err)
	}
	// Root escape is STILL blocked even with allowReadOnly=true
	if err := ps.WriteRaw("../escape.json", []byte("{}"), true); err == nil {
		t.Fatal("expected root escape to be rejected")
	}
}
