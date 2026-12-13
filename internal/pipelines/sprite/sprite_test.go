package sprite

import (
	"context"
	"encoding/json"
	"image"
	"image/color"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/pipeline"
)

// makeGridSheet renders a transparent cols x rows PNG sheet where each cell has a distinct colored figure
// box occupying heightFrac of the cell height so we can verify grid splitting, floor baseline, and scaling.
func makeGridSheet(cellW, cellH, cols, rows int, heightFrac float64) *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, cellW*cols, cellH*rows))
	for r := 0; r < rows; r++ {
		for c := 0; c < cols; c++ {
			figH := int(math.Round(float64(cellH) * heightFrac))
			figW := cellW / 3
			if figW < 8 {
				figW = 8
			}
			// Slightly vary vertical offset per cell to prove align normalizes the floor baseline!
			yShift := (r*5 + c*3) % 12
			x0 := c*cellW + (cellW-figW)/2 + ((c - cols/2) * 2)
			y1 := r*cellH + cellH - 6 - yShift
			y0 := y1 - figH
			if y0 < r*cellH+2 {
				y0 = r*cellH + 2
			}
			col := color.NRGBA{
				R: uint8(80 + r*40),
				G: uint8(90 + c*35),
				B: 160,
				A: 255,
			}
			for y := y0; y < y1; y++ {
				for x := x0; x < x0+figW; x++ {
					img.SetNRGBA(x, y, col)
				}
			}
		}
	}
	return img
}

