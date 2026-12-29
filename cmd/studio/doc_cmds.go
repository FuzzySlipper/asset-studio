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

func loadDocsRepo(projectRef, projectDir string) (*docs.Repo, error) {
	resolvedDir, err := resolveProjectDir(projectRef, projectDir)
	if err != nil {
		return nil, err
	}
	cfg, err := config.LoadProject(resolvedDir)
	if err != nil {
		absDir, absErr := filepath.Abs(resolvedDir)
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
	case "grep":
		return runDocGrep(rest)
	case "get", "read", "show":
		return runDocGet(rest)
	case "create", "new":
		return runDocCreate(rest)
	case "edit":
		return runDocEdit(rest)
	case "meta", "tag":
		return runDocMeta(rest)
	case "link-mention":
		return runDocLinkMention(rest)
	case "lint":
		return runDocLint(rest)
	case "taxonomy":
		return runDocTaxonomy(rest)
	case "help", "-h", "--help":
		printDocUsage()
		return nil
	default:
		return fmt.Errorf("unknown doc subcommand %q (expected list|search|grep|get|create|edit|meta|link-mention|lint|taxonomy)", sub)
	}
}

func printDocUsage() {
	fmt.Println(`Manage project Markdown docs, project wiki concepts, and YAML frontmatter

Usage:
  studio doc list         [--project P | --dir .] [--type T] [--status S] [--topic TOP] [--exact-topic] [--tag TAG] [--folder DIR] [--pinned] [--json]
  studio doc search       <query> [--project P | --dir .] [--type T] [--topic TOP] [--tag TAG] [--json]
  studio doc grep         <pattern> [--project P | --dir .] [--regex] [--case] [--context N] [--limit N] [--per-file N] [--path P | --folder DIR | --topic TOP] [--json]
  studio doc get          <path-or-id-or-alias> [--project P | --dir .] [--section HEADING] [--content-only] [--json]
  studio doc create       <path> [--project P | --dir .] [--id ID] [--title T] [--type T] [--status S] [--topic TOP] [--aliases a,b] [--tags a,b] [--summary S] [--template T] [--pinned] [--body TEXT] [--json]
  studio doc edit         <path> --find TEXT --replace TEXT [--occurrence N] [--expected-sha256 SHA] [--project P | --dir .] [--json]
  studio doc meta         <path> [--project P | --dir .] [--id ID] [--title T] [--type T] [--status S] [--topic TOP] [--aliases a,b] [--tags a,b] [--related a,b] [--contradicts a,b] [--assets a,b] [--summary S] [--pinned true|false] [--json]
  studio doc link-mention <source-path> <target-id-or-path> [--term TEXT] [--project P | --dir .] [--json]
  studio doc lint         [--project P | --dir .] [--strict] [--fail-on warning|info] [--json]
  studio doc taxonomy     [--project P | --dir .] [--json]`)
}

