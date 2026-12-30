package voxelkit

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"regexp"
	"strings"
	"unicode/utf8"
)

var hexColor = regexp.MustCompile(`^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$`)

// MaxBorder is the widest border the Engine takes, in half cubes.
const MaxBorder = 8

// Problem is something wrong at a place of a file.
type Problem struct {
	File    string `json:"file"`
	Path    string `json:"path"`
	Message string `json:"message"`
}

// Report is what Validate finds. Problems are what the game refuses to load; warnings are what it loads and draws in a
// way its author may not mean.
type Report struct {
	Problems []Problem `json:"problems"`
	Warnings []Problem `json:"warnings"`
}

// Validate checks the kits and surface sets of a document as Rusty Tales does (VoxelKitDomain, SurfaceRelief).
func (d *Document) Validate() Report {
	report := Report{Problems: []Problem{}, Warnings: []Problem{}}
	for _, set := range d.Sets {
		if d.Files[set.File].Away {
			continue // it is checked where it is worked on
		}
		d.checkWhole(set, &report, func(c checker, whole map[string]any) { c.checkSet(d, whole) })
	}
	for _, kit := range d.Kits {
		d.checkWhole(kit, &report, func(c checker, whole map[string]any) { c.checkKit(d, whole) })
	}
	for _, tileset := range d.Tilesets {
		d.checkWhole(tileset, &report, func(c checker, whole map[string]any) {
			c.ownID(whole)
			c.checkTileset(d, whole)
		})
	}
	for _, set := range d.PropSets {
		d.checkWhole(set, &report, func(c checker, whole map[string]any) {
			c.ownID(whole)
			c.checkPropSet(d, whole)
		})
	}
	for _, model := range d.Models {
		c := d.checker(model, &report)
		c.checkModel(d, model)
	}
	for _, shapes := range d.Shapes {
		c := checker{file: d.Files[shapes.File].Path, where: shapes.Where, report: &report}
		c.checkShapes(d, shapes)
	}
	d.checkAreas(&report)
	return report
}

type checker struct {
	file   string
	where  string
	report *Report
}

func (d *Document) checker(of Definition, report *Report) checker {
	return checker{file: d.Files[of.File].Path, where: of.Where, report: report}
}

func (c checker) problem(path, format string, args ...any) {
	c.report.Problems = append(c.report.Problems, Problem{File: c.file, Path: c.where + path, Message: fmt.Sprintf(format, args...)})
}

func (c checker) warn(path, format string, args ...any) {
	c.report.Warnings = append(c.report.Warnings, Problem{File: c.file, Path: c.where + path, Message: fmt.Sprintf(format, args...)})
}

// ---- values, with a problem where one is not of its kind; absent ones are the zero value and false ----

func (c checker) object(from map[string]any, field, path string, required bool) (map[string]any, bool) {
	value, there := from[field]
	if !there {
		if required {
			c.problem(path, "%q is missing.", field)
		}
		return nil, false
	}
	object, ok := value.(map[string]any)
	if !ok {
		c.problem(path+"."+field, "%q is an object.", field)
	}
	return object, ok
}

func (c checker) list(from map[string]any, field, path string, required bool) ([]any, bool) {
	value, there := from[field]
	if !there {
		if required {
			c.problem(path, "%q is missing.", field)
		}
		return nil, false
	}
	list, ok := value.([]any)
	if !ok {
		c.problem(path+"."+field, "%q is a list.", field)
	}
	return list, ok
}

// rows is a list of text.
func (c checker) rows(from map[string]any, field, path string) ([]string, bool) {
	list, ok := c.list(from, field, path, true)
	if !ok {
		return nil, false
	}
	rows := make([]string, len(list))
	for i, item := range list {
		row, isText := item.(string)
		if !isText {
			c.problem(fmt.Sprintf("%s.%s[%d]", path, field, i), "A row is text.")
			return nil, false
		}
		rows[i] = row
	}
	return rows, true
}

func (c checker) text(from map[string]any, field, path string, required bool) (string, bool) {
	value, there := from[field]
	if !there {
		if required {
			c.problem(path, "%q is missing.", field)
		}
		return "", false
	}
	s, ok := value.(string)
	if !ok {
		c.problem(path+"."+field, "%q is text.", field)
	}
	return s, ok
}

func (c checker) number(from map[string]any, field, path string) (float64, bool) {
	value, there := from[field]
	if !there {
		return 0, false
	}
	number, ok := value.(json.Number)
	parsed, err := number.Float64()
	if !ok || err != nil {
		c.problem(path+"."+field, "%q is a number.", field)
		return 0, false
	}
	return parsed, true
}

func numberOf(value any) (float64, bool) {
	number, ok := value.(json.Number)
	parsed, err := number.Float64()
	return parsed, ok && err == nil
}

