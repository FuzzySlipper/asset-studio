package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

type hubProjectInfo struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	RootDir string `json:"rootDir"`
}

func defaultHubConfigPath() string {
	if env := strings.TrimSpace(os.Getenv("ASSET_STUDIO_HUB")); env != "" {
		if _, err := os.Stat(env); err == nil {
			return env
		}
	}
	cfgHome := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME"))
	if cfgHome == "" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			cfgHome = filepath.Join(home, ".config")
		}
	}
	if cfgHome != "" {
		cand := filepath.Join(cfgHome, "asset-studio", "hub.json")
		if _, err := os.Stat(cand); err == nil {
			return cand
		}
	}
	if root := findRepoRoot(); root != "" {
		cand := filepath.Join(root, "hub.json")
		if _, err := os.Stat(cand); err == nil {
			return cand
		}
	}
	return ""
}

func listHubProjects() ([]hubProjectInfo, string) {
	hubPath := defaultHubConfigPath()
	if hubPath == "" {
		return nil, ""
	}
	projects, err := config.LoadHub(hubPath)
	if err != nil {
		return nil, hubPath
	}
	out := make([]hubProjectInfo, 0, len(projects))
	for _, p := range projects {
		out = append(out, hubProjectInfo{
			ID:      p.Project,
			Title:   p.Title,
			RootDir: p.RootDir,
		})
	}
	return out, hubPath
}

// resolveProjectDir resolves a target project directory from either --project (Hub ID or path) or --dir.
func resolveProjectDir(projectRef, dirFlag string) (string, error) {
	ref := strings.TrimSpace(projectRef)
	if ref != "" {
		if info, err := os.Stat(ref); err == nil && info.IsDir() {
			return ref, nil
		}
		projects, hubPath := listHubProjects()
		for _, p := range projects {
			if strings.EqualFold(p.ID, ref) || strings.EqualFold(p.Title, ref) {
				return p.RootDir, nil
			}
		}
		if len(projects) > 0 {
			ids := make([]string, 0, len(projects))
			for _, p := range projects {
				ids = append(ids, p.ID)
			}
			return "", fmt.Errorf("project %q not found in %s (available: %s)", ref, hubPath, strings.Join(ids, ", "))
		}
		return "", fmt.Errorf("project %q not found (not a directory and no hub.json discovered)", ref)
	}
	if strings.TrimSpace(dirFlag) != "" {
		return dirFlag, nil
	}
	return ".", nil
}
