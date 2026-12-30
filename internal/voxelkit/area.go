package voxelkit

import (
	"encoding/json"
	"fmt"
	"math"
	"unicode/utf8"
)

// DotNetArrayMaxLength is .NET's flat array element cap (0x7FFFFFC7 = 2,147,483,591),
// which bounds Rusty Tales' flat VoxelField voxel_places array.
const DotNetArrayMaxLength uint64 = 2147483591

// Area represents an area definition (top-level "type": "area" or generator "emit.area")
// whose VoxelField budget and hand-placed piece heights can be validated.
type Area struct {
	ID     string
	File   int
	Where  string
	JSON   map[string]any
	Voxels map[string]any
}

// AreaBudget summarizes VoxelField slot usage against .NET Array.MaxLength and estimated CPU RAM.
type AreaBudget struct {
	ID             string  `json:"id"`
	File           string  `json:"file"`
	Path           string  `json:"path"`
	Cols           int     `json:"cols"`
	Rows           int     `json:"rows"`
	Resolution     int     `json:"resolution"`
	Detail         int     `json:"detail"`
	Ceiling        int     `json:"ceiling"`
	Slots          uint64  `json:"slots"`
	MaxSlots       uint64  `json:"maxSlots"`
	PercentOfMax   float64 `json:"percentOfMax"`
	EstimatedRAMMB float64 `json:"estimatedRamMB"`
	Status         string  `json:"status"` // "ok" | "warning" | "error"
}

// addAreas discovers area objects in definitions (top-level "type": "area", generator "emit.area",
// or nested objects carrying a "voxels" section alongside map dimensions).
func (d *Document) addAreas(value any, owner string, file int, where string) {
	switch obj := value.(type) {
	case map[string]any:
		if vox, ok := obj["voxels"].(map[string]any); ok {
			id := text(obj["id"])
			if id == "" {
				id = owner
			}
			if id == "" {
				id = "area"
			}
			d.Areas = append(d.Areas, Area{
				ID:     id,
				File:   file,
				Where:  where,
				JSON:   obj,
				Voxels: vox,
			})
			return
		}
		for _, key := range names(obj) {
			if key != whereKey {
				d.addAreas(obj[key], owner, file, where+"."+key)
			}
		}
	case []any:
		for i, item := range obj {
			d.addAreas(item, owner, file, fmt.Sprintf("%s[%d]", where, i))
		}
	}
}

func intField(m map[string]any, key string) (int, bool) {
	if m == nil {
		return 0, false
	}
	v, ok := m[key]
	if !ok {
		return 0, false
	}
	if n, ok := v.(json.Number); ok {
		if i, err := n.Int64(); err == nil {
			return int(i), true
		}
		if f, err := n.Float64(); err == nil && f == math.Trunc(f) {
			return int(f), true
		}
	}
	return 0, false
}

func extractAreaDimensions(area map[string]any, voxels map[string]any) (cols, rows int, ok bool) {
	// 1. Explicit integer cols/rows or width/height on area or voxels.
	for _, src := range []map[string]any{area, voxels} {
		if c, okC := intField(src, "cols"); okC {
			if r, okR := intField(src, "rows"); okR && c > 0 && r > 0 {
				return c, r, true
			}
		}
		if w, okW := intField(src, "width"); okW {
			if h, okH := intField(src, "height"); okH && w > 0 && h > 0 {
				return w, h, true
			}
		}
		if sizeList, okS := src["size"].([]any); okS && len(sizeList) >= 2 {
			c, ok1 := numberOf(sizeList[0])
			r, ok2 := numberOf(sizeList[1])
			if ok1 && ok2 && c > 0 && r > 0 {
				return int(math.Round(c)), int(math.Round(r)), true
			}
		}
	}
	// 2. String-array layout (rows, map, grid, cells, layout, tiles).
	for _, src := range []map[string]any{area, voxels} {
		for _, field := range []string{"rows", "map", "grid", "cells", "layout", "tiles"} {
			list, isList := src[field].([]any)
			if !isList || len(list) == 0 {
				continue
			}
			maxW := 0
			allStrings := true
			for _, item := range list {
				s, isStr := item.(string)
				if !isStr {
					allStrings = false
					break
				}
				if l := utf8.RuneCountInString(s); l > maxW {
					maxW = l
				}
			}
			if allStrings && maxW > 0 {
				return maxW, len(list), true
			}
		}
	}
	return 0, 0, false
}

