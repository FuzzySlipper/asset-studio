package imgops

import (
	"fmt"
	"image"
	"image/color"
	"math"
)

// AtlasLintOptions configures grid-packed alpha-cutout atlas linting.
type AtlasLintOptions struct {
	Cols           int   // grid columns (default 1)
	Rows           int   // grid rows (default 1)
	MinGutter      int   // minimum transparent pixels along every cell edge (default 2)
	AlphaThreshold uint8 // minimum alpha treated as opaque for binary/cutout checks (default 1)
}

// GutterViolation records opaque texels encroaching on a cell boundary gutter.
type GutterViolation struct {
	Col             int    `json:"col"`
	Row             int    `json:"row"`
	Edge            string `json:"edge"` // left, right, top, bottom
	MinClearance    int    `json:"minClearancePx"`
	ViolatingPixels int    `json:"violatingPixels"`
}

// AtlasLintReport summarizes gutter bleed, 1px alpha crumbs, and edge RGB dilation hygiene.
type AtlasLintReport struct {
	Path                  string            `json:"path"`
	Width                 int               `json:"width"`
	Height                int               `json:"height"`
	Cols                  int               `json:"cols"`
	Rows                  int               `json:"rows"`
	MinGutter             int               `json:"minGutter"`
	Pass                  bool              `json:"pass"`
	GutterViolations      []GutterViolation `json:"gutterViolations"`
	IsolatedIslandCount   int               `json:"isolatedIslandCount"`
	IsolatedSamples       []image.Point     `json:"isolatedSamples,omitempty"`
	UndilatedEdgePixels   int               `json:"undilatedEdgePixels"`
	SemiTransparentPixels int               `json:"semiTransparentPixels"`
	Warnings              []string          `json:"warnings"`
}

