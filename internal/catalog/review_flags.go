package catalog

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// DiskReviewFlag represents a human-to-agent flag stored in `source/**/review-flags.json`.
type DiskReviewFlag struct {
	ID         string `json:"id"`
	AssetID    string `json:"assetId"`
	SourceFile string `json:"sourceFile"`
	Kind       string `json:"kind"` // fx | puppet | general
	Tag        string `json:"tag"`
	Note       string `json:"note"`
	Status     string `json:"status"` // open | resolved
	Author     string `json:"author,omitempty"`
	CreatedAt  string `json:"createdAt,omitempty"`
}

// ScanReviewFlags aggregates all `review-flags.json` files under rootDir (e.g. source/fx/*/review-flags.json & source/puppets/*/review-flags.json).
func ScanReviewFlags(rootDir string) []DiskReviewFlag {
	out := make([]DiskReviewFlag, 0)
	_ = filepath.WalkDir(rootDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if defaultIgnoreDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Name() != "review-flags.json" {
			return nil
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return nil
		}
		raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
		rel, _ := filepath.Rel(rootDir, p)
		rel = filepath.ToSlash(rel)
		parentDir := filepath.Base(filepath.Dir(p))
		kind := "general"
		if strings.Contains(rel, "/fx/") {
			kind = "fx"
		} else if strings.Contains(rel, "/puppets/") {
			kind = "puppet"
		}
		assetID := kind + "/" + parentDir

		var entries []map[string]any
		if json.Unmarshal(raw, &entries) != nil {
			var wrapper struct {
				Flags []map[string]any `json:"flags"`
			}
			if json.Unmarshal(raw, &wrapper) == nil {
				entries = wrapper.Flags
			}
		}
		for i, item := range entries {
			id, _ := item["id"].(string)
			if id == "" {
				id = filepath.ToSlash(rel) + "#" + strconv.Itoa(i)
			}
			tag, _ := item["tag"].(string)
			if tag == "" {
				tag, _ = item["category"].(string)
			}
			note, _ := item["note"].(string)
			if note == "" {
				note, _ = item["message"].(string)
			}
			if note == "" {
				note, _ = item["text"].(string)
			}
			status, _ := item["status"].(string)
			if status == "" {
				if resolved, ok := item["resolved"].(bool); ok && resolved {
					status = "resolved"
				} else {
					status = "open"
				}
			}
			author, _ := item["author"].(string)
			created, _ := item["createdAt"].(string)
			if created == "" {
				created, _ = item["created_at"].(string)
			}
			out = append(out, DiskReviewFlag{
				ID:         id,
				AssetID:    assetID,
				SourceFile: rel,
				Kind:       kind,
				Tag:        tag,
				Note:       note,
				Status:     status,
				Author:     author,
				CreatedAt:  created,
			})
		}
		return nil
	})
	sort.Slice(out, func(i, j int) bool { return out[i].SourceFile < out[j].SourceFile })
	return out
}

// ResolveReviewFlag marks a matching entry in a project-relative review-flags.json file as resolved.
func ResolveReviewFlag(rootDir, sourceFile, flagID string) error {
	if strings.TrimSpace(sourceFile) == "" || strings.TrimSpace(flagID) == "" {
		return fmt.Errorf("sourceFile and id are required")
	}
	if filepath.Base(sourceFile) != "review-flags.json" {
		return fmt.Errorf("refusing to modify non-review-flags file %q", sourceFile)
	}
	absRoot, err := filepath.Abs(rootDir)
	if err != nil {
		return err
	}
	absTarget, err := filepath.Abs(filepath.Join(absRoot, filepath.Clean(sourceFile)))
	if err != nil {
		return err
	}
	relCheck, err := filepath.Rel(absRoot, absTarget)
	if err != nil || strings.HasPrefix(relCheck, "..") {
		return fmt.Errorf("path %q escapes project root", sourceFile)
	}
	raw, err := os.ReadFile(absTarget)
	if err != nil {
		return err
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	relSlash := filepath.ToSlash(relCheck)

	markMatch := func(items []map[string]any) bool {
		matched := false
		for i, item := range items {
			id, _ := item["id"].(string)
			fallbackID := relSlash + "#" + strconv.Itoa(i)
			if id == flagID || fallbackID == flagID {
				item["status"] = "resolved"
				item["resolved"] = true
				matched = true
			}
		}
		return matched
	}

	var outDoc any
	var arr []map[string]any
	if json.Unmarshal(raw, &arr) == nil {
		if !markMatch(arr) {
			return fmt.Errorf("flag %q not found in %s", flagID, sourceFile)
		}
		outDoc = arr
	} else {
		var wrapper map[string]any
		if err := json.Unmarshal(raw, &wrapper); err != nil {
			return fmt.Errorf("parse %s: %w", sourceFile, err)
		}
		rawFlags, ok := wrapper["flags"].([]any)
		if !ok {
			return fmt.Errorf("%s has no flags array", sourceFile)
		}
		items := make([]map[string]any, 0, len(rawFlags))
		for _, rf := range rawFlags {
			if m, ok := rf.(map[string]any); ok {
				items = append(items, m)
			}
		}
		if !markMatch(items) {
			return fmt.Errorf("flag %q not found in %s", flagID, sourceFile)
		}
		wrapper["flags"] = items
		outDoc = wrapper
	}

	encoded, err := json.MarshalIndent(outDoc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	tmp := absTarget + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, absTarget)
}
