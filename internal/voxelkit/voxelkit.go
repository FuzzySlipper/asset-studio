// Package voxelkit reads, checks and imports for Rusty Tales `voxel_kit` and `surface_set` definitions: pieces of
// small cubes, and the relief of half cubes the Engine cuts into their surfaces. It does the same for `voxel_model`
// definitions, which only the lab knows, for the `prop_shapes` of areas, and for `voxel_tileset` and `prop_set`.
package voxelkit

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// DefaultResolution is how many cubes a cell is across where a kit does not say.
const DefaultResolution = 16

// File is one file of definitions as it stands on disk.
type File struct {
	Path string // absolute
	Text []byte
	Away bool // in another folder than the main file, whose surfaces it uses
	New  bool // not on disk yet: the file for the references of a kit's pieces, which the first save makes
}

// SHA256 is the hash of the file's text, by which a later save knows that nobody changed it meanwhile.
func (f File) SHA256() string {
	sum := sha256.Sum256(f.Text)
	return hex.EncodeToString(sum[:])
}

// Texture is the picture of a texture asset.
type Texture struct {
	Path    string // absolute
	Nearest bool
}

// Document is a file of kits and surface sets, with the files beside it that hold the sets its kits use.
type Document struct {
	Files    []File
	Kits     []Definition
	Sets     []Definition
	Models   []Definition
	Shapes   []Shapes
	Tilesets []Definition
	PropSets []Definition
	Areas    []Area
	Textures map[string]Texture
	Module   string // the id in the module.json beside the file, if there is one

	all    []Definition    // those of every file, which others may name
	named  map[int]bool    // the files that were named for this one, all of which is of use
	assets map[string]bool // the ids of the assets in the files that were read

	pieceReferences map[string]any // "<kit>/<piece>" to what it is drawn after

	root    string                 // the folder that no file is read outside of, or blank
	prefabs map[string]*PrefabFile // those that were read for overlays, by their paths
}

// Definition is one definition of a file.
type Definition struct {
	ID    string
	File  int    // index into Document.Files
	Where string // its path in the file, such as $[0]
	JSON  map[string]any
}

// Shapes are the props of an area: names to boxes laid over each other.
type Shapes struct {
	Owner      string // the id of the definition about them, if it has one
	File       int
	Where      string         // the path to the prop_shapes
	Under      string         // what follows the name of a prop in the path to its boxes
	Surfaces   string         // the surface set the area names, if it does
	Resolution float64        // cubes across a cell
	JSON       map[string]any // name to boxes
}

// Options say where else a document may find what it uses.
type Options struct {
	// Others stand for the files of their paths, such as texts that are not saved yet.
	Others []File
	// Surfaces is a file with a surface set to use before any that is found, relative to the main file or absolute.
	Surfaces string
	// Root is the folder that no file is read outside of. None where it is blank.
	Root string
}

// Load reads the file at path. A surface set its kits use and textures its sets use may be in the JSON files beside it,
// as a Tales module has them.
func Load(path string) (*Document, error) {
	return LoadWith(path, Options{})
}

// LoadWith is Load with options.
func LoadWith(path string, options Options) (*Document, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	text, err := os.ReadFile(abs)
	if err != nil {
		return nil, err
	}
	if options.Surfaces != "" && !filepath.IsAbs(options.Surfaces) {
		// What is given on a command line is meant from where it is given.
		if options.Surfaces, err = filepath.Abs(options.Surfaces); err != nil {
			return nil, err
		}
	}
	return ReadWith(File{Path: abs, Text: text}, options)
}

// Read is Load for a main file whose text is given, such as one that is not saved yet. Texts in others stand for the
// files of their paths.
func Read(main File, others ...File) (*Document, error) {
	return ReadWith(main, Options{Others: others})
}

