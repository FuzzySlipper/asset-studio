package glb

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
)

// Mesh is the geometry of one triangle primitive: xyz positions and a triangle index list.
type Mesh struct {
	Positions []float32 // 3 per vertex
	Indices   []uint32  // 3 per triangle
}

// VertexCount returns the number of vertices.
func (m *Mesh) VertexCount() int { return len(m.Positions) / 3 }

// TriangleCount returns the number of triangles.
func (m *Mesh) TriangleCount() int { return len(m.Indices) / 3 }

type meshDoc struct {
	Meshes []struct {
		Primitives []struct {
			Attributes map[string]int `json:"attributes"`
			Indices    *int           `json:"indices"`
		} `json:"primitives"`
	} `json:"meshes"`
	Accessors []struct {
		BufferView    *int   `json:"bufferView"`
		ByteOffset    int    `json:"byteOffset"`
		ComponentType int    `json:"componentType"`
		Count         int    `json:"count"`
		Type          string `json:"type"`
	} `json:"accessors"`
	BufferViews []struct {
		ByteOffset int `json:"byteOffset"`
		ByteLength int `json:"byteLength"`
		ByteStride int `json:"byteStride"`
	} `json:"bufferViews"`
}

// ReadMeshFile reads the POSITION and index data of the first primitive of the first mesh in a `.glb`,
// without applying node transforms. This is the same geometry the orbit guide kernel
// (`workers/py/vdtm_math/orbit_guide.py`) renders, so projections of it line up with guide depth maps.
func ReadMeshFile(path string) (*Mesh, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return ReadMeshBytes(data)
}

// ReadMeshBytes is ReadMeshFile for an in-memory GLB payload.
func ReadMeshBytes(data []byte) (*Mesh, error) {
	if len(data) < 20 || string(data[0:4]) != "glTF" {
		return nil, errors.New("glb: not a binary glTF file")
	}
	jsonLen := int(binary.LittleEndian.Uint32(data[12:16]))
	if 20+jsonLen > len(data) {
		return nil, errors.New("glb: JSON chunk runs past end of file")
	}
	var doc meshDoc
	if err := json.Unmarshal(data[20:20+jsonLen], &doc); err != nil {
		return nil, fmt.Errorf("glb: parse JSON chunk: %w", err)
	}
	binOff := 20 + jsonLen
	var bin []byte
	if binOff+8 <= len(data) {
		binLen := int(binary.LittleEndian.Uint32(data[binOff : binOff+4]))
		if binOff+8+binLen > len(data) {
			return nil, errors.New("glb: BIN chunk runs past end of file")
		}
		bin = data[binOff+8 : binOff+8+binLen]
	}
	if len(doc.Meshes) == 0 || len(doc.Meshes[0].Primitives) == 0 {
		return nil, errors.New("glb: no mesh primitive")
	}
	prim := doc.Meshes[0].Primitives[0]
	posIdx, ok := prim.Attributes["POSITION"]
	if !ok {
		return nil, errors.New("glb: primitive has no POSITION attribute")
	}

	// span returns the byte offset, element stride and count of an accessor after bounds checks.
	span := func(accIdx, elemBytes int) (int, int, int, error) {
		if accIdx < 0 || accIdx >= len(doc.Accessors) {
			return 0, 0, 0, fmt.Errorf("glb: accessor %d out of range", accIdx)
		}
		acc := doc.Accessors[accIdx]
		if acc.BufferView == nil || *acc.BufferView < 0 || *acc.BufferView >= len(doc.BufferViews) {
			return 0, 0, 0, fmt.Errorf("glb: accessor %d has no buffer view", accIdx)
		}
		bv := doc.BufferViews[*acc.BufferView]
		stride := bv.ByteStride
		if stride == 0 {
			stride = elemBytes
		}
		off := bv.ByteOffset + acc.ByteOffset
		if acc.Count > 0 && off+(acc.Count-1)*stride+elemBytes > len(bin) {
			return 0, 0, 0, fmt.Errorf("glb: accessor %d runs past end of BIN chunk", accIdx)
		}
		return off, stride, acc.Count, nil
	}

	posAcc := doc.Accessors[min(max(posIdx, 0), len(doc.Accessors)-1)]
	if posIdx < 0 || posIdx >= len(doc.Accessors) || posAcc.ComponentType != 5126 || posAcc.Type != "VEC3" {
		return nil, errors.New("glb: POSITION must be a float VEC3 accessor")
	}
	off, stride, count, err := span(posIdx, 12)
	if err != nil {
		return nil, err
	}
	mesh := &Mesh{Positions: make([]float32, count*3)}
	for i := 0; i < count; i++ {
		o := off + i*stride
		for c := 0; c < 3; c++ {
			mesh.Positions[i*3+c] = math.Float32frombits(binary.LittleEndian.Uint32(bin[o+c*4:]))
		}
	}

	if prim.Indices == nil {
		mesh.Indices = make([]uint32, count-count%3)
		for i := range mesh.Indices {
			mesh.Indices[i] = uint32(i)
		}
		return mesh, nil
	}
	if *prim.Indices < 0 || *prim.Indices >= len(doc.Accessors) {
		return nil, fmt.Errorf("glb: index accessor %d out of range", *prim.Indices)
	}
	var elem int
	switch doc.Accessors[*prim.Indices].ComponentType {
	case 5121:
		elem = 1
	case 5123:
		elem = 2
	case 5125:
		elem = 4
	default:
		return nil, fmt.Errorf("glb: unsupported index component type %d", doc.Accessors[*prim.Indices].ComponentType)
	}
	off, stride, n, err := span(*prim.Indices, elem)
	if err != nil {
		return nil, err
	}
	mesh.Indices = make([]uint32, n-n%3)
	for i := range mesh.Indices {
		o := off + i*stride
		var v uint32
		switch elem {
		case 1:
			v = uint32(bin[o])
		case 2:
			v = uint32(binary.LittleEndian.Uint16(bin[o:]))
		default:
			v = binary.LittleEndian.Uint32(bin[o:])
		}
		if int(v) >= count {
			return nil, fmt.Errorf("glb: index %d refers past %d vertices", v, count)
		}
		mesh.Indices[i] = v
	}
	return mesh, nil
}
