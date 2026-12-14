package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	TaskStatusBacklog    = "backlog"
	TaskStatusPlanned    = "planned"
	TaskStatusInProgress = "in_progress"
	TaskStatusReview     = "review"
	TaskStatusBlocked    = "blocked"
	TaskStatusDone       = "done"
	TaskStatusCancelled  = "cancelled"

	TaskAvailabilityAvailable             = "available"
	TaskAvailabilityWaitingOnDependencies = "waiting_on_dependencies"

	MilestoneStatusOpen     = "open"
	MilestoneStatusDone     = "done"
	MilestoneStatusArchived = "archived"

	ReviewVerdictPending          = "pending"
	ReviewVerdictApproved         = "approved"
	ReviewVerdictChangesRequested = "changes_requested"
	ReviewVerdictComment          = "comment"
)

var (
	ErrNotFound = errors.New("not found")
	ErrCycle    = errors.New("cycle detected")

	reCrewSeat    = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$`)
	reCrewSession = regexp.MustCompile(`^s/[0-9a-f]{8,64}$`)
	reSlugClean   = regexp.MustCompile(`[^a-z0-9]+`)
)

// IsCrewAddress reports whether s matches a crew seat (`scope.name`) or session (`s/<hex>`).
func IsCrewAddress(s string) bool {
	return CrewAddressKind(s) != ""
}

// CrewAddressKind returns "seat", "session", or "" for plain human/label strings.
func CrewAddressKind(s string) string {
	v := strings.TrimSpace(s)
	if reCrewSeat.MatchString(v) {
		return "seat"
	}
	if reCrewSession.MatchString(v) {
		return "session"
	}
	return ""
}

func isValidTaskStatus(status string) bool {
	switch status {
	case TaskStatusBacklog, TaskStatusPlanned, TaskStatusInProgress, TaskStatusReview, TaskStatusBlocked, TaskStatusDone, TaskStatusCancelled:
		return true
	default:
		return false
	}
}

func isTerminalTaskStatus(status string) bool {
	return status == TaskStatusDone || status == TaskStatusCancelled
}

func isValidMilestoneStatus(status string) bool {
	switch status {
	case MilestoneStatusOpen, MilestoneStatusDone, MilestoneStatusArchived:
		return true
	default:
		return false
	}
}

func isValidReviewVerdict(verdict string) bool {
	switch verdict {
	case ReviewVerdictPending, ReviewVerdictApproved, ReviewVerdictChangesRequested, ReviewVerdictComment:
		return true
	default:
		return false
	}
}

func normalizeLinkKind(kind string) string {
	k := strings.ToLower(strings.TrimSpace(kind))
	switch k {
	case "asset", "doc", "batch", "concept", "workflow", "data", "url":
		return k
	default:
		return ""
	}
}

func normalizeTags(tags []string) []string {
	seen := make(map[string]bool, len(tags))
	out := make([]string, 0, len(tags))
	for _, raw := range tags {
		v := strings.ToLower(strings.TrimSpace(raw))
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	sort.Strings(out)
	return out
}

func slugifyMilestone(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = reSlugClean.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if s == "" {
		return fmt.Sprintf("m-%d", time.Now().UTC().Unix())
	}
	return s
}

// CrewNotifyTarget configures an optional per-task crew notification recipient (used in Phase 4).
type CrewNotifyTarget struct {
	Address string `json:"address"`
	Policy  string `json:"policy,omitempty"` // no_wake | next_turn
	Event   string `json:"event,omitempty"`  // on_done | on_review | on_blocked | all
}

// Milestone groups tasks into a lightweight creative/project goal.
type Milestone struct {
	ID          int64  `json:"id"`
	Slug        string `json:"slug"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	Status      string `json:"status"`
	DueDate     string `json:"dueDate,omitempty"`
	DocPath     string `json:"docPath,omitempty"`
	SortOrder   int    `json:"sortOrder"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
}

// MilestoneSummary includes live task progress counts.
type MilestoneSummary struct {
	Milestone
	TotalTasks      int `json:"totalTasks"`
	DoneTasks       int `json:"doneTasks"`
	InProgressTasks int `json:"inProgressTasks"`
	ReviewTasks     int `json:"reviewTasks"`
	BlockedTasks    int `json:"blockedTasks"`
}

// Task represents a project-scoped task stored in SQLite.
type Task struct {
	ID           int64              `json:"id"`
	ParentID     *int64             `json:"parentId,omitempty"`
	MilestoneID  *int64             `json:"milestoneId,omitempty"`
	Title        string             `json:"title"`
	Description  string             `json:"description,omitempty"`
	Status       string             `json:"status"`
	Priority     int                `json:"priority"`
	Assignee     string             `json:"assignee,omitempty"`
	AssigneeKind string             `json:"assigneeKind,omitempty"` // "" | seat | session
	Tags         []string           `json:"tags,omitempty"`
	BlockerNote  string             `json:"blockerNote,omitempty"`
	Notify       []CrewNotifyTarget `json:"notify,omitempty"`
	CreatedBy    string             `json:"createdBy,omitempty"`
	CreatedAt    string             `json:"createdAt"`
	UpdatedAt    string             `json:"updatedAt"`
}

// TaskLink connects a task to a Studio asset, doc, review batch, concept, workflow, data record, or URL.
type TaskLink struct {
	ID         int64  `json:"id"`
	TaskID     int64  `json:"taskId"`
	TargetKind string `json:"targetKind"` // asset | doc | batch | concept | workflow | data | url
	TargetRef  string `json:"targetRef"`
	Label      string `json:"label,omitempty"`
	CreatedAt  string `json:"createdAt"`
}

// TaskDepInfo describes a dependency or dependent task reference.
type TaskDepInfo struct {
	TaskID   int64  `json:"taskId"`
	Title    string `json:"title"`
	Status   string `json:"status"`
	Priority int    `json:"priority"`
}

// TaskReview records an optional, unmandated review request & verdict on a task.
type TaskReview struct {
	ID          int64  `json:"id"`
	TaskID      int64  `json:"taskId"`
	RequestedBy string `json:"requestedBy,omitempty"`
	Reviewer    string `json:"reviewer,omitempty"`
	Verdict     string `json:"verdict"` // pending | approved | changes_requested | comment
	Summary     string `json:"summary,omitempty"`
	BatchID     string `json:"batchId,omitempty"`
	CreatedAt   string `json:"createdAt"`
	DecidedAt   string `json:"decidedAt,omitempty"`
}

// TaskEvent is an append-only event record committed alongside task mutations (drives SSE & Phase 4 CrewNotifier).
type TaskEvent struct {
	ID        int64          `json:"id"`
	TaskID    int64          `json:"taskId"`
	Kind      string         `json:"kind"` // created | status_changed | assigned | updated | comment | dep_added | dep_removed | linked | unlinked | review_requested | review_submitted | unblocked
	Actor     string         `json:"actor,omitempty"`
	Payload   map[string]any `json:"payload,omitempty"`
	CreatedAt string         `json:"createdAt"`
}

// TaskSummary is the list/board representation of a task with rolled-up counts and links.
type TaskSummary struct {
	Task
	Availability              string     `json:"availability"`
	DependencyCount           int        `json:"dependencyCount"`
	UnfinishedDependencyCount int        `json:"unfinishedDependencyCount"`
	SubtaskCount              int        `json:"subtaskCount"`
	DoneSubtaskCount          int        `json:"doneSubtaskCount"`
	PendingReviewCount        int        `json:"pendingReviewCount"`
	Links                     []TaskLink `json:"links,omitempty"`
}

// TaskDetail is the full task view returned by GetTaskDetail.
type TaskDetail struct {
	TaskSummary
	Dependencies []TaskDepInfo `json:"dependencies,omitempty"`
	Dependents   []TaskDepInfo `json:"dependents,omitempty"`
	Subtasks     []TaskSummary `json:"subtasks,omitempty"`
	Reviews      []TaskReview   `json:"reviews,omitempty"`
	Events       []TaskEvent    `json:"events,omitempty"`
	Deliveries   []CrewDelivery `json:"deliveries,omitempty"`
}

// TaskCounts summarizes open/closed task counts across statuses.
type TaskCounts struct {
	Total      int `json:"total"`
	Open       int `json:"open"`
	Available  int `json:"available"`
	Backlog    int `json:"backlog"`
	Planned    int `json:"planned"`
	InProgress int `json:"inProgress"`
	Review     int `json:"review"`
	Blocked    int `json:"blocked"`
	Done       int `json:"done"`
	Cancelled  int `json:"cancelled"`
}

// CreateTaskInput defines inputs for Store.CreateTask.
type CreateTaskInput struct {
	ParentID    *int64             `json:"parentId,omitempty"`
	MilestoneID *int64             `json:"milestoneId,omitempty"`
	Title       string             `json:"title"`
	Description string             `json:"description,omitempty"`
	Status      string             `json:"status,omitempty"`
	Priority    int                `json:"priority,omitempty"`
	Assignee    string             `json:"assignee,omitempty"`
	Tags        []string           `json:"tags,omitempty"`
	BlockerNote string             `json:"blockerNote,omitempty"`
	Notify      []CrewNotifyTarget `json:"notify,omitempty"`
	CreatedBy   string             `json:"createdBy,omitempty"`
	DependsOn   []int64            `json:"dependsOn,omitempty"`
	Links       []TaskLinkInput    `json:"links,omitempty"`
}

// TaskLinkInput defines a Studio link to attach to a task.
type TaskLinkInput struct {
	TargetKind string `json:"targetKind"`
	TargetRef  string `json:"targetRef"`
	Label      string `json:"label,omitempty"`
}

// TaskPatch selectively updates mutable fields on a task.
type TaskPatch struct {
	ParentID         *int64              `json:"parentId,omitempty"`
	ClearParent      bool                `json:"clearParent,omitempty"`
	MilestoneID      *int64              `json:"milestoneId,omitempty"`
	ClearMilestone   bool                `json:"clearMilestone,omitempty"`
	Title            *string             `json:"title,omitempty"`
	Description      *string             `json:"description,omitempty"`
	Status           *string             `json:"status,omitempty"`
	Priority         *int                `json:"priority,omitempty"`
	Assignee         *string             `json:"assignee,omitempty"`
	Tags             *[]string           `json:"tags,omitempty"`
	BlockerNote      *string             `json:"blockerNote,omitempty"`
	Notify           *[]CrewNotifyTarget `json:"notify,omitempty"`
	Actor            string              `json:"actor,omitempty"`
}

// TaskFilter narrows results returned by ListTasks.
type TaskFilter struct {
	Status          string
	Priority        int
	Assignee        string
	Tag             string
	MilestoneID     *int64
	ParentID        *int64
	TargetKind      string
	TargetRef       string
	Query           string
	AvailableOnly   bool
	IncludeTerminal bool
}

// RequestReviewInput defines inputs for Store.RequestTaskReview.
type RequestReviewInput struct {
	RequestedBy string `json:"requestedBy,omitempty"`
	Reviewer    string `json:"reviewer,omitempty"`
	BatchID     string `json:"batchId,omitempty"`
	Summary     string `json:"summary,omitempty"`
}

// SubmitReviewInput defines inputs for Store.SubmitTaskReview.
type SubmitReviewInput struct {
	ReviewID int64  `json:"reviewId,omitempty"` // 0 = latest pending review (or creates standalone record)
	Reviewer string `json:"reviewer,omitempty"`
	Verdict  string `json:"verdict"` // approved | changes_requested | comment
	Summary  string `json:"summary,omitempty"`
	Complete bool   `json:"complete,omitempty"` // if verdict=="approved", also transition task to done
}

// CreateMilestoneInput defines inputs for Store.CreateMilestone.
type CreateMilestoneInput struct {
	Slug        string `json:"slug,omitempty"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	Status      string `json:"status,omitempty"`
	DueDate     string `json:"dueDate,omitempty"`
	DocPath     string `json:"docPath,omitempty"`
	SortOrder   int    `json:"sortOrder,omitempty"`
}

