package wardrobe

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
)

// SkullBounds captures canonical bare-skull cranial reference measurements (MPFB2 portrait pose).
type SkullBounds struct {
	Label      string  `json:"label"`
	CrownY     float64 `json:"crownY"`
	JawY       float64 `json:"jawY"`
	EyeY       float64 `json:"eyeY"`
	HeadH      float64 `json:"headH"`
	SkullScale float64 `json:"skullScale"`
	SkullCx    float64 `json:"skullCx"`
	SkullHalfX float64 `json:"skullHalfX"`
	SkullBackZ float64 `json:"skullBackZ"`
	SkullFront float64 `json:"skullFrontZ"`
	SkullForeZ float64 `json:"skullForeZ"`
	SkullHalfZ float64 `json:"skullHalfZ"`
	SkullCz    float64 `json:"skullCz"`
}

// Canonical MPFB2 bare-skull references (measured from `measureSkullBounds` on medium-LOD portrait pose).
var CanonicalReferenceSkulls = []SkullBounds{
	{
		Label: "male", CrownY: 1.76972, JawY: 1.55083, EyeY: 1.65498, HeadH: 0.21889,
		SkullScale: 0.96852, SkullCx: 0, SkullHalfX: 0.08406,
		SkullBackZ: -0.18572, SkullFront: 0.01531, SkullForeZ: 0.01363, SkullHalfZ: 0.10051, SkullCz: -0.08521,
	},
	{
		Label: "female", CrownY: 1.65295, JawY: 1.43930, EyeY: 1.53850, HeadH: 0.21365,
		SkullScale: 0.94534, SkullCx: 0, SkullHalfX: 0.08324,
		SkullBackZ: -0.16816, SkullFront: 0.02324, SkullForeZ: 0.02032, SkullHalfZ: 0.09570, SkullCz: -0.07246,
	},
}

// WigFitSuggestion holds an auto-computed scaleMult/offsetM nudge to pull a flagged wig back into human skull bounds.
type WigFitSuggestion struct {
	ScaleMult [3]float64 `json:"scaleMult"`
	OffsetM   [3]float64 `json:"offsetM"`
}

// WigFitMetrics holds the 4 cranial-envelope metrics measured on a single reference skull.
type WigFitMetrics struct {
	Skull          string            `json:"skull"`
	OK             bool              `json:"ok"`
	ConeR          float64           `json:"coneR"`
	LiftMm         float64           `json:"liftMm"`
	DepthR         float64           `json:"depthR"`
	ForeOverhangMm float64           `json:"foreOverhangMm"`
	BackBulgeMm    float64           `json:"backBulgeMm"`
	Flags          []string          `json:"flags"`
	SuggestedFit   *WigFitSuggestion `json:"suggestedFit,omitempty"`
}

// WigAuditResult aggregates male & female cranial checks for one `hair` catalog piece.
type WigAuditResult struct {
	ID           string            `json:"id"`
	File         string            `json:"file"`
	OK           bool              `json:"ok"`
	Flags        []string          `json:"flags"`
	Male         WigFitMetrics     `json:"male"`
	Female       WigFitMetrics     `json:"female"`
	SuggestedFit *WigFitSuggestion `json:"suggestedFit,omitempty"`
}

// WigAuditSummary is the top-level report returned by `studio wardrobe audit-wigs`.
type WigAuditSummary struct {
	OK      bool             `json:"ok"`
	Dir     string           `json:"dir"`
	Total   int              `json:"total"`
	Passed  int              `json:"passed"`
	Flagged int              `json:"flagged"`
	Results []WigAuditResult `json:"results"`
}

type pieceFitMeta struct {
	Fit struct {
		SourceSide string     `json:"sourceSide"`
		RotDeg     [3]float64 `json:"rotDeg"`
		ScaleMult  []float64  `json:"scaleMult"`
		OffsetM    []float64  `json:"offsetM"`
	} `json:"fit"`
}

