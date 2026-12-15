package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/catalog"
	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/docs"
	"github.com/FuzzySlipper/asset-studio/internal/imggen"
	"github.com/FuzzySlipper/asset-studio/internal/packstore"
	"github.com/FuzzySlipper/asset-studio/internal/providers/comfy"
	"github.com/FuzzySlipper/asset-studio/internal/store"
)

func runImageGen(args []string) error {
	const usage = `usage: studio imggen <workflow|run|link|scan|stale|examples|runs|hosts|dataset|training|hub> [args] [--hub-dir DIR]

Subcommands:
  workflow   Manage versioned image-gen workflows (list|show|create|update|diff|render|export|pin)
  run        Render & execute a workflow version on ComfyUI with full observability & PNG tagging
  link       Tie image files or catalog assets to a workflow[@vN]
  scan       Scan project PNGs for asset_studio tags or ComfyUI graph fingerprints
  stale      List linked images whose canonical Wiki concept pages changed since generation
  examples   List linked example images for a workflow[@vN]
  runs       List or record observable generation runs (list|record)
  hosts      Read-only ComfyUI host status, queue depth, and LoRA presence check
  dataset    Manage versioned LoRA training datasets (list|show|create|update|validate)
  training   Manage LoRA models, segmented JSONL runs, evals, and promotions (list|show|create|import-jsonl|link-eval|promote)
  hub        Centralized hub library shared by all projects (info|list|show|promote|use|detach)

Workflow refs accept "hub:<id>[@vN]" anywhere a workflow is expected (adopted into the project on first use).
Hub location: --hub-dir > $ASSET_STUDIO_IMGGEN_HUB > asset-studio.json imggen.hubDir > ~/.local/share/asset-studio/imggen-hub
Migrating existing image-gen tooling: asset-studio/docs/imggen/migrating.md`

	args = stripHubDirFlag(args)
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "hub":
		return runImageGenHub(rest)
	case "workflow", "wf":
		return runImageGenWorkflow(rest)
	case "run":
		return runImageGenExecute(rest)
	case "link":
		return runImageGenLink(rest)
	case "scan":
		return runImageGenScan(rest)
	case "stale":
		return runImageGenStale(rest)
	case "examples":
		return runImageGenExamples(rest)
	case "runs":
		return runImageGenRuns(rest)
	case "hosts":
		return runImageGenHosts(rest)
	case "dataset", "datasets":
		return runImageGenDataset(rest)
	case "training", "train", "lora":
		return runImageGenTraining(rest)
	default:
		return fmt.Errorf("unknown imggen subcommand %q\n\n%s", sub, usage)
	}
}

func openImageGenEnv(projectDir string) (*config.ProjectConfig, *imggen.Repo, *store.Store, error) {
	if strings.TrimSpace(projectDir) == "" {
		projectDir = "."
	}
	cfg, err := config.LoadProject(projectDir)
	if err != nil {
		return nil, nil, nil, err
	}
	ps := packstore.New(cfg.RootDir)
	ps.SetReadOnlyPaths(cfg.ReadOnlyPaths())
	repo := imggen.NewRepo(cfg.RootDir, cfg.ImageGen.Dir, ps)
	if hubDir := imggen.ResolveHubDir(imggenHubDirFlag, cfg); hubDir != "" {
		repo.AttachHub(imggen.OpenHubRepo(hubDir), cfg.Project)
	}
	st, err := store.Open(cfg.ResolvePath(cfg.Stores.SQLite), cfg.ResolvePath(cfg.Stores.ConceptImages))
	if err != nil {
		return nil, nil, nil, err
	}
	return cfg, repo, st, nil
}

// imggenHubDirFlag is the global `--hub-dir` override accepted anywhere in `studio imggen ...`.
var imggenHubDirFlag string

// stripHubDirFlag removes `--hub-dir X` / `--hub-dir=X` from args and stores it globally.
func stripHubDirFlag(args []string) []string {
	out := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--hub-dir" || a == "-hub-dir":
			if i+1 < len(args) {
				imggenHubDirFlag = args[i+1]
				i++
			}
		case strings.HasPrefix(a, "--hub-dir=") || strings.HasPrefix(a, "-hub-dir="):
			imggenHubDirFlag = a[strings.Index(a, "=")+1:]
		default:
			out = append(out, a)
		}
	}
	return out
}

// adoptHubRef maps "hub:<hubId>" to the project's existing stub for that hub workflow, or adopts it into the
// project (`hub use`) on first use. Plain project IDs pass through unchanged.
func adoptHubRef(repo *imggen.Repo, id string) (string, error) {
	if !strings.HasPrefix(id, "hub:") {
		return id, nil
	}
	hubID := strings.TrimPrefix(id, "hub:")
	if local := repo.FindStubForHub("workflow", hubID); local != "" {
		return local, nil
	}
	res, err := repo.UseHub("workflow", hubID, "", 0)
	if err != nil {
		return "", err
	}
	fmt.Fprintf(os.Stderr, "studio imggen: adopted hub:%s into project as %q (hub-backed reference)\n", hubID, res.LocalID)
	return res.LocalID, nil
}

func pngTagHub(repo *imggen.Repo, wfID string) string {
	if wf, err := repo.GetWorkflow(wfID); err == nil {
		return wf.HubRef
	}
	return ""
}

// parseWorkflowRef splits "rd-character-front@v3" or "rd-character-front" into (id, version).
func parseWorkflowRef(raw string) (string, int, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", 0, fmt.Errorf("workflow id is required")
	}
	if idx := strings.LastIndex(raw, "@"); idx > 0 {
		id := raw[:idx]
		vStr := strings.TrimPrefix(strings.TrimPrefix(raw[idx+1:], "v"), "V")
		v, err := strconv.Atoi(vStr)
		if err != nil || v <= 0 {
			return "", 0, fmt.Errorf("invalid version in %q", raw)
		}
		return id, v, nil
	}
	return raw, 0, nil
}

func parseKVFlags(items []string) map[string]any {
	out := make(map[string]any, len(items))
	for _, it := range items {
		k, v, ok := strings.Cut(it, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		if k == "" {
			continue
		}
		if f, err := strconv.ParseFloat(v, 64); err == nil && !strings.ContainsAny(v, " \t") && strings.Contains(v, ".") {
			out[k] = f
		} else {
			out[k] = v
		}
	}
	return out
}

func parseVarSpecs(items []string) []imggen.PromptVariable {
	out := make([]imggen.PromptVariable, 0, len(items))
	for _, spec := range items {
		parts := strings.Split(spec, ":")
		name := strings.TrimSpace(parts[0])
		if name == "" {
			continue
		}
		v := imggen.PromptVariable{Name: name, Label: name, Type: "string"}
		if len(parts) >= 2 && strings.TrimSpace(parts[1]) != "" {
			v.Type = strings.TrimSpace(parts[1])
		}
		for _, extra := range parts[2:] {
			extra = strings.TrimSpace(extra)
			if extra == "required" {
				v.Required = true
			} else if strings.Contains(extra, ",") {
				v.Options = strings.Split(extra, ",")
			} else if extra != "" {
				v.Default = extra
			}
		}
		out = append(out, v)
	}
	return out
}

func parseSeedList(raw string) ([]int64, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return []int64{1}, nil
	}
	if strings.Contains(raw, "-") && !strings.Contains(raw, ",") {
		a, b, ok := strings.Cut(raw, "-")
		if ok {
			start, err1 := strconv.ParseInt(strings.TrimSpace(a), 10, 64)
			end, err2 := strconv.ParseInt(strings.TrimSpace(b), 10, 64)
			if err1 == nil && err2 == nil && end >= start && end-start < 500 {
				out := make([]int64, 0, end-start+1)
				for s := start; s <= end; s++ {
					out = append(out, s)
				}
				return out, nil
			}
		}
	}
	parts := strings.Split(raw, ",")
	out := make([]int64, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		n, err := strconv.ParseInt(p, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("invalid seed %q: %w", p, err)
		}
		out = append(out, n)
	}
	return out, nil
}

