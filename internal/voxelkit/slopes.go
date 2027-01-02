package voxelkit

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// VoxelShape matches upstream `core_voxel::VoxelShape` (`0` = cube, `1..12` = slopes, `13..20` = outer corners, `21..28` = inner corners).
type VoxelShape uint8

const (
	ShapeCube       VoxelShape = 0
	shapeSlopesBase VoxelShape = 1
	shapeOuterBase  VoxelShape = 13
	shapeInnerBase  VoxelShape = 21
	shapeEnd        VoxelShape = 29

	// FirstCutVariant..LastCutVariant are reserved for cubes with a slope in `rusty-engine`.
	FirstCutVariant = 2048
	LastCutVariant  = 4095
	// MostCutVariant is the highest custom variant allowed on a sloped cube.
	MostCutVariant = 63
	// FirstPicturedVariant is where pictured cube variants begin in `rusty-engine`.
	FirstPicturedVariant = 4096
)

// IsCube reports whether s is a whole cube.
func (s VoxelShape) IsCube() bool {
	return s == 0 || s >= shapeEnd
}

// IsInner reports whether s is an inner corner.
func (s VoxelShape) IsInner() bool {
	return s >= shapeInnerBase && s < shapeEnd
}

// ShapeToward returns the slope or corner looking along faces ([east, up, south], each -1/0/1).
func ShapeToward(faces [3]int8, inner bool) (VoxelShape, bool) {
	sign := func(axis int) uint8 {
		if faces[axis%3] > 0 {
			return 1
		}
		return 0
	}
	level := 0
	for _, f := range faces {
		if f == 0 {
			level++
		}
	}
	switch {
	case level == 0:
		corner := sign(0) | (sign(1) << 1) | (sign(2) << 2)
		if inner {
			return shapeInnerBase + VoxelShape(corner), true
		}
		return shapeOuterBase + VoxelShape(corner), true
	case level == 1 && !inner:
		along := 0
		for i, f := range faces {
			if f == 0 {
				along = i
				break
			}
		}
		return shapeSlopesBase + VoxelShape(4*along) + VoxelShape(sign(along+1)|(sign(along+2)<<1)), true
	default:
		return ShapeCube, false
	}
}

// Faces returns where the cut looks along [east, up, south]; [0,0,0] for a cube.
func (s VoxelShape) Faces() [3]int8 {
	step := func(bits uint8, at uint8) int8 {
		if (bits>>at)&1 != 0 {
			return 1
		}
		return -1
	}
	switch {
	case s >= shapeSlopesBase && s < shapeOuterBase:
		off := uint8(s - shapeSlopesBase)
		along, bits := int(off/4), off%4
		var faces [3]int8
		faces[(along+1)%3] = step(bits, 0)
		faces[(along+2)%3] = step(bits, 1)
		return faces
	case s >= shapeOuterBase && s < shapeEnd:
		bits := uint8(s-shapeOuterBase) % 8
		return [3]int8{step(bits, 0), step(bits, 1), step(bits, 2)}
	default:
		return [3]int8{}
	}
}

// Name returns the canonical upstream slope phrase for s.
func (s VoxelShape) Name() string {
	if s.IsCube() {
		return "cube"
	}
	faces := s.Faces()
	var words []string
	if s.IsInner() {
		words = append(words, "inner")
	}
	switch {
	case faces[1] > 0:
		words = append(words, "top")
	case faces[1] < 0:
		words = append(words, "under")
	}
	switch {
	case faces[2] < 0:
		words = append(words, "north")
	case faces[2] > 0:
		words = append(words, "south")
	}
	switch {
	case faces[0] > 0:
		words = append(words, "east")
	case faces[0] < 0:
		words = append(words, "west")
	}
	return strings.Join(words, " ")
}

var slopeSides = map[string][3]int8{
	"north": {0, 0, -1},
	"east":  {1, 0, 0},
	"south": {0, 0, 1},
	"west":  {-1, 0, 0},
	"top":   {0, 1, 0},
	"under": {0, -1, 0},
}

