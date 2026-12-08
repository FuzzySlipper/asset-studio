package imgops

import (
	"fmt"
	"image"
	"image/color"
	"math"
	"os"
	"path/filepath"
	"strings"
)

// IconAuditResult reports 24px–48px display readability metrics for an icon PNG.
type IconAuditResult struct {
	Path          string   `json:"path"`
	Width         int      `json:"width"`
	Height        int      `json:"height"`
	FillRatio     float64  `json:"fillRatio"`
	MinMarginPx48 float64  `json:"minMarginPx48"`
	ContrastDark  float64  `json:"contrastDark"`
	ContrastLight float64  `json:"contrastLight"`
	EdgeSharpness float64  `json:"edgeSharpness"`
	Pass          bool     `json:"pass"`
	Warnings      []string `json:"warnings,omitempty"`
}

// AuditIcon evaluates an icon's readability at 24px–48px (silhouette fill, margin, contrast, sharpness).
func AuditIcon(path string, src image.Image) IconAuditResult {
	b := src.Bounds()
	scaled := PixelReduce(src, 48, 48)
	total := 48 * 48
	opaque := 0
	minX, minY, maxX, maxY := 48, 48, -1, -1
	var sumLum float64
	var edgeSum float64
	edgeCount := 0

	for y := 0; y < 48; y++ {
		for x := 0; x < 48; x++ {
			c := scaled.NRGBAAt(x, y)
			if c.A > 24 {
				opaque++
				if x < minX {
					minX = x
				}
				if y < minY {
					minY = y
				}
				if x > maxX {
					maxX = x
				}
				if y > maxY {
					maxY = y
				}
				lum := (0.2126*float64(c.R) + 0.7152*float64(c.G) + 0.0722*float64(c.B)) / 255.0
				sumLum += lum
			}
			if x > 0 && y > 0 {
				l := scaled.NRGBAAt(x-1, y)
				u := scaled.NRGBAAt(x, y-1)
				da := math.Abs(float64(c.A)-float64(l.A)) + math.Abs(float64(c.A)-float64(u.A))
				if da > 40 {
					edgeSum += da / 510.0
					edgeCount++
				}
			}
		}
	}

	fill := float64(opaque) / float64(total)
	meanLum := 0.0
	if opaque > 0 {
		meanLum = sumLum / float64(opaque)
	}
	minMargin := 0.0
	if maxX >= minX && maxY >= minY {
		mLeft := minX
		mRight := 47 - maxX
		mTop := minY
		mBottom := 47 - maxY
		minMargin = float64(min(min(mLeft, mRight), min(mTop, mBottom)))
	}
	// Contrast ratios vs dark (#141216 -> lum 0.01) and light (#dfd2b4 -> lum 0.70)
	cDark := (math.Max(meanLum, 0.01) + 0.05) / (math.Min(meanLum, 0.01) + 0.05)
	cLight := (math.Max(meanLum, 0.70) + 0.05) / (math.Min(meanLum, 0.70) + 0.05)
	sharp := 0.0
	if edgeCount > 0 {
		sharp = edgeSum / float64(edgeCount)
	}

	var warns []string
	if fill < 0.14 {
		warns = append(warns, fmt.Sprintf("silhouette too sparse (%.0f%% fill at 48px)", fill*100))
	} else if fill > 0.88 {
		warns = append(warns, fmt.Sprintf("silhouette crowds frame (%.0f%% fill at 48px)", fill*100))
	}
	if minMargin < 1.0 && opaque > 0 {
		warns = append(warns, "touches frame edge (<1px margin at 48px)")
	}
	if cDark < 2.2 {
		warns = append(warns, fmt.Sprintf("low contrast on dark UI (%.1f:1)", cDark))
	}
	if sharp < 0.35 && opaque > 0 {
		warns = append(warns, fmt.Sprintf("soft silhouette edges (%.2f sharpness)", sharp))
	}

	return IconAuditResult{
		Path:          path,
		Width:         b.Dx(),
		Height:        b.Dy(),
		FillRatio:     math.Round(fill*1000) / 1000,
		MinMarginPx48: minMargin,
		ContrastDark:  math.Round(cDark*10) / 10,
		ContrastLight: math.Round(cLight*10) / 10,
		EdgeSharpness: math.Round(sharp*100) / 100,
		Pass:          len(warns) == 0,
		Warnings:      warns,
	}
}