func eulerXYZMat(rotDeg [3]float64) [9]float64 {
	rx := rotDeg[0] * math.Pi / 180.0
	ry := rotDeg[1] * math.Pi / 180.0
	rz := rotDeg[2] * math.Pi / 180.0
	cx, sx := math.Cos(rx), math.Sin(rx)
	cy, sy := math.Cos(ry), math.Sin(ry)
	cz, sz := math.Cos(rz), math.Sin(rz)
	// Rz * Ry * Rx (matches Three.js Euler XYZ and fit_wardrobe.py euler_xyz)
	return [9]float64{
		cz * cy, cz*sy*sx - sz*cx, cz*sy*cx + sz*sx,
		sz * cy, sz*sy*sx + cz*cx, sz*sy*cx - cz*sx,
		-sy, cy * sx, cy * cx,
	}
}

func fitHairPositions(rawPos []float32, meta pieceFitMeta, sk SkullBounds) [][3]float64 {
	n := len(rawPos) / 3
	if n == 0 {
		return nil
	}
	// Compute raw AABB center before rotation (mirrors buildFittedBoxGeoms in parahuman-wardrobe.ts)
	minX, minY, minZ := math.Inf(1), math.Inf(1), math.Inf(1)
	maxX, maxY, maxZ := math.Inf(-1), math.Inf(-1), math.Inf(-1)
	for i := 0; i < n; i++ {
		x, y, z := float64(rawPos[i*3]), float64(rawPos[i*3+1]), float64(rawPos[i*3+2])
		if x < minX { minX = x }
		if x > maxX { maxX = x }
		if y < minY { minY = y }
		if y > maxY { maxY = y }
		if z < minZ { minZ = z }
		if z > maxZ { maxZ = z }
	}
	cx, cy, cz := 0.5*(minX+maxX), 0.5*(minY+maxY), 0.5*(minZ+maxZ)
	R := eulerXYZMat(meta.Fit.RotDeg)
	flipX := meta.Fit.SourceSide == "R" || meta.Fit.SourceSide == "r"

	pts := make([][3]float64, n)
	pMinX, pMinY, pMinZ := math.Inf(1), math.Inf(1), math.Inf(1)
	pMaxX, pMaxY, pMaxZ := math.Inf(-1), math.Inf(-1), math.Inf(-1)
	for i := 0; i < n; i++ {
		dx := float64(rawPos[i*3]) - cx
		dy := float64(rawPos[i*3+1]) - cy
		dz := float64(rawPos[i*3+2]) - cz
		rx := R[0]*dx + R[1]*dy + R[2]*dz
		ry := R[3]*dx + R[4]*dy + R[5]*dz
		rz := R[6]*dx + R[7]*dy + R[8]*dz
		if flipX {
			rx = -rx
		}
		pts[i] = [3]float64{rx, ry, rz}
		if rx < pMinX { pMinX = rx }
		if rx > pMaxX { pMaxX = rx }
		if ry < pMinY { pMinY = ry }
		if ry > pMaxY { pMaxY = ry }
		if rz < pMinZ { pMinZ = rz }
		if rz > pMaxZ { pMaxZ = rz }
	}

	// Target box matches `slot === 'hair'` in parahuman-wardrobe.ts
	tMinX, tMaxX := sk.SkullCx-sk.SkullHalfX*1.33, sk.SkullCx+sk.SkullHalfX*1.33
	tMinY, tMaxY := sk.JawY-0.145*sk.HeadH, sk.CrownY+0.012*sk.HeadH
	tMinZ, tMaxZ := sk.SkullBackZ-0.36*sk.SkullHalfZ, sk.SkullFront+0.10*sk.SkullHalfZ

	sm := [3]float64{1.05, 1.05, 1.05}
	for k := 0; k < 3 && k < len(meta.Fit.ScaleMult); k++ {
		sm[k] = meta.Fit.ScaleMult[k]
	}
	off := [3]float64{0, 0, 0}
	for k := 0; k < 3 && k < len(meta.Fit.OffsetM); k++ {
		off[k] = meta.Fit.OffsetM[k] * sk.SkullScale
	}

	sx := ((tMaxX - tMinX) * sm[0]) / math.Max(pMaxX-pMinX, 1e-4)
	sy := ((tMaxY - tMinY) * sm[1]) / math.Max(pMaxY-pMinY, 1e-4)
	sz := ((tMaxZ - tMinZ) * sm[2]) / math.Max(pMaxZ-pMinZ, 1e-4)

	pCx := 0.5 * (pMinX + pMaxX) * sx
	pCy := 0.5 * (pMinY + pMaxY) * sy
	pCz := 0.5 * (pMinZ + pMaxZ) * sz
	tCx := 0.5 * (tMinX + tMaxX)
	tCy := 0.5 * (tMinY + tMaxY)
	tCz := 0.5 * (tMinZ + tMaxZ)

	for i := range pts {
		pts[i][0] = pts[i][0]*sx + (tCx - pCx) + off[0]
		pts[i][1] = pts[i][1]*sy + (tCy - pCy) + off[1]
		pts[i][2] = pts[i][2]*sz + (tCz - pCz) + off[2]
	}
	return pts
}

