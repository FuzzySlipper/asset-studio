package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// runParacritter implements `studio paracritter <adapters|adopt|audit|convert|paint|tack|bake-paint|packs>`:
// smooth adoption, conformance gap/motion auditing, conversion to conformant `creature-v1`,
// chart-preserving coat paint tools, Stage 3 multi-view creature baking, canonical tack/anatomy
// slot equipping, and Hub species pack catalog management.
func runParacritter(args []string) error {
	const usage = `usage: studio paracritter <adapters|adopt|audit|convert|paint|tack|bake-paint|packs> [flags]

  adapters [--json]
      List built-in bone-map adapters shipped in packages/paracritter-data/adapters/.
  adopt <creature.glb> [--adapter NAME | --bone-map FILE] [--species ID] [--label TEXT]
        [--source-manifest FILE] [--clip-glb FILE[,FILE2]]
        [--out-dir DIR] [--out-pack FILE.aspack] [--out-manifest FILE.json] [--out-bundle FILE.adopted.json] [--json]
      Auto-detect or apply a bone-map convention, wrap a foreign-rigged GLB as an adopted species
      with zero re-rigging, verify SpeciesKernel + clip playback, and write .aspack + paracritter-manifest/1.
  audit <creature> [--adapter NAME | --bone-map FILE] [--source-manifest FILE] [--clip NAME]
        [--target-rig FAMILY] [--foot-style STYLE] [--fps 30] [--loop] [--fail-on-gait] [--json]
      Report conformance level (adopted|conformant), actionable contract gap report (missing slots,
      chain lengths, IK legs, rest pose, axes), and creature motion audit as warnings with numbers.
      Adopted creatures exit 0 unless --fail-on-gait is explicitly opted into.
  convert <creature> --to conformant --out <out.glb> [--adapter NAME | --bone-map FILE]
          [--source-manifest FILE] [--species ID] [--clip NAME | --clips a,b] [--clip-glb FILE[,FILE2]]
          [--target-rig FAMILY] [--foot-style STYLE] [--fps 30] [--no-replant-feet]
          [--manifest-out FILE.json] [--pack-out FILE.aspack] [--json]
      Re-skeleton onto the canonical creature-v1 contract, transfer & renormalize mesh skin weights,
      retarget & foot-replant clips, write conformant GLB + manifest, and emit a before/after report.
  paint <extract|apply|young|recolor|keep-band|tone-band|reduce|pattern> [flags]
      Chart-preserving coat paint tools (young variants, colourways, hue-band preservation/toning,
      texel/palette reduction, coatKit patterns, and GLB texture extract/apply; zero UV changes, RGBA8 PNG output).
  tack <creature> [--equip saddle,bridle,collar,horns,...] [--out FILE.glb] [--manifest-out FILE.json]
       [--adapter NAME | --bone-map FILE] [--exclude-materials strap,blanket,leather]
       [--tint-primary #HEX] [--tint-secondary #HEX] [--tint-metal #HEX] [--horn-style curved|ram|straight|antlers]
       [--scale N] [--body-length N] [--barrel-girth N] [--barrel-depth N] [--head-size N] [--no-reins] [--json]
      Inspect supported/unsupported canonical tack slots & rider/cart anchors, fit rigid/skinned tack with
      make_shells.py-style body clearance across neutral or warped proportions, and export GLB + manifest.
  bake-paint <creature.glb> [--render-guide DIR] [--views 8] [--view-size 512]
             [--views-dir DIR] [--guide-dir DIR] [--out paint.png] [--out-glb painted.glb]
             [--proof-out proof.png] [--size 512] [--delight 0.65] [--erode-px 2] [--json]
      Stage 3 multi-view orthographic texture baking for creature bodies, outputting an RGBA8 PNG paint
      ready for Workstream E's coat layers (and optionally applying it onto --out-glb).
  packs [--packs-dir DIR] [--rebuild-index] [--json]
      List installed species .aspack files in packages/paracritter-data/packs and optionally rebuild index.json.`

	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}

	sub := args[0]
	subArgs := args[1:]

	if sub == "paint" {
		return runParacritterPaint(subArgs)
	}
	if sub == "packs" {
		return runParacritterPacks(subArgs)
	}
	if sub == "bake-paint" {
		return runParacritterBakePaint(subArgs)
	}

	repoRoot := findRepoRoot()
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()

	switch sub {
	case "adapters":
		fs := flag.NewFlagSet("paracritter adapters", flag.ExitOnError)
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)

		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "paracritter.adapters", map[string]any{}, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printParacritterAdapters(out)
		return nil

	case "adopt":
		takes := map[string]bool{
			"--adapter": true, "-adapter": true,
			"--bone-map": true, "-bone-map": true,
			"--species": true, "-species": true,
			"--label": true, "-label": true,
			"--source-manifest": true, "-source-manifest": true,
			"--clip-glb": true, "-clip-glb": true,
			"--out-dir": true, "-out-dir": true,
			"--out-pack": true, "-out-pack": true,
			"--out-manifest": true, "-out-manifest": true,
			"--out-bundle": true, "-out-bundle": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter adopt", flag.ExitOnError)
		adapter := fs.String("adapter", "", "Built-in bone-map adapter name or alias (auto-detected if omitted)")
		boneMap := fs.String("bone-map", "", "Path to custom bone-map JSON file")
		species := fs.String("species", "", "Lowercase species ID slug (defaults to source manifest or file stem)")
		label := fs.String("label", "", "Human-readable species label")
		sourceManifest := fs.String("source-manifest", "", "Optional rusty-wandering .manifest.json (auto-discovered if beside GLB; pass 'none' to disable)")
		clipGlb := fs.String("clip-glb", "", "Optional comma-separated companion clip GLB path(s)")
		outDir := fs.String("out-dir", "", "Output directory for .aspack, .manifest.json, and .adopted.json (default: current directory)")
		outPack := fs.String("out-pack", "", "Explicit output path for .aspack")
		outManifest := fs.String("out-manifest", "", "Explicit output path for paracritter-manifest/1 JSON")
		outBundle := fs.String("out-bundle", "", "Explicit output path for .adopted.json descriptor")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		if len(pos) != 1 {
			return fmt.Errorf("paracritter adopt: expected one <creature.glb> path\n\n%s", usage)
		}
		glbAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		if _, err := os.Stat(glbAbs); err != nil {
			return fmt.Errorf("paracritter adopt: %w", err)
		}

		params := map[string]any{
			"glbPath": glbAbs,
		}
		if strings.TrimSpace(*adapter) != "" {
			params["adapter"] = strings.TrimSpace(*adapter)
		}
		if strings.TrimSpace(*boneMap) != "" {
			bmAbs, err := filepath.Abs(strings.TrimSpace(*boneMap))
			if err != nil {
				return err
			}
			params["boneMap"] = bmAbs
		}
		if strings.TrimSpace(*species) != "" {
			params["species"] = strings.TrimSpace(*species)
		}
		if strings.TrimSpace(*label) != "" {
			params["label"] = strings.TrimSpace(*label)
		}
		if strings.TrimSpace(*sourceManifest) != "" {
			if strings.EqualFold(strings.TrimSpace(*sourceManifest), "none") {
				params["sourceManifest"] = "none"
			} else {
				smAbs, err := filepath.Abs(strings.TrimSpace(*sourceManifest))
				if err != nil {
					return err
				}
				params["sourceManifest"] = smAbs
			}
		}
		if strings.TrimSpace(*clipGlb) != "" {
			var clipPaths []string
			for _, raw := range strings.Split(*clipGlb, ",") {
				p := strings.TrimSpace(raw)
				if p == "" {
					continue
				}
				abs, err := filepath.Abs(p)
				if err != nil {
					return err
				}
				clipPaths = append(clipPaths, abs)
			}
			if len(clipPaths) > 0 {
				params["clipGlbs"] = clipPaths
			}
		}
		if strings.TrimSpace(*outDir) != "" {
			dirAbs, err := filepath.Abs(strings.TrimSpace(*outDir))
			if err != nil {
				return err
			}
			params["outDir"] = dirAbs
		}
		if strings.TrimSpace(*outPack) != "" {
			pAbs, err := filepath.Abs(strings.TrimSpace(*outPack))
			if err != nil {
				return err
			}
			params["outPack"] = pAbs
		}
		if strings.TrimSpace(*outManifest) != "" {
			mAbs, err := filepath.Abs(strings.TrimSpace(*outManifest))
			if err != nil {
				return err
			}
			params["outManifest"] = mAbs
		}
		if strings.TrimSpace(*outBundle) != "" {
			bAbs, err := filepath.Abs(strings.TrimSpace(*outBundle))
			if err != nil {
				return err
			}
			params["outBundle"] = bAbs
		}

		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "paracritter.adopt", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printParacritterAdopt(out)
		return nil

	case "audit":
		takes := map[string]bool{
			"--adapter": true, "-adapter": true,
			"--bone-map": true, "-bone-map": true,
			"--source-manifest": true, "-source-manifest": true,
			"--clip": true, "-clip": true,
			"--target-rig": true, "-target-rig": true,
			"--foot-style": true, "-foot-style": true,
			"--fps": true, "-fps": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter audit", flag.ExitOnError)
		adapter := fs.String("adapter", "", "Built-in bone-map adapter name or alias (auto-detected if omitted)")
		boneMap := fs.String("bone-map", "", "Path to custom bone-map JSON file")
		sourceManifest := fs.String("source-manifest", "", "Optional source .manifest.json (pass 'none' to disable auto-discovery)")
		clipName := fs.String("clip", "", "Optional single clip name to audit")
		targetRig := fs.String("target-rig", "", "Optional target creature-v1 family override (quad-v1, avian-v1, ...)")
		footStyle := fs.String("foot-style", "", "Optional foot-style override (digitigrade|unguligrade|plantigrade|graviportal)")
		fps := fs.Float64("fps", 30, "Sampling FPS for motion audit")
		loopCheck := fs.Bool("loop", false, "Force loop seam checks")
		failOnGait := fs.Bool("fail-on-gait", false, "Opt in to failing on gait-family and foot-slide checks for adopted creatures")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		if len(pos) != 1 {
			return fmt.Errorf("paracritter audit: expected one <creature> path (.glb, .adopted.json, or .manifest.json)\n\n%s", usage)
		}
		inAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		if _, err := os.Stat(inAbs); err != nil {
			return fmt.Errorf("paracritter audit: %w", err)
		}

		params := map[string]any{
			"creaturePath":      inAbs,
			"fps":               *fps,
			"loop":              *loopCheck,
			"failOnAdoptedGait": *failOnGait,
		}
		if strings.TrimSpace(*adapter) != "" {
			params["adapter"] = strings.TrimSpace(*adapter)
		}
		if strings.TrimSpace(*boneMap) != "" {
			bmAbs, err := filepath.Abs(strings.TrimSpace(*boneMap))
			if err != nil {
				return err
			}
			params["boneMap"] = bmAbs
		}
		if strings.TrimSpace(*sourceManifest) != "" {
			if strings.EqualFold(strings.TrimSpace(*sourceManifest), "none") {
				params["sourceManifest"] = "none"
			} else {
				smAbs, err := filepath.Abs(strings.TrimSpace(*sourceManifest))
				if err != nil {
					return err
				}
				params["sourceManifest"] = smAbs
			}
		}
		if strings.TrimSpace(*clipName) != "" {
			params["clip"] = strings.TrimSpace(*clipName)
		}
		if strings.TrimSpace(*targetRig) != "" {
			params["targetRig"] = strings.TrimSpace(*targetRig)
		}
		if strings.TrimSpace(*footStyle) != "" {
			params["footStyle"] = strings.TrimSpace(*footStyle)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "paracritter.audit", params, &out); err != nil {
			return err
		}
		if *asJSON {
			if err := writeJSON(out); err != nil {
				return err
			}
		} else {
			printParacritterAudit(out)
		}
		if ok, _ := out["ok"].(bool); !ok {
			os.Exit(1)
		}
		return nil

	case "convert":
		takes := map[string]bool{
			"--to": true, "-to": true,
			"--out": true, "-out": true,
			"--adapter": true, "-adapter": true,
			"--bone-map": true, "-bone-map": true,
			"--source-manifest": true, "-source-manifest": true,
			"--species": true, "-species": true,
			"--clip": true, "-clip": true,
			"--clips": true, "-clips": true,
			"--clip-glb": true, "-clip-glb": true,
			"--target-rig": true, "-target-rig": true,
			"--foot-style": true, "-foot-style": true,
			"--fps": true, "-fps": true,
			"--manifest-out": true, "-manifest-out": true,
			"--pack-out": true, "-pack-out": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter convert", flag.ExitOnError)
		toLevel := fs.String("to", "conformant", "Target conformance level (conformant)")
		outPath := fs.String("out", "", "Output conformant .glb path (required)")
		adapter := fs.String("adapter", "", "Built-in bone-map adapter name or alias (auto-detected if omitted)")
		boneMap := fs.String("bone-map", "", "Path to custom bone-map JSON file")
		sourceManifest := fs.String("source-manifest", "", "Optional source .manifest.json (pass 'none' to disable auto-discovery)")
		species := fs.String("species", "", "Species ID slug for converted manifest")
		clipName := fs.String("clip", "", "Optional single clip name to retarget")
		clipsArg := fs.String("clips", "", "Optional comma-separated clip names to retarget (default: all clips)")
		clipGlb := fs.String("clip-glb", "", "Optional comma-separated companion clip GLB path(s)")
		targetRig := fs.String("target-rig", "", "Optional target creature-v1 family override")
		footStyle := fs.String("foot-style", "", "Optional foot-style override (digitigrade|unguligrade|plantigrade|graviportal)")
		fps := fs.Float64("fps", 30, "Target sampling FPS")
		noReplantFeet := fs.Bool("no-replant-feet", false, "Disable 2-bone contract leg IK foot re-planting")
		manifestOut := fs.String("manifest-out", "", "Output path for conformant paracritter-manifest/1 JSON (default: <out>.manifest.json)")
		packOut := fs.String("pack-out", "", "Optional output path for conformant .aspack SpeciesPack")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		if len(pos) != 1 {
			return fmt.Errorf("paracritter convert: expected one <creature> path\n\n%s", usage)
		}
		if strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("paracritter convert: --out FILE.glb is required")
		}
		inAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		if _, err := os.Stat(inAbs); err != nil {
			return fmt.Errorf("paracritter convert: %w", err)
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}

		params := map[string]any{
			"creaturePath": inAbs,
			"to":           strings.TrimSpace(*toLevel),
			"out":          outAbs,
			"fps":          *fps,
			"replantFeet":  !*noReplantFeet,
		}
		if strings.TrimSpace(*adapter) != "" {
			params["adapter"] = strings.TrimSpace(*adapter)
		}
		if strings.TrimSpace(*boneMap) != "" {
			bmAbs, err := filepath.Abs(strings.TrimSpace(*boneMap))
			if err != nil {
				return err
			}
			params["boneMap"] = bmAbs
		}
		if strings.TrimSpace(*sourceManifest) != "" {
			if strings.EqualFold(strings.TrimSpace(*sourceManifest), "none") {
				params["sourceManifest"] = "none"
			} else {
				smAbs, err := filepath.Abs(strings.TrimSpace(*sourceManifest))
				if err != nil {
					return err
				}
				params["sourceManifest"] = smAbs
			}
		}
		if strings.TrimSpace(*species) != "" {
			params["species"] = strings.TrimSpace(*species)
		}
		if strings.TrimSpace(*clipName) != "" {
			params["clip"] = strings.TrimSpace(*clipName)
		}
		if strings.TrimSpace(*clipsArg) != "" {
			var list []string
			for _, part := range strings.Split(*clipsArg, ",") {
				p := strings.TrimSpace(part)
				if p != "" {
					list = append(list, p)
				}
			}
			if len(list) > 0 {
				params["clips"] = list
			}
		}
		if strings.TrimSpace(*clipGlb) != "" {
			var clipPaths []string
			for _, raw := range strings.Split(*clipGlb, ",") {
				p := strings.TrimSpace(raw)
				if p == "" {
					continue
				}
				abs, err := filepath.Abs(p)
				if err != nil {
					return err
				}
				clipPaths = append(clipPaths, abs)
			}
			if len(clipPaths) > 0 {
				params["clipGlbs"] = clipPaths
			}
		}
		if strings.TrimSpace(*targetRig) != "" {
			params["targetRig"] = strings.TrimSpace(*targetRig)
		}
		if strings.TrimSpace(*footStyle) != "" {
			params["footStyle"] = strings.TrimSpace(*footStyle)
		}
		if strings.TrimSpace(*manifestOut) != "" {
			mAbs, err := filepath.Abs(strings.TrimSpace(*manifestOut))
			if err != nil {
				return err
			}
			params["manifestOut"] = mAbs
		}
		if strings.TrimSpace(*packOut) != "" {
			pAbs, err := filepath.Abs(strings.TrimSpace(*packOut))
			if err != nil {
				return err
			}
			params["packOut"] = pAbs
		}

		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "paracritter.convert", params, &out); err != nil {
			return err
		}
		if *asJSON {
			if err := writeJSON(out); err != nil {
				return err
			}
		} else {
			printParacritterConvert(out)
		}
		if ok, _ := out["ok"].(bool); !ok {
			os.Exit(1)
		}
		return nil

	case "tack":
		takes := map[string]bool{
			"--equip": true, "-equip": true,
			"--out": true, "-out": true,
			"--manifest-out": true, "-manifest-out": true,
			"--adapter": true, "-adapter": true,
			"--bone-map": true, "-bone-map": true,
			"--clip-glb": true, "-clip-glb": true,
			"--exclude-materials": true, "-exclude-materials": true,
			"--tint-primary": true, "-tint-primary": true,
			"--tint-secondary": true, "-tint-secondary": true,
			"--tint-metal": true, "-tint-metal": true,
			"--horn-style": true, "-horn-style": true,
			"--scale": true, "-scale": true,
			"--age": true, "-age": true,
			"--body-length": true, "-body-length": true,
			"--barrel-girth": true, "-barrel-girth": true,
			"--barrel-depth": true, "-barrel-depth": true,
			"--leg-length": true, "-leg-length": true,
			"--head-size": true, "-head-size": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("paracritter tack", flag.ExitOnError)
		equip := fs.String("equip", "", "Comma-separated canonical tack slots to equip (saddle,harness,bridle,collar,horns,antlers,saddlebags,barding,mane_crest)")
		outPath := fs.String("out", "", "Optional output GLB path")
		manifestOut := fs.String("manifest-out", "", "Optional output paracritter-manifest/1 JSON path")
		adapter := fs.String("adapter", "", "Optional built-in adapter name or alias")
		boneMap := fs.String("bone-map", "", "Optional custom bone-map JSON path")
		clipGlb := fs.String("clip-glb", "", "Optional comma-separated companion clip GLB path(s)")
		excludeMats := fs.String("exclude-materials", "", "Optional comma-separated legacy material names to exclude from body mesh")
		tintPrimary := fs.String("tint-primary", "", "Primary tack dye hex (#RRGGBB)")
		tintSecondary := fs.String("tint-secondary", "", "Secondary tack dye hex (#RRGGBB)")
		tintMetal := fs.String("tint-metal", "", "Hardware metal tint hex (#RRGGBB)")
		hornStyle := fs.String("horn-style", "", "Horn geometry variant (curved|ram|straight|antlers)")
		scale := fs.Float64("scale", 0, "Optional frame.scale warp override")
		age := fs.Float64("age", -1, "Optional frame.age warp override (0..1)")
		bodyLength := fs.Float64("body-length", 0, "Optional frame.bodyLength warp override")
		barrelGirth := fs.Float64("barrel-girth", 0, "Optional frame.barrelGirth warp override")
		barrelDepth := fs.Float64("barrel-depth", 0, "Optional frame.barrelDepth warp override")
		legLength := fs.Float64("leg-length", 0, "Optional frame.legLength warp override")
		headSize := fs.Float64("head-size", 0, "Optional frame.headSize warp override")
		noReins := fs.Bool("no-reins", false, "Omit skinned reins from bridle/harness")
		noStirrups := fs.Bool("no-stirrups", false, "Omit stirrups from saddle")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		if len(pos) != 1 {
			return fmt.Errorf("paracritter tack: expected one <creature> path\n\n%s", usage)
		}
		inAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		if _, err := os.Stat(inAbs); err != nil {
			return fmt.Errorf("paracritter tack: %w", err)
		}

		params := map[string]any{
			"creaturePath": inAbs,
			"noReins":      *noReins,
			"noStirrups":   *noStirrups,
		}
		if strings.TrimSpace(*equip) != "" {
			params["equip"] = strings.TrimSpace(*equip)
		}
		if strings.TrimSpace(*outPath) != "" {
			oAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
			if err != nil {
				return err
			}
			params["out"] = oAbs
		}
		if strings.TrimSpace(*manifestOut) != "" {
			mAbs, err := filepath.Abs(strings.TrimSpace(*manifestOut))
			if err != nil {
				return err
			}
			params["manifestOut"] = mAbs
		}
		if strings.TrimSpace(*adapter) != "" {
			params["adapter"] = strings.TrimSpace(*adapter)
		}
		if strings.TrimSpace(*boneMap) != "" {
			bAbs, err := filepath.Abs(strings.TrimSpace(*boneMap))
			if err != nil {
				return err
			}
			params["boneMap"] = bAbs
		}
		if strings.TrimSpace(*clipGlb) != "" {
			var clipPaths []string
			for _, raw := range strings.Split(*clipGlb, ",") {
				p := strings.TrimSpace(raw)
				if p == "" {
					continue
				}
				abs, err := filepath.Abs(p)
				if err != nil {
					return err
				}
				clipPaths = append(clipPaths, abs)
			}
			if len(clipPaths) > 0 {
				params["clipGlbs"] = clipPaths
			}
		}
		if strings.TrimSpace(*excludeMats) != "" {
			var list []string
			for _, m := range strings.Split(*excludeMats, ",") {
				if t := strings.TrimSpace(m); t != "" {
					list = append(list, t)
				}
			}
			if len(list) > 0 {
				params["excludeMaterials"] = list
			}
		}
		if strings.TrimSpace(*tintPrimary) != "" {
			params["tintPrimary"] = strings.TrimSpace(*tintPrimary)
		}
		if strings.TrimSpace(*tintSecondary) != "" {
			params["tintSecondary"] = strings.TrimSpace(*tintSecondary)
		}
		if strings.TrimSpace(*tintMetal) != "" {
			params["tintMetal"] = strings.TrimSpace(*tintMetal)
		}
		if strings.TrimSpace(*hornStyle) != "" {
			params["hornStyle"] = strings.TrimSpace(*hornStyle)
		}
		if *scale > 0 {
			params["scale"] = *scale
		}
		if *age >= 0 {
			params["age"] = *age
		}
		if *bodyLength > 0 {
			params["bodyLength"] = *bodyLength
		}
		if *barrelGirth > 0 {
			params["barrelGirth"] = *barrelGirth
		}
		if *barrelDepth > 0 {
			params["barrelDepth"] = *barrelDepth
		}
		if *legLength > 0 {
			params["legLength"] = *legLength
		}
		if *headSize > 0 {
			params["headSize"] = *headSize
		}

		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "paracritter.tack", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printParacritterTack(out)
		return nil

	default:
		return fmt.Errorf("unknown paracritter subcommand %q\n\n%s", sub, usage)
	}
}

