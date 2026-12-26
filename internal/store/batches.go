package store

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// ReviewBatch represents a chronological Hub media drop or structured review batch
// (replacing :8960 Workbench `workbench review create` and `/feed`).
type ReviewBatch struct {
	ID          string            `json:"id"`
	Project     string            `json:"project,omitempty"`
	Kind        string            `json:"kind"` // batch | feed
	Title       string            `json:"title"`
	Description string            `json:"description,omitempty"`
	Mode        string            `json:"mode"`   // single | side_by_side | swipe
	Status      string            `json:"status"` // open | approved | needs-fix | archived
	SourceDir   string            `json:"sourceDir,omitempty"`
	Metadata    map[string]any    `json:"metadata,omitempty"`
	Items       []ReviewBatchItem   `json:"items,omitempty"`
	Notes       []ReviewBatchNote   `json:"notes,omitempty"`
	Defects     []ReviewBatchDefect `json:"defects,omitempty"`
	CreatedAt   string              `json:"createdAt"`
	UpdatedAt   string              `json:"updatedAt"`
}

// ReviewBatchDefect is a 3D/2D spatial defect ticket saved against an item in a ReviewBatch
// (carrying camera pose, animation clip/time, 3D/UV raycast anchors, and saved PNG overlays/masks).
type ReviewBatchDefect struct {
	ID            string         `json:"id"`
	BatchID       string         `json:"batchId"`
	ItemName      string         `json:"itemName,omitempty"`
	Kind          string         `json:"kind"`
	Note          string         `json:"note,omitempty"`
	Status        string         `json:"status"` // open | resolved
	Payload       map[string]any `json:"payload,omitempty"`
	OverlayRel    string         `json:"overlayRel,omitempty"`
	BeforeRel     string         `json:"beforeRel,omitempty"`
	TargetMaskRel string         `json:"targetMaskRel,omitempty"`
	SampleMaskRel string         `json:"sampleMaskRel,omitempty"`
	OverlayURL    string         `json:"overlayUrl,omitempty"`
	BeforeURL     string         `json:"beforeUrl,omitempty"`
	TargetMaskURL string         `json:"targetMaskUrl,omitempty"`
	SampleMaskURL string         `json:"sampleMaskUrl,omitempty"`
	CreatedAt     string         `json:"createdAt"`
}

// CreateBatchDefectInput describes a new 3D defect ticket submitted on a review batch item.
type CreateBatchDefectInput struct {
	ItemName      string
	Kind          string
	Note          string
	Payload       map[string]any
	OverlayPNG    string
	BeforePNG     string
	TargetMaskPNG string
	SampleMaskPNG string
}

// ReviewBatchNote is a structured timestamped review note (e.g. for audio comparisons).
type ReviewBatchNote struct {
	ID        string   `json:"id"`
	BatchID   string   `json:"batchId"`
	GroupID   string   `json:"groupId,omitempty"`
	TakeID    string   `json:"takeId,omitempty"`
	ItemName  string   `json:"itemName,omitempty"`
	SongTime  float64  `json:"songTime"`
	LoopStart *float64 `json:"loopStart,omitempty"`
	LoopEnd   *float64 `json:"loopEnd,omitempty"`
	Text      string   `json:"text"`
	Author    string   `json:"author,omitempty"`
	ReplayURL string   `json:"replayUrl,omitempty"`
	CreatedAt string   `json:"createdAt"`
}

// CreateBatchNoteInput describes a new timestamped note on a review batch.
type CreateBatchNoteInput struct {
	GroupID   string
	TakeID    string
	ItemName  string
	SongTime  float64
	LoopStart *float64
	LoopEnd   *float64
	Text      string
	Author    string
}

// ReviewBatchItem is one immutable media artifact inside a ReviewBatch with human marks & notes.
type ReviewBatchItem struct {
	BatchID   string `json:"batchId"`
	Name      string `json:"name"`
	RelPath   string `json:"relPath"`
	MediaKind string `json:"mediaKind"` // image | video | splat | mesh | vdtm | audio | file
	Bytes     int64  `json:"bytes"`
	Rating    string `json:"rating,omitempty"` // "" | good | maybe | bad
	Marked    bool   `json:"marked"`
	Note      string `json:"note,omitempty"`
	SortOrder int    `json:"sortOrder"`
	UpdatedAt string `json:"updatedAt"`
}