// ParseSlopeWords parses a single slope phrase matching upstream `source.rs::shapes_named`.
func ParseSlopeWords(words string) (shapes []VoxelShape, exact bool, ok bool) {
	ofCorners := func(faces [3]int8) []VoxelShape {
		var out []VoxelShape
		if outer, good := ShapeToward(faces, false); good {
			out = append(out, outer)
		}
		if inner, good := ShapeToward(faces, true); good {
			out = append(out, inner)
		}
		return out
	}
	steps := [2]int8{-1, 1}
	if words == "sides" {
		for _, x := range steps {
			for _, z := range steps {
				shapes = append(shapes, ofCorners([3]int8{x, 0, z})...)
			}
		}
		return shapes, false, true
	}
	inner := false
	rest := words
	if strings.HasPrefix(words, "inner ") {
		inner = true
		rest = strings.TrimPrefix(words, "inner ")
	}
	parts := strings.Fields(rest)
	if len(parts) == 0 {
		return nil, false, false
	}
	var faces [3]int8
	for _, side := range parts {
		step, found := slopeSides[side]
		if !found {
			return nil, false, false
		}
		axis := 0
		for i, v := range step {
			if v != 0 {
				axis = i
				break
			}
		}
		if faces[axis] != 0 {
			return nil, false, false
		}
		faces[axis] = step[axis]
	}
	nonzero := 0
	for _, f := range faces {
		if f != 0 {
			nonzero++
		}
	}
	if nonzero > 1 {
		shape, good := ShapeToward(faces, inner)
		if !good {
			return nil, false, false
		}
		return []VoxelShape{shape}, true, true
	}
	if inner || nonzero == 0 {
		return nil, false, false
	}
	axis := 0
	for i, f := range faces {
		if f != 0 {
			axis = i
			break
		}
	}
	withUV := func(u, v int8) [3]int8 {
		next := faces
		next[(axis+1)%3] = u
		next[(axis+2)%3] = v
		return next
	}
	for _, u := range steps {
		for _, v := range steps {
			shapes = append(shapes, ofCorners(withUV(u, v))...)
		}
	}
	for _, uv := range [4][2]int8{{1, 0}, {-1, 0}, {0, 1}, {0, -1}} {
		shapes = append(shapes, ofCorners(withUV(uv[0], uv[1]))...)
	}
	return shapes, false, true
}

// ParseSlopeSpec validates a JSON `legend[mark].slope` value (string or non-empty []string).
func ParseSlopeSpec(raw any) (phrases []string, shapes []VoxelShape, exact bool, errMsg string) {
	switch v := raw.(type) {
	case string:
		if strings.TrimSpace(v) == "" {
			return nil, nil, false, `"slope" must be a non-empty slope name or list of slope names.`
		}
		phrases = []string{v}
	case []any:
		if len(v) == 0 {
			return nil, nil, false, `"slope" list must not be empty.`
		}
		for i, item := range v {
			s, ok := item.(string)
			if !ok {
				return nil, nil, false, fmt.Sprintf(`slope[%d] must be a string.`, i)
			}
			phrases = append(phrases, s)
		}
	case []string:
		if len(v) == 0 {
			return nil, nil, false, `"slope" list must not be empty.`
		}
		phrases = append(phrases, v...)
	default:
		return nil, nil, false, `"slope" is a slope name (e.g. "top south", "top", "sides") or a list of them.`
	}

	exact = len(phrases) == 1
	for _, p := range phrases {
		got, gotExact, ok := ParseSlopeWords(p)
		if !ok {
			return nil, nil, false, fmt.Sprintf("'%s' is not a slope: use two or three meeting sides, 'inner' with three, one side alone, or 'sides'.", p)
		}
		shapes = append(shapes, got...)
		exact = exact && gotExact
	}
	return phrases, shapes, exact, ""
}

// ParseSlopeInput parses a CLI comma-separated slope string into a JSON-ready string or []string.
func ParseSlopeInput(raw string) (any, error) {
	parts := strings.Split(raw, ",")
	var phrases []string
	for _, part := range parts {
		clean := strings.Join(strings.Fields(part), " ")
		if clean != "" {
			phrases = append(phrases, clean)
		}
	}
	if len(phrases) == 0 {
		return nil, fmt.Errorf("slope specification is empty")
	}
	for _, p := range phrases {
		if _, _, ok := ParseSlopeWords(p); !ok {
			return nil, fmt.Errorf("invalid slope %q: use two or three meeting sides, 'inner' with three, one side alone, or 'sides'", p)
		}
	}
	if len(phrases) == 1 {
		return phrases[0], nil
	}
	return phrases, nil
}

// MarkSlopeReport summarizes resolved slope geometry for one legend mark.
type MarkSlopeReport struct {
	Mark    string         `json:"mark"`
	Surface string         `json:"surface"`
	Slope   any            `json:"slope,omitempty"`
	Cubes   int            `json:"cubes"`
	Sloped  int            `json:"sloped"`
	Shapes  map[string]int `json:"shapes,omitempty"`
}

