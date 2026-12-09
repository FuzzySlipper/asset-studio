package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func conceptAPIBase(hubURL, project string) string {
	base := strings.TrimRight(hubURL, "/")
	if strings.TrimSpace(project) != "" {
		return base + "/api/v1/p/" + url.PathEscape(strings.TrimSpace(project))
	}
	return base + "/api/v1"
}

func runConcept(args []string) error {
	const usage = "usage: studio concept <list|upload|add|approve|unapprove|approved> [args...] [--project ID] [--hub URL] [--json]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	switch sub {
	case "list":
		return runConceptList(args[1:])
	case "upload":
		return runConceptUpload(args[1:])
	case "add":
		return runConceptAdd(args[1:])
	case "approve":
		return runConceptApprove(args[1:])
	case "unapprove":
		return runConceptUnapprove(args[1:])
	case "approved":
		return runConceptApproved(args[1:])
	default:
		return fmt.Errorf("unknown concept subcommand %q (expected list|upload|add|approve|unapprove|approved)", sub)
	}
}

func conceptHTTPJSON(method, endpoint string, body any, out any) error {
	var rdr io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rdr = bytes.NewReader(raw)
	}
	req, err := http.NewRequest(method, endpoint, rdr)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := &http.Client{Timeout: 60 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("hub returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	if out != nil {
		return json.Unmarshal(raw, out)
	}
	return nil
}

func runConceptList(args []string) error {
	fs := flag.NewFlagSet("concept list", flag.ExitOnError)
	hubURL := fs.String("hub", defaultHubURL(), "Asset Studio Hub URL")
	project := fs.String("project", os.Getenv("ASSET_STUDIO_PROJECT"), "Project ID (e.g. rusty-dagger)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, pos := splitFlagsAndPositionals(args, map[string]bool{
		"--hub": true, "-hub": true, "--project": true, "-project": true,
	})
	_ = fs.Parse(flagArgs)
	pos = append(pos, fs.Args()...)

	subject := ""
	if len(pos) > 0 {
		subject = pos[0]
	}
	endpoint := conceptAPIBase(*hubURL, *project) + "/concepts"
	if subject != "" {
		endpoint += "?subject=" + url.QueryEscape(subject)
	}
	var res map[string]any
	if err := conceptHTTPJSON(http.MethodGet, endpoint, nil, &res); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(res)
	}
	cands, _ := res["candidates"].([]any)
	apps, _ := res["approvals"].([]any)
	fmt.Printf("Concept subject=%q: %d candidate(s), %d approval(s)\n", subject, len(cands), len(apps))
	for _, a := range apps {
		m, _ := a.(map[string]any)
		fmt.Printf("  approved %-6s -> candidate #%v (%s)\n", m["view"], m["candidateId"], m["approvedAt"])
	}
	for _, c := range cands {
		m, _ := c.(map[string]any)
		fmt.Printf("  #%-4v %-18s %-24s %s\n", m["id"], m["batch"], m["name"], m["file"])
	}
	return nil
}

