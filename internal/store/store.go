package store

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

var (
	ErrConflict = errors.New("revision conflict: asset content changed since loaded")
	ErrInvalid  = errors.New("invalid input")
)

// Review represents a unified review record pinned to content SHA-256.
type Review struct {
	Scope          string   `json:"scope"`
	AssetID        string   `json:"assetId"`
	Status         string   `json:"status"`
	Rating         string   `json:"rating,omitempty"`
	PreviousRating string   `json:"previousRating,omitempty"`
	Marked         bool     `json:"marked"`
	Note           string   `json:"note"`
	ContentHash    string   `json:"contentHash"`
	Stale          bool     `json:"stale"`
	Aliases        []string `json:"aliases,omitempty"`
	UpdatedAt      string   `json:"updatedAt"`
}

// ReviewPatch is the input for updating a review with optimistic content-hash locking.
type ReviewPatch struct {
	Scope        string   `json:"scope"`
	AssetID      string   `json:"assetId"`
	Status       *string  `json:"status,omitempty"`
	Rating       *string  `json:"rating,omitempty"`
	Marked       *bool    `json:"marked,omitempty"`
	Note         *string  `json:"note,omitempty"`
	Aliases      []string `json:"aliases,omitempty"`
	ContentHash  string   `json:"contentHash"`
	ExpectedHash string   `json:"expectedHash,omitempty"`
}

// Annotation unifies 2D spatial flags, 3D splat defect tickets, and socket notes.
type Annotation struct {
	ID         string         `json:"id"`
	AssetID    string         `json:"assetId"`
	Stage      string         `json:"stage,omitempty"`
	Kind       string         `json:"kind"` // bbox_2d | mask_3d | socket_note | general
	Tag        string         `json:"tag"`
	Note       string         `json:"note"`
	BBox       map[string]any `json:"bbox,omitempty"`
	Payload    map[string]any `json:"payload,omitempty"`
	Status     string         `json:"status"` // open | resolved
	CreatedAt  string         `json:"createdAt"`
	ResolvedAt string         `json:"resolvedAt,omitempty"`
}

// ConceptCandidate is an immutable concept art submission with mandatory prompt & seed provenance.
type ConceptCandidate struct {
	ID        int64          `json:"id"`
	Subject   string         `json:"subject"`
	Batch     string         `json:"batch"`
	Name      string         `json:"name"`
	File      string         `json:"file"`
	SHA256    string         `json:"sha256"`
	Details   map[string]any `json:"details"`
	CreatedAt string         `json:"createdAt"`
}

// ConceptApproval binds a candidate to a view slot (front, left, right, back, three_quarter, etc.).
type ConceptApproval struct {
	Subject     string `json:"subject"`
	View        string `json:"view"`
	CandidateID int64  `json:"candidateId"`
	ApprovedAt  string `json:"approvedAt"`
}

// Store wraps the project-scoped pure-Go SQLite database.
type Store struct {
	db            *sql.DB
	conceptImgDir string

	taskEventMu   sync.RWMutex
	taskListeners []func(TaskEvent)
}

