package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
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

func newMultipartUploadRequest(t *testing.T, urlPath, relPath, fileName string, content []byte, overwrite bool) *http.Request {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	if relPath != "" {
		if err := mw.WriteField("path", relPath); err != nil {
			t.Fatalf("write path field: %v", err)
		}
	}
	if overwrite {
		if err := mw.WriteField("overwrite", "true"); err != nil {
			t.Fatalf("write overwrite field: %v", err)
		}
	}
	fw, err := mw.CreateFormFile("file", fileName)
	if err != nil {
		t.Fatalf("create form file: %v", err)
	}
	if _, err := fw.Write(content); err != nil {
		t.Fatalf("write file bytes: %v", err)
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart writer: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, urlPath, &buf)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	return req
}

func TestMountUploadConfigUnmarshal(t *testing.T) {
	raw := `{
		"path": "authoring/assets",
		"readOnly": true,
		"uploadDirs": [
			{"path": "music/masters", "extensions": [".wav", ".flac", ".ogg", ".mp3"], "maxSizeMB": 50, "allowSubdir": false}
		]
	}`
	var mc config.MountConfig
	if err := json.Unmarshal([]byte(raw), &mc); err != nil {
		t.Fatalf("unmarshal MountConfig: %v", err)
	}
	if !mc.ReadOnly || mc.Path != "authoring/assets" {
		t.Fatalf("unexpected mount fields: %+v", mc)
	}
	if len(mc.UploadDirs) != 1 || mc.UploadDirs[0].Path != "music/masters" || mc.UploadDirs[0].MaxSizeMB != 50 {
		t.Fatalf("unexpected uploadDirs: %+v", mc.UploadDirs)
	}
}

