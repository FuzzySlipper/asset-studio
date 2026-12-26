// Package bodylibrary resolves the same finite set of game bodies for Studio,
// the CLI and export. Only project decisions belong in the game repository.
package bodylibrary

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const ProjectFile = "parahuman-bodies.json"
const schema = "parahuman-project-bodies/1"

type Recipe map[string]any

type Body struct {
	Key    string `json:"key"`
	Name   string `json:"name"`
	Frame  string `json:"frame"`
	Recipe Recipe `json:"recipe"`
	Custom bool   `json:"custom,omitempty"`
}

type project struct {
	Schema   string   `json:"schema"`
	Approved []string `json:"approved"`
	Custom   []Body   `json:"custom,omitempty"`
}

type Library struct {
	Root      string
	File      string
	Frames    []string
	Limits    map[string][2]float64
	Templates map[string]Recipe
	all       map[string]Body
	defaults  []string
	project   project
}

type List struct {
	ProjectFile string   `json:"projectFile"`
	Inherited   bool     `json:"inherited"`
	Ready       bool     `json:"ready"`
	Bodies      []Body   `json:"bodies"`
	Approved    []string `json:"approved"`
}

func PackDir(root string) string { return filepath.Join(root, "packages", "parahuman-data", ".bodies") }

// With no saved choice the project follows the shared library. Once any choice
// is saved, even an empty approval list is authoritative on future loads.
func Open(root, projectDir string) (*Library, error) {
	raw, err := os.ReadFile(filepath.Join(root, "packages", "parahuman-data", "sources", "bodies.json"))
	if err != nil {
		return nil, err
	}
	var catalog struct {
		Frames         []string
		Limits         map[string][2]float64
		Proportions    map[string][2]float64
		TissueDefaults Recipe
		Templates      map[string]Recipe
		Physiques      map[string]Recipe
	}
	if err := json.Unmarshal(raw, &catalog); err != nil {
		return nil, err
	}
	maps.Copy(catalog.Limits, catalog.Proportions)
	l := &Library{Root: root, File: filepath.Join(projectDir, ProjectFile), Frames: catalog.Frames, Limits: catalog.Limits, Templates: catalog.Templates, all: map[string]Body{}}
	builds := slices.Sorted(maps.Keys(catalog.Physiques))
	for _, frame := range l.Frames {
		for _, name := range builds {
			key := frame + "-" + strings.ToLower(name)
			recipe := Recipe{"gravity": true, "pattern": "front", "bustGravity": true, "bustPattern": "natural"}
			for k := range l.Limits {
				recipe[k] = float64(0)
			}
			maps.Copy(recipe, catalog.TissueDefaults)
			maps.Copy(recipe, catalog.Physiques[name])
			b := Body{Key: key, Name: name, Frame: frame, Recipe: recipe}
			if err := l.validate(b); err != nil {
				return nil, err
			}
			l.all[key] = b
			l.defaults = append(l.defaults, key)
		}
	}
	raw, err = os.ReadFile(l.File)
	if os.IsNotExist(err) {
		l.project.Approved = slices.Clone(l.defaults)
		return l, nil
	}
	if err != nil {
		return nil, err
	}
	// Never silently restore the full catalog over a broken approval document.
	if err = json.Unmarshal(raw, &l.project); err != nil {
		return nil, fmt.Errorf("%s: %w", l.File, err)
	}
	if l.project.Schema != schema || l.project.Approved == nil {
		return nil, fmt.Errorf("%s needs schema %q and an approved array", l.File, schema)
	}
	for _, b := range l.project.Custom {
		if _, found := l.all[b.Key]; found {
			return nil, fmt.Errorf("duplicate body %q in %s", b.Key, l.File)
		}
		// Fill only missing controls. Projection and drape describe how
		// existing volume is carried, and have nonzero editor defaults.
		for k, v := range catalog.TissueDefaults {
			if _, present := b.Recipe[k]; !present && b.Recipe != nil {
				b.Recipe[k] = v
			}
		}
		for k := range catalog.Proportions {
			if _, present := b.Recipe[k]; !present && b.Recipe != nil {
				b.Recipe[k] = float64(0)
			}
		}
		if _, present := b.Recipe["bustPattern"]; !present && b.Recipe != nil {
			b.Recipe["bustPattern"] = "natural"
		}
		if _, present := b.Recipe["bustGravity"]; !present && b.Recipe != nil {
			b.Recipe["bustGravity"] = true
		}
		if err := l.validate(b); err != nil {
			return nil, err
		}
		b.Custom = true
		l.all[b.Key] = b
	}
	if err := l.selectKeys(l.project.Approved); err != nil {
		return nil, err
	}
	return l, nil
}

var keyPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)

func (l *Library) validate(b Body) error {
	if !keyPattern.MatchString(b.Key) || strings.TrimSpace(b.Name) == "" {
		return fmt.Errorf("provide a name and a lowercase body key using letters, digits, dashes or underscores")
	}
	if !slices.Contains(l.Frames, b.Frame) {
		return fmt.Errorf("unknown body frame %q", b.Frame)
	}
	for k, limit := range l.Limits {
		v, ok := b.Recipe[k].(float64)
		if !ok || v < limit[0] || v > limit[1] {
			return fmt.Errorf("%s needs %s between %g and %g", b.Key, k, limit[0], limit[1])
		}
	}
	if _, ok := b.Recipe["gravity"].(bool); !ok {
		return fmt.Errorf("%s needs gravity true or false", b.Key)
	}
	if _, ok := b.Recipe["bustGravity"].(bool); !ok {
		return fmt.Errorf("%s needs bustGravity true or false", b.Key)
	}
	switch b.Recipe["bustPattern"] {
	case "natural", "lower", "wide", "close":
	default:
		return fmt.Errorf("%s needs bustPattern natural, lower, wide or close", b.Key)
	}
	switch b.Recipe["pattern"] {
	case "front", "lower", "flanks", "even":
	default:
		return fmt.Errorf("%s needs pattern front, lower, flanks or even", b.Key)
	}
	for k := range b.Recipe {
		if _, ok := l.Limits[k]; !ok && k != "gravity" && k != "pattern" && k != "bustPattern" && k != "bustGravity" {
			return fmt.Errorf("unknown body control %q", k)
		}
	}
	return nil
}

