package feed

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

// PublishRequest describes a proof drop to publish to the shared Asset Workbench Feed (/feed).
type PublishRequest struct {
	FeedURL string   `json:"feedUrl"`
	Title   string   `json:"title"`
	Note    string   `json:"note,omitempty"`
	Mode    string   `json:"mode,omitempty"` // single | side_by_side | swipe
	Files   []string `json:"files"`
}

// PublishResponse captures the upstream feed response.
type PublishResponse struct {
	OK     bool           `json:"ok"`
	Status int            `json:"status"`
	Body   map[string]any `json:"body,omitempty"`
	Raw    string         `json:"raw,omitempty"`
}

// Publish uploads one or more proof images/videos to an Asset Workbench Feed endpoint.
func Publish(ctx context.Context, req PublishRequest) (*PublishResponse, error) {
	if strings.TrimSpace(req.FeedURL) == "" {
		return nil, fmt.Errorf("feedUrl is required")
	}
	if len(req.Files) == 0 {
		return nil, fmt.Errorf("at least one file is required")
	}
	if req.Mode == "" {
		req.Mode = "single"
	}

	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("title", req.Title)
	if req.Note != "" {
		_ = mw.WriteField("note", req.Note)
	}
	_ = mw.WriteField("mode", req.Mode)

	for _, fpath := range req.Files {
		f, err := os.Open(fpath)
		if err != nil {
			return nil, fmt.Errorf("open %s: %w", fpath, err)
		}
		part, err := mw.CreateFormFile("files", filepath.Base(fpath))
		if err != nil {
			_ = f.Close()
			return nil, err
		}
		if _, err := io.Copy(part, f); err != nil {
			_ = f.Close()
			return nil, err
		}
		_ = f.Close()
	}
	if err := mw.Close(); err != nil {
		return nil, err
	}

	endpoint := strings.TrimRight(req.FeedURL, "/")
	if !strings.HasSuffix(endpoint, "/api/feed") && !strings.HasSuffix(endpoint, "/send") {
		endpoint += "/api/feed"
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, &buf)
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", mw.FormDataContentType())

	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	out := &PublishResponse{
		OK:     resp.StatusCode >= 200 && resp.StatusCode < 300,
		Status: resp.StatusCode,
	}
	var parsed map[string]any
	if err := json.Unmarshal(bodyBytes, &parsed); err == nil {
		out.Body = parsed
	} else {
		out.Raw = string(bodyBytes)
	}
	if !out.OK {
		return out, fmt.Errorf("feed server returned HTTP %d: %s", resp.StatusCode, string(bodyBytes))
	}
	return out, nil
}
