package novelist

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// FindBinary locates the `novelist` CLI binary on PATH (zero hardcoded repo paths).
func FindBinary() string {
	p, err := exec.LookPath("novelist")
	if err != nil {
		return ""
	}
	return p
}

// CouncilRunRequest specifies parameters for launching `novelist council`.
type CouncilRunRequest struct {
	Book       string          `json:"book,omitempty"`
	Topic      string          `json:"topic"`
	Files      []string        `json:"files,omitempty"`
	Pages      []string        `json:"pages,omitempty"`
	Scene      string          `json:"scene,omitempty"`
	Runs       []string        `json:"runs,omitempty"`
	Rounds     int             `json:"rounds,omitempty"`
	ConfigPath string          `json:"configPath,omitempty"`
	Members    []CouncilMember `json:"members,omitempty"`
	Shepherd   *CouncilMember  `json:"shepherd,omitempty"`
}

// CouncilJob tracks one background `novelist council` invocation.
type CouncilJob struct {
	ID         string   `json:"id"`
	Book       string   `json:"book,omitempty"`
	Source     string   `json:"source"` // "book" | "local"
	Topic      string   `json:"topic"`
	Files      []string `json:"files,omitempty"`
	Pages      []string `json:"pages,omitempty"`
	Rounds     int      `json:"rounds"`
	Status     string   `json:"status"` // "running" | "completed" | "failed"
	CouncilID  string   `json:"councilId,omitempty"`
	StartedAt  string   `json:"startedAt"`
	FinishedAt string   `json:"finishedAt,omitempty"`
	Output     string   `json:"output,omitempty"`
	Error      string   `json:"error,omitempty"`
}

// Runner executes `novelist council` jobs and reads project-local council archives
// stored under `<projectRoot>/.asset-studio/councils-store/councils/`.
type Runner struct {
	mu      sync.Mutex
	rootDir string
	jobs    map[string]*CouncilJob
}

func NewRunner(projectRoot string) *Runner {
	return &Runner{
		rootDir: projectRoot,
		jobs:    make(map[string]*CouncilJob),
	}
}

func (r *Runner) localStoreDir() string {
	return filepath.Join(r.rootDir, ".asset-studio", "councils-store")
}

func (r *Runner) localCouncilsDir() string {
	return filepath.Join(r.localStoreDir(), "councils")
}

// ListJobs returns recent in-memory council jobs (newest first).
func (r *Runner) ListJobs() []CouncilJob {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]CouncilJob, 0, len(r.jobs))
	for _, j := range r.jobs {
		out = append(out, *j)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].StartedAt > out[j].StartedAt
	})
	return out
}

// ListLocalCouncils reads council archives saved in the project's local `.asset-studio/councils-store/councils/`.
func (r *Runner) ListLocalCouncils() ([]CouncilSummary, error) {
	dir := r.localCouncilsDir()
	entries, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return []CouncilSummary{}, nil
	}
	if err != nil {
		return nil, err
	}
	out := make([]CouncilSummary, 0, len(entries))
	for _, ent := range entries {
		if !ent.IsDir() || strings.HasPrefix(ent.Name(), ".") {
			continue
		}
		sum, err := readCouncilSummaryDir(filepath.Join(dir, ent.Name()), ent.Name())
		if err != nil {
			continue
		}
		out = append(out, sum)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Created != out[j].Created {
			return out[i].Created > out[j].Created
		}
		return out[i].ID > out[j].ID
	})
	return out, nil
}

