package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"
)

func captureStdout(t *testing.T, fn func() error) (string, error) {
	t.Helper()
	orig := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	os.Stdout = w
	runErr := fn()
	_ = w.Close()
	os.Stdout = orig
	var buf bytes.Buffer
	_, _ = io.Copy(&buf, r)
	_ = r.Close()
	return buf.String(), runErr
}

func TestRunParacritterHelpAndUnknownSubcommand(t *testing.T) {
	out, err := captureStdout(t, func() error {
		return runParacritter([]string{"--help"})
	})
	if err != nil {
		t.Fatalf("expected nil err for --help, got: %v", err)
	}
	for _, want := range []string{"adapters", "adopt", "audit", "convert", "--fail-on-gait", "--to conformant"} {
		if !strings.Contains(out, want) {
			t.Errorf("help output missing %q", want)
		}
	}

	if err := runParacritter([]string{"no-such-subcommand"}); err == nil {
		t.Fatal("expected error for unknown paracritter subcommand")
	}
}

func TestRunParacritterAdaptersJSON(t *testing.T) {
	out, err := captureStdout(t, func() error {
		return runParacritter([]string{"adapters", "--json"})
	})
	if err != nil {
		t.Fatalf("paracritter adapters --json failed: %v", err)
	}
	var payload struct {
		Schema          string `json:"schema"`
		ContractVersion string `json:"contractVersion"`
		Adapters        []struct {
			ID           string `json:"id"`
			TargetFamily string `json:"targetFamily"`
		} `json:"adapters"`
	}
	if err := json.Unmarshal([]byte(out), &payload); err != nil {
		t.Fatalf("invalid JSON from adapters --json: %v\nraw: %s", err, out)
	}
	if payload.ContractVersion != "creature-v1" {
		t.Fatalf("expected contractVersion=creature-v1, got %q", payload.ContractVersion)
	}
	got := map[string]bool{}
	for _, a := range payload.Adapters {
		got[a.ID] = true
	}
	for _, req := range []string{
		"rusty-wandering-ungulate",
		"asset-pipeline-wolf",
		"rusty-dagger-horse",
		"mesh2motion-fox",
		"mesh2motion-horse",
		"mesh2motion-dragon",
	} {
		if !got[req] {
			t.Errorf("expected built-in adapter %q in adapters --json output", req)
		}
	}
}
