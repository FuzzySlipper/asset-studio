package voxelkit

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
)

// Overlays are prefabs and effects of the game that the lab shows on a model, such as leaves on a trunk. They are in the
// model's own definition like its references, as the game reads neither.

const (
	kindPrefab = "prefab"
	kindFx     = "fx"
	kindAsset  = "asset"
)

// PrefabDefinition is a prefab, an effect or an asset that one of those shows.
type PrefabDefinition struct {
	Folder string // absolute: the root of its module, from which it names its files
	JSON   map[string]any
}

// PrefabFile is a file of prefabs and effects, with all they show.
type PrefabFile struct {
	Definitions []PrefabDefinition
}

// ReadPrefabs reads the prefabs and effects of a file, and what they name from there, from the files beside it, and from
// other modules beside its own. Nothing outside of root is read, unless that is blank.
func ReadPrefabs(path, root string) (*PrefabFile, error) {
	l := lookup{options: Options{Root: root}}
	file, err := l.read(path)
	if err != nil {
		return nil, err
	}
	definitions, err := parse(file)
	if err != nil {
		return nil, err
	}
	folder := l.moduleRoot(filepath.Dir(path))
	pool := prefabPool{lookup: l, module: moduleID(folder), folder: folder, first: path, folders: map[string][]PrefabDefinition{}}
	out := &PrefabFile{}
	taken := map[string]bool{}
	var take func(one PrefabDefinition)
	take = func(one PrefabDefinition) {
		key := one.Folder + "\n" + text(one.JSON["type"]) + "\n" + text(one.JSON["id"])
		if taken[key] {
			return
		}
		taken[key] = true
		out.Definitions = append(out.Definitions, one)
		for _, wanted := range shownBy(one.JSON) {
			if found := pool.find(one, wanted); found != nil {
				take(*found)
			}
		}
	}
	for _, definition := range definitions {
		if kind := definition["type"]; kind == kindPrefab || kind == kindFx {
			delete(definition, whereKey)
			take(PrefabDefinition{Folder: folder, JSON: definition})
		}
	}
	return out, nil
}

// PrefabFiles are the files with prefabs or effects in a folder and at the root of the module it is in.
func PrefabFiles(dir, root string) []string {
	l := lookup{options: Options{Root: root}}
	var out []string
	for _, folder := range slices.Compact([]string{l.moduleRoot(dir), dir}) {
		beside, _ := filepath.Glob(filepath.Join(folder, "*.json"))
		for _, path := range beside {
			file, err := l.read(path)
			if err != nil {
				continue
			}
			definitions, err := parse(file)
			if err != nil {
				continue
			}
			if slices.ContainsFunc(definitions, func(one map[string]any) bool { return one["type"] == kindPrefab || one["type"] == kindFx }) {
				out = append(out, path)
			}
		}
	}
	return out
}

// moduleRoot is the root of the module a folder is in, or the folder itself where it is in none.
func (l lookup) moduleRoot(dir string) string {
	for at := dir; l.inside(at); at = filepath.Dir(at) {
		if moduleID(at) != "" {
			return at
		}
		if at == filepath.Dir(at) {
			break
		}
	}
	return dir
}

// wanted is a definition that another names.
type wanted struct {
	kind string
	id   string
	at   string // where it is named
}

// shownBy are the definitions that a prefab or an effect names to be seen.
func shownBy(definition map[string]any) []wanted {
	var out []wanted
	add := func(kind string, value any, at string) {
		if id := text(value); id != "" {
			out = append(out, wanted{kind, id, at})
		}
	}
	look := func(of map[string]any, at string) {
		add(kindAsset, of["sprite"], at+"sprite")
		effects, _ := of["fx"].([]any)
		for i, effect := range effects {
			add(kindFx, effect, fmt.Sprintf("%sfx[%d]", at, i))
		}
	}
	switch definition["type"] {
	case kindPrefab:
		look(definition, "")
		states, _ := definition["states"].([]any)
		for i, item := range states {
			if state, ok := item.(map[string]any); ok {
				look(state, fmt.Sprintf("states[%d].", i))
			}
		}
		materials, _ := definition["materials"].(map[string]any)
		for _, name := range names(materials) {
			material, _ := materials[name].(map[string]any)
			add(kindAsset, material["texture"], "materials."+name+".texture")
			add(kindAsset, material["normal"], "materials."+name+".normal")
		}
	case kindFx:
		sprites, _ := definition["sprites"].([]any)
		for i, item := range sprites {
			sprite, _ := item.(map[string]any)
			add(kindAsset, sprite["asset"], fmt.Sprintf("sprites[%d].asset", i))
		}
	}
	return out
}

