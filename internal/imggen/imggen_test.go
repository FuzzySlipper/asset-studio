package imggen

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func sampleSingleStageGraph() map[string]any {
	return map[string]any{
		"unet": map[string]any{
			"class_type": "UNETLoader",
			"inputs":     map[string]any{"unet_name": "krea2_turbo_fp8_scaled.safetensors", "weight_dtype": "default"},
		},
		"clip": map[string]any{
			"class_type": "CLIPLoader",
			"inputs":     map[string]any{"clip_name": "qwen3vl_4b_fp8_scaled.safetensors", "type": "krea2"},
		},
		"vae": map[string]any{
			"class_type": "VAELoader",
			"inputs":     map[string]any{"vae_name": "qwen_image_vae.safetensors"},
		},
		"lora0": map[string]any{
			"class_type": "LoraLoaderModelOnly",
			"inputs":     map[string]any{"model": []any{"unet", 0}, "lora_name": "brom.safetensors", "strength_model": 0.35},
		},
		"lora1": map[string]any{
			"class_type": "LoraLoaderModelOnly",
			"inputs":     map[string]any{"model": []any{"lora0", 0}, "lora_name": "elmore.safetensors", "strength_model": 0.45},
		},
		"text": map[string]any{
			"class_type": "CLIPTextEncode",
			"inputs":     map[string]any{"clip": []any{"clip", 0}, "text": "initial prompt"},
		},
		"neg": map[string]any{
			"class_type": "ConditioningZeroOut",
			"inputs":     map[string]any{"conditioning": []any{"text", 0}},
		},
		"latent": map[string]any{
			"class_type": "EmptyLatentImage",
			"inputs":     map[string]any{"width": 832, "height": 1216, "batch_size": 1},
		},
		"sample": map[string]any{
			"class_type": "KSampler",
			"inputs": map[string]any{
				"model": []any{"lora1", 0}, "positive": []any{"text", 0}, "negative": []any{"neg", 0},
				"latent_image": []any{"latent", 0}, "seed": 1, "steps": 8, "cfg": 1.0,
				"sampler_name": "euler", "scheduler": "simple", "denoise": 1.0,
			},
		},
		"decode": map[string]any{
			"class_type": "VAEDecode",
			"inputs":     map[string]any{"samples": []any{"sample", 0}, "vae": []any{"vae", 0}},
		},
		"save": map[string]any{
			"class_type": "SaveImage",
			"inputs":     map[string]any{"images": []any{"decode", 0}, "filename_prefix": "rd/front"},
		},
	}
}

func sampleTwoStageGraph() map[string]any {
	return map[string]any{
		"1": map[string]any{
			"class_type": "UNETLoader",
			"inputs":     map[string]any{"unet_name": "qwen_image_2.1_int8_convrot.safetensors"},
		},
		"2": map[string]any{
			"class_type": "QwenImage21Cache",
			"inputs":     map[string]any{"model": []any{"1", 0}},
		},
		"3": map[string]any{
			"class_type": "LoraLoaderModelOnly",
			"inputs":     map[string]any{"model": []any{"2", 0}, "lora_name": "rusty-dagger-style-v1-qwen21.safetensors", "strength_model": 0.55},
		},
		"4": map[string]any{
			"class_type": "ModelPatchLoader",
			"inputs":     map[string]any{"name": "qwen_image_2.1_fun_controlnet_union_int8_convrot.safetensors"},
		},
		"5": map[string]any{
			"class_type": "ZImageFunControlnet",
			"inputs":     map[string]any{"model": []any{"3", 0}, "model_patch": []any{"4", 0}},
		},
		"6": map[string]any{
			"class_type": "TextEncodeQwenImage21",
			"inputs":     map[string]any{"prompt": "stage1 prompt", "negative_prompt": "blurry"},
		},
		"8": map[string]any{
			"class_type": "EmptyLatentImage",
			"inputs":     map[string]any{"width": 832, "height": 1216, "batch_size": 1},
		},
		"10": map[string]any{
			"class_type": "KSampler",
			"inputs": map[string]any{
				"model": []any{"5", 0}, "positive": []any{"6", 0}, "negative": []any{"6", 1},
				"latent_image": []any{"8", 0}, "seed": 11, "steps": 25, "cfg": 1.0,
				"sampler_name": "euler", "scheduler": "simple", "denoise": 1.0,
			},
		},
		"15": map[string]any{
			"class_type": "UNETLoader",
			"inputs":     map[string]any{"unet_name": "krea2_turbo_fp8_scaled.safetensors"},
		},
		"16": map[string]any{
			"class_type": "LoraLoaderModelOnly",
			"inputs":     map[string]any{"model": []any{"15", 0}, "lora_name": "rusty-dagger-style-v1-krea2.safetensors", "strength_model": 0.60},
		},
		"18": map[string]any{
			"class_type": "CLIPTextEncode",
			"inputs":     map[string]any{"text": "stage2 prompt"},
		},
		"22": map[string]any{
			"class_type": "KSampler",
			"inputs": map[string]any{
				"model": []any{"16", 0}, "positive": []any{"18", 0}, "negative": []any{"18", 0},
				"latent_image": []any{"10", 0}, "seed": 11, "steps": 8, "cfg": 1.0,
				"sampler_name": "euler", "scheduler": "simple", "denoise": 0.45,
			},
		},
	}
}

