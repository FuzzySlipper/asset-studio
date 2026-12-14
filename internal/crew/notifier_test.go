package crew

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/store"
)

type fakeSender struct {
	mu    sync.Mutex
	sent  []SendRequest
	seats []SeatInfo
}

func (f *fakeSender) Available() bool { return true }
func (f *fakeSender) Send(_ context.Context, req SendRequest) error {
	f.mu.Lock()
	f.sent = append(f.sent, req)
	f.mu.Unlock()
	return nil
}
func (f *fakeSender) ListSeats(_ context.Context, _ string) ([]SeatInfo, error) {
	return f.seats, nil
}
func (f *fakeSender) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.sent)
}
func (f *fakeSender) last() SendRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sent[len(f.sent)-1]
}

func TestCrewNotifierLifecycleIdempotencyAndSuppression(t *testing.T) {
	tmp := t.TempDir()
	st, err := store.Open(filepath.Join(tmp, "studio.sqlite3"), filepath.Join(tmp, "concepts"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	sender := &fakeSender{}
	cfg := &config.CrewConfig{
		Enabled:       true,
		Scope:         "tavern",
		Sender:        "tavern.studio",
		DefaultPolicy: "next_turn",
		Notify: map[string]config.CrewNotifyRuleConfig{
			"onDone": {Addresses: []string{"tavern.lead"}, Policy: "no_wake"},
		},
	}
	notifier := NewNotifier("tavern", "Tavern Sim", "https://studio.local", cfg, st, sender)

	var recorded []store.TaskEvent
	st.AddTaskEventListener(func(ev store.TaskEvent) {
		recorded = append(recorded, ev)
		notifier.HandleEventSync(context.Background(), ev)
	})

	// 1. Assign task to a crew seat -> sends 1 nudge
	t1, err := st.CreateTask(store.CreateTaskInput{
		Title:     "Paint Hearth",
		Priority:  2,
		Assignee:  "tavern.artist",
		CreatedBy: "patch",
	})
	if err != nil {
		t.Fatal(err)
	}
	if sender.count() != 1 {
		t.Fatalf("expected 1 nudge on assign, got %d", sender.count())
	}
	if req := sender.last(); req.To != "tavern.artist" || req.Policy != "next_turn" || req.As != "tavern.studio" || !strings.Contains(req.Text, "tab=tasks") {
		t.Fatalf("unexpected assign nudge: %#v", req)
	}

	// 2. Self-assignment suppression (actor == assignee) -> 0 new nudges
	_, err = st.CreateTask(store.CreateTaskInput{
		Title:     "Self-Assigned Cleanup",
		Assignee:  "tavern.artist",
		CreatedBy: "tavern.artist",
	})
	if err != nil {
		t.Fatal(err)
	}
	if sender.count() != 1 {
		t.Fatalf("expected self-nudge to be suppressed, count=%d", sender.count())
	}

	// 3. Plain human name assignee ("patch") -> 0 new nudges
	t2, err := st.CreateTask(store.CreateTaskInput{
		Title:     "Dependent Prop Pass",
		Assignee:  "tavern.props",
		DependsOn: []int64{t1.ID},
		CreatedBy: "tavern.props", // self-assigned so no assign nudge
	})
	if err != nil {
		t.Fatal(err)
	}
	if sender.count() != 1 {
		t.Fatalf("expected still 1 nudge, got %d", sender.count())
	}

	// 4. Request review -> nudges tavern.critic
	_, err = st.RequestTaskReview(t1.ID, store.RequestReviewInput{
		RequestedBy: "tavern.artist",
		Reviewer:    "tavern.critic",
		BatchID:     "batch-42",
		Summary:     "Check warm bounce",
	})
	if err != nil {
		t.Fatal(err)
	}
	if sender.count() != 2 || sender.last().To != "tavern.critic" || !strings.Contains(sender.last().Text, "batch-42") {
		t.Fatalf("expected review_requested nudge to tavern.critic, got count=%d last=%#v", sender.count(), sender.last())
	}

	// 5. Submit approved review with complete=true ->
	//    - review_submitted nudges tavern.artist
	//    - unblocked nudges tavern.props (t2!) with no_wake
	_, err = st.SubmitTaskReview(t1.ID, store.SubmitReviewInput{
		Reviewer: "tavern.critic",
		Verdict:  store.ReviewVerdictApproved,
		Summary:  "Great contrast",
		Complete: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if sender.count() != 4 {
		t.Fatalf("expected 4 total nudges (assign, rev-req, rev-result, unblocked), got %d: %#v", sender.count(), sender.sent)
	}
	// Verify deliveries were recorded on t1 and t2
	d1, err := st.GetTaskDetail(t1.ID)
	if err != nil || len(d1.Deliveries) < 3 {
		t.Fatalf("expected deliveries on t1, got %#v err=%v", d1.Deliveries, err)
	}
	d2, err := st.GetTaskDetail(t2.ID)
	if err != nil || len(d2.Deliveries) != 1 || d2.Deliveries[0].TargetAddress != "tavern.props" || d2.Deliveries[0].Policy != "no_wake" {
		t.Fatalf("expected unblocked delivery on t2, got %#v err=%v", d2.Deliveries, err)
	}

	// 6. Idempotency / no-replay-wake: replaying all recorded events sends ZERO duplicates!
	beforeReplay := sender.count()
	for _, ev := range recorded {
		notifier.HandleEventSync(context.Background(), ev)
	}
	if sender.count() != beforeReplay {
		t.Fatalf("replay must not send duplicate nudges: before=%d after=%d", beforeReplay, sender.count())
	}
}
