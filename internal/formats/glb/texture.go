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

// TextureInfo summarizes the extracted or replaced baseColor texture in a GLB.
type TextureInfo struct {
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

func findPrimaryBaseColorImage(doc map[string]any) (imageIdx int, samplerIdx int, err error) {
	samplerIdx = -1
	materials, _ := doc["materials"].([]any)
	textures, _ := doc["textures"].([]any)
	images, _ := doc["images"].([]any)
	if len(images) == 0 {
		return -1, -1, errors.New("glb: no embedded images found")
	}
	for _, rawMat := range materials {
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
		if texIdx >= 0 && texIdx < len(textures) {
			if tex, ok := textures[texIdx].(map[string]any); ok {
				if sIdx, ok := tex["sampler"].(float64); ok {
					samplerIdx = int(sIdx)
				}
				if srcFloat, ok := tex["source"].(float64); ok {
					srcIdx := int(srcFloat)
					if srcIdx >= 0 && srcIdx < len(images) {
						return srcIdx, samplerIdx, nil
					}
				}
			}
		}
	}
	return 0, samplerIdx, nil
}

// ExtractBaseColorImage returns the raw encoded image bytes (PNG/JPEG) of the primary
// baseColorTexture embedded in a GLB file.
func ExtractBaseColorImage(glbData []byte) ([]byte, *TextureInfo, error) {
	jsonChunk, binChunk, err := splitGLBChunks(glbData)
	if err != nil {
		return nil, nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(jsonChunk, &doc); err != nil {
		return nil, nil, fmt.Errorf("glb: invalid JSON chunk: %w", err)
	}
	imgIdx, _, err := findPrimaryBaseColorImage(doc)
	if err != nil {
		return nil, nil, err
	}
	images, _ := doc["images"].([]any)
	imgObj, ok := images[imgIdx].(map[string]any)
	if !ok {
		return nil, nil, fmt.Errorf("glb: image %d is not an object", imgIdx)
	}
	bvFloat, ok := imgObj["bufferView"].(float64)
	if !ok {
		return nil, nil, fmt.Errorf("glb: image %d is not stored in an embedded bufferView", imgIdx)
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
		ImageIndex:      imgIdx,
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

// ReplaceBaseColorPNG swaps a GLB's primary baseColor image with pngBytes while preserving
// every mesh, UV chart, bone, skin weight, and animation track intact.
func ReplaceBaseColorPNG(glbData []byte, pngBytes []byte, setNearest bool) ([]byte, *TextureInfo, error) {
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
	imgIdx, samplerIdx, err := findPrimaryBaseColorImage(doc)
	if err != nil {
		return nil, nil, err
	}
	images, _ := doc["images"].([]any)
	imgObj, ok := images[imgIdx].(map[string]any)
	if !ok {
		return nil, nil, fmt.Errorf("glb: image %d is not an object", imgIdx)
	}
	bvs, _ := doc["bufferViews"].([]any)
	buffers, _ := doc["buffers"].([]any)
	if len(buffers) == 0 {
		return nil, nil, errors.New("glb: missing buffers array")
	}

	// Append the replacement PNG at the 4-byte-aligned end of the BIN chunk and point a fresh bufferView at it.
	// This avoids shifting any existing vertex/skin/animation bufferView offsets.
	alignedOff := (len(binChunk) + 3) &^ 3
	newBinLen := (alignedOff + len(pngBytes) + 3) &^ 3
	newBin := make([]byte, newBinLen)
	copy(newBin, binChunk)
	copy(newBin[alignedOff:], pngBytes)

	newBVIdx := len(bvs)
	bvs = append(bvs, map[string]any{
		"buffer":     0,
		"byteOffset": alignedOff,
		"byteLength": len(pngBytes),
	})
	doc["bufferViews"] = bvs
	imgObj["bufferView"] = newBVIdx
	imgObj["mimeType"] = "image/png"
	delete(imgObj, "uri")

	if buf0, ok := buffers[0].(map[string]any); ok {
		buf0["byteLength"] = newBinLen
	}

	if setNearest {
		samplers, _ := doc["samplers"].([]any)
		if samplerIdx >= 0 && samplerIdx < len(samplers) {
			if sObj, ok := samplers[samplerIdx].(map[string]any); ok {
				sObj["magFilter"] = 9728 // NEAREST
				sObj["minFilter"] = 9728 // NEAREST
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
		ImageIndex:      imgIdx,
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