// GetLocalCouncil reads a full project-local council archive (meta, brief, transcript, action items).
func (r *Runner) GetLocalCouncil(id string) (*CouncilDetail, error) {
	cleanID := filepath.Base(strings.TrimSpace(id))
	if cleanID == "" || cleanID == "." || cleanID == ".." {
		return nil, fmt.Errorf("invalid council id %q", id)
	}
	cDir := filepath.Join(r.localCouncilsDir(), cleanID)
	info, err := os.Stat(cDir)
	if err != nil || !info.IsDir() {
		return nil, os.ErrNotExist
	}
	sum, err := readCouncilSummaryDir(cDir, cleanID)
	if err != nil {
		return nil, err
	}
	briefBytes, _ := os.ReadFile(filepath.Join(cDir, "brief.md"))
	txBytes, _ := os.ReadFile(filepath.Join(cDir, "transcript.md"))
	transcript := string(txBytes)
	return &CouncilDetail{
		CouncilSummary: sum,
		Brief:          string(briefBytes),
		Transcript:     transcript,
		ActionItems:    ExtractActionItems(transcript),
	}, nil
}

// StartCouncil spawns a background `novelist council` run and returns the tracking job immediately.
func (r *Runner) StartCouncil(req CouncilRunRequest) (*CouncilJob, error) {
	bin := FindBinary()
	if bin == "" {
		return nil, fmt.Errorf("novelist binary not found on PATH")
	}
	topic := strings.TrimSpace(req.Topic)
	if topic == "" {
		return nil, fmt.Errorf("council topic is required")
	}
	rounds := req.Rounds
	if rounds <= 0 {
		rounds = 2
	}
	if rounds > 3 {
		rounds = 3
	}

	// Confine requested files within project root
	absRoot, err := filepath.Abs(r.rootDir)
	if err != nil {
		return nil, err
	}
	var resolvedFiles []string
	var relFiles []string
	for _, f := range req.Files {
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		cand := f
		if !filepath.IsAbs(cand) {
			cand = filepath.Join(absRoot, filepath.FromSlash(cand))
		}
		absFile, err := filepath.Abs(cand)
		if err != nil {
			return nil, fmt.Errorf("invalid file %q: %w", f, err)
		}
		if absFile != absRoot && !strings.HasPrefix(absFile, absRoot+string(filepath.Separator)) {
			return nil, fmt.Errorf("file %q escapes project root", f)
		}
		if _, err := os.Stat(absFile); err != nil {
			return nil, fmt.Errorf("file %q not found", f)
		}
		resolvedFiles = append(resolvedFiles, absFile)
		if rel, err := filepath.Rel(absRoot, absFile); err == nil {
			relFiles = append(relFiles, filepath.ToSlash(rel))
		}
	}

	cfgPath, cleanupCfg, err := r.prepareCouncilConfig(req, rounds)
	if err != nil {
		return nil, err
	}

	bookName := strings.TrimSpace(req.Book)
	source := "book"
	var envExtra []string
	if bookName == "" {
		source = "local"
		bookName = "studio-project"
		booksCfgPath, err := r.ensureLocalBooksConfig(absRoot)
		if err != nil {
			cleanupCfg()
			return nil, err
		}
		envExtra = append(envExtra, "NOVELIST_CONFIG="+booksCfgPath)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	jobID := fmt.Sprintf("cj-%s-%s", time.Now().UTC().Format("20060102-150405"), hex.EncodeToString(rnd[:]))
	job := &CouncilJob{
		ID:        jobID,
		Book:      strings.TrimSpace(req.Book),
		Source:    source,
		Topic:     topic,
		Files:     relFiles,
		Pages:     req.Pages,
		Rounds:    rounds,
		Status:    "running",
		StartedAt: time.Now().UTC().Format(time.RFC3339),
	}
	r.mu.Lock()
	r.jobs[jobID] = job
	r.mu.Unlock()

	args := []string{"council", bookName, "--config", cfgPath, "--topic", topic, "--rounds", strconv.Itoa(rounds), "--format", "json"}
	if strings.TrimSpace(req.Scene) != "" {
		args = append(args, "--scene", strings.TrimSpace(req.Scene))
	}
	if len(req.Runs) > 0 {
		args = append(args, "--runs", strings.Join(req.Runs, ","))
	}
	if len(req.Pages) > 0 {
		args = append(args, "--pages", strings.Join(req.Pages, ","))
	}
	for _, rf := range resolvedFiles {
		args = append(args, "--files", rf)
	}

	go func() {
		defer cleanupCfg()
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Minute)
		defer cancel()

		cmd := exec.CommandContext(ctx, bin, args...)
		cmd.Dir = absRoot
		cmd.Env = append(os.Environ(), envExtra...)
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		runErr := cmd.Run()

		r.mu.Lock()
		defer r.mu.Unlock()
		job.FinishedAt = time.Now().UTC().Format(time.RFC3339)
		if runErr != nil {
			job.Status = "failed"
			msg := strings.TrimSpace(stderr.String())
			if msg == "" {
				msg = strings.TrimSpace(stdout.String())
			}
			if msg == "" {
				msg = runErr.Error()
			}
			job.Error = msg
			return
		}
		job.Status = "completed"
		outStr := strings.TrimSpace(stdout.String())
		job.Output = outStr
		// Parse council ID from JSON result if present
		var parsed struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(stdout.Bytes(), &parsed); err == nil && parsed.ID != "" {
			job.CouncilID = parsed.ID
		}
	}()

	cp := *job
	return &cp, nil
}

