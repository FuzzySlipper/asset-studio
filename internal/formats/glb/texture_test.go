package glb

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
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

func makeSolidPNGBytes(t *testing.T, fill color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	for y := 0; y < 4; y++ {
		for x := 0; x < 4; x++ {
			img.SetNRGBA(x, y, fill)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func buildCustomDocGLB(t *testing.T, doc map[string]any, binRaw []byte) []byte {
	t.Helper()
	binLen := (len(binRaw) + 3) &^ 3
	binChunk := make([]byte, binLen)
	copy(binChunk, binRaw)
	if bufs, ok := doc["buffers"].([]any); ok && len(bufs) > 0 {
		if b0, ok := bufs[0].(map[string]any); ok {
			b0["byteLength"] = binLen
		}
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

func TestBaseColorBindingIsolationAndMissingPaintReporting(t *testing.T) {
	normalPNG := makeSolidPNGBytes(t, color.NRGBA{R: 128, G: 128, B: 255, A: 255})
	albedoPNG := makeSolidPNGBytes(t, color.NRGBA{R: 200, G: 140, B: 90, A: 255})

	// Case 1 (R11910-6): GLB has ONLY a normalTexture (no baseColorTexture).
	// ExtractBaseColorImage must report ErrNoBaseColorTexture (never return the normal map),
	// and ReplaceBaseColorPNG must create a fresh baseColorTexture binding while preserving normalTexture!
	normalOnlyDoc := map[string]any{
		"asset":       map[string]any{"version": "2.0"},
		"buffers":     []any{map[string]any{"byteLength": len(normalPNG)}},
		"bufferViews": []any{map[string]any{"buffer": 0, "byteOffset": 0, "byteLength": len(normalPNG)}},
		"images":      []any{map[string]any{"bufferView": 0, "mimeType": "image/png"}},
		"textures":    []any{map[string]any{"source": 0}},
		"materials": []any{
			map[string]any{
				"pbrMetallicRoughness": map[string]any{},
				"normalTexture":        map[string]any{"index": 0},
			},
		},
	}
	normalOnlyGLB := buildCustomDocGLB(t, normalOnlyDoc, normalPNG)
	if _, _, err := ExtractBaseColorImage(normalOnlyGLB); !errors.Is(err, ErrNoBaseColorTexture) {
		t.Fatalf("expected ErrNoBaseColorTexture on normal-only GLB, got %v", err)
	}

	withAlbedo, info, err := ReplaceBaseColorPNG(normalOnlyGLB, albedoPNG, true)
	if err != nil {
		t.Fatalf("ReplaceBaseColorPNG on normal-only GLB failed: %v", err)
	}
	if info.ImageIndex != 1 || info.TextureIndex != 1 {
		t.Fatalf("expected fresh isolated image/texture index 1, got %+v", info)
	}
	jsonChunk, binChunk, err := splitGLBChunks(withAlbedo)
	if err != nil {
		t.Fatal(err)
	}
	var outDoc map[string]any
	if err := json.Unmarshal(jsonChunk, &outDoc); err != nil {
		t.Fatal(err)
	}
	mats := outDoc["materials"].([]any)
	mat0 := mats[0].(map[string]any)
	if int(mat0["normalTexture"].(map[string]any)["index"].(float64)) != 0 {
		t.Fatalf("normalTexture binding was mutated")
	}
	if int(mat0["pbrMetallicRoughness"].(map[string]any)["baseColorTexture"].(map[string]any)["index"].(float64)) != 1 {
		t.Fatalf("baseColorTexture was not bound to new texture 1")
	}
	// Original normal map at images[0] remains untouched
	bvs := outDoc["bufferViews"].([]any)
	bv0 := bvs[0].(map[string]any)
	origNormalOut := binChunk[int(bv0["byteOffset"].(float64)) : int(bv0["byteOffset"].(float64))+int(bv0["byteLength"].(float64))]
	if !bytes.Equal(origNormalOut, normalPNG) {
		t.Fatalf("original normal map bytes were overwritten")
	}

	// Case 2 (R11910-6): Shared image between baseColorTexture and emissiveTexture.
	// Replacing baseColorTexture must isolate the new image/texture and leave emissiveTexture on images[0].
	sharedDoc := map[string]any{
		"asset":       map[string]any{"version": "2.0"},
		"buffers":     []any{map[string]any{"byteLength": len(normalPNG)}},
		"bufferViews": []any{map[string]any{"buffer": 0, "byteOffset": 0, "byteLength": len(normalPNG)}},
		"images":      []any{map[string]any{"bufferView": 0, "mimeType": "image/png"}},
		"textures":    []any{map[string]any{"source": 0}},
		"materials": []any{
			map[string]any{
				"pbrMetallicRoughness": map[string]any{
					"baseColorTexture": map[string]any{"index": 0},
				},
				"emissiveTexture": map[string]any{"index": 0},
			},
		},
	}
	sharedGLB := buildCustomDocGLB(t, sharedDoc, normalPNG)
	replacedShared, repInfo, err := ReplaceBaseColorPNG(sharedGLB, albedoPNG, false)
	if err != nil {
		t.Fatalf("ReplaceBaseColorPNG on shared-image GLB failed: %v", err)
	}
	if repInfo.ImageIndex != 1 || repInfo.TextureIndex != 1 {
		t.Fatalf("expected isolated new image/texture 1, got %+v", repInfo)
	}
	jc2, _, err := splitGLBChunks(replacedShared)
	if err != nil {
		t.Fatal(err)
	}
	var doc2 map[string]any
	if err := json.Unmarshal(jc2, &doc2); err != nil {
		t.Fatal(err)
	}
	m0 := doc2["materials"].([]any)[0].(map[string]any)
	if int(m0["emissiveTexture"].(map[string]any)["index"].(float64)) != 0 {
		t.Fatalf("emissiveTexture was redirected away from original texture 0")
	}
	if int(doc2["textures"].([]any)[0].(map[string]any)["source"].(float64)) != 0 {
		t.Fatalf("original texture 0 source image was overwritten")
	}
	extAlbedo, _, err := ExtractBaseColorImage(replacedShared)
	if err != nil {
		t.Fatalf("ExtractBaseColorImage after replacement failed: %v", err)
	}
	if !bytes.Equal(extAlbedo, albedoPNG) {
		t.Fatalf("extracted baseColor does not match replacement PNG")
	}

	// Case 3 (R11910-8): GLB whose mesh primitive has TEXCOORD_0 but omits `material` (implicit default material).
	// ReplaceBaseColorPNG must assign the newly created material to that primitive so it renders the paint!
	defaultMatDoc := map[string]any{
		"asset":       map[string]any{"version": "2.0"},
		"buffers":     []any{map[string]any{"byteLength": 16}},
		"bufferViews": []any{map[string]any{"buffer": 0, "byteOffset": 0, "byteLength": 16}},
		"meshes": []any{
			map[string]any{
				"primitives": []any{
					map[string]any{
						"attributes": map[string]any{"POSITION": 0, "TEXCOORD_0": 0},
						// intentionally omits "material"
					},
				},
			},
		},
	}
	defaultMatGLB := buildCustomDocGLB(t, defaultMatDoc, make([]byte, 16))
	paintedDefault, defInfo, err := ReplaceBaseColorPNG(defaultMatGLB, albedoPNG, true)
	if err != nil {
		t.Fatalf("ReplaceBaseColorPNG on default-material primitive GLB failed: %v", err)
	}
	jc3, _, err := splitGLBChunks(paintedDefault)
	if err != nil {
		t.Fatal(err)
	}
	var doc3 map[string]any
	if err := json.Unmarshal(jc3, &doc3); err != nil {
		t.Fatal(err)
	}
	prim0 := doc3["meshes"].([]any)[0].(map[string]any)["primitives"].([]any)[0].(map[string]any)
	primMatFloat, hasMat := prim0["material"].(float64)
	if !hasMat {
		t.Fatalf("expected primitive to be assigned the new paint material, but `material` field remained absent")
	}
	if int(primMatFloat) != defInfo.MaterialIndex {
		t.Fatalf("expected primitive material %d, got %d", defInfo.MaterialIndex, int(primMatFloat))
	}
	boundMat := doc3["materials"].([]any)[int(primMatFloat)].(map[string]any)
	boundBct := boundMat["pbrMetallicRoughness"].(map[string]any)["baseColorTexture"].(map[string]any)
	if int(boundBct["index"].(float64)) != defInfo.TextureIndex {
		t.Fatalf("primitive material baseColorTexture does not point to new texture %d", defInfo.TextureIndex)
	}
}

func encodeTestPNG(t *testing.T, w, h int, fill color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, fill)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestReplaceBaseColorPNGForTargetPreservesOtherMaterials(t *testing.T) {
	eyePNG := encodeTestPNG(t, 2, 2, color.NRGBA{R: 220, G: 40, B: 40, A: 255})
	bodyOldPNG := encodeTestPNG(t, 2, 2, color.NRGBA{R: 40, G: 200, B: 60, A: 255})
	bodyNewPNG := encodeTestPNG(t, 2, 2, color.NRGBA{R: 40, G: 90, B: 230, A: 255})

	// Build a multi-material GLB where material 0 ("eye") precedes material 1 ("body.coat")
	padEye := (len(eyePNG) + 3) &^ 3
	binBuf := make([]byte, padEye+len(bodyOldPNG))
	copy(binBuf[0:], eyePNG)
	copy(binBuf[padEye:], bodyOldPNG)

	multiDoc := map[string]any{
		"asset":   map[string]any{"version": "2.0"},
		"buffers": []any{map[string]any{"byteLength": len(binBuf)}},
		"bufferViews": []any{
			map[string]any{"buffer": 0, "byteOffset": 0, "byteLength": len(eyePNG)},
			map[string]any{"buffer": 0, "byteOffset": padEye, "byteLength": len(bodyOldPNG)},
		},
		"images": []any{
			map[string]any{"bufferView": 0, "mimeType": "image/png"},
			map[string]any{"bufferView": 1, "mimeType": "image/png"},
		},
		"textures": []any{
			map[string]any{"source": 0},
			map[string]any{"source": 1},
		},
		"materials": []any{
			map[string]any{
				"name": "eye",
				"pbrMetallicRoughness": map[string]any{
					"baseColorTexture": map[string]any{"index": 0},
				},
			},
			map[string]any{
				"name": "body.coat",
				"pbrMetallicRoughness": map[string]any{
					"baseColorTexture": map[string]any{"index": 1},
				},
			},
		},
		"meshes": []any{
			map[string]any{"name": "eye_mesh", "primitives": []any{map[string]any{"material": 0}}},
			map[string]any{"name": "body.skin", "primitives": []any{map[string]any{"material": 1}}},
		},
	}
	multiGLB := buildCustomDocGLB(t, multiDoc, binBuf)

	replaced, info, err := ReplaceBaseColorPNGForTarget(multiGLB, bodyNewPNG, false, &BaseColorTarget{
		MeshIndex:      1,
		PrimitiveIndex: 0,
		MaterialIndex:  1,
		MaterialName:   "body.coat",
	})
	if err != nil {
		t.Fatalf("ReplaceBaseColorPNGForTarget failed: %v", err)
	}
	if info.MaterialIndex != 1 {
		t.Fatalf("expected body material index 1, got %d", info.MaterialIndex)
	}

	jc, bc, err := splitGLBChunks(replaced)
	if err != nil {
		t.Fatal(err)
	}
	var outDoc map[string]any
	if err := json.Unmarshal(jc, &outDoc); err != nil {
		t.Fatal(err)
	}
	mats := outDoc["materials"].([]any)
	// Material 0 ("eye") MUST still reference original texture 0 (red eye PNG)!
	eyeBct := mats[0].(map[string]any)["pbrMetallicRoughness"].(map[string]any)["baseColorTexture"].(map[string]any)
	if int(eyeBct["index"].(float64)) != 0 {
		t.Fatalf("eye material texture was mutated to %v (expected 0)", eyeBct["index"])
	}
	// Material 1 ("body.coat") MUST reference the new texture pointing to bodyNewPNG!
	bodyBct := mats[1].(map[string]any)["pbrMetallicRoughness"].(map[string]any)["baseColorTexture"].(map[string]any)
	if int(bodyBct["index"].(float64)) != info.TextureIndex {
		t.Fatalf("body material texture index=%v, want %d", bodyBct["index"], info.TextureIndex)
	}
	bv := outDoc["bufferViews"].([]any)[info.BufferViewIndex].(map[string]any)
	off := int(bv["byteOffset"].(float64))
	ln := int(bv["byteLength"].(float64))
	if !bytes.Equal(bc[off:off+ln], bodyNewPNG) {
		t.Fatalf("body material texture bytes do not match new baked PNG")
	}
}

func TestReplaceBaseColorPNGForTargetIsolatesSharedMaterial(t *testing.T) {
	sharedOldPNG := encodeTestPNG(t, 2, 2, color.NRGBA{R: 210, G: 60, B: 50, A: 255})
	bodyNewPNG := encodeTestPNG(t, 2, 2, color.NRGBA{R: 50, G: 110, B: 235, A: 255})

	// Build a GLB where BOTH body.skin (mesh 0, prim 0) and eye_mesh (mesh 1, prim 0) share material 0.
	doc := map[string]any{
		"asset":   map[string]any{"version": "2.0"},
		"buffers": []any{map[string]any{"byteLength": len(sharedOldPNG)}},
		"bufferViews": []any{
			map[string]any{"buffer": 0, "byteOffset": 0, "byteLength": len(sharedOldPNG)},
		},
		"images": []any{
			map[string]any{"bufferView": 0, "mimeType": "image/png"},
		},
		"textures": []any{
			map[string]any{"source": 0},
		},
		"materials": []any{
			map[string]any{
				"name": "shared.mat",
				"pbrMetallicRoughness": map[string]any{
					"roughnessFactor":  0.65,
					"baseColorTexture": map[string]any{"index": 0},
				},
			},
		},
		"meshes": []any{
			map[string]any{"name": "body.skin", "primitives": []any{map[string]any{"material": 0}}},
			map[string]any{"name": "eye_mesh", "primitives": []any{map[string]any{"material": 0}}},
		},
	}
	sharedGLB := buildCustomDocGLB(t, doc, sharedOldPNG)

	replaced, info, err := ReplaceBaseColorPNGForTarget(sharedGLB, bodyNewPNG, false, &BaseColorTarget{
		MeshIndex:      0,
		PrimitiveIndex: 0,
		MaterialIndex:  0,
		MaterialName:   "shared.mat",
	})
	if err != nil {
		t.Fatalf("ReplaceBaseColorPNGForTarget failed: %v", err)
	}
	if info.MaterialIndex == 0 {
		t.Fatalf("expected isolated cloned material index != 0 when material 0 is shared with eye_mesh, got 0")
	}

	jc, bc, err := splitGLBChunks(replaced)
	if err != nil {
		t.Fatal(err)
	}
	var outDoc map[string]any
	if err := json.Unmarshal(jc, &outDoc); err != nil {
		t.Fatal(err)
	}
	meshes := outDoc["meshes"].([]any)
	bodyPrim := meshes[0].(map[string]any)["primitives"].([]any)[0].(map[string]any)
	eyePrim := meshes[1].(map[string]any)["primitives"].([]any)[0].(map[string]any)

	// Eye primitive MUST still point to material 0, and material 0 MUST keep original texture 0 (sharedOldPNG)
	if int(eyePrim["material"].(float64)) != 0 {
		t.Fatalf("eye primitive material changed to %v (expected 0)", eyePrim["material"])
	}
	mats := outDoc["materials"].([]any)
	origMat := mats[0].(map[string]any)
	origBct := origMat["pbrMetallicRoughness"].(map[string]any)["baseColorTexture"].(map[string]any)
	if int(origBct["index"].(float64)) != 0 {
		t.Fatalf("shared material 0 baseColorTexture was mutated to %v (expected 0)", origBct["index"])
	}

	// Body primitive MUST point to the newly cloned material with bodyNewPNG + preserved roughnessFactor
	bodyMatIdx := int(bodyPrim["material"].(float64))
	if bodyMatIdx != info.MaterialIndex {
		t.Fatalf("body primitive material=%d, want %d", bodyMatIdx, info.MaterialIndex)
	}
	bodyMat := mats[bodyMatIdx].(map[string]any)
	bodyPbr := bodyMat["pbrMetallicRoughness"].(map[string]any)
	if bodyPbr["roughnessFactor"].(float64) != 0.65 {
		t.Fatalf("cloned body material lost roughnessFactor: %v", bodyPbr["roughnessFactor"])
	}
	bodyBct := bodyPbr["baseColorTexture"].(map[string]any)
	if int(bodyBct["index"].(float64)) != info.TextureIndex {
		t.Fatalf("cloned body material texture=%v, want %d", bodyBct["index"], info.TextureIndex)
	}
	bv := outDoc["bufferViews"].([]any)[info.BufferViewIndex].(map[string]any)
	off := int(bv["byteOffset"].(float64))
	ln := int(bv["byteLength"].(float64))
	if !bytes.Equal(bc[off:off+ln], bodyNewPNG) {
		t.Fatalf("cloned body material texture bytes do not match new baked PNG")
	}
}
