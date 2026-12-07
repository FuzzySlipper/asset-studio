package meshy

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const DefaultBaseURL = "https://api.meshy.ai/openapi/v1"

// MultiImageRequest configures a Meshy multi-image-to-3D job.
type MultiImageRequest struct {
	Images        []string
	OutDir        string
	AIModel       string // default "latest"
	PoseMode      string // default "t-pose"
	TextureRes    string // default "2k"
	EnablePBR     bool
	ShouldTexture *bool
	Remesh        string // "" | "quad" | "triangle"
	Polycount     int
	NoEnhance     bool
	TexturePrompt string
}

// TaskResult is the final Meshy task JSON payload.
type TaskResult struct {
	ID              string              `json:"id"`
	Status          string              `json:"status"`
	Progress        int                 `json:"progress"`
	ConsumedCredits int                 `json:"consumed_credits,omitempty"`
	TaskError       any                 `json:"task_error,omitempty"`
	ModelURLs       map[string]string   `json:"model_urls,omitempty"`
	TextureURLs     []map[string]string `json:"texture_urls,omitempty"`
	ThumbnailURLs   map[string]string   `json:"thumbnail_urls,omitempty"`
}

// Client is a native Go Meshy OpenAPI v1 client.
type Client struct {
	BaseURL      string
	Token        string
	HTTPClient   *http.Client
	PollInterval time.Duration
}

// NewClient creates a Meshy client using token (or MESHY_TOKEN env var).
func NewClient(token string) *Client {
	if token == "" {
		token = os.Getenv("MESHY_TOKEN")
	}
	return &Client{
		BaseURL:      DefaultBaseURL,
		Token:        token,
		HTTPClient:   &http.Client{Timeout: 120 * time.Second},
		PollInterval: 10 * time.Second,
	}
}

// MultiImageTo3D submits up to 4 views, polls until completion, and downloads model.glb + textures + thumbnails.
func (c *Client) MultiImageTo3D(ctx context.Context, req MultiImageRequest, onProgress func(status string, progress int)) (*TaskResult, error) {
	if c.Token == "" {
		return nil, fmt.Errorf("MESHY_TOKEN is not set")
	}
	if len(req.Images) == 0 {
		return nil, fmt.Errorf("at least one image path is required")
	}
	if len(req.Images) > 4 {
		req.Images = req.Images[:4]
	}
	dataURIs := make([]string, 0, len(req.Images))
	for _, p := range req.Images {
		raw, err := os.ReadFile(p)
		if err != nil {
			return nil, fmt.Errorf("read image %s: %w", p, err)
		}
		ext := strings.TrimPrefix(strings.ToLower(filepath.Ext(p)), ".")
		if ext == "jpg" {
			ext = "jpeg"
		}
		if ext == "" {
			ext = "png"
		}
		dataURIs = append(dataURIs, fmt.Sprintf("data:image/%s;base64,%s", ext, base64.StdEncoding.EncodeToString(raw)))
	}

	model := req.AIModel
	if model == "" {
		model = "latest"
	}
	pose := req.PoseMode
	if pose == "" {
		pose = "t-pose"
	}
	texRes := req.TextureRes
	if texRes == "" {
		texRes = "2k"
	}
	body := map[string]any{
		"image_urls":            dataURIs,
		"ai_model":              model,
		"pose_mode":             pose,
		"texture_resolution":    texRes,
		"enable_pbr":            req.EnablePBR,
		"should_remesh":         req.Remesh != "",
		"multi_view_thumbnails": true,
		"target_formats":        []string{"glb", "fbx"},
	}
	if req.ShouldTexture != nil {
		body["should_texture"] = *req.ShouldTexture
	}
	if req.Remesh != "" {
		body["topology"] = req.Remesh
		poly := req.Polycount
		if poly <= 0 {
			poly = 10000
		}
		body["target_polycount"] = poly
		body["save_pre_remeshed_model"] = true
	}
	if req.NoEnhance {
		body["image_enhancement"] = false
	}
	if req.TexturePrompt != "" {
		body["texture_prompt"] = req.TexturePrompt
	}

	if err := os.MkdirAll(req.OutDir, 0o755); err != nil {
		return nil, err
	}

	var createResp struct {
		Result string `json:"result"`
	}
	endpoint := strings.TrimRight(c.BaseURL, "/") + "/multi-image-to-3d"
	if err := c.doJSON(ctx, http.MethodPost, endpoint, body, &createResp); err != nil {
		return nil, err
	}
	taskID := createResp.Result
	if taskID == "" {
		return nil, fmt.Errorf("meshy returned empty task id")
	}

	interval := c.PollInterval
	if interval <= 0 {
		interval = 10 * time.Second
	}
	var task TaskResult
	for {
		if err := c.doJSON(ctx, http.MethodGet, endpoint+"/"+taskID, nil, &task); err != nil {
			return nil, err
		}
		if onProgress != nil {
			onProgress(task.Status, task.Progress)
		}
		if task.Status == "SUCCEEDED" || task.Status == "FAILED" || task.Status == "CANCELED" {
			break
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(interval):
		}
	}

	if rawTask, err := json.MarshalIndent(task, "", "  "); err == nil {
		_ = os.WriteFile(filepath.Join(req.OutDir, "task.json"), append(rawTask, '\n'), 0o644)
	}
	if task.Status != "SUCCEEDED" {
		return &task, fmt.Errorf("meshy task %s ended with status %s: %v", taskID, task.Status, task.TaskError)
	}

	for fmtName, dlURL := range task.ModelURLs {
		if dlURL == "" {
			continue
		}
		var fname string
		switch fmtName {
		case "glb", "fbx":
			fname = "model." + fmtName
		case "pre_remeshed_glb":
			fname = "model-pre-remesh.glb"
		default:
			continue
		}
		if err := c.downloadFile(ctx, dlURL, filepath.Join(req.OutDir, fname)); err != nil {
			return &task, err
		}
	}
	for i, tex := range task.TextureURLs {
		for kind, dlURL := range tex {
			if dlURL == "" {
				continue
			}
			prefix := "texture"
			if i > 0 {
				prefix = fmt.Sprintf("texture%d", i)
			}
			_ = c.downloadFile(ctx, dlURL, filepath.Join(req.OutDir, fmt.Sprintf("%s-%s.png", prefix, kind)))
		}
	}
	for view, dlURL := range task.ThumbnailURLs {
		if dlURL != "" {
			_ = c.downloadFile(ctx, dlURL, filepath.Join(req.OutDir, fmt.Sprintf("thumb-%s.png", view)))
		}
	}
	return &task, nil
}

func (c *Client) doJSON(ctx context.Context, method, url string, body any, out any) error {
	var r io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		r = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, url, r)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.Token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode >= 300 {
		return fmt.Errorf("meshy HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return json.Unmarshal(raw, out)
}

func (c *Client) downloadFile(ctx context.Context, dlURL, outPath string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dlURL, nil)
	if err != nil {
		return err
	}
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("download %s HTTP %d", dlURL, resp.StatusCode)
	}
	f, err := os.Create(outPath)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	_, err = io.Copy(f, resp.Body)
	return err
}
