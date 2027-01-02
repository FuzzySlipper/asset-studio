package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

const motionArmsUsage = `usage: studio motion arms <arms.json> --out-dir DIR [--set NAME ...] [--json]

Builds a game's first-person arms from a recipe: exports each set's Parahuman body, puts it on fp-view-68, cuts it down
to the arms, grows its sleeves, paints it, and fits every set to one skeleton. Writes DIR/<set>.glb.
Parahuman is the rusty-parahuman checkout beside this repository, or RUSTY_PARAHUMAN.
The recipe is described in docs/motion/first-person-standard.md.`

// armsRecipe is the part of the recipe this command needs. workers/py/fp_arms reads the rest.
type armsRecipe struct {
	Schema   string `json:"schema"`
	Skeleton string `json:"skeleton"`
	// Stance is the GLB whose skeleton every body stands as, and Eye where its camera is (metres, from the floor): for clips
	// made on a body that did not stand as Parahuman does now. A relative path starts at the recipe.
	Stance string         `json:"stance"`
	Eye    []float64      `json:"eye"`
	Base   map[string]any `json:"base"`
	Sets   map[string]struct {
		Params   map[string]any `json:"params"`
		Wardrobe map[string]any `json:"wardrobe"`
	} `json:"sets"`
}

const armsSchema = "first-person-arms/1"

func (r armsRecipe) body(set string) map[string]any {
	out := map[string]any{}
	for k, v := range r.Base {
		out[k] = v
	}
	over := func(key string, changes map[string]any) {
		merged := map[string]any{}
		if was, ok := r.Base[key].(map[string]any); ok {
			for k, v := range was {
				merged[k] = v
			}
		}
		for k, v := range changes {
			merged[k] = v
		}
		out[key] = merged
	}
	over("params", r.Sets[set].Params)
	over("wardrobe", r.Sets[set].Wardrobe)
	return out
}

func readArmsRecipe(path string) (armsRecipe, error) {
	var recipe armsRecipe
	raw, err := os.ReadFile(path)
	if err != nil {
		return recipe, err
	}
	if err := json.Unmarshal(raw, &recipe); err != nil {
		return recipe, fmt.Errorf("%s: %w", path, err)
	}
	if recipe.Schema != armsSchema {
		return recipe, fmt.Errorf("%s: schema is %q, not %q", path, recipe.Schema, armsSchema)
	}
	if _, ok := recipe.Sets[recipe.Skeleton]; !ok {
		return recipe, fmt.Errorf("%s: skeleton %q is not one of its sets", path, recipe.Skeleton)
	}
	if recipe.Eye != nil && len(recipe.Eye) != 3 {
		return recipe, fmt.Errorf("%s: eye needs three numbers", path)
	}
	if recipe.Stance != "" {
		if !filepath.IsAbs(recipe.Stance) {
			recipe.Stance = filepath.Join(filepath.Dir(path), recipe.Stance)
		}
		if _, err := os.Stat(recipe.Stance); err != nil {
			return recipe, fmt.Errorf("%s: stance: %w", path, err)
		}
	}
	return recipe, nil
}

func parahumanTool() (root, tool string, err error) {
	root = strings.TrimSpace(os.Getenv("RUSTY_PARAHUMAN"))
	if root == "" {
		root = filepath.Join(filepath.Dir(findRepoRoot()), "rusty-parahuman")
	}
	for _, kind := range []string{"release", "debug"} {
		tool = filepath.Join(root, "target", kind, "parahuman")
		if _, err := os.Stat(tool); err == nil {
			return root, tool, nil
		}
	}
	return "", "", fmt.Errorf("no parahuman tool in %s: run `cargo build --release` there, or set RUSTY_PARAHUMAN", filepath.Join(root, "target"))
}

