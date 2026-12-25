package voxelkit

import (
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	_ "image/png" // the format masks come in
	"math"
	"os"
	"strconv"
	"strings"
)

// Relief is a relief of half cubes as a surface set writes it.
type Relief struct {
	Picture []string `json:"picture"`
	Border  int      `json:"border,omitempty"`
	Wear    float64  `json:"wear,omitempty"`
}

// ImportOptions says how a picture is made of an image.
type ImportOptions struct {
	Width, Height int     // in half cubes
	Threshold     float64 // from 0 to 1: what is as bright or brighter stands
	Invert        bool    // bright is cut and dark stands
}

// MaxPicture is the most half cubes a picture is imported at along a side.
const MaxPicture = 512

// ImportPNG makes a picture of the PNG at path.
func ImportPNG(path string, options ImportOptions) ([]string, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	img, format, err := image.Decode(file)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if format != "png" {
		return nil, fmt.Errorf("%s is a %s, not a PNG", path, format)
	}
	return ImportImage(img, options)
}

// ImportImage makes a picture of an image: each half cube is the mean brightness (Rec. 709, clear pixels dark) of the
// part of the image it covers. The lab does the same sums in the browser, and both are held to one set of fixtures.
func ImportImage(img image.Image, options ImportOptions) ([]string, error) {
	if options.Width < 1 || options.Height < 1 || options.Width > MaxPicture || options.Height > MaxPicture {
		return nil, fmt.Errorf("a picture is 1 to %d half cubes wide and high, not %d by %d", MaxPicture, options.Width, options.Height)
	}
	if !(options.Threshold >= 0 && options.Threshold <= 1) {
		return nil, fmt.Errorf("the threshold runs from 0 to 1, not %g", options.Threshold)
	}
	bounds := img.Bounds()
	width, height := bounds.Dx(), bounds.Dy()
	if width < 1 || height < 1 {
		return nil, fmt.Errorf("the image is empty")
	}
	light := make([]float64, width*height)
	for y := range height {
		for x := range width {
			c := color.NRGBAModel.Convert(img.At(bounds.Min.X+x, bounds.Min.Y+y)).(color.NRGBA)
			bright := (0.2126*float64(c.R) + 0.7152*float64(c.G) + 0.0722*float64(c.B)) / 255
			light[y*width+x] = bright * float64(c.A) / 255
		}
	}
	rows := make([]string, options.Height)
	for row := range rows {
		line := make([]byte, options.Width)
		top, bottom := span(row, options.Height, height)
		for column := range line {
			left, right := span(column, options.Width, width)
			sum, area := 0.0, 0.0
			for y := int(top); y < min(height, int(math.Ceil(bottom))); y++ {
				tall := min(bottom, float64(y+1)) - max(top, float64(y))
				for x := int(left); x < min(width, int(math.Ceil(right))); x++ {
					covered := tall * (min(right, float64(x+1)) - max(left, float64(x)))
					sum += covered * light[y*width+x]
					area += covered
				}
			}
			// A flat image right at the threshold must not turn on the last bit of the sum.
			stands := area > 0 && sum/area >= options.Threshold-1e-9
			line[column] = '#'
			if stands == options.Invert {
				line[column] = '.'
			}
		}
		rows[row] = string(line)
	}
	return rows, nil
}

func span(index, count, size int) (float64, float64) {
	return float64(index*size) / float64(count), float64((index+1)*size) / float64(count)
}

// ReliefID is a name as definitions have them: small letters, digits and underscores.
func ReliefID(name string) string {
	var id strings.Builder
	for _, r := range strings.ToLower(name) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			id.WriteRune(r)
		} else if id.Len() > 0 && !strings.HasSuffix(id.String(), "_") {
			id.WriteByte('_')
		}
	}
	if trimmed := strings.Trim(id.String(), "_"); trimmed != "" {
		return trimmed
	}
	return "relief"
}

// Warnings are what Validate would say of the relief once it is in a set.
func (r Relief) Warnings() []string {
	report := Report{}
	rows := make([]any, len(r.Picture))
	for i, row := range r.Picture {
		rows[i] = row
	}
	spec := map[string]any{"picture": rows, "border": json.Number(strconv.Itoa(r.Border))}
	checker{report: &report}.checkRelief(spec, "")
	out := []string{}
	for _, found := range append(report.Problems, report.Warnings...) {
		out = append(out, found.Message)
	}
	return out
}

// Snippet is the relief as an entry of a set's "reliefs", a row to a line.
func (r Relief) Snippet(id string) string {
	var out strings.Builder
	fmt.Fprintf(&out, "%q: {\n  \"picture\": [\n", id)
	for i, row := range r.Picture {
		comma := ","
		if i == len(r.Picture)-1 {
			comma = ""
		}
		fmt.Fprintf(&out, "    %q%s\n", row, comma)
	}
	out.WriteString("  ]")
	if r.Border > 0 {
		fmt.Fprintf(&out, ",\n  \"border\": %d", r.Border)
	}
	if r.Wear > 0 {
		fmt.Fprintf(&out, ",\n  \"wear\": %s", strconv.FormatFloat(r.Wear, 'g', -1, 64))
	}
	out.WriteString("\n}")
	return out.String()
}
