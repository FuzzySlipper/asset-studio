package voxelkit

import (
	"fmt"
	"math"
	"strconv"
	"strings"
)

// SynthReliefOptions configures procedural half-cube SurfaceRelief synthesis.
type SynthReliefOptions struct {
	Pattern   string  // voronoi-stone|ashlar|planks|strata|chisel|plate|bark
	Width     int     // half-cubes wide (default 32)
	Height    int     // half-cubes high (default 32)
	Border    int     // pinned edge border in half-cubes (0..MaxBorder)
	HasBorder bool    // true when caller explicitly supplied Border
	Wear      float64 // edge chipping [0..1]
	SeamWidth float64 // seam thickness/density multiplier (default 1.0)
	Seed      int64   // deterministic seed (default 1)
}

// SynthReliefReport summarizes metrics and validation diagnostics for a synthesized relief.
type SynthReliefReport struct {
	Pattern         string   `json:"pattern"`
	Width           int      `json:"width"`
	Height          int      `json:"height"`
	CutCells        int      `json:"cutCells"`
	TotalCells      int      `json:"totalCells"`
	CutRatio        float64  `json:"cutRatio"`
	Seed            int64    `json:"seed"`
	ContinuousSeams bool     `json:"continuousSeams"`
	Warnings        []string `json:"warnings"`
}

// ParseReliefSize parses WxH (or single square W) in half-cubes.
func ParseReliefSize(spec string) (int, int, error) {
	spec = strings.TrimSpace(strings.ToLower(spec))
	if spec == "" {
		return 32, 32, nil
	}
	if !strings.Contains(spec, "x") {
		n, err := strconv.Atoi(spec)
		if err != nil || n < 4 || n > MaxPicture {
			return 0, 0, fmt.Errorf("size must be between 4 and %d (or WxH), got %q", MaxPicture, spec)
		}
		return n, n, nil
	}
	parts := strings.Split(spec, "x")
	if len(parts) != 2 {
		return 0, 0, fmt.Errorf("size must be WxH (e.g. 32x32), got %q", spec)
	}
	w, err1 := strconv.Atoi(strings.TrimSpace(parts[0]))
	h, err2 := strconv.Atoi(strings.TrimSpace(parts[1]))
	if err1 != nil || err2 != nil || w < 4 || h < 4 || w > MaxPicture || h > MaxPicture {
		return 0, 0, fmt.Errorf("size dimensions must be 4..%d, got %q", MaxPicture, spec)
	}
	return w, h, nil
}

