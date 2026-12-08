package comfy

import (
	"context"
	"fmt"
	"path/filepath"
)

// ConceptEditOptions configures pose-locked concept generation via Qwen Image Edit 2511.
type ConceptEditOptions struct {
	UNet   string
	CLIP   string
	VAE    string
	Prompt string
	Seed   int64
	Width  int
	Height int
	Steps  int
	CFG    float64
	Shift  float64
}

// DefaultConceptEditOptions returns crisp 1024px defaults for pose-locked painting over a 3D proxy render.
func DefaultConceptEditOptions(prompt string, seed int64) ConceptEditOptions {
	return ConceptEditOptions{
		UNet:   "qwen_image_edit_2511_fp8mixed.safetensors",
		CLIP:   "qwen_2.5_vl_7b_fp8_scaled.safetensors",
		VAE:    "qwen_image_vae.safetensors",
		Prompt: prompt,
		Seed:   seed,
		Width:  1024,
		Height: 1024,
		Steps:  20,
		CFG:    4.0,
		Shift:  3.1,
	}
}

// BuildConceptEditGraph constructs a Qwen Image Edit 2511 ComfyUI API graph that repaints a 3D proxy
// front render (`initName`) into a pose-locked stylized concept painting.
func BuildConceptEditGraph(initName string, opts ConceptEditOptions) map[string]any {
	fullPrompt := "Repaint this 3D character render into: " + opts.Prompt +
		". Keep the exact standing silhouette, arm angle, leg stance, camera angle, framing, and solid flat neutral mid-grey background."
	return map[string]any{
		"unet": map[string]any{
			"class_type": "UNETLoader",
			"inputs": map[string]any{
				"unet_name":    opts.UNet,
				"weight_dtype": "default",
			},
		},
		"shift": map[string]any{
			"class_type": "ModelSamplingAuraFlow",
			"inputs": map[string]any{
				"model": []any{"unet", 0},
				"shift": opts.Shift,
			},
		},
		"clip": map[string]any{
			"class_type": "CLIPLoader",
			"inputs": map[string]any{
				"clip_name": opts.CLIP,
				"type":      "qwen_image",
				"device":    "default",
			},
		},
		"vae": map[string]any{
			"class_type": "VAELoader",
			"inputs": map[string]any{
				"vae_name": opts.VAE,
			},
		},
		"init": map[string]any{
			"class_type": "LoadImage",
			"inputs": map[string]any{
				"image": initName,
			},
		},
		"pos": map[string]any{
			"class_type": "TextEncodeQwenImageEditPlus",
			"inputs": map[string]any{
				"clip":   []any{"clip", 0},
				"vae":    []any{"vae", 0},
				"image1": []any{"init", 0},
				"prompt": fullPrompt,
			},
		},
		"neg": map[string]any{
			"class_type": "TextEncodeQwenImageEditPlus",
			"inputs": map[string]any{
				"clip":   []any{"clip", 0},
				"vae":    []any{"vae", 0},
				"image1": []any{"init", 0},
				"prompt": "",
			},
		},
		"latent": map[string]any{
			"class_type": "EmptySD3LatentImage",
			"inputs": map[string]any{
				"width":      opts.Width,
				"height":     opts.Height,
				"batch_size": 1,
			},
		},
		"sample": map[string]any{
			"class_type": "KSampler",
			"inputs": map[string]any{
				"model":        []any{"shift", 0},
				"positive":     []any{"pos", 0},
				"negative":     []any{"neg", 0},
				"latent_image": []any{"latent", 0},
				"seed":         opts.Seed,
				"steps":        opts.Steps,
				"cfg":          opts.CFG,
				"sampler_name": "euler",
				"scheduler":    "simple",
				"denoise":      1.0,
			},
		},
		"decode": map[string]any{
			"class_type": "VAEDecode",
			"inputs": map[string]any{
				"samples": []any{"sample", 0},
				"vae":     []any{"vae", 0},
			},
		},
		"save": map[string]any{
			"class_type": "SaveImage",
			"inputs": map[string]any{
				"images":          []any{"decode", 0},
				"filename_prefix": "asset-studio-ref",
			},
		},
	}
}