func printParacritterAdapters(out map[string]any) {
	list, _ := out["adapters"].([]any)
	fmt.Printf("Paracritter bone-map adapters (%d built-in, contract creature-v1):\n", len(list))
	for _, item := range list {
		m, _ := item.(map[string]any)
		id, _ := m["id"].(string)
		fam, _ := m["targetFamily"].(string)
		bc, _ := m["boneCount"].(float64)
		rot, _ := m["facingOffsetDeg"].(float64)
		label, _ := m["label"].(string)
		rotStr := ""
		if rot != 0 {
			rotStr = fmt.Sprintf(", facing %+.0f°", rot)
		}
		fmt.Printf("  %-30s %-11s (%2.0f bones%s)  %s\n", id, fam, bc, rotStr, label)
	}
}

func printParacritterAdopt(out map[string]any) {
	species, _ := out["species"].(string)
	conformance, _ := out["conformance"].(string)
	rigProfile, _ := out["rigProfile"].(string)
	targetFamily, _ := out["targetFamily"].(string)
	adapter, _ := out["adapter"].(map[string]any)
	stats, _ := out["stats"].(map[string]any)
	verified, _ := out["verified"].(map[string]any)

	fmt.Printf("Adopted %q (%s, rigProfile=%s, targetFamily=%s)\n", species, conformance, rigProfile, targetFamily)
	fmt.Printf("  Adapter:   %s (auto=%v, mapped=%v, unmapped=%v, facingOffset=%v°)\n",
		adapter["id"], adapter["autoDetected"], adapter["mappedBoneCount"], adapter["unmappedBoneCount"], adapter["facingOffsetDeg"])
	fmt.Printf("  Geometry:  %v bones, %v verts, %v tris, %v clips\n",
		stats["boneCount"], stats["skinVerts"], stats["triangleCount"], stats["clipCount"])
	fmt.Printf("  Verified:  SpeciesKernel=%v, clipsPlayable=%v\n",
		verified["loadedThroughSpeciesKernel"], verified["clipsPlayable"])
	packBytes, _ := out["packBytes"].(float64)
	fmt.Printf("  Manifest:  %s\n", out["outManifest"])
	fmt.Printf("  Pack:      %s (%.0f bytes)\n", out["outPack"], packBytes)
	fmt.Printf("  Bundle:    %s\n", out["outBundle"])
	if warns, _ := out["warnings"].([]any); len(warns) > 0 {
		for _, w := range warns {
			fmt.Printf("  WARN: %v\n", w)
		}
	}
}

