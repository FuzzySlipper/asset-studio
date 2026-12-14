package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/crew"
	"github.com/FuzzySlipper/asset-studio/internal/store"
)

func openProjectStoreForCLI(projectDir string) (*config.ProjectConfig, *store.Store, *crew.Notifier, error) {
	if strings.TrimSpace(projectDir) == "" {
		projectDir = "."
	}
	cfg, err := config.LoadProject(projectDir)
	if err != nil {
		absDir, absErr := filepath.Abs(projectDir)
		if absErr != nil {
			return nil, nil, nil, err
		}
		info, statErr := os.Stat(absDir)
		if statErr != nil || !info.IsDir() {
			return nil, nil, nil, err
		}
		cfg = &config.ProjectConfig{
			Schema:  config.ProjectSchema,
			Project: filepath.Base(absDir),
			Title:   filepath.Base(absDir),
			RootDir: absDir,
			Stores: config.StoresConfig{
				SQLite:        filepath.Join(absDir, ".asset-studio", "studio.sqlite3"),
				ConceptImages: filepath.Join(absDir, ".asset-studio", "concepts"),
			},
		}
	}
	st, err := store.Open(cfg.ResolvePath(cfg.Stores.SQLite), cfg.ResolvePath(cfg.Stores.ConceptImages))
	if err != nil {
		return nil, nil, nil, err
	}
	var crewCfg *config.CrewConfig
	if cfg.ProjectManagement != nil {
		crewCfg = cfg.ProjectManagement.Crew
	}
	publicURL := strings.TrimSpace(os.Getenv("ASSET_STUDIO_PUBLIC_URL"))
	if publicURL == "" {
		publicURL = strings.TrimSpace(os.Getenv("ASSET_STUDIO_HUB_URL"))
	}
	notifier := crew.NewNotifier(cfg.Project, cfg.Title, publicURL, crewCfg, st, nil)
	if notifier.Enabled() {
		st.AddTaskEventListener(func(ev store.TaskEvent) {
			notifier.HandleEventSync(context.Background(), ev)
		})
	}
	return cfg, st, notifier, nil
}

func runTask(args []string) error {
	if len(args) == 0 {
		printTaskUsage()
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls":
		return runTaskList(rest)
	case "next":
		return runTaskNext(rest)
	case "get", "show":
		return runTaskGet(rest)
	case "create", "new", "add":
		return runTaskCreate(rest)
	case "update", "edit":
		return runTaskUpdate(rest)
	case "done", "complete":
		return runTaskQuickStatus(rest, store.TaskStatusDone)
	case "block":
		return runTaskBlock(rest)
	case "delete", "rm":
		return runTaskDelete(rest)
	case "dep":
		return runTaskDep(rest)
	case "link":
		return runTaskLink(rest)
	case "comment":
		return runTaskComment(rest)
	case "review-request":
		return runTaskReviewRequest(rest)
	case "review-submit":
		return runTaskReviewSubmit(rest)
	case "nudge":
		return runTaskNudge(rest)
	case "milestone", "milestones":
		return runTaskMilestone(rest)
	case "help", "-h", "--help":
		printTaskUsage()
		return nil
	default:
		return fmt.Errorf("unknown task subcommand %q", sub)
	}
}