// LintAtlas inspects an alpha-cutout sprite/foliage atlas for cell-boundary bleed,
// isolated 1px alpha crumbs, semi-transparent fringes, and undilated transparent edges.
func LintAtlas(path string, src image.Image, opts AtlasLintOptions) AtlasLintReport {
	img := toNRGBA(src)
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	cols := opts.Cols
	if cols < 1 {
		cols = 1
	}
	rows := opts.Rows
	if rows < 1 {
		rows = 1
	}
	minGutter := opts.MinGutter
	if minGutter < 0 {
		minGutter = 0
	}
	if opts.MinGutter == 0 && opts.Cols == 0 && opts.Rows == 0 {
		minGutter = 2
	}
	alphaThresh := opts.AlphaThreshold
	if alphaThresh == 0 {
		alphaThresh = 1
	}

	rep := AtlasLintReport{
		Path:             path,
		Width:            w,
		Height:           h,
		Cols:             cols,
		Rows:             rows,
		MinGutter:        minGutter,
		GutterViolations: []GutterViolation{},
		Warnings:         []string{},
	}
	if w == 0 || h == 0 {
		rep.Warnings = append(rep.Warnings, "empty image (0 pixels)")
		return rep
	}

	isOpaque := func(x, y int) bool {
		if x < 0 || x >= w || y < 0 || y >= h {
			return false
		}
		return img.NRGBAAt(x, y).A >= alphaThresh
	}

	// 1. Check cell boundary gutters (minimum transparent margin around every cell edge).
	if minGutter > 0 {
		for r := 0; r < rows; r++ {
			y0 := r * h / rows
			y1 := (r + 1) * h / rows
			for c := 0; c < cols; c++ {
				x0 := c * w / cols
				x1 := (c + 1) * w / cols
				cw, ch := x1-x0, y1-y0
				if cw <= 0 || ch <= 0 {
					continue
				}
				gutterX := min(minGutter, cw)
				gutterY := min(minGutter, ch)

				// Left edge
				leftMin, leftCount := gutterX, 0
				for y := y0; y < y1; y++ {
					for dx := 0; dx < gutterX; dx++ {
						if isOpaque(x0+dx, y) {
							leftCount++
							if dx < leftMin {
								leftMin = dx
							}
						}
					}
				}
				if leftCount > 0 {
					rep.GutterViolations = append(rep.GutterViolations, GutterViolation{
						Col: c, Row: r, Edge: "left", MinClearance: leftMin, ViolatingPixels: leftCount,
					})
				}

				// Right edge
				rightMin, rightCount := gutterX, 0
				for y := y0; y < y1; y++ {
					for dx := 0; dx < gutterX; dx++ {
						if isOpaque(x1-1-dx, y) {
							rightCount++
							if dx < rightMin {
								rightMin = dx
							}
						}
					}
				}
				if rightCount > 0 {
					rep.GutterViolations = append(rep.GutterViolations, GutterViolation{
						Col: c, Row: r, Edge: "right", MinClearance: rightMin, ViolatingPixels: rightCount,
					})
				}

				// Top edge
				topMin, topCount := gutterY, 0
				for dy := 0; dy < gutterY; dy++ {
					for x := x0; x < x1; x++ {
						if isOpaque(x, y0+dy) {
							topCount++
							if dy < topMin {
								topMin = dy
							}
						}
					}
				}
				if topCount > 0 {
					rep.GutterViolations = append(rep.GutterViolations, GutterViolation{
						Col: c, Row: r, Edge: "top", MinClearance: topMin, ViolatingPixels: topCount,
					})
				}

				// Bottom edge
				botMin, botCount := gutterY, 0
				for dy := 0; dy < gutterY; dy++ {
					for x := x0; x < x1; x++ {
						if isOpaque(x, y1-1-dy) {
							botCount++
							if dy < botMin {
								botMin = dy
							}
						}
					}
				}
				if botCount > 0 {
					rep.GutterViolations = append(rep.GutterViolations, GutterViolation{
						Col: c, Row: r, Edge: "bottom", MinClearance: botMin, ViolatingPixels: botCount,
					})
				}
			}
		}
	}

	// 2. Scan for isolated 1px alpha islands, semi-transparent pixels, and undilated transparent edges.
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			px := img.NRGBAAt(x, y)
			if px.A > 0 && px.A < 255 {
				rep.SemiTransparentPixels++
			}
			if px.A >= alphaThresh {
				neighbors := 0
				for dy := -1; dy <= 1; dy++ {
					for dx := -1; dx <= 1; dx++ {
						if dx == 0 && dy == 0 {
							continue
						}
						if isOpaque(x+dx, y+dy) {
							neighbors++
						}
					}
				}
				if neighbors == 0 {
					rep.IsolatedIslandCount++
					if len(rep.IsolatedSamples) < 12 {
						rep.IsolatedSamples = append(rep.IsolatedSamples, image.Pt(x, y))
					}
				}
				continue
			}

			// Transparent pixel: if adjacent to an opaque pixel, check whether RGB is undilated
			// (e.g. left at 0,0,0 or pure white 255,255,255 while adjacent opaque colors differ markedly).
			// Compare against both the closest adjacent opaque neighbor (accepting exact nearest-neighbor
			// pixel-art dilation along multicolor edges) and the neighbor mean (accepting smooth dilation).
			var sumR, sumG, sumB float64
			minNeighborDiff := math.MaxFloat64
			adj := 0
			for dy := -1; dy <= 1; dy++ {
				for dx := -1; dx <= 1; dx++ {
					if dx == 0 && dy == 0 {
						continue
					}
					nx, ny := x+dx, y+dy
					if isOpaque(nx, ny) {
						nc := img.NRGBAAt(nx, ny)
						d := math.Max(math.Abs(float64(px.R)-float64(nc.R)), math.Max(math.Abs(float64(px.G)-float64(nc.G)), math.Abs(float64(px.B)-float64(nc.B))))
						if d < minNeighborDiff {
							minNeighborDiff = d
						}
						sumR += float64(nc.R)
						sumG += float64(nc.G)
						sumB += float64(nc.B)
						adj++
					}
				}
			}
			if adj > 0 {
				meanR := sumR / float64(adj)
				meanG := sumG / float64(adj)
				meanB := sumB / float64(adj)
				meanDiff := math.Max(math.Abs(float64(px.R)-meanR), math.Max(math.Abs(float64(px.G)-meanG), math.Abs(float64(px.B)-meanB)))
				diff := math.Min(minNeighborDiff, meanDiff)
				isBlack := px.R == 0 && px.G == 0 && px.B == 0
				isWhite := px.R == 255 && px.G == 255 && px.B == 255
				if (isBlack && diff > 24) || (isWhite && diff > 24) || diff > 96 {
					rep.UndilatedEdgePixels++
				}
			}
		}
	}

	if len(rep.GutterViolations) > 0 {
		first := rep.GutterViolations[0]
		rep.Warnings = append(rep.Warnings, fmt.Sprintf(
			"%d cell gutter violation(s) (<%dpx transparent margin, e.g. cell [%d,%d] %s edge has %dpx clearance / %d px)",
			len(rep.GutterViolations), minGutter, first.Col, first.Row, first.Edge, first.MinClearance, first.ViolatingPixels,
		))
	}
	if rep.IsolatedIslandCount > 0 {
		rep.Warnings = append(rep.Warnings, fmt.Sprintf(
			"%d isolated 1px alpha island(s) detected (e.g. %v); run --despeckle to remove alpha crumbs",
			rep.IsolatedIslandCount, rep.IsolatedSamples[0],
		))
	}
	if rep.UndilatedEdgePixels > 0 {
		rep.Warnings = append(rep.Warnings, fmt.Sprintf(
			"%d transparent edge pixel(s) lack RGB edge dilation (halo risk under filtering/mipmaps); run --dilate-rgb",
			rep.UndilatedEdgePixels,
		))
	}
	if rep.SemiTransparentPixels > 0 {
		rep.Warnings = append(rep.Warnings, fmt.Sprintf(
			"%d semi-transparent pixel(s) (0 < A < 255); alpha-cutout atlases should use strict binary alpha (run --dilate-rgb)",
			rep.SemiTransparentPixels,
		))
	}
	rep.Pass = len(rep.Warnings) == 0
	return rep
}

