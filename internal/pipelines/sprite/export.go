package sprite

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/draw"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
)

// ExportOptions configures the `sprite-export` stage.
type ExportOptions struct {
	CellSize int    // target height (px) of packed sprite cells (default 256)
	Padding  int    // transparent gutter between cells in atlas (default 2)
	Cols     int    // atlas columns (0 = default to numViews, so each row is one pose across all views)
	OutName  string // base filename prefix (defaults to spec.ID)
}

// ParseExportArgs parses CLI extraArgs / JSON args into ExportOptions.
func ParseExportArgs(args map[string]any, extraArgs []string) ExportOptions {
	opts := ExportOptions{
		CellSize: 256,
		Padding:  2,
	}
	if args != nil {
		if v, ok := args["cell_size"].(float64); ok && v >= 32 {
			opts.CellSize = int(v)
		}
		if v, ok := args["padding"].(float64); ok && v >= 0 {
			opts.Padding = int(v)
		}
		if v, ok := args["cols"].(float64); ok && v > 0 {
			opts.Cols = int(v)
		}
		if s, ok := args["out_name"].(string); ok && strings.TrimSpace(s) != "" {
			opts.OutName = strings.TrimSpace(s)
		}
	}
	for i := 0; i < len(extraArgs); i++ {
		tok := extraArgs[i]
		val := ""
		hasEq := false
		if k, v, ok := strings.Cut(tok, "="); ok {
			tok, val, hasEq = k, v, true
		}
		next := func() string {
			if hasEq {
				return val
			}
			if i+1 < len(extraArgs) {
				i++
				return extraArgs[i]
			}
			return ""
		}
		switch tok {
		case "--cell-size":
			if n, err := strconv.Atoi(next()); err == nil && n >= 32 {
				opts.CellSize = n
			}
		case "--padding":
			if n, err := strconv.Atoi(next()); err == nil && n >= 0 {
				opts.Padding = n
			}
		case "--cols":
			if n, err := strconv.Atoi(next()); err == nil && n > 0 {
				opts.Cols = n
			}
		case "--out-name":
			if s := strings.TrimSpace(next()); s != "" {
				opts.OutName = s
			}
		}
	}
	return opts
}

// RuntimeAnimation describes one named pose or animation loop in the packed directional sprite atlas.
type RuntimeAnimation struct {
	ID        string  `json:"id"`
	Label     string  `json:"label,omitempty"`
	StartPose int     `json:"start_pose"` // pose index into `frame = pose * views + view`
	Frames    int     `json:"frames"`
	FPS       float64 `json:"fps"`
	Loop      bool    `json:"loop"`
}

// RuntimeFrame describes one packed cell in the directional atlas.
type RuntimeFrame struct {
	Index      int    `json:"index"` // strictly pose_index * view_count + view_index
	PoseIndex  int    `json:"pose_index"`
	ViewIndex  int    `json:"view_index"`
	View       string `json:"view"`
	Animation  string `json:"animation"`
	AnimFrame  int    `json:"anim_frame"`
	X          int    `json:"x"`
	Y          int    `json:"y"`
	W          int    `json:"w"`
	H          int    `json:"h"`
}

// RuntimeSpriteManifest is the engine-ready directional sprite descriptor (`figure.kind: "directional_stills"`).
type RuntimeSpriteManifest struct {
	Schema       string             `json:"schema"`
	FigureKind   string             `json:"figure_kind"`
	ID           string             `json:"id"`
	Name         string             `json:"name,omitempty"`
	Atlas        string             `json:"atlas"`
	AtlasWidth   int                `json:"atlas_width"`
	AtlasHeight  int                `json:"atlas_height"`
	Views        []string           `json:"views"`
	ViewCount    int                `json:"view_count"`
	PoseCount    int                `json:"pose_count"`
	FrameCount   int                `json:"frame_count"`
	FrameFormula string             `json:"frame_formula"`
	CellWidth    int                `json:"cell_width"`
	CellHeight   int                `json:"cell_height"`
	Cols         int                `json:"cols"`
	Rows         int                `json:"rows"`
	Padding      int                `json:"padding"`
	HeightM      float64            `json:"height_m"`
	Pivot        [2]float64         `json:"pivot"` // [0.5, 1.0] = bottom-center floor contact
	Animations   []RuntimeAnimation `json:"animations"`
	Frames       []RuntimeFrame     `json:"frames"`
}

