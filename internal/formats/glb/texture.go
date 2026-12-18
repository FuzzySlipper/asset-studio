package glb

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"os"
)

// ErrNoBaseColorTexture is returned when a GLB has no material with a baseColorTexture binding.
var ErrNoBaseColorTexture = errors.New("glb: no material baseColorTexture binding found")

// TextureInfo summarizes the extracted or replaced baseColor texture in a GLB.
type TextureInfo struct {
	MaterialIndex   int    `json:"materialIndex"`
	TextureIndex    int    `json:"textureIndex"`
	ImageIndex      int    `json:"imageIndex"`
	BufferViewIndex int    `json:"bufferViewIndex"`
	MimeType        string `json:"mimeType"`
	Width           int    `json:"width,omitempty"`
	Height          int    `json:"height,omitempty"`
	ByteLength      int    `json:"byteLength"`
}

func splitGLBChunks(data []byte) (jsonChunk []byte, binChunk []byte, err error) {
	if len(data) < 20 {
		return nil, nil, errors.New("glb: file too short")
	}
	if binary.LittleEndian.Uint32(data[0:4]) != magicGLTF {
		return nil, nil, errors.New("glb: invalid glTF magic")
	}
	if ver := binary.LittleEndian.Uint32(data[4:8]); ver != 2 {
		return nil, nil, fmt.Errorf("glb: unsupported glTF version %d", ver)
	}
	declaredLen := int(binary.LittleEndian.Uint32(data[8:12]))
	if declaredLen > len(data) {
		return nil, nil, fmt.Errorf("glb: truncated (declared %d > actual %d)", declaredLen, len(data))
	}
	offset := 12
	for offset+8 <= declaredLen {
		chunkLen := int(binary.LittleEndian.Uint32(data[offset : offset+4]))
		chunkType := binary.LittleEndian.Uint32(data[offset+4 : offset+8])
		offset += 8
		if offset+chunkLen > declaredLen {
			return nil, nil, errors.New("glb: chunk exceeds file length")
		}
		if chunkType == chunkJSON {
			jsonChunk = data[offset : offset+chunkLen]
		} else if chunkType == chunkBIN {
			binChunk = data[offset : offset+chunkLen]
		}
		offset += chunkLen
	}
	if len(jsonChunk) == 0 {
		return nil, nil, errors.New("glb: missing JSON chunk")
	}
	return jsonChunk, binChunk, nil
}

type baseColorBinding struct {
	matIdx     int
	texIdx     int
	imgIdx     int
	samplerIdx int
	texCoord   *float64
}

// findPrimaryBaseColorBinding strictly resolves the first material carrying an explicit
// pbrMetallicRoughness.baseColorTexture binding. Never falls back to unrelated images[0]
// (such as a normalTexture or emissiveTexture) when no baseColorTexture is bound (R11910-6).
func findPrimaryBaseColorBinding(doc map[string]any) (baseColorBinding, error) {
	out := baseColorBinding{matIdx: -1, texIdx: -1, imgIdx: -1, samplerIdx: -1}
	materials, _ := doc["materials"].([]any)
	textures, _ := doc["textures"].([]any)
	images, _ := doc["images"].([]any)
	for mIdx, rawMat := range materials {
		mat, ok := rawMat.(map[string]any)
		if !ok {
			continue
		}
		pbr, ok := mat["pbrMetallicRoughness"].(map[string]any)
		if !ok {
			continue
		}
		bct, ok := pbr["baseColorTexture"].(map[string]any)
		if !ok {
			continue
		}
		texIdxFloat, ok := bct["index"].(float64)
		if !ok {
			continue
		}
		texIdx := int(texIdxFloat)
		if texIdx < 0 || texIdx >= len(textures) {
			continue
		}
		tex, ok := textures[texIdx].(map[string]any)
		if !ok {
			continue
		}
		srcFloat, ok := tex["source"].(float64)
		if !ok {
			continue
		}
		imgIdx := int(srcFloat)
		if imgIdx < 0 || imgIdx >= len(images) {
			continue
		}
		out.matIdx = mIdx
		out.texIdx = texIdx
		out.imgIdx = imgIdx
		if sIdx, ok := tex["sampler"].(float64); ok {
			out.samplerIdx = int(sIdx)
		}
		if tc, ok := bct["texCoord"].(float64); ok {
			v := tc
			out.texCoord = &v
		}
		return out, nil
	}
	return out, ErrNoBaseColorTexture
}

