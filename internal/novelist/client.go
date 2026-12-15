package novelist

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strings"
)

// CallJSONFunc matches (*plugins.Manager).CallJSON so this package stays decoupled from server internals.
type CallJSONFunc func(ctx context.Context, targetID, method, subPath string, body []byte) (int, []byte, error)

// BookInfo describes one book returned by novelist serve's GET /api/books.
type BookInfo struct {
	Name  string `json:"name"`
	Title string `json:"title,omitempty"`
	Canon string `json:"canon,omitempty"`
	Store string `json:"store,omitempty"`
	Error string `json:"error,omitempty"`
}

// EntityView matches novelist serve's GET /api/b/{book}/entities item shape.
type EntityView struct {
	ID      string         `json:"id"`
	Type    string         `json:"type"`
	Title   string         `json:"title"`
	Path    string         `json:"path,omitempty"`
	Blob    string         `json:"blob,omitempty"`
	Summary string         `json:"summary,omitempty"`
	Body    string         `json:"body,omitempty"`
	Voice   string         `json:"voice,omitempty"`
	State   map[string]any `json:"state,omitempty"`
}

// EntitiesResult is the JSON response from GET /api/b/{book}/entities.
type EntitiesResult struct {
	Book     string       `json:"book"`
	Canon    string       `json:"canon"`
	At       string       `json:"at,omitempty"`
	Entities []EntityView `json:"entities"`
}

// CouncilMember mirrors novelist's council YAML/JSON member spec.
type CouncilMember struct {
	Name     string            `json:"name"`
	Runner   string            `json:"runner"`
	Model    string            `json:"model,omitempty"`
	Settings map[string]string `json:"settings,omitempty"`
	Prompt   string            `json:"prompt,omitempty"`
}

// CouncilConfig mirrors novelist's council YAML/JSON configuration.
type CouncilConfig struct {
	Rounds   int             `json:"rounds,omitempty"`
	Scene    string          `json:"scene,omitempty"`
	Runs     []string        `json:"runs,omitempty"`
	Pages    []string        `json:"pages,omitempty"`
	Files    []string        `json:"files,omitempty"`
	Topic    string          `json:"topic,omitempty"`
	Members  []CouncilMember `json:"members,omitempty"`
	Shepherd CouncilMember   `json:"shepherd,omitempty"`
}

// CouncilDraft records one anonymized draft mapped in a council.
type CouncilDraft struct {
	Label string `json:"label,omitempty"`
	Run   string `json:"run,omitempty"`
}

// CouncilSummary is one stored council header (either from novelist serve or project-local store).
type CouncilSummary struct {
	ID      string         `json:"id"`
	Book    string         `json:"book,omitempty"`
	Source  string         `json:"source,omitempty"` // "book" | "local"
	Created string         `json:"created,omitempty"`
	Drafts  []CouncilDraft `json:"drafts,omitempty"`
	Config  CouncilConfig  `json:"config"`
}

// ActionItem is one concrete recommendation extracted from a Shepherd Decision for 1-click task promotion.
type ActionItem struct {
	Index       int    `json:"index"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	Section     string `json:"section,omitempty"`
}

// CouncilDetail extends CouncilSummary with full brief, markdown transcript, and parsed Shepherd action items.
type CouncilDetail struct {
	CouncilSummary
	Brief       string       `json:"brief,omitempty"`
	Transcript  string       `json:"transcript"`
	ActionItems []ActionItem `json:"actionItems,omitempty"`
}

// SidecarClient talks to a project's supervised novelist sidecar over JSON HTTP.
type SidecarClient struct {
	targetID string
	call     CallJSONFunc
}

// NewSidecarClient creates a client talking to the named plugin/service ID (typically "novelist").
func NewSidecarClient(targetID string, call CallJSONFunc) *SidecarClient {
	if strings.TrimSpace(targetID) == "" {
		targetID = "novelist"
	}
	return &SidecarClient{targetID: targetID, call: call}
}

func (c *SidecarClient) Books(ctx context.Context) ([]BookInfo, error) {
	if c == nil || c.call == nil {
		return nil, fmt.Errorf("novelist sidecar not configured")
	}
	status, raw, err := c.call(ctx, c.targetID, "GET", "/api/books", nil)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("novelist /api/books returned HTTP %d: %s", status, strings.TrimSpace(string(raw)))
	}
	var resp struct {
		Books []BookInfo `json:"books"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, err
	}
	if resp.Books == nil {
		return []BookInfo{}, nil
	}
	return resp.Books, nil
}

