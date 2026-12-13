package sprite

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
)

// AlignOptions configures the `sprite-align` stage.
type AlignOptions struct {
	WorldHeightM float64 // override world meter height (0 = use sprite.json)
	FrameSize    int     // normalized square canvas px (default 512)
	FPS          float64 // stepped MP4 preview framerate (default 6)
	CutoutTol    uint8   // flood-cutout tolerance for opaque sheets (default 18)
	NoVideo      bool    // skip ffmpeg MP4 preview rendering
}

// ParseAlignArgs parses CLI extraArgs / JSON args into AlignOptions.
func ParseAlignArgs(args map[string]any, extraArgs []string) AlignOptions {
	opts := AlignOptions{
		FrameSize: 512,
		FPS:       6,
		CutoutTol: 18,
	}
	if args != nil {
		if v, ok := args["height_m"].(float64); ok && v > 0 {
			opts.WorldHeightM = v
		}
		if v, ok := args["frame_size"].(float64); ok && v >= 64 {
			opts.FrameSize = int(v)
		}
		if v, ok := args["fps"].(float64); ok && v > 0 {
			opts.FPS = v
		}
		if v, ok := args["tol"].(float64); ok && v > 0 {
			opts.CutoutTol = uint8(v)
		}
		if b, ok := args["no_video"].(bool); ok {
			opts.NoVideo = b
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
		case "--height-m":
			if f, err := strconv.ParseFloat(next(), 64); err == nil && f > 0 {
				opts.WorldHeightM = f
			}
		case "--frame-size":
			if n, err := strconv.Atoi(next()); err == nil && n >= 64 {
				opts.FrameSize = n
			}
		case "--fps":
			if f, err := strconv.ParseFloat(next(), 64); err == nil && f > 0 {
				opts.FPS = f
			}
		case "--tol":
			if n, err := strconv.Atoi(next()); err == nil && n > 0 && n <= 255 {
				opts.CutoutTol = uint8(n)
			}
		case "--no-video":
			opts.NoVideo = true
		}
	}
	return opts
}

// FrameAudit records bounding/baseline metrics for one aligned cell.
type FrameAudit struct {
	PoseID      string  `json:"pose_id"`
	View        string  `json:"view"`
	ViewIndex   int     `json:"view_index"`
	FrameIndex  int     `json:"frame_index"`
	File        string  `json:"file"`
	RawBBoxW    int     `json:"raw_bbox_w"`
	RawBBoxH    int     `json:"raw_bbox_h"`
	AlignedH    int     `json:"aligned_h"`
	BaselineY   int     `json:"baseline_y"`
	HeightMeter float64 `json:"height_m"`
	Empty       bool    `json:"empty,omitempty"`
}

// AlignmentAudit is written to `sprites/aligned/alignment_audit.json`.
type AlignmentAudit struct {
	Schema       string       `json:"schema"`
	CharacterID  string       `json:"character_id"`
	WorldHeightM float64      `json:"world_height_m"`
	FrameSize    int          `json:"frame_size"`
	BaselineY    int          `json:"baseline_y"`
	PxPerMeter   float64      `json:"px_per_meter"`
	PoseCount    int          `json:"pose_count"`
	FrameCount   int          `json:"frame_count"`
	PreviewMP4   string       `json:"preview_mp4,omitempty"`
	Frames       []FrameAudit `json:"frames"`
}

type rawCell struct {
	poseIdx  int
	pose     PoseSpec
	viewIdx  int
	frameIdx int
	img      *image.NRGBA
	bbox     image.Rectangle
}