func readPromptTemplate(path string) (*imggen.PromptTemplate, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var pt imggen.PromptTemplate
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&pt); err != nil {
		return nil, fmt.Errorf("parse prompt template %s: %w", path, err)
	}
	for i, s := range pt.Sections {
		if strings.TrimSpace(s.ID) == "" {
			return nil, fmt.Errorf("prompt template %s: sections[%d] needs an id", path, i)
		}
		if s.Role != "generic" && s.Role != "variable" {
			return nil, fmt.Errorf("prompt template %s: section %q role must be generic or variable", path, s.ID)
		}
	}
	return &pt, nil
}

func readJSONMap(path string) (map[string]any, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	return m, nil
}

// --- Workflow subcommands ---

func runImageGenWorkflow(args []string) error {
	const usage = "usage: studio imggen workflow <list|show|create|update|diff|render|export|pin> [flags]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "pin":
		fs := flag.NewFlagSet("imggen workflow pin", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{"--project": true})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 2 {
			return fmt.Errorf("usage: studio imggen workflow pin <id> <vN|0>   (0 = follow the hub's active version)")
		}
		n, err := strconv.Atoi(strings.TrimPrefix(posArgs[1], "v"))
		if err != nil || n < 0 {
			return fmt.Errorf("version must be a non-negative integer")
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		wfID, err := adoptHubRef(repo, posArgs[0])
		if err != nil {
			return err
		}
		wf, err := repo.UpdateWorkflowMeta(wfID, imggen.WorkflowMetaPatch{ActiveVersion: &n})
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"workflow": wf})
		}
		if wf.HubRef != "" && wf.PinnedVersion == 0 {
			fmt.Printf("%s now follows hub:%s active (v%d)\n", wf.ID, wf.HubRef, wf.ActiveVersion)
		} else {
			fmt.Printf("%s active version for this project: v%d\n", wf.ID, wf.ActiveVersion)
		}
		return nil

	case "list", "ls":
		fs := flag.NewFlagSet("imggen workflow list", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		tag := fs.String("tag", "", "Filter by tag")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(rest)

		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		list, err := repo.ListWorkflows()
		if err != nil {
			return err
		}
		stats, _ := st.CountImageGenLinksByWorkflow()
		filtered := make([]map[string]any, 0, len(list))
		for _, wf := range list {
			if *tag != "" {
				has := false
				for _, t := range wf.Tags {
					if strings.EqualFold(t, *tag) {
						has = true
						break
					}
				}
				if !has {
					continue
				}
			}
			filtered = append(filtered, map[string]any{
				"workflow":     wf,
				"exampleCount": stats[wf.ID].Total,
			})
		}
		if *asJSON {
			return writeJSON(map[string]any{"dir": repo.BaseRel(), "workflows": filtered})
		}
		if len(filtered) == 0 {
			fmt.Printf("No workflows in %s\n", repo.BaseRel())
			return nil
		}
		for _, row := range filtered {
			wf := row["workflow"].(imggen.WorkflowListItem)
			cnt := row["exampleCount"].(int)
			scope := "project"
			if wf.HubRef != "" {
				scope = "hub:" + wf.HubRef
				if wf.PinnedVersion > 0 {
					scope += fmt.Sprintf(" (pinned, hub v%d)", wf.HubActiveVersion)
				}
			}
			fmt.Printf("%-28s v%-2d (latest v%d)  [%s]  %d examples  %-22s %s\n", wf.ID, wf.ActiveVersion, wf.LatestVersion, wf.Engine, cnt, scope, wf.Name)
		}
		return nil

	case "show":
		fs := flag.NewFlagSet("imggen workflow show", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{"--project": true, "-project": true})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen workflow show <id>[@vN]")
		}
		wfID, verNum, err := parseWorkflowRef(posArgs[0])
		if err != nil {
			return err
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		if wfID, err = adoptHubRef(repo, wfID); err != nil {
			return err
		}
		detail, err := repo.GetWorkflowDetail(wfID)
		if err != nil {
			return err
		}
		ver, err := repo.GetVersion(wfID, verNum)
		if err != nil {
			return err
		}
		examples, _ := st.ListImageGenLinks(store.ImageGenLinkFilter{WorkflowID: wfID, Version: verNum})
		if *asJSON {
			return writeJSON(map[string]any{"workflow": detail.Workflow, "version": ver, "versions": detail.Versions, "exampleCount": len(examples)})
		}
		fmt.Printf("%s (%s) — v%d [%s]\n", detail.Name, detail.ID, ver.Version, ver.Label)
		if ver.Changelog != "" {
			fmt.Printf("  Changelog: %s\n", ver.Changelog)
		}
		if ver.Summary.Resolution != nil {
			fmt.Printf("  Resolution: %dx%d\n", ver.Summary.Resolution.Width, ver.Summary.Resolution.Height)
		}
		for _, l := range ver.Summary.LoRAs {
			fmt.Printf("  LoRA: %s @ %.2f\n", l.Name, l.StrengthModel)
		}
		fmt.Printf("  Examples linked: %d\n", len(examples))
		return nil

	case "create":
		fs := flag.NewFlagSet("imggen workflow create", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		name := fs.String("name", "", "Human display name")
		desc := fs.String("description", "", "Workflow description")
		category := fs.String("category", "", "Category (character-concept, tileable-texture, etc.)")
		engine := fs.String("engine", "", "comfyui | external")
		label := fs.String("label", "", "Version v1 short label")
		changelog := fs.String("changelog", "Initial version", "Changelog note")
		author := fs.String("author", "", "Author name")
		apiGraphPath := fs.String("api-graph", "", "Path to ComfyUI API prompt JSON")
		uiGraphPath := fs.String("ui-graph", "", "Optional path to ComfyUI UI workflow JSON")
		fromPNG := fs.String("from-png", "", "Extract ComfyUI API/UI graph and prompt from a PNG")
		stylePrompt := fs.String("style-prompt", "", "Generic style prompt block")
		subjectTmpl := fs.String("subject-template", "", "Optional subject slot template (e.g. '{{brief}}')")
		negative := fs.String("negative", "", "Negative prompt")
		notes := fs.String("notes", "", "Operational notes/gotchas")
		ptFile := fs.String("prompt-template", "", "Full PromptTemplate JSON (sections/variables/targets/negativePrompt); overrides --style-prompt/--subject-template/--var")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		var tags, varSpecs multiStringFlag
		fs.Var(&tags, "tag", "Workflow tag (repeatable)")
		fs.Var(&varSpecs, "var", "Prompt variable spec name[:type[:required]] (repeatable)")
		var assetSpecs multiStringFlag
		fs.Var(&assetSpecs, "asset", "Workflow asset FILE[:role[:nodeId[:input]]] copied into assets/ (repeatable)")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--project": true, "--name": true, "--description": true, "--category": true,
			"--engine": true, "--label": true, "--changelog": true, "--author": true,
			"--api-graph": true, "--ui-graph": true, "--from-png": true,
			"--style-prompt": true, "--subject-template": true, "--negative": true,
			"--notes": true, "--tag": true, "--var": true, "--prompt-template": true, "--asset": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen workflow create <slug> [flags]")
		}

		var apiGraph, uiGraph map[string]any
		var extractedPrompt, extractedNeg string
		if *fromPNG != "" {
			raw, err := os.ReadFile(*fromPNG)
			if err != nil {
				return err
			}
			prov := imggen.ExtractPNGProvenance(raw)
			if prov == nil {
				return fmt.Errorf("no ComfyUI metadata found in %s", *fromPNG)
			}
			apiGraph = prov.APIGraph
			uiGraph = prov.UIGraph
			extractedPrompt = prov.Prompt
			extractedNeg = prov.NegativePrompt
		}
		if *apiGraphPath != "" {
			var err error
			apiGraph, err = readJSONMap(*apiGraphPath)
			if err != nil {
				return err
			}
		}
		if *uiGraphPath != "" {
			var err error
			uiGraph, err = readJSONMap(*uiGraphPath)
			if err != nil {
				return err
			}
		}

		pt := imggen.PromptTemplate{
			NegativePrompt: *negative,
			Variables:      parseVarSpecs(varSpecs),
		}
		if *stylePrompt != "" {
			pt.Sections = append(pt.Sections, imggen.PromptSection{ID: "style", Label: "Style", Role: "generic", Text: *stylePrompt})
		}
		if *subjectTmpl != "" {
			pt.Sections = append(pt.Sections, imggen.PromptSection{ID: "subject", Label: "Subject", Role: "variable", Text: *subjectTmpl})
		}
		if len(pt.Sections) == 0 && extractedPrompt != "" {
			pt.Sections = append(pt.Sections, imggen.PromptSection{ID: "style", Label: "Base Prompt", Role: "generic", Text: extractedPrompt})
		}
		if pt.NegativePrompt == "" && extractedNeg != "" {
			pt.NegativePrompt = extractedNeg
		}
		if *ptFile != "" {
			loaded, err := readPromptTemplate(*ptFile)
			if err != nil {
				return err
			}
			pt = *loaded
		}

		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		var aux []imggen.AuxiliaryAsset
		if len(assetSpecs) > 0 {
			if _, err := repo.GetWorkflow(posArgs[0]); err == nil {
				return fmt.Errorf("workflow %q already exists (use `workflow update` to add a version)", posArgs[0])
			}
			if aux, err = repo.StageWorkflowAssets(posArgs[0], assetSpecs, apiGraph); err != nil {
				return err
			}
		}
		wf, ver, err := repo.CreateWorkflow(imggen.CreateWorkflowInput{
			ID:              posArgs[0],
			Name:            *name,
			Description:     *desc,
			Category:        *category,
			Engine:          *engine,
			Tags:            tags,
			Label:           *label,
			Changelog:       *changelog,
			Author:          *author,
			PromptTemplate:  pt,
			APIGraph:        apiGraph,
			UIGraph:         uiGraph,
			Notes:           *notes,
			AuxiliaryAssets: aux,
		})
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"workflow": wf, "version": ver})
		}
		fmt.Printf("Created workflow %s v%d (%s)\n", wf.ID, ver.Version, ver.ContentHash)
		return nil

	case "update":
		fs := flag.NewFlagSet("imggen workflow update", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		label := fs.String("label", "", "New version label")
		changelog := fs.String("changelog", "", "What changed in this version")
		author := fs.String("author", "", "Author name")
		apiGraphPath := fs.String("api-graph", "", "Updated ComfyUI API graph JSON")
		uiGraphPath := fs.String("ui-graph", "", "Updated ComfyUI UI workflow JSON")
		fromPNG := fs.String("from-png", "", "Extract updated graph from a ComfyUI PNG")
		stylePrompt := fs.String("style-prompt", "", "Replace style section text")
		negative := fs.String("negative", "", "Update negative prompt")
		notes := fs.String("notes", "", "Update operational notes")
		ptFile := fs.String("prompt-template", "", "Replace the whole PromptTemplate with this JSON file")
		setActive := fs.Bool("set-active", true, "Set the new version as activeVersion")
		var updAssets multiStringFlag
		fs.Var(&updAssets, "asset", "Add/replace workflow asset FILE[:role[:nodeId[:input]]] (repeatable)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--project": true, "--label": true, "--changelog": true, "--author": true,
			"--api-graph": true, "--ui-graph": true, "--from-png": true,
			"--style-prompt": true, "--negative": true, "--notes": true, "--prompt-template": true, "--asset": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen workflow update <slug> [flags]")
		}

		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()

		in := imggen.CreateVersionInput{
			Label:     *label,
			Changelog: *changelog,
			Author:    *author,
			SetActive: *setActive,
		}
		if *fromPNG != "" {
			raw, err := os.ReadFile(*fromPNG)
			if err != nil {
				return err
			}
			prov := imggen.ExtractPNGProvenance(raw)
			if prov == nil {
				return fmt.Errorf("no ComfyUI metadata found in %s", *fromPNG)
			}
			in.APIGraph = prov.APIGraph
			in.UIGraph = prov.UIGraph
		}
		if *apiGraphPath != "" {
			g, err := readJSONMap(*apiGraphPath)
			if err != nil {
				return err
			}
			in.APIGraph = g
		}
		if *uiGraphPath != "" {
			g, err := readJSONMap(*uiGraphPath)
			if err != nil {
				return err
			}
			in.UIGraph = g
		}
		if *stylePrompt != "" || *negative != "" {
			curVer, err := repo.GetVersion(posArgs[0], 0)
			if err != nil {
				return err
			}
			pt := curVer.PromptTemplate
			if *stylePrompt != "" {
				updated := false
				for i := range pt.Sections {
					if pt.Sections[i].ID == "style" || pt.Sections[i].Role == "generic" {
						pt.Sections[i].Text = *stylePrompt
						updated = true
						break
					}
				}
				if !updated {
					pt.Sections = append([]imggen.PromptSection{{ID: "style", Label: "Style", Role: "generic", Text: *stylePrompt}}, pt.Sections...)
				}
			}
			if *negative != "" {
				pt.NegativePrompt = *negative
			}
			in.PromptTemplate = &pt
		}
		if *ptFile != "" {
			loaded, err := readPromptTemplate(*ptFile)
			if err != nil {
				return err
			}
			in.PromptTemplate = loaded
		}
		if *notes != "" {
			n := *notes
			in.Notes = &n
		}
		if len(updAssets) > 0 {
			cur, err := repo.GetVersion(posArgs[0], 0)
			if err != nil {
				return err
			}
			graph := in.APIGraph
			if graph == nil {
				graph, _ = repo.GetAPIGraph(posArgs[0], cur.Version)
			}
			added, err := repo.StageWorkflowAssets(posArgs[0], updAssets, graph)
			if err != nil {
				return err
			}
			in.AuxiliaryAssets = imggen.MergeAuxiliaryAssets(cur.Graph.AuxiliaryAssets, added)
		}

		wf, ver, err := repo.CreateVersion(posArgs[0], in)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"workflow": wf, "version": ver})
		}
		fmt.Printf("Published %s v%d (active: v%d, hash: %s)\n", wf.ID, ver.Version, wf.ActiveVersion, ver.ContentHash)
		return nil

	case "diff":
		fs := flag.NewFlagSet("imggen workflow diff", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{"--project": true})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 3 {
			return fmt.Errorf("usage: studio imggen workflow diff <slug> <vFrom> <vTo>")
		}
		fromV, err1 := strconv.Atoi(strings.TrimPrefix(posArgs[1], "v"))
		toV, err2 := strconv.Atoi(strings.TrimPrefix(posArgs[2], "v"))
		if err1 != nil || err2 != nil {
			return fmt.Errorf("versions must be integers like 1 2 or v1 v2")
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		va, err := repo.GetVersion(posArgs[0], fromV)
		if err != nil {
			return err
		}
		vb, err := repo.GetVersion(posArgs[0], toV)
		if err != nil {
			return err
		}
		diff := imggen.DiffVersions(va, vb)
		if *asJSON {
			return writeJSON(diff)
		}
		fmt.Printf("Diff %s v%d -> v%d (structureChanged=%v)\n", diff.WorkflowID, diff.FromVersion, diff.ToVersion, diff.StructureChanged)
		for _, ld := range diff.LoRAs {
			fmt.Printf("  LoRA %-8s %s\n", ld.Change, ld.Name)
		}
		for _, sc := range diff.ScalarChanges {
			fmt.Printf("  %-18s %v -> %v\n", sc.Field, sc.From, sc.To)
		}
		for _, ps := range diff.PromptSections {
			fmt.Printf("  Prompt %-8s section %q\n", ps.Change, ps.ID)
		}
		return nil

	case "render":
		fs := flag.NewFlagSet("imggen workflow render", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		seed := fs.Int64("seed", 1, "Seed to inject")
		outPath := fs.String("out", "", "Optional output file for rendered ComfyUI API graph JSON")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		var kvVars, conceptFlags multiStringFlag
		fs.Var(&kvVars, "var", "Variable assignment key=value (repeatable)")
		fs.Var(&conceptFlags, "concept", "Bind canonical Wiki concept ID/alias/path for {{concept.*}} (repeatable)")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--project": true, "--seed": true, "--out": true, "--var": true, "--concept": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen workflow render <slug>[@vN] [--concept id] [--var k=v ...]")
		}
		wfID, verNum, err := parseWorkflowRef(posArgs[0])
		if err != nil {
			return err
		}
		cfg, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		if wfID, err = adoptHubRef(repo, wfID); err != nil {
			return err
		}
		ver, err := repo.GetVersion(wfID, verNum)
		if err != nil {
			return err
		}
		vars := parseKVFlags(kvVars)
		docsRepo := docs.NewRepo(cfg)
		mergedVars, conceptRefs, unresolvedConcepts := imggen.ResolveConceptVars(ver.PromptTemplate, vars, conceptFlags, docsRepo)
		if len(unresolvedConcepts) > 0 {
			return fmt.Errorf("unresolved wiki concepts: %s", strings.Join(unresolvedConcepts, ", "))
		}
		apiGraph, _ := repo.GetAPIGraph(wfID, ver.Version)
		tag := &imggen.PNGTag{Schema: 1, Project: cfg.Project, Workflow: wfID, Version: ver.Version, VersionHash: ver.ContentHash, Hub: pngTagHub(repo, wfID), Vars: vars, Concepts: conceptRefs}
		var renderedGraph map[string]any
		var extra map[string]any
		var fullPrompt, negPrompt string
		if len(apiGraph) > 0 {
			renderedGraph, fullPrompt, negPrompt, extra, err = imggen.RenderGraph(apiGraph, ver, mergedVars, seed, nil, tag)
			if err != nil {
				return err
			}
		} else {
			var missing []string
			fullPrompt, negPrompt, _, missing = imggen.RenderPrompt(ver.PromptTemplate, mergedVars)
			if len(missing) > 0 {
				return fmt.Errorf("missing required variables: %s", strings.Join(missing, ", "))
			}
		}
		if *outPath != "" && len(renderedGraph) > 0 {
			raw, _ := json.MarshalIndent(renderedGraph, "", "  ")
			if err := os.WriteFile(*outPath, append(raw, '\n'), 0o644); err != nil {
				return err
			}
		}
		if *asJSON {
			return writeJSON(map[string]any{
				"workflowId":     wfID,
				"version":        ver.Version,
				"renderedPrompt": fullPrompt,
				"negativePrompt": negPrompt,
				"conceptRefs":    conceptRefs,
				"apiGraph":       renderedGraph,
				"extraPngInfo":   extra,
			})
		}
		fmt.Println(fullPrompt)
		return nil

	case "export":
		fs := flag.NewFlagSet("imggen workflow export", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		format := fs.String("format", "api", "Graph format: api | ui")
		outPath := fs.String("out", "", "Output path (stdout if omitted)")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--project": true, "--format": true, "--out": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen workflow export <slug>[@vN] [--format api|ui] [--out file.json]")
		}
		wfID, verNum, err := parseWorkflowRef(posArgs[0])
		if err != nil {
			return err
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		if wfID, err = adoptHubRef(repo, wfID); err != nil {
			return err
		}
		var g map[string]any
		if *format == "ui" {
			g, err = repo.GetUIGraph(wfID, verNum)
		} else {
			g, err = repo.GetAPIGraph(wfID, verNum)
		}
		if err != nil {
			return err
		}
		if len(g) == 0 {
			return fmt.Errorf("no %s graph stored for %s", *format, posArgs[0])
		}
		raw, _ := json.MarshalIndent(g, "", "  ")
		raw = append(raw, '\n')
		if *outPath != "" {
			return os.WriteFile(*outPath, raw, 0o644)
		}
		_, err = os.Stdout.Write(raw)
		return err

	default:
		return fmt.Errorf("unknown workflow subcommand %q\n%s", sub, usage)
	}
}

