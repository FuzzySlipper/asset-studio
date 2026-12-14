package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/docs"
)

func loadDocsRepo(projectDir string) (*docs.Repo, error) {
	if strings.TrimSpace(projectDir) == "" {
		projectDir = "."
	}
	cfg, err := config.LoadProject(projectDir)
	if err != nil {
		absDir, absErr := filepath.Abs(projectDir)
		if absErr != nil {
			return nil, err
		}
		info, statErr := os.Stat(absDir)
		if statErr != nil || !info.IsDir() {
			return nil, err
		}
		cfg = &config.ProjectConfig{
			Schema:  config.ProjectSchema,
			Project: filepath.Base(absDir),
			Title:   filepath.Base(absDir),
			RootDir: absDir,
		}
	}
	return docs.NewRepo(cfg), nil
}

func runDoc(args []string) error {
	if len(args) == 0 {
		printDocUsage()
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls":
		return runDocList(rest)
	case "search":
		return runDocSearch(rest)
	case "get", "read", "show":
		return runDocGet(rest)
	case "create", "new":
		return runDocCreate(rest)
	case "meta", "tag":
		return runDocMeta(rest)
	case "help", "-h", "--help":
		printDocUsage()
		return nil
	default:
		return fmt.Errorf("unknown doc subcommand %q (expected list|search|get|create|meta)", sub)
	}
}

func printDocUsage() {
	fmt.Println(`Manage project Markdown docs and YAML frontmatter

Usage:
  studio doc list   [--dir .] [--type T] [--status S] [--tag TAG] [--folder DIR] [--pinned] [--json]
  studio doc search <query> [--dir .] [--type T] [--tag TAG] [--json]
  studio doc get    <path> [--dir .] [--json]
  studio doc create <path> [--dir .] [--title T] [--type T] [--status S] [--tags a,b] [--summary S] [--template T] [--pinned] [--body TEXT] [--json]
  studio doc meta   <path> [--dir .] [--title T] [--type T] [--status S] [--tags a,b] [--summary S] [--pinned true|false] [--json]`)
}