// ExtractBaseColorImage returns the raw encoded image bytes (PNG/JPEG) of the primary
// material's baseColorTexture embedded in a GLB file. Returns ErrNoBaseColorTexture if
// no material binds a baseColorTexture (never silently returning normal/emissive maps).
func ExtractBaseColorImage(glbData []byte) ([]byte, *TextureInfo, error) {
	jsonChunk, binChunk, err := splitGLBChunks(glbData)
	if err != nil {
		return nil, nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(jsonChunk, &doc); err != nil {
		return nil, nil, fmt.Errorf("glb: invalid JSON chunk: %w", err)
	}
	binding, err := findPrimaryBaseColorBinding(doc)
	if err != nil {
		return nil, nil, err
	}
	images, _ := doc["images"].([]any)
	imgObj, ok := images[binding.imgIdx].(map[string]any)
	if !ok {
		return nil, nil, fmt.Errorf("glb: image %d is not an object", binding.imgIdx)
	}
	bvFloat, ok := imgObj["bufferView"].(float64)
	if !ok {
		return nil, nil, fmt.Errorf("glb: image %d is not stored in an embedded bufferView", binding.imgIdx)
	}
	bvIdx := int(bvFloat)
	bvs, _ := doc["bufferViews"].([]any)
	if bvIdx < 0 || bvIdx >= len(bvs) {
		return nil, nil, fmt.Errorf("glb: invalid bufferView index %d", bvIdx)
	}
	bv, ok := bvs[bvIdx].(map[string]any)
	if !ok {
		return nil, nil, fmt.Errorf("glb: bufferView %d is not an object", bvIdx)
	}
	byteOffset := 0
	if off, ok := bv["byteOffset"].(float64); ok {
		byteOffset = int(off)
	}
	byteLength := 0
	if l, ok := bv["byteLength"].(float64); ok {
		byteLength = int(l)
	}
	if byteOffset < 0 || byteLength <= 0 || byteOffset+byteLength > len(binChunk) {
		return nil, nil, fmt.Errorf("glb: image bufferView [%d:%d] out of BIN bounds (%d)", byteOffset, byteOffset+byteLength, len(binChunk))
	}
	raw := make([]byte, byteLength)
	copy(raw, binChunk[byteOffset:byteOffset+byteLength])
	mime, _ := imgObj["mimeType"].(string)
	info := &TextureInfo{
		MaterialIndex:   binding.matIdx,
		TextureIndex:    binding.texIdx,
		ImageIndex:      binding.imgIdx,
		BufferViewIndex: bvIdx,
		MimeType:        mime,
		ByteLength:      byteLength,
	}
	if cfg, err := png.DecodeConfig(bytes.NewReader(raw)); err == nil {
		info.Width = cfg.Width
		info.Height = cfg.Height
	}
	return raw, info, nil
}

// BaseColorTarget pins ReplaceBaseColorPNGForTarget to a specific baked mesh primitive/material
// so multi-material GLBs (e.g. eye or tack material before body material) never bind the body
// bake onto an unrelated material (R11912-4).
type BaseColorTarget struct {
	MeshIndex      int
	PrimitiveIndex int
	MaterialIndex  int
	MaterialName   string
}

func resolveMaterialBaseColorBinding(doc map[string]any, matIdx int) baseColorBinding {
	out := baseColorBinding{matIdx: matIdx, texIdx: -1, imgIdx: -1, samplerIdx: -1}
	materials, _ := doc["materials"].([]any)
	textures, _ := doc["textures"].([]any)
	images, _ := doc["images"].([]any)
	if matIdx < 0 || matIdx >= len(materials) {
		return out
	}
	mat, ok := materials[matIdx].(map[string]any)
	if !ok {
		return out
	}
	pbr, ok := mat["pbrMetallicRoughness"].(map[string]any)
	if !ok {
		return out
	}
	bct, ok := pbr["baseColorTexture"].(map[string]any)
	if !ok {
		return out
	}
	if tc, ok := bct["texCoord"].(float64); ok {
		v := tc
		out.texCoord = &v
	}
	if texIdxFloat, ok := bct["index"].(float64); ok {
		texIdx := int(texIdxFloat)
		if texIdx >= 0 && texIdx < len(textures) {
			out.texIdx = texIdx
			if tex, ok := textures[texIdx].(map[string]any); ok {
				if srcFloat, ok := tex["source"].(float64); ok {
					imgIdx := int(srcFloat)
					if imgIdx >= 0 && imgIdx < len(images) {
						out.imgIdx = imgIdx
					}
				}
				if sIdx, ok := tex["sampler"].(float64); ok {
					out.samplerIdx = int(sIdx)
				}
			}
		}
	}
	return out
}

// ReplaceBaseColorPNG appends an isolated RGBA8 PNG bufferView + image + texture and binds it
// to the target material's baseColorTexture without mutating any existing images, textures,
// samplers, normal/emissive maps, or other materials (R11910-6). When no material currently
// has a baseColorTexture binding, a new binding is created on the primary material.
func ReplaceBaseColorPNG(glbData []byte, pngBytes []byte, setNearest bool) ([]byte, *TextureInfo, error) {
	return ReplaceBaseColorPNGForTarget(glbData, pngBytes, setNearest, nil)
}

func cloneJSONMap(src map[string]any) map[string]any {
	if src == nil {
		return map[string]any{}
	}
	raw, err := json.Marshal(src)
	if err != nil {
		return map[string]any{}
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return map[string]any{}
	}
	return out
}

func isMaterialSharedOutsidePrimitive(doc map[string]any, matIdx, targetMeshIdx, targetPrimIdx int) bool {
	meshes, _ := doc["meshes"].([]any)
	for mi, rawMesh := range meshes {
		mObj, ok := rawMesh.(map[string]any)
		if !ok {
			continue
		}
		prims, _ := mObj["primitives"].([]any)
		for pi, rawPrim := range prims {
			if mi == targetMeshIdx && pi == targetPrimIdx {
				continue
			}
			pObj, ok := rawPrim.(map[string]any)
			if !ok {
				continue
			}
			if mIdx, hasMat := pObj["material"].(float64); hasMat && int(mIdx) == matIdx {
				return true
			}
		}
	}
	return false
}

// ReplaceBaseColorPNGForTarget appends an isolated RGBA8 PNG bufferView + image + texture and
// binds it strictly to the specified material/primitive target when provided (R11912-4, R11912-8).
func ReplaceBaseColorPNGForTarget(glbData []byte, pngBytes []byte, setNearest bool, target *BaseColorTarget) ([]byte, *TextureInfo, error) {
	cfg, err := png.DecodeConfig(bytes.NewReader(pngBytes))
	if err != nil {
		return nil, nil, fmt.Errorf("glb: replacement image is not valid PNG: %w", err)
	}
	jsonChunk, binChunk, err := splitGLBChunks(glbData)
	if err != nil {
		return nil, nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(jsonChunk, &doc); err != nil {
		return nil, nil, fmt.Errorf("glb: invalid JSON chunk: %w", err)
	}

	materials, _ := doc["materials"].([]any)
	explicitMatIdx := -1
	explicitPrimOnly := false
	var targetPrim map[string]any
	if target != nil {
		if target.MeshIndex >= 0 && target.PrimitiveIndex >= 0 {
			if meshes, ok := doc["meshes"].([]any); ok && target.MeshIndex < len(meshes) {
				if mObj, ok := meshes[target.MeshIndex].(map[string]any); ok {
					if prims, ok := mObj["primitives"].([]any); ok && target.PrimitiveIndex < len(prims) {
						targetPrim, _ = prims[target.PrimitiveIndex].(map[string]any)
					}
				}
			}
		}
		if target.MaterialIndex >= 0 && target.MaterialIndex < len(materials) {
			explicitMatIdx = target.MaterialIndex
		} else if targetPrim != nil {
			if mIdx, hasMat := targetPrim["material"].(float64); hasMat && int(mIdx) >= 0 && int(mIdx) < len(materials) {
				explicitMatIdx = int(mIdx)
			}
		}
		if explicitMatIdx < 0 && target.MaterialName != "" {
			for i, rawMat := range materials {
				if m, ok := rawMat.(map[string]any); ok {
					if name, _ := m["name"].(string); name == target.MaterialName {
						explicitMatIdx = i
						break
					}
				}
			}
		}
		if explicitMatIdx < 0 && targetPrim != nil {
			explicitPrimOnly = true
		}
	}

	var binding baseColorBinding
	if explicitMatIdx >= 0 {
		binding = resolveMaterialBaseColorBinding(doc, explicitMatIdx)
	} else if explicitPrimOnly {
		binding = baseColorBinding{matIdx: -1, texIdx: -1, imgIdx: -1, samplerIdx: -1}
	} else {
		var bindErr error
		binding, bindErr = findPrimaryBaseColorBinding(doc)
		if bindErr != nil && !errors.Is(bindErr, ErrNoBaseColorTexture) {
			return nil, nil, bindErr
		}
	}

	bvs, _ := doc["bufferViews"].([]any)
	buffers, _ := doc["buffers"].([]any)
	images, _ := doc["images"].([]any)
	textures, _ := doc["textures"].([]any)
	samplers, _ := doc["samplers"].([]any)

	// Append the replacement PNG at the 4-byte-aligned end of the BIN chunk so no existing offsets shift.
	alignedOff := (len(binChunk) + 3) &^ 3
	newBinLen := (alignedOff + len(pngBytes) + 3) &^ 3
	newBin := make([]byte, newBinLen)
	copy(newBin, binChunk)
	copy(newBin[alignedOff:], pngBytes)

	if len(buffers) == 0 {
		buffers = []any{map[string]any{"byteLength": newBinLen}}
	} else if buf0, ok := buffers[0].(map[string]any); ok {
		buf0["byteLength"] = newBinLen
	}
	doc["buffers"] = buffers

	newBVIdx := len(bvs)
	bvs = append(bvs, map[string]any{
		"buffer":     0,
		"byteOffset": alignedOff,
		"byteLength": len(pngBytes),
	})
	doc["bufferViews"] = bvs

	// Create a fresh isolated image entry so shared images (e.g. reused by emissive/other materials) stay intact.
	newImgIdx := len(images)
	images = append(images, map[string]any{
		"bufferView": newBVIdx,
		"mimeType":   "image/png",
	})
	doc["images"] = images

	// Create an isolated sampler if NEAREST is requested; otherwise preserve read-only reference to existing sampler if any.
	newSamplerIdx := -1
	if setNearest {
		newSamplerIdx = len(samplers)
		samplers = append(samplers, map[string]any{
			"magFilter": 9728, // NEAREST
			"minFilter": 9728, // NEAREST
		})
		doc["samplers"] = samplers
	} else if binding.samplerIdx >= 0 && binding.samplerIdx < len(samplers) {
		newSamplerIdx = binding.samplerIdx
	}

	// Create a fresh isolated texture entry bound only to the target material's baseColorTexture.
	newTexObj := map[string]any{
		"source": newImgIdx,
	}
	if newSamplerIdx >= 0 {
		newTexObj["sampler"] = newSamplerIdx
	}
	newTexIdx := len(textures)
	textures = append(textures, newTexObj)
	doc["textures"] = textures

	targetMatIdx := binding.matIdx
	assignDefaultPrimitives := false
	if explicitPrimOnly && targetPrim != nil {
		// Target primitive omitted `material`: allocate a dedicated material for THAT primitive only.
		targetMatIdx = len(materials)
		materials = append(materials, map[string]any{"pbrMetallicRoughness": map[string]any{}})
		targetPrim["material"] = targetMatIdx
	} else if targetMatIdx >= 0 && target != nil && targetPrim != nil {
		// R11912-8: if another unbaked primitive shares targetMatIdx (e.g. eye/tack + body sharing material 0),
		// clone the material into a dedicated entry and rebind ONLY the baked primitive so unbaked primitives
		// keep their original material binding and appearance intact.
		if isMaterialSharedOutsidePrimitive(doc, targetMatIdx, target.MeshIndex, target.PrimitiveIndex) {
			origMat, _ := materials[targetMatIdx].(map[string]any)
			clonedMat := cloneJSONMap(origMat)
			targetMatIdx = len(materials)
			materials = append(materials, clonedMat)
		}
		targetPrim["material"] = targetMatIdx
	} else if targetMatIdx < 0 {
		// Check whether existing primitives reference material 0 or omit `material` (implicit default material).
		meshes, _ := doc["meshes"].([]any)
		anyPrimReferencesMat0 := false
		anyPrimOmitsMaterial := false
		for _, rawMesh := range meshes {
			mObj, ok := rawMesh.(map[string]any)
			if !ok {
				continue
			}
			prims, _ := mObj["primitives"].([]any)
			for _, rawPrim := range prims {
				pObj, ok := rawPrim.(map[string]any)
				if !ok {
					continue
				}
				if mIdx, hasMat := pObj["material"].(float64); hasMat {
					if int(mIdx) == 0 {
						anyPrimReferencesMat0 = true
					}
				} else {
					anyPrimOmitsMaterial = true
				}
			}
		}
		if len(materials) == 0 {
			materials = []any{map[string]any{"pbrMetallicRoughness": map[string]any{}}}
			targetMatIdx = 0
			assignDefaultPrimitives = anyPrimOmitsMaterial
		} else if anyPrimOmitsMaterial && !anyPrimReferencesMat0 {
			// Allocate a dedicated material for default-material primitives without mutating unrelated materials.
			targetMatIdx = len(materials)
			materials = append(materials, map[string]any{"pbrMetallicRoughness": map[string]any{}})
			assignDefaultPrimitives = true
		} else if anyPrimOmitsMaterial {
			// Some primitives omit `material` while others already reference material 0: bind fresh material to omitted primitives.
			targetMatIdx = len(materials)
			materials = append(materials, map[string]any{"pbrMetallicRoughness": map[string]any{}})
			assignDefaultPrimitives = true
		} else {
			targetMatIdx = 0
		}
	}
	matObj, ok := materials[targetMatIdx].(map[string]any)
	if !ok {
		matObj = map[string]any{}
		materials[targetMatIdx] = matObj
	}
	pbr, ok := matObj["pbrMetallicRoughness"].(map[string]any)
	if !ok {
		pbr = map[string]any{}
		matObj["pbrMetallicRoughness"] = pbr
	}
	bctObj := map[string]any{"index": newTexIdx}
	if binding.texCoord != nil {
		bctObj["texCoord"] = *binding.texCoord
	}
	pbr["baseColorTexture"] = bctObj
	doc["materials"] = materials

	// R11910-8: bind newly created paint material onto mesh primitives that omitted `material`
	// so the primitive renders the baked/applied albedo instead of glTF's implicit untextured default.
	if assignDefaultPrimitives {
		meshes, _ := doc["meshes"].([]any)
		for _, rawMesh := range meshes {
			mObj, ok := rawMesh.(map[string]any)
			if !ok {
				continue
			}
			prims, _ := mObj["primitives"].([]any)
			for _, rawPrim := range prims {
				pObj, ok := rawPrim.(map[string]any)
				if !ok {
					continue
				}
				if _, hasMat := pObj["material"]; !hasMat {
					pObj["material"] = targetMatIdx
				}
			}
		}
	}

	newJSON, err := json.Marshal(doc)
	if err != nil {
		return nil, nil, fmt.Errorf("glb: marshal JSON chunk: %w", err)
	}
	jsonPadLen := (len(newJSON) + 3) &^ 3
	paddedJSON := make([]byte, jsonPadLen)
	copy(paddedJSON, newJSON)
	for i := len(newJSON); i < jsonPadLen; i++ {
		paddedJSON[i] = 0x20 // space padding per glTF 2.0 spec
	}

	totalLen := 12 + 8 + jsonPadLen + 8 + newBinLen
	out := make([]byte, totalLen)
	binary.LittleEndian.PutUint32(out[0:4], magicGLTF)
	binary.LittleEndian.PutUint32(out[4:8], 2)
	binary.LittleEndian.PutUint32(out[8:12], uint32(totalLen))
	binary.LittleEndian.PutUint32(out[12:16], uint32(jsonPadLen))
	binary.LittleEndian.PutUint32(out[16:20], chunkJSON)
	copy(out[20:20+jsonPadLen], paddedJSON)

	binHdr := 20 + jsonPadLen
	binary.LittleEndian.PutUint32(out[binHdr:binHdr+4], uint32(newBinLen))
	binary.LittleEndian.PutUint32(out[binHdr+4:binHdr+8], chunkBIN)
	copy(out[binHdr+8:], newBin)

	return out, &TextureInfo{
		MaterialIndex:   targetMatIdx,
		TextureIndex:    newTexIdx,
		ImageIndex:      newImgIdx,
		BufferViewIndex: newBVIdx,
		MimeType:        "image/png",
		Width:           cfg.Width,
		Height:          cfg.Height,
		ByteLength:      len(pngBytes),
	}, nil
}

// ExtractBaseColorFile extracts the primary baseColor image from a `.glb` file on disk.
func ExtractBaseColorFile(glbPath string) ([]byte, *TextureInfo, error) {
	raw, err := os.ReadFile(glbPath)
	if err != nil {
		return nil, nil, err
	}
	return ExtractBaseColorImage(raw)
}