// ComputeAreaBudget calculates the VoxelField slot count:
//
//	slots = cols * rows * (resolution * detail)^2 * (ceiling * detail + 2)
//
// against .NET's Array.MaxLength (2,147,483,591) and estimated CPU RAM footprint (~3.1 bytes/slot).
func (d *Document) ComputeAreaBudget(area Area) (AreaBudget, bool) {
	cols, rows, ok := extractAreaDimensions(area.JSON, area.Voxels)
	if !ok || cols <= 0 || rows <= 0 {
		return AreaBudget{}, false
	}

	resolution, hasRes := intField(area.Voxels, "resolution")
	if !hasRes || resolution <= 0 {
		// Try resolving from referenced kit or tileset before falling back to area default (8).
		if kitName := text(area.Voxels["kit"]); kitName != "" {
			if kitDef := d.find(kindKit, kitName); kitDef != nil {
				resolution = resolutionOf(d.Whole(*kitDef))
			}
		}
		if resolution <= 0 {
			if tsName := text(area.Voxels["tileset"]); tsName != "" {
				if tsDef := d.find(kindTileset, tsName); tsDef != nil {
					whole := d.Whole(*tsDef)
					if r, ok := intField(whole, "resolution"); ok && r > 0 {
						resolution = r
					} else if kitName := text(whole["kit"]); kitName != "" {
						if kitDef := d.find(kindKit, kitName); kitDef != nil {
							resolution = resolutionOf(d.Whole(*kitDef))
						}
					}
				}
			}
		}
		if resolution <= 0 {
			resolution = 8 // area default when omitted
		}
	}
	detail, hasDetail := intField(area.Voxels, "detail")
	if !hasDetail || detail <= 0 {
		detail = 1
	}
	ceiling, hasCeiling := intField(area.Voxels, "ceiling")
	if !hasCeiling || ceiling <= 0 {
		ceiling, hasCeiling = intField(area.JSON, "ceiling")
	}
	if !hasCeiling || ceiling <= 0 {
		ceiling = resolution
	}

	xy := uint64(resolution) * uint64(detail)
	z := uint64(ceiling)*uint64(detail) + 2
	// Compute in float64 first to guard uint64 multiplication overflow on extreme maps.
	slotsF := float64(cols) * float64(rows) * float64(xy) * float64(xy) * float64(z)
	var slots uint64
	if slotsF >= float64(math.MaxUint64) {
		slots = math.MaxUint64
	} else {
		slots = uint64(cols) * uint64(rows) * xy * xy * z
	}
	pct := (slotsF / float64(DotNetArrayMaxLength)) * 100.0
	// ~3.1 bytes/slot accounts for flat voxel_places + auxiliary material/flag storage.
	ramMB := (slotsF * 3.1) / (1024.0 * 1024.0)

	status := "ok"
	if pct > 100.0 {
		status = "error"
	} else if pct > 75.0 {
		status = "warning"
	}
	filePath := ""
	if area.File >= 0 && area.File < len(d.Files) {
		filePath = d.Files[area.File].Path
	}
	return AreaBudget{
		ID:             area.ID,
		File:           filePath,
		Path:           area.Where + ".voxels",
		Cols:           cols,
		Rows:           rows,
		Resolution:     resolution,
		Detail:         detail,
		Ceiling:        ceiling,
		Slots:          slots,
		MaxSlots:       DotNetArrayMaxLength,
		PercentOfMax:   math.Round(pct*10) / 10,
		EstimatedRAMMB: math.Round(ramMB*10) / 10,
		Status:         status,
	}, true
}

// AreaBudgets computes VoxelField slot budgets for all discovered area definitions in the document.
func (d *Document) AreaBudgets() []AreaBudget {
	out := make([]AreaBudget, 0, len(d.Areas))
	for _, area := range d.Areas {
		if b, ok := d.ComputeAreaBudget(area); ok {
			out = append(out, b)
		}
	}
	return out
}

func (d *Document) checkAreas(report *Report) {
	for _, area := range d.Areas {
		b, ok := d.ComputeAreaBudget(area)
		if !ok {
			continue
		}
		ramGB := b.EstimatedRAMMB / 1024.0
		switch b.Status {
		case "error":
			report.Problems = append(report.Problems, Problem{
				File: b.File,
				Path: b.Path,
				Message: fmt.Sprintf(
					"Area '%s' VoxelField requires %d slots (%.1f%% of .NET Array.MaxLength %d, ~%.1f GB RAM) — exceeds flat-array cap; reduce dimensions (%dx%d), resolution (%d), detail (%d), or ceiling (%d).",
					b.ID, b.Slots, b.PercentOfMax, b.MaxSlots, ramGB, b.Cols, b.Rows, b.Resolution, b.Detail, b.Ceiling,
				),
			})
		case "warning":
			report.Warnings = append(report.Warnings, Problem{
				File: b.File,
				Path: b.Path,
				Message: fmt.Sprintf(
					"Area '%s' VoxelField requires %d slots (%.1f%% of .NET Array.MaxLength %d, ~%.1f GB RAM) — approaching flat-array cap (%dx%d, res %d, detail %d, ceiling %d).",
					b.ID, b.Slots, b.PercentOfMax, b.MaxSlots, ramGB, b.Cols, b.Rows, b.Resolution, b.Detail, b.Ceiling,
				),
			})
		}
	}
}