// ReadWith is Read with options.
func ReadWith(main File, options Options) (*Document, error) {
	doc := &Document{Textures: map[string]Texture{}, named: map[int]bool{}, assets: map[string]bool{}, root: options.Root, prefabs: map[string]*PrefabFile{}}
	definitions, err := parse(main)
	if err != nil {
		return nil, err
	}
	doc.add(main, definitions)
	if doc.empty() && !(len(definitions) == 0 && options.Surfaces != "") {
		return nil, fmt.Errorf("%s has no voxel_kit, surface_set, voxel_model, voxel_tileset, prop_set or prop_shapes", main.Path)
	}
	l := lookup{doc: doc, options: options, given: map[string]File{}, seen: map[string]bool{main.Path: true}}
	for _, file := range options.Others {
		l.given[file.Path] = file
	}
	dir := filepath.Dir(main.Path)
	// The file that is named comes before what is found, also where it lies beside the main one.
	if options.Surfaces != "" {
		path := options.Surfaces
		if !filepath.IsAbs(path) {
			path = filepath.Join(dir, filepath.FromSlash(path))
		}
		if err := l.named(path); err != nil {
			return nil, err
		}
	}
	if err := l.folder(dir, false); err != nil {
		return nil, err
	}
	for _, model := range doc.Models {
		if file := text(model.JSON["surfaces_file"]); file != "" && doc.setNamed(text(model.JSON["surfaces"])) == nil {
			if err := l.named(filepath.Join(dir, filepath.FromSlash(file))); err != nil {
				return nil, fmt.Errorf("surfaces_file of %s: %w", model.ID, err)
			}
		}
	}
	l.modules(dir)
	l.references()
	return doc, nil
}

func (d *Document) empty() bool {
	return len(d.Kits)+len(d.Sets)+len(d.Models)+len(d.Shapes)+len(d.Tilesets)+len(d.PropSets)+len(d.Areas) == 0
}

// lookup finds the files that hold what a document uses.
type lookup struct {
	doc     *Document
	options Options
	given   map[string]File
	seen    map[string]bool
}

// inside is whether a path may be read.
func (l lookup) inside(path string) bool {
	if l.options.Root == "" {
		return true
	}
	rel, err := filepath.Rel(l.options.Root, path)
	return err == nil && filepath.IsLocal(rel)
}

func (l lookup) read(path string) (File, error) {
	if file, ok := l.given[path]; ok {
		return file, nil
	}
	if !l.inside(path) {
		return File{}, fmt.Errorf("%s is outside of %s", path, l.options.Root)
	}
	text, err := os.ReadFile(path)
	return File{Path: path, Text: text}, err
}

// folder adds the files of a folder with a definition the document lacks, and knows the textures of the rest.
func (l lookup) folder(dir string, away bool) error {
	beside, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		return err
	}
	inBeside := make(map[string]bool, len(beside))
	for _, p := range beside {
		inBeside[p] = true
	}
	for path := range l.given {
		if !inBeside[path] && filepath.Dir(path) == dir && strings.HasSuffix(path, ".json") {
			beside = append(beside, path)
			inBeside[path] = true
		}
	}
	sort.Strings(beside)
	type held struct {
		file        File
		definitions []map[string]any
	}
	var rest []held
	for _, path := range beside {
		if l.seen[path] {
			continue
		}
		l.seen[path] = true
		file, readErr := l.read(path)
		if readErr != nil {
			continue
		}
		file.Away = away
		definitions, parseErr := parse(file)
		if parseErr != nil {
			if _, ok := l.given[path]; ok {
				return parseErr
			}
			continue // not ours to complain about
		}
		if filepath.Base(path) == "module.json" && len(definitions) == 1 {
			if !away {
				l.doc.Module = text(definitions[0]["id"])
			}
			continue
		}
		rest = append(rest, held{file, definitions})
	}
	// One that is added may lack something that is in a file before it.
	for added := true; added; {
		added = false
		for i, one := range rest {
			if one.definitions != nil && l.doc.lacksOneOf(one.definitions) {
				l.doc.addUsed(one.file, one.definitions)
				rest[i].definitions, added = nil, true
			}
		}
	}
	for _, one := range rest {
		l.doc.addTextures(one.file.Path, one.definitions)
	}
	return nil
}

