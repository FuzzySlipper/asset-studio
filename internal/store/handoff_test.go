package store

import (
	"testing"
)

func TestProjectHandoffRoundTrip(t *testing.T) {
	st := openTestTaskStore(t)

	empty, err := st.GetHandoff()
	if err != nil {
		t.Fatalf("GetHandoff empty: %v", err)
	}
	if empty.Content != "" || empty.UpdatedAt != "" {
		t.Fatalf("expected empty handoff, got %#v", empty)
	}

	saved, err := st.SetHandoff("## Current Focus\n- Finish tavern lighting\n", "patch")
	if err != nil {
		t.Fatalf("SetHandoff: %v", err)
	}
	if saved.UpdatedBy != "patch" || saved.UpdatedAt == "" {
		t.Fatalf("unexpected saved handoff: %#v", saved)
	}

	got, err := st.GetHandoff()
	if err != nil {
		t.Fatalf("GetHandoff after set: %v", err)
	}
	if got.Content != saved.Content || got.UpdatedBy != "patch" {
		t.Fatalf("handoff mismatch: got %#v want %#v", got, saved)
	}

	updated, err := st.SetHandoff("Updated focus", "agent")
	if err != nil {
		t.Fatalf("SetHandoff update: %v", err)
	}
	if updated.Content != "Updated focus" || updated.UpdatedBy != "agent" {
		t.Fatalf("unexpected updated handoff: %#v", updated)
	}
}
