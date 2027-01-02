package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/docs"
)

type guideDomain struct {
	ID       string   `json:"id"`
	Aliases  []string `json:"aliases,omitempty"`
	Title    string   `json:"title"`
	Summary  string   `json:"summary"`
	CLIs     []string `json:"clis"`
	Workflow []string `json:"workflow,omitempty"`
	Commands []string `json:"commands,omitempty"`
	DocFiles []string `json:"docFiles,omitempty"` // relative to asset-studio repo root
}

var studioGuideDomains = []guideDomain{
	{
		ID:      "wiki",
		Aliases: []string{"docs", "doc", "knowledge", "kb", "taxonomy"},
		Title:   "Project Wiki & Markdown Docs",
		Summary: "Structured project wikis (wiki/ + docs/), taxonomy.yml topic trees, passage grep, section reads, typed relations, unlinked mentions, and lint.",
		CLIs:    []string{"studio doc"},
		Workflow: []string{
			"1. Map the structure first: `studio doc taxonomy` (shows topic hierarchy, overview pages, unsorted pages, and drift).",
			"2. Locate passages without loading whole files: `studio doc grep <pattern> --topic <topic>` (returns matching lines + enclosing heading).",
			"3. Pull only the needed section: `studio doc get <path-or-id-or-alias> --section \"<heading>\"` (or `--content-only` for lean context).",
			"4. Edit cleanly: `studio doc edit <path> --find ... --replace ...`, `studio doc meta <path> ...`, or `studio doc link-mention <src> <target>`.",
			"5. Verify wiki hygiene: `studio doc lint --strict` (add `--fail-on info` to also enforce topics/summaries/orphans).",
		},
		Commands: []string{
			"studio doc taxonomy [--project P | --dir .] [--json]",
			"studio doc list [--project P | --dir .] [--topic TOP] [--exact-topic] [--type T] [--tag TAG] [--folder DIR] [--json]",
			"studio doc search <query> [--project P | --dir .] [--topic TOP] [--type T] [--tag TAG] [--json]",
			"studio doc grep <pattern> [--project P | --dir .] [--regex] [--case] [--context N] [--path P | --folder DIR | --topic TOP] [--json]",
			"studio doc get <path-or-id-or-alias> [--project P | --dir .] [--section HEADING] [--content-only] [--json]",
			"studio doc create <path> [--title T] [--type T] [--topic TOP] [--aliases a,b] [--tags a,b] [--summary S] [--template T] [--json]",
			"studio doc edit <path> --find TEXT --replace TEXT [--occurrence N] [--expected-sha256 SHA] [--json]",
			"studio doc meta <path> [--id ID] [--title T] [--type T] [--status S] [--topic TOP] [--aliases a,b] [--tags a,b] [--related a,b] [--summary S] [--json]",
			"studio doc link-mention <source-path> <target-id-or-path> [--term TEXT] [--json]",
			"studio doc lint [--project P | --dir .] [--strict] [--fail-on warning|info] [--json]",
		},
		DocFiles: []string{"docs/wiki-guide.md", "docs/project-management.md"},
	},
	{
		ID:      "tasks",
		Aliases: []string{"pm", "handoff", "crew", "milestones"},
		Title:   "Project Tasks, Handoff & Crew Links",
		Summary: "Per-project SQLite task tracking, dependencies, milestones, pinned handoff scratchpad, and crew-board links.",
		CLIs:    []string{"studio task", "studio handoff", "studio crew"},
		Workflow: []string{
			"1. Read current focus: `studio handoff get --dir <project> --json`.",
			"2. Pick next unblocked work: `studio task next --dir <project> --json` or `studio task list`.",
			"3. Link tasks to docs/concepts/assets and update state via `studio task update`.",
		},
		Commands: []string{
			"studio task --help",
			"studio task list [--dir .] [--status S] [--json]",
			"studio task next [--dir .] [--json]",
			"studio handoff get|set|clear [--dir .] [--json]",
			"studio crew info|thread|board [--dir .] [--json]",
		},
		DocFiles: []string{"docs/project-management.md"},
	},
	{
		ID:      "motion",
		Aliases: []string{"animation", "anim", "clips", "fps", "rig"},
		Title:   "Character & FPS Motion Authoring",
		Summary: "Author, validate, retarget, bake, blind-critique, and preview range-limited motions on Parahuman and creature rigs.",
		CLIs:    []string{"studio motion"},
		Workflow: []string{
			"1. Inspect the motion playbook before editing clips: `studio pipeline describe motion`.",
			"2. Inspect bones/specs with `studio motion describe` and validate against joint/framing limits.",
			"3. Render preview contact sheets or run blind critique before exporting final clips.",
		},
		Commands: []string{
			"studio motion --help",
			"studio pipeline describe motion",
		},
		DocFiles: []string{
			"docs/motion/authoring-v1.md",
			"docs/motion/first-person-standard.md",
			"docs/motion/fps-authoring.md",
			"docs/pipelines/motion.md",
		},
	},
	{
		ID:      "voxel",
		Aliases: []string{"voxel-kit", "voxel-model", "relief", "voxels"},
		Title:   "Voxel Models, Kits & Surface Reliefs",
		Summary: "Validate, import from reference art, convert, export (GLB, prop_shapes), and render voxel models, modular kits, and reliefs.",
		CLIs:    []string{"studio voxel"},
		Workflow: []string{
			"1. Read `docs/voxel-authoring.md` or `docs/voxel-kit.md` for schema/export conventions.",
			"2. Run `studio voxel --help` to pick model, kit, import, render, or export subcommands.",
		},
		Commands: []string{
			"studio voxel --help",
		},
		DocFiles: []string{
			"docs/voxel-authoring.md",
			"docs/voxel-kit.md",
		},
	},
	{
		ID:      "parahuman",
		Aliases: []string{"character", "characters", "human", "bodies", "light-copy", "crowd"},
		Title:   "Parahuman Characters & Body Library",
		Summary: "Author Parahuman characters (MetaHuman recommended default, plus GNM Body v4 and MPFB2), curate baked body libraries, generate crowd light-copies, and export runtime packs.",
		CLIs:    []string{"studio parahuman", "studio export-parahuman-data"},
		Workflow: []string{
			"1. Run `studio parahuman --help` for character authoring, body library, and `light-copy` crowd reduction.",
			"2. Check `docs/parahuman/` guides for body kernels, hats, overlays/slots, and runtime contracts.",
		},
		Commands: []string{
			"studio parahuman --help",
			"studio export-parahuman-data --help",
		},
		DocFiles: []string{
			"docs/parahuman-runtime-contract.md",
			"docs/parahuman/body-kernels.md",
			"docs/parahuman/body-library.md",
			"docs/parahuman/overlays-and-slots.md",
			"docs/parahuman/hats.md",
			"docs/pipelines/light-copy.md",
		},
	},
	{
		ID:      "paracritter",
		Aliases: []string{"creature", "creatures", "animal", "animals", "quadruped"},
		Title:   "Paracritter Creatures & Rig Adoption",
		Summary: "Adopt, audit, skin, coat-paint, tack, and convert foreign-rigged creatures onto creature-v1 with pluggable species kernels.",
		CLIs:    []string{"studio paracritter"},
		Commands: []string{
			"studio paracritter --help",
			"studio pipeline describe paracritter",
		},
		DocFiles: []string{
			"docs/paracritter/adopting.md",
			"docs/paracritter/rig-contract.md",
			"docs/paracritter/species-kernels.md",
			"docs/paracritter/coat-and-paint.md",
			"docs/paracritter/clip-authoring.md",
			"docs/paracritter/tack-and-slots.md",
			"docs/paracritter/mesh-onboarding.md",
			"docs/paracritter/runtime-crate.md",
		},
	},
	{
		ID:      "parabot",
		Aliases: []string{"robot", "robots", "mech", "bug", "exoskeleton"},
		Title:   "Parabot Modular Robots & Exoskeleton Bugs",
		Summary: "List/compile sand3d parts, assemble modular bots/bugs, export GLB+clips, and validate contracts.",
		CLIs:    []string{"studio parabot"},
		Commands: []string{
			"studio parabot --help",
		},
		DocFiles: []string{"docs/parabot/contract.md"},
	},
	{
		ID:      "wardrobe",
		Aliases: []string{"clothes", "garment", "garments", "cloth", "wig", "hair", "hat", "attachment"},
		Title:   "Wardrobe, Wigs & Socket Attachments",
		Summary: "Manage, generate (BLIP-3D), decimate, and fit reusable garments; manage reference wigs and socket attachment records.",
		CLIs:    []string{"studio wardrobe", "studio wig", "studio attachment"},
		Commands: []string{
			"studio wardrobe --help",
			"studio wig --help",
			"studio attachment --help",
			"studio pipeline describe wardrobe",
			"studio pipeline describe cloth-drape",
		},
		DocFiles: []string{
			"docs/pipelines/wardrobe.md",
			"docs/pipelines/cloth-drape.md",
			"docs/parahuman/hats.md",
		},
	},
	{
		ID:      "splat",
		Aliases: []string{"gsplat", "vdtm", "glb", "3d", "bake"},
		Title:   "Gaussian Splats, VDTM & GLB Inspection",
		Summary: "Run/inspect the Selective Hybrid splat pipeline, status & repair checks, and inspect binary .rvdtm and .glb containers.",
		CLIs:    []string{"studio splat", "studio vdtm", "studio glb"},
		Commands: []string{
			"studio splat --help",
			"studio vdtm --help",
			"studio glb --help",
			"studio pipeline describe splat-bake",
			"studio pipeline describe vdtm-texture",
		},
		DocFiles: []string{
			"docs/pipelines/splat-prep.md",
			"docs/pipelines/splat-bake.md",
			"docs/pipelines/splat-export.md",
			"docs/pipelines/vdtm-texture.md",
		},
	},
	{
		ID:      "imggen",
		Aliases: []string{"comfy", "comfyui", "lora", "prompts", "concept"},
		Title:   "Image Gen Registry, Concept Prompts & ComfyUI",
		Summary: "Versioned ComfyUI workflows, prompt templates interpolated from wiki concepts ({{concept.*}}), SHA staleness tracking, and LoRA training.",
		CLIs:    []string{"studio imggen", "studio comfy", "studio concept"},
		Workflow: []string{
			"1. List workflows/templates: `studio imggen --help`.",
			"2. Check renders invalidated by canonical wiki edits: `studio imggen stale --json`.",
			"3. Submit direct ComfyUI jobs with `studio comfy --help`.",
		},
		Commands: []string{
			"studio imggen --help",
			"studio comfy --help",
			"studio concept --help",
		},
		DocFiles: []string{"docs/imggen/migrating.md"},
	},
	{
		ID:      "texture",
		Aliases: []string{"2d", "imgops", "style", "icon", "portrait", "fx", "sprites", "paint"},
		Title:   "2D Ops, Texture Stacks, Style Audits & FX",
		Summary: "Non-destructive view-space texture edit stacks, native 2D cutout/sheet/montage ops, style.json audits, icons, portraits, and FX workspaces.",
		CLIs:    []string{"studio texture", "studio imgops", "studio style", "studio icon", "studio portrait", "studio fx"},
		Commands: []string{
			"studio texture --help",
			"studio imgops --help",
			"studio style --help",
			"studio icon --help",
			"studio portrait --help",
			"studio fx --help",
		},
		DocFiles: []string{
			"docs/pipelines/brushwork.md",
			"docs/pipelines/skin-base.md",
			"docs/pipelines/sprite-poses.md",
			"docs/pipelines/sprite-align.md",
			"docs/pipelines/sprite-export.md",
		},
	},
	{
		ID:      "pipeline",
		Aliases: []string{"pipelines", "dag", "playbooks", "stages"},
		Title:   "Pipeline DAGs & Stage Playbooks",
		Summary: "Discover universal pipeline.json DAGs, read stage-specific operational playbooks/flags/benchmarks, and append dated dev notes.",
		CLIs:    []string{"studio pipeline"},
		Workflow: []string{
			"1. List all documented stages: `studio pipeline describe`.",
			"2. Read one stage before tuning flags: `studio pipeline describe <stage>`.",
			"3. Record measured changes: `studio pipeline note <stage> \"<change + impact>\"`.",
		},
		Commands: []string{
			"studio pipeline describe [stage]",
			"studio pipeline note <stage> <message>",
			"studio pipeline --help",
		},
		DocFiles: []string{"docs/pipelines/README.md"},
	},
	{
		ID:      "review",
		Aliases: []string{"feed", "proofs", "catalog", "serve", "hub", "embed"},
		Title:   "Studio Hub, Reviews, Feed, Catalog & Embeds",
		Summary: "Publish proofs to Hub Feed, manage review batches, audit project catalogs/provenance, export zero-server embeds, or run the server.",
		CLIs:    []string{"studio review", "studio feed", "studio catalog", "studio export-embed", "studio serve"},
		Commands: []string{
			"studio review --help",
			"studio feed --help",
			"studio catalog --help",
			"studio export-embed --help",
			"studio serve --help",
		},
	},
}

