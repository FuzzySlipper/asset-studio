package voxelkit

import (
	"encoding/json"
	"strings"
)

// The kinds of definitions a document knows and that name others of theirs.
const (
	kindSet     = "surface_set"
	kindKit     = "voxel_kit"
	kindModel   = "voxel_model"
	kindTileset = "voxel_tileset"
	kindProps   = "prop_set"
)

// sharedFields are those that definitions which extend others share entry by entry. Any other is taken whole.
var sharedFields = map[string][]string{
	kindSet:     {"reliefs", "surfaces"},
	kindKit:     {"materials", "pieces", "styles", "themes"},
	kindTileset: {"surfaces", "door"},
	kindProps:   {"props"},
}

// reference is a name that a definition has for one of a kind.
type reference struct{ kind, name string }

// extendsOf are the names of those a definition extends, in their order.
func extendsOf(definition map[string]any) []string {
	switch extends := definition["extends"].(type) {
	case string:
		return []string{extends}
	case []any:
		var out []string
		for _, item := range extends {
			if name := text(item); name != "" {
				out = append(out, name)
			}
		}
		return out
	}
	return nil
}

// referencesOf are the definitions that one names.
func referencesOf(definition map[string]any) []reference {
	kind := text(definition["type"])
	var out []reference
	add := func(kind, name string) {
		if name != "" {
			out = append(out, reference{kind, name})
		}
	}
	if sharedFields[kind] != nil {
		for _, name := range extendsOf(definition) {
			add(kind, name)
		}
	}
	switch kind {
	case kindKit, kindModel, kindProps:
		add(kindSet, text(definition["surfaces"]))
	case kindTileset:
		add(kindKit, text(definition["kit"]))
		add(kindSet, text(definition["surface_set"]))
	}
	return out
}

// find is the first definition of a kind by a name, those of the main file before others.
func (d *Document) find(kind, name string) *Definition {
	id := localID(name)
	for i := range d.all {
		if d.all[i].ID == id && text(d.all[i].JSON["type"]) == kind {
			return &d.all[i]
		}
	}
	return nil
}

// lacking are the references that the document needs and has not: those of its main file and of a file that was named
// for it, and of what these lead to.
func (d *Document) lacking() []reference {
	var out []reference
	seen := map[reference]bool{}
	var follow func(references []reference)
	follow = func(references []reference) {
		for _, one := range references {
			if seen[one] {
				continue
			}
			seen[one] = true
			if found := d.find(one.kind, one.name); found != nil {
				follow(referencesOf(found.JSON))
			} else {
				out = append(out, one)
			}
		}
	}
	for _, definition := range d.all {
		if definition.File == 0 || d.named[definition.File] {
			follow(referencesOf(definition.JSON))
		}
	}
	for _, shapes := range d.Shapes {
		if shapes.Surfaces != "" {
			follow([]reference{{kindSet, shapes.Surfaces}})
		}
	}
	for _, area := range d.Areas {
		if kit := text(area.Voxels["kit"]); kit != "" {
			follow([]reference{{kindKit, kit}})
		}
		if ts := text(area.Voxels["tileset"]); ts != "" {
			follow([]reference{{kindTileset, ts}})
		}
		if surf := text(area.Voxels["surfaces"]); surf != "" {
			follow([]reference{{kindSet, surf}})
		}
	}
	return out
}

// lacksOneOf is whether definitions have one that the document needs and has not.
func (d *Document) lacksOneOf(definitions []map[string]any) bool {
	for _, wanted := range d.lacking() {
		for _, definition := range definitions {
			if definition["type"] == wanted.kind && definition["id"] == localID(wanted.name) {
				return true
			}
		}
	}
	return false
}

// Whole is a definition with what it has from those it extends: left to right, each over the ones before it, and the
// definition itself over them all.
func (d *Document) Whole(definition Definition) map[string]any {
	return d.wholeOf(definition, nil)
}

func (d *Document) wholeOf(definition Definition, heirs []string) map[string]any {
	extends := extendsOf(definition.JSON)
	kind := text(definition.JSON["type"])
	if len(extends) == 0 || sharedFields[kind] == nil {
		return definition.JSON
	}
	heirs = append(heirs[:len(heirs):len(heirs)], definition.ID)
	whole := map[string]any{}
	lay := func(from map[string]any) {
		for field, value := range from {
			under, isShared := whole[field].(map[string]any)
			over, isObject := value.(map[string]any)
			if isShared && isObject && contains(sharedFields[kind], field) {
				joined := make(map[string]any, len(under)+len(over))
				for name, entry := range under {
					joined[name] = entry
				}
				for name, entry := range over {
					joined[name] = entry
				}
				whole[field] = joined
			} else {
				whole[field] = value
			}
		}
	}
	for _, name := range extends {
		if parent := d.find(kind, name); parent != nil && !contains(heirs, parent.ID) {
			lay(d.wholeOf(*parent, heirs))
		}
	}
	lay(definition.JSON)
	return whole
}

