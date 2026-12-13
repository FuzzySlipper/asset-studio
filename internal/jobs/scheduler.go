package jobs

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Status represents a job's lifecycle state.
type Status string

const (
	StatusQueued   Status = "queued"
	StatusRunning  Status = "running"
	StatusDone     Status = "done"
	StatusFailed   Status = "failed"
	StatusCanceled Status = "canceled"
)

// Event is an SSE-streamable update emitted for a job.
type Event struct {
	Type      string         `json:"type"` // status | log | progress | done
	JobID     string         `json:"jobId"`
	Timestamp string         `json:"timestamp"`
	Status    Status         `json:"status,omitempty"`
	Line      string         `json:"line,omitempty"`
	Progress  *float64       `json:"progress,omitempty"`
	Error     string         `json:"error,omitempty"`
	Metrics   map[string]any `json:"metrics,omitempty"`
}

// JobRecord is the JSON-serializable snapshot of a background job.
type JobRecord struct {
	ID         string         `json:"id"`
	Project    string         `json:"project"`
	AssetID    string         `json:"assetId,omitempty"`
	Stage      string         `json:"stage,omitempty"`
	Label      string         `json:"label"`
	Host       string         `json:"host"`
	Status     Status         `json:"status"`
	Progress   float64        `json:"progress"`
	Command    []string       `json:"command,omitempty"`
	LogPath    string         `json:"logPath,omitempty"`
	StartedAt  string         `json:"startedAt,omitempty"`
	FinishedAt string         `json:"finishedAt,omitempty"`
	DurationS  float64        `json:"durationS,omitempty"`
	Error      string         `json:"error,omitempty"`
	Metrics    map[string]any `json:"metrics,omitempty"`
	CreatedAt  string         `json:"createdAt"`
}

// CommandSpec describes a subprocess job to execute.
type CommandSpec struct {
	Project     string
	AssetID     string
	Stage       string
	Label       string
	Host        string // "local" or remote host label for semaphore + asset-resources locking
	WorkDir     string
	LogDir      string
	Command     []string
	Env         map[string]string
	LockHost    bool // If true and asset-resources is on PATH, acquire host lock around execution
	OnComplete  func(rec JobRecord)
}

// FuncSpec describes an in-process Go function job (e.g. ComfyUI, Meshy, imgops, nodeworker).
type FuncSpec struct {
	Project    string
	AssetID    string
	Stage      string
	Label      string
	Host       string
	LogDir     string
	Fn         func(ctx context.Context, emit *Emitter) (map[string]any, error)
	OnComplete func(rec JobRecord)
}

// Emitter lets in-process Go stages stream structured logs and progress over SSE.
type Emitter struct {
	sched *Scheduler
	job   *liveJob
}

// Log writes one line to the job log file and broadcasts it to SSE subscribers.
func (e *Emitter) Log(format string, args ...any) {
	line := fmt.Sprintf(format, args...)
	e.sched.appendLog(e.job, line)
}

// Progress updates job progress in [0, 1] and emits a progress SSE event.
func (e *Emitter) Progress(pct float64, note string) {
	if pct < 0 {
		pct = 0
	}
	if pct > 1 {
		pct = 1
	}
	e.sched.setProgress(e.job, pct, note)
}

type liveJob struct {
	mu      sync.Mutex
	rec     JobRecord
	logs    []string
	logFile *os.File
	cancel  context.CancelFunc
	subs    map[chan Event]struct{}
	closed  bool
}

// Scheduler coordinates async local/remote jobs with per-host semaphores, process-group cancel, and SSE streaming.
type Scheduler struct {
	mu         sync.Mutex
	jobs       map[string]*liveJob
	hostSems   map[string]chan struct{}
	maxPerHost int
	baseCtx    context.Context
	baseCancel context.CancelFunc
}