// SynthRelief generates a deterministic, seamlessly tiling half-cube SurfaceRelief across
// core architectural and natural patterns.
func SynthRelief(opts SynthReliefOptions) (Relief, SynthReliefReport, error) {
	pattern := strings.ToLower(strings.TrimSpace(opts.Pattern))
	if pattern == "" {
		pattern = "voronoi-stone"
	}
	if pattern == "stone" || pattern == "cobble" || pattern == "fieldstone" {
		pattern = "voronoi-stone"
	}
	w := opts.Width
	h := opts.Height
	if w <= 0 {
		w = 32
	}
	if h <= 0 {
		h = 32
	}
	if w < 4 || h < 4 || w > MaxPicture || h > MaxPicture {
		return Relief{}, SynthReliefReport{}, fmt.Errorf("size must be 4..%d, got %dx%d", MaxPicture, w, h)
	}
	border := opts.Border
	if !opts.HasBorder && pattern == "plate" {
		border = min(2, max(1, (min(w, h)-1)/4))
	}
	if border < 0 || border > MaxBorder {
		return Relief{}, SynthReliefReport{}, fmt.Errorf("border must be 0..%d, got %d", MaxBorder, border)
	}
	if opts.Wear < 0 || opts.Wear > 1 {
		return Relief{}, SynthReliefReport{}, fmt.Errorf("wear must be 0..1, got %g", opts.Wear)
	}
	seamWidth := opts.SeamWidth
	if seamWidth <= 0 {
		seamWidth = 1.0
	}
	if seamWidth > 4.0 {
		seamWidth = 4.0
	}
	seed := opts.Seed
	if seed == 0 {
		seed = 1
	}

	grid := make([]bool, w*h) // true = cut ('.'), false = stands ('#')
	continuous := false

	switch pattern {
	case "voronoi-stone":
		synthVoronoiStone(grid, w, h, seamWidth, uint64(seed))
		continuous = true
	case "ashlar":
		synthAshlar(grid, w, h, seamWidth, uint64(seed))
		continuous = true
	case "planks":
		synthPlanks(grid, w, h, seamWidth, uint64(seed))
		continuous = true
	case "strata":
		synthStrata(grid, w, h, seamWidth, uint64(seed))
	case "chisel":
		synthChisel(grid, w, h, seamWidth, uint64(seed))
	case "plate":
		synthPlate(grid, w, h, border, seamWidth)
	case "bark":
		synthBark(grid, w, h, seamWidth, uint64(seed))
	default:
		return Relief{}, SynthReliefReport{}, fmt.Errorf("unknown pattern %q (expected voronoi-stone|ashlar|planks|strata|chisel|plate|bark)", pattern)
	}

	rows := make([]string, h)
	cutCells := 0
	for y := 0; y < h; y++ {
		line := make([]byte, w)
		for x := 0; x < w; x++ {
			if grid[y*w+x] {
				line[x] = '.'
				cutCells++
			} else {
				line[x] = '#'
			}
		}
		rows[y] = string(line)
	}
	relief := Relief{
		Picture: rows,
		Border:  border,
		Wear:    opts.Wear,
	}
	rep := SynthReliefReport{
		Pattern:         pattern,
		Width:           w,
		Height:          h,
		CutCells:        cutCells,
		TotalCells:      w * h,
		CutRatio:        math.Round((float64(cutCells)/float64(w*h))*10000) / 10000,
		Seed:            seed,
		ContinuousSeams: continuous,
		Warnings:        relief.Warnings(),
	}
	return relief, rep, nil
}

func reliefHash(x, y, px, py int, seed uint64) float64 {
	mod := func(a, m int) uint64 {
		r := a % m
		if r < 0 {
			r += m
		}
		return uint64(r)
	}
	ux := mod(x, max(1, px))
	uy := mod(y, max(1, py))
	h := ux*0x9e3779b185ebca87 ^ uy*0xc2b2ae3d27d4eb4f ^ seed*0x165667b19e3779f9
	h ^= h >> 30
	h *= 0xbf58476d1ce4e5b9
	h ^= h >> 27
	h *= 0x94d049bb133111eb
	h ^= h >> 31
	return float64(h>>11) / float64(uint64(1)<<53)
}

func reliefPeriodicNoiseXY(u, v float64, fx, fy int, seed uint64) float64 {
	fx = max(1, fx)
	fy = max(1, fy)
	px := u * float64(fx)
	py := v * float64(fy)
	ix := int(math.Floor(px))
	iy := int(math.Floor(py))
	tx := px - float64(ix)
	ty := py - float64(iy)
	sx := tx * tx * (3 - 2*tx)
	sy := ty * ty * (3 - 2*ty)

	c00 := reliefHash(ix, iy, fx, fy, seed)
	c10 := reliefHash(ix+1, iy, fx, fy, seed)
	c01 := reliefHash(ix, iy+1, fx, fy, seed)
	c11 := reliefHash(ix+1, iy+1, fx, fy, seed)
	top := c00 + (c10-c00)*sx
	bot := c01 + (c11-c01)*sx
	return top + (bot-top)*sy
}

