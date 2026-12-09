// Package facelandmarks is the pipeline stage that finds the face's features in each turnaround
// view, so the texture bake can pin the art's eyes, brows, nose, mouth and ears onto the mesh's
// (vdtm-texture --landmark-anchor). It crops the head out of every orbit-bank view, runs SAM 3.1
// on a lab ComfyUI with one text prompt per feature, and writes one mask per view and feature.
package facelandmarks

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/providers/comfy"
)

// Paths of everything the stage reads and writes, relative to the asset directory.
const (
	BankManifest = "orbit/bank/manifest.json"
	OutDir       = "orbit/landmarks"
	ReportFile   = "orbit/landmarks/landmarks.json"
	ProofFile    = "orbit/landmarks/landmarks_proof.png"
)

// ViewSize is the edge of an orbit-bank view, and CropRes the edge the head crop is scaled to
// before segmentation. Both are what the bake's mask loader (landmark_anchor.py) assumes.
const (
	ViewSize = 1024
	CropRes  = 512
)

// DefaultCrop is the head box on a 1024 px view: the orbit guide frames every figure to the same
// height, so the head sits here for any adult body (head top near y = 43 on the ranger and on
// the bald adventurer). It matches the bake's --landmark-crop default.
var DefaultCrop = [4]int{384, 16, 640, 272}

// FacePrompts are segmented on views that see the face; ears also on the back three-quarter views.
var FacePrompts = []string{"eyes", "eyebrows", "nose", "mouth"}

// Plural prompts on purpose: singular "eye" / "ear" returns only one side on front views.
const EarPrompt = "ears"

// Config selects what one run segments.
type Config struct {
	AssetDir  string
	ComfyURL  string
	Crop      [4]int  // head box x0,y0,x1,y1 on a 1024 px view; zero means DefaultCrop
	Threshold float64 // SAM3_Detect threshold; zero means 0.30
}

// PromptsForYaw returns the features worth segmenting on a view at this yaw: the face's four
// within 90 degrees of the front, ears within 135 (an ear is still visible from behind at 3/4),
// nothing on the back views.
func PromptsForYaw(yawDeg float64) []string {
	y := math.Mod(yawDeg+180, 360)
	if y < 0 {
		y += 360
	}
	y = math.Abs(y - 180)
	var out []string
	if y <= 90 {
		out = append(out, FacePrompts...)
	}
	if y <= 135 {
		out = append(out, EarPrompt)
	}
	return out
}

type bankView struct {
	Frame  int     `json:"frame"`
	YawDeg float64 `json:"yaw_deg"`
	File   string  `json:"file"`
}

// CropHead cuts box out of a view, flattens it over mid grey (the cutout's transparent pixels
// carry no usable colour) and scales it to res x res bilinearly.
func CropHead(view image.Image, box [4]int, res int) *image.NRGBA {
	x0, y0, x1, y1 := box[0], box[1], box[2], box[3]
	cw, ch := float64(x1-x0), float64(y1-y0)
	b := view.Bounds()
	at := func(x, y int) [3]float64 {
		if x < b.Min.X {
			x = b.Min.X
		}
		if y < b.Min.Y {
			y = b.Min.Y
		}
		if x >= b.Max.X {
			x = b.Max.X - 1
		}
		if y >= b.Max.Y {
			y = b.Max.Y - 1
		}
		c := color.NRGBAModel.Convert(view.At(x, y)).(color.NRGBA)
		a := float64(c.A) / 255
		const grey = 128.0
		return [3]float64{
			float64(c.R)*a + grey*(1-a),
			float64(c.G)*a + grey*(1-a),
			float64(c.B)*a + grey*(1-a),
		}
	}
	out := image.NewNRGBA(image.Rect(0, 0, res, res))
	for j := 0; j < res; j++ {
		sy := float64(y0) + (float64(j)+0.5)*ch/float64(res) - 0.5
		iy := int(math.Floor(sy))
		fy := sy - float64(iy)
		for i := 0; i < res; i++ {
			sx := float64(x0) + (float64(i)+0.5)*cw/float64(res) - 0.5
			ix := int(math.Floor(sx))
			fx := sx - float64(ix)
			p00, p10, p01, p11 := at(ix, iy), at(ix+1, iy), at(ix, iy+1), at(ix+1, iy+1)
			var px [3]uint8
			for k := 0; k < 3; k++ {
				v := (p00[k]*(1-fx)+p10[k]*fx)*(1-fy) + (p01[k]*(1-fx)+p11[k]*fx)*fy
				px[k] = uint8(math.Max(0, math.Min(255, math.Round(v))))
			}
			o := out.PixOffset(i, j)
			out.Pix[o], out.Pix[o+1], out.Pix[o+2], out.Pix[o+3] = px[0], px[1], px[2], 255
		}
	}
	return out
}