func TestCharacterSpriteEndToEnd(t *testing.T) {
	ws := t.TempDir()
	conceptSrc := filepath.Join(ws, "concept_pick.png")
	if err := imgops.WritePNG(conceptSrc, makeGridSheet(64, 64, 1, 1, 0.8)); err != nil {
		t.Fatalf("write concept: %v", err)
	}

	charDir := filepath.Join(ws, "guard_01")
	spec, m, err := Init(charDir, InitOptions{
		Name:         "City Guard",
		ConceptPath:  conceptSrc,
		Style:        "amiga-retro",
		Prompt:       "armored city guard holding halberd",
		WorldHeightM: 1.80,
		Ortho3DReady: true,
		PosesCSV:     "stand_ready:2x2:1.0,walk:4x4:1.0,crouch_aim:2x2:0.68",
	})
	if err != nil {
		t.Fatalf("Init failed: %v", err)
	}
	if m.Kind != pipeline.KindCharacterSprite {
		t.Fatalf("expected kind %s, got %s", pipeline.KindCharacterSprite, m.Kind)
	}
	if len(spec.Poses) != 3 {
		t.Fatalf("expected 3 poses, got %d", len(spec.Poses))
	}
	if spec.Poses[1].ParentPose != "stand_ready" || spec.Poses[2].ParentPose != "stand_ready" {
		t.Fatalf("expected secondary poses to chain from stand_ready, got %+v", spec.Poses)
	}

	// Write synthetic 2x2 / 4x4 transparent sheets to sprites/poses/
	if err := imgops.WritePNG(filepath.Join(charDir, "sprites", "poses", "stand_ready.png"), makeGridSheet(64, 64, 2, 2, 0.80)); err != nil {
		t.Fatal(err)
	}
	if err := imgops.WritePNG(filepath.Join(charDir, "sprites", "poses", "walk.png"), makeGridSheet(64, 64, 4, 4, 0.78)); err != nil {
		t.Fatal(err)
	}
	if err := imgops.WritePNG(filepath.Join(charDir, "sprites", "poses", "crouch_aim.png"), makeGridSheet(64, 64, 2, 2, 0.55)); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()

	// Stage 1: sprite-poses (adopt existing sheets)
	posesRes, err := RunPoses(ctx, charDir, PosesOptions{Provider: "adopt"}, nil)
	if err != nil {
		t.Fatalf("RunPoses(adopt) failed: %v", err)
	}
	if posesRes["pose_sheets"] != 3 {
		t.Fatalf("expected pose_sheets=3, got %v", posesRes["pose_sheets"])
	}

	// Stage 2: sprite-align (split, normalize height & floor baseline, contact sheet)
	alignRes, err := RunAlign(ctx, charDir, AlignOptions{
		FrameSize: 128,
		FPS:       6,
		CutoutTol: 18,
		NoVideo:   true,
	}, nil)
	if err != nil {
		t.Fatalf("RunAlign failed: %v", err)
	}
	// Total frames: 4 (stand_ready) + 16 (walk) + 4 (crouch_aim) = 24
	if alignRes["frame_count"] != 24 {
		t.Fatalf("expected 24 aligned frames, got %v", alignRes["frame_count"])
	}

	// Verify shared baseline and crouch height ratio in alignment_audit.json
	rawAudit, err := os.ReadFile(filepath.Join(charDir, "sprites", "aligned", "alignment_audit.json"))
	if err != nil {
		t.Fatalf("read alignment_audit.json: %v", err)
	}
	var audit AlignmentAudit
	if err := json.Unmarshal(rawAudit, &audit); err != nil {
		t.Fatalf("parse alignment_audit.json: %v", err)
	}
	if len(audit.Frames) != 24 {
		t.Fatalf("expected 24 audit frames, got %d", len(audit.Frames))
	}
	var standH, crouchH int
	baseY := -1
	for _, fr := range audit.Frames {
		if fr.Empty {
			t.Fatalf("unexpected empty aligned frame: %+v", fr)
		}
		if baseY < 0 {
			baseY = fr.BaselineY
		} else if fr.BaselineY != baseY {
			t.Fatalf("baseline mismatch for %s v%d f%d: got %d want %d", fr.PoseID, fr.ViewIndex, fr.FrameIndex, fr.BaselineY, baseY)
		}
		if fr.PoseID == "stand_ready" && standH == 0 {
			standH = fr.AlignedH
		}
		if fr.PoseID == "crouch_aim" && crouchH == 0 {
			crouchH = fr.AlignedH
		}
	}
	ratio := float64(crouchH) / float64(standH)
	if ratio < 0.62 || ratio > 0.74 {
		t.Fatalf("expected crouch_aim/stand_ready height ratio ~0.68, got %.3f (crouch=%d stand=%d)", ratio, crouchH, standH)
	}

	// Stage 3: sprite-export (tight-union runtime atlas in frame = pose * views + view order)
	expRes, err := RunExport(ctx, charDir, ExportOptions{
		CellSize: 96,
		Padding:  2,
	}, nil)
	if err != nil {
		t.Fatalf("RunExport failed: %v", err)
	}
	if expRes["frame_count"] != 24 {
		t.Fatalf("expected 24 exported frames, got %v", expRes["frame_count"])
	}

	metaPath := filepath.Join(charDir, "sprites", "export", "guard_01_sprite.json")
	rawMeta, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatalf("read exported sprite JSON: %v", err)
	}
	var rt RuntimeSpriteManifest
	if err := json.Unmarshal(rawMeta, &rt); err != nil {
		t.Fatalf("parse exported sprite JSON: %v", err)
	}
	if rt.FigureKind != "directional_stills" {
		t.Fatalf("expected figure_kind directional_stills, got %q", rt.FigureKind)
	}
	if rt.FrameFormula != "pose * views + view" {
		t.Fatalf("unexpected frame_formula %q", rt.FrameFormula)
	}
	if math.Abs(rt.HeightM-1.80) > 1e-6 {
		t.Fatalf("expected height_m 1.80, got %v", rt.HeightM)
	}
	if rt.Pivot != [2]float64{0.5, 1.0} {
		t.Fatalf("expected pivot [0.5, 1.0], got %v", rt.Pivot)
	}
	if len(rt.Animations) != 3 {
		t.Fatalf("expected 3 animations, got %d", len(rt.Animations))
	}
	if rt.Animations[0].StartPose != 0 || rt.Animations[0].Frames != 1 ||
		rt.Animations[1].StartPose != 1 || rt.Animations[1].Frames != 4 ||
		rt.Animations[2].StartPose != 5 || rt.Animations[2].Frames != 1 {
		t.Fatalf("unexpected animation pose offsets: %+v", rt.Animations)
	}
	if len(rt.Frames) != 24 {
		t.Fatalf("expected 24 runtime frames, got %d", len(rt.Frames))
	}
	for i, f := range rt.Frames {
		wantIdx := f.PoseIndex*rt.ViewCount + f.ViewIndex
		if f.Index != i || f.Index != wantIdx {
			t.Fatalf("frame %d broke pose*views+view invariant: %+v", i, f)
		}
	}

	atlasImg, err := imgops.ReadPNG(filepath.Join(charDir, "sprites", "export", "guard_01_atlas.png"))
	if err != nil {
		t.Fatalf("read packed atlas PNG: %v", err)
	}
	if atlasImg.Bounds().Dx() != rt.AtlasWidth || atlasImg.Bounds().Dy() != rt.AtlasHeight {
		t.Fatalf("atlas PNG dims %dx%d != manifest %dx%d", atlasImg.Bounds().Dx(), atlasImg.Bounds().Dy(), rt.AtlasWidth, rt.AtlasHeight)
	}

	// Verify pipeline.Adopt marks all 5 stages done on TrackSprite
	adopted, err := pipeline.Adopt(charDir)
	if err != nil {
		t.Fatalf("pipeline.Adopt failed: %v", err)
	}
	if adopted.Kind != pipeline.KindCharacterSprite {
		t.Fatalf("expected adopted kind %s, got %s", pipeline.KindCharacterSprite, adopted.Kind)
	}
	for _, stID := range []string{"concept", "reference", "sprite-poses", "sprite-align", "sprite-export"} {
		st := adopted.Stages[stID]
		if st == nil || st.Status != pipeline.StatusDone {
			t.Fatalf("expected stage %s done after full run, got %+v", stID, st)
		}
	}
}

