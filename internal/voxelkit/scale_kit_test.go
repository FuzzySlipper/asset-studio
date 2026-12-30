package voxelkit

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

func buildTileRows(n int, ch string) []string {
	row := strings.Repeat(ch, n)
	rows := make([]string, n)
	for i := range rows {
		rows[i] = row
	}
	return rows
}

func makeTownFixtureJSON(t *testing.T, res int) []byte {
	t.Helper()
	// Build a tall wrought-iron lantern piece with a wall plate (z 0..1), protruding bracket arm
	// (z 0..4 / 1..4), slender 1-voxel hanging stem (z 2..4) spanning rows 2..22 (hitting the exact
	// round(21*1.25)+round(2*1.25)=28 < round(23*1.25)=29 regime when scaling 64 -> 80!), and
	// lantern head (z 1..5) at the bottom with a light/shines attachment.
	lanternRows := []string{
		"P#####  ", // row 0: wall plate + top bracket arm
		"PAAAA#  ", // row 1: horizontal arm protruding out
	}
	stemRows := 21
	if res <= 48 {
		stemRows = 12
	}
	for i := 0; i < stemRows; i++ {
		lanternRows = append(lanternRows, "     S  ") // slender 1-voxel vertical stem at col 5, z=[2,4)
	}
	lanternRows = append(lanternRows,
		"    LLL ", // lantern cap
		"    LGL ", // lantern glass
		"    LGL ", // lantern glass
		"    LLL ", // lantern base
	)
	lampRow := len(lanternRows) - 3

	fixture := []any{
		map[string]any{
			"type": "surface_set",
			"id":   "town_surfaces",
			"surfaces": map[string]any{
				"stone":      map[string]any{"color": "#8b857b"},
				"trim":       map[string]any{"color": "#6f6960"},
				"iron":       map[string]any{"color": "#2f3238"},
				"lamp_glass": map[string]any{"color": "#ffd98c"},
			},
		},
		map[string]any{
			"type":       "voxel_kit",
			"id":         "town_kit",
			"surfaces":   "town_surfaces",
			"resolution": res,
			"materials": map[string]any{
				"main": "stone",
				"trim": "trim",
			},
			"pieces": map[string]any{
				"plinth": map[string]any{
					"rows": []string{"####", "####", "####", "####"},
					"legend": map[string]any{
						"#": []any{map[string]any{"from": 0, "to": 2, "surface": "trim"}},
					},
					"repeat": map[string]any{"columns": []int{1, 2}},
				},
				"cornice": map[string]any{
					"rows": []string{"####", "####", "####", "####"},
					"legend": map[string]any{
						"#": []any{map[string]any{"from": 0, "to": 3, "surface": "trim"}},
					},
					"repeat": map[string]any{"columns": []int{1, 2}},
				},
				"rib": map[string]any{
					"rows": []string{"##", "##", "##", "##"},
					"legend": map[string]any{
						"#": []any{map[string]any{"from": 0, "to": 2, "surface": "trim"}},
					},
					"repeat": map[string]any{"rows": []int{1, 2}},
				},
				"panel": map[string]any{
					"rows": []string{"####", "####", "####", "####"},
					"legend": map[string]any{
						"#": []any{map[string]any{"from": 0, "to": 1, "surface": "main"}},
					},
					"repeat": map[string]any{"columns": []int{1, 2}, "rows": []int{1, 2}},
				},
				"door_frame": map[string]any{
					"rows": []string{
						"########",
						"########",
						"##    ##",
						"##    ##",
						"##    ##",
						"##    ##",
					},
					"legend": map[string]any{
						"#": []any{map[string]any{"from": 0, "to": 2, "surface": "trim"}},
					},
					"repeat": map[string]any{"columns": []int{2, 5}, "rows": []int{2, 5}},
				},
				"iron_window": map[string]any{
					"rows": []string{
						"########",
						"#.#..#.#",
						"#.#..#.#",
						"########",
						"#.#..#.#",
						"#.#..#.#",
						"########",
					},
					"legend": map[string]any{
						"#": []any{map[string]any{"from": 0, "to": 2, "surface": "iron"}},
						".": []any{map[string]any{"from": -2, "to": 0}},
					},
				},
				"street_lantern": map[string]any{
					"rows": lanternRows,
					"legend": map[string]any{
						"P": []any{map[string]any{"from": 0, "to": 2, "surface": "iron"}},
						"#": []any{map[string]any{"from": 0, "to": 4, "surface": "iron"}},
						"A": []any{map[string]any{"from": 1, "to": 4, "surface": "iron"}},
						"S": []any{map[string]any{"from": 2, "to": 4, "surface": "iron"}},
						"L": []any{map[string]any{"from": 1, "to": 5, "surface": "iron"}},
						"G": []any{map[string]any{"from": 2, "to": 4, "surface": "lamp_glass"}},
					},
					"light":  map[string]any{"at": []int{5, lampRow}, "out": 4, "color": "#ffd98c", "reach": 8},
					"shines": map[string]any{"at": []int{5, lampRow}, "out": 4, "offset": []any{0, 0, 2}},
				},
				"floor_tile": map[string]any{
					"rows": buildTileRows(res, "#"),
					"legend": map[string]any{
						"#": []any{map[string]any{"from": 0, "to": 1, "surface": "stone"}},
					},
				},
			},
			"styles": map[string]any{
				"street": map[string]any{
					"bands": []any{
						map[string]any{"id": "base", "piece": "plinth", "at": 0},
						map[string]any{"id": "top", "piece": "cornice", "at": -4},
					},
					"rib":         "rib",
					"bay":         1,
					"panel_width": 16,
					"panels":      []any{map[string]any{"piece": "panel", "weight": 1, "over": "base", "under": "top"}},
					"inserts": []any{
						map[string]any{"piece": "iron_window", "every": 2, "stand": "middle", "over": "base", "under": "top"},
						map[string]any{"piece": "street_lantern", "every": 3, "stand": "top", "over": "base", "under": "top"},
					},
					"doorway": map[string]any{"frame": "door_frame"},
					"floor": map[string]any{
						"rows": []string{"."},
						"tiles": map[string]any{
							".": []any{map[string]any{"piece": "floor_tile", "weight": 1}},
						},
					},
				},
			},
		},
	}
	raw, err := json.MarshalIndent(fixture, "", "  ")
	if err != nil {
		t.Fatalf("marshal fixture: %v", err)
	}
	return raw
}

