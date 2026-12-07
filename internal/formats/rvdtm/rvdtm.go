package rvdtm

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
)

// Magic is the 8-byte `.rvdtm` v1 container header magic ("RVDTM\0\x01\0").
var Magic = [8]byte{0x52, 0x56, 0x44, 0x54, 0x4d, 0x00, 0x01, 0x00}

// ChunkRef points to a slice inside the binary blob section.
type ChunkRef struct {
	Offset int `json:"offset"`
	Length int `json:"length"`
}

// ViewMeta describes one orthographic or perspective baked view.
type ViewMeta struct {
	AzimuthDeg float64    `json:"azimuth_deg,omitempty"`
	PitchDeg   float64    `json:"pitch_deg,omitempty"`
	Dir        [3]float64 `json:"dir"`
	OrthoScale float64    `json:"ortho_scale,omitempty"`
}

// ClipMeta describes one baked skeletal animation clip chunk.
type ClipMeta struct {
	Name       string   `json:"name"`
	FPS        float64  `json:"fps,omitempty"`
	Looping    *bool    `json:"looping,omitempty"`
	FrameCount int      `json:"frame_count"`
	HasWeapon  bool     `json:"has_weapon,omitempty"`
	Chunk      ChunkRef `json:"chunk"`
}

// FaceMeta describes the optional face-fusion atlas chunk.
type FaceMeta struct {
	Center     [3]float64 `json:"center"`
	OrthoScale float64    `json:"ortho_scale"`
	Width      int        `json:"width"`
	Height     int        `json:"height"`
	Chunk      ChunkRef   `json:"chunk"`
}

// Header mirrors the JSON header stored in `.rvdtm` v1 containers.
type Header struct {
	Name             string      `json:"name,omitempty"`
	VertexCount      int         `json:"vertex_count"`
	IndexCount       int         `json:"index_count"`
	TexWidth         int         `json:"tex_width"`
	TexHeight        int         `json:"tex_height"`
	DepthWidth       int         `json:"depth_width"`
	DepthHeight      int         `json:"depth_height"`
	BoneNames        []string    `json:"bone_names,omitempty"`
	BoneParents      []int       `json:"bone_parents,omitempty"`
	VerticesChunk    ChunkRef    `json:"vertices_chunk"`
	IndicesChunk     ChunkRef    `json:"indices_chunk"`
	FallbackRGBChunk *ChunkRef   `json:"fallback_rgb_chunk,omitempty"`
	Views            []ViewMeta  `json:"views"`
	ViewColorChunks  []ChunkRef  `json:"view_color_chunks"`
	ViewDepthChunks  []ChunkRef  `json:"view_depth_chunks"`
	Clips            []ClipMeta  `json:"clips,omitempty"`
	Face             *FaceMeta   `json:"face,omitempty"`
}

// Container holds a parsed `.rvdtm` v1 binary archive.
type Container struct {
	Header    Header
	Blob      []byte
	DiskBytes int
}

// InspectReport summarizes a `.rvdtm` container for CLI/UI inspection.
type InspectReport struct {
	Name              string   `json:"name"`
	DiskBytes         int      `json:"diskBytes"`
	VRAMEstimateBytes int      `json:"vramEstimateBytes"`
	VertexCount       int      `json:"vertexCount"`
	TriangleCount     int      `json:"triangleCount"`
	ViewCount         int      `json:"viewCount"`
	TexWidth          int      `json:"texWidth"`
	TexHeight         int      `json:"texHeight"`
	DepthWidth        int      `json:"depthWidth"`
	DepthHeight       int      `json:"depthHeight"`
	BoneCount         int      `json:"boneCount"`
	HasFace           bool     `json:"hasFace"`
	Clips             []string `json:"clips"`
}

// Parse parses raw `.rvdtm` v1 bytes.
func Parse(data []byte) (*Container, error) {
	if len(data) < 16 {
		return nil, errors.New("rvdtm: file shorter than 16 bytes")
	}
	if !bytes.Equal(data[:8], Magic[:]) {
		return nil, errors.New("rvdtm: invalid magic header")
	}
	headerLen := int(binary.LittleEndian.Uint32(data[8:12]))
	blobLen := int(binary.LittleEndian.Uint32(data[12:16]))
	if 16+headerLen+blobLen > len(data) {
		return nil, fmt.Errorf("rvdtm: truncated container (need %d bytes, have %d)", 16+headerLen+blobLen, len(data))
	}
	var hdr Header
	if err := json.Unmarshal(data[16:16+headerLen], &hdr); err != nil {
		return nil, fmt.Errorf("rvdtm: invalid JSON header: %w", err)
	}
	blob := make([]byte, blobLen)
	copy(blob, data[16+headerLen:16+headerLen+blobLen])
	return &Container{
		Header:    hdr,
		Blob:      blob,
		DiskBytes: len(data),
	}, nil
}

// ReadFile loads and parses a `.rvdtm` file from disk.
func ReadFile(path string) (*Container, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return Parse(raw)
}

// Slice extracts a validated byte slice from the container blob.
func (c *Container) Slice(ref ChunkRef) ([]byte, error) {
	if ref.Offset < 0 || ref.Length < 0 || ref.Offset+ref.Length > len(c.Blob) {
		return nil, fmt.Errorf("rvdtm: chunk [%d..%d] out of bounds (blob=%d)", ref.Offset, ref.Offset+ref.Length, len(c.Blob))
	}
	return c.Blob[ref.Offset : ref.Offset+ref.Length], nil
}

// Inspect computes a structured inspection report matching `@asset-studio/core`.
func (c *Container) Inspect() InspectReport {
	h := c.Header
	bones := len(h.BoneNames)
	if bones == 0 {
		bones = 14
	}
	clips := make([]string, 0, len(h.Clips))
	for _, cl := range h.Clips {
		clips = append(clips, cl.Name)
	}
	fallbackBytes := h.VertexCount * 4
	vram := h.VerticesChunk.Length +
		fallbackBytes +
		h.IndicesChunk.Length +
		len(h.Views)*h.TexWidth*h.TexHeight*4 +
		len(h.Views)*h.DepthWidth*h.DepthHeight*2 +
		2608
	if h.Face != nil {
		vram += h.Face.Width * h.Face.Height * 4
	}
	return InspectReport{
		Name:              h.Name,
		DiskBytes:         c.DiskBytes,
		VRAMEstimateBytes: vram,
		VertexCount:       h.VertexCount,
		TriangleCount:     h.IndexCount / 3,
		ViewCount:         len(h.Views),
		TexWidth:          h.TexWidth,
		TexHeight:         h.TexHeight,
		DepthWidth:        h.DepthWidth,
		DepthHeight:       h.DepthHeight,
		BoneCount:         bones,
		HasFace:           h.Face != nil,
		Clips:             clips,
	}
}

// Write serializes a Header and binary blob into a `.rvdtm` v1 stream.
func Write(w io.Writer, hdr Header, blob []byte) error {
	hdrBytes, err := json.Marshal(hdr)
	if err != nil {
		return err
	}
	var prefix [16]byte
	copy(prefix[:8], Magic[:])
	binary.LittleEndian.PutUint32(prefix[8:12], uint32(len(hdrBytes)))
	binary.LittleEndian.PutUint32(prefix[12:16], uint32(len(blob)))
	if _, err := w.Write(prefix[:]); err != nil {
		return err
	}
	if _, err := w.Write(hdrBytes); err != nil {
		return err
	}
	_, err = w.Write(blob)
	return err
}