// MilestonePatch selectively updates a milestone.
type MilestonePatch struct {
	Title       *string `json:"title,omitempty"`
	Description *string `json:"description,omitempty"`
	Status      *string `json:"status,omitempty"`
	DueDate     *string `json:"dueDate,omitempty"`
	DocPath     *string `json:"docPath,omitempty"`
	SortOrder   *int    `json:"sortOrder,omitempty"`
}

func (s *Store) migrateTasks() error {
	const ddl = `
CREATE TABLE IF NOT EXISTS milestones (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	slug TEXT NOT NULL UNIQUE,
	title TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'open',
	due_date TEXT NOT NULL DEFAULT '',
	doc_path TEXT NOT NULL DEFAULT '',
	sort_order INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	parent_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
	milestone_id INTEGER REFERENCES milestones(id) ON DELETE SET NULL,
	title TEXT NOT NULL,
	description TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL DEFAULT 'planned',
	priority INTEGER NOT NULL DEFAULT 3,
	assignee TEXT NOT NULL DEFAULT '',
	tags_json TEXT NOT NULL DEFAULT '[]',
	blocker_note TEXT NOT NULL DEFAULT '',
	notify_json TEXT NOT NULL DEFAULT '[]',
	created_by TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_milestone ON tasks(milestone_id);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee);

CREATE TABLE IF NOT EXISTS task_deps (
	task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
	depends_on_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
	PRIMARY KEY (task_id, depends_on_id)
);
CREATE INDEX IF NOT EXISTS idx_task_deps_dep ON task_deps(depends_on_id);

CREATE TABLE IF NOT EXISTS task_links (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
	target_kind TEXT NOT NULL,
	target_ref TEXT NOT NULL,
	label TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	UNIQUE(task_id, target_kind, target_ref)
);
CREATE INDEX IF NOT EXISTS idx_task_links_task ON task_links(task_id);
CREATE INDEX IF NOT EXISTS idx_task_links_target ON task_links(target_kind, target_ref);

CREATE TABLE IF NOT EXISTS task_reviews (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
	requested_by TEXT NOT NULL DEFAULT '',
	reviewer TEXT NOT NULL DEFAULT '',
	verdict TEXT NOT NULL DEFAULT 'pending',
	summary TEXT NOT NULL DEFAULT '',
	batch_id TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	decided_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_task_reviews_task ON task_reviews(task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS task_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
	kind TEXT NOT NULL,
	actor TEXT NOT NULL DEFAULT '',
	payload_json TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, id DESC);

CREATE TABLE IF NOT EXISTS crew_deliveries (
	event_id INTEGER NOT NULL REFERENCES task_events(id) ON DELETE CASCADE,
	target_address TEXT NOT NULL,
	policy TEXT NOT NULL DEFAULT 'no_wake',
	status TEXT NOT NULL DEFAULT 'sent',
	error TEXT NOT NULL DEFAULT '',
	sent_at TEXT NOT NULL,
	PRIMARY KEY (event_id, target_address)
);
`
	_, err := s.db.Exec(ddl)
	return err
}