func TestScaleKitMultiResolutionPreservesConnectivityAndValidates(t *testing.T) {
	cases := []struct {
		name   string
		srcRes int
		dstRes int
	}{
		{name: "upscale_64_to_80", srcRes: 64, dstRes: 80},
		{name: "downscale_48_to_24", srcRes: 48, dstRes: 24},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			raw := makeTownFixtureJSON(t, tc.srcRes)
			doc, err := Read(File{Path: filepath.Join(dir, "town.json"), Text: raw})
			if err != nil {
				t.Fatalf("Read source: %v", err)
			}
			srcReport := doc.Validate()
			if len(srcReport.Problems) != 0 || len(srcReport.Warnings) != 0 {
				t.Fatalf("source fixture should be clean, got problems=%+v warnings=%+v", srcReport.Problems, srcReport.Warnings)
			}

			scaled, rep, err := ScaleKit(doc, doc.Kits[0], ScaleKitOptions{
				ToResolution:         tc.dstRes,
				PreserveConnectivity: true,
			})
			if err != nil {
				t.Fatalf("ScaleKit failed: %v", err)
			}
			if rep.SourceResolution != tc.srcRes || rep.TargetResolution != tc.dstRes {
				t.Fatalf("unexpected resolutions in report: %+v", rep)
			}

			scaledBytes, err := json.MarshalIndent([]any{scaled}, "", "  ")
			if err != nil {
				t.Fatalf("marshal scaled: %v", err)
			}
			surfBytes, err := json.MarshalIndent([]any{doc.Sets[0].JSON}, "", "  ")
			if err != nil {
				t.Fatalf("marshal surfaces: %v", err)
			}
			vdoc, err := Read(
				File{Path: filepath.Join(dir, "scaled.json"), Text: scaledBytes},
				File{Path: filepath.Join(dir, "surfaces.json"), Text: surfBytes},
			)
			if err != nil {
				t.Fatalf("Read scaled: %v", err)
			}
			valRep := vdoc.Validate()
			if len(valRep.Problems) != 0 {
				t.Fatalf("scaled kit has validation problems: %+v", valRep.Problems)
			}
			if len(valRep.Warnings) != 0 {
				t.Fatalf("scaled kit has validation warnings: %+v", valRep.Warnings)
			}

			// Check floor tile is exact dstRes x dstRes.
			whole := vdoc.Whole(vdoc.Kits[0])
			pieces := whole["pieces"].(map[string]any)
			tile := pieces["floor_tile"].(map[string]any)
			tileRows, _ := stringList(tile["rows"])
			if len(tileRows) != tc.dstRes || len(tileRows[0]) != tc.dstRes {
				t.Fatalf("floor_tile expected %dx%d, got %dx%d", tc.dstRes, tc.dstRes, len(tileRows), len(tileRows[0]))
			}

			// Check street_lantern and iron_window connectivity (zero floating components or small islands).
			for _, pName := range []string{"street_lantern", "iron_window", "door_frame"} {
				spec := pieces[pName].(map[string]any)
				rows, _ := stringList(spec["rows"])
				legend := spec["legend"].(map[string]any)
				conn := AnalyzePieceConnectivity(rows, legend)
				if len(conn.FloatingComponents) != 0 || len(conn.SmallIslands) != 0 {
					t.Fatalf("piece %s lost connectivity after scaling: %+v", pName, conn)
				}
			}

			// Check cornice band remains flush with ceiling (-len(cornice.rows)) and panel_width scaled.
			corniceRows, _ := stringList(pieces["cornice"].(map[string]any)["rows"])
			styles := whole["styles"].(map[string]any)
			street := styles["street"].(map[string]any)
			bands := street["bands"].([]any)
			topBand := bands[1].(map[string]any)
			topAt, ok := intField(topBand, "at")
			if !ok || topAt != -len(corniceRows) {
				t.Fatalf("expected top band at=%d (flush with ceiling), got %d", -len(corniceRows), topAt)
			}
			pw, ok := intField(street, "panel_width")
			expectedPW := int(float64(16)*float64(tc.dstRes)/float64(tc.srcRes) + 0.5)
			if !ok || pw != expectedPW {
				t.Fatalf("expected panel_width=%d, got %d", expectedPW, pw)
			}

			// Check light & shines coordinates are within piece bounds and scaled.
			lantern := pieces["street_lantern"].(map[string]any)
			lanternRows, _ := stringList(lantern["rows"])
			for _, key := range []string{"light", "shines"} {
				lightObj := lantern[key].(map[string]any)
				at, ok := pairField(lightObj, "at")
				if !ok {
					t.Fatalf("missing %s.at", key)
				}
				if at[0] < 0 || at[0] >= len(lanternRows[0]) || at[1] < 0 || at[1] >= len(lanternRows) {
					t.Fatalf("%s.at=%v out of piece bounds %dx%d", key, at, len(lanternRows[0]), len(lanternRows))
				}
			}
		})
	}
}

