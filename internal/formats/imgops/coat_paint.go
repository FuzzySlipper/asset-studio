package imgops

import (
	"fmt"
	"image"
	"image/color"
	"math"
	"sort"
	"strconv"
	"strings"
)

// rgbToHSV converts 8-bit sRGB channels to HSV in h:[0,1), s:[0,1], v:[0,1].
func rgbToHSV(r8, g8, b8 uint8) (h, s, v float64) {
	r := float64(r8) / 255.0
	g := float64(g8) / 255.0
	b := float64(b8) / 255.0
	maxC := math.Max(r, math.Max(g, b))
	minC := math.Min(r, math.Min(g, b))
	v = maxC
	delta := maxC - minC
	if maxC > 1e-9 {
		s = delta / maxC
	}
	if delta < 1e-9 {
		return 0, s, v
	}
	switch maxC {
	case r:
		h = (g - b) / delta
		if g < b {
			h += 6
		}
	case g:
		h = (b-r)/delta + 2
	default:
		h = (r-g)/delta + 4
	}
	h /= 6.0
	return h, s, v
}

// hsvToRGB converts HSV (h in any real, wrapped to [0,1), s,v in [0,1]) to 8-bit sRGB.
func hsvToRGB(h, s, v float64) (uint8, uint8, uint8) {
	h = math.Mod(h, 1.0)
	if h < 0 {
		h += 1.0
	}
	if s < 0 {
		s = 0
	} else if s > 1 {
		s = 1
	}
	if v < 0 {
		v = 0
	} else if v > 1 {
		v = 1
	}
	if s <= 1e-9 {
		u := uint8(math.Round(v * 255.0))
		return u, u, u
	}
	i := math.Floor(h * 6.0)
	f := h*6.0 - i
	p := v * (1.0 - s)
	q := v * (1.0 - s*f)
	t := v * (1.0 - s*(1.0-f))
	var r, g, b float64
	switch int(i) % 6 {
	case 0:
		r, g, b = v, t, p
	case 1:
		r, g, b = q, v, p
	case 2:
		r, g, b = p, v, t
	case 3:
		r, g, b = p, q, v
	case 4:
		r, g, b = t, p, v
	default:
		r, g, b = v, p, q
	}
	return uint8(math.Round(r * 255.0)), uint8(math.Round(g * 255.0)), uint8(math.Round(b * 255.0))
}

func hueInBand(hueDeg, lowDeg, highDeg float64) bool {
	mid := (lowDeg + highDeg) * 0.5
	h := hueDeg
	for h > mid+180.0 {
		h -= 360.0
	}
	for h < mid-180.0 {
		h += 360.0
	}
	return h >= lowDeg && h <= highDeg
}

// ParseHexColor parses "#RRGGBB" into 8-bit RGB channels.
func ParseHexColor(hex string) (uint8, uint8, uint8, error) {
	s := strings.TrimPrefix(strings.TrimSpace(hex), "#")
	if len(s) != 6 {
		return 0, 0, 0, fmt.Errorf("invalid hex color %q (expected #RRGGBB)", hex)
	}
	v, err := strconv.ParseUint(s, 16, 32)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("invalid hex color %q: %w", hex, err)
	}
	return uint8((v >> 16) & 0xff), uint8((v >> 8) & 0xff), uint8(v & 0xff), nil
}

// YoungPaintOptions controls chart-preserving juvenile coat repainting
// (ported from rusty-wandering's young_paint.py: lifts value, softens saturation, warms hue).
type YoungPaintOptions struct {
	Value      float64 // default 1.3
	Saturation float64 // default 0.7
	HueShift   float64 // turns in [0,1], default 0.02 (~+7.2 deg toward warm yellow)
}

// CoatPaintStats summarizes a chart-preserving paint transform.
type CoatPaintStats struct {
	Width          int `json:"width"`
	Height         int `json:"height"`
	AffectedTexels int `json:"affectedTexels"`
	TotalTexels    int `json:"totalTexels"`
	UniqueColors   int `json:"uniqueColors"`
}

