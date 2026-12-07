package rvdtm

import (
	"bytes"
	"testing"
)

func TestRvdtmRoundTripAndInspect(t *testing.T) {
	blob := make([]byte, 128)
	hdr := Header{
		Name:          "hero",
		VertexCount:   4,
		IndexCount:    6,
		TexWidth:      64,
		TexHeight:     64,
		DepthWidth:    32,
		DepthHeight:   32,
		BoneNames:     []string{"hips", "spine", "head"},
		VerticesChunk: ChunkRef{Offset: 0, Length: 64},
		IndicesChunk:  ChunkRef{Offset: 64, Length: 12},
		Views:         []ViewMeta{{AzimuthDeg: 0, Dir: [3]float64{0, 0, 1}}},
		ViewColorChunks: []ChunkRef{{Offset: 76, Length: 16}},
		ViewDepthChunks: []ChunkRef{{Offset: 92, Length: 16}},
		Clips:         []ClipMeta{{Name: "idle", FrameCount: 12, Chunk: ChunkRef{Offset: 108, Length: 20}}},
	}

	var buf bytes.Buffer
	if err := Write(&buf, hdr, blob); err != nil {
		t.Fatalf("Write: %v", err)
	}
	c, err := Parse(buf.Bytes())
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	rep := c.Inspect()
	if rep.Name != "hero" || rep.TriangleCount != 2 || rep.BoneCount != 3 || len(rep.Clips) != 1 {
		t.Fatalf("unexpected inspect report: %+v", rep)
	}
}