func (r *Runner) ensureLocalBooksConfig(absRoot string) (string, error) {
	storeDir := r.localStoreDir()
	if err := os.MkdirAll(filepath.Join(storeDir, "councils"), 0o755); err != nil {
		return "", err
	}
	cfgPath := filepath.Join(r.rootDir, ".asset-studio", "novelist-books.yml")
	content := fmt.Sprintf("books:\n  studio-project:\n    canon: %s\n    store: %s\n", yamlQuote(absRoot), yamlQuote(storeDir))
	if err := os.WriteFile(cfgPath, []byte(content), 0o644); err != nil {
		return "", err
	}
	return cfgPath, nil
}

func (r *Runner) prepareCouncilConfig(req CouncilRunRequest, rounds int) (string, func(), error) {
	noop := func() {}
	if strings.TrimSpace(req.ConfigPath) != "" {
		cand := strings.TrimSpace(req.ConfigPath)
		if !filepath.IsAbs(cand) {
			cand = filepath.Join(r.rootDir, filepath.FromSlash(cand))
		}
		if _, err := os.Stat(cand); err == nil {
			return cand, noop, nil
		}
	}
	if len(req.Members) == 0 && req.Shepherd == nil {
		for _, candidate := range []string{
			filepath.Join(r.rootDir, "council.yml"),
			filepath.Join(r.rootDir, ".asset-studio", "council.yml"),
		} {
			if _, err := os.Stat(candidate); err == nil {
				return candidate, noop, nil
			}
		}
	}

	members := req.Members
	if len(members) == 0 {
		members = defaultCouncilMembers()
	}
	shepherd := CouncilMember{
		Name:   "shepherd",
		Runner: "claude",
		Model:  "opus",
	}
	if req.Shepherd != nil && req.Shepherd.Runner != "" {
		shepherd = *req.Shepherd
		if shepherd.Name == "" {
			shepherd.Name = "shepherd"
		}
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("rounds: %d\n", rounds))
	sb.WriteString("members:\n")
	for _, m := range members {
		sb.WriteString(fmt.Sprintf("  - name: %s\n", yamlQuote(m.Name)))
		sb.WriteString(fmt.Sprintf("    runner: %s\n", yamlQuote(m.Runner)))
		if m.Model != "" {
			sb.WriteString(fmt.Sprintf("    model: %s\n", yamlQuote(m.Model)))
		}
		if m.Prompt != "" {
			sb.WriteString(fmt.Sprintf("    prompt: %s\n", yamlQuote(m.Prompt)))
		}
	}
	sb.WriteString("shepherd:\n")
	sb.WriteString(fmt.Sprintf("  name: %s\n", yamlQuote(shepherd.Name)))
	sb.WriteString(fmt.Sprintf("  runner: %s\n", yamlQuote(shepherd.Runner)))
	if shepherd.Model != "" {
		sb.WriteString(fmt.Sprintf("  model: %s\n", yamlQuote(shepherd.Model)))
	}
	if shepherd.Prompt != "" {
		sb.WriteString(fmt.Sprintf("  prompt: %s\n", yamlQuote(shepherd.Prompt)))
	}

	tmpDir := filepath.Join(r.rootDir, ".asset-studio")
	if err := os.MkdirAll(tmpDir, 0o755); err != nil {
		return "", noop, err
	}
	tmpFile, err := os.CreateTemp(tmpDir, "council-run-*.yml")
	if err != nil {
		return "", noop, err
	}
	if _, err := tmpFile.WriteString(sb.String()); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpFile.Name())
		return "", noop, err
	}
	_ = tmpFile.Close()
	path := tmpFile.Name()
	return path, func() { _ = os.Remove(path) }, nil
}