// exportArmsBody writes one set's Parahuman, headless and on the first-person rig, to dir/<set>.glb.
func exportArmsBody(ctx context.Context, worker *nodeworker.Client, recipe armsRecipe, set, dir string) error {
	root, tool, err := parahumanTool()
	if err != nil {
		return err
	}
	config, body := filepath.Join(dir, set+".json"), filepath.Join(dir, set+"-body.glb")
	raw, err := json.Marshal(recipe.body(set))
	if err != nil {
		return err
	}
	if err := os.WriteFile(config, raw, 0o644); err != nil {
		return err
	}
	export := []string{"export", filepath.Join(root, "data"), config, body, "--headless", "--profile", "first-person"}
	if recipe.Stance != "" {
		export = append(export, "--clip-pack", recipe.Stance)
	}
	cmd := exec.CommandContext(ctx, tool, export...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("%s: parahuman export: %w\n%s", set, err, strings.TrimSpace(stderr.String()))
	}
	var said struct {
		EyeAnchorRest []float64 `json:"eyeAnchorRest"`
		Warnings      []any     `json:"warnings"`
	}
	if err := json.Unmarshal(out, &said); err != nil {
		return fmt.Errorf("%s: parahuman export report: %w", set, err)
	}
	if len(said.Warnings) > 0 {
		return fmt.Errorf("%s: parahuman export warns: %v", set, said.Warnings)
	}
	if len(said.EyeAnchorRest) != 3 {
		return fmt.Errorf("%s: parahuman export gave no eye anchor", set)
	}
	eye := said.EyeAnchorRest
	if recipe.Eye != nil {
		eye = recipe.Eye
	}
	var report map[string]any
	return worker.Call(ctx, "motion.convertRig", map[string]any{
		"inGlb": body, "out": filepath.Join(dir, set+".glb"), "rig": "fp-view-68", "eyeAnchorM": eye,
	}, &report)
}

func runMotionArms(args []string, worker *nodeworker.Client) error {
	flags, pos := splitFlagsAndPositionals(args, map[string]bool{"--out-dir": true, "-out-dir": true, "--set": true, "-set": true})
	fs := flag.NewFlagSet("motion arms", flag.ContinueOnError)
	outDir := fs.String("out-dir", "", "Where the sets' GLBs go (required)")
	var chosen []string
	fs.Func("set", "Build only this set (repeatable)", func(v string) error { chosen = append(chosen, v); return nil })
	asJSON := fs.Bool("json", false, "Emit JSON output")
	if err := fs.Parse(flags); err != nil {
		return err
	}
	if len(pos) != 1 || strings.TrimSpace(*outDir) == "" {
		return fmt.Errorf("%s", motionArmsUsage)
	}
	recipePath, err := filepath.Abs(pos[0])
	if err != nil {
		return err
	}
	out, err := filepath.Abs(*outDir)
	if err != nil {
		return err
	}
	recipe, err := readArmsRecipe(recipePath)
	if err != nil {
		return err
	}
	if len(chosen) == 0 {
		for name := range recipe.Sets {
			chosen = append(chosen, name)
		}
		sort.Strings(chosen)
	}
	bodies := map[string]bool{recipe.Skeleton: true}
	for _, name := range chosen {
		if _, ok := recipe.Sets[name]; !ok {
			return fmt.Errorf("%s has no set %q", recipePath, name)
		}
		bodies[name] = true
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	work, err := os.MkdirTemp("", "studio-arms-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(work)
	if err := os.MkdirAll(out, 0o755); err != nil {
		return err
	}
	var wait sync.WaitGroup
	failed := make(chan error, len(bodies))
	room := make(chan struct{}, 4)
	for name := range bodies {
		wait.Add(1)
		go func(name string) {
			defer wait.Done()
			room <- struct{}{}
			defer func() { <-room }()
			if err := exportArmsBody(ctx, worker, recipe, name, work); err != nil {
				failed <- err
			}
		}(name)
	}
	wait.Wait()
	close(failed)
	if err := <-failed; err != nil {
		return err
	}

	py := []string{filepath.Join(findRepoRoot(), "workers", "py", "fp_arms", "arms.py"), recipePath, work, out}
	for _, name := range chosen {
		py = append(py, "--set", name)
	}
	cmd := exec.CommandContext(ctx, "python3", py...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	raw, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("motion arms: %w\n%s", err, strings.TrimSpace(stderr.String()))
	}
	var report struct {
		OK   bool `json:"ok"`
		Sets []struct {
			Set       string  `json:"set"`
			Out       string  `json:"out"`
			Triangles int     `json:"triangles"`
			TexelMm   float64 `json:"texelMm"`
			Sheet     int     `json:"sheet"`
		} `json:"sets"`
	}
	if err := json.Unmarshal(raw, &report); err != nil {
		return fmt.Errorf("motion arms report: %w", err)
	}
	if *asJSON {
		return writeJSON(report)
	}
	for _, s := range report.Sets {
		fmt.Printf("OK  %s -> %s (%d triangles, %.1f mm texels on a %d sheet)\n", s.Set, s.Out, s.Triangles, s.TexelMm, s.Sheet)
	}
	return nil
}
