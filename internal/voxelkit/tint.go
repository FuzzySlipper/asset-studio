package voxelkit

import (
	"fmt"
	"image"
	"image/color"
	"math"
	"os"
	"sync"
	"time"
)

// A tint only takes light away, so a bright one over a texture that is dark, or strongly of another colour, comes out as
// mud. From how bright and coloured a tint is meant to be bright, and what of a texture then spoils it, in Oklab: as
// `muddied` in the lab's palette.ts.
const (
	brightTint    = 0.55
	paleTint      = 0.05
	darkTexture   = 0.36
	strongTexture = 0.1
)

type light [3]float64

// checkTint warns where a surface does not have the colour that its tint says.
func (c checker) checkTint(surface map[string]any, picture, path string) {
	given := text(surface["color"])
	if _, glows := surface["glow"]; glows || !wholeColor.MatchString(given) {
		return
	}
	mean, ok := meanLight(picture)
	if !ok {
		return
	}
	var r, g, b uint8
	_, _ = fmt.Sscanf(given, "#%02x%02x%02x", &r, &g, &b)
	tint := light{linear(r), linear(g), linear(b)}
	why := muddied(tint, mean)
	if why == "" {
		return
	}
	c.warn(path+".color", "'%s' comes out as %s: a tint takes light away, and the texture is %s (%s as a whole). Give it a pale grey texture, or no color. `studio voxel sample-palette` makes both.",
		given, hexOf(light{mean[0] * tint[0], mean[1] * tint[1], mean[2] * tint[2]}), why, hexOf(mean))
}

func muddied(tint, mean light) string {
	t, m := labOf(tint), labOf(mean)
	bright := math.Hypot(t[1], t[2])
	if t[0] < brightTint || bright < paleTint {
		return ""
	}
	if m[0] < darkTexture {
		return "dark"
	}
	strength := math.Hypot(m[1], m[2])
	along := (t[1]*m[1] + t[2]*m[2]) / (bright * math.Max(strength, 1e-6))
	if strength > strongTexture && along < 0.7 {
		return "strongly coloured"
	}
	return ""
}

func linear(b uint8) float64 {
	part := float64(b) / 255
	if part <= 0.04045 {
		return part / 12.92
	}
	return math.Pow((part+0.055)/1.055, 2.4)
}

func hexOf(l light) string {
	bytes := [3]int{}
	for i, part := range l {
		shown := part * 12.92
		if part > 0.0031308 {
			shown = 1.055*math.Pow(part, 1/2.4) - 0.055
		}
		bytes[i] = int(math.Round(math.Max(0, math.Min(1, shown)) * 255))
	}
	return fmt.Sprintf("#%02x%02x%02x", bytes[0], bytes[1], bytes[2])
}

func labOf(c light) [3]float64 {
	l := math.Cbrt(0.4122214708*c[0] + 0.5363325363*c[1] + 0.0514459929*c[2])
	m := math.Cbrt(0.2119034982*c[0] + 0.6806995451*c[1] + 0.1073969566*c[2])
	s := math.Cbrt(0.0883024619*c[0] + 0.2817188376*c[1] + 0.6299787005*c[2])
	return [3]float64{0.2104542553*l + 0.793617785*m - 0.0040720468*s, 1.9779984951*l - 2.428592205*m + 0.4505937099*s, 0.0259040371*l + 0.7827717662*m - 0.808675766*s}
}

// means are kept by path for as long as the file stays the same: the lab has a file checked after every edit.
var means sync.Map

type keptMean struct {
	changed time.Time
	size    int64
	light   light
	ok      bool
}

// meanLight is the mean colour of a picture, from no more than about 64 by 64 of its pixels.
func meanLight(path string) (light, bool) {
	info, err := os.Stat(path)
	if err != nil {
		return light{}, false
	}
	if kept, there := means.Load(path); there {
		if one := kept.(keptMean); one.changed.Equal(info.ModTime()) && one.size == info.Size() {
			return one.light, one.ok
		}
	}
	mean := keptMean{changed: info.ModTime(), size: info.Size()}
	if file, err := os.Open(path); err == nil {
		img, _, err := image.Decode(file)
		_ = file.Close()
		if err == nil && !img.Bounds().Empty() {
			mean.light, mean.ok = meanOf(img), true
		}
	}
	means.Store(path, mean)
	return mean.light, mean.ok
}

func meanOf(img image.Image) light {
	bounds := img.Bounds()
	stepX, stepY := max(1, bounds.Dx()/64), max(1, bounds.Dy()/64)
	var sum light
	count := 0.0
	for y := bounds.Min.Y; y < bounds.Max.Y; y += stepY {
		for x := bounds.Min.X; x < bounds.Max.X; x += stepX {
			pixel := color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
			for i, part := range [3]uint8{pixel.R, pixel.G, pixel.B} {
				sum[i] += linear(part)
			}
			count++
		}
	}
	for i := range sum {
		sum[i] /= count
	}
	return sum
}