// SlopeAnalysis holds resolved per-cell shapes and per-mark summaries for a voxel_model.
type SlopeAnalysis struct {
	// Size in [east, up, south].
	Size [3]int
	// Low corner in [east, up, south] from origin.
	Corner [3]int
	// Per-cell mark index (0 = empty, 1..len(Marks)) indexed by x + w*(y + h*z).
	Cells []uint16
	// Per-cell resolved VoxelShape indexed by x + w*(y + h*z).
	Shapes []VoxelShape
	// Ordered mark names (1-based index into Marks corresponds to Cells).
	Marks []string
	// Total solid cubes and total cubes with a non-cube shape.
	TotalCubes  int
	SlopedCubes int
	// Per-mark reports in sorted mark order.
	ByMark []MarkSlopeReport
}

func (a *SlopeAnalysis) cellIndex(x, y, z int) int {
	return x + a.Size[0]*(y+a.Size[1]*z)
}

func (a *SlopeAnalysis) stands(x, y, z int) bool {
	if x < 0 || y < 0 || z < 0 || x >= a.Size[0] || y >= a.Size[1] || z >= a.Size[2] {
		return false
	}
	return a.Cells[a.cellIndex(x, y, z)] > 0
}

func (a *SlopeAnalysis) isEdge(x, y, z int, shape VoxelShape) bool {
	faces := shape.Faces()
	if shape.IsInner() {
		return !a.stands(x, y+int(faces[1]), z) &&
			a.stands(x+int(faces[0]), y, z) &&
			a.stands(x, y, z+int(faces[2])) &&
			!a.stands(x+int(faces[0]), y, z+int(faces[2]))
	}
	for axis := range 3 {
		f := int(faces[axis])
		if f == 0 {
			continue
		}
		var dOut [3]int
		dOut[axis] = f
		if a.stands(x+dOut[0], y+dOut[1], z+dOut[2]) {
			return false
		}
		if axis != 1 && !a.stands(x-dOut[0], y-dOut[1], z-dOut[2]) {
			return false
		}
	}
	return true
}

// ResolveModelSlopes parses a voxel_model's layers and legend and resolves per-cell shapes matching upstream `rusty-engine`.
func ResolveModelSlopes(spec map[string]any, size [3]int) *SlopeAnalysis {
	if size[0] < 1 || size[1] < 1 || size[2] < 1 {
		return nil
	}
	// Spec size is [east, south, up]; grid size is [east, up, south].
	w, h, d := size[0], size[2], size[1]
	total := w * h * d
	if total <= 0 {
		return nil
	}
	corner := [3]int{-(w / 2), 0, -(d / 2)}
	if rawMin, ok := spec["min"].([]any); ok && len(rawMin) == 3 {
		var vals [3]int
		good := true
		for i := range 3 {
			if n, ok := rawMin[i].(json.Number); ok {
				if f, err := n.Float64(); err == nil {
					vals[i] = int(f)
					continue
				}
			}
			good = false
		}
		if good {
			corner = [3]int{vals[0], vals[2], vals[1]}
		}
	}
	legend, _ := spec["legend"].(map[string]any)
	markNames := names(legend)
	markIndex := make(map[rune]uint16, len(markNames))
	surfaces := make([]string, len(markNames))
	rawSlopes := make([]any, len(markNames))
	type rule struct {
		shapes []VoxelShape
		exact  bool
	}
	rules := make([]*rule, len(markNames))
	for i, m := range markNames {
		r := []rune(m)
		if len(r) == 1 {
			markIndex[r[0]] = uint16(i + 1)
		}
		switch e := legend[m].(type) {
		case string:
			surfaces[i] = e
		case map[string]any:
			surfaces[i] = text(e["surface"])
			if raw, has := e["slope"]; has {
				rawSlopes[i] = raw
				if _, shapes, exact, errMsg := ParseSlopeSpec(raw); errMsg == "" {
					rules[i] = &rule{shapes: shapes, exact: exact}
				}
			}
		}
	}
	analysis := &SlopeAnalysis{
		Size:   [3]int{w, h, d},
		Corner: corner,
		Cells:  make([]uint16, total),
		Shapes: make([]VoxelShape, total),
		Marks:  markNames,
		ByMark: make([]MarkSlopeReport, len(markNames)),
	}
	for i, m := range markNames {
		analysis.ByMark[i] = MarkSlopeReport{
			Mark:    m,
			Surface: surfaces[i],
			Slope:   rawSlopes[i],
		}
	}
	layers, _ := spec["layers"].([]any)
	level := 0
	for _, item := range layers {
		layer, _ := item.(map[string]any)
		if layer == nil {
			continue
		}
		times := 1
		if n, ok := layer["times"].(json.Number); ok {
			if f, err := n.Float64(); err == nil && int(f) >= 1 {
				times = int(f)
			}
		}
		rows, _ := layer["rows"].([]any)
		for z, rowVal := range rows {
			if z >= d {
				break
			}
			for x, ch := range []rune(text(rowVal)) {
				if x >= w {
					break
				}
				idx, ok := markIndex[ch]
				if !ok {
					continue
				}
				for y := level; y < level+times && y < h; y++ {
					analysis.Cells[analysis.cellIndex(x, y, z)] = idx
				}
			}
		}
		level += times
	}
	for z := range d {
		for y := range h {
			for x := range w {
				at := analysis.cellIndex(x, y, z)
				slot := analysis.Cells[at]
				if slot == 0 {
					continue
				}
				analysis.TotalCubes++
				rep := &analysis.ByMark[slot-1]
				rep.Cubes++
				r := rules[slot-1]
				if r == nil {
					continue
				}
				var shape VoxelShape
				if r.exact {
					shape = r.shapes[0]
				} else {
					for _, cand := range r.shapes {
						if analysis.isEdge(x, y, z, cand) {
							shape = cand
							break
						}
					}
				}
				if !shape.IsCube() {
					analysis.Shapes[at] = shape
					analysis.SlopedCubes++
					rep.Sloped++
					if rep.Shapes == nil {
						rep.Shapes = map[string]int{}
					}
					rep.Shapes[shape.Name()]++
				}
			}
		}
	}
	return analysis
}

