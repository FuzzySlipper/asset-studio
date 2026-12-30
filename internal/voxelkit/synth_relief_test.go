package voxelkit

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestSynthReliefAllPatternsDeterministicAndValid(t *testing.T) {
	patterns := []string{"voronoi-stone", "ashlar", "planks", "strata", "chisel", "plate", "bark"}
	for _, pat := range patterns {
		r1, rep1, err := SynthRelief(SynthReliefOptions{
			Pattern:   pat,
			Width:     32,
			Height:    32,
			SeamWidth: 1.0,
			Seed:      7,
		})
		if err != nil {
			t.Fatalf("SynthRelief(%s): %v", pat, err)
		}
		r2, _, err := SynthRelief(SynthReliefOptions{
			Pattern:   pat,
			Width:     32,
			Height:    32,
			SeamWidth: 1.0,
			Seed:      7,
		})
		if err != nil {
			t.Fatalf("SynthRelief(%s) repeat: %v", pat, err)
		}
		if strings.Join(r1.Picture, "\n") != strings.Join(r2.Picture, "\n") {
			t.Fatalf("pattern %s is not deterministic for seed 7", pat)
		}
		if len(r1.Picture) != 32 || len(r1.Picture[0]) != 32 {
			t.Fatalf("pattern %s unexpected dimensions %dx%d", pat, len(r1.Picture[0]), len(r1.Picture))
		}
		if rep1.CutRatio < 0.03 || rep1.CutRatio > 0.45 {
			t.Errorf("pattern %s cut ratio %.3f out of healthy [0.03..0.45] range", pat, rep1.CutRatio)
		}
		if len(rep1.Warnings) != 0 {
			t.Errorf("pattern %s produced unexpected warnings: %v", pat, rep1.Warnings)
		}
		// Stone/ashlar/planks must have zero 0-width diagonal seam pinches across toroidal wrap.
		if pat == "voronoi-stone" || pat == "ashlar" || pat == "planks" {
			grid := make([]bool, 32*32)
			for y, row := range r1.Picture {
				for x := 0; x < len(row); x++ {
					grid[y*32+x] = row[x] == '.'
				}
			}
			if p := countDiagonalSeamPinches(grid, 32, 32); p != 0 {
				t.Errorf("pattern %s had %d diagonal seam pinch(es)", pat, p)
			}
		}
	}

	// Verify voronoi-stone continuity across several seeds and non-square sizes.
	for _, seed := range []int64{1, 2, 13, 42} {
		rel, rep, err := SynthRelief(SynthReliefOptions{Pattern: "voronoi-stone", Width: 40, Height: 24, Seed: seed})
		if err != nil {
			t.Fatalf("voronoi-stone seed %d: %v", seed, err)
		}
		if len(rep.Warnings) != 0 {
			t.Errorf("voronoi-stone 40x24 seed %d warnings: %v", seed, rep.Warnings)
		}
		grid := make([]bool, 40*24)
		for y, row := range rel.Picture {
			for x := 0; x < len(row); x++ {
				grid[y*40+x] = row[x] == '.'
			}
		}
		if p := countDiagonalSeamPinches(grid, 40, 24); p != 0 {
			t.Errorf("voronoi-stone 40x24 seed %d had %d diagonal seam pinches", seed, p)
		}
	}
}

func TestSurfaceReliefLinters(t *testing.T) {
	// 1. Porous >45% cut ratio warning.
	porous := read(t, `{
		"type": "surface_set", "id": "s",
		"reliefs": {"swiss": {"picture": ["....#...", "...#....", "....#...", "...#....", "....#...", "...#....", "....#...", "...#...."]}},
		"surfaces": {"wall": {"relief": "swiss"}}
	}`).Validate()
	if !hasMessage(porous.Warnings, ">45%") {
		t.Errorf("expected >45%% cut ratio warning, got %+v", porous.Warnings)
	}

	// 2. Near-empty <1% cut ratio warning (1 cut in 12x12 = 0.69%).
	row12 := strings.Repeat("#", 12)
	rows12 := make([]string, 12)
	for i := range rows12 {
		rows12[i] = `"` + row12 + `"`
	}
	rows12[6] = `"######.#####"`
	sparse := read(t, `{
		"type": "surface_set", "id": "s",
		"reliefs": {"tiny": {"picture": [`+strings.Join(rows12, ",")+`]}},
		"surfaces": {"wall": {"relief": "tiny"}}
	}`).Validate()
	if !hasMessage(sparse.Warnings, "<1%") {
		t.Errorf("expected <1%% cut ratio warning, got %+v", sparse.Warnings)
	}

	// 3. Accidental border-box tiling (border=1 with a full rectangular cut ring around solid interior).
	boxRing := read(t, `{
		"type": "surface_set", "id": "s",
		"reliefs": {"boxed": {"picture": [
			"########",
			"#......#",
			"#.####.#",
			"#.####.#",
			"#.####.#",
			"#.####.#",
			"#......#",
			"########"
		], "border": 1, "wear": 0.4}},
		"surfaces": {"wall": {"relief": "boxed"}}
	}`).Validate()
	if !hasMessage(boxRing.Warnings, "full cut ring") {
		t.Errorf("expected border full-cut-ring warning, got %+v", boxRing.Warnings)
	}

	// 4. 0-width diagonal seam pinch on repeating masonry (border=0).
	pinched := read(t, `{
		"type": "surface_set", "id": "s",
		"reliefs": {"pinch": {"picture": [
			"####.####",
			"####.####",
			"####.####",
			"....#....",
			"####.####",
			"####.####",
			"####.####",
			"####.####"
		]}},
		"surfaces": {"wall": {"relief": "pinch"}}
	}`).Validate()
	if !hasMessage(pinched.Warnings, "diagonal seam pinch") {
		t.Errorf("expected diagonal seam pinch warning, got %+v", pinched.Warnings)
	}
}