// LintAtlasFile reads a PNG atlas from disk and runs LintAtlas.
func LintAtlasFile(path string, opts AtlasLintOptions) (AtlasLintReport, error) {
	im, err := ReadPNG(path)
	if err != nil {
		return AtlasLintReport{}, err
	}
	return LintAtlas(path, im, opts), nil
}

// StripIsolatedAlpha removes opaque pixels that have zero opaque 8-neighbors and returns the cleaned image and count.
func StripIsolatedAlpha(src image.Image, alphaThreshold uint8) (*image.NRGBA, int) {
	if alphaThreshold == 0 {
		alphaThreshold = 1
	}
	in := toNRGBA(src)
	dst := toNRGBA(src)
	b := in.Bounds()
	w, h := b.Dx(), b.Dy()
	removed := 0
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			if in.NRGBAAt(x, y).A < alphaThreshold {
				continue
			}
			neighbors := 0
			for dy := -1; dy <= 1; dy++ {
				for dx := -1; dx <= 1; dx++ {
					if dx == 0 && dy == 0 {
						continue
					}
					nx, ny := x+dx, y+dy
					if nx >= 0 && nx < w && ny >= 0 && ny < h && in.NRGBAAt(nx, ny).A >= alphaThreshold {
						neighbors++
					}
				}
			}
			if neighbors == 0 {
				dst.SetNRGBA(x, y, color.NRGBA{A: 0})
				removed++
			}
		}
	}
	return dst, removed
}

