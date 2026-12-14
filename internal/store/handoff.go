package store

import (
	"database/sql"
	"errors"
	"strings"
	"time"
)

// ProjectHandoff stores a single pinned Markdown focus/handoff scratchpad per project.
type ProjectHandoff struct {
	Content   string `json:"content"`
	UpdatedBy string `json:"updatedBy,omitempty"`
	UpdatedAt string `json:"updatedAt,omitempty"`
}

func (s *Store) migrateHandoff() error {
	const ddl = `
CREATE TABLE IF NOT EXISTS project_handoff (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	content TEXT NOT NULL DEFAULT '',
	updated_by TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL DEFAULT ''
);
`
	_, err := s.db.Exec(ddl)
	return err
}

// GetHandoff returns the project's current focus/handoff note (empty if unset).
func (s *Store) GetHandoff() (*ProjectHandoff, error) {
	var h ProjectHandoff
	err := s.db.QueryRow(`SELECT content, updated_by, updated_at FROM project_handoff WHERE id = 1`).
		Scan(&h.Content, &h.UpdatedBy, &h.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return &ProjectHandoff{}, nil
	}
	if err != nil {
		return nil, err
	}
	return &h, nil
}

// SetHandoff upserts the project's pinned focus/handoff Markdown note.
func (s *Store) SetHandoff(content, updatedBy string) (*ProjectHandoff, error) {
	now := time.Now().UTC().Format(time.RFC3339)
	cleanBy := strings.TrimSpace(updatedBy)
	_, err := s.db.Exec(`
INSERT INTO project_handoff(id, content, updated_by, updated_at)
VALUES (1, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
	content = excluded.content,
	updated_by = excluded.updated_by,
	updated_at = excluded.updated_at`,
		content, cleanBy, now)
	if err != nil {
		return nil, err
	}
	return &ProjectHandoff{
		Content:   content,
		UpdatedBy: cleanBy,
		UpdatedAt: now,
	}, nil
}
