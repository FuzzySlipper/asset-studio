package voxelexport

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

var hexColorPattern = regexp.MustCompile(`^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$`)

// Options say how a prop set is written.
type Options struct {
	RepoRoot  string // where the Node worker is
	Set       string // the id of the prop set; the only one of the file where it is blank
	Folder    string // the folder of the module it goes to, absolute
	Rusty     string // the Engine's command, to pack cube objects; found by itself where it is blank
	Force     bool   // write over a file with other definitions
	PictureBg string // optional #rgb/#rrggbb backdrop for transparent model pictures (default: underlying voxel surface/texture colour)
}

// Output is one file to write.
type Output struct {
	Path string // from the folder, with slashes
	Data []byte
}

// PropSet is a prop set as it is to be written: nothing of it is on disk yet.
type PropSet struct {
	ID        string   `json:"set"`
	Files     []Output `json:"-"`
	Objects   []string `json:"objects"`   // assets of cubes
	Meshes    []string `json:"meshes"`    // assets of meshes
	Images    []string `json:"images"`    // assets of what the pictures of the objects show
	Elsewhere []string `json:"elsewhere"` // assets that it names and does not make
	Removed   []string `json:"removed"`   // files of the export before that it no longer has, from the folder
	Rusty     string   `json:"rusty,omitempty"`
	Warnings  []string `json:"warnings"`
}

// Paths are where its files go, from the folder.
func (p *PropSet) Paths() []string {
	out := make([]string, len(p.Files))
	for i, file := range p.Files {
		out[i] = file.Path
	}
	return out
}

