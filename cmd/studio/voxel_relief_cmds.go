package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

// runVoxelSynthRelief procedurally synthesizes a validated seamless half-cube SurfaceRelief
// (voronoi-stone|ashlar|planks|strata|chisel|plate|bark) and optionally renders an instant reliefSheet preview.
func runVoxelSynthRelief(args []string) error {
	const command = "synth-relief"
	takes := takesValues("pattern", "size", "border", "wear", "seam-width", "seed", "name", "out", "preview", "voxel-cm", "display-height", "timeout")
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("voxel synth-relief", flag.ExitOnError)
	pattern := fs.String("pattern", "voronoi-stone", "Procedural relief pattern: voronoi-stone|ashlar|planks|strata|chisel|plate|bark")
	size := fs.String("size", "32x32", "Relief dimensions WxH in half-cubes (e.g. 32x32, 48x24)")
	border := fs.Int("border", 0, "Pinned edge border in half-cubes (0..8; plate defaults to 2 when omitted)")
	wear := fs.Float64("wear", 0, "Outer edge chipping factor [0..1]")
	seamWidth := fs.Float64("seam-width", 1.0, "Seam/groove width multiplier (default 1.0)")
	seed := fs.Int64("seed", 1, "Deterministic pattern seed")
	name := fs.String("name", "", "Relief ID for emitted JSON snippet (default derived from pattern)")
	out := fs.String("out", "", "Optional output JSON file path (writes to stdout when omitted)")
	preview := fs.String("preview", "", "Optional instant proof sheet PNG rendered via reliefSheet")
	voxelCm := fs.Float64("voxel-cm", 6.25, "Physical voxel edge length in cm for --preview (default 6.25)")
	displayHeight := fs.Int("display-height", 1080, "Target display height in pixels for --preview LOD cutoff (default 1080)")
	timeout := fs.Int("timeout", 120, "Seconds the browser may take when --preview is set")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	explicit := flagSetExplicit(fs)

	if len(pos) != 0 {
		return fmt.Errorf("%s: unexpected positional arguments %v", command, pos)
	}
	w, h, err := voxelkit.ParseReliefSize(*size)
	if err != nil {
		return fmt.Errorf("%s --size: %w", command, err)
	}

	relief, rep, err := voxelkit.SynthRelief(voxelkit.SynthReliefOptions{
		Pattern:   *pattern,
		Width:     w,
		Height:    h,
		Border:    *border,
		HasBorder: explicit["border"],
		Wear:      *wear,
		SeamWidth: *seamWidth,
		Seed:      *seed,
	})
	if err != nil {
		return fmt.Errorf("%s: %w", command, err)
	}

	id := strings.TrimSpace(*name)
	if id == "" {
		id = voxelkit.ReliefID(rep.Pattern)
	}

	// Optional JSON file write (writes a validated surface_set relief entry object).
	var outAbs string
	if *out != "" {
		outAbs, err = filepath.Abs(*out)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(outAbs), 0o755); err != nil {
			return err
		}
		raw, err := json.MarshalIndent(map[string]voxelkit.Relief{id: relief}, "", "  ")
		if err != nil {
			return err
		}
		if err := os.WriteFile(outAbs, append(raw, '\n'), 0o644); err != nil {
			return err
		}
	}

	// Optional instant reliefSheet preview via headless browser.
	var previewAbs string
	var previewRes *voxelKitProofResult
	if *preview != "" {
		previewAbs, err = filepath.Abs(*preview)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(previewAbs), 0o755); err != nil {
			return err
		}
		synthSet := []map[string]any{{
			"type":    "surface_set",
			"id":      "synth_preview",
			"reliefs": map[string]voxelkit.Relief{id: relief},
			"surfaces": map[string]any{
				"stone": map[string]any{
					"color":     "#8c867e",
					"roughness": 0.92,
					"relief":    id,
				},
			},
		}}
		rawSet, err := json.Marshal(synthSet)
		if err != nil {
			return err
		}
		doc, err := voxelkit.Read(voxelkit.File{Path: filepath.Join(filepath.Dir(previewAbs), "synth_preview.json"), Text: rawSet})
		if err != nil {
			return fmt.Errorf("%s --preview: %w", command, err)
		}
		job := voxelKitProofJob{
			Set:           "synth_preview",
			Relief:        id,
			Surface:       "stone",
			VoxelCm:       *voxelCm,
			DisplayHeight: *displayHeight,
			Worn:          false,
			Title:         fmt.Sprintf("%s (%s %dx%d, seed %d)", id, rep.Pattern, rep.Width, rep.Height, rep.Seed),
		}
		previewRes, err = renderVoxelKitProof(doc, job, time.Duration(max(*timeout, 10))*time.Second)
		if err != nil {
			return fmt.Errorf("%s --preview: %w", command, err)
		}
		if err := os.WriteFile(previewAbs, previewRes.PNG, 0o644); err != nil {
			return err
		}
	}

	if *asJSON {
		payload := map[string]any{
			"ok":      true,
			"name":    id,
			"report":  rep,
			"reliefs": map[string]voxelkit.Relief{id: relief},
		}
		if outAbs != "" {
			payload["out"] = outAbs
		}
		if previewAbs != "" && previewRes != nil {
			payload["preview"] = map[string]any{
				"out":           previewAbs,
				"width":         previewRes.Width,
				"height":        previewRes.Height,
				"voxelCm":       previewRes.VoxelCm,
				"displayHeight": previewRes.DisplayHeight,
				"reliefReachM":  previewRes.ReliefReachM,
			}
		}
		return writeJSON(payload)
	}

	if outAbs == "" {
		fmt.Println(relief.Snippet(id))
	} else {
		fmt.Printf("Synthesized %s relief %q (%dx%d, cut=%.1f%%, border=%d, wear=%g) -> %s\n",
			rep.Pattern, id, rep.Width, rep.Height, rep.CutRatio*100, relief.Border, relief.Wear, outAbs)
	}
	if previewAbs != "" && previewRes != nil {
		fmt.Printf("Preview -> %s (%dx%d, %.2f cm cubes, cutoff %.1f m @ %dp)\n",
			previewAbs, previewRes.Width, previewRes.Height, previewRes.VoxelCm, previewRes.ReliefReachM, previewRes.DisplayHeight)
	}
	for _, wMsg := range rep.Warnings {
		fmt.Fprintln(os.Stderr, "warning:", wMsg)
	}
	return nil
}
