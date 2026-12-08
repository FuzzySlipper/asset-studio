package embedsync

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// BundleInfo describes one built self-contained Web Component bundle from dist/embed.
type BundleInfo struct {
	JS        string   `json:"js"`
	JSBytes   int64    `json:"jsBytes"`
	JSSha256  string   `json:"jsSha256"`
	CSS       string   `json:"css"`
	CSSBytes  int64    `json:"cssBytes"`
	CSSSha256 string   `json:"cssSha256"`
	Assets    []string `json:"assets,omitempty"`
}

// SourceMeta records the asset-studio build provenance.
type SourceMeta struct {
	Commit *string `json:"commit"`
	Dirty  bool    `json:"dirty"`
}

// EmbedManifest mirrors dist/embed/embed-manifest.json.
type EmbedManifest struct {
	Schema  string                `json:"schema"`
	BuiltAt string                `json:"builtAt"`
	Source  SourceMeta            `json:"source"`
	Bundles map[string]BundleInfo `json:"bundles"`
}

// ExportOptions configures studio export-embed.
type ExportOptions struct {
	SourceDir   string
	TargetDir   string
	Only        []string
	IncludeMaps bool
}

// ExportedFile records one synced artifact in the consumer target directory.
type ExportedFile struct {
	Name   string `json:"name"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

// ExportResult is written both to stdout (--json) and <target>/asset-studio-embed.json.
type ExportResult struct {
	Schema     string         `json:"schema"`
	ExportedAt string         `json:"exportedAt"`
	Source     SourceMeta     `json:"source"`
	Bundles    []string       `json:"bundles"`
	TargetDir  string         `json:"targetDir"`
	Files      []ExportedFile `json:"files"`
}

// Export copies selected pre-built standalone Web Component bundles from SourceDir into TargetDir
// and stamps an atomic asset-studio-embed.json manifest with SHA-256 checksums.
func Export(opts ExportOptions) (*ExportResult, error) {
	if strings.TrimSpace(opts.SourceDir) == "" {
		return nil, errors.New("source directory is required")
	}
	if strings.TrimSpace(opts.TargetDir) == "" {
		return nil, errors.New("target directory is required")
	}

	manifestPath := filepath.Join(opts.SourceDir, "embed-manifest.json")
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return nil, fmt.Errorf("read embed manifest %s (run `pnpm build:embed` first): %w", manifestPath, err)
	}
	var manifest EmbedManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return nil, fmt.Errorf("parse embed manifest %s: %w", manifestPath, err)
	}
	if len(manifest.Bundles) == 0 {
		return nil, fmt.Errorf("embed manifest %s lists no bundles", manifestPath)
	}

	selected := make([]string, 0, len(manifest.Bundles))
	if len(opts.Only) == 0 {
		for id := range manifest.Bundles {
			if id == "all" {
				continue // default exports individual modular bundles unless --only all is asked
			}
			selected = append(selected, id)
		}
	} else {
		seen := map[string]bool{}
		for _, rawID := range opts.Only {
			id := strings.TrimSpace(strings.ToLower(rawID))
			if id == "" || seen[id] {
				continue
			}
			if _, ok := manifest.Bundles[id]; !ok {
				known := make([]string, 0, len(manifest.Bundles))
				for k := range manifest.Bundles {
					known = append(known, k)
				}
				sort.Strings(known)
				return nil, fmt.Errorf("unknown bundle %q (available: %s)", id, strings.Join(known, ", "))
			}
			seen[id] = true
			selected = append(selected, id)
		}
	}
	sort.Strings(selected)
	if len(selected) == 0 {
		return nil, errors.New("no bundles selected for export")
	}

	if err := os.MkdirAll(opts.TargetDir, 0o755); err != nil {
		return nil, fmt.Errorf("create target dir %s: %w", opts.TargetDir, err)
	}

	files := make([]ExportedFile, 0, len(selected)*2)
	copied := map[string]bool{}
	for _, id := range selected {
		b := manifest.Bundles[id]
		names := []string{b.JS, b.CSS}
		names = append(names, b.Assets...)
		if opts.IncludeMaps {
			mapName := b.JS + ".map"
			if _, statErr := os.Stat(filepath.Join(opts.SourceDir, mapName)); statErr == nil {
				names = append(names, mapName)
			}
		}
		for _, name := range names {
			if name == "" || copied[name] {
				continue
			}
			copied[name] = true
			src := filepath.Join(opts.SourceDir, name)
			dst := filepath.Join(opts.TargetDir, name)
			n, sum, copyErr := copyFileAtomic(src, dst)
			if copyErr != nil {
				return nil, fmt.Errorf("copy %s: %w", name, copyErr)
			}
			files = append(files, ExportedFile{
				Name:   name,
				Bytes:  n,
				SHA256: sum,
			})
		}
	}

	absTarget, _ := filepath.Abs(opts.TargetDir)
	res := &ExportResult{
		Schema:     "asset-studio-embed-export/1",
		ExportedAt: time.Now().UTC().Format(time.RFC3339),
		Source:     manifest.Source,
		Bundles:    selected,
		TargetDir:  absTarget,
		Files:      files,
	}

	encoded, err := json.MarshalIndent(res, "", "  ")
	if err != nil {
		return nil, err
	}
	encoded = append(encoded, '\n')
	if err := writeFileAtomic(filepath.Join(opts.TargetDir, "asset-studio-embed.json"), encoded); err != nil {
		return nil, fmt.Errorf("write target manifest: %w", err)
	}
	return res, nil
}

func copyFileAtomic(src, dst string) (int64, string, error) {
	in, err := os.Open(src)
	if err != nil {
		return 0, "", err
	}
	defer in.Close()

	tmp, err := os.CreateTemp(filepath.Dir(dst), ".as-embed-*")
	if err != nil {
		return 0, "", err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), in)
	if err != nil {
		_ = tmp.Close()
		return 0, "", err
	}
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return 0, "", err
	}
	if err := tmp.Close(); err != nil {
		return 0, "", err
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		return 0, "", err
	}
	cleanup = false
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

func writeFileAtomic(dst string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".as-manifest-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, dst); err != nil {
		return err
	}
	cleanup = false
	return nil
}