// AddTaskEventListener registers a callback invoked asynchronously after task events commit.
// Used by the HTTP SSE broadcaster (Phase 2) and CrewNotifier (Phase 4).
func (s *Store) AddTaskEventListener(fn func(TaskEvent)) {
	if fn == nil {
		return
	}
	s.taskEventMu.Lock()
	s.taskListeners = append(s.taskListeners, fn)
	s.taskEventMu.Unlock()
}

func (s *Store) emitTaskEvents(events []TaskEvent) {
	if len(events) == 0 {
		return
	}
	s.taskEventMu.RLock()
	listeners := make([]func(TaskEvent), len(s.taskListeners))
	copy(listeners, s.taskListeners)
	s.taskEventMu.RUnlock()
	for _, ev := range events {
		for _, fn := range listeners {
			fn(ev)
		}
	}
}

func insertTaskEventTx(tx *sql.Tx, taskID int64, kind, actor string, payload map[string]any, now string) (TaskEvent, error) {
	if payload == nil {
		payload = map[string]any{}
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return TaskEvent{}, err
	}
	res, err := tx.Exec(`INSERT INTO task_events(task_id, kind, actor, payload_json, created_at) VALUES (?, ?, ?, ?, ?)`,
		taskID, kind, strings.TrimSpace(actor), string(raw), now)
	if err != nil {
		return TaskEvent{}, err
	}
	id, _ := res.LastInsertId()
	return TaskEvent{
		ID:        id,
		TaskID:    taskID,
		Kind:      kind,
		Actor:     strings.TrimSpace(actor),
		Payload:   payload,
		CreatedAt: now,
	}, nil
}

