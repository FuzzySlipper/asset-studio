package crew

import (
	"context"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/store"
)

// Notifier translates committed Studio TaskEvents into idempotent, opt-in Crew nudges.
type Notifier struct {
	projectID    string
	projectTitle string
	publicURL    string
	cfg          *config.CrewConfig
	store        *store.Store
	sender       Sender

	seatMu      sync.Mutex
	cachedSeats []SeatInfo
	seatsAt     time.Time
}

// NewNotifier builds a project-scoped Crew Notifier. Safe to construct even when Crew is disabled.
func NewNotifier(projectID, projectTitle, publicURL string, cfg *config.CrewConfig, st *store.Store, sender Sender) *Notifier {
	if sender == nil {
		sender = NewCLISender()
	}
	return &Notifier{
		projectID:    strings.TrimSpace(projectID),
		projectTitle: strings.TrimSpace(projectTitle),
		publicURL:    strings.TrimRight(strings.TrimSpace(publicURL), "/"),
		cfg:          cfg,
		store:        st,
		sender:       sender,
	}
}

// Enabled reports whether Crew integration is opted in for this project.
func (n *Notifier) Enabled() bool {
	return n != nil && n.cfg != nil && n.cfg.Enabled
}

// Available reports whether the underlying crew transport (`crew-agy`) is available.
func (n *Notifier) Available() bool {
	return n != nil && n.sender != nil && n.sender.Available()
}

// Config returns the project's CrewConfig (may be nil).
func (n *Notifier) Config() *config.CrewConfig {
	if n == nil {
		return nil
	}
	return n.cfg
}

// DefaultPolicy returns the project's normalized default wake policy.
func (n *Notifier) DefaultPolicy() string {
	if n != nil && n.cfg != nil {
		if p := normalizePolicy(n.cfg.DefaultPolicy); p != "" {
			return p
		}
	}
	return "next_turn"
}

// ListSeats returns cached seat suggestions (refreshed at most every 20 seconds).
func (n *Notifier) ListSeats(ctx context.Context) []SeatInfo {
	if !n.Enabled() || !n.Available() {
		return []SeatInfo{}
	}
	n.seatMu.Lock()
	if time.Since(n.seatsAt) < 20*time.Second && n.cachedSeats != nil {
		out := append([]SeatInfo(nil), n.cachedSeats...)
		n.seatMu.Unlock()
		return out
	}
	n.seatMu.Unlock()

	seats, err := n.sender.ListSeats(ctx, n.cfg.Scope)
	if err != nil {
		return []SeatInfo{}
	}
	if seats == nil {
		seats = []SeatInfo{}
	}
	n.seatMu.Lock()
	n.cachedSeats = seats
	n.seatsAt = time.Now()
	n.seatMu.Unlock()
	out := make([]SeatInfo, len(seats))
	copy(out, seats)
	return out
}

// HandleEventAsync schedules nudge evaluation in the background so HTTP writes never block.
func (n *Notifier) HandleEventAsync(ev store.TaskEvent) {
	if !n.Enabled() {
		return
	}
	go func() {
		n.HandleEventSync(context.Background(), ev)
	}()
}

// HandleEventSync evaluates a single committed TaskEvent and sends any matching Crew nudges idempotently.
func (n *Notifier) HandleEventSync(ctx context.Context, ev store.TaskEvent) {
	if !n.Enabled() || n.store == nil || n.sender == nil || ev.ID <= 0 {
		return
	}
	detail, err := n.store.GetTaskDetail(ev.TaskID)
	if err != nil || detail == nil {
		return
	}

	targets := n.resolveTargets(ev, detail)
	if len(targets) == 0 {
		return
	}

	message := n.formatMessage(ev, detail)
	senderSeat := strings.TrimSpace(n.cfg.Sender)

	for _, t := range targets {
		addr := strings.TrimSpace(t.address)
		if !store.IsCrewAddress(addr) {
			continue
		}
		// Self-nudge suppression: don't nudge the actor who performed the action or Studio's own sender seat.
		if strings.EqualFold(addr, strings.TrimSpace(ev.Actor)) || (senderSeat != "" && strings.EqualFold(addr, senderSeat)) {
			continue
		}
		claimed, err := n.store.ClaimCrewDelivery(ev.ID, addr, t.policy)
		if err != nil || !claimed {
			continue
		}
		sendErr := n.sender.Send(ctx, SendRequest{
			To:     addr,
			Policy: t.policy,
			As:     senderSeat,
			Text:   message,
		})
		if sendErr != nil {
			_ = n.store.CompleteCrewDelivery(ev.ID, addr, "failed", sendErr.Error())
		} else {
			_ = n.store.CompleteCrewDelivery(ev.ID, addr, "sent", "")
		}
	}
}

