package glb

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"
)

func pairOfPictures(t *testing.T, tailLen int) ([]byte, []byte) {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 8, 8))
	for i := range img.Pix {
		img.Pix[i] = 200
		if i%4 == 3 {
			img.Pix[i] = 255
		}
	}
	var pic bytes.Buffer
	if err := png.Encode(&pic, img); err != nil {
		t.Fatal(err)
	}
	tail := bytes.Repeat([]byte{7, 9, 11}, tailLen)
	bin := append([]byte{}, pic.Bytes()...)
	for len(bin)%4 != 0 {
		bin = append(bin, 0)
	}
	at := len(bin)
	bin = append(bin, tail...)
	return buildCustomDocGLB(t, map[string]any{
		"asset":       map[string]any{"version": "2.0", "extras": map[string]any{"x": 0.1234567890123}},
		"buffers":     []any{map[string]any{"byteLength": len(bin)}},
		"bufferViews": []any{map[string]any{"buffer": 0, "byteLength": pic.Len()}, map[string]any{"buffer": 0, "byteOffset": at, "byteLength": len(tail)}},
		"images":      []any{map[string]any{"name": "figure", "bufferView": 0, "mimeType": "image/png"}},
		"textures":    []any{map[string]any{"source": 0}, map[string]any{"source": 0}},
		"materials": []any{
			map[string]any{"pbrMetallicRoughness": map[string]any{"baseColorTexture": map[string]any{"index": 0}}},
			map[string]any{"pbrMetallicRoughness": map[string]any{"baseColorTexture": map[string]any{"index": 1}}},
			map[string]any{"name": "no paint"},
		},
	}, bin), tail
}

func TestRecodeImageKeepsEverythingElse(t *testing.T) {
	data, tail := pairOfPictures(t, 5)
	out, err := RecodeImage(data, "figure", func(raw []byte) ([]byte, string, error) {
		img, err := png.Decode(bytes.NewReader(raw))
		if err != nil {
			return nil, "", err
		}
		var b bytes.Buffer
		err = jpeg.Encode(&b, img, nil)
		return b.Bytes(), "image/jpeg", err
	})
	if err != nil {
		t.Fatal(err)
	}
	g, err := openGLB(out)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := g.view(1); err != nil || !bytes.Equal(got, tail) {
		t.Fatalf("the other view changed: %v %v", got, err)
	}
	if !bytes.Contains(out, []byte("0.1234567890123")) {
		t.Fatal("a number in the document lost digits")
	}
	paint, err := DecodePaint(out)
	if err != nil {
		t.Fatal(err)
	}
	if len(paint) != 1 {
		t.Fatalf("got %d pictures, want the shared one once", len(paint))
	}
	if c := paint[0].RGBA.NRGBAAt(3, 3); c != (color.NRGBA{R: 200, G: 200, B: 200, A: 255}) {
		t.Fatalf("picture came back as %v", c)
	}
}

func TestRecodeImageNeedsThePicture(t *testing.T) {
	data, _ := pairOfPictures(t, 1)
	if _, err := RecodeImage(data, "other", nil); err == nil {
		t.Fatal("expected an error for a picture that is not there")
	}
}

func TestDecodePaintRejectsBadFiles(t *testing.T) {
	for name, doc := range map[string]map[string]any{
		"view outside the file": {"images": []any{map[string]any{"bufferView": 0}}, "bufferViews": []any{map[string]any{"byteOffset": 4, "byteLength": 99999}}},
		"kept in another file":  {"images": []any{map[string]any{"uri": "skin.png"}}},
		"no such picture":       {},
	} {
		doc["asset"] = map[string]any{"version": "2.0"}
		doc["buffers"] = []any{map[string]any{"byteLength": 8}}
		doc["textures"] = []any{map[string]any{"source": 0}}
		doc["materials"] = []any{map[string]any{"pbrMetallicRoughness": map[string]any{"baseColorTexture": map[string]any{"index": 0}}}}
		if _, err := DecodePaint(buildCustomDocGLB(t, doc, make([]byte, 8))); err == nil {
			t.Errorf("%s: expected an error", name)
		}
	}
}