// CreateTask creates a new task along with optional dependencies and Studio links.
func (s *Store) CreateTask(in CreateTaskInput) (*TaskDetail, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: title is required", ErrInvalid)
	}
	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = TaskStatusPlanned
	}
	if !isValidTaskStatus(status) {
		return nil, fmt.Errorf("%w: invalid status %q", ErrInvalid, status)
	}
	priority := in.Priority
	if priority == 0 {
		priority = 3
	}
	if priority < 1 || priority > 5 {
		return nil, fmt.Errorf("%w: priority must be 1..5", ErrInvalid)
	}

	tags := normalizeTags(in.Tags)
	tagsJSON, _ := json.Marshal(tags)
	notifyJSON, _ := json.Marshal(in.Notify)
	if len(in.Notify) == 0 {
		notifyJSON = []byte("[]")
	}
	now := time.Now().UTC().Format(time.RFC3339)

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if in.ParentID != nil {
		if err := ensureTaskExistsTx(tx, *in.ParentID); err != nil {
			return nil, fmt.Errorf("%w: parent task #%d does not exist", ErrInvalid, *in.ParentID)
		}
	}
	if in.MilestoneID != nil {
		if err := ensureMilestoneExistsTx(tx, *in.MilestoneID); err != nil {
			return nil, fmt.Errorf("%w: milestone #%d does not exist", ErrInvalid, *in.MilestoneID)
		}
	}

	res, err := tx.Exec(`
INSERT INTO tasks(parent_id, milestone_id, title, description, status, priority, assignee, tags_json, blocker_note, notify_json, created_by, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		in.ParentID, in.MilestoneID, title, strings.TrimSpace(in.Description), status, priority,
		strings.TrimSpace(in.Assignee), string(tagsJSON), strings.TrimSpace(in.BlockerNote),
		string(notifyJSON), strings.TrimSpace(in.CreatedBy), now, now)
	if err != nil {
		return nil, err
	}
	taskID, err := res.LastInsertId()
	if err != nil {
		return nil, err
	}

	var committedEvents []TaskEvent
	ev, err := insertTaskEventTx(tx, taskID, "created", in.CreatedBy, map[string]any{
		"title":    title,
		"status":   status,
		"priority": priority,
		"assignee": strings.TrimSpace(in.Assignee),
	}, now)
	if err != nil {
		return nil, err
	}
	committedEvents = append(committedEvents, ev)

	if assignee := strings.TrimSpace(in.Assignee); assignee != "" {
		aev, err := insertTaskEventTx(tx, taskID, "assigned", in.CreatedBy, map[string]any{
			"assignee":     assignee,
			"assigneeKind": CrewAddressKind(assignee),
			"title":        title,
		}, now)
		if err != nil {
			return nil, err
		}
		committedEvents = append(committedEvents, aev)
	}

	seenDeps := map[int64]bool{}
	for _, depID := range in.DependsOn {
		if depID <= 0 || depID == taskID || seenDeps[depID] {
			continue
		}
		if err := ensureTaskExistsTx(tx, depID); err != nil {
			return nil, fmt.Errorf("%w: dependency task #%d does not exist", ErrInvalid, depID)
		}
		if _, err := tx.Exec(`INSERT OR IGNORE INTO task_deps(task_id, depends_on_id) VALUES (?, ?)`, taskID, depID); err != nil {
			return nil, err
		}
		seenDeps[depID] = true
	}

	for _, l := range in.Links {
		kind := normalizeLinkKind(l.TargetKind)
		ref := strings.TrimSpace(l.TargetRef)
		if kind == "" || ref == "" {
			return nil, fmt.Errorf("%w: invalid link %q:%q", ErrInvalid, l.TargetKind, l.TargetRef)
		}
		if _, err := tx.Exec(`INSERT OR IGNORE INTO task_links(task_id, target_kind, target_ref, label, created_at) VALUES (?, ?, ?, ?, ?)`,
			taskID, kind, ref, strings.TrimSpace(l.Label), now); err != nil {
			return nil, err
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.emitTaskEvents(committedEvents)
	return s.GetTaskDetail(taskID)
}

// UpdateTask applies partial updates to a task, checks parent cycles, logs events,
// and emits "unblocked" events for downstream tasks when transitioning to a terminal status.
func (s *Store) UpdateTask(taskID int64, p TaskPatch) (*TaskDetail, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	cur, err := getTaskTx(tx, taskID)
	if err != nil {
		return nil, err
	}
	prevStatus := cur.Status
	prevAssignee := cur.Assignee

	next := *cur
	changed := false
	statusChanged := false
	assigneeChanged := false

	if p.Title != nil {
		t := strings.TrimSpace(*p.Title)
		if t == "" {
			return nil, fmt.Errorf("%w: title cannot be empty", ErrInvalid)
		}
		if t != next.Title {
			next.Title = t
			changed = true
		}
	}
	if p.Description != nil {
		d := strings.TrimSpace(*p.Description)
		if d != next.Description {
			next.Description = d
			changed = true
		}
	}
	if p.Status != nil {
		st := strings.TrimSpace(*p.Status)
		if !isValidTaskStatus(st) {
			return nil, fmt.Errorf("%w: invalid status %q", ErrInvalid, st)
		}
		if st != next.Status {
			next.Status = st
			changed = true
			statusChanged = true
		}
	}
	if p.Priority != nil {
		if *p.Priority < 1 || *p.Priority > 5 {
			return nil, fmt.Errorf("%w: priority must be 1..5", ErrInvalid)
		}
		if *p.Priority != next.Priority {
			next.Priority = *p.Priority
			changed = true
		}
	}
	if p.Assignee != nil {
		a := strings.TrimSpace(*p.Assignee)
		if a != next.Assignee {
			next.Assignee = a
			next.AssigneeKind = CrewAddressKind(a)
			changed = true
			assigneeChanged = true
		}
	}
	if p.Tags != nil {
		next.Tags = normalizeTags(*p.Tags)
		changed = true
	}
	if p.BlockerNote != nil {
		bn := strings.TrimSpace(*p.BlockerNote)
		if bn != next.BlockerNote {
			next.BlockerNote = bn
			changed = true
		}
	}
	if p.Notify != nil {
		next.Notify = *p.Notify
		changed = true
	}
	if p.ClearParent {
		if next.ParentID != nil {
			next.ParentID = nil
			changed = true
		}
	} else if p.ParentID != nil {
		if *p.ParentID == taskID {
			return nil, fmt.Errorf("%w: task cannot be its own parent", ErrCycle)
		}
		if err := ensureTaskExistsTx(tx, *p.ParentID); err != nil {
			return nil, fmt.Errorf("%w: parent task #%d not found", ErrInvalid, *p.ParentID)
		}
		if err := checkParentCycleTx(tx, taskID, *p.ParentID); err != nil {
			return nil, err
		}
		val := *p.ParentID
		next.ParentID = &val
		changed = true
	}
	if p.ClearMilestone {
		if next.MilestoneID != nil {
			next.MilestoneID = nil
			changed = true
		}
	} else if p.MilestoneID != nil {
		if err := ensureMilestoneExistsTx(tx, *p.MilestoneID); err != nil {
			return nil, fmt.Errorf("%w: milestone #%d not found", ErrInvalid, *p.MilestoneID)
		}
		val := *p.MilestoneID
		next.MilestoneID = &val
		changed = true
	}

	if !changed {
		return s.GetTaskDetail(taskID)
	}

	now := time.Now().UTC().Format(time.RFC3339)
	tagsJSON, _ := json.Marshal(next.Tags)
	if len(next.Tags) == 0 {
		tagsJSON = []byte("[]")
	}
	notifyJSON, _ := json.Marshal(next.Notify)
	if len(next.Notify) == 0 {
		notifyJSON = []byte("[]")
	}

	if _, err := tx.Exec(`
UPDATE tasks
SET parent_id=?, milestone_id=?, title=?, description=?, status=?, priority=?, assignee=?, tags_json=?, blocker_note=?, notify_json=?, updated_at=?
WHERE id=?`,
		next.ParentID, next.MilestoneID, next.Title, next.Description, next.Status, next.Priority,
		next.Assignee, string(tagsJSON), next.BlockerNote, string(notifyJSON), now, taskID); err != nil {
		return nil, err
	}

	var committedEvents []TaskEvent
	if statusChanged {
		ev, err := insertTaskEventTx(tx, taskID, "status_changed", p.Actor, map[string]any{
			"from":        prevStatus,
			"to":          next.Status,
			"blockerNote": next.BlockerNote,
			"title":       next.Title,
		}, now)
		if err != nil {
			return nil, err
		}
		committedEvents = append(committedEvents, ev)
	}
	if assigneeChanged {
		ev, err := insertTaskEventTx(tx, taskID, "assigned", p.Actor, map[string]any{
			"from":         prevAssignee,
			"assignee":     next.Assignee,
			"assigneeKind": CrewAddressKind(next.Assignee),
			"title":        next.Title,
		}, now)
		if err != nil {
			return nil, err
		}
		committedEvents = append(committedEvents, ev)
	}
	if !statusChanged && !assigneeChanged {
		ev, err := insertTaskEventTx(tx, taskID, "updated", p.Actor, map[string]any{
			"title": next.Title,
		}, now)
		if err != nil {
			return nil, err
		}
		committedEvents = append(committedEvents, ev)
	}

	// Emit "unblocked" events for downstream dependent tasks whose dependencies are now all terminal.
	if statusChanged && !isTerminalTaskStatus(prevStatus) && isTerminalTaskStatus(next.Status) {
		unblockedEvs, err := emitUnblockedDependentsTx(tx, taskID, p.Actor, now)
		if err != nil {
			return nil, err
		}
		committedEvents = append(committedEvents, unblockedEvs...)
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.emitTaskEvents(committedEvents)
	return s.GetTaskDetail(taskID)
}

func emitUnblockedDependentsTx(tx *sql.Tx, completedTaskID int64, actor, now string) ([]TaskEvent, error) {
	rows, err := tx.Query(`
SELECT t.id, t.title, t.assignee
FROM task_deps d
JOIN tasks t ON t.id = d.task_id
WHERE d.depends_on_id = ?
  AND t.status IN ('backlog', 'planned')
  AND NOT EXISTS (
    SELECT 1 FROM task_deps d2
    JOIN tasks dep ON dep.id = d2.depends_on_id
    WHERE d2.task_id = t.id AND dep.status NOT IN ('done', 'cancelled')
  )`, completedTaskID)
	if err != nil {
		return nil, err
	}
	type unblockedRow struct {
		id       int64
		title    string
		assignee string
	}
	var list []unblockedRow
	for rows.Next() {
		var r unblockedRow
		if err := rows.Scan(&r.id, &r.title, &r.assignee); err != nil {
			_ = rows.Close()
			return nil, err
		}
		list = append(list, r)
	}
	_ = rows.Close()

	var events []TaskEvent
	for _, r := range list {
		ev, err := insertTaskEventTx(tx, r.id, "unblocked", actor, map[string]any{
			"unblockedBy":  completedTaskID,
			"title":        r.title,
			"assignee":     r.assignee,
			"assigneeKind": CrewAddressKind(r.assignee),
		}, now)
		if err != nil {
			return nil, err
		}
		events = append(events, ev)
	}
	return events, nil
}

// DeleteTask deletes a task by ID.
func (s *Store) DeleteTask(taskID int64) error {
	res, err := s.db.Exec(`DELETE FROM tasks WHERE id = ?`, taskID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// AddTaskDependency declares that taskID depends on dependsOnID, rejecting cycles.
func (s *Store) AddTaskDependency(taskID, dependsOnID int64, actor string) (*TaskDetail, error) {
	if taskID == dependsOnID {
		return nil, fmt.Errorf("%w: task cannot depend on itself", ErrCycle)
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if err := ensureTaskExistsTx(tx, taskID); err != nil {
		return nil, ErrNotFound
	}
	if err := ensureTaskExistsTx(tx, dependsOnID); err != nil {
		return nil, fmt.Errorf("%w: dependency task #%d not found", ErrNotFound, dependsOnID)
	}
	if err := checkDepCycleTx(tx, taskID, dependsOnID); err != nil {
		return nil, err
	}

	now := time.Now().UTC().Format(time.RFC3339)
	res, err := tx.Exec(`INSERT OR IGNORE INTO task_deps(task_id, depends_on_id) VALUES (?, ?)`, taskID, dependsOnID)
	if err != nil {
		return nil, err
	}
	var events []TaskEvent
	if n, _ := res.RowsAffected(); n > 0 {
		_, _ = tx.Exec(`UPDATE tasks SET updated_at=? WHERE id=?`, now, taskID)
		ev, err := insertTaskEventTx(tx, taskID, "dep_added", actor, map[string]any{"dependsOn": dependsOnID}, now)
		if err != nil {
			return nil, err
		}
		events = append(events, ev)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.emitTaskEvents(events)
	return s.GetTaskDetail(taskID)
}

// RemoveTaskDependency removes a dependency edge.
func (s *Store) RemoveTaskDependency(taskID, dependsOnID int64, actor string) (*TaskDetail, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	now := time.Now().UTC().Format(time.RFC3339)
	res, err := tx.Exec(`DELETE FROM task_deps WHERE task_id = ? AND depends_on_id = ?`, taskID, dependsOnID)
	if err != nil {
		return nil, err
	}
	var events []TaskEvent
	if n, _ := res.RowsAffected(); n > 0 {
		_, _ = tx.Exec(`UPDATE tasks SET updated_at=? WHERE id=?`, now, taskID)
		ev, err := insertTaskEventTx(tx, taskID, "dep_removed", actor, map[string]any{"dependsOn": dependsOnID}, now)
		if err != nil {
			return nil, err
		}
		events = append(events, ev)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.emitTaskEvents(events)
	return s.GetTaskDetail(taskID)
}

// AddTaskLink attaches a Studio reference (asset, doc, batch, concept, workflow, data, url) to a task.
func (s *Store) AddTaskLink(taskID int64, in TaskLinkInput, actor string) (*TaskDetail, error) {
	kind := normalizeLinkKind(in.TargetKind)
	ref := strings.TrimSpace(in.TargetRef)
	if kind == "" || ref == "" {
		return nil, fmt.Errorf("%w: targetKind (asset|doc|batch|concept|workflow|data|url) and targetRef are required", ErrInvalid)
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if err := ensureTaskExistsTx(tx, taskID); err != nil {
		return nil, ErrNotFound
	}
	now := time.Now().UTC().Format(time.RFC3339)
	_, err = tx.Exec(`
INSERT INTO task_links(task_id, target_kind, target_ref, label, created_at)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(task_id, target_kind, target_ref) DO UPDATE SET label = excluded.label`,
		taskID, kind, ref, strings.TrimSpace(in.Label), now)
	if err != nil {
		return nil, err
	}
	_, _ = tx.Exec(`UPDATE tasks SET updated_at=? WHERE id=?`, now, taskID)
	ev, err := insertTaskEventTx(tx, taskID, "linked", actor, map[string]any{
		"targetKind": kind,
		"targetRef":  ref,
		"label":      strings.TrimSpace(in.Label),
	}, now)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.emitTaskEvents([]TaskEvent{ev})
	return s.GetTaskDetail(taskID)
}

// RemoveTaskLink deletes a link by ID (scoped to taskID).
func (s *Store) RemoveTaskLink(taskID, linkID int64, actor string) (*TaskDetail, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	now := time.Now().UTC().Format(time.RFC3339)
	res, err := tx.Exec(`DELETE FROM task_links WHERE id = ? AND task_id = ?`, linkID, taskID)
	if err != nil {
		return nil, err
	}
	var events []TaskEvent
	if n, _ := res.RowsAffected(); n > 0 {
		_, _ = tx.Exec(`UPDATE tasks SET updated_at=? WHERE id=?`, now, taskID)
		ev, err := insertTaskEventTx(tx, taskID, "unlinked", actor, map[string]any{"linkId": linkID}, now)
		if err != nil {
			return nil, err
		}
		events = append(events, ev)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.emitTaskEvents(events)
	return s.GetTaskDetail(taskID)
}

// AddTaskComment appends a comment event to a task's activity log.
func (s *Store) AddTaskComment(taskID int64, actor, body string) (*TaskEvent, error) {
	body = strings.TrimSpace(body)
	if body == "" {
		return nil, fmt.Errorf("%w: comment body is required", ErrInvalid)
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	if err := ensureTaskExistsTx(tx, taskID); err != nil {
		return nil, ErrNotFound
	}
	now := time.Now().UTC().Format(time.RFC3339)
	_, _ = tx.Exec(`UPDATE tasks SET updated_at=? WHERE id=?`, now, taskID)
	ev, err := insertTaskEventTx(tx, taskID, "comment", actor, map[string]any{"body": body}, now)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.emitTaskEvents([]TaskEvent{ev})
	return &ev, nil
}

// RequestTaskReview moves a task to "review" and opens an optional pending TaskReview record.
func (s *Store) RequestTaskReview(taskID int64, in RequestReviewInput) (*TaskDetail, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	cur, err := getTaskTx(tx, taskID)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	reviewer := strings.TrimSpace(in.Reviewer)
	requestedBy := strings.TrimSpace(in.RequestedBy)
	summary := strings.TrimSpace(in.Summary)
	batchID := strings.TrimSpace(in.BatchID)

	res, err := tx.Exec(`
INSERT INTO task_reviews(task_id, requested_by, reviewer, verdict, summary, batch_id, created_at, decided_at)
VALUES (?, ?, ?, ?, ?, ?, ?, '')`,
		taskID, requestedBy, reviewer, ReviewVerdictPending, summary, batchID, now)
	if err != nil {
		return nil, err
	}
	reviewID, _ := res.LastInsertId()

	if _, err := tx.Exec(`UPDATE tasks SET status=?, updated_at=? WHERE id=?`, TaskStatusReview, now, taskID); err != nil {
		return nil, err
	}
	if batchID != "" {
		_, _ = tx.Exec(`INSERT OR IGNORE INTO task_links(task_id, target_kind, target_ref, label, created_at) VALUES (?, 'batch', ?, 'Review Batch', ?)`,
			taskID, batchID, now)
	}

	ev, err := insertTaskEventTx(tx, taskID, "review_requested", requestedBy, map[string]any{
		"reviewId":     reviewID,
		"reviewer":     reviewer,
		"reviewerKind": CrewAddressKind(reviewer),
		"batchId":      batchID,
		"summary":      summary,
		"title":        cur.Title,
		"prevStatus":   cur.Status,
	}, now)
	if err != nil {
		return nil, err
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.emitTaskEvents([]TaskEvent{ev})
	return s.GetTaskDetail(taskID)
}

// SubmitTaskReview records a verdict on a pending (or new) task review and optionally transitions task status.
func (s *Store) SubmitTaskReview(taskID int64, in SubmitReviewInput) (*TaskDetail, error) {
	verdict := strings.TrimSpace(in.Verdict)
	if !isValidReviewVerdict(verdict) || verdict == ReviewVerdictPending {
		return nil, fmt.Errorf("%w: verdict must be approved, changes_requested, or comment", ErrInvalid)
	}

	tx, err := s.db.Begin()
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	cur, err := getTaskTx(tx, taskID)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	reviewer := strings.TrimSpace(in.Reviewer)
	summary := strings.TrimSpace(in.Summary)

	reviewID := in.ReviewID
	if reviewID == 0 {
		_ = tx.QueryRow(`SELECT id FROM task_reviews WHERE task_id = ? AND verdict = 'pending' ORDER BY id DESC LIMIT 1`, taskID).Scan(&reviewID)
	}
	if reviewID > 0 {
		if reviewer != "" {
			_, err = tx.Exec(`UPDATE task_reviews SET verdict=?, summary=?, reviewer=?, decided_at=? WHERE id=? AND task_id=?`,
				verdict, summary, reviewer, now, reviewID, taskID)
		} else {
			_, err = tx.Exec(`UPDATE task_reviews SET verdict=?, summary=?, decided_at=? WHERE id=? AND task_id=?`,
				verdict, summary, now, reviewID, taskID)
		}
		if err != nil {
			return nil, err
		}
	} else {
		res, err := tx.Exec(`
INSERT INTO task_reviews(task_id, requested_by, reviewer, verdict, summary, batch_id, created_at, decided_at)
VALUES (?, '', ?, ?, ?, '', ?, ?)`,
			taskID, reviewer, verdict, summary, now, now)
		if err != nil {
			return nil, err
		}
		reviewID, _ = res.LastInsertId()
	}

	nextStatus := cur.Status
	if verdict == ReviewVerdictApproved && in.Complete {
		nextStatus = TaskStatusDone
	} else if verdict == ReviewVerdictChangesRequested && cur.Status == TaskStatusReview {
		nextStatus = TaskStatusInProgress
	}
	if _, err := tx.Exec(`UPDATE tasks SET status=?, updated_at=? WHERE id=?`, nextStatus, now, taskID); err != nil {
		return nil, err
	}

	var events []TaskEvent
	ev, err := insertTaskEventTx(tx, taskID, "review_submitted", reviewer, map[string]any{
		"reviewId":     reviewID,
		"reviewer":     reviewer,
		"verdict":      verdict,
		"summary":      summary,
		"title":        cur.Title,
		"assignee":     cur.Assignee,
		"assigneeKind": CrewAddressKind(cur.Assignee),
		"nextStatus":   nextStatus,
	}, now)
	if err != nil {
		return nil, err
	}
	events = append(events, ev)

	if !isTerminalTaskStatus(cur.Status) && isTerminalTaskStatus(nextStatus) {
		unblockedEvs, err := emitUnblockedDependentsTx(tx, taskID, reviewer, now)
		if err != nil {
			return nil, err
		}
		events = append(events, unblockedEvs...)
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	s.emitTaskEvents(events)
	return s.GetTaskDetail(taskID)
}

// GetTaskDetail returns a single task with full dependencies, dependents, subtasks, links, reviews, and events.
func (s *Store) GetTaskDetail(taskID int64) (*TaskDetail, error) {
	allSummaries, err := s.loadAllTaskSummaries()
	if err != nil {
		return nil, err
	}
	byID := make(map[int64]TaskSummary, len(allSummaries))
	for _, ts := range allSummaries {
		byID[ts.ID] = ts
	}
	sum, ok := byID[taskID]
	if !ok {
		return nil, ErrNotFound
	}

	var deps []TaskDepInfo
	depRows, err := s.db.Query(`
SELECT t.id, t.title, t.status, t.priority
FROM task_deps d JOIN tasks t ON t.id = d.depends_on_id
WHERE d.task_id = ? ORDER BY t.priority ASC, t.id ASC`, taskID)
	if err != nil {
		return nil, err
	}
	for depRows.Next() {
		var di TaskDepInfo
		if err := depRows.Scan(&di.TaskID, &di.Title, &di.Status, &di.Priority); err != nil {
			_ = depRows.Close()
			return nil, err
		}
		deps = append(deps, di)
	}
	_ = depRows.Close()

	var dependents []TaskDepInfo
	revRows, err := s.db.Query(`
SELECT t.id, t.title, t.status, t.priority
FROM task_deps d JOIN tasks t ON t.id = d.task_id
WHERE d.depends_on_id = ? ORDER BY t.priority ASC, t.id ASC`, taskID)
	if err != nil {
		return nil, err
	}
	for revRows.Next() {
		var di TaskDepInfo
		if err := revRows.Scan(&di.TaskID, &di.Title, &di.Status, &di.Priority); err != nil {
			_ = revRows.Close()
			return nil, err
		}
		dependents = append(dependents, di)
	}
	_ = revRows.Close()

	var subtasks []TaskSummary
	for _, ts := range allSummaries {
		if ts.ParentID != nil && *ts.ParentID == taskID {
			subtasks = append(subtasks, ts)
		}
	}

	var reviews []TaskReview
	rRows, err := s.db.Query(`
SELECT id, task_id, requested_by, reviewer, verdict, summary, batch_id, created_at, decided_at
FROM task_reviews WHERE task_id = ? ORDER BY id DESC`, taskID)
	if err != nil {
		return nil, err
	}
	for rRows.Next() {
		var tr TaskReview
		if err := rRows.Scan(&tr.ID, &tr.TaskID, &tr.RequestedBy, &tr.Reviewer, &tr.Verdict, &tr.Summary, &tr.BatchID, &tr.CreatedAt, &tr.DecidedAt); err != nil {
			_ = rRows.Close()
			return nil, err
		}
		reviews = append(reviews, tr)
	}
	_ = rRows.Close()

	var events []TaskEvent
	eRows, err := s.db.Query(`
SELECT id, task_id, kind, actor, payload_json, created_at
FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT 80`, taskID)
	if err != nil {
		return nil, err
	}
	for eRows.Next() {
		var ev TaskEvent
		var pJSON string
		if err := eRows.Scan(&ev.ID, &ev.TaskID, &ev.Kind, &ev.Actor, &pJSON, &ev.CreatedAt); err != nil {
			_ = eRows.Close()
			return nil, err
		}
		if pJSON != "" {
			_ = json.Unmarshal([]byte(pJSON), &ev.Payload)
		}
		events = append(events, ev)
	}
	_ = eRows.Close()

	deliveries, err := s.ListCrewDeliveriesForTask(taskID, 30)
	if err != nil {
		return nil, err
	}

	return &TaskDetail{
		TaskSummary:  sum,
		Dependencies: deps,
		Dependents:   dependents,
		Subtasks:     subtasks,
		Reviews:      reviews,
		Events:       events,
		Deliveries:   deliveries,
	}, nil
}

// ListTasks returns filtered tasks along with project-wide TaskCounts.
func (s *Store) ListTasks(f TaskFilter) ([]TaskSummary, TaskCounts, error) {
	all, err := s.loadAllTaskSummaries()
	if err != nil {
		return nil, TaskCounts{}, err
	}
	counts := computeTaskCounts(all)

	wantStatus := strings.TrimSpace(f.Status)
	wantAssignee := strings.ToLower(strings.TrimSpace(f.Assignee))
	wantTag := strings.ToLower(strings.TrimSpace(f.Tag))
	wantKind := normalizeLinkKind(f.TargetKind)
	wantRef := strings.TrimSpace(f.TargetRef)
	qTokens := strings.Fields(strings.ToLower(strings.TrimSpace(f.Query)))

	out := make([]TaskSummary, 0, len(all))
	for _, ts := range all {
		if wantStatus != "" && wantStatus != "all" {
			if ts.Status != wantStatus {
				continue
			}
		} else if !f.IncludeTerminal && isTerminalTaskStatus(ts.Status) {
			continue
		}
		if f.Priority > 0 && ts.Priority != f.Priority {
			continue
		}
		if wantAssignee != "" && strings.ToLower(ts.Assignee) != wantAssignee {
			continue
		}
		if wantTag != "" && !hasTag(ts.Tags, wantTag) {
			continue
		}
		if f.MilestoneID != nil {
			if ts.MilestoneID == nil || *ts.MilestoneID != *f.MilestoneID {
				continue
			}
		}
		if f.ParentID != nil {
			if ts.ParentID == nil || *ts.ParentID != *f.ParentID {
				continue
			}
		}
		if f.AvailableOnly && (ts.Status != TaskStatusPlanned || ts.UnfinishedDependencyCount > 0) {
			continue
		}
		if wantKind != "" || wantRef != "" {
			matched := false
			for _, l := range ts.Links {
				if (wantKind == "" || l.TargetKind == wantKind) && (wantRef == "" || l.TargetRef == wantRef) {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		if len(qTokens) > 0 {
			hay := strings.ToLower(fmt.Sprintf("#%d %s %s %s %s %s", ts.ID, ts.Title, ts.Description, ts.Assignee, ts.BlockerNote, strings.Join(ts.Tags, " ")))
			ok := true
			for _, tok := range qTokens {
				if !strings.Contains(hay, tok) {
					ok = false
					break
				}
			}
			if !ok {
				continue
			}
		}
		out = append(out, ts)
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].Priority != out[j].Priority {
			return out[i].Priority < out[j].Priority
		}
		return out[i].ID < out[j].ID
	})

	return out, counts, nil
}

// NextTask returns the highest-priority available planned task matching optional filters.
func (s *Store) NextTask(f TaskFilter) (*TaskDetail, error) {
	f.Status = TaskStatusPlanned
	f.AvailableOnly = true
	f.IncludeTerminal = false
	list, _, err := s.ListTasks(f)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, nil
	}
	return s.GetTaskDetail(list[0].ID)
}

// ListMilestones returns all milestones with rolled-up task counts.
func (s *Store) ListMilestones() ([]MilestoneSummary, error) {
	rows, err := s.db.Query(`
SELECT id, slug, title, description, status, due_date, doc_path, sort_order, created_at, updated_at
FROM milestones ORDER BY sort_order ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	list := make([]MilestoneSummary, 0)
	byID := map[int64]int{}
	for rows.Next() {
		var m MilestoneSummary
		if err := rows.Scan(&m.ID, &m.Slug, &m.Title, &m.Description, &m.Status, &m.DueDate, &m.DocPath, &m.SortOrder, &m.CreatedAt, &m.UpdatedAt); err != nil {
			_ = rows.Close()
			return nil, err
		}
		byID[m.ID] = len(list)
		list = append(list, m)
	}
	_ = rows.Close()

	tRows, err := s.db.Query(`SELECT milestone_id, status FROM tasks WHERE milestone_id IS NOT NULL`)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tRows.Close() }()
	for tRows.Next() {
		var mid int64
		var st string
		if err := tRows.Scan(&mid, &st); err != nil {
			return nil, err
		}
		idx, ok := byID[mid]
		if !ok {
			continue
		}
		if st == TaskStatusCancelled {
			continue
		}
		list[idx].TotalTasks++
		switch st {
		case TaskStatusDone:
			list[idx].DoneTasks++
		case TaskStatusInProgress:
			list[idx].InProgressTasks++
		case TaskStatusReview:
			list[idx].ReviewTasks++
		case TaskStatusBlocked:
			list[idx].BlockedTasks++
		}
	}
	return list, nil
}