// prefabPool finds definitions by the names others have for them.
type prefabPool struct {
	lookup  lookup
	module  string
	folder  string
	first   string // the file whose definitions come before those of others
	folders map[string][]PrefabDefinition
}

func (p prefabPool) find(from PrefabDefinition, sought wanted) *PrefabDefinition {
	folder := from.Folder
	if at := strings.LastIndexAny(sought.id, ":/"); at >= 0 && sought.id[:at] != moduleID(folder) {
		folder = ""
		manifests, _ := filepath.Glob(filepath.Join(filepath.Dir(p.folder), "*", "module.json"))
		for _, manifest := range manifests {
			if dir := filepath.Dir(manifest); p.lookup.inside(dir) && moduleID(dir) == sought.id[:at] {
				folder = dir
			}
		}
		if folder == "" {
			return nil
		}
	}
	all := p.of(folder)
	for i := range all {
		if all[i].JSON["type"] == sought.kind && text(all[i].JSON["id"]) == localID(sought.id) {
			return &all[i]
		}
	}
	return nil
}

func (p prefabPool) of(folder string) []PrefabDefinition {
	if known, ok := p.folders[folder]; ok {
		return known
	}
	paths, _ := filepath.Glob(filepath.Join(folder, "*.json"))
	if folder == p.folder {
		paths = append([]string{p.first}, paths...)
	}
	out := []PrefabDefinition{}
	for _, path := range paths {
		file, err := p.lookup.read(path)
		if err != nil {
			continue
		}
		definitions, err := parse(file)
		if err != nil {
			continue // not ours to complain about
		}
		for _, definition := range definitions {
			if kind := definition["type"]; kind == kindFx || kind == kindAsset {
				delete(definition, whereKey)
				out = append(out, PrefabDefinition{Folder: folder, JSON: definition})
			}
		}
	}
	p.folders[folder] = out
	return out
}

// Find is a definition of a kind by its id, or nil.
func (f *PrefabFile) Find(kind, id string) *PrefabDefinition {
	for i := range f.Definitions {
		if f.Definitions[i].JSON["type"] == kind && text(f.Definitions[i].JSON["id"]) == localID(id) {
			return &f.Definitions[i]
		}
	}
	return nil
}

// Files are the meshes and images that the definitions name, absolute, whether they are there or not.
func (f *PrefabFile) Files() []string {
	var out []string
	for _, one := range f.Definitions {
		out = append(out, one.files()...)
	}
	slices.Sort(out)
	return slices.Compact(out)
}

func (one PrefabDefinition) files() []string {
	var out []string
	add := func(value any) {
		// A mesh of another module is named as `module:path`, which the lab does not follow.
		if file := text(value); file != "" && !strings.Contains(file, ":") && filepath.IsLocal(filepath.FromSlash(file)) {
			out = append(out, filepath.Join(one.Folder, filepath.FromSlash(file)))
		}
	}
	switch one.JSON["type"] {
	case kindAsset:
		add(one.JSON["file"])
	case kindPrefab:
		add(one.JSON["mesh"])
		states, _ := one.JSON["states"].([]any)
		for _, item := range states {
			state, _ := item.(map[string]any)
			add(state["mesh"])
		}
	}
	return out
}

