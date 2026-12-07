package imgops

import (
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
)

// OKLab represents a perceptually uniform color coordinate.
type OKLab struct {
	L, A, B float64
}

func srgbToLinear(u uint8) float64 {
	c := float64(u) / 255.0
	if c <= 0.04045 {
		return c / 12.92
	}
	return math.Pow((c+0.055)/1.055, 2.4)
}

func linearToSRGB(c float64) uint8 {
	if c <= 0 {
		return 0
	}
	if c >= 1 {
		return 255
	}
	var s float64
	if c <= 0.0031308 {
		s = 12.92 * c
	} else {
		s = 1.055*math.Pow(c, 1.0/2.4) - 0.055
	}
	return uint8(math.Round(s * 255.0))
}

// SRGBToOKLab converts an 8-bit sRGB color into Björn Ottosson's OKLab space.
func SRGBToOKLab(r, g, b uint8) OKLab {
	lr, lg, lb := srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)
	l := 0.4122214708*lr + 0.5363325363*lg + 0.0514459929*lb
	m := 0.2119034982*lr + 0.6806995451*lg + 0.1073969566*lb
	s := 0.0883024619*lr + 0.2817188376*lg + 0.6299787005*lb
	l_, m_, s_ := math.Cbrt(l), math.Cbrt(m), math.Cbrt(s)
	return OKLab{
		L: 0.2104542553*l_ + 0.7936177850*m_ - 0.0040720468*s_,
		A: 1.9779984951*l_ - 2.4285922050*m_ + 0.4505937099*s_,
		B: 0.0259040371*l_ + 0.7827717662*m_ - 0.8086757660*s_,
	}
}

// OKLabToSRGB converts an OKLab coordinate back to 8-bit sRGB.
func OKLabToSRGB(c OKLab) (uint8, uint8, uint8) {
	l_ := c.L + 0.3963377774*c.A + 0.2158037573*c.B
	m_ := c.L - 0.1055613458*c.A - 0.0638541728*c.B
	s_ := c.L - 0.0894841775*c.A - 1.2914855480*c.B
	l, m, s := l_*l_*l_, m_*m_*m_, s_*s_*s_
	lr := +4.0767416621*l - 3.3077115913*m + 0.2309699292*s
	lg := -1.2684380046*l + 2.6097574011*m - 0.3413193965*s
	lb := -0.0041960863*l - 0.7034186147*m + 1.7076147010*s
	return linearToSRGB(lr), linearToSRGB(lg), linearToSRGB(lb)
}

// PaletteGrade projects opaque pixels toward the nearest palette color in OKLab space with blend strength in [0,1].
func PaletteGrade(src image.Image, palette []color.NRGBA, strength float64) *image.NRGBA {
	dst := toNRGBA(src)
	if len(palette) == 0 || strength <= 0 {
		return dst
	}
	if strength > 1 {
		strength = 1
	}
	palLab := make([]OKLab, len(palette))
	for i, p := range palette {
		palLab[i] = SRGBToOKLab(p.R, p.G, p.B)
	}
	b := dst.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := dst.NRGBAAt(x, y)
			if c.A == 0 {
				continue
			}
			lab := SRGBToOKLab(c.R, c.G, c.B)
			bestIdx := 0
			bestDist := math.MaxFloat64
			for i, pl := range palLab {
				dl, da, db := lab.L-pl.L, lab.A-pl.A, lab.B-pl.B
				d := dl*dl + da*da + db*db
				if d < bestDist {
					bestDist = d
					bestIdx = i
				}
			}
			target := palLab[bestIdx]
			blended := OKLab{
				L: lab.L + (target.L-lab.L)*strength,
				A: lab.A + (target.A-lab.A)*strength,
				B: lab.B + (target.B-lab.B)*strength,
			}
			nr, ng, nb := OKLabToSRGB(blended)
			dst.SetNRGBA(x, y, color.NRGBA{R: nr, G: ng, B: nb, A: c.A})
		}
	}
	return dst
}

