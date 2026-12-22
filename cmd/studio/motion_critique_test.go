package main

import (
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