// --- Observable CLI Execution (`studio imggen run`) ---

func runImageGenExecute(args []string) error {
	fs := flag.NewFlagSet("imggen run", flag.ExitOnError)
	proj := fs.String("project", ".", "Project directory")
	hostOpt := fs.String("host", "", "Host ID from asset-studio.json or ComfyUI URL")
	seedsStr := fs.String("seeds", "1", "Comma list or range (e.g. 1-4 or 1,2,3)")
	outDir := fs.String("out-dir", ".", "Output directory for generated images")
	prefix := fs.String("prefix", "out", "Filename prefix for saved images")
	link := fs.Bool("link", true, "Auto-link outputs to workflow version in Studio SQLite")
	featured := fs.Bool("featured", false, "Mark linked outputs as featured")
	timeoutSec := fs.Int("timeout", 600, "Per-seed ComfyUI timeout seconds")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	var kvVars, uploads, conceptFlags multiStringFlag
	fs.Var(&kvVars, "var", "Prompt variable key=value (repeatable)")
	fs.Var(&uploads, "upload", "Input image file to upload before queueing (repeatable)")
	fs.Var(&conceptFlags, "concept", "Bind canonical Wiki concept ID/alias/path for {{concept.*}} & staleness tracking (repeatable)")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--project": true, "--host": true, "--seeds": true, "--out-dir": true,
		"--prefix": true, "--timeout": true, "--var": true, "--upload": true, "--concept": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 1 {
		return fmt.Errorf("usage: studio imggen run <slug>[@vN] [--concept id] [--var k=v ...] [--seeds 1-4] [--host ...] [--out-dir ...]")
	}
	wfID, verNum, err := parseWorkflowRef(posArgs[0])
	if err != nil {
		return err
	}
	seeds, err := parseSeedList(*seedsStr)
	if err != nil {
		return err
	}
	cfg, repo, st, err := openImageGenEnv(*proj)
	if err != nil {
		return err
	}
	defer st.Close()
	if wfID, err = adoptHubRef(repo, wfID); err != nil {
		return err
	}
	ver, err := repo.GetVersion(wfID, verNum)
	if err != nil {
		return err
	}
	apiGraph, err := repo.GetAPIGraph(wfID, ver.Version)
	if err != nil || len(apiGraph) == 0 {
		return fmt.Errorf("workflow %s@v%d has no executable ComfyUI API graph", wfID, ver.Version)
	}

	hostID, hostURL := resolveRunHost(cfg, *hostOpt)
	vars := parseKVFlags(kvVars)
	docsRepo := docs.NewRepo(cfg)
	mergedVars, conceptRefs, unresolvedConcepts := imggen.ResolveConceptVars(ver.PromptTemplate, vars, conceptFlags, docsRepo)
	if len(unresolvedConcepts) > 0 {
		return fmt.Errorf("unresolved wiki concepts: %s", strings.Join(unresolvedConcepts, ", "))
	}
	storeConceptRefs := make([]store.ConceptRef, len(conceptRefs))
	for i, c := range conceptRefs {
		storeConceptRefs[i] = store.ConceptRef{ID: c.ID, Path: c.Path, Title: c.Title, SHA256: c.SHA256}
	}
	seedStrs := make([]string, len(seeds))
	for i, s := range seeds {
		seedStrs[i] = strconv.FormatInt(s, 10)
	}

	fullPrompt, _, _, missing := imggen.RenderPrompt(ver.PromptTemplate, mergedVars)
	if len(missing) > 0 {
		return fmt.Errorf("missing required variables: %s", strings.Join(missing, ", "))
	}

	started := time.Now().UTC()
	runRec, err := st.SaveImageGenRun(store.ImageGenRun{
		WorkflowID:      wfID,
		WorkflowVersion: ver.Version,
		Status:          "running",
		HostID:          hostID,
		HostURL:         hostURL,
		Vars:            vars,
		RenderedPrompt:  fullPrompt,
		Seeds:           seedStrs,
		Inputs:          uploads,
		ConceptRefs:     storeConceptRefs,
		TriggeredBy:     "cli",
		StartedAt:       started.Format(time.RFC3339),
	})
	if err != nil {
		return err
	}

	if err := os.MkdirAll(*outDir, 0o755); err != nil {
		return err
	}
	client := comfy.NewClient(hostURL)
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(*timeoutSec*len(seeds))*time.Second)
	defer cancel()

	// Upload explicit input files & workflow auxiliary assets
	for _, up := range uploads {
		if _, uerr := client.UploadImage(ctx, up, 3); uerr != nil {
			runRec.Status = "failed"
			runRec.Error = uerr.Error()
			runRec.FinishedAt = time.Now().UTC().Format(time.RFC3339)
			_, _ = st.SaveImageGenRun(*runRec)
			return uerr
		}
	}
	for _, aux := range ver.Graph.AuxiliaryAssets {
		auxAbs := filepath.Join(filepath.Dir(repo.WorkflowAssetsDir(wfID)), filepath.FromSlash(aux.Path))
		if _, statErr := os.Stat(auxAbs); statErr == nil {
			_, _ = client.UploadImage(ctx, auxAbs, 2)
		}
	}

	outputs := make([]store.ImageGenRunOutput, 0, len(seeds))
	tagHub := pngTagHub(repo, wfID)
	for _, seedVal := range seeds {
		s := seedVal
		tag := &imggen.PNGTag{
			Schema:      1,
			Project:     cfg.Project,
			Workflow:    wfID,
			Version:     ver.Version,
			VersionHash: ver.ContentHash,
			RunID:       runRec.ID,
			Hub:         tagHub,
			Vars:        vars,
			Concepts:    conceptRefs,
		}
		g, renderedPrompt, _, extra, rerr := imggen.RenderGraph(apiGraph, ver, mergedVars, &s, nil, tag)
		if rerr != nil {
			runRec.Status = "failed"
			runRec.Error = rerr.Error()
			runRec.FinishedAt = time.Now().UTC().Format(time.RFC3339)
			_, _ = st.SaveImageGenRun(*runRec)
			return rerr
		}
		promptID, qerr := client.QueuePromptWithExtra(ctx, g, extra)
		if qerr != nil {
			runRec.Status = "failed"
			runRec.Error = qerr.Error()
			runRec.FinishedAt = time.Now().UTC().Format(time.RFC3339)
			_, _ = st.SaveImageGenRun(*runRec)
			return qerr
		}
		runRec.ComfyPromptID = promptID
		_, _ = st.SaveImageGenRun(*runRec)

		imgs, werr := client.WaitForOutputs(ctx, promptID)
		if werr != nil {
			runRec.Status = "failed"
			runRec.Error = werr.Error()
			runRec.FinishedAt = time.Now().UTC().Format(time.RFC3339)
			_, _ = st.SaveImageGenRun(*runRec)
			return werr
		}
		for idx, ref := range imgs {
			fname := fmt.Sprintf("%s-s%d.png", *prefix, seedVal)
			if len(imgs) > 1 {
				fname = fmt.Sprintf("%s-s%d-%02d.png", *prefix, seedVal, idx)
			}
			dst := filepath.Join(*outDir, fname)
			if derr := client.DownloadImage(ctx, ref, dst); derr != nil {
				runRec.Status = "failed"
				runRec.Error = derr.Error()
				runRec.FinishedAt = time.Now().UTC().Format(time.RFC3339)
				_, _ = st.SaveImageGenRun(*runRec)
				return derr
			}
			raw, _ := os.ReadFile(dst)
			sum := sha256.Sum256(raw)
			sumHex := hex.EncodeToString(sum[:])

			relPath := dst
			if absDst, err := filepath.Abs(dst); err == nil {
				if rel, err := filepath.Rel(cfg.RootDir, absDst); err == nil && !strings.HasPrefix(rel, "..") {
					relPath = filepath.ToSlash(rel)
				}
			}

			var linkID string
			if *link {
				l, _ := linkFileIntoStudio(cfg, st, wfID, ver.Version, runRec.ID, dst, "", strconv.FormatInt(seedVal, 10), vars, renderedPrompt, storeConceptRefs, "run", *featured, "")
				if l != nil {
					linkID = l.ID
				}
			}
			outputs = append(outputs, store.ImageGenRunOutput{
				Path:   relPath,
				SHA256: sumHex,
				Seed:   strconv.FormatInt(seedVal, 10),
				LinkID: linkID,
			})
		}
	}

	finished := time.Now().UTC()
	runRec.Status = "completed"
	runRec.Outputs = outputs
	runRec.DurationMS = finished.Sub(started).Milliseconds()
	runRec.FinishedAt = finished.Format(time.RFC3339)
	_, _ = st.SaveImageGenRun(*runRec)

	if *asJSON {
		return writeJSON(map[string]any{"run": runRec})
	}
	fmt.Printf("Run %s completed (%d outputs in %.1fs)\n", runRec.ID, len(outputs), float64(runRec.DurationMS)/1000)
	for _, o := range outputs {
		fmt.Printf("  %s (seed %s)\n", o.Path, o.Seed)
	}
	return nil
}

