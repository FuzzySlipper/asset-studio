package glb

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/draw"
	_ "image/jpeg" // figures carry their paint as either
	_ "image/png"
)

// PaintImage is one unpacked base-colour picture of a GLB.
type PaintImage struct {
	Index int
	RGBA  *image.NRGBA
}

type glbDoc struct {
	doc map[string]any
	bin []byte
}

func openGLB(data []byte) (*glbDoc, error) {
	text, bin, err := splitGLBChunks(data)
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(text))
	dec.UseNumber() // a float read and written again must not change
	var doc map[string]any
	if err := dec.Decode(&doc); err != nil {
		return nil, fmt.Errorf("parse GLB JSON: %w", err)
	}
	return &glbDoc{doc: doc, bin: bin}, nil
}

func number(m map[string]any, key string, missing int) (int, error) {
	v, ok := m[key]
	if !ok {
		return missing, nil
	}
	n, ok := v.(json.Number)
	if !ok {
		return 0, fmt.Errorf("GLB %s is not a number", key)
	}
	i, err := n.Int64()
	if err != nil {
		return 0, fmt.Errorf("GLB %s: %w", key, err)
	}
	return int(i), nil
}

func (g *glbDoc) item(list string, index int) (map[string]any, error) {
	items, _ := g.doc[list].([]any)
	if index < 0 || index >= len(items) {
		return nil, fmt.Errorf("GLB has no %s %d", list, index)
	}
	m, ok := items[index].(map[string]any)
	if !ok {
		return nil, fmt.Errorf("GLB %s %d is malformed", list, index)
	}
	return m, nil
}

func (g *glbDoc) view(index int) ([]byte, error) {
	v, err := g.item("bufferViews", index)
	if err != nil {
		return nil, err
	}
	at, err := number(v, "byteOffset", 0)
	if err != nil {
		return nil, err
	}
	n, err := number(v, "byteLength", -1)
	if err != nil {
		return nil, err
	}
	if at < 0 || n < 0 || at > len(g.bin) || n > len(g.bin)-at {
		return nil, fmt.Errorf("GLB buffer view %d lies outside the file", index)
	}
	return g.bin[at : at+n], nil
}

// DecodePaint unpacks the base-colour pictures of all opaque materials, each once.
func DecodePaint(data []byte) ([]PaintImage, error) {
	g, err := openGLB(data)
	if err != nil {
		return nil, err
	}
	var out []PaintImage
	done := map[int]bool{}
	materials, _ := g.doc["materials"].([]any)
	for _, entry := range materials {
		m, _ := entry.(map[string]any)
		if mode, _ := m["alphaMode"].(string); mode != "" && mode != "OPAQUE" {
			continue
		}
		pbr, _ := m["pbrMetallicRoughness"].(map[string]any)
		info, ok := pbr["baseColorTexture"].(map[string]any)
		if !ok {
			continue
		}
		tex, err := number(info, "index", -1)
		if err != nil {
			return nil, err
		}
		t, err := g.item("textures", tex)
		if err != nil {
			return nil, err
		}
		src, err := number(t, "source", -1)
		if err != nil {
			return nil, err
		}
		if src < 0 {
			return nil, fmt.Errorf("GLB texture %d uses a picture format that is not supported; use PNG or JPEG", tex)
		}
		if done[src] {
			continue
		}
		done[src] = true
		img, err := g.item("images", src)
		if err != nil {
			return nil, err
		}
		view, err := number(img, "bufferView", -1)
		if err != nil {
			return nil, err
		}
		if view < 0 {
			return nil, fmt.Errorf("GLB picture %d is kept in another file; pack it into the GLB first", src)
		}
		raw, err := g.view(view)
		if err != nil {
			return nil, err
		}
		pic, _, err := image.Decode(bytes.NewReader(raw))
		if err != nil {
			return nil, fmt.Errorf("unpack GLB picture %d: %w", src, err)
		}
		b := pic.Bounds()
		rgba := image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
		draw.Draw(rgba, rgba.Bounds(), pic, b.Min, draw.Src)
		out = append(out, PaintImage{Index: src, RGBA: rgba})
	}
	return out, nil
}

// RecodeImage hands the named embedded picture to recode and stores what it returns in its place.
// Every other byte of data keeps its value; the buffer is laid out again around the new size.
func RecodeImage(data []byte, name string, recode func([]byte) ([]byte, string, error)) ([]byte, error) {
	g, err := openGLB(data)
	if err != nil {
		return nil, err
	}
	images, _ := g.doc["images"].([]any)
	target := -1
	for i := range images {
		img, err := g.item("images", i)
		if err != nil {
			return nil, err
		}
		if n, _ := img["name"].(string); n != name {
			continue
		}
		if target, err = number(img, "bufferView", -1); err != nil {
			return nil, err
		}
		old, err := g.view(target)
		if err != nil {
			return nil, err
		}
		fresh, mime, err := recode(old)
		if err != nil {
			return nil, err
		}
		img["mimeType"] = mime
		views, _ := g.doc["bufferViews"].([]any)
		var bin []byte
		for v := range views {
			chunk, err := g.view(v)
			if err != nil {
				return nil, err
			}
			if v == target {
				chunk = fresh
			}
			m, err := g.item("bufferViews", v)
			if err != nil {
				return nil, err
			}
			for len(bin)%4 != 0 {
				bin = append(bin, 0)
			}
			m["byteOffset"], m["byteLength"] = len(bin), len(chunk)
			bin = append(bin, chunk...)
		}
		g.bin = bin
		break
	}
	if target < 0 {
		return nil, fmt.Errorf("GLB has no embedded picture named %q", name)
	}
	return g.bytes()
}

func (g *glbDoc) bytes() ([]byte, error) {
	for len(g.bin)%4 != 0 {
		g.bin = append(g.bin, 0)
	}
	buffer, err := g.item("buffers", 0)
	if err != nil {
		return nil, err
	}
	buffer["byteLength"] = len(g.bin)
	text, err := json.Marshal(g.doc)
	if err != nil {
		return nil, err
	}
	for len(text)%4 != 0 {
		text = append(text, ' ')
	}
	total := 12 + 8 + len(text) + 8 + len(g.bin)
	out := make([]byte, 0, total)
	for _, v := range []uint32{0x46546C67, 2, uint32(total), uint32(len(text)), 0x4E4F534A} {
		out = binary.LittleEndian.AppendUint32(out, v)
	}
	out = append(out, text...)
	out = binary.LittleEndian.AppendUint32(out, uint32(len(g.bin)))
	out = binary.LittleEndian.AppendUint32(out, 0x004E4942)
	return append(out, g.bin...), nil
}
