package imggen

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var standardComfyNodes = map[string]bool{
	"UNETLoader": true, "CheckpointLoaderSimple": true, "ImageOnlyCheckpointLoader": true,
	"CLIPLoader": true, "DualCLIPLoader": true, "VAELoader": true, "VAEEncode": true, "VAEDecode": true,
	"CLIPTextEncode": true, "ConditioningZeroOut": true, "ConditioningCombine": true,
	"EmptyLatentImage": true, "EmptySD3LatentImage": true, "LoadImage": true, "SaveImage": true,
	"PreviewImage": true, "KSampler": true, "KSamplerAdvanced": true, "SamplerCustom": true,
	"SamplerCustomAdvanced": true, "KSamplerSelect": true, "BasicGuider": true, "CFGGuider": true,
	"RandomNoise": true, "ManualSigmas": true, "BasicScheduler": true, "LoraLoader": true,
	"LoraLoaderModelOnly": true, "ModelSamplingAuraFlow": true, "ModelSamplingFlux": true,
	"ModelPatchLoader": true, "ControlNetLoader": true, "ControlNetApply": true,
	"ControlNetApplyAdvanced": true, "ImageToMask": true, "ImageScale": true,
}

var varPlaceholderRe = regexp.MustCompile(`\{\{\s*([a-zA-Z0-9_.\-]+)\s*\}\}`)

type parsedNode struct {
	id        string
	classType string
	inputs    map[string]any
}

func parseAPIGraph(graph map[string]any) map[string]parsedNode {
	nodes := make(map[string]parsedNode, len(graph))
	for id, raw := range graph {
		obj, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		ct, _ := obj["class_type"].(string)
		if ct == "" {
			continue
		}
		inp, _ := obj["inputs"].(map[string]any)
		if inp == nil {
			inp = map[string]any{}
		}
		nodes[id] = parsedNode{id: id, classType: ct, inputs: inp}
	}
	return nodes
}

func sortedNodeIDs(nodes map[string]parsedNode) []string {
	ids := make([]string, 0, len(nodes))
	for id := range nodes {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		ni, ei := strconv.Atoi(ids[i])
		nj, ej := strconv.Atoi(ids[j])
		if ei == nil && ej == nil {
			return ni < nj
		}
		return ids[i] < ids[j]
	})
	return ids
}

func refNodeID(v any) (string, bool) {
	arr, ok := v.([]any)
	if !ok || len(arr) < 1 {
		return "", false
	}
	return fmt.Sprint(arr[0]), true
}

func asFloat(v any) (float64, bool) {
	switch t := v.(type) {
	case float64:
		if !math.IsNaN(t) && !math.IsInf(t, 0) {
			return t, true
		}
	case int:
		return float64(t), true
	case int64:
		return float64(t), true
	case json.Number:
		if f, err := t.Float64(); err == nil {
			return f, true
		}
	}
	return 0, false
}

func asInt(v any) (int, bool) {
	if f, ok := asFloat(v); ok {
		return int(math.Round(f)), true
	}
	return 0, false
}

