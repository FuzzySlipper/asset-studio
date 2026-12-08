package pipeline

import (
	"os"
	"path/filepath"
	"testing"
)

func TestStageOrdersAreUnique(t *testing.T) {
	// StagesForTracks sorts by Order with an unstable sort, so two stages sharing an Order
	// would come out in an arbitrary sequence.
	seen := map[int]string{}
	for _, s := range CanonicalStages {
		if other, dup := seen[s.Order]; dup {
			t.Errorf("stages %q and %q share order %d", other, s.ID, s.Order)
		}
		seen[s.Order] = s.ID
	}
}

func TestProxyFitSitsBetweenBankAndRigWithoutGatingThem(t *testing.T) {
	tracks := []Track{TrackParahuman, TrackVDTM}
	idx := map[string]int{}
	for i, s := range StagesForTracks(tracks) {
		idx[s.ID] = i
	}
	if _, ok := idx["proxy-fit"]; !ok {
		t.Fatal("proxy-fit is missing from the parahuman track")
	}
	if !(idx["orbit-bank"] < idx["proxy-fit"] && idx["proxy-fit"] < idx["rig"]) {
		t.Fatalf("want orbit-bank < proxy-fit < rig, got %d, %d, %d", idx["orbit-bank"], idx["proxy-fit"], idx["rig"])
	}
	// The stage is optional: nothing may depend on it, or every asset that never ran it would
	// see its rig and bake flagged stale.
	if down := DownstreamStages("proxy-fit", tracks); len(down) != 1 {
		t.Fatalf("nothing should be downstream of proxy-fit, got %v", down)
	}
	for _, s := range StagesForTracks([]Track{TrackVDTM}) {
		if s.ID == "proxy-fit" {
			t.Fatal("proxy-fit should not appear for assets without the parahuman track")
		}
	}
}

func TestAdoptProxyFitOnlyWhenItsReportExists(t *testing.T) {
	dir := t.TempDir()
	write := func(rel string) {
		t.Helper()
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("stub-"+rel), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("parahuman.json")
	write("orbit/vdtm/proxy.glb")
	m, err := Adopt(dir)
	if err != nil {
		t.Fatal(err)
	}
	st := m.Stages["proxy-fit"]
	if st == nil {
		t.Fatalf("a parahuman asset should list proxy-fit; tracks = %v", m.Tracks)
	}
	if st.Status != StatusPending {
		t.Fatalf("proxy-fit should be pending before it has run, got %s", st.Status)
	}

	write("orbit/fit/fit.json")
	write("orbit/fit/fit_overlay.png")
	m, err = Adopt(dir)
	if err != nil {
		t.Fatal(err)
	}
	st = m.Stages["proxy-fit"]
	if st == nil || st.Status != StatusDone {
		t.Fatalf("proxy-fit should be done once orbit/fit/fit.json exists, got %+v", st)
	}
	got := map[string]bool{}
	for _, o := range st.Outputs {
		got[o.Key] = true
	}
	if !got["fit_json"] || !got["fit_overlay"] {
		t.Fatalf("expected fit_json and fit_overlay outputs, got %+v", st.Outputs)
	}
}
