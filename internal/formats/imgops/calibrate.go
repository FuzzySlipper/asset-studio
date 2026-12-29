package imgops

import (
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"math"
	"strings"
)

// HistogramStats reports luminance distribution, highlight clipping, shadow floor, and empty/void capture checks.
type HistogramStats struct {
	Bins                [64]int  `json:"bins"`
	MeanLuminance       float64  `json:"meanLuminance"`
	P2Luminance         float64  `json:"p2Luminance"`
	P98Luminance        float64  `json:"p98Luminance"`
	HighlightClipPct    float64  `json:"highlightClipPct"`
	ShadowCrushPct      float64  `json:"shadowCrushPct"`
	DominantColorShare  float64  `json:"dominantColorShare"`
	EmptyOrVoid         bool     `json:"emptyOrVoid"`
	ClipWarning         bool     `json:"clipWarning"`
	LiftedShadowWarning bool     `json:"liftedShadowWarning"`
	Warnings            []string `json:"warnings"`
}

// CalibrationOptions configures a side-by-side pixel-art calibration contact sheet.
type CalibrationOptions struct {
	Title            string
	Reference        image.Image // Panel (a): cropped reference sprite / DOS screenshot
	ReferenceLabel   string
	Rendered         image.Image // Panel (b): live / rendered view (required)
	RenderedLabel    string
	Atlas            image.Image // Panel (c): atlas / surface texture (auto-cropped from Rendered if nil)
	AtlasLabel       string
	VoxelCm          float64 // cm per micro-voxel (default 6.25 cm at 16 voxels/m)
	TileWorldM       float64 // world-space metres per surface tile (default 1.0 m)
	AtlasPx          int     // texels across 1 surface tile (default Atlas width or 64)
	ClusterPx        int     // multi-pixel cluster size if known (e.g. 2 for 2x2 clusters)
	ClipThresholdPct float64 // highlight clipping warning threshold % (default 5.0)
	PanelSize        int     // pixel dimension of each panel (default 384)
}

// CalibrationReport summarizes texel density metrics, histogram diagnostics, and warnings.
type CalibrationReport struct {
	Width              int            `json:"width"`
	Height             int            `json:"height"`
	VoxelCm            float64        `json:"voxelCm"`
	TexelCm            float64        `json:"texelCm"`
	TexelsPerVoxel     float64        `json:"texelsPerVoxel"`
	EffectiveClusterCm float64        `json:"effectiveClusterCm,omitempty"`
	Histogram          HistogramStats `json:"histogram"`
	Warnings           []string       `json:"warnings"`
}

