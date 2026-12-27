package main

import (
	"bytes"
	"context"
	"flag"
	"fmt"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

type lightCopyReport struct {
	Triangles struct{ Before, After int } `json:"triangles"`
	Parts     struct{ Before, After int } `json:"parts"`
	Picture   int                         `json:"picture"`
	Joints    int                         `json:"joints"`
	Clips     []string                    `json:"clips"`
	Shapes    []string                    `json:"shapes"`
	Cleaned   int                         `json:"cleaned"`
	Pieces    []struct {
		Name   string  `json:"name"`
		Before int     `json:"before"`
		After  int     `json:"after"`
		LossMm float64 `json:"lossMm"`
	} `json:"pieces"`
	Notes []string `json:"notes"`
}

func runLightCopy(args []string) error {
	fs := flag.NewFlagSet("parahuman light-copy", flag.ExitOnError)
	out := fs.String("out", "", "Output .glb path")
	triangles := fs.Int("triangles", 24000, "About how many triangles the whole figure may have")
	picture := fs.Int("picture", 2048, "Greatest width of the shared picture (256|512|1024|2048|4096)")
	keepPaint := fs.Bool("keep-paint", false, "Leave painted shadow strokes on the eyelids and lips")
	quality := fs.Int("jpeg-quality", 95, "JPEG quality of the shared picture, 1-100, or 0 to keep a lossless PNG")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	fs.Usage = func() {
		fmt.Fprintln(fs.Output(), "usage: studio parahuman light-copy <figure.glb> --out <light.glb> [flags]\n  A copy of a finished figure for crowds: same skeleton, clips and moving face on fewer triangles.")
		fs.PrintDefaults()
	}
	// The figure may come before the flags or after them.
	var in string
	if len(args) > 0 && args[0] != "" && args[0][0] != '-' {
		in, args = args[0], args[1:]
	}
	_ = fs.Parse(args)
	if in == "" && fs.NArg() == 1 {
		in = fs.Arg(0)
	} else if fs.NArg() > 0 {
		return fmt.Errorf("unexpected argument %q", fs.Arg(0))
	}
	if in == "" || *out == "" {
		return fmt.Errorf("usage: studio parahuman light-copy <figure.glb> --out <light.glb> [flags]")
	}
	if *quality < 0 || *quality > 100 {
		return fmt.Errorf("--jpeg-quality must be between 0 and 100")
	}
	src, err := os.Stat(in)
	if err != nil {
		return err
	}
	if dst, err := os.Stat(*out); err == nil && os.SameFile(src, dst) {
		return fmt.Errorf("--out is the figure itself; a light copy is never written over its original")
	}
	data, err := os.ReadFile(in)
	if err != nil {
		return err
	}
	tmp, err := os.MkdirTemp("", "studio-light-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(tmp) }()

	paint, err := glb.DecodePaint(data)
	if err != nil {
		return err
	}
	pictures := make([]map[string]any, 0, len(paint))
	for _, p := range paint {
		path := filepath.Join(tmp, fmt.Sprintf("%d.rgba", p.Index))
		if err := os.WriteFile(path, p.RGBA.Pix, 0o600); err != nil {
			return err
		}
		pictures = append(pictures, map[string]any{"index": p.Index, "width": p.RGBA.Rect.Dx(), "height": p.RGBA.Rect.Dy(), "path": path})
	}
	figure, err := filepath.Abs(in)
	if err != nil {
		return err
	}
	worker := nodeworker.New(findRepoRoot())
	defer func() { _ = worker.Close() }()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	made := filepath.Join(tmp, "light.glb")
	var report lightCopyReport
	if err := worker.Call(ctx, "parahuman.light_copy", map[string]any{
		"in": figure, "out": made, "triangles": *triangles, "picture": *picture, "cleanFace": !*keepPaint, "pictures": pictures,
	}, &report); err != nil {
		return err
	}
	light, err := os.ReadFile(made)
	if err != nil {
		return err
	}
	if *quality > 0 && report.Picture > 0 {
		light, err = glb.RecodeImage(light, "figure", func(raw []byte) ([]byte, string, error) {
			img, err := png.Decode(bytes.NewReader(raw))
			if err != nil {
				return nil, "", err
			}
			var b bytes.Buffer
			err = jpeg.Encode(&b, img, &jpeg.Options{Quality: *quality})
			return b.Bytes(), "image/jpeg", err
		})
		if err != nil {
			return err
		}
	}
	if err := os.MkdirAll(filepath.Dir(*out), 0o755); err != nil {
		return err
	}
	part := *out + ".part"
	if err := os.WriteFile(part, light, 0o644); err != nil {
		return err
	}
	if err := os.Rename(part, *out); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(map[string]any{"out": *out, "bytes": len(light), "bytesBefore": len(data), "report": report})
	}
	fmt.Printf("%s\n  Triangles: %d -> %d | Draws: %d -> %d | %.1f -> %.1f MB | Picture: %d px\n  Bones: %d | Clips: %d | Face shapes: %d\n",
		*out, report.Triangles.Before, report.Triangles.After, report.Parts.Before, report.Parts.After,
		float64(len(data))/1e6, float64(len(light))/1e6, report.Picture, report.Joints, len(report.Clips), len(report.Shapes))
	for _, p := range report.Pieces {
		fmt.Printf("    %-28s %7d -> %-6d within %.1f mm\n", p.Name, p.Before, p.After, p.LossMm)
	}
	for _, n := range report.Notes {
		fmt.Println("  Note:", n)
	}
	return nil
}