func runConceptUpload(args []string) error {
	fs := flag.NewFlagSet("concept upload", flag.ExitOnError)
	hubURL := fs.String("hub", defaultHubURL(), "Asset Studio Hub URL")
	project := fs.String("project", os.Getenv("ASSET_STUDIO_PROJECT"), "Project ID")
	batch := fs.String("batch", "agent-"+time.Now().UTC().Format("2006-01-02"), "Batch name")
	name := fs.String("name", "", "Candidate name (defaults to filename stem)")
	prompt := fs.String("prompt", "", "Generation prompt (auto-read from ComfyUI PNG if omitted)")
	seed := fs.String("seed", "", "Generation seed (auto-read from ComfyUI PNG if omitted)")
	model := fs.String("model", "", "Model name (auto-read from ComfyUI PNG if omitted)")
	approve := fs.String("approve", "", "Comma-separated views to approve immediately (front,left,right,back)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, pos := splitFlagsAndPositionals(args, map[string]bool{
		"--hub": true, "-hub": true, "--project": true, "-project": true,
		"--batch": true, "-batch": true, "--name": true, "-name": true,
		"--prompt": true, "-prompt": true, "--seed": true, "-seed": true,
		"--model": true, "-model": true, "--approve": true, "-approve": true,
	})
	_ = fs.Parse(flagArgs)
	pos = append(pos, fs.Args()...)
	if len(pos) < 2 {
		return fmt.Errorf("usage: studio concept upload <subject> <image.png> [--batch NAME] [--approve front] [--project ID]")
	}
	subject := pos[0]
	imgPath := pos[1]
	rawBytes, err := os.ReadFile(imgPath)
	if err != nil {
		return err
	}
	comfy := extractComfyPNGDefaults(rawBytes)
	finalPrompt := strings.TrimSpace(*prompt)
	if finalPrompt == "" {
		finalPrompt = comfy["prompt"]
	}
	if finalPrompt == "" {
		finalPrompt = fmt.Sprintf("Uploaded via studio concept (%s)", filepath.Base(imgPath))
	}
	details := map[string]any{"prompt": finalPrompt}
	finalSeed := strings.TrimSpace(*seed)
	if finalSeed == "" {
		finalSeed = comfy["seed"]
	}
	if finalSeed != "" && finalSeed != "null" {
		details["seed"] = finalSeed
	}
	finalModel := strings.TrimSpace(*model)
	if finalModel == "" {
		finalModel = comfy["model"]
	}
	if finalModel != "" {
		details["model"] = finalModel
	}
	candName := strings.TrimSpace(*name)
	if candName == "" {
		candName = strings.TrimSuffix(filepath.Base(imgPath), filepath.Ext(imgPath))
	}
	payload := map[string]any{
		"subject":     subject,
		"batch":       *batch,
		"name":        candName,
		"ext":         filepath.Ext(imgPath),
		"imageBase64": base64.StdEncoding.EncodeToString(rawBytes),
		"details":     details,
	}
	if strings.TrimSpace(*approve) != "" {
		var views []string
		for _, v := range strings.Split(*approve, ",") {
			if tv := strings.TrimSpace(v); tv != "" {
				views = append(views, tv)
			}
		}
		if len(views) > 0 {
			payload["approve"] = views
		}
	}
	var out map[string]any
	if err := conceptHTTPJSON(http.MethodPost, conceptAPIBase(*hubURL, *project)+"/concepts", payload, &out); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(out)
	}
	fmt.Printf("Uploaded %s/%s (#%v)\n", subject, candName, out["id"])
	return nil
}

func runConceptAdd(args []string) error {
	fs := flag.NewFlagSet("concept add", flag.ExitOnError)
	hubURL := fs.String("hub", defaultHubURL(), "Asset Studio Hub URL")
	project := fs.String("project", os.Getenv("ASSET_STUDIO_PROJECT"), "Project ID")
	defaultApprove := fs.String("approve", "", "Approve a single-candidate manifest for this view")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, pos := splitFlagsAndPositionals(args, map[string]bool{
		"--hub": true, "-hub": true, "--project": true, "-project": true, "--approve": true, "-approve": true,
	})
	_ = fs.Parse(flagArgs)
	pos = append(pos, fs.Args()...)
	if len(pos) < 2 {
		return fmt.Errorf("usage: studio concept add <subject> <manifest.json> [--approve VIEW] [--project ID]")
	}
	subject := pos[0]
	manifestPath := pos[1]
	raw, err := os.ReadFile(manifestPath)
	if err != nil {
		return err
	}
	var mf struct {
		Batch      string           `json:"batch"`
		Defaults   map[string]any   `json:"defaults"`
		Candidates []map[string]any `json:"candidates"`
	}
	if err := json.Unmarshal(raw, &mf); err != nil {
		return err
	}
	if len(mf.Candidates) == 0 {
		return fmt.Errorf("manifest has no candidates")
	}
	var results []map[string]any
	for _, c := range mf.Candidates {
		imgRel, _ := c["image"].(string)
		imgPath := filepath.Join(filepath.Dir(manifestPath), imgRel)
		imgBytes, err := os.ReadFile(imgPath)
		if err != nil {
			return err
		}
		details := map[string]any{}
		for k, v := range mf.Defaults {
			details[k] = v
		}
		for k, v := range c {
			if k != "image" && k != "name" && k != "approve" {
				details[k] = v
			}
		}
		candName, _ := c["name"].(string)
		if candName == "" {
			candName = strings.TrimSuffix(filepath.Base(imgPath), filepath.Ext(imgPath))
		}
		payload := map[string]any{
			"subject":     subject,
			"batch":       mf.Batch,
			"name":        candName,
			"ext":         filepath.Ext(imgPath),
			"imageBase64": base64.StdEncoding.EncodeToString(imgBytes),
			"details":     details,
		}
		if app, ok := c["approve"]; ok && app != nil {
			payload["approve"] = app
		} else if *defaultApprove != "" {
			payload["approve"] = *defaultApprove
		}
		var row map[string]any
		if err := conceptHTTPJSON(http.MethodPost, conceptAPIBase(*hubURL, *project)+"/concepts", payload, &row); err != nil {
			return err
		}
		results = append(results, row)
	}
	if *asJSON {
		return writeJSON(map[string]any{"ok": true, "uploaded": results})
	}
	fmt.Printf("Uploaded %d concept candidate(s) for %s\n", len(results), subject)
	return nil
}

