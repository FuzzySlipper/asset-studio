package voxelkit

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"unicode/utf8"
)

// MaxModel is the most cubes along a side of a model.
const MaxModel = 128

// mostRepeats is how many boxes the game lets one stand for.
const mostRepeats = 64

// body is the part of a model that a mark is of where it does not say.
const body = "body"

// moves is what each motion of a clip moves, so that no two of one part pull at the same.
var moves = map[string]string{"bob": "place", "pulse": "size", "spin": "turn", "wobble": "turn", "burst": "size", "shatter": ""}

// triple is a list of three numbers.
func (c checker) triple(from map[string]any, field, path string, required bool) ([3]float64, bool) {
	var out [3]float64
	value, there := from[field]
	if !there {
		if required {
			c.problem(path, "%q is missing.", field)
		}
		return out, false
	}
	list, _ := value.([]any)
	for i := range out {
		if len(list) == 3 {
			if number, ok := list[i].(json.Number); ok {
				if parsed, err := number.Float64(); err == nil {
					out[i] = parsed
					continue
				}
			}
		}
		c.problem(path+"."+field, "%q is a list of three numbers: east, south, up.", field)
		return out, false
	}
	return out, true
}

func (c checker) wholeTriple(from map[string]any, field string, required bool) ([3]int, bool) {
	var out [3]int
	numbers, ok := c.triple(from, field, "", required)
	for i, number := range numbers {
		if ok && (number != math.Trunc(number) || math.Abs(number) > 1e6) {
			c.problem("."+field, "%q is in whole cubes.", field)
			return out, false
		}
		out[i] = int(number)
	}
	return out, ok
}

// checkModel checks a voxel_model, which the lab and the CLI read and the game never sees.
func (c checker) checkModel(d *Document, model Definition) {
	spec := model.JSON
	if model.ID == "" {
		c.problem("", "\"id\" is missing.")
	} else if strings.ContainsAny(model.ID, "/:. ") {
		c.problem(".id", "'%s' is not an id: letters, digits and underscores.", model.ID)
	}
	for _, other := range d.Models {
		if other.ID == model.ID && other.Where < model.Where && other.File == model.File {
			c.problem(".id", "Another model of the file is called '%s'.", model.ID)
			break
		}
	}
	if cube, there := c.number(spec, "cube", ""); there && !(cube > 0 && cube <= 1) {
		c.problem(".cube", "cube is how many metres a cube is across, above 0 and at most 1, not %g.", cube)
	}
	size, hasSize := c.wholeTriple(spec, "size", true)
	for _, edge := range size {
		if hasSize && (edge < 1 || edge > MaxModel) {
			c.problem(".size", "A model is 1 to %d cubes a side, not %d by %d by %d.", MaxModel, size[0], size[1], size[2])
			hasSize = false
		}
	}
	c.wholeTriple(spec, "min", false)

	_, surfaces := c.surfacesOf(d, model)
	set := text(spec["surfaces"])
	parts := map[string]bool{body: true}
	drawn := map[string]bool{} // parts with cubes
	partOf := map[string]string{}
	legend, _ := c.object(spec, "legend", "", true)
	for _, mark := range names(legend) {
		at := fmt.Sprintf(".legend['%s']", mark)
		if utf8.RuneCountInString(mark) != 1 || mark == " " || mark == "." {
			c.problem(at, "The legend is keyed by the one character it explains. '.' and a space are empty and need no entry.")
			continue
		}
		surface, part := "", body
		switch entry := legend[mark].(type) {
		case string:
			surface = entry
		case map[string]any:
			surface, _ = c.text(entry, "surface", at, true)
			if given, there := c.text(entry, "part", at, false); there {
				part = given
			}
		default:
			c.problem(at, "A mark is the name of a surface, or an object with a \"surface\" and a \"part\".")
			continue
		}
		if _, there := surfaces[surface]; surfaces != nil && surface != "" && !there {
			c.problem(at, "'%s' is not a surface of %s.", surface, set)
		}
		if part == "" || part == "root" || strings.ContainsAny(part, ". ") {
			c.problem(at, "'%s' is not a name for a part; root is the joint that all of them hang on.", part)
		}
		parts[part], partOf[mark] = true, part
	}
	used := c.checkLayers(spec, size, hasSize, legend)
	for mark := range used {
		drawn[partOf[mark]] = true
	}
	for _, mark := range names(legend) {
		if used != nil && !used[mark] {
			c.warn(fmt.Sprintf(".legend['%s']", mark), "Nothing is drawn with it.")
		}
	}

	specs, _ := c.object(spec, "parts", "", false)
	parents := map[string]string{}
	for _, name := range names(specs) {
		at := ".parts." + name
		part, ok := specs[name].(map[string]any)
		if !ok {
			c.problem(at, "A part is an object with a \"pivot\" or a \"parent\".")
			continue
		}
		c.triple(part, "pivot", at, false)
		if parent, there := c.text(part, "parent", at, false); there {
			parents[name] = parent
			if _, listed := specs[parent]; !parts[parent] && !listed {
				c.problem(at+".parent", "'%s' is not a part of the model, which has %s.", parent, listedSet(parts))
			}
		}
		if used != nil && !drawn[name] {
			c.warn(at, "No mark of the legend is of this part.")
		}
		parts[name] = true
	}
	for _, name := range names(specs) {
		at := name
		for range len(specs) + 1 {
			at = parents[at]
			if at == name {
				c.problem(".parts."+name+".parent", "It hangs on itself.")
			}
			if at == name || at == "" {
				break
			}
		}
	}
	c.checkClips(spec, parts)
}

