package imgops

import (
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
)

// PaletteEntry is one palette swatch with its relative weight in [0..1].
type PaletteEntry struct {
	Color  color.NRGBA `json:"-"`
	Hex    string      `json:"color"`
	Weight float64     `json:"share"`
}

// BayerTileOptions configures palette-locked seamless top-down VGA tile synthesis.
type BayerTileOptions struct {
	Palette        []PaletteEntry
	Size           int           // tile width and height in pixels (default 64)
	Cluster        int           // multi-pixel cluster size (1..8, e.g. 2 for 2x2 or 3 for 3x3; default 2)
	Pattern        string        // forest|organic|stone|masonry|water|moss|grass|bark (default forest)
	BayerSize      int           // 4 or 8 (default 4)
	DitherStrength float64       // [0..1] ordered dither amplitude (0 disables dithering; <0 defaults to 0.65)
	AccentColors   []color.NRGBA // optional explicit accent colors (wildflowers, water glints, etc.)
	AccentDensity  float64       // [0..0.3] accent cluster rate (<0 uses pattern default)
	Seed           int64         // deterministic seed (default 1)
}

// BayerTileReport summarizes a synthesized seamless VGA pixel-art tile.
type BayerTileReport struct {
	Width          int      `json:"width"`
	Height         int      `json:"height"`
	Cluster        int      `json:"cluster"`
	BayerSize      int      `json:"bayerSize"`
	Pattern        string   `json:"pattern"`
	Palette        []string `json:"palette"`
	UniqueColors   int      `json:"uniqueColors"`
	AccentClusters int      `json:"accentClusters"`
	EdgeSeamDelta  float64  `json:"edgeSeamDelta"`
	InteriorDelta  float64  `json:"interiorDelta"`
}

var bayer4x4 = [4][4]float64{
	{0, 8, 2, 10},
	{12, 4, 14, 6},
	{3, 11, 1, 9},
	{15, 7, 13, 5},
}

var bayer8x8 = [8][8]float64{
	{0, 32, 8, 40, 2, 34, 10, 42},
	{48, 16, 56, 24, 50, 18, 58, 26},
	{12, 44, 4, 36, 14, 46, 6, 38},
	{60, 28, 52, 20, 62, 30, 54, 22},
	{3, 35, 11, 43, 1, 33, 9, 41},
	{51, 19, 59, 27, 49, 17, 57, 25},
	{15, 47, 7, 39, 13, 45, 5, 37},
	{63, 31, 55, 23, 61, 29, 53, 21},
}

// ParseHexNRGBA parses #RGB or #RRGGBB into an opaque NRGBA color.
func ParseHexNRGBA(s string) (color.NRGBA, error) {
	s = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(s), "#"))
	if len(s) == 3 {
		s = string([]byte{s[0], s[0], s[1], s[1], s[2], s[2]})
	}
	if len(s) != 6 {
		return color.NRGBA{}, fmt.Errorf("invalid hex color %q (expected #RGB or #RRGGBB)", s)
	}
	v, err := strconv.ParseUint(s, 16, 32)
	if err != nil {
		return color.NRGBA{}, fmt.Errorf("invalid hex color %q: %w", s, err)
	}
	return color.NRGBA{R: uint8((v >> 16) & 0xff), G: uint8((v >> 8) & 0xff), B: uint8(v & 0xff), A: 255}, nil
}

// FormatHexColor formats an RGB color as lowercase #rrggbb.
func FormatHexColor(c color.NRGBA) string {
	return fmt.Sprintf("#%02x%02x%02x", c.R, c.G, c.B)
}

// ParseHexPalette parses a slice of hex color strings into equal-weight PaletteEntries.
func ParseHexPalette(hexes []string) ([]PaletteEntry, error) {
	out := make([]PaletteEntry, 0, len(hexes))
	for _, raw := range hexes {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		c, err := ParseHexNRGBA(raw)
		if err != nil {
			return nil, err
		}
		out = append(out, PaletteEntry{Color: c, Hex: FormatHexColor(c), Weight: 1})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("empty palette")
	}
	for i := range out {
		out[i].Weight = 1.0 / float64(len(out))
	}
	return out, nil
}