func runConceptApprove(args []string) error {
	fs := flag.NewFlagSet("concept approve", flag.ExitOnError)
	hubURL := fs.String("hub", defaultHubURL(), "Asset Studio Hub URL")
	project := fs.String("project", os.Getenv("ASSET_STUDIO_PROJECT"), "Project ID")
	view := fs.String("view", "front", "View slot (front|left|right|back)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, pos := splitFlagsAndPositionals(args, map[string]bool{
		"--hub": true, "-hub": true, "--project": true, "-project": true, "--view": true, "-view": true,
	})
	_ = fs.Parse(flagArgs)
	pos = append(pos, fs.Args()...)
	if len(pos) < 2 {
		return fmt.Errorf("usage: studio concept approve <subject> <candidate-id-or-name> [--view front] [--project ID]")
	}
	subject, ref := pos[0], pos[1]
	candID, err := strconv.ParseInt(ref, 10, 64)
	if err != nil {
		// Resolve by candidate name or batch/name
		var listed struct {
			Candidates []struct {
				ID    int64  `json:"id"`
				Batch string `json:"batch"`
				Name  string `json:"name"`
			} `json:"candidates"`
		}
		if lErr := conceptHTTPJSON(http.MethodGet, conceptAPIBase(*hubURL, *project)+"/concepts?subject="+url.QueryEscape(subject), nil, &listed); lErr != nil {
			return lErr
		}
		var matches []int64
		for _, c := range listed.Candidates {
			if c.Name == ref || c.Batch+"/"+c.Name == ref {
				matches = append(matches, c.ID)
			}
		}
		if len(matches) != 1 {
			return fmt.Errorf("candidate %q matched %d entries for %s (pass numeric candidate ID)", ref, len(matches), subject)
		}
		candID = matches[0]
	}
	var out map[string]any
	if err := conceptHTTPJSON(http.MethodPost, conceptAPIBase(*hubURL, *project)+"/concepts/approve", map[string]any{
		"subject":     subject,
		"view":        *view,
		"candidateId": candID,
	}, &out); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(out)
	}
	fmt.Printf("Approved %s [%s] -> candidate #%d\n", subject, *view, candID)
	return nil
}

func runConceptUnapprove(args []string) error {
	fs := flag.NewFlagSet("concept unapprove", flag.ExitOnError)
	hubURL := fs.String("hub", defaultHubURL(), "Asset Studio Hub URL")
	project := fs.String("project", os.Getenv("ASSET_STUDIO_PROJECT"), "Project ID")
	view := fs.String("view", "", "View slot to clear (front|left|right|back)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, pos := splitFlagsAndPositionals(args, map[string]bool{
		"--hub": true, "-hub": true, "--project": true, "-project": true, "--view": true, "-view": true,
	})
	_ = fs.Parse(flagArgs)
	pos = append(pos, fs.Args()...)
	if len(pos) < 1 || strings.TrimSpace(*view) == "" {
		return fmt.Errorf("usage: studio concept unapprove <subject> --view <front|left|right|back> [--project ID]")
	}
	var out map[string]any
	if err := conceptHTTPJSON(http.MethodPost, conceptAPIBase(*hubURL, *project)+"/concepts/unapprove", map[string]any{
		"subject": pos[0],
		"view":    *view,
	}, &out); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(out)
	}
	fmt.Printf("Cleared approval for %s [%s]\n", pos[0], *view)
	return nil
}