func printParacritterAudit(out map[string]any) {
	conformance, _ := out["conformance"].(string)
	status, _ := out["status"].(string)
	targetFamily, _ := out["targetFamily"].(string)
	adapter, _ := out["adapter"].(map[string]any)
	gaps, _ := out["gaps"].(map[string]any)
	restPose, _ := gaps["restPose"].(map[string]any)
	axes, _ := gaps["axes"].(map[string]any)
	ikLegs, _ := gaps["ikLegs"].(map[string]any)
	warns, _ := out["warnings"].([]any)
	errs, _ := out["errors"].([]any)

	fmt.Printf("Paracritter audit [%s]: conformance=%s targetFamily=%s adapter=%s (auto=%v)\n",
		strings.ToUpper(status), conformance, targetFamily, adapter["id"], adapter["autoDetected"])
	if missingReq, _ := gaps["missingRequiredSlots"].([]any); len(missingReq) > 0 {
		var parts []string
		for _, s := range missingReq {
			parts = append(parts, fmt.Sprintf("%v", s))
		}
		fmt.Printf("  Missing required slots (%d): %s\n", len(parts), strings.Join(parts, ", "))
	} else {
		fmt.Printf("  Missing required slots: 0\n")
	}
	fmt.Printf("  IK legs:   %v/%v resolved\n", ikLegs["resolvedCount"], ikLegs["expectedCount"])
	fmt.Printf("  Rest pose: facing=%v (dotZ=%v), originZMid=%vm (limit ±%vm), hasRoot=%v, minFootY=%vm\n",
		restPose["facing"], restPose["facingDotZ"], restPose["originZMidM"], restPose["originZLimitM"], restPose["hasRootBone"], restPose["minFootYM"])
	fmt.Printf("  Axes:      up=%v forward=%v left=%v rootScale=%v rootRot=%v° matchesContract=%v\n",
		axes["up"], axes["forward"], axes["left"], axes["rootScale"], axes["rootRotationDeg"], axes["matchesContract"])

	if steps, _ := gaps["conversionSteps"].([]any); len(steps) > 0 {
		fmt.Printf("  Conversion plan (%d steps):\n", len(steps))
		for _, st := range steps {
			fmt.Printf("    - %v\n", st)
		}
	}
	fmt.Printf("  Issues:    %d error(s), %d warning(s)\n", len(errs), len(warns))
	for _, e := range errs {
		em, _ := e.(map[string]any)
		fmt.Printf("  ERROR [%v] %v\n", em["code"], em["message"])
	}
	for _, w := range warns {
		wm, _ := w.(map[string]any)
		fmt.Printf("  WARN  [%v] %v\n", wm["code"], wm["message"])
	}
}