// SortedShapeNames returns shape names sorted alphabetically for deterministic CLI display.
func SortedShapeNames(m map[string]int) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// OutermostSloped returns the [east, south, up] coordinate of the first sloped cube
// seen from `side` matching any of `marks`, or ok=false if none are sloped.
func (a *SlopeAnalysis) OutermostSloped(side string, marks []string) ([3]int, bool) {
	if a == nil || a.SlopedCubes == 0 {
		return [3]int{}, false
	}
	wanted := map[uint16]bool{}
	markToSlot := map[string]uint16{}
	for i, m := range a.Marks {
		markToSlot[m] = uint16(i + 1)
	}
	for _, m := range marks {
		if slot, ok := markToSlot[m]; ok {
			wanted[slot] = true
		}
	}
	if len(wanted) == 0 {
		return [3]int{}, false
	}
	axis, far := 2, true
	switch side {
	case "east":
		axis, far = 0, true
	case "west":
		axis, far = 0, false
	case "top":
		axis, far = 1, true
	case "under":
		axis, far = 1, false
	case "south":
		axis, far = 2, true
	case "north":
		axis, far = 2, false
	}
	type hit struct {
		depth int
		xyz   [3]int
	}
	first := map[[2]int]hit{}
	for z := range a.Size[2] {
		for y := range a.Size[1] {
			for x := range a.Size[0] {
				at := a.cellIndex(x, y, z)
				if !wanted[a.Cells[at]] {
					continue
				}
				xyz := [3]int{x, y, z}
				depth := xyz[axis]
				var key [2]int
				switch axis {
				case 0:
					key = [2]int{y, z}
				case 1:
					key = [2]int{x, z}
				default:
					key = [2]int{x, y}
				}
				prev, exists := first[key]
				if !exists || ((depth > prev.depth) == far && depth != prev.depth) {
					first[key] = hit{depth: depth, xyz: xyz}
				}
			}
		}
	}
	// Deterministic order over rays.
	keys := make([][2]int, 0, len(first))
	for k := range first {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i][1] != keys[j][1] {
			return keys[i][1] < keys[j][1]
		}
		return keys[i][0] < keys[j][0]
	})
	for _, k := range keys {
		xyz := first[k].xyz
		if !a.Shapes[a.cellIndex(xyz[0], xyz[1], xyz[2])].IsCube() {
			// Return [east, south, up] relative to origin matching `source.rs::said`.
			return [3]int{xyz[0] + a.Corner[0], xyz[2] + a.Corner[2], xyz[1] + a.Corner[1]}, true
		}
	}
	return [3]int{}, false
}