func listedSet(set map[string]bool) string {
	out := make([]string, 0, len(set))
	for name := range set {
		out = append(out, name)
	}
	sort.Strings(out)
	return listed(out)
}

// checkLayers gives the marks that are drawn with, or nil where the layers are not sound.
func (c checker) checkLayers(spec map[string]any, size [3]int, hasSize bool, legend map[string]any) map[string]bool {
	layers, ok := c.list(spec, "layers", "", true)
	if !ok {
		return nil
	}
	used := map[string]bool{}
	sound := true
	high := 0
	for i, item := range layers {
		at := fmt.Sprintf(".layers[%d]", i)
		layer, isLayer := item.(map[string]any)
		if !isLayer {
			c.problem(at, "A layer is an object with \"rows\", from north to south.")
			sound = false
			continue
		}
		times, given := c.integer(layer, "times", at, false)
		if !given {
			times = 1
		} else if times < 1 {
			c.problem(at+".times", "times is how many layers are like this one, at least 1.")
			times = 1
		}
		high += times
		rows, isRows := c.rows(layer, "rows", at)
		if !isRows {
			sound = false
			continue
		}
		if hasSize && len(rows) != size[1] {
			c.problem(at+".rows", "A layer has a row for every cube to the south, %d, not %d.", size[1], len(rows))
		}
		for row, marks := range rows {
			at := fmt.Sprintf("%s.rows[%d]", at, row)
			if long := utf8.RuneCountInString(marks); hasSize && long != size[0] {
				c.problem(at, "A row has a character for every cube to the east, %d, not %d.", size[0], long)
			}
			unknown := ""
			for _, mark := range marks {
				if mark == '.' || mark == ' ' {
					continue
				}
				if _, there := legend[string(mark)]; !there && !strings.ContainsRune(unknown, mark) {
					unknown += string(mark)
					c.problem(at, "'%c' is not in the model's legend.", mark)
				}
				used[string(mark)] = true
			}
		}
	}
	if hasSize && sound && high != size[2] {
		c.problem(".layers", "The layers are %d high with their times, and the model is %d.", high, size[2])
	}
	if sound && len(used) == 0 {
		c.warn(".layers", "The model has no cubes.")
	}
	if !sound {
		return nil
	}
	return used
}

func (c checker) checkClips(spec map[string]any, parts map[string]bool) {
	clips, _ := c.object(spec, "clips", "", false)
	for _, name := range names(clips) {
		at := ".clips." + name
		clip, ok := clips[name].(map[string]any)
		if !ok {
			c.problem(at, "A clip is an object with \"motions\".")
			continue
		}
		if seconds, there := c.number(clip, "seconds", at); there && !(seconds > 0 && seconds <= 60) {
			c.problem(at+".seconds", "A clip runs for more than 0 and at most 60 seconds, not %g.", seconds)
		}
		motions, _ := c.list(clip, "motions", at, true)
		taken := map[string]string{}
		for i, item := range motions {
			at := fmt.Sprintf("%s.motions[%d]", at, i)
			motion, isMotion := item.(map[string]any)
			if !isMotion {
				c.problem(at, "A motion is an object with \"motion\" and \"part\".")
				continue
			}
			kind, _ := c.text(motion, "motion", at, true)
			moved, known := moves[kind]
			if kind != "" && !known {
				c.problem(at+".motion", "'%s' is not a motion; there are bob, burst, pulse, shatter, spin and wobble.", kind)
				continue
			}
			c.number(motion, "amount", at)
			part, given := c.text(motion, "part", at, false)
			if !given {
				part = body
			}
			if !parts[part] {
				c.problem(at+".part", "'%s' is not a part of the model, which has %s.", part, listedSet(parts))
			}
			if kind == "shatter" {
				part, moved = "", "piece" // of the whole model
			}
			if other, there := taken[part+"/"+moved]; there {
				c.problem(at, "%s moves the same as %s does in this clip.", kind, other)
			}
			taken[part+"/"+moved] = kind
		}
	}
}

