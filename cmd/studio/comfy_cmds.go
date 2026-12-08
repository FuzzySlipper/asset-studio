package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/providers/comfy"
)

type multiStringFlag []string

func (m *multiStringFlag) String() string { return strings.Join(*m, ",") }
func (m *multiStringFlag) Set(v string) error {
	*m = append(*m, v)
	return nil
}

func runComfy(args []string) error {
	const usage = "usage: studio comfy <run|health> [flags]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	switch sub {
	case "health":
		fs := flag.NewFlagSet("comfy health", flag.ExitOnError)
		host := fs.String("host", defaultComfyHost(), "ComfyUI base URL (e.g. http://192.168.1.20:8188)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(args[1:])
		c := comfy.NewClient(*host)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.BaseURL+"/system_stats", nil)
		if err == nil {
			var resp *http.Response
			resp, err = c.HTTPClient.Do(req)
			if err == nil {
				_ = resp.Body.Close()
				if resp.StatusCode >= 300 {
					err = fmt.Errorf("HTTP %d", resp.StatusCode)
				}
			}
		}
		if *asJSON {
			return writeJSON(map[string]any{"host": c.BaseURL, "ok": err == nil, "error": errString(err)})
		}
		if err != nil {
			return err
		}
		fmt.Printf("ComfyUI reachable: %s\n", c.BaseURL)
		return nil

	case "run":
		fs := flag.NewFlagSet("comfy run", flag.ExitOnError)
		host := fs.String("host", defaultComfyHost(), "ComfyUI base URL (e.g. http://192.168.1.20:8188)")
		workflow := fs.String("workflow", "", "Path to ComfyUI API prompt graph JSON")
		outDir := fs.String("out-dir", ".", "Output directory for downloaded images")
		outFile := fs.String("out", "", "Optional single output file path (saves first output image here)")
		timeoutSec := fs.Int("timeout", 600, "Max wait seconds")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		var uploads multiStringFlag
		fs.Var(&uploads, "upload", "Input image file to upload to ComfyUI before queueing (repeatable)")
		_ = fs.Parse(args[1:])

		if strings.TrimSpace(*workflow) == "" {
			return fmt.Errorf("--workflow <graph.json> is required")
		}
		raw, err := os.ReadFile(*workflow)
		if err != nil {
			return fmt.Errorf("read workflow %s: %w", *workflow, err)
		}
		var graph map[string]any
		if err := json.Unmarshal(raw, &graph); err != nil {
			return fmt.Errorf("parse workflow %s: %w", *workflow, err)
		}

		c := comfy.NewClient(*host)
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(*timeoutSec)*time.Second)
		defer cancel()

		uploaded := make([]string, 0, len(uploads))
		for _, up := range uploads {
			name, err := c.UploadImage(ctx, up, 3)
			if err != nil {
				return fmt.Errorf("upload %s: %w", up, err)
			}
			uploaded = append(uploaded, name)
		}

		promptID, err := c.QueuePrompt(ctx, graph)
		if err != nil {
			return err
		}
		outs, err := c.WaitForOutputs(ctx, promptID)
		if err != nil {
			return err
		}
		if len(outs) == 0 {
			return fmt.Errorf("prompt %s completed with no output images", promptID)
		}

		saved := make([]string, 0, len(outs))
		for idx, ref := range outs {
			target := filepath.Join(*outDir, ref.Filename)
			if idx == 0 && *outFile != "" {
				target = *outFile
			}
			if err := c.DownloadImage(ctx, ref, target); err != nil {
				return err
			}
			saved = append(saved, target)
			if idx == 0 && *outFile != "" {
				break
			}
		}
		if *asJSON {
			return writeJSON(map[string]any{
				"ok":        true,
				"host":      *host,
				"prompt_id": promptID,
				"uploaded":  uploaded,
				"outputs":   saved,
			})
		}
		for _, s := range saved {
			fmt.Println(s)
		}
		return nil

	default:
		return fmt.Errorf("unknown comfy subcommand %q (expected run|health)", sub)
	}
}

func defaultComfyHost() string {
	if v := strings.TrimSpace(os.Getenv("COMFY_URL")); v != "" {
		return v
	}
	return "http://192.168.1.20:8188"
}

func errString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}