type guideProjectSnapshot struct {
	Project      string `json:"project,omitempty"`
	RootDir      string `json:"rootDir"`
	HasConfig    bool   `json:"hasConfig"`
	HasTaxonomy  bool   `json:"hasTaxonomy"`
	TaxonomyPath string `json:"taxonomyPath,omitempty"`
	TotalDocs    int    `json:"totalDocs"`
	WikiDocs     int    `json:"wikiDocs"`
	Topics       []string `json:"topics,omitempty"`
	Unsorted     int    `json:"unsorted"`
	LintWarnings int    `json:"lintWarnings"`
	LintInfos    int    `json:"lintInfos"`
}

type guideIndexPayload struct {
	StudioBinary string                `json:"studioBinary"`
	RepoRoot     string                `json:"repoRoot,omitempty"`
	Domains      []guideDomain         `json:"domains"`
	HubProjects  []string              `json:"hubProjects,omitempty"`
	Active       *guideProjectSnapshot `json:"activeProject,omitempty"`
	Hint         string                `json:"hint"`
}

type guideDetailPayload struct {
	Domain       guideDomain           `json:"domain"`
	RepoRoot     string                `json:"repoRoot,omitempty"`
	DocPaths     []string              `json:"docPaths,omitempty"`
	Playbooks    []string              `json:"playbooks,omitempty"`
	Active       *guideProjectSnapshot `json:"activeProject,omitempty"`
	Taxonomy     *docs.TaxonomyReport  `json:"taxonomy,omitempty"`
	HubProjects  []hubProjectInfo      `json:"hubProjects,omitempty"`
	HubConfig    string                `json:"hubConfig,omitempty"`
}

