package voxelkit

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"unicode/utf8"
)

// ScaleKitOptions configures multi-resolution resampling of a voxel_kit.
type ScaleKitOptions struct {
	ToResolution         int
	NewID                string
	PreserveConnectivity bool
}

// ScaleKitReport summarizes what ScaleKit resampled and any connectivity bridges added.
type ScaleKitReport struct {
	SourceID         string  `json:"sourceId"`
	TargetID         string  `json:"targetId"`
	SourceResolution int     `json:"sourceResolution"`
	TargetResolution int     `json:"targetResolution"`
	Scale            float64 `json:"scale"`
	PiecesScaled     int     `json:"piecesScaled"`
	StylesScaled     int     `json:"stylesScaled"`
	BridgedVoxels    int     `json:"bridgedVoxels"`
}

// ScaleKit cleanly resamples a voxel_kit (pieces, repeat bands, size, light/shines coordinates,
// bands[].at, panel_width) from its current resolution to opts.ToResolution while preserving
// repeat segment boundaries and 6-connectivity of slender structural elements.
func ScaleKit(doc *Document, kitDef Definition, opts ScaleKitOptions) (map[string]any, ScaleKitReport, error) {
	if opts.ToResolution < 1 {
		return nil, ScaleKitReport{}, fmt.Errorf("to-resolution must be at least 1, got %d", opts.ToResolution)
	}
	whole := doc.Whole(kitDef)
	srcRes := resolutionOf(whole)
	if srcRes < 1 {
		srcRes = DefaultResolution
	}
	srcID := text(whole["id"])
	if srcID == "" {
		srcID = kitDef.ID
	}
	dstID := strings.TrimSpace(opts.NewID)
	if dstID == "" {
		dstID = fmt.Sprintf("%s_%d", srcID, opts.ToResolution)
	}
	scale := float64(opts.ToResolution) / float64(srcRes)

	// Identify floor/ceiling tile pieces which MUST remain exact resolution x resolution.
	tilePieces := map[string]bool{}
	if styles, ok := whole["styles"].(map[string]any); ok {
		for _, sName := range names(styles) {
			style, _ := styles[sName].(map[string]any)
			for _, field := range []string{"floor", "ceiling"} {
				tilesObj, _ := style[field].(map[string]any)
				marks, _ := tilesObj["tiles"].(map[string]any)
				for _, m := range names(marks) {
					choices, _ := marks[m].([]any)
					for _, item := range choices {
						choice, _ := item.(map[string]any)
						if p := text(choice["piece"]); p != "" {
							tilePieces[p] = true
						}
					}
				}
			}
		}
	}

	out := map[string]any{
		"type":       "voxel_kit",
		"id":         dstID,
		"resolution": opts.ToResolution,
	}
	if name := text(whole["name"]); name != "" {
		out["name"] = name
	}
	if surfaces := text(whole["surfaces"]); surfaces != "" {
		out["surfaces"] = surfaces
	}
	if mats, ok := whole["materials"].(map[string]any); ok && len(mats) > 0 {
		out["materials"] = cloneJSONMap(mats)
	}
	if themes, ok := whole["themes"].(map[string]any); ok && len(themes) > 0 {
		out["themes"] = cloneJSONMap(themes)
	}

	srcPieceHeights := map[string]int{}
	dstPieceHeights := map[string]int{}
	scaledPieces := map[string]any{}
	totalBridged := 0
	if pieces, ok := whole["pieces"].(map[string]any); ok {
		for _, pName := range names(pieces) {
			spec, ok := pieces[pName].(map[string]any)
			if !ok {
				continue
			}
			srcRows, _ := stringList(spec["rows"])
			srcPieceHeights[pName] = len(srcRows)
			exactTile := tilePieces[pName]
			scaled, bridged, err := scalePieceSpec(spec, srcRes, opts.ToResolution, exactTile, opts.PreserveConnectivity)
			if err != nil {
				return nil, ScaleKitReport{}, fmt.Errorf("piece %q: %w", pName, err)
			}
			dstRows, _ := scaled["rows"].([]string)
			dstPieceHeights[pName] = len(dstRows)
			scaledPieces[pName] = scaled
			totalBridged += bridged
		}
	}
	out["pieces"] = scaledPieces

	scaledStyles := map[string]any{}
	if styles, ok := whole["styles"].(map[string]any); ok {
		for _, sName := range names(styles) {
			style, ok := styles[sName].(map[string]any)
			if !ok {
				continue
			}
			scaledStyles[sName] = scaleStyleSpec(style, scale, srcPieceHeights, dstPieceHeights)
		}
	}
	out["styles"] = scaledStyles

	rep := ScaleKitReport{
		SourceID:         srcID,
		TargetID:         dstID,
		SourceResolution: srcRes,
		TargetResolution: opts.ToResolution,
		Scale:            math.Round(scale*10000) / 10000,
		PiecesScaled:     len(scaledPieces),
		StylesScaled:     len(scaledStyles),
		BridgedVoxels:    totalBridged,
	}
	return out, rep, nil
}