func printParacritterConvert(out map[string]any) {
	species, _ := out["species"].(string)
	family, _ := out["family"].(string)
	footStyle, _ := out["footStyle"].(string)
	transforms, _ := out["transforms"].(map[string]any)
	before, _ := out["before"].(map[string]any)
	after, _ := out["after"].(map[string]any)

	fmt.Printf("Converted %q -> conformant %s (footStyle=%s, status=%v, ok=%v)\n",
		species, family, footStyle, after["status"], after["ok"])
	glbBytes, _ := out["bytes"].(float64)
	fmt.Printf("  Output GLB: %s (%.0f bytes)\n", out["out"], glbBytes)
	fmt.Printf("  Manifest:   %s\n", out["manifestOut"])
	if packOut, ok := out["packOut"].(string); ok && packOut != "" {
		packBytes, _ := out["packBytes"].(float64)
		fmt.Printf("  Pack:       %s (%.0f bytes)\n", packOut, packBytes)
	}
	fmt.Printf("  Transforms: adapter=%v facingRot=%v° offset=%v bones=%v->%v verts=%v tris=%v clips=%v\n",
		transforms["adapterId"], transforms["facingRotationDeg"], transforms["worldOffsetM"],
		transforms["sourceBoneCount"], transforms["targetBoneCount"],
		transforms["vertexCount"], transforms["triangleCount"], transforms["clipsRetargeted"])
	fmt.Printf("  Before:     conformance=%v status=%v originZMid=%v facingDotZ=%v warnings=%v errors=%v\n",
		before["conformance"], before["status"], before["originZMidM"], before["facingDotZ"], before["warningCount"], before["errorCount"])
	fmt.Printf("  After:      conformance=%v status=%v originZMid=%v facingDotZ=%v warnings=%v errors=%v\n",
		after["conformance"], after["status"], after["originZMidM"], after["facingDotZ"], after["warningCount"], after["errorCount"])
	if clips, _ := out["clips"].([]any); len(clips) > 0 {
		for _, c := range clips {
			cm, _ := c.(map[string]any)
			fmt.Printf("    clip %-14v slide: %v%% -> %v%% S (replanted=%v, audit=%v)\n",
				cm["manifestId"], cm["footSlideBeforePctS"], cm["footSlideAfterPctS"], cm["replanted"], cm["afterAuditStatus"])
		}
	}
}

