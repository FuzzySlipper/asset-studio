package skinbase

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestPaintRequestDefaults(t *testing.T) {
	rec := &recipe{Preset: "mpfb-merc", Params: map[string]any{"body.muscle": 0.6}}
	method, p, err := request(Config{AssetDir: "/a", Seed: 7}, rec, 0)
	if err != nil {
		t.Fatal(err)
	}
	if method != "parahuman.skin_paint" {
		t.Fatalf("method = %q", method)
	}
	if p["size"] != 2048 || p["underwear"] != "briefs" || p["seed"] != 7 {
		t.Errorf("defaults: size=%v underwear=%v seed=%v", p["size"], p["underwear"], p["seed"])
	}
	if p["out"] != filepath.Join("/a", BaseFile) || p["parts"] != filepath.Join("/a", PartsFile) {
		t.Errorf("paths: out=%v parts=%v", p["out"], p["parts"])
	}
	for _, absent := range []string{"art", "blendedOut", "lines", "style"} {
		if _, ok := p[absent]; ok {
			t.Errorf("%s should not be sent without art, a line set or a style", absent)
		}
	}
}

func TestPaintMatchesTheArtTextureAndKeepsItsHead(t *testing.T) {
	rec := &recipe{Preset: "mpfb-merc", Params: map[string]any{}}
	_, p, err := request(Config{AssetDir: "/a"}, rec, 1024)
	if err != nil {
		t.Fatal(err)
	}
	if p["size"] != 1024 {
		t.Errorf("size = %v, want the art's 1024", p["size"])
	}
	if p["art"] != filepath.Join("/a", ArtFile) || p["blendedOut"] != filepath.Join("/a", BlendedFile) {
		t.Errorf("art blend not requested: art=%v blendedOut=%v", p["art"], p["blendedOut"])
	}
}

func TestAnExplicitSizeThatDiffersFromTheArtSkipsTheBlend(t *testing.T) {
	_, p, err := request(Config{AssetDir: "/a", Size: 4096}, &recipe{Params: map[string]any{}}, 2048)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := p["blendedOut"]; ok {
		t.Error("a 4096 skin cannot be blended with 2048 art")
	}
	if p["art"] != filepath.Join("/a", ArtFile) {
		t.Error("the art still gives the skin its tone when it cannot be blended")
	}
}

func TestToneSourceIsPassedThroughAndChecked(t *testing.T) {
	_, p, err := request(Config{AssetDir: "/a", Tone: "style"}, &recipe{Params: map[string]any{}}, 2048)
	if err != nil {
		t.Fatal(err)
	}
	if p["tone"] != "style" {
		t.Errorf("tone = %v, want style", p["tone"])
	}
	if _, p, _ := request(Config{AssetDir: "/a"}, &recipe{Params: map[string]any{}}, 2048); p["tone"] != nil {
		t.Errorf("tone should be left to the worker's default, got %v", p["tone"])
	}
	if _, _, err := request(Config{AssetDir: "/a", Tone: "moonlight"}, &recipe{Params: map[string]any{}}, 0); err == nil {
		t.Error("want an error for an unknown tone source")
	}
}

func TestLiftLinesNeedsBakedArt(t *testing.T) {
	rec := &recipe{Preset: "mpfb-merc", Params: map[string]any{}}
	if _, _, err := request(Config{AssetDir: "/a", LiftLines: "/p/skin-lines.aspack"}, rec, 0); err == nil || !strings.Contains(err.Error(), "vdtm-texture") {
		t.Errorf("want an error that names vdtm-texture, got %v", err)
	}
	method, p, err := request(Config{AssetDir: "/a", LiftLines: "/p/skin-lines.aspack"}, rec, 2048)
	if err != nil {
		t.Fatal(err)
	}
	if method != "parahuman.skin_lines" || p["out"] != "/p/skin-lines.aspack" || p["art"] != filepath.Join("/a", ArtFile) {
		t.Errorf("lift request: method=%q out=%v art=%v", method, p["out"], p["art"])
	}
}

func TestUnknownUnderwearIsRefused(t *testing.T) {
	if _, _, err := request(Config{AssetDir: "/a", Underwear: "kilt"}, &recipe{Params: map[string]any{}}, 0); err == nil {
		t.Error("want an error for an unknown underwear rule")
	}
}