func resolveRunHost(cfg *config.ProjectConfig, opt string) (string, string) {
	opt = strings.TrimSpace(opt)
	hosts := imggen.ResolveHosts(cfg)
	if opt != "" {
		for _, h := range hosts {
			if strings.EqualFold(h.ID, opt) {
				return h.ID, h.URL
			}
		}
		return opt, opt
	}
	if len(hosts) > 0 {
		return hosts[0].ID, hosts[0].URL
	}
	u := defaultComfyHost()
	return "default", u
}

func linkFileIntoStudio(
	cfg *config.ProjectConfig,
	st *store.Store,
	wfID string,
	version int,
	runID string,
	filePath string,
	explicitAssetID string,
	seed string,
	vars map[string]any,
	prompt string,
	conceptRefs []store.ConceptRef,
	matchSource string,
	featured bool,
	note string,
) (*store.ImageGenLink, error) {
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(raw)
	sumHex := hex.EncodeToString(sum[:])

	if prov := imggen.ExtractPNGProvenance(raw); prov != nil {
		if seed == "" && prov.Seed != "" {
			seed = prov.Seed
		}
		if prompt == "" && prov.Prompt != "" {
			prompt = prov.Prompt
		}
		if len(vars) == 0 && prov.Tag != nil && len(prov.Tag.Vars) > 0 {
			vars = prov.Tag.Vars
		}
		if len(conceptRefs) == 0 && prov.Tag != nil && len(prov.Tag.Concepts) > 0 {
			conceptRefs = make([]store.ConceptRef, len(prov.Tag.Concepts))
			for i, c := range prov.Tag.Concepts {
				conceptRefs[i] = store.ConceptRef{ID: c.ID, Path: c.Path, Title: c.Title, SHA256: c.SHA256}
			}
		}
	}

	absPath, _ := filepath.Abs(filePath)
	relPath := ""
	if rel, err := filepath.Rel(cfg.RootDir, absPath); err == nil && !strings.HasPrefix(rel, "..") {
		relPath = filepath.ToSlash(rel)
	}

	targetKind := "example"
	targetRef := ""
	storedFile := relPath
	if explicitAssetID != "" {
		targetKind = "catalog_asset"
		targetRef = explicitAssetID
	} else if relPath != "" {
		// Check if inside a configured mount; if so link as catalog_asset path, otherwise copy into examplesDir
		inMount := false
		for _, mc := range cfg.Mounts {
			mRoot := cfg.ResolvePath(mc.Path)
			if r, err := filepath.Rel(mRoot, absPath); err == nil && !strings.HasPrefix(r, "..") {
				inMount = true
				break
			}
		}
		if inMount {
			targetKind = "catalog_asset"
			targetRef = relPath
		}
	}

	if targetKind == "example" {
		exDir := cfg.ResolvePath(cfg.ImageGen.ExamplesDir)
		if err := os.MkdirAll(exDir, 0o755); err != nil {
			return nil, err
		}
		storedName := sumHex[:16] + "_" + filepath.Base(filePath)
		dst := filepath.Join(exDir, storedName)
		if _, err := os.Stat(dst); os.IsNotExist(err) {
			if err := os.WriteFile(dst, raw, 0o644); err != nil {
				return nil, err
			}
		}
		targetRef = storedName
		storedFile = storedName
	}

	return st.UpsertImageGenLink(store.ImageGenLink{
		WorkflowID:      wfID,
		WorkflowVersion: version,
		RunID:           runID,
		TargetKind:      targetKind,
		TargetRef:       targetRef,
		FilePath:        storedFile,
		SHA256:          sumHex,
		Seed:            seed,
		Vars:            vars,
		RenderedPrompt:  prompt,
		ConceptRefs:     conceptRefs,
		MatchSource:     matchSource,
		Featured:        featured,
		Note:            note,
	})
}

