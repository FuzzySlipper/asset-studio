package server

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

const defaultMountUploadMaxMB int64 = 100

// handleMountUpload serves:
//   - GET  /api/v1/p/:project/mounts/:mount/upload  (upload capabilities & write guard status)
//   - POST /api/v1/p/:project/mounts/:mount/upload  (multipart or raw binary upload into an allowlisted mount dir)
func (s *Server) handleMountUpload(rt *ProjectRuntime, mountName string, w http.ResponseWriter, r *http.Request) {
	mountName = strings.TrimSpace(mountName)
	if mountName == "" || strings.Contains(mountName, "/") {
		writeError(w, http.StatusBadRequest, "invalid mount name")
		return
	}
	mountCfg, ok := rt.Config.Mounts[mountName]
	if !ok {
		writeError(w, http.StatusNotFound, fmt.Sprintf("unknown mount %q", mountName))
		return
	}

	allowMainEdit := allowMainEditFromRequest(r)
	canWrite, writeReason, mainGuard := mountUploadWriteStatus(rt, mountCfg, allowMainEdit)

	if r.Method == http.MethodGet {
		rules := make([]map[string]any, 0, len(mountCfg.UploadDirs))
		for _, rule := range mountCfg.UploadDirs {
			maxMB := rule.MaxSizeMB
			if maxMB <= 0 {
				maxMB = defaultMountUploadMaxMB
			}
			rules = append(rules, map[string]any{
				"path":        normalizeUploadRuleDir(rule.Path),
				"extensions":  normalizeAllowedExtensions(rule.Extensions),
				"maxSizeMB":   maxMB,
				"allowSubdir": rule.AllowSubdir,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"mount":             mountName,
			"canWrite":          canWrite,
			"writeReason":       writeReason,
			"mainCheckoutGuard": mainGuard,
			"worktreeId":        rt.WorktreeID,
			"uploadDirs":        rules,
		})
		return
	}

	if !canWrite {
		writeError(w, http.StatusForbidden, writeReason)
		return
	}

	var (
		src          io.Reader
		closeSrc     func()
		rawRelPath   string
		rawDir       string
		uploadedName string
		overwrite    bool
	)

	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "multipart/form-data") {
		mr, err := r.MultipartReader()
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid multipart/form-data request: "+err.Error())
			return
		}
		// Read form fields before the file part, or stream the file part directly.
		// Clients should send `path` / `overwrite` fields before `file`, or pass them as query params.
		rawRelPath = strings.TrimSpace(r.URL.Query().Get("path"))
		rawDir = strings.TrimSpace(r.URL.Query().Get("dir"))
		overwrite = parseTruthyFlag(r.URL.Query().Get("overwrite"))

		var filePart io.ReadCloser
		for {
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				writeError(w, http.StatusBadRequest, "failed to read multipart stream: "+err.Error())
				return
			}
			name := part.FormName()
			if name == "file" {
				uploadedName = part.FileName()
				filePart = part
				break
			}
			valBytes, readErr := io.ReadAll(io.LimitReader(part, 16*1024))
			_ = part.Close()
			if readErr != nil {
				writeError(w, http.StatusBadRequest, "failed to read form field "+name)
				return
			}
			val := strings.TrimSpace(string(valBytes))
			switch name {
			case "path":
				if val != "" {
					rawRelPath = val
				}
			case "dir":
				if val != "" {
					rawDir = val
				}
			case "overwrite":
				overwrite = parseTruthyFlag(val)
			}
		}
		if filePart == nil {
			writeError(w, http.StatusBadRequest, "missing multipart 'file' field")
			return
		}
		src = filePart
		closeSrc = func() { _ = filePart.Close() }
	} else {
		rawRelPath = strings.TrimSpace(r.URL.Query().Get("path"))
		overwrite = parseTruthyFlag(r.URL.Query().Get("overwrite"))
		src = r.Body
		closeSrc = func() {}
	}
	defer closeSrc()

	if rawRelPath == "" && rawDir != "" && uploadedName != "" {
		rawRelPath = strings.TrimSuffix(rawDir, "/") + "/" + filepath.Base(strings.ReplaceAll(uploadedName, "\\", "/"))
	} else if strings.HasSuffix(rawRelPath, "/") && uploadedName != "" {
		rawRelPath = rawRelPath + filepath.Base(strings.ReplaceAll(uploadedName, "\\", "/"))
	}

	relPath, err := sanitizeUploadRelPath(rawRelPath)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	rule, matched := matchMountUploadRule(mountCfg.UploadDirs, relPath)
	if !matched {
		writeError(w, http.StatusForbidden, fmt.Sprintf("destination %q is not inside any configured uploadDirs allowlist for mount %q", relPath, mountName))
		return
	}

	if err := checkUploadExtension(rule.Extensions, relPath); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	mountRoot := rt.Config.ResolvePath(mountCfg.Path)
	destAbs, err := resolveConfinedUploadTarget(mountRoot, relPath)
	if err != nil {
		if errors.Is(err, errPathEscape) {
			writeError(w, http.StatusForbidden, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	overwritten := false
	if info, statErr := os.Lstat(destAbs); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			writeError(w, http.StatusForbidden, "refusing to overwrite a symlink target")
			return
		}
		if info.IsDir() {
			writeError(w, http.StatusConflict, "destination path is a directory")
			return
		}
		if !overwrite {
			writeError(w, http.StatusConflict, fmt.Sprintf("file %q already exists; pass overwrite=true to replace", relPath))
			return
		}
		overwritten = true
	} else if !errors.Is(statErr, os.ErrNotExist) {
		writeError(w, http.StatusInternalServerError, "stat destination failed: "+statErr.Error())
		return
	}

	maxMB := rule.MaxSizeMB
	if maxMB <= 0 {
		maxMB = defaultMountUploadMaxMB
	}
	maxBytes := maxMB * 1024 * 1024

	destDir := filepath.Dir(destAbs)
	if err := os.MkdirAll(destDir, 0o755); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create destination directory: "+err.Error())
		return
	}
	// Re-verify confinement after MkdirAll in case of races.
	if _, err := resolveConfinedUploadTarget(mountRoot, relPath); err != nil {
		writeError(w, http.StatusForbidden, err.Error())
		return
	}

	tmpFile, err := os.CreateTemp(destDir, ".studio-upload-*")
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create temp file: "+err.Error())
		return
	}
	tmpPath := tmpFile.Name()
	committed := false
	defer func() {
		if !committed {
			_ = tmpFile.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(tmpFile, hasher), io.LimitReader(src, maxBytes+1))
	if copyErr != nil {
		writeError(w, http.StatusBadRequest, "failed to read upload body: "+copyErr.Error())
		return
	}
	if written > maxBytes {
		writeError(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("file exceeds maxSizeMB limit (%d MiB)", maxMB))
		return
	}
	if err := tmpFile.Chmod(0o644); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to chmod temp file: "+err.Error())
		return
	}
	if err := tmpFile.Close(); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to close temp file: "+err.Error())
		return
	}

	if !overwritten {
		if _, err := os.Lstat(destAbs); err == nil {
			writeError(w, http.StatusConflict, fmt.Sprintf("file %q already exists; pass overwrite=true to replace", relPath))
			return
		}
	}

	if err := os.Rename(tmpPath, destAbs); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to commit uploaded file: "+err.Error())
		return
	}
	committed = true

	mediaURL := "/api/v1/p/" + url.PathEscape(rt.Config.Project) + "/media/" + url.PathEscape(mountName) + "/" + encodeURLPathSegments(relPath)
	status := http.StatusCreated
	if overwritten {
		status = http.StatusOK
	}
	writeJSON(w, status, map[string]any{
		"ok":          true,
		"mount":       mountName,
		"path":        relPath,
		"size":        written,
		"sha256":      hex.EncodeToString(hasher.Sum(nil)),
		"overwritten": overwritten,
		"mediaUrl":    mediaURL,
		"worktreeId":  rt.WorktreeID,
	})
}

