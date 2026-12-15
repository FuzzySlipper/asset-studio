package store

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// ConceptRef records one canonical Wiki/Doc page (and its content SHA-256) that fed an image generation.
type ConceptRef struct {
	ID     string `json:"id"`
	Path   string `json:"path"`
	Title  string `json:"title,omitempty"`
	SHA256 string `json:"sha256"`
}

// ImageGenLink ties any Studio image (catalog asset, concept candidate, review batch item, or example)
// to a specific versioned Image Gen workflow and optional run.
type ImageGenLink struct {
	ID              string         `json:"id"`
	WorkflowID      string         `json:"workflowId"`
	WorkflowVersion int            `json:"workflowVersion"`
	RunID           string         `json:"runId,omitempty"`
	TargetKind      string         `json:"targetKind"` // catalog_asset | concept_candidate | review_batch_item | example
	TargetRef       string         `json:"targetRef"`
	FilePath        string         `json:"filePath,omitempty"`
	SHA256          string         `json:"sha256,omitempty"`
	Seed            string         `json:"seed,omitempty"`
	Vars            map[string]any `json:"vars,omitempty"`
	RenderedPrompt  string         `json:"renderedPrompt,omitempty"`
	InputRefs       []string       `json:"inputRefs,omitempty"`
	ConceptRefs     []ConceptRef   `json:"conceptRefs,omitempty"`
	MatchSource     string         `json:"matchSource"` // run | png_tag | fingerprint | sidecar | manual
	Featured        bool           `json:"featured"`
	Note            string         `json:"note,omitempty"`
	CreatedAt       string         `json:"createdAt"`
}

// ImageGenLinkFilter filters ListImageGenLinks queries.
type ImageGenLinkFilter struct {
	WorkflowID   string
	Version      int
	TargetKind   string
	TargetRef    string
	FilePath     string
	SHA256       string
	ConceptRef   string // matches ConceptRef.ID or ConceptRef.Path
	FeaturedOnly bool
	Limit        int
}

// WorkflowLinkStats summarizes linked example counts and preview candidates for a workflow.
type WorkflowLinkStats struct {
	Total       int            `json:"total"`
	ByVersion   map[int]int    `json:"byVersion,omitempty"`
	LatestLinks []ImageGenLink `json:"latestLinks,omitempty"`
}

// ImageGenRunOutput records one produced image file from an ImageGenRun.
type ImageGenRunOutput struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256,omitempty"`
	Seed   string `json:"seed,omitempty"`
	LinkID string `json:"linkId,omitempty"`
}

// ImageGenRun records one observable generation execution (CLI or externally recorded).
type ImageGenRun struct {
	ID              string              `json:"id"`
	WorkflowID      string              `json:"workflowId"`
	WorkflowVersion int                 `json:"workflowVersion"`
	Status          string              `json:"status"` // queued | running | completed | failed | recorded
	HostID          string              `json:"hostId,omitempty"`
	HostURL         string              `json:"hostUrl,omitempty"`
	ComfyPromptID   string              `json:"comfyPromptId,omitempty"`
	Vars            map[string]any      `json:"vars,omitempty"`
	RenderedPrompt  string              `json:"renderedPrompt,omitempty"`
	Seeds           []string            `json:"seeds,omitempty"`
	Inputs          []string            `json:"inputs,omitempty"`
	Outputs         []ImageGenRunOutput `json:"outputs,omitempty"`
	ConceptRefs     []ConceptRef        `json:"conceptRefs,omitempty"`
	ReviewBatchID   string              `json:"reviewBatchId,omitempty"`
	DurationMS      int64               `json:"durationMs,omitempty"`
	Error           string              `json:"error,omitempty"`
	TriggeredBy     string              `json:"triggeredBy,omitempty"` // cli | external | import
	StartedAt       string              `json:"startedAt"`
	FinishedAt      string              `json:"finishedAt,omitempty"`
}