// AnalyzeHistogram inspects an image for blown-out white highlights, empty/void captures, and lifted shadows.
func AnalyzeHistogram(src image.Image, clipThresholdPct float64) HistogramStats {
	if clipThresholdPct <= 0 {
		clipThresholdPct = 5.0
	}
	img := toNRGBA(src)
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	stats := HistogramStats{Warnings: []string{}}
	if w == 0 || h == 0 {
		stats.EmptyOrVoid = true
		stats.Warnings = append(stats.Warnings, "empty capture (0x0 image)")
		return stats
	}

	var fineHist [256]int
	quantCounts := map[uint32]int{}
	total := 0
	clipped := 0
	crushed := 0
	sumLum := 0.0

	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			c := img.NRGBAAt(x, y)
			if c.A < 8 {
				continue
			}
			total++
			lum := (0.2126*float64(c.R) + 0.7152*float64(c.G) + 0.0722*float64(c.B)) / 255.0
			sumLum += lum
			bin256 := int(math.Round(lum * 255))
			if bin256 < 0 {
				bin256 = 0
			} else if bin256 > 255 {
				bin256 = 255
			}
			fineHist[bin256]++
			stats.Bins[bin256/4]++
			if c.R >= 248 && c.G >= 248 && c.B >= 248 {
				clipped++
			}
			if lum < 0.03 {
				crushed++
			}
			qKey := (uint32(c.R>>3) << 10) | (uint32(c.G>>3) << 5) | uint32(c.B>>3)
			quantCounts[qKey]++
		}
	}

	if total == 0 {
		stats.EmptyOrVoid = true
		stats.Warnings = append(stats.Warnings, "empty/void capture (all pixels transparent)")
		return stats
	}

	maxQuant := 0
	for _, cnt := range quantCounts {
		if cnt > maxQuant {
			maxQuant = cnt
		}
	}
	stats.MeanLuminance = math.Round((sumLum/float64(total))*1000) / 1000
	stats.HighlightClipPct = math.Round((float64(clipped)*100.0/float64(total))*100) / 100
	stats.ShadowCrushPct = math.Round((float64(crushed)*100.0/float64(total))*100) / 100
	stats.DominantColorShare = math.Round((float64(maxQuant)/float64(total))*1000) / 1000

	percentile := func(p float64) float64 {
		target := int(math.Floor(p * float64(total)))
		acc := 0
		for i := 0; i < 256; i++ {
			acc += fineHist[i]
			if acc >= target {
				return math.Round((float64(i)/255.0)*1000) / 1000
			}
		}
		return 1
	}
	stats.P2Luminance = percentile(0.02)
	stats.P98Luminance = percentile(0.98)

	if stats.DominantColorShare >= 0.97 || stats.MeanLuminance < 0.015 {
		stats.EmptyOrVoid = true
		stats.Warnings = append(stats.Warnings, fmt.Sprintf(
			"empty/void capture suspected (dominant color %.1f%%, mean lum %.3f)",
			stats.DominantColorShare*100, stats.MeanLuminance,
		))
	}
	if stats.HighlightClipPct >= clipThresholdPct {
		stats.ClipWarning = true
		stats.Warnings = append(stats.Warnings, fmt.Sprintf(
			"blown-out white highlights (%.2f%% pixels clipped >= 248, threshold %.1f%%)",
			stats.HighlightClipPct, clipThresholdPct,
		))
	}
	if !stats.EmptyOrVoid && stats.P2Luminance > 0.14 {
		stats.LiftedShadowWarning = true
		stats.Warnings = append(stats.Warnings, fmt.Sprintf(
			"lifted shadow ambient (p2 luminance %.3f > 0.14)",
			stats.P2Luminance,
		))
	}
	return stats
}