// FloodCutout removes a uniform border-connected background via corner-seeded BFS.
func FloodCutout(src image.Image, tolerance uint8) *image.NRGBA {
	dst := toNRGBA(src)
	b := dst.Bounds()
	w, h := b.Dx(), b.Dy()
	if w == 0 || h == 0 {
		return dst
	}
	bg := dst.NRGBAAt(b.Min.X, b.Min.Y)
	tol := int(tolerance)
	within := func(c color.NRGBA) bool {
		if c.A == 0 {
			return true
		}
		dr := absInt(int(c.R) - int(bg.R))
		dg := absInt(int(c.G) - int(bg.G))
		db := absInt(int(c.B) - int(bg.B))
		return dr <= tol && dg <= tol && db <= tol
	}

	visited := make([]bool, w*h)
	type pt struct{ x, y int }
	queue := make([]pt, 0, w*2+h*2)
	push := func(x, y int) {
		idx := y*w + x
		if visited[idx] {
			return
		}
		if within(dst.NRGBAAt(b.Min.X+x, b.Min.Y+y)) {
			visited[idx] = true
			queue = append(queue, pt{x, y})
		}
	}
	for x := 0; x < w; x++ {
		push(x, 0)
		push(x, h-1)
	}
	for y := 0; y < h; y++ {
		push(0, y)
		push(w-1, y)
	}
	dirs := [4]pt{{1, 0}, {-1, 0}, {0, 1}, {0, -1}}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		dst.SetNRGBA(b.Min.X+cur.x, b.Min.Y+cur.y, color.NRGBA{})
		for _, d := range dirs {
			nx, ny := cur.x+d.x, cur.y+d.y
			if nx >= 0 && nx < w && ny >= 0 && ny < h {
				push(nx, ny)
			}
		}
	}
	return dst
}

// Despeckle clears opaque pixels that have fewer than minNeighbors opaque 8-neighbors.
func Despeckle(src image.Image, minNeighbors int) *image.NRGBA {
	in := toNRGBA(src)
	dst := toNRGBA(src)
	b := in.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if in.NRGBAAt(x, y).A == 0 {
				continue
			}
			n := 0
			for dy := -1; dy <= 1; dy++ {
				for dx := -1; dx <= 1; dx++ {
					if dx == 0 && dy == 0 {
						continue
					}
					nx, ny := x+dx, y+dy
					if nx >= b.Min.X && nx < b.Max.X && ny >= b.Min.Y && ny < b.Max.Y {
						if in.NRGBAAt(nx, ny).A > 16 {
							n++
						}
					}
				}
			}
			if n < minNeighbors {
				dst.SetNRGBA(x, y, color.NRGBA{})
			}
		}
	}
	return dst
}

// PixelReduce downsamples src to (outW, outH) using crisp box-center / alpha-majority sampling for pixel art.
func PixelReduce(src image.Image, outW, outH int) *image.NRGBA {
	in := toNRGBA(src)
	b := in.Bounds()
	dst := image.NewNRGBA(image.Rect(0, 0, outW, outH))
	if outW <= 0 || outH <= 0 || b.Dx() == 0 || b.Dy() == 0 {
		return dst
	}
	scaleX := float64(b.Dx()) / float64(outW)
	scaleY := float64(b.Dy()) / float64(outH)
	for y := 0; y < outH; y++ {
		sy := b.Min.Y + int((float64(y)+0.5)*scaleY)
		if sy >= b.Max.Y {
			sy = b.Max.Y - 1
		}
		for x := 0; x < outW; x++ {
			sx := b.Min.X + int((float64(x)+0.5)*scaleX)
			if sx >= b.Max.X {
				sx = b.Max.X - 1
			}
			dst.SetNRGBA(x, y, in.NRGBAAt(sx, sy))
		}
	}
	return dst
}