func (c checker) integer(from map[string]any, field, path string, required bool) (int, bool) {
	if _, there := from[field]; !there {
		if required {
			c.problem(path, "%q is missing.", field)
		}
		return 0, false
	}
	number, ok := c.number(from, field, path)
	if !ok {
		return 0, false
	}
	if number != math.Trunc(number) || math.Abs(number) > math.MaxInt32 {
		c.problem(path+"."+field, "%q is a whole number.", field)
		return 0, false
	}
	return int(number), true
}

// pair is a list of two whole numbers.
func (c checker) pair(from map[string]any, field, path string) ([2]int, bool) {
	var out [2]int
	value, there := from[field]
	if !there {
		return out, false
	}
	list, _ := value.([]any)
	for i := range out {
		if len(list) == 2 {
			if number, ok := list[i].(json.Number); ok {
				if whole, err := number.Int64(); err == nil && whole == int64(int32(whole)) {
					out[i] = int(whole)
					continue
				}
			}
		}
		c.problem(path+"."+field, "%q is a list of two whole numbers.", field)
		return out, false
	}
	return out, true
}

func listed(names []string) string {
	if len(names) == 0 {
		return "none"
	}
	return strings.Join(names, ", ")
}

// ---- surface sets ----

func (c checker) checkSet(d *Document, set map[string]any) {
	reliefs, _ := c.object(set, "reliefs", "", false)
	for _, name := range names(reliefs) {
		path := ".reliefs." + name
		if relief, ok := reliefs[name].(map[string]any); ok {
			c.checkRelief(relief, path)
		} else {
			c.problem(path, "A relief is an object with a \"picture\".")
		}
	}
	surfaces, ok := c.object(set, "surfaces", "", true)
	if !ok {
		return
	}
	used := map[string]bool{}
	for _, name := range names(surfaces) {
		path := ".surfaces." + name
		surface, isObject := surfaces[name].(map[string]any)
		if !isObject {
			c.problem(path, "A surface is an object.")
			continue
		}
		switch relief := surface["relief"].(type) {
		case nil:
			if _, there := surface["relief"]; there {
				c.problem(path+".relief", "\"relief\" is the name of a relief or an object with a \"picture\".")
			}
		case string:
			used[relief] = true
			if _, there := reliefs[relief]; !there {
				c.problem(path+".relief", "'%s' is not a relief of this set, which defines %s.", relief, listed(names(reliefs)))
			}
		case map[string]any:
			c.checkRelief(relief, path+".relief")
		default:
			c.problem(path+".relief", "\"relief\" is the name of a relief or an object with a \"picture\".")
		}
		c.checkSurfaceFields(surface, path)
		c.checkWorn(reliefs, surfaces, surface, path)
		if texture, _ := c.text(surface, "texture", path, false); texture != "" {
			if picture, known := d.Textures[localID(texture)]; known {
				if _, err := os.Stat(picture.Path); err != nil {
					c.warn(path+".texture", "The picture of '%s' is not at %s.", texture, picture.Path)
				} else {
					c.checkTint(surface, picture.Path, path)
				}
			}
		}
	}
	for _, name := range names(reliefs) {
		if !used[name] {
			c.warn(".reliefs."+name, "No surface of this set has it.")
		}
	}
}

// checkSurfaceFields matches `tales module validate` checks on surface_set entries, including tone-gated fields
// such as "metalness" and "glow_strength" (which are only read by the voxel_tones shader when "tones" is present).
func (c checker) checkSurfaceFields(surface map[string]any, path string) {
	if color, there := c.text(surface, "color", path, false); there && !hexColor.MatchString(color) {
		c.problem(path+".color", "'%s' is not a colour as #rgb or #rrggbb.", color)
	}
	glow, hasGlow := c.text(surface, "glow", path, false)
	if hasGlow && !hexColor.MatchString(glow) {
		c.problem(path+".glow", "'%s' is not a colour as #rgb or #rrggbb.", glow)
	}
	glowPicture := false
	if raw, there := surface["glow_picture"]; there {
		var ok bool
		if glowPicture, ok = raw.(bool); !ok {
			c.problem(path+".glow_picture", "\"glow_picture\" is true or false.")
		} else if glowPicture && text(surface["texture"]) == "" {
			c.warn(path+".glow_picture", "\"glow_picture\" has no effect without \"texture\".")
		}
	}
	if strength, there := c.number(surface, "glow_strength", path); there {
		if strength < 0 {
			c.problem(path+".glow_strength", "glow_strength is 0 or more, not %g.", strength)
		}
		if _, tonesKeyPresent := surface["tones"]; !tonesKeyPresent {
			c.problem(path+".glow_strength", "Only a surface with \"tones\" reads \"glow_strength\". Add \"tones\": {}, or remove it.")
		}
		if !hasGlow && !glowPicture {
			c.warn(path+".glow_strength", "\"glow_strength\" has no effect without \"glow\" or \"glow_picture\".")
		}
	}
	if roughness, there := c.number(surface, "roughness", path); there && (roughness < 0 || roughness > 1) {
		c.problem(path+".roughness", "roughness runs from 0 to 1, not %g.", roughness)
	}
	if sizeVal, there := surface["size"]; there {
		list, ok := sizeVal.([]any)
		valid := ok && len(list) == 2
		for i := 0; valid && i < 2; i++ {
			n, numOK := numberOf(list[i])
			if !numOK || n <= 0 {
				valid = false
			}
		}
		if !valid {
			c.problem(path+".size", "\"size\" is a list of two numbers above 0.")
		}
	}

	tones, hasTones := c.object(surface, "tones", path, false)
	if metalness, there := c.number(surface, "metalness", path); there {
		if metalness < 0 || metalness > 1 {
			c.problem(path+".metalness", "metalness runs from 0 to 1, not %g.", metalness)
		}
		if _, tonesKeyPresent := surface["tones"]; !tonesKeyPresent {
			c.problem(path+".metalness", "Only a surface with \"tones\" reads \"metalness\".")
		}
	}
	if hasTones {
		c.checkTones(tones, path+".tones")
	}
}

