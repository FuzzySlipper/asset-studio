package catalog

import (
	"encoding/json"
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
	var out []DiskReviewFlag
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
