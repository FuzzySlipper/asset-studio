package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBuildStudioGuideAndMCPServer(t *testing.T) {
	tmp := t.TempDir()
	mustWrite := func(rel, content string) {
		t.Helper()
		full := filepath.Join(tmp, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	mustWrite("taxonomy.yml", "version: 1\ntopics:\n  - name: cast\n    description: Characters\n")
	mustWrite("wiki/cast/hero.md", "---\nid: hero\ntitle: Hero\ntype: character\ntopic: cast\nsummary: Main hero.\n---\n\n# Hero\n")

	// 1. Top-level index lists key domains (motion, voxel, wiki, imggen) and project summary
	idxText, _, err := buildStudioGuide("", "", tmp)
	if err != nil {
		t.Fatalf("buildStudioGuide index: %v", err)
	}
	for _, want := range []string{"**wiki**", "**motion**", "**voxel**", "**imggen**", "taxonomy.yml"} {
		if !strings.Contains(idxText, want) {
			t.Fatalf("expected %q in index guide:\n%s", want, idxText)
		}
	}

	// 2. Domain drill-down resolves alias ("animation" -> "motion") and includes wiki live taxonomy
	motionText, _, err := buildStudioGuide("animation", "", "")
	if err != nil {
		t.Fatalf("buildStudioGuide(animation): %v", err)
	}
	if !strings.Contains(motionText, "studio motion") {
		t.Fatalf("expected studio motion in motion guide:\n%s", motionText)
	}

	wikiText, _, err := buildStudioGuide("wiki", "", tmp)
	if err != nil {
		t.Fatalf("buildStudioGuide(wiki): %v", err)
	}
	if !strings.Contains(wikiText, "studio doc grep") || !strings.Contains(wikiText, "`cast` (1)") {
		t.Fatalf("expected wiki grep + live topic coverage:\n%s", wikiText)
	}

	// 3. End-to-end stdio MCP protocol (newline-delimited JSON-RPC)
	inputLines := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		fmt.Sprintf(`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"studio_guide","arguments":{"topic":"wiki","dir":%q}}}`, tmp),
		"",
	}, "\n")

	var out bytes.Buffer
	if err := serveStudioMCP(strings.NewReader(inputLines), &out); err != nil {
		t.Fatalf("serveStudioMCP: %v", err)
	}
	respLines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(respLines) != 3 {
		t.Fatalf("expected 3 JSON-RPC responses (init, tools/list, tools/call), got %d:\n%s", len(respLines), out.String())
	}

	var listResp struct {
		ID     int `json:"id"`
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(respLines[1]), &listResp); err != nil {
		t.Fatalf("unmarshal tools/list: %v", err)
	}
	if len(listResp.Result.Tools) != 1 || listResp.Result.Tools[0].Name != "studio_guide" {
		t.Fatalf("expected exactly 1 tool 'studio_guide', got %#v", listResp.Result.Tools)
	}

	var callResp struct {
		ID     int `json:"id"`
		Result struct {
			IsError bool `json:"isError"`
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(respLines[2]), &callResp); err != nil {
		t.Fatalf("unmarshal tools/call: %v", err)
	}
	if callResp.Result.IsError || len(callResp.Result.Content) != 1 || !strings.Contains(callResp.Result.Content[0].Text, "studio doc grep") {
		t.Fatalf("unexpected tools/call response: %#v", callResp)
	}

	// 4. Content-Length framed JSON-RPC compatibility
	reqBody := `{"jsonrpc":"2.0","id":9,"method":"ping"}`
	framedIn := fmt.Sprintf("Content-Length: %d\r\n\r\n%s", len(reqBody), reqBody)
	var framedOut bytes.Buffer
	if err := serveStudioMCP(strings.NewReader(framedIn), &framedOut); err != nil {
		t.Fatalf("serveStudioMCP framed: %v", err)
	}
	if !strings.HasPrefix(framedOut.String(), "Content-Length:") || !strings.Contains(framedOut.String(), `"id":9`) {
		t.Fatalf("unexpected framed response: %q", framedOut.String())
	}
}
