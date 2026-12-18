package glb

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"testing"
)

func buildTinyTexturedGLB(t *testing.T, fill color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	for y := 0; y < 4; y++ {
		for x := 0; x < 4; x++ {
			img.SetNRGBA(x, y, fill)
		}
	}
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, img); err != nil {
		t.Fatal(err)
	}
	pngBytes := pngBuf.Bytes()
	binLen := (len(pngBytes) + 3) &^ 3
	binChunk := make([]byte, binLen)
	copy(binChunk, pngBytes)

	doc := map[string]any{
		"asset": map[string]any{"version": "2.0"},
		"buffers": []any{
			map[string]any{"byteLength": binLen},
		},
		"bufferViews": []any{
			map[string]any{"buffer": 0, "byteOffset": 0, "byteLength": len(pngBytes)},
		},
		"images": []any{
			map[string]any{"bufferView": 0, "mimeType": "image/png"},
		},
		"samplers": []any{
			map[string]any{"magFilter": 9729, "minFilter": 9729},
		},
		"textures": []any{
			map[string]any{"source": 0, "sampler": 0},
		},
		"materials": []any{
			map[string]any{
				"pbrMetallicRoughness": map[string]any{
					"baseColorTexture": map[string]any{"index": 0},
				},
			},
		},
	}
	jsonRaw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	jsonPad := (len(jsonRaw) + 3) &^ 3
	paddedJSON := make([]byte, jsonPad)
	copy(paddedJSON, jsonRaw)
	for i := len(jsonRaw); i < jsonPad; i++ {
		paddedJSON[i] = 0x20
	}

	total := 12 + 8 + jsonPad + 8 + binLen
	out := make([]byte, total)
	binary.LittleEndian.PutUint32(out[0:4], magicGLTF)
	binary.LittleEndian.PutUint32(out[4:8], 2)
	binary.LittleEndian.PutUint32(out[8:12], uint32(total))
	binary.LittleEndian.PutUint32(out[12:16], uint32(jsonPad))
	binary.LittleEndian.PutUint32(out[16:20], chunkJSON)
	copy(out[20:20+jsonPad], paddedJSON)
	binOff := 20 + jsonPad
	binary.LittleEndian.PutUint32(out[binOff:binOff+4], uint32(binLen))
	binary.LittleEndian.PutUint32(out[binOff+4:binOff+8], chunkBIN)
	copy(out[binOff+8:], binChunk)
	return out
}

func TestExtractAndReplaceBaseColorPNG(t *testing.T) {
	orig := buildTinyTexturedGLB(t, color.NRGBA{R: 120, G: 90, B: 60, A: 255})
	rawPNG, info, err := ExtractBaseColorImage(orig)
	if err != nil {
		t.Fatalf("ExtractBaseColorImage failed: %v", err)
	}
	if info.Width != 4 || info.Height != 4 || info.ImageIndex != 0 {
		t.Fatalf("unexpected TextureInfo: %+v", info)
	}
	decoded, err := png.Decode(bytes.NewReader(rawPNG))
	if err != nil {
		t.Fatalf("decode extracted png: %v", err)
	}
	r, _, _, _ := decoded.At(0, 0).RGBA()
	if uint8(r>>8) != 120 {
		t.Fatalf("expected R=120, got %d", uint8(r>>8))
	}

	// Replace with new RGBA PNG and set NEAREST sampler
	newImg := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	for y := 0; y < 4; y++ {
		for x := 0; x < 4; x++ {
			newImg.SetNRGBA(x, y, color.NRGBA{R: 40, G: 180, B: 210, A: 255})
		}
	}
	var newPNGBuf bytes.Buffer
	if err := png.Encode(&newPNGBuf, newImg); err != nil {
		t.Fatal(err)
	}
	updated, repInfo, err := ReplaceBaseColorPNG(orig, newPNGBuf.Bytes(), true)
	if err != nil {
		t.Fatalf("ReplaceBaseColorPNG failed: %v", err)
	}
	if repInfo.Width != 4 || repInfo.Height != 4 {
		t.Fatalf("unexpected replaced TextureInfo: %+v", repInfo)
	}
	if _, err := InspectBytes(updated); err != nil {
		t.Fatalf("updated GLB failed InspectBytes: %v", err)
	}
	extracted2, _, err := ExtractBaseColorImage(updated)
	if err != nil {
		t.Fatalf("re-extract failed: %v", err)
	}
	dec2, err := png.Decode(bytes.NewReader(extracted2))
	if err != nil {
		t.Fatalf("decode re-extracted png: %v", err)
	}
	r2, g2, b2, _ := dec2.At(1, 1).RGBA()
	if uint8(r2>>8) != 40 || uint8(g2>>8) != 180 || uint8(b2>>8) != 210 {
		t.Fatalf("expected (40,180,210), got (%d,%d,%d)", r2>>8, g2>>8, b2>>8)
	}
}