// ReviewBatchSummary is the compact list entry returned by ListBatches.
type ReviewBatchSummary struct {
	ReviewBatch
	ItemCount   int    `json:"itemCount"`
	GoodCount   int    `json:"goodCount"`
	BadCount    int    `json:"badCount"`
	MaybeCount  int    `json:"maybeCount"`
	MarkedCount int    `json:"markedCount"`
	NoteCount   int    `json:"noteCount,omitempty"`
	DefectCount int    `json:"defectCount,omitempty"`
	ThumbName   string `json:"thumbName,omitempty"`
	ThumbKind   string `json:"thumbKind,omitempty"`
}

// BatchStore manages Hub-wide SQLite storage and immutable media copies for Review Batches & Feed drops.
type BatchStore struct {
	db       *sql.DB
	mediaDir string
}

// OpenBatchStore opens or initializes the Hub-level review batches & feed SQLite database.
func OpenBatchStore(sqlitePath, mediaDir string) (*BatchStore, error) {
	if err := os.MkdirAll(filepath.Dir(sqlitePath), 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(mediaDir, 0o755); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", sqlitePath+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	bs := &BatchStore{db: db, mediaDir: mediaDir}
	if err := bs.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return bs, nil
}

func (b *BatchStore) Close() error {
	if b == nil || b.db == nil {
		return nil
	}
	return b.db.Close()
}

func (b *BatchStore) MediaDir() string {
	return b.mediaDir
}

func (b *BatchStore) migrate() error {
	const ddl = `
CREATE TABLE IF NOT EXISTS review_batches (
	id TEXT PRIMARY KEY,
	project TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL DEFAULT 'batch',
	title TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	mode TEXT NOT NULL DEFAULT 'single',
	status TEXT NOT NULL DEFAULT 'open',
	source_dir TEXT NOT NULL DEFAULT '',
	metadata_json TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_batches_created ON review_batches(created_at DESC);

CREATE TABLE IF NOT EXISTS review_batch_items (
	batch_id TEXT NOT NULL REFERENCES review_batches(id) ON DELETE CASCADE,
	name TEXT NOT NULL,
	rel_path TEXT NOT NULL,
	media_kind TEXT NOT NULL DEFAULT 'file',
	bytes INTEGER NOT NULL DEFAULT 0,
	rating TEXT NOT NULL DEFAULT '',
	marked INTEGER NOT NULL DEFAULT 0,
	note TEXT NOT NULL DEFAULT '',
	sort_order INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (batch_id, name)
);
CREATE INDEX IF NOT EXISTS idx_review_batch_items_order ON review_batch_items(batch_id, sort_order, name);

CREATE TABLE IF NOT EXISTS review_batch_notes (
	id TEXT PRIMARY KEY,
	batch_id TEXT NOT NULL REFERENCES review_batches(id) ON DELETE CASCADE,
	group_id TEXT NOT NULL DEFAULT '',
	take_id TEXT NOT NULL DEFAULT '',
	item_name TEXT NOT NULL DEFAULT '',
	song_time REAL NOT NULL DEFAULT 0,
	loop_start REAL,
	loop_end REAL,
	text TEXT NOT NULL,
	author TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_batch_notes_batch ON review_batch_notes(batch_id, created_at ASC);

CREATE TABLE IF NOT EXISTS review_batch_defects (
	id TEXT PRIMARY KEY,
	batch_id TEXT NOT NULL REFERENCES review_batches(id) ON DELETE CASCADE,
	item_name TEXT NOT NULL DEFAULT '',
	kind TEXT NOT NULL DEFAULT 'color_smear',
	note TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'open',
	payload_json TEXT NOT NULL DEFAULT '{}',
	overlay_rel TEXT NOT NULL DEFAULT '',
	before_rel TEXT NOT NULL DEFAULT '',
	target_mask_rel TEXT NOT NULL DEFAULT '',
	sample_mask_rel TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_batch_defects_batch ON review_batch_defects(batch_id, created_at ASC);
`
	_, err := b.db.Exec(ddl)
	if err != nil {
		return err
	}
	// Backfill any previously rated items so `marked` and `markedCount` stay consistent with `rating`.
	_, err = b.db.Exec(`UPDATE review_batch_items SET marked = 1 WHERE rating != '' AND marked = 0`)
	return err
}

// CreateBatchInput specifies a new review batch or feed drop.
type CreateBatchInput struct {
	Project     string
	Kind        string // batch | feed
	Title       string
	Description string
	Mode        string // single | side_by_side | swipe
	SourceDir   string
	Metadata    map[string]any
	Files       []BatchFileInput
}

// BatchFileInput describes a file to ingest (either on-disk Path or in-memory Bytes).
type BatchFileInput struct {
	Name  string
	Path  string
	Bytes []byte
}

func newBatchID(prefix string) string {
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	return fmt.Sprintf("%s-%s-%s", prefix, time.Now().UTC().Format("20060102-150405"), hex.EncodeToString(rnd[:]))
}

func classifyBatchMedia(name string) string {
	lower := strings.ToLower(name)
	ext := filepath.Ext(lower)
	switch ext {
	case ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp":
		return "image"
	case ".mp4", ".webm", ".mov", ".mkv":
		return "video"
	case ".vsplat", ".spz", ".ply", ".sog", ".bbbin":
		return "splat"
	case ".json":
		if strings.HasSuffix(lower, ".bbsplat.json") || strings.HasSuffix(lower, ".splat.json") {
			return "splat"
		}
		return "file"
	case ".glb", ".gltf":
		if strings.Contains(lower, "splat") || strings.Contains(lower, "bound") || strings.Contains(lower, "playable") {
			return "splat"
		}
		return "mesh"
	case ".vdtm", ".rvdtm":
		return "vdtm"
	case ".ogg", ".wav", ".mp3", ".flac", ".m4a", ".opus", ".aac", ".aiff", ".aif", ".weba":
		return "audio"
	default:
		return "file"
	}
}

// copySplatCompanions copies sibling runtime files referenced by a `.bbsplat.json`/`.splat.json`
// manifest (body `.bbbin`/`.vsplat`, atlas PNG/WebP, core/rig `.glb`, normals `.bin`) or a
// standalone `.bbbin` (matching atlas PNG/WebP) into batchDir so `/media/<sibling>` serves them
// seamlessly without polluting the batch sidebar item list.
func copySplatCompanions(srcPath, batchDir string) {
	lower := strings.ToLower(srcPath)
	srcDir := filepath.Dir(srcPath)
	copyRel := func(rel string) {
		rel = strings.TrimSpace(rel)
		if rel == "" || filepath.IsAbs(rel) || strings.Contains(rel, "..") {
			return
		}
		clean := filepath.Clean(rel)
		if strings.HasPrefix(clean, "..") || strings.ContainsRune(clean, filepath.Separator) {
			return
		}
		src := filepath.Join(srcDir, clean)
		st, err := os.Stat(src)
		if err != nil || st.IsDir() {
			return
		}
		dst := filepath.Join(batchDir, clean)
		if _, err := os.Stat(dst); err == nil {
			return
		}
		_, _ = copyOrLinkFile(src, dst)
	}

	if strings.HasSuffix(lower, ".bbsplat.json") || strings.HasSuffix(lower, ".splat.json") {
		raw, err := os.ReadFile(srcPath)
		if err != nil {
			return
		}
		var doc map[string]any
		if json.Unmarshal(raw, &doc) != nil {
			return
		}
		for _, k := range []string{"body", "atlas", "core", "rig", "under"} {
			if s, ok := doc[k].(string); ok {
				copyRel(s)
			}
		}
		if nm, ok := doc["normals"].(string); ok {
			copyRel(nm)
		} else if nmMap, ok := doc["normals"].(map[string]any); ok {
			for k, v := range nmMap {
				copyRel(k)
				if s, ok := v.(string); ok {
					copyRel(s)
				}
			}
		}
		if vars, ok := doc["variants"].(map[string]any); ok {
			for _, v := range vars {
				if s, ok := v.(string); ok {
					copyRel(s)
				} else if vm, ok := v.(map[string]any); ok {
					for _, vk := range []string{"body", "atlas", "core"} {
						if s, ok := vm[vk].(string); ok {
							copyRel(s)
						}
					}
				}
			}
		}
		return
	}

	if strings.HasSuffix(lower, ".bbbin") {
		stem := strings.TrimSuffix(filepath.Base(srcPath), filepath.Ext(srcPath))
		for _, cand := range []string{
			stem + ".bbsplat.json",
			"character.json",
			stem + "_atlas.png",
			stem + ".png",
			"atlas_rgba8.png",
			"atlas.png",
		} {
			copyRel(cand)
		}
	}
}

// CreateBatch ingests files from SourceDir and/or explicit Files into immutable Hub storage.
func (b *BatchStore) CreateBatch(in CreateBatchInput) (*ReviewBatch, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = "Untitled Review Drop"
	}
	kind := strings.TrimSpace(in.Kind)
	if kind != "feed" {
		kind = "batch"
	}
	mode := strings.TrimSpace(in.Mode)
	if mode != "side_by_side" && mode != "swipe" {
		mode = "single"
	}

	files := append([]BatchFileInput(nil), in.Files...)
	if strings.TrimSpace(in.SourceDir) != "" {
		entries, err := os.ReadDir(in.SourceDir)
		if err != nil {
			return nil, fmt.Errorf("read source dir %s: %w", in.SourceDir, err)
		}
		sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
		for _, de := range entries {
			if de.IsDir() || strings.HasPrefix(de.Name(), ".") {
				continue
			}
			files = append(files, BatchFileInput{
				Name: de.Name(),
				Path: filepath.Join(in.SourceDir, de.Name()),
			})
		}
	}
	if len(files) == 0 {
		return nil, fmt.Errorf("%w: at least one file or non-empty dir is required", ErrInvalid)
	}

	prefix := "rb"
	if kind == "feed" {
		prefix = "fd"
	}
	id := newBatchID(prefix)
	batchDir := filepath.Join(b.mediaDir, id)
	if err := os.MkdirAll(batchDir, 0o755); err != nil {
		return nil, err
	}

	now := time.Now().UTC().Format(time.RFC3339)
	metaJSON := "{}"
	if len(in.Metadata) > 0 {
		if raw, err := json.Marshal(in.Metadata); err == nil {
			metaJSON = string(raw)
		}
	}

	items := make([]ReviewBatchItem, 0, len(files))
	usedNames := map[string]bool{}
	for idx, f := range files {
		base := filepath.Base(strings.TrimSpace(f.Name))
		if base == "" || base == "." || base == "/" {
			if f.Path != "" {
				base = filepath.Base(f.Path)
			} else {
				base = fmt.Sprintf("item-%02d.bin", idx+1)
			}
		}
		if usedNames[base] {
			ext := filepath.Ext(base)
			stem := strings.TrimSuffix(base, ext)
			for n := 2; ; n++ {
				cand := fmt.Sprintf("%s-%d%s", stem, n, ext)
				if !usedNames[cand] {
					base = cand
					break
				}
			}
		}
		usedNames[base] = true

		dst := filepath.Join(batchDir, base)
		var size int64
		if len(f.Bytes) > 0 {
			if err := os.WriteFile(dst, f.Bytes, 0o644); err != nil {
				return nil, err
			}
			size = int64(len(f.Bytes))
		} else if f.Path != "" {
			n, err := copyOrLinkFile(f.Path, dst)
			if err != nil {
				return nil, fmt.Errorf("ingest %s: %w", f.Path, err)
			}
			size = n
			// For splat manifests (.bbsplat.json / .splat.json) or standalone .bbbin files,
			// copy referenced sibling companion assets (atlas PNG/WebP, .bbbin body, core .glb, rig .glb)
			// into batchDir so /api/v1/review-batches/{id}/media/<sibling> serves them without adding
			// duplicate companion rows to the review sidebar.
			copySplatCompanions(f.Path, batchDir)
		} else {
			continue
		}
		items = append(items, ReviewBatchItem{
			BatchID:   id,
			Name:      base,
			RelPath:   filepath.ToSlash(filepath.Join(id, base)),
			MediaKind: classifyBatchMedia(base),
			Bytes:     size,
			SortOrder: idx,
			UpdatedAt: now,
		})
	}
	if len(items) == 0 {
		_ = os.RemoveAll(batchDir)
		return nil, fmt.Errorf("%w: no readable files ingested", ErrInvalid)
	}

	tx, err := b.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.Exec(`
		INSERT INTO review_batches (id, project, kind, title, description, mode, status, source_dir, metadata_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)
	`, id, strings.TrimSpace(in.Project), kind, title, in.Description, mode, in.SourceDir, metaJSON, now, now); err != nil {
		return nil, err
	}

	stmt, err := tx.Prepare(`
		INSERT INTO review_batch_items (batch_id, name, rel_path, media_kind, bytes, rating, marked, note, sort_order, updated_at)
		VALUES (?, ?, ?, ?, ?, '', 0, '', ?, ?)
	`)
	if err != nil {
		return nil, err
	}
	defer stmt.Close()
	for _, it := range items {
		if _, err := stmt.Exec(it.BatchID, it.Name, it.RelPath, it.MediaKind, it.Bytes, it.SortOrder, it.UpdatedAt); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	return &ReviewBatch{
		ID:          id,
		Project:     strings.TrimSpace(in.Project),
		Kind:        kind,
		Title:       title,
		Description: in.Description,
		Mode:        mode,
		Status:      "open",
		SourceDir:   in.SourceDir,
		Metadata:    in.Metadata,
		Items:       items,
		CreatedAt:   now,
		UpdatedAt:   now,
	}, nil
}

func copyOrLinkFile(src, dst string) (int64, error) {
	info, err := os.Stat(src)
	if err != nil {
		return 0, err
	}
	if os.Link(src, dst) == nil {
		return info.Size(), nil
	}
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return 0, err
	}
	n, cpErr := io.Copy(out, in)
	clErr := out.Close()
	if cpErr != nil {
		return 0, cpErr
	}
	return n, clErr
}