// --- Link / Scan / Stale / Examples / Runs / Hosts ---

func runImageGenLink(args []string) error {
	fs := flag.NewFlagSet("imggen link", flag.ExitOnError)
	proj := fs.String("project", ".", "Project directory")
	assetID := fs.String("asset-id", "", "Optional explicit catalog asset ID")
	seed := fs.String("seed", "", "Seed override (auto-extracted from PNG if omitted)")
	note := fs.String("note", "", "Optional note")
	featured := fs.Bool("featured", false, "Feature this example on the workflow")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	var kvVars, conceptFlags multiStringFlag
	fs.Var(&kvVars, "var", "Variable assignment key=value (repeatable)")
	fs.Var(&conceptFlags, "concept", "Attach canonical Wiki concept ID/alias/path for staleness tracking (repeatable)")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--project": true, "--asset-id": true, "--seed": true, "--note": true, "--var": true, "--concept": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 2 {
		return fmt.Errorf("usage: studio imggen link <slug>[@vN] <image-file...> [flags]")
	}
	wfID, verNum, err := parseWorkflowRef(posArgs[0])
	if err != nil {
		return err
	}
	cfg, repo, st, err := openImageGenEnv(*proj)
	if err != nil {
		return err
	}
	defer st.Close()
	if wfID, err = adoptHubRef(repo, wfID); err != nil {
		return err
	}
	ver, err := repo.GetVersion(wfID, verNum)
	if err != nil {
		return err
	}
	vars := parseKVFlags(kvVars)
	var conceptRefs []store.ConceptRef
	if len(conceptFlags) > 0 {
		docsRepo := docs.NewRepo(cfg)
		for _, cf := range conceptFlags {
			d, derr := docsRepo.Get(cf)
			if derr != nil {
				return fmt.Errorf("concept %q: %w", cf, derr)
			}
			conceptRefs = append(conceptRefs, store.ConceptRef{
				ID:     d.ID,
				Path:   d.Path,
				Title:  d.Title,
				SHA256: d.SHA256,
			})
		}
	}
	linked := make([]*store.ImageGenLink, 0, len(posArgs)-1)
	for _, fpath := range posArgs[1:] {
		l, err := linkFileIntoStudio(cfg, st, wfID, ver.Version, "", fpath, *assetID, *seed, vars, "", conceptRefs, "manual", *featured, *note)
		if err != nil {
			return err
		}
		linked = append(linked, l)
	}
	if *asJSON {
		return writeJSON(map[string]any{"linked": linked})
	}
	for _, l := range linked {
		fmt.Printf("Linked %s -> %s@v%d (%s)\n", l.TargetRef, l.WorkflowID, l.WorkflowVersion, l.ID)
	}
	return nil
}