// named adds a file that is named as the one with the surfaces, and knows the textures beside it.
func (l lookup) named(path string) error {
	if l.seen[path] {
		return nil
	}
	file, err := l.read(path)
	if err != nil {
		return err
	}
	file.Away = filepath.Dir(path) != filepath.Dir(l.doc.Files[0].Path)
	definitions, err := parse(file)
	if err != nil {
		return err
	}
	l.seen[path] = true
	l.doc.named[l.doc.addUsed(file, definitions)] = true
	return l.folder(filepath.Dir(path), file.Away)
}

// References of pieces, which only the lab shows, are in a file beside their kit: the game refuses a kit that has more in it
// than it knows, and reads every .json of a module.
const (
	kindReferences      = "voxel_references"
	referencesExtension = ".voxelrefs"
	blankReferences     = "{\n  \"type\": \"voxel_references\",\n  \"pieces\": {}\n}\n"
)

// ReferencesFile is where the references of the pieces of a file are.
func ReferencesFile(path string) string {
	return strings.TrimSuffix(path, ".json") + referencesExtension
}

// references adds the file with the references of the main file's pieces, blank where there is none yet.
func (l lookup) references() {
	if len(l.doc.Kits) == 0 {
		return
	}
	path := ReferencesFile(l.doc.Files[0].Path)
	file, err := l.read(path)
	if errors.Is(err, fs.ErrNotExist) {
		file, err = File{Path: path, Text: []byte(blankReferences), New: true}, nil
	}
	if err != nil {
		return
	}
	definitions, err := parse(file)
	if err != nil || len(definitions) != 1 || definitions[0]["type"] != kindReferences {
		return // no file of the lab's
	}
	l.doc.pieceReferences, _ = definitions[0]["pieces"].(map[string]any)
	l.doc.Files = append(l.doc.Files, file)
}

// modules looks where the game would for definitions that are still not found: at the root of the module the file is in, which
// may be some folders up, and in the module beside that one which a reference names.
func (l lookup) modules(dir string) {
	root := ""
	for at := dir; l.inside(at); at = filepath.Dir(at) {
		if id := moduleID(at); id != "" {
			root, l.doc.Module = at, id
			break
		}
		if at == filepath.Dir(at) {
			break
		}
	}
	if root == "" || len(l.doc.lacking()) == 0 {
		return
	}
	if root != dir {
		_ = l.folder(root, true)
	}
	for _, wanted := range l.doc.lacking() {
		reference := wanted.name
		at := strings.LastIndexAny(reference, ":/")
		if at < 0 || reference[:at] == l.doc.Module {
			continue
		}
		manifests, _ := filepath.Glob(filepath.Join(filepath.Dir(root), "*", "module.json"))
		for _, manifest := range manifests {
			if folder := filepath.Dir(manifest); l.inside(folder) && moduleID(folder) == reference[:at] {
				_ = l.folder(folder, true)
			}
		}
	}
}

// ModuleOf is the id of the module that a folder is in, or blank.
func ModuleOf(folder string) string {
	for at := folder; ; at = filepath.Dir(at) {
		if id := moduleID(at); id != "" || at == filepath.Dir(at) {
			return id
		}
	}
}

// moduleID is the id of the module whose root a folder is, or blank.
func moduleID(dir string) string {
	raw, err := os.ReadFile(filepath.Join(dir, "module.json"))
	if err != nil {
		return ""
	}
	definitions, err := parse(File{Path: dir, Text: raw})
	if err != nil || len(definitions) != 1 {
		return ""
	}
	return text(definitions[0]["id"])
}