func TestScaleKitSurfaceLessLayersRoundTrip(t *testing.T) {
	// soundCommon in sets_test.go uses surface-less layers {"from": 0, "to": 1}; ensure ScaleKit preserves them.
	dir := t.TempDir()
	raw := `[` + soundTiles + `,` + soundCommon + `]`
	doc, err := Read(File{Path: filepath.Join(dir, "common.json"), Text: []byte(raw)})
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	scaled, _, err := ScaleKit(doc, doc.Kits[0], ScaleKitOptions{ToResolution: 4, PreserveConnectivity: true})
	if err != nil {
		t.Fatalf("ScaleKit: %v", err)
	}
	scaledBytes, _ := json.MarshalIndent([]any{scaled}, "", "  ")
	vdoc, err := Read(
		File{Path: filepath.Join(dir, "common4.json"), Text: scaledBytes},
		File{Path: filepath.Join(dir, "tiles.json"), Text: []byte(soundTiles)},
	)
	if err != nil {
		t.Fatalf("Read scaled: %v", err)
	}
	rep := vdoc.Validate()
	if len(rep.Problems) != 0 {
		t.Fatalf("unexpected problems scaling surface-less kit: %+v", rep.Problems)
	}
	whole := vdoc.Whole(vdoc.Kits[0])
	kerb := whole["pieces"].(map[string]any)["kerb"].(map[string]any)
	rows, _ := stringList(kerb["rows"])
	if len(rows) == 0 || strings.TrimSpace(strings.Join(rows, "")) == "" {
		t.Fatalf("expected non-blank scaled kerb rows for surface-less layer, got %#v", rows)
	}
}

