package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

type rekeyReport struct {
	OK    bool    `json:"ok"`
	Out   string  `json:"out"`
	Bytes float64 `json:"bytes"`
	Clips []struct {
		Clip            string  `json:"clip"`
		Changed         bool    `json:"changed"`
		DurationS       float64 `json:"durationS"`
		WeaponMovedMm   float64 `json:"weaponMovedMm"`
		WeaponTurnedDeg float64 `json:"weaponTurnedDeg"`
		ForearmGaveDeg  float64 `json:"forearmGaveDeg"`
		// The wrists of a changed clip, and the spec that came out of a job's `ease`.
		Wrists    []wristReport   `json:"wrists,omitempty"`
		EasedSpec json.RawMessage `json:"easedSpec,omitempty"`
	} `json:"clips"`
}

// runMotionRekey bakes edited weapon keys into clips for a project's own first-person arms. Paths in the jobs file are
// relative to that file.
func runMotionRekey(args []string, worker *nodeworker.Client) error {
	takes := map[string]bool{}
	for _, k := range []string{"clips-glb", "jobs", "out"} {
		takes["--"+k], takes["-"+k] = true, true
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("motion rekey", flag.ExitOnError)
	clipsGlb := fs.String("clips-glb", "", "GLB with the source clips, on the arms that play them")
	jobsPath := fs.String("jobs", "", "JSON list of {clip, sourceSpec, spec, weaponRig, refit?, as?, camera?, wrist?, ease?}")
	out := fs.String("out", "", "Skeleton-only GLB to write, with one clip per job")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	if len(pos) != 0 || *clipsGlb == "" || *jobsPath == "" || *out == "" {
		return fmt.Errorf("usage: studio motion rekey --clips-glb source.glb --jobs jobs.json --out clips.glb [--json]")
	}
	raw, err := os.ReadFile(*jobsPath)
	if err != nil {
		return fmt.Errorf("motion rekey: %w", err)
	}
	var jobs []map[string]any
	if err := json.Unmarshal(raw, &jobs); err != nil {
		return fmt.Errorf("motion rekey: %s is not a list of jobs: %w", *jobsPath, err)
	}
	jobsAbs, err := filepath.Abs(*jobsPath)
	if err != nil {
		return err
	}
	for i, job := range jobs {
		for _, key := range []string{"sourceSpec", "spec", "weaponRig", "refit"} {
			switch v := job[key].(type) {
			case nil:
				if key == "refit" {
					continue
				}
				return fmt.Errorf("motion rekey: job %d has no %s", i, key)
			case string:
				if !filepath.IsAbs(v) {
					job[key] = filepath.Join(filepath.Dir(jobsAbs), v)
				}
			}
		}
	}
	clipsAbs, err := filepath.Abs(*clipsGlb)
	if err != nil {
		return err
	}
	outAbs, err := filepath.Abs(*out)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	var report rekeyReport
	if err := worker.Call(ctx, "motion.rekey", map[string]any{"clipsGlb": clipsAbs, "jobs": jobs, "out": outAbs}, &report); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(report)
	}
	changed := 0
	for _, c := range report.Clips {
		if !c.Changed {
			continue
		}
		changed++
		fmt.Printf("  %-44s %.2f s  weapon moved up to %.0f mm, turned up to %.0f deg", c.Clip, c.DurationS, c.WeaponMovedMm, c.WeaponTurnedDeg)
		if c.ForearmGaveDeg >= 1 {
			fmt.Printf(", forearm gave way %.0f deg", c.ForearmGaveDeg)
		}
		fmt.Println()
		printWrists("    ", c.Wrists, false)
	}
	fmt.Printf("OK  motion rekey: %d clips, %d changed -> %s (%.1f KB)\n", len(report.Clips), changed, report.Out, report.Bytes/1024)
	return nil
}