// ListBatches lists chronological Hub review batches & feed drops (newest first).
func (b *BatchStore) ListBatches(project, kind string, limit int) ([]ReviewBatchSummary, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	query := `SELECT id, project, kind, title, description, mode, status, source_dir, metadata_json, created_at, updated_at FROM review_batches WHERE 1=1`
	var args []any
	if project != "" {
		query += ` AND project = ?`
		args = append(args, project)
	}
	if kind != "" {
		query += ` AND kind = ?`
		args = append(args, kind)
	}
	query += ` ORDER BY created_at DESC LIMIT ?`
	args = append(args, limit)

	rows, err := b.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]ReviewBatchSummary, 0)
	for rows.Next() {
		var rb ReviewBatchSummary
		var metaJSON string
		if err := rows.Scan(&rb.ID, &rb.Project, &rb.Kind, &rb.Title, &rb.Description, &rb.Mode, &rb.Status, &rb.SourceDir, &metaJSON, &rb.CreatedAt, &rb.UpdatedAt); err != nil {
			return nil, err
		}
		if metaJSON != "" && metaJSON != "{}" {
			_ = json.Unmarshal([]byte(metaJSON), &rb.Metadata)
		}
		out = append(out, rb)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	for i := range out {
		items, err := b.listItems(out[i].ID)
		if err != nil {
			return nil, err
		}
		out[i].ItemCount = len(items)
		for _, it := range items {
			switch it.Rating {
			case "good":
				out[i].GoodCount++
			case "bad":
				out[i].BadCount++
			case "maybe":
				out[i].MaybeCount++
			}
			if it.Marked || it.Rating != "" {
				out[i].MarkedCount++
			}
			if out[i].ThumbName == "" && it.MediaKind == "image" {
				out[i].ThumbName = it.Name
				out[i].ThumbKind = it.MediaKind
			}
		}
		if out[i].ThumbName == "" && len(items) > 0 {
			out[i].ThumbName = items[0].Name
			out[i].ThumbKind = items[0].MediaKind
		}
		var noteCount int
		_ = b.db.QueryRow(`SELECT COUNT(*) FROM review_batch_notes WHERE batch_id = ?`, out[i].ID).Scan(&noteCount)
		out[i].NoteCount = noteCount
		var defectCount int
		_ = b.db.QueryRow(`SELECT COUNT(*) FROM review_batch_defects WHERE batch_id = ? AND status = 'open'`, out[i].ID).Scan(&defectCount)
		out[i].DefectCount = defectCount
	}
	return out, nil
}

