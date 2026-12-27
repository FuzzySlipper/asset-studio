// Package voxelexport writes what the Voxel Lab makes for the game. The lab's own exporters run in Node, and the
// Engine's `rusty` packs cube objects.
package voxelexport

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg" // textures may be either
	_ "image/png"
	"io/fs"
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
		Away   bool   `json:"readonly,omitempty"`
	}
	files := make([]file, len(doc.Files))
	for i, one := range doc.Files {
		files[i] = file{Path: one.Path, Text: string(one.Text), Away: one.Away}
	}
	files[0].Module = doc.Module
	params["files"] = files
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	return worker.Call(ctx, method, params, out)
}

// Pixels are an image as the lab's exporters take it: 8-bit RGBA from the top row down, in base64.
type Pixels struct {
	Width  int    `json:"width"`
	Height int    `json:"height"`
	RGBA   string `json:"rgba"`
}

// PixelsOf takes an image to pixels.
func PixelsOf(img image.Image) Pixels {
	bounds := img.Bounds()
	pixels := image.NewNRGBA(image.Rect(0, 0, bounds.Dx(), bounds.Dy()))
	for y := range bounds.Dy() {
		for x := range bounds.Dx() {
			pixels.Set(x, y, img.At(bounds.Min.X+x, bounds.Min.Y+y))
		}
	}
	return Pixels{bounds.Dx(), bounds.Dy(), base64.StdEncoding.EncodeToString(pixels.Pix)}
}

// ReadImage reads a PNG or a JPEG.
func ReadImage(path string) (image.Image, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	img, _, err := image.Decode(file)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return img, nil
}

// Pictures are the pixels of a document's textures. One that can't be read is left out, with a word to whoever listens.
func Pictures(doc *voxelkit.Document, warn func(id string, err error)) map[string]Pixels {
	pictures := map[string]Pixels{}
	for _, id := range doc.TexturesInUse() {
		img, err := ReadImage(doc.Textures[id].Path)
		if errors.Is(err, fs.ErrNotExist) {
			continue // validate tells of it where a surface has it
		}
		if err != nil {
			warn(id, err)
			continue
		}
		pictures[id] = PixelsOf(img)
	}
	return pictures
}

// Images are the pixels of what a document's models show in their places for pictures, by their paths from its folder.
func Images(doc *voxelkit.Document, warn func(path string, err error)) map[string]Pixels {
	images := map[string]Pixels{}
	for name, path := range doc.PictureImages() {
		img, err := ReadImage(path)
		if err != nil {
			warn(name, err)
			continue
		}
		images[name] = PixelsOf(img)
	}
	return images
}
