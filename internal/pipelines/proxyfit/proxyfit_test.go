package proxyfit

import (
	"context"
	"math"
	"math/rand"
	"testing"
)

func rect(x0, y0, x1, y1 int) *Mask {
	m := &Mask{}
	for y := y0; y < y1; y++ {
		for x := x0; x < x1; x++ {
			m.Set(x, y)
		}
	}
	return m
}

// bruteOverlap counts mesh pixels p whose art pixel p + (dx, dy) is set.
func bruteOverlap(art, mesh *Mask, dx, dy int) int {
	n := 0
	for y := 0; y < Size; y++ {
		for x := 0; x < Size; x++ {
			if mesh.Get(x, y) && art.Get(x+dx, y+dy) {
				n++
			}
		}
	}
	return n
}

func TestShiftXMatchesPixelMoves(t *testing.T) {
	rng := rand.New(rand.NewSource(7))
	m := &Mask{}
	for i := 0; i < 4000; i++ {
		m.Set(rng.Intn(Size), rng.Intn(Size))
	}
	for _, dx := range []int{-130, -64, -17, -1, 0, 1, 14, 63, 64, 65, 200} {
		s := m.shiftX(dx)
		for i := 0; i < 3000; i++ {
			x, y := rng.Intn(Size), rng.Intn(Size)
			if s.Get(x, y) != m.Get(x-dx, y) {
				t.Fatalf("shiftX(%d): pixel (%d,%d) = %v, want %v", dx, x, y, s.Get(x, y), m.Get(x-dx, y))
			}
		}
	}
}

func TestBestIoUFindsTheOffset(t *testing.T) {
	mesh := rect(100, 120, 180, 300)
	art := rect(105, 117, 185, 297) // the same shape moved by (+5, -3)
	whole := func(int) int { return art.Count() }
	if got := bestIoU(art, mesh, 14, whole); got != 1 {
		t.Fatalf("bestIoU with a wide search = %v, want 1", got)
	}
	want := float64(bruteOverlap(art, mesh, 2, -2))
	want /= float64(mesh.Count()+art.Count()) - want
	if got := bestIoU(art, mesh, 2, whole); math.Abs(got-want) > 1e-12 {
		t.Fatalf("bestIoU with search 2 = %v, want %v (the nearest allowed offset)", got, want)
	}
}

func TestBestIoUMatchesBruteForceOnNoise(t *testing.T) {
	rng := rand.New(rand.NewSource(3))
	art, mesh := &Mask{}, &Mask{}
	for i := 0; i < 20000; i++ {
		art.Set(rng.Intn(Size), rng.Intn(Size))
		mesh.Set(rng.Intn(Size), rng.Intn(Size))
	}
	best := 0.0
	for dx := -2; dx <= 2; dx++ {
		for dy := -2; dy <= 2; dy++ {
			inter := float64(bruteOverlap(art, mesh, dx, dy))
			best = max(best, inter/(float64(mesh.Count()+art.Count())-inter))
		}
	}
	if got := bestIoU(art, mesh, 2, func(int) int { return art.Count() }); math.Abs(got-best) > 1e-12 {
		t.Fatalf("bestIoU = %v, brute force = %v", got, best)
	}
}

func TestDilateGrowsByFourNeighbourDistance(t *testing.T) {
	m := &Mask{}
	m.Set(200, 200)
	d := m.Dilate(3)
	if got, want := d.Count(), 25; got != want { // a diamond of radius 3
		t.Fatalf("dilated single pixel has %d pixels, want %d", got, want)
	}
	if !d.Get(203, 200) || !d.Get(200, 197) || d.Get(202, 202) {
		t.Fatal("dilation is not a radius-3 diamond")
	}
}

var (
	frontCam = Camera{Right: [3]float64{1, 0, 0}, Up: [3]float64{0, 1, 0}, Location: [3]float64{0, 1, 5}, OrthoScale: 2}
	sideCam  = Camera{Right: [3]float64{0, 0, -1}, Up: [3]float64{0, 1, 0}, Location: [3]float64{5, 1, 0}, OrthoScale: 2}
)

// box returns a closed box centred on x = z = 0 standing on y = y0.
func box(halfW, halfD, y0, y1 float64) ([]float32, []uint32) {
	var pos []float32
	for _, y := range []float64{y0, y1} {
		for _, c := range [][2]float64{{-1, -1}, {1, -1}, {1, 1}, {-1, 1}} {
			pos = append(pos, float32(c[0]*halfW), float32(y), float32(c[1]*halfD))
		}
	}
	idx := []uint32{
		0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, // bottom, top
		0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2,
		2, 6, 7, 2, 7, 3, 3, 7, 4, 3, 4, 0,
	}
	return pos, idx
}

