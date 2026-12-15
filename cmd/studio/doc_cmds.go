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
	case "lint":
		return runDocLint(rest)
	case "taxonomy":
		return runDocTaxonomy(rest)
	case "help", "-h", "--help":
		printDocUsage()
		return nil
	default:
		return fmt.Errorf("unknown doc subcommand %q (expected list|search|get|create|meta|lint|taxonomy)", sub)
	}
}

func printDocUsage() {
	fmt.Println(`Manage project Markdown docs, project wiki concepts, and YAML frontmatter

Usage:
  studio doc list     [--dir .] [--type T] [--status S] [--topic TOP] [--tag TAG] [--folder DIR] [--pinned] [--json]
  studio doc search   <query> [--dir .] [--type T] [--topic TOP] [--tag TAG] [--json]
  studio doc get      <path-or-id-or-alias> [--dir .] [--json]
  studio doc create   <path> [--dir .] [--id ID] [--title T] [--type T] [--status S] [--topic TOP] [--aliases a,b] [--tags a,b] [--summary S] [--template T] [--pinned] [--body TEXT] [--json]
  studio doc meta     <path> [--dir .] [--id ID] [--title T] [--type T] [--status S] [--topic TOP] [--aliases a,b] [--tags a,b] [--related a,b] [--contradicts a,b] [--assets a,b] [--summary S] [--pinned true|false] [--json]
  studio doc lint     [--dir .] [--json]
  studio doc taxonomy [--dir .] [--json]`)
}

