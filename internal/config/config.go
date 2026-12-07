package config

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const ProjectSchema = "asset-studio/1"

// MountConfig maps a named URL mount (/media/<name>/) to a directory inside a project.
type MountConfig struct {
	Path     string `json:"path"`
	ReadOnly bool   `json:"readonly,omitempty"`
}

// StoresConfig controls where gitignored SQLite and concept image blobs live.
type StoresConfig struct {
	SQLite        string `json:"sqlite,omitempty"`
	ConceptImages string `json:"conceptImages,omitempty"`
}

// FeedConfig configures optional proof publishing to art-proof-viewer /feed.
type FeedConfig struct {
	URL string `json:"url"`
}

// CategoryRule maps runtime and authoring directories into a logical catalog category.
type CategoryRule struct {
	ID         string   `json:"id"`
	Label      string   `json:"label,omitempty"`
	Runtime    string   `json:"runtime,omitempty"`
	Authoring  string   `json:"authoring,omitempty"`
	Extensions []string `json:"extensions,omitempty"`
}

// CatalogConfig configures asset discovery and provenance auditing.
type CatalogConfig struct {
	EnforceFullCoverage bool           `json:"enforceFullCoverage,omitempty"`
	Categories          []CategoryRule `json:"categories,omitempty"`
	ProvenanceGlobs     []string       `json:"provenanceGlobs,omitempty"`
	Ignore              []string       `json:"ignore,omitempty"`
}

// PipelinesConfig configures pipeline workspace and generation hosts.
type PipelinesConfig struct {
	Workspace string   `json:"workspace,omitempty"`
	ComfyURL  string   `json:"comfyUrl,omitempty"`
	GPUHosts  []string `json:"gpuHosts,omitempty"`
}

// PluginProxyConfig configures an optional lazy-started sidecar HTTP service for a game plugin.
type PluginProxyConfig struct {
	Prefix     string   `json:"prefix"`
	Command    []string `json:"command,omitempty"`
	TargetURL  string   `json:"targetUrl,omitempty"`
	HealthPath string   `json:"healthPath,omitempty"`
}

// PluginConfig registers a game-specific UI extension and optional API sidecar.
type PluginConfig struct {
	ID       string             `json:"id"`
	Label    string             `json:"label"`
	UIModule string             `json:"uiModule,omitempty"`
	Slots    []string           `json:"slots,omitempty"`
	APIProxy *PluginProxyConfig `json:"apiProxy,omitempty"`
}

// ProjectConfig represents an `asset-studio.json` project manifest.
type ProjectConfig struct {
	Schema    string                 `json:"schema"`
	Project   string                 `json:"project"`
	Title     string                 `json:"title,omitempty"`
	Mounts    map[string]MountConfig `json:"mounts,omitempty"`
	Stores    StoresConfig           `json:"stores,omitempty"`
	Style     string                 `json:"style,omitempty"`
	Feed      *FeedConfig            `json:"feed,omitempty"`
	Catalog   CatalogConfig          `json:"catalog,omitempty"`
	Pipelines PipelinesConfig        `json:"pipelines,omitempty"`
	Plugins   []PluginConfig         `json:"plugins,omitempty"`

	// Runtime resolved fields (not serialized into asset-studio.json)
	RootDir    string `json:"-"`
	ConfigPath string `json:"-"`
}

// HubProjectEntry references one project inside a multi-project hub.json.
type HubProjectEntry struct {
	ID   string `json:"id,omitempty"`
	Path string `json:"path"`
}

// HubConfig defines multiple projects served under one `studio serve --hub` instance.
type HubConfig struct {
	Schema   string            `json:"schema"`
	Projects []HubProjectEntry `json:"projects"`
}

// LoadProject loads `asset-studio.json` from dir (or synthesizes a clean default workspace config if absent).
func LoadProject(dir string) (*ProjectConfig, error) {
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(absDir)
	if err != nil {
		return nil, fmt.Errorf("project directory %s: %w", absDir, err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%s is not a directory", absDir)
	}

	cfgPath := filepath.Join(absDir, "asset-studio.json")
	cfg := &ProjectConfig{}
	if raw, readErr := os.ReadFile(cfgPath); readErr == nil {
		if err := json.Unmarshal(raw, cfg); err != nil {
			return nil, fmt.Errorf("parse %s: %w", cfgPath, err)
		}
		cfg.ConfigPath = cfgPath
	} else if !os.IsNotExist(readErr) {
		return nil, readErr
	}

	if cfg.Schema == "" {
		cfg.Schema = ProjectSchema
	}
	if strings.TrimSpace(cfg.Project) == "" {
		cfg.Project = sanitizeID(filepath.Base(absDir))
	}
	if cfg.Title == "" {
		cfg.Title = cfg.Project
	}
	if len(cfg.Mounts) == 0 {
		cfg.Mounts = map[string]MountConfig{
			"workspace": {Path: "."},
		}
	}
	if cfg.Stores.SQLite == "" {
		cfg.Stores.SQLite = filepath.Join(".asset-studio", "studio.sqlite3")
	}
	if cfg.Stores.ConceptImages == "" {
		cfg.Stores.ConceptImages = filepath.Join(".asset-studio", "concept-images")
	}
	cfg.RootDir = absDir
	return cfg, nil
}

// LoadHub loads a hub.json file and resolves every listed project.
func LoadHub(hubFile string) ([]*ProjectConfig, error) {
	absHub, err := filepath.Abs(hubFile)
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(absHub)
	if err != nil {
		return nil, fmt.Errorf("read hub config %s: %w", absHub, err)
	}
	var hub HubConfig
	if err := json.Unmarshal(raw, &hub); err != nil {
		return nil, fmt.Errorf("parse hub config %s: %w", absHub, err)
	}
	if len(hub.Projects) == 0 {
		return nil, fmt.Errorf("hub config %s lists no projects", absHub)
	}
	hubDir := filepath.Dir(absHub)
	seen := map[string]bool{}
	out := make([]*ProjectConfig, 0, len(hub.Projects))
	for _, entry := range hub.Projects {
		p := entry.Path
		if !filepath.IsAbs(p) {
			p = filepath.Join(hubDir, p)
		}
		proj, err := LoadProject(p)
		if err != nil {
			return nil, fmt.Errorf("load hub project %q (%s): %w", entry.ID, p, err)
		}
		if entry.ID != "" {
			proj.Project = sanitizeID(entry.ID)
		}
		if seen[proj.Project] {
			return nil, fmt.Errorf("duplicate project id %q in hub %s", proj.Project, absHub)
		}
		seen[proj.Project] = true
		out = append(out, proj)
	}
	return out, nil
}

// ResolvePath resolves a project-relative path inside cfg.RootDir.
func (c *ProjectConfig) ResolvePath(rel string) string {
	if filepath.IsAbs(rel) {
		return filepath.Clean(rel)
	}
	return filepath.Join(c.RootDir, rel)
}

func sanitizeID(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == ' ' || r == '.' {
			b.WriteByte('-')
		}
	}
	res := strings.Trim(b.String(), "-")
	if res == "" {
		return "workspace"
	}
	return res
}