func (c *SidecarClient) Entities(ctx context.Context, book, kind, id, at, rev string) (*EntitiesResult, error) {
	if c == nil || c.call == nil {
		return nil, fmt.Errorf("novelist sidecar not configured")
	}
	q := url.Values{}
	if kind != "" {
		q.Set("type", kind)
	}
	if id != "" {
		q.Set("id", id)
	}
	if at != "" {
		q.Set("at", at)
	}
	if rev != "" {
		q.Set("rev", rev)
	}
	subPath := fmt.Sprintf("/api/b/%s/entities", url.PathEscape(book))
	if enc := q.Encode(); enc != "" {
		subPath += "?" + enc
	}
	status, raw, err := c.call(ctx, c.targetID, "GET", subPath, nil)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("novelist entities returned HTTP %d: %s", status, strings.TrimSpace(string(raw)))
	}
	var res EntitiesResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, err
	}
	return &res, nil
}

func (c *SidecarClient) ListCouncils(ctx context.Context, book string) ([]CouncilSummary, error) {
	if c == nil || c.call == nil {
		return nil, fmt.Errorf("novelist sidecar not configured")
	}
	subPath := fmt.Sprintf("/api/b/%s/councils", url.PathEscape(book))
	status, raw, err := c.call(ctx, c.targetID, "GET", subPath, nil)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("novelist councils returned HTTP %d: %s", status, strings.TrimSpace(string(raw)))
	}
	var resp struct {
		Book     string           `json:"book"`
		Councils []CouncilSummary `json:"councils"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, err
	}
	for i := range resp.Councils {
		if resp.Councils[i].Book == "" {
			resp.Councils[i].Book = book
		}
		resp.Councils[i].Source = "book"
	}
	return resp.Councils, nil
}

func (c *SidecarClient) GetCouncil(ctx context.Context, book, id string) (*CouncilDetail, error) {
	if c == nil || c.call == nil {
		return nil, fmt.Errorf("novelist sidecar not configured")
	}
	subPath := fmt.Sprintf("/api/b/%s/councils/%s", url.PathEscape(book), url.PathEscape(id))
	status, raw, err := c.call(ctx, c.targetID, "GET", subPath, nil)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("novelist council %q returned HTTP %d: %s", id, status, strings.TrimSpace(string(raw)))
	}
	var view CouncilDetail
	if err := json.Unmarshal(raw, &view); err != nil {
		return nil, err
	}
	if view.Book == "" {
		view.Book = book
	}
	view.Source = "book"
	view.ActionItems = ExtractActionItems(view.Transcript)
	return &view, nil
}

// FormatEntityState turns a novelist derived character state JSON object into prompt-ready prose
// for {{canon.state}} / {{canon.<id>.state}} in studio imggen.
func FormatEntityState(state map[string]any) string {
	if len(state) == 0 {
		return ""
	}
	keys := make([]string, 0, len(state))
	for k := range state {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var parts []string
	for _, k := range keys {
		kl := strings.ToLower(k)
		if kl == "id" || kl == "character" || kl == "event" || kl == "at" {
			continue
		}
		v := formatStateValue(state[k])
		if v == "" {
			continue
		}
		parts = append(parts, fmt.Sprintf("%s: %s", k, v))
	}
	return strings.Join(parts, "; ")
}

func formatStateValue(v any) string {
	switch val := v.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(val)
	case bool:
		if val {
			return "yes"
		}
		return ""
	case float64:
		return fmt.Sprintf("%g", val)
	case []any:
		items := make([]string, 0, len(val))
		for _, el := range val {
			if s := formatStateValue(el); s != "" {
				items = append(items, s)
			}
		}
		return strings.Join(items, ", ")
	case map[string]any:
		// Handle novelist's {value, setBy/event} wrapper objects cleanly
		if inner, ok := val["value"]; ok {
			return formatStateValue(inner)
		}
		if inner, ok := val["Value"]; ok {
			return formatStateValue(inner)
		}
		if inner, ok := val["title"]; ok {
			return formatStateValue(inner)
		}
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		var sub []string
		for _, k := range keys {
			kl := strings.ToLower(k)
			if kl == "event" || kl == "setby" || kl == "since" || kl == "source" {
				continue
			}
			if s := formatStateValue(val[k]); s != "" {
				sub = append(sub, k+"="+s)
			}
		}
		return strings.Join(sub, ", ")
	default:
		return strings.TrimSpace(fmt.Sprint(val))
	}
}

var (
	reHeading      = regexp.MustCompile(`^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$`)
	reListItem     = regexp.MustCompile(`^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$`)
	reBoldPrefix   = regexp.MustCompile(`^\*\*([^*]{2,120})\*\*[:.\s—-]*(.*)$`)
	reInlineMarkup = regexp.MustCompile("[*_`]+")
)