func stringList(v any) ([]string, bool) {
	list, ok := v.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, len(list))
	for i, item := range list {
		s, ok := item.(string)
		if !ok {
			return nil, false
		}
		out[i] = s
	}
	return out, true
}

func pairField(m map[string]any, key string) ([2]int, bool) {
	var out [2]int
	list, ok := m[key].([]any)
	if !ok || len(list) != 2 {
		return out, false
	}
	a, ok1 := numberOf(list[0])
	b, ok2 := numberOf(list[1])
	if !ok1 || !ok2 {
		return out, false
	}
	return [2]int{int(math.Round(a)), int(math.Round(b))}, true
}

// scaleAxisSegments partitions an axis of length `srcN` (optionally with an inclusive repeating band
// [repFirst..repLast]) into destination indices of length `dstN` without bleeding across repeat boundaries.
// Returns the destination length, scaled repeat span (if any), and per-destination-index source range [lo, hi).
type axisPlan struct {
	dstN     int
	repeat   *[2]int
	srcRange [][2]int // for each dst index d, the overlapping source indices [lo, hi)
}

func planAxis(srcN int, scale float64, rep *[2]int, forceDst int) axisPlan {
	if srcN <= 0 {
		return axisPlan{}
	}
	if rep == nil {
		dstN := forceDst
		if dstN <= 0 {
			dstN = max(1, int(math.Round(float64(srcN)*scale)))
		}
		ranges := buildSegmentRanges(0, srcN, dstN)
		return axisPlan{dstN: dstN, srcRange: ranges}
	}
	preSrc := rep[0]
	midSrc := rep[1] - rep[0] + 1
	sufSrc := srcN - 1 - rep[1]

	scaleSeg := func(n int) int {
		if n <= 0 {
			return 0
		}
		return max(1, int(math.Round(float64(n)*scale)))
	}
	preDst := scaleSeg(preSrc)
	midDst := scaleSeg(midSrc)
	sufDst := scaleSeg(sufSrc)
	if forceDst > 0 {
		// Adjust middle segment to hit exact forced length (e.g. tile piece).
		midDst = max(1, forceDst-preDst-sufDst)
		if preDst+midDst+sufDst > forceDst {
			preDst = min(preDst, max(0, forceDst-1)/2)
			sufDst = min(sufDst, max(0, forceDst-1-preDst))
			midDst = max(1, forceDst-preDst-sufDst)
		}
	}
	dstN := preDst + midDst + sufDst
	dstRep := [2]int{preDst, preDst + midDst - 1}
	ranges := make([][2]int, 0, dstN)
	ranges = append(ranges, buildSegmentRanges(0, preSrc, preDst)...)
	ranges = append(ranges, buildSegmentRanges(rep[0], midSrc, midDst)...)
	ranges = append(ranges, buildSegmentRanges(rep[1]+1, sufSrc, sufDst)...)
	return axisPlan{dstN: dstN, repeat: &dstRep, srcRange: ranges}
}

func buildSegmentRanges(srcOffset, srcLen, dstLen int) [][2]int {
	if dstLen <= 0 || srcLen <= 0 {
		return nil
	}
	out := make([][2]int, dstLen)
	for d := 0; d < dstLen; d++ {
		if dstLen >= srcLen {
			// Upsampling or 1:1: pick exact source cell containing destination center.
			s := int(math.Floor((float64(d) + 0.5) * float64(srcLen) / float64(dstLen)))
			if s < 0 {
				s = 0
			}
			if s >= srcLen {
				s = srcLen - 1
			}
			out[d] = [2]int{srcOffset + s, srcOffset + s + 1}
		} else {
			// Downsampling: cover all overlapping source cells [lo, hi).
			lo := int(math.Floor(float64(d) * float64(srcLen) / float64(dstLen)))
			hi := int(math.Ceil(float64(d+1) * float64(srcLen) / float64(dstLen)))
			if lo < 0 {
				lo = 0
			}
			if hi <= lo {
				hi = lo + 1
			}
			if hi > srcLen {
				hi = srcLen
			}
			out[d] = [2]int{srcOffset + lo, srcOffset + hi}
		}
	}
	return out
}