func (c checker) checkTones(tones map[string]any, path string) {
	for _, field := range []string{"cube", "patch", "stretch", "grain"} {
		if v, there := c.number(tones, field, path); there && v < 0 {
			c.problem(path+"."+field, "%s is 0 or more, not %g.", field, v)
		}
	}
	for _, field := range []string{"grime_amount", "odd_share", "odd_clump"} {
		if v, there := c.number(tones, field, path); there && (v < 0 || v > 1) {
			c.problem(path+"."+field, "%s runs from 0 to 1, not %g.", field, v)
		}
	}
	if stretchSize, there := c.number(tones, "stretch_size", path); there && stretchSize <= 0 {
		c.problem(path+".stretch_size", "stretch_size is above 0, not %g.", stretchSize)
	}
	if patchSize, there := c.pair(tones, "patch_size", path); there && (patchSize[0] < 1 || patchSize[1] < 1) {
		c.problem(path+".patch_size", "patch_size is at least [1, 1], not [%d, %d].", patchSize[0], patchSize[1])
	}
	for _, field := range []string{"dark", "light", "grime", "odd"} {
		if col, there := c.text(tones, field, path, false); there && !hexColor.MatchString(col) {
			c.problem(path+"."+field, "'%s' is not a colour as #rgb or #rrggbb.", col)
		}
	}
}

// checkWorn warns where worn cubes would split the plates of the surface they are on: patches go on only between
// materials of equal relief.
func (c checker) checkWorn(reliefs, surfaces, surface map[string]any, path string) {
	worn, _ := c.text(surface, "worn", path, false)
	if worn == "" {
		return
	}
	other, ok := surfaces[worn].(map[string]any)
	if !ok {
		c.problem(path+".worn", "'%s' is not a surface of this set.", worn)
		return
	}
	resolved := func(of map[string]any) any {
		if name, isName := of["relief"].(string); isName {
			return reliefs[name]
		}
		return of["relief"]
	}
	mine, theirs := resolved(surface), resolved(other)
	if mine == nil && theirs == nil {
		return
	}
	a, _ := json.Marshal(mine)
	b, _ := json.Marshal(theirs)
	if string(a) != string(b) {
		c.warn(path+".worn", "It wears to '%s', which has not the same relief, so worn cubes split its plates.", worn)
	}
}

