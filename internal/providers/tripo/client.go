package tripo

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const DefaultBaseURL = "https://api.tripo3d.ai/v2/openapi"

// Client is a native Go Tripo3D OpenAPI v2 client.
type Client struct {
	BaseURL      string
	APIKey       string
	HTTPClient   *http.Client
	PollInterval time.Duration
}

// NewClient creates a Tripo3D client using apiKey (or TRIPO_API_KEY env var).
func NewClient(apiKey string) *Client {
	if apiKey == "" {
		apiKey = os.Getenv("TRIPO_API_KEY")
	}
	return &Client{
		BaseURL:      DefaultBaseURL,
		APIKey:       apiKey,
		HTTPClient:   &http.Client{Timeout: 120 * time.Second},
		PollInterval: 5 * time.Second,
	}
}

// UploadImage uploads a local image and returns the Tripo image_token.
func (c *Client) UploadImage(ctx context.Context, imgPath string) (string, error) {
	if c.APIKey == "" {
		return "", fmt.Errorf("TRIPO_API_KEY is not set")
	}
	data, err := os.ReadFile(imgPath)
	if err != nil {
		return "", err
	}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("file", filepath.Base(imgPath))
	if err != nil {
		return "", err
	}
	if _, err := fw.Write(data); err != nil {
		return "", err
	}
	_ = mw.Close()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.BaseURL, "/")+"/upload", &body)
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+c.APIKey)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return "", fmt.Errorf("tripo upload HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var out struct {
		Data struct {
			ImageToken string `json:"image_token"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.Data.ImageToken == "" {
		return "", fmt.Errorf("tripo upload unexpected response: %s", string(raw))
	}
	return out.Data.ImageToken, nil
}

// ImageToModel submits an image_to_model task, polls until success, and downloads the GLB.
func (c *Client) ImageToModel(ctx context.Context, imgPath, outGLB string) (string, error) {
	tok, err := c.UploadImage(ctx, imgPath)
	if err != nil {
		return "", err
	}
	payload, _ := json.Marshal(map[string]any{
		"type": "image_to_model",
		"file": map[string]any{"type": "png", "file_token": tok},
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.BaseURL, "/")+"/task", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Authorization", "Bearer "+c.APIKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode >= 300 {
		return "", fmt.Errorf("tripo task HTTP %d: %s", resp.StatusCode, string(raw))
	}
	var created struct {
		Data struct {
			TaskID string `json:"task_id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &created); err != nil || created.Data.TaskID == "" {
		return "", fmt.Errorf("tripo task missing id: %s", string(raw))
	}
	taskID := created.Data.TaskID

	interval := c.PollInterval
	if interval <= 0 {
		interval = 5 * time.Second
	}
	for {
		modelURL, status, err := c.pollTask(ctx, taskID)
		if err != nil {
			return taskID, err
		}
		if status == "success" {
			if modelURL == "" {
				return taskID, fmt.Errorf("tripo task %s succeeded without model URL", taskID)
			}
			return taskID, c.download(ctx, modelURL, outGLB)
		}
		if status == "failed" || status == "cancelled" {
			return taskID, fmt.Errorf("tripo task %s ended with status %s", taskID, status)
		}
		select {
		case <-ctx.Done():
			return taskID, ctx.Err()
		case <-time.After(interval):
		}
	}
}

func (c *Client) pollTask(ctx context.Context, taskID string) (string, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(c.BaseURL, "/")+"/task/"+taskID, nil)
	if err != nil {
		return "", "", err
	}
	req.Header.Set("Authorization", "Bearer "+c.APIKey)
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return "", "", err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode >= 300 {
		return "", "", fmt.Errorf("tripo poll HTTP %d: %s", resp.StatusCode, string(raw))
	}
	var res struct {
		Data struct {
			Status string `json:"status"`
			Output struct {
				Model    string `json:"model"`
				PBRModel string `json:"pbr_model"`
			} `json:"output"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return "", "", err
	}
	u := res.Data.Output.PBRModel
	if u == "" {
		u = res.Data.Output.Model
	}
	return u, res.Data.Status, nil
}

func (c *Client) download(ctx context.Context, dlURL, outPath string) error {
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
		return fmt.Errorf("tripo download HTTP %d", resp.StatusCode)
	}
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return err
	}
	f, err := os.Create(outPath)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	_, err = io.Copy(f, resp.Body)
	return err
}
