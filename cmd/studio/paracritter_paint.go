package main

import (
	"bytes"
	"context"
	"flag"
	"fmt"
	"image"
	_ "image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

func loadImageFromFileOrGLB(inPath string) (image.Image, bool, error) {
	ext := strings.ToLower(filepath.Ext(inPath))
	if ext == ".glb" {
		raw, _, err := glb.ExtractBaseColorFile(inPath)
		if err != nil {
			return nil, true, err
		}
		img, _, err := image.Decode(bytes.NewReader(raw))
		if err != nil {
			return nil, true, fmt.Errorf("decode embedded GLB texture from %s: %w", inPath, err)
		}
		return img, true, nil
	}
	f, err := os.Open(inPath)
	if err != nil {
		return nil, false, err
	}
	defer f.Close()
	img, _, err := image.Decode(f)
	if err != nil {
		return nil, false, fmt.Errorf("decode image %s: %w", inPath, err)
	}
	return img, false, nil
}

func saveRGBAPNG(outPath string, img *image.NRGBA) error {
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return err
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return err
	}
	return os.WriteFile(outPath, buf.Bytes(), 0o644)
}

func parseHueBandFlag(raw string) (float64, float64, error) {
	parts := strings.Split(strings.TrimSpace(raw), ",")
	if len(parts) != 2 {
		return 0, 0, fmt.Errorf("expected LO,HI degrees (got %q)", raw)
	}
	lo, err := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	if err != nil {
		return 0, 0, fmt.Errorf("invalid hue low %q: %w", parts[0], err)
	}
	hi, err := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	if err != nil {
		return 0, 0, fmt.Errorf("invalid hue high %q: %w", parts[1], err)
	}
	return lo, hi, nil
}

