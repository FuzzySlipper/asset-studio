package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

type wristSpell struct {
	From  float64 `json:"from"`
	To    float64 `json:"to"`
	Level string  `json:"level"`
	Held  bool    `json:"held"`
	Seen  bool    `json:"seen"`
	At    float64 `json:"at"`
	Bend  struct {
		Flexion float64 `json:"flexion"`
		Ulnar   float64 `json:"ulnar"`
	} `json:"bend"`
	Strain float64 `json:"strain"`
	Says   string  `json:"says"`
	// What would ease it, on a first-person rig.
	Eased *struct {
		Forearm  []float64 `json:"forearm"`
		Strain   float64   `json:"strain"`
		HandTurn *float64  `json:"handTurn,omitempty"`
		Says     string    `json:"says"`
	} `json:"eased,omitempty"`
}

type wristReport struct {
	Clip    string       `json:"clip"`
	Side    string       `json:"side"`
	Verdict string       `json:"verdict"`
	Spells  []wristSpell `json:"spells"`
}

type wristCheckReport struct {
	OK     bool          `json:"ok"`
	Clips  int           `json:"clips"`
	FovDeg float64       `json:"fovDeg,omitempty"`
	Wrists []wristReport `json:"wrists"`
}

var wristRank = map[string]int{"painful": 3, "tense": 2, "passing": 1}

// runMotionWristCheck says which wrists stay bent further than a person would keep them.
func runMotionWristCheck(args []string, worker *nodeworker.Client) error {
	takes := map[string]bool{}
	for _, k := range []string{"clips", "fov", "aspect"} {
		takes["--"+k], takes["-"+k] = true, true
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("motion wrist-check", flag.ExitOnError)
	clips := fs.String("clips", "", "Only these clips, separated by commas")
	fov := fs.Float64("fov", 75, "The game's vertical FOV in degrees, for first-person clips: says which wrists the player sees")
	aspect := fs.String("aspect", "16:9", "The game's aspect, for first-person clips")
	all := fs.Bool("all", false, "Also list strained wrists that are only passed through")
	strict := fs.Bool("strict", false, "Exit 1 when a wrist the player sees stays painful")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("usage: studio motion wrist-check <clips.glb> [--clips A,B] [--fov 75] [--aspect 16:9] [--all] [--strict] [--json]")
	}
	in, err := filepath.Abs(pos[0])
	if err != nil {
		return err
	}
	shape, err := parseAspectGo(*aspect)
	if err != nil {
		return fmt.Errorf("motion wrist-check --aspect: %w", err)
	}
	params := map[string]any{"clipsGlb": in, "fovDeg": *fov, "aspect": shape}
	if *clips != "" {
		params["clips"] = strings.Split(*clips, ",")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	var report wristCheckReport
	if err := worker.Call(ctx, "motion.wristCheck", params, &report); err != nil {
		return err
	}
	if *asJSON {
		if err := writeJSON(report); err != nil {
			return err
		}
	} else {
		printWristCheck(report, *all)
	}
	if *strict {
		for _, w := range report.Wrists {
			for _, s := range w.Spells {
				if s.Held && s.Seen && s.Level == "painful" {
					os.Exit(1)
				}
			}
		}
	}
	return nil
}

func printWristCheck(r wristCheckReport, all bool) {
	count := map[string]int{}
	for _, w := range r.Wrists {
		count[w.Verdict]++
	}
	fmt.Printf("wrist-check  %d clips, %d wrists: %d stay painful (red), %d stay tense (yellow), %d only pass through a strained bend, %d easy\n",
		r.Clips, len(r.Wrists), count["painful"], count["tense"], count["passing"], count["easy"])
	printWrists("  ", r.Wrists, all)
}

// printWrists lists the strained wrists, worst first.
func printWrists(indent string, wrists []wristReport, all bool) {
	sorted := append([]wristReport(nil), wrists...)
	sort.SliceStable(sorted, func(i, j int) bool { return wristRank[sorted[i].Verdict] > wristRank[sorted[j].Verdict] })
	mark := map[string]string{"painful": "RED   ", "tense": "YELLOW"}
	for _, w := range sorted {
		for _, s := range w.Spells {
			if !s.Held && !all {
				continue
			}
			level, how := mark[s.Level], "stays"
			if !s.Held {
				level, how = "passes", "passes"
			}
			fmt.Printf("%s%s %-32s %s  %s %.2f-%.2f s, worst at %.2f s: %s", indent, level, w.Clip, w.Side, how, s.From, s.To, s.At, s.Says)
			if s.Held && s.Eased != nil {
				fmt.Print("; ", s.Eased.Says)
			}
			if !s.Seen {
				fmt.Print("  (outside the picture)")
			}
			fmt.Println()
		}
	}
}