// YoungPaint repaints a creature's coat texture for its young on the exact same UV charts
// and always outputs RGBA8 NRGBA.
func YoungPaint(src image.Image, opts YoungPaintOptions) (*image.NRGBA, CoatPaintStats) {
	valMul := opts.Value
	if valMul <= 0 {
		valMul = 1.3
	}
	satMul := opts.Saturation
	if satMul <= 0 {
		satMul = 0.7
	}
	hueAdd := opts.HueShift
	if opts.Value == 0 && opts.Saturation == 0 && opts.HueShift == 0 {
		hueAdd = 0.02
	}
	dst := toNRGBA(src)
	b := dst.Bounds()
	type rgbKey [3]uint8
	table := make(map[rgbKey][3]uint8, 64)
	affected := 0
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := dst.NRGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			k := rgbKey{c.R, c.G, c.B}
			mapped, ok := table[k]
			if !ok {
				h, s, v := rgbToHSV(c.R, c.G, c.B)
				nr, ng, nb := hsvToRGB(h+hueAdd, math.Min(1.0, s*satMul), math.Min(1.0, v*valMul))
				mapped = [3]uint8{nr, ng, nb}
				table[k] = mapped
			}
			dst.SetNRGBA(x, y, color.NRGBA{R: mapped[0], G: mapped[1], B: mapped[2], A: c.A})
			affected++
		}
	}
	return dst, CoatPaintStats{
		Width:          b.Dx(),
		Height:         b.Dy(),
		AffectedTexels: affected,
		TotalTexels:    b.Dx() * b.Dy(),
		UniqueColors:   len(table),
	}
}

// RecolorPaintOptions controls chart-preserving colourway repainting.
type RecolorPaintOptions struct {
	HueShiftDeg     float64 // degrees to shift hue
	Saturation      float64 // saturation multiplier (default 1.0)
	Value           float64 // value/brightness multiplier (default 1.0)
	TargetHex       string  // optional #RRGGBB shadow-preserving dye target
	Strength        float64 // blend strength [0..1] for TargetHex (default 1.0)
	HasPreserveBand bool
	PreserveHueLow  float64
	PreserveHueHigh float64
	PreserveMinSat  float64 // default 0.25
}

func dyeTintByte(sr8, sg8, sb8, tr8, tg8, tb8 uint8) (uint8, uint8, uint8) {
	sr, sg, sb := float64(sr8)/255.0, float64(sg8)/255.0, float64(sb8)/255.0
	tr, tg, tb := float64(tr8)/255.0, float64(tg8)/255.0, float64(tb8)/255.0
	lum := 0.2126*sr + 0.7152*sg + 0.0722*sb
	pivot := 0.58
	shadowCeil := 0.26
	shR := tr*0.32*0.55 + 0.13*0.45
	shG := tg*0.32*0.55 + 0.11*0.45
	shB := tb*0.32*0.55 + 0.105*0.45
	var dr, dg, db float64
	if lum <= shadowCeil {
		u := lum / shadowCeil
		c := math.Pow(u, 0.88)
		dr, dg, db = shR*c, shG*c, shB*c
	} else if lum <= pivot {
		u := (lum - shadowCeil) / (pivot - shadowCeil)
		s := u * u * (3 - 2*u)
		dr = shR + (tr-shR)*s
		dg = shG + (tg-shG)*s
		db = shB + (tb-shB)*s
	} else {
		u := math.Min(1.0, (lum-pivot)/(1.0-pivot))
		hiR := tr + (1-tr)*0.48
		hiG := tg + (1-tg)*0.48
		hiB := tb + (1-tb)*0.48
		s := math.Pow(u, 0.92)
		dr = tr + (hiR-tr)*s
		dg = tg + (hiG-tg)*s
		db = tb + (hiB-tb)*s
	}
	clampU8 := func(x float64) uint8 {
		if x < 0 {
			return 0
		}
		if x > 1 {
			return 255
		}
		return uint8(math.Round(x * 255.0))
	}
	return clampU8(dr), clampU8(dg), clampU8(db)
}