// Write writes the files under a folder, and then takes away those of the export before that nothing names any more.
func (p *PropSet) Write(folder string) error {
	for _, file := range p.Files {
		at := filepath.Join(folder, filepath.FromSlash(file.Path))
		if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(at, file.Data, 0o644); err != nil {
			return err
		}
	}
	for _, file := range p.Removed {
		if err := os.Remove(filepath.Join(folder, filepath.FromSlash(file))); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// MakePropSet makes the files of a prop set. It refuses one with problems, and to go over what others wrote.
func MakePropSet(ctx context.Context, doc *voxelkit.Document, options Options) (*PropSet, error) {
	set, err := choose(doc, options.Set)
	if err != nil {
		return nil, err
	}
	if err := sound(doc, *set); err != nil {
		return nil, err
	}
	out := &PropSet{ID: set.ID, Objects: []string{}, Meshes: []string{}, Images: []string{}, Elsewhere: []string{}, Removed: []string{}, Warnings: []string{}}
	params := map[string]any{"set": set.ID, "pictures": Pictures(doc, func(id string, err error) {
		out.Warnings = append(out.Warnings, fmt.Sprintf("texture %s: %v", id, err))
	}), "images": Images(doc, func(path string, err error) {
		out.Warnings = append(out.Warnings, fmt.Sprintf("image %s: %v", path, err))
	})}
	// Names of what stays behind need their module where the set goes to another.
	target := voxelkit.ModuleOf(options.Folder)
	if target != "" && doc.Module != "" && target != doc.Module {
		params["module"] = doc.Module
	}
	if options.PictureBg != "" {
		if !hexColorPattern.MatchString(options.PictureBg) {
			return nil, fmt.Errorf("picture-bg must be a hex colour as #RGB or #RRGGBB, not %q", options.PictureBg)
		}
		params["pictureBg"] = options.PictureBg
	}
	type asset struct {
		Asset  string `json:"asset"`
		File   string `json:"file"`
		Model  string `json:"model"`
		Base64 string `json:"base64"`
	}
	var composed struct {
		Text      string   `json:"text"`
		Source    string   `json:"source"`
		Objects   []asset  `json:"objects"`
		Meshes    []asset  `json:"meshes"`
		Images    []asset  `json:"images"`
		Elsewhere []string `json:"elsewhere"`
	}
	if err := Call(ctx, options.RepoRoot, "voxel.exportPropSet", doc, params, &composed); err != nil {
		return nil, err
	}
	out.Elsewhere = append(out.Elsewhere, composed.Elsewhere...)
	name := set.ID + ".json"
	made := claim{set: set.ID, assets: map[string]string{}, files: map[string]bool{}, elsewhere: map[string]bool{}}
	for _, one := range slices.Concat(composed.Objects, composed.Meshes, composed.Images) {
		made.assets[one.Asset] = one.File
		made.files[path.Clean(one.File)] = true
	}
	for _, asset := range composed.Elsewhere {
		// One without a module is of the module of the source.
		at := strings.LastIndexAny(asset, ":/")
		if at < 0 && params["module"] == nil || at >= 0 && target != "" && asset[:at] == target {
			made.elsewhere[asset[at+1:]] = true
		}
	}
	before, shared, err := made.over(options.Folder, name, options.Force)
	if err != nil {
		return nil, err
	}
	if len(composed.Objects) > 0 {
		packed, rusty, warnings, err := pack(ctx, options.Rusty, composed.Source)
		if err != nil {
			return nil, err
		}
		out.Rusty = rusty
		out.Warnings = append(out.Warnings, warnings...)
		for _, object := range composed.Objects {
			data, ok := packed[object.Model]
			if !ok {
				return nil, fmt.Errorf("%s packed no %s", rusty, object.Model)
			}
			out.Objects = append(out.Objects, object.Asset)
			out.Files = append(out.Files, Output{Path: object.File, Data: data})
		}
	}
	for _, made := range []struct {
		assets []asset
		told   *[]string
	}{{composed.Meshes, &out.Meshes}, {composed.Images, &out.Images}} {
		for _, one := range made.assets {
			data, err := base64.StdEncoding.DecodeString(one.Base64)
			if err != nil {
				return nil, err
			}
			*made.told = append(*made.told, one.Asset)
			out.Files = append(out.Files, Output{Path: one.File, Data: data})
		}
	}
	for _, file := range out.Files {
		if !filepath.IsLocal(filepath.FromSlash(file.Path)) {
			return nil, fmt.Errorf("%q is outside of the folder", file.Path)
		}
	}
	if !options.Force {
		if err := untouched(options.Folder, out.Files, before); err != nil {
			return nil, err
		}
	}
	for file := range before {
		if _, err := os.Lstat(filepath.Join(options.Folder, filepath.FromSlash(file))); err == nil && !made.files[file] && !shared[file] {
			out.Removed = append(out.Removed, file)
		}
	}
	sort.Strings(out.Removed)
	// The definitions come last, so that they never name a file that is not there.
	out.Files = append(out.Files, Output{Path: name, Data: []byte(composed.Text)})
	return out, nil
}

func choose(doc *voxelkit.Document, id string) (*voxelkit.Definition, error) {
	ids := make([]string, len(doc.PropSets))
	for i := range doc.PropSets {
		if ids[i] = doc.PropSets[i].ID; ids[i] == id {
			return &doc.PropSets[i], nil
		}
	}
	switch {
	case len(ids) == 0:
		return nil, errors.New("this file has no prop_set")
	case id != "":
		return nil, fmt.Errorf("this file has no prop_set %q; it has %s", id, strings.Join(ids, ", "))
	case len(ids) > 1:
		return nil, fmt.Errorf("this file has %d prop sets; name one of %s", len(ids), strings.Join(ids, ", "))
	}
	return &doc.PropSets[0], nil
}

// sound refuses a set that has problems itself or in a model it is made of.
func sound(doc *voxelkit.Document, set voxelkit.Definition) error {
	places := []voxelkit.Definition{set}
	props, _ := set.JSON["props"].(map[string]any)
	for _, item := range props {
		prop, _ := item.(map[string]any)
		for _, made := range []string{"object", "mesh"} {
			if asset, ok := prop[made].(string); ok {
				if model := doc.ModelOfAsset(made, asset); model != nil {
					places = append(places, *model)
				}
			}
		}
	}
	var told []string
	for _, problem := range doc.Validate().Problems {
		for _, place := range places {
			rest, under := strings.CutPrefix(problem.Path, place.Where)
			if under && problem.File == doc.Files[place.File].Path && (rest == "" || strings.ContainsAny(rest[:1], ".[")) {
				told = append(told, fmt.Sprintf("%s%s: %s", place.ID, rest, problem.Message))
				break
			}
		}
	}
	if len(told) > 0 {
		return errors.New(strings.Join(told, "\n"))
	}
	return nil
}

// claim is what an export is about to write.
type claim struct {
	set       string
	assets    map[string]string // the id of each asset to its file
	files     map[string]bool
	elsewhere map[string]bool // ids of assets of the folder's own module that the set names and that are not made here
}

// over checks the definitions of a folder before an export goes into it. What it writes over must be of an earlier export
// of the same set, as madeBefore tells: a folder or a name alone is no proof. No other file beside it may define the same, or
// have an asset with one of its files unless the earlier export made that file: then it is the same object with other
// pictures, say. It returns the files of the earlier export, and those that something else has a use for.
func (c claim) over(folder, name string, force bool) (before, shared map[string]bool, err error) {
	beside, err := filepath.Glob(filepath.Join(folder, "*.json"))
	if err != nil {
		return nil, nil, err
	}
	var made map[string]string
	if raw, err := os.ReadFile(filepath.Join(folder, name)); err == nil {
		if definitions, err := definitionsIn(raw); err == nil {
			made = madeBefore(folder, definitions, c.set)
		}
	}
	known := map[string]bool{}
	for _, file := range made {
		known[path.Clean(file)] = true
	}
	before, shared = map[string]bool{}, map[string]bool{}
	for _, at := range beside {
		raw, err := os.ReadFile(at)
		if err != nil {
			return nil, nil, err
		}
		same := filepath.Base(at) == name
		definitions, err := definitionsIn(raw)
		if err != nil {
			if same && !force {
				return nil, nil, fmt.Errorf("%s is there already and is no JSON of ours", at)
			}
			continue
		}
		for _, one := range definitions {
			kind, id, file := text(one["type"]), text(one["id"]), text(one["file"])
			key := kind + " " + id
			_, ours := c.assets[id]
			ours = ours && kind == "asset" || key == "prop_set "+c.set
			owned := same && kind == "asset" && made[id] != "" && made[id] == file
			lost := owned && !ours && c.elsewhere[id]
			switch {
			case !same && ours:
				return nil, nil, fmt.Errorf("%s has a definition %q already; the module would have it twice", at, key)
			case !same && kind == "asset" && file != "" && c.files[path.Clean(file)] && !known[path.Clean(file)]:
				return nil, nil, fmt.Errorf("%s has %s as the file of %q, which this would write over", at, file, key)
			case !same:
				shared[path.Clean(file)] = true
			case key == "prop_set "+c.set:
			case !owned && !force:
				return nil, nil, fmt.Errorf("%s holds %q, which this would write over and which no earlier export of %s made", at, key, c.set)
			case lost && !force:
				return nil, nil, fmt.Errorf("%s holds %q, which a prop still names and no model here makes any more; name another model in the prop, or take it out", at, key)
			case owned && !lost:
				before[path.Clean(file)] = true
			default:
				shared[path.Clean(file)] = true
			}
		}
	}
	return before, shared, nil
}

// glbMark is in every GLB of the lab's exporter.
var glbMark = []byte(`"generator":"Asset Studio voxel lab"`)

// madeBefore are the assets that an earlier export of a set made, to their files: those its props name, in the places that
// exports put them, and no GLB that something else wrote.
func madeBefore(folder string, definitions []map[string]any, set string) map[string]string {
	files, shows := map[string]string{}, map[string]map[string]any{}
	for _, one := range definitions {
		if text(one["type"]) == "asset" {
			files[text(one["id"])] = text(one["file"])
			shows[text(one["id"])], _ = one["pictures"].(map[string]any)
		}
	}
	made := map[string]string{}
	for _, one := range definitions {
		if text(one["type"]) != "prop_set" || text(one["id"]) != set {
			continue
		}
		props, _ := one["props"].(map[string]any)
		for _, item := range props {
			prop, _ := item.(map[string]any)
			// An id with a module or a path in it is none that an export gives.
			if id := text(prop["object"]); !strings.ContainsAny(id, `:/\`) && files[id] == "objects/"+id+".cubeobject" {
				made[id] = files[id]
				for _, picture := range shows[id] {
					if image := text(picture); strings.HasPrefix(image, id+"_") && files[image] == "objects/"+image+".png" {
						made[image] = files[image]
					}
				}
			}
			id := text(prop["mesh"])
			if model := strings.TrimSuffix(id, "_model"); strings.ContainsAny(id, `:/\`) || files[id] != "meshes/props/"+model+".glb" && files[id] != "meshes/props/"+id+".glb" {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(folder, filepath.FromSlash(files[id])))
			if errors.Is(err, os.ErrNotExist) || err == nil && bytes.Contains(raw, glbMark) {
				made[id] = files[id]
			}
		}
	}
	return made
}

// untouched refuses to write over a file that no earlier export made, unless it holds the same.
func untouched(folder string, files []Output, before map[string]bool) error {
	for _, file := range files {
		if before[path.Clean(file.Path)] {
			continue
		}
		at := filepath.Join(folder, filepath.FromSlash(file.Path))
		there, err := os.ReadFile(at)
		switch {
		case errors.Is(err, os.ErrNotExist):
		case err != nil:
			return err
		case !bytes.Equal(there, file.Data):
			return fmt.Errorf("%s is there already, and no earlier export of this set made it", at)
		}
	}
	return nil
}

// definitionsIn are the definitions of a file, a list of them or one alone.
func definitionsIn(raw []byte) ([]map[string]any, error) {
	var root any
	if err := json.Unmarshal(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf")), &root); err != nil {
		return nil, err
	}
	items, listed := root.([]any)
	if !listed {
		items = []any{root}
	}
	var definitions []map[string]any
	for _, item := range items {
		if one, ok := item.(map[string]any); ok {
			definitions = append(definitions, one)
		}
	}
	return definitions, nil
}

func text(value any) string {
	said, _ := value.(string)
	return said
}

// packer finds the Engine's command that packs cube objects: the one that is named, one in the environment as
// STUDIO_RUSTY, the one on PATH, or else the newest that is installed. An older one does not know how.
func packer(ctx context.Context, named string) (string, error) {
	if named == "" {
		named = strings.TrimSpace(os.Getenv("STUDIO_RUSTY"))
	}
	if named != "" {
		found, err := exec.LookPath(named)
		if err != nil {
			return "", fmt.Errorf("rusty is needed to pack cube objects: %w", err)
		}
		if !packs(ctx, found) {
			return "", fmt.Errorf("%s does not pack cube objects; it takes one with `rusty asset cube-objects`", found)
		}
		return found, nil
	}
	if found, err := exec.LookPath("rusty"); err == nil && packs(ctx, found) {
		return found, nil
	}
	cache, err := os.UserCacheDir()
	if err != nil {
		cache = ""
	}
	if given := os.Getenv("RUSTY_ENGINE_CACHE"); given != "" {
		cache = given
	} else {
		cache = filepath.Join(cache, "rusty-engine")
	}
	installed, _ := filepath.Glob(filepath.Join(cache, "pairs", "*", "runtime-pack", "bin", "rusty"))
	when := map[string]time.Time{}
	for _, one := range installed {
		if info, err := os.Stat(one); err == nil {
			when[one] = info.ModTime()
		}
	}
	sort.Slice(installed, func(i, j int) bool { return when[installed[i]].After(when[installed[j]]) })
	for _, one := range installed[:min(len(installed), 8)] {
		if packs(ctx, one) {
			return one, nil
		}
	}
	return "", errors.New("breakable objects are packed by the Engine's `rusty asset cube-objects`, and no `rusty` here knows it: name one, or set STUDIO_RUSTY")
}

func packs(ctx context.Context, rusty string) bool {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	said, _ := exec.CommandContext(ctx, rusty, "asset", "--help").CombinedOutput()
	return bytes.Contains(said, []byte("cube-objects"))
}

// pack packs models, and gives each by its id. One that is not sound tells why, and none is packed then.
func pack(ctx context.Context, named, models string) (map[string][]byte, string, []string, error) {
	rusty, err := packer(ctx, named)
	if err != nil {
		return nil, "", nil, err
	}
	dir, err := os.MkdirTemp("", "studio-objects-")
	if err != nil {
		return nil, "", nil, err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	source, into := filepath.Join(dir, "models.json"), filepath.Join(dir, "packed")
	if err := os.WriteFile(source, []byte(models), 0o644); err != nil {
		return nil, "", nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	var said bytes.Buffer
	cmd := exec.CommandContext(ctx, rusty, "asset", "cube-objects", source, "--output", into)
	cmd.Stderr = &said
	printed, runErr := cmd.Output()
	var report struct {
		Models []struct {
			ID       string   `json:"id"`
			Errors   []string `json:"errors"`
			Warnings []string `json:"warnings"`
		} `json:"models"`
	}
	if err := json.Unmarshal(printed, &report); err != nil {
		return nil, "", nil, fmt.Errorf("%s: %w: %s", rusty, errors.Join(runErr, err), bytes.TrimSpace(said.Bytes()))
	}
	var refused, warnings []string
	for _, model := range report.Models {
		for _, one := range model.Errors {
			refused = append(refused, fmt.Sprintf("%s: %s", model.ID, one))
		}
		for _, one := range model.Warnings {
			warnings = append(warnings, fmt.Sprintf("%s: %s", model.ID, one))
		}
	}
	if len(refused) > 0 {
		return nil, "", nil, fmt.Errorf("the Engine does not take these as objects:\n%s", strings.Join(refused, "\n"))
	}
	if runErr != nil {
		return nil, "", nil, fmt.Errorf("%s: %w: %s", rusty, runErr, bytes.TrimSpace(said.Bytes()))
	}
	packed := map[string][]byte{}
	files, _ := filepath.Glob(filepath.Join(into, "*.cubeobject"))
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			return nil, "", nil, err
		}
		packed[strings.TrimSuffix(path.Base(filepath.ToSlash(file)), ".cubeobject")] = data
	}
	return packed, rusty, warnings, nil
}
