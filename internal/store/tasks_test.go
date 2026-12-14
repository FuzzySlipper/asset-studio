package store

import (
	"errors"
	"path/filepath"
	"testing"
)

func openTestTaskStore(t *testing.T) *Store {
	t.Helper()
	tmp := t.TempDir()
	st, err := Open(filepath.Join(tmp, "studio.sqlite3"), filepath.Join(tmp, "concepts"))
	if err != nil {
		t.Fatalf("Open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestCrewAddressRecognition(t *testing.T) {
	if got := CrewAddressKind("tavern.artist"); got != "seat" {
		t.Fatalf("expected seat, got %q", got)
	}
	if got := CrewAddressKind("s/13edee5b853b5b6d"); got != "session" {
		t.Fatalf("expected session, got %q", got)
	}
	if got := CrewAddressKind("patch"); got != "" {
		t.Fatalf("expected plain name, got %q", got)
	}
}

func TestTasksCRUDDependenciesNextAndUnblockEvent(t *testing.T) {
	st := openTestTaskStore(t)

	var events []TaskEvent
	st.AddTaskEventListener(func(ev TaskEvent) {
		events = append(events, ev)
	})

	ms, err := st.CreateMilestone(CreateMilestoneInput{Title: "Act 1 Vertical Slice"})
	if err != nil {
		t.Fatalf("CreateMilestone: %v", err)
	}

	t1, err := st.CreateTask(CreateTaskInput{
		Title:       "Paint Tavern Backdrop",
		Priority:    2,
		MilestoneID: &ms.ID,
		Assignee:    "tavern.artist",
		Tags:        []string{"art", "act-1"},
		Links: []TaskLinkInput{
			{TargetKind: "asset", TargetRef: "backdrops/tavern_day"},
			{TargetKind: "doc", TargetRef: "docs/art/lighting.md"},
		},
	})
	if err != nil {
		t.Fatalf("CreateTask t1: %v", err)
	}
	if t1.AssigneeKind != "seat" || len(t1.Links) != 2 {
		t.Fatalf("unexpected t1: %#v", t1.TaskSummary)
	}

	t2, err := st.CreateTask(CreateTaskInput{
		Title:       "Polish Tavern Lighting Props",
		Priority:    1, // higher priority than t1, but depends on t1!
		MilestoneID: &ms.ID,
		Assignee:    "tavern.props",
		DependsOn:   []int64{t1.ID},
	})
	if err != nil {
		t.Fatalf("CreateTask t2: %v", err)
	}
	if t2.Availability != TaskAvailabilityWaitingOnDependencies {
		t.Fatalf("expected t2 waiting_on_dependencies, got %q", t2.Availability)
	}

	// Cycle rejection on deps
	if _, err := st.AddTaskDependency(t1.ID, t2.ID, "patch"); !errors.Is(err, ErrCycle) {
		t.Fatalf("expected ErrCycle on dep cycle, got %v", err)
	}

	// NextTask should pick t1 (not t2, since t2 is waiting on t1)
	next, err := st.NextTask(TaskFilter{})
	if err != nil || next == nil || next.ID != t1.ID {
		t.Fatalf("expected NextTask = t1 (#%d), got %#v err=%v", t1.ID, next, err)
	}

	// Reverse lookup by asset link
	linked, _, err := st.ListTasks(TaskFilter{TargetKind: "asset", TargetRef: "backdrops/tavern_day"})
	if err != nil || len(linked) != 1 || linked[0].ID != t1.ID {
		t.Fatalf("expected 1 task linked to asset, got %#v err=%v", linked, err)
	}

	// Optional review flow on t1: request review -> approve & complete
	revReq, err := st.RequestTaskReview(t1.ID, RequestReviewInput{
		RequestedBy: "tavern.artist",
		Reviewer:    "tavern.critic",
		BatchID:     "batch-001",
		Summary:     "Check warm lighting contrast",
	})
	if err != nil {
		t.Fatalf("RequestTaskReview: %v", err)
	}
	if revReq.Status != TaskStatusReview || revReq.PendingReviewCount != 1 {
		t.Fatalf("expected review status & 1 pending review, got status=%q pending=%d", revReq.Status, revReq.PendingReviewCount)
	}

	done1, err := st.SubmitTaskReview(t1.ID, SubmitReviewInput{
		Reviewer: "tavern.critic",
		Verdict:  ReviewVerdictApproved,
		Summary:  "Looks great!",
		Complete: true,
	})
	if err != nil {
		t.Fatalf("SubmitTaskReview: %v", err)
	}
	if done1.Status != TaskStatusDone || done1.PendingReviewCount != 0 {
		t.Fatalf("expected t1 done & 0 pending reviews, got status=%q pending=%d", done1.Status, done1.PendingReviewCount)
	}

	// t2 should now be unblocked and returned by NextTask, AND an "unblocked" event should have fired!
	sawUnblocked := false
	for _, ev := range events {
		if ev.Kind == "unblocked" && ev.TaskID == t2.ID {
			sawUnblocked = true
		}
	}
	if !sawUnblocked {
		t.Fatalf("expected unblocked event for t2 (#%d), events=%#v", t2.ID, events)
	}

	next2, err := st.NextTask(TaskFilter{})
	if err != nil || next2 == nil || next2.ID != t2.ID {
		t.Fatalf("expected NextTask = t2 (#%d), got %#v err=%v", t2.ID, next2, err)
	}

	// Milestone progress rollup
	milestones, err := st.ListMilestones()
	if err != nil || len(milestones) != 1 {
		t.Fatalf("ListMilestones: %#v err=%v", milestones, err)
	}
	if milestones[0].TotalTasks != 2 || milestones[0].DoneTasks != 1 {
		t.Fatalf("unexpected milestone rollup: %#v", milestones[0])
	}
}

func TestParentCycleDetection(t *testing.T) {
	st := openTestTaskStore(t)
	a, err := st.CreateTask(CreateTaskInput{Title: "Epic A"})
	if err != nil {
		t.Fatal(err)
	}
	b, err := st.CreateTask(CreateTaskInput{Title: "Subtask B", ParentID: &a.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateTask(a.ID, TaskPatch{ParentID: &b.ID}); !errors.Is(err, ErrCycle) {
		t.Fatalf("expected ErrCycle on parent cycle, got %v", err)
	}
}
