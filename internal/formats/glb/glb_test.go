package glb

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestInspectGLB(t *testing.T) {
	jsonBody := []byte(`{"asset":{"version":"2.0","generator":"test"},"meshes":[{"primitives":[{"attributes":{"POSITION":0},"indices":1}]}],"accessors":[{"count":4},{"count":6}],"skins":[{"joints":[0,1,2]}],"animations":[{"name":"walk"}]}`)
	for len(jsonBody)%4 != 0 {
		jsonBody = append(jsonBody, ' ')
	}
	totalLen := 12 + 8 + len(jsonBody)
	var buf bytes.Buffer
	_ = binary.Write(&buf, binary.LittleEndian, uint32(magicGLTF))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(totalLen))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(len(jsonBody)))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(chunkJSON))
	buf.Write(jsonBody)

	rep, err := InspectBytes(buf.Bytes())
	if err != nil {
		t.Fatalf("InspectBytes: %v", err)
	}
	if rep.VertexCount != 4 || rep.TriangleCount != 2 || rep.JointCount != 3 || len(rep.Animations) != 1 {
		t.Fatalf("unexpected glb report: %+v", rep)
	}
}