// BuildCalibrationSheet composes a 4-panel pixel-art calibration contact sheet pairing:
// (a) cropped reference sprite/screenshot, (b) live/rendered view, (c) zoomed 1:1 atlas/surface crop,
// and (d) world-space texel-density ruler (cm/texel vs cm/voxel) + luminance histogram & clipping warnings.
func BuildCalibrationSheet(opts CalibrationOptions) (*image.NRGBA, CalibrationReport) {
	panelSize := opts.PanelSize
	if panelSize < 256 {
		panelSize = 384
	}
	voxelCm := opts.VoxelCm
	if voxelCm <= 0 {
		voxelCm = 6.25
	}
	tileWorldM := opts.TileWorldM
	if tileWorldM <= 0 {
		tileWorldM = 1.0
	}
	atlasPx := opts.AtlasPx
	if atlasPx <= 0 && opts.Atlas != nil {
		atlasPx = opts.Atlas.Bounds().Dx()
	}
	if atlasPx <= 0 {
		atlasPx = 64
	}
	texelCm := (tileWorldM * 100.0) / float64(atlasPx)
	texelsPerVoxel := voxelCm / texelCm
	effectiveClusterCm := 0.0
	if opts.ClusterPx > 1 {
		effectiveClusterCm = texelCm * float64(opts.ClusterPx)
	}

	hist := AnalyzeHistogram(opts.Rendered, opts.ClipThresholdPct)
	warnings := append([]string{}, hist.Warnings...)
	if texelsPerVoxel < 1.0 {
		warnings = append(warnings, fmt.Sprintf("low texel density: %.2f texels/voxel (%.2f cm/texel > %.2f cm/voxel)", texelsPerVoxel, texelCm, voxelCm))
	} else if texelsPerVoxel > 16.0 {
		warnings = append(warnings, fmt.Sprintf("excessive texel density: %.2f texels/voxel (%.2f cm/texel vs %.2f cm/voxel; pixel-art cohesion risk)", texelsPerVoxel, texelCm, voxelCm))
	}

	const (
		gap      = 16
		headerH  = 64
		captionH = 22
	)
	totalW := gap*3 + panelSize*2
	totalH := headerH + (captionH+panelSize+gap)*2 + gap
	page := image.NewNRGBA(image.Rect(0, 0, totalW, totalH))

	bgPage := color.NRGBA{21, 24, 29, 255}
	bgPanel := color.NRGBA{29, 33, 40, 255}
	colBorder := color.NRGBA{54, 62, 74, 255}
	colInk := color.NRGBA{230, 234, 240, 255}
	colQuiet := color.NRGBA{154, 165, 180, 255}
	colGold := color.NRGBA{227, 173, 85, 255}
	colCyan := color.NRGBA{112, 204, 240, 255}
	colGreen := color.NRGBA{134, 214, 164, 255}
	colWarn := color.NRGBA{245, 122, 102, 255}

	fillRect(page, page.Bounds(), bgPage)

	// Header title + summary + status badge
	title := opts.Title
	if title == "" {
		title = "PIXEL-ART CALIBRATION SHEET"
	}
	drawBitmapText(page, gap, 14, 2, strings.ToUpper(title), colInk)
	summary := fmt.Sprintf("VOXEL %.2f CM | TEXEL %.2f CM (%.2f TX/VOX) | CLIP %.1f%% | P2 %.2f",
		voxelCm, texelCm, texelsPerVoxel, hist.HighlightClipPct, hist.P2Luminance)
	drawBitmapText(page, gap, 38, 1, summary, colQuiet)
	statusText := "PASS"
	statusCol := colGreen
	if len(warnings) > 0 {
		statusText = fmt.Sprintf("WARN (%d)", len(warnings))
		statusCol = colWarn
	}
	drawBitmapText(page, totalW-gap-len(statusText)*12, 16, 2, statusText, statusCol)

	panelRect := func(col, row int) image.Rectangle {
		x := gap + col*(panelSize+gap)
		y := headerH + row*(captionH+panelSize+gap) + captionH
		return image.Rect(x, y, x+panelSize, y+panelSize)
	}
	drawPanelFrame := func(col, row int, label string) image.Rectangle {
		r := panelRect(col, row)
		drawBitmapText(page, r.Min.X, r.Min.Y-16, 1, strings.ToUpper(label), colInk)
		fillRect(page, r, bgPanel)
		strokeRect(page, r, colBorder)
		return r
	}

	// Panel (a): Reference sprite / screenshot
	refLabel := opts.ReferenceLabel
	if refLabel == "" {
		refLabel = "A) REFERENCE SPRITE / SHOT"
	}
	rA := drawPanelFrame(0, 0, refLabel)
	if opts.Reference != nil {
		blitFitNearest(page, rA.Inset(8), opts.Reference)
		rb := opts.Reference.Bounds()
		drawBitmapText(page, rA.Min.X+8, rA.Max.Y-14, 1, fmt.Sprintf("%dX%d PX", rb.Dx(), rb.Dy()), colQuiet)
	} else {
		drawBitmapText(page, rA.Min.X+16, rA.Min.Y+panelSize/2-4, 1, "NO REFERENCE PROVIDED (--REF)", colQuiet)
	}

	// Panel (b): Live / Rendered view
	renLabel := opts.RenderedLabel
	if renLabel == "" {
		renLabel = "B) LIVE / RENDERED VIEW"
	}
	rB := drawPanelFrame(1, 0, renLabel)
	if opts.Rendered != nil {
		blitFitNearest(page, rB.Inset(8), opts.Rendered)
		rb := opts.Rendered.Bounds()
		drawBitmapText(page, rB.Min.X+8, rB.Max.Y-14, 1, fmt.Sprintf("%dX%d PX", rb.Dx(), rb.Dy()), colQuiet)
		if hist.ClipWarning {
			fillRect(page, image.Rect(rB.Max.X-104, rB.Min.Y+8, rB.Max.X-8, rB.Min.Y+24), colWarn)
			drawBitmapText(page, rB.Max.X-98, rB.Min.Y+12, 1, "CLIP WARN", bgPage)
		} else if hist.EmptyOrVoid {
			fillRect(page, image.Rect(rB.Max.X-104, rB.Min.Y+8, rB.Max.X-8, rB.Min.Y+24), colWarn)
			drawBitmapText(page, rB.Max.X-98, rB.Min.Y+12, 1, "VOID WARN", bgPage)
		}
	}

	// Panel (c): Zoomed 1:1 atlas / surface crop (strict nearest-neighbor magnification + voxel grid box)
	atlasLabel := opts.AtlasLabel
	if atlasLabel == "" {
		atlasLabel = "C) ZOOMED 1:1 ATLAS / SURFACE CROP"
	}
	rC := drawPanelFrame(0, 1, atlasLabel)
	cropSrc := opts.Atlas
	if cropSrc == nil && opts.Rendered != nil {
		cropSrc = centerCrop(opts.Rendered, 64, 64)
	}
	if cropSrc != nil {
		cb := cropSrc.Bounds()
		cropW := min(cb.Dx(), 64)
		cropH := min(cb.Dy(), 64)
		sub := centerCrop(cropSrc, cropW, cropH)
		inner := rC.Inset(12)
		zoom := max(1, min(inner.Dx()/max(1, cropW), inner.Dy()/max(1, cropH)))
		drawW, drawH := cropW*zoom, cropH*zoom
		ox := inner.Min.X + (inner.Dx()-drawW)/2
		oy := inner.Min.Y + (inner.Dy()-drawH)/2
		blitNearestScaled(page, ox, oy, zoom, sub)
		// Draw 1-voxel gold reference box at top-left of zoomed crop (round after applying zoom so fractional densities are accurate).
		voxPx := max(1, int(math.Round(texelsPerVoxel*float64(zoom))))
		if voxPx <= drawW && voxPx <= drawH {
			strokeRect(page, image.Rect(ox, oy, ox+voxPx, oy+voxPx), colGold)
			drawBitmapText(page, ox+4, oy+voxPx+4, 1, "1 VOXEL", colGold)
		}
		drawBitmapText(page, rC.Min.X+8, rC.Max.Y-14, 1, fmt.Sprintf("ZOOM %dX (%dX%d CROP)", zoom, cropW, cropH), colQuiet)
	}

	// Panel (d): World-space texel-density ruler (cm/texel vs cm/voxel) + luminance histogram
	rD := drawPanelFrame(1, 1, "D) TEXEL-DENSITY RULER & HISTOGRAM")
	rx, ry := rD.Min.X+14, rD.Min.Y+14
	innerW := rD.Dx() - 28

	// 1. Scale all ruler bars together using one shared px/cm factor fitted to the largest world-space unit.
	maxCm := math.Max(voxelCm, texelCm)
	if opts.ClusterPx > 1 && effectiveClusterCm > maxCm {
		maxCm = effectiveClusterCm
	}
	pxPerCm := (float64(innerW) * 0.90) / maxCm
	voxBarW := max(2, int(math.Round(voxelCm*pxPerCm)))
	txBarW := max(2, int(math.Round(texelCm*pxPerCm)))

	drawBitmapText(page, rx, ry, 1, fmt.Sprintf("1 VOXEL = %.2f CM  (1M = %.1f VOX)", voxelCm, 100.0/voxelCm), colGold)
	barY := ry + 14
	fillRect(page, image.Rect(rx, barY, rx+voxBarW, barY+16), colGold)
	// Subdivide voxel bar at actual world-space texel intervals (preserving fractional texel remainders).
	if texelsPerVoxel > 1.0 && texelsPerVoxel <= 32.0 {
		for i := 1; float64(i)*texelCm < voxelCm-1e-6; i++ {
			tx := rx + int(math.Round(float64(i)*texelCm*pxPerCm))
			if tx > rx && tx < rx+voxBarW-1 {
				fillRect(page, image.Rect(tx, barY, tx+1, barY+16), bgPanel)
			}
		}
	}

	// Texel bar drawn at the same px/cm scale.
	txBarY := barY + 26
	drawBitmapText(page, rx, txBarY, 1, fmt.Sprintf("1 TEXEL = %.2f CM  (%.2f TX/VOXEL)", texelCm, texelsPerVoxel), colCyan)
	fillRect(page, image.Rect(rx, txBarY+14, rx+txBarW, txBarY+28), colCyan)

	nextY := txBarY + 38
	if opts.ClusterPx > 1 {
		drawBitmapText(page, rx, nextY, 1, fmt.Sprintf("CLUSTER %dX%d = %.2f CM/CLUSTER", opts.ClusterPx, opts.ClusterPx, effectiveClusterCm), colGreen)
		clBarW := max(2, int(math.Round(effectiveClusterCm*pxPerCm)))
		fillRect(page, image.Rect(rx, nextY+14, rx+clBarW, nextY+26), colGreen)
		nextY += 36
	}

	// 2. 64-bin Luminance Histogram
	histTop := nextY + 6
	drawBitmapText(page, rx, histTop, 1, fmt.Sprintf("LUMINANCE HIST (MEAN %.2f CLIP %.1f%%)", hist.MeanLuminance, hist.HighlightClipPct), colInk)
	chartRect := image.Rect(rx, histTop+14, rx+innerW, histTop+110)
	fillRect(page, chartRect, color.NRGBA{16, 19, 24, 255})
	strokeRect(page, chartRect, colBorder)

	maxBin := 1
	for _, c := range hist.Bins {
		if c > maxBin {
			maxBin = c
		}
	}
	for i, c := range hist.Bins {
		x0 := chartRect.Min.X + 2 + (i*(chartRect.Dx()-4))/64
		x1 := chartRect.Min.X + 2 + ((i+1)*(chartRect.Dx()-4))/64
		if x1 <= x0 {
			x1 = x0 + 1
		}
		hPx := int(math.Round((float64(c) / float64(maxBin)) * float64(chartRect.Dy()-6)))
		if hPx <= 0 {
			continue
		}
		barCol := colCyan
		if i >= 62 {
			barCol = colWarn // highlight clip zone (>= 248)
		} else if i <= 2 {
			barCol = colGold // deep shadow zone
		}
		fillRect(page, image.Rect(x0, chartRect.Max.Y-2-hPx, x1, chartRect.Max.Y-2), barCol)
	}

	// 3. Diagnostic warning lines below chart
	warnY := chartRect.Max.Y + 10
	if len(warnings) == 0 {
		drawBitmapText(page, rx, warnY, 1, "OK: NO CLIPPING OR VOID WARNINGS", colGreen)
	} else {
		for i, w := range warnings {
			if warnY+i*14+8 > rD.Max.Y-6 {
				break
			}
			line := strings.ToUpper(w)
			if len(line) > 54 {
				line = line[:51] + "..."
			}
			drawBitmapText(page, rx, warnY+i*14, 1, "! "+line, colWarn)
		}
	}

	rep := CalibrationReport{
		Width:              totalW,
		Height:             totalH,
		VoxelCm:            math.Round(voxelCm*1000) / 1000,
		TexelCm:            math.Round(texelCm*1000) / 1000,
		TexelsPerVoxel:     math.Round(texelsPerVoxel*1000) / 1000,
		EffectiveClusterCm: math.Round(effectiveClusterCm*1000) / 1000,
		Histogram:          hist,
		Warnings:           warnings,
	}
	return page, rep
}

