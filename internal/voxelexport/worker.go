// Package voxelexport writes what the Voxel Lab makes for the game. The lab's own exporters run in Node, and the
// Engine's `rusty` packs cube objects.
package voxelexport

import (
	"context"
	"encoding/base64"
	"image"
	"image/color"
	_ "image/jpeg" // textures may be either
	_ "image/png"
	"os"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// Call runs one of the lab's exporters in Node, with the files of a document.
func Call(ctx context.Context, repoRoot, method string, doc *voxelkit.Document, params map[string]any, out any) error {
	type file struct {
		Path   string `json:"path"`
		Text   string `json:"text"`
		Module string `json:"module,omitempty"`
	}
	files := make([]file, len(doc.Files))
	for i, one := range doc.Files {
		files[i] = file{Path: one.Path, Text: string(one.Text)}
	}
	files[0].Module = doc.Module
	params["files"] = files
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	return worker.Call(ctx, method, params, out)
}

// Pictures are the pixels of a document's textures. One that can't be read is left out, with a word to whoever listens.
func Pictures(doc *voxelkit.Document, warn func(id string, err error)) map[string]any {
	pictures := map[string]any{}
	for _, id := range doc.TexturesInUse() {
		file, err := os.Open(doc.Textures[id].Path)
		if err != nil {
			continue // validate tells of it where a surface has it
		}
		img, _, err := image.Decode(file)
		_ = file.Close()
		if err != nil {
			warn(id, err)
			continue
		}
		bounds := img.Bounds()
		pixels := make([]byte, 0, 4*bounds.Dx()*bounds.Dy())
		for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
			for x := bounds.Min.X; x < bounds.Max.X; x++ {
				c := color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
				pixels = append(pixels, c.R, c.G, c.B, c.A)
			}
		}
		pictures[id] = map[string]any{"width": bounds.Dx(), "height": bounds.Dy(), "rgba": base64.StdEncoding.EncodeToString(pixels)}
	}
	return pictures
}