func printTaskUsage() {
	fmt.Println(`Manage project SQLite tasks, milestones, dependencies, Studio links, and optional reviews

Usage:
  studio task list           [--dir .] [--status S] [--priority N] [--assignee A] [--tag T] [--milestone ID] [--available] [--all] [--q Q] [--json]
  studio task next           [--dir .] [--assignee A] [--tag T] [--milestone ID] [--json]
  studio task get            <id> [--dir .] [--json]
  studio task create         --title "..." [--dir .] [--description "..."] [--status planned] [--priority 3] [--assignee A] [--tags a,b] [--parent ID] [--milestone ID] [--depends 1,2] [--link asset:id,doc:path] [--json]
  studio task update         <id> [--dir .] [--title ...] [--description ...] [--status S] [--priority N] [--assignee A] [--tags a,b] [--milestone ID] [--parent ID] [--blocker "..."] [--actor A] [--json]
  studio task done           <id> [--dir .] [--actor A] [--json]
  studio task block          <id> [--dir .] [--note "..."] [--actor A] [--json]
  studio task delete         <id> [--dir .] [--json]
  studio task dep            add|rm <id> <depends-on-id> [--dir .] [--actor A] [--json]
  studio task link           add <id> <kind:ref> [--label L] [--dir .] [--json]
  studio task link           rm  <id> <link-id> [--dir .] [--json]
  studio task comment        <id> <text...> [--dir .] [--actor A] [--json]
  studio task review-request <id> [--reviewer R] [--batch ID] [--note "..."] [--actor A] [--dir .] [--json]
  studio task review-submit  <id> --verdict approved|changes_requested|comment [--note "..."] [--reviewer R] [--complete] [--dir .] [--json]
  studio task nudge          <id> --to <seat|session> [--policy next_turn|no_wake] [--note "..."] [--actor A] [--dir .] [--json]
  studio task milestone      list|create|update [--dir .] [--json]`)
}

func parseTaskIDArg(raw string) (int64, error) {
	raw = strings.TrimPrefix(strings.TrimSpace(raw), "#")
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id <= 0 {
		return 0, fmt.Errorf("invalid task id %q", raw)
	}
	return id, nil
}

func parseCSVInt64(s string) ([]int64, error) {
	if strings.TrimSpace(s) == "" {
		return nil, nil
	}
	parts := strings.Split(s, ",")
	out := make([]int64, 0, len(parts))
	for _, p := range parts {
		id, err := parseTaskIDArg(p)
		if err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, nil
}

func parseLinkToken(raw string) (store.TaskLinkInput, error) {
	raw = strings.TrimSpace(raw)
	idx := strings.IndexByte(raw, ':')
	if idx <= 0 || idx >= len(raw)-1 {
		return store.TaskLinkInput{}, fmt.Errorf("link must be <kind>:<ref> (e.g. asset:props/lantern or doc:docs/spec.md), got %q", raw)
	}
	return store.TaskLinkInput{
		TargetKind: strings.TrimSpace(raw[:idx]),
		TargetRef:  strings.TrimSpace(raw[idx+1:]),
	}, nil
}

func runTaskList(args []string) error {
	fs := flag.NewFlagSet("task list", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	status := fs.String("status", "", "Filter by status (backlog|planned|in_progress|review|blocked|done|cancelled|all)")
	priority := fs.Int("priority", 0, "Filter by priority (1..5)")
	assignee := fs.String("assignee", "", "Filter by assignee")
	tag := fs.String("tag", "", "Filter by tag")
	milestoneStr := fs.String("milestone", "", "Filter by milestone ID")
	query := fs.String("q", "", "Search text")
	available := fs.Bool("available", false, "Only show planned tasks with zero unfinished dependencies")
	includeAll := fs.Bool("all", false, "Include done and cancelled tasks")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	f := store.TaskFilter{
		Status:          *status,
		Priority:        *priority,
		Assignee:        *assignee,
		Tag:             *tag,
		Query:           *query,
		AvailableOnly:   *available,
		IncludeTerminal: *includeAll,
	}
	if strings.TrimSpace(*milestoneStr) != "" {
		mid, err := strconv.ParseInt(strings.TrimSpace(*milestoneStr), 10, 64)
		if err != nil {
			return fmt.Errorf("invalid --milestone %q", *milestoneStr)
		}
		f.MilestoneID = &mid
	}
	tasks, counts, err := st.ListTasks(f)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(map[string]any{"counts": counts, "tasks": tasks})
	}
	if len(tasks) == 0 {
		fmt.Println("No matching tasks.")
		return nil
	}
	for _, t := range tasks {
		avail := " "
		if t.UnfinishedDependencyCount > 0 {
			avail = "⏳"
		}
		who := ""
		if t.Assignee != "" {
			who = " @" + t.Assignee
		}
		tags := ""
		if len(t.Tags) > 0 {
			tags = " [" + strings.Join(t.Tags, ",") + "]"
		}
		fmt.Printf("#%-4d P%d %-11s %s %s%s%s\n", t.ID, t.Priority, t.Status, avail, t.Title, who, tags)
	}
	fmt.Printf("\n%d shown (%d open / %d available / %d total)\n", len(tasks), counts.Open, counts.Available, counts.Total)
	return nil
}

func runTaskNext(args []string) error {
	fs := flag.NewFlagSet("task next", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	assignee := fs.String("assignee", "", "Filter by assignee")
	tag := fs.String("tag", "", "Filter by tag")
	milestoneStr := fs.String("milestone", "", "Filter by milestone ID")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	f := store.TaskFilter{Assignee: *assignee, Tag: *tag}
	if strings.TrimSpace(*milestoneStr) != "" {
		mid, err := strconv.ParseInt(strings.TrimSpace(*milestoneStr), 10, 64)
		if err != nil {
			return fmt.Errorf("invalid --milestone %q", *milestoneStr)
		}
		f.MilestoneID = &mid
	}
	detail, err := st.NextTask(f)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(map[string]any{"task": detail})
	}
	if detail == nil {
		fmt.Println("No available planned tasks.")
		return nil
	}
	printTaskDetailText(detail)
	return nil
}

func runTaskGet(args []string) error {
	fs := flag.NewFlagSet("task get", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{"--dir": true, "-dir": true})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("task id is required")
	}
	id, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}
	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	detail, err := st.GetTaskDetail(id)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	printTaskDetailText(detail)
	return nil
}