// synthVoronoiStone synthesizes seamless toroidal fieldstone cobbles with guaranteed 4-connected
// mortar seams and zero 0-width diagonal stone merges across any cell or tile boundary.
func synthVoronoiStone(grid []bool, w, h int, seamWidth float64, seed uint64) {
	// Target cobble diameter ~8..10 half-cubes so stones stay solid and readable.
	nx := max(2, int(math.Round(float64(w)/9.0)))
	ny := max(2, int(math.Round(float64(h)/8.0)))
	type site struct{ x, y float64 }
	sites := make([]site, 0, nx*ny)
	cellW := float64(w) / float64(nx)
	cellH := float64(h) / float64(ny)
	for sy := 0; sy < ny; sy++ {
		for sx := 0; sx < nx; sx++ {
			// Jitter within [0.22..0.78] of cell so stones stay balanced and never collapse.
			jx := 0.22 + 0.56*reliefHash(sx, sy, nx, ny, seed+11)
			jy := 0.22 + 0.56*reliefHash(sx, sy, nx, ny, seed+29)
			sites = append(sites, site{
				x: (float64(sx) + jx) * cellW,
				y: (float64(sy) + jy) * cellH,
			})
		}
	}

	owner := make([]int, w*h)
	margin := make([]float64, w*h)
	fw, fh := float64(w), float64(h)
	for y := 0; y < h; y++ {
		py := float64(y) + 0.5
		for x := 0; x < w; x++ {
			px := float64(x) + 0.5
			best1, best2 := math.MaxFloat64, math.MaxFloat64
			bestID := 0
			for id, s := range sites {
				dx := math.Abs(px - s.x)
				if dx > fw*0.5 {
					dx = fw - dx
				}
				dy := math.Abs(py - s.y)
				if dy > fh*0.5 {
					dy = fh - dy
				}
				// Slight horizontal elongation gives authentic coursed medieval fieldstones.
				d := math.Hypot(dx*0.92, dy*1.08)
				if d < best1 {
					best2 = best1
					best1 = d
					bestID = id
				} else if d < best2 {
					best2 = d
				}
			}
			owner[y*w+x] = bestID
			margin[y*w+x] = best2 - best1
		}
	}

	// Cut every forward cell-boundary pixel including the diagonal forward corner (x+1, y+1)
	// so every stone is strictly 8-separated and mortar seams are 100% continuous with zero
	// diagonal pinch breaks across both interior and toroidal tile edges.
	extraBand := math.Max(0, seamWidth-1.0) * 0.75
	for y := 0; y < h; y++ {
		yn := (y + 1) % h
		for x := 0; x < w; x++ {
			xn := (x + 1) % w
			id := owner[y*w+x]
			boundary := owner[y*w+xn] != id || owner[yn*w+x] != id || owner[yn*w+xn] != id
			if boundary || (extraBand > 0 && margin[y*w+x] < extraBand) {
				grid[y*w+x] = true
			}
		}
	}
	sealDiagonalPinches(grid, w, h)
}

// sealDiagonalPinches closes any remaining 2x2 diagonal seam pinches (#./.# or .#/#.)
// so every mortar seam is strictly 4-connected with zero corner merges across both axes.
func sealDiagonalPinches(grid []bool, w, h int) {
	for pass := 0; pass < 4; pass++ {
		changed := false
		for y := 0; y < h; y++ {
			yn := (y + 1) % h
			for x := 0; x < w; x++ {
				xn := (x + 1) % w
				a := grid[y*w+x]
				b := grid[y*w+xn]
				c := grid[yn*w+x]
				d := grid[yn*w+xn]
				if a && d && !b && !c {
					grid[y*w+xn] = true
					changed = true
				} else if !a && !d && b && c {
					grid[y*w+x] = true
					changed = true
				}
			}
		}
		if !changed {
			break
		}
	}
}