// SheetAtlas is a TexturePacker JSON-Hash compatible sprite sheet manifest.
type SheetAtlas struct {
	Frames map[string]SheetFrame `json:"frames"`
	Meta   SheetMeta             `json:"meta"`
}

// SheetFrame defines one frame rectangle in the packed sheet.
type SheetFrame struct {
	Frame SheetRect `json:"frame"`
}

// SheetRect is a pixel rectangle.
type SheetRect struct {
	X int `json:"x"`
	Y int `json:"y"`
	W int `json:"w"`
	H int `json:"h"`
}

// SheetMeta records atlas image dimensions and format.
type SheetMeta struct {
	App     string `json:"app"`
	Image   string `json:"image"`
	Columns int    `json:"columns"`
	Rows    int    `json:"rows"`
	CellW   int    `json:"cellW"`
	CellH   int    `json:"cellH"`
	Size    struct {
		W int `json:"w"`
		H int `json:"h"`
	} `json:"size"`
}

// TightUnionBounds computes the minimal non-transparent bounding box across all frames.
func TightUnionBounds(frames []*image.NRGBA) image.Rectangle {
	minX, minY := math.MaxInt, math.MaxInt
	maxX, maxY := -1, -1
	for _, fr := range frames {
		b := fr.Bounds()
		for y := b.Min.Y; y < b.Max.Y; y++ {
			for x := b.Min.X; x < b.Max.X; x++ {
				if fr.NRGBAAt(x, y).A > 0 {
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
				}
			}
		}
	}
	if maxX <= minX || maxY <= minY {
		if len(frames) > 0 {
			return frames[0].Bounds()
		}
		return image.Rectangle{}
	}
	return image.Rect(minX, minY, maxX, maxY)
}

// PackSpriteSheet packs frame images using their tight-union bounding box into a grid PNG and JSON atlas.
func PackSpriteSheet(names []string, imgs []image.Image, cols, padding int, imageName string) (*image.NRGBA, SheetAtlas, error) {
	if len(imgs) == 0 {
		return nil, SheetAtlas{}, fmt.Errorf("no frames to pack")
	}
	nrgbas := make([]*image.NRGBA, len(imgs))
	for i, im := range imgs {
		nrgbas[i] = toNRGBA(im)
	}
	union := TightUnionBounds(nrgbas)
	cellW := union.Dx() + padding*2
	cellH := union.Dy() + padding*2
	if cols <= 0 {
		cols = int(math.Ceil(math.Sqrt(float64(len(imgs)))))
	}
	rows := (len(imgs) + cols - 1) / cols
	sheetW := cols * cellW
	sheetH := rows * cellH
	out := image.NewNRGBA(image.Rect(0, 0, sheetW, sheetH))

	atlas := SheetAtlas{
		Frames: make(map[string]SheetFrame, len(imgs)),
		Meta: SheetMeta{
			App:     "asset-studio",
			Image:   imageName,
			Columns: cols,
			Rows:    rows,
			CellW:   cellW,
			CellH:   cellH,
		},
	}
	atlas.Meta.Size.W = sheetW
	atlas.Meta.Size.H = sheetH

	for i, fr := range nrgbas {
		c := i % cols
		r := i / cols
		dstRect := image.Rect(c*cellW+padding, r*cellH+padding, c*cellW+padding+union.Dx(), r*cellH+padding+union.Dy())
		draw.Draw(out, dstRect, fr, union.Min, draw.Src)
		name := fmt.Sprintf("frame_%03d", i)
		if i < len(names) && names[i] != "" {
			name = names[i]
		}
		atlas.Frames[name] = SheetFrame{
			Frame: SheetRect{X: c * cellW, Y: r * cellH, W: cellW, H: cellH},
		}
	}
	return out, atlas, nil
}