func (s *Store) migrateImageGenConcepts() error {
	ensureCol := func(table, col, colDef string) error {
		rows, err := s.db.Query(fmt.Sprintf(`PRAGMA table_info(%s)`, table))
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var cid int
			var name, ctype string
			var notnull, pk int
			var dflt sql.NullString
			if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
				return err
			}
			if name == col {
				return nil
			}
		}
		_, err = s.db.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN %s %s`, table, col, colDef))
		return err
	}
	if err := ensureCol("imggen_links", "concept_refs_json", "TEXT NOT NULL DEFAULT '[]'"); err != nil {
		return err
	}
	return ensureCol("imggen_runs", "concept_refs_json", "TEXT NOT NULL DEFAULT '[]'")
}

func newImageGenID(prefix string) string {
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	return fmt.Sprintf("%s-%s-%s", prefix, time.Now().UTC().Format("20060102-150405"), hex.EncodeToString(rnd[:]))
}

// UpsertImageGenLink creates or updates a link between a workflow version and an image target.
func (s *Store) UpsertImageGenLink(in ImageGenLink) (*ImageGenLink, error) {
	in.WorkflowID = strings.TrimSpace(in.WorkflowID)
	in.TargetKind = strings.TrimSpace(in.TargetKind)
	in.TargetRef = strings.TrimSpace(in.TargetRef)
	if in.WorkflowID == "" || in.WorkflowVersion <= 0 {
		return nil, fmt.Errorf("%w: workflowId and positive workflowVersion are required", ErrInvalid)
	}
	switch in.TargetKind {
	case "catalog_asset", "concept_candidate", "review_batch_item", "example":
	default:
		return nil, fmt.Errorf("%w: invalid targetKind %q", ErrInvalid, in.TargetKind)
	}
	if in.TargetRef == "" {
		return nil, fmt.Errorf("%w: targetRef is required", ErrInvalid)
	}
	if in.MatchSource == "" {
		in.MatchSource = "manual"
	}
	if in.ID == "" {
		in.ID = newImageGenID("igl")
	}
	if in.CreatedAt == "" {
		in.CreatedAt = time.Now().UTC().Format(time.RFC3339)
	}

	varsJSON := "{}"
	if len(in.Vars) > 0 {
		if b, err := json.Marshal(in.Vars); err == nil {
			varsJSON = string(b)
		}
	}
	inputsJSON := "[]"
	if len(in.InputRefs) > 0 {
		if b, err := json.Marshal(in.InputRefs); err == nil {
			inputsJSON = string(b)
		}
	}
	conceptsJSON := "[]"
	if len(in.ConceptRefs) > 0 {
		if b, err := json.Marshal(in.ConceptRefs); err == nil {
			conceptsJSON = string(b)
		}
	}
	featInt := 0
	if in.Featured {
		featInt = 1
	}

	_, err := s.db.Exec(`
		INSERT INTO imggen_links (
			id, workflow_id, workflow_version, run_id, target_kind, target_ref,
			file_path, sha256, seed, vars_json, rendered_prompt, input_refs_json,
			concept_refs_json, match_source, featured, note, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(workflow_id, workflow_version, target_kind, target_ref) DO UPDATE SET
			run_id = CASE WHEN excluded.run_id != '' THEN excluded.run_id ELSE imggen_links.run_id END,
			file_path = CASE WHEN excluded.file_path != '' THEN excluded.file_path ELSE imggen_links.file_path END,
			sha256 = CASE WHEN excluded.sha256 != '' THEN excluded.sha256 ELSE imggen_links.sha256 END,
			seed = CASE WHEN excluded.seed != '' THEN excluded.seed ELSE imggen_links.seed END,
			vars_json = CASE WHEN excluded.vars_json != '{}' THEN excluded.vars_json ELSE imggen_links.vars_json END,
			rendered_prompt = CASE WHEN excluded.rendered_prompt != '' THEN excluded.rendered_prompt ELSE imggen_links.rendered_prompt END,
			input_refs_json = CASE WHEN excluded.input_refs_json != '[]' THEN excluded.input_refs_json ELSE imggen_links.input_refs_json END,
			concept_refs_json = CASE WHEN excluded.concept_refs_json != '[]' THEN excluded.concept_refs_json ELSE imggen_links.concept_refs_json END,
			match_source = excluded.match_source,
			featured = CASE WHEN excluded.featured != 0 THEN 1 ELSE imggen_links.featured END,
			note = CASE WHEN excluded.note != '' THEN excluded.note ELSE imggen_links.note END
	`, in.ID, in.WorkflowID, in.WorkflowVersion, in.RunID, in.TargetKind, in.TargetRef,
		in.FilePath, in.SHA256, in.Seed, varsJSON, in.RenderedPrompt, inputsJSON,
		conceptsJSON, in.MatchSource, featInt, in.Note, in.CreatedAt)
	if err != nil {
		return nil, err
	}

	// Fetch canonical stored row (preserving original ID on conflict update)
	list, err := s.ListImageGenLinks(ImageGenLinkFilter{
		WorkflowID: in.WorkflowID,
		Version:    in.WorkflowVersion,
		TargetKind: in.TargetKind,
		TargetRef:  in.TargetRef,
		Limit:      1,
	})
	if err != nil || len(list) == 0 {
		return &in, err
	}
	return &list[0], nil
}

// DeleteImageGenLink removes a link by ID.
func (s *Store) DeleteImageGenLink(id string) error {
	res, err := s.db.Exec(`DELETE FROM imggen_links WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// SetImageGenLinkFeatured toggles whether an example link is featured on its workflow.
func (s *Store) SetImageGenLinkFeatured(id string, featured bool) error {
	v := 0
	if featured {
		v = 1
	}
	res, err := s.db.Exec(`UPDATE imggen_links SET featured = ? WHERE id = ?`, v, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// ListImageGenLinks queries linked images with optional filters.
func (s *Store) ListImageGenLinks(f ImageGenLinkFilter) ([]ImageGenLink, error) {
	q := `SELECT id, workflow_id, workflow_version, run_id, target_kind, target_ref,
		file_path, sha256, seed, vars_json, rendered_prompt, input_refs_json,
		concept_refs_json, match_source, featured, note, created_at
		FROM imggen_links WHERE 1=1`
	var args []any
	if f.WorkflowID != "" {
		q += ` AND workflow_id = ?`
		args = append(args, f.WorkflowID)
	}
	if f.Version > 0 {
		q += ` AND workflow_version = ?`
		args = append(args, f.Version)
	}
	if f.TargetKind != "" {
		q += ` AND target_kind = ?`
		args = append(args, f.TargetKind)
	}
	if f.TargetRef != "" {
		q += ` AND target_ref = ?`
		args = append(args, f.TargetRef)
	}
	if f.FilePath != "" {
		q += ` AND file_path = ?`
		args = append(args, f.FilePath)
	}
	if f.SHA256 != "" {
		q += ` AND sha256 = ?`
		args = append(args, f.SHA256)
	}
	if f.FeaturedOnly {
		q += ` AND featured != 0`
	}
	conceptNeedle := strings.ToLower(strings.TrimSpace(f.ConceptRef))
	if conceptNeedle != "" {
		q += ` AND concept_refs_json != '[]'`
	}
	q += ` ORDER BY featured DESC, created_at DESC`
	limit := f.Limit
	if limit <= 0 || limit > 2000 {
		limit = 500
	}
	if conceptNeedle == "" {
		q += ` LIMIT ?`
		args = append(args, limit)
	}

	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]ImageGenLink, 0)
	for rows.Next() {
		var l ImageGenLink
		var varsStr, inputsStr, conceptsStr string
		var feat int
		if err := rows.Scan(
			&l.ID, &l.WorkflowID, &l.WorkflowVersion, &l.RunID, &l.TargetKind, &l.TargetRef,
			&l.FilePath, &l.SHA256, &l.Seed, &varsStr, &l.RenderedPrompt, &inputsStr,
			&conceptsStr, &l.MatchSource, &feat, &l.Note, &l.CreatedAt,
		); err != nil {
			return nil, err
		}
		l.Featured = feat != 0
		if varsStr != "" && varsStr != "{}" {
			_ = json.Unmarshal([]byte(varsStr), &l.Vars)
		}
		if inputsStr != "" && inputsStr != "[]" {
			_ = json.Unmarshal([]byte(inputsStr), &l.InputRefs)
		}
		if conceptsStr != "" && conceptsStr != "[]" {
			_ = json.Unmarshal([]byte(conceptsStr), &l.ConceptRefs)
		}
		if conceptNeedle != "" {
			matched := false
			for _, cr := range l.ConceptRefs {
				if strings.ToLower(cr.ID) == conceptNeedle || strings.ToLower(cr.Path) == conceptNeedle {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		out = append(out, l)
		if len(out) >= limit {
			break
		}
	}
	return out, rows.Err()
}

// CountImageGenLinksByWorkflow returns example counts and up to 4 top preview links per workflow ID.
func (s *Store) CountImageGenLinksByWorkflow() (map[string]WorkflowLinkStats, error) {
	all, err := s.ListImageGenLinks(ImageGenLinkFilter{Limit: 2000})
	if err != nil {
		return nil, err
	}
	out := make(map[string]WorkflowLinkStats)
	for _, l := range all {
		st := out[l.WorkflowID]
		if st.ByVersion == nil {
			st.ByVersion = map[int]int{}
		}
		st.Total++
		st.ByVersion[l.WorkflowVersion]++
		if len(st.LatestLinks) < 4 {
			st.LatestLinks = append(st.LatestLinks, l)
		}
		out[l.WorkflowID] = st
	}
	return out, nil
}

// SaveImageGenRun inserts or updates an observable generation run record.
func (s *Store) SaveImageGenRun(in ImageGenRun) (*ImageGenRun, error) {
	in.WorkflowID = strings.TrimSpace(in.WorkflowID)
	if in.WorkflowID == "" || in.WorkflowVersion <= 0 {
		return nil, fmt.Errorf("%w: workflowId and positive workflowVersion are required", ErrInvalid)
	}
	if in.ID == "" {
		in.ID = newImageGenID("igr")
	}
	if in.Status == "" {
		in.Status = "recorded"
	}
	if in.TriggeredBy == "" {
		in.TriggeredBy = "cli"
	}
	if in.StartedAt == "" {
		in.StartedAt = time.Now().UTC().Format(time.RFC3339)
	}
	varsJSON := "{}"
	if len(in.Vars) > 0 {
		if b, err := json.Marshal(in.Vars); err == nil {
			varsJSON = string(b)
		}
	}
	seedsJSON := "[]"
	if len(in.Seeds) > 0 {
		if b, err := json.Marshal(in.Seeds); err == nil {
			seedsJSON = string(b)
		}
	}
	inputsJSON := "[]"
	if len(in.Inputs) > 0 {
		if b, err := json.Marshal(in.Inputs); err == nil {
			inputsJSON = string(b)
		}
	}
	outputsJSON := "[]"
	if len(in.Outputs) > 0 {
		if b, err := json.Marshal(in.Outputs); err == nil {
			outputsJSON = string(b)
		}
	}
	conceptsJSON := "[]"
	if len(in.ConceptRefs) > 0 {
		if b, err := json.Marshal(in.ConceptRefs); err == nil {
			conceptsJSON = string(b)
		}
	}

	_, err := s.db.Exec(`
		INSERT INTO imggen_runs (
			id, workflow_id, workflow_version, status, host_id, host_url, comfy_prompt_id,
			vars_json, rendered_prompt, seeds_json, inputs_json, outputs_json, concept_refs_json,
			review_batch_id, duration_ms, error, triggered_by, started_at, finished_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			status = excluded.status,
			host_id = excluded.host_id,
			host_url = excluded.host_url,
			comfy_prompt_id = excluded.comfy_prompt_id,
			vars_json = excluded.vars_json,
			rendered_prompt = excluded.rendered_prompt,
			seeds_json = excluded.seeds_json,
			inputs_json = excluded.inputs_json,
			outputs_json = excluded.outputs_json,
			concept_refs_json = CASE WHEN excluded.concept_refs_json != '[]' THEN excluded.concept_refs_json ELSE imggen_runs.concept_refs_json END,
			review_batch_id = excluded.review_batch_id,
			duration_ms = excluded.duration_ms,
			error = excluded.error,
			finished_at = excluded.finished_at
	`, in.ID, in.WorkflowID, in.WorkflowVersion, in.Status, in.HostID, in.HostURL, in.ComfyPromptID,
		varsJSON, in.RenderedPrompt, seedsJSON, inputsJSON, outputsJSON, conceptsJSON,
		in.ReviewBatchID, in.DurationMS, in.Error, in.TriggeredBy, in.StartedAt, in.FinishedAt)
	if err != nil {
		return nil, err
	}
	return &in, nil
}

// GetImageGenRun retrieves a single run by ID.
func (s *Store) GetImageGenRun(id string) (*ImageGenRun, error) {
	row := s.db.QueryRow(`
		SELECT id, workflow_id, workflow_version, status, host_id, host_url, comfy_prompt_id,
			vars_json, rendered_prompt, seeds_json, inputs_json, outputs_json, concept_refs_json,
			review_batch_id, duration_ms, error, triggered_by, started_at, finished_at
		FROM imggen_runs WHERE id = ?
	`, id)
	var r ImageGenRun
	var varsStr, seedsStr, inputsStr, outputsStr, conceptsStr string
	if err := row.Scan(
		&r.ID, &r.WorkflowID, &r.WorkflowVersion, &r.Status, &r.HostID, &r.HostURL, &r.ComfyPromptID,
		&varsStr, &r.RenderedPrompt, &seedsStr, &inputsStr, &outputsStr, &conceptsStr,
		&r.ReviewBatchID, &r.DurationMS, &r.Error, &r.TriggeredBy, &r.StartedAt, &r.FinishedAt,
	); err != nil {
		return nil, err
	}
	decodeRunJSON(&r, varsStr, seedsStr, inputsStr, outputsStr, conceptsStr)
	return &r, nil
}

// ListImageGenRuns returns chronological runs (newest first), optionally filtered by workflow and version.
func (s *Store) ListImageGenRuns(workflowID string, version int, limit int) ([]ImageGenRun, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	q := `SELECT id, workflow_id, workflow_version, status, host_id, host_url, comfy_prompt_id,
		vars_json, rendered_prompt, seeds_json, inputs_json, outputs_json, concept_refs_json,
		review_batch_id, duration_ms, error, triggered_by, started_at, finished_at
		FROM imggen_runs WHERE 1=1`
	var args []any
	if workflowID != "" {
		q += ` AND workflow_id = ?`
		args = append(args, workflowID)
	}
	if version > 0 {
		q += ` AND workflow_version = ?`
		args = append(args, version)
	}
	q += ` ORDER BY started_at DESC LIMIT ?`
	args = append(args, limit)

	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]ImageGenRun, 0)
	for rows.Next() {
		var r ImageGenRun
		var varsStr, seedsStr, inputsStr, outputsStr, conceptsStr string
		if err := rows.Scan(
			&r.ID, &r.WorkflowID, &r.WorkflowVersion, &r.Status, &r.HostID, &r.HostURL, &r.ComfyPromptID,
			&varsStr, &r.RenderedPrompt, &seedsStr, &inputsStr, &outputsStr, &conceptsStr,
			&r.ReviewBatchID, &r.DurationMS, &r.Error, &r.TriggeredBy, &r.StartedAt, &r.FinishedAt,
		); err != nil {
			return nil, err
		}
		decodeRunJSON(&r, varsStr, seedsStr, inputsStr, outputsStr, conceptsStr)
		out = append(out, r)
	}
	return out, rows.Err()
}

func decodeRunJSON(r *ImageGenRun, varsStr, seedsStr, inputsStr, outputsStr, conceptsStr string) {
	if varsStr != "" && varsStr != "{}" {
		_ = json.Unmarshal([]byte(varsStr), &r.Vars)
	}
	if seedsStr != "" && seedsStr != "[]" {
		_ = json.Unmarshal([]byte(seedsStr), &r.Seeds)
	}
	if inputsStr != "" && inputsStr != "[]" {
		_ = json.Unmarshal([]byte(inputsStr), &r.Inputs)
	}
	if outputsStr != "" && outputsStr != "[]" {
		_ = json.Unmarshal([]byte(outputsStr), &r.Outputs)
	}
	if conceptsStr != "" && conceptsStr != "[]" {
		_ = json.Unmarshal([]byte(conceptsStr), &r.ConceptRefs)
	}
}