// Open initializes or opens the project SQLite database with WAL mode and schema migrations.
func Open(sqlitePath, conceptImgDir string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(sqlitePath), 0o755); err != nil {
		return nil, err
	}
	if conceptImgDir != "" {
		if err := os.MkdirAll(conceptImgDir, 0o755); err != nil {
			return nil, err
		}
	}
	db, err := sql.Open("sqlite", sqlitePath+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // SQLite single-writer discipline

	s := &Store{db: db, conceptImgDir: conceptImgDir}
	if err := s.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error {
	return s.db.Close()
}

func (s *Store) migrate() error {
	const ddl = `
CREATE TABLE IF NOT EXISTS reviews (
	scope TEXT NOT NULL,
	asset_id TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'draft',
	rating TEXT NOT NULL DEFAULT '',
	marked INTEGER NOT NULL DEFAULT 0,
	note TEXT NOT NULL DEFAULT '',
	content_hash TEXT NOT NULL DEFAULT '',
	aliases_json TEXT NOT NULL DEFAULT '[]',
	updated_at TEXT NOT NULL,
	PRIMARY KEY (scope, asset_id)
);

CREATE TABLE IF NOT EXISTS annotations (
	id TEXT PRIMARY KEY,
	asset_id TEXT NOT NULL,
	stage TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL DEFAULT 'general',
	tag TEXT NOT NULL DEFAULT 'other',
	note TEXT NOT NULL DEFAULT '',
	bbox_json TEXT NOT NULL DEFAULT '',
	payload_json TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'open',
	created_at TEXT NOT NULL,
	resolved_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_annotations_asset ON annotations(asset_id);

CREATE TABLE IF NOT EXISTS concept_candidates (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	subject TEXT NOT NULL,
	batch TEXT NOT NULL,
	name TEXT NOT NULL,
	file TEXT NOT NULL,
	sha256 TEXT NOT NULL,
	details_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	UNIQUE(subject, batch, name)
);

CREATE TABLE IF NOT EXISTS concept_approvals (
	subject TEXT NOT NULL,
	view TEXT NOT NULL,
	candidate_id INTEGER NOT NULL REFERENCES concept_candidates(id),
	approved_at TEXT NOT NULL,
	PRIMARY KEY (subject, view)
);

CREATE TABLE IF NOT EXISTS imggen_links (
	id TEXT PRIMARY KEY,
	workflow_id TEXT NOT NULL,
	workflow_version INTEGER NOT NULL,
	run_id TEXT NOT NULL DEFAULT '',
	target_kind TEXT NOT NULL,
	target_ref TEXT NOT NULL,
	file_path TEXT NOT NULL DEFAULT '',
	sha256 TEXT NOT NULL DEFAULT '',
	seed TEXT NOT NULL DEFAULT '',
	vars_json TEXT NOT NULL DEFAULT '{}',
	rendered_prompt TEXT NOT NULL DEFAULT '',
	input_refs_json TEXT NOT NULL DEFAULT '[]',
	concept_refs_json TEXT NOT NULL DEFAULT '[]',
	match_source TEXT NOT NULL DEFAULT 'manual',
	featured INTEGER NOT NULL DEFAULT 0,
	note TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	UNIQUE(workflow_id, workflow_version, target_kind, target_ref)
);
CREATE INDEX IF NOT EXISTS idx_imggen_links_wf ON imggen_links(workflow_id, workflow_version, featured DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_imggen_links_target ON imggen_links(target_kind, target_ref);
CREATE INDEX IF NOT EXISTS idx_imggen_links_sha ON imggen_links(sha256);

CREATE TABLE IF NOT EXISTS imggen_runs (
	id TEXT PRIMARY KEY,
	workflow_id TEXT NOT NULL,
	workflow_version INTEGER NOT NULL,
	status TEXT NOT NULL,
	host_id TEXT NOT NULL DEFAULT '',
	host_url TEXT NOT NULL DEFAULT '',
	comfy_prompt_id TEXT NOT NULL DEFAULT '',
	vars_json TEXT NOT NULL DEFAULT '{}',
	rendered_prompt TEXT NOT NULL DEFAULT '',
	seeds_json TEXT NOT NULL DEFAULT '[]',
	inputs_json TEXT NOT NULL DEFAULT '[]',
	outputs_json TEXT NOT NULL DEFAULT '[]',
	concept_refs_json TEXT NOT NULL DEFAULT '[]',
	review_batch_id TEXT NOT NULL DEFAULT '',
	duration_ms INTEGER NOT NULL DEFAULT 0,
	error TEXT NOT NULL DEFAULT '',
	triggered_by TEXT NOT NULL DEFAULT 'cli',
	started_at TEXT NOT NULL,
	finished_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_imggen_runs_wf ON imggen_runs(workflow_id, workflow_version, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_imggen_runs_recent ON imggen_runs(started_at DESC);
`
	_, err := s.db.Exec(ddl)
	if err != nil {
		return err
	}
	if err := s.migrateTasks(); err != nil {
		return err
	}
	if err := s.migrateHandoff(); err != nil {
		return err
	}
	return s.migrateImageGenConcepts()
}

// UpsertReview creates or updates a review, enforcing optimistic content-hash locking when expectedHash is given.
func (s *Store) UpsertReview(p ReviewPatch) (*Review, error) {
	if strings.TrimSpace(p.Scope) == "" || strings.TrimSpace(p.AssetID) == "" {
		return nil, fmt.Errorf("%w: scope and assetId are required", ErrInvalid)
	}
	if p.ExpectedHash != "" && p.ContentHash != "" && p.ExpectedHash != p.ContentHash {
		return nil, ErrConflict
	}

	cur, err := s.getRawReview(p.Scope, p.AssetID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if cur == nil {
		cur = &Review{
			Scope:   p.Scope,
			AssetID: p.AssetID,
			Status:  "draft",
		}
	}
	if p.Status != nil {
		cur.Status = *p.Status
	}
	if p.Rating != nil {
		r := *p.Rating
		if r != "" && r != "good" && r != "maybe" && r != "bad" {
			return nil, fmt.Errorf("%w: rating must be good|maybe|bad or empty", ErrInvalid)
		}
		cur.Rating = r
	}
	if p.Marked != nil {
		cur.Marked = *p.Marked
	}
	if p.Note != nil {
		cur.Note = *p.Note
	}
	if p.Aliases != nil {
		cur.Aliases = p.Aliases
	}
	if p.ContentHash != "" {
		cur.ContentHash = p.ContentHash
	}
	cur.UpdatedAt = time.Now().UTC().Format(time.RFC3339)

	aliasesRaw, _ := json.Marshal(cur.Aliases)
	markedInt := 0
	if cur.Marked {
		markedInt = 1
	}

	_, err = s.db.Exec(`
		INSERT INTO reviews(scope, asset_id, status, rating, marked, note, content_hash, aliases_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(scope, asset_id) DO UPDATE SET
			status=excluded.status,
			rating=excluded.rating,
			marked=excluded.marked,
			note=excluded.note,
			content_hash=excluded.content_hash,
			aliases_json=excluded.aliases_json,
			updated_at=excluded.updated_at
	`, cur.Scope, cur.AssetID, cur.Status, cur.Rating, markedInt, cur.Note, cur.ContentHash, string(aliasesRaw), cur.UpdatedAt)
	if err != nil {
		return nil, err
	}
	return projectReview(*cur, p.ContentHash), nil
}

func (s *Store) getRawReview(scope, assetID string) (*Review, error) {
	row := s.db.QueryRow(`
		SELECT scope, asset_id, status, rating, marked, note, content_hash, aliases_json, updated_at
		FROM reviews WHERE scope = ? AND asset_id = ?
	`, scope, assetID)
	var r Review
	var marked int
	var aliasesStr string
	if err := row.Scan(&r.Scope, &r.AssetID, &r.Status, &r.Rating, &marked, &r.Note, &r.ContentHash, &aliasesStr, &r.UpdatedAt); err != nil {
		return nil, err
	}
	r.Marked = marked != 0
	_ = json.Unmarshal([]byte(aliasesStr), &r.Aliases)
	return &r, nil
}

// ListReviews returns all reviews (optionally filtered by scope), projecting staleness against liveHashes.
func (s *Store) ListReviews(scope string, liveHashes map[string]string) ([]Review, error) {
	var rows *sql.Rows
	var err error
	if scope != "" {
		rows, err = s.db.Query(`
			SELECT scope, asset_id, status, rating, marked, note, content_hash, aliases_json, updated_at
			FROM reviews WHERE scope = ? ORDER BY asset_id
		`, scope)
	} else {
		rows, err = s.db.Query(`
			SELECT scope, asset_id, status, rating, marked, note, content_hash, aliases_json, updated_at
			FROM reviews ORDER BY scope, asset_id
		`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]Review, 0)
	for rows.Next() {
		var r Review
		var marked int
		var aliasesStr string
		if err := rows.Scan(&r.Scope, &r.AssetID, &r.Status, &r.Rating, &marked, &r.Note, &r.ContentHash, &aliasesStr, &r.UpdatedAt); err != nil {
			return nil, err
		}
		r.Marked = marked != 0
		_ = json.Unmarshal([]byte(aliasesStr), &r.Aliases)
		live := ""
		if liveHashes != nil {
			if v, ok := liveHashes[r.AssetID]; ok {
				live = v
			} else if v, ok := liveHashes["*"]; ok {
				live = v
			}
		}
		out = append(out, *projectReview(r, live))
	}
	return out, rows.Err()
}

// ClearMarks resets marked=0 for all reviews in scope (or all scopes if empty).
func (s *Store) ClearMarks(scope string) (int64, error) {
	var res sql.Result
	var err error
	if scope != "" {
		res, err = s.db.Exec(`UPDATE reviews SET marked = 0 WHERE scope = ? AND marked != 0`, scope)
	} else {
		res, err = s.db.Exec(`UPDATE reviews SET marked = 0 WHERE marked != 0`)
	}
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// ExportLedger produces a canonical `{ "<asset_id>": { "status": ..., "note": ... } }` map for promotion gates.
func (s *Store) ExportLedger(scope string) (map[string]map[string]string, error) {
	reviews, err := s.ListReviews(scope, nil)
	if err != nil {
		return nil, err
	}
	out := make(map[string]map[string]string, len(reviews))
	for _, r := range reviews {
		out[r.AssetID] = map[string]string{
			"status": r.Status,
			"note":   r.Note,
		}
	}
	return out, nil
}

func projectReview(r Review, liveHash string) *Review {
	cp := r
	if liveHash != "" && cp.ContentHash != "" && cp.ContentHash != liveHash {
		cp.Stale = true
		if cp.Rating != "" {
			cp.PreviousRating = cp.Rating
			cp.Rating = ""
		}
	}
	return &cp
}

// AddAnnotation inserts a new spatial flag or 3D defect ticket.
func (s *Store) AddAnnotation(a Annotation) (*Annotation, error) {
	if strings.TrimSpace(a.AssetID) == "" {
		return nil, fmt.Errorf("%w: assetId is required", ErrInvalid)
	}
	if a.ID == "" {
		a.ID = fmt.Sprintf("ann_%d", time.Now().UnixNano())
	}
	if a.Kind == "" {
		a.Kind = "general"
	}
	if a.Tag == "" {
		a.Tag = "other"
	}
	if a.Status == "" {
		a.Status = "open"
	}
	if a.CreatedAt == "" {
		a.CreatedAt = time.Now().UTC().Format(time.RFC3339)
	}
	bboxJSON, _ := json.Marshal(a.BBox)
	payloadJSON, _ := json.Marshal(a.Payload)
	_, err := s.db.Exec(`
		INSERT INTO annotations(id, asset_id, stage, kind, tag, note, bbox_json, payload_json, status, created_at, resolved_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, a.ID, a.AssetID, a.Stage, a.Kind, a.Tag, a.Note, string(bboxJSON), string(payloadJSON), a.Status, a.CreatedAt, a.ResolvedAt)
	if err != nil {
		return nil, err
	}
	return &a, nil
}

// ResolveAnnotation marks an annotation resolved.
func (s *Store) ResolveAnnotation(id string) error {
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := s.db.Exec(`UPDATE annotations SET status = 'resolved', resolved_at = ? WHERE id = ?`, now, id)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// ListAnnotations returns annotations optionally filtered by assetID and status.
func (s *Store) ListAnnotations(assetID, status string) ([]Annotation, error) {
	q := `SELECT id, asset_id, stage, kind, tag, note, bbox_json, payload_json, status, created_at, resolved_at FROM annotations WHERE 1=1`
	var args []any
	if assetID != "" {
		q += ` AND asset_id = ?`
		args = append(args, assetID)
	}
	if status != "" {
		q += ` AND status = ?`
		args = append(args, status)
	}
	q += ` ORDER BY created_at DESC`

	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]Annotation, 0)
	for rows.Next() {
		var a Annotation
		var bboxStr, payloadStr string
		if err := rows.Scan(&a.ID, &a.AssetID, &a.Stage, &a.Kind, &a.Tag, &a.Note, &bboxStr, &payloadStr, &a.Status, &a.CreatedAt, &a.ResolvedAt); err != nil {
			return nil, err
		}
		if bboxStr != "" && bboxStr != "null" {
			_ = json.Unmarshal([]byte(bboxStr), &a.BBox)
		}
		if payloadStr != "" && payloadStr != "null" {
			_ = json.Unmarshal([]byte(payloadStr), &a.Payload)
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// SubmitConcept stores an immutable concept candidate image and provenance (enforcing prompt & seed).
func (s *Store) SubmitConcept(subject, batch, name, ext string, imageBytes []byte, details map[string]any) (*ConceptCandidate, error) {
	if strings.TrimSpace(subject) == "" || strings.TrimSpace(batch) == "" || strings.TrimSpace(name) == "" {
		return nil, fmt.Errorf("%w: subject, batch, and name are required", ErrInvalid)
	}
	if len(imageBytes) == 0 {
		return nil, fmt.Errorf("%w: image bytes are required", ErrInvalid)
	}
	if details == nil {
		details = map[string]any{}
	}
	promptStr, _ := details["prompt"].(string)
	if strings.TrimSpace(promptStr) == "" {
		return nil, fmt.Errorf("%w: concept details must include non-empty prompt", ErrInvalid)
	}

	sumArr := sha256.Sum256(imageBytes)
	sumHex := hex.EncodeToString(sumArr[:])
	detailsRaw, err := json.Marshal(details)
	if err != nil {
		return nil, err
	}

	// Immutability check for existing (subject, batch, name)
	var existing ConceptCandidate
	var existingDetails string
	err = s.db.QueryRow(`
		SELECT id, subject, batch, name, file, sha256, details_json, created_at
		FROM concept_candidates WHERE subject = ? AND batch = ? AND name = ?
	`, subject, batch, name).Scan(&existing.ID, &existing.Subject, &existing.Batch, &existing.Name, &existing.File, &existing.SHA256, &existingDetails, &existing.CreatedAt)
	if err == nil {
		if existing.SHA256 == sumHex && existingDetails == string(detailsRaw) {
			_ = json.Unmarshal([]byte(existingDetails), &existing.Details)
			return &existing, nil
		}
		return nil, fmt.Errorf("%w: concept candidate (%s/%s/%s) already exists with different bytes or provenance", ErrConflict, subject, batch, name)
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}

	if ext == "" {
		ext = ".png"
	}
	if !strings.HasPrefix(ext, ".") {
		ext = "." + ext
	}
	relFile := sumHex + ext
	if s.conceptImgDir != "" {
		full := filepath.Join(s.conceptImgDir, relFile)
		if _, statErr := os.Stat(full); os.IsNotExist(statErr) {
			if err := os.WriteFile(full, imageBytes, 0o644); err != nil {
				return nil, err
			}
		}
	}

	now := time.Now().UTC().Format(time.RFC3339)
	res, err := s.db.Exec(`
		INSERT INTO concept_candidates(subject, batch, name, file, sha256, details_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`, subject, batch, name, relFile, sumHex, string(detailsRaw), now)
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()
	return &ConceptCandidate{
		ID:        id,
		Subject:   subject,
		Batch:     batch,
		Name:      name,
		File:      relFile,
		SHA256:    sumHex,
		Details:   details,
		CreatedAt: now,
	}, nil
}

// ApproveConcept assigns a candidate ID to a view slot (e.g. front, left, right, back) for a subject.
func (s *Store) ApproveConcept(subject, view string, candidateID int64) (*ConceptApproval, error) {
	if strings.TrimSpace(subject) == "" || strings.TrimSpace(view) == "" {
		return nil, fmt.Errorf("%w: subject and view are required", ErrInvalid)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	_, err := s.db.Exec(`
		INSERT INTO concept_approvals(subject, view, candidate_id, approved_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(subject, view) DO UPDATE SET
			candidate_id=excluded.candidate_id,
			approved_at=excluded.approved_at
	`, subject, view, candidateID, now)
	if err != nil {
		return nil, err
	}
	return &ConceptApproval{
		Subject:     subject,
		View:        view,
		CandidateID: candidateID,
		ApprovedAt:  now,
	}, nil
}

// UnapproveConcept clears a view slot approval while keeping all concept candidates intact.
func (s *Store) UnapproveConcept(subject, view string) error {
	if strings.TrimSpace(subject) == "" || strings.TrimSpace(view) == "" {
		return fmt.Errorf("%w: subject and view are required", ErrInvalid)
	}
	_, err := s.db.Exec(`DELETE FROM concept_approvals WHERE subject = ? AND view = ?`, subject, view)
	return err
}

// GetApprovedConcept returns the approved candidate for (subject, view), or sql.ErrNoRows if unapproved.
func (s *Store) GetApprovedConcept(subject, view string) (*ConceptApproval, *ConceptCandidate, error) {
	var app ConceptApproval
	err := s.db.QueryRow(`
		SELECT subject, view, candidate_id, approved_at
		FROM concept_approvals WHERE subject = ? AND view = ?
	`, subject, view).Scan(&app.Subject, &app.View, &app.CandidateID, &app.ApprovedAt)
	if err != nil {
		return nil, nil, err
	}
	var c ConceptCandidate
	var dStr string
	err = s.db.QueryRow(`
		SELECT id, subject, batch, name, file, sha256, details_json, created_at
		FROM concept_candidates WHERE id = ?
	`, app.CandidateID).Scan(&c.ID, &c.Subject, &c.Batch, &c.Name, &c.File, &c.SHA256, &dStr, &c.CreatedAt)
	if err != nil {
		return nil, nil, err
	}
	_ = json.Unmarshal([]byte(dStr), &c.Details)
	return &app, &c, nil
}

// ListConcepts returns all candidates and approvals (optionally filtered by subject).
func (s *Store) ListConcepts(subject string) ([]ConceptCandidate, []ConceptApproval, error) {
	var cRows *sql.Rows
	var err error
	if subject != "" {
		cRows, err = s.db.Query(`SELECT id, subject, batch, name, file, sha256, details_json, created_at FROM concept_candidates WHERE subject = ? ORDER BY id DESC`, subject)
	} else {
		cRows, err = s.db.Query(`SELECT id, subject, batch, name, file, sha256, details_json, created_at FROM concept_candidates ORDER BY subject, id DESC`)
	}
	if err != nil {
		return nil, nil, err
	}
	defer cRows.Close()

	candidates := make([]ConceptCandidate, 0)
	for cRows.Next() {
		var c ConceptCandidate
		var dStr string
		if err := cRows.Scan(&c.ID, &c.Subject, &c.Batch, &c.Name, &c.File, &c.SHA256, &dStr, &c.CreatedAt); err != nil {
			return nil, nil, err
		}
		_ = json.Unmarshal([]byte(dStr), &c.Details)
		candidates = append(candidates, c)
	}

	var aRows *sql.Rows
	if subject != "" {
		aRows, err = s.db.Query(`SELECT subject, view, candidate_id, approved_at FROM concept_approvals WHERE subject = ? ORDER BY view`, subject)
	} else {
		aRows, err = s.db.Query(`SELECT subject, view, candidate_id, approved_at FROM concept_approvals ORDER BY subject, view`)
	}
	if err != nil {
		return nil, nil, err
	}
	defer aRows.Close()

	approvals := make([]ConceptApproval, 0)
	for aRows.Next() {
		var a ConceptApproval
		if err := aRows.Scan(&a.Subject, &a.View, &a.CandidateID, &a.ApprovedAt); err != nil {
			return nil, nil, err
		}
		approvals = append(approvals, a)
	}
	return candidates, approvals, nil
}