// ContactSheet builds a uniform grid montage from arbitrary images (resizing each cell via PixelReduce).
func ContactSheet(imgs []image.Image, cols, thumbW, thumbH, pad int) *image.NRGBA {
	if len(imgs) == 0 {
		return image.NewNRGBA(image.Rect(0, 0, 1, 1))
	}
	if cols <= 0 {
		cols = int(math.Ceil(math.Sqrt(float64(len(imgs)))))
	}
	rows := (len(imgs) + cols - 1) / cols
	w := cols*(thumbW+pad) + pad
	h := rows*(thumbH+pad) + pad
	out := image.NewNRGBA(image.Rect(0, 0, w, h))
	bg := color.NRGBA{R: 18, G: 20, B: 26, A: 255}
	draw.Draw(out, out.Bounds(), &image.Uniform{C: bg}, image.Point{}, draw.Src)

	for i, im := range imgs {
		c := i % cols
		r := i / cols
		thumb := PixelReduce(im, thumbW, thumbH)
		dstRect := image.Rect(pad+c*(thumbW+pad), pad+r*(thumbH+pad), pad+c*(thumbW+pad)+thumbW, pad+r*(thumbH+pad)+thumbH)
		draw.Draw(out, dstRect, thumb, image.Point{}, draw.Over)
	}
	return out
}

// ReadPNG loads a PNG file from disk.
func ReadPNG(path string) (image.Image, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	return png.Decode(f)
}

// WritePNG saves an image as PNG creating parent directories if needed.
func WritePNG(path string, img image.Image) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	return png.Encode(f, img)
}

// BatchSpec represents an `asset-studio/batch-spec/1` 2D study specification.
type BatchSpec struct {
	Schema       string           `json:"schema"`
	Study        string           `json:"study"`
	Style        string           `json:"style,omitempty"`
	PromptPrefix string           `json:"promptPrefix,omitempty"`
	PromptSuffix string           `json:"promptSuffix,omitempty"`
	Seeds        []int64          `json:"seeds,omitempty"`
	Items        []BatchSpecItem  `json:"items"`
}

// BatchSpecItem defines one subject entry inside a 2D batch study.
type BatchSpecItem struct {
	ID     string  `json:"id"`
	Prompt string  `json:"prompt"`
	Seeds  []int64 `json:"seeds,omitempty"`
}

// BatchTask is one expanded concrete (item × seed) generation task.
type BatchTask struct {
	ID     string `json:"id"`
	ItemID string `json:"itemId"`
	Seed   int64  `json:"seed"`
	Prompt string `json:"prompt"`
}

// LoadBatchSpec reads and expands an `asset-studio/batch-spec/1` file into concrete tasks.
func LoadBatchSpec(path string) (*BatchSpec, []BatchTask, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, err
	}
	var spec BatchSpec
	if err := json.Unmarshal(raw, &spec); err != nil {
		return nil, nil, err
	}
	var tasks []BatchTask
	for _, it := range spec.Items {
		seeds := it.Seeds
		if len(seeds) == 0 {
			seeds = spec.Seeds
		}
		if len(seeds) == 0 {
			seeds = []int64{42}
		}
		parts := []string{}
		if spec.PromptPrefix != "" {
			parts = append(parts, strings.TrimSpace(spec.PromptPrefix))
		}
		if it.Prompt != "" {
			parts = append(parts, strings.TrimSpace(it.Prompt))
		}
		if spec.PromptSuffix != "" {
			parts = append(parts, strings.TrimSpace(spec.PromptSuffix))
		}
		prompt := strings.Join(parts, ", ")
		for _, sd := range seeds {
			tasks = append(tasks, BatchTask{
				ID:     fmt.Sprintf("%s_s%d", it.ID, sd),
				ItemID: it.ID,
				Seed:   sd,
				Prompt: prompt,
			})
		}
	}
	return &spec, tasks, nil
}

func toNRGBA(src image.Image) *image.NRGBA {
	b := src.Bounds()
	dst := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(dst, dst.Bounds(), src, b.Min, draw.Src)
	return dst
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}