func parse(file File) ([]map[string]any, error) {
	decoder := json.NewDecoder(bytes.NewReader(bytes.TrimPrefix(file.Text, []byte("\xef\xbb\xbf"))))
	decoder.UseNumber()
	var root any
	if err := decoder.Decode(&root); err != nil {
		return nil, fmt.Errorf("%s: %w", file.Path, err)
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("%s: text after the end of the JSON", file.Path)
	}
	items, listed := root.([]any)
	if !listed {
		items = []any{root}
	}
	definitions := make([]map[string]any, len(items)) // nil where an item is no definition, so indexes hold
	for i, item := range items {
		definitions[i], _ = item.(map[string]any)
	}
	if !listed && definitions[0] != nil {
		definitions[0][whereKey] = "$"
	}
	return definitions, nil
}

// whereKey marks the definition of a file that is not a list. No definition can have it: field names are not blank.
const whereKey = ""

func (d *Document) add(file File, definitions []map[string]any) {
	at := d.addUsed(file, definitions)
	for i, definition := range definitions {
		id, _ := definition["id"].(string)
		where := d.whereOf(i, definition)
		switch definition["type"] {
		case "voxel_kit":
			d.Kits = append(d.Kits, Definition{ID: id, File: at, Where: where, JSON: definition})
		case "voxel_model":
			d.Models = append(d.Models, Definition{ID: id, File: at, Where: where, JSON: definition})
		case kindTileset:
			d.Tilesets = append(d.Tilesets, Definition{ID: id, File: at, Where: where, JSON: definition})
		case kindProps:
			d.PropSets = append(d.PropSets, Definition{ID: id, File: at, Where: where, JSON: definition})
			d.addPropShapes(definition, id, at, where)
		}
		d.addShapes(definition, id, at, where)
		d.addAreas(definition, id, at, where)
		delete(definition, whereKey)
	}
}

func (d *Document) whereOf(index int, definition map[string]any) string {
	if root, ok := definition[whereKey].(string); ok {
		return root
	}
	return fmt.Sprintf("$[%d]", index)
}

// addUsed adds a file for what others may name in it, and gives its place among the files.
func (d *Document) addUsed(file File, definitions []map[string]any) int {
	at := len(d.Files)
	d.Files = append(d.Files, file)
	for i, definition := range definitions {
		one := Definition{ID: text(definition["id"]), File: at, Where: d.whereOf(i, definition), JSON: definition}
		switch definition["type"] {
		case kindSet:
			d.Sets = append(d.Sets, one)
			d.all = append(d.all, one)
		case kindKit, kindModel, kindTileset, kindProps:
			d.all = append(d.all, one)
		}
	}
	d.addTextures(file.Path, definitions)
	return at
}

// addPropShapes adds the props of a set that are made of boxes.
func (d *Document) addPropShapes(set map[string]any, owner string, file int, where string) {
	props, _ := set["props"].(map[string]any)
	boxes := map[string]any{}
	for name, item := range props {
		if prop, ok := item.(map[string]any); ok {
			if shapes, ok := prop["shapes"].([]any); ok {
				boxes[name] = shapes
			}
		}
	}
	if len(boxes) > 0 {
		d.Shapes = append(d.Shapes, Shapes{
			Owner: owner, File: file, Where: where + ".props", Under: ".shapes", Surfaces: text(set["surfaces"]),
			Resolution: DefaultResolution, JSON: boxes,
		})
	}
}

// addShapes adds every prop_shapes in a value, with what the area about it says.
func (d *Document) addShapes(value any, owner string, file int, where string) {
	switch value := value.(type) {
	case map[string]any:
		if shapes, ok := value["prop_shapes"].(map[string]any); ok {
			number := func(field string, otherwise float64) float64 {
				if given, ok := value[field].(json.Number); ok {
					if parsed, err := given.Float64(); err == nil && parsed > 0 {
						return parsed
					}
				}
				return otherwise
			}
			resolution := float64(DefaultResolution)
			if _, area := value["walls"]; area {
				resolution = 8 // what an area has that does not say
			}
			d.Shapes = append(d.Shapes, Shapes{
				Owner: owner, File: file, Where: where + ".prop_shapes", Surfaces: text(value["surfaces"]),
				Resolution: number("resolution", resolution) * number("detail", 1), JSON: shapes,
			})
		}
		for _, key := range names(value) {
			if key != whereKey {
				d.addShapes(value[key], owner, file, where+"."+key)
			}
		}
	case []any:
		for i, item := range value {
			d.addShapes(item, owner, file, fmt.Sprintf("%s[%d]", where, i))
		}
	}
}