func runConceptApproved(args []string) error {
	fs := flag.NewFlagSet("concept approved", flag.ExitOnError)
	hubURL := fs.String("hub", defaultHubURL(), "Asset Studio Hub URL")
	project := fs.String("project", os.Getenv("ASSET_STUDIO_PROJECT"), "Project ID")
	view := fs.String("view", "front", "View slot (front|left|right|back)")
	outImg := fs.String("image", "", "Optional path to save the approved image")
	flagArgs, pos := splitFlagsAndPositionals(args, map[string]bool{
		"--hub": true, "-hub": true, "--project": true, "-project": true,
		"--view": true, "-view": true, "--image": true, "-image": true,
	})
	_ = fs.Parse(flagArgs)
	pos = append(pos, fs.Args()...)
	if len(pos) < 1 {
		return fmt.Errorf("usage: studio concept approved <subject> [--view front] [--image OUT.png] [--project ID]")
	}
	subject := pos[0]
	apiBase := conceptAPIBase(*hubURL, *project)
	var listed struct {
		Candidates []struct {
			ID        int64          `json:"id"`
			Subject   string         `json:"subject"`
			Batch     string         `json:"batch"`
			Name      string         `json:"name"`
			File      string         `json:"file"`
			SHA256    string         `json:"sha256"`
			Details   map[string]any `json:"details"`
			CreatedAt string         `json:"createdAt"`
		} `json:"candidates"`
		Approvals []struct {
			Subject     string `json:"subject"`
			View        string `json:"view"`
			CandidateID int64  `json:"candidateId"`
			ApprovedAt  string `json:"approvedAt"`
		} `json:"approvals"`
	}
	if err := conceptHTTPJSON(http.MethodGet, apiBase+"/concepts?subject="+url.QueryEscape(subject), nil, &listed); err != nil {
		return err
	}
	var candID int64
	approvedAt := ""
	for _, a := range listed.Approvals {
		if a.View == *view {
			candID = a.CandidateID
			approvedAt = a.ApprovedAt
			break
		}
	}
	if candID == 0 {
		return fmt.Errorf("%s has no approved %s concept", subject, *view)
	}
	for _, c := range listed.Candidates {
		if c.ID != candID {
			continue
		}
		imgURL := apiBase + "/concept-images/" + url.PathEscape(c.File)
		if *outImg != "" {
			resp, err := http.Get(imgURL)
			if err != nil {
				return err
			}
			raw, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr != nil {
				return readErr
			}
			if resp.StatusCode < 200 || resp.StatusCode >= 300 {
				return fmt.Errorf("download %s: HTTP %d", imgURL, resp.StatusCode)
			}
			if err := os.MkdirAll(filepath.Dir(*outImg), 0o755); err != nil {
				return err
			}
			if err := os.WriteFile(*outImg, raw, 0o644); err != nil {
				return err
			}
		}
		return writeJSON(map[string]any{
			"id":         c.ID,
			"subject":    c.Subject,
			"view":       *view,
			"batch":      c.Batch,
			"name":       c.Name,
			"file":       c.File,
			"sha256":     c.SHA256,
			"url":        imgURL,
			"details":    c.Details,
			"approvedAt": approvedAt,
		})
	}
	return fmt.Errorf("approved candidate #%d not found for %s", candID, subject)
}

func extractComfyPNGDefaults(data []byte) map[string]string {
	out := map[string]string{}
	if len(data) < 8 || !bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		return out
	}
	pos := 8
	var rawPrompt string
	for pos+12 <= len(data) {
		length := int(binary.BigEndian.Uint32(data[pos : pos+4]))
		ctype := string(data[pos+4 : pos+8])
		if pos+12+length > len(data) {
			break
		}
		chunk := data[pos+8 : pos+8+length]
		if ctype == "tEXt" && bytes.HasPrefix(chunk, []byte("prompt\x00")) {
			rawPrompt = string(chunk[len("prompt\x00"):])
			break
		}
		pos += 12 + length
	}
	if rawPrompt == "" {
		return out
	}
	var graph map[string]any
	if err := json.Unmarshal([]byte(rawPrompt), &graph); err != nil {
		return out
	}
	for _, rawNode := range graph {
		node, ok := rawNode.(map[string]any)
		if !ok {
			continue
		}
		ct, _ := node["class_type"].(string)
		inp, _ := node["inputs"].(map[string]any)
		if inp == nil {
			continue
		}
		if out["model"] == "" {
			for _, k := range []string{"unet_name", "ckpt_name", "model_name"} {
				if v, ok := inp[k].(string); ok && strings.TrimSpace(v) != "" {
					out["model"] = strings.TrimSpace(v)
					break
				}
			}
		}
		if out["seed"] == "" {
			for _, k := range []string{"seed", "noise_seed"} {
				if v, exists := inp[k]; exists && v != nil {
					if _, isBool := v.(bool); !isBool {
						out["seed"] = fmt.Sprint(v)
						break
					}
				}
			}
		}
		if out["prompt"] == "" && (strings.Contains(ct, "TextEncode") || strings.Contains(ct, "Conditioning")) {
			for _, k := range []string{"prompt", "text", "t5xxl", "clip_l"} {
				if v, ok := inp[k].(string); ok && strings.TrimSpace(v) != "" {
					out["prompt"] = strings.TrimSpace(v)
					break
				}
			}
		}
	}
	return out
}