func TestMountUploadSecurityAndBehavior(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	mastersDir := filepath.Join(root, "authoring", "assets", "music", "masters")
	if err := os.MkdirAll(mastersDir, 0o755); err != nil {
		t.Fatalf("mkdir masters: %v", err)
	}
	nestedDir := filepath.Join(root, "authoring", "assets", "music", "stems")
	if err := os.MkdirAll(nestedDir, 0o755); err != nil {
		t.Fatalf("mkdir stems: %v", err)
	}

	// Symlink inside stems pointing outside mount root (tests symlink escape protection).
	if err := os.Symlink(outside, filepath.Join(nestedDir, "escape")); err != nil {
		t.Fatalf("create escape symlink: %v", err)
	}
	outsideFile := filepath.Join(outside, "target.wav")
	if err := os.WriteFile(outsideFile, []byte("original"), 0o644); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(mastersDir, "link.wav")); err != nil {
		t.Fatalf("create file symlink: %v", err)
	}

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "music-test",
		Title:   "Music Test",
		RootDir: root,
		Mounts: map[string]config.MountConfig{
			"authoring": {
				Path:     "authoring/assets",
				ReadOnly: true, // readonly mount still allows explicitly allowlisted uploadDirs
				UploadDirs: []config.MountUploadRule{
					{
						Path:        "music/masters",
						Extensions:  []string{".wav", ".ogg", ".mp3", ".flac"},
						MaxSizeMB:   1,
						AllowSubdir: false,
					},
					{
						Path:        "music/stems",
						Extensions:  []string{".wav"},
						MaxSizeMB:   1,
						AllowSubdir: true,
					},
				},
			},
			"runtime": {
				Path:     "content/game",
				ReadOnly: true,
			},
		},
		Stores: config.StoresConfig{
			SQLite:        filepath.Join(root, ".asset-studio", "studio.sqlite3"),
			ConceptImages: filepath.Join(root, ".asset-studio", "concepts"),
		},
	}

	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}})
	if err != nil {
		t.Fatalf("New server: %v", err)
	}
	defer srv.Close()

	// 1. GET upload status
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/p/music-test/mounts/authoring/upload", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET upload status: %d %s", rec.Code, rec.Body.String())
	}
	var statusResp struct {
		Mount      string `json:"mount"`
		CanWrite   bool   `json:"canWrite"`
		UploadDirs []any  `json:"uploadDirs"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &statusResp); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if !statusResp.CanWrite || len(statusResp.UploadDirs) != 2 {
		t.Fatalf("unexpected upload status: %+v", statusResp)
	}

	// 2. Mount without uploadDirs is rejected (403)
	rec = httptest.NewRecorder()
	req := newMultipartUploadRequest(t, "/api/v1/p/music-test/mounts/runtime/upload", "foo.wav", "foo.wav", []byte("RIFF"), false)
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for mount without uploadDirs, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Valid multipart upload into music/masters (case-insensitive extension)
	payload := []byte("RIFF-fake-wav-data-0123456789")
	expectedHash := sha256.Sum256(payload)
	rec = httptest.NewRecorder()
	req = newMultipartUploadRequest(t, "/api/v1/p/music-test/mounts/authoring/upload", "music/masters/Town_Theme.WAV", "Town_Theme.WAV", payload, false)
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 Created, got %d: %s", rec.Code, rec.Body.String())
	}
	var upResp struct {
		OK          bool   `json:"ok"`
		Path        string `json:"path"`
		Size        int64  `json:"size"`
		SHA256      string `json:"sha256"`
		Overwritten bool   `json:"overwritten"`
		MediaURL    string `json:"mediaUrl"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &upResp); err != nil {
		t.Fatalf("decode upload response: %v", err)
	}
	if !upResp.OK || upResp.Path != "music/masters/Town_Theme.WAV" || upResp.Size != int64(len(payload)) || upResp.SHA256 != hex.EncodeToString(expectedHash[:]) || upResp.Overwritten {
		t.Fatalf("unexpected upload response: %+v", upResp)
	}
	diskBytes, err := os.ReadFile(filepath.Join(mastersDir, "Town_Theme.WAV"))
	if err != nil || !bytes.Equal(diskBytes, payload) {
		t.Fatalf("disk file mismatch: err=%v bytes=%q", err, string(diskBytes))
	}

	// 4. Overwrite refused without overwrite=true (409)
	rec = httptest.NewRecorder()
	req = newMultipartUploadRequest(t, "/api/v1/p/music-test/mounts/authoring/upload", "music/masters/Town_Theme.WAV", "Town_Theme.WAV", []byte("new"), false)
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict on overwrite=false, got %d: %s", rec.Code, rec.Body.String())
	}

	// 5. Overwrite succeeds with overwrite=true (200)
	payload2 := []byte("RIFF-updated-wav")
	rec = httptest.NewRecorder()
	req = newMultipartUploadRequest(t, "/api/v1/p/music-test/mounts/authoring/upload", "music/masters/Town_Theme.WAV", "Town_Theme.WAV", payload2, true)
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK on overwrite=true, got %d: %s", rec.Code, rec.Body.String())
	}
	diskBytes, _ = os.ReadFile(filepath.Join(mastersDir, "Town_Theme.WAV"))
	if !bytes.Equal(diskBytes, payload2) {
		t.Fatalf("expected overwritten content, got %q", string(diskBytes))
	}

	// 6. Raw binary upload with query params
	rawReq := httptest.NewRequest(http.MethodPost, "/api/v1/p/music-test/mounts/authoring/upload?path=music/masters/ambient.ogg", strings.NewReader("OggS-test"))
	rawReq.Header.Set("Content-Type", "application/octet-stream")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, rawReq)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for raw binary upload, got %d: %s", rec.Code, rec.Body.String())
	}

	// 7. Path traversal & allowlist rejections
	badCases := []struct {
		name     string
		relPath  string
		wantCode int
	}{
		{"dotdot traversal", "music/masters/../../evil.wav", http.StatusBadRequest},
		{"leading slash", "/music/masters/evil.wav", http.StatusBadRequest},
		{"backslash", `music\masters\evil.wav`, http.StatusBadRequest},
		{"outside uploadDirs", "other/evil.wav", http.StatusForbidden},
		{"nested when allowSubdir=false", "music/masters/sub/song.wav", http.StatusForbidden},
		{"disallowed extension", "music/masters/script.exe", http.StatusBadRequest},
		{"symlink dir escape", "music/stems/escape/pwn.wav", http.StatusForbidden},
		{"symlink file target", "music/masters/link.wav", http.StatusForbidden},
	}
	for _, tc := range badCases {
		rec = httptest.NewRecorder()
		req = newMultipartUploadRequest(t, "/api/v1/p/music-test/mounts/authoring/upload", tc.relPath, "f.wav", []byte("x"), true)
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != tc.wantCode {
			t.Errorf("%s (%q): expected HTTP %d, got %d: %s", tc.name, tc.relPath, tc.wantCode, rec.Code, rec.Body.String())
		}
	}

	// 8. Nested subdir succeeds when allowSubdir=true
	rec = httptest.NewRecorder()
	req = newMultipartUploadRequest(t, "/api/v1/p/music-test/mounts/authoring/upload", "music/stems/battle/drums.wav", "drums.wav", []byte("RIFF-drums"), false)
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for allowSubdir=true, got %d: %s", rec.Code, rec.Body.String())
	}

	// 9. Size limit exceeded (maxSizeMB = 1 -> 1 MiB + 16 bytes rejected with 413, no temp files left behind)
	oversized := bytes.Repeat([]byte("A"), 1*1024*1024+16)
	rec = httptest.NewRecorder()
	req = newMultipartUploadRequest(t, "/api/v1/p/music-test/mounts/authoring/upload", "music/masters/too_big.wav", "too_big.wav", oversized, false)
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 Request Entity Too Large, got %d: %s", rec.Code, rec.Body.String())
	}
	entries, _ := os.ReadDir(mastersDir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".studio-upload-") || e.Name() == "too_big.wav" {
			t.Fatalf("unexpected leftover file after oversized upload: %s", e.Name())
		}
	}
}