func defaultCouncilMembers() []CouncilMember {
	return []CouncilMember{
		{Name: "codex-critic", Runner: "codex"},
		{Name: "claude-critic", Runner: "claude", Model: "sonnet"},
		{Name: "gemini-critic", Runner: "agy"},
	}
}

func yamlQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func readCouncilSummaryDir(cDir, fallbackID string) (CouncilSummary, error) {
	sum := CouncilSummary{
		ID:     fallbackID,
		Source: "local",
	}
	// Try JSON meta first, then lightweight YAML parsing for novelist's council.yml/meta.yml
	if raw, err := os.ReadFile(filepath.Join(cDir, "council.json")); err == nil {
		_ = json.Unmarshal(raw, &sum)
		if sum.ID == "" {
			sum.ID = fallbackID
		}
		sum.Source = "local"
		return sum, nil
	}
	if raw, err := os.ReadFile(filepath.Join(cDir, "meta.yml")); err == nil {
		parseSimpleCouncilMetaYAML(string(raw), &sum)
	}
	if raw, err := os.ReadFile(filepath.Join(cDir, "council.yml")); err == nil {
		parseSimpleCouncilMetaYAML(string(raw), &sum)
	}
	if sum.Created == "" {
		if fi, err := os.Stat(cDir); err == nil {
			sum.Created = fi.ModTime().UTC().Format(time.RFC3339)
		}
	}
	return sum, nil
}

func parseSimpleCouncilMetaYAML(raw string, sum *CouncilSummary) {
	norm := strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(norm, "\n")
	section := ""
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(trimmed, "- ") {
			val := strings.Trim(strings.TrimSpace(trimmed[2:]), `"'`)
			switch section {
			case "files":
				sum.Config.Files = append(sum.Config.Files, val)
			case "pages":
				sum.Config.Pages = append(sum.Config.Pages, val)
			}
			continue
		}
		colon := strings.IndexByte(trimmed, ':')
		if colon <= 0 {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(trimmed[:colon]))
		v := strings.Trim(strings.TrimSpace(trimmed[colon+1:]), `"'`)
		switch k {
		case "id":
			if v != "" {
				sum.ID = v
			}
			section = ""
		case "book":
			if v != "" && v != "studio-project" {
				sum.Book = v
			}
			section = ""
		case "created":
			if v != "" {
				sum.Created = v
			}
			section = ""
		case "topic":
			if v != "" {
				sum.Config.Topic = v
			}
			section = ""
		case "rounds":
			if n, err := strconv.Atoi(v); err == nil {
				sum.Config.Rounds = n
			}
			section = ""
		case "scene":
			if v != "" {
				sum.Config.Scene = v
			}
			section = ""
		case "files", "pages":
			section = k
		default:
			if !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
				section = ""
			}
		}
	}
}
