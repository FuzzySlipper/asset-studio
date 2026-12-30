package voxelkit

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

var validID = regexp.MustCompile("^[a-z][a-z0-9_]*$")

// The sides and places that a prop may ask for.
var (
	anchors = []string{"floor", "wall", "corner", "alcove", "ceiling"}
	yaws    = []string{"any", "quarter", "wall"}
	motions = []string{"swing", "slide", "lift", "none"}
)

func itoa(i int) string { return strconv.Itoa(i) }

// ownID checks the id of a definition, which is also the name of the file it is exported to.
func (c checker) ownID(definition map[string]any) {
	if id, there := c.text(definition, "id", "", true); there && !validID.MatchString(id) {
		c.problem(".id", "'%s' is not an id: small letters, digits and underscores, a letter first.", id)
	}
}

// tags checks a list of tags.
func (c checker) tags(from map[string]any, path string) {
	list, _ := c.list(from, "tags", path, false)
	for i, item := range list {
		if tag := text(item); !validID.MatchString(tag) {
			c.problem(fmt.Sprintf("%s.tags[%d]", path, i), "'%v' is not a tag: small letters, digits and underscores, a letter first.", item)
		}
	}
}

func (c checker) oneOf(from map[string]any, field, path string, allowed []string) string {
	given, there := c.text(from, field, path, false)
	if there && !contains(allowed, given) {
		c.problem(path+"."+field, "'%s' is not one of %s.", given, strings.Join(allowed, ", "))
		return ""
	}
	return given
}

// surfaceNames checks fields that name surfaces of a set; without the set only that they are text.
func (c checker) surfaceNames(from map[string]any, fields []string, path string, set *Definition, surfaces map[string]any) {
	for _, field := range fields {
		name, there := c.text(from, field, path, false)
		if _, known := surfaces[name]; there && set != nil && !known {
			c.problem(path+"."+field, "'%s' is not a surface of %s.", name, set.ID)
		}
	}
}

// ---- themes ----

func (c checker) checkThemes(kit map[string]any, styles map[string]any, set *Definition, surfaces map[string]any) {
	themes, _ := c.object(kit, "themes", "", false)
	for _, id := range names(themes) {
		path := ".themes." + id
		theme, ok := themes[id].(map[string]any)
		if !ok {
			c.problem(path, "A theme is an object with \"roles\".")
			continue
		}
		if !validID.MatchString(id) {
			c.problem(path, "'%s' is not an id: small letters, digits and underscores, a letter first.", id)
		}
		c.text(theme, "name", path, false)
		c.tags(theme, path)
		if whole, there := c.object(theme, "surfaces", path, false); there {
			c.surfaceNames(whole, []string{"walls", "floors", "ceilings", "doors"}, path+".surfaces", set, surfaces)
		}
		roles, there := c.object(theme, "roles", path, true)
		if there && len(roles) == 0 {
			c.problem(path+".roles", "A theme has a style for one role at least, such as \"hall\".")
		}
		for _, role := range names(roles) {
			style, ok := roles[role].(string)
			if _, known := styles[style]; !ok || !known {
				c.problem(path+".roles."+role, "'%v' is not a style of this kit, which has %s.", roles[role], listed(names(styles)))
			}
		}
	}
}

// ---- tilesets ----

// tilesetPieces are the fields of a tileset that name a piece alone.
var tilesetPieces = []string{"corner", "edge", "pillar", "base", "top"}