func TestMountUploadWorktreeMainGuard(t *testing.T) {
	root := t.TempDir()
	mastersDir := filepath.Join(root, "authoring", "assets", "music", "masters")
	if err := os.MkdirAll(mastersDir, 0o755); err != nil {
		t.Fatalf("mkdir masters: %v", err)
	}

	cfg := &config.ProjectConfig{
		Schema:  config.ProjectSchema,
		Project: "wt-upload",
		Title:   "WT Upload",
		RootDir: root,
		Mounts: map[string]config.MountConfig{
			"authoring": {
				Path: "authoring/assets",
				UploadDirs: []config.MountUploadRule{
					{Path: "music/masters", Extensions: []string{".wav"}, MaxSizeMB: 5},
				},
			},
		},
		Worktrees: &config.WorktreesConfig{
			Enabled: true,
		},
		Stores: config.StoresConfig{
			SQLite:        filepath.Join(root, ".asset-studio", "studio.sqlite3"),
			ConceptImages: filepath.Join(root, ".asset-studio", "concepts"),
		},
	}

	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}})
	if err != nil {
		t.Fatalf("New server: %v", err)
	}
	defer srv.Close()

	// 1. Main checkout is guarded by default (403)
	rec := httptest.NewRecorder()
	req := newMultipartUploadRequest(t, "/api/v1/p/wt-upload/mounts/authoring/upload", "music/masters/song.wav", "song.wav", []byte("RIFF"), false)
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on guarded main checkout, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Unlocking main checkout via X-Studio-Allow-Main-Edit succeeds (201)
	rec = httptest.NewRecorder()
	req = newMultipartUploadRequest(t, "/api/v1/p/wt-upload/mounts/authoring/upload", "music/masters/song.wav", "song.wav", []byte("RIFF"), false)
	req.Header.Set("X-Studio-Allow-Main-Edit", "true")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 with X-Studio-Allow-Main-Edit: true, got %d: %s", rec.Code, rec.Body.String())
	}

	// 3. Worktree runtime bypasses main-checkout guard automatically
	srv.mu.Lock()
	rt := srv.projects["wt-upload"]
	rt.IsWorktree = true
	rt.WorktreeID = "feat-music"
	srv.mu.Unlock()

	rec = httptest.NewRecorder()
	req = newMultipartUploadRequest(t, "/api/v1/p/wt-upload/mounts/authoring/upload", "music/masters/wt_song.wav", "wt_song.wav", []byte("RIFF-wt"), false)
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 on worktree runtime without allowMainEdit header, got %d: %s", rec.Code, rec.Body.String())
	}
}
