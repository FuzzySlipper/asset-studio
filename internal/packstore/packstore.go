package packstore

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// ErrReadOnly is returned when attempting to write inside a mount marked readonly=true.
var ErrReadOnly = errors.New("write refused: target path is inside a read-only mount")

// Validator validates a decoded JSON document before atomic commit.
type Validator func(doc any) error

// Store provides per-file locked, schema-validated, atomic canonical JSON persistence
// for git-tracked definition files (prefabs.json, attachments.json, fx.json, style.json, etc.).
type Store struct {
	rootDir          string
	readOnlyPrefixes []string

	mu    sync.Mutex
	locks map[string]*sync.Mutex
}

func New(rootDir string) *Store {
	abs, _ := filepath.Abs(rootDir)
	return &Store{
		rootDir: abs,
		locks:   make(map[string]*sync.Mutex),
	}
}

// SetReadOnlyPaths configures absolute directory prefixes inside rootDir that refuse all WriteJSON calls.
func (s *Store) SetReadOnlyPaths(paths []string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	cleaned := make([]string, 0, len(paths))
	for _, p := range paths {
		if strings.TrimSpace(p) == "" {
			continue
		}
		if abs, err := filepath.Abs(p); err == nil {
			cleaned = append(cleaned, filepath.Clean(abs))
		}
	}
	s.readOnlyPrefixes = cleaned
}

func (s *Store) isReadOnly(absPath string) bool {
	s.mu.Lock()
	prefixes := append([]string(nil), s.readOnlyPrefixes...)
	s.mu.Unlock()
	for _, ro := range prefixes {
		rel, err := filepath.Rel(ro, absPath)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

func (s *Store) lockFor(absPath string) *sync.Mutex {
	s.mu.Lock()
	defer s.mu.Unlock()
	m, ok := s.locks[absPath]
	if !ok {
		m = &sync.Mutex{}
		s.locks[absPath] = m
	}
	return m
}

func (s *Store) resolveConfined(relPath string) (string, error) {
	cleaned := filepath.Clean(relPath)
	full := cleaned
	if !filepath.IsAbs(full) {
		full = filepath.Join(s.rootDir, cleaned)
	}
	abs, err := filepath.Abs(full)
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(s.rootDir, abs)
	if err != nil || strings.HasPrefix(rel, "..") {
		return "", fmt.Errorf("path %q escapes root %s", relPath, s.rootDir)
	}
	return abs, nil
}

// ReadJSON reads and decodes a JSON file confined within rootDir.
func (s *Store) ReadJSON(relPath string, out any) error {
	abs, err := s.resolveConfined(relPath)
	if err != nil {
		return err
	}
	l := s.lockFor(abs)
	l.Lock()
	defer l.Unlock()

	raw, err := os.ReadFile(abs)
	if err != nil {
		return err
	}
	raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
	return json.Unmarshal(raw, out)
}

// WriteJSON validates (if validator != nil) and atomically writes canonical 2-space JSON with fsync.
func (s *Store) WriteJSON(relPath string, doc any, validate Validator) error {
	if validate != nil {
		if err := validate(doc); err != nil {
			return err
		}
	}
	abs, err := s.resolveConfined(relPath)
	if err != nil {
		return err
	}
	if s.isReadOnly(abs) {
		return fmt.Errorf("%w: %s", ErrReadOnly, relPath)
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')

	l := s.lockFor(abs)
	l.Lock()
	defer l.Unlock()

	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(abs), ".as-pack-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, abs); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// ReadRaw reads a file confined within rootDir under its per-file lock.
func (s *Store) ReadRaw(relPath string) ([]byte, error) {
	abs, err := s.resolveConfined(relPath)
	if err != nil {
		return nil, err
	}
	l := s.lockFor(abs)
	l.Lock()
	defer l.Unlock()
	return os.ReadFile(abs)
}

// WriteRaw atomically writes raw bytes confined within rootDir with fsync + rename.
// When allowReadOnly is false, paths inside read-only mounts fail with ErrReadOnly.
// When allowReadOnly is true (reserved for explicitly allowlisted writable dataCollections),
// mount-level read-only guards are bypassed while root confinement is still enforced.
func (s *Store) WriteRaw(relPath string, data []byte, allowReadOnly bool) error {
	abs, err := s.resolveConfined(relPath)
	if err != nil {
		return err
	}
	if !allowReadOnly && s.isReadOnly(abs) {
		return fmt.Errorf("%w: %s", ErrReadOnly, relPath)
	}
	l := s.lockFor(abs)
	l.Lock()
	defer l.Unlock()

	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(abs), ".as-pack-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, abs); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// Remove deletes a file confined within rootDir and outside read-only mounts. One that is not there is no error.
func (s *Store) Remove(relPath string) error {
	abs, err := s.resolveConfined(relPath)
	if err != nil {
		return err
	}
	if s.isReadOnly(abs) {
		return fmt.Errorf("%w: %s", ErrReadOnly, relPath)
	}
	l := s.lockFor(abs)
	l.Lock()
	defer l.Unlock()
	if err := os.Remove(abs); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// IsReadOnlyPath reports whether relPath falls inside a configured read-only mount.
func (s *Store) IsReadOnlyPath(relPath string) bool {
	abs, err := s.resolveConfined(relPath)
	if err != nil {
		return true
	}
	return s.isReadOnly(abs)
}
