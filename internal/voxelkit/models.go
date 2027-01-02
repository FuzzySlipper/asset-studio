package voxelkit

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
)

// MaxModel is the most cubes along a side of a model.
const MaxModel = 256

// mostVariant is the last of the looks a cube may have in the game.
const mostVariant = 8191

var wholeColor = regexp.MustCompile("^#[0-9a-fA-F]{6}$")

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
	low, placed := c.wholeTriple(spec, "min", false)
	if !placed {
		low = [3]int{-(size[0] / 2), -(size[1] / 2), 0}
	}
	stands := c.checkStands(spec, size, low, hasSize)

	_, surfaces := c.surfacesOf(d, model.JSON)
	set := text(spec["surfaces"])
	parts := map[string]bool{body: true}
	drawn := map[string]bool{} // parts with cubes
	partOf := map[string]string{}
	fixes := map[string]bool{} // marks that hold it
	pictures, _ := spec["pictures"].(map[string]any)
	hasPictures := len(pictures) > 0
	legend, _ := c.object(spec, "legend", "", true)
	for _, mark := range names(legend) {
		at := fmt.Sprintf(".legend['%s']", mark)
		if utf8.RuneCountInString(mark) != 1 || mark == " " || mark == "." {
			c.problem(at, "The legend is keyed by the one character it explains. '.' and a space are empty and need no entry.")
			continue
		}
		surface, part := "", body
		hasSlope := false
		switch entry := legend[mark].(type) {
		case string:
			surface = entry
		case map[string]any:
			surface, _ = c.text(entry, "surface", at, true)
			if given, there := c.text(entry, "part", at, false); there {
				part = given
			}
			if held, there := entry["held"]; there {
				is, sound := held.(bool)
				if !sound {
					c.problem(at+".held", "\"held\" is true or false.")
				}
				fixes[mark] = is
			}
			if rawSlope, there := entry["slope"]; there {
				if _, _, _, errMsg := ParseSlopeSpec(rawSlope); errMsg != "" {
					c.problem(at+".slope", "%s", errMsg)
				} else {
					hasSlope = true
				}
			}
			if turn, there := c.integer(entry, "turn", at, false); there && (turn < 0 || turn > 3) {
				c.problem(at+".turn", "turn is how many quarter turns a picture is given, 0 to 3, not %d.", turn)
			}
			if variant, there := c.integer(entry, "variant", at, false); there {
				switch {
				case variant < 0 || variant > mostVariant:
					c.problem(at+".variant", "variant is one of a surface's looks in the game, 0 to %d, not %d.", mostVariant, variant)
				case hasSlope && variant > MostCutVariant:
					c.problem(at+".variant", "A mark with a slope may use variant 0 to %d, not %d.", MostCutVariant, variant)
				case !hasSlope && variant >= FirstCutVariant && variant <= LastCutVariant:
					c.problem(at+".variant", "variant %d to %d are reserved for cubes with a slope.", FirstCutVariant, LastCutVariant)
				case hasPictures && variant >= FirstPicturedVariant:
					c.problem(at+".variant", "In a model with pictures, variant is at most %d, not %d.", FirstCutVariant-1, variant)
				}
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
	holds := false
	for mark, is := range fixes {
		holds = holds || is && (used == nil || used[mark])
	}
	if stands != "floor" && !holds {
		c.warn(".legend", "No cube is \"held\", so in a game nothing holds it to its %s.", stands)
	}
	lit := c.checkLamps(spec, legend, used)
	var slopes *SlopeAnalysis
	if hasSize && hasPictures {
		slopes = ResolveModelSlopes(spec, size)
	}
	c.checkPictures(spec, legend, used, slopes)
	c.checkHybridTreeLayers(spec, legend)
	c.checkReferences(spec)
	c.checkOverlays(d, spec)
	for mark := range used {
		drawn[partOf[mark]] = true
	}
	for _, mark := range names(legend) {
		if used != nil && !used[mark] && !lit[mark] {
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
		c.checkJoint(part, name, at)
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

// checkStands gives what the model's origin lies on, and warns where its cubes do not reach that.
func (c checker) checkStands(spec map[string]any, size, low [3]int, hasSize bool) string {
	stands, there := c.text(spec, "stands", "", false)
	if !there {
		return "floor"
	}
	switch stands {
	case "floor":
	case "wall":
		if hasSize && low[1] != 0 {
			c.warn(".min", "The wall is to the north, where \"south\" is 0, and its cubes do not begin there.")
		}
	case "ceiling":
		if hasSize && low[2]+size[2] != 0 {
			c.warn(".min", "The ceiling is where \"up\" is 0, and its cubes do not end there.")
		}
	default:
		c.problem(".stands", "'%s' is nothing to stand on; there are ceiling, floor and wall.", stands)
		return "floor"
	}
	return stands
}

// checkJoint checks what joins a part to its parent in the game.
func (c checker) checkJoint(part map[string]any, name, at string) {
	joint, there := part["joint"]
	if !there {
		return
	}
	at += ".joint"
	if name == body {
		c.problem(at, "The other parts are joined to %s, so it has no joint of its own.", body)
		return
	}
	switch joint := joint.(type) {
	case string:
		if joint != "glued" && joint != "loose" {
			c.problem(at, "'%s' is not a joint; there are glued and loose, or an object with \"glue\" or \"hinge\".", joint)
		}
	case map[string]any:
		_, hinged := joint["hinge"]
		if glue, there := c.number(joint, "glue", at); there {
			if hinged {
				c.problem(at, "It has both \"glue\" and \"hinge\", and is one of them.")
			}
			if glue < 0 || glue > 1 {
				c.problem(at+".glue", "glue is a share of what the cubes themselves hold, 0 to 1, not %g.", glue)
			}
			return
		}
		axis, there := c.text(joint, "hinge", at, true)
		if there && axis != "east" && axis != "south" && axis != "up" {
			c.problem(at+".hinge", "'%s' is no way for an axis; there are east, south and up.", axis)
		}
		from, _ := c.number(joint, "from", at)
		to, hasTo := c.number(joint, "to", at)
		if !hasTo {
			c.problem(at+".to", "\"to\" is missing: how many degrees it opens.")
		} else if from > 0 || to < 0 || from < -180 || to > 180 {
			c.problem(at, "It opens from %g to %g degrees. 0 is how it is drawn and lies between them, and neither is past 180.", from, to)
		}
		if drag, there := c.number(joint, "drag", at); there && drag < 0 {
			c.problem(at+".drag", "drag slows a hinge, 0 or more, not %g.", drag)
		}
		if _, there := part["pivot"]; !there {
			c.problem(strings.TrimSuffix(at, ".joint")+".pivot", "\"pivot\" is missing: what the hinge turns about.")
		}
	default:
		c.problem(at, "A joint is \"glued\", \"loose\", or an object with \"glue\" or \"hinge\".")
	}
}

// checkLamps gives the marks that lamps name, some of which nothing is drawn with until a lamp is out.
func (c checker) checkLamps(spec, legend map[string]any, used map[string]bool) map[string]bool {
	named := map[string]bool{}
	lamps, _ := c.object(spec, "lamps", "", false)
	for _, name := range names(lamps) {
		at := ".lamps." + name
		lamp, ok := lamps[name].(map[string]any)
		if !ok {
			c.problem(at, "A lamp is an object with the \"marks\" of the cubes that shine.")
			continue
		}
		known := func(value any, at string) string {
			mark, _ := value.(string)
			if _, there := legend[mark]; !there {
				c.problem(at, "'%v' is not a mark of the model's legend.", value)
				return ""
			}
			named[mark] = true
			return mark
		}
		shines := false
		marks, _ := c.list(lamp, "marks", at, true)
		for i, mark := range marks {
			shines = used[known(mark, fmt.Sprintf("%s.marks[%d]", at, i))] || shines
		}
		if used != nil && !shines {
			c.problem(at+".marks", "No cube of the model shines.")
		}
		spent, _ := c.object(lamp, "spent", at, false)
		for _, mark := range names(spent) {
			known(mark, at+".spent")
			known(spent[mark], fmt.Sprintf("%s.spent['%s']", at, mark))
		}
		c.triple(lamp, "at", at, false)
		if aim, there := c.triple(lamp, "aim", at, false); there && aim == [3]float64{} {
			c.problem(at+".aim", "aim is the way it shines, and 0, 0, 0 is none.")
		}
		if color, there := c.text(lamp, "color", at, false); there && !wholeColor.MatchString(color) {
			c.problem(at+".color", "'%s' is not a colour as #rrggbb.", color)
		}
		for _, field := range []string{"candela", "reach"} {
			if value, there := c.number(lamp, field, at); there && value <= 0 {
				c.problem(at+"."+field, "%s is more than 0, not %g.", field, value)
			}
		}
		if angle, there := c.number(lamp, "angle", at); there && !(angle > 0 && angle < 180) {
			c.problem(at+".angle", "angle is how wide its cone is, more than 0 and less than 180 degrees, not %g.", angle)
		} else if _, aimed := lamp["aim"]; there && !aimed {
			c.warn(at+".angle", "It shines every way, as there is no \"aim\", so its angle does nothing.")
		}
	}
	return named
}

// checkPictures checks the places for pictures. Images are the lab's only, so one that is not there is no problem of the model.
func (c checker) checkPictures(spec, legend map[string]any, used map[string]bool, slopes *SlopeAnalysis) {
	pictures, _ := c.object(spec, "pictures", "", false)
	on := map[string]string{} // side and mark to the picture that is there
	type laid struct {
		name  string
		turn  int
		first map[[2]int]int
	}
	flat := map[string][]laid{} // those on the top and those under
	for _, name := range names(pictures) {
		at := ".pictures." + name
		picture, ok := pictures[name].(map[string]any)
		if !ok {
			c.problem(at, "A picture is an object with the \"side\" and the \"marks\" of the cubes that show it.")
			continue
		}
		side, there := c.text(picture, "side", at, true)
		level := side == "top" || side == "under"
		if there && !level && side != "north" && side != "east" && side != "south" && side != "west" {
			c.problem(at+".side", "'%s' is no side; there are east, north, south, top, under and west.", side)
		}
		turn, there := c.integer(picture, "turn", at, false)
		if there && (turn < 0 || turn > 3) {
			c.problem(at+".turn", "turn is how many quarter turns it is given by the clock, 0 to 3, not %d.", turn)
		} else if turn != 0 && !level {
			c.problem(at+".turn", "Only a picture on the top or under is turned. Turn the image instead.")
		}
		shown := false
		var shownMarks []string
		marks, _ := c.list(picture, "marks", at, true)
		for i, value := range marks {
			mark, _ := value.(string)
			if _, there := legend[mark]; !there {
				c.problem(fmt.Sprintf("%s.marks[%d]", at, i), "'%v' is not a mark of the model's legend.", value)
				continue
			}
			shownMarks = append(shownMarks, mark)
			shown = shown || used[mark]
			if other, taken := on[side+mark]; taken && other != name && used[mark] {
				c.problem(fmt.Sprintf("%s.marks[%d]", at, i), "The cubes of '%s' show '%s' on that side already.", mark, other)
			}
			on[side+mark] = name
		}
		if used != nil && !shown {
			c.problem(at+".marks", "No cube of the model shows it.")
		}
		if slopes != nil && shown {
			if xyz, conflict := slopes.OutermostSloped(side, shownMarks); conflict {
				c.problem(at, "Picture '%s' lies on the cube at %v, which has a slope: a cube has one or the other.", name, xyz)
			}
		}
		if level && shown {
			flat[side] = append(flat[side], laid{name, turn, firstCubes(spec, marks, side == "top")})
		}
		c.text(picture, "shows", at, false)
		c.checkRegion(picture, at)
		if _, part := picture["region"]; part || picture["flip"] == true {
			c.warn(at, "Meshes show just this part of its image, and cubes that break the whole file the game gives them. `studio voxel cut-pictures` makes it a file of its own.")
		}
		if image, _ := c.text(picture, "image", at, false); image != "" {
			if path := filepath.Join(filepath.Dir(c.file), filepath.FromSlash(image)); filepath.IsAbs(image) || !isFile(path) {
				c.warn(at+".image", "The lab has no image at %s.", path)
			}
		}
	}
	// A cube of the game stands one way, so its two pictures go along or against each other.
	for _, top := range flat["top"] {
		for _, under := range flat["under"] {
			for line, y := range top.first {
				if low, there := under.first[line]; there && low == y && (top.turn+under.turn)%2 != 0 {
					c.problem(".pictures."+under.name+".turn", "It is under cubes that show '%s' on top, and across it: their two turns have to add up to an even number.", top.name)
					break
				}
			}
		}
	}
}

// checkRegion checks the part of an image that is meant.
func (c checker) checkRegion(of map[string]any, path string) {
	region, there := c.list(of, "region", path, false)
	if !there {
		return
	}
	sound := len(region) == 4
	for i, edge := range region {
		number, ok := edge.(json.Number)
		pixels, err := number.Float64()
		sound = sound && ok && err == nil && pixels >= 0 && (i < 2 || pixels > 0)
	}
	if !sound {
		c.problem(path+".region", "A region is left, top, width and height in pixels, and the last two are more than 0.")
	}
}

// checkReferences checks what a model is drawn after. It is the lab's only, so little of it can be wrong for the game.
func (c checker) checkReferences(spec map[string]any) {
	references, _ := c.object(spec, "references", "", false)
	views, _ := c.object(references, "views", ".references", false)
	for _, name := range names(views) {
		at := ".references.views." + name
		view, ok := views[name].(map[string]any)
		if !ok || (name != "front" && name != "side" && name != "back" && name != "top") {
			c.warn(at, "The lab shows a front, a side, a back and a top, each an object with an \"image\".")
			continue
		}
		c.checkRegion(view, at)
		if image, _ := c.text(view, "image", at, true); image != "" {
			if path := filepath.Join(filepath.Dir(c.file), filepath.FromSlash(image)); filepath.IsAbs(image) || !isFile(path) {
				c.warn(at+".image", "The lab has no image at %s.", path)
			}
		}
	}
}

// firstCubes gives how high the first cube of the marks is, from above or from below, by where it is on the ground.
func firstCubes(spec map[string]any, marks []any, above bool) map[[2]int]int {
	first := map[[2]int]int{}
	layers, _ := spec["layers"].([]any)
	high := 0
	for _, item := range layers {
		layer, _ := item.(map[string]any)
		times := 1
		if given, there := layer["times"].(json.Number); there {
			whole, _ := given.Float64()
			times = int(whole)
		}
		rows, _ := layer["rows"].([]any)
		for z, row := range rows {
			for x, mark := range []rune(text(row)) {
				at := [2]int{x, z}
				if !slices.Contains(marks, any(string(mark))) {
					continue
				}
				if above {
					first[at] = high + times - 1
				} else if _, there := first[at]; !there {
					first[at] = high
				}
			}
		}
		high += times
	}
	return first
}

func isFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

// Images are the files that the models of a document show in their places for pictures, and those that models and pieces are
// drawn after, as far as they are there, by what they are called from the folder of the main file.
func (d *Document) Images() map[string]string {
	images := d.PictureImages()
	views := func(references any) {
		of, _ := references.(map[string]any)
		all, _ := of["views"].(map[string]any)
		d.addImages(images, all)
	}
	for _, model := range d.Models {
		views(model.JSON["references"])
	}
	for _, references := range d.pieceReferences {
		views(references)
	}
	return images
}

// PictureImages are those of Images that lie over the cubes of models (plus foliage atlases and ground-skirt textures).
func (d *Document) PictureImages() map[string]string {
	images := map[string]string{}
	addRel := func(rel string) {
		if rel == "" || filepath.IsAbs(rel) {
			return
		}
		if full := filepath.Join(filepath.Dir(d.Files[0].Path), filepath.FromSlash(rel)); isFile(full) {
			images[filepath.ToSlash(filepath.Clean(filepath.FromSlash(rel)))] = full
		}
	}
	for _, model := range d.Models {
		pictures, _ := model.JSON["pictures"].(map[string]any)
		d.addImages(images, pictures)
		if foliage, ok := model.JSON["foliage"].(map[string]any); ok {
			addRel(text(foliage["atlas"]))
		}
		if skirt, ok := model.JSON["ground_skirt"].(map[string]any); ok {
			addRel(text(skirt["texture"]))
		}
	}
	return images
}

// checkHybridTreeLayers validates optional hybrid micro-voxel wood / foliage-card / ground-skirt export specs on a voxel_model.
func (c checker) checkHybridTreeLayers(spec, legend map[string]any) {
	if wood, there := c.object(spec, "wood", "", false); there {
		if blend, has := c.number(wood, "outward_normal_blend", ".wood"); has && (blend < 0 || blend > 2) {
			c.problem(".wood.outward_normal_blend", "outward_normal_blend runs from 0 to 2, not %g.", blend)
		}
		for _, field := range []string{"root_heel_ao", "under_canopy_ao"} {
			if ao, has := c.number(wood, field, ".wood"); has && (ao < 0 || ao > 1) {
				c.problem(".wood."+field, "%s runs from 0 to 1, not %g.", field, ao)
			}
		}
	}
	if foliage, there := c.object(spec, "foliage", "", false); there {
		atlas, _ := c.text(foliage, "atlas", ".foliage", true)
		if style, has := c.text(foliage, "style", ".foliage", false); has && style != "cascading" && style != "domed" {
			c.problem(".foliage.style", "'%s' is not a foliage card style; use cascading or domed.", style)
		}
		cols, rows := 2, 2
		if grid, has := c.pair(foliage, "grid", ".foliage"); has {
			if grid[0] < 1 || grid[1] < 1 {
				c.problem(".foliage.grid", "grid is at least [1, 1], not [%d, %d].", grid[0], grid[1])
			} else {
				cols, rows = grid[0], grid[1]
			}
		}
		if marks, has := c.list(foliage, "anchor_marks", ".foliage", false); has {
			for i, m := range marks {
				ms := text(m)
				if _, ok := legend[ms]; !ok {
					c.warn(fmt.Sprintf(".foliage.anchor_marks[%d]", i), "'%v' is not a mark of the model's legend.", m)
				}
			}
		}
		if atlas != "" {
			full := filepath.Join(filepath.Dir(c.file), filepath.FromSlash(atlas))
			if filepath.IsAbs(atlas) || !isFile(full) {
				c.warn(".foliage.atlas", "No foliage atlas image found at %s.", full)
			} else if strings.EqualFold(filepath.Ext(full), ".png") {
				if rep, err := imgops.LintAtlasFile(full, imgops.AtlasLintOptions{Cols: cols, Rows: rows, MinGutter: 2}); err == nil {
					for _, w := range rep.Warnings {
						c.warn(".foliage.atlas", "%s: %s", filepath.Base(full), w)
					}
				}
			}
		}
	}
	if skirt, there := c.object(spec, "ground_skirt", "", false); there {
		if tex, has := c.text(skirt, "texture", ".ground_skirt", false); has && tex != "" {
			full := filepath.Join(filepath.Dir(c.file), filepath.FromSlash(tex))
			if filepath.IsAbs(tex) || !isFile(full) {
				c.warn(".ground_skirt.texture", "No ground skirt texture found at %s.", full)
			}
		}
	}
}

func (d *Document) addImages(images map[string]string, of map[string]any) {
	for _, value := range of {
		one, _ := value.(map[string]any)
		image := text(one["image"])
		if path := filepath.Join(filepath.Dir(d.Files[0].Path), filepath.FromSlash(image)); image != "" && !filepath.IsAbs(image) && isFile(path) {
			images[filepath.ToSlash(filepath.Clean(filepath.FromSlash(image)))] = path
		}
	}
}

// Reference is a view of what something is drawn after.
type Reference struct {
	Path   string // absolute
	Region []int  // left, top, width and height in pixels, or nil for all of it
	Flip   bool
}

// ReferencesOf are the views that a model, or a piece as "<kit>/<piece>", is drawn after, by their names. One without an
// image is left out.
func (d *Document) ReferencesOf(model, piece string) map[string]Reference {
	var kept any
	if piece != "" {
		kept = d.pieceReferences[piece]
	} else {
		for i := range d.Models {
			if model == "" || d.Models[i].ID == model {
				kept = d.Models[i].JSON["references"]
				break
			}
		}
	}
	of, _ := kept.(map[string]any)
	views, _ := of["views"].(map[string]any)
	out := map[string]Reference{}
	for name, value := range views {
		view, _ := value.(map[string]any)
		image := text(view["image"])
		if image == "" || filepath.IsAbs(image) {
			continue
		}
		one := Reference{Path: filepath.Join(filepath.Dir(d.Files[0].Path), filepath.FromSlash(image))}
		if !isFile(one.Path) {
			continue
		}
		if region, _ := view["region"].([]any); len(region) == 4 {
			for _, edge := range region {
				number, _ := edge.(json.Number)
				pixels, _ := number.Float64()
				one.Region = append(one.Region, int(math.Round(pixels)))
			}
		}
		one.Flip, _ = view["flip"].(bool)
		out[name] = one
	}
	return out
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
		surfaces = d.surfacesIn(set)
	} else if shapes.Surfaces == "" && len(d.Sets) > 0 {
		surfaces = d.surfacesIn(&d.Sets[0]) // boxes alone, checked against what was given with them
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
			at := fmt.Sprintf(".%s%s[%d]", name, shapes.Under, i)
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
			c.warn(fmt.Sprintf(".%s%s[%d]", name, shapes.Under, off), "It ends inside a cube of the area, which has %g to a cell, so the game moves its edge.", shapes.Resolution)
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