func runGuide(args []string) error {
	fs := flag.NewFlagSet("guide", flag.ExitOnError)
	projectRef := fs.String("project", "", "Hub project ID or directory to include live context")
	projectDir := fs.String("dir", "", "Project directory to include live context")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--project": true, "-project": true,
		"--dir": true, "-dir": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	topic := ""
	if len(posArgs) > 0 {
		topic = strings.TrimSpace(posArgs[0])
	}

	text, payload, err := buildStudioGuide(topic, *projectRef, *projectDir)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(payload)
	}
	fmt.Print(text)
	return nil
}

func findGuideDomain(topic string) (*guideDomain, bool) {
	key := strings.ToLower(strings.TrimSpace(topic))
	key = strings.ReplaceAll(key, "_", "-")
	for i := range studioGuideDomains {
		d := &studioGuideDomains[i]
		if d.ID == key {
			return d, true
		}
		for _, a := range d.Aliases {
			if a == key {
				return d, true
			}
		}
	}
	return nil, false
}

func inspectProjectSnapshot(projectRef, projectDir string) (*guideProjectSnapshot, *docs.Repo, error) {
	explicit := strings.TrimSpace(projectRef) != "" || strings.TrimSpace(projectDir) != ""
	targetDir := "."
	if explicit {
		resolved, err := resolveProjectDir(projectRef, projectDir)
		if err != nil {
			return nil, nil, err
		}
		targetDir = resolved
	}
	absDir, err := filepath.Abs(targetDir)
	if err != nil {
		return nil, nil, nil
	}

	cfg, cfgErr := config.LoadProject(absDir)
	hasConfig := cfgErr == nil
	if !hasConfig {
		// If not explicitly requested, only attach cwd snapshot when cwd actually has asset-studio.json, taxonomy.yml, or wiki/.
		if !explicit {
			hasMarkers := false
			for _, m := range []string{"taxonomy.yml", "taxonomy.yaml", "wiki"} {
				if _, err := os.Stat(filepath.Join(absDir, m)); err == nil {
					hasMarkers = true
					break
				}
			}
			if !hasMarkers {
				return nil, nil, nil
			}
		}
		cfg = &config.ProjectConfig{
			Schema:  config.ProjectSchema,
			Project: filepath.Base(absDir),
			Title:   filepath.Base(absDir),
			RootDir: absDir,
		}
	}

	repo := docs.NewRepo(cfg)
	rep, err := repo.TaxonomyReport()
	if err != nil {
		return &guideProjectSnapshot{
			Project:   cfg.Project,
			RootDir:   absDir,
			HasConfig: hasConfig,
		}, repo, nil
	}
	topics := make([]string, 0, len(rep.Topics))
	for _, t := range rep.Topics {
		topics = append(topics, t.Name)
	}
	taxPath := ""
	if rep.Taxonomy != nil {
		taxPath = rep.Taxonomy.Path
	}
	return &guideProjectSnapshot{
		Project:      cfg.Project,
		RootDir:      absDir,
		HasConfig:    hasConfig,
		HasTaxonomy:  rep.HasTaxonomy,
		TaxonomyPath: taxPath,
		TotalDocs:    rep.TotalDocs,
		WikiDocs:     rep.WikiDocs,
		Topics:       topics,
		Unsorted:     len(rep.Unsorted),
		LintWarnings: rep.LintWarnings,
		LintInfos:    rep.LintInfos,
	}, repo, nil
}

