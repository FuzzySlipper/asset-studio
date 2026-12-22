package main

import (
	"math"
	"reflect"
	"strings"
	"testing"
)

func TestCritiqueMomentsHeldClipNeedsOneFrame(t *testing.T) {
	if got := critiqueMoments("FPS_Pistol_Idle", 2, 0, 0); !reflect.DeepEqual(got, []float64{0}) {
		t.Fatalf("idle moments = %v", got)
	}
}

func TestCritiqueMomentsAttackCoversReadyStrikeAndRecovery(t *testing.T) {
	for _, tc := range []struct {
		name                      string
		duration, strike, recover float64
	}{
		{"marked swing", 0.6, 0.2, 0.4},
		{"FPS_Sword_Slash", 0.6, 0, 0},
	} {
		got := critiqueMoments(tc.name, tc.duration, tc.strike, tc.recover)
		if len(got) != 4 || got[0] != 0 {
			t.Fatalf("%s: moments = %v", tc.name, got)
		}
		for i := 1; i < len(got); i++ {
			if got[i] <= got[i-1] || got[i] >= tc.duration {
				t.Fatalf("%s: moments out of order or range: %v", tc.name, got)
			}
		}
		if tc.strike > 0 && got[2] != tc.strike {
			t.Fatalf("%s: strike frame missing from %v", tc.name, got)
		}
	}
}

// The critic must not be told what to look for or how the frames were made.
func TestCritiquePromptIsUnprimed(t *testing.T) {
	for _, word := range []string{"changed", "grip", "clip", "studio", "animation", "scale"} {
		if strings.Contains(strings.ToLower(critiquePrompt), word) {
			t.Errorf("critique prompt primes the critic with %q", word)
		}
	}
}

// A body tilted about a point looks the same as a still body seen by the moved and tilted camera.
func TestApplyClipOffsetTiltsTheBody(t *testing.T) {
	about, move, point := [3]float64{0.2, -0.25, -0.1}, [3]float64{0.03, -0.04, -0.08}, [3]float64{0.1, -0.3, 0.6}
	c := &fpsContextFile{
		ClipOffsets: map[string][3]float64{"FPS_Rifle_": move, "FPS_Rifle_Ads": {}},
		ClipTilts:   map[string]fpsClipTilt{"FPS_Rifle_": {PitchDeg: -12, About: about}, "FPS_Rifle_Ads": {}},
	}
	aimed := *c
	aimed.applyClipOffset("FPS_Rifle_Ads")
	if _, tilted := aimed.Camera["pitchDeg"]; tilted {
		t.Error("the aimed clip is tilted")
	}
	c.Camera = nil
	c.applyClipOffset("FPS_Rifle_Idle")

	sin, cos := math.Sincos(-12 * math.Pi / 180)
	u, f := point[1]-about[1], point[2]-about[2]
	wantUp, wantForward := u*cos+f*sin+about[1]+move[1], -u*sin+f*cos+about[2]+move[2]
	offset := c.Camera["fpsOffset"].([]any)
	camSin, camCos := math.Sincos(c.Camera["pitchDeg"].(float64) * math.Pi / 180)
	u, f = point[1]+offset[1].(float64), point[2]+offset[2].(float64)
	gotUp, gotForward := u*camCos-f*camSin, u*camSin+f*camCos
	if math.Abs(gotUp-wantUp) > 1e-9 || math.Abs(gotForward-wantForward) > 1e-9 {
		t.Errorf("point seen at up %f, forward %f; want %f, %f", gotUp, gotForward, wantUp, wantForward)
	}
}

func TestApplyClipOffsetUsesLongestPrefix(t *testing.T) {
	ctx := func() *fpsContextFile {
		return &fpsContextFile{
			Camera:      map[string]any{"fpsOffset": []any{1.0, 2.0, 3.0}},
			ClipOffsets: map[string][3]float64{"FPS_": {10, 0, 0}, "FPS_Pistol_": {0, 0.5, 0}},
		}
	}
	for clip, want := range map[string][]any{
		"fps_pistol_fire": {1.0, 2.5, 3.0},
		"FPS_Sword_Slash": {11.0, 2.0, 3.0},
		"Walk":            {1.0, 2.0, 3.0},
	} {
		c := ctx()
		c.applyClipOffset(clip)
		if got := c.Camera["fpsOffset"]; !reflect.DeepEqual(got, want) {
			t.Errorf("%s: fpsOffset = %v, want %v", clip, got, want)
		}
	}
}
