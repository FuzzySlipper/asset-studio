package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// runMotion implements `studio motion`: range-limited motion authoring on a Parahuman
// (docs/motion/authoring-v1.md). Specs are motion-spec/1 JSON; every value goes through the
// rig's control ranges and couplings, so agents cannot produce impossible poses.
func runMotion(args []string) error {
	const usage = `usage: studio motion <describe|validate|bake|preview> [flags]

  describe [--preset P] [--json]
      List authoring controls (ranges, units, positive direction), couplings, stances and primitives.
  validate <spec.motion.json> [--preset P] [--strict] [--no-diagnostics] [--json]
      Compile and run the spec; report errors, clamps, body overlaps and end-effector diagnostics.
  bake <spec.motion.json> (--out FILE.glb | --project DIR) [--preset P] [--surface S] [--strict] [--json]
      Validate and bake to a GLB clip. --project writes DIR/motions/<id>.glb and <id>.motion.json.
  preview <spec.motion.json> --out sheet.png [--at T | --times a,b,c] [--views V,...|turnaround]
          [--azimuth DEG] [--elevation DEG] [--surface S] [--preset P] [--size PX] [--feed] [--json]
      Render the posed Parahuman to a labelled contact sheet (+ JSON sidecar) for visual checks.`
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	subArgs := args[1:]

	if sub == "preview" {
		return runMotionPreview(subArgs)
	}

	repoRoot := findRepoRoot()
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()

	switch sub {
	case "describe":
		fs := flag.NewFlagSet("motion describe", flag.ExitOnError)
		preset := fs.String("preset", "", "MPFB2 preset ID (default: worker default)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		params := map[string]any{}
		if *preset != "" {
			params["preset"] = *preset
		}
		var out motionDescription
		if err := worker.Call(ctx, "motion.describe", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printMotionDescription(out)
		return nil

	case "validate", "bake":
		takes := map[string]bool{"--preset": true, "-preset": true, "--out": true, "-out": true, "--project": true, "-project": true, "--surface": true, "-surface": true, "--quality": true, "-quality": true}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion "+sub, flag.ExitOnError)
		preset := fs.String("preset", "", "MPFB2 preset ID")
		strict := fs.Bool("strict", false, "Treat body overlaps as errors")
		noDiag := fs.Bool("no-diagnostics", false, "Skip per-frame end-effector diagnostics")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		outPath := fs.String("out", "", "Output .glb path (bake)")
		project := fs.String("project", "", "Project dir: write motions/<id>.glb + <id>.motion.json (bake)")
		surface := fs.String("surface", "", "Surface mode for the baked GLB (stick|mannequin|blockout|styled)")
		quality := fs.String("quality", "", "Mesh quality (low|medium|high)")
		_ = fs.Parse(flags)
		if len(pos) != 1 {
			return fmt.Errorf("motion %s: expected one spec file\n\n%s", sub, usage)
		}
		specPath, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		spec, err := readMotionSpec(specPath)
		if err != nil {
			return err
		}
		params := map[string]any{
			"spec":        spec,
			"specPath":    specPath,
			"strict":      *strict,
			"diagnostics": !*noDiag,
		}
		if *preset != "" {
			params["preset"] = *preset
		}
		if *surface != "" {
			params["surface"] = *surface
		}
		if *quality != "" {
			params["quality"] = *quality
		}
		method := "motion.validate"
		if sub == "bake" {
			method = "motion.bake"
			switch {
			case *outPath != "" && *project != "":
				return fmt.Errorf("motion bake: pass --out or --project, not both")
			case *outPath != "":
				abs, _ := filepath.Abs(*outPath)
				params["out"] = abs
			case *project != "":
				abs, _ := filepath.Abs(*project)
				params["projectDir"] = abs
			default:
				return fmt.Errorf("motion bake: --out FILE.glb or --project DIR is required")
			}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out motionRunOutput
		if err := worker.Call(ctx, method, params, &out); err != nil {
			return err
		}
		if *asJSON {
			if err := writeJSON(out); err != nil {
				return err
			}
		} else {
			printMotionReport(out)
		}
		if !out.Report.OK {
			os.Exit(1)
		}
		return nil

	default:
		return fmt.Errorf("unknown motion subcommand %q\n\n%s", sub, usage)
	}
}

func readMotionSpec(path string) (map[string]any, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var spec map[string]any
	if err := json.Unmarshal(raw, &spec); err != nil {
		return nil, fmt.Errorf("%s: invalid JSON: %w", path, err)
	}
	return spec, nil
}

type motionControl struct {
	ID          string   `json:"id"`
	Label       string   `json:"label"`
	Group       string   `json:"group"`
	Side        string   `json:"side,omitempty"`
	Unit        string   `json:"unit"`
	Min         float64  `json:"min"`
	Max         float64  `json:"max"`
	Neutral     *float64 `json:"neutral,omitempty"`
	Positive    string   `json:"positive,omitempty"`
	Description string   `json:"description,omitempty"`
}

type motionCoupling struct {
	Control string `json:"control"`
	By      string `json:"by"`
	Min     any    `json:"min,omitempty"`
	Max     any    `json:"max,omitempty"`
	Note    string `json:"note,omitempty"`
}

type motionPrimitive struct {
	ID          string         `json:"id"`
	Kind        string         `json:"kind"`
	Description string         `json:"description,omitempty"`
	Sided       bool           `json:"sided"`
	Params      map[string]any `json:"params,omitempty"`
}

type motionDescription struct {
	ID         string                        `json:"id"`
	Label      string                        `json:"label"`
	Rig        string                        `json:"rig"`
	Controls   []motionControl               `json:"controls"`
	Couplings  []motionCoupling              `json:"couplings"`
	Stances    map[string]map[string]float64 `json:"stances"`
	Primitives []motionPrimitive             `json:"primitives"`
}

func fmtNum(v float64) string {
	s := fmt.Sprintf("%.3f", v)
	s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
	if s == "-0" {
		return "0"
	}
	return s
}

func printMotionDescription(d motionDescription) {
	fmt.Printf("Profile: %s (%s)  rig: %s\n", d.ID, d.Label, d.Rig)
	fmt.Println("Controls ({S} = L/R pairs listed per side; values are clamped to ranges and couplings):")
	group := ""
	for _, c := range d.Controls {
		if c.Group != group {
			group = c.Group
			fmt.Printf("\n  [%s]\n", group)
		}
		neutral := ""
		if c.Neutral != nil {
			neutral = " neutral " + fmtNum(*c.Neutral)
		}
		pos := ""
		if c.Positive != "" {
			pos = "  +: " + c.Positive
		}
		fmt.Printf("    %-24s %8s .. %-8s %-4s%s%s\n", c.ID, fmtNum(c.Min), fmtNum(c.Max), c.Unit, neutral, pos)
	}
	if len(d.Couplings) > 0 {
		fmt.Println("\nCouplings:")
		for _, c := range d.Couplings {
			note := ""
			if c.Note != "" {
				note = "  (" + c.Note + ")"
			}
			fmt.Printf("  %s depends on %s%s\n", c.Control, c.By, note)
		}
	}
	if len(d.Stances) > 0 {
		names := make([]string, 0, len(d.Stances))
		for n := range d.Stances {
			names = append(names, n)
		}
		sort.Strings(names)
		fmt.Printf("\nStances: %s\n", strings.Join(names, ", "))
	}
	if len(d.Primitives) > 0 {
		fmt.Println("\nPrimitives:")
		for _, p := range d.Primitives {
			sided := ""
			if p.Sided {
				sided = " (side L|R|both)"
			}
			keys := make([]string, 0, len(p.Params))
			for k := range p.Params {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			fmt.Printf("  %-14s %-10s%s  %s\n", p.ID, p.Kind, sided, p.Description)
			if len(keys) > 0 {
				fmt.Printf("  %-14s params: %s\n", "", strings.Join(keys, ", "))
			}
		}
	}
}

type motionClamp struct {
	Control string  `json:"control"`
	Reason  string  `json:"reason"`
	By      string  `json:"by,omitempty"`
	From    float64 `json:"from"`
	To      float64 `json:"to"`
	Frames  int     `json:"frames"`
	Worst   struct {
		Time      float64 `json:"time"`
		Requested float64 `json:"requested"`
		Applied   float64 `json:"applied"`
	} `json:"worst"`
}

type motionCollision struct {
	A      string  `json:"a"`
	B      string  `json:"b"`
	From   float64 `json:"from"`
	To     float64 `json:"to"`
	Frames int     `json:"frames"`
	Worst  struct {
		Time  float64 `json:"time"`
		Depth float64 `json:"depth"`
	} `json:"worst"`
}

type motionReport struct {
	OK          bool              `json:"ok"`
	ID          string            `json:"id"`
	Name        string            `json:"name"`
	Rig         string            `json:"rig"`
	FPS         float64           `json:"fps"`
	Duration    float64           `json:"duration"`
	Frames      int               `json:"frames"`
	Errors      []string          `json:"errors"`
	Warnings    []string          `json:"warnings"`
	Clamps      []motionClamp     `json:"clamps"`
	Collisions  []motionCollision `json:"collisions"`
	Diagnostics json.RawMessage   `json:"diagnostics,omitempty"`
}

type motionRunOutput struct {
	Report   motionReport `json:"report"`
	SpecPath string       `json:"specPath,omitempty"`
	Out      string       `json:"out,omitempty"`
	SpecOut  string       `json:"specOut,omitempty"`
	Bytes    int          `json:"bytes,omitempty"`
	Clip     *struct {
		Name     string  `json:"name"`
		Duration float64 `json:"duration"`
		Tracks   int     `json:"tracks"`
	} `json:"clip,omitempty"`
}

func printMotionReport(o motionRunOutput) {
	r := o.Report
	status := "OK"
	if !r.OK {
		status = "FAIL"
	}
	fmt.Printf("%s  %s (%s)  rig %s  %ss @ %s fps, %d frames\n", status, r.ID, r.Name, r.Rig, fmtNum(r.Duration), fmtNum(r.FPS), r.Frames)
	for _, e := range r.Errors {
		fmt.Printf("  error: %s\n", e)
	}
	for _, w := range r.Warnings {
		fmt.Printf("  warning: %s\n", w)
	}
	for _, c := range r.Clamps {
		by := ""
		if c.By != "" {
			by = " by " + c.By
		}
		fmt.Printf("  clamp: %s (%s%s) %ss-%ss, %d frames; worst t=%ss asked %s got %s\n",
			c.Control, c.Reason, by, fmtNum(c.From), fmtNum(c.To), c.Frames,
			fmtNum(c.Worst.Time), fmtNum(c.Worst.Requested), fmtNum(c.Worst.Applied))
	}
	for _, c := range r.Collisions {
		fmt.Printf("  overlap: %s x %s %ss-%ss, %d frames; worst t=%ss depth %smm\n",
			c.A, c.B, fmtNum(c.From), fmtNum(c.To), c.Frames, fmtNum(c.Worst.Time), fmtNum(c.Worst.Depth*1000))
	}
	if o.Out != "" {
		fmt.Printf("  wrote %s (%d bytes", o.Out, o.Bytes)
		if o.Clip != nil {
			fmt.Printf(", clip %q %ss, %d tracks", o.Clip.Name, fmtNum(o.Clip.Duration), o.Clip.Tracks)
		}
		fmt.Println(")")
	}
	if o.SpecOut != "" && o.SpecOut != o.SpecPath {
		fmt.Printf("  wrote %s\n", o.SpecOut)
	}
}
