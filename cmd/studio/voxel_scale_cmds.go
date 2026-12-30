package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

// runVoxelScaleKit cleanly resamples a voxel_kit to another resolution (e.g. 48 -> 24, 64 -> 80)
// while preserving repeat segment boundaries and 6-connectivity of slender structural elements.
func runVoxelScaleKit(args []string) error {
	const command = "scale-kit"
	takes := takesValues("kit", "to-resolution", "new-id", "out", "surfaces")
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("voxel scale-kit", flag.ExitOnError)
	kitID := fs.String("kit", "", "voxel_kit ID to scale (default: first kit in file)")
	toRes := fs.Int("to-resolution", 0, "Target kit resolution in cubes per cell (required, e.g. 24, 48, 64, 80)")
	newID := fs.String("new-id", "", "ID for the rescaled kit (default: <kit>_<to-resolution>)")
	out := fs.String("out", "", "Optional output JSON file path (prints JSON to stdout when omitted)")
	surfaces := fs.String("surfaces", "", "Optional surface_set file when not found beside the kit")
	preserveConn := fs.Bool("preserve-connectivity", true, "Preserve 6-connectivity of thin structural elements (brackets, bars, mullions)")
	asJSON := fs.Bool("json", false, "Emit JSON report + scaled kit")
	_ = fs.Parse(flags)

	if len(pos) != 1 {
		return fmt.Errorf("%s: expected one voxel_kit JSON file", command)
	}
	if *toRes < 1 {
		return fmt.Errorf("%s: --to-resolution N (>= 1) is required", command)
	}
	doc, err := voxelkit.LoadWith(pos[0], voxelkit.Options{Surfaces: *surfaces})
	if err != nil {
		return err
	}
	if len(doc.Kits) == 0 {
		return fmt.Errorf("%s: %s contains no voxel_kit", command, pos[0])
	}
	var chosen *voxelkit.Definition
	for i := range doc.Kits {
		if *kitID == "" || doc.Kits[i].ID == *kitID {
			chosen = &doc.Kits[i]
			break
		}
	}
	if chosen == nil {
		ids := make([]string, len(doc.Kits))
		for i, k := range doc.Kits {
			ids[i] = k.ID
		}
		return fmt.Errorf("%s: no voxel_kit %q in %s (found %s)", command, *kitID, pos[0], strings.Join(ids, ", "))
	}

	scaledKit, rep, err := voxelkit.ScaleKit(doc, *chosen, voxelkit.ScaleKitOptions{
		ToResolution:         *toRes,
		NewID:                *newID,
		PreserveConnectivity: *preserveConn,
	})
	if err != nil {
		return fmt.Errorf("%s: %w", command, err)
	}

	// Validate the rescaled kit against the source document's surface set so callers get immediate feedback.
	valReport := voxelkit.Report{Problems: []voxelkit.Problem{}, Warnings: []voxelkit.Problem{}}
	rawKit, err := json.MarshalIndent([]any{scaledKit}, "", "  ")
	if err != nil {
		return err
	}
	var outAbs string
	if *out != "" {
		outAbs, err = filepath.Abs(*out)
		if err != nil {
			return err
		}
	}
	surfOpt := *surfaces
	if surfOpt != "" && !filepath.IsAbs(surfOpt) {
		if abs, err := filepath.Abs(surfOpt); err == nil {
			surfOpt = abs
		}
	}
	// Validate in the source kit's directory so sibling surface_sets/modules resolve automatically,
	// and filter findings to the newly scaled kit file itself.
	virtualPath := filepath.Join(filepath.Dir(doc.Files[0].Path), rep.TargetID+".scaled.json")
	if vdoc, err := voxelkit.ReadWith(voxelkit.File{Path: virtualPath, Text: rawKit}, voxelkit.Options{Surfaces: surfOpt}); err == nil {
		full := vdoc.Validate()
		reportFile := virtualPath
		if outAbs != "" {
			reportFile = outAbs
		}
		for _, p := range full.Problems {
			if p.File == virtualPath {
				p.File = reportFile
				valReport.Problems = append(valReport.Problems, p)
			}
		}
		for _, w := range full.Warnings {
			if w.File == virtualPath {
				w.File = reportFile
				valReport.Warnings = append(valReport.Warnings, w)
			}
		}
	}

	if outAbs != "" {
		if err := os.MkdirAll(filepath.Dir(outAbs), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(outAbs, append(rawKit, '\n'), 0o644); err != nil {
			return err
		}
	}

	if *asJSON {
		payload := map[string]any{
			"ok":       len(valReport.Problems) == 0,
			"report":   rep,
			"kit":      scaledKit,
			"problems": valReport.Problems,
			"warnings": valReport.Warnings,
		}
		if outAbs != "" {
			payload["out"] = outAbs
		}
		if err := writeJSON(payload); err != nil {
			return err
		}
		if len(valReport.Problems) > 0 {
			os.Exit(1)
		}
		return nil
	}

	if outAbs == "" {
		fmt.Println(string(rawKit))
	} else {
		fmt.Printf("Scaled kit %s (%d-res) -> %s (%d-res, ×%g): %d pieces, %d styles, %d bridged voxels, %d problems, %d warnings -> %s\n",
			rep.SourceID, rep.SourceResolution, rep.TargetID, rep.TargetResolution, rep.Scale,
			rep.PiecesScaled, rep.StylesScaled, rep.BridgedVoxels, len(valReport.Problems), len(valReport.Warnings), outAbs)
	}
	for _, p := range valReport.Problems {
		fmt.Fprintf(os.Stderr, "problem %s: %s\n", p.Path, p.Message)
	}
	for _, w := range valReport.Warnings {
		fmt.Fprintf(os.Stderr, "warning %s: %s\n", w.Path, w.Message)
	}
	if len(valReport.Problems) > 0 {
		os.Exit(1)
	}
	return nil
}