func runImageGenStale(args []string) error {
	fs := flag.NewFlagSet("imggen stale", flag.ExitOnError)
	proj := fs.String("project", ".", "Project directory")
	concept := fs.String("concept", "", "Filter to a specific concept ID or path")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	cfg, _, st, err := openImageGenEnv(*proj)
	if err != nil {
		return err
	}
	defer st.Close()

	docsRepo := docs.NewRepo(cfg)
	links, err := st.ListImageGenLinks(store.ImageGenLinkFilter{ConceptRef: *concept, Limit: 2000})
	if err != nil {
		return err
	}

	type staleItem struct {
		Link          store.ImageGenLink        `json:"link"`
		StaleConcepts []imggen.StaleConceptInfo `json:"staleConcepts"`
	}
	staleList := make([]staleItem, 0)
	for _, l := range links {
		if len(l.ConceptRefs) == 0 {
			continue
		}
		igRefs := make([]imggen.ConceptRef, len(l.ConceptRefs))
		for i, c := range l.ConceptRefs {
			igRefs[i] = imggen.ConceptRef{ID: c.ID, Path: c.Path, Title: c.Title, SHA256: c.SHA256}
		}
		stale := imggen.CheckConceptStaleness(igRefs, docsRepo)
		if len(stale) > 0 {
			staleList = append(staleList, staleItem{Link: l, StaleConcepts: stale})
		}
	}
	if *asJSON {
		return writeJSON(map[string]any{"stale": staleList, "count": len(staleList)})
	}
	if len(staleList) == 0 {
		fmt.Println("No stale concept-linked images found.")
		return nil
	}
	for _, item := range staleList {
		names := make([]string, 0, len(item.StaleConcepts))
		for _, sc := range item.StaleConcepts {
			tag := sc.ID
			if tag == "" {
				tag = sc.Path
			}
			if sc.Missing {
				tag += " (deleted)"
			}
			names = append(names, tag)
		}
		fmt.Printf("%-28s %s@v%d  stale concepts: %s\n", item.Link.TargetRef, item.Link.WorkflowID, item.Link.WorkflowVersion, strings.Join(names, ", "))
	}
	fmt.Printf("\n%d stale image(s)\n", len(staleList))
	return nil
}

func runImageGenScan(args []string) error {
	fs := flag.NewFlagSet("imggen scan", flag.ExitOnError)
	proj := fs.String("project", ".", "Project directory")
	apply := fs.Bool("apply", false, "Persist detected links into Studio SQLite")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	cfg, repo, st, err := openImageGenEnv(*proj)
	if err != nil {
		return err
	}
	defer st.Close()
	snap, err := catalog.NewIndexer(cfg).Build()
	if err != nil {
		return err
	}
	type matchRow struct {
		AssetID     string `json:"assetId"`
		Path        string `json:"path"`
		WorkflowID  string `json:"workflowId"`
		Version     int    `json:"version"`
		MatchSource string `json:"matchSource"`
		Seed        string `json:"seed,omitempty"`
		Linked      bool   `json:"linked"`
	}
	matches := make([]matchRow, 0)
	scanned := 0
	for _, rec := range snap.Records {
		for _, f := range rec.RuntimeFiles {
			if f.Kind != "image" || !strings.HasSuffix(strings.ToLower(f.Path), ".png") {
				continue
			}
			scanned++
			raw, rerr := os.ReadFile(cfg.ResolvePath(f.Path))
			if rerr != nil {
				continue
			}
			prov := imggen.ExtractPNGProvenance(raw)
			if prov == nil {
				continue
			}
			var wfID, src string
			var verNum int
			var vars map[string]any
			if prov.HasAssetStudioTag && prov.Tag != nil {
				if id, v, ok := repo.ResolveTagWorkflow(prov.Tag); ok {
					wfID, verNum = id, v
				} else {
					wfID, verNum = prov.Tag.Workflow, prov.Tag.Version
				}
				vars = prov.Tag.Vars
				src = "png_tag"
			} else if prov.StructureHash != "" {
				if hits, _ := repo.FindByStructureHash(prov.StructureHash); len(hits) > 0 {
					wfID = hits[0].WorkflowID
					verNum = hits[0].Version
					src = "fingerprint"
				}
			}
			if wfID == "" || verNum <= 0 {
				continue
			}
			m := matchRow{AssetID: rec.ID, Path: f.Path, WorkflowID: wfID, Version: verNum, MatchSource: src, Seed: prov.Seed}
			if *apply {
				if _, lerr := st.UpsertImageGenLink(store.ImageGenLink{
					WorkflowID: wfID, WorkflowVersion: verNum,
					TargetKind: "catalog_asset", TargetRef: rec.ID, FilePath: f.Path,
					SHA256: f.SHA256, Seed: prov.Seed, Vars: vars,
					RenderedPrompt: prov.Prompt, MatchSource: src,
				}); lerr == nil {
					m.Linked = true
				}
			}
			matches = append(matches, m)
		}
	}
	if *asJSON {
		return writeJSON(map[string]any{"scanned": scanned, "matched": len(matches), "applied": *apply, "matches": matches})
	}
	fmt.Printf("Scanned %d PNGs, matched %d (applied=%v)\n", scanned, len(matches), *apply)
	for _, m := range matches {
		fmt.Printf("  %-32s -> %s@v%d [%s]\n", m.Path, m.WorkflowID, m.Version, m.MatchSource)
	}
	return nil
}

func runImageGenExamples(args []string) error {
	fs := flag.NewFlagSet("imggen examples", flag.ExitOnError)
	proj := fs.String("project", ".", "Project directory")
	featured := fs.Bool("featured", false, "Only show featured examples")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{"--project": true})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)
	if len(posArgs) < 1 {
		return fmt.Errorf("usage: studio imggen examples <slug>[@vN]")
	}
	wfID, verNum, err := parseWorkflowRef(posArgs[0])
	if err != nil {
		return err
	}
	_, repo, st, err := openImageGenEnv(*proj)
	if err != nil {
		return err
	}
	defer st.Close()
	if wfID, err = adoptHubRef(repo, wfID); err != nil {
		return err
	}
	links, err := st.ListImageGenLinks(store.ImageGenLinkFilter{WorkflowID: wfID, Version: verNum, FeaturedOnly: *featured})
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(map[string]any{"workflowId": wfID, "version": verNum, "examples": links})
	}
	for _, l := range links {
		star := " "
		if l.Featured {
			star = "★"
		}
		fmt.Printf("%s v%-2d %-14s %-34s seed=%-8s [%s]\n", star, l.WorkflowVersion, l.TargetKind, l.TargetRef, l.Seed, l.MatchSource)
	}
	return nil
}