func (b *BatchStore) listItems(batchID string) ([]ReviewBatchItem, error) {
	rows, err := b.db.Query(`
		SELECT batch_id, name, rel_path, media_kind, bytes, rating, marked, note, sort_order, updated_at
		FROM review_batch_items
		WHERE batch_id = ?
		ORDER BY sort_order ASC, name ASC
	`, batchID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]ReviewBatchItem, 0)
	for rows.Next() {
		var it ReviewBatchItem
		var marked int
		if err := rows.Scan(&it.BatchID, &it.Name, &it.RelPath, &it.MediaKind, &it.Bytes, &it.Rating, &marked, &it.Note, &it.SortOrder, &it.UpdatedAt); err != nil {
			return nil, err
		}
		it.Marked = marked != 0
		items = append(items, it)
	}
	return items, rows.Err()
}

// GetBatch retrieves a review batch and all its items & marks.
func (b *BatchStore) GetBatch(id string) (*ReviewBatch, error) {
	var rb ReviewBatch
	var metaJSON string
	err := b.db.QueryRow(`
		SELECT id, project, kind, title, description, mode, status, source_dir, metadata_json, created_at, updated_at
		FROM review_batches WHERE id = ?
	`, id).Scan(&rb.ID, &rb.Project, &rb.Kind, &rb.Title, &rb.Description, &rb.Mode, &rb.Status, &rb.SourceDir, &metaJSON, &rb.CreatedAt, &rb.UpdatedAt)
	if err != nil {
		return nil, err
	}
	if metaJSON != "" && metaJSON != "{}" {
		_ = json.Unmarshal([]byte(metaJSON), &rb.Metadata)
	}
	items, err := b.listItems(id)
	if err != nil {
		return nil, err
	}
	rb.Items = items
	notes, err := b.ListBatchNotes(id)
	if err != nil {
		return nil, err
	}
	rb.Notes = notes
	defects, err := b.ListBatchDefects(id)
	if err != nil {
		return nil, err
	}
	rb.Defects = defects
	return &rb, nil
}

