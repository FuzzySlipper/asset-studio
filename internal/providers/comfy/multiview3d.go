package comfy

import "fmt"

// Pixal3DMVOptions configures a ComfyUI Pixal3D Multi-View -> Trellis2 shape/texture ->
// RemeshMesh -> DecimateMesh -> UnwrapMesh -> BakeTextureFromVoxel -> ApplyTextureToMesh -> SaveGLB workflow.
//
// Expects 1-4 square views framed at ~1/1.1 of the canvas on a solid black (#000000) background
// (shared scale across all provided views). At least one view (typically Front) must be set.
type Pixal3DMVOptions struct {
	Front          string
	Left           string
	Back           string
	Right          string
	FOV            float64 // Horizontal FOV in degrees (default 20.0)
	Seed           int64
	UpsampleRes    int    // Trellis2UpsampleStage target_resolution (default 1024)
	RemeshRes      int    // RemeshMesh voxel resolution before decimation (default 512)
	TargetFaces    int    // DecimateMesh face count prior to UV unwrap/bake (default 120000)
	TextureSize    int    // BakeTextureFromVoxel resolution (default 1024)
	FilenamePrefix string
	UNet           string // default pixal3d_multiview_int8_convrot.safetensors
	CLIPVision     string // default dino_v3_L_naf_fp32.safetensors
	ShapeVAE       string // default trellis_2_shape_vae_bf16.safetensors
	TextureVAE     string // default trellis_2_texture_vae_bf16.safetensors
}