// H3OrbitOptions configures MiniMax H3 REF2VA + Fun ControlNet Union orbit bank generation.
type H3OrbitOptions struct {
	UNet            string
	FastLoRA        string // When set (default: pika_h3_flex_ref2va), uses 6-step LCM + ManualSigmas (~80s at 1024px on 5090).
	ManualSigmas    string
	ControlPatch    string
	CLIP            string
	VAE             string
	Prompt          string
	Seed            int64
	Width           int
	Height          int
	Length          int
	Steps           int
	CFG             float64
	ControlStrength float64
	SelectEveryNth  int
	RemBgMode       string
}

// DefaultH3OrbitOptions returns fast high-res (1024px, 6-step Pika Flex LCM + Fun ControlNet) defaults for a 73-frame orbit bank.
func DefaultH3OrbitOptions(prompt string, seed int64) H3OrbitOptions {
	return H3OrbitOptions{
		UNet:            "minimax_h3_ref2va_pruned_int8_convrot.safetensors",
		FastLoRA:        "pika_h3_flex_ref2va_comfy_bf16.safetensors",
		ManualSigmas:    "1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0",
		ControlPatch:    "minimax_h3_fun_controlnet_union_pruned_int8_convrot.safetensors",
		CLIP:            "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
		VAE:             "minimax_h3_video_vae_fp16.safetensors",
		Prompt:          prompt,
		Seed:            seed,
		Width:           1024,
		Height:          1024,
		Length:          73,
		Steps:           6,
		CFG:             1.0,
		ControlStrength: 0.90,
		SelectEveryNth:  3,
		RemBgMode:       "RMBG-2.0",
	}
}

