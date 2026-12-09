package imggen

import (
	"context"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/providers/comfy"
)

// ResolveHosts returns the configured ComfyUI hosts for a project, falling back to pipelines.comfyUrl or COMFY_URL.
func ResolveHosts(cfg *config.ProjectConfig) []config.ImageGenHostConfig {
	if cfg != nil && len(cfg.ImageGen.Hosts) > 0 {
		out := make([]config.ImageGenHostConfig, len(cfg.ImageGen.Hosts))
		copy(out, cfg.ImageGen.Hosts)
		for i := range out {
			if out[i].Label == "" {
				out[i].Label = out[i].ID
			}
		}
		return out
	}
	if cfg != nil && strings.TrimSpace(cfg.Pipelines.ComfyURL) != "" {
		return []config.ImageGenHostConfig{
			{ID: "default", Label: "Project ComfyUI", URL: strings.TrimSpace(cfg.Pipelines.ComfyURL), Role: "both"},
		}
	}
	if envURL := strings.TrimSpace(os.Getenv("COMFY_URL")); envURL != "" {
		return []config.ImageGenHostConfig{
			{ID: "default", Label: "ComfyUI (COMFY_URL)", URL: envURL, Role: "both"},
		}
	}
	return []config.ImageGenHostConfig{}
}

// PollHosts performs a fast, strictly read-only probe of /system_stats, /queue, and optionally
// /object_info/LoraLoaderModelOnly across all configured hosts in parallel.
func PollHosts(ctx context.Context, hosts []config.ImageGenHostConfig, checkLoRAs []string) []HostStatus {
	out := make([]HostStatus, len(hosts))
	var wg sync.WaitGroup
	for i, h := range hosts {
		wg.Add(1)
		go func(idx int, hc config.ImageGenHostConfig) {
			defer wg.Done()
			out[idx] = probeSingleHost(ctx, hc, checkLoRAs)
		}(i, h)
	}
	wg.Wait()
	return out
}

func probeSingleHost(ctx context.Context, hc config.ImageGenHostConfig, checkLoRAs []string) HostStatus {
	st := HostStatus{
		ID:        hc.ID,
		Label:     hc.Label,
		URL:       hc.URL,
		Role:      hc.Role,
		CheckedAt: nowISO(),
	}
	if st.Label == "" {
		st.Label = st.ID
	}
	if strings.TrimSpace(hc.URL) == "" {
		st.Error = "no host URL configured"
		return st
	}
	pCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()

	client := comfy.NewClient(hc.URL)
	client.HTTPClient = &http.Client{Timeout: 4 * time.Second}

	stats, err := client.SystemStats(pCtx)
	if err != nil {
		st.Error = err.Error()
		return st
	}
	st.Reachable = true

	// Extract first GPU device name + VRAM if present
	if devs, ok := stats["devices"].([]any); ok && len(devs) > 0 {
		if d0, ok := devs[0].(map[string]any); ok {
			if name, ok := d0["name"].(string); ok {
				st.GPUName = name
			}
			if tot, ok := asFloat(d0["vram_total"]); ok && tot > 0 {
				st.VRAMTotalMB = int64(tot / (1024 * 1024))
			}
			if free, ok := asFloat(d0["vram_free"]); ok && free > 0 {
				st.VRAMFreeMB = int64(free / (1024 * 1024))
			}
		}
	}

	if q, qerr := client.QueueStatus(pCtx); qerr == nil && q != nil {
		st.RunningCount = q.RunningCount
		st.PendingCount = q.PendingCount
		st.RunningIDs = q.RunningIDs
		st.PendingIDs = q.PendingIDs
	}

	if loras, lerr := client.AvailableLoRAs(pCtx); lerr == nil {
		st.LoRACount = len(loras)
		if len(checkLoRAs) > 0 {
			avail := make(map[string]bool, len(loras)*2)
			for _, l := range loras {
				avail[l] = true
				avail[filepath.Base(l)] = true
			}
			for _, want := range checkLoRAs {
				w := strings.TrimSpace(want)
				if w == "" {
					continue
				}
				if avail[w] || avail[filepath.Base(w)] {
					st.PresentLoRAs = append(st.PresentLoRAs, w)
				} else {
					st.MissingLoRAs = append(st.MissingLoRAs, w)
				}
			}
		}
	}
	return st
}
