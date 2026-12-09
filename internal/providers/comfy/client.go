package comfy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// StyleSpec captures the model, LoRA, and sampler settings needed to build ComfyUI graphs.
type StyleSpec struct {
	UNet      string      `json:"unet"`
	CLIP      string      `json:"clip"`
	CLIPType  string      `json:"clip_type"`
	VAE       string      `json:"vae"`
	Steps     int         `json:"steps"`
	CFG       float64     `json:"cfg"`
	Sampler   string      `json:"sampler"`
	Scheduler string      `json:"scheduler"`
	LoRAs     []LoRASpec  `json:"loras,omitempty"`
}

// LoRASpec configures one LoRA attachment.
type LoRASpec struct {
	Name     string  `json:"name"`
	Strength float64 `json:"strength"`
}

// OutputImage identifies a rendered image returned by ComfyUI /history.
type OutputImage struct {
	Filename  string `json:"filename"`
	Subfolder string `json:"subfolder"`
	Type      string `json:"type"`
}

// Client is a native Go ComfyUI HTTP client (multipart upload, /prompt, /history, /view).
type Client struct {
	BaseURL      string
	HTTPClient   *http.Client
	PollInterval time.Duration
}

// NewClient constructs a ComfyUI client for host or full URL (e.g. "192.168.1.50:8188" or "http://127.0.0.1:8188").
func NewClient(hostOrURL string) *Client {
	base := strings.TrimRight(strings.TrimSpace(hostOrURL), "/")
	if base != "" && !strings.HasPrefix(base, "http://") && !strings.HasPrefix(base, "https://") {
		base = "http://" + base
	}
	return &Client{
		BaseURL:      base,
		HTTPClient:   &http.Client{Timeout: 120 * time.Second},
		PollInterval: 2 * time.Second,
	}
}

// UploadImage uploads a local image to ComfyUI /upload/image with retries and returns its server filename.
func (c *Client) UploadImage(ctx context.Context, imgPath string, retries int) (string, error) {
	if retries < 1 {
		retries = 3
	}
	data, err := os.ReadFile(imgPath)
	if err != nil {
		return "", err
	}
	var lastErr error
	for attempt := 0; attempt < retries; attempt++ {
		name, err := c.uploadOnce(ctx, filepath.Base(imgPath), data)
		if err == nil {
			return name, nil
		}
		lastErr = err
		if attempt+1 < retries {
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-time.After(time.Duration(attempt+1) * time.Second):
			}
		}
	}
	return "", fmt.Errorf("comfy upload %s failed after %d attempts: %w", imgPath, retries, lastErr)
}

// UploadBytes uploads in-memory image bytes to ComfyUI /upload/image under name and returns its server filename.
func (c *Client) UploadBytes(ctx context.Context, name string, data []byte) (string, error) {
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		got, err := c.uploadOnce(ctx, name, data)
		if err == nil {
			return got, nil
		}
		lastErr = err
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(time.Duration(attempt+1) * time.Second):
		}
	}
	return "", fmt.Errorf("comfy upload %s failed after 3 attempts: %w", name, lastErr)
}

