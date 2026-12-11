package packstore

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// OrderedEntry is a single key/value pair inside an OrderedObject.
type OrderedEntry struct {
	Key   string
	Value any
}

// OrderedObject preserves JSON object key ordering across parse -> edit -> format cycles.
type OrderedObject struct {
	Entries []OrderedEntry
}

func NewOrderedObject() *OrderedObject {
	return &OrderedObject{Entries: make([]OrderedEntry, 0)}
}

func (o *OrderedObject) Get(key string) (any, bool) {
	if o == nil {
		return nil, false
	}
	for _, e := range o.Entries {
		if e.Key == key {
			return e.Value, true
		}
	}
	return nil, false
}

func (o *OrderedObject) Set(key string, val any) {
	for i := range o.Entries {
		if o.Entries[i].Key == key {
			o.Entries[i].Value = val
			return
		}
	}
	o.Entries = append(o.Entries, OrderedEntry{Key: key, Value: val})
}

func (o *OrderedObject) Delete(key string) bool {
	for i := range o.Entries {
		if o.Entries[i].Key == key {
			o.Entries = append(o.Entries[:i], o.Entries[i+1:]...)
			return true
		}
	}
	return false
}

func (o *OrderedObject) Keys() []string {
	out := make([]string, len(o.Entries))
	for i, e := range o.Entries {
		out[i] = e.Key
	}
	return out
}

// MarshalJSON encodes OrderedObject preserving exact key order without HTML escaping.
func (o *OrderedObject) MarshalJSON() ([]byte, error) {
	var buf bytes.Buffer
	if err := writeOrderedValue(&buf, o, "", 0); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// DetectJSONC returns true if raw contains // or /* comments outside JSON string literals.
func DetectJSONC(raw []byte) bool {
	inStr := false
	escaped := false
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if inStr {
			if escaped {
				escaped = false
				continue
			}
			if c == '\\' {
				escaped = true
				continue
			}
			if c == '"' {
				inStr = false
			}
			continue
		}
		if c == '"' {
			inStr = true
			continue
		}
		if c == '/' && i+1 < len(raw) {
			next := raw[i+1]
			if next == '/' || next == '*' {
				return true
			}
		}
	}
	return false
}

// DetectIndent inspects the first indented line in raw JSON and returns its indent unit
// (e.g. " ", "  ", "    ", "\t"). Defaults to "  ".
func DetectIndent(raw []byte) string {
	lines := bytes.Split(raw, []byte{'\n'})
	for _, line := range lines {
		line = bytes.TrimSuffix(line, []byte{'\r'})
		if len(line) == 0 {
			continue
		}
		if line[0] == '\t' {
			return "\t"
		}
		if line[0] == ' ' {
			n := 0
			for n < len(line) && line[n] == ' ' {
				n++
			}
			if n < len(line) && n > 0 && n <= 8 {
				return strings.Repeat(" ", n)
			}
		}
	}
	return "  "
}

// HasTrailingNewline reports whether raw ends with a newline byte.
func HasTrailingNewline(raw []byte) bool {
	return len(raw) > 0 && raw[len(raw)-1] == '\n'
}

// ParseOrderedJSON decodes standard JSON into *OrderedObject, []any, json.Number, string, bool, or nil,
// preserving exact object key order and exact numeric token representations.
func ParseOrderedJSON(raw []byte) (any, error) {
	trimmed := bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	val, err := decodeOrderedValue(dec)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, fmt.Errorf("unexpected trailing JSON token")
	}
	return val, nil
}

func decodeOrderedValue(dec *json.Decoder) (any, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	return decodeOrderedFromToken(dec, tok)
}

func decodeOrderedFromToken(dec *json.Decoder, tok json.Token) (any, error) {
	delim, ok := tok.(json.Delim)
	if !ok {
		return tok, nil
	}
	switch delim {
	case '{':
		obj := NewOrderedObject()
		for dec.More() {
			kTok, err := dec.Token()
			if err != nil {
				return nil, err
			}
			key, ok := kTok.(string)
			if !ok {
				return nil, fmt.Errorf("expected string key, got %T", kTok)
			}
			v, err := decodeOrderedValue(dec)
			if err != nil {
				return nil, err
			}
			obj.Set(key, v)
		}
		if _, err := dec.Token(); err != nil { // consume '}'
			return nil, err
		}
		return obj, nil
	case '[':
		arr := make([]any, 0)
		for dec.More() {
			v, err := decodeOrderedValue(dec)
			if err != nil {
				return nil, err
			}
			arr = append(arr, v)
		}
		if _, err := dec.Token(); err != nil { // consume ']'
			return nil, err
		}
		return arr, nil
	default:
		return nil, fmt.Errorf("unexpected delimiter %q", delim)
	}
}

// FormatOrderedJSON formats an ordered JSON tree preserving key order, exact numeric tokens,
// indent unit, and trailing newline without HTML-escaping characters like <, >, &.
func FormatOrderedJSON(v any, indent string, trailingNewline bool) ([]byte, error) {
	var buf bytes.Buffer
	if err := writeOrderedValue(&buf, v, indent, 0); err != nil {
		return nil, err
	}
	if trailingNewline {
		buf.WriteByte('\n')
	}
	return buf.Bytes(), nil
}

func writeJSONString(buf *bytes.Buffer, s string) error {
	var tmp bytes.Buffer
	enc := json.NewEncoder(&tmp)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		return err
	}
	b := bytes.TrimSuffix(tmp.Bytes(), []byte{'\n'})
	buf.Write(b)
	return nil
}