// DilateRGB enforces strict binary alpha (A >= alphaThreshold -> 255, else 0) and propagates
// the exact nearest opaque pixel's RGB into transparent texels (exact Euclidean Voronoi) without
// blending or inventing intermediate colors along pixel-art edges.
// When iterations <= 0, every transparent pixel is filled (recommended for mipmaps).
// When iterations > 0, only transparent pixels within `iterations` 8-connected rings are filled.
func DilateRGB(src image.Image, alphaThreshold uint8, iterations int) *image.NRGBA {
	if alphaThreshold == 0 {
		alphaThreshold = 128
	}
	in := toNRGBA(src)
	b := in.Bounds()
	w, h := b.Dx(), b.Dy()
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	if w == 0 || h == 0 {
		return dst
	}

	opaque := make([]bool, w*h)
	type pt struct{ x, y int }
	var frontier []pt
	opaqueCount := 0
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			c := in.NRGBAAt(x, y)
			if c.A >= alphaThreshold {
				dst.SetNRGBA(x, y, color.NRGBA{R: c.R, G: c.G, B: c.B, A: 255})
				opaque[y*w+x] = true
				opaqueCount++
				if iterations > 0 {
					frontier = append(frontier, pt{x, y})
				}
			} else {
				dst.SetNRGBA(x, y, color.NRGBA{R: c.R, G: c.G, B: c.B, A: 0})
			}
		}
	}
	if opaqueCount == 0 {
		return dst
	}

	// Optional bounded ring mask when iterations > 0.
	var reachable []bool
	if iterations > 0 {
		reachable = make([]bool, w*h)
		copy(reachable, opaque)
		for ring := 0; ring < iterations && len(frontier) > 0; ring++ {
			next := make([]pt, 0, len(frontier)*2)
			for _, p := range frontier {
				for dy := -1; dy <= 1; dy++ {
					for dx := -1; dx <= 1; dx++ {
						if dx == 0 && dy == 0 {
							continue
						}
						nx, ny := p.x+dx, p.y+dy
						if nx < 0 || nx >= w || ny < 0 || ny >= h {
							continue
						}
						idx := ny*w + nx
						if !reachable[idx] {
							reachable[idx] = true
							next = append(next, pt{nx, ny})
						}
					}
				}
			}
			frontier = next
		}
	}

	// Exact 2-pass separable Euclidean Voronoi (Felzenszwalb-Huttenlocher lower envelope).
	const distInf = 1e18
	colSrcY := make([]int, w*h)
	colDist2 := make([]float64, w*h)
	for i := range colDist2 {
		colSrcY[i] = -1
		colDist2[i] = distInf
	}

	// Pass 1: nearest opaque y per column.
	for x := 0; x < w; x++ {
		lastY := -1
		for y := 0; y < h; y++ {
			idx := y*w + x
			if opaque[idx] {
				lastY = y
				colSrcY[idx] = y
				colDist2[idx] = 0
			} else if lastY >= 0 {
				d := float64(y - lastY)
				colSrcY[idx] = lastY
				colDist2[idx] = d * d
			}
		}
		lastY = -1
		for y := h - 1; y >= 0; y-- {
			idx := y*w + x
			if opaque[idx] {
				lastY = y
			} else if lastY >= 0 {
				d := float64(lastY - y)
				if d2 := d * d; d2 < colDist2[idx] {
					colSrcY[idx] = lastY
					colDist2[idx] = d2
				}
			}
		}
	}

	// Pass 2: lower envelope of parabolas across each row to find the exact nearest opaque (sx, sy).
	v := make([]int, w)
	z := make([]float64, w+1)
	for y := 0; y < h; y++ {
		rowOff := y * w
		k := -1
		for q := 0; q < w; q++ {
			fq := colDist2[rowOff+q]
			if fq >= distInf {
				continue
			}
			if k < 0 {
				k = 0
				v[0] = q
				z[0] = -distInf
				z[1] = distInf
				continue
			}
			for {
				vk := v[k]
				fvk := colDist2[rowOff+vk]
				s := ((fq + float64(q*q)) - (fvk + float64(vk*vk))) / (2.0 * float64(q-vk))
				if s <= z[k] {
					k--
					if k < 0 {
						break
					}
				} else {
					k++
					v[k] = q
					z[k] = s
					z[k+1] = distInf
					break
				}
			}
			if k < 0 {
				k = 0
				v[0] = q
				z[0] = -distInf
				z[1] = distInf
			}
		}
		if k < 0 {
			continue
		}
		envIdx := 0
		for x := 0; x < w; x++ {
			for z[envIdx+1] < float64(x) {
				envIdx++
			}
			idx := rowOff + x
			if opaque[idx] || (reachable != nil && !reachable[idx]) {
				continue
			}
			sx := v[envIdx]
			sy := colSrcY[rowOff+sx]
			srcCol := in.NRGBAAt(sx, sy)
			dst.SetNRGBA(x, y, color.NRGBA{R: srcCol.R, G: srcCol.G, B: srcCol.B, A: 0})
		}
	}
	return dst
}