func makeTinyPNG(t *testing.T, w, h int) []byte {
	t.Helper()
	im := image.NewRGBA(image.Rect(0, 0, w, h))
	im.Set(0, 0, color.RGBA{R: 48, G: 52, B: 59, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, im); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func TestAnalyzeGraphAndFingerprinting(t *testing.T) {
	g1 := sampleSingleStageGraph()
	sum1, hash1, binds1, targets1 := AnalyzeGraph(g1)
	if len(sum1.Stages) != 1 || sum1.Stages[0].Steps != 8 || sum1.Stages[0].UNet != "krea2_turbo_fp8_scaled.safetensors" {
		t.Fatalf("unexpected stage1 summary: %+v", sum1.Stages)
	}
	if len(sum1.LoRAs) != 2 {
		t.Fatalf("expected 2 loras, got %d", len(sum1.LoRAs))
	}
	if sum1.Resolution == nil || sum1.Resolution.Width != 832 || sum1.Resolution.Height != 1216 {
		t.Fatalf("unexpected resolution: %+v", sum1.Resolution)
	}
	if len(binds1["seed"]) != 1 || len(targets1) != 1 {
		t.Fatalf("unexpected bindings/targets: binds=%+v targets=%+v", binds1, targets1)
	}

	// Mutating prompt text, seed, and filename prefix must NOT change structureHash
	g1Copy := sampleSingleStageGraph()
	g1Copy["text"].(map[string]any)["inputs"].(map[string]any)["text"] = "completely different subject"
	g1Copy["sample"].(map[string]any)["inputs"].(map[string]any)["seed"] = 99999
	g1Copy["save"].(map[string]any)["inputs"].(map[string]any)["filename_prefix"] = "other/prefix"
	_, hash1Copy, _, _ := AnalyzeGraph(g1Copy)
	if hash1 != hash1Copy {
		t.Fatalf("structureHash should ignore prompt/seed/prefix: %s != %s", hash1, hash1Copy)
	}

	// Changing LoRA strength MUST change structureHash
	g1Copy["lora1"].(map[string]any)["inputs"].(map[string]any)["strength_model"] = 0.65
	_, hash1Changed, _, _ := AnalyzeGraph(g1Copy)
	if hash1 == hash1Changed {
		t.Fatalf("structureHash must change when lora strength changes")
	}

	// Two-stage Qwen 2.1 -> Krea 2 graph
	sum2, _, binds2, targets2 := AnalyzeGraph(sampleTwoStageGraph())
	if len(sum2.Stages) != 2 {
		t.Fatalf("expected 2 stages, got %d", len(sum2.Stages))
	}
	if sum2.Stages[0].UNet != "qwen_image_2.1_int8_convrot.safetensors" || sum2.Stages[1].UNet != "krea2_turbo_fp8_scaled.safetensors" {
		t.Fatalf("unexpected 2-stage unets: %+v", sum2.Stages)
	}
	if len(binds2["seed"]) != 2 {
		t.Fatalf("expected 2 seed bindings in 2-stage graph, got %+v", binds2["seed"])
	}
	if len(targets2) < 2 {
		t.Fatalf("expected >=2 prompt targets in 2-stage graph, got %+v", targets2)
	}
}

func TestWorkflowVersioningDiffAndRender(t *testing.T) {
	dir := t.TempDir()
	repo := NewRepo(dir, "authoring/imggen", nil)

	wf, v1, err := repo.CreateWorkflow(CreateWorkflowInput{
		ID:       "rd-character-front",
		Name:     "Character Concept Front",
		Category: "character-concept",
		Label:    "New B",
		PromptTemplate: PromptTemplate{
			Joiner: " ",
			Sections: []PromptSection{
				{ID: "style", Label: "Style", Role: "generic", Text: "Painting style of Elmore and Brom."},
				{ID: "subject", Label: "Brief", Role: "variable", Text: "{{brief}}."},
			},
			Variables: []PromptVariable{
				{Name: "brief", Type: "string", Required: true},
			},
		},
		APIGraph: sampleSingleStageGraph(),
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}
	if wf.ActiveVersion != 1 || v1.Version != 1 {
		t.Fatalf("expected v1 active, got wf=%+v v1=%+v", wf, v1)
	}

	// Duplicate ID must fail (forces using CreateVersion instead of spawning duplicate entries)
	if _, _, err := repo.CreateWorkflow(CreateWorkflowInput{ID: "rd-character-front", Name: "Dup"}); err == nil {
		t.Fatalf("expected error on duplicate workflow ID")
	}

	// Add v2 under the SAME entry with 2-stage graph & updated style prompt
	wf2, v2, err := repo.CreateVersion("rd-character-front", CreateVersionInput{
		Label:     "Dual RD 2-Stage",
		Changelog: "Switched to custom rd_gouache LoRAs on Qwen 2.1 + Krea 2",
		SetActive: true,
		PromptTemplate: &PromptTemplate{
			Joiner: "\n\n",
			Sections: []PromptSection{
				{ID: "trigger", Label: "Trigger", Role: "generic", Text: "rd_gouache."},
				{ID: "subject", Label: "Brief", Role: "variable", Text: "{{brief}}."},
			},
			Variables: []PromptVariable{
				{Name: "brief", Type: "string", Required: true},
			},
		},
		APIGraph: sampleTwoStageGraph(),
	})
	if err != nil {
		t.Fatalf("CreateVersion: %v", err)
	}
	if wf2.ActiveVersion != 2 || wf2.LatestVersion != 2 || v2.Version != 2 {
		t.Fatalf("unexpected v2 state: wf=%+v v2=%+v", wf2, v2)
	}

	// Semantic diff v1 -> v2
	diff := DiffVersions(v1, v2)
	if !diff.StructureChanged {
		t.Fatalf("expected StructureChanged=true")
	}
	if len(diff.LoRAs) != 4 {
		t.Fatalf("expected 4 LoRA deltas (2 removed, 2 added), got %+v", diff.LoRAs)
	}
	if len(diff.PromptSections) != 2 {
		t.Fatalf("expected 2 prompt section deltas (style removed, trigger added), got %+v", diff.PromptSections)
	}

	// Render v2 graph with variables, seed, and PNG tag
	apiGraph, err := repo.GetAPIGraph("rd-character-front", 2)
	if err != nil {
		t.Fatalf("GetAPIGraph: %v", err)
	}
	seed := int64(42)
	rendered, promptStr, _, extra, err := RenderGraph(apiGraph, v2, map[string]any{"brief": "A Breton knight"}, &seed, nil, &PNGTag{
		Schema: 1, Project: "rusty-dagger", Workflow: "rd-character-front", Version: 2,
	})
	if err != nil {
		t.Fatalf("RenderGraph: %v", err)
	}
	if !strings.Contains(promptStr, "rd_gouache.") || !strings.Contains(promptStr, "A Breton knight.") {
		t.Fatalf("unexpected rendered prompt: %q", promptStr)
	}
	if rendered["10"].(map[string]any)["inputs"].(map[string]any)["seed"] != int64(42) {
		t.Fatalf("stage1 seed not injected")
	}
	if rendered["22"].(map[string]any)["inputs"].(map[string]any)["seed"] != int64(42) {
		t.Fatalf("stage2 seed not injected")
	}
	if extra["asset_studio"] == nil {
		t.Fatalf("expected asset_studio in extra_pnginfo")
	}

	// Fingerprint lookup
	matches, err := repo.FindByStructureHash(v1.StructureHash)
	if err != nil || len(matches) != 1 || matches[0].Version != 1 {
		t.Fatalf("expected v1 fingerprint match, got %+v (err=%v)", matches, err)
	}
}

func TestPNGMetadataRoundTrip(t *testing.T) {
	basePNG := makeTinyPNG(t, 16, 16)
	g := sampleSingleStageGraph()
	gRaw, _ := json.Marshal(g)
	tagRaw, _ := json.Marshal(PNGTag{
		Schema:   1,
		Project:  "rusty-dagger",
		Workflow: "rd-character-front",
		Version:  3,
		Vars:     map[string]any{"brief": "Merchant"},
	})
	tagged := InjectPNGTextChunk(basePNG, "prompt", string(gRaw))
	tagged = InjectPNGTextChunk(tagged, "asset_studio", string(tagRaw))

	prov := ExtractPNGProvenance(tagged)
	if prov == nil || !prov.HasAssetStudioTag || !prov.HasComfyPrompt {
		t.Fatalf("expected both asset_studio tag and comfy prompt, got %+v", prov)
	}
	if prov.Tag.Workflow != "rd-character-front" || prov.Tag.Version != 3 {
		t.Fatalf("unexpected tag: %+v", prov.Tag)
	}
	if prov.Seed != "1" || prov.Prompt != "initial prompt" {
		t.Fatalf("unexpected prompt/seed: prompt=%q seed=%q", prov.Prompt, prov.Seed)
	}
}

func TestTrainingDatasetValidationAndJSONLImport(t *testing.T) {
	dir := t.TempDir()
	dsDir := filepath.Join(dir, "local", "training", "rd-v1")
	if err := os.MkdirAll(dsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	pngBytes := makeTinyPNG(t, 832, 1216)
	_ = os.WriteFile(filepath.Join(dsDir, "rd__01_argonian_01.png"), pngBytes, 0o644)
	_ = os.WriteFile(filepath.Join(dsDir, "rd__01_argonian_01.txt"), []byte("rd_gouache, an emerald argonian scholar"), 0o644)
	_ = os.WriteFile(filepath.Join(dsDir, "rd__02_khajiit_01.png"), pngBytes, 0o644)
	_ = os.WriteFile(filepath.Join(dsDir, "rd__02_khajiit_01.txt"), []byte("a tawny khajiit merchant in oil painting style"), 0o644)

	repo := NewRepo(dir, "authoring/imggen", nil)
	_, v1, err := repo.CreateDataset(CreateDatasetInput{
		ID:                 "rd-style",
		Name:               "Rusty Dagger Style",
		TriggerToken:       "rd_gouache",
		BannedCaptionTerms: []string{"oil painting", "brushwork"},
		Storage:            DatasetStorage{LocalDir: "local/training/rd-v1"},
	})
	if err != nil {
		t.Fatalf("CreateDataset: %v", err)
	}
	if v1.Stats.ImageCount != 2 || v1.Stats.MissingTriggerCount != 1 || v1.Stats.BannedTermHits != 1 {
		t.Fatalf("unexpected dataset stats: %+v", v1.Stats)
	}

	// Training model + JSONL import + eval link + promote + workflow backlink
	_, err = repo.CreateTrainingModel(CreateTrainingModelInput{
		ID:           "rd-style-krea2",
		Name:         "RD Style (Krea 2)",
		Family:       "rd-style",
		BaseModel:    "krea2-raw",
		TriggerToken: "rd_gouache",
	})
	if err != nil {
		t.Fatalf("CreateTrainingModel: %v", err)
	}

	jsonl := strings.Join([]string{
		`{"segment": 1, "of": 2, "prompt_id": "p1", "host": "http://192.168.1.23:8188", "dataset": "rd_style_v1", "steps": 500, "total_steps": 500, "from": null, "saved": ["rd_krea2_seg1_500.safetensors"], "seconds": 18000, "finished": "2026-11-30T03:00:00", "model": "krea2-raw", "rank": 32, "learning_rate": 0.0001, "batch": 1, "training_dtype": "bf16", "checkpoint_depth": 2, "algorithm": "LoRA", "bucket": true}`,
		`{"segment": 2, "of": 2, "prompt_id": "p2", "host": "http://192.168.1.23:8188", "dataset": "rd_style_v1", "steps": 500, "total_steps": 1000, "from": "rd_krea2_seg1_500.safetensors", "saved": ["rd_krea2_seg2_1000.safetensors"], "seconds": 17500, "finished": "2026-11-30T08:00:00", "model": "krea2-raw", "rank": 32, "learning_rate": 0.0001, "batch": 1, "training_dtype": "bf16", "checkpoint_depth": 2, "algorithm": "LoRA", "bucket": true}`,
	}, "\n")

	run, err := repo.ImportTrainJSONL("rd-style-krea2", "2026-11-30-r1", "rd-style@v1", []byte(jsonl))
	if err != nil {
		t.Fatalf("ImportTrainJSONL: %v", err)
	}
	if len(run.Segments) != 2 || run.Hyperparams.TotalSteps != 1000 {
		t.Fatalf("unexpected imported run: %+v", run)
	}

	if _, err := repo.LinkCheckpointEval("rd-style-krea2", run.ID, 1000, CheckpointEval{
		ReviewBatchID: "rb-123", Verdict: "winner", Summary: "0/10 rejected",
	}); err != nil {
		t.Fatalf("LinkCheckpointEval: %v", err)
	}

	promoted, err := repo.PromoteCheckpoint("rd-style-krea2", PromoteInput{
		RunID:               run.ID,
		CheckpointStep:      1000,
		PublishedFilename:   "rusty-dagger-style-v1-krea2.safetensors",
		RecommendedStrength: &StrengthRange{Min: 0.55, Max: 0.65, Default: 0.60},
		SyncedHosts:         []string{"nas", "gpu-lab"},
	})
	if err != nil {
		t.Fatalf("PromoteCheckpoint: %v", err)
	}
	if promoted.Promoted == nil || promoted.Promoted.PublishedFilename != "rusty-dagger-style-v1-krea2.safetensors" {
		t.Fatalf("unexpected promoted checkpoint: %+v", promoted.Promoted)
	}

	// Create a workflow that uses the promoted LoRA and check reverse backlink!
	_, _, err = repo.CreateWorkflow(CreateWorkflowInput{
		ID:       "rd-2stage",
		Name:     "RD 2-Stage",
		APIGraph: sampleTwoStageGraph(),
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}
	detail, err := repo.GetTrainingModelDetail("rd-style-krea2")
	if err != nil {
		t.Fatalf("GetTrainingModelDetail: %v", err)
	}
	if len(detail.UsedBy) != 1 || detail.UsedBy[0].WorkflowID != "rd-2stage" {
		t.Fatalf("expected backlink to rd-2stage, got %+v", detail.UsedBy)
	}
}