// runParacritterPaint implements `studio paracritter paint <extract|apply|young|recolor|keep-band|tone-band|reduce|pattern>`
// for Layer 3 chart-preserving coat repaints and Layer 4 surface-space coatKit UV-albedo pattern bakes.
func runParacritterPaint(args []string) error {
	const usage = `usage: studio paracritter paint <extract|apply|young|recolor|keep-band|tone-band|reduce|pattern> [flags]

  extract <creature.glb> --out <paint.png> [--json]
      Extract the primary baseColor texture embedded in a creature GLB as an RGBA8 PNG.
  apply <creature.glb> <paint.png> --out <out.glb> [--nearest] [--json]
      Swap a chart-preserving RGBA8 PNG into a GLB's baseColor texture without touching UVs, skinning, or clips.
  young <in.png|in.glb> --out <young.png> [--value 1.3] [--saturation 0.7] [--hue 0.02] [--out-glb FILE.glb] [--nearest] [--json]
      Generate a chart-preserving juvenile coat repaint (lifted value, softened saturation, slight warm hue shift).
  recolor <in.png|in.glb> --out <out.png> [--hue-shift DEG] [--saturation 1.0] [--value 1.0]
          [--target-hex #RRGGBB] [--strength 1.0] [--preserve-band LO,HI] [--preserve-sat 0.25]
          [--out-glb FILE.glb] [--nearest] [--json]
      Generate a chart-preserving colourway repaint via HSV shift and/or shadow-preserving dye tinting.
  keep-band <master.png> <reduced.png> --out <out.png> --hue LO,HI [--saturation 0.22] [--colors 6] [--json]
      Keep a narrow hue band from a master paint through palette reduction with its own sub-palette.
  tone-band <in.png|in.glb> --out <out.png> --hue LO,HI --above S [--saturation 0.8] [--value 0.68] [--json]
      Scale saturation and value inside one hue band while leaving all other texels untouched.
  reduce <master.png> --out <out.png> [--factor 2] [--colors 14] [--luminance 1.0] [--saturation 1.0] [--json]
      Box-downsample a master paint (e.g. 128 -> 64 texels/m at --factor 2) and median-cut quantize to --colors.
  pattern <creature.glb> --pattern <solid|bicolor|piebald|spotted|dappled|striped|brindle|countershaded>
          --out <out.png> [--out-glb FILE.glb] [--secondary #HEX] [--marking #HEX]
          [--scale 1.0] [--coverage 0.45] [--softness 0.35] [--countershading 0.35]
          [--blaze 0] [--socks 0] [--dorsal-stripe 0] [--seed 1]
          [--mode per-texel|per-vertex] [--gutter 3] [--colors 0] [--nearest] [--json]
      Bake UV-independent surface-space coatKit patterns & markings onto the creature's standard RGBA8 UV albedo.`

	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}

	sub := args[0]
	subArgs := args[1:]

	switch sub {
	case "extract":
		takes := map[string]bool{"--out": true, "-out": true}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter paint extract", flag.ExitOnError)
		outPath := fs.String("out", "", "Output RGBA PNG path (required)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("paracritter paint extract: expected <creature.glb> --out <paint.png>\n\n%s", usage)
		}
		inAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}
		img, _, err := loadImageFromFileOrGLB(inAbs)
		if err != nil {
			return fmt.Errorf("paracritter paint extract: %w", err)
		}
		rgba := imageToNRGBA(img)
		if err := saveRGBAPNG(outAbs, rgba); err != nil {
			return err
		}
		res := map[string]any{
			"ok":     true,
			"input":  inAbs,
			"out":    outAbs,
			"width":  rgba.Bounds().Dx(),
			"height": rgba.Bounds().Dy(),
			"format": "rgba8",
		}
		if *asJSON {
			return writeJSON(res)
		}
		fmt.Printf("Extracted %dx%d RGBA PNG -> %s\n", rgba.Bounds().Dx(), rgba.Bounds().Dy(), outAbs)
		return nil

	case "apply":
		takes := map[string]bool{"--out": true, "-out": true}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter paint apply", flag.ExitOnError)
		outPath := fs.String("out", "", "Output GLB path (required)")
		nearest := fs.Bool("nearest", false, "Set baseColor sampler mag/min filter to NEAREST")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 2 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("paracritter paint apply: expected <creature.glb> <paint.png> --out <out.glb>\n\n%s", usage)
		}
		glbAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		pngAbs, err := filepath.Abs(pos[1])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}
		glbBytes, err := os.ReadFile(glbAbs)
		if err != nil {
			return err
		}
		// Normalize replacement image to RGBA8 PNG for Rusty Engine compatibility
		srcImg, _, err := loadImageFromFileOrGLB(pngAbs)
		if err != nil {
			return err
		}
		var pngBuf bytes.Buffer
		if err := png.Encode(&pngBuf, imageToNRGBA(srcImg)); err != nil {
			return err
		}
		outGLB, info, err := glb.ReplaceBaseColorPNG(glbBytes, pngBuf.Bytes(), *nearest)
		if err != nil {
			return fmt.Errorf("paracritter paint apply: %w", err)
		}
		if err := os.MkdirAll(filepath.Dir(outAbs), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(outAbs, outGLB, 0o644); err != nil {
			return err
		}
		res := map[string]any{
			"ok":      true,
			"inGlb":   glbAbs,
			"paint":   pngAbs,
			"outGlb":  outAbs,
			"nearest": *nearest,
			"texture": info,
			"bytes":   len(outGLB),
		}
		if *asJSON {
			return writeJSON(res)
		}
		fmt.Printf("Applied %dx%d RGBA paint -> %s (%d bytes)\n", info.Width, info.Height, outAbs, len(outGLB))
		return nil

	case "young":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--out-glb": true, "-out-glb": true,
			"--value": true, "-value": true,
			"--saturation": true, "-saturation": true,
			"--hue": true, "-hue": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter paint young", flag.ExitOnError)
		outPath := fs.String("out", "", "Output RGBA PNG path (required)")
		outGlb := fs.String("out-glb", "", "Optional output GLB with young paint embedded (when input is a .glb)")
		valMul := fs.Float64("value", 1.3, "HSV value multiplier")
		satMul := fs.Float64("saturation", 0.7, "HSV saturation multiplier")
		hueShift := fs.Float64("hue", 0.02, "HSV hue turn shift (0.02 = +7.2 deg toward warm yellow)")
		nearest := fs.Bool("nearest", false, "Set NEAREST sampler when writing --out-glb")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("paracritter paint young: expected <in.png|in.glb> --out <young.png>\n\n%s", usage)
		}
		inAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}
		img, isGLB, err := loadImageFromFileOrGLB(inAbs)
		if err != nil {
			return fmt.Errorf("paracritter paint young: %w", err)
		}
		painted, stats := imgops.YoungPaint(img, imgops.YoungPaintOptions{
			Value:      *valMul,
			Saturation: *satMul,
			HueShift:   *hueShift,
		})
		if err := saveRGBAPNG(outAbs, painted); err != nil {
			return err
		}
		var outGlbAbs string
		if strings.TrimSpace(*outGlb) != "" {
			if !isGLB {
				return fmt.Errorf("paracritter paint young: --out-glb requires a .glb input")
			}
			outGlbAbs, err = filepath.Abs(strings.TrimSpace(*outGlb))
			if err != nil {
				return err
			}
			rawGLB, err := os.ReadFile(inAbs)
			if err != nil {
				return err
			}
			pngBytes, err := os.ReadFile(outAbs)
			if err != nil {
				return err
			}
			replaced, _, err := glb.ReplaceBaseColorPNG(rawGLB, pngBytes, *nearest)
			if err != nil {
				return err
			}
			if err := os.MkdirAll(filepath.Dir(outGlbAbs), 0o755); err != nil {
				return err
			}
			if err := os.WriteFile(outGlbAbs, replaced, 0o644); err != nil {
				return err
			}
		}
		res := map[string]any{
			"ok":         true,
			"op":         "young",
			"input":      inAbs,
			"out":        outAbs,
			"outGlb":     outGlbAbs,
			"value":      *valMul,
			"saturation": *satMul,
			"hue":        *hueShift,
			"stats":      stats,
		}
		if *asJSON {
			return writeJSON(res)
		}
		fmt.Printf("Young paint (%dx%d, %d colours) -> %s\n", stats.Width, stats.Height, stats.UniqueColors, outAbs)
		return nil

	case "recolor":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--out-glb": true, "-out-glb": true,
			"--hue-shift": true, "-hue-shift": true,
			"--saturation": true, "-saturation": true,
			"--value": true, "-value": true,
			"--target-hex": true, "-target-hex": true,
			"--strength": true, "-strength": true,
			"--preserve-band": true, "-preserve-band": true,
			"--preserve-sat": true, "-preserve-sat": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter paint recolor", flag.ExitOnError)
		outPath := fs.String("out", "", "Output RGBA PNG path (required)")
		outGlb := fs.String("out-glb", "", "Optional output GLB with colourway embedded (when input is a .glb)")
		hueShiftDeg := fs.Float64("hue-shift", 0, "Hue shift in degrees")
		satMul := fs.Float64("saturation", 1.0, "Saturation multiplier")
		valMul := fs.Float64("value", 1.0, "Value/brightness multiplier")
		targetHex := fs.String("target-hex", "", "Optional #RRGGBB shadow-preserving dye swatch")
		strength := fs.Float64("strength", 1.0, "Blend strength [0..1] for --target-hex")
		preserveBand := fs.String("preserve-band", "", "Optional LO,HI hue degrees to protect untouched")
		preserveSat := fs.Float64("preserve-sat", 0.25, "Minimum saturation for --preserve-band")
		nearest := fs.Bool("nearest", false, "Set NEAREST sampler when writing --out-glb")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("paracritter paint recolor: expected <in.png|in.glb> --out <out.png>\n\n%s", usage)
		}
		inAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}
		opts := imgops.RecolorPaintOptions{
			HueShiftDeg:    *hueShiftDeg,
			Saturation:     *satMul,
			Value:          *valMul,
			TargetHex:      strings.TrimSpace(*targetHex),
			Strength:       *strength,
			PreserveMinSat: *preserveSat,
		}
		if strings.TrimSpace(*preserveBand) != "" {
			lo, hi, err := parseHueBandFlag(*preserveBand)
			if err != nil {
				return fmt.Errorf("paracritter paint recolor --preserve-band: %w", err)
			}
			opts.HasPreserveBand = true
			opts.PreserveHueLow = lo
			opts.PreserveHueHigh = hi
		}
		img, isGLB, err := loadImageFromFileOrGLB(inAbs)
		if err != nil {
			return fmt.Errorf("paracritter paint recolor: %w", err)
		}
		painted, stats, err := imgops.RecolorPaint(img, opts)
		if err != nil {
			return fmt.Errorf("paracritter paint recolor: %w", err)
		}
		if err := saveRGBAPNG(outAbs, painted); err != nil {
			return err
		}
		var outGlbAbs string
		if strings.TrimSpace(*outGlb) != "" {
			if !isGLB {
				return fmt.Errorf("paracritter paint recolor: --out-glb requires a .glb input")
			}
			outGlbAbs, err = filepath.Abs(strings.TrimSpace(*outGlb))
			if err != nil {
				return err
			}
			rawGLB, err := os.ReadFile(inAbs)
			if err != nil {
				return err
			}
			pngBytes, err := os.ReadFile(outAbs)
			if err != nil {
				return err
			}
			replaced, _, err := glb.ReplaceBaseColorPNG(rawGLB, pngBytes, *nearest)
			if err != nil {
				return err
			}
			if err := os.MkdirAll(filepath.Dir(outGlbAbs), 0o755); err != nil {
				return err
			}
			if err := os.WriteFile(outGlbAbs, replaced, 0o644); err != nil {
				return err
			}
		}
		res := map[string]any{
			"ok":     true,
			"op":     "recolor",
			"input":  inAbs,
			"out":    outAbs,
			"outGlb": outGlbAbs,
			"stats":  stats,
		}
		if *asJSON {
			return writeJSON(res)
		}
		fmt.Printf("Recoloured (%dx%d, %d/%d texels) -> %s\n", stats.Width, stats.Height, stats.AffectedTexels, stats.TotalTexels, outAbs)
		return nil

	case "keep-band":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--hue": true, "-hue": true,
			"--saturation": true, "-saturation": true,
			"--colors": true, "-colors": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter paint keep-band", flag.ExitOnError)
		outPath := fs.String("out", "", "Output RGBA PNG path (required)")
		hueStr := fs.String("hue", "-20,22", "Hue band LO,HI degrees (wraps across 0)")
		minSat := fs.Float64("saturation", 0.22, "Minimum saturation")
		colors := fs.Int("colors", 6, "Sub-palette color count")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 2 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("paracritter paint keep-band: expected <master.png> <reduced.png> --out <out.png>\n\n%s", usage)
		}
		lo, hi, err := parseHueBandFlag(*hueStr)
		if err != nil {
			return fmt.Errorf("paracritter paint keep-band --hue: %w", err)
		}
		masterImg, _, err := loadImageFromFileOrGLB(pos[0])
		if err != nil {
			return err
		}
		reducedImg, _, err := loadImageFromFileOrGLB(pos[1])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}
		painted, stats, err := imgops.KeepBand(masterImg, reducedImg, imgops.KeepBandOptions{
			HueLowDeg:  lo,
			HueHighDeg: hi,
			MinSat:     *minSat,
			Colors:     *colors,
		})
		if err != nil {
			return err
		}
		if err := saveRGBAPNG(outAbs, painted); err != nil {
			return err
		}
		res := map[string]any{"ok": true, "op": "keep-band", "out": outAbs, "stats": stats}
		if *asJSON {
			return writeJSON(res)
		}
		fmt.Printf("Kept hue band [%.1f, %.1f]: %d/%d texels in %d colours -> %s\n", lo, hi, stats.AffectedTexels, stats.TotalTexels, stats.UniqueColors, outAbs)
		return nil

	case "tone-band":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--hue": true, "-hue": true,
			"--above": true, "-above": true,
			"--saturation": true, "-saturation": true,
			"--value": true, "-value": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter paint tone-band", flag.ExitOnError)
		outPath := fs.String("out", "", "Output RGBA PNG path (required)")
		hueStr := fs.String("hue", "", "Hue band LO,HI degrees (required)")
		aboveSat := fs.Float64("above", 0.25, "Minimum saturation threshold")
		satMul := fs.Float64("saturation", 0.8, "Saturation multiplier")
		valMul := fs.Float64("value", 0.68, "Value multiplier")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 || strings.TrimSpace(*outPath) == "" || strings.TrimSpace(*hueStr) == "" {
			return fmt.Errorf("paracritter paint tone-band: expected <in.png|in.glb> --out <out.png> --hue LO,HI\n\n%s", usage)
		}
		lo, hi, err := parseHueBandFlag(*hueStr)
		if err != nil {
			return fmt.Errorf("paracritter paint tone-band --hue: %w", err)
		}
		img, _, err := loadImageFromFileOrGLB(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}
		painted, stats := imgops.ToneBand(img, imgops.ToneBandOptions{
			HueLowDeg:  lo,
			HueHighDeg: hi,
			AboveSat:   *aboveSat,
			Saturation: *satMul,
			Value:      *valMul,
		})
		if err := saveRGBAPNG(outAbs, painted); err != nil {
			return err
		}
		res := map[string]any{"ok": true, "op": "tone-band", "out": outAbs, "stats": stats}
		if *asJSON {
			return writeJSON(res)
		}
		fmt.Printf("Toned hue band [%.1f, %.1f]: %d/%d texels -> %s\n", lo, hi, stats.AffectedTexels, stats.TotalTexels, outAbs)
		return nil

	case "reduce":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--factor": true, "-factor": true,
			"--colors": true, "-colors": true,
			"--luminance": true, "-luminance": true,
			"--saturation": true, "-saturation": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter paint reduce", flag.ExitOnError)
		outPath := fs.String("out", "", "Output RGBA PNG path (required)")
		factor := fs.Int("factor", 2, "Downsample divisor (e.g. 2 for 128 -> 64 texels/m)")
		colors := fs.Int("colors", 14, "Palette color count (0 = skip quantization)")
		lum := fs.Float64("luminance", 1.0, "Value/luminance multiplier")
		sat := fs.Float64("saturation", 1.0, "Saturation multiplier")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("paracritter paint reduce: expected <master.png> --out <out.png>\n\n%s", usage)
		}
		img, _, err := loadImageFromFileOrGLB(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}
		painted, stats := imgops.ReducePaint(img, imgops.ReducePaintOptions{
			Factor:     *factor,
			Colors:     *colors,
			Luminance:  *lum,
			Saturation: *sat,
		})
		if err := saveRGBAPNG(outAbs, painted); err != nil {
			return err
		}
		res := map[string]any{"ok": true, "op": "reduce", "out": outAbs, "stats": stats}
		if *asJSON {
			return writeJSON(res)
		}
		fmt.Printf("Reduced paint (%dx%d, %d colours) -> %s\n", stats.Width, stats.Height, stats.UniqueColors, outAbs)
		return nil

	case "pattern":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--out-glb": true, "-out-glb": true,
			"--pattern": true, "-pattern": true,
			"--secondary": true, "-secondary": true,
			"--marking": true, "-marking": true,
			"--scale": true, "-scale": true,
			"--coverage": true, "-coverage": true,
			"--softness": true, "-softness": true,
			"--countershading": true, "-countershading": true,
			"--blaze": true, "-blaze": true,
			"--socks": true, "-socks": true,
			"--dorsal-stripe": true, "-dorsal-stripe": true,
			"--seed": true, "-seed": true,
			"--mode": true, "-mode": true,
			"--gutter": true, "-gutter": true,
			"--colors": true, "-colors": true,
			"--width": true, "-width": true,
			"--height": true, "-height": true,
			"--adapter": true, "-adapter": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter paint pattern", flag.ExitOnError)
		outPath := fs.String("out", "", "Output RGBA8 PNG path (required)")
		outGlb := fs.String("out-glb", "", "Optional output GLB with baked pattern embedded")
		pattern := fs.String("pattern", "spotted", "Coat pattern (solid|bicolor|piebald|spotted|dappled|striped|brindle|countershaded)")
		secondary := fs.String("secondary", "#e2d7c5", "Secondary / belly / sock hex color")
		marking := fs.String("marking", "#3b2d24", "Marking / spot / stripe hex color")
		patScale := fs.Float64("scale", 1.0, "Pattern feature scale / frequency")
		coverage := fs.Float64("coverage", 0.45, "Pattern coverage [0..1]")
		softness := fs.Float64("softness", 0.35, "Pattern edge softness [0..1]")
		countershading := fs.Float64("countershading", 0.35, "Ventral countershading [0..1]")
		blaze := fs.Float64("blaze", 0, "Facial blaze overlay strength [0..1]")
		socks := fs.Float64("socks", 0, "Distal limb socks overlay height [0..1]")
		dorsalStripe := fs.Float64("dorsal-stripe", 0, "Dorsal spine stripe overlay strength [0..1]")
		seed := fs.Int("seed", 1, "Deterministic pattern stream seed")
		mode := fs.String("mode", "per-texel", "Bake mode: per-texel (default crisp) or per-vertex (fast preview)")
		gutter := fs.Int("gutter", 3, "UV island gutter dilation in pixels")
		colors := fs.Int("colors", 0, "Optional post-bake median-cut palette budget (0 = full colour)")
		width := fs.Int("width", 0, "Fallback texture width if GLB has no embedded texture (default 512)")
		height := fs.Int("height", 0, "Fallback texture height if GLB has no embedded texture (default 512)")
		adapter := fs.String("adapter", "", "Optional bone-map adapter name")
		nearest := fs.Bool("nearest", false, "Set NEAREST sampler when writing --out-glb")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("paracritter paint pattern: expected <creature.glb> --out <out.png>\n\n%s", usage)
		}
		inAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}

		tmpDir, err := os.MkdirTemp("", "paracritter-pattern-*")
		if err != nil {
			return err
		}
		defer os.RemoveAll(tmpDir)

		texW, texH := *width, *height
		baseRgbaPath := ""
		if img, _, err := loadImageFromFileOrGLB(inAbs); err == nil {
			rgba := imageToNRGBA(img)
			texW, texH = rgba.Bounds().Dx(), rgba.Bounds().Dy()
			baseRgbaPath = filepath.Join(tmpDir, "base.rgba")
			if err := os.WriteFile(baseRgbaPath, rgba.Pix, 0o600); err != nil {
				return err
			}
		} else {
			if texW <= 0 {
				texW = 512
			}
			if texH <= 0 {
				texH = 512
			}
		}

		outRgbaPath := filepath.Join(tmpDir, "out.rgba")
		rpcParams := map[string]any{
			"creaturePath":    inAbs,
			"width":           texW,
			"height":          texH,
			"outRgbaPath":     outRgbaPath,
			"pattern":         strings.TrimSpace(*pattern),
			"secondaryColor":  strings.TrimSpace(*secondary),
			"markingColor":    strings.TrimSpace(*marking),
			"patternScale":    *patScale,
			"patternCoverage": *coverage,
			"patternSoftness": *softness,
			"countershading":  *countershading,
			"blaze":           *blaze,
			"socks":           *socks,
			"dorsalStripe":    *dorsalStripe,
			"seed":            *seed,
			"mode":            strings.TrimSpace(*mode),
			"gutterPx":        *gutter,
		}
		if baseRgbaPath != "" {
			rpcParams["baseRgbaPath"] = baseRgbaPath
		}
		if strings.TrimSpace(*adapter) != "" {
			rpcParams["adapter"] = strings.TrimSpace(*adapter)
		}

		worker := nodeworker.New(findRepoRoot())
		defer func() { _ = worker.Close() }()
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var rpcOut map[string]any
		if err := worker.Call(ctx, "paracritter.pattern", rpcParams, &rpcOut); err != nil {
			return fmt.Errorf("paracritter paint pattern: %w", err)
		}

		rawRGBA, err := os.ReadFile(outRgbaPath)
		if err != nil {
			return err
		}
		bakedImg := &image.NRGBA{
			Pix:    rawRGBA,
			Stride: texW * 4,
			Rect:   image.Rect(0, 0, texW, texH),
		}
		if *colors > 0 {
			bakedImg, _ = imgops.ReducePaint(bakedImg, imgops.ReducePaintOptions{
				Factor: 1,
				Colors: *colors,
			})
		}
		if err := saveRGBAPNG(outAbs, bakedImg); err != nil {
			return err
		}

		var outGlbAbs string
		if strings.TrimSpace(*outGlb) != "" {
			outGlbAbs, err = filepath.Abs(strings.TrimSpace(*outGlb))
			if err != nil {
				return err
			}
			rawGLB, err := os.ReadFile(inAbs)
			if err != nil {
				return err
			}
			pngBytes, err := os.ReadFile(outAbs)
			if err != nil {
				return err
			}
			replaced, _, err := glb.ReplaceBaseColorPNG(rawGLB, pngBytes, *nearest)
			if err != nil {
				return err
			}
			if err := os.MkdirAll(filepath.Dir(outGlbAbs), 0o755); err != nil {
				return err
			}
			if err := os.WriteFile(outGlbAbs, replaced, 0o644); err != nil {
				return err
			}
		}

		res := map[string]any{
			"ok":      true,
			"op":      "pattern",
			"input":   inAbs,
			"out":     outAbs,
			"outGlb":  outGlbAbs,
			"pattern": strings.TrimSpace(*pattern),
			"mode":    strings.TrimSpace(*mode),
			"bake":    rpcOut,
		}
		if *asJSON {
			return writeJSON(res)
		}
		fmt.Printf("Baked %s coatKit pattern (%dx%d, mode=%s) -> %s\n", strings.TrimSpace(*pattern), texW, texH, strings.TrimSpace(*mode), outAbs)
		return nil

	default:
		return fmt.Errorf("unknown paracritter paint subcommand %q\n\n%s", sub, usage)
	}
}

func imageToNRGBA(src image.Image) *image.NRGBA {
	if n, ok := src.(*image.NRGBA); ok {
		b := n.Bounds()
		cp := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
		for y := 0; y < b.Dy(); y++ {
			for x := 0; x < b.Dx(); x++ {
				cp.SetNRGBA(x, y, n.NRGBAAt(b.Min.X+x, b.Min.Y+y))
			}
		}
		return cp
	}
	b := src.Bounds()
	out := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	for y := 0; y < b.Dy(); y++ {
		for x := 0; x < b.Dx(); x++ {
			out.Set(x, y, src.At(b.Min.X+x, b.Min.Y+y))
		}
	}
	return out
}