// SendManualNudge sends an explicit user/CLI nudge about a task and records it in SQLite.
func (n *Notifier) SendManualNudge(ctx context.Context, taskID int64, actor, to, policy, note string) (*store.CrewDelivery, error) {
	if !n.Enabled() {
		return nil, fmt.Errorf("crew integration is not enabled for this project")
	}
	to = strings.TrimSpace(to)
	if !store.IsCrewAddress(to) {
		return nil, fmt.Errorf("target %q must be a crew seat (scope.name) or session (s/<hex>)", to)
	}
	detail, err := n.store.GetTaskDetail(taskID)
	if err != nil {
		return nil, err
	}
	pol := normalizePolicy(policy)
	if pol == "" {
		pol = n.DefaultPolicy()
	}

	msg := fmt.Sprintf("[%s] Nudge on Task #%d (P%d · %s): %s", n.projectLabel(), detail.ID, detail.Priority, detail.Status, detail.Title)
	if strings.TrimSpace(note) != "" {
		msg += " — " + strings.TrimSpace(note)
	}
	if link := n.taskURL(detail.ID); link != "" {
		msg += " — " + link
	}

	sendErr := n.sender.Send(ctx, SendRequest{
		To:     to,
		Policy: pol,
		As:     strings.TrimSpace(n.cfg.Sender),
		Text:   msg,
	})
	status := "sent"
	errStr := ""
	if sendErr != nil {
		status = "failed"
		errStr = sendErr.Error()
	}
	deliv, recErr := n.store.RecordManualCrewDelivery(taskID, actor, to, pol, note, status, errStr)
	if recErr != nil {
		return nil, recErr
	}
	return deliv, sendErr
}

type resolvedTarget struct {
	address string
	policy  string
}

func (n *Notifier) resolveTargets(ev store.TaskEvent, detail *store.TaskDetail) []resolvedTarget {
	defaultPol := n.DefaultPolicy()
	seen := map[string]int{}
	var out []resolvedTarget

	add := func(addr, pol string) {
		addr = strings.TrimSpace(addr)
		if !store.IsCrewAddress(addr) {
			return
		}
		p := normalizePolicy(pol)
		if p == "" {
			p = defaultPol
		}
		if idx, exists := seen[addr]; exists {
			// Escalate policy if a rule asks for next_turn over no_wake.
			if p == "next_turn" {
				out[idx].policy = "next_turn"
			}
			return
		}
		seen[addr] = len(out)
		out = append(out, resolvedTarget{address: addr, policy: p})
	}

	ruleFor := func(key string) (config.CrewNotifyRuleConfig, bool) {
		if n.cfg.Notify == nil {
			return config.CrewNotifyRuleConfig{}, false
		}
		r, ok := n.cfg.Notify[key]
		return r, ok
	}

	switch ev.Kind {
	case "assigned":
		rule, hasRule := ruleFor("onAssigned")
		pol := rule.Policy
		if !hasRule || rule.ToAssignee {
			add(payloadString(ev.Payload, "assignee"), pol)
		}
		for _, a := range rule.Addresses {
			add(a, pol)
		}

	case "review_requested":
		rule, hasRule := ruleFor("onReviewRequested")
		pol := rule.Policy
		if !hasRule || rule.ToReviewer {
			add(payloadString(ev.Payload, "reviewer"), pol)
		}
		for _, a := range rule.Addresses {
			add(a, pol)
		}
		addPerTaskNotify(detail.Notify, "on_review", add)

	case "review_submitted":
		rule, hasRule := ruleFor("onReviewResult")
		pol := rule.Policy
		if !hasRule || rule.ToAssignee {
			add(detail.Assignee, pol)
			// Also notify whoever requested the review if different from assignee.
			if len(detail.Reviews) > 0 && detail.Reviews[0].RequestedBy != "" {
				add(detail.Reviews[0].RequestedBy, pol)
			}
		}
		for _, a := range rule.Addresses {
			add(a, pol)
		}
		addPerTaskNotify(detail.Notify, "on_review", add)

	case "unblocked":
		rule, hasRule := ruleFor("onUnblocked")
		pol := rule.Policy
		if pol == "" {
			pol = "no_wake"
		}
		if !hasRule || rule.ToAssignee {
			add(detail.Assignee, pol)
		}
		for _, a := range rule.Addresses {
			add(a, pol)
		}

	case "status_changed":
		toStatus := payloadString(ev.Payload, "to")
		if toStatus == store.TaskStatusBlocked {
			if rule, ok := ruleFor("onBlocked"); ok {
				for _, a := range rule.Addresses {
					add(a, rule.Policy)
				}
			}
			addPerTaskNotify(detail.Notify, "on_blocked", add)
		} else if toStatus == store.TaskStatusDone {
			if rule, ok := ruleFor("onDone"); ok {
				for _, a := range rule.Addresses {
					add(a, rule.Policy)
				}
			}
			addPerTaskNotify(detail.Notify, "on_done", add)
		}
	}

	return out
}