var errPathEscape = errors.New("path escapes mount root")

func mountUploadWriteStatus(rt *ProjectRuntime, mountCfg config.MountConfig, allowMainEdit bool) (bool, string, bool) {
	mainGuard := rt.Config.Worktrees != nil && rt.Config.Worktrees.Enabled && !rt.IsWorktree
	if len(mountCfg.UploadDirs) == 0 {
		return false, "Mount has no configured uploadDirs allowlist", mainGuard
	}
	if mainGuard && !allowMainEdit {
		return false, "Shared main checkout is read-only by default; switch to a worktree (&wt=) to upload or unlock main editing", mainGuard
	}
	return true, "", mainGuard
}

func parseTruthyFlag(v string) bool {
	s := strings.TrimSpace(v)
	return s == "1" || strings.EqualFold(s, "true") || strings.EqualFold(s, "yes")
}

func sanitizeUploadRelPath(raw string) (string, error) {
	if raw == "" {
		return "", errors.New("missing destination path")
	}
	if strings.ContainsRune(raw, 0) {
		return "", errors.New("invalid path: NUL byte not allowed")
	}
	if strings.Contains(raw, "\\") {
		return "", errors.New("invalid path: backslashes not allowed; use forward slashes")
	}
	if strings.HasPrefix(raw, "/") {
		return "", errors.New("invalid path: must be mount-relative (no leading slash)")
	}
	if len(raw) >= 2 && raw[1] == ':' {
		return "", errors.New("invalid path: drive prefix not allowed")
	}
	parts := strings.Split(raw, "/")
	cleanParts := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("invalid path segment %q in %q", seg, raw)
		}
		cleanParts = append(cleanParts, seg)
	}
	return strings.Join(cleanParts, "/"), nil
}