func (d *Document) addTextures(path string, definitions []map[string]any) {
	for _, definition := range definitions {
		id, _ := definition["id"].(string)
		picture, _ := definition["file"].(string)
		if definition["type"] == "asset" {
			d.assets[id] = true
		}
		if definition["type"] != "asset" || id == "" || picture == "" {
			continue
		}
		if _, known := d.Textures[id]; !known {
			d.Textures[id] = Texture{
				Path:    filepath.Join(filepath.Dir(path), filepath.FromSlash(picture)),
				Nearest: definition["sampling"] == "nearest",
			}
		}
	}
}

// SetOf is the surface set a kit or a model chooses its materials from, or nil where the document has none by that name.
func (d *Document) SetOf(definition Definition) *Definition {
	return d.setNamed(text(d.Whole(definition)["surfaces"]))
}

// TexturesInUse are the ids of the textures that a surface of a set has and the document knows.
func (d *Document) TexturesInUse() []string {
	used := map[string]any{}
	for _, set := range d.Sets {
		surfaces := d.surfacesIn(&set)
		for _, surface := range surfaces {
			spec, _ := surface.(map[string]any)
			id := text(spec["texture"])
			if _, known := d.Textures[id]; known {
				used[id] = nil
			}
		}
	}
	return names(used)
}

func (d *Document) setNamed(reference string) *Definition {
	id := localID(reference)
	for i := range d.Sets {
		if d.Sets[i].ID == id {
			return &d.Sets[i]
		}
	}
	return nil
}

// isLocal is whether a reference is to a definition of the document's own module, which is then in reach. One that names
// a module is to another, unless the module.json beside the files says that it is this one.
func (d *Document) isLocal(reference string) bool {
	at := strings.LastIndexAny(reference, ":/")
	return at < 0 || (d.Module != "" && reference[:at] == d.Module)
}

// localID is an id without the module it may be written with.
func localID(reference string) string {
	return reference[strings.LastIndexAny(reference, ":/")+1:]
}

func text(value any) string {
	s, _ := value.(string)
	return s
}

// Names are the sorted keys of an object that a definition has at a field.
func (d Definition) Names(field string) []string {
	object, _ := d.JSON[field].(map[string]any)
	return names(object)
}

func names(object map[string]any) []string {
	out := make([]string, 0, len(object))
	for name := range object {
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}

// Counts says how much a document has of each kind.
type Counts struct {
	Kits     int `json:"kits"`
	Pieces   int `json:"pieces"`
	Styles   int `json:"styles"`
	Sets     int `json:"surfaceSets"`
	Surfaces int `json:"surfaces"`
	Reliefs  int `json:"reliefs"`
	Models   int `json:"models"`
	Shapes   int `json:"propShapes"`
	Themes   int `json:"themes"`
	Tilesets int `json:"tilesets"`
	PropSets int `json:"propSets"`
	Props    int `json:"props"`
}

// Count counts what a document has.
func (d *Document) Count() Counts {
	counts := Counts{Kits: len(d.Kits), Sets: len(d.Sets), Models: len(d.Models), Tilesets: len(d.Tilesets), PropSets: len(d.PropSets)}
	for _, shapes := range d.Shapes {
		counts.Shapes += len(shapes.JSON)
	}
	for _, kit := range d.Kits {
		counts.Pieces += len(kit.Names("pieces"))
		counts.Styles += len(kit.Names("styles"))
		counts.Themes += len(kit.Names("themes"))
	}
	for _, set := range d.PropSets {
		counts.Props += len(set.Names("props"))
	}
	for _, set := range d.Sets {
		counts.Surfaces += len(set.Names("surfaces"))
		counts.Reliefs += len(set.Names("reliefs"))
	}
	return counts
}