func TestSilhouetteOfABox(t *testing.T) {
	pos, idx := box(0.25, 0.1, 0.5, 1.5) // 0.5 m x 1 m seen from the front at 192 px per metre
	front := Silhouette(pos, idx, &frontCam, nil)
	if got, want := front.Count(), 96*192; got != want {
		t.Fatalf("front silhouette has %d pixels, want %d", got, want)
	}
	side := Silhouette(pos, idx, &sideCam, nil)
	if got, want := side.Count(), 38*192; math.Abs(float64(got-want)) > 2*192 {
		t.Fatalf("side silhouette has %d pixels, want about %d", got, want)
	}
	keep := make([]bool, len(idx)/3)
	if got := Silhouette(pos, idx, &frontCam, keep).Count(); got != 0 {
		t.Fatalf("silhouette with every triangle dropped has %d pixels", got)
	}
}

// figure builds a two-box stand-in for a body: legs whose width follows "legs" and a torso whose
// width follows "torso". Both sliders run 0..1.
func figure(v map[string]float64) ([]float32, []uint32) {
	lp, li := box(0.10+0.20*v["legs"], 0.12, 0.1, 0.9)
	tp, ti := box(0.15+0.20*v["torso"], 0.12, 0.9, 1.7)
	for _, i := range ti {
		li = append(li, i+8)
	}
	return append(lp, tp...), li
}