// comfy appends a counter to SaveImage's prefix: "v000_eyes_00001_.png".
var savedName = regexp.MustCompile(`^(.*)_\d+_\.png$`)

// MaskName returns the "<key>_<prompt>" stem a saved ComfyUI output was written for.
func MaskName(filename string) string {
	if m := savedName.FindStringSubmatch(filename); m != nil {
		return m[1]
	}
	return strings.TrimSuffix(filename, ".png")
}

func encodePNG(img image.Image) ([]byte, error) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// overlay colours per feature for the proof sheet.
var proofColour = map[string][3]float64{
	"eyes":     {255, 40, 40},
	"eyebrows": {255, 220, 0},
	"nose":     {40, 220, 60},
	"mouth":    {255, 0, 220},
	"ears":     {0, 200, 255},
}

func tint(dst *image.NRGBA, mask image.Image, rgb [3]float64) {
	mb := mask.Bounds()
	db := dst.Bounds()
	for y := 0; y < db.Dy(); y++ {
		for x := 0; x < db.Dx(); x++ {
			mx := mb.Min.X + x*mb.Dx()/db.Dx()
			my := mb.Min.Y + y*mb.Dy()/db.Dy()
			g := color.GrayModel.Convert(mask.At(mx, my)).(color.Gray)
			if g.Y < 128 {
				continue
			}
			o := dst.PixOffset(x, y)
			for k := 0; k < 3; k++ {
				dst.Pix[o+k] = uint8(0.45*float64(dst.Pix[o+k]) + 0.55*rgb[k])
			}
		}
	}
}