// NewScheduler creates a job scheduler. maxPerHost defaults to 2 for local and 1 for remote GPU hosts.
func NewScheduler(maxPerHost int) *Scheduler {
	if maxPerHost <= 0 {
		maxPerHost = 2
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Scheduler{
		jobs:       make(map[string]*liveJob),
		hostSems:   make(map[string]chan struct{}),
		maxPerHost: maxPerHost,
		baseCtx:    ctx,
		baseCancel: cancel,
	}
}

// Close cancels all running jobs and stops the scheduler.
func (s *Scheduler) Close() {
	s.baseCancel()
}

func (s *Scheduler) hostSem(host string) chan struct{} {
	if host == "" {
		host = "local"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if ch, ok := s.hostSems[host]; ok {
		return ch
	}
	capN := 1
	if host == "local" {
		capN = s.maxPerHost
	}
	ch := make(chan struct{}, capN)
	s.hostSems[host] = ch
	return ch
}

// SubmitCommand queues a subprocess command and returns its JobRecord immediately.
func (s *Scheduler) SubmitCommand(spec CommandSpec) (JobRecord, error) {
	if len(spec.Command) == 0 {
		return JobRecord{}, errors.New("command is required")
	}
	if spec.Host == "" {
		spec.Host = "local"
	}
	job, ctx := s.createJob(spec.Project, spec.AssetID, spec.Stage, spec.Label, spec.Host, spec.Command, spec.LogDir)
	go s.runCommandJob(ctx, job, spec)
	return job.snapshot(), nil
}

// SubmitFunc queues an in-process Go function job and returns its JobRecord immediately.
func (s *Scheduler) SubmitFunc(spec FuncSpec) (JobRecord, error) {
	if spec.Fn == nil {
		return JobRecord{}, errors.New("job function is required")
	}
	if spec.Host == "" {
		spec.Host = "local"
	}
	job, ctx := s.createJob(spec.Project, spec.AssetID, spec.Stage, spec.Label, spec.Host, nil, spec.LogDir)
	go s.runFuncJob(ctx, job, spec)
	return job.snapshot(), nil
}

func (s *Scheduler) createJob(project, assetID, stage, label, host string, cmd []string, logDir string) (*liveJob, context.Context) {
	id := newJobID()
	now := time.Now().UTC().Format(time.RFC3339)
	if label == "" {
		label = stage
	}
	if label == "" {
		label = id
	}
	rec := JobRecord{
		ID:        id,
		Project:   project,
		AssetID:   assetID,
		Stage:     stage,
		Label:     label,
		Host:      host,
		Status:    StatusQueued,
		Command:   cmd,
		CreatedAt: now,
	}
	var lf *os.File
	if logDir != "" {
		_ = os.MkdirAll(logDir, 0o755)
		lp := filepath.Join(logDir, fmt.Sprintf("job-%s.log", id))
		if f, err := os.Create(lp); err == nil {
			lf = f
			rec.LogPath = lp
		}
	}
	ctx, cancel := context.WithCancel(s.baseCtx)
	job := &liveJob{
		rec:     rec,
		logFile: lf,
		cancel:  cancel,
		subs:    make(map[chan Event]struct{}),
	}
	s.mu.Lock()
	s.jobs[id] = job
	s.mu.Unlock()
	return job, ctx
}

func (s *Scheduler) runCommandJob(ctx context.Context, job *liveJob, spec CommandSpec) {
	sem := s.hostSem(spec.Host)
	select {
	case sem <- struct{}{}:
		defer func() { <-sem }()
	case <-ctx.Done():
		s.finishJob(job, StatusCanceled, nil, "canceled while queued", spec.OnComplete)
		return
	}

	s.markRunning(job)
	t0 := time.Now()
	s.appendLog(job, fmt.Sprintf("# job %s (%s) on %s", job.rec.ID, spec.Label, spec.Host))
	s.appendLog(job, fmt.Sprintf("# cmd: %s", strings.Join(spec.Command, " ")))

	cmdArgs := spec.Command
	if spec.LockHost && spec.Host != "local" {
		if arPath, err := exec.LookPath("asset-resources"); err == nil {
			cmdArgs = append([]string{arPath, "run", "--host", spec.Host, "--"}, spec.Command...)
		}
	}

	cmd := exec.CommandContext(ctx, cmdArgs[0], cmdArgs[1:]...)
	if spec.WorkDir != "" {
		cmd.Dir = spec.WorkDir
	}
	cmd.Env = os.Environ()
	for k, v := range spec.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	configureJobProcess(cmd)
	cmd.WaitDelay = 5 * time.Second

	pr, pw := io.Pipe()
	cmd.Stdout = pw
	cmd.Stderr = pw

	if err := cmd.Start(); err != nil {
		_ = pw.Close()
		_ = pr.Close()
		s.finishJob(job, StatusFailed, nil, err.Error(), spec.OnComplete)
		return
	}

	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(pr)
		sc.Buffer(make([]byte, 64*1024), 1024*1024)
		for sc.Scan() {
			s.appendLog(job, sc.Text())
		}
	}()

	err := cmd.Wait()
	_ = pw.Close()
	wg.Wait()
	_ = pr.Close()

	job.mu.Lock()
	job.rec.DurationS = time.Since(t0).Seconds()
	job.mu.Unlock()

	if ctx.Err() != nil {
		s.finishJob(job, StatusCanceled, nil, "canceled", spec.OnComplete)
		return
	}
	if err != nil {
		s.finishJob(job, StatusFailed, nil, err.Error(), spec.OnComplete)
		return
	}
	s.finishJob(job, StatusDone, nil, "", spec.OnComplete)
}

func (s *Scheduler) runFuncJob(ctx context.Context, job *liveJob, spec FuncSpec) {
	sem := s.hostSem(spec.Host)
	select {
	case sem <- struct{}{}:
		defer func() { <-sem }()
	case <-ctx.Done():
		s.finishJob(job, StatusCanceled, nil, "canceled while queued", spec.OnComplete)
		return
	}

	s.markRunning(job)
	t0 := time.Now()
	emitter := &Emitter{sched: s, job: job}
	metrics, err := spec.Fn(ctx, emitter)

	job.mu.Lock()
	job.rec.DurationS = time.Since(t0).Seconds()
	job.mu.Unlock()

	if ctx.Err() != nil {
		s.finishJob(job, StatusCanceled, metrics, "canceled", spec.OnComplete)
		return
	}
	if err != nil {
		s.finishJob(job, StatusFailed, metrics, err.Error(), spec.OnComplete)
		return
	}
	s.finishJob(job, StatusDone, metrics, "", spec.OnComplete)
}

func (s *Scheduler) markRunning(job *liveJob) {
	now := time.Now().UTC().Format(time.RFC3339)
	job.mu.Lock()
	job.rec.Status = StatusRunning
	job.rec.StartedAt = now
	ev := Event{Type: "status", JobID: job.rec.ID, Timestamp: now, Status: StatusRunning}
	s.broadcastLocked(job, ev)
	job.mu.Unlock()
}

func (s *Scheduler) appendLog(job *liveJob, line string) {
	now := time.Now().UTC().Format(time.RFC3339)
	job.mu.Lock()
	if len(job.logs) >= 2000 {
		job.logs = job.logs[len(job.logs)-1500:]
	}
	job.logs = append(job.logs, line)
	if job.logFile != nil {
		_, _ = io.WriteString(job.logFile, line+"\n")
	}
	s.broadcastLocked(job, Event{Type: "log", JobID: job.rec.ID, Timestamp: now, Line: line})
	job.mu.Unlock()
}

func (s *Scheduler) setProgress(job *liveJob, pct float64, note string) {
	now := time.Now().UTC().Format(time.RFC3339)
	job.mu.Lock()
	job.rec.Progress = pct
	p := pct
	ev := Event{Type: "progress", JobID: job.rec.ID, Timestamp: now, Progress: &p, Line: note}
	if note != "" {
		if len(job.logs) >= 2000 {
			job.logs = job.logs[len(job.logs)-1500:]
		}
		job.logs = append(job.logs, note)
		if job.logFile != nil {
			_, _ = io.WriteString(job.logFile, note+"\n")
		}
	}
	s.broadcastLocked(job, ev)
	job.mu.Unlock()
}

func (s *Scheduler) finishJob(job *liveJob, st Status, metrics map[string]any, errMsg string, onComplete func(JobRecord)) {
	now := time.Now().UTC().Format(time.RFC3339)
	job.mu.Lock()
	job.rec.Status = st
	job.rec.FinishedAt = now
	job.rec.Error = errMsg
	if st == StatusDone {
		job.rec.Progress = 1
	}
	if metrics != nil {
		job.rec.Metrics = metrics
	}
	if job.logFile != nil {
		_ = job.logFile.Close()
		job.logFile = nil
	}
	snap := job.rec
	job.mu.Unlock()

	// Run onComplete (e.g. saving updated pipeline.json) BEFORE signaling done/closing SSE
	// subscribers so CLI exits and UI manifest reloads always observe persisted stage outputs.
	if onComplete != nil {
		onComplete(snap)
	}

	ev := Event{
		Type:      "done",
		JobID:     snap.ID,
		Timestamp: now,
		Status:    st,
		Error:     errMsg,
		Metrics:   metrics,
	}
	job.mu.Lock()
	s.broadcastLocked(job, ev)
	job.closed = true
	for ch := range job.subs {
		close(ch)
		delete(job.subs, ch)
	}
	job.mu.Unlock()
}

func (s *Scheduler) broadcastLocked(job *liveJob, ev Event) {
	for ch := range job.subs {
		select {
		case ch <- ev:
		default:
			// Drop oldest or skip if subscriber stalled; never block worker
		}
	}
}

// Cancel sends SIGTERM to the job's process group or cancels its context.
func (s *Scheduler) Cancel(jobID string) error {
	s.mu.Lock()
	job, ok := s.jobs[jobID]
	s.mu.Unlock()
	if !ok {
		return fmt.Errorf("unknown job %q", jobID)
	}
	job.cancel()
	return nil
}

// Get returns a snapshot of one job and its buffered log lines.
func (s *Scheduler) Get(jobID string) (JobRecord, []string, bool) {
	s.mu.Lock()
	job, ok := s.jobs[jobID]
	s.mu.Unlock()
	if !ok {
		return JobRecord{}, nil, false
	}
	job.mu.Lock()
	defer job.mu.Unlock()
	logs := append([]string(nil), job.logs...)
	return job.rec, logs, true
}

// List returns all jobs (optionally filtered by project) sorted newest-first.
func (s *Scheduler) List(project string) []JobRecord {
	s.mu.Lock()
	items := make([]*liveJob, 0, len(s.jobs))
	for _, j := range s.jobs {
		items = append(items, j)
	}
	s.mu.Unlock()

	out := make([]JobRecord, 0, len(items))
	for _, j := range items {
		snap := j.snapshot()
		if project != "" && snap.Project != project {
			continue
		}
		out = append(out, snap)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out
}

// Subscribe returns buffered history events and a live channel that closes when the job completes.
func (s *Scheduler) Subscribe(jobID string) ([]Event, <-chan Event, func(), error) {
	s.mu.Lock()
	job, ok := s.jobs[jobID]
	s.mu.Unlock()
	if !ok {
		return nil, nil, nil, fmt.Errorf("unknown job %q", jobID)
	}
	job.mu.Lock()
	defer job.mu.Unlock()

	replay := make([]Event, 0, len(job.logs)+2)
	replay = append(replay, Event{
		Type:      "status",
		JobID:     job.rec.ID,
		Timestamp: job.rec.CreatedAt,
		Status:    job.rec.Status,
	})
	for _, l := range job.logs {
		replay = append(replay, Event{
			Type:      "log",
			JobID:     job.rec.ID,
			Timestamp: job.rec.StartedAt,
			Line:      l,
		})
	}
	if job.closed {
		replay = append(replay, Event{
			Type:      "done",
			JobID:     job.rec.ID,
			Timestamp: job.rec.FinishedAt,
			Status:    job.rec.Status,
			Error:     job.rec.Error,
			Metrics:   job.rec.Metrics,
		})
		closedCh := make(chan Event)
		close(closedCh)
		return replay, closedCh, func() {}, nil
	}

	ch := make(chan Event, 128)
	job.subs[ch] = struct{}{}
	unsub := func() {
		job.mu.Lock()
		if _, exists := job.subs[ch]; exists {
			delete(job.subs, ch)
			close(ch)
		}
		job.mu.Unlock()
	}
	return replay, ch, unsub, nil
}

func (j *liveJob) snapshot() JobRecord {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.rec
}

func newJobID() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%s-%s", time.Now().UTC().Format("20060102-150405"), hex.EncodeToString(b[:]))
}
