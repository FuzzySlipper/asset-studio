package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/embedsync"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

const version = "0.1.0-dev"

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}

	cmd := os.Args[1]
	args := os.Args[2:]

	var err error
	switch cmd {
	case "version", "--version", "-v":
		err = runVersion(args)
	case "export-embed":
		err = runExportEmbed(args)
	case "parahuman":
		err = runParahuman(args)
	case "help", "-h", "--help":
		printUsage()
		return
	default:
		fmt.Fprintf(os.Stderr, "unknown command %q\n\n", cmd)
		printUsage()
		os.Exit(2)
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "studio %s: %v\n", cmd, err)
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Println(`Asset Studio CLI

Usage:
  studio <command> [flags]

Commands:
  version        Print studio CLI version
  export-embed   Sync standalone zero-server Web Component bundles to a consumer directory
  parahuman      Run MPFB2 parametric human commands via the warm Node compute worker
                   (presets | inspect | export-vdtm)

Run "studio <command> --help" for command flags.`)
}

func runVersion(args []string) error {
	fs := flag.NewFlagSet("version", flag.ExitOnError)
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)
	if *asJSON {
		return writeJSON(map[string]any{"name": "asset-studio", "version": version})
	}
	fmt.Printf("asset-studio %s\n", version)
	return nil
}

func runParahuman(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: studio parahuman <presets|inspect|export-vdtm> [flags]")
	}
	sub := args[0]
	subArgs := args[1:]
	repoRoot := findRepoRoot()
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	switch sub {
	case "presets":
		fs := flag.NewFlagSet("parahuman presets", flag.ExitOnError)
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)
		var out map[string]any
		if err := worker.Call(ctx, "parahuman.presets", nil, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		if list, ok := out["presets"].([]any); ok {
			for _, item := range list {
				if m, ok := item.(map[string]any); ok {
					fmt.Printf("%-24s %-10s %s\n", m["id"], m["category"], m["name"])
				}
			}
		}
		return nil

	case "inspect":
		fs := flag.NewFlagSet("parahuman inspect", flag.ExitOnError)
		preset := fs.String("preset", "mpfb-wayfarer", "MPFB2 preset ID")
		quality := fs.String("quality", "low", "Mesh quality (low|medium|high)")
		surface := fs.String("surface", "styled", "Surface mode (stick|mannequin|blockout|styled)")
		pose := fs.String("pose", "portrait", "Pose preset name")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)

		var out map[string]any
		err := worker.Call(ctx, "parahuman.inspect", map[string]any{
			"preset":  *preset,
			"quality": *quality,
			"surface": *surface,
			"pose":    *pose,
		}, &out)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		fmt.Printf("Preset: %s (%s, %s)\n  Height: %vm | Bones: %v | Verts: %v | Tris: %v\n",
			*preset, *quality, *surface, out["heightM"], out["bones"], out["vertices"], out["triangles"])
		return nil

	case "export-vdtm":
		fs := flag.NewFlagSet("parahuman export-vdtm", flag.ExitOnError)
		preset := fs.String("preset", "mpfb-wayfarer", "MPFB2 preset ID")
		quality := fs.String("quality", "medium", "Mesh quality (low|medium)")
		surface := fs.String("surface", "styled", "Surface mode")
		pose := fs.String("pose", "portrait", "Pose preset name")
		outPath := fs.String("out", "", "Output proxy.glb path")
		partsOut := fs.String("parts-out", "", "Output parametric_parts.json path")
		mitten := fs.Bool("mitten-hands", false, "Collapse fingers into mitten shells")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)

		if *outPath == "" || *partsOut == "" {
			return fmt.Errorf("both --out and --parts-out are required")
		}
		var out map[string]any
		err := worker.Call(ctx, "parahuman.export_vdtm", map[string]any{
			"preset":      *preset,
			"quality":     *quality,
			"surface":     *surface,
			"pose":        *pose,
			"out":         *outPath,
			"partsOut":    *partsOut,
			"mittenHands": *mitten,
		}, &out)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		fmt.Printf("Exported VDTM proxy -> %s (%v bytes, %v tris, %v bones)\n",
			out["out"], out["glbBytes"], out["triangles"], out["bones"])
		return nil

	default:
		return fmt.Errorf("unknown parahuman subcommand %q (expected presets|inspect|export-vdtm)", sub)
	}
}

func runExportEmbed(args []string) error {
	fs := flag.NewFlagSet("export-embed", flag.ExitOnError)
	only := fs.String("only", "", "Comma-separated bundle IDs (e.g. vdtm,mesh,splat,media,character-editor,all)")
	sourceDir := fs.String("source", "", "Path to dist/embed (defaults to <repo>/dist/embed)")
	includeMaps := fs.Bool("maps", false, "Also copy .mjs.map sourcemaps")
	runBuild := fs.Bool("build", false, "Run pnpm build:embed before exporting")
	asJSON := fs.Bool("json", false, "Emit JSON output")

	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--only": true, "-only": true,
		"--source": true, "-source": true,
	})
	if err := fs.Parse(flagArgs); err != nil {
		return err
	}
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 1 {
		return fmt.Errorf("usage: studio export-embed <target-dir> [--only vdtm,mesh,splat,media,character-editor] [--build] [--json]")
	}
	targetDir := posArgs[0]

	repoRoot := findRepoRoot()
	src := *sourceDir
	if src == "" {
		src = filepath.Join(repoRoot, "dist", "embed")
	}

	if *runBuild {
		cmd := exec.Command("pnpm", "build:embed")
		cmd.Dir = repoRoot
		cmd.Stdout = os.Stderr
		cmd.Stderr = os.Stderr
		if err := cmd.Run(); err != nil {
			return fmt.Errorf("pnpm build:embed failed: %w", err)
		}
	}

	var onlyList []string
	if strings.TrimSpace(*only) != "" {
		onlyList = strings.Split(*only, ",")
	}

	res, err := embedsync.Export(embedsync.ExportOptions{
		SourceDir:   src,
		TargetDir:   targetDir,
		Only:        onlyList,
		IncludeMaps: *includeMaps,
	})
	if err != nil {
		return err
	}

	if *asJSON {
		return writeJSON(res)
	}
	fmt.Printf("Exported %d bundle(s) (%s) -> %s\n", len(res.Bundles), strings.Join(res.Bundles, ", "), res.TargetDir)
	for _, f := range res.Files {
		fmt.Printf("  %-32s %8.1f KB  %s\n", f.Name, float64(f.Bytes)/1024.0, f.SHA256[:12])
	}
	return nil
}

func splitFlagsAndPositionals(args []string, takesValue map[string]bool) ([]string, []string) {
	var flags, pos []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if strings.HasPrefix(a, "-") {
			flags = append(flags, a)
			if takesValue[a] && i+1 < len(args) {
				i++
				flags = append(flags, args[i])
			}
		} else {
			pos = append(pos, a)
		}
	}
	return flags, pos
}

func findRepoRoot() string {
	if wd, err := os.Getwd(); err == nil {
		cur := wd
		for {
			if _, statErr := os.Stat(filepath.Join(cur, "pnpm-workspace.yaml")); statErr == nil {
				return cur
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			cur = parent
		}
	}
	if exe, err := os.Executable(); err == nil {
		dir := filepath.Dir(exe)
		if filepath.Base(dir) == "bin" {
			return filepath.Dir(dir)
		}
	}
	return "."
}

func writeJSON(v any) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}