// RunAlign splits every present pose sheet into normalized per-view frames with shared world-meter
// scale & floor baseline (y = 0), builds a contact sheet proof, and renders stepped MP4 previews.
func RunAlign(ctx context.Context, assetDir string, opts AlignOptions, progress ProgressFunc) (map[string]any, error) {
	if progress == nil {
		progress = func(float64, string) {}
	}
	spec, err := LoadSpec(assetDir)
	if err != nil {
		return nil, fmt.Errorf("sprite-align requires sprite.json: %w", err)
	}
	worldH := spec.WorldHeightM
	if opts.WorldHeightM > 0 {
		worldH = opts.WorldHeightM
	}
	if worldH <= 0 {
		worldH = 1.75
	}
	frameSize := opts.FrameSize
	if frameSize <= 0 {
		frameSize = 512
	}
	floorPad := int(math.Round(float64(frameSize) * 0.05))
	baselineY := frameSize - floorPad
	targetStandPx := float64(frameSize) * 0.84 // leaves 5% floor pad + 11% head room
	pxPerMeter := targetStandPx / worldH

	numViews := len(spec.Views)
	if numViews == 0 {
		numViews = 4
	}

	var cells []rawCell
	var standHeights []float64
	activePoses := 0

	progress(0.1, "splitting pose sheets and measuring alpha silhouettes")
	for pi, pose := range spec.Poses {
		srcPath := filepath.Join(assetDir, pose.SourcePath)
		if _, sErr := os.Stat(srcPath); sErr != nil {
			continue
		}
		im, rErr := imgops.ReadPNG(srcPath)
		if rErr != nil {
			return nil, fmt.Errorf("read pose sheet %s: %w", srcPath, rErr)
		}
		cols, rows, fpv, lErr := ParseLayout(pose.Layout, numViews)
		if lErr != nil {
			return nil, fmt.Errorf("pose %s: %w", pose.ID, lErr)
		}
		activePoses++
		b := im.Bounds()
		cellW := b.Dx() / cols
		cellH := b.Dy() / rows
		if cellW <= 0 || cellH <= 0 {
			return nil, fmt.Errorf("pose %s image %dx%d too small for %dx%d layout", pose.ID, b.Dx(), b.Dy(), cols, rows)
		}

		for v := 0; v < numViews; v++ {
			for f := 0; f < fpv; f++ {
				var col, row int
				if cols == 2 && rows == 2 && fpv == 1 {
					// 2x2 quadrants: TL=0(Front), TR=1(Right), BL=2(Back), BR=3(Left)
					col = v % 2
					row = v / 2
				} else if rows == numViews && cols == fpv {
					// 4x4 (or Nx4): row = view, col = frame
					row = v
					col = f
				} else {
					idx := f*numViews + v
					col = idx % cols
					row = idx / cols
				}
				rect := image.Rect(
					b.Min.X+col*cellW,
					b.Min.Y+row*cellH,
					b.Min.X+(col+1)*cellW,
					b.Min.Y+(row+1)*cellH,
				)
				sub := cropToNRGBA(im, rect)
				if !hasTransparency(sub) {
					sub = imgops.Despeckle(imgops.FloodCutout(sub, opts.CutoutTol), 2)
				}
				bb := alphaBBox(sub)
				cells = append(cells, rawCell{
					poseIdx:  pi,
					pose:     pose,
					viewIdx:  v,
					frameIdx: f,
					img:      sub,
					bbox:     bb,
				})
				if !bb.Empty() && pose.HeightRatio >= 0.95 {
					standHeights = append(standHeights, float64(bb.Dy()))
				}
			}
		}
	}
	if len(cells) == 0 {
		return nil, fmt.Errorf("no pose sheets found under sprites/poses (run sprite-poses first)")
	}

	// Reference raw pixel height for a standing figure (used to keep non-standing poses proportional)
	refStandRawH := medianFloat(standHeights)
	if refStandRawH <= 0 {
		var allH []float64
		for _, c := range cells {
			if !c.bbox.Empty() {
				allH = append(allH, float64(c.bbox.Dy()))
			}
		}
		refStandRawH = medianFloat(allH)
	}

	alignedRoot := filepath.Join(assetDir, "sprites", "aligned")
	if err := os.MkdirAll(alignedRoot, 0o755); err != nil {
		return nil, err
	}

	audit := AlignmentAudit{
		Schema:       "sprite-alignment-audit/1",
		CharacterID:  spec.ID,
		WorldHeightM: worldH,
		FrameSize:    frameSize,
		BaselineY:    baselineY,
		PxPerMeter:   math.Round(pxPerMeter*100) / 100,
		PoseCount:    activePoses,
		FrameCount:   len(cells),
		Frames:       make([]FrameAudit, 0, len(cells)),
	}

	// Group aligned images by pose for contact sheet + MP4 preview
	type poseFrames struct {
		pose   PoseSpec
		byView map[int][]*image.NRGBA
	}
	byPose := map[string]*poseFrames{}
	poseOrder := []string{}
	contactImgs := make([]image.Image, 0, len(cells))

	progress(0.45, fmt.Sprintf("normalizing %d frames to shared %.2fm scale and floor baseline", len(cells), worldH))
	for _, c := range cells {
		poseDir := filepath.Join(alignedRoot, c.pose.ID)
		if err := os.MkdirAll(poseDir, 0o755); err != nil {
			return nil, err
		}
		canvas := image.NewNRGBA(image.Rect(0, 0, frameSize, frameSize))
		alignedH := 0
		if !c.bbox.Empty() {
			desiredH := targetStandPx * c.pose.HeightRatio
			scale := desiredH / float64(c.bbox.Dy())
			// Clamp width so wide lunges/weapons never clip horizontal edges
			maxW := float64(frameSize) * 0.92
			if float64(c.bbox.Dx())*scale > maxW {
				scale = maxW / float64(c.bbox.Dx())
			}
			dstW := maxInt(1, int(math.Round(float64(c.bbox.Dx())*scale)))
			dstH := maxInt(1, int(math.Round(float64(c.bbox.Dy())*scale)))
			cropped := cropToNRGBA(c.img, c.bbox)
			resized := resizeBilinearNRGBA(cropped, dstW, dstH)
			// Center horizontally and lock bottom pixel row to exact shared baselineY
			dstX := (frameSize - dstW) / 2
			dstY := baselineY - dstH
			if dstY < 0 {
				dstY = 0
			}
			draw.Draw(canvas, image.Rect(dstX, dstY, dstX+dstW, dstY+dstH), resized, image.Point{}, draw.Over)
			alignedH = dstH
		}

		fname := fmt.Sprintf("v%d_f%d.png", c.viewIdx, c.frameIdx)
		outPath := filepath.Join(poseDir, fname)
		if err := imgops.WritePNG(outPath, canvas); err != nil {
			return nil, err
		}
		rel := filepath.ToSlash(filepath.Join("sprites", "aligned", c.pose.ID, fname))
		viewName := fmt.Sprintf("v%d", c.viewIdx)
		if c.viewIdx < len(spec.Views) {
			viewName = spec.Views[c.viewIdx]
		}
		audit.Frames = append(audit.Frames, FrameAudit{
			PoseID:      c.pose.ID,
			View:        viewName,
			ViewIndex:   c.viewIdx,
			FrameIndex:  c.frameIdx,
			File:        rel,
			RawBBoxW:    c.bbox.Dx(),
			RawBBoxH:    c.bbox.Dy(),
			AlignedH:    alignedH,
			BaselineY:   baselineY,
			HeightMeter: math.Round((float64(alignedH)/pxPerMeter)*1000) / 1000,
			Empty:       c.bbox.Empty(),
		})
		contactImgs = append(contactImgs, canvas)

		pf, ok := byPose[c.pose.ID]
		if !ok {
			pf = &poseFrames{pose: c.pose, byView: map[int][]*image.NRGBA{}}
			byPose[c.pose.ID] = pf
			poseOrder = append(poseOrder, c.pose.ID)
		}
		pf.byView[c.viewIdx] = append(pf.byView[c.viewIdx], canvas)
	}

	// Build contact sheet (4 columns = 4 cardinal directions side by side)
	progress(0.75, "writing contact_sheet.png proof")
	sheet := imgops.ContactSheet(contactImgs, numViews, 224, 224, 8)
	if err := imgops.WritePNG(filepath.Join(alignedRoot, "contact_sheet.png"), sheet); err != nil {
		return nil, err
	}

	// Optionally render stepped side-by-side 4-view animated MP4 preview via ffmpeg
	previewMP4 := ""
	if !opts.NoVideo {
		if _, ffErr := exec.LookPath("ffmpeg"); ffErr == nil {
			progress(0.85, "rendering stepped 4-view MP4 preview via ffmpeg")
			var strips []*image.NRGBA
			for _, pid := range poseOrder {
				pf := byPose[pid]
				maxF := 1
				for _, list := range pf.byView {
					if len(list) > maxF {
						maxF = len(list)
					}
				}
				reps := 1
				if maxF == 1 {
					reps = 3 // hold still poses briefly in the combined preview
				} else {
					reps = 2 // play loops twice
				}
				var poseStrips []*image.NRGBA
				for r := 0; r < reps; r++ {
					for f := 0; f < maxF; f++ {
						strip := makeSideBySideStrip(pf.byView, numViews, f, 256)
						strips = append(strips, strip)
						poseStrips = append(poseStrips, strip)
					}
				}
				if maxF > 1 {
					poseMP4 := filepath.Join(alignedRoot, pid+"_preview.mp4")
					_ = encodeSteppedMP4(ctx, poseStrips, pf.pose.FPS, poseMP4)
				}
			}
			outMP4 := filepath.Join(alignedRoot, "preview.mp4")
			if err := encodeSteppedMP4(ctx, strips, opts.FPS, outMP4); err == nil {
				previewMP4 = "sprites/aligned/preview.mp4"
				audit.PreviewMP4 = previewMP4
			}
		}
	}

	rawAudit, err := json.MarshalIndent(audit, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(alignedRoot, "alignment_audit.json"), append(rawAudit, '\n'), 0o644); err != nil {
		return nil, err
	}

	progress(1.0, fmt.Sprintf("aligned %d frames across %d poses", len(cells), activePoses))
	return map[string]any{
		"pose_count":     activePoses,
		"frame_count":    len(cells),
		"world_height_m": worldH,
		"px_per_meter":   audit.PxPerMeter,
		"contact_sheet":  "sprites/aligned/contact_sheet.png",
		"preview_mp4":    previewMP4,
		"ref_raw_h":      math.Round(refStandRawH*10) / 10,
	}, nil
}