func runImageGenRuns(args []string) error {
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println("usage: studio imggen runs <list|record> [flags]")
		return nil
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "list", "ls":
		fs := flag.NewFlagSet("imggen runs list", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		wfRef := fs.String("workflow", "", "Filter by workflow[@vN]")
		limit := fs.Int("limit", 50, "Max runs to return")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(rest)
		var wfID string
		var verNum int
		if *wfRef != "" {
			var err error
			wfID, verNum, err = parseWorkflowRef(*wfRef)
			if err != nil {
				return err
			}
		}
		_, _, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		runs, err := st.ListImageGenRuns(wfID, verNum, *limit)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"runs": runs})
		}
		for _, r := range runs {
			fmt.Printf("%-26s %-10s %s@v%-2d  %-10s %d out  %s\n", r.ID, r.Status, r.WorkflowID, r.WorkflowVersion, r.HostID, len(r.Outputs), r.StartedAt)
		}
		return nil

	case "record":
		fs := flag.NewFlagSet("imggen runs record", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		wfRef := fs.String("workflow", "", "Workflow ref slug[@vN] (required)")
		host := fs.String("host", "", "Host ID or URL")
		promptID := fs.String("prompt-id", "", "ComfyUI prompt_id")
		status := fs.String("status", "recorded", "Status: completed|failed|recorded")
		outputsCSV := fs.String("outputs", "", "Comma-separated output image paths")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		var kvVars multiStringFlag
		fs.Var(&kvVars, "var", "Variable key=value (repeatable)")
		_ = fs.Parse(rest)
		wfID, verNum, err := parseWorkflowRef(*wfRef)
		if err != nil {
			return err
		}
		cfg, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		ver, err := repo.GetVersion(wfID, verNum)
		if err != nil {
			return err
		}
		vars := parseKVFlags(kvVars)
		fullPrompt, _, _, _ := imggen.RenderPrompt(ver.PromptTemplate, vars)
		var outs []store.ImageGenRunOutput
		for _, p := range strings.Split(*outputsCSV, ",") {
			p = strings.TrimSpace(p)
			if p == "" {
				continue
			}
			l, _ := linkFileIntoStudio(cfg, st, wfID, ver.Version, "", p, "", "", vars, fullPrompt, nil, "run", false, "")
			o := store.ImageGenRunOutput{Path: p}
			if l != nil {
				o.LinkID = l.ID
				o.SHA256 = l.SHA256
				o.Seed = l.Seed
			}
			outs = append(outs, o)
		}
		rec, err := st.SaveImageGenRun(store.ImageGenRun{
			WorkflowID:      wfID,
			WorkflowVersion: ver.Version,
			Status:          *status,
			HostID:          *host,
			ComfyPromptID:   *promptID,
			Vars:            vars,
			RenderedPrompt:  fullPrompt,
			Outputs:         outs,
			TriggeredBy:     "external",
			FinishedAt:      time.Now().UTC().Format(time.RFC3339),
		})
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"run": rec})
		}
		fmt.Printf("Recorded run %s for %s@v%d (%d outputs)\n", rec.ID, rec.WorkflowID, rec.WorkflowVersion, len(rec.Outputs))
		return nil

	default:
		return fmt.Errorf("unknown runs subcommand %q (expected list|record)", sub)
	}
}

func runImageGenHosts(args []string) error {
	fs := flag.NewFlagSet("imggen hosts", flag.ExitOnError)
	proj := fs.String("project", ".", "Project directory")
	wfRef := fs.String("workflow", "", "Optional workflow[@vN] to check required LoRA presence")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	cfg, repo, st, err := openImageGenEnv(*proj)
	if err != nil {
		return err
	}
	defer st.Close()
	var checkLoras []string
	if *wfRef != "" {
		wfID, verNum, err := parseWorkflowRef(*wfRef)
		if err != nil {
			return err
		}
		ver, err := repo.GetVersion(wfID, verNum)
		if err != nil {
			return err
		}
		for _, l := range ver.Summary.LoRAs {
			checkLoras = append(checkLoras, l.Name)
		}
	}
	statuses := imggen.PollHosts(context.Background(), imggen.ResolveHosts(cfg), checkLoras)
	if *asJSON {
		return writeJSON(map[string]any{"hosts": statuses})
	}
	for _, h := range statuses {
		state := "OFFLINE"
		if h.Reachable {
			state = fmt.Sprintf("ONLINE  running=%d pending=%d loras=%d", h.RunningCount, h.PendingCount, h.LoRACount)
		}
		fmt.Printf("%-14s %-28s %s\n", h.ID, h.URL, state)
		if len(h.MissingLoRAs) > 0 {
			fmt.Printf("   missing LoRAs: %s\n", strings.Join(h.MissingLoRAs, ", "))
		}
	}
	return nil
}

// --- Training Dataset CLI ---

func runImageGenDataset(args []string) error {
	const usage = "usage: studio imggen dataset <list|show|create|update|validate> [flags]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list", "ls":
		fs := flag.NewFlagSet("imggen dataset list", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(rest)
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		list, err := repo.ListDatasets()
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"datasets": list})
		}
		for _, ds := range list {
			fmt.Printf("%-24s v%-2d (latest v%d)  trigger=%q  %s\n", ds.ID, ds.ActiveVersion, ds.LatestVersion, ds.TriggerToken, ds.Name)
		}
		return nil

	case "show":
		fs := flag.NewFlagSet("imggen dataset show", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{"--project": true})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen dataset show <slug>[@vN]")
		}
		dsID, verNum, err := parseWorkflowRef(posArgs[0])
		if err != nil {
			return err
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		detail, err := repo.GetDatasetDetail(dsID)
		if err != nil {
			return err
		}
		ver, err := repo.GetDatasetVersion(dsID, verNum)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"dataset": detail.Dataset, "version": ver, "versions": detail.Versions})
		}
		fmt.Printf("%s (%s) v%d — trigger=%q images=%d captioned=%d\n", detail.Name, detail.ID, ver.Version, ver.TriggerToken, ver.Stats.ImageCount, ver.Stats.CaptionedCount)
		return nil

	case "create":
		fs := flag.NewFlagSet("imggen dataset create", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		name := fs.String("name", "", "Human display name")
		trigger := fs.String("trigger", "", "Trigger token (e.g. rd_gouache)")
		dir := fs.String("dir", "", "Local directory containing training images + .txt captions")
		capInstr := fs.String("caption-instruction", "", "Captioning instruction text")
		capInstrFile := fs.String("caption-instruction-file", "", "Read caption instruction from file")
		bannedCSV := fs.String("banned-terms", "", "Comma-separated banned style terms in captions")
		label := fs.String("label", "", "v1 label")
		changelog := fs.String("changelog", "Initial dataset", "Changelog")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--project": true, "--name": true, "--trigger": true, "--dir": true,
			"--caption-instruction": true, "--caption-instruction-file": true,
			"--banned-terms": true, "--label": true, "--changelog": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen dataset create <slug> [flags]")
		}
		instr := *capInstr
		if *capInstrFile != "" {
			raw, err := os.ReadFile(*capInstrFile)
			if err != nil {
				return err
			}
			instr = strings.TrimSpace(string(raw))
		}
		var banned []string
		if *bannedCSV != "" {
			banned = strings.Split(*bannedCSV, ",")
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		ds, ver, err := repo.CreateDataset(imggen.CreateDatasetInput{
			ID:                 posArgs[0],
			Name:               *name,
			TriggerToken:       *trigger,
			CaptionInstruction: instr,
			BannedCaptionTerms: banned,
			Label:              *label,
			Changelog:          *changelog,
			Storage:            imggen.DatasetStorage{LocalDir: *dir},
		})
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"dataset": ds, "version": ver})
		}
		fmt.Printf("Created dataset %s v%d (%d images)\n", ds.ID, ver.Version, ver.Stats.ImageCount)
		return nil

	case "update":
		fs := flag.NewFlagSet("imggen dataset update", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		dir := fs.String("dir", "", "Updated local directory")
		label := fs.String("label", "", "Version label")
		changelog := fs.String("changelog", "", "What changed in this version")
		setActive := fs.Bool("set-active", true, "Set as activeVersion")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--project": true, "--dir": true, "--label": true, "--changelog": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen dataset update <slug> [flags]")
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		in := imggen.CreateDatasetVersionInput{Label: *label, Changelog: *changelog, SetActive: *setActive}
		if *dir != "" {
			in.Storage = &imggen.DatasetStorage{LocalDir: *dir}
		}
		ds, ver, err := repo.CreateDatasetVersion(posArgs[0], in)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"dataset": ds, "version": ver})
		}
		fmt.Printf("Published dataset %s v%d (%d images)\n", ds.ID, ver.Version, ver.Stats.ImageCount)
		return nil

	case "validate":
		fs := flag.NewFlagSet("imggen dataset validate", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{"--project": true})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen dataset validate <slug>[@vN]")
		}
		dsID, verNum, err := parseWorkflowRef(posArgs[0])
		if err != nil {
			return err
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		val, err := repo.ValidateDatasetVersion(dsID, verNum)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(val)
		}
		fmt.Printf("Dataset %s: ok=%v images=%d captioned=%d missing_trigger=%d banned_hits=%d\n",
			dsID, val.OK, val.Stats.ImageCount, val.Stats.CaptionedCount, val.Stats.MissingTriggerCount, val.Stats.BannedTermHits)
		for _, iss := range val.Issues {
			fmt.Printf("  - %s\n", iss)
		}
		return nil

	default:
		return fmt.Errorf("unknown dataset subcommand %q\n%s", sub, usage)
	}
}