func printParacritterTack(out map[string]any) {
	species, _ := out["species"].(string)
	family, _ := out["family"].(string)
	adapter, _ := out["adapter"].(string)
	fmt.Printf("Paracritter tack: species=%q family=%s adapter=%s\n", species, family, adapter)
	if sup, _ := out["supportedTackSlots"].([]any); len(sup) > 0 {
		var s []string
		for _, v := range sup {
			s = append(s, fmt.Sprintf("%v", v))
		}
		fmt.Printf("  Supported slots:  %s\n", strings.Join(s, ", "))
	}
	if unsup, _ := out["unsupportedTackSlots"].(map[string]any); len(unsup) > 0 {
		for k, v := range unsup {
			fmt.Printf("  Unsupported slot: %s (%v)\n", k, v)
		}
	}
	if eq, _ := out["equipped"].([]any); len(eq) > 0 {
		for _, item := range eq {
			m, _ := item.(map[string]any)
			fmt.Printf("  Equip %-12v ok=%v kind=%v clearance=%vm bones=%v",
				m["slot"], m["ok"], m["mountKind"], m["clearanceAppliedM"], m["bones"])
			if r, _ := m["reason"].(string); r != "" {
				fmt.Printf(" (%s)", r)
			}
			fmt.Println()
		}
	}
	if outPath, _ := out["out"].(string); outPath != "" {
		b, _ := out["bytes"].(float64)
		fmt.Printf("  Output GLB:       %s (%.0f bytes)\n", outPath, b)
	}
	if mOut, _ := out["manifestOut"].(string); mOut != "" {
		fmt.Printf("  Manifest:         %s\n", mOut)
	}
}