func TestFitRecoversSliders(t *testing.T) {
	target := map[string]float64{"legs": 0.8, "torso": 0.3}
	tp, ti := figure(target)
	scorer := &Scorer{}
	for _, cam := range []Camera{frontCam, sideCam} {
		art := Silhouette(tp, ti, &cam, nil)
		_, hip := cam.project(0, 0.9, 0)
		scorer.Views = append(scorer.Views, NewView(cam, art, &Mask{}, 20, int(math.Ceil(hip))))
	}
	eval := func(_ context.Context, v map[string]float64) (Terms, Overlap, error) {
		p, i := figure(v)
		terms, overlap := scorer.Score(p, i)
		return terms, overlap, nil
	}
	opts := DefaultOptions()
	opts.Groups = []Group{{Name: "body", Sliders: []string{"legs", "torso", "not.a.slider"}}}
	start := map[string]float64{"legs": 0.5, "torso": 0.5}
	ranges := map[string]Range{"legs": {0, 1}, "torso": {0, 1}}
	res, err := Fit(context.Background(), eval, start, ranges, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range target {
		if got := res.Fitted[id]; math.Abs(got-want) > 0.05+1e-9 {
			t.Errorf("%s fitted to %.3f, want %.3f within one fine step", id, got, want)
		}
	}
	if len(res.Changed) != 2 {
		t.Errorf("changed = %+v, want both sliders", res.Changed)
	}
	if len(res.Skipped) != 1 || res.Skipped[0] != "not.a.slider" {
		t.Errorf("skipped = %v, want the unknown slider reported", res.Skipped)
	}
	if res.OverlapAfter.IoU <= res.OverlapBefore.IoU || res.OverlapAfter.IoU < 0.95 {
		t.Errorf("unshifted IoU %.3f -> %.3f, want a clear improvement", res.OverlapBefore.IoU, res.OverlapAfter.IoU)
	}
	if start["legs"] != 0.5 {
		t.Error("Fit modified the caller's start map")
	}
}

func TestFitLeavesAGoodFitAlone(t *testing.T) {
	target := map[string]float64{"legs": 0.5, "torso": 0.5}
	tp, ti := figure(target)
	art := Silhouette(tp, ti, &frontCam, nil)
	scorer := &Scorer{Views: []*View{NewView(frontCam, art, &Mask{}, 20, 211)}}
	eval := func(_ context.Context, v map[string]float64) (Terms, Overlap, error) {
		p, i := figure(v)
		terms, overlap := scorer.Score(p, i)
		return terms, overlap, nil
	}
	opts := DefaultOptions()
	opts.Groups = []Group{{Name: "body", Sliders: []string{"legs", "torso"}}}
	res, err := Fit(context.Background(), eval, target, map[string]Range{"legs": {0, 1}, "torso": {0, 1}}, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Changed) != 0 {
		t.Fatalf("a proxy that already matches was changed: %+v", res.Changed)
	}
}

func TestArmZoneIsKeptOutOfBodyTerms(t *testing.T) {
	body := rect(150, 100, 230, 300)
	arm := rect(240, 120, 300, 140)
	art := body.Or(arm)
	zone := arm.Dilate(6)
	v := NewView(frontCam, art, zone, 150, 220)
	// A proxy with the same body and no arm at all still scores a perfect figure, and a poor arm term.
	terms := v.Score(body)
	if terms.Figure != 1 || terms.Torso != 1 || terms.Legs != 1 {
		t.Fatalf("body terms should ignore the arm zone, got %+v", terms)
	}
	if terms.Arms != 0 {
		t.Fatalf("arm term = %v, want 0 with no proxy arm", terms.Arms)
	}
	if got := v.Unshifted(body); got.ArtOffMesh <= 0 || got.MeshWithoutArt != 0 {
		t.Fatalf("unshifted overlap should count the missing arm, got %+v", got)
	}
}

func TestStanceAnglesTravelInThePoseNotTheParams(t *testing.T) {
	r := &recipe{preset: "p", quality: "medium", surface: "styled", pose: "portrait", params: map[string]any{"body.fat": 0.2}}
	req := r.rpcParams(map[string]float64{"body.fat": 0.4, "pose.arms": -8})
	params := req["params"].(map[string]any)
	if _, ok := params["pose.arms"]; ok {
		t.Fatal("a stance angle was sent as a slider")
	}
	if params["body.fat"] != 0.4 {
		t.Fatalf("body.fat = %v, want 0.4", params["body.fat"])
	}
	spec, ok := req["pose"].(map[string]any)
	if !ok {
		t.Fatalf("pose = %#v, want a spec built on the portrait stance", req["pose"])
	}
	if got := spec["portrait"].(map[string]any)["arms"]; got != -8.0 {
		t.Fatalf("portrait.arms = %v, want -8", got)
	}
	if got := r.rpcParams(map[string]float64{"body.fat": 0.4})["pose"]; got != "portrait" {
		t.Fatalf("pose = %#v with no stance angle fitted, want it left as the recipe wrote it", got)
	}
}

func TestStanceAnglesKeepTheRestOfACustomPose(t *testing.T) {
	custom := map[string]any{
		"name":     "Custom",
		"portrait": map[string]any{"legs": 6.0, "arms": -2.0},
		"handCurl": map[string]any{"L": 0.5},
	}
	r := &recipe{pose: custom, params: map[string]any{}}
	spec := r.poseWith(map[string]float64{"pose.arms": -9}).(map[string]any)
	portrait := spec["portrait"].(map[string]any)
	if portrait["arms"] != -9.0 || portrait["legs"] != 6.0 {
		t.Fatalf("portrait = %v, want arms -9 with legs 6 kept", portrait)
	}
	if spec["name"] != "Custom" || spec["handCurl"] == nil {
		t.Fatalf("spec = %v, want name and handCurl kept", spec)
	}
	if got := custom["portrait"].(map[string]any)["arms"]; got != -2.0 {
		t.Fatalf("the recipe's own pose was modified: arms = %v", got)
	}
}

func TestAbsorbWritesSlidersToParamsAndAnglesToPose(t *testing.T) {
	r := &recipe{pose: "portrait", params: map[string]any{"body.gender": 0.9}, raw: map[string]any{"pose": "portrait", "quality": "medium"}}
	r.absorb([]Change{{ID: "body.armGirth", Start: 1, Fitted: 1.06}})
	if r.raw["pose"] != "portrait" {
		t.Fatalf("pose = %#v after a fit that moved no angle, want it untouched", r.raw["pose"])
	}
	r.absorb([]Change{{ID: "pose.forearms", Start: 0, Fitted: 4.5}})
	params := r.raw["params"].(map[string]any)
	if params["body.armGirth"] != 1.06 || params["body.gender"] != 0.9 {
		t.Fatalf("params = %v, want the fitted slider beside the existing ones", params)
	}
	if _, ok := params["pose.forearms"]; ok {
		t.Fatal("a stance angle was written into params")
	}
	portrait := r.raw["pose"].(map[string]any)["portrait"].(map[string]any)
	if portrait["forearms"] != 4.5 {
		t.Fatalf("portrait.forearms = %v, want 4.5", portrait["forearms"])
	}
	if r.raw["quality"] != "medium" {
		t.Fatal("unrelated recipe fields were lost")
	}
}