func (c checker) checkRelief(relief map[string]any, path string) {
	rows, ok := c.rows(relief, "picture", path)
	border, hasBorder := c.integer(relief, "border", path, false)
	if hasBorder && (border < 0 || border > MaxBorder) {
		c.problem(path+".border", "border runs from 0 to %d half cubes, not %d.", MaxBorder, border)
		hasBorder = false
	}
	if wear, there := c.number(relief, "wear", path); there && (wear < 0 || wear > 1) {
		c.problem(path+".wear", "wear runs from 0 (crisp) to 1 (heavily chipped), not %g.", wear)
	}
	if !ok {
		return
	}
	var lines []string
	width, shortest := 0, math.MaxInt
	for _, row := range rows {
		if line := strings.TrimSpace(row); line != "" {
			lines = append(lines, line)
			width = max(width, utf8.RuneCountInString(line))
			shortest = min(shortest, utf8.RuneCountInString(line))
		}
	}
	if len(lines) == 0 {
		c.problem(path+".picture", "A picture has at least one row that is not blank: '.' is cut, anything else stays.")
		return
	}
	if shortest < width {
		c.warn(path+".picture", "Its rows are %d to %d long; short ones stay whole past their ends.", shortest, width)
	}
	if most := (min(width, len(lines)) - 1) / 2; hasBorder && border > most {
		c.warn(path+".border", "A picture of %d by %d has room for a border of %d, which the Engine uses in place of %d.", width, len(lines), most, border)
	}
	joined := strings.Join(lines, "")
	if !strings.Contains(joined, ".") {
		c.warn(path+".picture", "Nothing of it is cut.")
		return
	}
	if strings.Trim(joined, ".") == "" {
		c.warn(path+".picture", "All of it is cut, which only sinks the surface.")
		return
	}
	h := len(lines)
	grid := make([]bool, width*h)
	cutCells := 0
	for y, line := range lines {
		x := 0
		for _, r := range line {
			if r == '.' {
				grid[y*width+x] = true
				cutCells++
			}
			x++
		}
	}
	totalCells := width * h
	cutRatio := float64(cutCells) / float64(totalCells)
	if cutRatio > 0.45 {
		c.warn(path+".picture", "%.1f%% of the picture is cut (>45%%); overly porous reliefs create Swiss-cheese grazing artifacts.", cutRatio*100)
	} else if cutRatio < 0.01 {
		c.warn(path+".picture", "Only %.2f%% of the picture is cut (<1%%); cuts may be invisible in-game.", cutRatio*100)
	}
	// Accidental border-box tiling: border >= 1 with a closed rectangular cut ring enclosing solid interior cells.
	if hasBorder && border >= 1 {
		effBorder := min(border, (min(width, h)-1)/2)
		for ring := 0; ring <= effBorder; ring++ {
			if width-2*ring < 3 || h-2*ring < 3 {
				break
			}
			allCut := true
			for x := ring; x < width-ring && allCut; x++ {
				if !grid[ring*width+x] || !grid[(h-1-ring)*width+x] {
					allCut = false
				}
			}
			for y := ring; y < h-ring && allCut; y++ {
				if !grid[y*width+ring] || !grid[y*width+(width-1-ring)] {
					allCut = false
				}
			}
			if !allCut {
				continue
			}
			hasSolidInside := false
			for y := ring + 1; y < h-1-ring && !hasSolidInside; y++ {
				for x := ring + 1; x < width-1-ring; x++ {
					if !grid[y*width+x] {
						hasSolidInside = true
						break
					}
				}
			}
			if hasSolidInside {
				c.warn(path+".border", "border=%d with a full cut ring at inset %d tiles a rectangular frame across wide patches; set border=0 for seamless stone/masonry unless a framed panel plate is intended.", border, ring)
				break
			}
		}
	}
	// Diagonal seam continuity check on repeating patterns (border == 0): catch 0-width diagonal
	// pinches where orthogonal seam runs only touch at a diagonal corner.
	if (!hasBorder || border == 0) && width >= 8 && h >= 8 && cutRatio >= 0.05 && cutRatio <= 0.45 {
		pinches := countDiagonalSeamPinches(grid, width, h)
		if pinches > 0 {
			c.warn(path+".picture", "Detected %d 0-width diagonal seam pinch(es) where cuts only touch diagonally; adjacent stones may merge across corners.", pinches)
		}
	}
}

func countDiagonalSeamPinches(grid []bool, w, h int) int {
	at := func(x, y int) bool {
		return grid[((y%h+h)%h)*w+((x%w+w)%w)]
	}
	hasOrthNeighbor := func(x, y int) bool {
		return at(x-1, y) || at(x+1, y) || at(x, y-1) || at(x, y+1)
	}
	pinches := 0
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			a, b, c, d := at(x, y), at(x+1, y), at(x, y+1), at(x+1, y+1)
			if a && d && !b && !c && hasOrthNeighbor(x, y) && hasOrthNeighbor(x+1, y+1) {
				pinches++
			} else if !a && !d && b && c && hasOrthNeighbor(x+1, y) && hasOrthNeighbor(x, y+1) {
				pinches++
			}
		}
	}
	return pinches
}

// ---- kits ----

// piece is what the rules of a style ask of one.
type piece struct {
	rows          []string
	legend        map[string]any
	width, height int
	columns, up   *[2]int // the repeating columns, and rows from the top
}

func (c checker) checkKit(d *Document, kit map[string]any) {
	resolution, given := c.integer(kit, "resolution", "", false)
	if !given {
		resolution = DefaultResolution
	}
	if resolution < 1 {
		c.problem(".resolution", "resolution is how many cubes a cell is across, at least 1.")
		return
	}
	pieces := map[string]*piece{} // nil for one that is not sound
	specs, _ := c.object(kit, "pieces", "", true)
	for _, name := range names(specs) {
		spec, ok := specs[name].(map[string]any)
		if !ok {
			c.problem(".pieces."+name, "A piece is an object.")
			continue
		}
		pieces[name] = c.checkPiece(spec, ".pieces."+name)
	}
	styles, _ := c.object(kit, "styles", "", true)
	for _, name := range names(styles) {
		style, ok := styles[name].(map[string]any)
		if !ok {
			c.problem(".styles."+name, "A style is an object.")
			continue
		}
		s := styleChecker{checker: c, resolution: resolution, pieces: pieces, names: names(specs), path: ".styles." + name}
		s.check(style)
	}
	set, surfaces := c.checkMaterials(d, kit, styles, specs)
	c.checkThinPieceReliefs(kit, styles, specs, surfaces)
	c.checkThemes(kit, styles, set, surfaces)
}