type paracritterPackIndexEntry struct {
	ID          string `json:"id"`
	Label       string `json:"label,omitempty"`
	Family      string `json:"family,omitempty"`
	Conformance string `json:"conformance,omitempty"`
	File        string `json:"file"`
	PaintFile   string `json:"paintFile,omitempty"`
	Bytes       int64  `json:"bytes,omitempty"`
}

type paracritterPackIndexDoc struct {
	Schema string                      `json:"schema"`
	Packs  []paracritterPackIndexEntry `json:"packs"`
}

func readAspackHeaderMeta(path string) (map[string]any, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var prefix [16]byte
	if _, err := f.Read(prefix[:]); err != nil {
		return nil, err
	}
	if string(prefix[:4]) != "ASPK" || (prefix[4] != 1 && prefix[4] != 2) {
		return nil, fmt.Errorf("invalid .aspack header in %s", path)
	}
	headerLen := binary.LittleEndian.Uint32(prefix[8:12])
	if headerLen == 0 || headerLen > 16*1024*1024 {
		return nil, fmt.Errorf("invalid .aspack header length %d in %s", headerLen, path)
	}
	headerBuf := make([]byte, headerLen)
	if _, err := f.Read(headerBuf); err != nil {
		return nil, err
	}
	var hdr struct {
		Meta map[string]any `json:"meta"`
	}
	if err := json.Unmarshal(headerBuf, &hdr); err != nil {
		return nil, err
	}
	return hdr.Meta, nil
}

