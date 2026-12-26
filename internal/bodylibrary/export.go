package bodylibrary

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

type Entry struct {
	Key     string  `json:"key"`
	Frame   string  `json:"frame"`
	Build   string  `json:"build"`
	Label   string  `json:"label"`
	Stature float64 `json:"statureM"`
	Mesh    string  `json:"mesh"`
}
type Index struct {
	Format string  `json:"format"`
	Bodies []Entry `json:"bodies"`
}

// Prepare installs just the responses and cards. Never include authoring data
// in export-parahuman-data or require a game to ship it.
func (l *Library) Prepare(ctx context.Context, from string) error {
	dest := PackDir(l.Root)
	if from == "" {
		cmd := exec.CommandContext(ctx, "node", filepath.Join(l.Root, "packages", "parahuman", "studies", "gnm-anatomy", "build.mjs"), dest, "--prepare")
		cmd.Stderr = os.Stderr
		cmd.Stdout = os.Stderr
		return cmd.Run()
	}
	var files []string
	for _, id := range l.Frames {
		for _, part := range []string{".primary.gz", ".physique.gz"} {
			files = append(files, filepath.Join("inputs", id+part))
		}
	}
	for _, key := range l.defaults {
		files = append(files, filepath.Join("cards", key+".png"))
	}
	for _, rel := range files {
		if _, err := os.Stat(filepath.Join(from, rel)); err != nil {
			return err
		}
	}
	for _, rel := range files {
		data, err := os.ReadFile(filepath.Join(from, rel))
		if err != nil {
			return err
		}
		target := filepath.Join(dest, rel)
		if err = os.MkdirAll(filepath.Dir(target), 0755); err != nil {
			return err
		}
		if err = os.WriteFile(target, data, 0644); err != nil {
			return err
		}
	}
	return nil
}

func (l *Library) bake(ctx context.Context, bodies []Body, out string, result any) error {
	if !l.Ready() {
		return fmt.Errorf("authoring pack missing, run studio parahuman bodies prepare")
	}
	worker := nodeworker.New(l.Root)
	defer worker.Close()
	return worker.Call(ctx, "parahuman.bodies", map[string]any{"source": PackDir(l.Root), "bodies": bodies, "out": out}, result)
}

// Custom cards use the same pose and camera as shared cards.
func (l *Library) CustomCards(ctx context.Context) (map[string]string, error) {
	result := map[string]string{}
	if len(l.project.Custom) == 0 {
		return result, nil
	}
	err := l.bake(ctx, l.project.Custom, "", &result)
	return result, err
}

const format = "parahuman-body-library/1"

// Export always uses the approved set. Stage the build before replacing any
// published data, then retire only GLBs owned by the previous index.
func (l *Library) Export(ctx context.Context, out string) (Index, error) {
	index := Index{Format: format, Bodies: []Entry{}}
	// The worker runs in Studio's checkout. Resolve relative output paths
	// from the CLI's working directory before passing them to the worker.
	out, err := filepath.Abs(out)
	if err != nil {
		return index, err
	}
	if err := os.MkdirAll(out, 0755); err != nil {
		return index, err
	}
	previous := map[string]bool{}
	path := filepath.Join(out, "index.json")
	if raw, err := os.ReadFile(path); err == nil {
		var old Index
		if json.Unmarshal(raw, &old) != nil || old.Format != format {
			return index, fmt.Errorf("%s is not a body library, choose another output to keep that index intact", path)
		}
		for _, b := range old.Bodies {
			if keyPattern.MatchString(b.Key) && b.Mesh == b.Key+".glb" {
				previous[b.Mesh] = true
			}
		}
	} else if !os.IsNotExist(err) {
		return index, err
	}
	bodies := l.List(false).Bodies
	for _, b := range bodies {
		mesh := b.Key + ".glb"
		if !previous[mesh] {
			if _, err := os.Stat(filepath.Join(out, mesh)); err == nil {
				return index, fmt.Errorf("%s already exists outside the prior body index, choose another output to keep it intact", mesh)
			}
		}
	}
	stage, err := os.MkdirTemp(out, ".bake-")
	if err != nil {
		return index, err
	}
	defer os.RemoveAll(stage)
	if len(bodies) > 0 {
		if err = l.bake(ctx, bodies, stage, &index.Bodies); err != nil {
			return index, err
		}
	}
	data, err := json.MarshalIndent(index, "", "  ")
	if err != nil {
		return index, err
	}
	if err = os.WriteFile(filepath.Join(stage, "index.json"), append(data, '\n'), 0644); err != nil {
		return index, err
	}
	for _, b := range index.Bodies {
		if err = os.Rename(filepath.Join(stage, b.Mesh), filepath.Join(out, b.Mesh)); err != nil {
			return index, err
		}
		delete(previous, b.Mesh)
	}
	if err = os.Rename(filepath.Join(stage, "index.json"), path); err != nil {
		return index, err
	}
	for file := range previous {
		if err = os.Remove(filepath.Join(out, file)); err != nil && !os.IsNotExist(err) {
			return index, err
		}
	}
	return index, nil
}
