package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

type gripContactSample struct {
	Time        float64               `json:"time"`
	FingersMm   map[string][3]float64 `json:"fingersMm"`
	PalmMm      float64               `json:"palmMm"`
	DeepestMm   float64               `json:"deepestMm"`
	DeepestPart string                `json:"deepestPart"`
	DeepestAt   [3]float64            `json:"deepestAt"`
	SunkShare   float64               `json:"sunkShare"`
	TipsOn      []string              `json:"tipsOn"`
}

type gripCheckHand struct {
	Side      string            `json:"side"`
	Role      string            `json:"role"`
	HeldShare float64           `json:"heldShare"`
	Worst     gripContactSample `json:"worst"`
	Loosest   gripContactSample `json:"loosest"`
	Problems  []string          `json:"problems"`
}

type gripCheckClip struct {
	Clip       string          `json:"clip"`
	Frames     int             `json:"frames"`
	OwnFingers bool            `json:"ownFingers"`
	OK         bool            `json:"ok"`
	Hands      []gripCheckHand `json:"hands"`
}

type gripCheckReport struct {
	OK       bool            `json:"ok"`
	WeaponOn string          `json:"weaponOn"`
	LimitMm  float64         `json:"limitMm"`
	Clips    []gripCheckClip `json:"clips"`
	Sheet    string          `json:"sheet,omitempty"`
}

func runMotionGripCheck(args []string, worker *nodeworker.Client) error {
	takes := map[string]bool{}
	for _, k := range []string{"rig-glb", "weapon-glb", "weapon-rig", "clips-glb", "clips", "fps", "limit-mm", "sheet"} {
		takes["--"+k], takes["-"+k] = true, true
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("motion grip-check", flag.ExitOnError)
	rigGlb := fs.String("rig-glb", "", "Arms or character GLB with its skin")
	weaponGlb := fs.String("weapon-glb", "", "Weapon GLB")
	weaponRig := fs.String("weapon-rig", "", "Solved weapon-rig/1 JSON")
	clipsGlb := fs.String("clips-glb", "", "GLB with the clips to check (default: the saved grip, standing still)")
	clips := fs.String("clips", "", "Comma-separated clip names (default: all in --clips-glb)")
	locked := fs.Bool("locked-grip", false, "Play the clips with the saved finger pose, as a game that overrides the fingers does")
	fps := fs.Float64("fps", 10, "Frames checked per second of clip")
	limit := fs.Float64("limit-mm", 3, "Deepest skin allowed inside the weapon")
	sheet := fs.String("sheet", "", "Write a picture of the worst moment (hand seen from five sides)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	if len(pos) != 0 || *rigGlb == "" || *weaponGlb == "" || *weaponRig == "" {
		return fmt.Errorf("usage: studio motion grip-check --rig-glb arms.glb --weapon-glb weapon.glb --weapon-rig weapon-rig.json [--clips-glb clips.glb]")
	}
	params := map[string]any{"fps": *fps, "limitMm": *limit, "lockedGrip": *locked}
	for key, file := range map[string]string{"rigGlb": *rigGlb, "weaponGlb": *weaponGlb, "weaponRigPath": *weaponRig, "clipsGlb": *clipsGlb} {
		if file == "" {
			continue
		}
		abs, err := filepath.Abs(file)
		if err != nil {
			return err
		}
		if _, err := os.Stat(abs); err != nil {
			return fmt.Errorf("motion grip-check: %w", err)
		}
		params[key] = abs
	}
	if *clips != "" {
		var names []string
		for _, name := range strings.Split(*clips, ",") {
			names = append(names, strings.TrimSpace(name))
		}
		params["clips"] = names
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	var report gripCheckReport
	if err := worker.Call(ctx, "motion.gripCheck", params, &report); err != nil {
		return err
	}
	if *sheet != "" {
		out, err := filepath.Abs(*sheet)
		if err != nil {
			return err
		}
		worst, at := report.Clips[0], gripCheckHand{}
		for _, c := range report.Clips {
			for _, h := range c.Hands {
				if h.Worst.DeepestMm >= at.Worst.DeepestMm {
					worst, at = c, h
				}
			}
		}
		side := "r"
		if at.Side == "L" {
			side = "l"
		}
		title := fmt.Sprintf("%s at %.2f s: %s %.1f mm inside the weapon", worst.Clip, at.Worst.Time, at.Worst.DeepestPart, at.Worst.DeepestMm)
		view := []string{"--out", out, "--views", "grip-proof", "--focus", "hand_" + side, "--weapon-rig", *weaponRig, "--prop", *weaponGlb, "--quiet", "--title", title}
		if *clipsGlb != "" {
			view = append(view, "--glb", *clipsGlb, "--character-glb", *rigGlb, "--clip", worst.Clip, "--at", fmt.Sprintf("%.3f", at.Worst.Time))
		} else {
			view = append(view, "--glb", *rigGlb, "--clip", "@rest")
		}
		if err := runMotionPreview(view); err != nil {
			return fmt.Errorf("motion grip-check --sheet: %w", err)
		}
		report.Sheet = out
	}
	if *asJSON {
		if err := writeJSON(report); err != nil {
			return err
		}
	} else {
		printGripCheck(report)
	}
	if !report.OK {
		os.Exit(1)
	}
	return nil
}

func printGripCheck(r gripCheckReport) {
	verdict := map[bool]string{true: "OK  ", false: "FAIL"}
	fmt.Printf("%s  grip-check  weapon on %s, limit %.1f mm\n", verdict[r.OK], r.WeaponOn, r.LimitMm)
	for _, c := range r.Clips {
		fingers := "saved fingers"
		if c.OwnFingers {
			fingers = "clip's own fingers"
		}
		fmt.Printf("  %s %-32s %d frames, %s\n", verdict[c.OK], c.Clip, c.Frames, fingers)
		for _, h := range c.Hands {
			w := h.Worst
			fmt.Printf("       %s hand (%s): deepest %.1f mm (%s, %.2f s)  palm %.1f  tips", h.Side, h.Role, w.DeepestMm, w.DeepestPart, w.Time, w.PalmMm)
			for _, f := range []string{"index", "middle", "ring", "pinky", "thumb"} {
				fmt.Printf(" %s %.1f", f, w.FingersMm[f][2])
			}
			fmt.Println()
			for _, p := range h.Problems {
				fmt.Printf("         - %s\n", p)
			}
		}
	}
	if r.Sheet != "" {
		fmt.Printf("  sheet: %s\n", r.Sheet)
	}
}