func TestThinPieceReliefNoOpWarning(t *testing.T) {
	// 1-cube-thick freestanding door leaf AND detached 1-cube-thick partition on relief-bearing surface warn.
	thinDoc := read(t, `{
		"type": "surface_set", "id": "s",
		"reliefs": {"planks": {"picture": ["########", "........", "########", "########", "########", "........", "########", "########"]}},
		"surfaces": {"oak": {"relief": "planks"}, "iron": {}}
	}`, `{
		"type": "voxel_kit", "id": "k", "surfaces": "s", "resolution": 4,
		"pieces": {
			"thin_leaf": {"rows": ["##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "oak"}]}},
			"thick_leaf": {"rows": ["##", "##"], "legend": {"#": [{"from": 0, "to": 2, "surface": "oak"}]}},
			"detached_fin": {"rows": ["##", "##"], "legend": {"#": [{"from": 1, "to": 2, "surface": "oak"}]}},
			"iron_leaf": {"rows": ["##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "iron"}]}}
		},
		"styles": {
			"s1": {"doorway": {"leaf": "thin_leaf"}},
			"s2": {"doorway": {"leaf": "thick_leaf"}},
			"s3": {"doorway": {"leaf": "iron_leaf"}}
		}
	}`).Validate()
	if !hasMessage(thinDoc.Warnings, "thin_leaf") || !hasMessage(thinDoc.Warnings, "1-cube-thick freestanding door leaf") {
		t.Errorf("expected warning for 1-cube-thick door leaf on relief surface, got %+v", thinDoc.Warnings)
	}
	if !hasMessage(thinDoc.Warnings, "detached_fin") || !hasMessage(thinDoc.Warnings, "detached 1-cube-thick layer") {
		t.Errorf("expected warning for detached 1-cube-thick layer on relief surface, got %+v", thinDoc.Warnings)
	}
	if hasMessage(thinDoc.Warnings, "thick_leaf") || hasMessage(thinDoc.Warnings, "iron_leaf") {
		t.Errorf("unexpected warning on 2-cube thick leaf or non-relief iron leaf: %+v", thinDoc.Warnings)
	}
}

func TestAreaVoxelFieldBudgetValidation(t *testing.T) {
	dir := t.TempDir()
	loadArea := func(text string) (*Document, Report) {
		doc, err := Read(File{Path: filepath.Join(dir, "area.json"), Text: []byte(text)})
		if err != nil {
			t.Fatal(err)
		}
		return doc, doc.Validate()
	}

	// 1. Healthy area (<75% cap): 24x24, res=16, detail=1, ceiling=16 -> ~2.6M slots (~0.1%).
	docOK, repOK := loadArea(`{"type": "area", "id": "small_keep", "cols": 24, "rows": 24, "voxels": {"resolution": 16, "detail": 1, "ceiling": 16}}`)
	if len(repOK.Problems) != 0 || len(repOK.Warnings) != 0 {
		t.Errorf("expected healthy area to have 0 problems/warnings, got problems=%+v warnings=%+v", repOK.Problems, repOK.Warnings)
	}
	if budgets := docOK.AreaBudgets(); len(budgets) != 1 || budgets[0].Status != "ok" {
		t.Fatalf("expected 1 ok area budget, got %+v", budgets)
	}

	// 2. Warning area (75%..100% cap): 40x40 at 96-res, ceiling=132 -> 1,975,910,400 slots = 92.0%.
	docWarn, repWarn := loadArea(`{"type": "area", "id": "compact_city_96", "cols": 40, "rows": 40, "voxels": {"resolution": 96, "detail": 1, "ceiling": 132}}`)
	if len(repWarn.Problems) != 0 || !hasMessage(repWarn.Warnings, "92.0%") {
		t.Fatalf("expected 92.0%% warning on 40x40@96-res area, got problems=%+v warnings=%+v", repWarn.Problems, repWarn.Warnings)
	}
	if b := docWarn.AreaBudgets(); len(b) != 1 || b[0].Status != "warning" || b[0].Slots != 1975910400 {
		t.Fatalf("unexpected warning area budget: %+v", b)
	}

	// 3. Overflow area (>100% cap): 144x144 at res=8, detail=5, ceiling=16 -> 2,720,563,200 slots = 126.7% -> Problem!
	docErr, repErr := loadArea(`{"type": "area", "id": "mega_overland", "width": 144, "height": 144, "voxels": {"resolution": 8, "detail": 5, "ceiling": 16}}`)
	if !hasMessage(repErr.Problems, "exceeds flat-array cap") {
		t.Fatalf("expected overflow problem on 144x144 detail=5 area, got problems=%+v warnings=%+v", repErr.Problems, repErr.Warnings)
	}
	if b := docErr.AreaBudgets(); len(b) != 1 || b[0].Status != "error" || b[0].PercentOfMax <= 100.0 {
		t.Fatalf("unexpected error area budget: %+v", b)
	}
}

func hasMessage(items []Problem, sub string) bool {
	for _, it := range items {
		if strings.Contains(it.Message, sub) {
			return true
		}
	}
	return false
}