func printTaskDetailText(d *store.TaskDetail) {
	fmt.Printf("#%d [P%d · %s] %s\n", d.ID, d.Priority, d.Status, d.Title)
	if d.Assignee != "" {
		fmt.Printf("Assignee: %s", d.Assignee)
		if d.AssigneeKind != "" {
			fmt.Printf(" (crew %s)", d.AssigneeKind)
		}
		fmt.Println()
	}
	if len(d.Tags) > 0 {
		fmt.Printf("Tags: %s\n", strings.Join(d.Tags, ", "))
	}
	if d.BlockerNote != "" {
		fmt.Printf("Blocker: %s\n", d.BlockerNote)
	}
	if len(d.Dependencies) > 0 {
		parts := make([]string, 0, len(d.Dependencies))
		for _, dep := range d.Dependencies {
			parts = append(parts, fmt.Sprintf("#%d(%s)", dep.TaskID, dep.Status))
		}
		fmt.Printf("Depends on: %s [%s]\n", strings.Join(parts, ", "), d.Availability)
	}
	if len(d.Links) > 0 {
		parts := make([]string, 0, len(d.Links))
		for _, l := range d.Links {
			parts = append(parts, l.TargetKind+":"+l.TargetRef)
		}
		fmt.Printf("Links: %s\n", strings.Join(parts, ", "))
	}
	if d.Description != "" {
		fmt.Println("---")
		fmt.Println(d.Description)
	}
}

