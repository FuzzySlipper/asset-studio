package nodeworker

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestClientPingAndPresets(t *testing.T) {
	// Locate repo root from internal/workers/nodeworker
	repoRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	workerDist := filepath.Join(repoRoot, "apps", "node-worker", "dist", "main.js")
	if _, err := os.Stat(workerDist); err != nil {
		t.Skipf("apps/node-worker not built yet at %s; run pnpm build first", workerDist)
	}

	client := New(repoRoot)
	defer func() { _ = client.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	var ping struct {
		Worker string `json:"worker"`
	}
	if err := client.Call(ctx, "ping", nil, &ping); err != nil {
		t.Fatalf("ping failed: %v", err)
	}
	if ping.Worker != "asset-studio-node-worker" {
		t.Fatalf("unexpected worker id: %q", ping.Worker)
	}

	var presetsResp struct {
		Presets []struct {
			ID string `json:"id"`
		} `json:"presets"`
	}
	if err := client.Call(ctx, "parahuman.presets", nil, &presetsResp); err != nil {
		t.Fatalf("parahuman.presets failed: %v", err)
	}
	if len(presetsResp.Presets) < 10 {
		t.Fatalf("expected >=10 presets, got %d", len(presetsResp.Presets))
	}
}