// RecolorPaint generates a chart-preserving colourway variant on the exact same UV charts.
func RecolorPaint(src image.Image, opts RecolorPaintOptions) (*image.NRGBA, CoatPaintStats, error) {
	satMul := opts.Saturation
	if satMul <= 0 {
		satMul = 1.0
	}
	valMul := opts.Value
	if valMul <= 0 {
		valMul = 1.0
	}
	strength := opts.Strength
	if strength <= 0 {
		strength = 1.0
	}
	if strength > 1 {
		strength = 1
	}
	minPresSat := opts.PreserveMinSat
	if minPresSat <= 0 {
		minPresSat = 0.25
	}
	var tr, tg, tb uint8
	useDye := strings.TrimSpace(opts.TargetHex) != ""
	if useDye {
		var err error
		tr, tg, tb, err = ParseHexColor(opts.TargetHex)
		if err != nil {
			return nil, CoatPaintStats{}, err
		}
	}

	dst := toNRGBA(src)
	b := dst.Bounds()
	type rgbKey [3]uint8
	unique := make(map[rgbKey]struct{}, 64)
	affected := 0
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := dst.NRGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			h, s, v := rgbToHSV(c.R, c.G, c.B)
			if opts.HasPreserveBand && s >= minPresSat && hueInBand(h*360.0, opts.PreserveHueLow, opts.PreserveHueHigh) {
				unique[rgbKey{c.R, c.G, c.B}] = struct{}{}
				continue
			}
			nr, ng, nb := c.R, c.G, c.B
			if useDye {
				dr, dg, db := dyeTintByte(nr, ng, nb, tr, tg, tb)
				nr = uint8(math.Round(float64(nr) + (float64(dr)-float64(nr))*strength))
				ng = uint8(math.Round(float64(ng) + (float64(dg)-float64(ng))*strength))
				nb = uint8(math.Round(float64(nb) + (float64(db)-float64(nb))*strength))
				h, s, v = rgbToHSV(nr, ng, nb)
			}
			if opts.HueShiftDeg != 0 || satMul != 1.0 || valMul != 1.0 {
				nr, ng, nb = hsvToRGB(h+opts.HueShiftDeg/360.0, math.Min(1.0, s*satMul), math.Min(1.0, v*valMul))
			}
			dst.SetNRGBA(x, y, color.NRGBA{R: nr, G: ng, B: nb, A: c.A})
			unique[rgbKey{nr, ng, nb}] = struct{}{}
			affected++
		}
	}
	return dst, CoatPaintStats{
		Width:          b.Dx(),
		Height:         b.Dy(),
		AffectedTexels: affected,
		TotalTexels:    b.Dx() * b.Dy(),
		UniqueColors:   len(unique),
	}, nil
}

// ToneBandOptions scales saturation & value inside one hue band above a saturation floor
// (ported from rusty-wandering's tone_band.py).
type ToneBandOptions struct {
	HueLowDeg  float64
	HueHighDeg float64
	AboveSat   float64
	Saturation float64 // default 0.8
	Value      float64 // default 0.68
}

// ToneBand modifies only texels inside [HueLowDeg, HueHighDeg] with saturation >= AboveSat.
func ToneBand(src image.Image, opts ToneBandOptions) (*image.NRGBA, CoatPaintStats) {
	satMul := opts.Saturation
	if satMul <= 0 {
		satMul = 0.8
	}
	valMul := opts.Value
	if valMul <= 0 {
		valMul = 0.68
	}
	dst := toNRGBA(src)
	b := dst.Bounds()
	type rgbKey [3]uint8
	unique := make(map[rgbKey]struct{}, 64)
	affected := 0
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := dst.NRGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			h, s, v := rgbToHSV(c.R, c.G, c.B)
			if hueInBand(h*360.0, opts.HueLowDeg, opts.HueHighDeg) && s >= opts.AboveSat {
				nr, ng, nb := hsvToRGB(h, math.Min(1.0, s*satMul), math.Min(1.0, v*valMul))
				dst.SetNRGBA(x, y, color.NRGBA{R: nr, G: ng, B: nb, A: c.A})
				unique[rgbKey{nr, ng, nb}] = struct{}{}
				affected++
			} else {
				unique[rgbKey{c.R, c.G, c.B}] = struct{}{}
			}
		}
	}
	return dst, CoatPaintStats{
		Width:          b.Dx(),
		Height:         b.Dy(),
		AffectedTexels: affected,
		TotalTexels:    b.Dx() * b.Dy(),
		UniqueColors:   len(unique),
	}
}

// boxResize resizes src to (dstW, dstH) using exact area/box averaging.
func boxResize(src *image.NRGBA, dstW, dstH int) *image.NRGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	if dstW <= 0 {
		dstW = 1
	}
	if dstH <= 0 {
		dstH = 1
	}
	if sw == dstW && sh == dstH {
		return toNRGBA(src)
	}
	out := image.NewNRGBA(image.Rect(0, 0, dstW, dstH))
	sx := float64(sw) / float64(dstW)
	sy := float64(sh) / float64(dstH)
	for dy := 0; dy < dstH; dy++ {
		y0 := int(math.Floor(float64(dy) * sy))
		y1 := int(math.Ceil(float64(dy+1) * sy))
		if y1 <= y0 {
			y1 = y0 + 1
		}
		if y1 > sh {
			y1 = sh
		}
		for dx := 0; dx < dstW; dx++ {
			x0 := int(math.Floor(float64(dx) * sx))
			x1 := int(math.Ceil(float64(dx+1) * sx))
			if x1 <= x0 {
				x1 = x0 + 1
			}
			if x1 > sw {
				x1 = sw
			}
			var sr, sg, sbSum, sa float64
			cnt := 0.0
			for py := y0; py < y1; py++ {
				for px := x0; px < x1; px++ {
					c := src.NRGBAAt(sb.Min.X+px, sb.Min.Y+py)
					sr += float64(c.R)
					sg += float64(c.G)
					sbSum += float64(c.B)
					sa += float64(c.A)
					cnt++
				}
			}
			if cnt > 0 {
				out.SetNRGBA(dx, dy, color.NRGBA{
					R: uint8(math.Round(sr / cnt)),
					G: uint8(math.Round(sg / cnt)),
					B: uint8(math.Round(sbSum / cnt)),
					A: uint8(math.Round(sa / cnt)),
				})
			}
		}
	}
	return out
}