func makeSideBySideStrip(byView map[int][]*image.NRGBA, numViews, frameIdx, tileSize int) *image.NRGBA {
	pad := 6
	w := numViews*tileSize + (numViews+1)*pad
	h := tileSize + 2*pad
	// Ensure even dimensions for H.264 yuv420p
	if w%2 != 0 {
		w++
	}
	if h%2 != 0 {
		h++
	}
	strip := image.NewNRGBA(image.Rect(0, 0, w, h))
	bg := color.NRGBA{28, 33, 44, 255}
	draw.Draw(strip, strip.Bounds(), &image.Uniform{bg}, image.Point{}, draw.Src)
	// Subtle floor baseline line
	floorY := pad + int(math.Round(float64(tileSize)*0.95))
	lineCol := color.NRGBA{72, 86, 112, 255}
	for x := 0; x < w; x++ {
		strip.SetNRGBA(x, floorY, lineCol)
	}
	for v := 0; v < numViews; v++ {
		list := byView[v]
		if len(list) == 0 {
			continue
		}
		src := list[frameIdx%len(list)]
		tile := resizeBilinearNRGBA(src, tileSize, tileSize)
		x0 := pad + v*(tileSize+pad)
		draw.Draw(strip, image.Rect(x0, pad, x0+tileSize, pad+tileSize), tile, image.Point{}, draw.Over)
	}
	return strip
}