func runParacritterPacks(args []string) error {
	fs := flag.NewFlagSet("paracritter packs", flag.ExitOnError)
	packsDir := fs.String("packs-dir", "", "Paracritter packs directory (default: packages/paracritter-data/packs)")
	rebuildIndex := fs.Bool("rebuild-index", false, "Write/refresh index.json (paracritter-pack-index/1)")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	dir := strings.TrimSpace(*packsDir)
	if dir == "" {
		dir = filepath.Join(findRepoRoot(), "packages", "paracritter-data", "packs")
	}
	dirAbs, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dirAbs, 0o755); err != nil {
		return err
	}

	entries, err := os.ReadDir(dirAbs)
	if err != nil {
		return err
	}
	var packs []paracritterPackIndexEntry
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(strings.ToLower(ent.Name()), ".aspack") {
			continue
		}
		full := filepath.Join(dirAbs, ent.Name())
		info, statErr := ent.Info()
		meta, metaErr := readAspackHeaderMeta(full)
		if metaErr != nil {
			continue
		}
		if hidden, _ := meta["hidden"].(bool); hidden {
			continue
		}
		id, _ := meta["id"].(string)
		if id == "" {
			id = strings.TrimSuffix(ent.Name(), filepath.Ext(ent.Name()))
		}
		label, _ := meta["label"].(string)
		family, _ := meta["family"].(string)
		conf, _ := meta["conformance"].(string)
		item := paracritterPackIndexEntry{
			ID:          id,
			Label:       label,
			Family:      family,
			Conformance: conf,
			File:        ent.Name(),
		}
		if statErr == nil {
			item.Bytes = info.Size()
		}
		// Optional companion sidecar paint PNG (<stem>.png)
		stem := strings.TrimSuffix(ent.Name(), filepath.Ext(ent.Name()))
		if _, err := os.Stat(filepath.Join(dirAbs, stem+".png")); err == nil {
			item.PaintFile = stem + ".png"
		}
		packs = append(packs, item)
	}
	sort.Slice(packs, func(i, j int) bool { return packs[i].ID < packs[j].ID })

	doc := paracritterPackIndexDoc{
		Schema: "paracritter-pack-index/1",
		Packs:  packs,
	}
	indexPath := filepath.Join(dirAbs, "index.json")
	if *rebuildIndex {
		raw, err := json.MarshalIndent(doc, "", "  ")
		if err != nil {
			return err
		}
		if err := os.WriteFile(indexPath, append(raw, '\n'), 0o644); err != nil {
			return err
		}
	}

	out := map[string]any{
		"ok":           true,
		"packsDir":     dirAbs,
		"indexPath":    indexPath,
		"indexWritten": *rebuildIndex,
		"count":        len(packs),
		"packs":        packs,
	}
	if *asJSON {
		return writeJSON(out)
	}
	fmt.Printf("Paracritter packs (%s): %d real species pack(s)\n", dirAbs, len(packs))
	for _, p := range packs {
		fmt.Printf("  %-20s %-10s %-10s %s (%d bytes)\n", p.ID, p.Family, p.Conformance, p.File, p.Bytes)
	}
	if *rebuildIndex {
		fmt.Printf("  Wrote %s\n", indexPath)
	}
	return nil
}

