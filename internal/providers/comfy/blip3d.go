package comfy

import "fmt"

// BLIP3DOptions configures a ComfyUI BLIP3DGenerate + SaveGLB workflow.
//
// InputMode:
//   - "text": generates a 3D PBR GLB directly from Prompt (best for generic wardrobe staples).
//   - "image": generates from 1 uploaded transparent RGBA cutout (Images[0]).
//   - "multiple images": generates from 2-4 uploaded transparent RGBA cutouts;
//     label directions in Prompt (e.g. "<Picture 1> is front, <Picture 2> is side...").
type BLIP3DOptions struct {
	Prompt         string
	Images         []string // Uploaded ComfyUI image filenames (0 = text, 1 = image, 2-4 = multiple images)
	Seed           int64
	FilenamePrefix string
}

// BuildBLIP3DGraph returns a ComfyUI prompt graph executing BLIP3DGenerate -> SaveGLB.
func BuildBLIP3DGraph(opts BLIP3DOptions) map[string]any {
	prefix := opts.FilenamePrefix
	if prefix == "" {
		prefix = "blip3d"
	}
	imgs := opts.Images
	if len(imgs) > 4 {
		imgs = imgs[:4]
	}

	mode := "text"
	if len(imgs) == 1 {
		mode = "image"
	} else if len(imgs) > 1 {
		mode = "multiple images"
	}

	graph := map[string]any{}
	blipInputs := map[string]any{
		"input_mode":      mode,
		"prompt":          opts.Prompt,
		"seed":            opts.Seed,
		"filename_prefix": prefix,
	}
	for i, imgName := range imgs {
		nid := fmt.Sprintf("%d", i+1)
		graph[nid] = map[string]any{
			"class_type": "LoadImage",
			"inputs": map[string]any{
				"image": imgName,
			},
		}
		blipInputs[fmt.Sprintf("image_%d", i+1)] = []any{nid, 0}
		blipInputs[fmt.Sprintf("mask_%d", i+1)] = []any{nid, 1}
	}

	graph["10"] = map[string]any{
		"class_type": "BLIP3DGenerate",
		"inputs":     blipInputs,
	}
	graph["11"] = map[string]any{
		"class_type": "SaveGLB",
		"inputs": map[string]any{
			"mesh":            []any{"10", 0},
			"filename_prefix": "3d/" + prefix,
		},
	}
	return graph
}