func (c *Client) uploadOnce(ctx context.Context, filename string, data []byte) (string, error) {
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("image", filename)
	if err != nil {
		return "", err
	}
	if _, err := fw.Write(data); err != nil {
		return "", err
	}
	if err := mw.WriteField("overwrite", "true"); err != nil {
		return "", err
	}
	if err := mw.Close(); err != nil {
		return "", err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+"/upload/image", &body)
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return "", fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var out struct {
		Name string `json:"name"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.Name == "" {
		return "", fmt.Errorf("unexpected upload response: %s", string(raw))
	}
	return out.Name, nil
}

// BuildImg2ImgGraph constructs a standard ComfyUI API img2img workflow graph.
func BuildImg2ImgGraph(style StyleSpec, initName, prompt string, seed int64, denoise float64) map[string]any {
	graph := map[string]any{
		"unet":     map[string]any{"class_type": "UNETLoader", "inputs": map[string]any{"unet_name": style.UNet, "weight_dtype": "default"}},
		"clip":     map[string]any{"class_type": "CLIPLoader", "inputs": map[string]any{"clip_name": style.CLIP, "type": style.CLIPType, "device": "default"}},
		"vae":      map[string]any{"class_type": "VAELoader", "inputs": map[string]any{"vae_name": style.VAE}},
		"init":     map[string]any{"class_type": "LoadImage", "inputs": map[string]any{"image": initName}},
		"latent":   map[string]any{"class_type": "VAEEncode", "inputs": map[string]any{"pixels": []any{"init", 0}, "vae": []any{"vae", 0}}},
		"text":     map[string]any{"class_type": "CLIPTextEncode", "inputs": map[string]any{"clip": []any{"clip", 0}, "text": prompt}},
		"negative": map[string]any{"class_type": "ConditioningZeroOut", "inputs": map[string]any{"conditioning": []any{"text", 0}}},
	}
	modelRef := []any{"unet", 0}
	for i, lora := range style.LoRAs {
		key := fmt.Sprintf("lora%d", i)
		graph[key] = map[string]any{
			"class_type": "LoraLoaderModelOnly",
			"inputs": map[string]any{
				"model":          modelRef,
				"lora_name":      lora.Name,
				"strength_model": lora.Strength,
			},
		}
		modelRef = []any{key, 0}
	}
	graph["sample"] = map[string]any{
		"class_type": "KSampler",
		"inputs": map[string]any{
			"model":        modelRef,
			"positive":     []any{"text", 0},
			"negative":     []any{"negative", 0},
			"latent_image": []any{"latent", 0},
			"seed":         seed,
			"steps":        style.Steps,
			"cfg":          style.CFG,
			"sampler_name": style.Sampler,
			"scheduler":    style.Scheduler,
			"denoise":      denoise,
		},
	}
	graph["decode"] = map[string]any{"class_type": "VAEDecode", "inputs": map[string]any{"samples": []any{"sample", 0}, "vae": []any{"vae", 0}}}
	graph["save"] = map[string]any{"class_type": "SaveImage", "inputs": map[string]any{"images": []any{"decode", 0}, "filename_prefix": "asset-studio"}}
	return graph
}

// QueuePrompt submits a workflow graph to /prompt and returns the prompt_id.
func (c *Client) QueuePrompt(ctx context.Context, graph map[string]any) (string, error) {
	return c.QueuePromptWithExtra(ctx, graph, nil)
}

// QueuePromptWithExtra submits a workflow graph with optional extra_pnginfo metadata
// that ComfyUI automatically embeds into output PNG tEXt chunks.
func (c *Client) QueuePromptWithExtra(ctx context.Context, graph map[string]any, extraPNGInfo map[string]any) (string, error) {
	body := map[string]any{"prompt": graph}
	if len(extraPNGInfo) > 0 {
		body["extra_data"] = map[string]any{
			"extra_pnginfo": extraPNGInfo,
		}
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.BaseURL+"/prompt", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return "", fmt.Errorf("comfy /prompt HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var out struct {
		PromptID string `json:"prompt_id"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.PromptID == "" {
		return "", fmt.Errorf("comfy /prompt missing prompt_id: %s", string(raw))
	}
	return out.PromptID, nil
}

// QueueSnapshot captures read-only queue state from ComfyUI /queue.
type QueueSnapshot struct {
	RunningCount int      `json:"runningCount"`
	PendingCount int      `json:"pendingCount"`
	RunningIDs   []string `json:"runningIds,omitempty"`
	PendingIDs   []string `json:"pendingIds,omitempty"`
}

// QueueStatus fetches read-only queue depth and prompt IDs from /queue.
func (c *Client) QueueStatus(ctx context.Context) (*QueueSnapshot, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/queue", nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("comfy /queue HTTP %d", resp.StatusCode)
	}
	var parsed struct {
		Running [][]any `json:"queue_running"`
		Pending [][]any `json:"queue_pending"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, err
	}
	snap := &QueueSnapshot{
		RunningCount: len(parsed.Running),
		PendingCount: len(parsed.Pending),
	}
	for _, entry := range parsed.Running {
		if len(entry) >= 2 {
			if pid, ok := entry[1].(string); ok && pid != "" {
				snap.RunningIDs = append(snap.RunningIDs, pid)
			}
		}
	}
	for _, entry := range parsed.Pending {
		if len(entry) >= 2 {
			if pid, ok := entry[1].(string); ok && pid != "" {
				snap.PendingIDs = append(snap.PendingIDs, pid)
			}
		}
	}
	return snap, nil
}

// SystemStats fetches read-only device/VRAM summary from /system_stats.
func (c *Client) SystemStats(ctx context.Context) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/system_stats", nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("comfy /system_stats HTTP %d", resp.StatusCode)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// AvailableLoRAs fetches the list of installed LoRA filenames from /object_info/LoraLoaderModelOnly.
func (c *Client) AvailableLoRAs(ctx context.Context) ([]string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/object_info/LoraLoaderModelOnly", nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode >= 300 {
		return nil, fmt.Errorf("comfy /object_info/LoraLoaderModelOnly HTTP %d", resp.StatusCode)
	}
	var obj map[string]struct {
		Input struct {
			Required map[string][]any `json:"required"`
		} `json:"input"`
	}
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil, err
	}
	node, ok := obj["LoraLoaderModelOnly"]
	if !ok {
		return nil, nil
	}
	loraSpec := node.Input.Required["lora_name"]
	if len(loraSpec) == 0 {
		return nil, nil
	}
	arr, ok := loraSpec[0].([]any)
	if !ok {
		return nil, nil
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		if s, ok := item.(string); ok && s != "" {
			out = append(out, s)
		}
	}
	return out, nil
}

// WaitForOutputs polls /history/{promptID} until images appear or ComfyUI reports an error.
func (c *Client) WaitForOutputs(ctx context.Context, promptID string) ([]OutputImage, error) {
	interval := c.PollInterval
	if interval <= 0 {
		interval = 2 * time.Second
	}
	for {
		images, done, err := c.checkHistory(ctx, promptID)
		if err != nil {
			return nil, err
		}
		if done {
			return images, nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(interval):
		}
	}
}

func (c *Client) checkHistory(ctx context.Context, promptID string) ([]OutputImage, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/history/"+url.PathEscape(promptID), nil)
	if err != nil {
		return nil, false, err
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode >= 300 {
		return nil, false, fmt.Errorf("comfy /history HTTP %d: %s", resp.StatusCode, string(raw))
	}
	var hist map[string]struct {
		Status struct {
			StatusStr string `json:"status_str"`
		} `json:"status"`
		Outputs map[string]map[string]json.RawMessage `json:"outputs"`
	}
	if err := json.Unmarshal(raw, &hist); err != nil {
		return nil, false, err
	}
	entry, ok := hist[promptID]
	if !ok {
		return nil, false, nil
	}
	if entry.Status.StatusStr == "error" {
		return nil, false, fmt.Errorf("comfy prompt %s failed: %s", promptID, string(raw))
	}
	var images []OutputImage
	for _, node := range entry.Outputs {
		for _, field := range []string{"images", "3d", "result", "files"} {
			rawList, exists := node[field]
			if !exists {
				continue
			}
			var objs []OutputImage
			if json.Unmarshal(rawList, &objs) == nil {
				for _, o := range objs {
					if o.Filename != "" {
						if o.Type == "" {
							o.Type = "output"
						}
						images = append(images, o)
					}
				}
				continue
			}
			var strs []string
			if json.Unmarshal(rawList, &strs) == nil {
				for _, s := range strs {
					s = strings.TrimSpace(s)
					if s == "" {
						continue
					}
					sub, base := "", s
					if idx := strings.LastIndex(s, "/"); idx >= 0 {
						sub = s[:idx]
						base = s[idx+1:]
					}
					images = append(images, OutputImage{Filename: base, Subfolder: sub, Type: "output"})
				}
			}
		}
	}
	if len(images) > 0 || entry.Status.StatusStr == "success" {
		return images, true, nil
	}
	return nil, false, nil
}

// DownloadImage fetches a rendered output image from /view and writes it to outPath.
func (c *Client) DownloadImage(ctx context.Context, img OutputImage, outPath string) error {
	q := url.Values{}
	q.Set("filename", img.Filename)
	q.Set("subfolder", img.Subfolder)
	q.Set("type", img.Type)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/view?"+q.Encode(), nil)
	if err != nil {
		return err
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("comfy /view HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return err
	}
	return os.WriteFile(outPath, data, 0o644)
}

// WaitForTextOutputs polls /history/{promptID} until a text-output node (e.g. SplatTrainRound / SplatFreeMemory)
// finishes and returns any `ui.text` strings emitted by its nodes.
func (c *Client) WaitForTextOutputs(ctx context.Context, promptID string) ([]string, error) {
	interval := c.PollInterval
	if interval <= 0 {
		interval = 2 * time.Second
	}
	for {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/history/"+url.PathEscape(promptID), nil)
		if err != nil {
			return nil, err
		}
		resp, err := c.HTTPClient.Do(req)
		if err != nil {
			return nil, err
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
		_ = resp.Body.Close()
		if resp.StatusCode >= 300 {
			return nil, fmt.Errorf("comfy /history HTTP %d: %s", resp.StatusCode, string(raw))
		}
		var hist map[string]struct {
			Status struct {
				StatusStr string `json:"status_str"`
			} `json:"status"`
			Outputs map[string]map[string]json.RawMessage `json:"outputs"`
		}
		if err := json.Unmarshal(raw, &hist); err != nil {
			return nil, err
		}
		if entry, ok := hist[promptID]; ok {
			if entry.Status.StatusStr == "error" {
				return nil, fmt.Errorf("comfy prompt %s failed: %s", promptID, string(raw))
			}
			var texts []string
			for _, node := range entry.Outputs {
				if rawText, exists := node["text"]; exists {
					var list []string
					if json.Unmarshal(rawText, &list) == nil {
						texts = append(texts, list...)
					}
				}
			}
			if len(texts) > 0 || entry.Status.StatusStr == "success" {
				return texts, nil
			}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(interval):
		}
	}
}

// RunGraph queues graph, waits for completion, and downloads the first image to outPath.
func (c *Client) RunGraph(ctx context.Context, graph map[string]any, outPath string) (OutputImage, error) {
	id, err := c.QueuePrompt(ctx, graph)
	if err != nil {
		return OutputImage{}, err
	}
	imgs, err := c.WaitForOutputs(ctx, id)
	if err != nil {
		return OutputImage{}, err
	}
	if len(imgs) == 0 {
		return OutputImage{}, fmt.Errorf("comfy prompt %s produced no images", id)
	}
	if err := c.DownloadImage(ctx, imgs[0], outPath); err != nil {
		return OutputImage{}, err
	}
	return imgs[0], nil
}