// BuildPixal3DMVGraph returns a ComfyUI prompt graph executing Pixal3D Multi-View with the
// required RemeshMesh step before DecimateMesh so the O-voxel output stays watertight.
func BuildPixal3DMVGraph(opts Pixal3DMVOptions) map[string]any {
	prefix := opts.FilenamePrefix
	if prefix == "" {
		prefix = "pixal3d_mv"
	}
	fov := opts.FOV
	if fov <= 0 {
		fov = 20.0
	}
	upsampleRes := opts.UpsampleRes
	if upsampleRes <= 0 {
		upsampleRes = 1024
	}
	remeshRes := opts.RemeshRes
	if remeshRes <= 0 {
		remeshRes = 512
	}
	targetFaces := opts.TargetFaces
	if targetFaces <= 0 {
		targetFaces = 120000
	}
	texSize := opts.TextureSize
	if texSize <= 0 {
		texSize = 1024
	}
	unet := opts.UNet
	if unet == "" {
		unet = "pixal3d_multiview_int8_convrot.safetensors"
	}
	clipV := opts.CLIPVision
	if clipV == "" {
		clipV = "dino_v3_L_naf_fp32.safetensors"
	}
	shapeVAE := opts.ShapeVAE
	if shapeVAE == "" {
		shapeVAE = "trellis_2_shape_vae_bf16.safetensors"
	}
	texVAE := opts.TextureVAE
	if texVAE == "" {
		texVAE = "trellis_2_texture_vae_bf16.safetensors"
	}

	graph := map[string]any{
		"unet": map[string]any{
			"class_type": "UNETLoader",
			"inputs": map[string]any{
				"unet_name":    unet,
				"weight_dtype": "default",
			},
		},
		"clip_v": map[string]any{
			"class_type": "CLIPVisionLoader",
			"inputs": map[string]any{
				"clip_name": clipV,
			},
		},
		"shape_vae": map[string]any{
			"class_type": "VAELoader",
			"inputs": map[string]any{
				"vae_name": shapeVAE,
			},
		},
		"tex_vae": map[string]any{
			"class_type": "VAELoader",
			"inputs": map[string]any{
				"vae_name": texVAE,
			},
		},
		"empty_struct": map[string]any{
			"class_type": "EmptyTrellis2LatentStructure",
			"inputs": map[string]any{
				"batch_size": 1,
			},
		},
	}

	condInputs := map[string]any{
		"clip_vision_model": []any{"clip_v", 0},
		"fov":               fov,
	}
	addView := func(key, filename string) {
		if filename == "" {
			return
		}
		nid := "img_" + key
		graph[nid] = map[string]any{
			"class_type": "LoadImage",
			"inputs":     map[string]any{"image": filename},
		}
		condInputs[key] = []any{nid, 0}
	}
	addView("front", opts.Front)
	addView("left", opts.Left)
	addView("back", opts.Back)
	addView("right", opts.Right)

	graph["cond"] = map[string]any{
		"class_type": "Pixal3DMultiViewConditioning",
		"inputs":     condInputs,
	}

	// Structure stage
	graph["cfg_ov_s"] = map[string]any{
		"class_type": "CFGOverride",
		"inputs": map[string]any{
			"model":         []any{"unet", 0},
			"cfg":           1.0,
			"start_percent": 0.667,
			"end_percent":   1.0,
		},
	}
	graph["rescale_s"] = map[string]any{
		"class_type": "RescaleCFG",
		"inputs": map[string]any{
			"model":      []any{"cfg_ov_s", 0},
			"multiplier": 0.7,
		},
	}
	graph["shift_s"] = map[string]any{
		"class_type": "ModelSamplingSD3",
		"inputs": map[string]any{
			"model": []any{"rescale_s", 0},
			"shift": 5.0,
		},
	}
	graph["ks_struct"] = map[string]any{
		"class_type": "KSampler",
		"inputs": map[string]any{
			"model":        []any{"shift_s", 0},
			"positive":     []any{"cond", 0},
			"negative":     []any{"cond", 1},
			"latent_image": []any{"empty_struct", 0},
			"seed":         opts.Seed,
			"steps":        12,
			"cfg":          7.5,
			"sampler_name": "euler",
			"scheduler":    "normal",
			"denoise":      1.0,
		},
	}
	graph["dec_struct"] = map[string]any{
		"class_type": "VaeDecodeStructureTrellis2",
		"inputs": map[string]any{
			"samples":    []any{"ks_struct", 0},
			"vae":        []any{"shape_vae", 0},
			"resolution": "32",
		},
	}

	// Shape stage
	graph["shape_stage"] = map[string]any{
		"class_type": "Trellis2ShapeStage",
		"inputs": map[string]any{
			"positive": []any{"cond", 0},
			"negative": []any{"cond", 1},
			"voxel":    []any{"dec_struct", 0},
		},
	}
	graph["cfg_ov_sh"] = map[string]any{
		"class_type": "CFGOverride",
		"inputs": map[string]any{
			"model":         []any{"unet", 0},
			"cfg":           1.0,
			"start_percent": 0.769,
			"end_percent":   1.0,
		},
	}
	graph["rescale_sh"] = map[string]any{
		"class_type": "RescaleCFG",
		"inputs": map[string]any{
			"model":      []any{"cfg_ov_sh", 0},
			"multiplier": 0.5,
		},
	}
	graph["ks_shape"] = map[string]any{
		"class_type": "KSampler",
		"inputs": map[string]any{
			"model":        []any{"rescale_sh", 0},
			"positive":     []any{"shape_stage", 0},
			"negative":     []any{"shape_stage", 1},
			"latent_image": []any{"shape_stage", 2},
			"seed":         opts.Seed,
			"steps":        20,
			"cfg":          7.5,
			"sampler_name": "euler",
			"scheduler":    "normal",
			"denoise":      1.0,
		},
	}

	// Upsample stage
	graph["up_stage"] = map[string]any{
		"class_type": "Trellis2UpsampleStage",
		"inputs": map[string]any{
			"positive":          []any{"shape_stage", 0},
			"negative":          []any{"shape_stage", 1},
			"shape_latent":      []any{"ks_shape", 0},
			"vae":               []any{"shape_vae", 0},
			"target_resolution": upsampleRes,
		},
	}
	graph["ks_up"] = map[string]any{
		"class_type": "KSampler",
		"inputs": map[string]any{
			"model":        []any{"rescale_sh", 0},
			"positive":     []any{"up_stage", 0},
			"negative":     []any{"up_stage", 1},
			"latent_image": []any{"up_stage", 2},
			"seed":         opts.Seed,
			"steps":        12,
			"cfg":          7.5,
			"sampler_name": "euler",
			"scheduler":    "simple",
			"denoise":      1.0,
		},
	}
	graph["dec_shape"] = map[string]any{
		"class_type": "VaeDecodeShapeTrellis",
		"inputs": map[string]any{
			"samples": []any{"ks_up", 0},
			"vae":     []any{"shape_vae", 0},
		},
	}

	// Texture stage
	graph["tex_stage"] = map[string]any{
		"class_type": "Trellis2TextureStage",
		"inputs": map[string]any{
			"positive":     []any{"up_stage", 0},
			"negative":     []any{"up_stage", 1},
			"shape_latent": []any{"ks_up", 0},
		},
	}
	graph["ks_tex"] = map[string]any{
		"class_type": "KSampler",
		"inputs": map[string]any{
			"model":        []any{"unet", 0},
			"positive":     []any{"tex_stage", 0},
			"negative":     []any{"tex_stage", 1},
			"latent_image": []any{"tex_stage", 2},
			"seed":         opts.Seed + 1,
			"steps":        12,
			"cfg":          1.0,
			"sampler_name": "euler",
			"scheduler":    "normal",
			"denoise":      1.0,
		},
	}
	graph["dec_tex"] = map[string]any{
		"class_type": "VaeDecodeTextureTrellis",
		"inputs": map[string]any{
			"samples":          []any{"ks_tex", 0},
			"vae":              []any{"tex_vae", 0},
			"shape_subdivides": []any{"dec_shape", 1},
		},
	}

	// Watertight solid remesh BEFORE decimation (required for O-voxel output), then unwrap & PBR bake
	graph["remesh"] = map[string]any{
		"class_type": "RemeshMesh",
		"inputs": map[string]any{
			"mesh":                  []any{"dec_shape", 0},
			"resolution":            remeshRes,
			"sign_mode":             "solid",
			"sign_mode.fill":        20.0,
			"sign_mode.qef":         false,
			"band":                  1.0,
			"project_back":          0.5,
			"fix_poles":             false,
			"smooth_iters":          2,
			"drop_small_components": 0.01,
			"precluster_max_verts":  20000000,
		},
	}
	graph["decimate"] = map[string]any{
		"class_type": "DecimateMesh",
		"inputs": map[string]any{
			"mesh":              []any{"remesh", 0},
			"target_face_count": targetFaces,
			"placement_mode":    "midpoint",
		},
	}
	graph["smooth"] = map[string]any{
		"class_type": "MeshSmoothNormals",
		"inputs": map[string]any{
			"mesh":         []any{"decimate", 0},
			"crease_angle": 180.0,
		},
	}
	graph["unwrap"] = map[string]any{
		"class_type": "UnwrapMesh",
		"inputs": map[string]any{
			"mesh":          []any{"smooth", 0},
			"segmenter":     "pec",
			"resolution":    texSize,
			"padding":       1,
			"weld_distance": 0.0002,
		},
	}
	graph["bake"] = map[string]any{
		"class_type": "BakeTextureFromVoxel",
		"inputs": map[string]any{
			"mesh":           []any{"unwrap", 0},
			"voxel_colors":   []any{"dec_tex", 0},
			"reference_mesh": []any{"dec_shape", 0},
			"texture_size":   texSize,
		},
	}
	graph["apply"] = map[string]any{
		"class_type": "ApplyTextureToMesh",
		"inputs": map[string]any{
			"mesh":       []any{"unwrap", 0},
			"base_color": []any{"bake", 0},
			"metallic":   []any{"bake", 1},
			"roughness":  []any{"bake", 2},
		},
	}
	graph["save"] = map[string]any{
		"class_type": "SaveGLB",
		"inputs": map[string]any{
			"mesh":            []any{"apply", 0},
			"filename_prefix": "3d/" + prefix,
		},
	}
	return graph
}