func TestScaleKitBridgesDisconnectWhenDownsamplingThinBracket(t *testing.T) {
	// Source piece is 1 single connected grounded component: a flush wall plate W (z=[0,1)) joined at
	// (col 1, row 1) by a mounting joint J (z=[0,2)) to a slender protruding iron arm A (z=[1,2))
	// extending across cols 2-5. On 2x downsampling without PreserveConnectivity, the [0..2)x[0..2)
	// block picks majority W (z=[0,1)), dropping J's z=1 voxel and leaving arm A floating at z=[1,2).
	dir := t.TempDir()
	raw := `[
		{"type": "surface_set", "id": "s", "surfaces": {"iron": {"color": "#333333"}}},
		{"type": "voxel_kit", "id": "k", "surfaces": "s", "resolution": 48, "pieces": {
			"bracket": {
				"rows": [
					"WW    ",
					"WJAAAA",
					"WW    ",
					"WW    "
				],
				"legend": {
					"W": [{"from": 0, "to": 1, "surface": "iron"}],
					"J": [{"from": 0, "to": 2, "surface": "iron"}],
					"A": [{"from": 1, "to": 2, "surface": "iron"}]
				}
			}
		}, "styles": {}}
	]`
	doc, err := Read(File{Path: filepath.Join(dir, "bracket.json"), Text: []byte(raw)})
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	if srcRep := doc.Validate(); len(srcRep.Problems) != 0 || len(srcRep.Warnings) != 0 {
		t.Fatalf("source bracket should validate cleanly, got problems=%+v warnings=%+v", srcRep.Problems, srcRep.Warnings)
	}
	// Verify PreserveConnectivity: false exhibits the disconnect, while true bridges it cleanly.
	unrepaired, _, err := ScaleKit(doc, doc.Kits[0], ScaleKitOptions{ToResolution: 24, PreserveConnectivity: false})
	if err != nil {
		t.Fatalf("ScaleKit(false): %v", err)
	}
	ub, _ := json.Marshal([]any{unrepaired})
	udoc, _ := Read(
		File{Path: filepath.Join(dir, "u.json"), Text: ub},
		File{Path: filepath.Join(dir, "s.json"), Text: []byte(`{"type": "surface_set", "id": "s", "surfaces": {"iron": {"color": "#333333"}}}`)},
	)
	uSpec := udoc.Whole(udoc.Kits[0])["pieces"].(map[string]any)["bracket"].(map[string]any)
	uRows, _ := stringList(uSpec["rows"])
	uConn := AnalyzePieceConnectivity(uRows, uSpec["legend"].(map[string]any))
	if len(uConn.FloatingComponents) == 0 {
		t.Fatalf("expected unrepaired downscale to create a floating bracket component, got %+v", uConn)
	}

	repaired, rep, err := ScaleKit(doc, doc.Kits[0], ScaleKitOptions{ToResolution: 24, PreserveConnectivity: true})
	if err != nil {
		t.Fatalf("ScaleKit(true): %v", err)
	}
	if rep.BridgedVoxels == 0 {
		t.Fatalf("expected PreserveConnectivity to bridge at least 1 voxel, got report %+v", rep)
	}
	rb, _ := json.Marshal([]any{repaired})
	rdoc, err := Read(
		File{Path: filepath.Join(dir, "r.json"), Text: rb},
		File{Path: filepath.Join(dir, "s.json"), Text: []byte(`{"type": "surface_set", "id": "s", "surfaces": {"iron": {"color": "#333333"}}}`)},
	)
	if err != nil {
		t.Fatalf("Read repaired: %v", err)
	}
	valRep := rdoc.Validate()
	if len(valRep.Problems) != 0 || len(valRep.Warnings) != 0 {
		t.Fatalf("repaired kit should validate cleanly, got problems=%+v warnings=%+v", valRep.Problems, valRep.Warnings)
	}
	rSpec := rdoc.Whole(rdoc.Kits[0])["pieces"].(map[string]any)["bracket"].(map[string]any)
	rRows, _ := stringList(rSpec["rows"])
	rConn := AnalyzePieceConnectivity(rRows, rSpec["legend"].(map[string]any))
	if rConn.ComponentCount != 1 || len(rConn.FloatingComponents) != 0 {
		t.Fatalf("repaired bracket should be a single grounded component, got %+v", rConn)
	}
}