// BuildH3OrbitGraph constructs a MiniMax H3 REF2VA + Fun ControlNet Union ComfyUI API graph
// that turns a front concept image (`refImageName`) + depth turntable video (`controlVideoName`)
// into subsampled turnaround views (6-step Pika Flex LCM when FastLoRA is set, else 20-step Euler).
func BuildH3OrbitGraph(refImageName, controlVideoName string, opts H3OrbitOptions) map[string]any {
	orbitPrompt := "A single smooth 360-degree orthographic turntable camera orbit around the stationary standing character from the reference image: " +
		"starts facing the front (0 deg), rotates smoothly past the right side profile (90 deg) to a true rear view (180 deg) showing ONLY the back of the head covered completely in hair (no face visible from behind), the back of the shoulders, back of the tunic and belt, and back of the legs and boots, then continues past the left side profile (270 deg) back to the front (360 deg). " +
		opts.Prompt +
		" Consistent hand-painted fantasy illustration style, crisp silhouette, stable colors and even studio lighting on a flat solid neutral mid-grey background."

	modelRef := []any{"unet", 0}
	graph := map[string]any{
		"unet": map[string]any{
			"class_type": "UNETLoader",
			"inputs": map[string]any{
				"unet_name":    opts.UNet,
				"weight_dtype": "default",
			},
		},
		"patch": map[string]any{
			"class_type": "ModelPatchLoader",
			"inputs": map[string]any{
				"name": opts.ControlPatch,
			},
		},
		"clip": map[string]any{
			"class_type": "CLIPLoader",
			"inputs": map[string]any{
				"clip_name": opts.CLIP,
				"type":      "minimax",
				"device":    "default",
			},
		},
		"vae": map[string]any{
			"class_type": "VAELoader",
			"inputs": map[string]any{
				"vae_name": opts.VAE,
			},
		},
		"ref_img": map[string]any{
			"class_type": "LoadImage",
			"inputs": map[string]any{
				"image": refImageName,
			},
		},
		"ctrl_vid": map[string]any{
			"class_type": "VHS_LoadVideo",
			"inputs": map[string]any{
				"video":             controlVideoName,
				"force_rate":        0,
				"custom_width":      opts.Width,
				"custom_height":     opts.Height,
				"frame_load_cap":    opts.Length,
				"skip_first_frames": 0,
				"select_every_nth":  1,
			},
		},
		"r2v": map[string]any{
			"class_type": "MiniMaxH3ReferenceToVideo",
			"inputs": map[string]any{
				"clip":                  []any{"clip", 0},
				"vae":                   []any{"vae", 0},
				"prompt":                orbitPrompt,
				"width":                 opts.Width,
				"height":                opts.Height,
				"length":                opts.Length,
				"ref_image_size":        "match",
				"ref_images.ref_image_0": []any{"ref_img", 0},
			},
		},
	}

	if opts.FastLoRA != "" {
		graph["fast_lora"] = map[string]any{
			"class_type": "LoraLoaderModelOnly",
			"inputs": map[string]any{
				"model":          modelRef,
				"lora_name":      opts.FastLoRA,
				"strength_model": 1.0,
			},
		}
		modelRef = []any{"fast_lora", 0}
	}

	graph["ctrl_apply"] = map[string]any{
		"class_type": "MiniMaxH3FunControlNetApply",
		"inputs": map[string]any{
			"model":         modelRef,
			"model_patch":   []any{"patch", 0},
			"vae":           []any{"vae", 0},
			"control_video": []any{"ctrl_vid", 0},
			"strength":      opts.ControlStrength,
			"start_percent": 0.0,
			"end_percent":   0.95,
		},
	}

	if opts.FastLoRA != "" {
		sigmas := opts.ManualSigmas
		if sigmas == "" {
			sigmas = "1.0, 0.972973, 0.923077, 0.8, 0.571429, 0.333333, 0.0"
		}
		graph["sampler_sel"] = map[string]any{
			"class_type": "KSamplerSelect",
			"inputs":     map[string]any{"sampler_name": "lcm"},
		}
		graph["sigmas"] = map[string]any{
			"class_type": "ManualSigmas",
			"inputs":     map[string]any{"sigmas": sigmas},
		}
		graph["guider"] = map[string]any{
			"class_type": "BasicGuider",
			"inputs": map[string]any{
				"model":        []any{"ctrl_apply", 0},
				"conditioning": []any{"r2v", 0},
			},
		}
		graph["noise"] = map[string]any{
			"class_type": "RandomNoise",
			"inputs":     map[string]any{"noise_seed": opts.Seed},
		}
		graph["sample"] = map[string]any{
			"class_type": "SamplerCustomAdvanced",
			"inputs": map[string]any{
				"noise":        []any{"noise", 0},
				"guider":       []any{"guider", 0},
				"sampler":      []any{"sampler_sel", 0},
				"sigmas":       []any{"sigmas", 0},
				"latent_image": []any{"r2v", 1},
			},
		}
	} else {
		graph["neg"] = map[string]any{
			"class_type": "ConditioningZeroOut",
			"inputs": map[string]any{
				"conditioning": []any{"r2v", 0},
			},
		}
		graph["sample"] = map[string]any{
			"class_type": "KSampler",
			"inputs": map[string]any{
				"model":        []any{"ctrl_apply", 0},
				"positive":     []any{"r2v", 0},
				"negative":     []any{"neg", 0},
				"latent_image": []any{"r2v", 1},
				"seed":         opts.Seed,
				"steps":        opts.Steps,
				"cfg":          opts.CFG,
				"sampler_name": "euler",
				"scheduler":    "simple",
				"denoise":      1.0,
			},
		}
	}

	graph["decode"] = map[string]any{
		"class_type": "VAEDecode",
		"inputs": map[string]any{
			"samples": []any{"sample", 0},
			"vae":     []any{"vae", 0},
		},
	}
	graph["sub"] = map[string]any{
		"class_type": "VHS_SelectEveryNthImage",
		"inputs": map[string]any{
			"images":            []any{"decode", 0},
			"select_every_nth":  opts.SelectEveryNth,
			"skip_first_images": 0,
		},
	}
	graph["save"] = map[string]any{
		"class_type": "SaveImage",
		"inputs": map[string]any{
			"images":          []any{"sub", 0},
			"filename_prefix": "asset-studio-orbit",
		},
	}
	return graph
}

// RunGraphAll queues graph, waits for completion, and downloads all output images into outDir as
// `prefix_000.png`, `prefix_001.png`, ... returning the saved paths.
func (c *Client) RunGraphAll(ctx context.Context, graph map[string]any, outDir, prefix string, maxCount int) ([]string, error) {
	id, err := c.QueuePrompt(ctx, graph)
	if err != nil {
		return nil, err
	}
	imgs, err := c.WaitForOutputs(ctx, id)
	if err != nil {
		return nil, err
	}
	if len(imgs) == 0 {
		return nil, fmt.Errorf("comfy prompt %s produced no images", id)
	}
	if maxCount > 0 && len(imgs) > maxCount {
		imgs = imgs[:maxCount]
	}
	paths := make([]string, 0, len(imgs))
	for i, img := range imgs {
		outPath := filepath.Join(outDir, fmt.Sprintf("%s_%03d.png", prefix, i))
		if err := c.DownloadImage(ctx, img, outPath); err != nil {
			return nil, err
		}
		paths = append(paths, outPath)
	}
	return paths, nil
}