func centerCrop(src image.Image, cw, ch int) *image.NRGBA {
	in := toNRGBA(src)
	b := in.Bounds()
	w, h := min(cw, b.Dx()), min(ch, b.Dy())
	x0 := b.Min.X + (b.Dx()-w)/2
	y0 := b.Min.Y + (b.Dy()-h)/2
	out := image.NewNRGBA(image.Rect(0, 0, w, h))
	draw.Draw(out, out.Bounds(), in, image.Pt(x0, y0), draw.Src)
	return out
}

func blitFitNearest(dst *image.NRGBA, area image.Rectangle, src image.Image) {
	in := toNRGBA(src)
	b := in.Bounds()
	if b.Dx() <= 0 || b.Dy() <= 0 || area.Dx() <= 0 || area.Dy() <= 0 {
		return
	}
	scale := math.Min(float64(area.Dx())/float64(b.Dx()), float64(area.Dy())/float64(b.Dy()))
	dw := max(1, int(math.Round(float64(b.Dx())*scale)))
	dh := max(1, int(math.Round(float64(b.Dy())*scale)))
	ox := area.Min.X + (area.Dx()-dw)/2
	oy := area.Min.Y + (area.Dy()-dh)/2
	for y := 0; y < dh; y++ {
		sy := min(b.Dy()-1, int(float64(y)/scale))
		for x := 0; x < dw; x++ {
			sx := min(b.Dx()-1, int(float64(x)/scale))
			c := in.NRGBAAt(sx, sy)
			if c.A > 0 {
				dst.SetNRGBA(ox+x, oy+y, c)
			}
		}
	}
}