func surfaceHasRelief(surfaces map[string]any, name string) bool {
	if surfaces == nil || name == "" {
		return false
	}
	spec, ok := surfaces[name].(map[string]any)
	return ok && spec["relief"] != nil
}

func resolvePieceSurfaceName(kit, style map[string]any, surfaces map[string]any, role string) string {
	if role == "" {
		return ""
	}
	if style != nil {
		if mats, ok := style["materials"].(map[string]any); ok {
			if s, ok := mats[role].(string); ok && s != "" {
				return s
			}
		}
	}
	if kit != nil {
		if mats, ok := kit["materials"].(map[string]any); ok {
			if s, ok := mats[role].(string); ok && s != "" {
				return s
			}
		}
	}
	if surfaces != nil {
		if _, ok := surfaces[role]; ok {
			return role
		}
	}
	return ""
}

// checkThinPieceReliefs warns when 1-cube-thick freestanding door leaves or detached thin piece layers
// use a relief-bearing surface: per engine svc_mesh::relief (shows[side] && !shows[side^1]), faces
// whose opposite side is also exposed silently receive zero half-cube relief cuts.
func (c checker) checkThinPieceReliefs(kit, styles, specs, surfaces map[string]any) {
	if surfaces == nil || len(specs) == 0 {
		return
	}
	leafStyles := map[string][]map[string]any{}
	nonLeafStyles := map[string][]map[string]any{}
	addNonLeaf := func(pieceID string, style map[string]any, seen map[string]bool) {
		if pieceID == "" || seen[pieceID] {
			return
		}
		seen[pieceID] = true
		nonLeafStyles[pieceID] = append(nonLeafStyles[pieceID], style)
	}
	for _, sName := range names(styles) {
		style, _ := styles[sName].(map[string]any)
		if style == nil {
			continue
		}
		seen := map[string]bool{}
		if door, _ := style["doorway"].(map[string]any); door != nil {
			if leafID := text(door["leaf"]); leafID != "" {
				leafStyles[leafID] = append(leafStyles[leafID], style)
			}
			addNonLeaf(text(door["frame"]), style, seen)
			addNonLeaf(text(door["lip"]), style, seen)
		}
		for _, field := range []string{"rib", "post", "edge"} {
			addNonLeaf(text(style[field]), style, seen)
		}
		for _, listField := range []string{"bands", "panels", "inserts"} {
			if list, ok := style[listField].([]any); ok {
				for _, item := range list {
					if obj, ok := item.(map[string]any); ok {
						addNonLeaf(text(obj["piece"]), style, seen)
					}
				}
			}
		}
		for _, plane := range []string{"floor", "ceiling"} {
			if planeObj, ok := style[plane].(map[string]any); ok {
				if tiles, ok := planeObj["tiles"].(map[string]any); ok {
					for _, mark := range names(tiles) {
						if choices, ok := tiles[mark].([]any); ok {
							for _, item := range choices {
								if obj, ok := item.(map[string]any); ok {
									addNonLeaf(text(obj["piece"]), style, seen)
								}
							}
						}
					}
				}
			}
		}
	}
	for _, id := range names(specs) {
		spec, ok := specs[id].(map[string]any)
		if !ok {
			continue
		}
		leaves := leafStyles[id]
		others := nonLeafStyles[id]
		if len(leaves) > 0 {
			c.warnThinPieceOnRelief(id, ".pieces."+id, spec, kit, leaves, surfaces, true)
		}
		if len(others) > 0 {
			c.warnThinPieceOnRelief(id, ".pieces."+id, spec, kit, others, surfaces, false)
		}
		if len(leaves) == 0 && len(others) == 0 {
			// Standalone piece not referenced by any style: evaluate with kit-level materials.
			c.warnThinPieceOnRelief(id, ".pieces."+id, spec, kit, []map[string]any{nil}, surfaces, false)
		}
	}
}

