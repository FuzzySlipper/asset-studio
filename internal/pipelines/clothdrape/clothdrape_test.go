package clothdrape

import (
	"path/filepath"
	"slices"
	"testing"
)

func TestValidFabric(t *testing.T) {
	for _, f := range []string{"linen", "cotton", "wool", "leather", "silk"} {
		if !ValidFabric(f) {
			t.Fatalf("expected %q to be valid", f)
		}
	}
	if ValidFabric("chainmail") {
		t.Fatal("expected chainmail to be invalid")
	}
}

func TestBuildKernelArgs(t *testing.T) {
	cfg := Config{
		RepoRoot: "/repo",
		AssetDir: "/asset",
		Fabric:   "wool",
		Steps:    90,
		Iters:    10,
		Damping:  1.5,
	}
	args, err := buildKernelArgs(cfg, "/asset/orbit/vdtm/cloth_collider.glb")
	if err != nil {
		t.Fatalf("buildKernelArgs: %v", err)
	}
	wantScript := filepath.Join("/repo", "workers", "py", "nedo_drape", "nedo_drape.py")
	if args[0] != wantScript {
		t.Fatalf("script = %q, want %q", args[0], wantScript)
	}
	for _, want := range []string{"--fabric", "wool", "--steps", "90", "--iters", "10", "--collider", "/asset/orbit/vdtm/cloth_collider.glb", "--proof-out"} {
		if !slices.Contains(args, want) {
			t.Fatalf("missing %q in args %v", want, args)
		}
	}

	cfg.Fabric = "bogus"
	if _, err := buildKernelArgs(cfg, ""); err == nil {
		t.Fatal("expected error for invalid fabric")
	}
}