func blitNearestScaled(dst *image.NRGBA, ox, oy, zoom int, src *image.NRGBA) {
	b := src.Bounds()
	for y := 0; y < b.Dy(); y++ {
		for x := 0; x < b.Dx(); x++ {
			c := src.NRGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			fillRect(dst, image.Rect(ox+x*zoom, oy+y*zoom, ox+(x+1)*zoom, oy+(y+1)*zoom), c)
		}
	}
}

func fillRect(dst *image.NRGBA, r image.Rectangle, c color.NRGBA) {
	r = r.Intersect(dst.Bounds())
	for y := r.Min.Y; y < r.Max.Y; y++ {
		for x := r.Min.X; x < r.Max.X; x++ {
			dst.SetNRGBA(x, y, c)
		}
	}
}

func strokeRect(dst *image.NRGBA, r image.Rectangle, c color.NRGBA) {
	if r.Dx() <= 0 || r.Dy() <= 0 {
		return
	}
	fillRect(dst, image.Rect(r.Min.X, r.Min.Y, r.Max.X, r.Min.Y+1), c)
	fillRect(dst, image.Rect(r.Min.X, r.Max.Y-1, r.Max.X, r.Max.Y), c)
	fillRect(dst, image.Rect(r.Min.X, r.Min.Y, r.Min.X+1, r.Max.Y), c)
	fillRect(dst, image.Rect(r.Max.X-1, r.Min.Y, r.Max.X, r.Max.Y), c)
}

