package crew

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"sort"
	"strings"
	"time"
)

// SendRequest describes one crew-messaging nudge.
type SendRequest struct {
	To     string
	Policy string // no_wake | next_turn
	As     string // optional --as SEAT
	Text   string
}

// SeatInfo describes a discoverable crew seat for UI autocomplete.
type SeatInfo struct {
	Address string `json:"address"`
	Scope   string `json:"scope,omitempty"`
	State   string `json:"state,omitempty"`
	Holder  string `json:"holder,omitempty"`
}

// Sender abstracts the crew-messaging transport (default: crew-agy CLI).
type Sender interface {
	Available() bool
	Send(ctx context.Context, req SendRequest) error
	ListSeats(ctx context.Context, scope string) ([]SeatInfo, error)
}

// CLISender dispatches nudges and lists seats through the host's `crew-agy` binary on PATH.
type CLISender struct {
	Binary string
}

// NewCLISender creates a Sender backed by `crew-agy` on PATH.
func NewCLISender() *CLISender {
	return &CLISender{Binary: "crew-agy"}
}

func (c *CLISender) binaryPath() (string, error) {
	bin := strings.TrimSpace(c.Binary)
	if bin == "" {
		bin = "crew-agy"
	}
	return exec.LookPath(bin)
}

// Available reports whether `crew-agy` is present on PATH.
func (c *CLISender) Available() bool {
	_, err := c.binaryPath()
	return err == nil
}

// Send runs `crew-agy send [--policy P] [--as SEAT] --to ADDRESS TEXT`.
func (c *CLISender) Send(ctx context.Context, req SendRequest) error {
	bin, err := c.binaryPath()
	if err != nil {
		return fmt.Errorf("crew-agy binary not found on PATH: %w", err)
	}
	to := strings.TrimSpace(req.To)
	if to == "" {
		return fmt.Errorf("crew send: target address is required")
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		return fmt.Errorf("crew send: message text is required")
	}

	args := []string{"send"}
	if p := normalizePolicy(req.Policy); p != "" {
		args = append(args, "--policy", p)
	}
	if as := strings.TrimSpace(req.As); as != "" {
		args = append(args, "--as", as)
	}
	args = append(args, "--to", to, text)

	runCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	cmd := exec.CommandContext(runCtx, bin, args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg != "" {
			return fmt.Errorf("crew-agy send failed: %s (%w)", msg, err)
		}
		return fmt.Errorf("crew-agy send failed: %w", err)
	}
	return nil
}

// ListSeats queries `crew-agy seat list [--scope SCOPE] --json` for seat autocomplete.
func (c *CLISender) ListSeats(ctx context.Context, scope string) ([]SeatInfo, error) {
	bin, err := c.binaryPath()
	if err != nil {
		return nil, err
	}
	args := []string{"seat", "list", "--json"}
	if sc := strings.TrimSpace(scope); sc != "" {
		args = append(args, "--scope", sc)
	}

	runCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	cmd := exec.CommandContext(runCtx, bin, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("crew-agy seat list: %s (%w)", strings.TrimSpace(stderr.String()), err)
	}
	return parseSeatListJSON(stdout.Bytes()), nil
}

// parseSeatListJSON tolerantly decodes array or object-wrapped seat lists from `crew-agy seat list --json`.
func parseSeatListJSON(raw []byte) []SeatInfo {
	var rawList []map[string]any
	if err := json.Unmarshal(raw, &rawList); err != nil {
		var wrapper struct {
			Seats []map[string]any `json:"seats"`
			Items []map[string]any `json:"items"`
		}
		if err2 := json.Unmarshal(raw, &wrapper); err2 != nil {
			return nil
		}
		if len(wrapper.Seats) > 0 {
			rawList = wrapper.Seats
		} else {
			rawList = wrapper.Items
		}
	}

	seen := map[string]bool{}
	out := make([]SeatInfo, 0, len(rawList))
	for _, m := range rawList {
		addr := firstString(m, "seat", "address", "id", "name")
		scope := firstString(m, "scope")
		if addr != "" && !strings.Contains(addr, ".") && scope != "" {
			addr = scope + "." + addr
		}
		if addr == "" || seen[addr] {
			continue
		}
		seen[addr] = true
		out = append(out, SeatInfo{
			Address: addr,
			Scope:   scope,
			State:   firstString(m, "state", "status"),
			Holder:  firstString(m, "holder", "session", "held_by"),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Address < out[j].Address })
	return out
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func normalizePolicy(p string) string {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "no_wake", "nowake":
		return "no_wake"
	case "next_turn", "nextturn", "wake":
		return "next_turn"
	default:
		return ""
	}
}