func listPipelinePlaybookNames(repoRoot string) []string {
	if repoRoot == "" {
		return nil
	}
	entries, err := os.ReadDir(filepath.Join(repoRoot, "docs", "pipelines"))
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".md") || strings.EqualFold(e.Name(), "README.md") {
			continue
		}
		out = append(out, strings.TrimSuffix(e.Name(), ".md"))
	}
	sort.Strings(out)
	return out
}

func buildStudioGuide(topic, projectRef, projectDir string) (string, any, error) {
	repoRoot := findRepoRoot()
	cleanTopic := strings.ToLower(strings.TrimSpace(topic))

	// Special topic: registered Hub projects list
	if cleanTopic == "projects" || cleanTopic == "hub-projects" {
		hubProjects, hubPath := listHubProjects()
		var b strings.Builder
		b.WriteString("# Asset Studio Hub Projects\n\n")
		if hubPath != "" {
			fmt.Fprintf(&b, "Hub config: `%s`\n\n", hubPath)
		}
		if len(hubProjects) == 0 {
			b.WriteString("No registered Hub projects found (checked `$ASSET_STUDIO_HUB`, `~/.config/asset-studio/hub.json`, and `<repo>/hub.json`).\n")
		} else {
			for _, p := range hubProjects {
				markers := []string{}
				if _, err := os.Stat(filepath.Join(p.RootDir, "wiki")); err == nil {
					markers = append(markers, "wiki/")
				}
				if _, err := os.Stat(filepath.Join(p.RootDir, "taxonomy.yml")); err == nil {
					markers = append(markers, "taxonomy.yml")
				} else if _, err := os.Stat(filepath.Join(p.RootDir, "wiki", "taxonomy.yml")); err == nil {
					markers = append(markers, "wiki/taxonomy.yml")
				}
				tagStr := ""
				if len(markers) > 0 {
					tagStr = " [" + strings.Join(markers, ", ") + "]"
				}
				fmt.Fprintf(&b, "- **%s** (`%s`)%s — %s\n", p.ID, p.RootDir, tagStr, p.Title)
			}
			b.WriteString("\nUse `--project <id>` with `studio doc ...` or `studio guide wiki --project <id>` to inspect any project without `cd`.\n")
		}
		payload := guideDetailPayload{
			Domain: guideDomain{
				ID:      "projects",
				Title:   "Asset Studio Hub Projects",
				Summary: "Registered projects from hub.json",
			},
			RepoRoot:    repoRoot,
			HubProjects: hubProjects,
			HubConfig:   hubPath,
		}
		return b.String(), payload, nil
	}

	snap, repo, err := inspectProjectSnapshot(projectRef, projectDir)
	if err != nil {
		return "", nil, err
	}

	// No topic -> compact domain index
	if cleanTopic == "" {
		hubProjects, _ := listHubProjects()
		hubIDs := make([]string, 0, len(hubProjects))
		for _, p := range hubProjects {
			hubIDs = append(hubIDs, p.ID)
		}

		var b strings.Builder
		b.WriteString("# Asset Studio CLI Guide (`studio` on PATH)\n\n")
		b.WriteString("Granular capability map — drill into one domain at a time instead of guessing flags or dumping everything:\n\n")
		for _, d := range studioGuideDomains {
			fmt.Fprintf(&b, "- **%s** (`%s`) — %s\n", d.ID, strings.Join(d.CLIs, "`, `"), d.Summary)
		}
		if len(hubIDs) > 0 {
			fmt.Fprintf(&b, "\nRegistered Hub projects (%d): %s\n", len(hubIDs), strings.Join(hubIDs, ", "))
			b.WriteString("  (Call with `topic=\"projects\"` or `studio guide projects` for root paths & wiki markers.)\n")
		}
		if snap != nil {
			fmt.Fprintf(&b, "\nActive project: **%s** (`%s`) — %d doc(s) (%d in wiki/)", snap.Project, snap.RootDir, snap.TotalDocs, snap.WikiDocs)
			if snap.HasTaxonomy {
				fmt.Fprintf(&b, ", taxonomy: `%s` (%d topics)", snap.TaxonomyPath, len(snap.Topics))
			}
			if snap.LintWarnings > 0 {
				fmt.Fprintf(&b, ", %d lint warning(s)", snap.LintWarnings)
			}
			b.WriteString("\n")
		}
		b.WriteString("\nNext step: call `studio_guide(topic=\"<domain>\")` or run `studio guide <domain>` (e.g. `wiki`, `motion`, `voxel`, `parahuman`, `imggen`, `pipeline`). Every `studio` command also supports `--help` and `--json`.\n")

		payload := guideIndexPayload{
			StudioBinary: "studio",
			RepoRoot:     repoRoot,
			Domains:      studioGuideDomains,
			HubProjects:  hubIDs,
			Active:       snap,
			Hint:         "Call with topic=<domain> for exact commands, workflows, and repo doc paths.",
		}
		return b.String(), payload, nil
	}

	dom, ok := findGuideDomain(cleanTopic)
	if !ok {
		names := make([]string, 0, len(studioGuideDomains)+1)
		for _, d := range studioGuideDomains {
			names = append(names, d.ID)
		}
		names = append(names, "projects")
		return "", nil, fmt.Errorf("unknown guide topic %q (available: %s)", topic, strings.Join(names, ", "))
	}

	var docPaths []string
	if repoRoot != "" {
		for _, rel := range dom.DocFiles {
			abs := filepath.Join(repoRoot, filepath.FromSlash(rel))
			if _, err := os.Stat(abs); err == nil {
				docPaths = append(docPaths, abs)
			}
		}
	}

	var playbooks []string
	if dom.ID == "pipeline" {
		playbooks = listPipelinePlaybookNames(repoRoot)
	}

	var taxRep *docs.TaxonomyReport
	if dom.ID == "wiki" && repo != nil {
		if r, err := repo.TaxonomyReport(); err == nil {
			taxRep = &r
		}
	}

	var b strings.Builder
	fmt.Fprintf(&b, "# Asset Studio Guide: %s (`%s`)\n\n", dom.Title, dom.ID)
	fmt.Fprintf(&b, "%s\n\n", dom.Summary)
	fmt.Fprintf(&b, "CLI entrypoints: `%s`\n", strings.Join(dom.CLIs, "`, `"))

	if len(dom.Workflow) > 0 {
		b.WriteString("\n## Progressive Workflow\n")
		for _, step := range dom.Workflow {
			fmt.Fprintf(&b, "%s\n", step)
		}
	}

	if len(dom.Commands) > 0 {
		b.WriteString("\n## Key Commands\n")
		for _, c := range dom.Commands {
			fmt.Fprintf(&b, "- `%s`\n", c)
		}
	}

	if len(playbooks) > 0 {
		fmt.Fprintf(&b, "\n## Available Pipeline Stage Playbooks (%d)\n", len(playbooks))
		fmt.Fprintf(&b, "%s\n", strings.Join(playbooks, ", "))
		b.WriteString("Read any stage with `studio pipeline describe <stage>`.\n")
	}

	if len(docPaths) > 0 {
		b.WriteString("\n## Reference Docs\n")
		for _, p := range docPaths {
			fmt.Fprintf(&b, "- `%s`\n", p)
		}
	}

	if snap != nil {
		fmt.Fprintf(&b, "\n## Active Project Context: %s (`%s`)\n", snap.Project, snap.RootDir)
		if taxRep != nil {
			if taxRep.Taxonomy != nil {
				fmt.Fprintf(&b, "- Taxonomy: `%s` — %d doc(s) (%d in wiki/), %d unsorted, lint: %d warning(s) / %d info(s)\n",
					taxRep.Taxonomy.Path, taxRep.TotalDocs, taxRep.WikiDocs, len(taxRep.Unsorted), taxRep.LintWarnings, taxRep.LintInfos)
			} else {
				fmt.Fprintf(&b, "- No `taxonomy.yml` yet — %d doc(s) (%d in wiki/), lint: %d warning(s) / %d info(s)\n",
					taxRep.TotalDocs, taxRep.WikiDocs, taxRep.LintWarnings, taxRep.LintInfos)
			}
			if len(taxRep.Topics) > 0 {
				b.WriteString("- Topics:\n")
				for _, t := range taxRep.Topics {
					indent := strings.Repeat("  ", t.Depth+1)
					counts := fmt.Sprintf("(%d)", t.DirectCount)
					if t.SubtreeCount != t.DirectCount {
						counts = fmt.Sprintf("(%d/%d)", t.DirectCount, t.SubtreeCount)
					}
					ov := ""
					if t.Overview != "" {
						ov = " [overview: " + t.Overview + "]"
					}
					fmt.Fprintf(&b, "%s- `%s` %s%s\n", indent, t.Name, counts, ov)
				}
			}
		} else {
			fmt.Fprintf(&b, "- Docs: %d (%d in wiki/), lint warnings: %d\n", snap.TotalDocs, snap.WikiDocs, snap.LintWarnings)
		}
	}

	payload := guideDetailPayload{
		Domain:    *dom,
		RepoRoot:  repoRoot,
		DocPaths:  docPaths,
		Playbooks: playbooks,
		Active:    snap,
		Taxonomy:  taxRep,
	}
	return b.String(), payload, nil
}