func runDocList(args []string) error {
	fs := flag.NewFlagSet("doc list", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	docType := fs.String("type", "", "Filter by doc type (spec|adr|art-direction|reference|note|playbook|...)")
	status := fs.String("status", "", "Filter by status (draft|active|superseded|archived)")
	tag := fs.String("tag", "", "Filter by tag")
	folder := fs.String("folder", "", "Filter by folder prefix")
	query := fs.String("q", "", "Optional search query")
	pinned := fs.Bool("pinned", false, "Only show pinned docs")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	repo, err := loadDocsRepo(*projectDir)
	if err != nil {
		return err
	}
	res, err := repo.List(docs.ListFilter{
		Query:      *query,
		Type:       *docType,
		Status:     *status,
		Tag:        *tag,
		Folder:     *folder,
		PinnedOnly: *pinned,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(res)
	}
	if len(res.Docs) == 0 {
		fmt.Println("No matching markdown docs found.")
		return nil
	}
	for _, d := range res.Docs {
		pin := " "
		if d.Pinned {
			pin = "*"
		}
		tags := ""
		if len(d.Tags) > 0 {
			tags = " [" + strings.Join(d.Tags, ", ") + "]"
		}
		fmt.Printf("%s %-38s %-13s %-10s %s%s\n", pin, d.Path, d.Type, d.Status, d.Title, tags)
	}
	fmt.Printf("\n%d shown (%d total)\n", len(res.Docs), res.Total)
	return nil
}

func runDocSearch(args []string) error {
	fs := flag.NewFlagSet("doc search", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	docType := fs.String("type", "", "Filter by doc type")
	tag := fs.String("tag", "", "Filter by tag")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true,
		"--type": true, "-type": true,
		"--tag": true, "-tag": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	q := strings.TrimSpace(strings.Join(posArgs, " "))
	if q == "" {
		return fmt.Errorf("search query is required")
	}
	repo, err := loadDocsRepo(*projectDir)
	if err != nil {
		return err
	}
	res, err := repo.List(docs.ListFilter{
		Query: q,
		Type:  *docType,
		Tag:   *tag,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(res)
	}
	if len(res.Docs) == 0 {
		fmt.Printf("No docs matched %q.\n", q)
		return nil
	}
	for _, d := range res.Docs {
		fmt.Printf("[%d] %s — %s (%s)\n", d.Score, d.Path, d.Title, d.Type)
		if d.Snippet != "" {
			fmt.Printf("    %s\n", d.Snippet)
		}
	}
	return nil
}

func runDocGet(args []string) error {
	fs := flag.NewFlagSet("doc get", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("document path is required")
	}
	repo, err := loadDocsRepo(*projectDir)
	if err != nil {
		return err
	}
	detail, err := repo.Get(posArgs[0])
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("%s (%s · %s)\n", detail.Title, detail.Type, detail.Status)
	if len(detail.Tags) > 0 {
		fmt.Printf("Tags: %s\n", strings.Join(detail.Tags, ", "))
	}
	if len(detail.Backlinks) > 0 {
		bl := make([]string, 0, len(detail.Backlinks))
		for _, b := range detail.Backlinks {
			bl = append(bl, b.Path)
		}
		fmt.Printf("Backlinks: %s\n", strings.Join(bl, ", "))
	}
	fmt.Println("---")
	fmt.Print(detail.Body)
	if !strings.HasSuffix(detail.Body, "\n") {
		fmt.Println()
	}
	return nil
}

func runDocCreate(args []string) error {
	fs := flag.NewFlagSet("doc create", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	title := fs.String("title", "", "Document title")
	docType := fs.String("type", "", "Document type (spec|adr|art-direction|reference|note|playbook)")
	status := fs.String("status", "draft", "Document status (draft|active|superseded|archived)")
	tagsCSV := fs.String("tags", "", "Comma-separated tags")
	summary := fs.String("summary", "", "One-line summary")
	tpl := fs.String("template", "", "Template ID (note|spec|adr|art-direction|reference|playbook)")
	body := fs.String("body", "", "Optional initial markdown body")
	pinned := fs.Bool("pinned", false, "Pin doc to Project Overview")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true,
		"--title": true, "-title": true,
		"--type": true, "-type": true,
		"--status": true, "-status": true,
		"--tags": true, "-tags": true,
		"--summary": true, "-summary": true,
		"--template": true, "-template": true,
		"--body": true, "-body": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("document path is required (e.g. docs/specs/my-feature.md)")
	}
	repo, err := loadDocsRepo(*projectDir)
	if err != nil {
		return err
	}
	var tags []string
	if strings.TrimSpace(*tagsCSV) != "" {
		tags = strings.Split(*tagsCSV, ",")
	}
	detail, err := repo.Create(docs.CreateDocRequest{
		Path:     posArgs[0],
		Title:    *title,
		Type:     *docType,
		Status:   *status,
		Tags:     tags,
		Summary:  *summary,
		Pinned:   *pinned,
		Template: *tpl,
		Body:     *body,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("Created %s (%s · %s)\n", detail.Path, detail.Type, detail.Status)
	return nil
}

func runDocMeta(args []string) error {
	fs := flag.NewFlagSet("doc meta", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	title := fs.String("title", "", "Set frontmatter title")
	docType := fs.String("type", "", "Set frontmatter type")
	status := fs.String("status", "", "Set frontmatter status")
	tagsCSV := fs.String("tags", "", "Set comma-separated tags (use empty string to clear)")
	summary := fs.String("summary", "", "Set frontmatter summary")
	pinnedStr := fs.String("pinned", "", "Set pinned (true|false)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true,
		"--title": true, "-title": true,
		"--type": true, "-type": true,
		"--status": true, "-status": true,
		"--tags": true, "-tags": true,
		"--summary": true, "-summary": true,
		"--pinned": true, "-pinned": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("document path is required")
	}

	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) {
		visited[f.Name] = true
	})

	var patch docs.FrontmatterPatch
	if visited["title"] {
		patch.Title = title
	}
	if visited["type"] {
		patch.Type = docType
	}
	if visited["status"] {
		patch.Status = status
	}
	if visited["summary"] {
		patch.Summary = summary
	}
	if visited["tags"] {
		var list []string
		if strings.TrimSpace(*tagsCSV) != "" {
			list = strings.Split(*tagsCSV, ",")
		}
		patch.Tags = &list
	}
	if visited["pinned"] {
		val := strings.EqualFold(strings.TrimSpace(*pinnedStr), "true") || strings.TrimSpace(*pinnedStr) == "1"
		patch.Pinned = &val
	}

	repo, err := loadDocsRepo(*projectDir)
	if err != nil {
		return err
	}
	detail, err := repo.PatchMeta(posArgs[0], patch, "")
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("Updated frontmatter for %s (%s · %s)\n", detail.Path, detail.Type, detail.Status)
	return nil
}