func runDocList(args []string) error {
	fs := flag.NewFlagSet("doc list", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	docType := fs.String("type", "", "Filter by doc type (concept|spec|adr|art-direction|reference|note|playbook|...)")
	status := fs.String("status", "", "Filter by status (draft|active|superseded|archived)")
	topic := fs.String("topic", "", "Filter by wiki topic")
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
		Topic:      *topic,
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
	topic := fs.String("topic", "", "Filter by wiki topic")
	tag := fs.String("tag", "", "Filter by tag")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true,
		"--type": true, "-type": true,
		"--topic": true, "-topic": true,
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
		Topic: *topic,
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
	if detail.ID != "" {
		fmt.Printf("ID: %s (%s)\n", detail.ID, detail.Path)
	}
	if detail.Topic != "" {
		fmt.Printf("Topic: %s\n", detail.Topic)
	}
	if len(detail.Aliases) > 0 {
		fmt.Printf("Aliases: %s\n", strings.Join(detail.Aliases, ", "))
	}
	if len(detail.Tags) > 0 {
		fmt.Printf("Tags: %s\n", strings.Join(detail.Tags, ", "))
	}
	if len(detail.Relations) > 0 {
		rels := make([]string, 0, len(detail.Relations))
		for _, r := range detail.Relations {
			label := r.TargetPath
			if label == "" {
				label = r.Raw + " (unresolved)"
			}
			rels = append(rels, r.Kind+"→"+label)
		}
		fmt.Printf("Relations: %s\n", strings.Join(rels, ", "))
	}
	if len(detail.Inbound) > 0 {
		inb := make([]string, 0, len(detail.Inbound))
		for _, b := range detail.Inbound {
			inb = append(inb, b.Kind+"←"+b.SourcePath)
		}
		fmt.Printf("Inbound: %s\n", strings.Join(inb, ", "))
	}
	if len(detail.UnlinkedMentions) > 0 {
		fmt.Printf("Unlinked mentions: %d\n", len(detail.UnlinkedMentions))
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
	id := fs.String("id", "", "Canonical concept ID (optional; defaults to filename slug under wiki/)")
	title := fs.String("title", "", "Document title")
	docType := fs.String("type", "", "Document type (concept|entity|spec|adr|art-direction|reference|note|playbook|...)")
	status := fs.String("status", "draft", "Document status (draft|active|superseded|archived)")
	topic := fs.String("topic", "", "Wiki topic slug")
	aliasesCSV := fs.String("aliases", "", "Comma-separated aliases")
	tagsCSV := fs.String("tags", "", "Comma-separated tags")
	summary := fs.String("summary", "", "One-line summary")
	tpl := fs.String("template", "", "Template ID (concept|entity|note|spec|adr|art-direction|reference|playbook|...)")
	body := fs.String("body", "", "Optional initial markdown body")
	pinned := fs.Bool("pinned", false, "Pin doc to Project Overview")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true,
		"--id": true, "-id": true,
		"--title": true, "-title": true,
		"--type": true, "-type": true,
		"--status": true, "-status": true,
		"--topic": true, "-topic": true,
		"--aliases": true, "-aliases": true,
		"--tags": true, "-tags": true,
		"--summary": true, "-summary": true,
		"--template": true, "-template": true,
		"--body": true, "-body": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("document path is required (e.g. wiki/concepts/my-concept.md)")
	}
	repo, err := loadDocsRepo(*projectDir)
	if err != nil {
		return err
	}
	var tags, aliases []string
	if strings.TrimSpace(*tagsCSV) != "" {
		tags = strings.Split(*tagsCSV, ",")
	}
	if strings.TrimSpace(*aliasesCSV) != "" {
		aliases = strings.Split(*aliasesCSV, ",")
	}
	detail, err := repo.Create(docs.CreateDocRequest{
		Path:     posArgs[0],
		ID:       *id,
		Title:    *title,
		Type:     *docType,
		Status:   *status,
		Topic:    *topic,
		Aliases:  aliases,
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
	id := fs.String("id", "", "Set canonical concept ID")
	title := fs.String("title", "", "Set frontmatter title")
	docType := fs.String("type", "", "Set frontmatter type")
	status := fs.String("status", "", "Set frontmatter status")
	topic := fs.String("topic", "", "Set wiki topic slug")
	aliasesCSV := fs.String("aliases", "", "Set comma-separated aliases (use empty string to clear)")
	tagsCSV := fs.String("tags", "", "Set comma-separated tags (use empty string to clear)")
	relatedCSV := fs.String("related", "", "Set comma-separated related concept IDs/paths")
	contradictsCSV := fs.String("contradicts", "", "Set comma-separated contradicting concept IDs/paths")
	assetsCSV := fs.String("assets", "", "Set comma-separated Studio asset IDs")
	summary := fs.String("summary", "", "Set frontmatter summary")
	pinnedStr := fs.String("pinned", "", "Set pinned (true|false)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true,
		"--id": true, "-id": true,
		"--title": true, "-title": true,
		"--type": true, "-type": true,
		"--status": true, "-status": true,
		"--topic": true, "-topic": true,
		"--aliases": true, "-aliases": true,
		"--tags": true, "-tags": true,
		"--related": true, "-related": true,
		"--contradicts": true, "-contradicts": true,
		"--assets": true, "-assets": true,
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

	splitCSV := func(raw string) []string {
		if strings.TrimSpace(raw) == "" {
			return nil
		}
		return strings.Split(raw, ",")
	}

	var patch docs.FrontmatterPatch
	if visited["id"] {
		patch.ID = id
	}
	if visited["title"] {
		patch.Title = title
	}
	if visited["type"] {
		patch.Type = docType
	}
	if visited["status"] {
		patch.Status = status
	}
	if visited["topic"] {
		patch.Topic = topic
	}
	if visited["summary"] {
		patch.Summary = summary
	}
	if visited["aliases"] {
		list := splitCSV(*aliasesCSV)
		patch.Aliases = &list
	}
	if visited["tags"] {
		list := splitCSV(*tagsCSV)
		patch.Tags = &list
	}
	if visited["related"] {
		list := splitCSV(*relatedCSV)
		patch.Related = &list
	}
	if visited["contradicts"] {
		list := splitCSV(*contradictsCSV)
		patch.Contradicts = &list
	}
	if visited["assets"] {
		list := splitCSV(*assetsCSV)
		patch.Assets = &list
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

func runDocLint(args []string) error {
	fs := flag.NewFlagSet("doc lint", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	repo, err := loadDocsRepo(*projectDir)
	if err != nil {
		return err
	}
	report, err := repo.Lint()
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(report)
	}
	if len(report.Issues) == 0 {
		fmt.Println("Wiki health: clean (0 issues)")
		return nil
	}
	for _, iss := range report.Issues {
		fmt.Printf("[%s] %-16s %-36s %s\n", strings.ToUpper(iss.Severity), iss.Kind, iss.Path, iss.Message)
	}
	fmt.Printf("\n%d warning(s), %d info(s) (%d total, advisory only)\n", report.Warnings, report.Infos, report.TotalIssues)
	return nil
}

func runDocTaxonomy(args []string) error {
	fs := flag.NewFlagSet("doc taxonomy", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	repo, err := loadDocsRepo(*projectDir)
	if err != nil {
		return err
	}
	tax, err := repo.Taxonomy()
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(map[string]any{"taxonomy": tax})
	}
	if tax == nil {
		fmt.Println("No taxonomy.yml found (using built-in defaults).")
		return nil
	}
	fmt.Printf("Taxonomy (%s, version %d)\n", tax.Path, tax.Version)
	if len(tax.Types) > 0 {
		fmt.Println("\nTypes:")
		for _, t := range tax.Types {
			if t.Description != "" {
				fmt.Printf("  %-18s %s\n", t.Name, t.Description)
			} else {
				fmt.Printf("  %s\n", t.Name)
			}
		}
	}
	if len(tax.Topics) > 0 {
		fmt.Println("\nTopics:")
		for _, t := range tax.Topics {
			parent := ""
			if t.Parent != "" {
				parent = " (parent: " + t.Parent + ")"
			}
			fmt.Printf("  %-18s %s%s\n", t.Name, t.Description, parent)
		}
	}
	if len(tax.Tags) > 0 {
		fmt.Println("\nTags:")
		for _, t := range tax.Tags {
			if t.Description != "" {
				fmt.Printf("  %-18s %s\n", t.Name, t.Description)
			} else {
				fmt.Printf("  %s\n", t.Name)
			}
		}
	}
	return nil
}
