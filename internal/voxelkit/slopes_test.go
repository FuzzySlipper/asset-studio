package voxelkit

import (
	"fmt"
	"strings"
	"testing"
)

func TestShapeRoundTripAndParsing(t *testing.T) {
	seen := map[string]bool{}
	for s := shapeSlopesBase; s < shapeEnd; s++ {
		if s.IsCube() {
			t.Fatalf("shape %d should not be cube", s)
		}
		back, ok := ShapeToward(s.Faces(), s.IsInner())
		if !ok || back != s {
			t.Fatalf("round-trip failed for %d: got (%d, %v)", s, back, ok)
		}
		name := s.Name()
		if seen[name] {
			t.Fatalf("duplicate shape name %q", name)
		}
		seen[name] = true
		got, exact, ok := ParseSlopeWords(name)
		if !ok || !exact || len(got) != 1 || got[0] != s {
			t.Fatalf("ParseSlopeWords(%q) = (%v, %v, %v)", name, got, exact, ok)
		}
	}
	if len(seen) != 28 {
		t.Fatalf("expected 28 shapes, got %d", len(seen))
	}

	if _, err := ParseSlopeInput("top north, top south"); err != nil {
		t.Fatalf("expected valid list: %v", err)
	}
	for _, bad := range []string{"", "   ", "bogus", "top top", "top under", "east west", "inner top", "inner top south"} {
		if _, _, ok := ParseSlopeWords(bad); ok {
			t.Errorf("ParseSlopeWords(%q) unexpectedly succeeded", bad)
		}
	}
}

func TestResolveModelSlopesParity(t *testing.T) {
	model := func(slopeJSON string) *SlopeAnalysis {
		src := fmt.Sprintf(`{"type": "voxel_model", "id": "roof", "surfaces": "set", "size": [3, 3, 1],
			"legend": {"w": {"surface": "stone", "slope": %s}},
			"layers": [{"rows": ["www", "www", "www"]}]}`, slopeJSON)
		doc := read(t, src, soundSet)
		if rep := doc.Validate(); len(rep.Problems) != 0 {
			t.Fatalf("unexpected problems for %s: %+v", slopeJSON, rep.Problems)
		}
		return ResolveModelSlopes(doc.Models[0].JSON, [3]int{3, 3, 1})
	}

	explicit := model(`"top south"`)
	if explicit.SlopedCubes != 9 {
		t.Fatalf("explicit sloped = %d, want 9", explicit.SlopedCubes)
	}
	for _, s := range explicit.Shapes {
		if s.Faces() != [3]int8{0, 1, 1} {
			t.Fatalf("explicit faces = %v", s.Faces())
		}
	}

	autoTop := model(`"top"`)
	if autoTop.SlopedCubes != 8 {
		t.Fatalf("autoTop sloped = %d, want 8", autoTop.SlopedCubes)
	}
	want := [9][3]int8{
		{-1, 1, -1}, {0, 1, -1}, {1, 1, -1},
		{-1, 1, 0}, {0, 0, 0}, {1, 1, 0},
		{-1, 1, 1}, {0, 1, 1}, {1, 1, 1},
	}
	for i, w := range want {
		if got := autoTop.Shapes[i].Faces(); got != w {
			t.Errorf("autoTop[%d] = %v, want %v", i, got, w)
		}
	}

	list := model(`["top north", "top south"]`)
	if list.SlopedCubes != 6 || list.Shapes[0].Faces() != [3]int8{0, 1, -1} || list.Shapes[4] != ShapeCube || list.Shapes[8].Faces() != [3]int8{0, 1, 1} {
		t.Fatalf("unexpected list resolution: sloped=%d shapes=%v", list.SlopedCubes, list.Shapes)
	}
}

func TestSlopeValidationAndVariantBounds(t *testing.T) {
	check := func(legend, extra string) Report {
		src := fmt.Sprintf(`{"type": "voxel_model", "id": "m", "surfaces": "set", "size": [3, 3, 1],
			"legend": {%s}, "layers": [{"rows": ["www", "www", "www"]}]%s}`, legend, extra)
		return read(t, src, soundSet).Validate()
	}

	// Valid cases
	for _, tc := range []struct{ legend, extra string }{
		{`"w": {"surface": "stone", "variant": 2047}`, ``},
		{`"w": {"surface": "stone", "variant": 4096}`, ``},
		{`"w": {"surface": "stone", "variant": 63, "slope": "top south"}`, ``},
		{`"w": {"surface": "stone", "variant": 2047}`, `, "pictures": {"a": {"side": "south", "marks": ["w"]}}`},
		{`"w": {"surface": "stone", "slope": "sides"}`, ``},
		{`"w": {"surface": "stone", "slope": ["top north", "top south"]}`, ``},
	} {
		if rep := check(tc.legend, tc.extra); len(rep.Problems) != 0 {
			t.Errorf("expected valid (%s): %+v", tc.legend, rep.Problems)
		}
	}

	// Invalid cases
	for _, tc := range []struct{ legend, extra, says string }{
		{`"w": {"surface": "stone", "variant": 2048}`, ``, "2048 to 4095"},
		{`"w": {"surface": "stone", "variant": 4095}`, ``, "2048 to 4095"},
		{`"w": {"surface": "stone", "variant": 64, "slope": "top south"}`, ``, "0 to 63"},
		{`"w": {"surface": "stone", "variant": 4096}`, `, "pictures": {"a": {"side": "south", "marks": ["w"]}}`, "at most 2047"},
		{`"w": {"surface": "stone", "slope": "top top"}`, ``, "not a slope"},
		{`"w": {"surface": "stone", "slope": []}`, ``, "must not be empty"},
		{`"w": {"surface": "stone", "slope": "top south"}`, `, "pictures": {"a": {"side": "south", "marks": ["w"]}}`, "has a slope"},
	} {
		rep := check(tc.legend, tc.extra)
		found := false
		for _, p := range rep.Problems {
			if strings.Contains(p.Message, tc.says) {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("expected error containing %q for (%s): %+v", tc.says, tc.legend, rep.Problems)
		}
	}

	// Picture on uncut center cube of an auto "top" mark passes, while covering sloped edge fails.
	centerOK := `{"type": "voxel_model", "id": "m", "surfaces": "set", "size": [3, 3, 1],
		"legend": {"e": {"surface": "stone", "slope": "top"}, "c": {"surface": "stone", "slope": "top"}},
		"layers": [{"rows": ["eee", "ece", "eee"]}],
		"pictures": {"badge": {"side": "top", "marks": ["c"]}}}`
	if rep := read(t, centerOK, soundSet).Validate(); len(rep.Problems) != 0 {
		t.Errorf("picture on uncut center cube should pass: %+v", rep.Problems)
	}
}
