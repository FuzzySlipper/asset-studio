package main

import (
	"bytes"
	"flag"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
)

// runSynthTile synthesizes a palette-locked seamless 1:1 top-down Bayer-dithered micro-voxel surface texture.
// Exposed as both `studio texture synth-tile` and `studio voxel synth-tile`.
func runSynthTile(args []string) error {
	const command = "synth-tile"
	flags, pos := splitFlagsAndPositionals(args, takesValues(
		"out", "ref", "palette", "palette-json", "colors", "ignore",
		"size", "cluster", "pattern", "dither", "bayer",
		"accent-colors", "accent-density", "seed", "surface-name", "world-size",
	))
	fs := flag.NewFlagSet(command, flag.ExitOnError)
	outPath := fs.String("out", "", "Output seamless tile PNG path (required)")
	ref := fs.String("ref", "", "Reference sprite/image to sample palette from: PATH, PATH#N/COUNT or PATH@X,Y,W,H")
	paletteHex := fs.String("palette", "", "Explicit comma-separated hex palette (#RRGGBB,...)")
	paletteJSON := fs.String("palette-json", "", "JSON palette file (output of `studio voxel sample-palette --json` or hex array)")
	colors := fs.Int("colors", 8, "Number of palette colors to sample from --ref (2..32)")
	ignore := fs.String("ignore", "", "Comma-separated #RRGGBB colors to ignore when sampling --ref")
	size := fs.Int("size", 64, "Output tile size in pixels (square, default 64)")
	cluster := fs.Int("cluster", 2, "Multi-pixel cluster size (1=1x1, 2=2x2, 3=3x3; preserves detail across mipmaps)")
	pattern := fs.String("pattern", "forest", "Seamless top-down pattern: forest|organic|stone|masonry|water|moss|grass|bark")
	dither := fs.Float64("dither", 0.65, "Ordered Bayer dither strength [0..1]")
	bayer := fs.Int("bayer", 4, "Bayer matrix size: 4 (4x4) or 8 (8x8)")
	accentHex := fs.String("accent-colors", "", "Optional comma-separated #RRGGBB accent colors (wildflowers, water glints, etc.)")
	accentDensity := fs.Float64("accent-density", -1, "Accent cluster rate [0..0.3] (<0 uses pattern default)")
	seed := fs.Int64("seed", 1, "Deterministic pattern seed")
	surfaceName := fs.String("surface-name", "", "Optional surface id to emit a ready-to-use Rusty Tales asset + surface_set snippet")
	worldSize := fs.Float64("world-size", 1.0, "World-space tile size in metres for surface snippet (default 1.0)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)

	if *ref == "" && len(pos) == 1 {
		*ref = pos[0]
		pos = nil
	}
	if len(pos) != 0 {
		return fmt.Errorf("%s: unexpected positional arguments %v", command, pos)
	}
	if *dither < 0 || *dither > 1 {
		return fmt.Errorf("%s: --dither must be in [0..1], got %g", command, *dither)
	}
	outAbs, err := outPathOrErr(command, *outPath)
	if err != nil {
		return err
	}

	var pal []imgops.PaletteEntry
	switch {
	case *paletteJSON != "":
		pal, err = imgops.LoadPaletteJSON(*paletteJSON)
		if err != nil {
			return fmt.Errorf("%s --palette-json: %w", command, err)
		}
	case *paletteHex != "":
		pal, err = imgops.ParseHexPalette(voxelList(*paletteHex))
		if err != nil {
			return fmt.Errorf("%s --palette: %w", command, err)
		}
	case *ref != "":
		vimg, err := readVoxelImage(command, *ref)
		if err != nil {
			return err
		}
		var igColors []color.NRGBA
		for _, hx := range voxelList(*ignore) {
			c, err := imgops.ParseHexNRGBA(hx)
			if err != nil {
				return fmt.Errorf("%s --ignore: %w", command, err)
			}
			igColors = append(igColors, c)
		}
		cropped, err := cropVoxelImage(vimg)
		if err != nil {
			return err
		}
		pal, err = imgops.ExtractPalette(cropped, *colors, igColors)
		if err != nil {
			return fmt.Errorf("%s --ref: %w", command, err)
		}
	default:
		return fmt.Errorf("%s: give one of --ref IMAGE, --palette #RRGGBB,..., or --palette-json FILE", command)
	}

	var accents []color.NRGBA
	for _, hx := range voxelList(*accentHex) {
		c, err := imgops.ParseHexNRGBA(hx)
		if err != nil {
			return fmt.Errorf("%s --accent-colors: %w", command, err)
		}
		accents = append(accents, c)
	}

	tile, rep, err := imgops.SynthesizeBayerTile(imgops.BayerTileOptions{
		Palette:        pal,
		Size:           *size,
		Cluster:        *cluster,
		Pattern:        *pattern,
		BayerSize:      *bayer,
		DitherStrength: *dither,
		AccentColors:   accents,
		AccentDensity:  *accentDensity,
		Seed:           *seed,
	})
	if err != nil {
		return fmt.Errorf("%s: %w", command, err)
	}
	if err := imgops.WritePNG(outAbs, tile); err != nil {
		return err
	}

	var snippet map[string]any
	if strings.TrimSpace(*surfaceName) != "" {
		id := strings.TrimSpace(*surfaceName)
		texID := id + "_tex"
		snippet = map[string]any{
			"asset": map[string]any{
				"type":     "asset",
				"id":       texID,
				"media":    "image",
				"file":     filepath.Base(outAbs),
				"sampling": "nearest",
				"meta":     map[string]any{"slot": "surface"},
			},
			"surface": map[string]any{
				"texture":   texID,
				"size":      []float64{*worldSize, *worldSize},
				"roughness": 0.95,
			},
		}
	}

	if *asJSON {
		out := map[string]any{"ok": true, "out": outAbs, "tile": rep}
		if snippet != nil {
			out["snippet"] = snippet
		}
		return writeJSON(out)
	}
	fmt.Printf("Synthesized seamless %dx%d Bayer-%dx%d (%s, %dx%d clusters, %d colors, seam=%.4f vs int=%.4f) -> %s\n",
		rep.Width, rep.Height, rep.BayerSize, rep.BayerSize, rep.Pattern, rep.Cluster, rep.Cluster, rep.UniqueColors, rep.EdgeSeamDelta, rep.InteriorDelta, outAbs)
	return nil
}

// runCalibrateSheet builds a side-by-side pixel-art calibration proof sheet & texel-density ruler.
// Exposed as both `studio review calibrate` and `studio voxel calibrate`.
func runCalibrateSheet(args []string) error {
	const command = "calibrate"
	flags, pos := splitFlagsAndPositionals(args, takesValues(
		"out", "ref", "render", "live", "atlas", "surface-tex",
		"voxel-cm", "tile-world-m", "atlas-px", "cluster", "clip-threshold", "panel-size", "title",
	))
	fs := flag.NewFlagSet(command, flag.ExitOnError)
	outPath := fs.String("out", "", "Output calibration sheet PNG path (required)")
	ref := fs.String("ref", "", "Reference sprite/screenshot (PATH, PATH#N/COUNT or PATH@X,Y,W,H)")
	rendered := fs.String("render", "", "Live or rendered view PNG path (required)")
	fs.StringVar(rendered, "live", "", "Alias for --render")
	atlas := fs.String("atlas", "", "Optional atlas or surface texture PNG for zoomed 1:1 crop")
	fs.StringVar(atlas, "surface-tex", "", "Alias for --atlas")
	voxelCm := fs.Float64("voxel-cm", 6.25, "World-space cm per micro-voxel (default 6.25 cm)")
	tileWorldM := fs.Float64("tile-world-m", 1.0, "World-space metres covered by 1 surface tile (default 1.0 m)")
	atlasPx := fs.Int("atlas-px", 0, "Texels across 1 surface tile (defaults to --atlas width or 64)")
	cluster := fs.Int("cluster", 0, "Optional pixel cluster size (e.g. 2 for 2x2 clusters)")
	clipThreshold := fs.Float64("clip-threshold", 5.0, "Highlight clipping warning threshold % (default 5.0)")
	panelSize := fs.Int("panel-size", 384, "Pixel edge of each panel (default 384)")
	title := fs.String("title", "", "Calibration sheet title")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)

	if *rendered == "" && len(pos) == 1 {
		*rendered = pos[0]
		pos = nil
	}
	if len(pos) != 0 {
		return fmt.Errorf("%s: unexpected positional arguments %v", command, pos)
	}
	if *rendered == "" {
		return fmt.Errorf("%s: --render FILE.png (or --live FILE.png) is required", command)
	}
	outAbs, err := outPathOrErr(command, *outPath)
	if err != nil {
		return err
	}

	renImg, err := readCropImage(command, *rendered)
	if err != nil {
		return err
	}
	var refImg, atlasImg image.Image
	if *ref != "" {
		refImg, err = readCropImage(command, *ref)
		if err != nil {
			return err
		}
	}
	if *atlas != "" {
		atlasImg, err = readCropImage(command, *atlas)
		if err != nil {
			return err
		}
	}

	sheet, rep := imgops.BuildCalibrationSheet(imgops.CalibrationOptions{
		Title:            *title,
		Reference:        refImg,
		ReferenceLabel:   labelOrDefault(*ref, "A) REFERENCE SPRITE / SHOT"),
		Rendered:         renImg,
		RenderedLabel:    labelOrDefault(*rendered, "B) LIVE / RENDERED VIEW"),
		Atlas:            atlasImg,
		AtlasLabel:       labelOrDefault(*atlas, "C) ZOOMED 1:1 ATLAS / SURFACE CROP"),
		VoxelCm:          *voxelCm,
		TileWorldM:       *tileWorldM,
		AtlasPx:          *atlasPx,
		ClusterPx:        *cluster,
		ClipThresholdPct: *clipThreshold,
		PanelSize:        *panelSize,
	})
	if err := imgops.WritePNG(outAbs, sheet); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(map[string]any{"ok": true, "out": outAbs, "calibration": rep})
	}
	fmt.Printf("Calibration sheet -> %s (%dx%d): %.2f cm/texel vs %.2f cm/voxel (%.2f texels/voxel), clip=%.2f%%, warnings=%d\n",
		outAbs, rep.Width, rep.Height, rep.TexelCm, rep.VoxelCm, rep.TexelsPerVoxel, rep.Histogram.HighlightClipPct, len(rep.Warnings))
	for _, w := range rep.Warnings {
		fmt.Printf("  warning: %s\n", w)
	}
	return nil
}

func outPathOrErr(command, given string) (string, error) {
	return outPath(command, given)
}

func cropVoxelImage(v *voxelImage) (image.Image, error) {
	raw, err := v.png(false)
	if err != nil {
		return nil, err
	}
	return png.Decode(bytes.NewReader(raw))
}

func readCropImage(command, spec string) (image.Image, error) {
	v, err := readVoxelImage(command, spec)
	if err != nil {
		return nil, err
	}
	return cropVoxelImage(v)
}

func labelOrDefault(path, fallback string) string {
	if strings.TrimSpace(path) == "" {
		return fallback
	}
	return filepath.Base(path)
}
