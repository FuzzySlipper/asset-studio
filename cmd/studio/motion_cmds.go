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
	const usage = `usage: studio motion <describe|validate|bake|preview|extract|compare> [flags]

  describe [--preset P] [--json]
      List authoring controls (ranges, units, positive direction), couplings, stances and primitives.
  validate <spec.motion.json> [--preset P] [--strict] [--no-diagnostics] [--json]
      Compile and run the spec; report errors, clamps, body overlaps and end-effector diagnostics.
  bake <spec.motion.json> (--out FILE.glb | --project DIR) [--preset P] [--surface S] [--strict] [--json]
      Validate and bake to a GLB clip. --project writes DIR/motions/<id>.glb and <id>.motion.json.
  preview <spec.motion.json> --out sheet.png [--at T | --times a,b,c] [--views V,...|turnaround]
          [--azimuth DEG] [--elevation DEG] [--ref clip.glb] [--ref-clip NAME] [--ref-mode overlay|side-by-side]
          [--surface S] [--preset P] [--size PX] [--feed] [--json]
      Render the posed Parahuman to a labelled contact sheet (+ JSON sidecar) for visual checks.
  extract <clip.glb> --out draft.motion.json [--clip NAME] [--name TITLE] [--fps 30] [--tolerance 2]
          [--stance relaxed|rest] [--preset P] [--json]
      Retarget an existing animated GLB onto Parahuman, measure controls, and simplify to motion-spec/1.
  compare <spec.motion.json> --ref <clip.glb> [--clip NAME] [--fps 30] [--preset P] [--json]
      Compare an authored spec against a reference GLB clip; report end-effector drift (mm) and control diffs.`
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

	case "extract":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--clip": true, "-clip": true,
			"--name": true, "-name": true,
			"--id": true, "-id": true,
			"--fps": true, "-fps": true,
			"--tolerance": true, "-tolerance": true,
			"--stance": true, "-stance": true,
			"--preset": true, "-preset": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion extract", flag.ExitOnError)
		outPath := fs.String("out", "", "Output .motion.json path")
		clipName := fs.String("clip", "", "Clip name to extract (defaults to first clip)")
		name := fs.String("name", "", "Motion display name")
		id := fs.String("id", "", "Motion slug ID")
		fps := fs.Float64("fps", 30, "Sample rate in FPS")
		tolerance := fs.Float64("tolerance", 2.0, "Simplification tolerance in degrees")
		stance := fs.String("stance", "relaxed", "Base stance (relaxed|rest)")
		preset := fs.String("preset", "", "MPFB2 preset ID")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 {
			return fmt.Errorf("motion extract: expected one GLB file\n\n%s", usage)
		}
		glbAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		params := map[string]any{
			"glbPath":   glbAbs,
			"fps":       *fps,
			"tolerance": *tolerance,
			"stance":    *stance,
		}
		if *outPath != "" {
			abs, _ := filepath.Abs(*outPath)
			params["out"] = abs
		}
		if *clipName != "" {
			params["clip"] = *clipName
		}
		if *name != "" {
			params["name"] = *name
		}
		if *id != "" {
			params["id"] = *id
		}
		if *preset != "" {
			params["preset"] = *preset
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out motionExtractOutput
		if err := worker.Call(ctx, "motion.extract", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printMotionExtract(out)
		return nil

	case "compare":
		takes := map[string]bool{
			"--ref": true, "-ref": true,
			"--clip": true, "-clip": true,
			"--fps": true, "-fps": true,
			"--preset": true, "-preset": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion compare", flag.ExitOnError)
		refPath := fs.String("ref", "", "Reference animated GLB path (required)")
		clipName := fs.String("clip", "", "Clip name in reference GLB (defaults to first clip)")
		fps := fs.Float64("fps", 30, "Sample rate in FPS")
		preset := fs.String("preset", "", "MPFB2 preset ID")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 {
			return fmt.Errorf("motion compare: expected one spec file\n\n%s", usage)
		}
		if *refPath == "" {
			return fmt.Errorf("motion compare: --ref FILE.glb is required")
		}
		specPath, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		spec, err := readMotionSpec(specPath)
		if err != nil {
			return err
		}
		refAbs, err := filepath.Abs(*refPath)
		if err != nil {
			return err
		}
		params := map[string]any{
			"spec":     spec,
			"specPath": specPath,
			"refPath":  refAbs,
			"fps":      *fps,
		}
		if *clipName != "" {
			params["clip"] = *clipName
		}
		if *preset != "" {
			params["preset"] = *preset
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out motionCompareOutput
		if err := worker.Call(ctx, "motion.compare", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printMotionComparison(out.SourceClip, out.MappingSummary, out.Comparison)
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

type motionBoneError struct {
	MeanMm    float64 `json:"meanMm"`
	MaxMm     float64 `json:"maxMm"`
	WorstTime float64 `json:"worstTime"`
}

type motionControlDiff struct {
	Control     string  `json:"control"`
	Unit        string  `json:"unit"`
	RMS         float64 `json:"rms"`
	Max         float64 `json:"max"`
	WorstTime   float64 `json:"worstTime"`
	RefAtWorst  float64 `json:"refAtWorst"`
	SpecAtWorst float64 `json:"specAtWorst"`
}

type motionWorstFrame struct {
	Time    float64            `json:"time"`
	MaxMm   float64            `json:"maxMm"`
	Bone    string             `json:"bone"`
	BonesMm map[string]float64 `json:"bonesMm"`
}

type motionComparison struct {
	FPS             float64                    `json:"fps"`
	Duration        float64                    `json:"duration"`
	Frames          int                        `json:"frames"`
	MeanErrorMm     float64                    `json:"meanErrorMm"`
	MaxErrorMm      float64                    `json:"maxErrorMm"`
	MaxErrorBone    string                     `json:"maxErrorBone"`
	MaxErrorTime    float64                    `json:"maxErrorTime"`
	PerBone         map[string]motionBoneError `json:"perBone"`
	WorstFrames     []motionWorstFrame         `json:"worstFrames"`
	TopControlDiffs []motionControlDiff        `json:"topControlDiffs"`
	Report          motionReport               `json:"report"`
}

type motionExtractOutput struct {
	OK             bool             `json:"ok"`
	GLBPath        string           `json:"glbPath"`
	Out            string           `json:"out,omitempty"`
	SourceClip     string           `json:"sourceClip"`
	AvailableClips []string         `json:"availableClips,omitempty"`
	Retargeted     bool             `json:"retargeted"`
	MappingSummary string           `json:"mappingSummary"`
	Stats          struct {
		SampledFrames int `json:"sampledFrames"`
		ActiveTracks  int `json:"activeTracks"`
		DroppedTracks int `json:"droppedTracks"`
		TotalKeys     int `json:"totalKeys"`
	} `json:"stats"`
	Comparison motionComparison `json:"comparison"`
	Spec       json.RawMessage  `json:"spec"`
}

type motionCompareOutput struct {
	OK             bool             `json:"ok"`
	SpecPath       string           `json:"specPath,omitempty"`
	RefPath        string           `json:"refPath"`
	SourceClip     string           `json:"sourceClip"`
	AvailableClips []string         `json:"availableClips,omitempty"`
	Retargeted     bool             `json:"retargeted"`
	MappingSummary string           `json:"mappingSummary"`
	Comparison     motionComparison `json:"comparison"`
}

func printMotionExtract(o motionExtractOutput) {
	status := "OK"
	if !o.OK {
		status = "FAIL"
	}
	fmt.Printf("%s  extracted %q (%s) -> %d active tracks, %d keys (from %d frames)\n",
		status, o.SourceClip, o.MappingSummary, o.Stats.ActiveTracks, o.Stats.TotalKeys, o.Stats.SampledFrames)
	if o.Out != "" {
		fmt.Printf("  wrote %s\n", o.Out)
	}
	printMotionComparison(o.SourceClip, o.MappingSummary, o.Comparison)
}

func printMotionComparison(sourceClip, mapping string, c motionComparison) {
	fmt.Printf("Compare vs %q (%s)  %ss @ %s fps, %d frames\n", sourceClip, mapping, fmtNum(c.Duration), fmtNum(c.FPS), c.Frames)
	fmt.Printf("  end-effector drift: mean %smm, max %smm (%s at t=%ss)\n",
		fmtNum(c.MeanErrorMm), fmtNum(c.MaxErrorMm), c.MaxErrorBone, fmtNum(c.MaxErrorTime))
	if len(c.WorstFrames) > 0 {
		parts := make([]string, 0, len(c.WorstFrames))
		for _, w := range c.WorstFrames {
			parts = append(parts, fmt.Sprintf("t=%ss (%s %smm)", fmtNum(w.Time), w.Bone, fmtNum(w.MaxMm)))
		}
		fmt.Printf("  worst frames: %s\n", strings.Join(parts, ", "))
	}
	for i, d := range c.TopControlDiffs {
		if i >= 5 {
			break
		}
		fmt.Printf("  control diff: %-18s rms %s%s, max %s%s at t=%ss (ref %s vs spec %s)\n",
			d.Control, fmtNum(d.RMS), d.Unit, fmtNum(d.Max), d.Unit, fmtNum(d.WorstTime), fmtNum(d.RefAtWorst), fmtNum(d.SpecAtWorst))
	}
	if len(c.Report.Clamps) > 0 {
		fmt.Printf("  clamps: %d control(s) clamped to anatomical limits\n", len(c.Report.Clamps))
	}
	if len(c.Report.Collisions) > 0 {
		fmt.Printf("  overlaps: %d body overlap(s) detected\n", len(c.Report.Collisions))
	}
}
