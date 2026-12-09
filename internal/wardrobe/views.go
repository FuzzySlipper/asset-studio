package wardrobe

import (
	"fmt"
	"image"
	"image/color"
	_ "image/jpeg"
	"image/png"
	"math"
	"os"
	"path/filepath"
)

// MultiviewSet maps canonical turnaround directions to local file paths.
type MultiviewSet struct {
	Front string
	Left  string
	Back  string
	Right string
}

// NonEmptyCount returns how many canonical views are populated.
func (m MultiviewSet) NonEmptyCount() int {
	n := 0
	for _, s := range []string{m.Front, m.Left, m.Back, m.Right} {
		if s != "" {
			n++
		}
	}
	return n
}

// ResolveMultiviewSet builds a Front/Left/Back/Right set from explicit view flags or
// positional ImagePaths ([front, left, back, right]).
func ResolveMultiviewSet(opts GenerateOptions) MultiviewSet {
	mv := MultiviewSet{
		Front: opts.FrontImage,
		Left:  opts.LeftImage,
		Back:  opts.BackImage,
		Right: opts.RightImage,
	}
	if mv.NonEmptyCount() == 0 && len(opts.ImagePaths) > 0 {
		if len(opts.ImagePaths) >= 1 {
			mv.Front = opts.ImagePaths[0]
		}
		if len(opts.ImagePaths) >= 2 {
			mv.Left = opts.ImagePaths[1]
		}
		if len(opts.ImagePaths) >= 3 {
			mv.Back = opts.ImagePaths[2]
		}
		if len(opts.ImagePaths) >= 4 {
			mv.Right = opts.ImagePaths[3]
		}
	}
	return mv
}

// PrepareMultiviewImages tight-crops transparent RGBA cutouts with a shared scale across all
// provided views, composites them onto a solid background (black for Pixal3D MV, white for
// Hunyuan3D MV), optionally mirrors Left->Right when mirrorSide is true and Right is empty,
// and writes 1024x1024 PNGs into outDir.
func PrepareMultiviewImages(mv MultiviewSet, outDir, prefix string, bg color.RGBA, padFactor float64, mirrorSide bool) (MultiviewSet, error) {
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return MultiviewSet{}, err
	}
	if padFactor <= 0 {
		padFactor = 1.10
	}

	raw := map[string]*image.NRGBA{}
	loadView := func(key, path string) error {
		if path == "" {
			return nil
		}
		f, err := os.Open(path)
		if err != nil {
			return fmt.Errorf("open %s view %s: %w", key, path, err)
		}
		defer f.Close()
		img, _, err := image.Decode(f)
		if err != nil {
			return fmt.Errorf("decode %s view %s: %w", key, path, err)
		}
		raw[key] = toNRGBA(img)
		return nil
	}
	for _, pair := range [][2]string{{"front", mv.Front}, {"left", mv.Left}, {"back", mv.Back}, {"right", mv.Right}} {
		if err := loadView(pair[0], pair[1]); err != nil {
			return MultiviewSet{}, err
		}
	}
	if mirrorSide && raw["left"] != nil && raw["right"] == nil {
		raw["right"] = flipHorizontal(raw["left"])
	}
	if len(raw) == 0 {
		return MultiviewSet{}, fmt.Errorf("at least one view image is required")
	}

	crops := map[string]*image.NRGBA{}
	maxDim := 1
	for k, im := range raw {
		c := tightAlphaCrop(im, 16)
		crops[k] = c
		b := c.Bounds()
		if b.Dx() > maxDim {
			maxDim = b.Dx()
		}
		if b.Dy() > maxDim {
			maxDim = b.Dy()
		}
	}

	const canvasSize = 1024
	scale := (float64(canvasSize) / padFactor) / float64(maxDim)

	out := MultiviewSet{}
	for _, key := range []string{"front", "left", "back", "right"} {
		c, ok := crops[key]
		if !ok {
			continue
		}
		b := c.Bounds()
		nw := max(1, int(math.Round(float64(b.Dx())*scale)))
		nh := max(1, int(math.Round(float64(b.Dy())*scale)))
		resized := resizeBilinear(c, nw, nh)

		canvas := image.NewRGBA(image.Rect(0, 0, canvasSize, canvasSize))
		for y := 0; y < canvasSize; y++ {
			for x := 0; x < canvasSize; x++ {
				canvas.SetRGBA(x, y, bg)
			}
		}
		ox := (canvasSize - nw) / 2
		oy := (canvasSize - nh) / 2
		for y := 0; y < nh; y++ {
			dy := oy + y
			if dy < 0 || dy >= canvasSize {
				continue
			}
			for x := 0; x < nw; x++ {
				dx := ox + x
				if dx < 0 || dx >= canvasSize {
					continue
				}
				src := resized.NRGBAAt(x, y)
				if src.A == 0 {
					continue
				}
				a := float64(src.A) / 255.0
				inv := 1.0 - a
				r := uint8(math.Round(float64(src.R)*a + float64(bg.R)*inv))
				g := uint8(math.Round(float64(src.G)*a + float64(bg.G)*inv))
				bl := uint8(math.Round(float64(src.B)*a + float64(bg.B)*inv))
				canvas.SetRGBA(dx, dy, color.RGBA{R: r, G: g, B: bl, A: 255})
			}
		}

		dstPath := filepath.Join(outDir, fmt.Sprintf("%s_%s.png", prefix, key))
		f, err := os.Create(dstPath)
		if err != nil {
			return MultiviewSet{}, err
		}
		if err := png.Encode(f, canvas); err != nil {
			_ = f.Close()
			return MultiviewSet{}, err
		}
		if err := f.Close(); err != nil {
			return MultiviewSet{}, err
		}
		switch key {
		case "front":
			out.Front = dstPath
		case "left":
			out.Left = dstPath
		case "back":
			out.Back = dstPath
		case "right":
			out.Right = dstPath
		}
	}
	return out, nil
}