// Compact 5x7 uppercase ASCII bitmap font for crisp dependency-free sheet captions and ruler labels.
var font5x7 = map[rune][7]uint8{
	' ': {0, 0, 0, 0, 0, 0, 0},
	'!': {4, 4, 4, 4, 4, 0, 4},
	'%': {25, 25, 2, 4, 8, 19, 19},
	'(': {2, 4, 8, 8, 8, 4, 2},
	')': {8, 4, 2, 2, 2, 4, 8},
	'+': {0, 4, 4, 31, 4, 4, 0},
	',': {0, 0, 0, 0, 0, 4, 8},
	'-': {0, 0, 0, 31, 0, 0, 0},
	'.': {0, 0, 0, 0, 0, 0, 4},
	'/': {1, 2, 2, 4, 8, 8, 16},
	':': {0, 0, 4, 0, 0, 4, 0},
	'<': {2, 4, 8, 16, 8, 4, 2},
	'=': {0, 0, 31, 0, 31, 0, 0},
	'>': {8, 4, 2, 1, 2, 4, 8},
	'&': {12, 18, 20, 8, 21, 18, 13},
	'|': {4, 4, 4, 4, 4, 4, 4},
	'0': {14, 17, 19, 21, 25, 17, 14},
	'1': {4, 12, 4, 4, 4, 4, 14},
	'2': {14, 17, 1, 6, 8, 16, 31},
	'3': {30, 1, 1, 14, 1, 1, 30},
	'4': {2, 6, 10, 18, 31, 2, 2},
	'5': {31, 16, 30, 1, 1, 17, 14},
	'6': {6, 8, 16, 30, 17, 17, 14},
	'7': {31, 1, 2, 4, 8, 8, 8},
	'8': {14, 17, 17, 14, 17, 17, 14},
	'9': {14, 17, 17, 15, 1, 2, 12},
	'A': {14, 17, 17, 31, 17, 17, 17},
	'B': {30, 17, 17, 30, 17, 17, 30},
	'C': {14, 17, 16, 16, 16, 17, 14},
	'D': {28, 18, 17, 17, 17, 18, 28},
	'E': {31, 16, 16, 30, 16, 16, 31},
	'F': {31, 16, 16, 30, 16, 16, 16},
	'G': {14, 17, 16, 23, 17, 17, 15},
	'H': {17, 17, 17, 31, 17, 17, 17},
	'I': {14, 4, 4, 4, 4, 4, 14},
	'J': {7, 2, 2, 2, 2, 18, 12},
	'K': {17, 18, 20, 24, 20, 18, 17},
	'L': {16, 16, 16, 16, 16, 16, 31},
	'M': {17, 27, 21, 21, 17, 17, 17},
	'N': {17, 25, 21, 19, 17, 17, 17},
	'O': {14, 17, 17, 17, 17, 17, 14},
	'P': {30, 17, 17, 30, 16, 16, 16},
	'Q': {14, 17, 17, 17, 21, 18, 13},
	'R': {30, 17, 17, 30, 20, 18, 17},
	'S': {15, 16, 16, 14, 1, 1, 30},
	'T': {31, 4, 4, 4, 4, 4, 4},
	'U': {17, 17, 17, 17, 17, 17, 14},
	'V': {17, 17, 17, 17, 17, 10, 4},
	'W': {17, 17, 17, 21, 21, 27, 17},
	'X': {17, 17, 10, 4, 10, 17, 17},
	'Y': {17, 17, 10, 4, 4, 4, 4},
	'Z': {31, 1, 2, 4, 8, 16, 31},
	'_': {0, 0, 0, 0, 0, 0, 31},
}

func drawBitmapText(dst *image.NRGBA, x, y, scale int, s string, col color.NRGBA) {
	if scale < 1 {
		scale = 1
	}
	cx := x
	for _, ch := range strings.ToUpper(s) {
		glyph, ok := font5x7[ch]
		if !ok {
			glyph = font5x7[' ']
		}
		for row := 0; row < 7; row++ {
			bits := glyph[row]
			for bit := 0; bit < 5; bit++ {
				if (bits>>(4-bit))&1 == 1 {
					fillRect(dst, image.Rect(cx+bit*scale, y+row*scale, cx+(bit+1)*scale, y+(row+1)*scale), col)
				}
			}
		}
		cx += 6 * scale
	}
}