// LoadPaletteJSON loads palette colors from either `studio voxel sample-palette --json` output
// (`{"colors": [{"color": "#...", "share": 0.4}]}`) or a flat JSON array of hex strings.
func LoadPaletteJSON(path string) ([]PaletteEntry, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var list []string
	if err := json.Unmarshal(raw, &list); err == nil && len(list) > 0 {
		return ParseHexPalette(list)
	}
	var doc struct {
		Colors []struct {
			Color string  `json:"color"`
			Share float64 `json:"share"`
		} `json:"colors"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parse palette JSON %s: %w", path, err)
	}
	if len(doc.Colors) == 0 {
		return nil, fmt.Errorf("palette JSON %s has no colors", path)
	}
	out := make([]PaletteEntry, 0, len(doc.Colors))
	total := 0.0
	for _, item := range doc.Colors {
		c, err := ParseHexNRGBA(item.Color)
		if err != nil {
			return nil, err
		}
		w := item.Share
		if w <= 0 {
			w = 1
		}
		total += w
		out = append(out, PaletteEntry{Color: c, Hex: FormatHexColor(c), Weight: w})
	}
	for i := range out {
		out[i].Weight /= total
	}
	return out, nil
}

// ExtractPalette extracts up to maxColors representative colors from src in OKLab space,
// skipping transparent pixels and any explicitly ignored colors.
func ExtractPalette(src image.Image, maxColors int, ignore []color.NRGBA) ([]PaletteEntry, error) {
	if maxColors < 1 {
		maxColors = 6
	}
	img := toNRGBA(src)
	b := img.Bounds()
	type sample struct {
		rgb    color.NRGBA
		lab    OKLab
		weight float64
	}
	counts := map[uint32]int{}
	drawn := 0
	isIgnored := func(c color.NRGBA) bool {
		for _, ig := range ignore {
			if absInt(int(c.R)-int(ig.R)) <= 8 && absInt(int(c.G)-int(ig.G)) <= 8 && absInt(int(c.B)-int(ig.B)) <= 8 {
				return true
			}
		}
		return false
	}
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := img.NRGBAAt(x, y)
			if c.A < 128 || isIgnored(c) {
				continue
			}
			key := uint32(c.R) | (uint32(c.G) << 8) | (uint32(c.B) << 16)
			counts[key]++
			drawn++
		}
	}
	if drawn == 0 {
		return nil, fmt.Errorf("no opaque non-ignored pixels found to sample palette from")
	}

	samples := make([]sample, 0, len(counts))
	for key, cnt := range counts {
		c := color.NRGBA{R: uint8(key & 0xff), G: uint8((key >> 8) & 0xff), B: uint8((key >> 16) & 0xff), A: 255}
		samples = append(samples, sample{rgb: c, lab: SRGBToOKLab(c.R, c.G, c.B), weight: float64(cnt)})
	}
	sort.Slice(samples, func(i, j int) bool {
		if samples[i].weight != samples[j].weight {
			return samples[i].weight > samples[j].weight
		}
		return FormatHexColor(samples[i].rgb) < FormatHexColor(samples[j].rgb)
	})

	dist2 := func(a, b OKLab) float64 {
		dl, da, db := a.L-b.L, a.A-b.A, a.B-b.B
		return dl*dl + 2*da*da + 2*db*db
	}
	k := min(maxColors, len(samples))
	centers := []OKLab{samples[0].lab}
	for len(centers) < k {
		bestIdx := -1
		bestScore := -1.0
		for i, s := range samples {
			minD := math.MaxFloat64
			for _, ctr := range centers {
				if d := dist2(s.lab, ctr); d < minD {
					minD = d
				}
			}
			score := minD * math.Sqrt(s.weight)
			if score > bestScore {
				bestScore = score
				bestIdx = i
			}
		}
		if bestIdx < 0 || bestScore <= 0 {
			break
		}
		centers = append(centers, samples[bestIdx].lab)
	}

	// OKLab weighted k-means refinement.
	assign := make([]int, len(samples))
	for round := 0; round < 12; round++ {
		sumL := make([]float64, len(centers))
		sumA := make([]float64, len(centers))
		sumB := make([]float64, len(centers))
		sumW := make([]float64, len(centers))
		for i, s := range samples {
			best := 0
			bestD := dist2(s.lab, centers[0])
			for cIdx := 1; cIdx < len(centers); cIdx++ {
				if d := dist2(s.lab, centers[cIdx]); d < bestD {
					bestD = d
					best = cIdx
				}
			}
			assign[i] = best
			sumL[best] += s.lab.L * s.weight
			sumA[best] += s.lab.A * s.weight
			sumB[best] += s.lab.B * s.weight
			sumW[best] += s.weight
		}
		for cIdx := range centers {
			if sumW[cIdx] > 0 {
				centers[cIdx] = OKLab{L: sumL[cIdx] / sumW[cIdx], A: sumA[cIdx] / sumW[cIdx], B: sumB[cIdx] / sumW[cIdx]}
			}
		}
	}

	// Snap each cluster center to nearest actual observed color (or OKLab mean) for faithful VGA swatches.
	entries := make([]PaletteEntry, 0, len(centers))
	for cIdx := range centers {
		var wSum, lr, lg, lb float64
		for i, s := range samples {
			if assign[i] != cIdx {
				continue
			}
			wSum += s.weight
			lr += srgbToLinear(s.rgb.R) * s.weight
			lg += srgbToLinear(s.rgb.G) * s.weight
			lb += srgbToLinear(s.rgb.B) * s.weight
		}
		if wSum <= 0 {
			continue
		}
		c := color.NRGBA{
			R: linearToSRGB(lr / wSum),
			G: linearToSRGB(lg / wSum),
			B: linearToSRGB(lb / wSum),
			A: 255,
		}
		entries = append(entries, PaletteEntry{Color: c, Hex: FormatHexColor(c), Weight: wSum / float64(drawn)})
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Weight > entries[j].Weight })
	return entries, nil
}

// SynthesizeBayerTile generates a mathematically seamless 1:1 top-down Bayer-dithered pixel-art
// surface tile strictly locked to opts.Palette with configurable multi-pixel cluster size (2x2 / 3x3).
func SynthesizeBayerTile(opts BayerTileOptions) (*image.NRGBA, BayerTileReport, error) {
	if len(opts.Palette) == 0 {
		return nil, BayerTileReport{}, fmt.Errorf("palette is empty")
	}
	size := opts.Size
	if size <= 0 {
		size = 64
	}
	if size < 8 || size > 2048 {
		return nil, BayerTileReport{}, fmt.Errorf("size must be between 8 and 2048, got %d", size)
	}
	cluster := opts.Cluster
	if cluster <= 0 {
		cluster = 2
	}
	if cluster > size/2 {
		cluster = max(1, size/2)
	}
	bayerSize := opts.BayerSize
	if bayerSize != 8 {
		bayerSize = 4
	}
	dither := opts.DitherStrength
	if dither < 0 {
		dither = 0.65
	}
	if dither > 1 {
		dither = 1
	}
	pattern := strings.ToLower(strings.TrimSpace(opts.Pattern))
	if pattern == "" {
		pattern = "forest"
	}
	switch pattern {
	case "forest", "organic", "stone", "masonry", "water", "moss", "grass", "bark":
	default:
		return nil, BayerTileReport{}, fmt.Errorf("unknown pattern %q (expected forest|organic|stone|masonry|water|moss|grass|bark)", pattern)
	}

	accentDensity := opts.AccentDensity
	if accentDensity < 0 {
		switch pattern {
		case "forest", "organic", "moss", "grass":
			accentDensity = 0.035
		case "water":
			accentDensity = 0.045
		default:
			accentDensity = 0
		}
	}

	// Deduplicate palette and split optional rare high-chroma/bright accents from base tonal ramp.
	type swatch struct {
		c      color.NRGBA
		lab    OKLab
		chroma float64
		weight float64
	}
	seenHex := map[string]bool{}
	swatches := make([]swatch, 0, len(opts.Palette))
	for _, pe := range opts.Palette {
		c := color.NRGBA{R: pe.Color.R, G: pe.Color.G, B: pe.Color.B, A: 255}
		h := FormatHexColor(c)
		if seenHex[h] {
			continue
		}
		seenHex[h] = true
		lab := SRGBToOKLab(c.R, c.G, c.B)
		swatches = append(swatches, swatch{c: c, lab: lab, chroma: math.Hypot(lab.A, lab.B), weight: pe.Weight})
	}

	accents := append([]color.NRGBA{}, opts.AccentColors...)
	baseSwatches := swatches
	if len(accents) == 0 && accentDensity > 0 && len(swatches) >= 5 {
		// Pick up to 2 rarest high-chroma / bright highlight colors as natural wildflowers / water glints.
		scored := make([]int, len(swatches))
		for i := range swatches {
			scored[i] = i
		}
		sort.Slice(scored, func(i, j int) bool {
			si, sj := swatches[scored[i]], swatches[scored[j]]
			scoreI := (si.chroma*2.0 + si.lab.L*0.6) / math.Max(si.weight, 0.02)
			scoreJ := (sj.chroma*2.0 + sj.lab.L*0.6) / math.Max(sj.weight, 0.02)
			return scoreI > scoreJ
		})
		take := 1
		if len(swatches) >= 7 {
			take = 2
		}
		picked := map[int]bool{}
		for i := 0; i < take; i++ {
			idx := scored[i]
			accents = append(accents, swatches[idx].c)
			picked[idx] = true
		}
		filtered := make([]swatch, 0, len(swatches)-len(picked))
		for i, s := range swatches {
			if !picked[i] {
				filtered = append(filtered, s)
			}
		}
		if len(filtered) >= 2 {
			baseSwatches = filtered
		}
	}

	// Sort tonal ramp from darkest to brightest in perceptual OKLab L.
	sort.Slice(baseSwatches, func(i, j int) bool {
		if baseSwatches[i].lab.L != baseSwatches[j].lab.L {
			return baseSwatches[i].lab.L < baseSwatches[j].lab.L
		}
		return FormatHexColor(baseSwatches[i].c) < FormatHexColor(baseSwatches[j].c)
	})

	// Coarse cluster grid ensures bold Cluster x Cluster pixel groups with exact toroidal wrap.
	gridN := max(4, int(math.Round(float64(size)/float64(cluster))))
	seed := uint64(opts.Seed)
	if seed == 0 {
		seed = 1
	}

	gridColors := make([]color.NRGBA, gridN*gridN)
	bayerThreshold := func(gx, gy int) float64 {
		if bayerSize == 8 {
			return (bayer8x8[gy&7][gx&7]+0.5)/64.0 - 0.5
		}
		return (bayer4x4[gy&3][gx&3]+0.5)/16.0 - 0.5
	}

	// Step 1: evaluate seamless toroidal pattern scalar field in [0..1] and quantize via ordered Bayer dithering.
	for gy := 0; gy < gridN; gy++ {
		for gx := 0; gx < gridN; gx++ {
			val := evalSeamlessPattern(pattern, gx, gy, gridN, seed)
			if len(baseSwatches) == 1 {
				gridColors[gy*gridN+gx] = baseSwatches[0].c
				continue
			}
			t := val*float64(len(baseSwatches)-1) + bayerThreshold(gx, gy)*dither
			idx := int(math.Round(t))
			if idx < 0 {
				idx = 0
			}
			if idx >= len(baseSwatches) {
				idx = len(baseSwatches) - 1
			}
			gridColors[gy*gridN+gx] = baseSwatches[idx].c
		}
	}

	// Step 2: stamp crisp multi-pixel accent clusters (wildflowers, moss flecks, water glints) toroidally.
	accentClusters := 0
	if len(accents) > 0 && accentDensity > 0 {
		shadowCol := baseSwatches[0].c
		for gy := 0; gy < gridN; gy++ {
			for gx := 0; gx < gridN; gx++ {
				r := hash2D(gx, gy, gridN, seed^0x517cc1b727220a95)
				// Enforce spacing by checking local maximum in 3x3 toroidal neighborhood so tufts stay crisp.
				if r >= 1.0-accentDensity {
					isPeak := true
					for dy := -1; dy <= 1 && isPeak; dy++ {
						for dx := -1; dx <= 1; dx++ {
							if dx == 0 && dy == 0 {
								continue
							}
							if hash2D(gx+dx, gy+dy, gridN, seed^0x517cc1b727220a95) > r {
								isPeak = false
								break
							}
						}
					}
					if !isPeak {
						continue
					}
					pick := int(math.Floor(hash2D(gx, gy, gridN, seed^0x9e3779b97f4a7c15)*float64(len(accents)))) % len(accents)
					col := accents[pick]
					gridColors[gy*gridN+gx] = col
					accentClusters++
					if pattern == "water" {
						// Horizontal sunlit glint streak (2 clusters wide).
						nx := (gx + 1) % gridN
						gridColors[gy*gridN+nx] = col
					} else {
						// Subtle dark anchor cluster right below-right for VGA wildflower pop.
						sx, sy := (gx+1)%gridN, (gy+1)%gridN
						gridColors[sy*gridN+sx] = shadowCol
					}
				}
			}
		}
	}

	// Step 3: expand cluster grid to exact Size x Size image.
	dst := image.NewNRGBA(image.Rect(0, 0, size, size))
	usedColors := map[string]bool{}
	for y := 0; y < size; y++ {
		gy := (y * gridN) / size
		for x := 0; x < size; x++ {
			gx := (x * gridN) / size
			c := gridColors[gy*gridN+gx]
			dst.SetNRGBA(x, y, c)
			usedColors[FormatHexColor(c)] = true
		}
	}

	// Compute toroidal edge-seam continuity vs interior cluster-neighbor delta in OKLab.
	labDist := func(a, b color.NRGBA) float64 {
		la, lb := SRGBToOKLab(a.R, a.G, a.B), SRGBToOKLab(b.R, b.G, b.B)
		return math.Sqrt((la.L-lb.L)*(la.L-lb.L) + (la.A-lb.A)*(la.A-lb.A) + (la.B-lb.B)*(la.B-lb.B))
	}
	var seamSum, intSum float64
	seamN, intN := 0, 0
	for gy := 0; gy < gridN; gy++ {
		seamSum += labDist(gridColors[gy*gridN+0], gridColors[gy*gridN+(gridN-1)])
		seamN++
		for gx := 0; gx < gridN-1; gx++ {
			intSum += labDist(gridColors[gy*gridN+gx], gridColors[gy*gridN+gx+1])
			intN++
		}
	}
	for gx := 0; gx < gridN; gx++ {
		seamSum += labDist(gridColors[0*gridN+gx], gridColors[(gridN-1)*gridN+gx])
		seamN++
		for gy := 0; gy < gridN-1; gy++ {
			intSum += labDist(gridColors[gy*gridN+gx], gridColors[(gy+1)*gridN+gx])
			intN++
		}
	}

	palHex := make([]string, 0, len(usedColors))
	for h := range usedColors {
		palHex = append(palHex, h)
	}
	sort.Strings(palHex)

	rep := BayerTileReport{
		Width:          size,
		Height:         size,
		Cluster:        cluster,
		BayerSize:      bayerSize,
		Pattern:        pattern,
		Palette:        palHex,
		UniqueColors:   len(palHex),
		AccentClusters: accentClusters,
		EdgeSeamDelta:  math.Round((seamSum/math.Max(1, float64(seamN)))*10000) / 10000,
		InteriorDelta:  math.Round((intSum/math.Max(1, float64(intN)))*10000) / 10000,
	}
	return dst, rep, nil
}

func modInt(a, m int) int {
	r := a % m
	if r < 0 {
		r += m
	}
	return r
}

func hash2DXY(x, y, periodX, periodY int, seed uint64) float64 {
	ux := uint64(modInt(x, periodX))
	uy := uint64(modInt(y, periodY))
	h := ux*0x9e3779b185ebca87 ^ uy*0xc2b2ae3d27d4eb4f ^ seed*0x165667b19e3779f9
	h ^= h >> 30
	h *= 0xbf58476d1ce4e5b9
	h ^= h >> 27
	h *= 0x94d049bb133111eb
	h ^= h >> 31
	return float64(h>>11) / float64(uint64(1)<<53)
}

func hash2D(x, y, period int, seed uint64) float64 {
	return hash2DXY(x, y, period, period, seed)
}

// periodicNoiseXY evaluates smooth toroidal 2D value noise with independent integer X/Y frequencies over [0..1).
func periodicNoiseXY(u, v float64, freqX, freqY int, seed uint64) float64 {
	if freqX < 1 {
		freqX = 1
	}
	if freqY < 1 {
		freqY = 1
	}
	fx := u * float64(freqX)
	fy := v * float64(freqY)
	ix := int(math.Floor(fx))
	iy := int(math.Floor(fy))
	tx := fx - float64(ix)
	ty := fy - float64(iy)
	sx := tx * tx * (3 - 2*tx)
	sy := ty * ty * (3 - 2*ty)

	c00 := hash2DXY(ix, iy, freqX, freqY, seed)
	c10 := hash2DXY(ix+1, iy, freqX, freqY, seed)
	c01 := hash2DXY(ix, iy+1, freqX, freqY, seed)
	c11 := hash2DXY(ix+1, iy+1, freqX, freqY, seed)
	top := c00 + (c10-c00)*sx
	bot := c01 + (c11-c01)*sx
	return top + (bot-top)*sy
}

// periodicNoise evaluates smooth toroidal 2D value noise with integer frequency `freq` over [0..1).
func periodicNoise(u, v float64, freq int, seed uint64) float64 {
	return periodicNoiseXY(u, v, freq, freq, seed)
}

func evalSeamlessPattern(pattern string, gx, gy, gridN int, seed uint64) float64 {
	u := (float64(gx) + 0.5) / float64(gridN)
	v := (float64(gy) + 0.5) / float64(gridN)

	switch pattern {
	case "stone", "masonry":
		// Staggered ashlar/cobble blocks with dark recessed mortar seams and stone grain.
		// Keep row count even so alternating stagger wraps cleanly across the vertical tile seam,
		// and hash block IDs modulo (cols, rows) so horizontally split blocks share one tone.
		rows := max(2, gridN/6)
		if rows%2 == 1 {
			rows++
		}
		cols := max(2, gridN/8)
		ry := v * float64(rows)
		rowIdx := int(math.Floor(ry))
		rowFrac := ry - float64(rowIdx)
		stagger := 0.0
		if rowIdx%2 == 1 {
			stagger = 0.5
		}
		rx := u*float64(cols) + stagger
		colIdx := int(math.Floor(rx))
		colFrac := rx - float64(colIdx)

		mortarY := 1.0 / math.Max(4, float64(gridN)/float64(rows))
		mortarX := 1.0 / math.Max(4, float64(gridN)/float64(cols))
		if rowFrac < mortarY || colFrac < mortarX {
			return 0.08 + 0.10*hash2D(gx, gy, gridN, seed+3)
		}
		blockTone := 0.42 + 0.36*hash2DXY(colIdx, rowIdx, cols, rows, seed+17)
		bevel := 0.0
		if rowFrac < mortarY*2.1 || colFrac < mortarX*2.1 {
			bevel = 0.12
		}
		grain := (periodicNoise(u, v, max(4, gridN/2), seed+31) - 0.5) * 0.24
		return clamp01(blockTone + bevel + grain)

	case "water":
		// Toroidal horizontal overlapping wave ripples with gentle depth swells.
		w1 := 0.5 + 0.5*math.Sin(2*math.Pi*(v*3.0+0.18*math.Sin(2*math.Pi*u*2.0)))
		w2 := 0.5 + 0.5*math.Sin(2*math.Pi*(v*6.0-u*2.0+0.25*math.Cos(2*math.Pi*u*3.0)))
		n := periodicNoise(u, v, max(4, gridN/4), seed+11)
		return clamp01(0.18 + 0.38*w1 + 0.24*w2 + 0.20*n)

	case "moss", "grass":
		// Clumped organic turf patches with higher-frequency tufted canopy highlights.
		n1 := periodicNoise(u, v, 3, seed+5)
		n2 := periodicNoise(u, v, 6, seed+19)
		n3 := periodicNoise(u, v, max(8, gridN/2), seed+41)
		return clamp01(0.50*n1 + 0.32*n2 + 0.18*n3)

	case "bark":
		// Anisotropic vertical fibrous bark ridges using independent integer X/Y periods so both axes wrap seamlessly.
		fxRidge := max(6, gridN/3)
		fyRidge := max(2, fxRidge/4)
		fxFissure := max(4, gridN/2)
		fyFissure := max(2, fxFissure/2)
		ridge := periodicNoiseXY(u, v, fxRidge, fyRidge, seed+7)
		grain := periodicNoiseXY(u, v, max(4, gridN/4), max(2, gridN/8), seed+29)
		fissure := math.Pow(periodicNoiseXY(u, v, fxFissure, fyFissure, seed+53), 1.6)
		return clamp01(0.55*ridge + 0.25*grain + 0.20*fissure)

	default: // "forest" / "organic"
		n1 := periodicNoise(u, v, 2, seed+1)
		n2 := periodicNoise(u, v, 4, seed+13)
		n3 := periodicNoise(u, v, 8, seed+29)
		speck := hash2D(gx, gy, gridN, seed+71)
		return clamp01(0.45*n1 + 0.30*n2 + 0.17*n3 + 0.08*speck)
	}
}

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}