// Hunyuan3DOptions configures local ComfyUI Hunyuan3D 2.1 image-to-mesh generation for sculpted wigs/props.
type Hunyuan3DOptions struct {
	Checkpoint       string
	Seed             int64
	Steps            int
	CFG              float64
	Shift            float64
	LatentResolution int
	OctreeResolution int
	TargetFaces      int
}

// DefaultHunyuan3DOptions returns fast, crisp defaults using Hunyuan3D 2.1 + midpoint decimation.
func DefaultHunyuan3DOptions(seed int64) Hunyuan3DOptions {
	return Hunyuan3DOptions{
		Checkpoint:       "hunyuan_3d_v2.1.safetensors",
		Seed:             seed,
		Steps:            25,
		CFG:              5.0,
		Shift:            1.0,
		LatentResolution: 3072,
		OctreeResolution: 256,
		TargetFaces:      4500,
	}
}

// BuildWigConceptGraph builds a fast Z-Image Turbo T2I graph to generate an isolated floating hairstyle wig
// on a clean flat light-grey background (zero face/head/mannequin) suitable for Hunyuan3D image-to-mesh.
func BuildWigConceptGraph(stylePrompt string, seed int64) map[string]any {
	fullPrompt := "Isolated 3D game-ready hairstyle wig asset: " + stylePrompt +
		". Floating standalone hairpiece ONLY with hollow empty opening where the head and face would sit, NO head, NO face, NO mannequin, NO neck, NO shoulders. " +
		"Clean sculpted chunky stylized hair locks, symmetrical straight-on front view, centered with generous margin on a solid flat light-grey background, soft even studio lighting, sharp edges."
	return map[string]any{
		"unet": map[string]any{
			"class_type": "UNETLoader",
			"inputs": map[string]any{
				"unet_name":    "z_image_turbo_bf16.safetensors",
				"weight_dtype": "default",
			},
		},
		"clip": map[string]any{
			"class_type": "CLIPLoader",
			"inputs": map[string]any{
				"clip_name": "qwen_3_4b.safetensors",
				"type":      "lumina2",
				"device":    "default",
			},
		},
		"vae": map[string]any{
			"class_type": "VAELoader",
			"inputs": map[string]any{
				"vae_name": "ae.safetensors",
			},
		},
		"pos": map[string]any{
			"class_type": "CLIPTextEncode",
			"inputs": map[string]any{
				"clip": []any{"clip", 0},
				"text": fullPrompt,
			},
		},
		"neg": map[string]any{
			"class_type": "ConditioningZeroOut",
			"inputs": map[string]any{
				"conditioning": []any{"pos", 0},
			},
		},
		"latent": map[string]any{
			"class_type": "EmptySD3LatentImage",
			"inputs": map[string]any{
				"width":      1024,
				"height":     1024,
				"batch_size": 1,
			},
		},
		"sample": map[string]any{
			"class_type": "KSampler",
			"inputs": map[string]any{
				"model":        []any{"unet", 0},
				"positive":     []any{"pos", 0},
				"negative":     []any{"neg", 0},
				"latent_image": []any{"latent", 0},
				"seed":         seed,
				"steps":        9,
				"cfg":          1.0,
				"sampler_name": "euler",
				"scheduler":    "simple",
				"denoise":      1.0,
			},
		},
		"decode": map[string]any{
			"class_type": "VAEDecode",
			"inputs": map[string]any{
				"samples": []any{"sample", 0},
				"vae":     []any{"vae", 0},
			},
		},
		"save": map[string]any{
			"class_type": "SaveImage",
			"inputs": map[string]any{
				"images":          []any{"decode", 0},
				"filename_prefix": "asset-studio-wig-concept",
			},
		},
	}
}