func writeIndent(buf *bytes.Buffer, indent string, depth int) {
	for i := 0; i < depth; i++ {
		buf.WriteString(indent)
	}
}

func writeOrderedValue(buf *bytes.Buffer, v any, indent string, depth int) error {
	switch val := v.(type) {
	case nil:
		buf.WriteString("null")
		return nil
	case bool:
		if val {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
		return nil
	case json.Number:
		buf.WriteString(val.String())
		return nil
	case string:
		return writeJSONString(buf, val)
	case *OrderedObject:
		if val == nil || len(val.Entries) == 0 {
			buf.WriteString("{}")
			return nil
		}
		buf.WriteByte('{')
		if indent != "" {
			buf.WriteByte('\n')
		}
		for i, e := range val.Entries {
			if indent != "" {
				writeIndent(buf, indent, depth+1)
			}
			if err := writeJSONString(buf, e.Key); err != nil {
				return err
			}
			if indent != "" {
				buf.WriteString(": ")
			} else {
				buf.WriteByte(':')
			}
			if err := writeOrderedValue(buf, e.Value, indent, depth+1); err != nil {
				return err
			}
			if i < len(val.Entries)-1 {
				buf.WriteByte(',')
			}
			if indent != "" {
				buf.WriteByte('\n')
			}
		}
		if indent != "" {
			writeIndent(buf, indent, depth)
		}
		buf.WriteByte('}')
		return nil
	case []any:
		if len(val) == 0 {
			buf.WriteString("[]")
			return nil
		}
		buf.WriteByte('[')
		if indent != "" {
			buf.WriteByte('\n')
		}
		for i, item := range val {
			if indent != "" {
				writeIndent(buf, indent, depth+1)
			}
			if err := writeOrderedValue(buf, item, indent, depth+1); err != nil {
				return err
			}
			if i < len(val)-1 {
				buf.WriteByte(',')
			}
			if indent != "" {
				buf.WriteByte('\n')
			}
		}
		if indent != "" {
			writeIndent(buf, indent, depth)
		}
		buf.WriteByte(']')
		return nil
	default:
		// Fallback for plain Go types (int, float64, map, etc.)
		var tmp bytes.Buffer
		enc := json.NewEncoder(&tmp)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(val); err != nil {
			return err
		}
		buf.Write(bytes.TrimSuffix(tmp.Bytes(), []byte{'\n'}))
		return nil
	}
}

// MergeOrderedUpdate merges an incoming parsed ordered JSON value onto an existing value,
// preserving existing key order for overlapping object keys and appending newly introduced keys.
func MergeOrderedUpdate(existing any, incoming any) any {
	exObj, exOK := existing.(*OrderedObject)
	inObj, inOK := incoming.(*OrderedObject)
	if !exOK || !inOK || exObj == nil || inObj == nil {
		return incoming
	}
	out := NewOrderedObject()
	seen := make(map[string]bool, len(exObj.Entries))
	for _, e := range exObj.Entries {
		if inVal, exists := inObj.Get(e.Key); exists {
			out.Set(e.Key, MergeOrderedUpdate(e.Value, inVal))
			seen[e.Key] = true
		}
	}
	for _, e := range inObj.Entries {
		if !seen[e.Key] {
			out.Set(e.Key, e.Value)
		}
	}
	return out
}

// ExtractDocHeader pulls top-level documentation strings ($comment, about, purpose) from an object.
func ExtractDocHeader(v any) map[string]string {
	obj, ok := v.(*OrderedObject)
	if !ok || obj == nil {
		return nil
	}
	out := map[string]string{}
	for _, key := range []string{"$comment", "about", "purpose"} {
		if val, exists := obj.Get(key); exists {
			if s, ok := val.(string); ok && strings.TrimSpace(s) != "" {
				out[key] = s
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// GetAtDotPath retrieves a nested value from an *OrderedObject using a dot-separated path.
// Empty path returns root itself.
func GetAtDotPath(root any, dotPath string) (any, bool) {
	p := strings.TrimSpace(dotPath)
	if p == "" {
		return root, true
	}
	cur := root
	for _, seg := range strings.Split(p, ".") {
		obj, ok := cur.(*OrderedObject)
		if !ok || obj == nil {
			return nil, false
		}
		next, exists := obj.Get(seg)
		if !exists {
			return nil, false
		}
		cur = next
	}
	return cur, true
}

// SetAtDotPath sets a nested value on an *OrderedObject using a dot-separated path.
// Empty path returns newVal as the new root.
func SetAtDotPath(root any, dotPath string, newVal any) (any, error) {
	p := strings.TrimSpace(dotPath)
	if p == "" {
		return newVal, nil
	}
	segs := strings.Split(p, ".")
	cur, ok := root.(*OrderedObject)
	if !ok || cur == nil {
		return nil, fmt.Errorf("cannot traverse path %q on non-object root", dotPath)
	}
	for i := 0; i < len(segs)-1; i++ {
		next, exists := cur.Get(segs[i])
		if !exists {
			child := NewOrderedObject()
			cur.Set(segs[i], child)
			cur = child
			continue
		}
		nextObj, ok := next.(*OrderedObject)
		if !ok || nextObj == nil {
			return nil, fmt.Errorf("path segment %q is not an object", segs[i])
		}
		cur = nextObj
	}
	cur.Set(segs[len(segs)-1], newVal)
	return root, nil
}
