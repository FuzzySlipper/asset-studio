package glb

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
)

// MaterialWarning describes a material-level lint finding in a glTF 2.0 binary (.glb).
type MaterialWarning struct {
	Index           int     `json:"index"`
	Name            string  `json:"name"`
	AlphaMode       string  `json:"alphaMode"`
	RoughnessFactor float64 `json:"roughnessFactor"`
	MetallicFactor  float64 `json:"metallicFactor"`
	Message         string  `json:"message"`
}

type gltfMaterialDoc struct {
	Materials []struct {
		Name                 string  `json:"name"`
		AlphaMode            string  `json:"alphaMode"`
		AlphaCutoff          float64 `json:"alphaCutoff"`
		DoubleSided          bool    `json:"doubleSided"`
		PBRMetallicRoughness *struct {
			RoughnessFactor *float64 `json:"roughnessFactor"`
			MetallicFactor  *float64 `json:"metallicFactor"`
		} `json:"pbrMetallicRoughness"`
	} `json:"materials"`
}

// extractJSONChunk extracts the JSON chunk bytes from a binary GLB container.
func extractJSONChunk(data []byte) ([]byte, error) {
	if len(data) < 20 {
		return nil, errors.New("glb: file too short")
	}
	if binary.LittleEndian.Uint32(data[0:4]) != magicGLTF {
		return nil, errors.New("glb: invalid glTF magic")
	}
	ver := binary.LittleEndian.Uint32(data[4:8])
	if ver != 2 {
		return nil, fmt.Errorf("glb: unsupported glTF version %d", ver)
	}
	declaredLen := int(binary.LittleEndian.Uint32(data[8:12]))
	if declaredLen > len(data) {
		return nil, fmt.Errorf("glb: truncated (declared %d > actual %d)", declaredLen, len(data))
	}
	offset := 12
	for offset+8 <= declaredLen {
		chunkLen := int(binary.LittleEndian.Uint32(data[offset : offset+4]))
		chunkType := binary.LittleEndian.Uint32(data[offset+4 : offset+8])
		offset += 8
		if offset+chunkLen > declaredLen {
			return nil, errors.New("glb: chunk exceeds file length")
		}
		if chunkType == chunkJSON {
			return data[offset : offset+chunkLen], nil
		}
		offset += chunkLen
	}
	return nil, errors.New("glb: missing JSON chunk")
}

// LintFoliageBytes checks alpha-masked materials in a GLB for specular washout risks
// (roughnessFactor < 0.95 or metallicFactor > 0, including glTF 2.0's default metallicFactor=1.0 when omitted).
func LintFoliageBytes(data []byte) ([]MaterialWarning, error) {
	jsonChunk, err := extractJSONChunk(data)
	if err != nil {
		return nil, err
	}
	return lintFoliageJSON(jsonChunk)
}

func lintFoliageJSON(jsonChunk []byte) ([]MaterialWarning, error) {
	var doc gltfMaterialDoc
	if err := json.Unmarshal(jsonChunk, &doc); err != nil {
		return nil, fmt.Errorf("glb: invalid JSON chunk: %w", err)
	}
	warnings := []MaterialWarning{}
	for i, m := range doc.Materials {
		alphaMode := m.AlphaMode
		if alphaMode == "" {
			alphaMode = "OPAQUE"
		}
		if alphaMode != "MASK" {
			continue
		}
		name := m.Name
		if name == "" {
			name = fmt.Sprintf("material_%d", i)
		}
		// Per glTF 2.0 spec, omitted roughnessFactor and metallicFactor both default to 1.0.
		roughness := 1.0
		metallic := 1.0
		metallicOmitted := true
		if m.PBRMetallicRoughness != nil {
			if m.PBRMetallicRoughness.RoughnessFactor != nil {
				roughness = *m.PBRMetallicRoughness.RoughnessFactor
			}
			if m.PBRMetallicRoughness.MetallicFactor != nil {
				metallic = *m.PBRMetallicRoughness.MetallicFactor
				metallicOmitted = false
			}
		}
		if roughness < 0.95 {
			warnings = append(warnings, MaterialWarning{
				Index:           i,
				Name:            name,
				AlphaMode:       alphaMode,
				RoughnessFactor: roughness,
				MetallicFactor:  metallic,
				Message:         fmt.Sprintf("alpha-masked foliage material %q has roughnessFactor=%.2f (< 0.95), causing chalky sky-specular washout on sunlit crowns; set roughnessFactor to 1.0", name, roughness),
			})
		}
		if metallic > 0 {
			extra := ""
			if metallicOmitted {
				extra = " (omitted metallicFactor defaults to 1.0 in glTF 2.0)"
			}
			warnings = append(warnings, MaterialWarning{
				Index:           i,
				Name:            name,
				AlphaMode:       alphaMode,
				RoughnessFactor: roughness,
				MetallicFactor:  metallic,
				Message:         fmt.Sprintf("alpha-masked foliage material %q has metallicFactor=%.2f (> 0)%s; set metallicFactor to 0.0", name, metallic, extra),
			})
		}
	}
	return warnings, nil
}

// LintFoliageFile reads a .glb file from disk and runs LintFoliageBytes.
func LintFoliageFile(path string) ([]MaterialWarning, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return LintFoliageBytes(raw)
}