func TestPieceConnectivityLinterCatchesFloatingIslands(t *testing.T) {
	raw := `[
		{"type": "surface_set", "id": "s", "surfaces": {"iron": {"color": "#333333"}}},
		{"type": "voxel_kit", "id": "k", "surfaces": "s", "resolution": 80, "pieces": {
			"disconnected_lantern": {
				"rows": [
					"P###",
					"    ",
					"  LL",
					"  LL"
				],
				"legend": {
					"P": [{"from": 0, "to": 2, "surface": "iron"}],
					"#": [{"from": 1, "to": 3, "surface": "iron"}],
					"L": [{"from": 2, "to": 4, "surface": "iron"}]
				}
			},
			"speck_bar": {
				"rows": [
					"####",
					"####",
					"    ",
					"   #"
				],
				"legend": {
					"#": [{"from": 0, "to": 1, "surface": "iron"}]
				}
			},
			"clean_bracket": {
				"rows": [
					"P###",
					"   #",
					"  LL",
					"  LL"
				],
				"legend": {
					"P": [{"from": 0, "to": 2, "surface": "iron"}],
					"#": [{"from": 1, "to": 3, "surface": "iron"}],
					"L": [{"from": 2, "to": 4, "surface": "iron"}]
				}
			}
		}, "styles": {}}
	]`
	doc, err := Read(File{Path: filepath.Join(t.TempDir(), "lint.json"), Text: []byte(raw)})
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	rep := doc.Validate()
	if len(rep.Problems) != 0 {
		t.Fatalf("connectivity lint should emit warnings, not fatal problems: %+v", rep.Problems)
	}
	var gotFloating, gotSpeck, gotClean bool
	for _, w := range rep.Warnings {
		switch {
		case strings.Contains(w.Path, ".pieces.disconnected_lantern") && strings.Contains(w.Message, "floating"):
			gotFloating = true
		case strings.Contains(w.Path, ".pieces.speck_bar") && strings.Contains(w.Message, "island"):
			gotSpeck = true
		case strings.Contains(w.Path, ".pieces.clean_bracket"):
			gotClean = true
		}
	}
	if !gotFloating {
		t.Errorf("expected floating-component warning on disconnected_lantern, got warnings: %+v", rep.Warnings)
	}
	if !gotSpeck {
		t.Errorf("expected small-island warning on speck_bar, got warnings: %+v", rep.Warnings)
	}
	if gotClean {
		t.Errorf("clean_bracket should not trigger connectivity warning, got warnings: %+v", rep.Warnings)
	}
}

