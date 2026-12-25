package clothdrape

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestParseArgs(t *testing.T) {
	var cfg Config
	// The last three flags are the ones Cloth Lab copies to the clipboard.
	err := ParseArgs(&cfg, strings.Fields("--fit fitted --fabric wool --steps 90 --iters 10 --strain-damping 0.0028 --no-collider --layer-clearance-mm 7.5 --no-preserve-folds --tack-stiffness 0"))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"fit": "fitted", "fabric": "wool", "steps": 90.0, "iterations": 10.0, "strainDamping": 0.0028,
		"layerClearanceMm": 7.5, "preserveFolds": false, "tackStiffness": 0.0,
	}
	if !reflect.DeepEqual(cfg.Options, want) || !cfg.NoCollider || cfg.NoProof {
		t.Fatalf("got %+v", cfg)
	}
	if err := ParseArgs(&cfg, nil); err != nil || len(cfg.Options) != 0 {
		t.Fatalf("the solver should pick its own defaults, got %v %v", cfg.Options, err)
	}
	for _, bad := range []string{"--fabric chainmail", "--fit tight", "--steps 0", "--steps 1.5", "--damping NaN", "--steps", "--nope 1"} {
		if err := ParseArgs(&Config{}, strings.Fields(bad)); err == nil {
			t.Errorf("%q should be rejected", bad)
		}
	}
}

func TestRunRefusesToSettleSettledCloth(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, ProxyFile, "glb")
	write(t, dir, PartsFile, "{}")
	write(t, dir, RecipeFile, `{"nedoDrape":{"source":"x"}}`)
	_, err := Run(t.Context(), Config{AssetDir: dir}, func(float64, string) {})
	if err == nil || !strings.Contains(err.Error(), "already settled") {
		t.Fatalf("got %v", err)
	}
}

func TestPatternProxyFollowsANewExport(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, PartsFile, "{}")
	write(t, dir, ProxyFile, "first export")
	saved, err := patternProxy(dir)
	if err != nil {
		t.Fatal(err)
	}
	write(t, dir, ProxyFile, "second export")
	later := time.Now().Add(time.Minute)
	if err := os.Chtimes(filepath.Join(dir, PartsFile), later, later); err != nil {
		t.Fatal(err)
	}
	if _, err := patternProxy(dir); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(saved); string(b) != "second export" {
		t.Fatalf("kept a stale pattern: %q", b)
	}
}

func write(t *testing.T, dir, name, body string) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}
