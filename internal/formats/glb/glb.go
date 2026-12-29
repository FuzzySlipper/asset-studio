package glb

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
)

const (
	magicGLTF = 0x46546C67 // "glTF"
	chunkJSON = 0x4E4F534A // "JSON"
	chunkBIN  = 0x004E4942 // "BIN\0"
)

// Report summarizes a glTF 2.0 binary (.glb) asset.
type Report struct {
	Version        uint32   `json:"version"`
	TotalBytes     int      `json:"totalBytes"`
	MeshCount      int      `json:"meshCount"`
	PrimitiveCount int      `json:"primitiveCount"`
	VertexCount    int      `json:"vertexCount"`
	TriangleCount  int      `json:"triangleCount"`
	MaterialCount  int      `json:"materialCount"`
	TextureCount   int      `json:"textureCount"`
	SkinCount      int      `json:"skinCount"`
	JointCount     int      `json:"jointCount"`
	Animations     []string `json:"animations"`
	Generator      string   `json:"generator,omitempty"`
	Warnings       []string `json:"warnings,omitempty"`
}

type gltfDoc struct {
	Asset struct {
		Generator string `json:"generator"`
	} `json:"asset"`
	Meshes []struct {
		Primitives []struct {
			Attributes map[string]int `json:"attributes"`
			Indices    *int           `json:"indices"`
			Mode       *int           `json:"mode"`
		} `json:"primitives"`
	} `json:"meshes"`
	Accessors []struct {
		Count int `json:"count"`
	} `json:"accessors"`
	Materials  []any `json:"materials"`
	Textures   []any `json:"textures"`
	Skins      []struct {
		Joints []int `json:"joints"`
	} `json:"skins"`
	Animations []struct {
		Name string `json:"name"`
	} `json:"animations"`
}

// InspectBytes validates and inspects a binary GLB payload.
func InspectBytes(data []byte) (*Report, error) {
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

	var jsonChunk []byte
	offset := 12
	for offset+8 <= declaredLen {
		chunkLen := int(binary.LittleEndian.Uint32(data[offset : offset+4]))
		chunkType := binary.LittleEndian.Uint32(data[offset+4 : offset+8])
		offset += 8
		if offset+chunkLen > declaredLen {
			return nil, errors.New("glb: chunk exceeds file length")
		}
		if chunkType == chunkJSON {
			jsonChunk = data[offset : offset+chunkLen]
		}
		offset += chunkLen
	}
	if len(jsonChunk) == 0 {
		return nil, errors.New("glb: missing JSON chunk")
	}

	var doc gltfDoc
	if err := json.Unmarshal(jsonChunk, &doc); err != nil {
		return nil, fmt.Errorf("glb: invalid JSON chunk: %w", err)
	}

	rep := &Report{
		Version:       ver,
		TotalBytes:    len(data),
		MeshCount:     len(doc.Meshes),
		MaterialCount: len(doc.Materials),
		TextureCount:  len(doc.Textures),
		SkinCount:     len(doc.Skins),
		Generator:     doc.Asset.Generator,
		Animations:    make([]string, 0, len(doc.Animations)),
	}
	for _, m := range doc.Meshes {
		for _, p := range m.Primitives {
			rep.PrimitiveCount++
			if posIdx, ok := p.Attributes["POSITION"]; ok && posIdx >= 0 && posIdx < len(doc.Accessors) {
				rep.VertexCount += doc.Accessors[posIdx].Count
			}
			mode := 4 // TRIANGLES default
			if p.Mode != nil {
				mode = *p.Mode
			}
			if mode == 4 {
				if p.Indices != nil && *p.Indices >= 0 && *p.Indices < len(doc.Accessors) {
					rep.TriangleCount += doc.Accessors[*p.Indices].Count / 3
				} else if posIdx, ok := p.Attributes["POSITION"]; ok && posIdx >= 0 && posIdx < len(doc.Accessors) {
					rep.TriangleCount += doc.Accessors[posIdx].Count / 3
				}
			}
		}
	}
	for _, sk := range doc.Skins {
		rep.JointCount += len(sk.Joints)
	}
	for i, anim := range doc.Animations {
		name := anim.Name
		if name == "" {
			name = fmt.Sprintf("clip_%d", i)
		}
		rep.Animations = append(rep.Animations, name)
	}
	if matWarns, err := lintFoliageJSON(jsonChunk); err == nil && len(matWarns) > 0 {
		rep.Warnings = make([]string, 0, len(matWarns))
		for _, w := range matWarns {
			rep.Warnings = append(rep.Warnings, w.Message)
		}
	}
	return rep, nil
}

// InspectFile reads and inspects a `.glb` file on disk.
func InspectFile(path string) (*Report, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return InspectBytes(raw)
}