func addPerTaskNotify(list []store.CrewNotifyTarget, eventKey string, add func(addr, pol string)) {
	for _, t := range list {
		ev := strings.ToLower(strings.TrimSpace(t.Event))
		if ev == "" || ev == "all" || ev == eventKey {
			add(t.Address, t.Policy)
		}
	}
}

func (n *Notifier) formatMessage(ev store.TaskEvent, detail *store.TaskDetail) string {
	prefix := fmt.Sprintf("[%s] Task #%d", n.projectLabel(), detail.ID)
	var body string
	switch ev.Kind {
	case "assigned":
		body = fmt.Sprintf("%s assigned to you (P%d · %s): %s", prefix, detail.Priority, detail.Status, detail.Title)
	case "review_requested":
		body = fmt.Sprintf("%s review requested: %s", prefix, detail.Title)
		if bid := payloadString(ev.Payload, "batchId"); bid != "" {
			body += fmt.Sprintf(" (batch: %s)", bid)
		}
		if sum := payloadString(ev.Payload, "summary"); sum != "" {
			body += fmt.Sprintf(" — %q", sum)
		}
	case "review_submitted":
		verdict := payloadString(ev.Payload, "verdict")
		body = fmt.Sprintf("%s review %s: %s (status: %s)", prefix, verdict, detail.Title, detail.Status)
		if sum := payloadString(ev.Payload, "summary"); sum != "" {
			body += fmt.Sprintf(" — %q", sum)
		}
	case "unblocked":
		body = fmt.Sprintf("%s is now unblocked: %s", prefix, detail.Title)
		if dep := ev.Payload["unblockedBy"]; dep != nil {
			body = fmt.Sprintf("%s is now unblocked (#%v finished): %s", prefix, dep, detail.Title)
		}
	case "status_changed":
		to := payloadString(ev.Payload, "to")
		body = fmt.Sprintf("%s -> %s: %s", prefix, to, detail.Title)
		if bn := payloadString(ev.Payload, "blockerNote"); bn != "" && to == store.TaskStatusBlocked {
			body += fmt.Sprintf(" — %q", bn)
		}
	default:
		body = fmt.Sprintf("%s (%s): %s", prefix, ev.Kind, detail.Title)
	}

	if link := n.taskURL(detail.ID); link != "" {
		body += " — " + link
	}
	return body
}

func (n *Notifier) projectLabel() string {
	if n.projectID != "" {
		return n.projectID
	}
	if n.projectTitle != "" {
		return n.projectTitle
	}
	return "studio"
}

func (n *Notifier) taskURL(taskID int64) string {
	if n.publicURL == "" {
		return ""
	}
	q := url.Values{}
	if n.projectID != "" {
		q.Set("p", n.projectID)
	}
	q.Set("tab", "tasks")
	q.Set("task", fmt.Sprintf("%d", taskID))
	return n.publicURL + "/?" + q.Encode()
}

func payloadString(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok {
			return strings.TrimSpace(s)
		}
	}
	return ""
}