func TestAreaPlacedPieceHeightAndBandValidation(t *testing.T) {
	kitJSON := `[
		{"type": "surface_set", "id": "s", "surfaces": {"stone": {"color": "#888888"}}},
		{"type": "voxel_kit", "id": "town_64", "surfaces": "s", "resolution": 64, "pieces": {
			"plinth":  {"rows": ["##", "##", "##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "stone"}]}},
			"cornice": {"rows": ["##", "##", "##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "stone"}]}},
			"town_window": {
				"rows": ["####","####","####","####","####","####","####","####","####","####","####","####","####","####","####","####"],
				"legend": {"#": [{"from": 0, "to": 1, "surface": "stone"}]}
			}
		}, "styles": {
			"street": {
				"bands": [
					{"id": "base", "piece": "plinth", "at": 0},
					{"id": "top", "piece": "cornice", "at": -4}
				]
			}
		}}
	]`

	runArea := func(t *testing.T, areaJSON string) Report {
		t.Helper()
		dir := t.TempDir()
		doc, err := Read(
			File{Path: filepath.Join(dir, "area.json"), Text: []byte(areaJSON)},
			File{Path: filepath.Join(dir, "kit.json"), Text: []byte(kitJSON)},
		)
		if err != nil {
			t.Fatalf("Read area: %v", err)
		}
		return doc.Validate()
	}

	t.Run("valid_placement", func(t *testing.T) {
		rep := runArea(t, `{"type": "area", "id": "plaza", "cols": 12, "rows": 12, "voxels": {
			"kit": "town_64", "style": "street", "resolution": 64, "detail": 1, "ceiling": 64,
			"pieces": [{"piece": "town_window", "height": 18}]
		}}`)
		if len(rep.Problems) != 0 || len(rep.Warnings) != 0 {
			t.Fatalf("expected clean placement, got problems=%+v warnings=%+v", rep.Problems, rep.Warnings)
		}
	})

	t.Run("negative_and_over_ceiling_and_unknown_piece", func(t *testing.T) {
		rep := runArea(t, `{"type": "area", "id": "plaza", "cols": 12, "rows": 12, "voxels": {
			"kit": "town_64", "style": "street", "resolution": 64, "detail": 1, "ceiling": 64,
			"pieces": [
				{"piece": "town_window", "height": -2},
				{"piece": "town_window", "height": 52},
				{"piece": "missing_lamp", "height": 10},
				{"piece": "town_window", "height": 12.5}
			]
		}}`)
		if len(rep.Problems) != 4 {
			t.Fatalf("expected 4 problems, got %d: %+v", len(rep.Problems), rep.Problems)
		}
	})

	t.Run("base_and_top_band_overlap_warnings", func(t *testing.T) {
		rep := runArea(t, `{"type": "area", "id": "plaza", "cols": 12, "rows": 12, "voxels": {
			"kit": "town_64", "style": "street", "resolution": 64, "detail": 1, "ceiling": 64,
			"pieces": [
				{"piece": "town_window", "height": 2},
				{"piece": "town_window", "height": 46}
			]
		}}`)
		if len(rep.Problems) != 0 {
			t.Fatalf("band overlaps should be warnings, not problems: %+v", rep.Problems)
		}
		if len(rep.Warnings) != 2 {
			t.Fatalf("expected 2 band overlap warnings, got %d: %+v", len(rep.Warnings), rep.Warnings)
		}
		if !strings.Contains(rep.Warnings[0].Message, "base band") || !strings.Contains(rep.Warnings[1].Message, "top band") {
			t.Fatalf("unexpected band overlap messages: %+v", rep.Warnings)
		}
	})

	t.Run("detail_multiplier_ceiling_check", func(t *testing.T) {
		// ceiling 20 * detail 2 = 40; height 25 + 16 = 41 > 40 -> problem.
		rep := runArea(t, `{"type": "area", "id": "dungeon", "cols": 12, "rows": 12, "voxels": {
			"kit": "town_64", "style": "street", "resolution": 32, "detail": 2, "ceiling": 20,
			"pieces": [{"piece": "town_window", "height": 25}]
		}}`)
		if len(rep.Problems) != 1 || !strings.Contains(rep.Problems[0].Message, "exceeding area ceiling 40") {
			t.Fatalf("expected ceiling*detail=40 overflow problem, got %+v", rep.Problems)
		}
	})

	t.Run("tileset_chain_resolves_kit_and_base_top_bands", func(t *testing.T) {
		dir := t.TempDir()
		tsJSON := `{"type": "voxel_tileset", "id": "town_ts", "name": "Town TS", "kit": "town_64", "base": "plinth", "top": "cornice"}`
		areaJSON := `{"type": "area", "id": "market", "cols": 12, "rows": 12, "voxels": {
			"tileset": "town_ts", "resolution": 64, "detail": 1, "ceiling": 64,
			"pieces": [{"piece": "town_window", "height": 2}, {"piece": "town_window", "height": 50}]
		}}`
		doc, err := Read(
			File{Path: filepath.Join(dir, "area.json"), Text: []byte(areaJSON)},
			File{Path: filepath.Join(dir, "tileset.json"), Text: []byte(tsJSON)},
			File{Path: filepath.Join(dir, "kit.json"), Text: []byte(kitJSON)},
		)
		if err != nil {
			t.Fatalf("Read tileset-linked area: %v", err)
		}
		rep := doc.Validate()
		if len(rep.Problems) != 1 || !strings.Contains(rep.Problems[0].Message, "exceeding area ceiling 64") {
			t.Fatalf("expected 1 ceiling overflow problem via tileset->kit chain, got %+v", rep.Problems)
		}
		if len(rep.Warnings) != 1 || !strings.Contains(rep.Warnings[0].Message, "base band 'plinth'") {
			t.Fatalf("expected 1 base band overlap warning via tileset->kit chain, got %+v", rep.Warnings)
		}
	})

	t.Run("negative_band_offset_uses_exact_interval", func(t *testing.T) {
		// R13190-3: At ceiling 64, detail 1, a 2-row band at -8 occupies [56, 58).
		// A 4-row piece at height 60 ([60, 64)) fits cleanly above it with 0 warnings,
		// while a 4-row piece at height 55 ([55, 59)) overlaps [56, 58) and warns.
		dir := t.TempDir()
		bandKit := `[
			{"type": "surface_set", "id": "s", "surfaces": {"stone": {"color": "#888888"}}},
			{"type": "voxel_kit", "id": "band_64", "surfaces": "s", "resolution": 64, "pieces": {
				"stringcourse": {"rows": ["##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "stone"}]}},
				"plaque":       {"rows": ["##", "##", "##", "##"], "legend": {"#": [{"from": 0, "to": 1, "surface": "stone"}]}}
			}, "styles": {
				"street": {"bands": [{"id": "upper_trim", "piece": "stringcourse", "at": -8}]}
			}}
		]`
		cleanArea := `{"type": "area", "id": "a1", "cols": 8, "rows": 8, "voxels": {"kit": "band_64", "style": "street", "resolution": 64, "detail": 1, "ceiling": 64, "pieces": [{"piece": "plaque", "height": 60}]}}`
		docClean, err := Read(File{Path: filepath.Join(dir, "clean.json"), Text: []byte(cleanArea)}, File{Path: filepath.Join(dir, "k.json"), Text: []byte(bandKit)})
		if err != nil {
			t.Fatal(err)
		}
		if rep := docClean.Validate(); len(rep.Problems) != 0 || len(rep.Warnings) != 0 {
			t.Fatalf("expected 4-row plaque at 60 above 2-row band at -8 ([56,58)) to have 0 warnings, got problems=%+v warnings=%+v", rep.Problems, rep.Warnings)
		}

		hitArea := `{"type": "area", "id": "a2", "cols": 8, "rows": 8, "voxels": {"kit": "band_64", "style": "street", "resolution": 64, "detail": 1, "ceiling": 64, "pieces": [{"piece": "plaque", "height": 55}]}}`
		docHit, err := Read(File{Path: filepath.Join(dir, "hit.json"), Text: []byte(hitArea)}, File{Path: filepath.Join(dir, "k.json"), Text: []byte(bandKit)})
		if err != nil {
			t.Fatal(err)
		}
		if rep := docHit.Validate(); len(rep.Problems) != 0 || len(rep.Warnings) != 1 || !strings.Contains(rep.Warnings[0].Message, "[56..58)") {
			t.Fatalf("expected overlap warning against [56..58), got problems=%+v warnings=%+v", rep.Problems, rep.Warnings)
		}
	})
}

