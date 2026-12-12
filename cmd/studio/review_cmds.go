package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/audioreview"
)

func defaultHubURL() string {
	for _, env := range []string{"ASSET_STUDIO_HUB_URL", "ASSET_STUDIO_URL"} {
		if v := strings.TrimSpace(os.Getenv(env)); v != "" {
			return strings.TrimRight(v, "/")
		}
	}
	return "http://127.0.0.1:7860"
}

func runReviewBatchCreate(args []string) error {
	fs := flag.NewFlagSet("review create", flag.ExitOnError)
	reqFile := fs.String("request", "", "JSON request file ({title, description, dir, files, project, mode})")
	hubURL := fs.String("hub", defaultHubURL(), "Asset Studio Hub URL")
	project := fs.String("project", "", "Optional project ID (e.g. rusty-dagger)")
	title := fs.String("title", "", "Review batch title")
	desc := fs.String("description", "", "Review batch description / known faults")
	dir := fs.String("dir", "", "Directory of media files to include")
	mode := fs.String("mode", "single", "Default compare mode (single|side_by_side|swipe)")
	kind := fs.String("kind", "batch", "Record kind (batch|feed)")

	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--request": true, "-request": true,
		"--hub": true, "-hub": true,
		"--project": true, "-project": true,
		"--title": true, "-title": true,
		"--description": true, "-description": true,
		"--dir": true, "-dir": true,
		"--mode": true, "-mode": true,
		"--kind": true, "-kind": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	payload := map[string]any{}
	if strings.TrimSpace(*reqFile) != "" {
		raw, err := os.ReadFile(*reqFile)
		if err != nil {
			return fmt.Errorf("read --request %s: %w", *reqFile, err)
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return fmt.Errorf("parse --request %s: %w", *reqFile, err)
		}
	}
	if *project != "" {
		payload["project"] = *project
	}
	if *title != "" {
		payload["title"] = *title
	}
	if *desc != "" {
		payload["description"] = *desc
	}
	if *dir != "" {
		absDir, _ := filepath.Abs(*dir)
		payload["dir"] = absDir
	} else if d, ok := payload["dir"].(string); ok && d != "" && !filepath.IsAbs(d) {
		if absDir, err := filepath.Abs(d); err == nil {
			payload["dir"] = absDir
		}
	}
	if *mode != "" && payload["mode"] == nil {
		payload["mode"] = *mode
	}
	if *kind != "" && payload["kind"] == nil {
		payload["kind"] = *kind
	}
	if len(posArgs) > 0 {
		absFiles := make([]string, 0, len(posArgs))
		for _, p := range posArgs {
			abs, _ := filepath.Abs(p)
			absFiles = append(absFiles, abs)
		}
		payload["files"] = absFiles
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	endpoint := strings.TrimRight(*hubURL, "/") + "/api/v1/review-batches"
	client := &http.Client{Timeout: 60 * time.Second}
	resp, err := client.Post(endpoint, "application/json", bytes.NewReader(bodyBytes))
	if err != nil {
		return fmt.Errorf("POST %s: %w", endpoint, err)
	}
	defer resp.Body.Close()
	respRaw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("hub returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respRaw)))
	}
	// Emit clean JSON receipt ({ok, id, url, batch}) matching `workbench review create --request`.
	var parsed any
	if json.Unmarshal(respRaw, &parsed) == nil {
		return writeJSON(parsed)
	}
	fmt.Println(string(respRaw))
	return nil
}

func runReviewBatchShow(args []string) error {
	fs := flag.NewFlagSet("review show", flag.ExitOnError)
	hubURL := fs.String("hub", defaultHubURL(), "Asset Studio Hub URL")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--hub": true, "-hub": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 1 {
		return fmt.Errorf("usage: studio review show <batch-id> [--hub URL] [--json]")
	}
	id := posArgs[0]
	endpoint := strings.TrimRight(*hubURL, "/") + "/api/v1/review-batches/" + url.PathEscape(id)
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Get(endpoint)
	if err != nil {
		return fmt.Errorf("GET %s: %w", endpoint, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("hub returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(parsed)
	}
	batch, _ := parsed["batch"].(map[string]any)
	fmt.Printf("%s  [%s]  %s\n%s\n", id, batch["status"], batch["title"], parsed["url"])
	if items, ok := batch["items"].([]any); ok {
		for _, rawIt := range items {
			it, _ := rawIt.(map[string]any)
			rating, _ := it["rating"].(string)
			if rating == "" {
				rating = "-"
			}
			note, _ := it["note"].(string)
			fmt.Printf("  %-32s %-7s %s\n", it["name"], rating, note)
		}
	}
	if notes, ok := batch["notes"].([]any); ok && len(notes) > 0 {
		fmt.Println("\nTimed Notes:")
		for _, rawN := range notes {
			n, _ := rawN.(map[string]any)
			tSec, _ := n["songTime"].(float64)
			grp, _ := n["groupId"].(string)
			tk, _ := n["takeId"].(string)
			txt, _ := n["text"].(string)
			replay, _ := n["replayUrl"].(string)
			loc := tk
			if grp != "" && tk != "" {
				loc = grp + "/" + tk
			} else if grp != "" {
				loc = grp
			}
			fmt.Printf("  [%s @ %s] %s\n", loc, audioreview.FormatTime(tSec), txt)
			if replay != "" {
				fmt.Printf("    -> %s\n", replay)
			}
		}
	}
	return nil
}

func runReviewBatchesList(args []string) error {
	fs := flag.NewFlagSet("review batches", flag.ExitOnError)
	hubURL := fs.String("hub", defaultHubURL(), "Asset Studio Hub URL")
	project := fs.String("project", "", "Filter by project ID")
	kind := fs.String("kind", "", "Filter by kind (batch|feed)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	q := url.Values{}
	if *project != "" {
		q.Set("project", *project)
	}
	if *kind != "" {
		q.Set("kind", *kind)
	}
	endpoint := strings.TrimRight(*hubURL, "/") + "/api/v1/review-batches"
	if enc := q.Encode(); enc != "" {
		endpoint += "?" + enc
	}
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Get(endpoint)
	if err != nil {
		return fmt.Errorf("GET %s: %w", endpoint, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("hub returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(parsed)
	}
	if list, ok := parsed["batches"].([]any); ok {
		for _, rawB := range list {
			b, _ := rawB.(map[string]any)
			fmt.Printf("%-26s %-10s %-14s %3v items  %s\n", b["id"], b["status"], b["project"], b["itemCount"], b["title"])
		}
	}
	return nil
}
