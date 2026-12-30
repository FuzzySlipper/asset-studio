package voxelkit

import (
	"sort"
	"unicode/utf8"
)

type voxelCoord struct {
	x, y, z int
}

type pieceComponent struct {
	voxels   []voxelCoord
	grounded bool
}

// PieceConnectivityReport summarizes 3D 6-connectivity of a voxel_kit piece against wall backing (z = -1).
type PieceConnectivityReport struct {
	TotalVoxels        int
	ComponentCount     int
	FloatingComponents []pieceComponent
	SmallIslands       []pieceComponent
}

// buildPieceVoxels builds the 3D solid voxel map (coord -> surface name) and cut-cell set (z < 0)
// for a voxel_kit piece spec (`rows` + `legend`).
func buildPieceVoxels(rows []string, legend map[string]any) (solid map[voxelCoord]string, cuts map[voxelCoord]bool) {
	solid = map[voxelCoord]string{}
	cuts = map[voxelCoord]bool{}
	for y, row := range rows {
		x := 0
		for _, r := range row {
			mark := string(r)
			if r != ' ' {
				if rawLayers, ok := legend[mark].([]any); ok {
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
						for z := from; z < to; z++ {
							pt := voxelCoord{x: x, y: y, z: z}
							if surf == "" {
								delete(solid, pt)
								if z < 0 {
									cuts[pt] = true
								}
							} else {
								solid[pt] = surf
								delete(cuts, pt)
							}
						}
					}
				}
			}
			x++
		}
	}
	return solid, cuts
}

// AnalyzePieceConnectivity computes 6-connected components of a voxel_kit piece's solid voxels,
// checking grounding against the wall backing at z=-1 and flagging detached floating appendages
// or isolated 1-2 voxel structural islands.
func AnalyzePieceConnectivity(rows []string, legend map[string]any) PieceConnectivityReport {
	solid, cuts := buildPieceVoxels(rows, legend)
	rep := PieceConnectivityReport{TotalVoxels: len(solid)}
	if len(solid) == 0 {
		return rep
	}

	isWallAnchored := func(p voxelCoord) bool {
		if p.z < 0 {
			return true
		}
		if p.z == 0 {
			return !cuts[voxelCoord{x: p.x, y: p.y, z: -1}]
		}
		return false
	}

	// Deterministic BFS over sorted voxel keys.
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
	dirs := [6]voxelCoord{{1, 0, 0}, {-1, 0, 0}, {0, 1, 0}, {0, -1, 0}, {0, 0, 1}, {0, 0, -1}}
	var comps []pieceComponent
	for _, start := range coords {
		if visited[start] {
			continue
		}
		visited[start] = true
		queue := []voxelCoord{start}
		comp := pieceComponent{}
		for head := 0; head < len(queue); head++ {
			cur := queue[head]
			comp.voxels = append(comp.voxels, cur)
			if isWallAnchored(cur) {
				comp.grounded = true
			}
			for _, d := range dirs {
				nb := voxelCoord{x: cur.x + d.x, y: cur.y + d.y, z: cur.z + d.z}
				if _, ok := solid[nb]; ok && !visited[nb] {
					visited[nb] = true
					queue = append(queue, nb)
				}
			}
		}
		comps = append(comps, comp)
	}
	rep.ComponentCount = len(comps)
	if len(comps) <= 1 {
		if len(comps) == 1 && !comps[0].grounded {
			// Single component that is completely floating off the wall (from >= 1):
			// only flag if it's a tiny 1-2 voxel crumb (large freestanding reliefs/signs may intentionally stand proud).
			if len(comps[0].voxels) <= 2 {
				rep.FloatingComponents = append(rep.FloatingComponents, comps[0])
			}
		}
		return rep
	}

	maxSize := 0
	hasGrounded := false
	for _, comp := range comps {
		if len(comp.voxels) > maxSize {
			maxSize = len(comp.voxels)
		}
		if comp.grounded {
			hasGrounded = true
		}
	}

	for _, comp := range comps {
		if hasGrounded && !comp.grounded {
			rep.FloatingComponents = append(rep.FloatingComponents, comp)
			continue
		}
		if !hasGrounded && len(comp.voxels) < maxSize {
			rep.FloatingComponents = append(rep.FloatingComponents, comp)
			continue
		}
		// Grounded isolated 1-voxel speck beside any larger (>=2) body, or 2-voxel island beside a >=4 body
		// (e.g., 1-voxel rounding disconnect on a flush bracket/bar).
		if (len(comp.voxels) == 1 && maxSize >= 2) || (len(comp.voxels) <= 2 && maxSize >= 4) {
			rep.SmallIslands = append(rep.SmallIslands, comp)
		}
	}
	return rep
}

func (c checker) checkPieceConnectivity(rows []string, legend map[string]any, path string) {
	if len(rows) == 0 || utf8.RuneCountInString(rows[0]) == 0 || len(legend) == 0 {
		return
	}
	rep := AnalyzePieceConnectivity(rows, legend)
	if len(rep.FloatingComponents) > 0 {
		total := 0
		for _, fc := range rep.FloatingComponents {
			total += len(fc.voxels)
		}
		sample := rep.FloatingComponents[0].voxels[0]
		c.warn(path, "Piece has %d unanchored/floating voxel component(s) (%d voxel(s) not 6-connected to wall backing, e.g. col=%d row=%d depth=%d); check for disconnects in brackets or thin appendages.",
			len(rep.FloatingComponents), total, sample.x, sample.y, sample.z)
	}
	if len(rep.SmallIslands) > 0 {
		sample := rep.SmallIslands[0].voxels[0]
		c.warn(path, "Piece has %d small disconnected structural island(s) of 1-2 voxels (e.g. %d voxel(s) at col=%d row=%d depth=%d); check for accidental gaps or floating specks.",
			len(rep.SmallIslands), len(rep.SmallIslands[0].voxels), sample.x, sample.y, sample.z)
	}
}