func runParacritterBakePaint(args []string) error {
	takes := map[string]bool{
		"--render-guide": true, "-render-guide": true,
		"--views": true, "-views": true,
		"--view-size": true, "-view-size": true,
		"--views-dir": true, "-views-dir": true,
		"--guide-dir": true, "-guide-dir": true,
		"--out": true, "-out": true,
		"--out-glb": true, "-out-glb": true,
		"--proof-out": true, "-proof-out": true,
		"--size": true, "-size": true,
		"--delight": true, "-delight": true,
		"--erode-px": true, "-erode-px": true,
		"--blend-power": true, "-blend-power": true,
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("paracritter bake-paint", flag.ExitOnError)
	renderGuide := fs.String("render-guide", "", "Optional directory to render calibrated orthographic creature guide views")
	views := fs.Int("views", 8, "Number of turnaround guide views (default 8)")
	viewSize := fs.Int("view-size", 512, "Guide view resolution (default 512)")
	viewsDir := fs.String("views-dir", "", "Calibrated multi-view directory (manifest.json + views/)")
	guideDir := fs.String("guide-dir", "", "Optional guide.json + depth16/ directory (defaults to --views-dir)")
	outPaint := fs.String("out", "", "Output RGBA8 PNG paint path (feeds Workstream E coat layers)")
	outGlb := fs.String("out-glb", "", "Optional output GLB with baked paint applied via Workstream E")
	proofOut := fs.String("proof-out", "", "Optional 5-panel visual proof PNG path")
	size := fs.Int("size", 512, "Baked UV paint resolution (default 512)")
	delight := fs.Float64("delight", 0.65, "SH1 directional delighting strength [0..1]")
	erodePx := fs.Int("erode-px", 2, "Silhouette rim erosion pixels")
	blendPower := fs.Float64("blend-power", 12.0, "Multi-view facing blend sharpness")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)

	if len(pos) != 1 {
		return fmt.Errorf("paracritter bake-paint: expected one <creature.glb> path")
	}
	glbAbs, err := filepath.Abs(pos[0])
	if err != nil {
		return err
	}
	if _, err := os.Stat(glbAbs); err != nil {
		return fmt.Errorf("paracritter bake-paint: %w", err)
	}

	repoRoot := findRepoRoot()
	pyScript := filepath.Join(repoRoot, "workers", "py", "vdtm_math", "critter_texture_bake.py")
	pyArgs := []string{
		pyScript,
		"--glb", glbAbs,
		"--size", fmt.Sprintf("%d", *size),
		"--delight", fmt.Sprintf("%.4f", *delight),
		"--erode-px", fmt.Sprintf("%d", *erodePx),
		"--blend-power", fmt.Sprintf("%.4f", *blendPower),
		"--views", fmt.Sprintf("%d", *views),
		"--view-size", fmt.Sprintf("%d", *viewSize),
	}
	if strings.TrimSpace(*renderGuide) != "" {
		abs, _ := filepath.Abs(strings.TrimSpace(*renderGuide))
		pyArgs = append(pyArgs, "--render-guide", abs)
	}
	if strings.TrimSpace(*viewsDir) != "" {
		abs, _ := filepath.Abs(strings.TrimSpace(*viewsDir))
		pyArgs = append(pyArgs, "--views-dir", abs)
	}
	if strings.TrimSpace(*guideDir) != "" {
		abs, _ := filepath.Abs(strings.TrimSpace(*guideDir))
		pyArgs = append(pyArgs, "--guide-dir", abs)
	}
	var outPaintAbs string
	if strings.TrimSpace(*outPaint) != "" {
		outPaintAbs, _ = filepath.Abs(strings.TrimSpace(*outPaint))
		pyArgs = append(pyArgs, "--out", outPaintAbs)
	}
	if strings.TrimSpace(*proofOut) != "" {
		abs, _ := filepath.Abs(strings.TrimSpace(*proofOut))
		pyArgs = append(pyArgs, "--proof-out", abs)
	}

	cmd := exec.Command("python3", pyArgs...)
	rawOut, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("paracritter bake-paint failed: %w\n%s", err, strings.TrimSpace(string(rawOut)))
	}

	var result map[string]any
	lines := strings.Split(strings.TrimSpace(string(rawOut)), "\n")
	if len(lines) > 0 {
		_ = json.Unmarshal([]byte(lines[len(lines)-1]), &result)
	}
	if result == nil {
		result = map[string]any{"ok": true, "raw": strings.TrimSpace(string(rawOut))}
	}

	if strings.TrimSpace(*outGlb) != "" && outPaintAbs != "" {
		outGlbAbs, _ := filepath.Abs(strings.TrimSpace(*outGlb))
		glbBytes, readErr := os.ReadFile(glbAbs)
		if readErr != nil {
			return fmt.Errorf("paracritter bake-paint read glb: %w", readErr)
		}
		pngBytes, readErr := os.ReadFile(outPaintAbs)
		if readErr != nil {
			return fmt.Errorf("paracritter bake-paint read paint: %w", readErr)
		}
		matIdx := -1
		if v, ok := result["materialIndex"].(float64); ok {
			matIdx = int(v)
		}
		matName, _ := result["materialName"].(string)
		meshIdx := -1
		if v, ok := result["meshIndex"].(float64); ok {
			meshIdx = int(v)
		}
		primIdx := -1
		if v, ok := result["primitiveIndex"].(float64); ok {
			primIdx = int(v)
		}
		var target *glb.BaseColorTarget
		if matIdx >= 0 || matName != "" || (meshIdx >= 0 && primIdx >= 0) {
			target = &glb.BaseColorTarget{
				MeshIndex:      meshIdx,
				PrimitiveIndex: primIdx,
				MaterialIndex:  matIdx,
				MaterialName:   matName,
			}
		}
		replaced, texInfo, repErr := glb.ReplaceBaseColorPNGForTarget(glbBytes, pngBytes, false, target)
		if repErr != nil {
			return fmt.Errorf("paracritter bake-paint apply: %w", repErr)
		}
		if err := os.MkdirAll(filepath.Dir(outGlbAbs), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(outGlbAbs, replaced, 0o644); err != nil {
			return err
		}
		result["outGlb"] = outGlbAbs
		if texInfo != nil {
			result["boundMaterialIndex"] = texInfo.MaterialIndex
		}
	}

	if *asJSON {
		return writeJSON(result)
	}
	fmt.Printf("Paracritter Stage 3 bake-paint complete:\n")
	if op, _ := result["outPaint"].(string); op != "" {
		fmt.Printf("  Paint PNG:  %s (%vx%v, seenCoverage=%v)\n", op, result["width"], result["height"], result["seenCoverage"])
	}
	if og, _ := result["outGlb"].(string); og != "" {
		fmt.Printf("  Output GLB: %s\n", og)
	}
	if po, _ := result["proofOut"].(string); po != "" {
		fmt.Printf("  Proof PNG:  %s\n", po)
	}
	return nil
}