// checkShapes checks the props of an area as VoxelDomain does, and warns of boxes that miss its cubes.
func (c checker) checkShapes(d *Document, shapes Shapes) {
	var surfaces map[string]any
	if set := d.setNamed(shapes.Surfaces); set != nil {
		surfaces, _ = set.JSON["surfaces"].(map[string]any)
	} else if shapes.Surfaces == "" && len(d.Sets) > 0 {
		surfaces, _ = d.Sets[0].JSON["surfaces"].(map[string]any) // boxes alone, checked against what was given with them
	} else {
		c.warn("", "The surface set '%s' is not found, so surfaces are not checked.", shapes.Surfaces)
	}
	for _, name := range names(shapes.JSON) {
		boxes, ok := shapes.JSON[name].([]any)
		if !ok {
			c.problem("."+name, "A prop is a list of boxes.")
			continue
		}
		off := -1
		for i, item := range boxes {
			at := fmt.Sprintf(".%s[%d]", name, i)
			box, isBox := item.(map[string]any)
			if !isBox {
				c.problem(at, "A box is an object with \"min\" and \"max\".")
				continue
			}
			low, hasLow := c.triple(box, "min", at, true)
			high, hasHigh := c.triple(box, "max", at, true)
			edges := append(low[:], high[:]...)
			if hasLow && hasHigh && (low[0] >= high[0] || low[1] >= high[1] || low[2] >= high[2]) {
				c.warn(at, "Its \"min\" is not below its \"max\" on every side, so it is nothing.")
			}
			surface, given := c.text(box, "surface", at, false)
			if _, there := surfaces[surface]; given && surfaces != nil && !there {
				c.problem(at+".surface", "'%s' is not a surface of the set, which has %s.", surface, listed(names(surfaces)))
			}
			if repeat, there := c.object(box, "repeat", at, false); there {
				by, _ := c.triple(repeat, "by", at+".repeat", true)
				edges = append(edges, by[:]...)
				if times, ok := c.integer(repeat, "times", at+".repeat", true); ok && (times < 1 || times > mostRepeats) {
					c.problem(at+".repeat.times", "times is how many boxes there are, with the first: 1 to %d.", mostRepeats)
				}
			}
			for _, edge := range edges {
				if cubes := edge * shapes.Resolution; off < 0 && math.Abs(cubes-math.Round(cubes)) > 1e-3 {
					off = i
				}
			}
		}
		if off >= 0 {
			c.warn(fmt.Sprintf(".%s[%d]", name, off), "It ends inside a cube of the area, which has %g to a cell, so the game moves its edge.", shapes.Resolution)
		}
	}
}

// ProblemsOf are the problems of one model, by its id, or prop, by its name or `<definition>/<name>`; without a name,
// those of the first model, or else of the first prop.
func (d *Document) ProblemsOf(subject string) []Problem {
	report := Report{}
	for _, model := range d.Models {
		if subject == "" || model.ID == subject {
			d.checker(model, &report).checkModel(d, model)
			return report.Problems
		}
	}
	for _, shapes := range d.Shapes {
		for _, name := range names(shapes.JSON) {
			if subject == "" || name == subject || shapes.Owner+"/"+name == subject {
				one := shapes
				one.JSON = map[string]any{name: shapes.JSON[name]}
				if subject == "" {
					one.JSON = shapes.JSON // which one is first is not known here
				}
				checker{file: d.Files[shapes.File].Path, where: shapes.Where, report: &report}.checkShapes(d, one)
				return report.Problems
			}
		}
	}
	return nil // whoever looks for it says that it is not there
}

// FileOf is the path of the file with a surface set, or blank.
func (d *Document) FileOf(surfaces string) string {
	if set := d.setNamed(surfaces); set != nil {
		return d.Files[set.File].Path
	}
	return ""
}