func runTaskCreate(args []string) error {
	fs := flag.NewFlagSet("task create", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	title := fs.String("title", "", "Task title")
	desc := fs.String("description", "", "Markdown description")
	status := fs.String("status", store.TaskStatusPlanned, "Initial status")
	priority := fs.Int("priority", 3, "Priority (1..5)")
	assignee := fs.String("assignee", "", "Assignee (human label or crew seat/session)")
	tagsCSV := fs.String("tags", "", "Comma-separated tags")
	parentID := fs.Int64("parent", 0, "Optional parent task ID")
	milestoneID := fs.Int64("milestone", 0, "Optional milestone ID")
	dependsCSV := fs.String("depends", "", "Comma-separated dependency task IDs")
	linksCSV := fs.String("link", "", "Comma-separated links (<kind>:<ref>)")
	actor := fs.String("actor", "", "Created-by actor")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true, "--title": true, "-title": true,
		"--description": true, "-description": true, "--status": true, "-status": true,
		"--priority": true, "-priority": true, "--assignee": true, "-assignee": true,
		"--tags": true, "-tags": true, "--parent": true, "-parent": true,
		"--milestone": true, "-milestone": true, "--depends": true, "-depends": true,
		"--link": true, "-link": true, "--actor": true, "-actor": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	finalTitle := strings.TrimSpace(*title)
	if finalTitle == "" && len(posArgs) > 0 {
		finalTitle = strings.Join(posArgs, " ")
	}
	if finalTitle == "" {
		return fmt.Errorf("--title is required")
	}
	deps, err := parseCSVInt64(*dependsCSV)
	if err != nil {
		return err
	}
	var links []store.TaskLinkInput
	if strings.TrimSpace(*linksCSV) != "" {
		for _, tok := range strings.Split(*linksCSV, ",") {
			l, err := parseLinkToken(tok)
			if err != nil {
				return err
			}
			links = append(links, l)
		}
	}
	var tags []string
	if strings.TrimSpace(*tagsCSV) != "" {
		tags = strings.Split(*tagsCSV, ",")
	}
	in := store.CreateTaskInput{
		Title:       finalTitle,
		Description: *desc,
		Status:      *status,
		Priority:    *priority,
		Assignee:    *assignee,
		Tags:        tags,
		CreatedBy:   *actor,
		DependsOn:   deps,
		Links:       links,
	}
	if *parentID > 0 {
		v := *parentID
		in.ParentID = &v
	}
	if *milestoneID > 0 {
		v := *milestoneID
		in.MilestoneID = &v
	}

	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	detail, err := st.CreateTask(in)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("Created task #%d: %s (%s · P%d)\n", detail.ID, detail.Title, detail.Status, detail.Priority)
	return nil
}

func runTaskUpdate(args []string) error {
	fs := flag.NewFlagSet("task update", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	title := fs.String("title", "", "Update title")
	desc := fs.String("description", "", "Update description")
	status := fs.String("status", "", "Update status")
	priority := fs.Int("priority", 0, "Update priority (1..5)")
	assignee := fs.String("assignee", "", "Update assignee")
	tagsCSV := fs.String("tags", "", "Set comma-separated tags")
	milestoneID := fs.Int64("milestone", 0, "Set milestone ID (0 to clear)")
	parentID := fs.Int64("parent", 0, "Set parent task ID (0 to clear)")
	blocker := fs.String("blocker", "", "Set blocker note")
	actor := fs.String("actor", "", "Actor performing the update")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true, "--title": true, "-title": true,
		"--description": true, "-description": true, "--status": true, "-status": true,
		"--priority": true, "-priority": true, "--assignee": true, "-assignee": true,
		"--tags": true, "-tags": true, "--milestone": true, "-milestone": true,
		"--parent": true, "-parent": true, "--blocker": true, "-blocker": true,
		"--actor": true, "-actor": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("task id is required")
	}
	id, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}

	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

	patch := store.TaskPatch{Actor: *actor}
	if visited["title"] {
		patch.Title = title
	}
	if visited["description"] {
		patch.Description = desc
	}
	if visited["status"] {
		patch.Status = status
	}
	if visited["priority"] {
		patch.Priority = priority
	}
	if visited["assignee"] {
		patch.Assignee = assignee
	}
	if visited["blocker"] {
		patch.BlockerNote = blocker
	}
	if visited["tags"] {
		var list []string
		if strings.TrimSpace(*tagsCSV) != "" {
			list = strings.Split(*tagsCSV, ",")
		}
		patch.Tags = &list
	}
	if visited["milestone"] {
		if *milestoneID <= 0 {
			patch.ClearMilestone = true
		} else {
			v := *milestoneID
			patch.MilestoneID = &v
		}
	}
	if visited["parent"] {
		if *parentID <= 0 {
			patch.ClearParent = true
		} else {
			v := *parentID
			patch.ParentID = &v
		}
	}

	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	detail, err := st.UpdateTask(id, patch)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("Updated #%d: %s (%s · P%d)\n", detail.ID, detail.Title, detail.Status, detail.Priority)
	return nil
}