func (c checker) warnThinPieceOnRelief(id, path string, spec, kit map[string]any, styleContexts []map[string]any, surfaces map[string]any, isFreestandingLeaf bool) {
	legend, _ := spec["legend"].(map[string]any)
	if len(legend) == 0 {
		return
	}
	warned := map[string]bool{}
	for _, mark := range names(legend) {
		rawLayers, _ := legend[mark].([]any)
		type span struct {
			from, to int
			surface  string
		}
		var solid []span
		for _, item := range rawLayers {
			layer, _ := item.(map[string]any)
			surf, _ := layer["surface"].(string)
			if surf == "" {
				continue
			}
			from, ok1 := intField(layer, "from")
			to, ok2 := intField(layer, "to")
			if !ok1 || !ok2 || from >= to {
				continue
			}
			solid = append(solid, span{from: from, to: to, surface: surf})
		}
		if len(solid) == 0 {
			continue
		}
		minFrom, maxTo := solid[0].from, solid[0].to
		occupied := map[int]bool{}
		for _, s := range solid {
			if s.from < minFrom {
				minFrom = s.from
			}
			if s.to > maxTo {
				maxTo = s.to
			}
			for z := s.from; z < s.to; z++ {
				occupied[z] = true
			}
		}
		for _, s := range solid {
			thinLeaf := isFreestandingLeaf && (maxTo-minFrom) == 1
			detachedThin := s.from >= 1 && (s.to-s.from) == 1 && !occupied[s.from-1] && !occupied[s.to]
			if !thinLeaf && !detachedThin {
				continue
			}
			for _, style := range styleContexts {
				resolved := resolvePieceSurfaceName(kit, style, surfaces, s.surface)
				if !surfaceHasRelief(surfaces, resolved) || warned[resolved] {
					continue
				}
				warned[resolved] = true
				reason := "detached 1-cube-thick layer"
				if thinLeaf {
					reason = "1-cube-thick freestanding door leaf"
				}
				c.warn(path, "Piece '%s' has a %s on relief-bearing surface '%s'; svc_mesh::relief skips faces whose opposite side is also exposed (thicken to >=2 cubes or use a non-relief surface).", id, reason, resolved)
			}
		}
	}
}

func (c checker) checkPiece(spec map[string]any, path string) *piece {
	before := len(c.report.Problems)
	rows, ok := c.rows(spec, "rows", path)
	if ok && (len(rows) == 0 || rows[0] == "") {
		c.problem(path+".rows", "A piece has at least one row of at least one character.")
		ok = false
	}
	legend, hasLegend := c.object(spec, "legend", path, true)
	for _, mark := range names(legend) {
		at := fmt.Sprintf("%s.legend['%s']", path, mark)
		if utf8.RuneCountInString(mark) != 1 || mark == " " {
			c.problem(at, "The legend is keyed by the one character it explains. A space needs no entry: it leaves the wall as it is.")
			continue
		}
		layers, isList := legend[mark].([]any)
		if !isList {
			c.problem(at, "A mark lists its layers.")
			continue
		}
		for i, item := range layers {
			layer, isLayer := item.(map[string]any)
			at := fmt.Sprintf("%s[%d]", at, i)
			if !isLayer {
				c.problem(at, "A layer is an object with \"from\" and \"to\".")
				continue
			}
			from, hasFrom := c.integer(layer, "from", at, true)
			to, hasTo := c.integer(layer, "to", at, true)
			if hasFrom && hasTo && from >= to {
				c.problem(at, "A layer runs from \"from\" up to \"to\", and %d isn't below %d.", from, to)
			}
			c.text(layer, "surface", at, false)
		}
	}
	if !ok || !hasLegend {
		return nil
	}
	out := &piece{rows: rows, legend: legend, width: utf8.RuneCountInString(rows[0]), height: len(rows)}
	for i, row := range rows {
		at := fmt.Sprintf("%s.rows[%d]", path, i)
		if long := utf8.RuneCountInString(row); long != out.width {
			c.problem(at, "Every row of a piece is as long as its first, %d; this one is %d.", out.width, long)
		}
		unknown := ""
		for _, mark := range row {
			if _, there := legend[string(mark)]; mark != ' ' && !there && !strings.ContainsRune(unknown, mark) {
				unknown += string(mark)
				c.problem(at, "'%c' is not in the piece's legend.", mark)
			}
		}
	}
	repeat, _ := c.object(spec, "repeat", path, false)
	out.columns = c.checkRepeat(repeat, "columns", path, out.width)
	out.up = c.checkRepeat(repeat, "rows", path, out.height)
	if size, there := c.pair(spec, "size", path); there {
		for i, side := range []string{"columns", "rows"} {
			asDrawn, grows := []int{out.width, out.height}[i], []*[2]int{out.columns, out.up}[i] != nil
			if !grows && size[i] != asDrawn {
				c.problem(fmt.Sprintf("%s.size[%d]", path, i), "Only repeating %s can be more or fewer than are drawn, %d. Give \"repeat.%s\".", side, asDrawn, side)
			}
		}
	}
	if light, there := c.object(spec, "light", path, false); there {
		at, hasAt := c.pair(light, "at", path+".light")
		if hasAt && (at[0] < 0 || at[0] >= out.width || at[1] < 0 || at[1] >= out.height) {
			c.problem(path+".light.at", "[%d, %d] lies outside the piece, which is %d by %d.", at[0], at[1], out.width, out.height)
		}
	}
	if len(c.report.Problems) > before {
		return nil
	}
	c.checkPieceConnectivity(rows, legend, path)
	return out
}