type scaledLayer struct {
	from, to int
	surface  string
}

func scalePieceSpec(spec map[string]any, srcRes, dstRes int, exactTile, preserveConnectivity bool) (map[string]any, int, error) {
	rows, ok := stringList(spec["rows"])
	if !ok || len(rows) == 0 {
		return nil, 0, fmt.Errorf("missing rows")
	}
	legend, _ := spec["legend"].(map[string]any)
	srcH := len(rows)
	srcW := utf8.RuneCountInString(rows[0])
	if srcW == 0 {
		return nil, 0, fmt.Errorf("rows[0] is empty")
	}
	srcRunes := make([][]rune, srcH)
	for y, r := range rows {
		runes := []rune(r)
		if len(runes) != srcW {
			return nil, 0, fmt.Errorf("rows[%d]: every row of a piece must be as long as its first (%d); this one is %d", y, srcW, len(runes))
		}
		srcRunes[y] = runes
	}
	scale := float64(dstRes) / float64(srcRes)

	var repCols, repRows *[2]int
	if rep, ok := spec["repeat"].(map[string]any); ok {
		if p, ok := pairField(rep, "columns"); ok {
			if p[0] < 0 || p[1] < p[0] || p[1] >= srcW {
				return nil, 0, fmt.Errorf("repeat.columns [%d, %d] outside 0..%d", p[0], p[1], srcW-1)
			}
			repCols = &p
		}
		if p, ok := pairField(rep, "rows"); ok {
			if p[0] < 0 || p[1] < p[0] || p[1] >= srcH {
				return nil, 0, fmt.Errorf("repeat.rows [%d, %d] outside 0..%d", p[0], p[1], srcH-1)
			}
			repRows = &p
		}
	}
	forceW, forceH := 0, 0
	if exactTile {
		forceW, forceH = dstRes, dstRes
	}
	xPlan := planAxis(srcW, scale, repCols, forceW)
	yPlan := planAxis(srcH, scale, repRows, forceH)
	dstW, dstH := xPlan.dstN, yPlan.dstN

	// Parse source legend marks and scale each depth interval using monotonic boundary mapping mapZ(k)=round(k*s)
	// so adjacent depth layers [a, b) and [b, c) ALWAYS meet cleanly with zero 1-voxel rounding gap.
	mapZ := func(k int) int {
		return int(math.Round(float64(k) * scale))
	}
	srcMarks := make(map[string][]scaledLayer, len(legend))
	scaledMarks := make(map[string][]scaledLayer, len(legend))
	for _, mark := range names(legend) {
		rawLayers, _ := legend[mark].([]any)
		var orig, sc []scaledLayer
		for _, item := range rawLayers {
			layer, ok := item.(map[string]any)
			if !ok {
				continue
			}
			from, ok1 := intField(layer, "from")
			to, ok2 := intField(layer, "to")
			if !ok1 || !ok2 || from >= to {
				continue
			}
			surf, _ := layer["surface"].(string)
			orig = append(orig, scaledLayer{from: from, to: to, surface: surf})
			df, dt := mapZ(from), mapZ(to)
			// Guarantee thin 1-voxel features never vanish on downscale while preserving z=0 wall boundary.
			if dt <= df {
				if to <= 0 {
					df = dt - 1
				} else {
					dt = df + 1
				}
			}
			sc = append(sc, scaledLayer{from: df, to: dt, surface: surf})
		}
		srcMarks[mark] = orig
		scaledMarks[mark] = sc
	}

	// Detect thin 1-voxel structural marks in source (non-space cells that have <= 1 non-space neighbor
	// along X or along Y) so downscaling keeps slender brackets/mullions/bars intact rather than dropping them.
	isThinSrc := func(sx, sy int) bool {
		if srcRunes[sy][sx] == ' ' {
			return false
		}
		horiz := 0
		if sx > 0 && srcRunes[sy][sx-1] != ' ' {
			horiz++
		}
		if sx+1 < srcW && srcRunes[sy][sx+1] != ' ' {
			horiz++
		}
		vert := 0
		if sy > 0 && srcRunes[sy-1][sx] != ' ' {
			vert++
		}
		if sy+1 < srcH && srcRunes[sy+1][sx] != ' ' {
			vert++
		}
		return horiz == 0 || vert == 0 || (horiz == 1 && vert == 1)
	}

	// Resample 2D grid into 3D solid & cut occupancy using footprint-aware selection.
	dstSolid := map[voxelCoord]string{}
	dstCuts := map[voxelCoord]bool{}
	markOrder := names(legend)
	for dy := 0; dy < dstH; dy++ {
		yLo, yHi := yPlan.srcRange[dy][0], yPlan.srcRange[dy][1]
		for dx := 0; dx < dstW; dx++ {
			xLo, xHi := xPlan.srcRange[dx][0], xPlan.srcRange[dx][1]
			counts := map[string]int{}
			total := 0
			nonSpace := 0
			thinHit := ""
			for sy := yLo; sy < yHi; sy++ {
				for sx := xLo; sx < xHi; sx++ {
					m := string(srcRunes[sy][sx])
					counts[m]++
					total++
					if m != " " {
						nonSpace++
						if thinHit == "" && isThinSrc(sx, sy) {
							thinHit = m
						}
					}
				}
			}
			chosen := " "
			if nonSpace > 0 && (nonSpace*2 >= total || (preserveConnectivity && thinHit != "")) {
				// Pick dominant non-space mark (deterministic tie-break by markOrder).
				bestC := -1
				for _, m := range markOrder {
					if c := counts[m]; c > bestC && c > 0 {
						bestC = c
						chosen = m
					}
				}
				if chosen == " " && thinHit != "" {
					chosen = thinHit
				}
			}
			if chosen == " " {
				continue
			}
			for _, l := range scaledMarks[chosen] {
				for z := l.from; z < l.to; z++ {
					pt := voxelCoord{x: dx, y: dy, z: z}
					if l.surface == "" {
						delete(dstSolid, pt)
						dstCuts[pt] = true
					} else {
						dstSolid[pt] = l.surface
						delete(dstCuts, pt)
					}
				}
			}
		}
	}

	// Preserve 6-connectivity of slender structural elements if source had fewer disconnected components.
	bridged := 0
	if preserveConnectivity && len(dstSolid) > 0 {
		srcConn := AnalyzePieceConnectivity(rows, legend)
		// Never bridge into a doorway frame's blank opening (repeat.columns x [repeat.rows[0]..dstH)).
		forbidden := func(x, y int) bool {
			if x < 0 || x >= dstW || y < 0 || y >= dstH {
				return true
			}
			if xPlan.repeat != nil && yPlan.repeat != nil {
				// Check if source opening was completely blank (frame rule).
				inDstOpening := x >= xPlan.repeat[0] && x <= xPlan.repeat[1] && y >= yPlan.repeat[0]
				if inDstOpening && isSourceFrameOpeningBlank(srcRunes, repCols, repRows) {
					return true
				}
			}
			return false
		}
		bridged = repairPieceConnectivity(dstSolid, dstCuts, srcConn, forbidden)
	}

	// Reconstruct clean rows + legend from dstSolid + dstCuts, reusing original marks where possible.
	dstRows, dstLegend := encodePieceVoxels(dstW, dstH, dstSolid, dstCuts, scaledMarks, markOrder)

	out := map[string]any{
		"rows":   dstRows,
		"legend": dstLegend,
	}
	if xPlan.repeat != nil || yPlan.repeat != nil {
		repOut := map[string]any{}
		if xPlan.repeat != nil {
			repOut["columns"] = []int{xPlan.repeat[0], xPlan.repeat[1]}
		}
		if yPlan.repeat != nil {
			repOut["rows"] = []int{yPlan.repeat[0], yPlan.repeat[1]}
		}
		out["repeat"] = repOut
	}
	if sz, ok := pairField(spec, "size"); ok {
		wOut := dstW
		if xPlan.repeat != nil {
			minW := dstW - (xPlan.repeat[1] - xPlan.repeat[0] + 1)
			wOut = max(max(1, minW), int(math.Round(float64(sz[0])*scale)))
		}
		hOut := dstH
		if yPlan.repeat != nil {
			minH := dstH - (yPlan.repeat[1] - yPlan.repeat[0] + 1)
			hOut = max(max(1, minH), int(math.Round(float64(sz[1])*scale)))
		}
		out["size"] = []int{wOut, hOut}
	}
	for _, lightKey := range []string{"light", "shines"} {
		switch raw := spec[lightKey].(type) {
		case map[string]any:
			out[lightKey] = scalePieceLight(raw, scale, xPlan, yPlan)
		case []any:
			scaledList := make([]any, len(raw))
			for i, item := range raw {
				if obj, ok := item.(map[string]any); ok {
					scaledList[i] = scalePieceLight(obj, scale, xPlan, yPlan)
				} else {
					scaledList[i] = item
				}
			}
			out[lightKey] = scaledList
		}
	}
	return out, bridged, nil
}

