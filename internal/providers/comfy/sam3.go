package comfy

import (
	"fmt"
	"sort"
)

// SAM3Checkpoint is the SAM 3.1 checkpoint on the lab ComfyUI hosts.
const SAM3Checkpoint = "sam3.1_multiplex_fp16.safetensors"

// SAM3Job is one image to segment with one or more text prompts.
type SAM3Job struct {
	Key     string   // output name stem; each mask is saved as <Key>_<prompt>
	Image   string   // ComfyUI input filename (from UploadImage / UploadBytes)
	Prompts []string // text prompts, e.g. "eyes", "ears"
}

// BuildSAM3MasksGraph builds one stock-node graph that segments every job with every one of its
// prompts: CheckpointLoaderSimple(SAM 3.1) -> CLIPTextEncode per prompt -> SAM3_Detect ->
// MaskToImage -> SaveImage("<prefix>/<key>_<prompt>"). Masks come back at the input's size.
func BuildSAM3MasksGraph(jobs []SAM3Job, prefix string, threshold float64) map[string]any {
	g := map[string]any{
		"ckpt": map[string]any{"class_type": "CheckpointLoaderSimple", "inputs": map[string]any{"ckpt_name": SAM3Checkpoint}},
	}
	prompts := map[string]bool{}
	for _, j := range jobs {
		for _, p := range j.Prompts {
			prompts[p] = true
		}
	}
	names := make([]string, 0, len(prompts))
	for p := range prompts {
		names = append(names, p)
	}
	sort.Strings(names)
	for _, p := range names {
		g["txt_"+p] = map[string]any{"class_type": "CLIPTextEncode", "inputs": map[string]any{"clip": []any{"ckpt", 1}, "text": p}}
	}
	for _, j := range jobs {
		load := "load_" + j.Key
		g[load] = map[string]any{"class_type": "LoadImage", "inputs": map[string]any{"image": j.Image}}
		for _, p := range j.Prompts {
			id := j.Key + "_" + p
			g["det_"+id] = map[string]any{"class_type": "SAM3_Detect", "inputs": map[string]any{
				"model": []any{"ckpt", 0}, "image": []any{load, 0}, "conditioning": []any{"txt_" + p, 0},
				"threshold": threshold, "refine_iterations": 2, "individual_masks": false,
			}}
			g["img_"+id] = map[string]any{"class_type": "MaskToImage", "inputs": map[string]any{"mask": []any{"det_" + id, 0}}}
			g["save_"+id] = map[string]any{"class_type": "SaveImage", "inputs": map[string]any{
				"images": []any{"img_" + id, 0}, "filename_prefix": fmt.Sprintf("%s/%s", prefix, id),
			}}
		}
	}
	return g
}