// traceModelUpstream follows model links to find the UNET/checkpoint name for a sampler stage.
func traceModelUpstream(nodeID string, nodes map[string]parsedNode, visited map[string]bool) string {
	if visited[nodeID] {
		return ""
	}
	visited[nodeID] = true
	n, ok := nodes[nodeID]
	if !ok {
		return ""
	}
	for _, k := range []string{"unet_name", "ckpt_name", "model_name", "diffusion_model"} {
		if s, ok := n.inputs[k].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	for _, k := range []string{"model", "guider", "base_model"} {
		if ref, ok := refNodeID(n.inputs[k]); ok {
			if found := traceModelUpstream(ref, nodes, visited); found != "" {
				return found
			}
		}
	}
	return ""
}

func traceTextNode(nodeID string, nodes map[string]parsedNode, visited map[string]bool) (string, string, string) {
	if visited[nodeID] {
		return "", "", ""
	}
	visited[nodeID] = true
	n, ok := nodes[nodeID]
	if !ok {
		return "", "", ""
	}
	for _, k := range []string{"prompt", "text", "t5xxl", "clip_l", "positive", "string"} {
		if s, ok := n.inputs[k].(string); ok && strings.TrimSpace(s) != "" {
			return n.id, k, strings.TrimSpace(s)
		}
		if ref, ok := refNodeID(n.inputs[k]); ok {
			if nid, inp, txt := traceTextNode(ref, nodes, visited); txt != "" {
				return nid, inp, txt
			}
		}
	}
	for _, k := range []string{"conditioning", "guider", "conditioning_1", "conditioning_to"} {
		if ref, ok := refNodeID(n.inputs[k]); ok {
			if nid, inp, txt := traceTextNode(ref, nodes, visited); txt != "" {
				return nid, inp, txt
			}
		}
	}
	return "", "", ""
}

// ExtractPromptAndSeedFromGraph extracts the first positive prompt, negative prompt, and seed from an API graph.
func ExtractPromptAndSeedFromGraph(graph map[string]any) (prompt, negative, seed string) {
	nodes := parseAPIGraph(graph)
	ids := sortedNodeIDs(nodes)
	for _, id := range ids {
		n := nodes[id]
		if !isSamplerClass(n.classType) {
			continue
		}
		if prompt == "" {
			if ref, ok := refNodeID(n.inputs["positive"]); ok {
				_, _, prompt = traceTextNode(ref, nodes, map[string]bool{})
			} else if ref, ok := refNodeID(n.inputs["guider"]); ok {
				_, _, prompt = traceTextNode(ref, nodes, map[string]bool{})
			}
		}
		if negative == "" {
			if ref, ok := refNodeID(n.inputs["negative"]); ok {
				if negNode, exists := nodes[ref]; exists {
					if np, ok := negNode.inputs["negative_prompt"].(string); ok && strings.TrimSpace(np) != "" {
						negative = strings.TrimSpace(np)
					} else if negNode.classType != "ConditioningZeroOut" {
						_, _, negative = traceTextNode(ref, nodes, map[string]bool{})
					}
				}
			}
		}
		if seed == "" {
			if rawSeed, ok := n.inputs["seed"]; ok {
				seed = fmt.Sprint(rawSeed)
			} else if rawSeed, ok := n.inputs["noise_seed"]; ok {
				seed = fmt.Sprint(rawSeed)
			} else if ref, ok := refNodeID(n.inputs["noise"]); ok {
				if nn, exists := nodes[ref]; exists {
					if rawSeed, ok := nn.inputs["noise_seed"]; ok {
						seed = fmt.Sprint(rawSeed)
					} else if rawSeed, ok := nn.inputs["seed"]; ok {
						seed = fmt.Sprint(rawSeed)
					}
				}
			}
		}
	}
	// Fallback scan for text encoders if no sampler wiring matched
	if prompt == "" {
		for _, id := range ids {
			n := nodes[id]
			if strings.Contains(n.classType, "TextEncode") {
				_, _, txt := traceTextNode(id, nodes, map[string]bool{})
				if txt != "" {
					prompt = txt
					break
				}
			}
		}
	}
	return prompt, negative, seed
}

func isSamplerClass(ct string) bool {
	return ct == "KSampler" || ct == "KSamplerAdvanced" || ct == "SamplerCustom" || ct == "SamplerCustomAdvanced"
}

// AnalyzeGraph inspects a ComfyUI API prompt graph and returns a human-readable GraphSummary,
// a normalized structural fingerprint (structureHash), auto-detected ParameterBindings, and PromptTargets.
func AnalyzeGraph(graph map[string]any) (GraphSummary, string, map[string][]ParameterBinding, []PromptTarget) {
	nodes := parseAPIGraph(graph)
	ids := sortedNodeIDs(nodes)

	summary := GraphSummary{
		Provider:  "comfyui",
		NodeCount: len(nodes),
	}
	bindings := map[string][]ParameterBinding{}
	targets := make([]PromptTarget, 0)
	seenTarget := map[string]bool{}
	seenModels := map[string]bool{}
	seenControlNets := map[string]bool{}
	seenCustom := map[string]bool{}
	classCounts := map[string]int{}

	stageIdx := 0
	for _, id := range ids {
		n := nodes[id]
		ct := n.classType
		classCounts[ct]++
		if !standardComfyNodes[ct] {
			seenCustom[ct] = true
		}

		// Models (UNET / Checkpoint / CLIP / VAE)
		for _, k := range []string{"unet_name", "ckpt_name", "model_name", "diffusion_model", "clip_name", "clip_name1", "clip_name2", "vae_name"} {
			if s, ok := n.inputs[k].(string); ok && strings.TrimSpace(s) != "" {
				seenModels[strings.TrimSpace(s)] = true
			}
		}

		// ControlNets / Model Patches
		lowerCT := strings.ToLower(ct)
		if strings.Contains(lowerCT, "controlnet") || ct == "ModelPatchLoader" {
			for _, k := range []string{"control_net_name", "name", "patch_name"} {
				if s, ok := n.inputs[k].(string); ok && strings.TrimSpace(s) != "" {
					seenControlNets[strings.TrimSpace(s)] = true
				}
			}
		}

		// LoRAs
		if strings.Contains(lowerCT, "lora") {
			if name, ok := n.inputs["lora_name"].(string); ok && strings.TrimSpace(name) != "" {
				sm, _ := asFloat(n.inputs["strength_model"])
				sc, _ := asFloat(n.inputs["strength_clip"])
				summary.LoRAs = append(summary.LoRAs, LoRAUsage{
					Name:          strings.TrimSpace(name),
					StrengthModel: sm,
					StrengthClip:  sc,
					NodeID:        id,
				})
			}
		}

		// Resolution (first EmptyLatentImage / EmptySD3LatentImage / etc.)
		if strings.Contains(ct, "Empty") && strings.Contains(ct, "Latent") {
			w, okW := asInt(n.inputs["width"])
			h, okH := asInt(n.inputs["height"])
			if okW && okH && w > 0 && h > 0 {
				if summary.Resolution == nil {
					summary.Resolution = &Resolution{Width: w, Height: h}
				}
				bindings["width"] = append(bindings["width"], ParameterBinding{NodeID: id, Input: "width"})
				bindings["height"] = append(bindings["height"], ParameterBinding{NodeID: id, Input: "height"})
			}
		}

		// Samplers -> Stages + ParameterBindings + PromptTargets
		if isSamplerClass(ct) {
			stageIdx++
			st := StageSummary{
				Name:   fmt.Sprintf("Stage %d", stageIdx),
				NodeID: id,
				UNet:   traceModelUpstream(id, nodes, map[string]bool{}),
			}
			if v, ok := asInt(n.inputs["steps"]); ok {
				st.Steps = v
				bindings["steps"] = append(bindings["steps"], ParameterBinding{NodeID: id, Input: "steps"})
			}
			if v, ok := asFloat(n.inputs["cfg"]); ok {
				st.CFG = v
				bindings["cfg"] = append(bindings["cfg"], ParameterBinding{NodeID: id, Input: "cfg"})
			}
			if v, ok := asFloat(n.inputs["denoise"]); ok {
				st.Denoise = v
				bindings["denoise"] = append(bindings["denoise"], ParameterBinding{NodeID: id, Input: "denoise"})
			}
			if s, ok := n.inputs["sampler_name"].(string); ok {
				st.Sampler = s
			} else if ref, ok := refNodeID(n.inputs["sampler"]); ok {
				if sn, exists := nodes[ref]; exists {
					if s, ok := sn.inputs["sampler_name"].(string); ok {
						st.Sampler = s
					}
				}
			}
			if s, ok := n.inputs["scheduler"].(string); ok {
				st.Scheduler = s
			}
			if _, ok := n.inputs["seed"]; ok {
				bindings["seed"] = append(bindings["seed"], ParameterBinding{NodeID: id, Input: "seed"})
			} else if _, ok := n.inputs["noise_seed"]; ok {
				bindings["seed"] = append(bindings["seed"], ParameterBinding{NodeID: id, Input: "noise_seed"})
			} else if ref, ok := refNodeID(n.inputs["noise"]); ok {
				if nn, exists := nodes[ref]; exists {
					if _, ok := nn.inputs["noise_seed"]; ok {
						bindings["seed"] = append(bindings["seed"], ParameterBinding{NodeID: ref, Input: "noise_seed"})
					} else if _, ok := nn.inputs["seed"]; ok {
						bindings["seed"] = append(bindings["seed"], ParameterBinding{NodeID: ref, Input: "seed"})
					}
				}
			}
			if ref, ok := refNodeID(n.inputs["positive"]); ok {
				nid, inp, _ := traceTextNode(ref, nodes, map[string]bool{})
				if nid != "" && !seenTarget[nid+":"+inp] {
					seenTarget[nid+":"+inp] = true
					targets = append(targets, PromptTarget{NodeID: nid, Input: inp})
				}
			} else if ref, ok := refNodeID(n.inputs["guider"]); ok {
				nid, inp, _ := traceTextNode(ref, nodes, map[string]bool{})
				if nid != "" && !seenTarget[nid+":"+inp] {
					seenTarget[nid+":"+inp] = true
					targets = append(targets, PromptTarget{NodeID: nid, Input: inp})
				}
			}
			if ref, ok := refNodeID(n.inputs["negative"]); ok {
				if negNode, exists := nodes[ref]; exists && negNode.classType != "ConditioningZeroOut" {
					if _, hasNegProp := negNode.inputs["negative_prompt"].(string); hasNegProp {
						if !seenTarget[negNode.id+":negative_prompt"] {
							seenTarget[negNode.id+":negative_prompt"] = true
							targets = append(targets, PromptTarget{NodeID: negNode.id, Input: "negative_prompt", IsNegative: true})
						}
					} else if _, hasText := negNode.inputs["text"].(string); hasText {
						if !seenTarget[negNode.id+":text"] {
							seenTarget[negNode.id+":text"] = true
							targets = append(targets, PromptTarget{NodeID: negNode.id, Input: "text", IsNegative: true})
						}
					}
				}
			}
			summary.Stages = append(summary.Stages, st)
		}
	}

	for m := range seenModels {
		summary.Models = append(summary.Models, m)
	}
	sort.Strings(summary.Models)
	for cn := range seenControlNets {
		summary.ControlNets = append(summary.ControlNets, cn)
	}
	sort.Strings(summary.ControlNets)
	for cn := range seenCustom {
		summary.CustomNodes = append(summary.CustomNodes, cn)
	}
	sort.Strings(summary.CustomNodes)

	// Structural fingerprint: deterministic hash of node class histogram + models + loras + controlnets + stage sampler config.
	// Deliberately ignores prompt text, seeds, node IDs, and output filename prefixes so PNGs made with the same workflow match.
	type fpStage struct {
		UNet      string  `json:"u"`
		Steps     int     `json:"s"`
		CFG       float64 `json:"c"`
		Sampler   string  `json:"sm"`
		Scheduler string  `json:"sc"`
		Denoise   float64 `json:"d"`
	}
	type fpLora struct {
		Name string  `json:"n"`
		SM   float64 `json:"sm"`
		SC   float64 `json:"sc"`
	}
	fpStages := make([]fpStage, 0, len(summary.Stages))
	for _, st := range summary.Stages {
		fpStages = append(fpStages, fpStage{
			UNet:      st.UNet,
			Steps:     st.Steps,
			CFG:       math.Round(st.CFG*100) / 100,
			Sampler:   st.Sampler,
			Scheduler: st.Scheduler,
			Denoise:   math.Round(st.Denoise*100) / 100,
		})
	}
	fpLoras := make([]fpLora, 0, len(summary.LoRAs))
	for _, l := range summary.LoRAs {
		fpLoras = append(fpLoras, fpLora{
			Name: l.Name,
			SM:   math.Round(l.StrengthModel*100) / 100,
			SC:   math.Round(l.StrengthClip*100) / 100,
		})
	}
	sort.Slice(fpLoras, func(i, j int) bool {
		if fpLoras[i].Name != fpLoras[j].Name {
			return fpLoras[i].Name < fpLoras[j].Name
		}
		return fpLoras[i].SM < fpLoras[j].SM
	})

	fpRaw, _ := json.Marshal(map[string]any{
		"classes":     classCounts,
		"models":      summary.Models,
		"loras":       fpLoras,
		"controlnets": summary.ControlNets,
		"stages":      fpStages,
	})
	sum := sha256.Sum256(fpRaw)
	structureHash := "sha256:" + hex.EncodeToString(sum[:])[:16]

	return summary, structureHash, bindings, targets
}

// RenderPrompt interpolates {{variables}} in a PromptTemplate and returns the combined prompt,
// per-target node prompts, and any missing required variable names.
func RenderPrompt(tmpl PromptTemplate, vars map[string]any) (full string, neg string, byTarget map[string]string, missing []string) {
	resolved := make(map[string]string, len(vars)+len(tmpl.Variables))
	for _, v := range tmpl.Variables {
		if v.Default != nil {
			resolved[v.Name] = fmt.Sprint(v.Default)
		}
	}
	for k, val := range vars {
		if val == nil {
			continue
		}
		s := strings.TrimSpace(fmt.Sprint(val))
		if s != "" {
			resolved[k] = s
		}
	}
	for _, v := range tmpl.Variables {
		if v.Required && strings.TrimSpace(resolved[v.Name]) == "" {
			missing = append(missing, v.Name)
		}
	}
	sort.Strings(missing)

	interpolate := func(text string) string {
		return varPlaceholderRe.ReplaceAllStringFunc(text, func(m string) string {
			sub := varPlaceholderRe.FindStringSubmatch(m)
			if len(sub) < 2 {
				return m
			}
			if val, ok := resolved[sub[1]]; ok {
				return val
			}
			return m
		})
	}

	joiner := tmpl.Joiner
	if joiner == "" {
		joiner = "\n\n"
	}

	renderedSections := make(map[string]string, len(tmpl.Sections))
	allParts := make([]string, 0, len(tmpl.Sections))
	for _, sec := range tmpl.Sections {
		r := strings.TrimSpace(interpolate(sec.Text))
		renderedSections[sec.ID] = r
		if r != "" {
			allParts = append(allParts, r)
		}
	}
	full = strings.Join(allParts, joiner)
	neg = strings.TrimSpace(interpolate(tmpl.NegativePrompt))

	byTarget = make(map[string]string, len(tmpl.Targets))
	for _, t := range tmpl.Targets {
		key := t.NodeID + "." + t.Input
		if t.IsNegative {
			byTarget[key] = neg
			continue
		}
		if len(t.SectionIDs) == 0 {
			byTarget[key] = full
			continue
		}
		parts := make([]string, 0, len(t.SectionIDs))
		for _, sid := range t.SectionIDs {
			if txt := renderedSections[sid]; txt != "" {
				parts = append(parts, txt)
			}
		}
		byTarget[key] = strings.Join(parts, joiner)
	}
	return full, neg, byTarget, missing
}

// RenderGraph deep-copies apiGraph, injects rendered prompt targets, seed, and overrides,
// and builds the extra_pnginfo envelope carrying the Asset Studio tag.
func RenderGraph(
	apiGraph map[string]any,
	ver *WorkflowVersion,
	vars map[string]any,
	seed *int64,
	overrides map[string]any,
	pngTag *PNGTag,
) (map[string]any, string, string, map[string]any, error) {
	fullPrompt, negPrompt, byTarget, missing := RenderPrompt(ver.PromptTemplate, vars)
	if len(missing) > 0 {
		return nil, "", "", nil, fmt.Errorf("missing required prompt variables: %s", strings.Join(missing, ", "))
	}

	// Deep copy graph via JSON round-trip
	raw, err := json.Marshal(apiGraph)
	if err != nil {
		return nil, "", "", nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, "", "", nil, err
	}

	setNodeInput := func(nodeID, inputKey string, val any) {
		nodeRaw, ok := out[nodeID]
		if !ok {
			return
		}
		nodeObj, ok := nodeRaw.(map[string]any)
		if !ok {
			return
		}
		inp, ok := nodeObj["inputs"].(map[string]any)
		if !ok {
			inp = map[string]any{}
			nodeObj["inputs"] = inp
		}
		inp[inputKey] = val
	}

	// Inject prompt targets
	if len(ver.PromptTemplate.Targets) > 0 {
		for _, t := range ver.PromptTemplate.Targets {
			key := t.NodeID + "." + t.Input
			setNodeInput(t.NodeID, t.Input, byTarget[key])
		}
	} else if fullPrompt != "" {
		// Fallback: auto-detected targets
		_, _, _, autoTargets := AnalyzeGraph(out)
		for _, t := range autoTargets {
			if t.IsNegative {
				if negPrompt != "" {
					setNodeInput(t.NodeID, t.Input, negPrompt)
				}
			} else {
				setNodeInput(t.NodeID, t.Input, fullPrompt)
			}
		}
	}

	// Inject parameter bindings (seed + var-bound params + overrides)
	bindings := ver.Graph.ParameterBindings
	if len(bindings) == 0 {
		_, _, bindings, _ = AnalyzeGraph(out)
	}
	if seed != nil {
		for _, b := range bindings["seed"] {
			setNodeInput(b.NodeID, b.Input, *seed)
		}
	}
	for paramName, blist := range bindings {
		for _, b := range blist {
			if b.Var != "" {
				if v, ok := vars[b.Var]; ok && v != nil {
					setNodeInput(b.NodeID, b.Input, v)
				}
			}
			if overrides != nil {
				if v, ok := overrides[paramName]; ok && v != nil {
					setNodeInput(b.NodeID, b.Input, v)
				}
			}
		}
	}

	var extraPNGInfo map[string]any
	if pngTag != nil {
		extraPNGInfo = map[string]any{
			"asset_studio": pngTag,
		}
	}
	return out, fullPrompt, negPrompt, extraPNGInfo, nil
}

// DiffVersions computes a human-readable semantic diff between two WorkflowVersions.
func DiffVersions(a, b *WorkflowVersion) VersionDiff {
	diff := VersionDiff{
		WorkflowID:       a.WorkflowID,
		FromVersion:      a.Version,
		ToVersion:        b.Version,
		StructureChanged: a.StructureHash != b.StructureHash,
	}

	// 1. LoRA diff
	loraA := map[string]LoRAUsage{}
	for _, l := range a.Summary.LoRAs {
		loraA[l.Name] = l
	}
	loraB := map[string]LoRAUsage{}
	for _, l := range b.Summary.LoRAs {
		loraB[l.Name] = l
	}
	seenLoras := map[string]bool{}
	for name := range loraA {
		seenLoras[name] = true
	}
	for name := range loraB {
		seenLoras[name] = true
	}
	loraNames := make([]string, 0, len(seenLoras))
	for name := range seenLoras {
		loraNames = append(loraNames, name)
	}
	sort.Strings(loraNames)
	for _, name := range loraNames {
		la, okA := loraA[name]
		lb, okB := loraB[name]
		switch {
		case !okA && okB:
			sm, sc := lb.StrengthModel, lb.StrengthClip
			diff.LoRAs = append(diff.LoRAs, LoRADelta{Name: name, Change: "added", ToModel: &sm, ToClip: &sc})
		case okA && !okB:
			sm, sc := la.StrengthModel, la.StrengthClip
			diff.LoRAs = append(diff.LoRAs, LoRADelta{Name: name, Change: "removed", FromModel: &sm, FromClip: &sc})
		case math.Abs(la.StrengthModel-lb.StrengthModel) > 1e-4 || math.Abs(la.StrengthClip-lb.StrengthClip) > 1e-4:
			fm, tm := la.StrengthModel, lb.StrengthModel
			fc, tc := la.StrengthClip, lb.StrengthClip
			diff.LoRAs = append(diff.LoRAs, LoRADelta{
				Name: name, Change: "modified",
				FromModel: &fm, ToModel: &tm, FromClip: &fc, ToClip: &tc,
			})
		}
	}

	// 2. Models, ControlNets, CustomNodes set diffs
	diff.AddedModels, diff.RemovedModels = diffStringSlices(a.Summary.Models, b.Summary.Models)
	diff.AddedControlNets, diff.RemovedControlNets = diffStringSlices(a.Summary.ControlNets, b.Summary.ControlNets)
	diff.AddedCustomNodes, diff.RemovedCustomNodes = diffStringSlices(a.Summary.CustomNodes, b.Summary.CustomNodes)

	// 3. Resolution & Stage scalar changes
	resStr := func(r *Resolution) string {
		if r == nil {
			return ""
		}
		return fmt.Sprintf("%dx%d", r.Width, r.Height)
	}
	if resStr(a.Summary.Resolution) != resStr(b.Summary.Resolution) {
		diff.ScalarChanges = append(diff.ScalarChanges, FieldDelta{
			Field: "resolution", From: resStr(a.Summary.Resolution), To: resStr(b.Summary.Resolution),
		})
	}
	if len(a.Summary.Stages) != len(b.Summary.Stages) {
		diff.ScalarChanges = append(diff.ScalarChanges, FieldDelta{
			Field: "stages", From: len(a.Summary.Stages), To: len(b.Summary.Stages),
		})
	}
	minStages := len(a.Summary.Stages)
	if len(b.Summary.Stages) < minStages {
		minStages = len(b.Summary.Stages)
	}
	for i := 0; i < minStages; i++ {
		sa, sb := a.Summary.Stages[i], b.Summary.Stages[i]
		prefix := fmt.Sprintf("stage[%d].", i+1)
		if sa.UNet != sb.UNet {
			diff.ScalarChanges = append(diff.ScalarChanges, FieldDelta{Field: prefix + "unet", From: sa.UNet, To: sb.UNet})
		}
		if sa.Steps != sb.Steps {
			diff.ScalarChanges = append(diff.ScalarChanges, FieldDelta{Field: prefix + "steps", From: sa.Steps, To: sb.Steps})
		}
		if math.Abs(sa.CFG-sb.CFG) > 1e-4 {
			diff.ScalarChanges = append(diff.ScalarChanges, FieldDelta{Field: prefix + "cfg", From: sa.CFG, To: sb.CFG})
		}
		if math.Abs(sa.Denoise-sb.Denoise) > 1e-4 {
			diff.ScalarChanges = append(diff.ScalarChanges, FieldDelta{Field: prefix + "denoise", From: sa.Denoise, To: sb.Denoise})
		}
		if sa.Sampler != sb.Sampler {
			diff.ScalarChanges = append(diff.ScalarChanges, FieldDelta{Field: prefix + "sampler", From: sa.Sampler, To: sb.Sampler})
		}
		if sa.Scheduler != sb.Scheduler {
			diff.ScalarChanges = append(diff.ScalarChanges, FieldDelta{Field: prefix + "scheduler", From: sa.Scheduler, To: sb.Scheduler})
		}
	}

	// 4. Prompt sections & negative prompt diff
	secA := map[string]PromptSection{}
	order := make([]string, 0)
	seenSec := map[string]bool{}
	for _, s := range a.PromptTemplate.Sections {
		secA[s.ID] = s
		if !seenSec[s.ID] {
			seenSec[s.ID] = true
			order = append(order, s.ID)
		}
	}
	secB := map[string]PromptSection{}
	for _, s := range b.PromptTemplate.Sections {
		secB[s.ID] = s
		if !seenSec[s.ID] {
			seenSec[s.ID] = true
			order = append(order, s.ID)
		}
	}
	for _, sid := range order {
		sa, okA := secA[sid]
		sb, okB := secB[sid]
		switch {
		case !okA && okB:
			diff.PromptSections = append(diff.PromptSections, PromptSectionDelta{ID: sid, Label: sb.Label, Change: "added", ToText: sb.Text})
		case okA && !okB:
			diff.PromptSections = append(diff.PromptSections, PromptSectionDelta{ID: sid, Label: sa.Label, Change: "removed", FromText: sa.Text})
		case strings.TrimSpace(sa.Text) != strings.TrimSpace(sb.Text):
			diff.PromptSections = append(diff.PromptSections, PromptSectionDelta{
				ID: sid, Label: sb.Label, Change: "modified", FromText: sa.Text, ToText: sb.Text,
			})
		}
	}
	if strings.TrimSpace(a.PromptTemplate.NegativePrompt) != strings.TrimSpace(b.PromptTemplate.NegativePrompt) {
		diff.NegativeChanged = true
		diff.FromNegative = a.PromptTemplate.NegativePrompt
		diff.ToNegative = b.PromptTemplate.NegativePrompt
	}

	return diff
}

func diffStringSlices(a, b []string) (added, removed []string) {
	setA := make(map[string]bool, len(a))
	for _, s := range a {
		setA[s] = true
	}
	setB := make(map[string]bool, len(b))
	for _, s := range b {
		setB[s] = true
	}
	for s := range setB {
		if !setA[s] {
			added = append(added, s)
		}
	}
	for s := range setA {
		if !setB[s] {
			removed = append(removed, s)
		}
	}
	sort.Strings(added)
	sort.Strings(removed)
	return added, removed
}