func isSourceFrameOpeningBlank(srcRunes [][]rune, repCols, repRows *[2]int) bool {
	if repCols == nil || repRows == nil {
		return false
	}
	for y := repRows[0]; y < len(srcRunes); y++ {
		for x := repCols[0]; x <= repCols[1] && x < len(srcRunes[y]); x++ {
			if srcRunes[y][x] != ' ' {
				return false
			}
		}
	}
	return true
}

// repairPieceConnectivity bridges any disconnected components introduced by resampling back to the
// nearest anchored/main component via shortest L1 Manhattan paths while respecting forbidden regions.
func repairPieceConnectivity(solid map[voxelCoord]string, cuts map[voxelCoord]bool, srcConn PieceConnectivityReport, forbidden func(x, y int) bool) int {
	bridged := 0
	isAnchored := func(p voxelCoord) bool {
		if p.z < 0 {
			return true
		}
		if p.z == 0 {
			return !cuts[voxelCoord{x: p.x, y: p.y, z: -1}]
		}
		return false
	}
	dirs := [6]voxelCoord{{1, 0, 0}, {-1, 0, 0}, {0, 1, 0}, {0, -1, 0}, {0, 0, 1}, {0, 0, -1}}

	for iter := 0; iter < 64; iter++ {
		coords := make([]voxelCoord, 0, len(solid))
		for p := range solid {
			coords = append(coords, p)
		}
		sort.Slice(coords, func(i, j int) bool {
			if coords[i].y != coords[j].y {
				return coords[i].y < coords[j].y
			}
			if coords[i].x != coords[j].x {
				return coords[i].x < coords[j].x
			}
			return coords[i].z < coords[j].z
		})
		visited := make(map[voxelCoord]bool, len(solid))
		var comps []pieceComponent
		for _, start := range coords {
			if visited[start] {
				continue
			}
			visited[start] = true
			q := []voxelCoord{start}
			comp := pieceComponent{}
			for h := 0; h < len(q); h++ {
				cur := q[h]
				comp.voxels = append(comp.voxels, cur)
				if isAnchored(cur) {
					comp.grounded = true
				}
				for _, d := range dirs {
					nb := voxelCoord{x: cur.x + d.x, y: cur.y + d.y, z: cur.z + d.z}
					if _, ok := solid[nb]; ok && !visited[nb] {
						visited[nb] = true
						q = append(q, nb)
					}
				}
			}
			comps = append(comps, comp)
		}
		// Stop once we have at most as many components as source (and no new unanchored components).
		ungrounded := 0
		for _, c := range comps {
			if !c.grounded {
				ungrounded++
			}
		}
		if len(comps) <= max(1, srcConn.ComponentCount) && ungrounded <= len(srcConn.FloatingComponents) {
			break
		}
		// Pick a detached component first (preferring ungrounded, else smallest non-largest component),
		// then build the target voxel set strictly EXCLUDING the detached component itself.
		largestIdx := 0
		for i, c := range comps {
			if len(c.voxels) > len(comps[largestIdx].voxels) {
				largestIdx = i
			}
		}
		detachedIdx := -1
		for i, c := range comps {
			if !c.grounded {
				detachedIdx = i
				break
			}
		}
		if detachedIdx < 0 {
			for i := range comps {
				if i == largestIdx {
					continue
				}
				if detachedIdx < 0 || len(comps[i].voxels) < len(comps[detachedIdx].voxels) {
					detachedIdx = i
				}
			}
		}
		if detachedIdx < 0 {
			break
		}
		detached := &comps[detachedIdx]
		var target []voxelCoord
		for i, c := range comps {
			if i != detachedIdx && c.grounded {
				target = append(target, c.voxels...)
			}
		}
		if len(target) == 0 {
			for i, c := range comps {
				if i != detachedIdx {
					target = append(target, c.voxels...)
				}
			}
		}
		if len(target) == 0 {
			break
		}

		// Find shortest Manhattan pair between detached component and target voxels.
		bestDist := math.MaxInt
		var bestA, bestB voxelCoord
		for _, a := range detached.voxels {
			for _, b := range target {
				d := absInt(a.x-b.x) + absInt(a.y-b.y) + absInt(a.z-b.z)
				if d < bestDist {
					bestDist = d
					bestA, bestB = a, b
				}
			}
		}
		if bestDist <= 1 || bestDist == math.MaxInt {
			break
		}
		surf := solid[bestA]
		// Walk step-by-step from bestA to bestB trying Z -> Y -> X while routing around forbidden cells.
		cur := bestA
		added := 0
		for cur != bestB {
			var candidates []voxelCoord
			if cur.z != bestB.z {
				n := cur
				if bestB.z > cur.z {
					n.z++
				} else {
					n.z--
				}
				candidates = append(candidates, n)
			}
			if cur.y != bestB.y {
				n := cur
				if bestB.y > cur.y {
					n.y++
				} else {
					n.y--
				}
				candidates = append(candidates, n)
			}
			if cur.x != bestB.x {
				n := cur
				if bestB.x > cur.x {
					n.x++
				} else {
					n.x--
				}
				candidates = append(candidates, n)
			}
			moved := false
			for _, next := range candidates {
				if next == bestB {
					cur = next
					moved = true
					break
				}
				if forbidden(next.x, next.y) {
					continue
				}
				cur = next
				if _, exists := solid[cur]; !exists {
					solid[cur] = surf
					delete(cuts, cur)
					added++
					bridged++
				}
				moved = true
				break
			}
			if !moved {
				break
			}
		}
		if added == 0 {
			break
		}
	}
	return bridged
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

func canonicalLayerKey(layers []scaledLayer) string {
	if len(layers) == 0 {
		return ""
	}
	var b strings.Builder
	for i, l := range layers {
		if i > 0 {
			b.WriteByte(';')
		}
		fmt.Fprintf(&b, "%d:%d:%s", l.from, l.to, l.surface)
	}
	return b.String()
}

func encodePieceVoxels(
	w, h int,
	solid map[voxelCoord]string,
	cuts map[voxelCoord]bool,
	scaledMarks map[string][]scaledLayer,
	markOrder []string,
) ([]string, map[string]any) {
	// Map canonical layer stack -> mark character, preferring original legend characters.
	stackToMark := map[string]string{}
	usedChars := map[rune]bool{' ': true}
	for _, m := range markOrder {
		key := canonicalLayerKey(scaledMarks[m])
		if key != "" && stackToMark[key] == "" {
			stackToMark[key] = m
			r, _ := utf8.DecodeRuneInString(m)
			usedChars[r] = true
		}
	}
	palette := "#@*+=-:.;!%&0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
	allocMark := func() string {
		for _, r := range palette {
			if !usedChars[r] {
				usedChars[r] = true
				return string(r)
			}
		}
		for r := rune(0x21); r <= 0x7e; r++ {
			if !usedChars[r] {
				usedChars[r] = true
				return string(r)
			}
		}
		return "#"
	}

	// Collect per-(x,y) z bounds to build compact merged layers.
	colZ := make([][]int, w*h)
	for p := range solid {
		if p.x >= 0 && p.x < w && p.y >= 0 && p.y < h {
			colZ[p.y*w+p.x] = append(colZ[p.y*w+p.x], p.z)
		}
	}
	for p := range cuts {
		if p.x >= 0 && p.x < w && p.y >= 0 && p.y < h {
			colZ[p.y*w+p.x] = append(colZ[p.y*w+p.x], p.z)
		}
	}

	legend := map[string]any{}
	rows := make([]string, h)
	for y := 0; y < h; y++ {
		var row strings.Builder
		for x := 0; x < w; x++ {
			zs := colZ[y*w+x]
			if len(zs) == 0 {
				row.WriteByte(' ')
				continue
			}
			sort.Ints(zs)
			var layers []scaledLayer
			for _, z := range zs {
				pt := voxelCoord{x: x, y: y, z: z}
				surf, isSolid := solid[pt]
				if !isSolid && !cuts[pt] {
					continue
				}
				if len(layers) > 0 && layers[len(layers)-1].to == z && layers[len(layers)-1].surface == surf {
					layers[len(layers)-1].to = z + 1
				} else {
					layers = append(layers, scaledLayer{from: z, to: z + 1, surface: surf})
				}
			}
			if len(layers) == 0 {
				row.WriteByte(' ')
				continue
			}
			key := canonicalLayerKey(layers)
			mark := stackToMark[key]
			if mark == "" {
				mark = allocMark()
				stackToMark[key] = mark
			}
			if _, exists := legend[mark]; !exists {
				arr := make([]any, 0, len(layers))
				for _, l := range layers {
					entry := map[string]any{"from": l.from, "to": l.to}
					if l.surface != "" {
						entry["surface"] = l.surface
					}
					arr = append(arr, entry)
				}
				legend[mark] = arr
			}
			row.WriteString(mark)
		}
		rows[y] = row.String()
	}
	return rows, legend
}

func mapAxisCoord(srcIdx int, plan axisPlan, scale float64) int {
	first, last := -1, -1
	for d, r := range plan.srcRange {
		if srcIdx >= r[0] && srcIdx < r[1] {
			if first < 0 {
				first = d
			}
			last = d
		}
	}
	if first >= 0 {
		return (first + last) / 2
	}
	return clampInt(int(math.Round((float64(srcIdx)+0.5)*scale-0.5)), 0, max(0, plan.dstN-1))
}

func scalePieceLight(light map[string]any, scale float64, xPlan, yPlan axisPlan) map[string]any {
	out := cloneJSONMap(light)
	if at, ok := pairField(light, "at"); ok {
		nx := mapAxisCoord(at[0], xPlan, scale)
		ny := mapAxisCoord(at[1], yPlan, scale)
		out["at"] = []int{nx, ny}
	}
	if outVal, ok := numberOf(light["out"]); ok {
		scaledOut := math.Round(outVal*scale*100) / 100
		if scaledOut == math.Trunc(scaledOut) {
			out["out"] = int(scaledOut)
		} else {
			out["out"] = scaledOut
		}
	}
	if offset, ok := light["offset"].([]any); ok && len(offset) > 0 {
		scaled := make([]any, len(offset))
		for i, item := range offset {
			if n, ok := numberOf(item); ok {
				scaled[i] = math.Round(n*scale*1000) / 1000
			} else {
				scaled[i] = item
			}
		}
		out["offset"] = scaled
	}
	return out
}

func scaleStyleSpec(style map[string]any, scale float64, srcHeights, dstHeights map[string]int) map[string]any {
	out := cloneJSONMap(style)
	if pw, ok := intField(style, "panel_width"); ok && pw > 0 {
		out["panel_width"] = max(1, int(math.Round(float64(pw)*scale)))
	}
	if rawBands, ok := style["bands"].([]any); ok {
		bands := make([]any, len(rawBands))
		for i, item := range rawBands {
			band, ok := item.(map[string]any)
			if !ok {
				bands[i] = item
				continue
			}
			nb := cloneJSONMap(band)
			if at, hasAt := intField(band, "at"); hasAt {
				pName := text(band["piece"])
				scaledAt := int(math.Round(float64(at) * scale))
				if at < 0 {
					srcH := srcHeights[pName]
					dstH := dstHeights[pName]
					if srcH > 0 && dstH > 0 && -at == srcH {
						// Preserve exact ceiling flush alignment.
						scaledAt = -dstH
					} else if dstH > 0 && -scaledAt < dstH && -at >= srcH {
						scaledAt = -dstH
					}
				}
				nb["at"] = scaledAt
			}
			bands[i] = nb
		}
		out["bands"] = bands
	}
	return out
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func cloneJSONMap(in map[string]any) map[string]any {
	raw, err := json.Marshal(in)
	if err != nil {
		out := make(map[string]any, len(in))
		for k, v := range in {
			out[k] = v
		}
		return out
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	var out map[string]any
	if err := dec.Decode(&out); err != nil {
		return in
	}
	return out
}