func roundN(v float64, pow float64) float64 {
	return math.Round(v*pow) / pow
}

// EvaluateWigOnSkull measures the 4 cranial-envelope metrics on a fitted hair mesh.
func EvaluateWigOnSkull(rawPos []float32, meta pieceFitMeta, sk SkullBounds) WigFitMetrics {
	pts := fitHairPositions(rawPos, meta, sk)
	if len(pts) == 0 {
		return WigFitMetrics{Skull: sk.Label, OK: true, Flags: []string{}}
	}
	// Measure cranial depth strictly in the upper cranial band (above the top of the ears / brow line)
	// using robust 2nd/98th percentiles so low ponytails, nape hair, and single stray wisps don't skew depthR.
	cranY := sk.EyeY + 0.015*sk.SkullScale
	wigMaxY, wigMinY := math.Inf(-1), math.Inf(1)
	cranZs := make([]float64, 0, len(pts)/2)
	foreZs := make([]float64, 0, len(pts)/4)

	for _, p := range pts {
		y, z := p[1], p[2]
		if y > wigMaxY { wigMaxY = y }
		if y < wigMinY { wigMinY = y }
		if y >= cranY {
			cranZs = append(cranZs, z)
			if z > sk.SkullCz {
				foreZs = append(foreZs, z)
			}
		}
	}
	cranMinZ := sk.SkullBackZ - 0.014*sk.SkullScale
	cranMaxZ := sk.SkullFront + 0.010*sk.SkullScale
	if len(cranZs) >= 12 {
		sort.Float64s(cranZs)
		lo := int(math.Floor(float64(len(cranZs)) * 0.02))
		hi := int(math.Floor(float64(len(cranZs)) * 0.98))
		if hi >= len(cranZs) {
			hi = len(cranZs) - 1
		}
		cranMinZ = cranZs[lo]
		cranMaxZ = cranZs[hi]
	}
	p98ForeZ := cranMaxZ
	if len(foreZs) >= 6 {
		sort.Float64s(foreZs)
		idx := int(math.Floor(float64(len(foreZs)) * 0.98))
		if idx >= len(foreZs) {
			idx = len(foreZs) - 1
		}
		p98ForeZ = foreZs[idx]
	}

	skullDepthZ := math.Max(0.14, 2*sk.SkullHalfZ)
	coneR := (wigMaxY - sk.JawY) / math.Max(sk.HeadH, 0.12)
	liftMm := (wigMaxY - sk.CrownY) * 1000.0
	depthR := (cranMaxZ - cranMinZ) / skullDepthZ
	foreOverhangMm := (p98ForeZ - sk.SkullForeZ) * 1000.0
	backBulgeMm := (sk.SkullBackZ - cranMinZ) * 1000.0

	flags := []string{}
	if coneR > 1.15 || liftMm > 36.0 {
		flags = append(flags, "conehead")
	}
	if coneR < 1.015 || liftMm < 4.0 {
		flags = append(flags, "scalp-clip")
	}
	if depthR > 1.26 {
		flags = append(flags, "z-stretch")
	}
	if foreOverhangMm > 22.0 {
		flags = append(flags, "visor-overhang")
	}
	if foreOverhangMm < -4.0 {
		flags = append(flags, "forehead-clip")
	}
	if backBulgeMm > 42.0 {
		flags = append(flags, "back-bulge")
	}

	var sug *WigFitSuggestion
	if len(flags) > 0 {
		sx, sy, sz := 1.05, 1.05, 1.05
		if len(meta.Fit.ScaleMult) >= 3 {
			sx, sy, sz = meta.Fit.ScaleMult[0], meta.Fit.ScaleMult[1], meta.Fit.ScaleMult[2]
		}
		ox, oy, oz := 0.0, 0.0, 0.0
		if len(meta.Fit.OffsetM) >= 3 {
			ox, oy, oz = meta.Fit.OffsetM[0], meta.Fit.OffsetM[1], meta.Fit.OffsetM[2]
		}
		wigSpanY := math.Max(wigMaxY-wigMinY, 0.16)
		if coneR > 1.15 || liftMm > 36.0 {
			excessM := (liftMm / 1000.0) - 0.015
			if sy > 1.12 {
				shrink := math.Max(0.72, 1.0-(excessM*1.4)/wigSpanY)
				sy = math.Max(0.92, sy*shrink)
				oy -= (excessM * 0.35) / sk.SkullScale
			} else {
				oy -= excessM / sk.SkullScale
			}
		} else if coneR < 1.015 || liftMm < 4.0 {
			oy += (0.014 - liftMm/1000.0) / sk.SkullScale
		}

		cranSpanZ := math.Max(cranMaxZ-cranMinZ, 0.12)
		if depthR > 1.26 || (foreOverhangMm > 22.0 && backBulgeMm > 24.0) {
			targetDepthZ := skullDepthZ * 1.14
			zFactor := math.Max(0.65, math.Min(1.0, targetDepthZ/cranSpanZ))
			sz = math.Max(0.82, sz*zFactor)
			scaledForeDeltaM := (p98ForeZ - sk.SkullCz) * (1.0 - zFactor)
			remForeMm := foreOverhangMm - scaledForeDeltaM*1000.0
			if remForeMm > 14.0 || remForeMm < 4.0 {
				oz += ((10.0 - remForeMm) / 1000.0) / sk.SkullScale
			}
		} else if foreOverhangMm > 22.0 {
			excessForeM := (foreOverhangMm - 10.0) / 1000.0
			if backBulgeMm > 20.0 {
				zFactor := math.Max(0.75, 1.0-excessForeM/cranSpanZ)
				sz = math.Max(0.85, sz*zFactor)
			}
			oz -= (excessForeM * 0.65) / sk.SkullScale
		} else if foreOverhangMm < -4.0 {
			deficitM := (8.0 - foreOverhangMm) / 1000.0
			oz += deficitM / sk.SkullScale
		} else if backBulgeMm > 42.0 {
			excessBackM := (backBulgeMm - 22.0) / 1000.0
			zFactor := math.Max(0.75, 1.0-excessBackM/cranSpanZ)
			sz = math.Max(0.85, sz*zFactor)
			oz += (excessBackM * 0.40) / sk.SkullScale
		}
		sug = &WigFitSuggestion{
			ScaleMult: [3]float64{roundN(sx, 1000), roundN(sy, 1000), roundN(sz, 1000)},
			OffsetM:   [3]float64{roundN(ox, 10000), roundN(oy, 10000), roundN(oz, 10000)},
		}
	}

	return WigFitMetrics{
		Skull:          sk.Label,
		OK:             len(flags) == 0,
		ConeR:          roundN(coneR, 1000),
		LiftMm:         roundN(liftMm, 10),
		DepthR:         roundN(depthR, 1000),
		ForeOverhangMm: roundN(foreOverhangMm, 10),
		BackBulgeMm:    roundN(backBulgeMm, 10),
		Flags:          flags,
		SuggestedFit:   sug,
	}
}