func (c checker) checkTileset(d *Document, whole map[string]any) {
	c.text(whole, "name", "", true)
	c.tags(whole, "")
	kitName, hasKit := c.text(whole, "kit", "", false)
	setName, hasSet := c.text(whole, "surface_set", "", false)
	if !hasKit && !hasSet {
		c.problem("", "A tileset needs \"kit\", \"surface_set\" or both.")
	}
	var kit *Definition
	if hasKit {
		if kit = d.find(kindKit, kitName); kit == nil {
			c.notHere(d, ".kit", kindKit, kitName)
		}
	}
	var kitJSON map[string]any
	if kit != nil {
		kitJSON = d.Whole(*kit)
	}
	if !hasSet {
		setName = text(kitJSON["surfaces"])
	}
	set := d.find(kindSet, setName)
	if set == nil && setName != "" && hasSet {
		c.notHere(d, ".surface_set", kindSet, setName)
	}
	surfaces := d.surfacesIn(set)

	resolution := resolutionOf(kitJSON)
	if given, there := c.integer(whole, "resolution", "", false); there {
		if given < 1 {
			c.problem(".resolution", "resolution is how many cubes a cell is across, at least 1.")
		} else if kit != nil && resolution > 0 && given%resolution != 0 {
			c.problem(".resolution", "The pieces of %s are drawn at %d cubes to a cell, and %d is not that or a whole multiple of it.", kit.ID, resolution, given)
		}
	}
	above := func(field, says string, otherwise float64) float64 {
		number, there := c.number(whole, field, "")
		if !there {
			return otherwise
		}
		if number <= 0 {
			c.problem("."+field, "%s", says)
		}
		return number
	}
	cell := above("cell_size", "cell_size is metres across a cell, above 0.", 3)
	height := above("height", "height is metres from floor to ceiling, above 0.", cell)
	if door := above("door_height", "door_height is metres above the floor, above 0.", 0); door > height && height > 0 {
		c.problem(".door_height", "A door of %g m does not go into walls of %g m.", door, height)
	}
	if thick, there := c.integer(whole, "wall_thickness", "", false); there && thick < 0 {
		c.problem(".wall_thickness", "wall_thickness is in cubes, 0 or more.")
	}
	if bay, there := c.number(whole, "bay", ""); there && bay < 0 {
		c.problem(".bay", "bay is in cells, 0 or more.")
	}
	c.oneOf(whole, "door_motion", "", motions)
	if named, there := c.object(whole, "surfaces", "", false); there {
		c.surfaceNames(named, []string{"wall", "floor", "ceiling", "door", "jamb", "inside"}, ".surfaces", set, surfaces)
	}

	// The pieces, which are the kit's to answer for, are read without a word here.
	specs, _ := kitJSON["pieces"].(map[string]any)
	pieces := map[string]*piece{}
	for _, name := range names(specs) {
		if spec, ok := specs[name].(map[string]any); ok {
			pieces[name] = checker{report: &Report{}}.checkPiece(spec, "")
		}
	}
	uses := ""
	named := func(name, path string) *piece {
		uses = path
		if kit == nil {
			return nil
		}
		if found, there := pieces[name]; there {
			return found
		}
		c.problem(path, "'%s' is not a piece of %s, which has %s.", name, kit.ID, listed(names(specs)))
		return nil
	}
	tile := func(found *piece, path string) {
		if found != nil && (found.width != resolution || found.height != resolution) {
			c.problem(path, "A tile covers one cell, %d by %d cubes, and this piece is %d by %d.", resolution, resolution, found.width, found.height)
		}
	}
	for _, field := range []string{"wall", "floor", "ceiling"} {
		check := func(name, path string) {
			found := named(name, path)
			if field != "wall" {
				tile(found, path)
			} else if found != nil && (found.columns == nil || found.up == nil) {
				c.problem(path, "A panel fills walls of any size, so it needs \"repeat\" with both columns and rows.")
			}
		}
		switch value := whole[field].(type) {
		case nil:
			if _, there := whole[field]; there {
				c.problem("."+field, "%q is a piece, or a list of them with weights.", field)
			}
		case string:
			check(value, "."+field)
		case []any:
			if len(value) == 0 {
				c.problem("."+field, "%q lists one piece at least.", field)
			}
			for i, item := range value {
				path := fmt.Sprintf(".%s[%d]", field, i)
				choice, ok := item.(map[string]any)
				if !ok {
					c.problem(path, "An object goes here.")
					continue
				}
				if name, there := c.text(choice, "piece", path, true); there {
					check(name, path+".piece")
				}
				if weight, there := c.number(choice, "weight", path); there && weight <= 0 {
					c.problem(path+".weight", "A weight is above 0.")
				}
			}
		default:
			c.problem("."+field, "%q is a piece, or a list of them with weights.", field)
		}
	}
	for _, field := range tilesetPieces {
		if name, there := c.text(whole, field, "", false); there {
			if found := named(name, "."+field); found != nil && found.up == nil && field != "base" && field != "top" {
				c.problem("."+field, "It stands from floor to ceiling, and this piece is %d cubes high. Give it \"repeat\": { \"rows\": [first, last] }.", found.height)
			}
		}
	}
	if door, there := c.object(whole, "door", "", false); there {
		for _, field := range []string{"frame", "leaf", "lip"} {
			if name, there := c.text(door, field, ".door", false); there {
				if found := named(name, ".door."+field); found != nil && field == "frame" {
					styleChecker{checker: c}.checkFrame(found, ".door.frame")
				} else if found != nil && field == "leaf" && surfaces != nil {
					if leafSpec, ok := specs[name].(map[string]any); ok {
						// Resolve door leaf surface fallback from tileset door.surface / surfaces.door / surfaces.wall.
						doorStyle := map[string]any{}
						if doorSurf := text(door["surface"]); doorSurf != "" {
							doorStyle["materials"] = map[string]any{"main": doorSurf}
						} else if tsSurfs, ok := whole["surfaces"].(map[string]any); ok {
							if s := text(tsSurfs["door"]); s != "" {
								doorStyle["materials"] = map[string]any{"main": s}
							} else if s := text(tsSurfs["wall"]); s != "" {
								doorStyle["materials"] = map[string]any{"main": s}
							}
						}
						c.warnThinPieceOnRelief(name, ".door.leaf", leafSpec, kitJSON, []map[string]any{doorStyle}, surfaces, true)
					}
				}
			}
		}
		c.oneOf(door, "motion", ".door", motions)
		c.surfaceNames(door, []string{"surface", "jamb_surface"}, ".door", set, surfaces)
	}
	if lamp, there := c.object(whole, "lamp", "", false); there {
		if name, there := c.text(lamp, "piece", ".lamp", true); there {
			tile(named(name, ".lamp.piece"), ".lamp.piece")
		}
		if every, there := c.integer(lamp, "every", ".lamp", false); there && every < 1 {
			c.problem(".lamp.every", "every is in cells, at least 1.")
		}
	}
	if uses != "" && !hasKit {
		c.problem(uses, "Pieces are of a kit, and this tileset names none in \"kit\".")
	}
}