// ExtractActionItems parses actionable bullet/numbered items from the Shepherd Decision section
// of a council transcript.md so Studio can promote them into PM tasks with one click.
func ExtractActionItems(transcript string) []ActionItem {
	norm := strings.ReplaceAll(transcript, "\r\n", "\n")
	lines := strings.Split(norm, "\n")

	inShepherd := false
	shepherdLevel := 0
	currentSub := ""
	var items []ActionItem
	seen := map[string]bool{}

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if m := reHeading.FindStringSubmatch(trimmed); m != nil {
			lvl := len(m[1])
			title := strings.TrimSpace(m[2])
			lower := strings.ToLower(title)
			if strings.Contains(lower, "shepherd") || strings.Contains(lower, "decision") || strings.Contains(lower, "synthesis") {
				inShepherd = true
				shepherdLevel = lvl
				currentSub = title
				continue
			}
			if inShepherd {
				if lvl <= shepherdLevel {
					inShepherd = false
					currentSub = ""
				} else {
					currentSub = title
				}
			}
			continue
		}
		if !inShepherd {
			continue
		}
		// Prefer items inside actionable subsections if headings exist, or any list item under Shepherd
		lm := reListItem.FindStringSubmatch(line)
		if lm == nil {
			continue
		}
		rawItem := strings.TrimSpace(lm[1])
		if len(rawItem) < 8 {
			continue
		}
		title := rawItem
		desc := ""
		if bm := reBoldPrefix.FindStringSubmatch(rawItem); bm != nil {
			title = strings.TrimSpace(bm[1])
			desc = strings.TrimSpace(bm[2])
		} else if idx := strings.Index(rawItem, ": "); idx > 6 && idx < 95 {
			title = strings.TrimSpace(rawItem[:idx])
			desc = strings.TrimSpace(rawItem[idx+2:])
		} else if len(rawItem) > 100 {
			title = strings.TrimSpace(rawItem[:97]) + "…"
			desc = rawItem
		}
		title = strings.TrimSpace(reInlineMarkup.ReplaceAllString(title, ""))
		if title == "" {
			continue
		}
		key := strings.ToLower(title)
		if seen[key] {
			continue
		}
		seen[key] = true
		items = append(items, ActionItem{
			Index:       len(items) + 1,
			Title:       title,
			Description: desc,
			Section:     currentSub,
		})
		if len(items) >= 24 {
			break
		}
	}
	return items
}