func TestBuildPosePromptAndArgParsers(t *testing.T) {
	spec := &SpriteSpec{
		Name:         "Scout",
		Views:        DefaultViews,
		Ortho3DReady: true,
		StylePrompt:  "16-bit Amiga dark fantasy",
	}
	p := BuildPosePrompt(spec, PoseSpec{ID: "walk", Label: "Walk Cycle", Layout: "4x4", Prompt: "brisk stride"})
	for _, want := range []string{"4x4", "0-degree orthographic", "true handedness", "Amiga dark fantasy", "brisk stride"} {
		if !strings.Contains(p, want) {
			t.Fatalf("prompt missing %q: %s", want, p)
		}
	}

	po := ParsePosesArgs(nil, []string{"--pose", "walk", "--layout=4x4", "--provider", "adopt", "--previous-interaction-id", "int-123", "--force"})
	if po.PoseID != "walk" || po.Layout != "4x4" || po.Provider != "adopt" || po.PreviousInteractionID != "int-123" || !po.Force {
		t.Fatalf("unexpected PosesOptions: %+v", po)
	}
	ao := ParseAlignArgs(nil, []string{"--height-m", "1.9", "--frame-size=256", "--fps", "8", "--no-video"})
	if ao.WorldHeightM != 1.9 || ao.FrameSize != 256 || ao.FPS != 8 || !ao.NoVideo {
		t.Fatalf("unexpected AlignOptions: %+v", ao)
	}
	eo := ParseExportArgs(nil, []string{"--cell-size", "128", "--padding=4", "--cols", "4", "--out-name", "scout"})
	if eo.CellSize != 128 || eo.Padding != 4 || eo.Cols != 4 || eo.OutName != "scout" {
		t.Fatalf("unexpected ExportOptions: %+v", eo)
	}
}

func TestBuildGeminiImageArgsAndParseInteractionID(t *testing.T) {
	// With --input: includes --input-resolution high and never uses deprecated --json
	withInput := buildGeminiImageArgs("gemini-nano-banana-3", "/tmp/out.png", "2K", []string{"/tmp/source.png"}, "v1_prev", "sprite sheet")
	joined := strings.Join(withInput, " ")
	for _, want := range []string{
		"--output-format json",
		"--aspect-ratio 1:1",
		"--background transparent",
		"--output-mime-type image/png",
		"--thinking-level high",
		"--input-resolution high",
		"--input /tmp/source.png",
		"--image-size 2K",
		"--previous-interaction-id v1_prev",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected %q in args: %v", want, withInput)
		}
	}
	for _, tok := range withInput {
		if tok == "--json" {
			t.Fatalf("deprecated --json flag must not be passed: %v", withInput)
		}
	}

	// Without --input: omits --input-resolution (gemini-api rejects --input-resolution without --input)
	noInput := buildGeminiImageArgs("gemini-nano-banana-3", "/tmp/out.png", "2K", nil, "", "sprite sheet")
	if strings.Contains(strings.Join(noInput, " "), "--input-resolution") {
		t.Fatalf("must not pass --input-resolution when no --input is supplied: %v", noInput)
	}

	// Parse interaction/response IDs from gemini-api --output-format json envelopes
	cases := []struct {
		raw  string
		want string
	}{
		{`{"response_id":"v1_abc123","path":"/tmp/out.png"}`, "v1_abc123"},
		{`{"interaction_id":"v1_xyz789"}`, "v1_xyz789"},
		{`{"data":{"response_id":"v1_nested"}}`, "v1_nested"},
		{`not json`, ""},
	}
	for _, tc := range cases {
		if got := parseGeminiInteractionID([]byte(tc.raw)); got != tc.want {
			t.Fatalf("parseGeminiInteractionID(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}