// AuditWigPiece evaluates a single `hair` wardrobe piece against canonical male & female skulls.
func AuditWigPiece(wardrobeDir, id string) (*WigAuditResult, error) {
	glbPath := filepath.Join(wardrobeDir, "hair", id+".glb")
	metaPath := filepath.Join(wardrobeDir, "hair", id+".json")
	mesh, err := glb.ReadMeshFile(glbPath)
	if err != nil {
		return nil, fmt.Errorf("read wig glb %s: %w", glbPath, err)
	}
	var meta pieceFitMeta
	if raw, err := os.ReadFile(metaPath); err == nil {
		_ = json.Unmarshal(raw, &meta)
	}
	male := EvaluateWigOnSkull(mesh.Positions, meta, CanonicalReferenceSkulls[0])
	female := EvaluateWigOnSkull(mesh.Positions, meta, CanonicalReferenceSkulls[1])

	flagSet := map[string]bool{}
	flags := []string{}
	for _, f := range append(append([]string{}, male.Flags...), female.Flags...) {
		if !flagSet[f] {
			flagSet[f] = true
			flags = append(flags, f)
		}
	}
	sort.Strings(flags)

	var sug *WigFitSuggestion
	if len(flags) > 0 {
		switch {
		case male.SuggestedFit != nil && female.SuggestedFit != nil:
			sug = &WigFitSuggestion{
				ScaleMult: [3]float64{
					roundN(0.5*(male.SuggestedFit.ScaleMult[0]+female.SuggestedFit.ScaleMult[0]), 1000),
					roundN(0.5*(male.SuggestedFit.ScaleMult[1]+female.SuggestedFit.ScaleMult[1]), 1000),
					roundN(0.5*(male.SuggestedFit.ScaleMult[2]+female.SuggestedFit.ScaleMult[2]), 1000),
				},
				OffsetM: [3]float64{
					roundN(0.5*(male.SuggestedFit.OffsetM[0]+female.SuggestedFit.OffsetM[0]), 10000),
					roundN(0.5*(male.SuggestedFit.OffsetM[1]+female.SuggestedFit.OffsetM[1]), 10000),
					roundN(0.5*(male.SuggestedFit.OffsetM[2]+female.SuggestedFit.OffsetM[2]), 10000),
				},
			}
		case male.SuggestedFit != nil:
			sug = male.SuggestedFit
		case female.SuggestedFit != nil:
			sug = female.SuggestedFit
		}
	}

	return &WigAuditResult{
		ID:           id,
		File:         filepath.ToSlash(filepath.Join("hair", id+".glb")),
		OK:           len(flags) == 0,
		Flags:        flags,
		Male:         male,
		Female:       female,
		SuggestedFit: sug,
	}, nil
}