func encodeSteppedMP4(ctx context.Context, frames []*image.NRGBA, fps float64, outPath string) error {
	if len(frames) == 0 {
		return fmt.Errorf("no frames")
	}
	if fps <= 0 {
		fps = 6
	}
	tmpDir, err := os.MkdirTemp("", "sprite-mp4-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()
	for i, f := range frames {
		if err := imgops.WritePNG(filepath.Join(tmpDir, fmt.Sprintf("f_%04d.png", i)), f); err != nil {
			return err
		}
	}
	cmd := exec.CommandContext(ctx, "ffmpeg",
		"-y",
		"-framerate", fmt.Sprintf("%.2f", fps),
		"-i", filepath.Join(tmpDir, "f_%04d.png"),
		"-c:v", "libx264",
		"-pix_fmt", "yuv420p",
		"-movflags", "+faststart",
		outPath,
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("ffmpeg failed: %w\n%s", err, string(out))
	}
	return nil
}

func cropToNRGBA(src image.Image, rect image.Rectangle) *image.NRGBA {
	dst := image.NewNRGBA(image.Rect(0, 0, rect.Dx(), rect.Dy()))
	draw.Draw(dst, dst.Bounds(), src, rect.Min, draw.Src)
	return dst
}

func alphaBBox(im *image.NRGBA) image.Rectangle {
	b := im.Bounds()
	minX, minY := b.Max.X, b.Max.Y
	maxX, maxY := b.Min.X, b.Min.Y
	found := false
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if im.NRGBAAt(x, y).A > 12 {
				if x < minX {
					minX = x
				}
				if y < minY {
					minY = y
				}
				if x+1 > maxX {
					maxX = x + 1
				}
				if y+1 > maxY {
					maxY = y + 1
				}
				found = true
			}
		}
	}
	if !found {
		return image.Rectangle{}
	}
	return image.Rect(minX, minY, maxX, maxY)
}