// BuildHunyuan3DImageToMeshGraph converts a single uploaded concept image (`imageName`) into a
// decimated GLB mesh using ComfyUI's native Hunyuan3D 2.1 nodes.
func BuildHunyuan3DImageToMeshGraph(imageName string, opts Hunyuan3DOptions) map[string]any {
	return map[string]any{
		"ckpt": map[string]any{
			"class_type": "ImageOnlyCheckpointLoader",
			"inputs": map[string]any{
				"ckpt_name": opts.Checkpoint,
			},
		},
		"shift": map[string]any{
			"class_type": "ModelSamplingAuraFlow",
			"inputs": map[string]any{
				"model": []any{"ckpt", 0},
				"shift": opts.Shift,
			},
		},
		"img": map[string]any{
			"class_type": "LoadImage",
			"inputs": map[string]any{
				"image": imageName,
			},
		},
		"clipv": map[string]any{
			"class_type": "CLIPVisionEncode",
			"inputs": map[string]any{
				"clip_vision": []any{"ckpt", 1},
				"image":       []any{"img", 0},
				"crop":        "none",
			},
		},
		"cond": map[string]any{
			"class_type": "Hunyuan3Dv2Conditioning",
			"inputs": map[string]any{
				"clip_vision_output": []any{"clipv", 0},
			},
		},
		"latent": map[string]any{
			"class_type": "EmptyLatentHunyuan3Dv2",
			"inputs": map[string]any{
				"resolution": opts.LatentResolution,
				"batch_size": 1,
			},
		},
		"sample": map[string]any{
			"class_type": "KSampler",
			"inputs": map[string]any{
				"model":        []any{"shift", 0},
				"positive":     []any{"cond", 0},
				"negative":     []any{"cond", 1},
				"latent_image": []any{"latent", 0},
				"seed":         opts.Seed,
				"steps":        opts.Steps,
				"cfg":          opts.CFG,
				"sampler_name": "euler",
				"scheduler":    "normal",
				"denoise":      1.0,
			},
		},
		"vae": map[string]any{
			"class_type": "VAEDecodeHunyuan3D",
			"inputs": map[string]any{
				"samples":           []any{"sample", 0},
				"vae":               []any{"ckpt", 2},
				"num_chunks":        8000,
				"octree_resolution": opts.OctreeResolution,
			},
		},
		"v2m": map[string]any{
			"class_type": "VoxelToMesh",
			"inputs": map[string]any{
				"voxel":     []any{"vae", 0},
				"algorithm": "surface net",
				"threshold": 0.6,
			},
		},
		"dec": map[string]any{
			"class_type": "DecimateMesh",
			"inputs": map[string]any{
				"mesh":              []any{"v2m", 0},
				"target_face_count": opts.TargetFaces,
				"placement_mode":    "midpoint",
			},
		},
		"save": map[string]any{
			"class_type": "SaveGLB",
			"inputs": map[string]any{
				"mesh":            []any{"dec", 0},
				"filename_prefix": "3d/asset-studio-wig",
			},
		},
	}
}

// SplatTrainRoundOpts configures ComfyUI's `SplatTrainRound` custom node (`splat-stages`).
type SplatTrainRoundOpts struct {
	WorkDir         string
	Data            string
	Out             string
	Steps           int
	Cap             int
	Ring            int
	PoseLR          float64
	OpacityReg      float64
	AnchorWeight    float64
	Seed            int64
	ExtraArgs       string
	TimeoutMinutes  int
	FreeComfyModels bool
}

// BuildSplatFreeMemoryWorkflow builds a ComfyUI prompt that frees cached models/VRAM via `SplatFreeMemory`.
func BuildSplatFreeMemoryWorkflow() map[string]any {
	return map[string]any{
		"free": map[string]any{
			"class_type": "SplatFreeMemory",
			"inputs":     map[string]any{},
		},
	}
}

// BuildSplatTrainRoundWorkflow builds a ComfyUI prompt for the `SplatTrainRound` CUDA 3DGS trainer node.
func BuildSplatTrainRoundWorkflow(opts SplatTrainRoundOpts) map[string]any {
	if opts.Data == "" {
		opts.Data = "data"
	}
	if opts.Out == "" {
		opts.Out = "out"
	}
	if opts.Steps <= 0 {
		opts.Steps = 6000
	}
	if opts.Cap <= 0 {
		opts.Cap = 80000
	}
	if opts.AnchorWeight <= 0 {
		opts.AnchorWeight = 3.0
	}
	return map[string]any{
		"train": map[string]any{
			"class_type": "SplatTrainRound",
			"inputs": map[string]any{
				"work_dir":          opts.WorkDir,
				"data":              opts.Data,
				"out":               opts.Out,
				"steps":             opts.Steps,
				"cap":               opts.Cap,
				"ring":              opts.Ring,
				"pose_lr":           opts.PoseLR,
				"opacity_reg":       opts.OpacityReg,
				"anchor_weight":     opts.AnchorWeight,
				"seed":              opts.Seed,
				"extra_args":        opts.ExtraArgs,
				"timeout_minutes":   opts.TimeoutMinutes,
				"free_comfy_models": opts.FreeComfyModels,
			},
		},
	}
}
