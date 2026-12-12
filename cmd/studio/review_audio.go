package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/audioreview"
)

func isLoopbackURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	h := strings.ToLower(u.Hostname())
	return h == "127.0.0.1" || h == "localhost" || h == "::1"
}

func runReviewAudio(args []string) error {
	fs := flag.NewFlagSet("review audio", flag.ExitOnError)
	reqFile := fs.String("request", "", "JSON listening-room request file (or '-' for stdin)")
	hubURL := fs.String("hub", defaultHubURL(), "Asset Studio Hub URL")
	project := fs.String("project", "", "Optional project ID (e.g. rusty-wandering)")
	title := fs.String("title", "", "Listening room / review batch title")
	desc := fs.String("description", "", "Optional review description")
	note := fs.String("note", "", "Alias for --description")
	question := fs.String("question", "", "Question for the comparison group")
	originStr := fs.String("origin", "", "Song-clock origin for single-group takes (seconds or m:ss.s, default 0)")
	loopStr := fs.String("loop", "", "Initial loop range (start..end, e.g. 1:44..1:56)")
	levels := fs.String("levels", "preserve", "Loudness mode: preserve (default) or match")
	dryRun := fs.Bool("dry-run", false, "Analyze audio and print resolved plan without publishing")
	noTranscode := fs.Bool("no-transcode", false, "Upload lossless audio as-is instead of auto-transcoding to MP3")
	asJSON := fs.Bool("json", false, "Emit one JSON object on stdout")

	var takeFlags multiStringFlag
	var markFlags multiStringFlag
	fs.Var(&takeFlags, "take", "Audio take as id=file (repeatable, preserves order)")
	fs.Var(&markFlags, "mark", "Section jump marker as time=label (repeatable)")

	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected positional arguments: %v (use --take id=path)", fs.Args())
	}

	var req audioreview.RequestSpec
	baseDir, _ := os.Getwd()

	if strings.TrimSpace(*reqFile) != "" {
		var raw []byte
		var err error
		if strings.TrimSpace(*reqFile) == "-" {
			raw, err = io.ReadAll(os.Stdin)
			if err != nil {
				return fmt.Errorf("read --request stdin: %w", err)
			}
		} else {
			absReq, absErr := filepath.Abs(*reqFile)
			if absErr != nil {
				return fmt.Errorf("resolve --request %s: %w", *reqFile, absErr)
			}
			raw, err = os.ReadFile(absReq)
			if err != nil {
				return fmt.Errorf("read --request %s: %w", *reqFile, err)
			}
			baseDir = filepath.Dir(absReq)
		}
		if err := json.Unmarshal(raw, &req); err != nil {
			return fmt.Errorf("parse --request JSON: %w", err)
		}
		if len(takeFlags) > 0 {
			return fmt.Errorf("cannot combine --request with --take flags; define takes inside the request JSON")
		}
	} else {
		if len(takeFlags) == 0 {
			return fmt.Errorf("at least one --take id=file (or --request file.json) is required")
		}
		g := audioreview.GroupSpec{
			ID:       "main",
			Title:    strings.TrimSpace(*title),
			Question: strings.TrimSpace(*question),
			Levels:   strings.TrimSpace(*levels),
		}
		if strings.TrimSpace(*originStr) != "" {
			origVal, err := audioreview.ParseTime(*originStr)
			if err != nil {
				return fmt.Errorf("invalid --origin %q: %w", *originStr, err)
			}
			fsVal := audioreview.FlexSeconds(origVal)
			g.Origin = &fsVal
		}
		if strings.TrimSpace(*loopStr) != "" {
			lp, err := audioreview.ParseLoop(*loopStr)
			if err != nil {
				return fmt.Errorf("invalid --loop %q: %w", *loopStr, err)
			}
			g.Loop = &lp
		}
		for _, rawMark := range markFlags {
			k, v, ok := audioreview.SplitFirstKV(rawMark)
			if !ok {
				return fmt.Errorf("invalid --mark %q (expected time=label)", rawMark)
			}
			at, err := audioreview.ParseTime(k)
			if err != nil {
				return fmt.Errorf("invalid --mark time %q: %w", k, err)
			}
			g.Marks = append(g.Marks, audioreview.MarkSpec{
				At:    audioreview.FlexSeconds(at),
				Label: v,
			})
		}
		for _, rawTake := range takeFlags {
			k, v, ok := audioreview.SplitFirstKV(rawTake)
			if ok {
				g.Takes = append(g.Takes, audioreview.TakeSpec{
					ID:    k,
					Label: k,
					File:  v,
				})
			} else {
				g.Takes = append(g.Takes, audioreview.TakeSpec{
					File: rawTake,
				})
			}
		}
		req.Groups = []audioreview.GroupSpec{g}
	}

	if strings.TrimSpace(*title) != "" {
		req.Title = strings.TrimSpace(*title)
	}
	if strings.TrimSpace(*project) != "" {
		req.Project = strings.TrimSpace(*project)
	}
	if strings.TrimSpace(*desc) != "" {
		req.Description = strings.TrimSpace(*desc)
	} else if strings.TrimSpace(*note) != "" && req.Description == "" {
		req.Description = strings.TrimSpace(*note)
	}

	plan, err := audioreview.ResolvePlan(req, audioreview.ResolveOptions{
		BaseDir:     baseDir,
		NoTranscode: *noTranscode,
		ProgressW: func(format string, a ...any) {
			fmt.Fprintf(os.Stderr, "[studio review audio] "+format, a...)
		},
	})
	if err != nil {
		return err
	}
	defer plan.Cleanup()

	if *dryRun {
		wList := plan.Warnings
		if wList == nil {
			wList = []string{}
		}
		out := map[string]any{
			"ok":          true,
			"dryRun":      true,
			"title":       plan.Title,
			"project":     plan.Project,
			"description": plan.Description,
			"groups":      plan.Metadata.Groups,
			"uploadCount": len(plan.Uploads),
			"warnings":    wList,
		}
		if *asJSON {
			return writeJSON(out)
		}
		printAudioPlanHuman(plan, "", "", nil, plan.Warnings)
		return nil
	}

	// Stream multipart upload directly to the Hub without holding files in RAM.
	endpoint := strings.TrimRight(*hubURL, "/") + "/api/v1/review-batches"
	fmt.Fprintf(os.Stderr, "[studio review audio] uploading %d audio file(s) to %s...\n", len(plan.Uploads), endpoint)

	pr, pw := io.Pipe()
	mw := multipart.NewWriter(pw)
	metaPayload, err := json.Marshal(map[string]any{
		"audioReview": plan.Metadata,
	})
	if err != nil {
		return err
	}

	writeErrCh := make(chan error, 1)
	go func() {
		defer close(writeErrCh)
		var wErr error
		defer func() {
			if cErr := mw.Close(); cErr != nil && wErr == nil {
				wErr = cErr
			}
			_ = pw.CloseWithError(wErr)
			writeErrCh <- wErr
		}()

		if err := mw.WriteField("title", plan.Title); err != nil {
			wErr = err
			return
		}
		if plan.Project != "" {
			if err := mw.WriteField("project", plan.Project); err != nil {
				wErr = err
				return
			}
		}
		if plan.Description != "" {
			if err := mw.WriteField("description", plan.Description); err != nil {
				wErr = err
				return
			}
		}
		if err := mw.WriteField("kind", "batch"); err != nil {
			wErr = err
			return
		}
		if err := mw.WriteField("metadata", string(metaPayload)); err != nil {
			wErr = err
			return
		}

		for _, up := range plan.Uploads {
			f, err := os.Open(up.UploadPath)
			if err != nil {
				wErr = fmt.Errorf("open %s: %w", up.UploadPath, err)
				return
			}
			fw, err := mw.CreateFormFile("files", up.StoredName)
			if err != nil {
				_ = f.Close()
				wErr = err
				return
			}
			_, cpErr := io.Copy(fw, f)
			_ = f.Close()
			if cpErr != nil {
				wErr = fmt.Errorf("stream %s: %w", up.StoredName, cpErr)
				return
			}
		}
	}()

	httpReq, err := http.NewRequest(http.MethodPost, endpoint, pr)
	if err != nil {
		return err
	}
	httpReq.Header.Set("Content-Type", mw.FormDataContentType())

	client := &http.Client{Timeout: 10 * time.Minute}
	resp, err := client.Do(httpReq)
	if err != nil {
		return fmt.Errorf("POST %s: %w", endpoint, err)
	}
	defer resp.Body.Close()

	if wErr := <-writeErrCh; wErr != nil {
		return fmt.Errorf("multipart stream failed: %w", wErr)
	}

	respRaw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("hub returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respRaw)))
	}

	var hubResp struct {
		OK        bool              `json:"ok"`
		ID        string            `json:"id"`
		URL       string            `json:"url"`
		ListenURL string            `json:"listenUrl"`
		FeedURL   string            `json:"feedUrl"`
		GroupURLs map[string]string `json:"groupUrls"`
		Batch     map[string]any    `json:"batch"`
	}
	if err := json.Unmarshal(respRaw, &hubResp); err != nil {
		return fmt.Errorf("parse hub response: %w", err)
	}

	warnings := make([]string, 0, len(plan.Warnings)+1)
	warnings = append(warnings, plan.Warnings...)
	if isLoopbackURL(hubResp.URL) {
		warnings = append(warnings, "hub returned a loopback URL ("+hubResp.URL+"); start the Hub with --public-url or ASSET_STUDIO_PUBLIC_URL for LAN device access")
	}

	groupSummary := make([]map[string]any, 0, len(plan.Metadata.Groups))
	for _, g := range plan.Metadata.Groups {
		entry := map[string]any{
			"id":            g.ID,
			"title":         g.Title,
			"levels":        g.Levels,
			"origin":        g.Origin,
			"loop":          g.Loop,
			"commonRange":   g.CommonRange,
			"playableRange": g.PlayableRange,
			"takes":         g.Takes,
		}
		if u := hubResp.GroupURLs[g.ID]; u != "" {
			entry["url"] = u
		}
		if len(g.Warnings) > 0 {
			entry["warnings"] = g.Warnings
		}
		groupSummary = append(groupSummary, entry)
	}

	receipt := map[string]any{
		"ok":        true,
		"id":        hubResp.ID,
		"url":       hubResp.URL,
		"listenUrl": hubResp.ListenURL,
		"feedUrl":   hubResp.FeedURL,
		"groupUrls": hubResp.GroupURLs,
		"groups":    groupSummary,
		"warnings":  warnings,
	}

	if *asJSON {
		return writeJSON(receipt)
	}
	printAudioPlanHuman(plan, hubResp.ID, hubResp.URL, hubResp.GroupURLs, warnings)
	return nil
}

