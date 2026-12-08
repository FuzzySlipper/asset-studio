package glb

import (
	"bytes"
	"encoding/binary"
	"math"
	"strings"
	"testing"
)

// buildGLB assembles a minimal GLB from a JSON chunk and a BIN chunk.
func buildGLB(t *testing.T, doc string, bin []byte) []byte {
	t.Helper()
	for len(doc)%4 != 0 {
		doc += " "
	}
	for len(bin)%4 != 0 {
		bin = append(bin, 0)
	}
	var b bytes.Buffer
	b.WriteString("glTF")
	_ = binary.Write(&b, binary.LittleEndian, uint32(2))
	_ = binary.Write(&b, binary.LittleEndian, uint32(12+8+len(doc)+8+len(bin)))
	_ = binary.Write(&b, binary.LittleEndian, uint32(len(doc)))
	b.WriteString("JSON")
	b.WriteString(doc)
	_ = binary.Write(&b, binary.LittleEndian, uint32(len(bin)))
	b.WriteString("BIN\x00")
	b.Write(bin)
	return b.Bytes()
}

func quadBin() []byte {
	var bin bytes.Buffer
	for _, v := range []float32{0, 0, 0, 1, 0, 0, 1, 2, 0, 0, 2, 0.5} {
		_ = binary.Write(&bin, binary.LittleEndian, math.Float32bits(v))
	}
	for _, i := range []uint16{0, 1, 2, 0, 2, 3} {
		_ = binary.Write(&bin, binary.LittleEndian, i)
	}
	return bin.Bytes()
}

const quadDoc = `{"asset":{"version":"2.0"},
"meshes":[{"primitives":[{"attributes":{"POSITION":0},"indices":1}]}],
"accessors":[{"bufferView":0,"componentType":5126,"count":4,"type":"VEC3"},{"bufferView":1,"componentType":5123,"count":6,"type":"SCALAR"}],
"bufferViews":[{"byteOffset":0,"byteLength":48},{"byteOffset":48,"byteLength":12}]}`

func TestReadMeshBytes(t *testing.T) {
	mesh, err := ReadMeshBytes(buildGLB(t, quadDoc, quadBin()))
	if err != nil {
		t.Fatal(err)
	}
	if mesh.VertexCount() != 4 || mesh.TriangleCount() != 2 {
		t.Fatalf("got %d vertices and %d triangles, want 4 and 2", mesh.VertexCount(), mesh.TriangleCount())
	}
	if mesh.Positions[7] != 2 || mesh.Positions[11] != 0.5 {
		t.Fatalf("unexpected positions %v", mesh.Positions)
	}
	if got := mesh.Indices; got[3] != 0 || got[4] != 2 || got[5] != 3 {
		t.Fatalf("unexpected indices %v", got)
	}
}

func TestReadMeshBytesRejectsBadData(t *testing.T) {
	if _, err := ReadMeshBytes([]byte("not a glb at all, just text")); err == nil {
		t.Error("expected an error for a non-GLB payload")
	}
	// An index that points past the vertex list must be refused, not read out of bounds later.
	bin := quadBin()
	binary.LittleEndian.PutUint16(bin[48:], 9)
	if _, err := ReadMeshBytes(buildGLB(t, quadDoc, bin)); err == nil || !strings.Contains(err.Error(), "refers past") {
		t.Errorf("expected an out-of-range index error, got %v", err)
	}
	// A truncated BIN chunk must be refused.
	if _, err := ReadMeshBytes(buildGLB(t, quadDoc, quadBin()[:40])); err == nil {
		t.Error("expected an error when the accessors run past the BIN chunk")
	}
}