func toNRGBA(src image.Image) *image.NRGBA {
	if n, ok := src.(*image.NRGBA); ok {
		return n
	}
	b := src.Bounds()
	dst := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	for y := 0; y < b.Dy(); y++ {
		for x := 0; x < b.Dx(); x++ {
			dst.Set(x, y, src.At(b.Min.X+x, b.Min.Y+y))
		}
	}
	return dst
}

func flipHorizontal(src *image.NRGBA) *image.NRGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			dst.SetNRGBA(w-1-x, y, src.NRGBAAt(b.Min.X+x, b.Min.Y+y))
		}
	}
	return dst
}

func tightAlphaCrop(src *image.NRGBA, alphaThresh uint8) *image.NRGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	minX, minY := w, h
	maxX, maxY := -1, -1
	hasTransparent := false
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			a := src.NRGBAAt(b.Min.X+x, b.Min.Y+y).A
			if a <= alphaThresh {
				hasTransparent = true
			} else {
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
			}
		}
	}
	// If opaque image (no alpha channel cutout), keep full frame as-is
	if !hasTransparent || maxX < minX || maxY < minY {
		return src
	}
	cw, ch := maxX-minX+1, maxY-minY+1
	dst := image.NewNRGBA(image.Rect(0, 0, cw, ch))
	for y := 0; y < ch; y++ {
		for x := 0; x < cw; x++ {
			dst.SetNRGBA(x, y, src.NRGBAAt(b.Min.X+minX+x, b.Min.Y+minY+y))
		}
	}
	return dst
}

func resizeBilinear(src *image.NRGBA, dstW, dstH int) *image.NRGBA {
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	dst := image.NewNRGBA(image.Rect(0, 0, dstW, dstH))
	if sw == 0 || sh == 0 || dstW == 0 || dstH == 0 {
		return dst
	}
	scaleX := float64(sw) / float64(dstW)
	scaleY := float64(sh) / float64(dstH)
	for y := 0; y < dstH; y++ {
		sy := (float64(y)+0.5)*scaleY - 0.5
		y0 := int(math.Floor(sy))
		fy := sy - float64(y0)
		y1 := y0 + 1
		if y0 < 0 {
			y0 = 0
		}
		if y1 >= sh {
			y1 = sh - 1
		}
		for x := 0; x < dstW; x++ {
			sx := (float64(x)+0.5)*scaleX - 0.5
			x0 := int(math.Floor(sx))
			fx := sx - float64(x0)
			x1 := x0 + 1
			if x0 < 0 {
				x0 = 0
			}
			if x1 >= sw {
				x1 = sw - 1
			}
			c00 := src.NRGBAAt(b.Min.X+x0, b.Min.Y+y0)
			c10 := src.NRGBAAt(b.Min.X+x1, b.Min.Y+y0)
			c01 := src.NRGBAAt(b.Min.X+x0, b.Min.Y+y1)
			c11 := src.NRGBAAt(b.Min.X+x1, b.Min.Y+y1)

			w00 := (1 - fx) * (1 - fy)
			w10 := fx * (1 - fy)
			w01 := (1 - fx) * fy
			w11 := fx * fy

			a := w00*float64(c00.A) + w10*float64(c10.A) + w01*float64(c01.A) + w11*float64(c11.A)
			if a <= 0.5 {
				continue
			}
			// Premultiplied RGB interpolation prevents dark/white fringe halos on alpha edges
			p00, p10, p01, p11 := w00*float64(c00.A), w10*float64(c10.A), w01*float64(c01.A), w11*float64(c11.A)
			r := (p00*float64(c00.R) + p10*float64(c10.R) + p01*float64(c01.R) + p11*float64(c11.R)) / a
			g := (p00*float64(c00.G) + p10*float64(c10.G) + p01*float64(c01.G) + p11*float64(c11.G)) / a
			bl := (p00*float64(c00.B) + p10*float64(c10.B) + p01*float64(c01.B) + p11*float64(c11.B)) / a
			dst.SetNRGBA(x, y, color.NRGBA{
				R: uint8(math.Min(255, math.Max(0, math.Round(r)))),
				G: uint8(math.Min(255, math.Max(0, math.Round(g)))),
				B: uint8(math.Min(255, math.Max(0, math.Round(bl)))),
				A: uint8(math.Min(255, math.Max(0, math.Round(a)))),
			})
		}
	}
	return dst
}