func (c checker) checkRepeat(repeat map[string]any, side, path string, drawn int) *[2]int {
	span, there := c.pair(repeat, side, path+".repeat")
	if !there {
		return nil
	}
	if span[0] < 0 || span[1] < span[0] || span[1] >= drawn {
		c.problem(path+".repeat."+side, "[first, last] of the %s that repeat, from 0 to %d, not [%d, %d].", side, drawn-1, span[0], span[1])
		return nil
	}
	return &span
}

// surfacesOf is the surface set a definition names with its surfaces, or nil after telling that it is not there.
func (c checker) surfacesOf(d *Document, definition map[string]any) (*Definition, map[string]any) {
	name, _ := c.text(definition, "surfaces", "", true)
	if name == "" {
		return nil, nil
	}
	set := d.setNamed(name)
	if set == nil {
		if d.isLocal(name) {
			c.problem(".surfaces", "There is no surface set '%s' in this file or in one beside it.", name)
		} else {
			c.warn(".surfaces", "The surface set '%s' is in another module, so materials are not checked.", name)
		}
		return nil, nil
	}
	return set, d.surfacesIn(set)
}

// checkMaterials checks that what the kit's pieces are made of is a surface of its set.
func (c checker) checkMaterials(d *Document, kit, styles, specs map[string]any) (*Definition, map[string]any) {
	set, surfaces := c.surfacesOf(d, kit)
	if set == nil {
		return nil, nil
	}
	roles := map[string]any{"main": true}
	named := func(from map[string]any, path string) {
		materials, _ := c.object(from, "materials", path, false)
		for _, role := range names(materials) {
			roles[role] = true
			surface, ok := materials[role].(string)
			if _, there := surfaces[surface]; !ok || !there {
				c.problem(path+".materials."+role, "'%v' is not a surface of %s.", materials[role], set.ID)
			}
		}
	}
	named(kit, "")
	for _, style := range names(styles) {
		if from, ok := styles[style].(map[string]any); ok {
			named(from, ".styles."+style)
		}
	}
	for _, id := range names(specs) {
		spec, _ := specs[id].(map[string]any)
		legend, _ := spec["legend"].(map[string]any)
		for _, mark := range names(legend) {
			layers, _ := legend[mark].([]any)
			for i, item := range layers {
				layer, _ := item.(map[string]any)
				surface, ok := layer["surface"].(string)
				_, isRole := roles[surface]
				_, isSurface := surfaces[surface]
				if ok && !isRole && !isSurface {
					c.problem(fmt.Sprintf(".pieces.%s.legend['%s'][%d].surface", id, mark, i),
						"'%s' is neither one of the kit's materials (%s) nor a surface of %s.", surface, listed(names(roles)), set.ID)
				}
			}
		}
	}
	return set, surfaces
}

type styleChecker struct {
	checker
	resolution int
	pieces     map[string]*piece
	names      []string
	path       string
	bands      map[string]any
}

// piece is the piece a field names; nil where there is none or it is not sound.
func (s styleChecker) piece(from map[string]any, field, path string, required bool) *piece {
	name, ok := s.text(from, field, path, required)
	if !ok {
		return nil
	}
	if found, there := s.pieces[name]; there {
		return found
	}
	s.problem(path+"."+field, "'%s' is not a piece of this kit, which has %s.", name, listed(s.names))
	return nil
}

func (s styleChecker) each(from map[string]any, field string, check func(rule map[string]any, path string)) {
	list, _ := s.list(from, field, s.path, false)
	for i, item := range list {
		path := fmt.Sprintf("%s.%s[%d]", s.path, field, i)
		if rule, ok := item.(map[string]any); ok {
			check(rule, path)
		} else {
			s.problem(path, "An object goes here.")
		}
	}
}

func (s styleChecker) above(from map[string]any, field, path, message string) {
	if number, there := s.number(from, field, path); there && number <= 0 {
		s.problem(path+"."+field, "%s", message)
	}
}

func (s styleChecker) beside(rule map[string]any, path string) {
	for _, field := range []string{"over", "under"} {
		if band, there := s.text(rule, field, path, false); there {
			if _, known := s.bands[band]; !known {
				s.problem(path+"."+field, "'%s' is not a band of this style, which has %s.", band, listed(names(s.bands)))
			}
		}
	}
}