func contains(list []string, one string) bool {
	for _, item := range list {
		if item == one {
			return true
		}
	}
	return false
}

// circles is whether a definition leads back to itself by what it extends.
func (d *Document) circles(definition Definition) bool {
	kind := text(definition.JSON["type"])
	seen := map[string]bool{}
	var reaches func(of map[string]any) bool
	reaches = func(of map[string]any) bool {
		for _, name := range extendsOf(of) {
			id := localID(name)
			if id == definition.ID {
				return true
			}
			if parent := d.find(kind, name); parent != nil && !seen[id] {
				seen[id] = true
				if reaches(parent.JSON) {
					return true
				}
			}
		}
		return false
	}
	return reaches(definition.JSON)
}

// checkExtends checks the names in "extends".
func (c checker) checkExtends(d *Document, definition Definition) {
	value, there := definition.JSON["extends"]
	if !there {
		return
	}
	kind := text(definition.JSON["type"])
	path := func(int) string { return ".extends" }
	list, isList := value.([]any)
	if isList {
		path = func(i int) string { return ".extends[" + itoa(i) + "]" }
	} else {
		list = []any{value}
	}
	if len(list) == 0 {
		c.problem(".extends", "\"extends\" names one %s, or a list with at least one.", kind)
	}
	for i, item := range list {
		name := text(item)
		switch {
		case name == "":
			c.problem(path(i), "\"extends\" names one %s, or lists some.", kind)
		case d.find(kind, name) != nil:
			parent := d.find(kind, name)
			if mine, theirs := resolutionOf(d.Whole(definition)), resolutionOf(d.Whole(*parent)); kind == kindKit && mine != theirs {
				c.problem(path(i), "Kits that go together are drawn at one resolution, and '%s' has %d cubes to a cell, not %d.", name, theirs, mine)
			}
		case d.isLocal(name):
			c.problem(path(i), "There is no %s '%s' in this file or in one beside it.", kind, name)
		default:
			c.warn(path(i), "'%s' is in another module, so what comes from it is not checked.", name)
		}
	}
	if d.circles(definition) {
		c.problem(".extends", "It leads back to '%s' itself.", definition.ID)
	}
}

func resolutionOf(kit map[string]any) int {
	if number, ok := kit["resolution"].(json.Number); ok {
		if whole, err := number.Int64(); err == nil {
			return int(whole)
		}
	}
	return DefaultResolution
}

// checkWhole checks a definition with what it has from others. What is wrong with an entry that comes from one of these
// is told there; where only the two together are wrong, it is told of "extends".
func (d *Document) checkWhole(definition Definition, report *Report, check func(c checker, whole map[string]any)) {
	c := d.checker(definition, report)
	c.checkExtends(d, definition)
	whole := d.Whole(definition)
	if len(extendsOf(definition.JSON)) == 0 {
		check(c, whole)
		return
	}
	found := Report{}
	check(d.checker(definition, &found), whole)
	kind := text(definition.JSON["type"])
	theirs := map[string]bool{}
	for _, name := range extendsOf(definition.JSON) {
		if parent := d.find(kind, name); parent != nil && !d.circles(definition) {
			own := Report{}
			d.checkWhole(*parent, &own, check)
			for _, one := range append(own.Problems, own.Warnings...) {
				theirs[strings.TrimPrefix(one.Path, parent.Where)+one.Message] = true
			}
		}
	}
	sort := func(from []Problem, to *[]Problem) {
		for _, one := range from {
			path := strings.TrimPrefix(one.Path, definition.Where)
			switch {
			case ownPath(definition.JSON, kind, path):
				*to = append(*to, one)
			case !theirs[path+one.Message]:
				one.Path, one.Message = definition.Where+".extends", "With what it extends, "+strings.TrimPrefix(path, ".")+": "+one.Message
				*to = append(*to, one)
			}
		}
	}
	sort(found.Problems, &report.Problems)
	sort(found.Warnings, &report.Warnings)
}

// ownPath is whether a definition itself has what a path of it leads to.
func ownPath(own map[string]any, kind, path string) bool {
	field, rest := step(path)
	value, there := own[field]
	if field == "" {
		return true
	}
	if !there {
		return false
	}
	entries, isObject := value.(map[string]any)
	if entry, _ := step(rest); entry != "" && isObject && contains(sharedFields[kind], field) {
		_, there = entries[entry]
	}
	return there
}

// step is the first name of a path, and what follows it.
func step(path string) (string, string) {
	path = strings.TrimPrefix(path, ".")
	if at := strings.IndexAny(path, ".["); at >= 0 {
		return path[:at], path[at:]
	}
	return path, ""
}
