package pipeline

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const PipelineDocsDir = "docs/pipelines"

var validTopicRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*$`)

// DocSummary summarizes one stage or standalone playbook in docs/pipelines/.
type DocSummary struct {
	ID        string   `json:"id"`
	Label     string   `json:"label,omitempty"`
	Track     Track    `json:"track,omitempty"`
	Summary   string   `json:"summary,omitempty"`
	Kernel    string   `json:"kernel,omitempty"`
	KeyFlags  []string `json:"key_flags,omitempty"`
	DocPath   string   `json:"doc_path"`
	DocExists bool     `json:"doc_exists"`
}

// StageDescription combines live StageDef metadata with its colocated markdown playbook.
type StageDescription struct {
	ID        string    `json:"id"`
	Stage     *StageDef `json:"stage,omitempty"`
	DocPath   string    `json:"doc_path"`
	DocExists bool      `json:"doc_exists"`
	Markdown  string    `json:"markdown,omitempty"`
}

// ResolveDocPath returns the repo-relative and absolute path to a stage/topic playbook.
func ResolveDocPath(repoRoot, id string) (rel string, abs string, err error) {
	id = strings.TrimSpace(strings.ToLower(id))
	if !validTopicRe.MatchString(id) {
		return "", "", fmt.Errorf("invalid pipeline stage/topic id %q (use lowercase letters, digits, '-', '_', '.')", id)
	}
	if def, ok := StageByID(id); ok && def.Doc != "" {
		rel = filepath.ToSlash(def.Doc)
	} else {
		rel = filepath.ToSlash(filepath.Join(PipelineDocsDir, id+".md"))
	}
	abs = filepath.Join(repoRoot, filepath.FromSlash(rel))
	return rel, abs, nil
}

// ListDocs returns all canonical stages plus any standalone topic playbooks in docs/pipelines/.
func ListDocs(repoRoot string) []DocSummary {
	seen := map[string]bool{}
	var out []DocSummary
	for _, s := range CanonicalStages {
		rel, abs, _ := ResolveDocPath(repoRoot, s.ID)
		_, statErr := os.Stat(abs)
		out = append(out, DocSummary{
			ID:        s.ID,
			Label:     s.Label,
			Track:     s.Track,
			Summary:   s.Summary,
			Kernel:    s.Kernel,
			KeyFlags:  s.KeyFlags,
			DocPath:   rel,
			DocExists: statErr == nil,
		})
		seen[s.ID] = true
		if s.Doc != "" {
			base := strings.TrimSuffix(filepath.Base(s.Doc), ".md")
			seen[base] = true
		}
	}

	docsDir := filepath.Join(repoRoot, filepath.FromSlash(PipelineDocsDir))
	entries, err := os.ReadDir(docsDir)
	if err == nil {
		var extras []DocSummary
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".md") || strings.EqualFold(e.Name(), "README.md") {
				continue
			}
			id := strings.TrimSuffix(e.Name(), ".md")
			if seen[id] {
				continue
			}
			extras = append(extras, DocSummary{
				ID:        id,
				Summary:   "Standalone pipeline playbook",
				DocPath:   filepath.ToSlash(filepath.Join(PipelineDocsDir, e.Name())),
				DocExists: true,
			})
		}
		sort.Slice(extras, func(i, j int) bool { return extras[i].ID < extras[j].ID })
		out = append(out, extras...)
	}
	return out
}

// DescribeStage loads live stage metadata and the colocated docs/pipelines/<id>.md playbook.
func DescribeStage(repoRoot, id string) (*StageDescription, error) {
	rel, abs, err := ResolveDocPath(repoRoot, id)
	if err != nil {
		return nil, err
	}
	desc := &StageDescription{
		ID:      strings.TrimSpace(strings.ToLower(id)),
		DocPath: rel,
	}
	if def, ok := StageByID(desc.ID); ok {
		d := def
		desc.Stage = &d
	}
	if raw, err := os.ReadFile(abs); err == nil {
		desc.DocExists = true
		desc.Markdown = string(raw)
	} else if desc.Stage == nil {
		return nil, fmt.Errorf("unknown pipeline stage or playbook %q (run `studio pipeline describe` to list available stages/docs)", id)
	}
	return desc, nil
}

// AppendNote appends a dated bullet under `## Dev Log` in docs/pipelines/<id>.md (creating a stub playbook if needed).
func AppendNote(repoRoot, id, message string) (relPath string, entry string, err error) {
	message = strings.TrimSpace(message)
	if message == "" {
		return "", "", fmt.Errorf("note message cannot be empty")
	}
	rel, abs, err := ResolveDocPath(repoRoot, id)
	if err != nil {
		return "", "", err
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return "", "", err
	}

	dateStr := time.Now().Format("2006-01-02")
	entry = fmt.Sprintf("- %s: %s", dateStr, message)

	var content string
	if raw, readErr := os.ReadFile(abs); readErr == nil {
		content = string(raw)
	} else {
		title := fmt.Sprintf("# Pipeline `%s`", id)
		var metaLines []string
		if def, ok := StageByID(id); ok {
			title = fmt.Sprintf("# Stage `%s` — %s", def.ID, def.Label)
			if def.Kernel != "" {
				metaLines = append(metaLines, fmt.Sprintf("- **Kernel:** `%s`", def.Kernel))
			}
			if def.Summary != "" {
				metaLines = append(metaLines, fmt.Sprintf("- **Summary:** %s", def.Summary))
			}
		}
		var b strings.Builder
		b.WriteString(title + "\n\n")
		for _, ml := range metaLines {
			b.WriteString(ml + "\n")
		}
		if len(metaLines) > 0 {
			b.WriteString("\n")
		}
		b.WriteString("## Dev Log\n\n")
		content = b.String()
	}

	// Insert right after the `## Dev Log` heading (newest entry at top of Dev Log) or append a new section.
	const heading = "## Dev Log"
	if idx := strings.Index(content, heading); idx >= 0 {
		afterHeading := idx + len(heading)
		// Find end of heading line
		nl := strings.IndexByte(content[afterHeading:], '\n')
		if nl < 0 {
			content = content + "\n\n" + entry + "\n"
		} else {
			insertAt := afterHeading + nl + 1
			// Skip a single blank line after heading if present
			if insertAt < len(content) && content[insertAt] == '\n' {
				insertAt++
			} else {
				entry = "\n" + entry
			}
			content = content[:insertAt] + entry + "\n" + content[insertAt:]
		}
	} else {
		if !strings.HasSuffix(content, "\n") {
			content += "\n"
		}
		content += "\n" + heading + "\n\n" + entry + "\n"
	}

	if err := os.WriteFile(abs, []byte(content), 0o644); err != nil {
		return "", "", err
	}
	return rel, strings.TrimSpace(entry), nil
}