// Run segments every face-seeing view of the asset's orbit bank.
func Run(ctx context.Context, cfg Config, emit func(frac float64, msg string)) (map[string]any, error) {
	start := time.Now()
	crop := cfg.Crop
	if crop == [4]int{} {
		crop = DefaultCrop
	}
	if crop[2] <= crop[0] || crop[3] <= crop[1] || crop[0] < 0 || crop[1] < 0 || crop[2] > ViewSize || crop[3] > ViewSize {
		return nil, fmt.Errorf("face-landmarks: crop %v is not a box inside a %d px view", crop, ViewSize)
	}
	threshold := cfg.Threshold
	if threshold <= 0 {
		threshold = 0.30
	}
	raw, err := os.ReadFile(filepath.Join(cfg.AssetDir, BankManifest))
	if err != nil {
		return nil, fmt.Errorf("face-landmarks needs the orbit bank (run orbit-bank first): %w", err)
	}
	var manifest struct {
		Views []bankView `json:"views"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return nil, fmt.Errorf("parse %s: %w", BankManifest, err)
	}

	outDir := filepath.Join(cfg.AssetDir, OutDir)
	// Masks from an earlier run would mix with this one's; the directory holds nothing else.
	if err := os.RemoveAll(outDir); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Join(outDir, "crops"), 0o755); err != nil {
		return nil, err
	}

	client := comfy.NewClient(cfg.ComfyURL)
	assetID := filepath.Base(cfg.AssetDir)
	runTag := time.Now().UTC().Format("20060102-150405")
	var jobs []comfy.SAM3Job
	crops := map[string]*image.NRGBA{}
	var keys []string
	emit(0.05, fmt.Sprintf("cropping heads from %d views and uploading to %s", len(manifest.Views), cfg.ComfyURL))
	for vi, v := range manifest.Views {
		prompts := PromptsForYaw(v.YawDeg)
		if len(prompts) == 0 {
			continue
		}
		view, err := imgops.ReadPNG(filepath.Join(cfg.AssetDir, "orbit", "bank", v.File))
		if err != nil {
			return nil, err
		}
		if b := view.Bounds(); b.Dx() != ViewSize || b.Dy() != ViewSize {
			return nil, fmt.Errorf("face-landmarks: %s is %dx%d; the bake's landmark loader expects %d px views", v.File, b.Dx(), b.Dy(), ViewSize)
		}
		key := fmt.Sprintf("v%03d", vi)
		c := CropHead(view, crop, CropRes)
		if err := imgops.WritePNG(filepath.Join(outDir, "crops", key+".png"), c); err != nil {
			return nil, err
		}
		data, err := encodePNG(c)
		if err != nil {
			return nil, err
		}
		name, err := client.UploadBytes(ctx, fmt.Sprintf("lm-%s-%s-%s.png", assetID, runTag, key), data)
		if err != nil {
			return nil, err
		}
		jobs = append(jobs, comfy.SAM3Job{Key: key, Image: name, Prompts: prompts})
		crops[key] = c
		keys = append(keys, key)
	}
	if len(jobs) == 0 {
		return nil, fmt.Errorf("face-landmarks: no orbit-bank view faces the camera")
	}
	nMasks := 0
	for _, j := range jobs {
		nMasks += len(j.Prompts)
	}

	graph := comfy.BuildSAM3MasksGraph(jobs, fmt.Sprintf("landmarks/%s-%s", assetID, runTag), threshold)
	emit(0.2, fmt.Sprintf("segmenting %d masks on %d views with SAM 3.1", nMasks, len(jobs)))
	promptID, err := client.QueuePrompt(ctx, graph)
	if err != nil {
		return nil, err
	}
	outs, err := client.WaitForOutputs(ctx, promptID)
	if err != nil {
		return nil, err
	}
	emit(0.85, fmt.Sprintf("downloading %d masks", len(outs)))
	got := map[string]bool{}
	for _, o := range outs {
		stem := MaskName(o.Filename)
		if err := client.DownloadImage(ctx, o, filepath.Join(outDir, stem+".png")); err != nil {
			return nil, err
		}
		got[stem] = true
	}

	// Proof: each crop with its masks tinted, front views first as the bank orders them.
	empty := map[string]int{}
	found := map[string]int{}
	var tiles []image.Image
	for _, j := range jobs {
		tile := image.NewNRGBA(crops[j.Key].Bounds())
		copy(tile.Pix, crops[j.Key].Pix)
		for _, p := range j.Prompts {
			stem := j.Key + "_" + p
			if !got[stem] {
				return nil, fmt.Errorf("face-landmarks: ComfyUI returned no mask for %s", stem)
			}
			m, err := imgops.ReadPNG(filepath.Join(outDir, stem+".png"))
			if err != nil {
				return nil, err
			}
			if maskArea(m) == 0 {
				empty[p]++
			} else {
				found[p]++
			}
			tint(tile, m, proofColour[p])
		}
		tiles = append(tiles, tile)
	}
	sheet := imgops.ContactSheet(tiles, 7, 256, 256, 4)
	if err := imgops.WritePNG(filepath.Join(cfg.AssetDir, ProofFile), sheet); err != nil {
		return nil, err
	}

	report := map[string]any{
		"schema":    "asset-studio/face-landmarks/1",
		"crop":      crop,
		"cropRes":   CropRes,
		"threshold": threshold,
		"views":     keys,
		"masks":     nMasks,
		"found":     found,
		"empty":     empty,
		"comfyUrl":  cfg.ComfyURL,
		"promptId":  promptID,
		"elapsed_s": math.Round(time.Since(start).Seconds()*10) / 10,
	}
	data, _ := json.MarshalIndent(report, "", "  ")
	if err := os.WriteFile(filepath.Join(cfg.AssetDir, ReportFile), append(data, '\n'), 0o644); err != nil {
		return nil, err
	}
	emit(1, fmt.Sprintf("wrote %d masks for %d views to %s", nMasks, len(jobs), OutDir))
	return report, nil
}

func maskArea(m image.Image) int {
	b := m.Bounds()
	n := 0
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			if color.GrayModel.Convert(m.At(x, y)).(color.Gray).Y >= 128 {
				n++
			}
		}
	}
	return n
}