func (s styleChecker) check(style map[string]any) {
	s.bands = map[string]any{}
	s.each(style, "bands", func(band map[string]any, path string) {
		s.piece(band, "piece", path, true)
		s.integer(band, "at", path, false)
		id, ok := s.text(band, "id", path, true)
		if _, twice := s.bands[id]; ok && twice {
			s.problem(path+".id", "Another band of this style is called '%s'.", id)
		}
		s.bands[id] = true
	})
	for _, field := range []string{"rib", "post", "edge"} {
		if upright := s.piece(style, field, s.path, false); upright != nil && upright.up == nil {
			s.problem(s.path+"."+field, "A %s stands from floor to ceiling, and this piece is %d cubes high. Give it \"repeat\": { \"rows\": [first, last] }.", field, upright.height)
		}
	}
	s.each(style, "panels", func(panel map[string]any, path string) {
		if found := s.piece(panel, "piece", path, true); found != nil && (found.columns == nil || found.up == nil) {
			s.problem(path+".piece", "A panel fills the wall between bands and ribs, so it needs \"repeat\" with both columns and rows.")
		}
		s.above(panel, "weight", path, "A weight is above 0.")
		s.beside(panel, path)
	})
	if width, there := s.integer(style, "panel_width", s.path, false); there && width < 1 {
		s.problem(s.path+".panel_width", "panel_width is in cubes, at least 1.")
	}
	bay, _ := s.number(style, "bay", s.path)
	if bay < 0 {
		s.problem(s.path+".bay", "bay is in cells, above 0.")
	}
	widest := math.MaxInt
	if bay > 0 {
		widest = int(bay * float64(s.resolution) * 1.5)
		if name, _ := style["rib"].(string); s.pieces[name] != nil {
			widest -= s.pieces[name].width
		}
	}
	s.each(style, "inserts", func(insert map[string]any, path string) {
		if _, there := insert["every"]; !there {
			s.problem(path, "\"every\" is missing.")
		}
		s.above(insert, "every", path, "\"every\" is one for so many cells of wall, above 0.")
		if found := s.piece(insert, "piece", path, true); found != nil {
			least := found.width
			if found.columns != nil {
				least -= found.columns[1] - found.columns[0] + 1
			}
			if least > widest {
				s.problem(path+".piece", "It is %d cubes wide, and a bay of %g cells is never wider than %d. Make the bay longer or the piece narrower.", least, bay, widest)
			}
		}
		if stand, there := s.text(insert, "stand", path, false); there && stand != "middle" && stand != "bottom" && stand != "top" {
			s.problem(path+".stand", "'%s' is not middle, bottom or top.", stand)
		}
		s.beside(insert, path)
	})
	if doorway, there := s.object(style, "doorway", s.path, false); there {
		path := s.path + ".doorway"
		if frame := s.piece(doorway, "frame", path, false); frame != nil {
			s.checkFrame(frame, path+".frame")
		}
		s.piece(doorway, "lip", path, false)
		s.piece(doorway, "leaf", path, false)
	}
	for _, field := range []string{"floor", "ceiling"} {
		if tiles, there := s.object(style, field, s.path, false); there {
			s.checkTiles(tiles, s.path+"."+field)
		}
	}
}

// checkFrame checks that a frame leaves its opening free: its repeating columns, up to its highest repeating row.
func (s styleChecker) checkFrame(frame *piece, path string) {
	if frame.columns == nil || frame.up == nil {
		s.problem(path, "A frame grows with the opening it goes about. Give it \"repeat\" with both columns and rows.")
		return
	}
	for _, row := range frame.rows[frame.up[0]:] {
		for _, mark := range []rune(row)[frame.columns[0] : frame.columns[1]+1] {
			if layers, _ := frame.legend[string(mark)].([]any); len(layers) > 0 {
				s.problem(path, "The repeating columns of a frame are the opening itself, from its last row up to the highest that repeats, so they stay blank there.")
				return
			}
		}
	}
}

func (s styleChecker) checkTiles(tiles map[string]any, path string) {
	marks, _ := s.object(tiles, "tiles", path, true)
	for _, mark := range names(marks) {
		at := fmt.Sprintf("%s.tiles['%s']", path, mark)
		choices, _ := marks[mark].([]any)
		if utf8.RuneCountInString(mark) != 1 || mark == " " || len(choices) == 0 {
			s.problem(at, "Each tile is keyed by one character of the pattern and lists at least one piece.")
			continue
		}
		for i, item := range choices {
			at := fmt.Sprintf("%s[%d]", at, i)
			choice, ok := item.(map[string]any)
			if !ok {
				s.problem(at, "An object goes here.")
				continue
			}
			if found := s.piece(choice, "piece", at, true); found != nil && (found.width != s.resolution || found.height != s.resolution) {
				s.problem(at+".piece", "A tile covers one cell, %d by %d cubes, and this piece is %d by %d.", s.resolution, s.resolution, found.width, found.height)
			}
			s.above(choice, "weight", at, "A weight is above 0.")
		}
	}
	rows, ok := s.rows(tiles, "rows", path)
	if ok && len(rows) == 0 {
		s.problem(path+".rows", "A pattern has at least one row.")
	}
	for i, row := range rows {
		at := fmt.Sprintf("%s.rows[%d]", path, i)
		if row == "" {
			s.problem(at, "A row of the pattern has at least one character.")
		}
		unknown := ""
		for _, mark := range row {
			if _, there := marks[string(mark)]; mark != ' ' && !there && !strings.ContainsRune(unknown, mark) {
				unknown += string(mark)
				s.problem(at, "'%c' is not one of the pattern's tiles.", mark)
			}
		}
	}
}