// OverlayFiles are the files of prefabs that the overlays of the models are of, absolute.
func (d *Document) OverlayFiles() []string {
	var out []string
	for _, model := range d.Models {
		overlays, _ := model.JSON["overlays"].([]any)
		for _, item := range overlays {
			overlay, _ := item.(map[string]any)
			if file := text(overlay["file"]); file != "" && !filepath.IsAbs(file) {
				out = append(out, filepath.Join(filepath.Dir(d.Files[model.File].Path), filepath.FromSlash(file)))
			}
		}
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// Prefabs reads a file that OverlayFiles names, once.
func (d *Document) Prefabs(path string) (*PrefabFile, error) {
	if known, ok := d.prefabs[path]; ok {
		return known, nil
	}
	read, err := ReadPrefabs(path, d.root)
	if err == nil {
		d.prefabs[path] = read
	}
	return read, err
}

// checkOverlays checks what the lab shows on a model. The game reads none of it, so all it can do is warn.
func (c checker) checkOverlays(d *Document, spec map[string]any) {
	given, there := spec["overlays"]
	if !there {
		return
	}
	overlays, ok := given.([]any)
	if !ok {
		c.warn(".overlays", "Overlays are a list of prefabs or effects, each with the \"file\" it is in.")
		return
	}
	for i, item := range overlays {
		at := fmt.Sprintf(".overlays[%d]", i)
		overlay, _ := item.(map[string]any)
		kind, id := kindPrefab, text(overlay[kindPrefab])
		if id == "" {
			kind, id = kindFx, text(overlay[kindFx])
		}
		if id == "" {
			c.warn(at, "An overlay names a \"prefab\" or an \"fx\", and the \"file\" it is in.")
			continue
		}
		for _, field := range []string{"scale", "cell_size"} {
			if value, there := overlay[field]; there {
				if number, ok := numberOf(value); !ok || number <= 0 {
					c.warn(at+"."+field, "%q is a number above 0.", field)
				}
			}
		}
		if value, there := overlay["offset"]; there {
			parts, _ := value.([]any)
			if len(parts) != 3 || slices.ContainsFunc(parts, func(part any) bool { _, ok := numberOf(part); return !ok }) {
				c.warn(at+".offset", "An offset is three numbers: east, up and south.")
			}
		}
		if facing, there := overlay["facing"]; there && !slices.Contains([]any{"north", "east", "south", "west"}, facing) {
			c.warn(at+".facing", "It faces north, east, south or west.")
		}
		if turn, there := overlay["turn"]; there && !slices.Contains([]any{json.Number("0"), json.Number("1"), json.Number("2"), json.Number("3")}, turn) {
			c.warn(at+".turn", "A turn is 0 to 3 quarters clockwise, as the area turns the model.")
		}
		file := text(overlay["file"])
		if file == "" || filepath.IsAbs(file) {
			c.warn(at, "The \"file\" that %s is in is named from the folder of this one.", id)
			continue
		}
		path := filepath.Join(filepath.Dir(c.file), filepath.FromSlash(file))
		prefabs, err := d.Prefabs(path)
		if err != nil {
			c.warn(at+".file", "The lab cannot read it: %v.", err)
			continue
		}
		found := prefabs.Find(kind, id)
		if found == nil {
			c.warn(at+"."+kind, "%s has no %s '%s'.", filepath.Base(path), kind, id)
			continue
		}
		if state := text(overlay["state"]); state != "" {
			states, _ := found.JSON["states"].([]any)
			if !slices.ContainsFunc(states, func(item any) bool { one, _ := item.(map[string]any); return text(one["id"]) == state }) {
				c.warn(at+".state", "'%s' has no state '%s'.", id, state)
			}
		}
		c.checkShown(prefabs, *found, at, map[string]bool{})
	}
}

// checkShown warns of what an overlay would show and the lab has not, and lints foliage GLBs and alpha-cutout atlases.
func (c checker) checkShown(prefabs *PrefabFile, one PrefabDefinition, at string, seen map[string]bool) {
	id := text(one.JSON["id"])
	if seen[id] {
		return
	}
	seen[id] = true
	for _, path := range one.files() {
		if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
			c.warn(at, "There is no %s, which '%s' shows.", path, id)
		} else if strings.EqualFold(filepath.Ext(path), ".glb") {
			if matWarns, err := glb.LintFoliageFile(path); err == nil {
				for _, mw := range matWarns {
					c.warn(at, "%s (%s): %s", filepath.Base(path), id, mw.Message)
				}
			}
		}
	}
	if one.JSON["type"] == kindPrefab {
		materials, _ := one.JSON["materials"].(map[string]any)
		for _, matName := range names(materials) {
			mat, _ := materials[matName].(map[string]any)
			isFoliage := mat["foliage_lighting"] == true
			isMask := text(mat["alpha_mode"]) == "mask"
			if !isFoliage && !isMask {
				continue
			}
			if r, ok := numberOf(mat["roughness"]); ok && r < 0.95 {
				c.warn(at, "'%s' foliage/mask material %q sets roughness=%.2f (< 0.95); matte foliage should use roughness >= 0.95.", id, matName, r)
			}
			if m, ok := numberOf(mat["metalness"]); ok && m > 0 {
				c.warn(at, "'%s' foliage/mask material %q sets metalness=%.2f (> 0); matte foliage should use metalness 0.", id, matName, m)
			}
			if texID := text(mat["texture"]); texID != "" {
				if texDef := prefabs.Find(kindAsset, texID); texDef != nil {
					for _, texPath := range texDef.files() {
						if strings.EqualFold(filepath.Ext(texPath), ".png") {
							if rep, err := imgops.LintAtlasFile(texPath, imgops.AtlasLintOptions{Cols: 1, Rows: 1, MinGutter: 2}); err == nil {
								for _, w := range rep.Warnings {
									c.warn(at, "%s (%s.%s): %s", filepath.Base(texPath), id, matName, w)
								}
							}
						}
					}
				}
			}
		}
	}
	for _, sought := range shownBy(one.JSON) {
		if found := prefabs.Find(sought.kind, sought.id); found != nil {
			c.checkShown(prefabs, *found, at, seen)
		} else {
			c.warn(at, "'%s' names '%s' at %s, which is not found.", id, sought.id, sought.at)
		}
	}
}