func printAudioPlanHuman(plan *audioreview.Plan, id, listenURL string, groupURLs map[string]string, warnings []string) {
	if id != "" {
		fmt.Printf("%s  %s\n%s\n", id, plan.Title, listenURL)
	} else {
		fmt.Printf("[dry-run] %s (%d upload(s))\n", plan.Title, len(plan.Uploads))
	}
	for _, g := range plan.Metadata.Groups {
		fmt.Printf("\nGroup %s: %s  [levels=%s, origin=%s]\n", g.ID, g.Title, g.Levels, audioreview.FormatTime(g.Origin))
		if u := groupURLs[g.ID]; u != "" {
			fmt.Printf("  url: %s\n", u)
		}
		if g.CommonRange != nil {
			fmt.Printf("  common: %s..%s\n", audioreview.FormatTime(g.CommonRange.Start), audioreview.FormatTime(g.CommonRange.End))
		}
		if g.Loop != nil {
			fmt.Printf("  loop: %s..%s\n", audioreview.FormatTime(g.Loop.Start), audioreview.FormatTime(g.Loop.End))
		}
		for _, tk := range g.Takes {
			extra := ""
			if tk.Transcoded {
				extra += " [wav->mp3]"
			}
			if tk.LUFS != nil {
				extra += fmt.Sprintf(" lufs=%.1f", *tk.LUFS)
			}
			fmt.Printf("  - %-16s %-26s dur=%6.2fs  gain=%+.2fdB%s\n", tk.ID, tk.File, tk.Duration, tk.GainDB, extra)
		}
	}
	if len(warnings) > 0 {
		fmt.Println("\nWarnings:")
		for _, w := range warnings {
			fmt.Printf("  ! %s\n", w)
		}
	}
}