// CreateMilestone inserts a new project milestone.
func (s *Store) CreateMilestone(in CreateMilestoneInput) (*Milestone, error) {
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: milestone title is required", ErrInvalid)
	}
	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = MilestoneStatusOpen
	}
	if !isValidMilestoneStatus(status) {
		return nil, fmt.Errorf("%w: invalid milestone status %q", ErrInvalid, status)
	}
	slug := strings.TrimSpace(in.Slug)
	if slug == "" {
		slug = slugifyMilestone(title)
	} else {
		slug = slugifyMilestone(slug)
	}
	now := time.Now().UTC().Format(time.RFC3339)
	res, err := s.db.Exec(`
INSERT INTO milestones(slug, title, description, status, due_date, doc_path, sort_order, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		slug, title, strings.TrimSpace(in.Description), status, strings.TrimSpace(in.DueDate),
		strings.TrimSpace(in.DocPath), in.SortOrder, now, now)
	if err != nil {
		return nil, err
	}
	id, _ := res.LastInsertId()
	return &Milestone{
		ID:          id,
		Slug:        slug,
		Title:       title,
		Description: strings.TrimSpace(in.Description),
		Status:      status,
		DueDate:     strings.TrimSpace(in.DueDate),
		DocPath:     strings.TrimSpace(in.DocPath),
		SortOrder:   in.SortOrder,
		CreatedAt:   now,
		UpdatedAt:   now,
	}, nil
}

// UpdateMilestone selectively modifies a milestone.
func (s *Store) UpdateMilestone(id int64, p MilestonePatch) (*Milestone, error) {
	var m Milestone
	err := s.db.QueryRow(`SELECT id, slug, title, description, status, due_date, doc_path, sort_order, created_at, updated_at FROM milestones WHERE id=?`, id).
		Scan(&m.ID, &m.Slug, &m.Title, &m.Description, &m.Status, &m.DueDate, &m.DocPath, &m.SortOrder, &m.CreatedAt, &m.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if p.Title != nil {
		t := strings.TrimSpace(*p.Title)
		if t == "" {
			return nil, fmt.Errorf("%w: title cannot be empty", ErrInvalid)
		}
		m.Title = t
	}
	if p.Description != nil {
		m.Description = strings.TrimSpace(*p.Description)
	}
	if p.Status != nil {
		st := strings.TrimSpace(*p.Status)
		if !isValidMilestoneStatus(st) {
			return nil, fmt.Errorf("%w: invalid milestone status %q", ErrInvalid, st)
		}
		m.Status = st
	}
	if p.DueDate != nil {
		m.DueDate = strings.TrimSpace(*p.DueDate)
	}
	if p.DocPath != nil {
		m.DocPath = strings.TrimSpace(*p.DocPath)
	}
	if p.SortOrder != nil {
		m.SortOrder = *p.SortOrder
	}
	m.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	_, err = s.db.Exec(`UPDATE milestones SET title=?, description=?, status=?, due_date=?, doc_path=?, sort_order=?, updated_at=? WHERE id=?`,
		m.Title, m.Description, m.Status, m.DueDate, m.DocPath, m.SortOrder, m.UpdatedAt, m.ID)
	if err != nil {
		return nil, err
	}
	return &m, nil
}

// DeleteMilestone deletes a milestone (tasks referencing it have milestone_id set to NULL).
func (s *Store) DeleteMilestone(id int64) error {
	res, err := s.db.Exec(`DELETE FROM milestones WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) loadAllTaskSummaries() ([]TaskSummary, error) {
	rows, err := s.db.Query(`
SELECT id, parent_id, milestone_id, title, description, status, priority, assignee, tags_json, blocker_note, notify_json, created_by, created_at, updated_at
FROM tasks ORDER BY priority ASC, id ASC`)
	if err != nil {
		return nil, err
	}
	list := make([]TaskSummary, 0)
	byID := map[int64]int{}
	for rows.Next() {
		t, err := scanTaskRow(rows)
		if err != nil {
			_ = rows.Close()
			return nil, err
		}
		byID[t.ID] = len(list)
		list = append(list, TaskSummary{
			Task:         *t,
			Availability: TaskAvailabilityAvailable,
		})
	}
	_ = rows.Close()

	// Roll up subtasks
	for _, ts := range list {
		if ts.ParentID != nil {
			if idx, ok := byID[*ts.ParentID]; ok {
				list[idx].SubtaskCount++
				if ts.Status == TaskStatusDone {
					list[idx].DoneSubtaskCount++
				}
			}
		}
	}

	// Roll up dependencies
	dRows, err := s.db.Query(`SELECT task_id, depends_on_id FROM task_deps`)
	if err != nil {
		return nil, err
	}
	for dRows.Next() {
		var tid, depID int64
		if err := dRows.Scan(&tid, &depID); err != nil {
			_ = dRows.Close()
			return nil, err
		}
		tIdx, ok1 := byID[tid]
		dIdx, ok2 := byID[depID]
		if !ok1 || !ok2 {
			continue
		}
		list[tIdx].DependencyCount++
		if !isTerminalTaskStatus(list[dIdx].Status) {
			list[tIdx].UnfinishedDependencyCount++
		}
	}
	_ = dRows.Close()

	// Compute availability
	for i := range list {
		if list[i].UnfinishedDependencyCount > 0 && !isTerminalTaskStatus(list[i].Status) {
			list[i].Availability = TaskAvailabilityWaitingOnDependencies
		} else {
			list[i].Availability = TaskAvailabilityAvailable
		}
	}

	// Attach links
	lRows, err := s.db.Query(`SELECT id, task_id, target_kind, target_ref, label, created_at FROM task_links ORDER BY id ASC`)
	if err != nil {
		return nil, err
	}
	for lRows.Next() {
		var l TaskLink
		if err := lRows.Scan(&l.ID, &l.TaskID, &l.TargetKind, &l.TargetRef, &l.Label, &l.CreatedAt); err != nil {
			_ = lRows.Close()
			return nil, err
		}
		if idx, ok := byID[l.TaskID]; ok {
			list[idx].Links = append(list[idx].Links, l)
		}
	}
	_ = lRows.Close()

	// Pending review counts
	rRows, err := s.db.Query(`SELECT task_id, COUNT(*) FROM task_reviews WHERE verdict = 'pending' GROUP BY task_id`)
	if err != nil {
		return nil, err
	}
	for rRows.Next() {
		var tid int64
		var cnt int
		if err := rRows.Scan(&tid, &cnt); err != nil {
			_ = rRows.Close()
			return nil, err
		}
		if idx, ok := byID[tid]; ok {
			list[idx].PendingReviewCount = cnt
		}
	}
	_ = rRows.Close()

	return list, nil
}