// --- Training LoRA Models & Runs CLI ---

func runImageGenTraining(args []string) error {
	const usage = "usage: studio imggen training <list|show|create|import-jsonl|link-eval|promote> [flags]"
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	rest := args[1:]

	switch sub {
	case "list", "ls":
		fs := flag.NewFlagSet("imggen training list", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(rest)
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		models, err := repo.ListTrainingModels()
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"models": models})
		}
		for _, m := range models {
			promo := "(unpromoted)"
			if m.Promoted != nil {
				promo = fmt.Sprintf("promoted: %s (step %d)", m.Promoted.PublishedFilename, m.Promoted.CheckpointStep)
			}
			fmt.Printf("%-24s base=%-12s trigger=%-14q %s\n", m.ID, m.BaseModel, m.TriggerToken, promo)
		}
		return nil

	case "show":
		fs := flag.NewFlagSet("imggen training show", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{"--project": true})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen training show <model-slug>")
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		detail, err := repo.GetTrainingModelDetail(posArgs[0])
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(detail)
		}
		fmt.Printf("%s (%s) — base=%s trigger=%q runs=%d usedBy=%d workflows\n", detail.Name, detail.ID, detail.BaseModel, detail.TriggerToken, len(detail.Runs), len(detail.UsedBy))
		return nil

	case "create":
		fs := flag.NewFlagSet("imggen training create", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		name := fs.String("name", "", "Display name")
		family := fs.String("family", "", "Model family slug (e.g. rd-style)")
		baseModel := fs.String("base-model", "", "Base model key (krea2-raw, qwen21, zimage, moss-base)")
		baseUnet := fs.String("base-unet", "", "Base UNET filename")
		trigger := fs.String("trigger", "", "Trigger token")
		desc := fs.String("description", "", "Description")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--project": true, "--name": true, "--family": true, "--base-model": true,
			"--base-unet": true, "--trigger": true, "--description": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 {
			return fmt.Errorf("usage: studio imggen training create <model-slug> [flags]")
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		m, err := repo.CreateTrainingModel(imggen.CreateTrainingModelInput{
			ID:           posArgs[0],
			Name:         *name,
			Family:       *family,
			BaseModel:    *baseModel,
			BaseUNet:     *baseUnet,
			TriggerToken: *trigger,
			Description:  *desc,
		})
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"model": m})
		}
		fmt.Printf("Created training model %s (%s)\n", m.ID, m.BaseModel)
		return nil

	case "import-jsonl":
		fs := flag.NewFlagSet("imggen training import-jsonl", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		jsonlPath := fs.String("jsonl", "", "Path to train.py --record *.jsonl file")
		runID := fs.String("run-id", "", "Optional run ID slug")
		datasetRef := fs.String("dataset", "", "Dataset ref (e.g. rd-style@v1)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--project": true, "--jsonl": true, "--run-id": true, "--dataset": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 1 || *jsonlPath == "" {
			return fmt.Errorf("usage: studio imggen training import-jsonl <model-slug> --jsonl <file.jsonl> [--dataset rd-style@v1] [--run-id ...]")
		}
		raw, err := os.ReadFile(*jsonlPath)
		if err != nil {
			return err
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		run, err := repo.ImportTrainJSONL(posArgs[0], *runID, *datasetRef, raw)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"run": run})
		}
		fmt.Printf("Imported run %s for %s (%d segments, %d total steps)\n", run.ID, run.ModelID, len(run.Segments), run.Hyperparams.TotalSteps)
		return nil

	case "link-eval":
		fs := flag.NewFlagSet("imggen training link-eval", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		step := fs.Int("step", 0, "Checkpoint totalSteps (or segment number)")
		batchID := fs.String("review-batch", "", "Hub Review Batch ID")
		verdict := fs.String("verdict", "note", "winner | competitive | rejected | note")
		note := fs.String("note", "", "Summary/verdict note")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--project": true, "--step": true, "--review-batch": true, "--verdict": true, "--note": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 2 || *step <= 0 {
			return fmt.Errorf("usage: studio imggen training link-eval <model-slug> <run-id> --step <N> [--review-batch ...] [--verdict winner]")
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		run, err := repo.LinkCheckpointEval(posArgs[0], posArgs[1], *step, imggen.CheckpointEval{
			ReviewBatchID: *batchID,
			Verdict:       *verdict,
			Summary:       *note,
		})
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"run": run})
		}
		fmt.Printf("Linked eval to %s/%s step %d\n", posArgs[0], posArgs[1], *step)
		return nil

	case "promote":
		fs := flag.NewFlagSet("imggen training promote", flag.ExitOnError)
		proj := fs.String("project", ".", "Project directory")
		step := fs.Int("step", 0, "Checkpoint totalSteps to promote")
		pubName := fs.String("published-name", "", "Canonical published LoRA filename")
		strMin := fs.Float64("strength-min", 0, "Recommended min strength")
		strMax := fs.Float64("strength-max", 0, "Recommended max strength")
		strDef := fs.Float64("strength-default", 0, "Recommended default strength")
		gotchas := fs.String("gotchas", "", "Inference gotchas")
		syncedCSV := fs.String("synced-hosts", "", "Comma-separated synced host names")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		flagArgs, posArgs := splitFlagsAndPositionals(rest, map[string]bool{
			"--project": true, "--step": true, "--published-name": true,
			"--strength-min": true, "--strength-max": true, "--strength-default": true,
			"--gotchas": true, "--synced-hosts": true,
		})
		_ = fs.Parse(flagArgs)
		posArgs = append(posArgs, fs.Args()...)
		if len(posArgs) < 2 || *step <= 0 {
			return fmt.Errorf("usage: studio imggen training promote <model-slug> <run-id> --step <N> [flags]")
		}
		_, repo, st, err := openImageGenEnv(*proj)
		if err != nil {
			return err
		}
		defer st.Close()
		in := imggen.PromoteInput{
			RunID:             posArgs[1],
			CheckpointStep:    *step,
			PublishedFilename: *pubName,
			Gotchas:           *gotchas,
		}
		if *strDef > 0 || *strMax > 0 {
			in.RecommendedStrength = &imggen.StrengthRange{Min: *strMin, Max: *strMax, Default: *strDef}
		}
		if *syncedCSV != "" {
			in.SyncedHosts = strings.Split(*syncedCSV, ",")
		}
		m, err := repo.PromoteCheckpoint(posArgs[0], in)
		if err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(map[string]any{"model": m})
		}
		fmt.Printf("Promoted %s step %d -> %s\n", m.ID, m.Promoted.CheckpointStep, m.Promoted.PublishedFilename)
		return nil

	default:
		return fmt.Errorf("unknown training subcommand %q\n%s", sub, usage)
	}
}