// synthAshlar synthesizes seamlessly tiling dressed ashlar / voussoir courses with continuous
// bed joints and running-bond staggered head joints.
func synthAshlar(grid []bool, w, h int, seamWidth float64, seed uint64) {
	courses := max(2, h/8)
	if courses%2 == 1 {
		courses++
	}
	if h/courses < 3 {
		courses = max(2, (h/3)&^1)
	}
	if courses < 2 {
		courses = 2
	}
	cols := max(2, w/10)
	if w/cols < 4 {
		cols = max(2, w/4)
	}
	seamPx := max(1, int(math.Round(seamWidth)))
	if seamPx > max(1, h/courses-2) {
		seamPx = max(1, h/courses-2)
	}

	for course := 0; course < courses; course++ {
		courseStart := (course * h) / courses
		courseEnd := ((course + 1) * h) / courses
		// Alternate running-bond half-block stagger on odd courses, with tiny seeded jitter.
		blockW := float64(w) / float64(cols)
		stagger := 0.0
		if course%2 == 1 {
			stagger = blockW * 0.5
		}
		jitter := (reliefHash(course, 0, courses, 1, seed+19) - 0.5) * math.Min(2.0, blockW*0.12)
		for y := courseStart; y < courseEnd; y++ {
			isBedJoint := (y - courseStart) < seamPx
			for x := 0; x < w; x++ {
				if isBedJoint {
					grid[y*w+x] = true
					continue
				}
				// Check head-joint proximity wrapped cleanly modulo w.
				isHead := false
				for c := 0; c < cols; c++ {
					jointX := int(math.Round(float64(c)*blockW+stagger+jitter)) % w
					if jointX < 0 {
						jointX += w
					}
					dx := (x - jointX + w) % w
					if dx < seamPx {
						isHead = true
						break
					}
				}
				if isHead {
					grid[y*w+x] = true
				}
			}
		}
	}
}

// synthPlanks synthesizes seamlessly tiling horizontal timber/oak planks with continuous grooves,
// staggered butt-joints, and subtle grain cuts.
func synthPlanks(grid []bool, w, h int, seamWidth float64, seed uint64) {
	planks := max(2, h/6)
	if planks%2 == 1 {
		planks++
	}
	if h/planks < 3 {
		planks = max(2, (h/3)&^1)
	}
	if planks < 2 {
		planks = 2
	}
	seamPx := max(1, min(2, int(math.Round(seamWidth))))
	if seamPx > max(1, h/planks-2) {
		seamPx = 1
	}

	for pIdx := 0; pIdx < planks; pIdx++ {
		pStart := (pIdx * h) / planks
		pNext := ((pIdx + 1) * h) / planks
		plankH := pNext - pStart
		buttX := int(math.Floor(reliefHash(pIdx, 1, planks, 2, seed+7) * float64(w)))
		dashStart := int(math.Floor(reliefHash(pIdx, 3, planks, 4, seed+41) * float64(w)))
		for y := pStart; y < pNext; y++ {
			localY := y - pStart
			for x := 0; x < w; x++ {
				if localY < seamPx {
					grid[y*w+x] = true
					continue
				}
				if (x-buttX+w)%w < seamPx {
					grid[y*w+x] = true
					continue
				}
				// Occasional short horizontal grain dashes near the mid-line of wide planks.
				if plankH >= 5 && localY == plankH/2 && w >= 12 {
					d := (x - dashStart + w) % w
					if d < max(2, w/6) && (x-buttX+w)%w > 2 && (buttX-x+w)%w > 2 {
						grid[y*w+x] = true
					}
				}
			}
		}
	}
}

// synthStrata synthesizes wavy horizontal sedimentary rock strata with exact toroidal wrap.
func synthStrata(grid []bool, w, h int, seamWidth float64, seed uint64) {
	bands := max(2, h/7)
	bandH := float64(h) / float64(bands)
	amp := math.Min(bandH*0.24, 2.2)
	phase1 := reliefHash(1, 0, 4, 1, seed+3) * 2 * math.Pi
	phase2 := reliefHash(2, 0, 4, 1, seed+17) * 2 * math.Pi
	thresh := math.Min(bandH*0.32, 0.75*seamWidth)

	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			u := float64(x) / float64(w)
			wave := amp * (0.65*math.Sin(2*math.Pi*u+phase1) + 0.35*math.Sin(4*math.Pi*u+phase2))
			fy := math.Mod(float64(y)+wave+float64(h)*4, bandH)
			if fy < thresh {
				grid[y*w+x] = true
			}
		}
	}
}