func resizeBilinearNRGBA(src *image.NRGBA, dstW, dstH int) *image.NRGBA {
	sb := src.Bounds()
	sw, sh := sb.Dx(), sb.Dy()
	dst := image.NewNRGBA(image.Rect(0, 0, dstW, dstH))
	if sw == 0 || sh == 0 || dstW == 0 || dstH == 0 {
		return dst
	}
	for y := 0; y < dstH; y++ {
		sy := (float64(y)+0.5)*float64(sh)/float64(dstH) - 0.5
		y0 := int(math.Floor(sy))
		y1 := y0 + 1
		fy := sy - float64(y0)
		if y0 < 0 {
			y0, fy = 0, 0
		}
		if y1 >= sh {
			y1 = sh - 1
		}
		for x := 0; x < dstW; x++ {
			sx := (float64(x)+0.5)*float64(sw)/float64(dstW) - 0.5
			x0 := int(math.Floor(sx))
			x1 := x0 + 1
			fx := sx - float64(x0)
			if x0 < 0 {
				x0, fx = 0, 0
			}
			if x1 >= sw {
				x1 = sw - 1
			}
			c00 := src.NRGBAAt(sb.Min.X+x0, sb.Min.Y+y0)
			c10 := src.NRGBAAt(sb.Min.X+x1, sb.Min.Y+y0)
			c01 := src.NRGBAAt(sb.Min.X+x0, sb.Min.Y+y1)
			c11 := src.NRGBAAt(sb.Min.X+x1, sb.Min.Y+y1)

			// Premultiplied bilinear interpolation to avoid dark fringe halos along transparent edges
			w00 := (1 - fx) * (1 - fy)
			w10 := fx * (1 - fy)
			w01 := (1 - fx) * fy
			w11 := fx * fy

			a00, a10, a01, a11 := float64(c00.A), float64(c10.A), float64(c01.A), float64(c11.A)
			a := w00*a00 + w10*a10 + w01*a01 + w11*a11
			if a <= 0.5 {
				continue
			}
			r := (w00*float64(c00.R)*a00 + w10*float64(c10.R)*a10 + w01*float64(c01.R)*a01 + w11*float64(c11.R)*a11) / a
			g := (w00*float64(c00.G)*a00 + w10*float64(c10.G)*a10 + w01*float64(c01.G)*a01 + w11*float64(c11.G)*a11) / a
			b := (w00*float64(c00.B)*a00 + w10*float64(c10.B)*a10 + w01*float64(c01.B)*a01 + w11*float64(c11.B)*a11) / a
			dst.SetNRGBA(x, y, color.NRGBA{
				R: clampU8(r),
				G: clampU8(g),
				B: clampU8(b),
				A: clampU8(a),
			})
		}
	}
	return dst
}

func clampU8(v float64) uint8 {
	if v <= 0 {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return uint8(math.Round(v))
}

func medianFloat(vals []float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	cp := append([]float64(nil), vals...)
	sort.Float64s(cp)
	mid := len(cp) / 2
	if len(cp)%2 == 1 {
		return cp[mid]
	}
	return 0.5 * (cp[mid-1] + cp[mid])
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
