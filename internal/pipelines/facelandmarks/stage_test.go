package facelandmarks

import (
	"image"
	"image/color"
	"reflect"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/providers/comfy"
)

func TestPromptsForYaw(t *testing.T) {
	face := []string{"eyes", "eyebrows", "nose", "mouth", "ears"}
	for _, tc := range []struct {
		yaw  float64
		want []string
	}{
		{0, face},
		{90, face},
		{-90, face},
		{270, face},
		{345, face},
		{105, []string{"ears"}},
		{135, []string{"ears"}},
		{225, []string{"ears"}},
		{150, nil},
		{180, nil},
		{210, nil},
	} {
		if got := PromptsForYaw(tc.yaw); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("PromptsForYaw(%v) = %v, want %v", tc.yaw, got, tc.want)
		}
	}
}

func TestPromptsForYawCoversBankLikeTheRanger(t *testing.T) {
	// A 24-view bank at 15 degree steps: 13 views see the face, 19 see an ear (as in the vdtm-texture playbook).
	face, ears := 0, 0
	for vi := 0; vi < 24; vi++ {
		p := PromptsForYaw(float64(vi * 15))
		if len(p) == 5 {
			face++
		}
		if len(p) > 0 {
			ears++
		}
	}
	if face != 13 || ears != 19 {
		t.Fatalf("face views %d, ear views %d; want 13 and 19", face, ears)
	}
}

func TestMaskName(t *testing.T) {
	for in, want := range map[string]string{
		"v000_eyes_00001_.png":     "v000_eyes",
		"v012_eyebrows_00003_.png": "v012_eyebrows",
		"v001_ears.png":            "v001_ears",
	} {
		if got := MaskName(in); got != want {
			t.Errorf("MaskName(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestCropHeadFlattensOverGreyAndScales(t *testing.T) {
	view := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			if x < 32 {
				view.SetNRGBA(x, y, color.NRGBA{200, 10, 10, 255}) // opaque red on the left
			} // transparent on the right
		}
	}
	c := CropHead(view, [4]int{16, 16, 48, 48}, 64)
	if c.Bounds().Dx() != 64 || c.Bounds().Dy() != 64 {
		t.Fatalf("crop size %v", c.Bounds())
	}
	if got := c.NRGBAAt(4, 32); got != (color.NRGBA{200, 10, 10, 255}) {
		t.Errorf("left of the crop = %v, want the opaque red", got)
	}
	if got := c.NRGBAAt(60, 32); got != (color.NRGBA{128, 128, 128, 255}) {
		t.Errorf("right of the crop = %v, want mid grey under transparency", got)
	}
}

func TestBuildSAM3MasksGraph(t *testing.T) {
	g := comfy.BuildSAM3MasksGraph([]comfy.SAM3Job{
		{Key: "v000", Image: "a.png", Prompts: []string{"eyes", "ears"}},
		{Key: "v008", Image: "b.png", Prompts: []string{"ears"}},
	}, "landmarks/x", 0.3)
	// checkpoint + 2 prompt encodes + 2 loads + 3 x (detect, mask->image, save)
	if len(g) != 1+2+2+9 {
		t.Fatalf("graph has %d nodes", len(g))
	}
	save := g["save_v008_ears"].(map[string]any)["inputs"].(map[string]any)
	if save["filename_prefix"] != "landmarks/x/v008_ears" {
		t.Errorf("save prefix %v", save["filename_prefix"])
	}
	det := g["det_v000_eyes"].(map[string]any)["inputs"].(map[string]any)
	if !reflect.DeepEqual(det["conditioning"], []any{"txt_eyes", 0}) || !reflect.DeepEqual(det["image"], []any{"load_v000", 0}) {
		t.Errorf("detect wiring %v", det)
	}
}