// medianCutPalette builds up to maxColors representative RGB centroids via deterministic median-cut.
func medianCutPalette(samples [][3]uint8, maxColors int) [][3]uint8 {
	if len(samples) == 0 || maxColors <= 0 {
		return nil
	}
	type box struct {
		pts [][3]uint8
	}
	channelRange := func(pts [][3]uint8) (axis int, span int) {
		minC := [3]uint8{255, 255, 255}
		maxC := [3]uint8{0, 0, 0}
		for _, p := range pts {
			for ch := 0; ch < 3; ch++ {
				if p[ch] < minC[ch] {
					minC[ch] = p[ch]
				}
				if p[ch] > maxC[ch] {
					maxC[ch] = p[ch]
				}
			}
		}
		bestAxis, bestSpan := 0, -1
		for ch := 0; ch < 3; ch++ {
			sp := int(maxC[ch]) - int(minC[ch])
			if sp > bestSpan {
				bestSpan = sp
				bestAxis = ch
			}
		}
		return bestAxis, bestSpan
	}

	cp := make([][3]uint8, len(samples))
	copy(cp, samples)
	boxes := []box{{pts: cp}}
	for len(boxes) < maxColors {
		bestIdx := -1
		bestSpan := 0
		bestAxis := 0
		for i, bx := range boxes {
			if len(bx.pts) < 2 {
				continue
			}
			ax, sp := channelRange(bx.pts)
			if sp > bestSpan {
				bestSpan = sp
				bestAxis = ax
				bestIdx = i
			}
		}
		if bestIdx < 0 {
			break
		}
		pts := boxes[bestIdx].pts
		sort.Slice(pts, func(i, j int) bool {
			return pts[i][bestAxis] < pts[j][bestAxis]
		})
		mid := len(pts) / 2
		boxes[bestIdx] = box{pts: pts[:mid]}
		boxes = append(boxes, box{pts: pts[mid:]})
	}

	palette := make([][3]uint8, 0, len(boxes))
	for _, bx := range boxes {
		if len(bx.pts) == 0 {
			continue
		}
		var sr, sg, sb float64
		for _, p := range bx.pts {
			sr += float64(p[0])
			sg += float64(p[1])
			sb += float64(p[2])
		}
		n := float64(len(bx.pts))
		palette = append(palette, [3]uint8{
			uint8(math.Round(sr / n)),
			uint8(math.Round(sg / n)),
			uint8(math.Round(sb / n)),
		})
	}
	return palette
}

func nearestPaletteColor(r, g, b uint8, palette [][3]uint8) [3]uint8 {
	best := palette[0]
	bestDist := math.MaxInt32
	for _, p := range palette {
		dr := int(r) - int(p[0])
		dg := int(g) - int(p[1])
		db := int(b) - int(p[2])
		d := dr*dr + dg*dg + db*db
		if d < bestDist {
			bestDist = d
			best = p
		}
	}
	return best
}

// KeepBandOptions preserves a narrow hue band from a master texture through palette reduction
// (ported from rusty-wandering's keep_band.py).
type KeepBandOptions struct {
	HueLowDeg  float64
	HueHighDeg float64
	MinSat     float64 // default 0.22
	Colors     int     // default 6
}

