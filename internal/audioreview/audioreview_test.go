package audioreview

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseTimeAndLoop(t *testing.T) {
	cases := []struct {
		in   string
		want float64
	}{
		{"0", 0},
		{"84.5", 84.5},
		{"1:18", 78},
		{"1:24.5", 84.5},
		{"0:02.86", 2.86},
		{"1:02:03.5", 3723.5},
	}
	for _, tc := range cases {
		got, err := ParseTime(tc.in)
		if err != nil {
			t.Fatalf("ParseTime(%q) err: %v", tc.in, err)
		}
		if math.Abs(got-tc.want) > 1e-6 {
			t.Fatalf("ParseTime(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}

	lp, err := ParseLoop("1:44..1:56")
	if err != nil {
		t.Fatalf("ParseLoop: %v", err)
	}
	if lp.Start != 104 || lp.End != 116 {
		t.Fatalf("ParseLoop = %+v, want 104..116", lp)
	}

	k, v, ok := SplitFirstKV("1:48=Guitar = returns")
	if !ok || k != "1:48" || v != "Guitar = returns" {
		t.Fatalf("SplitFirstKV = (%q, %q, %v)", k, v, ok)
	}
}

func TestRequestJSONFlexibleFormats(t *testing.T) {
	raw := `{
		"title": "Ferry Road",
		"project": "rusty-wandering",
		"groups": [
			{
				"id": "road",
				"origin": "1:18",
				"loop": "1:18..1:34",
				"marks": [{"at": "1:24", "label": "Handoff"}, {"at": 88.5, "label": "Answer"}],
				"takes": [{"id": "a", "file": "a.mp3"}]
			},
			{
				"id": "alt",
				"loop": {"start": 10, "end": 22.5},
				"takes": [{"id": "b", "file": "b.mp3", "origin": "0:02"}]
			}
		]
	}`
	var req RequestSpec
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if float64(*req.Groups[0].Origin) != 78 || req.Groups[0].Loop.Start != 78 || req.Groups[0].Loop.End != 94 {
		t.Fatalf("group 0 mismatch: %+v", req.Groups[0])
	}
	if float64(req.Groups[0].Marks[0].At) != 84 || float64(req.Groups[0].Marks[1].At) != 88.5 {
		t.Fatalf("marks mismatch: %+v", req.Groups[0].Marks)
	}
	if req.Groups[1].Loop.Start != 10 || req.Groups[1].Loop.End != 22.5 || float64(*req.Groups[1].Takes[0].Origin) != 2 {
		t.Fatalf("group 1 mismatch: %+v", req.Groups[1])
	}
}

func TestComputeMatchedGainsSharedHeadroom(t *testing.T) {
	takes := []ResolvedTake{
		{ID: "loud"},
		{ID: "quiet"},
	}
	info := []LoudnessInfo{
		{LUFS: -14.0, TruePeakDB: -1.5, Valid: true},
		{LUFS: -20.0, TruePeakDB: -4.0, Valid: true},
	}
	gains, warns := ComputeMatchedGains(takes, info)
	if len(warns) != 0 {
		t.Fatalf("unexpected warnings: %v", warns)
	}
	// Relative difference must match loudness difference (6.0 dB).
	if math.Abs((gains[1]-gains[0])-6.0) > 1e-6 {
		t.Fatalf("expected 6 dB relative trim, got %+v", gains)
	}
	// Neither take may exceed -1.0 dBTP after trim.
	for i := range takes {
		proj := info[i].TruePeakDB + gains[i]
		if proj > SharedPeakCeilingDBTP+1e-6 {
			t.Fatalf("take %d projected peak %.2f exceeds ceiling %.2f", i, proj, SharedPeakCeilingDBTP)
		}
	}
}

func TestParseEBUR128Summary(t *testing.T) {
	sample := `
[Parsed_ebur128_0 @ 0x1] t: 15.9 TARGET:-23 LUFS M: -19.0 S: -19.2 I: -19.2 LUFS
[Parsed_ebur128_0 @ 0x1] Summary:

  Integrated loudness:
    I:         -19.2 LUFS
    Threshold: -29.2 LUFS

  True peak:
    Peak:       -7.5 dBFS
`
	got := ParseEBUR128Summary(sample)
	if !got.Valid || got.LUFS != -19.2 || got.TruePeakDB != -7.5 {
		t.Fatalf("unexpected ParseEBUR128Summary: %+v", got)
	}
}

func TestResolvePlanAutoTranscodeDedupeAndWarnings(t *testing.T) {
	dir := t.TempDir()
	subA := filepath.Join(dir, "a")
	subB := filepath.Join(dir, "b")
	_ = os.MkdirAll(subA, 0o755)
	_ = os.MkdirAll(subB, 0o755)

	wavA := filepath.Join(subA, "guitar.wav")
	mp3B := filepath.Join(subB, "guitar.mp3")
	_ = os.WriteFile(wavA, []byte("RIFF-fake-wav"), 0o644)
	_ = os.WriteFile(mp3B, []byte("ID3-fake-mp3"), 0o644)

	transcodeCalls := 0
	origin := FlexSeconds(78)
	plan, err := ResolvePlan(RequestSpec{
		Title:   "Ferry Road",
		Project: "rusty-wandering",
		Groups: []GroupSpec{
			{
				ID:     "handoff",
				Levels: "match",
				Origin: &origin,
				Loop:   &LoopSpec{Start: 78, End: 94},
				Takes: []TakeSpec{
					{ID: "original", Label: "Original", File: "a/guitar.wav"},
					{ID: "shorter", Label: "Shorter", File: "b/guitar.mp3"},
				},
			},
			{
				ID: "reuse",
				Takes: []TakeSpec{
					// Reuses the exact same WAV file; should NOT be transcoded/uploaded twice.
					{ID: "ref", File: "a/guitar.wav"},
				},
			},
		},
	}, ResolveOptions{
		BaseDir: dir,
		TranscodeFn: func(src, dst string) error {
			transcodeCalls++
			return os.WriteFile(dst, []byte("transcoded-mp3"), 0o644)
		},
		ProbeFn: func(path string) (ProbeInfo, error) {
			if strings.Contains(filepath.Base(path), "original") {
				return ProbeInfo{Duration: 16.0, SampleRate: 48000, Channels: 2, Codec: "mp3"}, nil
			}
			return ProbeInfo{Duration: 12.0, SampleRate: 48000, Channels: 2, Codec: "mp3"}, nil
		},
		LoudnessFn: func(path string, startSec, durationSec float64) (LoudnessInfo, error) {
			if strings.Contains(filepath.Base(path), "original") {
				return LoudnessInfo{LUFS: -18.0, TruePeakDB: -3.0, Valid: true}, nil
			}
			return LoudnessInfo{LUFS: -21.0, TruePeakDB: -6.0, Valid: true}, nil
		},
	})
	if err != nil {
		t.Fatalf("ResolvePlan: %v", err)
	}
	defer plan.Cleanup()

	if transcodeCalls != 1 {
		t.Fatalf("expected 1 transcode call (deduplicated), got %d", transcodeCalls)
	}
	if len(plan.Uploads) != 2 {
		t.Fatalf("expected 2 unique uploads, got %d", len(plan.Uploads))
	}
	g0 := plan.Metadata.Groups[0]
	if g0.Takes[0].File != "handoff__original.mp3" || !g0.Takes[0].Transcoded {
		t.Fatalf("expected WAV auto-transcoded to handoff__original.mp3, got %+v", g0.Takes[0])
	}
	if g0.Takes[1].File != "handoff__shorter.mp3" || g0.Takes[1].Transcoded {
		t.Fatalf("expected MP3 passed through as handoff__shorter.mp3, got %+v", g0.Takes[1])
	}
	if plan.Metadata.Groups[1].Takes[0].File != "handoff__original.mp3" {
		t.Fatalf("expected reused file to reference same stored name, got %q", plan.Metadata.Groups[1].Takes[0].File)
	}
	if g0.CommonRange == nil || g0.CommonRange.Start != 78 || g0.CommonRange.End != 90 {
		t.Fatalf("expected commonRange 78..90, got %+v", g0.CommonRange)
	}
	if len(plan.Warnings) == 0 {
		t.Fatalf("expected warnings for unequal tail and loop exceeding common range")
	}
	// Verify relative matched loudness difference (+3 dB on quieter take)
	if math.Abs((g0.Takes[1].GainDB-g0.Takes[0].GainDB)-3.0) > 0.05 {
		t.Fatalf("expected ~3 dB gain diff, got %v vs %v", g0.Takes[0].GainDB, g0.Takes[1].GainDB)
	}
}
