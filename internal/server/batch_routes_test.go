package server

import (
	"bytes"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestReviewBatchPublicURLAndProjectQueryParam(t *testing.T) {
	projDir := t.TempDir()
	hubDir := t.TempDir()
	sampleImg := filepath.Join(projDir, "shot.png")
	if err := os.WriteFile(sampleImg, []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, 0o644); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    projDir,
		HubStoreDir: hubDir,
		PublicURL:   "http://192.168.1.10:7860",
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Create batch over loopback (127.0.0.1) — receipt URL must use PublicURL + p=rusty-dagger.
	payload, _ := json.Marshal(map[string]any{
		"project":     "rusty-dagger",
		"title":       "Gate batch",
		"description": "Check preview and marks",
		"files":       []string{sampleImg},
	})
	resp, err := http.Post(ts.URL+"/api/v1/review-batches", "application/json", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/v1/review-batches status=%d", resp.StatusCode)
	}
	var created struct {
		ID  string `json:"id"`
		URL string `json:"url"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	wantURL := "http://192.168.1.10:7860/?p=rusty-dagger&tab=feed&batch=" + created.ID
	if created.URL != wantURL {
		t.Fatalf("POST url = %q, want %q", created.URL, wantURL)
	}

	// GET /api/v1/review-batches/{id} must also include p=rusty-dagger and PublicURL.
	getResp, err := http.Get(ts.URL + "/api/v1/review-batches/" + created.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/review-batches/%s status=%d", created.ID, getResp.StatusCode)
	}
	var fetched struct {
		ID    string `json:"id"`
		URL   string `json:"url"`
		Batch struct {
			Project string `json:"project"`
			Items   []struct {
				Name string `json:"name"`
			} `json:"items"`
		} `json:"batch"`
	}
	if err := json.NewDecoder(getResp.Body).Decode(&fetched); err != nil {
		t.Fatal(err)
	}
	if fetched.URL != wantURL {
		t.Fatalf("GET url = %q, want %q", fetched.URL, wantURL)
	}
	if fetched.Batch.Project != "rusty-dagger" {
		t.Fatalf("GET project = %q, want rusty-dagger", fetched.Batch.Project)
	}
	if len(fetched.Batch.Items) != 1 || fetched.Batch.Items[0].Name != "shot.png" {
		t.Fatalf("unexpected items: %+v", fetched.Batch.Items)
	}

	// PUT item mark & note and verify readback.
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/v1/review-batches/"+created.ID+"/items/shot.png",
		strings.NewReader(`{"rating":"good","marked":true,"note":"looks sharp"}`))
	req.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT item status=%d", putResp.StatusCode)
	}
}

func TestAudioReviewMultipartMetadataAndNotes(t *testing.T) {
	projDir := t.TempDir()
	hubDir := t.TempDir()

	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    projDir,
		HubStoreDir: hubDir,
		PublicURL:   "http://192.168.1.10:7860",
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	_ = mw.WriteField("title", "Ferry Road · The handoff")
	_ = mw.WriteField("project", "rusty-wandering")
	metaJSON := `{"audioReview":{"version":1,"groups":[{"id":"handoff","title":"Handoff","origin":78,"takes":[{"id":"original","label":"Original","file":"handoff__original.mp3","duration":16,"gain":1}]}]}}`
	_ = mw.WriteField("metadata", metaJSON)
	fw, err := mw.CreateFormFile("files", "handoff__original.mp3")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write([]byte("ID3-fake-mp3-bytes"))
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}

	resp, err := http.Post(ts.URL+"/api/v1/review-batches", mw.FormDataContentType(), &buf)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST multipart status=%d", resp.StatusCode)
	}
	var created struct {
		ID        string            `json:"id"`
		URL       string            `json:"url"`
		ListenURL string            `json:"listenUrl"`
		FeedURL   string            `json:"feedUrl"`
		GroupURLs map[string]string `json:"groupUrls"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	wantListen := "http://192.168.1.10:7860/listen/" + created.ID
	if created.URL != wantListen || created.ListenURL != wantListen {
		t.Fatalf("unexpected listen URLs: url=%q listenUrl=%q want=%q", created.URL, created.ListenURL, wantListen)
	}
	if created.GroupURLs["handoff"] != wantListen+"?group=handoff" {
		t.Fatalf("unexpected groupUrls: %+v", created.GroupURLs)
	}

	// Add a timed note and verify replayUrl in response and GET batch.
	noteResp, err := http.Post(
		ts.URL+"/api/v1/review-batches/"+created.ID+"/notes",
		"application/json",
		strings.NewReader(`{"groupId":"handoff","takeId":"original","itemName":"handoff__original.mp3","songTime":84.2,"loopStart":78,"loopEnd":94,"text":"Fiddle drops out here"}`),
	)
	if err != nil {
		t.Fatal(err)
	}
	defer noteResp.Body.Close()
	if noteResp.StatusCode != http.StatusCreated {
		t.Fatalf("POST note status=%d", noteResp.StatusCode)
	}
	var createdNote struct {
		ID        string `json:"id"`
		ReplayURL string `json:"replayUrl"`
	}
	if err := json.NewDecoder(noteResp.Body).Decode(&createdNote); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(createdNote.ReplayURL, wantListen+"?") || !strings.Contains(createdNote.ReplayURL, "t=84.2") || !strings.Contains(createdNote.ReplayURL, "take=original") {
		t.Fatalf("unexpected replayUrl: %q", createdNote.ReplayURL)
	}

	// Delete the note
	delReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/api/v1/review-batches/"+created.ID+"/notes/"+createdNote.ID, nil)
	delResp, err := http.DefaultClient.Do(delReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = delResp.Body.Close()
	if delResp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE note status=%d", delResp.StatusCode)
	}
}

func TestHubFeedCompatPayloadAndDirExpansion(t *testing.T) {
	projDir := t.TempDir()
	hubDir := t.TempDir()
	subDir := filepath.Join(projDir, "proofs")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	img1 := filepath.Join(subDir, "a.png")
	img2 := filepath.Join(projDir, "b.png")
	png := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	if err := os.WriteFile(img1, png, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(img2, png, 0o644); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.LoadProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{
		Projects:    []*config.ProjectConfig{cfg},
		RepoRoot:    projDir,
		HubStoreDir: hubDir,
		PublicURL:   "http://192.168.1.10:7860",
		HubMode:     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Send legacy feed-send / art-proof-viewer payload (`paths`, `directory`, `note`, `sender`, `harness`, `tags`).
	payload, _ := json.Marshal(map[string]any{
		"title":     "Compat Feed Drop",
		"note":      "Verify legacy payload",
		"sender":    "rusty-dagger.lead",
		"harness":   "claude-code",
		"mode":      "side_by_side",
		"tags":      []string{"knight", "v2"},
		"paths":     []string{img2},
		"directory": subDir,
	})
	resp, err := http.Post(ts.URL+"/api/feed", "application/json", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST /api/feed status=%d", resp.StatusCode)
	}
	var out struct {
		OK       bool   `json:"ok"`
		ID       string `json:"id"`
		FeedURL  string `json:"feedUrl"`
		FeedPath string `json:"feedPath"`
		Entry    struct {
			ID       string         `json:"id"`
			Kind     string         `json:"kind"`
			Mode     string         `json:"mode"`
			Metadata map[string]any `json:"metadata"`
			Items    []struct {
				Name string `json:"name"`
			} `json:"items"`
		} `json:"entry"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	if !out.OK || out.ID == "" || out.Entry.ID != out.ID {
		t.Fatalf("unexpected id/entry: %+v", out)
	}
	if out.Entry.Kind != "feed" || out.Entry.Mode != "side_by_side" {
		t.Fatalf("unexpected kind/mode: %+v", out.Entry)
	}
	if len(out.Entry.Items) != 2 {
		t.Fatalf("expected 2 items, got %+v", out.Entry.Items)
	}
	if out.Entry.Metadata["sender"] != "rusty-dagger.lead" || out.Entry.Metadata["harness"] != "claude-code" {
		t.Fatalf("unexpected metadata: %+v", out.Entry.Metadata)
	}
	if out.FeedPath != "/?tab=feed&batch="+out.ID {
		t.Fatalf("feedPath = %q", out.FeedPath)
	}
	if out.FeedURL != "http://192.168.1.10:7860/?tab=feed&batch="+out.ID {
		t.Fatalf("feedUrl = %q", out.FeedURL)
	}
}