// synthChisel synthesizes crisp diagonal dressed-stone chisel tooling strokes that tile seamlessly
// on the exact torus Z_w x Z_h (zero phase jump at tile boundaries for any requested width and height).
func synthChisel(grid []bool, w, h int, seamWidth float64, seed uint64) {
	targetPitch := max(4, int(math.Round(6.0/math.Sqrt(seamWidth))))
	// Exact integer diagonal cycles across w and h guarantee (A*x + B*y) mod (w*h) wraps with zero phase drift.
	nx := max(1, int(math.Round(float64(w)/float64(targetPitch))))
	ny := max(1, int(math.Round(float64(h)/float64(targetPitch))))
	period := w * h
	a := nx * h
	b := ny * w
	seamPx := max(1, min(2, int(math.Round(seamWidth))))
	diagBand := min(period/2, seamPx*max(a, b))

	// Exact periodic perpendicular break mask along each diagonal stroke (~8 cells per stroke+gap cycle).
	segLen := max(6, targetPitch+2)
	mx := max(1, int(math.Round(float64(w)/float64(2*segLen))))
	my := max(1, int(math.Round(float64(h)/float64(2*segLen))))
	pa := mx * h
	pb := my * w
	phaseD := int(math.Floor(reliefHash(0, 1, 3, 2, seed+11) * float64(period)))
	phaseP := int(math.Floor(reliefHash(1, 0, 3, 2, seed+23) * float64(period)))
	kx := max(1, w/16)
	ky := max(1, h/16)
	phiW := reliefHash(2, 1, 3, 2, seed+41) * 2 * math.Pi

	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			diag := (a*x + b*y + phaseD) % period
			if diag < diagBand {
				perp := ((pa*x - pb*y + phaseP) % period + period) % period
				wobble := 0.5 + 0.5*math.Sin(2*math.Pi*(float64(kx*x)/float64(w)+float64(ky*y)/float64(h))+phiW)
				thresh := int(float64(period) * (0.48 + 0.24*wobble))
				if perp < thresh {
					grid[y*w+x] = true
				}
			}
		}
	}
}

// synthPlate synthesizes a bordered architectural panel plate with a clean raised outer rim
// and recessed inner detail groove.
func synthPlate(grid []bool, w, h, border int, seamWidth float64) {
	eff := border
	if eff < 1 {
		eff = 1
	}
	maxB := max(1, (min(w, h)-3)/2)
	if eff > maxB {
		eff = maxB
	}
	groove := max(1, min(2, int(math.Round(seamWidth))))
	// Place recessed channel inside the outer rim so border stands proud cleanly.
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			dx := min(x, w-1-x)
			dy := min(y, h-1-y)
			d := min(dx, dy)
			// Only cut the recessed seam channel right inside the rim (not on the rim itself),
			// leaving corners & interior panel solid, plus subtle corner rivet dots on larger plates.
			if d >= eff && d < eff+groove {
				// Leave small raised corner tabs so the channel reads as a beveled architectural panel
				// rather than a full cut ring when inspected on wide patches.
				inCornerTab := dx < eff+groove && dy < eff+groove
				if !inCornerTab {
					grid[y*w+x] = true
				}
			}
		}
	}
}

// synthBark synthesizes anisotropic vertical fibrous tree bark fissures with independent integer
// X/Y periodic noise frequencies so both axes wrap seamlessly.
func synthBark(grid []bool, w, h int, seamWidth float64, seed uint64) {
	fx := max(4, w/4)
	fy := max(2, h/10)
	fxFine := max(6, w/2)
	fyFine := max(2, h/6)
	// Threshold calibrated for ~22..32% cut ratio at seamWidth=1.0.
	cutoff := math.Max(0.18, math.Min(0.42, 0.28+0.08*(seamWidth-1.0)))
	for y := 0; y < h; y++ {
		v := (float64(y) + 0.5) / float64(h)
		for x := 0; x < w; x++ {
			u := (float64(x) + 0.5) / float64(w)
			n1 := reliefPeriodicNoiseXY(u, v, fx, fy, seed+7)
			n2 := reliefPeriodicNoiseXY(u, v, fxFine, fyFine, seed+31)
			val := 0.72*n1 + 0.28*n2
			if val < cutoff {
				grid[y*w+x] = true
			}
		}
	}
}
