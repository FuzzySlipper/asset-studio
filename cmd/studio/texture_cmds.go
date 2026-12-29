package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

func runTexture(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: studio texture <synth-tile|render-view|project-view|stamp-decal|smooth|erase|edits> [args...] [--json]")
	}
	sub := args[0]
	if sub == "synth-tile" {
		return runSynthTile(args[1:])
	}
	pyScript := filepath.Join(findRepoRoot(), "workers", "py", "vdtm_math", "texture_edits.py")

	runKernel := func(kArgs []string, asJSON bool, prettyFn func(map[string]any)) error {
		cmd := exec.Command("python3", append([]string{pyScript}, kArgs...)...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			return fmt.Errorf("texture_edits.py %s failed: %v\n%s", strings.Join(kArgs, " "), err, strings.TrimSpace(string(out)))
		}
		var doc map[string]any
		if uErr := json.Unmarshal(out, &doc); uErr != nil {
			if asJSON {
				fmt.Println(strings.TrimSpace(string(out)))
				return nil
			}
			fmt.Print(string(out))
			return nil
		}
		if asJSON {
			return writeJSON(doc)
		}
		prettyFn(doc)
		return nil
	}

	switch sub {
	case "render-view":
		fs := flag.NewFlagSet("texture render-view", flag.ExitOnError)
		glbName := fs.String("glb", "", "Optional target GLB basename (e.g. bare_base_body.glb)")
		target := fs.String("target", "face", "Named target (face|head|nose|mouth|ear_l|ear_r|body|x,y,z)")
		yaw := fs.String("yaw", "", "Camera yaw degrees (default depends on target)")
		pitch := fs.Float64("pitch", 0, "Camera pitch degrees")
		ortho := fs.String("ortho", "", "Ortho scale in meters (default depends on target)")
		size := fs.Int("size", 768, "Output image size in pixels")
		outPath := fs.String("out", "", "Output PNG path (also writes <out>.cam.json)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
			"--glb": true, "-glb": true,
			"--target": true, "-target": true,
			"--yaw": true, "-yaw": true,
			"--pitch": true, "-pitch": true,
			"--ortho": true, "-ortho": true,
			"--size": true, "-size": true,
			"--out": true, "-out": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 || *outPath == "" {
			return fmt.Errorf("usage: studio texture render-view <asset-dir> --out <view.png> [--target face|nose|ear_l|ear_r|head|x,y,z] [--yaw deg] [--pitch deg] [--ortho m] [--size 768] [--glb bare_base_body.glb] [--json]")
		}
		kArgs := []string{"render-view", "--asset-dir", posArgs[0], "--target", *target, "--pitch", strconv.FormatFloat(*pitch, 'f', -1, 64), "--size", strconv.Itoa(*size), "--out", *outPath}
		if *glbName != "" {
			kArgs = append(kArgs, "--glb", *glbName)
		}
		if *yaw != "" {
			kArgs = append(kArgs, "--yaw", *yaw)
		}
		if *ortho != "" {
			kArgs = append(kArgs, "--ortho", *ortho)
		}
		return runKernel(kArgs, *asJSON, func(d map[string]any) {
			fmt.Printf("Rendered %s (cam=%s, yaw=%v°, ortho=%v)\n", d["image"], d["camera"], d["yaw_deg"], d["ortho_scale"])
		})

	case "project-view":
		fs := flag.NewFlagSet("texture project-view", flag.ExitOnError)
		glbName := fs.String("glb", "", "Optional target GLB basename (e.g. bare_base_body.glb)")
		imgPath := fs.String("image", "", "Edited 2D view-space PNG path")
		camPath := fs.String("cam", "", "Camera JSON saved by render-view")
		maskPath := fs.String("mask", "", "Optional 2D view-space grayscale mask PNG")
		feather := fs.Float64("feather", 6.0, "Edge feather radius in view pixels")
		borderMatch := fs.String("border-match", "luminance", "Border skin match (luminance|rgb|none)")
		opacity := fs.Float64("opacity", 1.0, "Blend opacity [0..1]")
		note := fs.String("note", "", "Note recorded in texture_edits.json")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
			"--glb": true, "-glb": true,
			"--image": true, "-image": true,
			"--cam": true, "-cam": true,
			"--mask": true, "-mask": true,
			"--feather": true, "-feather": true,
			"--border-match": true, "-border-match": true,
			"--opacity": true, "-opacity": true,
			"--note": true, "-note": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 || *imgPath == "" || *camPath == "" {
			return fmt.Errorf("usage: studio texture project-view <asset-dir> --image <edited.png> --cam <view.cam.json> [--mask <m.png>] [--feather 6] [--border-match luminance] [--note ...] [--json]")
		}
		kArgs := []string{"project-view", "--asset-dir", posArgs[0], "--image", *imgPath, "--cam", *camPath,
			"--feather", strconv.FormatFloat(*feather, 'f', -1, 64),
			"--border-match", *borderMatch,
			"--opacity", strconv.FormatFloat(*opacity, 'f', -1, 64),
			"--note", *note,
		}
		if *glbName != "" {
			kArgs = append(kArgs, "--glb", *glbName)
		}
		if *maskPath != "" {
			kArgs = append(kArgs, "--mask", *maskPath)
		}
		return runKernel(kArgs, *asJSON, func(d map[string]any) {
			fmt.Printf("Projected view edit -> %s (%.2fs)\n", d["glb"], d["elapsed_s"])
		})

	case "stamp-decal":
		fs := flag.NewFlagSet("texture stamp-decal", flag.ExitOnError)
		glbName := fs.String("glb", "", "Optional target GLB basename")
		imgPath := fs.String("image", "", "RGBA decal PNG path")
		anchor := fs.String("anchor", "mouth", "Parahuman 3D anchor (eye_l|eye_r|brow_l|brow_r|nose|mouth|ear_l|ear_r)")
		mirror := fs.Bool("mirror", false, "Mirror decal onto matching opposite side (e.g. ear_l -> ear_l + ear_r)")
		scale := fs.Float64("scale", 1.0, "Scale multiplier")
		offsetPx := fs.String("offset-px", "0,0", "Nudge offset x,y in 1024px camera pixels")
		borderMatch := fs.String("border-match", "luminance", "Border skin match (luminance|rgb|none)")
		opacity := fs.Float64("opacity", 1.0, "Opacity [0..1]")
		note := fs.String("note", "", "Note recorded in texture_edits.json")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
			"--glb": true, "-glb": true,
			"--image": true, "-image": true,
			"--anchor": true, "-anchor": true,
			"--scale": true, "-scale": true,
			"--offset-px": true, "-offset-px": true,
			"--border-match": true, "-border-match": true,
			"--opacity": true, "-opacity": true,
			"--note": true, "-note": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 || *imgPath == "" {
			return fmt.Errorf("usage: studio texture stamp-decal <asset-dir> --image <decal.png> --anchor <ear_l|mouth|nose|eye_l|...> [--mirror] [--scale 1.0] [--offset-px 0,0] [--note ...] [--json]")
		}
		kArgs := []string{"stamp-decal", "--asset-dir", posArgs[0], "--image", *imgPath, "--anchor", *anchor,
			"--scale", strconv.FormatFloat(*scale, 'f', -1, 64),
			"--offset-px", *offsetPx,
			"--border-match", *borderMatch,
			"--opacity", strconv.FormatFloat(*opacity, 'f', -1, 64),
			"--note", *note,
		}
		if *mirror {
			kArgs = append(kArgs, "--mirror")
		}
		if *glbName != "" {
			kArgs = append(kArgs, "--glb", *glbName)
		}
		return runKernel(kArgs, *asJSON, func(d map[string]any) {
			fmt.Printf("Stamped %s decal (mirror=%v) -> %s (%.2fs)\n", *anchor, *mirror, d["glb"], d["elapsed_s"])
		})

	case "smooth":
		fs := flag.NewFlagSet("texture smooth", flag.ExitOnError)
		glbName := fs.String("glb", "", "Optional target GLB basename")
		maskPath := fs.String("mask", "", "UV/review mask PNG path (Blue=smooth, Green=protect)")
		channel := fs.String("channel", "blue", "Mask channel (blue|red|green|alpha|all)")
		mode := fs.String("mode", "harmonic", "Smooth mode (harmonic|bilateral)")
		strength := fs.Float64("strength", 0.85, "Blend strength [0..1]")
		radius := fs.Float64("radius", 6.0, "Smooth kernel radius in UV pixels")
		note := fs.String("note", "", "Note recorded in texture_edits.json")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
			"--glb": true, "-glb": true,
			"--mask": true, "-mask": true,
			"--channel": true, "-channel": true,
			"--mode": true, "-mode": true,
			"--strength": true, "-strength": true,
			"--radius": true, "-radius": true,
			"--note": true, "-note": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 || *maskPath == "" {
			return fmt.Errorf("usage: studio texture smooth <asset-dir> --mask <review_mask.png> [--channel blue] [--mode harmonic|bilateral] [--strength 0.85] [--radius 6] [--note ...] [--json]")
		}
		kArgs := []string{"smooth", "--asset-dir", posArgs[0], "--mask", *maskPath,
			"--channel", *channel, "--mode", *mode,
			"--strength", strconv.FormatFloat(*strength, 'f', -1, 64),
			"--radius", strconv.FormatFloat(*radius, 'f', -1, 64),
			"--note", *note,
		}
		if *glbName != "" {
			kArgs = append(kArgs, "--glb", *glbName)
		}
		return runKernel(kArgs, *asJSON, func(d map[string]any) {
			fmt.Printf("Applied %s smooth -> %s (%.2fs)\n", *mode, d["glb"], d["elapsed_s"])
		})

	case "erase":
		fs := flag.NewFlagSet("texture erase", flag.ExitOnError)
		glbName := fs.String("glb", "", "Optional target GLB basename")
		maskPath := fs.String("mask", "", "UV mask PNG path")
		channel := fs.String("channel", "all", "Mask channel (all|red|blue|alpha)")
		note := fs.String("note", "", "Note recorded in texture_edits.json")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
			"--glb": true, "-glb": true,
			"--mask": true, "-mask": true,
			"--channel": true, "-channel": true,
			"--note": true, "-note": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 || *maskPath == "" {
			return fmt.Errorf("usage: studio texture erase <asset-dir> --mask <mask.png> [--channel all] [--note ...] [--json]")
		}
		kArgs := []string{"erase", "--asset-dir", posArgs[0], "--mask", *maskPath, "--channel", *channel, "--note", *note}
		if *glbName != "" {
			kArgs = append(kArgs, "--glb", *glbName)
		}
		return runKernel(kArgs, *asJSON, func(d map[string]any) {
			fmt.Printf("Applied harmonic erase -> %s (%.2fs)\n", d["glb"], d["elapsed_s"])
		})

	case "edits":
		if len(args) < 3 {
			return fmt.Errorf("usage: studio texture edits <list|apply|pop|toggle> <asset-dir> [op-id] [--glb <name>] [--json]")
		}
		action := args[1]
		fs := flag.NewFlagSet("texture edits "+action, flag.ExitOnError)
		glbName := fs.String("glb", "", "Optional target GLB basename")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(args[2:], map[string]bool{"--glb": true, "-glb": true})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("missing <asset-dir>")
		}
		assetDir := posArgs[0]
		switch action {
		case "list":
			return runKernel([]string{"list", "--asset-dir", assetDir}, *asJSON, func(d map[string]any) {
				ops, _ := d["ops"].([]any)
				fmt.Printf("Edit stack (%d ops) -> %s\n", len(ops), d["path"])
				for _, raw := range ops {
					op, _ := raw.(map[string]any)
					on := "✓"
					if en, ok := op["enabled"].(bool); ok && !en {
						on = " "
					}
					fmt.Printf("  [%s] %-8s %-13s %s\n", on, op["id"], op["type"], op["note"])
				}
			})
		case "apply", "pop":
			kArgs := []string{action, "--asset-dir", assetDir}
			if *glbName != "" {
				kArgs = append(kArgs, "--glb", *glbName)
			}
			return runKernel(kArgs, *asJSON, func(d map[string]any) {
				fmt.Printf("Texture edits %s -> %s (%.2fs)\n", action, d["glb"], d["elapsed_s"])
			})
		case "toggle":
			if len(posArgs) < 2 {
				return fmt.Errorf("usage: studio texture edits toggle <asset-dir> <op-id> [--glb <name>] [--json]")
			}
			kArgs := []string{"toggle", "--asset-dir", assetDir, "--id", posArgs[1]}
			if *glbName != "" {
				kArgs = append(kArgs, "--glb", *glbName)
			}
			return runKernel(kArgs, *asJSON, func(d map[string]any) {
				fmt.Printf("Toggled %s -> %s (%.2fs)\n", posArgs[1], d["glb"], d["elapsed_s"])
			})
		default:
			return fmt.Errorf("unknown edits action %q (expected list|apply|pop|toggle)", action)
		}

	default:
		return fmt.Errorf("unknown texture subcommand %q (expected synth-tile|render-view|project-view|stamp-decal|smooth|erase|edits)", sub)
	}
}
