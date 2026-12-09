package main

import (
	"flag"
	"fmt"
	"os"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/imggen"
)

const imggenHubUsage = `usage: studio imggen hub <info|list|show|promote|use|detach> [flags] [--hub-dir DIR]

  info                                  Show the resolved hub library and this project's hub-backed entries
  list    [--kind workflow|dataset|model]
                                        List hub entries and which projects use them
  show    <hubId> [--kind ...]          Versions/runs and consumers of one hub entry
  promote <localId> [--kind ...] [--as hubId] [--copy-data] [--dry-run]
  promote --all [--copy-data] [--dry-run]
                                        Move project entries into the hub. Versions keep their numbers and the
                                        project entry becomes a hub-backed reference under the same ID, so links,
                                        runs, PNG tags and examples recorded in this project keep resolving.
  use     <hubId> [--kind ...] [--as localId] [--pin N]
                                        Reference a hub entry from this project (re-run to change/clear the pin)
  detach  <localId> [--kind ...]        Turn a hub-backed reference back into an independent project copy

--copy-data (datasets) copies image+caption folders into the hub; otherwise dataset versions are re-pointed at
the absolute project folder. All commands accept --project DIR and --json.`

func runImageGenHub(args []string) error {
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(imggenHubUsage)
		return nil
	}
	sub := args[0]
	rest := args[1:]

	fs := flag.NewFlagSet("imggen hub "+sub, flag.ExitOnError)
	proj := fs.String("project", ".", "Project directory")
	kind := fs.String("kind", "workflow", "Entry kind: workflow | dataset | model")
	as := fs.String("as", "", "Target ID (hub ID for promote, local ID for use)")
	pin := fs.Int("pin", 0, "Pin a hub version for this project (use); 0 follows hub activeVersion")
	all := fs.Bool("all", false, "Promote every project-local dataset, model, and workflow")
	copyData := fs.Bool("copy-data", false, "Datasets: copy image+caption folders into the hub")
	dryRun := fs.Bool("dry-run", false, "Report what would be promoted without changing anything")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
		"--project": true, "-project": true, "--kind": true, "-kind": true,
		"--as": true, "-as": true, "--pin": true, "-pin": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	cfg, repo, st, err := openImageGenEnv(*proj)
	if err != nil {
		return err
	}
	defer st.Close()
	hub := repo.Hub()
	if hub == nil {
		return fmt.Errorf("no hub library resolved (set --hub-dir, $%s, or imggen.hubDir in asset-studio.json)", imggen.HubDirEnv)
	}

	switch sub {
	case "info":
		wfs, _ := hub.ListWorkflows()
		dss, _ := hub.ListDatasets()
		mds, _ := hub.ListTrainingModels()
		localWFs, _ := repo.ListWorkflows()
		localDSs, _ := repo.ListDatasets()
		localMDs, _ := repo.ListTrainingModels()
		type stubRow struct {
			Kind, LocalID, HubRef string
			Pinned                int
		}
		var stubs []stubRow
		localCount := 0
		for _, w := range localWFs {
			if w.HubRef != "" {
				stubs = append(stubs, stubRow{"workflow", w.ID, w.HubRef, w.PinnedVersion})
			} else {
				localCount++
			}
		}
		for _, d := range localDSs {
			if d.HubRef != "" {
				stubs = append(stubs, stubRow{"dataset", d.ID, d.HubRef, d.PinnedVersion})
			} else {
				localCount++
			}
		}
		for _, m := range localMDs {
			if m.HubRef != "" {
				stubs = append(stubs, stubRow{"model", m.ID, m.HubRef, 0})
			} else {
				localCount++
			}
		}
		_, statErr := os.Stat(hub.RootDir())
		if *asJSON {
			return writeJSON(map[string]any{
				"hubDir":       hub.RootDir(),
				"hubExists":    statErr == nil,
				"project":      cfg.Project,
				"projectDir":   repo.BaseRel(),
				"hubCounts":    map[string]int{"workflows": len(wfs), "datasets": len(dss), "models": len(mds)},
				"projectLocal": localCount,
				"hubBacked":    stubs,
			})
		}
		state := ""
		if statErr != nil {
			state = " (not created yet; first promote creates it)"
		}
		fmt.Printf("Hub library: %s%s\n", hub.RootDir(), state)
		fmt.Printf("  %d workflows, %d datasets, %d LoRA models\n", len(wfs), len(dss), len(mds))
		fmt.Printf("Project %s (%s): %d project-local entries, %d hub-backed\n", cfg.Project, repo.BaseRel(), localCount, len(stubs))
		for _, s := range stubs {
			pinTxt := ""
			if s.Pinned > 0 {
				pinTxt = fmt.Sprintf(" pinned v%d", s.Pinned)
			}
			fmt.Printf("  %-8s %-26s -> hub:%s%s\n", s.Kind, s.LocalID, s.HubRef, pinTxt)
		}
		return nil

	case "list", "ls":
		type row struct {
			Kind      string               `json:"kind"`
			ID        string               `json:"id"`
			Name      string               `json:"name"`
			Active    int                  `json:"activeVersion,omitempty"`
			Latest    int                  `json:"latestVersion,omitempty"`
			From      string               `json:"promotedFrom,omitempty"`
			UsedHere  string               `json:"usedHereAs,omitempty"`
			Consumers []imggen.HubConsumer `json:"consumers"`
		}
		var rows []row
		want := strings.ToLower(strings.TrimSpace(*kind))
		explicitKind := false
		fs.Visit(func(f *flag.Flag) {
			if f.Name == "kind" {
				explicitKind = true
			}
		})
		include := func(k string) bool {
			return !explicitKind || strings.HasPrefix(k, strings.TrimSuffix(want, "s")) || (want == "lora" && k == "model")
		}
		if include("workflow") {
			list, _ := hub.ListWorkflows()
			for _, w := range list {
				rows = append(rows, row{"workflow", w.ID, w.Name, w.ActiveVersion, w.LatestVersion, w.PromotedFrom, repo.FindStubForHub("workflow", w.ID), hub.Consumers("workflow", w.ID)})
			}
		}
		if include("dataset") {
			list, _ := hub.ListDatasets()
			for _, d := range list {
				rows = append(rows, row{"dataset", d.ID, d.Name, d.ActiveVersion, d.LatestVersion, d.PromotedFrom, repo.FindStubForHub("dataset", d.ID), hub.Consumers("dataset", d.ID)})
			}
		}
		if include("model") {
			list, _ := hub.ListTrainingModels()
			for _, m := range list {
				rows = append(rows, row{"model", m.ID, m.Name, 0, 0, m.PromotedFrom, repo.FindStubForHub("model", m.ID), hub.Consumers("model", m.ID)})
			}
		}
		if *asJSON {
			return writeJSON(map[string]any{"hubDir": hub.RootDir(), "entries": rows})
		}
		if len(rows) == 0 {
			fmt.Printf("Hub library %s is empty. Promote with: studio imggen hub promote <id> (or --all)\n", hub.RootDir())
			return nil
		}
		for _, r := range rows {
			ver := ""
			if r.Latest > 0 {
				ver = fmt.Sprintf("v%d/v%d", r.Active, r.Latest)
			}
			here := ""
			if r.UsedHere != "" {
				here = " [used here as " + r.UsedHere + "]"
			}
			fmt.Printf("%-8s %-26s %-8s %d consumer(s)%s  %s\n", r.Kind, r.ID, ver, len(r.Consumers), here, r.Name)
		}
		return nil

	case "show":
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen hub show <hubId> [--kind workflow|dataset|model]")
		}
		id := posArgs[0]
		consumers := hub.Consumers(*kind, id)
		var payload map[string]any
		switch strings.ToLower(*kind) {
		case "dataset", "datasets", "ds":
			d, err := hub.GetDatasetDetail(id)
			if err != nil {
				return err
			}
			payload = map[string]any{"dataset": d.Dataset, "versions": d.Versions}
			if !*asJSON {
				fmt.Printf("hub dataset %s (%s) active v%d / latest v%d  trigger=%q\n", d.ID, d.Name, d.ActiveVersion, d.LatestVersion, d.TriggerToken)
				for _, v := range d.Versions {
					fmt.Printf("  v%-3d %-24s images=%d dir=%s\n", v.Version, v.Label, v.Stats.ImageCount, v.Storage.LocalDir)
				}
			}
		case "model", "models", "lora", "training":
			m, err := hub.GetTrainingModel(id)
			if err != nil {
				return err
			}
			runs, _ := hub.ListTrainingRuns(id)
			payload = map[string]any{"model": m, "runs": runs}
			if !*asJSON {
				fmt.Printf("hub model %s (%s) base=%s trigger=%q\n", m.ID, m.Name, m.BaseModel, m.TriggerToken)
				if m.Promoted != nil {
					fmt.Printf("  promoted: %s (run %s step %d)\n", m.Promoted.PublishedFilename, m.Promoted.RunID, m.Promoted.CheckpointStep)
				}
				for _, r := range runs {
					fmt.Printf("  run %-22s %d segments, %d steps\n", r.ID, len(r.Segments), r.Hyperparams.TotalSteps)
				}
			}
		default:
			d, err := hub.GetWorkflowDetail(id)
			if err != nil {
				return err
			}
			payload = map[string]any{"workflow": d.Workflow, "versions": d.Versions}
			if !*asJSON {
				fmt.Printf("hub workflow %s (%s) active v%d / latest v%d", d.ID, d.Name, d.ActiveVersion, d.LatestVersion)
				if d.PromotedFrom != "" {
					fmt.Printf("  promoted from %s", d.PromotedFrom)
				}
				fmt.Println()
				for _, v := range d.Versions {
					fmt.Printf("  v%-3d %-28s %s\n", v.Version, v.Label, v.ContentHash)
				}
			}
		}
		payload["consumers"] = consumers
		payload["hubDir"] = hub.RootDir()
		if *asJSON {
			return writeJSON(payload)
		}
		fmt.Printf("Consumers (%d):\n", len(consumers))
		for _, c := range consumers {
			fmt.Printf("  %-10s %-20s as %-24s since %s  %s\n", c.Mode, c.Project, c.LocalID, c.Since, c.ProjectRoot)
		}
		return nil

	case "promote":
		opts := imggen.PromoteOptions{HubID: *as, CopyData: *copyData, DryRun: *dryRun}
		var results []imggen.HubTransferResult
		if *all {
			if *as != "" || len(posArgs) > 0 {
				return fmt.Errorf("--all promotes everything under its own ID; do not pass an ID or --as")
			}
			results, err = repo.PromoteAllToHub(opts)
			if err != nil {
				return err
			}
		} else {
			if len(posArgs) < 1 {
				return fmt.Errorf("usage: studio imggen hub promote <localId> [--kind ...] [--as hubId] [--copy-data] | --all")
			}
			res, err := repo.PromoteToHub(*kind, posArgs[0], opts)
			if err != nil {
				return err
			}
			results = []imggen.HubTransferResult{*res}
		}
		if *asJSON {
			return writeJSON(map[string]any{"hubDir": hub.RootDir(), "results": results})
		}
		printHubResults(results)
		return nil

	case "use":
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen hub use <hubId> [--kind ...] [--as localId] [--pin N]")
		}
		res, err := repo.UseHub(*kind, strings.TrimPrefix(posArgs[0], "hub:"), *as, *pin)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(res)
		}
		pinTxt := "following hub active version"
		if *pin > 0 {
			pinTxt = fmt.Sprintf("pinned to v%d", *pin)
		}
		fmt.Printf("%s %q now references hub:%s (%s)\n", res.Kind, res.LocalID, res.HubID, pinTxt)
		return nil

	case "detach":
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen hub detach <localId> [--kind ...]")
		}
		res, err := repo.DetachFromHub(*kind, posArgs[0])
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(res)
		}
		fmt.Printf("%s %q detached from hub:%s into an independent project copy (%d files)\n", res.Kind, res.LocalID, res.HubID, res.FilesCopied)
		return nil

	default:
		return fmt.Errorf("unknown hub subcommand %q\n\n%s", sub, imggenHubUsage)
	}
}

func printHubResults(results []imggen.HubTransferResult) {
	promoted := 0
	for _, r := range results {
		switch {
		case r.Skipped:
			fmt.Printf("  skip     %-8s %-26s %s\n", r.Kind, r.LocalID, r.Reason)
		case r.DryRun:
			fmt.Printf("  would    %-8s %-26s -> hub:%s (%d files)\n", r.Kind, r.LocalID, r.HubID, r.FilesCopied)
		default:
			promoted++
			extra := ""
			if r.DataCopied > 0 {
				extra = fmt.Sprintf(", %d dataset files", r.DataCopied)
			}
			fmt.Printf("  promoted %-8s %-26s -> hub:%s (%d files%s)\n", r.Kind, r.LocalID, r.HubID, r.FilesCopied, extra)
		}
	}
	if len(results) > 0 && !results[0].DryRun {
		fmt.Printf("%d promoted into %s; project entries are now hub-backed references (links & history preserved)\n", promoted, results[0].HubDir)
	}
}
