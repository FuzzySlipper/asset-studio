package jobs

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestSchedulerCommandAndSSEStream(t *testing.T) {
	sched := NewScheduler(2)
	defer sched.Close()

	rec, err := sched.SubmitCommand(CommandSpec{
		Project: "demo",
		Stage:   "echo",
		Label:   "Echo test",
		Host:    "local",
		LogDir:  t.TempDir(),
		Command: []string{"sh", "-c", "echo line1; echo line2"},
	})
	if err != nil {
		t.Fatalf("SubmitCommand: %v", err)
	}

	replay, ch, unsub, err := sched.Subscribe(rec.ID)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	defer unsub()

	var events []Event
	events = append(events, replay...)
	timeout := time.After(5 * time.Second)
	for {
		select {
		case ev, ok := <-ch:
			if !ok {
				goto done
			}
			events = append(events, ev)
		case <-timeout:
			t.Fatal("timed out waiting for job events")
		}
	}
done:
	final, logs, ok := sched.Get(rec.ID)
	if !ok || final.Status != StatusDone {
		t.Fatalf("expected status done, got %+v", final)
	}
	joined := strings.Join(logs, "\n")
	if !strings.Contains(joined, "line1") || !strings.Contains(joined, "line2") {
		t.Fatalf("expected line1 and line2 in logs, got %q", joined)
	}
	if len(events) == 0 {
		t.Fatal("expected SSE events")
	}
}

func TestSchedulerFuncCancel(t *testing.T) {
	sched := NewScheduler(1)
	defer sched.Close()

	started := make(chan struct{})
	rec, err := sched.SubmitFunc(FuncSpec{
		Project: "demo",
		Label:   "Long func",
		Fn: func(ctx context.Context, emit *Emitter) (map[string]any, error) {
			emit.Progress(0.25, "working")
			close(started)
			<-ctx.Done()
			return nil, ctx.Err()
		},
	})
	if err != nil {
		t.Fatalf("SubmitFunc: %v", err)
	}
	<-started
	if err := sched.Cancel(rec.ID); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		cur, _, _ := sched.Get(rec.ID)
		if cur.Status == StatusCanceled {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	cur, _, _ := sched.Get(rec.ID)
	t.Fatalf("expected canceled status, got %s", cur.Status)
}