// notHere tells of a definition that is named and not found.
func (c checker) notHere(d *Document, path, kind, name string) {
	if d.isLocal(name) {
		c.problem(path, "There is no %s '%s' in this file or in one beside it.", kind, name)
	} else {
		c.warn(path, "The %s '%s' is in another module, so it is not checked against.", kind, name)
	}
}

// ---- prop sets ----

func (c checker) checkPropSet(d *Document, whole map[string]any) {
	c.text(whole, "name", "", true)
	var set *Definition
	if name, there := c.text(whole, "surfaces", "", false); there {
		if set = d.find(kindSet, name); set == nil {
			c.notHere(d, ".surfaces", kindSet, name)
		}
	}
	props, _ := c.object(whole, "props", "", true)
	for _, id := range names(props) {
		path := ".props." + id
		prop, ok := props[id].(map[string]any)
		if !ok {
			c.problem(path, "A prop is an object.")
			continue
		}
		if !validID.MatchString(id) {
			c.problem(path, "'%s' is not an id: small letters, digits and underscores, a letter first.", id)
		}
		c.checkProp(d, prop, path, set)
	}
}

func (c checker) checkProp(d *Document, prop map[string]any, path string, set *Definition) {
	c.text(prop, "name", path, false)
	c.tags(prop, path)
	c.oneOf(prop, "anchor", path, anchors)
	c.oneOf(prop, "yaw", path, yaws)
	breakable := false
	if value, there := prop["breakable"]; there {
		if breakable, there = value.(bool); !there {
			c.problem(path+".breakable", "\"breakable\" is true or false.")
		}
	}
	if _, there := c.text(prop, "on_break", path, false); there && !breakable {
		c.warn(path+".on_break", "It is not breakable, so this never happens.")
	}
	if size, there := c.pair(prop, "footprint", path); there && (size[0] < 1 || size[1] < 1) {
		c.problem(path+".footprint", "A prop covers one cell at least each way, not %d by %d.", size[0], size[1])
	}
	for _, field := range []string{"clearance", "spacing"} {
		if cells, there := c.number(prop, field, path); there && cells < 0 {
			c.problem(path+"."+field, "%s is in cells, 0 or more.", field)
		}
	}
	if weight, there := c.number(prop, "weight", path); there && weight <= 0 {
		c.problem(path+".weight", "A weight is above 0.")
	}

	var made []string
	for _, field := range []string{"shapes", "object", "mesh"} {
		if _, there := prop[field]; there {
			made = append(made, field)
		}
	}
	if len(made) != 1 {
		has := "none"
		if len(made) > 0 {
			has = strings.Join(made, " and ")
		}
		c.problem(path, "A prop is made of one of \"shapes\", \"object\" and \"mesh\", and this has %s.", has)
		return
	}
	of := func(field string, kinds ...string) {
		if _, there := prop[field]; there && !contains(kinds, made[0]) {
			c.warn(path+"."+field, "This is for props of %s, so it does nothing here.", strings.Join(kinds, " or "))
		}
	}
	of("light", "shapes")
	of("materials", "object")
	of("scale", "mesh")
	of("offset", "object", "mesh")
	if made[0] == "shapes" {
		if boxes, ok := prop["shapes"].([]any); !ok || len(boxes) == 0 {
			c.problem(path+".shapes", "\"shapes\" is a list of one box at least.")
		}
		return // the boxes are checked with all others
	}
	c.triple(prop, "offset", path, false)
	if scale, there := c.number(prop, "scale", path); there && scale <= 0 {
		c.problem(path+".scale", "A scale is above 0.")
	}
	if made[0] == "mesh" && breakable {
		c.warn(path+".breakable", "A mesh is one piece and does not break. Make it an \"object\" of cubes.")
	}
	asset, ok := c.text(prop, made[0], path, true)
	if !ok {
		return
	}
	model := d.ModelOfAsset(made[0], asset)
	if model == nil && !d.assets[localID(asset)] && d.isLocal(asset) {
		c.warn(path+"."+made[0], "There is no model '%s' in this file, nor an asset of that name beside it.", asset)
	}
	if remap, there := c.object(prop, "materials", path, false); there && made[0] == "object" {
		var surfaces map[string]any
		if set == nil && model != nil {
			set = d.SetOf(*model)
		}
		surfaces = d.surfacesIn(set)
		c.surfaceNames(remap, names(remap), path+".materials", set, surfaces)
	}
}

// ModelOfAsset is the model of the document that an asset of a prop is made of: the one of its name for an object, and
// the one it is called after for a mesh, `<model>_model`. Nil where it is not here, or is an asset of another module.
func (d *Document) ModelOfAsset(made, asset string) *Definition {
	if !d.isLocal(asset) {
		return nil
	}
	id := localID(asset)
	if made == "mesh" {
		if model := d.find(kindModel, strings.TrimSuffix(id, "_model")); model != nil {
			return model
		}
	}
	return d.find(kindModel, id)
}

// surfacesIn are the surfaces of a set with those it has from others.
func (d *Document) surfacesIn(set *Definition) map[string]any {
	if set == nil {
		return nil
	}
	surfaces, _ := d.Whole(*set)["surfaces"].(map[string]any)
	return surfaces
}