// KeepBand box-downsamples master to reduced's dimensions, finds texels in the hue band,
// median-cut quantizes them to opts.Colors, and composites them over reduced.
func KeepBand(master image.Image, reduced image.Image, opts KeepBandOptions) (*image.NRGBA, CoatPaintStats, error) {
	minSat := opts.MinSat
	if minSat <= 0 {
		minSat = 0.22
	}
	colors := opts.Colors
	if colors <= 0 {
		colors = 6
	}
	out := toNRGBA(reduced)
	rb := out.Bounds()
	small := boxResize(toNRGBA(master), rb.Dx(), rb.Dy())

	type coord struct{ x, y int }
	var coords []coord
	var samples [][3]uint8
	for y := 0; y < rb.Dy(); y++ {
		for x := 0; x < rb.Dx(); x++ {
			c := small.NRGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			h, s, v := rgbToHSV(c.R, c.G, c.B)
			if hueInBand(h*360.0, opts.HueLowDeg, opts.HueHighDeg) && s >= minSat && v > 0.08 {
				coords = append(coords, coord{x, y})
				samples = append(samples, [3]uint8{c.R, c.G, c.B})
			}
		}
	}
	if len(samples) == 0 {
		return nil, CoatPaintStats{}, fmt.Errorf("keep-band: no texels found in hue [%.1f, %.1f] with sat >= %.2f", opts.HueLowDeg, opts.HueHighDeg, minSat)
	}
	palette := medianCutPalette(samples, colors)
	for i, pt := range coords {
		q := nearestPaletteColor(samples[i][0], samples[i][1], samples[i][2], palette)
		orig := out.NRGBAAt(rb.Min.X+pt.x, rb.Min.Y+pt.y)
		out.SetNRGBA(rb.Min.X+pt.x, rb.Min.Y+pt.y, color.NRGBA{R: q[0], G: q[1], B: q[2], A: orig.A})
	}
	return out, CoatPaintStats{
		Width:          rb.Dx(),
		Height:         rb.Dy(),
		AffectedTexels: len(coords),
		TotalTexels:    rb.Dx() * rb.Dy(),
		UniqueColors:   len(palette),
	}, nil
}

// ReducePaintOptions controls chart-preserving texel reduction and palette quantization
// (matching rusty-wandering's 128 texels/m master -> 64 texels/m reduced pipeline).
type ReducePaintOptions struct {
	Factor     int     // downsample divisor (e.g. 2 for 128->64 texels/m; default 2)
	Colors     int     // median-cut palette budget (e.g. 14; 0 = skip quantization)
	Luminance  float64 // optional value multiplier (default 1.0)
	Saturation float64 // optional saturation multiplier (default 1.0)
}

// ReducePaint box-downsamples a master texture by Factor and quantizes opaque texels to Colors.
func ReducePaint(master image.Image, opts ReducePaintOptions) (*image.NRGBA, CoatPaintStats) {
	factor := opts.Factor
	if factor <= 0 {
		factor = 2
	}
	lumMul := opts.Luminance
	if lumMul <= 0 {
		lumMul = 1.0
	}
	satMul := opts.Saturation
	if satMul <= 0 {
		satMul = 1.0
	}
	src := toNRGBA(master)
	sb := src.Bounds()
	dstW := sb.Dx() / factor
	dstH := sb.Dy() / factor
	if dstW < 1 {
		dstW = 1
	}
	if dstH < 1 {
		dstH = 1
	}
	out := boxResize(src, dstW, dstH)

	var samples [][3]uint8
	for y := 0; y < dstH; y++ {
		for x := 0; x < dstW; x++ {
			c := out.NRGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			nr, ng, nb := c.R, c.G, c.B
			if lumMul != 1.0 || satMul != 1.0 {
				h, s, v := rgbToHSV(nr, ng, nb)
				nr, ng, nb = hsvToRGB(h, math.Min(1.0, s*satMul), math.Min(1.0, v*lumMul))
				out.SetNRGBA(x, y, color.NRGBA{R: nr, G: ng, B: nb, A: c.A})
			}
			samples = append(samples, [3]uint8{nr, ng, nb})
		}
	}

	uniqueCount := len(samples)
	if opts.Colors > 0 && len(samples) > 0 {
		palette := medianCutPalette(samples, opts.Colors)
		uniqueCount = len(palette)
		for y := 0; y < dstH; y++ {
			for x := 0; x < dstW; x++ {
				c := out.NRGBAAt(x, y)
				if c.A == 0 {
					continue
				}
				q := nearestPaletteColor(c.R, c.G, c.B, palette)
				out.SetNRGBA(x, y, color.NRGBA{R: q[0], G: q[1], B: q[2], A: c.A})
			}
		}
	}

	return out, CoatPaintStats{
		Width:          dstW,
		Height:         dstH,
		AffectedTexels: len(samples),
		TotalTexels:    dstW * dstH,
		UniqueColors:   uniqueCount,
	}
}