// AuditWigs scans all `hair/*.glb` pieces in wardrobeDir (or a single id when filterID != "").
func AuditWigs(wardrobeDir, filterID string) (*WigAuditSummary, error) {
	hairDir := filepath.Join(wardrobeDir, "hair")
	entries, err := os.ReadDir(hairDir)
	if err != nil {
		return nil, fmt.Errorf("read hair dir %s: %w", hairDir, err)
	}
	ids := []string{}
	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".glb" {
			continue
		}
		id := e.Name()[:len(e.Name())-4]
		if filterID != "" && id != filterID {
			continue
		}
		ids = append(ids, id)
	}
	sort.Strings(ids)
	if filterID != "" && len(ids) == 0 {
		return nil, fmt.Errorf("wig %q not found in %s", filterID, hairDir)
	}

	summary := &WigAuditSummary{
		OK:      true,
		Dir:     wardrobeDir,
		Total:   len(ids),
		Results: make([]WigAuditResult, 0, len(ids)),
	}
	for _, id := range ids {
		res, err := AuditWigPiece(wardrobeDir, id)
		if err != nil {
			return nil, err
		}
		if res.OK {
			summary.Passed++
		} else {
			summary.Flagged++
			summary.OK = false
		}
		summary.Results = append(summary.Results, *res)
	}
	return summary, nil
}
