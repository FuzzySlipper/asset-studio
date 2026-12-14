package store

import (
	"strings"
	"time"
)

// CrewDelivery records one idempotent crew-messaging nudge attempt for a committed TaskEvent.
type CrewDelivery struct {
	EventID       int64  `json:"eventId"`
	TaskID        int64  `json:"taskId,omitempty"`
	EventKind     string `json:"eventKind,omitempty"`
	TargetAddress string `json:"targetAddress"`
	Policy        string `json:"policy"`
	Status        string `json:"status"` // sending | sent | failed | skipped
	Error         string `json:"error,omitempty"`
	SentAt        string `json:"sentAt"`
}

// ClaimCrewDelivery atomically reserves (eventID, targetAddress) so replays/restarts never double-nudge.
// Returns claimed=true only for the first caller that claims this pair.
func (s *Store) ClaimCrewDelivery(eventID int64, targetAddress, policy string) (bool, error) {
	if eventID <= 0 {
		return false, nil
	}
	targetAddress = strings.TrimSpace(targetAddress)
	if targetAddress == "" {
		return false, nil
	}
	policy = strings.TrimSpace(policy)
	if policy == "" {
		policy = "no_wake"
	}
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := s.db.Exec(`
INSERT OR IGNORE INTO crew_deliveries(event_id, target_address, policy, status, error, sent_at)
VALUES (?, ?, ?, 'sending', '', ?)`,
		eventID, targetAddress, policy, now)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// CompleteCrewDelivery updates a claimed delivery row to sent, failed, or skipped.
func (s *Store) CompleteCrewDelivery(eventID int64, targetAddress, status, errMsg string) error {
	now := time.Now().UTC().Format(time.RFC3339)
	_, err := s.db.Exec(`
UPDATE crew_deliveries
SET status = ?, error = ?, sent_at = ?
WHERE event_id = ? AND target_address = ?`,
		strings.TrimSpace(status), strings.TrimSpace(errMsg), now, eventID, strings.TrimSpace(targetAddress))
	return err
}

// RecordManualCrewDelivery logs an explicit user/CLI nudge as a task_event + crew_delivery pair.
func (s *Store) RecordManualCrewDelivery(taskID int64, actor, targetAddress, policy, note, status, errMsg string) (*CrewDelivery, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if err := ensureTaskExistsTx(tx, taskID); err != nil {
		return nil, ErrNotFound
	}
	now := time.Now().UTC().Format(time.RFC3339)
	ev, err := insertTaskEventTx(tx, taskID, "crew_nudge", actor, map[string]any{
		"to":     targetAddress,
		"policy": policy,
		"note":   strings.TrimSpace(note),
		"status": status,
	}, now)
	if err != nil {
		return nil, err
	}
	_, err = tx.Exec(`
INSERT INTO crew_deliveries(event_id, target_address, policy, status, error, sent_at)
VALUES (?, ?, ?, ?, ?, ?)`,
		ev.ID, strings.TrimSpace(targetAddress), strings.TrimSpace(policy), strings.TrimSpace(status), strings.TrimSpace(errMsg), now)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &CrewDelivery{
		EventID:       ev.ID,
		TaskID:        taskID,
		EventKind:     "crew_nudge",
		TargetAddress: strings.TrimSpace(targetAddress),
		Policy:        strings.TrimSpace(policy),
		Status:        strings.TrimSpace(status),
		Error:         strings.TrimSpace(errMsg),
		SentAt:        now,
	}, nil
}

// ListCrewDeliveriesForTask returns recent crew nudge deliveries recorded for a task.
func (s *Store) ListCrewDeliveriesForTask(taskID int64, limit int) ([]CrewDelivery, error) {
	if limit <= 0 {
		limit = 30
	}
	rows, err := s.db.Query(`
SELECT d.event_id, e.task_id, e.kind, d.target_address, d.policy, d.status, d.error, d.sent_at
FROM crew_deliveries d
JOIN task_events e ON e.id = d.event_id
WHERE e.task_id = ?
ORDER BY d.event_id DESC, d.target_address ASC
LIMIT ?`, taskID, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	out := make([]CrewDelivery, 0)
	for rows.Next() {
		var item CrewDelivery
		if err := rows.Scan(&item.EventID, &item.TaskID, &item.EventKind, &item.TargetAddress, &item.Policy, &item.Status, &item.Error, &item.SentAt); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, nil
}