func runTaskQuickStatus(args []string, nextStatus string) error {
	fs := flag.NewFlagSet("task "+nextStatus, flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	actor := fs.String("actor", "", "Actor")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{"--dir": true, "-dir": true, "--actor": true, "-actor": true})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("task id is required")
	}
	id, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}
	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	detail, err := st.UpdateTask(id, store.TaskPatch{Status: &nextStatus, Actor: *actor})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("#%d -> %s\n", detail.ID, detail.Status)
	return nil
}

func runTaskBlock(args []string) error {
	fs := flag.NewFlagSet("task block", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	note := fs.String("note", "", "Blocker note")
	actor := fs.String("actor", "", "Actor")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true, "--note": true, "-note": true, "--actor": true, "-actor": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("task id is required")
	}
	id, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}
	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	stVal := store.TaskStatusBlocked
	detail, err := st.UpdateTask(id, store.TaskPatch{Status: &stVal, BlockerNote: note, Actor: *actor})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("#%d -> blocked (%s)\n", detail.ID, detail.BlockerNote)
	return nil
}

func runTaskDelete(args []string) error {
	fs := flag.NewFlagSet("task delete", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{"--dir": true, "-dir": true})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("task id is required")
	}
	id, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}
	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	if err := st.DeleteTask(id); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(map[string]any{"ok": true, "id": id})
	}
	fmt.Printf("Deleted task #%d\n", id)
	return nil
}

func runTaskDep(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("expected: studio task dep add|rm <id> <depends-on-id>")
	}
	action := args[0]
	fs := flag.NewFlagSet("task dep", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	actor := fs.String("actor", "", "Actor")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{"--dir": true, "-dir": true, "--actor": true, "-actor": true})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 2 {
		return fmt.Errorf("expected <task-id> <depends-on-id>")
	}
	tid, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}
	depID, err := parseTaskIDArg(posArgs[1])
	if err != nil {
		return err
	}
	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	var detail *store.TaskDetail
	switch action {
	case "add":
		detail, err = st.AddTaskDependency(tid, depID, *actor)
	case "rm", "remove", "del":
		detail, err = st.RemoveTaskDependency(tid, depID, *actor)
	default:
		return fmt.Errorf("unknown dep action %q (expected add|rm)", action)
	}
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("Updated dependencies on #%d (%d deps)\n", detail.ID, len(detail.Dependencies))
	return nil
}

func runTaskLink(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("expected: studio task link add <id> <kind:ref> | rm <id> <link-id>")
	}
	action := args[0]
	fs := flag.NewFlagSet("task link", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	label := fs.String("label", "", "Optional link label")
	actor := fs.String("actor", "", "Actor")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{
		"--dir": true, "-dir": true, "--label": true, "-label": true, "--actor": true, "-actor": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 2 {
		return fmt.Errorf("expected <task-id> <target-or-link-id>")
	}
	tid, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}
	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	var detail *store.TaskDetail
	switch action {
	case "add":
		linkIn, err := parseLinkToken(posArgs[1])
		if err != nil {
			return err
		}
		linkIn.Label = *label
		detail, err = st.AddTaskLink(tid, linkIn, *actor)
	case "rm", "remove", "del":
		lid, err := strconv.ParseInt(posArgs[1], 10, 64)
		if err != nil {
			return fmt.Errorf("invalid link id %q", posArgs[1])
		}
		detail, err = st.RemoveTaskLink(tid, lid, *actor)
	default:
		return fmt.Errorf("unknown link action %q (expected add|rm)", action)
	}
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("Updated links on #%d (%d links)\n", detail.ID, len(detail.Links))
	return nil
}