func normalizeUploadRuleDir(raw string) string {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	s = strings.Trim(s, "/")
	if s == "" || s == "." {
		return "."
	}
	cleaned := path.Clean(s)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return ""
	}
	return cleaned
}

func matchMountUploadRule(rules []config.MountUploadRule, relPath string) (config.MountUploadRule, bool) {
	fileDir := path.Dir(relPath) // "." for root-level file, or "a/b"
	for _, rule := range rules {
		ruleDir := normalizeUploadRuleDir(rule.Path)
		if ruleDir == "" {
			continue
		}
		if ruleDir == "." {
			if fileDir == "." || rule.AllowSubdir {
				return rule, true
			}
			continue
		}
		if fileDir == ruleDir {
			return rule, true
		}
		if rule.AllowSubdir && strings.HasPrefix(fileDir, ruleDir+"/") {
			return rule, true
		}
	}
	return config.MountUploadRule{}, false
}

func normalizeAllowedExtensions(exts []string) []string {
	if len(exts) == 0 {
		return nil
	}
	out := make([]string, 0, len(exts))
	for _, e := range exts {
		s := strings.ToLower(strings.TrimSpace(e))
		if s == "" {
			continue
		}
		if !strings.HasPrefix(s, ".") {
			s = "." + s
		}
		out = append(out, s)
	}
	return out
}

func checkUploadExtension(allowed []string, relPath string) error {
	norm := normalizeAllowedExtensions(allowed)
	if len(norm) == 0 {
		return nil
	}
	ext := strings.ToLower(filepath.Ext(relPath))
	for _, a := range norm {
		if ext == a {
			return nil
		}
	}
	return fmt.Errorf("file extension %q is not allowed (permitted: %s)", ext, strings.Join(norm, ", "))
}

// resolveConfinedUploadTarget verifies that mountRoot and every existing ancestor along relPath
// stay strictly within the symlink-resolved mountRoot, preventing symlink escape attacks.
func resolveConfinedUploadTarget(mountRoot, relPath string) (string, error) {
	absRoot, err := filepath.Abs(mountRoot)
	if err != nil {
		return "", fmt.Errorf("invalid mount root: %w", err)
	}
	realRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			// If the mount root directory does not exist yet, resolve its nearest existing ancestor.
			realRoot = absRoot
		} else {
			return "", fmt.Errorf("failed to resolve mount root: %w", err)
		}
	}
	realRoot = filepath.Clean(realRoot)

	// Walk each path component from realRoot and verify any existing directory/symlink stays confined.
	cur := realRoot
	parts := strings.Split(relPath, "/")
	for i, seg := range parts {
		cur = filepath.Join(cur, seg)
		isLast := i == len(parts)-1
		info, statErr := os.Lstat(cur)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				// Non-existent intermediate dir or target file — safe to create under confined parent.
				continue
			}
			return "", fmt.Errorf("stat %q failed: %w", seg, statErr)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			if isLast {
				return "", fmt.Errorf("%w: target %q is a symlink", errPathEscape, relPath)
			}
			resolved, evalErr := filepath.EvalSymlinks(cur)
			if evalErr != nil {
				return "", fmt.Errorf("%w: unresolvable symlink %q", errPathEscape, seg)
			}
			if !isSubpath(realRoot, resolved) {
				return "", fmt.Errorf("%w: symlink %q resolves outside mount root", errPathEscape, seg)
			}
			cur = resolved
		} else if !isLast && !info.IsDir() {
			return "", fmt.Errorf("parent %q is not a directory", seg)
		}
	}

	if !isSubpath(realRoot, cur) {
		return "", fmt.Errorf("%w: target %q resolves outside mount root", errPathEscape, relPath)
	}
	return cur, nil
}

func isSubpath(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func encodeURLPathSegments(relPath string) string {
	parts := strings.Split(relPath, "/")
	for i, p := range parts {
		parts[i] = url.PathEscape(p)
	}
	return strings.Join(parts, "/")
}
