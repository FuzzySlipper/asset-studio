// Package voxelkit reads, checks and imports for Rusty Tales `voxel_kit` and `surface_set` definitions: pieces of
// small cubes, and the relief of half cubes the Engine cuts into their surfaces.
package voxelkit

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	Textures map[string]Texture
	Module   string // the id in the module.json beside the file, if there is one
}

// Definition is one definition of a file.
type Definition struct {
	ID    string
	File  int    // index into Document.Files
	Where string // its path in the file, such as $[0]
	JSON  map[string]any
}

// Load reads the file at path. A surface set its kits use and textures its sets use may be in the JSON files beside it,
// as a Tales module has them.
func Load(path string) (*Document, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	text, err := os.ReadFile(abs)
	if err != nil {
		return nil, err
	}
	return Read(File{Path: abs, Text: text})
}

// Read is Load for a main file whose text is given, such as one that is not saved yet. Texts in others stand for the
// files of their paths.
func Read(main File, others ...File) (*Document, error) {
	doc := &Document{Textures: map[string]Texture{}}
	definitions, err := parse(main)
	if err != nil {
		return nil, err
	}
	doc.add(main, definitions)
	if len(doc.Kits) == 0 && len(doc.Sets) == 0 {
		return nil, fmt.Errorf("%s has no voxel_kit and no surface_set", main.Path)
	}

	given := map[string]File{}
	for _, file := range others {
		given[file.Path] = file
	}
	beside, err := filepath.Glob(filepath.Join(filepath.Dir(main.Path), "*.json"))
	if err != nil {
		return nil, err
	}
	for _, path := range beside {
		if path == main.Path {
			continue
		}
		file, ok := given[path]
		if !ok {
			text, readErr := os.ReadFile(path)
			if readErr != nil {
				continue
			}
			file = File{Path: path, Text: text}
		}
		definitions, parseErr := parse(file)
		if parseErr != nil {
			if ok {
				return nil, parseErr
			}
			continue // not ours to complain about
		}
		if filepath.Base(path) == "module.json" && len(definitions) == 1 {
			doc.Module = text(definitions[0]["id"])
			continue
		}
		if doc.lacksSetIn(definitions) {
			doc.add(file, definitions)
			continue
		}
		doc.addTextures(path, definitions)
	}
	return doc, nil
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
	at := len(d.Files)
	d.Files = append(d.Files, file)
	for i, definition := range definitions {
		id, _ := definition["id"].(string)
		where := fmt.Sprintf("$[%d]", i)
		if root, ok := definition[whereKey].(string); ok {
			where = root
			delete(definition, whereKey)
		}
		switch definition["type"] {
		case "voxel_kit":
			d.Kits = append(d.Kits, Definition{ID: id, File: at, Where: where, JSON: definition})
		case "surface_set":
			d.Sets = append(d.Sets, Definition{ID: id, File: at, Where: where, JSON: definition})
		}
	}
	d.addTextures(file.Path, definitions)
}

func (d *Document) addTextures(path string, definitions []map[string]any) {
	for _, definition := range definitions {
		id, _ := definition["id"].(string)
		picture, _ := definition["file"].(string)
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

// lacksSetIn is whether definitions have a surface set that a kit of the document uses and the document has not.
func (d *Document) lacksSetIn(definitions []map[string]any) bool {
	for _, kit := range d.Kits {
		if d.SetOf(kit) != nil {
			continue
		}
		for _, definition := range definitions {
			if definition["type"] == "surface_set" && definition["id"] == localID(text(kit.JSON["surfaces"])) {
				return true
			}
		}
	}
	return false
}

// SetOf is the surface set a kit chooses its materials from, or nil where the document has none by that name.
func (d *Document) SetOf(kit Definition) *Definition {
	id := localID(text(kit.JSON["surfaces"]))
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
}

// Count counts what a document has.
func (d *Document) Count() Counts {
	counts := Counts{Kits: len(d.Kits), Sets: len(d.Sets)}
	for _, kit := range d.Kits {
		counts.Pieces += len(kit.Names("pieces"))
		counts.Styles += len(kit.Names("styles"))
	}
	for _, set := range d.Sets {
		counts.Surfaces += len(set.Names("surfaces"))
		counts.Reliefs += len(set.Names("reliefs"))
	}
	return counts
}