// Hunyuan3DMVOptions configures a ComfyUI Hunyuan3D v2 Multi-View shape-generation workflow.
//
// Expects 1-4 square views framed at ~1/1.15 of the canvas on a solid white (#FFFFFF) background.
// Produces a sharp, watertight untextured mesh ideal for VDTM-retextured wardrobe pieces.
type Hunyuan3DMVOptions struct {
	Front            string
	Left             string
	Back             string
	Right            string
	Seed             int64
	Steps            int     // default 20
	CFG              float64 // default 7.5
	Resolution       int     // EmptyLatentHunyuan3Dv2 resolution (default 3072)
	OctreeResolution int     // VAEDecodeHunyuan3D octree_resolution (default 256)
	Threshold        float64 // VoxelToMesh threshold (default 0.6)
	FilenamePrefix   string
	Checkpoint       string // default hunyuan3d-dit-v2-mv_fp16.safetensors
}

// BuildHunyuan3DMVGraph returns a ComfyUI prompt graph executing Hunyuan3D v2 Multi-View -> SaveGLB.
func BuildHunyuan3DMVGraph(opts Hunyuan3DMVOptions) map[string]any {
	prefix := opts.FilenamePrefix
	if prefix == "" {
		prefix = "hunyuan3d_mv"
	}
	ckpt := opts.Checkpoint
	if ckpt == "" {
		ckpt = "hunyuan3d-dit-v2-mv_fp16.safetensors"
	}
	steps := opts.Steps
	if steps <= 0 {
		steps = 20
	}
	cfg := opts.CFG
	if cfg <= 0 {
		cfg = 7.5
	}
	res := opts.Resolution
	if res <= 0 {
		res = 3072
	}
	octree := opts.OctreeResolution
	if octree <= 0 {
		octree = 256
	}
	thresh := opts.Threshold
	if thresh == 0 {
		thresh = 0.6
	}

	graph := map[string]any{
		"ckpt": map[string]any{
			"class_type": "ImageOnlyCheckpointLoader",
			"inputs": map[string]any{
				"ckpt_name": ckpt,
			},
		},
		"shift": map[string]any{
			"class_type": "ModelSamplingAuraFlow",
			"inputs": map[string]any{
				"model": []any{"ckpt", 0},
				"shift": 1.0,
			},
		},
	}

	condInputs := map[string]any{}
	addView := func(key, filename string) {
		if filename == "" {
			return
		}
		imgID := "img_" + key
		cvID := "cv_" + key
		graph[imgID] = map[string]any{
			"class_type": "LoadImage",
			"inputs":     map[string]any{"image": filename},
		}
		graph[cvID] = map[string]any{
			"class_type": "CLIPVisionEncode",
			"inputs": map[string]any{
				"clip_vision": []any{"ckpt", 1},
				"image":       []any{imgID, 0},
				"crop":        "none",
			},
		}
		condInputs[key] = []any{cvID, 0}
	}
	addView("front", opts.Front)
	addView("left", opts.Left)
	addView("back", opts.Back)
	addView("right", opts.Right)

	graph["cond"] = map[string]any{
		"class_type": "Hunyuan3Dv2ConditioningMultiView",
		"inputs":     condInputs,
	}
	graph["lat"] = map[string]any{
		"class_type": "EmptyLatentHunyuan3Dv2",
		"inputs": map[string]any{
			"resolution": res,
			"batch_size": 1,
		},
	}
	graph["ks"] = map[string]any{
		"class_type": "KSampler",
		"inputs": map[string]any{
			"model":        []any{"shift", 0},
			"positive":     []any{"cond", 0},
			"negative":     []any{"cond", 1},
			"latent_image": []any{"lat", 0},
			"seed":         opts.Seed,
			"steps":        steps,
			"cfg":          cfg,
			"sampler_name": "euler",
			"scheduler":    "normal",
			"denoise":      1.0,
		},
	}
	graph["dec"] = map[string]any{
		"class_type": "VAEDecodeHunyuan3D",
		"inputs": map[string]any{
			"samples":           []any{"ks", 0},
			"vae":               []any{"ckpt", 2},
			"num_chunks":        8000,
			"octree_resolution": octree,
		},
	}
	graph["mesh"] = map[string]any{
		"class_type": "VoxelToMesh",
		"inputs": map[string]any{
			"voxel":     []any{"dec", 0},
			"algorithm": "surface net",
			"threshold": thresh,
		},
	}
	graph["save"] = map[string]any{
		"class_type": "SaveGLB",
		"inputs": map[string]any{
			"mesh":            []any{"mesh", 0},
			"filename_prefix": fmt.Sprintf("3d/%s", prefix),
		},
	}
	return graph
}