func TestScaleKitReviewRegressions(t *testing.T) {
	// R13190-1: 1-voxel island beside a short 3-voxel flush bar (["### #"]) must warn.
	t.Run("singleton_beside_short_flush_bar", func(t *testing.T) {
		raw := `[
			{"type": "surface_set", "id": "s", "surfaces": {"iron": {"color": "#333333"}}},
			{"type": "voxel_kit", "id": "k", "surfaces": "s", "resolution": 48, "pieces": {
				"short_bar": {"rows": ["### #"], "legend": {"#": [{"from": 0, "to": 1, "surface": "iron"}]}}
			}, "styles": {}}
		]`
		doc, err := Read(File{Path: filepath.Join(t.TempDir(), "short.json"), Text: []byte(raw)})
		if err != nil {
			t.Fatal(err)
		}
		rep := doc.Validate()
		if len(rep.Warnings) == 0 || !strings.Contains(rep.Warnings[0].Message, "island") {
			t.Fatalf("expected isolated 1-voxel island warning on [\"### #\"], got %+v", rep.Warnings)
		}
	})

	// R13190-2: Ragged hand-edited row ["##", "#"] returns clean error instead of panicking.
	t.Run("ragged_row_returns_error_not_panic", func(t *testing.T) {
		raw := `[
			{"type": "surface_set", "id": "s", "surfaces": {"iron": {"color": "#333333"}}},
			{"type": "voxel_kit", "id": "k", "surfaces": "s", "resolution": 48, "pieces": {
				"ragged": {"rows": ["##", "#"], "legend": {"#": [{"from": 0, "to": 1, "surface": "iron"}]}}
			}, "styles": {}}
		]`
		doc, err := Read(File{Path: filepath.Join(t.TempDir(), "ragged.json"), Text: []byte(raw)})
		if err != nil {
			t.Fatal(err)
		}
		_, _, err = ScaleKit(doc, doc.Kits[0], ScaleKitOptions{ToResolution: 24, PreserveConnectivity: true})
		if err == nil || !strings.Contains(err.Error(), `piece "ragged"`) || !strings.Contains(err.Error(), "rows[1]") {
			t.Fatalf("expected piece-specific ragged-row error, got %v", err)
		}
	})

	// R13190-4: Grounded detached singleton after downscaling ["BBBBBBBBAABB", "BBBBBBBBBBBB"] (48 -> 24)
	// must NOT pick itself as target; repair bridges it back into 1 connected component.
	t.Run("grounded_detached_bar_bridges_to_other_component", func(t *testing.T) {
		dir := t.TempDir()
		raw := `[
			{"type": "surface_set", "id": "s", "surfaces": {"iron": {"color": "#333333"}}},
			{"type": "voxel_kit", "id": "k", "surfaces": "s", "resolution": 48, "pieces": {
				"rail": {
					"rows": ["BBBBBBBBAABB", "BBBBBBBBBBBB"],
					"legend": {
						"B": [{"from": 0, "to": 1, "surface": "iron"}],
						"A": [{"from": -1, "to": 0}]
					}
				}
			}, "styles": {}}
		]`
		doc, err := Read(File{Path: filepath.Join(dir, "rail.json"), Text: []byte(raw)})
		if err != nil {
			t.Fatal(err)
		}
		scaled, rep, err := ScaleKit(doc, doc.Kits[0], ScaleKitOptions{ToResolution: 24, PreserveConnectivity: true})
		if err != nil {
			t.Fatalf("ScaleKit: %v", err)
		}
		if rep.BridgedVoxels == 0 {
			t.Fatalf("expected at least 1 bridged voxel to repair split grounded rail, got %+v", rep)
		}
		sb, _ := json.Marshal([]any{scaled})
		vdoc, err := Read(
			File{Path: filepath.Join(dir, "rail24.json"), Text: sb},
			File{Path: filepath.Join(dir, "s.json"), Text: []byte(`{"type": "surface_set", "id": "s", "surfaces": {"iron": {"color": "#333333"}}}`)},
		)
		if err != nil {
			t.Fatal(err)
		}
		valRep := vdoc.Validate()
		if len(valRep.Problems) != 0 || len(valRep.Warnings) != 0 {
			t.Fatalf("repaired rail should validate with 0 problems & 0 warnings, got problems=%+v warnings=%+v", valRep.Problems, valRep.Warnings)
		}
		spec := vdoc.Whole(vdoc.Kits[0])["pieces"].(map[string]any)["rail"].(map[string]any)
		rows, _ := stringList(spec["rows"])
		conn := AnalyzePieceConnectivity(rows, spec["legend"].(map[string]any))
		if conn.ComponentCount != 1 || len(conn.SmallIslands) != 0 || len(conn.FloatingComponents) != 0 {
			t.Fatalf("repaired rail should be 1 connected component, got %+v (rows=%#v)", conn, rows)
		}
	})
}
