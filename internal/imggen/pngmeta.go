package imggen

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"hash/crc32"
	"strings"
)

var pngSig = []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}

// ReadPNGTextChunks reads uncompressed PNG tEXt and iTXt metadata chunks into a key->value map.
func ReadPNGTextChunks(data []byte) map[string]string {
	out := make(map[string]string)
	if len(data) < 8 || !bytes.Equal(data[:8], pngSig) {
		return out
	}
	offset := 8
	for offset+12 <= len(data) {
		length := int(binary.BigEndian.Uint32(data[offset : offset+4]))
		chunkType := string(data[offset+4 : offset+8])
		dataStart := offset + 8
		dataEnd := dataStart + length
		if length < 0 || dataEnd+4 > len(data) {
			break
		}
		chunk := data[dataStart:dataEnd]
		switch chunkType {
		case "tEXt":
			if nul := bytes.IndexByte(chunk, 0); nul > 0 {
				key := string(chunk[:nul])
				val := string(chunk[nul+1:])
				out[key] = val
			}
		case "iTXt":
			if nul1 := bytes.IndexByte(chunk, 0); nul1 > 0 && nul1+2 < len(chunk) {
				key := string(chunk[:nul1])
				compFlag := chunk[nul1+1]
				if compFlag == 0 {
					rest := chunk[nul1+3:]
					if nul2 := bytes.IndexByte(rest, 0); nul2 >= 0 {
						rest2 := rest[nul2+1:]
						if nul3 := bytes.IndexByte(rest2, 0); nul3 >= 0 {
							out[key] = string(rest2[nul3+1:])
						}
					}
				}
			}
		case "IEND":
			return out
		}
		offset = dataEnd + 4
	}
	return out
}

// InjectPNGTextChunk inserts a tEXt chunk right before IEND (useful for tests & local tagging).
func InjectPNGTextChunk(pngBytes []byte, key, value string) []byte {
	if len(pngBytes) < 12 || !bytes.Equal(pngBytes[:8], pngSig) {
		return pngBytes
	}
	// Find IEND chunk start
	offset := 8
	iendOffset := -1
	for offset+12 <= len(pngBytes) {
		length := int(binary.BigEndian.Uint32(pngBytes[offset : offset+4]))
		chunkType := string(pngBytes[offset+4 : offset+8])
		if chunkType == "IEND" {
			iendOffset = offset
			break
		}
		next := offset + 12 + length
		if length < 0 || next > len(pngBytes) {
			break
		}
		offset = next
	}
	if iendOffset < 0 {
		return pngBytes
	}

	payload := make([]byte, 0, len(key)+1+len(value))
	payload = append(payload, []byte(key)...)
	payload = append(payload, 0)
	payload = append(payload, []byte(value)...)

	var buf bytes.Buffer
	buf.Write(pngBytes[:iendOffset])
	_ = binary.Write(&buf, binary.BigEndian, uint32(len(payload)))
	chunkType := []byte("tEXt")
	buf.Write(chunkType)
	buf.Write(payload)
	crc := crc32.NewIEEE()
	_, _ = crc.Write(chunkType)
	_, _ = crc.Write(payload)
	_ = binary.Write(&buf, binary.BigEndian, crc.Sum32())
	buf.Write(pngBytes[iendOffset:])
	return buf.Bytes()
}

// ExtractPNGProvenance parses Asset Studio tags and ComfyUI prompt/workflow chunks from PNG bytes.
func ExtractPNGProvenance(data []byte) *ExtractedPNGProvenance {
	chunks := ReadPNGTextChunks(data)
	if len(chunks) == 0 {
		return nil
	}
	res := &ExtractedPNGProvenance{}

	if rawTag, ok := chunks["asset_studio"]; ok && strings.TrimSpace(rawTag) != "" {
		var tag PNGTag
		if err := json.Unmarshal([]byte(rawTag), &tag); err == nil && strings.TrimSpace(tag.Workflow) != "" {
			res.HasAssetStudioTag = true
			res.Tag = &tag
		}
	}

	if rawPrompt, ok := chunks["prompt"]; ok && strings.TrimSpace(rawPrompt) != "" {
		var graph map[string]any
		if err := json.Unmarshal([]byte(rawPrompt), &graph); err == nil && len(graph) > 0 {
			res.HasComfyPrompt = true
			res.APIGraph = graph
			sum, structHash, _, _ := AnalyzeGraph(graph)
			res.Summary = &sum
			res.StructureHash = structHash
			pos, neg, seed := ExtractPromptAndSeedFromGraph(graph)
			res.Prompt = pos
			res.NegativePrompt = neg
			res.Seed = seed
		}
	}

	if rawWF, ok := chunks["workflow"]; ok && strings.TrimSpace(rawWF) != "" {
		var uiGraph map[string]any
		if err := json.Unmarshal([]byte(rawWF), &uiGraph); err == nil && len(uiGraph) > 0 {
			res.UIGraph = uiGraph
		}
	}

	if !res.HasAssetStudioTag && !res.HasComfyPrompt && res.UIGraph == nil {
		return nil
	}
	return res
}