func computeTaskCounts(list []TaskSummary) TaskCounts {
	var c TaskCounts
	c.Total = len(list)
	for _, t := range list {
		switch t.Status {
		case TaskStatusBacklog:
			c.Backlog++
			c.Open++
		case TaskStatusPlanned:
			c.Planned++
			c.Open++
			if t.UnfinishedDependencyCount == 0 {
				c.Available++
			}
		case TaskStatusInProgress:
			c.InProgress++
			c.Open++
		case TaskStatusReview:
			c.Review++
			c.Open++
		case TaskStatusBlocked:
			c.Blocked++
			c.Open++
		case TaskStatusDone:
			c.Done++
		case TaskStatusCancelled:
			c.Cancelled++
		}
	}
	return c
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanTaskRow(r rowScanner) (*Task, error) {
	var t Task
	var parentID, milestoneID sql.NullInt64
	var tagsJSON, notifyJSON string
	err := r.Scan(
		&t.ID, &parentID, &milestoneID, &t.Title, &t.Description, &t.Status,
		&t.Priority, &t.Assignee, &tagsJSON, &t.BlockerNote, &notifyJSON,
		&t.CreatedBy, &t.CreatedAt, &t.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	if parentID.Valid {
		v := parentID.Int64
		t.ParentID = &v
	}
	if milestoneID.Valid {
		v := milestoneID.Int64
		t.MilestoneID = &v
	}
	t.AssigneeKind = CrewAddressKind(t.Assignee)
	if tagsJSON != "" {
		_ = json.Unmarshal([]byte(tagsJSON), &t.Tags)
	}
	if notifyJSON != "" {
		_ = json.Unmarshal([]byte(notifyJSON), &t.Notify)
	}
	return &t, nil
}

func getTaskTx(tx *sql.Tx, taskID int64) (*Task, error) {
	row := tx.QueryRow(`
SELECT id, parent_id, milestone_id, title, description, status, priority, assignee, tags_json, blocker_note, notify_json, created_by, created_at, updated_at
FROM tasks WHERE id = ?`, taskID)
	t, err := scanTaskRow(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	return t, err
}

func ensureTaskExistsTx(tx *sql.Tx, taskID int64) error {
	var id int64
	err := tx.QueryRow(`SELECT id FROM tasks WHERE id = ?`, taskID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

func ensureMilestoneExistsTx(tx *sql.Tx, id int64) error {
	var got int64
	err := tx.QueryRow(`SELECT id FROM milestones WHERE id = ?`, id).Scan(&got)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	return err
}

func checkParentCycleTx(tx *sql.Tx, taskID, proposedParentID int64) error {
	cur := proposedParentID
	visited := map[int64]bool{taskID: true}
	for cur != 0 {
		if visited[cur] {
			return fmt.Errorf("%w: parent relationship would create a cycle", ErrCycle)
		}
		visited[cur] = true
		var next sql.NullInt64
		if err := tx.QueryRow(`SELECT parent_id FROM tasks WHERE id = ?`, cur).Scan(&next); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return nil
			}
			return err
		}
		if !next.Valid {
			return nil
		}
		cur = next.Int64
	}
	return nil
}

// checkDepCycleTx verifies that adding (taskID -> dependsOnID) does not create a cycle
// (i.e. dependsOnID cannot transitively reach taskID).
func checkDepCycleTx(tx *sql.Tx, taskID, dependsOnID int64) error {
	queue := []int64{dependsOnID}
	visited := map[int64]bool{dependsOnID: true}
	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		rows, err := tx.Query(`SELECT depends_on_id FROM task_deps WHERE task_id = ?`, cur)
		if err != nil {
			return err
		}
		for rows.Next() {
			var next int64
			if err := rows.Scan(&next); err != nil {
				_ = rows.Close()
				return err
			}
			if next == taskID {
				_ = rows.Close()
				return fmt.Errorf("%w: dependency would create a cycle", ErrCycle)
			}
			if !visited[next] {
				visited[next] = true
				queue = append(queue, next)
			}
		}
		_ = rows.Close()
	}
	return nil
}

func hasTag(tags []string, want string) bool {
	for _, t := range tags {
		if strings.EqualFold(t, want) {
			return true
		}
	}
	return false
}