func runTaskComment(args []string) error {
	fs := flag.NewFlagSet("task comment", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	actor := fs.String("actor", "", "Comment author")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{"--dir": true, "-dir": true, "--actor": true, "-actor": true})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 2 {
		return fmt.Errorf("expected: studio task comment <id> <text...>")
	}
	tid, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}
	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	ev, err := st.AddTaskComment(tid, *actor, strings.Join(posArgs[1:], " "))
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(ev)
	}
	fmt.Printf("Added comment #%d on task #%d\n", ev.ID, tid)
	return nil
}

func runTaskReviewRequest(args []string) error {
	fs := flag.NewFlagSet("task review-request", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	reviewer := fs.String("reviewer", "", "Reviewer name or crew seat/session")
	batchID := fs.String("batch", "", "Optional Studio ReviewBatch ID")
	note := fs.String("note", "", "Review request note/context")
	actor := fs.String("actor", "", "Requested-by actor")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true, "--reviewer": true, "-reviewer": true,
		"--batch": true, "-batch": true, "--note": true, "-note": true, "--actor": true, "-actor": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("task id is required")
	}
	tid, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}
	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	detail, err := st.RequestTaskReview(tid, store.RequestReviewInput{
		RequestedBy: *actor,
		Reviewer:    *reviewer,
		BatchID:     *batchID,
		Summary:     *note,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("Requested review on #%d (status=%s)\n", detail.ID, detail.Status)
	return nil
}

func runTaskReviewSubmit(args []string) error {
	fs := flag.NewFlagSet("task review-submit", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	verdict := fs.String("verdict", "", "Verdict: approved | changes_requested | comment")
	reviewer := fs.String("reviewer", "", "Reviewer name or crew seat")
	note := fs.String("note", "", "Review summary/notes")
	reviewID := fs.Int64("review-id", 0, "Optional specific review record ID")
	complete := fs.Bool("complete", false, "When verdict is approved, also mark task done")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true, "--verdict": true, "-verdict": true,
		"--reviewer": true, "-reviewer": true, "--note": true, "-note": true,
		"--review-id": true, "-review-id": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("task id is required")
	}
	tid, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}
	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	detail, err := st.SubmitTaskReview(tid, store.SubmitReviewInput{
		ReviewID: *reviewID,
		Reviewer: *reviewer,
		Verdict:  *verdict,
		Summary:  *note,
		Complete: *complete,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(detail)
	}
	fmt.Printf("Recorded %s review on #%d (status=%s)\n", *verdict, detail.ID, detail.Status)
	return nil
}

func runTaskNudge(args []string) error {
	fs := flag.NewFlagSet("task nudge", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	to := fs.String("to", "", "Target crew seat (scope.name) or session (s/<hex>); defaults to task assignee")
	policy := fs.String("policy", "", "Delivery policy (next_turn|no_wake)")
	note := fs.String("note", "", "Optional nudge note")
	actor := fs.String("actor", "", "Actor sending the nudge")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true, "--to": true, "-to": true,
		"--policy": true, "-policy": true, "--note": true, "-note": true, "--actor": true, "-actor": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) == 0 {
		return fmt.Errorf("task id is required")
	}
	tid, err := parseTaskIDArg(posArgs[0])
	if err != nil {
		return err
	}
	_, st, notifier, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	target := strings.TrimSpace(*to)
	if target == "" {
		if d, err := st.GetTaskDetail(tid); err == nil && d != nil {
			target = d.Assignee
		}
	}
	if target == "" {
		return fmt.Errorf("--to is required (task has no assignee)")
	}
	deliv, sendErr := notifier.SendManualNudge(context.Background(), tid, *actor, target, *policy, *note)
	if *asJSON {
		_ = writeJSON(map[string]any{"delivery": deliv, "error": errString(sendErr)})
		return sendErr
	}
	if sendErr != nil {
		return sendErr
	}
	fmt.Printf("Nudged %s (%s) about task #%d\n", deliv.TargetAddress, deliv.Policy, tid)
	return nil
}

func runTaskMilestone(args []string) error {
	if len(args) == 0 {
		args = []string{"list"}
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls":
		fs := flag.NewFlagSet("task milestone list", flag.ExitOnError)
		projectDir := fs.String("dir", ".", "Project directory")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(rest)
		_, st, _, err := openProjectStoreForCLI(*projectDir)
		if err != nil {
			return err
		}
		defer func() { _ = st.Close() }()
		list, err := st.ListMilestones()
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"milestones": list})
		}
		if len(list) == 0 {
			fmt.Println("No milestones.")
			return nil
		}
		for _, m := range list {
			fmt.Printf("#%-3d %-8s [%d/%d done] %s\n", m.ID, m.Status, m.DoneTasks, m.TotalTasks, m.Title)
		}
		return nil

	case "create", "new":
		fs := flag.NewFlagSet("task milestone create", flag.ExitOnError)
		projectDir := fs.String("dir", ".", "Project directory")
		title := fs.String("title", "", "Milestone title")
		desc := fs.String("description", "", "Description")
		due := fs.String("due", "", "Optional target/due date")
		docPath := fs.String("doc", "", "Optional linked spec doc path")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--dir": true, "-dir": true, "--title": true, "-title": true,
			"--description": true, "-description": true, "--due": true, "-due": true,
			"--doc": true, "-doc": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		finalTitle := strings.TrimSpace(*title)
		if finalTitle == "" && len(posArgs) > 0 {
			finalTitle = strings.Join(posArgs, " ")
		}
		_, st, _, err := openProjectStoreForCLI(*projectDir)
		if err != nil {
			return err
		}
		defer func() { _ = st.Close() }()
		ms, err := st.CreateMilestone(store.CreateMilestoneInput{
			Title:       finalTitle,
			Description: *desc,
			DueDate:     *due,
			DocPath:     *docPath,
		})
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(ms)
		}
		fmt.Printf("Created milestone #%d: %s\n", ms.ID, ms.Title)
		return nil

	case "update":
		fs := flag.NewFlagSet("task milestone update", flag.ExitOnError)
		projectDir := fs.String("dir", ".", "Project directory")
		title := fs.String("title", "", "Title")
		status := fs.String("status", "", "Status (open|done|archived)")
		desc := fs.String("description", "", "Description")
		due := fs.String("due", "", "Due date")
		docPath := fs.String("doc", "", "Doc path")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--dir": true, "-dir": true, "--title": true, "-title": true,
			"--status": true, "-status": true, "--description": true, "-description": true,
			"--due": true, "-due": true, "--doc": true, "-doc": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) == 0 {
			return fmt.Errorf("milestone id is required")
		}
		id, err := strconv.ParseInt(posArgs[0], 10, 64)
		if err != nil {
			return fmt.Errorf("invalid milestone id %q", posArgs[0])
		}
		visited := map[string]bool{}
		fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })
		var patch store.MilestonePatch
		if visited["title"] {
			patch.Title = title
		}
		if visited["status"] {
			patch.Status = status
		}
		if visited["description"] {
			patch.Description = desc
		}
		if visited["due"] {
			patch.DueDate = due
		}
		if visited["doc"] {
			patch.DocPath = docPath
		}
		_, st, _, err := openProjectStoreForCLI(*projectDir)
		if err != nil {
			return err
		}
		defer func() { _ = st.Close() }()
		ms, err := st.UpdateMilestone(id, patch)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(ms)
		}
		fmt.Printf("Updated milestone #%d: %s (%s)\n", ms.ID, ms.Title, ms.Status)
		return nil

	default:
		return fmt.Errorf("unknown milestone subcommand %q (expected list|create|update)", sub)
	}
}
