package parahumansync

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// ExportOptions configures `studio export-parahuman-data`.
type ExportOptions struct {
	SourceDir      string
	TargetDir      string
	IncludeSources bool
	// Overlay emits a `parahuman-overlay/1` product overlay pack (wardrobe/, garments/, faces/)
	// without requiring the shared base MPFB `.aspack` or `bone-map.json` files.
	Overlay bool
}

// FileEntry records one file inside the exported parahuman-data/1 bundle.
type FileEntry struct {
	Path   string `json:"path"`
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
	Kind   string `json:"kind"`
}

// BundleManifest is written atomically to `<target>/manifest.json`.
type BundleManifest struct {
	Schema     string      `json:"schema"`
	ExportedAt string      `json:"exportedAt"`
	TargetDir  string      `json:"targetDir,omitempty"`
	BoneMap      string      `json:"boneMap"`
	PacksDir     string      `json:"packsDir"`
	GarmentsPack string      `json:"garmentsPack,omitempty"`
	FacesIndex   string      `json:"facesIndex,omitempty"`
	Garments   string      `json:"garmentsIndex,omitempty"`
	Wardrobe   string      `json:"wardrobeIndex,omitempty"`
	TotalBytes int64       `json:"totalBytes"`
	FileCount  int         `json:"fileCount"`
	Files      []FileEntry `json:"files"`
}

// Export copies the runtime-consumable contents of `packages/parahuman-data` into TargetDir
// (skipping authoring-only directories like `wardrobe/sources` and `wardrobe/audits` unless
// IncludeSources is true) and writes an atomic `manifest.json` with SHA-256 checksums.
func Export(opts ExportOptions) (*BundleManifest, error) {
	if strings.TrimSpace(opts.SourceDir) == "" {
		return nil, errors.New("source directory is required")
	}
	if strings.TrimSpace(opts.TargetDir) == "" {
		return nil, errors.New("target directory is required")
	}

	if !opts.Overlay {
		requiredFiles := []string{
			"bone-map.json",
			filepath.Join("packs", "mesh.aspack"),
			filepath.Join("packs", "skeleton.aspack"),
			filepath.Join("packs", "targets-macro.aspack"),
			filepath.Join("packs", "targets-detail.aspack"),
		}
		for _, rel := range requiredFiles {
			if _, err := os.Stat(filepath.Join(opts.SourceDir, rel)); err != nil {
				return nil, fmt.Errorf("missing required parahuman-data file %s: %w", rel, err)
			}
		}
	}

	if err := os.MkdirAll(opts.TargetDir, 0o755); err != nil {
		return nil, fmt.Errorf("create target dir %s: %w", opts.TargetDir, err)
	}

	var entries []FileEntry
	var totalBytes int64
	hasFaces := false
	hasGarments := false
	hasGarmentsPack := false
	hasWardrobe := false

	err := filepath.WalkDir(opts.SourceDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		relOS, err := filepath.Rel(opts.SourceDir, path)
		if err != nil {
			return err
		}
		if relOS == "." {
			return nil
		}
		rel := filepath.ToSlash(relOS)

		// Skip dotfiles, package.json/node metadata, and authoring-only directories.
		base := filepath.Base(relOS)
		if strings.HasPrefix(base, ".") {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if !opts.IncludeSources && (rel == "sources" || rel == "wardrobe/sources" || rel == "wardrobe/audits" || rel == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		}
		if rel == "manifest.json" || rel == "package.json" || rel == "README.md" {
			return nil
		}

		dst := filepath.Join(opts.TargetDir, relOS)
		n, sum, err := copyAtomic(path, dst)
		if err != nil {
			return fmt.Errorf("copy %s: %w", rel, err)
		}
		kind := classifyFile(rel)
		if rel == "faces/index.json" {
			hasFaces = true
		}
		if rel == "garments/index.json" {
			hasGarments = true
		}
		if rel == "packs/garments.aspack" {
			hasGarmentsPack = true
		}
		if rel == "wardrobe/index.json" {
			hasWardrobe = true
		}
		totalBytes += n
		entries = append(entries, FileEntry{
			Path:   rel,
			Bytes:  n,
			SHA256: sum,
			Kind:   kind,
		})
		return nil
	})
	if err != nil {
		return nil, err
	}

	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })

	schema := "parahuman-data/1"
	boneMap := "bone-map.json"
	packsDir := "packs"
	if opts.Overlay {
		schema = "parahuman-overlay/1"
		boneMap = ""
		packsDir = ""
	}
	manifest := &BundleManifest{
		Schema:     schema,
		ExportedAt: time.Now().UTC().Format(time.RFC3339),
		BoneMap:    boneMap,
		PacksDir:   packsDir,
		TotalBytes: totalBytes,
		FileCount:  len(entries),
		Files:      entries,
	}
	if hasFaces {
		manifest.FacesIndex = "faces/index.json"
	}
	if hasGarments {
		manifest.Garments = "garments/index.json"
	}
	if hasGarmentsPack {
		manifest.GarmentsPack = "packs/garments.aspack"
	}
	if hasWardrobe {
		manifest.Wardrobe = "wardrobe/index.json"
	}

	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("encode manifest: %w", err)
	}
	raw = append(raw, '\n')
	manifestPath := filepath.Join(opts.TargetDir, "manifest.json")
	tmp := manifestPath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return nil, fmt.Errorf("write manifest tmp: %w", err)
	}
	if err := os.Rename(tmp, manifestPath); err != nil {
		_ = os.Remove(tmp)
		return nil, fmt.Errorf("commit manifest: %w", err)
	}

	out := *manifest
	out.TargetDir = opts.TargetDir
	return &out, nil
}

func classifyFile(rel string) string {
	switch {
	case rel == "bone-map.json":
		return "bone-map"
	case strings.HasPrefix(rel, "packs/") && strings.HasSuffix(rel, ".aspack"):
		return "aspack"
	case strings.HasPrefix(rel, "faces/"):
		return "face-layer"
	case strings.HasPrefix(rel, "garments/"):
		return "garment-texture"
	case strings.HasPrefix(rel, "wardrobe/"):
		return "wardrobe"
	default:
		return "asset"
	}
}

func copyAtomic(src, dst string) (int64, string, error) {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return 0, "", err
	}
	in, err := os.Open(src)
	if err != nil {
		return 0, "", err
	}
	defer in.Close()

	tmp := dst + ".tmp"
	out, err := os.Create(tmp)
	if err != nil {
		return 0, "", err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h), in)
	if err != nil {
		out.Close()
		_ = os.Remove(tmp)
		return 0, "", err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmp)
		return 0, "", err
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}