// CropPortrait crops a normalized region (x, y, w, h in [0,1]) and resizes to outSize×outSize.
func CropPortrait(src image.Image, nx, ny, nw, nh float64, outSize int) *image.NRGBA {
	in := toNRGBA(src)
	b := in.Bounds()
	x0 := b.Min.X + int(math.Round(nx*float64(b.Dx())))
	y0 := b.Min.Y + int(math.Round(ny*float64(b.Dy())))
	cw := max(1, int(math.Round(nw*float64(b.Dx()))))
	ch := max(1, int(math.Round(nh*float64(b.Dy()))))
	sub := image.NewNRGBA(image.Rect(0, 0, cw, ch))
	for y := 0; y < ch; y++ {
		sy := min(b.Max.Y-1, max(b.Min.Y, y0+y))
		for x := 0; x < cw; x++ {
			sx := min(b.Max.X-1, max(b.Min.X, x0+x))
			sub.SetNRGBA(x, y, in.NRGBAAt(sx, sy))
		}
	}
	if outSize <= 0 {
		return sub
	}
	return PixelReduce(sub, outSize, outSize)
}

// PortraitStates lists the standard reactive portrait state suffixes.
var PortraitStates = []string{"hurt", "critical", "dead", "guarding", "poisoned"}

// GeneratePortraitState applies deterministic state grading (hurt|critical|dead|guarding|poisoned).
func GeneratePortraitState(src image.Image, state string) *image.NRGBA {
	dst := toNRGBA(src)
	b := dst.Bounds()
	cx := float64(b.Min.X) + float64(b.Dx())*0.5
	cy := float64(b.Min.Y) + float64(b.Dy())*0.5
	maxR := math.Hypot(float64(b.Dx())*0.5, float64(b.Dy())*0.5)
	if maxR < 1 {
		maxR = 1
	}

	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := dst.NRGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			r, g, bl := float64(c.R), float64(c.G), float64(c.B)
			vig := math.Pow(math.Hypot(float64(x)-cx, float64(y)-cy)/maxR, 1.6)
			lum := 0.2126*r + 0.7152*g + 0.0722*bl

			switch strings.ToLower(state) {
			case "hurt":
				r = r*0.85 + 210*0.15 + vig*55
				g = g * (0.78 - vig*0.25)
				bl = bl * (0.76 - vig*0.25)
			case "critical":
				r = r*0.70 + 235*0.30 + vig*70
				g = g * (0.55 - vig*0.32)
				bl = bl * (0.52 - vig*0.32)
			case "dead":
				gray := lum * 0.52
				r, g, bl = gray*0.92, gray*0.95, gray*1.04
			case "guarding":
				r = r*0.78 + 90*0.22
				g = g*0.84 + 145*0.16 + vig*20
				bl = bl*0.80 + 225*0.20 + vig*48
			case "poisoned":
				r = r * 0.74
				g = g*0.82 + 175*0.18 + vig*38
				bl = bl * 0.68
			}
			dst.SetNRGBA(x, y, color.NRGBA{
				R: clampU8(r),
				G: clampU8(g),
				B: clampU8(bl),
				A: c.A,
			})
		}
	}
	return dst
}

// GenerateAllPortraitStates writes `<stem>_<state>.png` beside basePath (or into outDir).
func GenerateAllPortraitStates(basePath, outDir string, states []string) ([]string, error) {
	im, err := ReadPNG(basePath)
	if err != nil {
		return nil, err
	}
	if len(states) == 0 {
		states = PortraitStates
	}
	if outDir == "" {
		outDir = filepath.Dir(basePath)
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return nil, err
	}
	stem := strings.TrimSuffix(filepath.Base(basePath), filepath.Ext(basePath))
	written := make([]string, 0, len(states))
	for _, st := range states {
		outPath := filepath.Join(outDir, fmt.Sprintf("%s_%s.png", stem, st))
		if err := WritePNG(outPath, GeneratePortraitState(im, st)); err != nil {
			return written, err
		}
		written = append(written, outPath)
	}
	return written, nil
}

func clampU8(v float64) uint8 {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return uint8(math.Round(v))
}