func (l *Library) Lookup(key string) (Body, error) {
	b, ok := l.all[key]
	if !ok {
		return Body{}, fmt.Errorf("unknown body %q (see bodies list --all)", key)
	}
	return b, nil
}

func (l *Library) Ready() bool {
	for _, id := range l.Frames {
		for _, part := range []string{".primary.gz", ".physique.gz"} {
			if info, err := os.Stat(filepath.Join(PackDir(l.Root), "inputs", id+part)); err != nil || info.Size() == 0 {
				return false
			}
		}
	}
	return len(l.Frames) > 0
}

func (l *Library) List(all bool) List {
	keys := l.project.Approved
	if all {
		keys = slices.Clone(l.defaults)
		for _, b := range l.project.Custom {
			keys = append(keys, b.Key)
		}
	}
	result := List{ProjectFile: l.File, Inherited: l.project.Schema == "", Ready: l.Ready(), Approved: l.project.Approved, Bodies: make([]Body, 0, len(keys))}
	for _, k := range keys {
		result.Bodies = append(result.Bodies, l.all[k])
	}
	return result
}

func (l *Library) selectKeys(keys []string) error {
	selected := make([]string, 0, len(keys))
	seen := map[string]bool{}
	for _, key := range keys {
		if _, err := l.Lookup(key); err != nil {
			return err
		}
		if !seen[key] {
			selected = append(selected, key)
			seen[key] = true
		}
	}
	l.project.Approved = selected
	return nil
}

// Change handles the approval operations shared by the CLI and HTTP editor.
// Removing a custom body from a game keeps its editable definition available.
func (l *Library) Change(action string, keys []string) error {
	for _, k := range keys {
		if _, err := l.Lookup(k); err != nil {
			return err
		}
	}
	switch action {
	case "select":
	case "add":
		keys = append(slices.Clone(l.project.Approved), keys...)
	case "remove":
		remove := keys
		keys = slices.DeleteFunc(slices.Clone(l.project.Approved), func(k string) bool { return slices.Contains(remove, k) })
	case "reset":
		keys = l.defaults
	default:
		return fmt.Errorf("unknown body selection operation %q", action)
	}
	if err := l.selectKeys(keys); err != nil {
		return err
	}
	return l.write()
}

type SaveRequest struct {
	Template string `json:"template"`
	Key      string `json:"key"`
	Name     string `json:"name"`
	From     string `json:"from"`
	Frame    string `json:"frame"`
	Recipe   Recipe `json:"recipe"`
	Replace  bool   `json:"replace"`
}

// Save snapshots all control values so later edits to the source preset
// cannot silently change the project-specific shape.
func (l *Library) Save(r SaveRequest) (Body, error) {
	current, exists := l.all[r.Key]
	if exists && !current.Custom {
		return Body{}, fmt.Errorf("%q is a shared preset, save under a new key", r.Key)
	}
	if exists && !r.Replace {
		return Body{}, fmt.Errorf("body %q already exists, use --replace to update it", r.Key)
	}
	if r.Template != "" {
		if r.From != "" {
			return Body{}, fmt.Errorf("choose a source key or a template on a frame")
		}
		if r.Frame == "" {
			r.Frame = current.Frame
		}
		r.From = r.Frame + "-original"
	}
	if r.From == "" {
		if exists {
			r.From = r.Key
		} else {
			r.From = r.Frame + "-original"
		}
	}
	base, err := l.Lookup(r.From)
	if err != nil {
		return Body{}, err
	}
	if r.Frame == "" {
		r.Frame = base.Frame
	}
	if r.Name == "" {
		r.Name = r.Key
		if exists {
			r.Name = current.Name
		}
	}
	b := Body{Key: r.Key, Name: strings.TrimSpace(r.Name), Frame: r.Frame, Custom: true, Recipe: maps.Clone(base.Recipe)}
	if r.Template != "" {
		edits, ok := l.Templates[r.Template]
		if !ok {
			return Body{}, fmt.Errorf("unknown template %q, choose from %s", r.Template, strings.Join(slices.Sorted(maps.Keys(l.Templates)), ", "))
		}
		maps.Copy(b.Recipe, edits)
	}
	maps.Copy(b.Recipe, r.Recipe)
	if err = l.validate(b); err != nil {
		return Body{}, err
	}
	if exists {
		for i, saved := range l.project.Custom {
			if saved.Key == b.Key {
				l.project.Custom[i] = b
				break
			}
		}
	} else {
		l.project.Custom = append(l.project.Custom, b)
	}
	l.all[b.Key] = b
	return b, l.Change("add", []string{b.Key})
}

func (l *Library) write() error {
	l.project.Schema = schema
	raw, err := json.MarshalIndent(l.project, "", "  ")
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(l.File), ".bodies-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = f.Write(append(raw, '\n'))
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), l.File)
}