type orderedAlignedFrame struct {
	poseIdx   int
	viewIdx   int
	viewName  string
	animID    string
	animFrame int
	img       *image.NRGBA
}

// RunExport packs aligned per-view sprite frames into a tight-union runtime directional atlas
// using Rusty Tales' `frame = pose * views + view` layout + metadata JSON.
func RunExport(_ context.Context, assetDir string, opts ExportOptions, progress ProgressFunc) (map[string]any, error) {
	if progress == nil {
		progress = func(float64, string) {}
	}
	spec, err := LoadSpec(assetDir)
	if err != nil {
		return nil, fmt.Errorf("sprite-export requires sprite.json: %w", err)
	}
	numViews := len(spec.Views)
	if numViews == 0 {
		numViews = 4
	}
	cellH := opts.CellSize
	if cellH <= 0 {
		cellH = 256
	}
	pad := opts.Padding
	if pad < 0 {
		pad = 2
	}
	outBase := opts.OutName
	if outBase == "" {
		outBase = spec.ID
	}

	alignedRoot := filepath.Join(assetDir, "sprites", "aligned")
	progress(0.15, "loading aligned frames in pose * views + view order")

	var ordered []orderedAlignedFrame
	var allNRGBA []*image.NRGBA
	var anims []RuntimeAnimation
	poseCursor := 0

	for _, pose := range spec.Poses {
		poseDir := filepath.Join(alignedRoot, pose.ID)
		if _, sErr := os.Stat(poseDir); sErr != nil {
			continue
		}
		fpv := pose.FramesPerView
		if fpv <= 0 {
			fpv = 1
		}
		startPose := poseCursor
		framesLoaded := 0
		for f := 0; f < fpv; f++ {
			rowFrames := make([]orderedAlignedFrame, 0, numViews)
			rowOK := true
			for v := 0; v < numViews; v++ {
				fp := filepath.Join(poseDir, fmt.Sprintf("v%d_f%d.png", v, f))
				im, rErr := imgops.ReadPNG(fp)
				if rErr != nil {
					rowOK = false
					break
				}
				nrgba := cropToNRGBA(im, im.Bounds())
				viewName := fmt.Sprintf("v%d", v)
				if v < len(spec.Views) {
					viewName = spec.Views[v]
				}
				rowFrames = append(rowFrames, orderedAlignedFrame{
					poseIdx:   poseCursor,
					viewIdx:   v,
					viewName:  viewName,
					animID:    pose.ID,
					animFrame: f,
					img:       nrgba,
				})
			}
			if !rowOK {
				break
			}
			for _, rf := range rowFrames {
				ordered = append(ordered, rf)
				allNRGBA = append(allNRGBA, rf.img)
			}
			poseCursor++
			framesLoaded++
		}
		if framesLoaded > 0 {
			fps := pose.FPS
			if fps <= 0 {
				fps = 8
			}
			anims = append(anims, RuntimeAnimation{
				ID:        pose.ID,
				Label:     pose.Label,
				StartPose: startPose,
				Frames:    framesLoaded,
				FPS:       fps,
				Loop:      pose.Loop,
			})
		}
	}
	if len(ordered) == 0 {
		return nil, fmt.Errorf("no aligned frames found under sprites/aligned (run sprite-align first)")
	}

	// Compute tight-union bounds across ALL frames while keeping exact horizontal symmetry around canvas center
	// and exact floor baseline at the bottom of the union box.
	progress(0.45, fmt.Sprintf("computing tight-union crop across %d frames", len(ordered)))
	union := imgops.TightUnionBounds(allNRGBA)
	srcB := allNRGBA[0].Bounds()
	srcCx := float64(srcB.Min.X+srcB.Max.X) * 0.5
	halfW := math.Max(srcCx-float64(union.Min.X), float64(union.Max.X)-srcCx)
	symMinX := int(math.Floor(srcCx - halfW))
	symMaxX := int(math.Ceil(srcCx + halfW))
	if symMinX < srcB.Min.X {
		symMinX = srcB.Min.X
	}
	if symMaxX > srcB.Max.X {
		symMaxX = srcB.Max.X
	}
	// Slight 2px safety margin on top/sides, exact floor baseline at bottom (union.Max.Y)
	cropRect := image.Rect(
		maxInt(srcB.Min.X, symMinX-2),
		maxInt(srcB.Min.Y, union.Min.Y-2),
		minInt(srcB.Max.X, symMaxX+2),
		union.Max.Y,
	)
	if cropRect.Empty() {
		cropRect = srcB
	}

	scale := float64(cellH) / float64(cropRect.Dy())
	cellW := maxInt(16, int(math.Round(float64(cropRect.Dx())*scale)))

	cols := opts.Cols
	if cols <= 0 {
		cols = numViews // clean default: 1 row per pose across all cardinal views
	}
	rows := (len(ordered) + cols - 1) / cols
	atlasW := cols*cellW + (cols+1)*pad
	atlasH := rows*cellH + (rows+1)*pad
	atlas := image.NewNRGBA(image.Rect(0, 0, atlasW, atlasH))

	progress(0.75, fmt.Sprintf("packing %dx%d runtime atlas (%d poses x %d views = %d frames)", atlasW, atlasH, poseCursor, numViews, len(ordered)))
	frames := make([]RuntimeFrame, 0, len(ordered))
	for i, fr := range ordered {
		cropped := cropToNRGBA(fr.img, cropRect)
		resized := resizeBilinearNRGBA(cropped, cellW, cellH)
		col := i % cols
		row := i / cols
		x := pad + col*(cellW+pad)
		y := pad + row*(cellH+pad)
		draw.Draw(atlas, image.Rect(x, y, x+cellW, y+cellH), resized, image.Point{}, draw.Src)
		frames = append(frames, RuntimeFrame{
			Index:     fr.poseIdx*numViews + fr.viewIdx,
			PoseIndex: fr.poseIdx,
			ViewIndex: fr.viewIdx,
			View:      fr.viewName,
			Animation: fr.animID,
			AnimFrame: fr.animFrame,
			X:         x,
			Y:         y,
			W:         cellW,
			H:         cellH,
		})
	}

	exportDir := filepath.Join(assetDir, "sprites", "export")
	if err := os.MkdirAll(exportDir, 0o755); err != nil {
		return nil, err
	}
	atlasName := outBase + "_atlas.png"
	atlasPath := filepath.Join(exportDir, atlasName)
	if err := imgops.WritePNG(atlasPath, atlas); err != nil {
		return nil, err
	}

	manifest := RuntimeSpriteManifest{
		Schema:       RuntimeSchema,
		FigureKind:   "directional_stills",
		ID:           spec.ID,
		Name:         spec.Name,
		Atlas:        atlasName,
		AtlasWidth:   atlasW,
		AtlasHeight:  atlasH,
		Views:        append([]string{}, spec.Views...),
		ViewCount:    numViews,
		PoseCount:    poseCursor,
		FrameCount:   len(ordered),
		FrameFormula: "pose * views + view",
		CellWidth:    cellW,
		CellHeight:   cellH,
		Cols:         cols,
		Rows:         rows,
		Padding:      pad,
		HeightM:      spec.WorldHeightM,
		Pivot:        [2]float64{0.5, 1.0},
		Animations:   anims,
		Frames:       frames,
	}
	manifestName := outBase + "_sprite.json"
	rawMan, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(exportDir, manifestName), append(rawMan, '\n'), 0o644); err != nil {
		return nil, err
	}

	progress(1.0, fmt.Sprintf("exported %s + %s", atlasName, manifestName))
	return map[string]any{
		"atlas":       filepath.ToSlash(filepath.Join("sprites", "export", atlasName)),
		"manifest":    filepath.ToSlash(filepath.Join("sprites", "export", manifestName)),
		"atlas_w":     atlasW,
		"atlas_h":     atlasH,
		"cell_w":      cellW,
		"cell_h":      cellH,
		"pose_count":  poseCursor,
		"view_count":  numViews,
		"frame_count": len(ordered),
	}, nil
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