// ListBatchNotes returns all chronological timestamped notes for a review batch.
func (b *BatchStore) ListBatchNotes(batchID string) ([]ReviewBatchNote, error) {
	rows, err := b.db.Query(`
		SELECT id, batch_id, group_id, take_id, item_name, song_time, loop_start, loop_end, text, author, created_at
		FROM review_batch_notes
		WHERE batch_id = ?
		ORDER BY created_at ASC, rowid ASC -- times are whole seconds and ids random, so the order they were added in
	`, batchID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	notes := make([]ReviewBatchNote, 0)
	for rows.Next() {
		var n ReviewBatchNote
		var loopStart, loopEnd sql.NullFloat64
		if err := rows.Scan(&n.ID, &n.BatchID, &n.GroupID, &n.TakeID, &n.ItemName, &n.SongTime, &loopStart, &loopEnd, &n.Text, &n.Author, &n.CreatedAt); err != nil {
			return nil, err
		}
		if loopStart.Valid {
			v := loopStart.Float64
			n.LoopStart = &v
		}
		if loopEnd.Valid {
			v := loopEnd.Float64
			n.LoopEnd = &v
		}
		notes = append(notes, n)
	}
	return notes, rows.Err()
}

// AddBatchNote appends a timestamped review note to an existing batch.
func (b *BatchStore) AddBatchNote(batchID string, in CreateBatchNoteInput) (*ReviewBatchNote, error) {
	text := strings.TrimSpace(in.Text)
	if text == "" {
		return nil, fmt.Errorf("%w: note text is required", ErrInvalid)
	}
	var exists int
	if err := b.db.QueryRow(`SELECT 1 FROM review_batches WHERE id = ?`, batchID).Scan(&exists); err != nil {
		return nil, err
	}
	id := newBatchID("rn")
	now := time.Now().UTC().Format(time.RFC3339)
	var ls, le any
	if in.LoopStart != nil {
		ls = *in.LoopStart
	}
	if in.LoopEnd != nil {
		le = *in.LoopEnd
	}
	if _, err := b.db.Exec(`
		INSERT INTO review_batch_notes (id, batch_id, group_id, take_id, item_name, song_time, loop_start, loop_end, text, author, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`, id, batchID, strings.TrimSpace(in.GroupID), strings.TrimSpace(in.TakeID), strings.TrimSpace(in.ItemName), in.SongTime, ls, le, text, strings.TrimSpace(in.Author), now); err != nil {
		return nil, err
	}
	_, _ = b.db.Exec(`UPDATE review_batches SET updated_at = ? WHERE id = ?`, now, batchID)
	return &ReviewBatchNote{
		ID:        id,
		BatchID:   batchID,
		GroupID:   strings.TrimSpace(in.GroupID),
		TakeID:    strings.TrimSpace(in.TakeID),
		ItemName:  strings.TrimSpace(in.ItemName),
		SongTime:  in.SongTime,
		LoopStart: in.LoopStart,
		LoopEnd:   in.LoopEnd,
		Text:      text,
		Author:    strings.TrimSpace(in.Author),
		CreatedAt: now,
	}, nil
}

// DeleteBatchNote removes a timestamped note from a batch.
func (b *BatchStore) DeleteBatchNote(batchID, noteID string) error {
	res, err := b.db.Exec(`DELETE FROM review_batch_notes WHERE batch_id = ? AND id = ?`, batchID, noteID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	now := time.Now().UTC().Format(time.RFC3339)
	_, _ = b.db.Exec(`UPDATE review_batches SET updated_at = ? WHERE id = ?`, now, batchID)
	return nil
}

func decodeDataURLPNG(raw string) ([]byte, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, false
	}
	if idx := strings.Index(s, ","); idx >= 0 && strings.HasPrefix(s[:idx], "data:") {
		s = s[idx+1:]
	}
	data, err := base64.StdEncoding.DecodeString(s)
	if err != nil || len(data) == 0 {
		return nil, false
	}
	return data, true
}

// ListBatchDefects returns all 3D/2D defect tickets attached to a review batch.
func (b *BatchStore) ListBatchDefects(batchID string) ([]ReviewBatchDefect, error) {
	rows, err := b.db.Query(`
		SELECT id, batch_id, item_name, kind, note, status, payload_json, overlay_rel, before_rel, target_mask_rel, sample_mask_rel, created_at
		FROM review_batch_defects
		WHERE batch_id = ?
		ORDER BY created_at ASC, rowid ASC -- times are whole seconds and ids random, so the order they were added in
	`, batchID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]ReviewBatchDefect, 0)
	for rows.Next() {
		var d ReviewBatchDefect
		var payloadJSON string
		if err := rows.Scan(
			&d.ID, &d.BatchID, &d.ItemName, &d.Kind, &d.Note, &d.Status,
			&payloadJSON, &d.OverlayRel, &d.BeforeRel, &d.TargetMaskRel, &d.SampleMaskRel, &d.CreatedAt,
		); err != nil {
			return nil, err
		}
		if payloadJSON != "" && payloadJSON != "{}" {
			_ = json.Unmarshal([]byte(payloadJSON), &d.Payload)
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// AddBatchDefect persists a 3D/2D defect ticket and saves any PNG masks/overlays under <mediaDir>/<batchId>/defects/<id>/.
func (b *BatchStore) AddBatchDefect(batchID string, in CreateBatchDefectInput) (*ReviewBatchDefect, error) {
	var exists int
	if err := b.db.QueryRow(`SELECT 1 FROM review_batches WHERE id = ?`, batchID).Scan(&exists); err != nil {
		return nil, err
	}
	id := newBatchID("df")
	now := time.Now().UTC().Format(time.RFC3339)
	kind := strings.TrimSpace(in.Kind)
	if kind == "" {
		kind = "color_smear"
	}
	itemName := strings.TrimSpace(in.ItemName)
	note := strings.TrimSpace(in.Note)

	defectDir := filepath.Join(b.mediaDir, batchID, "defects", id)
	savePNG := func(raw, filename string) string {
		data, ok := decodeDataURLPNG(raw)
		if !ok {
			return ""
		}
		if err := os.MkdirAll(defectDir, 0o755); err != nil {
			return ""
		}
		dst := filepath.Join(defectDir, filename)
		if err := os.WriteFile(dst, data, 0o644); err != nil {
			return ""
		}
		return filepath.ToSlash(filepath.Join("defects", id, filename))
	}

	overlayRel := savePNG(in.OverlayPNG, "overlay.png")
	beforeRel := savePNG(in.BeforePNG, "before.png")
	targetMaskRel := savePNG(in.TargetMaskPNG, "target_mask.png")
	sampleMaskRel := savePNG(in.SampleMaskPNG, "sample_mask.png")

	cleanPayload := make(map[string]any, len(in.Payload))
	for k, v := range in.Payload {
		switch k {
		case "overlayPng", "beforePng", "targetMaskPng", "sampleMaskPng":
			continue
		default:
			cleanPayload[k] = v
		}
	}
	payloadBytes, err := json.Marshal(cleanPayload)
	if err != nil {
		payloadBytes = []byte("{}")
	}

	if _, err := b.db.Exec(`
		INSERT INTO review_batch_defects (
			id, batch_id, item_name, kind, note, status, payload_json,
			overlay_rel, before_rel, target_mask_rel, sample_mask_rel, created_at
		) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)
	`, id, batchID, itemName, kind, note, string(payloadBytes), overlayRel, beforeRel, targetMaskRel, sampleMaskRel, now); err != nil {
		return nil, err
	}
	_, _ = b.db.Exec(`UPDATE review_batches SET updated_at = ? WHERE id = ?`, now, batchID)

	defect := &ReviewBatchDefect{
		ID:            id,
		BatchID:       batchID,
		ItemName:      itemName,
		Kind:          kind,
		Note:          note,
		Status:        "open",
		Payload:       cleanPayload,
		OverlayRel:    overlayRel,
		BeforeRel:     beforeRel,
		TargetMaskRel: targetMaskRel,
		SampleMaskRel: sampleMaskRel,
		CreatedAt:     now,
	}
	// Write a self-contained ticket.json beside the saved PNGs so offline scripts can read everything directly from disk.
	if err := os.MkdirAll(defectDir, 0o755); err == nil {
		if rawTicket, mErr := json.MarshalIndent(defect, "", "  "); mErr == nil {
			_ = os.WriteFile(filepath.Join(defectDir, "ticket.json"), rawTicket, 0o644)
		}
	}
	return defect, nil
}

// UpdateBatchDefectStatus updates a defect ticket's status (open | resolved).
func (b *BatchStore) UpdateBatchDefectStatus(batchID, defectID, status string) error {
	switch status {
	case "open", "resolved":
	default:
		return fmt.Errorf("%w: invalid defect status %q", ErrInvalid, status)
	}
	res, err := b.db.Exec(`UPDATE review_batch_defects SET status = ? WHERE batch_id = ? AND id = ?`, status, batchID, defectID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	now := time.Now().UTC().Format(time.RFC3339)
	_, _ = b.db.Exec(`UPDATE review_batches SET updated_at = ? WHERE id = ?`, now, batchID)
	return nil
}

// DeleteBatchDefect removes a defect ticket and its saved PNG directory from a batch.
func (b *BatchStore) DeleteBatchDefect(batchID, defectID string) error {
	res, err := b.db.Exec(`DELETE FROM review_batch_defects WHERE batch_id = ? AND id = ?`, batchID, defectID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	_ = os.RemoveAll(filepath.Join(b.mediaDir, batchID, "defects", defectID))
	now := time.Now().UTC().Format(time.RFC3339)
	_, _ = b.db.Exec(`UPDATE review_batches SET updated_at = ? WHERE id = ?`, now, batchID)
	return nil
}

// UpdateBatchStatus updates a batch's top-level status (open | approved | needs-fix | archived).
func (b *BatchStore) UpdateBatchStatus(id, status string) error {
	switch status {
	case "open", "approved", "needs-fix", "archived":
	default:
		return fmt.Errorf("%w: invalid batch status %q", ErrInvalid, status)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := b.db.Exec(`UPDATE review_batches SET status = ?, updated_at = ? WHERE id = ?`, status, now, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// UpdateBatchItem updates rating, marked flag, and/or note on one item inside a review batch.
func (b *BatchStore) UpdateBatchItem(batchID, name string, rating *string, marked *bool, note *string) (*ReviewBatchItem, error) {
	var cur ReviewBatchItem
	var curMarked int
	err := b.db.QueryRow(`
		SELECT batch_id, name, rel_path, media_kind, bytes, rating, marked, note, sort_order, updated_at
		FROM review_batch_items WHERE batch_id = ? AND name = ?
	`, batchID, name).Scan(&cur.BatchID, &cur.Name, &cur.RelPath, &cur.MediaKind, &cur.Bytes, &cur.Rating, &curMarked, &cur.Note, &cur.SortOrder, &cur.UpdatedAt)
	if err != nil {
		return nil, err
	}
	cur.Marked = curMarked != 0
	if rating != nil {
		r := strings.TrimSpace(*rating)
		if r != "" && r != "good" && r != "maybe" && r != "bad" {
			return nil, fmt.Errorf("%w: invalid rating %q", ErrInvalid, r)
		}
		cur.Rating = r
		if marked == nil {
			cur.Marked = r != ""
		}
	}
	if marked != nil {
		cur.Marked = *marked
	}
	if note != nil {
		cur.Note = *note
	}
	now := time.Now().UTC().Format(time.RFC3339)
	cur.UpdatedAt = now
	mInt := 0
	if cur.Marked {
		mInt = 1
	}
	if _, err := b.db.Exec(`
		UPDATE review_batch_items SET rating = ?, marked = ?, note = ?, updated_at = ?
		WHERE batch_id = ? AND name = ?
	`, cur.Rating, mInt, cur.Note, now, batchID, name); err != nil {
		return nil, err
	}
	_, _ = b.db.Exec(`UPDATE review_batches SET updated_at = ? WHERE id = ?`, now, batchID)
	return &cur, nil
}