func runDocList(args []string) error {
	fs := flag.NewFlagSet("doc list", flag.ExitOnError)
	projectRef := fs.String("project", "", "Hub project ID or directory")
	projectDir := fs.String("dir", ".", "Project directory")
	docType := fs.String("type", "", "Filter by doc type (concept|spec|adr|art-direction|reference|note|playbook|...)")
	status := fs.String("status", "", "Filter by status (draft|active|superseded|archived)")
	topic := fs.String("topic", "", "Filter by wiki topic (includes descendant subtopics unless --exact-topic)")
	exactTopic := fs.Bool("exact-topic", false, "Match only the exact topic without child subtopics")
	tag := fs.String("tag", "", "Filter by tag")
	folder := fs.String("folder", "", "Filter by folder prefix")
	query := fs.String("q", "", "Optional search query")
	pinned := fs.Bool("pinned", false, "Only show pinned docs")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	repo, err := loadDocsRepo(*projectRef, *projectDir)
	if err != nil {
		return err
	}
	res, err := repo.List(docs.ListFilter{
		Query:      *query,
		Type:       *docType,
		Status:     *status,
		Topic:      *topic,
		ExactTopic: *exactTopic,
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
	projectRef := fs.String("project", "", "Hub project ID or directory")
	projectDir := fs.String("dir", ".", "Project directory")
	docType := fs.String("type", "", "Filter by doc type")
	topic := fs.String("topic", "", "Filter by wiki topic (includes subtopics)")
	tag := fs.String("tag", "", "Filter by tag")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--project": true, "-project": true,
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
	repo, err := loadDocsRepo(*projectRef, *projectDir)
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

func runDocGrep(args []string) error {
	fs := flag.NewFlagSet("doc grep", flag.ExitOnError)
	projectRef := fs.String("project", "", "Hub project ID or directory")
	projectDir := fs.String("dir", ".", "Project directory")
	regexMode := fs.Bool("regex", false, "Treat pattern as an RE2 regular expression")
	caseSens := fs.Bool("case", false, "Case-sensitive match (default ignores case)")
	ctxLines := fs.Int("context", 2, "Lines of context before and after each match (0..20)")
	limit := fs.Int("limit", 50, "Maximum total matches (1..500)")
	perFile := fs.Int("per-file", 10, "Maximum matches per file (1..200)")
	pathScope := fs.String("path", "", "Search one page (path, canonical id, or alias)")
	folderScope := fs.String("folder", "", "Search a folder prefix (e.g. wiki/characters)")
	topicScope := fs.String("topic", "", "Search a topic and all its subtopics")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--project": true, "-project": true,
		"--dir": true, "-dir": true,
		"--context": true, "-context": true,
		"--limit": true, "-limit": true,
		"--per-file": true, "-per-file": true,
		"--path": true, "-path": true,
		"--folder": true, "-folder": true,
		"--topic": true, "-topic": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	pattern := strings.TrimSpace(strings.Join(posArgs, " "))
	if pattern == "" {
		return fmt.Errorf("grep pattern is required")
	}

	repo, err := loadDocsRepo(*projectRef, *projectDir)
	if err != nil {
		return err
	}
	res, err := repo.Grep(docs.GrepOptions{
		Pattern:       pattern,
		Regex:         *regexMode,
		CaseSensitive: *caseSens,
		Context:       *ctxLines,
		Limit:         *limit,
		PerFile:       *perFile,
		Path:          *pathScope,
		Folder:        *folderScope,
		Topic:         *topicScope,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(res)
	}
	if len(res.Matches) == 0 {
		fmt.Printf("No matches for %q across %d file(s).\n", pattern, res.TotalFiles)
		return nil
	}
	for _, m := range res.Matches {
		hdr := ""
		if m.Heading != "" {
			hdr = " [" + m.Heading + "]"
		}
		fmt.Printf("%s:%d%s\n", m.Path, m.Line, hdr)
		for _, b := range m.Before {
			fmt.Printf("  | %s\n", b)
		}
		fmt.Printf("  > %s\n", m.Text)
		for _, a := range m.After {
			fmt.Printf("  | %s\n", a)
		}
		fmt.Println()
	}
	truncNote := ""
	if res.Truncated {
		truncNote = " (truncated; narrow scope or raise --limit)"
	}
	fmt.Printf("%d match(es) across %d scoped file(s)%s\n", len(res.Matches), res.TotalFiles, truncNote)
	return nil
}

func runDocGet(args []string) error {
	fs := flag.NewFlagSet("doc get", flag.ExitOnError)
	projectRef := fs.String("project", "", "Hub project ID or directory")
	projectDir := fs.String("dir", ".", "Project directory")
	section := fs.String("section", "", "Return only this heading section (case-insensitive heading text or slug)")
	contentOnly := fs.Bool("content-only", false, "Return only raw markdown content without graph metadata")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--project": true, "-project": true,
		"--dir": true, "-dir": true,
		"--section": true, "-section": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("document path, id, or alias is required")
	}
	repo, err := loadDocsRepo(*projectRef, *projectDir)
	if err != nil {
		return err
	}

	if strings.TrimSpace(*section) != "" {
		sec, err := repo.GetSection(posArgs[0], *section)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(sec)
		}
		fmt.Printf("# %s — %s (%s:%d-%d)\n---\n", sec.Title, sec.Heading, sec.Path, sec.StartLine, sec.EndLine)
		fmt.Print(sec.Content)
		if !strings.HasSuffix(sec.Content, "\n") {
			fmt.Println()
		}
		return nil
	}

	detail, err := repo.Get(posArgs[0])
	if err != nil {
		return err
	}
	if *contentOnly {
		if *asJSON {
			return writeJSON(map[string]any{
				"path":    detail.Path,
				"id":      detail.ID,
				"title":   detail.Title,
				"sha256":  detail.SHA256,
				"content": detail.Raw,
			})
		}
		fmt.Print(detail.Raw)
		if !strings.HasSuffix(detail.Raw, "\n") {
			fmt.Println()
		}
		return nil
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
	projectRef := fs.String("project", "", "Hub project ID or directory")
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
		"--project": true, "-project": true,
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
	repo, err := loadDocsRepo(*projectRef, *projectDir)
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

func runDocEdit(args []string) error {
	fs := flag.NewFlagSet("doc edit", flag.ExitOnError)
	projectRef := fs.String("project", "", "Hub project ID or directory")
	projectDir := fs.String("dir", ".", "Project directory")
	findText := fs.String("find", "", "Exact body text to replace")
	replaceText := fs.String("replace", "", "Replacement body text")
	occurrence := fs.Int("occurrence", 1, "Which occurrence of --find to replace (1-based)")
	expectedSHA := fs.String("expected-sha256", "", "Optional optimistic SHA-256 lock")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--project": true, "-project": true,
		"--dir": true, "-dir": true,
		"--find": true, "-find": true,
		"--replace": true, "-replace": true,
		"--occurrence": true, "-occurrence": true,
		"--expected-sha256": true, "-expected-sha256": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("document path is required")
	}
	if *findText == "" {
		return fmt.Errorf("--find is required")
	}

	repo, err := loadDocsRepo(*projectRef, *projectDir)
	if err != nil {
		return err
	}
	detail, err := repo.Edit(docs.EditDocRequest{
		Path:           posArgs[0],
		Find:           *findText,
		Replace:        *replaceText,
		Occurrence:     *occurrence,
		ExpectedSHA256: *expectedSHA,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("Edited %s (sha256:%s)\n", detail.Path, detail.SHA256[:12])
	return nil
}

func runDocLinkMention(args []string) error {
	fs := flag.NewFlagSet("doc link-mention", flag.ExitOnError)
	projectRef := fs.String("project", "", "Hub project ID or directory")
	projectDir := fs.String("dir", ".", "Project directory")
	term := fs.String("term", "", "Matched term/alias to wrap (defaults to target title)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--project": true, "-project": true,
		"--dir": true, "-dir": true,
		"--term": true, "-term": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 2 {
		return fmt.Errorf("usage: studio doc link-mention <source-path> <target-id-or-path> [--term TEXT]")
	}
	repo, err := loadDocsRepo(*projectRef, *projectDir)
	if err != nil {
		return err
	}
	detail, err := repo.LinkMention(posArgs[0], posArgs[1], *term)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("Linked mention in %s -> %s (%d remaining unlinked mentions)\n", posArgs[0], detail.Path, len(detail.UnlinkedMentions))
	return nil
}

func runDocMeta(args []string) error {
	fs := flag.NewFlagSet("doc meta", flag.ExitOnError)
	projectRef := fs.String("project", "", "Hub project ID or directory")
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
		"--project": true, "-project": true,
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

	repo, err := loadDocsRepo(*projectRef, *projectDir)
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
	projectRef := fs.String("project", "", "Hub project ID or directory")
	projectDir := fs.String("dir", ".", "Project directory")
	strict := fs.Bool("strict", false, "Exit non-zero if issues meet the --fail-on threshold (default: warning)")
	failOn := fs.String("fail-on", "", "Severity threshold for non-zero exit: warning | info (implies --strict)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	threshold := strings.ToLower(strings.TrimSpace(*failOn))
	if threshold != "" && threshold != "warning" && threshold != "info" {
		return fmt.Errorf("invalid --fail-on %q (expected warning or info)", *failOn)
	}
	if threshold != "" {
		*strict = true
	} else if *strict {
		threshold = "warning"
	}

	repo, err := loadDocsRepo(*projectRef, *projectDir)
	if err != nil {
		return err
	}
	report, err := repo.Lint()
	if err != nil {
		return err
	}
	if *asJSON {
		if err := writeJSON(report); err != nil {
			return err
		}
	} else if len(report.Issues) == 0 {
		fmt.Println("Wiki health: clean (0 issues)")
	} else {
		for _, iss := range report.Issues {
			fmt.Printf("[%s] %-19s %-36s %s\n", strings.ToUpper(iss.Severity), iss.Kind, iss.Path, iss.Message)
		}
		modeNote := "advisory only"
		if *strict {
			modeNote = "strict: fail-on=" + threshold
		}
		fmt.Printf("\n%d warning(s), %d info(s) (%d total, %s)\n", report.Warnings, report.Infos, report.TotalIssues, modeNote)
	}

	if *strict {
		if threshold == "warning" && report.Warnings > 0 {
			return fmt.Errorf("wiki lint failed: %d warning(s)", report.Warnings)
		}
		if threshold == "info" && report.TotalIssues > 0 {
			return fmt.Errorf("wiki lint failed: %d warning(s), %d info(s)", report.Warnings, report.Infos)
		}
	}
	return nil
}

func runDocTaxonomy(args []string) error {
	fs := flag.NewFlagSet("doc taxonomy", flag.ExitOnError)
	projectRef := fs.String("project", "", "Hub project ID or directory")
	projectDir := fs.String("dir", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	repo, err := loadDocsRepo(*projectRef, *projectDir)
	if err != nil {
		return err
	}
	rep, err := repo.TaxonomyReport()
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(rep)
	}
	if rep.Taxonomy != nil {
		fmt.Printf("Taxonomy (%s, version %d) — %d doc(s) (%d in wiki/)\n", rep.Taxonomy.Path, rep.Taxonomy.Version, rep.TotalDocs, rep.WikiDocs)
	} else {
		fmt.Printf("No taxonomy.yml found — showing live frontmatter coverage across %d doc(s)\n", rep.TotalDocs)
	}
	if len(rep.Topics) > 0 {
		fmt.Println("\nTopics:")
		for _, t := range rep.Topics {
			indent := strings.Repeat("  ", t.Depth+1)
			counts := fmt.Sprintf("(%d)", t.DirectCount)
			if t.SubtreeCount != t.DirectCount {
				counts = fmt.Sprintf("(%d direct / %d subtree)", t.DirectCount, t.SubtreeCount)
			}
			overview := ""
			if t.Overview != "" {
				overview = " [overview: " + t.Overview + "]"
			}
			desc := ""
			if t.Description != "" {
				desc = " — " + t.Description
			}
			fmt.Printf("%s%s %s%s%s\n", indent, t.Name, counts, overview, desc)
		}
	}
	if len(rep.Unsorted) > 0 {
		fmt.Printf("\nUnsorted (no topic: %d):\n", len(rep.Unsorted))
		for _, p := range rep.Unsorted {
			fmt.Printf("  %-38s %s (%s)\n", p.Path, p.Title, p.Type)
		}
	}
	if len(rep.Types) > 0 {
		fmt.Println("\nTypes:")
		for _, t := range rep.Types {
			desc := ""
			if t.Description != "" {
				desc = " — " + t.Description
			}
			fmt.Printf("  %-18s (%d)%s\n", t.Name, t.Count, desc)
		}
	}
	if len(rep.Tags) > 0 {
		fmt.Println("\nTags:")
		for _, t := range rep.Tags {
			desc := ""
			if t.Description != "" {
				desc = " — " + t.Description
			}
			fmt.Printf("  %-18s (%d)%s\n", t.Name, t.Count, desc)
		}
	}
	if len(rep.UnlistedTopics) > 0 || len(rep.UnlistedTypes) > 0 || len(rep.UnlistedTags) > 0 {
		fmt.Println("\nUnlisted values in use (not in taxonomy.yml):")
		for _, u := range rep.UnlistedTopics {
			fmt.Printf("  topic:%-16s (%d)\n", u.Name, u.Count)
		}
		for _, u := range rep.UnlistedTypes {
			fmt.Printf("  type:%-17s (%d)\n", u.Name, u.Count)
		}
		for _, u := range rep.UnlistedTags {
			fmt.Printf("  tag:%-18s (%d)\n", u.Name, u.Count)
		}
	}
	fmt.Printf("\nLint summary: %d warning(s), %d info(s)\n", rep.LintWarnings, rep.LintInfos)
	return nil
}
