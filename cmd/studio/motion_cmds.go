package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// runMotion implements `studio motion`: range-limited motion authoring on a Parahuman
// (docs/motion/authoring-v1.md). Specs are motion-spec/1 JSON; every value goes through the
// rig's control ranges and couplings, so agents cannot produce impossible poses.
// fpsFramingGuidance is printed where first-person work starts, so the conventions reach an agent that has not
// read the guide. Keep it in step with "What makes a first-person view work" in docs/motion/fps-authoring.md.
const fpsFramingGuidance = `Before placing a first-person weapon:
  - Compose the picture, not a person. The weapon is the subject, larger than life, lower right, turned in and cropped by the frame edge.
  - Hide the arm below the edge. Long guns hide the trigger hand too; only the support hand may show.
  - A held gun points vaguely ahead with its muzzle 10-15 degrees low, never at the crosshair. The hit is a raycast. Only aimed-down-sights poses line up.
  - Hide the support hand under the gun until only fingers show.
  - A strike is a flourish: sweep through the view and out. The hit is a raycast, so never aim the weapon at the crosshair and hold it there.
  - After any change run "studio motion critique" and give its prompt to a fresh subagent. Do not tell it what changed.
  Guide: docs/motion/fps-authoring.md ("What makes a first-person view work")
  Where shipped games put the weapon: https://wiki.dragonden.stream/wiki/first-person-weapon-framing`

func runMotion(args []string) error {
	const usage = `usage: studio motion <describe|init-fps|arms|validate|bake|preview|critique|generate|capture|physics|physics-audit|finish|merge|convert-rig|library|build-pack|build-bank|extract|compare|grip|grip-check|wrist-check|rekey|weapon-init|export-prop|hands|sequence|audit-glb|retarget|creature-describe|creature-bake> [flags]

  describe [--preset P] [--json]
      List authoring controls (ranges, units, positive direction), couplings, stances and primitives.
  init-fps [--out-dir DIR] [--archetype rifle|shotgun|pistol|melee|all] [--hand R|L] [--fps 30] [--inline-anchor] [--overwrite] [--json]
      List or scaffold reusable socket-adaptive weaponIk + motion-pose/1 FPS starter templates (idle, walk, fire, reload, equip, melee, throw).
  validate (<spec.motion.json> | <clip.glb>) [--preset P] [--strict] [--fps] [--fps-context ctx.json] [--character-glb char.glb] [--clip NAME]
           [--fps-fov 75] [--fps-near 0.05] [--fps-aspect 16:9] [--eye-height M] [--eye-offset x,y,z] [--fps-offset r,u,b]
           [--prop preset|weapon.glb] [--weapon-rig rig.json] [--grip grip.json] [--socket-json sock.json] [--muzzle-axis +Z] [--no-diagnostics] [--json]
      Compile and run the spec (or validate a baked GLB directly); report errors, clamps, body overlaps, and FPS clearance/barrel-aim/occlusion checks.
  bake [<spec.motion.json>] (--out FILE.glb | --project DIR) [--clips a.motion.json,b.motion.json]
       [--skeleton-only] [--rig ue5-core-82|fp-view-68|ue5-fps-72|mpfb-123|mpfb-57-fps|mixamo-22] [--reference-rig ref.glb] [--keep-digits-neutral]
       [--seat-height M] [--fps-context ctx.json] [--character-glb char.glb] [--prop preset|weapon.glb] [--weapon-rig rig.json] [--socket-json sock.json]
       [--fps-fov 75] [--eye-height M] [--fps-offset r,u,f] [--muzzle-axis +Z] [--preset P] [--surface S] [--strict] [--json]
      Validate and bake one or more specs to a GLB clip/pack (solves weaponIk layers & anchors, preserves exact key/mark/event samples).
  preview (<spec.motion.json> | <clip.glb> | --glb <clip.glb>) --out (sheet.png | clip.mp4 | clip.webm) [--clip NAME] [--at T | --times a,b,c]
          [--views V,...|turnaround|fps|fps+side|grip-proof] [--video] [--video-fps 30|60] [--audio-cues]
          [--fps-context ctx.json] [--character-glb char.glb] [--azimuth DEG] [--elevation DEG] [--recipe parahuman.json] [--headless]
          [--fps-fov 75] [--fps-near 0.05] [--fps-aspect 16:9] [--eye-height M] [--eye-offset x,y,z] [--fps-offset r,u,f]
          [--prop preset|weapon.glb] [--weapon-rig rig.json] [--grip grip.json] [--socket-json sock.json] [--muzzle-axis +Z]
          [--focus BONE] [--skeleton] [--label TXT] [--ref-label TXT] [--ref clip.glb] [--ref-clip NAME] [--ref-mode overlay|side-by-side]
          [--surface S] [--preset P] [--size PX] [--feed] [--json]
      Render a contact sheet PNG or looping MP4/WebM video proof (+ optional audio cue clicks) with WYSIWYG FPS aim-axis HUD.
  critique (<clip.glb> --clip NAME | <spec.motion.json> | --sequence seq.json) --out-dir DIR [--video] [--views quad-2x2] [--loop-cycles 3] [--station SPEC|ID] [--diagnostics] [--times a,b,c] [preview flags]
      Render clean FPS keyframes OR a 2x2 multi-angle / stitched-sequence MP4 with an unprimed prompt for a fresh critic subagent.
  generate <spec.choreo.json | dir> [--out winner.glb] [--rig ue5-core-82|mpfb-123|mpfb-57-fps|mixamo-22] [--reference-rig char.glb]
           [--station SPEC|ID] [--finger-rig weapon-rig.json] [--additive-spec tweak.motion.json] [--upper-body]
           [--model kimodo-soma-rp|kimodo-soma-seed] [--seeds 1,2,3,4] [--host gpu-lab|local] [--colab-out DIR] [--ingest-result DIR] [--critique-out DIR] [--json]
      Generate Best-of-N SOMA-77 takes via Kimodo (gpu-lab, local, or Colab manifest), retarget via canonical SOMA -> ue5-core-82, rank with Step 1 humanoid audit, and promote the winner.
  capture (<video.mp4|webm|mov> | --from-smpl-npz FILE | --ingest-result DIR) --out <clip.glb> [--host colab|gpu-lab|local] [--colab-host colab-bake]
          [--start SEC] [--end SEC] [--fps 30] [--clip-name NAME] [--static-cam] [--smooth-hz 8.0] [--align-facing +Z] [--yaw-offset DEG]
          [--reference-rig char.glb] [--station ID] [--loop] [--root-offset x,y,z] [--hand-pin SPEC] [--finger-rig R.json] [--finger-rig-l L.json] [--critique-out DIR] [--json]
      Extract world-grounded SMPL-X motion from monocular video via GVHMR, convert to soma-motion/1, retarget, finish, and optionally render a 2x2 critique MP4.
  physics-audit <clip.glb|.bvh|.npz|.soma.json> [--clip NAME] [--fps 30] [--mass-kg 75] [--station ID] [--impact-times t1,t2] [--out audit.json] [--json]
      Run CPU MuJoCo inverse dynamics (mj_inverse) to diagnose airborne residuals, friction-cone violations, ZMP balance margin, and peak joint torques.
  physics <clip.npz|.bvh|.soma.json|.glb> [--out tracked.glb] [--out-dir DIR] [--mode protomotions|mujoco-pd] [--reference-rig char.glb]
          [--station ID] [--impact-times t1,t2] [--ab-report] [--critique-out DIR] [--json]
      Track a SOMA motion through ProtoMotions' MuJoCo-verified anatomic_soma_bones_fsq RL policy (or pure MuJoCo PD), preserve Kimodo fingers, retarget to Parahuman, and optionally run a BEFORE/AFTER A/B report + 2x2 MP4 proof.
  extract <clip.glb> --out draft.motion.json [--clip NAME] [--name TITLE] [--fps 30] [--fps-stage]
          [--fps-gain 0.65] [--fps-reach 0.44] [--fps-clearance 0.28] [--tolerance 2]
          [--stance relaxed|rest] [--preset P] [--json]
      Retarget an existing animated GLB onto Parahuman, measure controls, and simplify to motion-spec/1 (optionally camera-space staged for FPS).
  compare <spec.motion.json> --ref <clip.glb> [--clip NAME] [--fps 30] [--preset P] [--json]
      Compare an authored spec against a reference GLB clip; report end-effector drift (mm) and control diffs.
  grip [<weapon.glb>] [--prop sword|pistol|rifle|axe|dagger|hammer|tongs] [--recipe sword|axe|dagger|pistol|pistol-fire|rifle|longarm|shotgun|staff|torch|fist|relaxed|open]
       [--hand R|L] [--flip] [--flip-edge] [--roll DEG] [--pitch DEG] [--slide M] [--depth M] [--stop guard|butt|mid|trigger]
       [--pick x,y,z] [--handle-axis +Y|x,y,z] [--muzzle-axis +Z|x,y,z] [--weapon-rig in.weapon-rig.json] [--recipe-json parahuman.json] [--rig-glb character.glb]
       [--spec in.motion.json] [--out-spec out.motion.json] [--out-grip grip.json] [--out-weapon-rig weapon-rig.json] [--out-glb grip.glb] [--proof sheet.png] [--weapon-gizmos]
       [--rig ue5-core-82|fp-view-68|mpfb-57-fps|mpfb-123] [--preset P] [--surface styled|blockout|mannequin] [--json]
      Auto-detect weapon handle (or honor authored --weapon-rig parts), seat flush into palm, solve contact-driven finger grip, emit weapon-rig/1 sidecar, and optionally render a 4-angle proof sheet.
  grip-check --rig-glb arms.glb --weapon-glb weapon.glb --weapon-rig weapon-rig.json [--clips-glb clips.glb [--clips A,B]] [--locked-grip] [--fps 10] [--limit-mm 3] [--sheet worst.png] [--json]
      Measure a saved grip, or every frame of finished clips, against the drawn skin and the weapon's real surface: depth inside the weapon, fingertips on it, and when each is worst. Exits 1 when a hold fails.
  wrist-check <clips.glb> [--clips A,B] [--fov 75] [--aspect 16:9] [--all] [--strict] [--json]
      Report wrists that stay bent further than a person would keep them: tense (yellow) or painful (red), for how long, and the key's forearm that would ease them. Bends that are only passed through are fine. --strict exits 1 on a painful hold.
  rekey --clips-glb source.glb --jobs jobs.json --out clips.glb [--json]
      Bake edited weapon keys into a project's own first-person clips.
  weapon-init <weapon.glb> [--out weapon-rig.json] [--recipe axe|sword|rifle|longarm|pistol|...] [--hand R|L] [--handle-axis +Y|x,y,z] [--muzzle-axis +Z|x,y,z] [--flip-edge] [--json]
      Scan a weapon GLB and emit an editable weapon-rig/1 metadata sidecar with auto-detected parts (primaryGrip, cuttingEdge/muzzle, offHand) and candidate movingParts (pump, bolt, mag, trigger, bowstring, limbs).
  export-prop <sword|pistol|rifle|axe|dagger|hammer|tongs> --out <prop.glb> [--length M] [--json]
      Export a built-in procedural weapon/tool proxy mesh directly to binary GLB for runtime blockouts, weapon-init, or grip fitting.
  audit-glb <clip.glb> [--clip NAME] [--target-rig ue5-core-82|fp-view-68|ue5-fps-72|mixamo-22|mpfb-57-fps|mpfb-123|creature-v1|quad-v1|avian-v1|flyer-v1|serpent-v1|arachnid-v1|tripod-v1|polypod-v1]
            [--reference-rig ref.glb] [--foot-style digitigrade|unguligrade|plantigrade|graviportal]
            [--plants-feet auto|true|false] [--clip-speed MPS] [--pose-kind standing|kneel|prone] [--floor-clip-exempt] [--loop] [--fps 30] [--json]
      Audit any humanoid or creature GLB clip for joint coverage, root scale/pivot traps, rest-pose divergence, scale-normalized foot slide, ground penetration (joints + skinned surface), jitter/pops, stance sweep, IK bend, triangle stretch, and loop seams.
  sequence <sequence.json> [--glb source.glb] --out <out.glb> [--json]
      Bake a motion-sequence/1 action with persistent per-hand intents and report contact errors.
  hands <in.glb> --clip NAME --layer gesture.hand.json --out <out.glb> [--as NEW_NAME] [--json]
      Apply hand-layer/1 to fingers only. Keep all other channels and clips. Use --as to add a variant.
  finish <in.glb> --out <out.glb> [--clip NAME] [--rename NEW_NAME] [--reference-rig char.glb] [--rig ue5-core-82]
         [--loop] [--loop-blend-sec 0.28] [--loop-travel auto|in_place|locomotion]
         [--hub-in stand_neutral|stand_carry_2h|sit_chair|kneel_work|combat_guard] [--hub-out HUB] [--hub-blend-sec 0.26]
         [--no-pin-feet] [--use-marks-contacts] [--hand-pin R@0.58:x,y,z|tip=0,0.28,0] [--two-hand-lock R:0.72..1.80]
         [--finger-rig weapon-rig.json] [--station ID|file.json] [--marks in.marks.json] [--upper-body] [--fps 30] [--json]
      Shared Clip Finisher: C0/C1 Hermite loop closure, canonical hub-stance snapping, graduated rolling-contact
      foot pinning + 2-bone leg IK + exact fitted-sole grounding, soft prop/station arm IK, and twist-helper solve.
  merge <a.glb[=NameA]> <b.glb[=NameB]> ... --out <pack.glb> [--reference-rig char.glb] [--rig ue5-core-82|fp-view-68|ue5-fps-72|mpfb-123] [--fps 30] [--json]
      Combine multiple skeleton-only clip GLBs into one runtime multi-clip pack GLB (+ merged .marks.json).
  convert-rig <in.glb> --out <out.glb> [--rig ue5-core-82|fp-view-68|ue5-fps-72] [--eye-anchor x,y,z] [--json]
      Losslessly re-rig any humanoid character GLB (MetaHuman 342, GNM 125, MPFB2 125, or UE5) onto the locked humanoid-v2 skeleton (ue5-core-82), or onto the eye-rooted first-person rig (fp-view-68), with identity Y-up root, strict max-4 skin weights, preserved textures/morphs/sockets, and 0.00 mm rest drift.
  arms <arms.json> --out-dir DIR [--set NAME ...] [--json]
      Build a game's first-person arms, every skin and outfit on one fp-view-68 skeleton, from a Parahuman recipe (docs/motion/first-person-standard.md).
  library <list|describe|verify> [--category C] [--quality Q] [--tag T] [--offline] [--json]
      Browse, inspect, and verify the Golden Motion Seed Library (docs/motion/library/index.json).
  build-pack <pack.json> --out-dir <dir> [--reference-rig char.glb] [--only id1,id2] [--force] [--dry-run] [--critique] [--critique-sequences] [--host gpu-lab|colab|local] [--json]
      Run a declarative motion-pack/1 profession manifest end-to-end: auto-fit props, build clips in DAG order with SHA-256 caching, finish, audit, merge, and emit pack-report.json.
  build-bank <bank.json> --out-dir <dir> [--reference-rig char.glb] [--motions-only] [--only pack,...] [--force] [--dry-run] [--critique] [--host gpu-lab|colab|local] [--json]
      Build a complete game motion-bank/1: optionally export near/far bodies, verify sameFrame rest skeletons, build per-frame packs, and emit bank.runtime.json + LICENSES.md.
  retarget <in.glb> --out <out.glb> [--clip NAME | --clips a,b | --all-clips]
           [--rig ue5-core-82|fp-view-68|ue5-fps-72|mixamo-22|mpfb-57-fps|mpfb-123|creature-v1|quad-v1|avian-v1|...] [--target-rig PROFILE]
           [--reference-rig ref.glb] [--source-convention CONV] [--foot-style STYLE]
           [--no-replant-feet] [--plants-feet auto|true|false] [--clip-speed MPS] [--loop] [--fps 30] [--json]
           [--first-person --target-eye x,y,z (not needed on fp-view-68 arms) [--source-eye 0,0,0] [--source-forward +Z|-Z] [--tolerance 0.05]]
           [--weapon-glb item.glb --weapon-rig source.json [--out-weapon-rig fitted.json] [--grip-reference clip] [--support-release clip,start,end]]
      Retarget clips from humanoid (UAL, Mixamo, MPFB2) or creature (Mesh2Motion fox/horse/dragon, creature-v1) GLBs onto a clean runtime skeleton pack with synthesized skins[0] and audit the result.
  creature-describe [--backend procedural-animals|declarative-gait] [--family quad-v1|avian-v1|...] [--json]
      List registered Paracritter clip authoring backends, supported creature-v1 families, species presets, and action vocabularies.
  creature-bake [<spec.creature-clip.json>] --out <out.glb> [--backend procedural-animals|declarative-gait]
                [--family quad-v1|avian-v1|flyer-v1|serpent-v1|arachnid-v1|tripod-v1|polypod-v1] [--species ID]
                [--clips idle,walk,trot,...] [--foot-style STYLE] [--size-scale N] [--fps 30] [--seed 1]
                [--keep-breathing-scale] [--reference-rig ref.glb] [--manifest-out FILE.json] [--audit] [--json]
      Bake species-adapted Paracritter clips against the #11905 rig contract into a binary GLB + paracritter-manifest/1 JSON (and optional inline B1 audit).`
	if len(args) < 1 || isHelpFlag(args[0]) {
		fmt.Println(usage)
		return nil
	}
	sub := args[0]
	subArgs := args[1:]

	if sub == "preview" {
		return runMotionPreview(subArgs)
	}
	if sub == "critique" {
		return runMotionCritique(subArgs)
	}
	if sub == "generate" {
		return runMotionGenerate(subArgs)
	}
	if sub == "capture" {
		return runMotionCapture(subArgs)
	}
	if sub == "physics-audit" {
		return runMotionPhysicsAudit(subArgs)
	}
	if sub == "physics" {
		return runMotionPhysics(subArgs)
	}
	if sub == "library" {
		return runMotionLibrary(subArgs)
	}
	if sub == "build-pack" {
		return runMotionBuildPack(subArgs)
	}
	if sub == "build-bank" {
		return runMotionBuildBank(subArgs)
	}

	repoRoot := findRepoRoot()
	worker := nodeworker.New(repoRoot)
	defer func() { _ = worker.Close() }()

	switch sub {
	case "init-fps":
		fs := flag.NewFlagSet("motion init-fps", flag.ExitOnError)
		outDir := fs.String("out-dir", "", "Directory to write FPS starter .pose.json & .motion.json files (omit to list templates)")
		archetype := fs.String("archetype", "all", "Weapon archetype subset: rifle|shotgun|pistol|melee|all")
		hand := fs.String("hand", "R", "Primary weapon hand: R|L")
		fps := fs.Int("fps", 30, "Target FPS for starter specs")
		inlineAnchor := fs.Bool("inline-anchor", false, "Inline anchor values/weaponIk into each spec instead of referencing .pose.json")
		overwrite := fs.Bool("overwrite", false, "Overwrite existing files in --out-dir")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)
		params := map[string]any{
			"archetype":    *archetype,
			"hand":         *hand,
			"fps":          *fps,
			"inlineAnchor": *inlineAnchor,
			"overwrite":    *overwrite,
		}
		if strings.TrimSpace(*outDir) != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*outDir))
			if err != nil {
				return err
			}
			params["outDir"] = abs
		}
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "motion.initFps", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		if dirStr, ok := out["outDir"].(string); ok && dirStr != "" {
			written, _ := out["written"].([]any)
			skipped, _ := out["skipped"].([]any)
			fmt.Printf("OK  scaffolded FPS starter pack (%v) -> %s\n", out["archetype"], dirStr)
			fmt.Printf("  wrote %d file(s)", len(written))
			if len(skipped) > 0 {
				fmt.Printf(", skipped %d existing (use --overwrite to replace)", len(skipped))
			}
			fmt.Println()
			for _, w := range written {
				fmt.Printf("  + %v\n", w)
			}
			fmt.Println()
			fmt.Println(fpsFramingGuidance)
		} else {
			fmt.Println("FPS Starter Pack Templates (`studio motion init-fps --out-dir <dir>`):")
			if tmpls, ok := out["templates"].([]any); ok {
				for _, t := range tmpls {
					if m, ok := t.(map[string]any); ok {
						fmt.Printf("  %-18v [%-7v %.2fs]  %v\n", m["id"], m["archetype"], m["duration"], m["description"])
					}
				}
			}
			fmt.Println()
			fmt.Println(fpsFramingGuidance)
		}
		return nil

	case "describe":
		fs := flag.NewFlagSet("motion describe", flag.ExitOnError)
		preset := fs.String("preset", "", "MPFB2 preset ID (default: worker default)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		defer cancel()
		params := map[string]any{}
		if *preset != "" {
			params["preset"] = *preset
		}
		var out motionDescription
		if err := worker.Call(ctx, "motion.describe", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printMotionDescription(out)
		fmt.Println()
		fmt.Println(fpsFramingGuidance)
		return nil

	case "validate", "bake":
		takes := map[string]bool{
			"--preset": true, "-preset": true,
			"--out": true, "-out": true,
			"--project": true, "-project": true,
			"--surface": true, "-surface": true,
			"--quality": true, "-quality": true,
			"--rig": true, "-rig": true,
			"--reference-rig": true, "-reference-rig": true,
			"--clips": true, "-clips": true,
			"--clip": true, "-clip": true,
			"--prop": true, "-prop": true,
			"--fps-context": true, "-fps-context": true,
			"--character-glb": true, "-character-glb": true,
			"--weapon-rig": true, "-weapon-rig": true,
			"--grip": true, "-grip": true,
			"--socket-json": true, "-socket-json": true,
			"--muzzle-axis": true, "-muzzle-axis": true,
			"--fps-fov": true, "-fps-fov": true,
			"--fps-near": true, "-fps-near": true,
			"--fps-aspect": true, "-fps-aspect": true,
			"--eye-height": true, "-eye-height": true,
			"--eye-offset": true, "-eye-offset": true,
			"--fps-offset": true, "-fps-offset": true,
			"--max-weights": true, "-max-weights": true,
			"--seat-height": true, "-seat-height": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion "+sub, flag.ExitOnError)
		preset := fs.String("preset", "", "MPFB2 preset ID")
		strict := fs.Bool("strict", false, "Treat body overlaps (and FPS near-plane/alignment errors) as errors")
		noDiag := fs.Bool("no-diagnostics", false, "Skip per-frame end-effector diagnostics")
		fpsCheck := fs.Bool("fps", false, "Run per-frame FPS eye-clearance, barrel-aim & occlusion diagnostics (validate)")
		fpsContextPath := fs.String("fps-context", "", "Optional per-project fps-context/1 JSON (validate --fps)")
		characterGlbPath := fs.String("character-glb", "", "Optional target character GLB (e.g. Parabot) to retarget spec onto for WYSIWYG FPS validation")
		clipName := fs.String("clip", "", "Clip name when validating a baked GLB directly (validate --fps)")
		fpsFov := fs.Float64("fps-fov", 75, "FPS vertical FOV in degrees (validate --fps)")
		fpsNear := fs.Float64("fps-near", 0.05, "FPS near clip plane in metres (validate --fps)")
		fpsAspect := fs.String("fps-aspect", "", "FPS viewport aspect ratio (e.g. 16:9, 21:9)")
		eyeHeight := fs.Float64("eye-height", 0, "Explicit model-space FPS camera eye height in metres")
		eyeOffsetStr := fs.String("eye-offset", "", "Model-space FPS eye offset in metres: x,y,z")
		fpsOffsetStr := fs.String("fps-offset", "", "Body-to-camera FPS offset in metres: right,up,forward (e.g. 0,-0.4,-0.28)")
		propPreset := fs.String("prop", "none", "Optional held weapon proxy (sword|pistol|rifle|axe|dagger|hammer|tongs) or .glb path (validate --fps)")
		weaponRigPath := fs.String("weapon-rig", "", "Optional weapon-rig/1 JSON sidecar (validate --fps)")
		gripPath := fs.String("grip", "", "Optional grip.json socket file (validate --fps)")
		socketJSONPath := fs.String("socket-json", "", "Optional game socket JSON file or inline JSON (validate --fps)")
		muzzleAxisStr := fs.String("muzzle-axis", "", "Optional weapon-local muzzle/barrel axis (+Z|-Z|+Y|-Y|+X|-X|x,y,z)")
		skeletonOnly := fs.Bool("skeleton-only", false, "Export bone-only animation GLB without mesh geometry (bake)")
		rigProfile := fs.String("rig", "ue5-core-82", "Target skeleton profile for bake (ue5-core-82|fp-view-68|ue5-fps-72|mpfb-123|mpfb-57-fps|mixamo-22; mixamo-22 auto-enables --skeleton-only)")
		referenceRig := fs.String("reference-rig", "", "Character GLB that will play the clip: mpfb rigs solve the arm on its proportions, mixamo-22 uses its bind pose")
		clipsArg := fs.String("clips", "", "Comma-separated .motion.json paths for multi-clip pack export (bake)")
		keepDigitsNeutral := fs.Bool("keep-digits-neutral", false, "Omit finger bone tracks so engine-side grip shaping owns digits (bake)")
		maxWeights := fs.Int("max-weights", 0, "Optional max bone influences per vertex when baking with mesh (e.g. 4)")
		seatHeight := fs.Float64("seat-height", 0, "Optional seat height in metres to auto-fit seated spec hip drop and knee bend to the target rig proportions (bake)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		outPath := fs.String("out", "", "Output .glb path (bake)")
		project := fs.String("project", "", "Project dir: write motions/<id>.glb + <id>.motion.json (bake)")
		surface := fs.String("surface", "", "Surface mode for the baked GLB (stick|mannequin|blockout|styled)")
		quality := fs.String("quality", "", "Mesh quality (low|medium|high)")
		_ = fs.Parse(flags)

		visited := map[string]bool{}
		fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

		params := map[string]any{
			"strict":      *strict,
			"diagnostics": !*noDiag,
		}
		if sub == "bake" && strings.TrimSpace(*clipsArg) != "" {
			var clipEntries []map[string]any
			for _, rawP := range strings.Split(*clipsArg, ",") {
				p := strings.TrimSpace(rawP)
				if p == "" {
					continue
				}
				abs, err := filepath.Abs(p)
				if err != nil {
					return err
				}
				sp, err := readMotionSpec(abs)
				if err != nil {
					return err
				}
				clipEntries = append(clipEntries, map[string]any{"spec": sp, "specPath": abs})
			}
			if len(clipEntries) == 0 {
				return fmt.Errorf("motion bake: --clips contained no spec files")
			}
			params["clips"] = clipEntries
		} else {
			if len(pos) != 1 {
				return fmt.Errorf("motion %s: expected one spec file\n\n%s", sub, usage)
			}
			inAbs, err := filepath.Abs(pos[0])
			if err != nil {
				return err
			}
			lowerIn := strings.ToLower(inAbs)
			if sub == "validate" && (strings.HasSuffix(lowerIn, ".glb") || strings.HasSuffix(lowerIn, ".gltf")) {
				params["glbPath"] = inAbs
				*fpsCheck = true
				if strings.TrimSpace(*clipName) != "" {
					params["clip"] = strings.TrimSpace(*clipName)
				}
			} else {
				spec, err := readMotionSpec(inAbs)
				if err != nil {
					return err
				}
				params["spec"] = spec
				params["specPath"] = inAbs
			}
		}
		if *preset != "" {
			params["preset"] = *preset
		}
		if *surface != "" {
			params["surface"] = *surface
		}
		if *quality != "" {
			params["quality"] = *quality
		}
		hasFpsOpts := *fpsCheck ||
			strings.TrimSpace(*fpsContextPath) != "" ||
			strings.TrimSpace(*characterGlbPath) != "" ||
			strings.TrimSpace(*weaponRigPath) != "" ||
			strings.TrimSpace(*gripPath) != "" ||
			strings.TrimSpace(*socketJSONPath) != "" ||
			visited["fps-fov"] || visited["eye-height"] || strings.TrimSpace(*fpsOffsetStr) != "" ||
			(*propPreset != "" && *propPreset != "none")
		if hasFpsOpts {
			var fpsCtx *fpsContextFile
			if strings.TrimSpace(*fpsContextPath) != "" {
				var err error
				fpsCtx, err = loadFpsContextFile(*fpsContextPath)
				if err != nil {
					return err
				}
				if params["glbPath"] != nil {
					fpsCtx.applyClipOffset(*clipName)
				}
				if !visited["character-glb"] && strings.TrimSpace(*characterGlbPath) == "" && fpsCtx.CharacterGlb != "" {
					*characterGlbPath = fpsCtx.CharacterGlb
				}
				if !visited["prop"] && (*propPreset == "" || *propPreset == "none") && fpsCtx.WeaponGlb != "" {
					*propPreset = fpsCtx.WeaponGlb
				}
				if !visited["weapon-rig"] && strings.TrimSpace(*weaponRigPath) == "" && fpsCtx.WeaponRig != "" {
					*weaponRigPath = fpsCtx.WeaponRig
				}
				if fpsCtx.Camera != nil {
					if v, ok := fpsCtx.Camera["fovDeg"].(float64); ok && !visited["fps-fov"] {
						*fpsFov = v
					}
					if v, ok := fpsCtx.Camera["nearM"].(float64); ok && !visited["fps-near"] {
						*fpsNear = v
					}
					if v, ok := fpsCtx.Camera["aspect"]; ok && !visited["fps-aspect"] {
						params["fpsAspect"] = v
					}
					if v, ok := fpsCtx.Camera["eyeHeightM"].(float64); ok && !visited["eye-height"] {
						params["eyeHeightM"] = v
					}
					if v, ok := fpsCtx.Camera["eyeAnchorM"]; ok {
						params["eyeAnchorM"] = v
					}
					if v, ok := fpsCtx.Camera["eyeOffset"]; ok && !visited["eye-offset"] {
						params["eyeOffset"] = v
					}
					if v, ok := fpsCtx.Camera["fpsOffset"]; ok && !visited["fps-offset"] {
						params["fpsOffset"] = v
					}
					if v, ok := fpsCtx.Camera["pitchDeg"].(float64); ok {
						params["pitchDeg"] = v
					}
				}
				if fpsCtx.Socket != nil {
					params["socket"] = fpsCtx.Socket
				}
				if fpsCtx.Alignment != nil {
					params["alignment"] = fpsCtx.Alignment
				}
			}

			if sub == "validate" {
				params["fps"] = true
			}
			params["fpsFov"] = *fpsFov
			params["fpsNear"] = *fpsNear
			if strings.TrimSpace(*fpsAspect) != "" {
				asp, err := parseAspectGo(*fpsAspect)
				if err != nil {
					return fmt.Errorf("motion validate --fps-aspect: %w", err)
				}
				params["fpsAspect"] = asp
			}
			if visited["eye-height"] {
				params["eyeHeightM"] = *eyeHeight
			}
			if strings.TrimSpace(*eyeOffsetStr) != "" {
				eo, err := parseFloatList(*eyeOffsetStr)
				if err != nil || len(eo) != 3 {
					return fmt.Errorf("motion validate --eye-offset must be x,y,z (got %q)", *eyeOffsetStr)
				}
				params["eyeOffset"] = eo
			}
			if strings.TrimSpace(*fpsOffsetStr) != "" {
				fo, err := parseFloatList(*fpsOffsetStr)
				if err != nil || len(fo) != 3 {
					return fmt.Errorf("motion validate --fps-offset must be right,up,forward (got %q)", *fpsOffsetStr)
				}
				params["fpsOffset"] = fo
			}
			if strings.TrimSpace(*characterGlbPath) != "" {
				abs, err := filepath.Abs(strings.TrimSpace(*characterGlbPath))
				if err != nil {
					return err
				}
				params["characterGlb"] = abs
			}
			if p := strings.TrimSpace(*propPreset); p != "" && p != "none" {
				lower := strings.ToLower(p)
				if strings.HasSuffix(lower, ".glb") || strings.HasSuffix(lower, ".gltf") {
					abs, err := filepath.Abs(p)
					if err != nil {
						return err
					}
					params["propGlb"] = abs
				} else {
					params["prop"] = lower
				}
			}
			if wr := strings.TrimSpace(*weaponRigPath); wr != "" {
				abs, err := filepath.Abs(wr)
				if err != nil {
					return err
				}
				raw, err := os.ReadFile(abs)
				if err != nil {
					return fmt.Errorf("read --weapon-rig %s: %w", abs, err)
				}
				var doc map[string]any
				if err := json.Unmarshal(raw, &doc); err != nil {
					return fmt.Errorf("parse --weapon-rig %s: %w", abs, err)
				}
				params["weaponRig"] = doc
			}
			if g := strings.TrimSpace(*gripPath); g != "" {
				abs, err := filepath.Abs(g)
				if err != nil {
					return err
				}
				raw, err := os.ReadFile(abs)
				if err != nil {
					return fmt.Errorf("read --grip %s: %w", abs, err)
				}
				var doc map[string]any
				if err := json.Unmarshal(raw, &doc); err != nil {
					return fmt.Errorf("parse --grip %s: %w", abs, err)
				}
				params["grip"] = doc
			}
			if sj := strings.TrimSpace(*socketJSONPath); sj != "" {
				var doc map[string]any
				if strings.HasPrefix(sj, "{") {
					if err := json.Unmarshal([]byte(sj), &doc); err != nil {
						return fmt.Errorf("parse inline --socket-json: %w", err)
					}
				} else {
					abs, err := filepath.Abs(sj)
					if err != nil {
						return err
					}
					raw, err := os.ReadFile(abs)
					if err != nil {
						return fmt.Errorf("read --socket-json %s: %w", abs, err)
					}
					if err := json.Unmarshal(raw, &doc); err != nil {
						return fmt.Errorf("parse --socket-json %s: %w", abs, err)
					}
				}
				params["socket"] = doc
			}
			if strings.TrimSpace(*muzzleAxisStr) != "" {
				vec, err := parseAxisShorthandGo(*muzzleAxisStr)
				if err != nil {
					return fmt.Errorf("motion validate --muzzle-axis: %w", err)
				}
				params["muzzleAxis"] = vec
			}
		}
		method := "motion.validate"
		if sub == "bake" {
			method = "motion.bake"
			params["skeletonOnly"] = *skeletonOnly
			params["rig"] = *rigProfile
			params["keepDigitsNeutral"] = *keepDigitsNeutral
			if strings.TrimSpace(*referenceRig) != "" {
				abs, err := filepath.Abs(strings.TrimSpace(*referenceRig))
				if err != nil {
					return err
				}
				params["referenceRig"] = abs
			}
			if *maxWeights > 0 {
				params["maxWeights"] = *maxWeights
			}
			if *seatHeight > 0 {
				params["seatHeightM"] = *seatHeight
			}
			switch {
			case *outPath != "" && *project != "":
				return fmt.Errorf("motion bake: pass --out or --project, not both")
			case *outPath != "":
				abs, _ := filepath.Abs(*outPath)
				params["out"] = abs
			case *project != "":
				abs, _ := filepath.Abs(*project)
				params["projectDir"] = abs
			default:
				return fmt.Errorf("motion bake: --out FILE.glb or --project DIR is required")
			}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out motionRunOutput
		if err := worker.Call(ctx, method, params, &out); err != nil {
			return err
		}
		if *asJSON {
			if err := writeJSON(out); err != nil {
				return err
			}
		} else {
			printMotionReport(out)
		}
		if !out.Report.OK {
			os.Exit(1)
		}
		return nil

	case "extract":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--clip": true, "-clip": true,
			"--name": true, "-name": true,
			"--id": true, "-id": true,
			"--rate": true, "-rate": true,
			"--fps-gain": true, "-fps-gain": true,
			"--fps-reach": true, "-fps-reach": true,
			"--fps-clearance": true, "-fps-clearance": true,
			"--tolerance": true, "-tolerance": true,
			"--stance": true, "-stance": true,
			"--preset": true, "-preset": true,
		}
		// Allow `--fps` both as a boolean flag (FPS staging pass) and `--fps 30` (legacy numeric sample rate)
		normalizedExtract := make([]string, 0, len(subArgs))
		for i := 0; i < len(subArgs); i++ {
			a := subArgs[i]
			if (a == "--fps" || a == "-fps") && i+1 < len(subArgs) {
				next := subArgs[i+1]
				if len(next) > 0 && next[0] >= '0' && next[0] <= '9' {
					normalizedExtract = append(normalizedExtract, "--rate", next)
					i++
					continue
				}
			}
			normalizedExtract = append(normalizedExtract, a)
		}
		flags, pos := splitFlagsAndPositionals(normalizedExtract, takes)
		fs := flag.NewFlagSet("motion extract", flag.ExitOnError)
		outPath := fs.String("out", "", "Output .motion.json path")
		clipName := fs.String("clip", "", "Clip name to extract (defaults to first clip)")
		name := fs.String("name", "", "Motion display name")
		id := fs.String("id", "", "Motion slug ID")
		sampleRate := fs.Float64("rate", 30, "Sample rate in FPS")
		fpsStage := fs.Bool("fps", false, "Apply camera-space FPS staging pass (zero lower body, remap hands to frustum band, elbow clearance)")
		fpsStageAlias := fs.Bool("fps-stage", false, "Alias for --fps staging pass")
		keepLegs := fs.Bool("keep-legs", false, "Preserve lower-body leg motion during --fps-stage (for full-body headless FPS walk/kick clips)")
		fpsGain := fs.Float64("fps-gain", 0.65, "Motion amplitude gain for FPS camera-space remapping")
		fpsReach := fs.Float64("fps-reach", 0.44, "Target hand reach from eye in metres for FPS staging")
		fpsClearance := fs.Float64("fps-clearance", 0.28, "Minimum elbow/forearm clearance from eye in metres")
		tolerance := fs.Float64("tolerance", 2.0, "Simplification tolerance in degrees")
		stance := fs.String("stance", "relaxed", "Base stance (relaxed|rest)")
		preset := fs.String("preset", "", "MPFB2 preset ID")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 {
			return fmt.Errorf("motion extract: expected one GLB file\n\n%s", usage)
		}
		glbAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		params := map[string]any{
			"glbPath":   glbAbs,
			"fps":       *sampleRate,
			"tolerance": *tolerance,
			"stance":    *stance,
		}
		if *fpsStage || *fpsStageAlias {
			params["fpsStage"] = true
			params["fpsGain"] = *fpsGain
			params["fpsReach"] = *fpsReach
			params["fpsClearance"] = *fpsClearance
			if *keepLegs {
				params["preserveLowerBody"] = true
			}
		}
		if *outPath != "" {
			abs, _ := filepath.Abs(*outPath)
			params["out"] = abs
		}
		if *clipName != "" {
			params["clip"] = *clipName
		}
		if *name != "" {
			params["name"] = *name
		}
		if *id != "" {
			params["id"] = *id
		}
		if *preset != "" {
			params["preset"] = *preset
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out motionExtractOutput
		if err := worker.Call(ctx, "motion.extract", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printMotionExtract(out)
		return nil

	case "compare":
		takes := map[string]bool{
			"--ref": true, "-ref": true,
			"--clip": true, "-clip": true,
			"--fps": true, "-fps": true,
			"--preset": true, "-preset": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion compare", flag.ExitOnError)
		refPath := fs.String("ref", "", "Reference animated GLB path (required)")
		clipName := fs.String("clip", "", "Clip name in reference GLB (defaults to first clip)")
		fps := fs.Float64("fps", 30, "Sample rate in FPS")
		preset := fs.String("preset", "", "MPFB2 preset ID")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 {
			return fmt.Errorf("motion compare: expected one spec file\n\n%s", usage)
		}
		if *refPath == "" {
			return fmt.Errorf("motion compare: --ref FILE.glb is required")
		}
		specPath, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		spec, err := readMotionSpec(specPath)
		if err != nil {
			return err
		}
		refAbs, err := filepath.Abs(*refPath)
		if err != nil {
			return err
		}
		params := map[string]any{
			"spec":     spec,
			"specPath": specPath,
			"refPath":  refAbs,
			"fps":      *fps,
		}
		if *clipName != "" {
			params["clip"] = *clipName
		}
		if *preset != "" {
			params["preset"] = *preset
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out motionCompareOutput
		if err := worker.Call(ctx, "motion.compare", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		printMotionComparison(out.SourceClip, out.MappingSummary, out.Comparison)
		return nil

	case "weapon-init":
		takes := map[string]bool{
			"--out": true, "-out": true, "-o": true,
			"--prop": true, "-prop": true,
			"--recipe": true, "-recipe": true,
			"--hand": true, "-hand": true,
			"--handle-axis": true, "-handle-axis": true,
			"--muzzle-axis": true, "-muzzle-axis": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion weapon-init", flag.ExitOnError)
		outPath := fs.String("out", "", "Write editable weapon-rig/1 metadata sidecar JSON")
		outShort := fs.String("o", "", "Alias for --out")
		propPreset := fs.String("prop", "", "Optional procedural weapon proxy preset (sword|pistol|rifle|axe|dagger|hammer|tongs)")
		recipe := fs.String("recipe", "", "Weapon recipe (axe|sword|dagger|staff|pistol|rifle|longarm|shotgun)")
		handSide := fs.String("hand", "R", "Primary hand side (R|L)")
		handleAxisStr := fs.String("handle-axis", "", "Explicit handle axis (+Y|x,y,z)")
		muzzleAxisStr := fs.String("muzzle-axis", "", "Explicit muzzle/barrel forward axis (+Z|-Z|x,y,z)")
		flipEdge := fs.Bool("flip-edge", false, "Flip detected melee cutting edge 180 degrees")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		params := map[string]any{
			"hand":     *handSide,
			"flipEdge": *flipEdge,
		}
		if len(pos) == 1 {
			abs, err := filepath.Abs(pos[0])
			if err != nil {
				return err
			}
			params["weaponGlb"] = abs
		} else if len(pos) > 1 {
			return fmt.Errorf("motion weapon-init: expected at most one weapon GLB path")
		}
		if *propPreset != "" {
			params["prop"] = *propPreset
		}
		if *recipe != "" {
			params["recipe"] = *recipe
		}
		if strings.TrimSpace(*handleAxisStr) != "" {
			vec, err := parseAxisShorthandGo(*handleAxisStr)
			if err != nil {
				return fmt.Errorf("motion weapon-init --handle-axis: %w", err)
			}
			params["handleAxis"] = vec
		}
		if strings.TrimSpace(*muzzleAxisStr) != "" {
			vec, err := parseAxisShorthandGo(*muzzleAxisStr)
			if err != nil {
				return fmt.Errorf("motion weapon-init --muzzle-axis: %w", err)
			}
			params["muzzleAxis"] = vec
		}
		effOut := strings.TrimSpace(*outPath)
		if effOut == "" {
			effOut = strings.TrimSpace(*outShort)
		}
		if effOut != "" {
			abs, err := filepath.Abs(effOut)
			if err != nil {
				return err
			}
			params["out"] = abs
		}
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "motion.weaponInit", params, &out); err != nil {
			return err
		}
		if *asJSON {
			enc := json.NewEncoder(os.Stdout)
			enc.SetIndent("", "  ")
			return enc.Encode(out)
		}
		fmt.Printf("weapon-init: %v (recipe=%v)\n", out["weaponGlb"], out["recipe"])
		fmt.Printf("  parts:        %v\n", out["detectedParts"])
		fmt.Printf("  movingParts:  %v\n", out["detectedMovingParts"])
		fmt.Printf("  childNodes:   %v\n", out["childNodes"])
		if p, ok := out["out"].(string); ok && p != "" {
			fmt.Printf("  wrote:        %s\n", p)
		}
		return nil

	case "grip":
		takes := map[string]bool{
			"--prop": true, "-prop": true,
			"--recipe": true, "-recipe": true,
			"--recipe-json": true, "-recipe-json": true,
			"--rig-glb": true, "-rig-glb": true,
			"--weapon-rig": true, "-weapon-rig": true,
			"--hand": true, "-hand": true,
			"--roll": true, "-roll": true,
			"--pitch": true, "-pitch": true,
			"--slide": true, "-slide": true,
			"--depth": true, "-depth": true,
			"--stop": true, "-stop": true,
			"--pick": true, "-pick": true,
			"--handle-axis": true, "-handle-axis": true,
			"--muzzle-axis": true, "-muzzle-axis": true,
			"--spec": true, "-spec": true,
			"--out-spec": true, "-out-spec": true,
			"--out-grip": true, "-out-grip": true,
			"--out-weapon-rig": true, "-out-weapon-rig": true,
			"--out-glb": true, "-out-glb": true,
			"--proof": true, "-proof": true,
			"--rig": true, "-rig": true,
			"--preset": true, "-preset": true,
			"--surface": true, "-surface": true,
			"--quality": true, "-quality": true,
			"--length": true, "-length": true,
			"--weapon-scale": true, "-weapon-scale": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion grip", flag.ExitOnError)
		propPreset := fs.String("prop", "", "Procedural weapon proxy preset (sword|pistol|rifle|axe|dagger|hammer|tongs)")
		recipe := fs.String("recipe", "", "Grip recipe (sword|axe|dagger|pistol|pistol-fire|rifle|longarm|shotgun|staff|torch|fist|relaxed|open)")
		recipeJSON := fs.String("recipe-json", "", "Optional parahuman.json character recipe file (solves against character's actual body/hand proportions)")
		rigGLB := fs.String("rig-glb", "", "Optional exported rigged character .glb (solves directly against its exact hand mesh & skeleton)")
		inWeaponRig := fs.String("weapon-rig", "", "Optional authored weapon-rig/1 metadata JSON (parts + movingParts ground truth)")
		handSide := fs.String("hand", "R", "Hand side (R|L)")
		surfaceFit := fs.Bool("surface-fit", true, "Refine the wrist and fingers against the skinned hand and scaled weapon surface")
		flip := fs.Bool("flip", false, "Flip weapon 180 degrees around palm normal")
		flipEdge := fs.Bool("flip-edge", false, "Flip melee cuttingEdge facing 180 degrees around shaft")
		rollDeg := fs.Float64("roll", 0, "Extra roll around handle axis in degrees")
		pitchDeg := fs.Float64("pitch", 0, "Extra forward pitch tilt in degrees added to recipe pitch (+ tilts tip/barrel forward-down, - tilts nose-up)")
		slideM := fs.Float64("slide", 0, "Extra slide along handle axis in metres")
		depthM := fs.Float64("depth", 0, "Extra palm-depth offset in metres (negative seats deeper into palm/thumb-web, positive pushes toward fingertips)")
		weaponScale := fs.Float64("weapon-scale", 0, "First-person size of the weapon relative to its GLB (e.g. 1.6). The grip is solved at that size and the scale is written to socket.scale")
		stopRule := fs.String("stop", "", "Seating stop rule override (guard|butt|mid|trigger)")
		pickStr := fs.String("pick", "", "Explicit handle pick point in prop-local metres: x,y,z")
		handleAxisStr := fs.String("handle-axis", "", "Explicit handle axis in prop-local space pointing toward business end: +Y|x,y,z (overrides PCA)")
		muzzleAxisStr := fs.String("muzzle-axis", "", "Explicit weapon-local muzzle/barrel forward axis: +Z|-Z|x,y,z (prevents 180° PCA flips on longarms)")
		lengthM := fs.Float64("length", 0, "Optional weapon proxy length in metres")
		specIn := fs.String("spec", "", "Optional input .motion.json spec to embed solved handGrips into")
		outSpec := fs.String("out-spec", "", "Write .motion.json with solved handGrips embedded")
		outGrip := fs.String("out-grip", "", "Write engine-ready grip.json socket & finger pose contract")
		outWeaponRig := fs.String("out-weapon-rig", "", "Write canonical asset-studio.weapon-rig/1 sidecar (socket + aim axis + off-hand socket + parts + movingParts + fingers)")
		outGlb := fs.String("out-glb", "", "Write skeleton-only single-pose grip GLB clip")
		proofPath := fs.String("proof", "", "Render a close-up grip proof PNG (player's eye, palm, fingertips, thumb, back of hand) to this path")
		weaponGizmos := fs.Bool("weapon-gizmos", false, "Render 3D WeaponRigGizmo overlay on --proof contact sheet")
		rigProfile := fs.String("rig", "ue5-core-82", "Target skeleton profile for --out-glb (ue5-core-82|fp-view-68|ue5-fps-72|mpfb-57-fps|mpfb-123)")
		preset := fs.String("preset", "", "MPFB2 preset ID")
		surface := fs.String("surface", "styled", "Surface mode (styled|blockout|mannequin)")
		quality := fs.String("quality", "medium", "Mesh quality (low|medium|high)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		params := map[string]any{
			"hand":       *handSide,
			"surfaceFit": *surfaceFit,
			"flip":       *flip,
			"flipEdge":   *flipEdge,
			"rollDeg":    *rollDeg,
			"pitchDeg":   *pitchDeg,
			"slideM":     *slideM,
			"depthM":     *depthM,
			"rig":        *rigProfile,
			"surface":    *surface,
			"quality":    *quality,
		}
		if strings.TrimSpace(*inWeaponRig) != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*inWeaponRig))
			if err != nil {
				return err
			}
			raw, err := os.ReadFile(abs)
			if err != nil {
				return fmt.Errorf("motion grip: --weapon-rig %s: %w", abs, err)
			}
			var doc map[string]any
			if err := json.Unmarshal(raw, &doc); err != nil {
				return fmt.Errorf("motion grip: parse --weapon-rig %s: %w", abs, err)
			}
			params["weaponRig"] = doc
		}
		if len(pos) == 1 {
			abs, err := filepath.Abs(pos[0])
			if err != nil {
				return err
			}
			params["weaponGlb"] = abs
		} else if len(pos) > 1 {
			return fmt.Errorf("motion grip: expected at most one weapon GLB path")
		}
		if *propPreset != "" {
			params["prop"] = *propPreset
		}
		if *recipe != "" {
			params["recipe"] = *recipe
		}
		if strings.TrimSpace(*recipeJSON) != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*recipeJSON))
			if err != nil {
				return err
			}
			if _, err := os.Stat(abs); err != nil {
				return fmt.Errorf("motion grip: --recipe-json %s: %w", abs, err)
			}
			params["recipeJson"] = abs
		}
		if strings.TrimSpace(*rigGLB) != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*rigGLB))
			if err != nil {
				return err
			}
			if _, err := os.Stat(abs); err != nil {
				return fmt.Errorf("motion grip: --rig-glb %s: %w", abs, err)
			}
			params["rigGlb"] = abs
		}
		if *stopRule != "" {
			params["stop"] = *stopRule
		}
		if *lengthM > 0 {
			params["lengthM"] = *lengthM
		}
		if *weaponScale > 0 {
			params["weaponScale"] = *weaponScale
		}
		if strings.TrimSpace(*pickStr) != "" {
			pts, err := parseFloatList(*pickStr)
			if err != nil || len(pts) != 3 {
				return fmt.Errorf("motion grip: --pick must be x,y,z (got %q)", *pickStr)
			}
			params["pick"] = pts
		}
		if strings.TrimSpace(*handleAxisStr) != "" {
			vec, err := parseAxisShorthandGo(*handleAxisStr)
			if err != nil {
				return fmt.Errorf("motion grip --handle-axis: %w", err)
			}
			params["handleAxis"] = vec
		}
		if strings.TrimSpace(*muzzleAxisStr) != "" {
			vec, err := parseAxisShorthandGo(*muzzleAxisStr)
			if err != nil {
				return fmt.Errorf("motion grip --muzzle-axis: %w", err)
			}
			params["muzzleAxis"] = vec
		}
		if *specIn != "" {
			abs, err := filepath.Abs(*specIn)
			if err != nil {
				return err
			}
			sp, err := readMotionSpec(abs)
			if err != nil {
				return err
			}
			params["spec"] = sp
			params["specPath"] = abs
		}
		if *outSpec != "" {
			abs, _ := filepath.Abs(*outSpec)
			params["outSpec"] = abs
		}
		if *outGrip != "" {
			abs, _ := filepath.Abs(*outGrip)
			params["outGrip"] = abs
		}
		if *outWeaponRig != "" {
			abs, _ := filepath.Abs(*outWeaponRig)
			params["outWeaponRig"] = abs
		}
		if *outGlb != "" {
			abs, _ := filepath.Abs(*outGlb)
			params["outGlb"] = abs
		}
		if *preset != "" {
			params["preset"] = *preset
		}
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "motion.grip", params, &out); err != nil {
			return err
		}

		// Optional close-up grip proof sheet (`--proof sheet.png`)
		if strings.TrimSpace(*proofPath) != "" {
			proofAbs, err := filepath.Abs(strings.TrimSpace(*proofPath))
			if err != nil {
				return err
			}
			tmpDir, err := os.MkdirTemp("", "studio-grip-proof-*")
			if err != nil {
				return err
			}
			defer func() { _ = os.RemoveAll(tmpDir) }()

			wrPath := strings.TrimSpace(*outWeaponRig)
			if wrPath == "" {
				wrPath = filepath.Join(tmpDir, "weapon-rig.json")
				wrBytes, err := json.MarshalIndent(out["weaponRig"], "", "  ")
				if err != nil {
					return err
				}
				if err := os.WriteFile(wrPath, wrBytes, 0o644); err != nil {
					return err
				}
			}

			focusBone := "hand_r"
			if strings.EqualFold(fmt.Sprint(out["side"]), "L") {
				focusBone = "hand_l"
			}
			if wrMap, ok := out["weaponRig"].(map[string]any); ok {
				if hb, ok := wrMap["handBone"].(string); ok && strings.TrimSpace(hb) != "" {
					focusBone = strings.TrimSpace(hb)
				}
			}
			previewArgs := []string{
				"--out", proofAbs,
				"--views", "grip-proof",
				"--focus", focusBone,
				"--weapon-rig", wrPath,
				"--surface", *surface,
				"--quiet",
				"--title", fmt.Sprintf("Grip Proof: %v (%v hand, score %.0f/100)", out["recipe"], out["side"], out["score"]),
			}
			if *weaponGizmos {
				previewArgs = append(previewArgs, "--weapon-gizmos")
			}
			if wGlb, ok := params["weaponGlb"].(string); ok && wGlb != "" {
				previewArgs = append(previewArgs, "--prop", wGlb)
			} else if *propPreset != "" {
				previewArgs = append(previewArgs, "--prop", *propPreset)
			}
			if rGlb, ok := params["rigGlb"].(string); ok && rGlb != "" {
				// The fitted hand itself, with nothing retargeted in between.
				previewArgs = append(previewArgs, "--glb", rGlb, "--clip", "@rest")
			} else {
				recipeStr := strings.ToLower(fmt.Sprint(out["recipe"]))
				isFirearmProof := recipeStr == "pistol" || recipeStr == "pistol-fire" || recipeStr == "rifle" || recipeStr == "longarm"
				sideStr := strings.ToUpper(fmt.Sprint(out["side"]))
				if sideStr != "L" {
					sideStr = "R"
				}
				specPath := strings.TrimSpace(*outSpec)
				if specPath == "" {
					specPath = filepath.Join(tmpDir, "grip.motion.json")
					var layers []map[string]any
					if isFirearmProof {
						bearingRight := 14.0
						if sideStr == "L" {
							bearingRight = -14.0
						}
						layers = []map[string]any{
							{
								"weaponIk": sideStr,
								"mode":     "set",
								"keys": []map[string]any{
									{
										"t":         0,
										"pos":       []float64{bearingRight, -14, 0.45},
										"aim":       []float64{0, 0},
										"rollDeg":   0,
										"elbowDrop": 0.45,
									},
								},
							},
						}
					} else {
						layers = []map[string]any{
							{"track": fmt.Sprintf("%s.arm.raise", sideStr), "keys": [][]any{{0, 62}}},
							{"track": fmt.Sprintf("%s.arm.direction", sideStr), "keys": [][]any{{0, 72}}},
							{"track": fmt.Sprintf("%s.elbow.bend", sideStr), "keys": [][]any{{0, 78}}},
						}
					}
					specObj := map[string]any{
						"schema":   "motion-spec/1",
						"rig":      "parahuman-mpfb-123-v1",
						"name":     "Grip Proof",
						"fps":      30,
						"duration": 0.2,
						"stance":   "relaxed",
						"layers":   layers,
					}
					sb, _ := json.MarshalIndent(specObj, "", "  ")
					if err := os.WriteFile(specPath, sb, 0o644); err != nil {
						return err
					}
				}
				if rJson, ok := params["recipeJson"].(string); ok && rJson != "" {
					previewArgs = append(previewArgs, "--recipe", rJson)
				} else if *preset != "" {
					previewArgs = append(previewArgs, "--preset", *preset)
				}
				previewArgs = append(previewArgs, specPath)
			}
			if err := runMotionPreview(previewArgs); err != nil {
				return fmt.Errorf("motion grip --proof failed: %w", err)
			}
			out["proof"] = proofAbs
		}

		if *asJSON {
			return writeJSON(out)
		}
		gapStr := ""
		if g, ok := out["palmGapMm"].(float64); ok {
			gapStr = fmt.Sprintf(" · palm gap %.1fmm", g)
		}
		fmt.Printf("Motion grip (%v, %v hand): fit %.0f/100 · %.0f/5 contact · max pen %.1fmm%s\n",
			out["recipe"], out["side"], out["score"], out["touchingCount"], out["maxPenetrationMm"], gapStr)
		if hm, ok := out["handMetrics"].(map[string]any); ok {
			fmt.Printf("  hand: palm %.1fmm × %.1fmm\n", hm["palmWidthMm"], hm["palmLengthMm"])
		}
		if h, ok := out["handle"].(map[string]any); ok {
			fmt.Printf("  handle: %v (conf %.0f%%) · len %.1fcm · radius %.1fmm · aimAxis %v\n",
				h["source"], h["confidence"].(float64)*100, h["lengthM"].(float64)*100, h["radiusM"].(float64)*1000, h["aimAxis"])
		}
		if missed, ok := out["missedFingers"].([]any); ok && len(missed) > 0 {
			fmt.Printf("  missed fingers: %v\n", missed)
		}
		if warnings, ok := out["warnings"].([]any); ok {
			for _, w := range warnings {
				fmt.Printf("  WARNING: %v\n", w)
			}
		}
		if p, ok := out["outGrip"].(string); ok && p != "" {
			fmt.Printf("  grip.json: %s\n", p)
		}
		if p, ok := out["outWeaponRig"].(string); ok && p != "" {
			fmt.Printf("  weapon-rig.json: %s\n", p)
		}
		if p, ok := out["outSpec"].(string); ok && p != "" {
			fmt.Printf("  motion.json: %s\n", p)
		}
		if p, ok := out["outGlb"].(string); ok && p != "" {
			fmt.Printf("  grip.glb: %s\n", p)
		}
		if p, ok := out["proof"].(string); ok && p != "" {
			fmt.Printf("  proof: %s\n", p)
		}
		return nil

	case "export-prop":
		takes := map[string]bool{
			"--out": true, "-out": true, "-o": true,
			"--length": true, "-length": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion export-prop", flag.ExitOnError)
		outPath := fs.String("out", "", "Output binary .glb path (required)")
		outShort := fs.String("o", "", "Alias for --out")
		lengthM := fs.Float64("length", 0, "Optional weapon/prop overall length override in metres")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 {
			return fmt.Errorf("motion export-prop: expected one preset name (sword|pistol|rifle|axe|dagger|hammer|tongs)")
		}
		effOut := strings.TrimSpace(*outPath)
		if effOut == "" {
			effOut = strings.TrimSpace(*outShort)
		}
		if effOut == "" {
			return fmt.Errorf("motion export-prop: --out <prop.glb> is required")
		}
		outAbs, err := filepath.Abs(effOut)
		if err != nil {
			return err
		}
		params := map[string]any{
			"preset": strings.TrimSpace(pos[0]),
			"out":    outAbs,
		}
		if *lengthM > 0 {
			params["lengthM"] = *lengthM
		}
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "motion.exportProp", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		fmt.Printf("OK  exported %v proxy -> %v (%v bytes, size=%v m)\n", out["preset"], out["out"], out["bytes"], out["sizeM"])
		return nil

	case "rekey":
		return runMotionRekey(subArgs, worker)
	case "grip-check":
		return runMotionGripCheck(subArgs, worker)
	case "arms":
		return runMotionArms(subArgs, worker)

	case "wrist-check":
		return runMotionWristCheck(subArgs, worker)
	case "audit-glb":
		takes := map[string]bool{
			"--clip": true, "-clip": true,
			"--target-rig": true, "-target-rig": true,
			"--rig": true, "-rig": true,
			"--reference-rig": true, "-reference-rig": true,
			"--foot-style": true, "-foot-style": true,
			"--plants-feet": true, "-plants-feet": true,
			"--clip-speed": true, "-clip-speed": true,
			"--impact-times": true, "-impact-times": true,
			"--weapon-rig": true, "-weapon-rig": true,
			"--weapon-rig-l": true, "-weapon-rig-l": true,
			"--station": true, "-station": true,
			"--prop-target": true, "-prop-target": true,
			"--pose-kind": true, "-pose-kind": true,
			"--fps": true, "-fps": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion audit-glb", flag.ExitOnError)
		clipName := fs.String("clip", "", "Optional single clip name to audit (default: all clips)")
		targetRig := fs.String("target-rig", "ue5-core-82", "Target runtime skeleton (ue5-core-82|fp-view-68|ue5-fps-72|mixamo-22|mpfb-57-fps|mpfb-123|creature-v1|quad-v1|avian-v1|flyer-v1|serpent-v1|arachnid-v1|tripod-v1|polypod-v1)")
		rigAlias := fs.String("rig", "", "Alias for --target-rig")
		referenceRig := fs.String("reference-rig", "", "Optional reference GLB whose rest pose overrides canonical bind pose")
		footStyle := fs.String("foot-style", "", "Creature foot style override (digitigrade|unguligrade|plantigrade|graviportal)")
		plantsFeet := fs.String("plants-feet", "auto", "Creature foot-planting audit override (auto|true|false)")
		clipSpeed := fs.Float64("clip-speed", 0, "Optional forward locomotion speed (m/s) for travel-relative foot-slide checks")
		impactTimesStr := fs.String("impact-times", "", "Comma-separated declared impact timestamps (s) excluded from humanoid jerk/HF penalties")
		weaponRigPath := fs.String("weapon-rig", "", "Optional primary weapon-rig/1 JSON(s) (comma-separated) for held-prop orientation & clearance checks")
		weaponRigLPath := fs.String("weapon-rig-l", "", "Optional secondary left-hand weapon-rig/1 JSON for held-prop orientation & clearance checks")
		stationArg := fs.String("station", "", "Optional station-spec/1 path or built-in ID (anvil_work|chair_table|crate_2h|workbench_standing) for prop contact checks")
		propTargetStr := fs.String("prop-target", "", "Optional explicit world target x,y,z (metres) for prop strike/aim checks")
		strictHumanoid := fs.Bool("strict-humanoid", false, "Escalate calibrated humanoid smoothness/HF warnings to errors")
		poseKind := fs.String("pose-kind", "", "Expected posture regime (standing|kneel|prone) to relax hips-Y & standing foot assumptions")
		floorClipExempt := fs.Bool("floor-clip-exempt", false, "Downgrade foot-below-floor and skinned-foot-penetration checks to info while keeping joint/spike/loop checks active")
		loopCheck := fs.Bool("loop", false, "Force loop seam checks on all audited clips")
		fps := fs.Float64("fps", 30, "Sampling FPS for FK checks")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		if len(pos) != 1 {
			return fmt.Errorf("motion audit-glb: expected one GLB path")
		}
		glbAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		if _, err := os.Stat(glbAbs); err != nil {
			return fmt.Errorf("motion audit-glb: %w", err)
		}
		rigVal := *targetRig
		if strings.TrimSpace(*rigAlias) != "" {
			rigVal = *rigAlias
		}
		params := map[string]any{
			"glbPath":   glbAbs,
			"targetRig": rigVal,
			"loop":      *loopCheck,
			"fps":       *fps,
		}
		if strings.TrimSpace(*clipName) != "" {
			params["clip"] = strings.TrimSpace(*clipName)
		}
		if strings.TrimSpace(*referenceRig) != "" {
			refAbs, err := filepath.Abs(strings.TrimSpace(*referenceRig))
			if err != nil {
				return err
			}
			params["referenceRig"] = refAbs
		}
		if strings.TrimSpace(*footStyle) != "" {
			params["footStyle"] = strings.TrimSpace(*footStyle)
		}
		switch strings.ToLower(strings.TrimSpace(*plantsFeet)) {
		case "true", "1", "yes":
			params["plantsFeet"] = true
		case "false", "0", "no":
			params["plantsFeet"] = false
		}
		if *clipSpeed > 0 {
			params["clipSpeedMps"] = *clipSpeed
		}
		if strings.TrimSpace(*impactTimesStr) != "" {
			its, err := parseFloatList(strings.TrimSpace(*impactTimesStr))
			if err != nil {
				return fmt.Errorf("motion audit-glb --impact-times: %w", err)
			}
			params["impactTimesSec"] = its
		}
		if *strictHumanoid {
			params["strictHumanoid"] = true
		}
		if pk := strings.ToLower(strings.TrimSpace(*poseKind)); pk != "" {
			if pk != "standing" && pk != "kneel" && pk != "prone" {
				return fmt.Errorf("motion audit-glb: --pose-kind must be standing|kneel|prone (got %q)", pk)
			}
			params["poseKind"] = pk
		}
		if *floorClipExempt {
			params["floorClipExempt"] = true
		}
		if strings.TrimSpace(*weaponRigPath) != "" {
			var resolved []string
			for _, part := range strings.Split(*weaponRigPath, ",") {
				p := strings.TrimSpace(part)
				if p == "" {
					continue
				}
				abs, err := filepath.Abs(p)
				if err != nil {
					return err
				}
				resolved = append(resolved, abs)
			}
			if len(resolved) > 0 {
				params["weaponRigPath"] = strings.Join(resolved, ",")
			}
		}
		if strings.TrimSpace(*weaponRigLPath) != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*weaponRigLPath))
			if err != nil {
				return err
			}
			params["weaponRigLPath"] = abs
		}
		if strings.TrimSpace(*stationArg) != "" {
			st := strings.TrimSpace(*stationArg)
			if _, statErr := os.Stat(st); statErr == nil {
				if abs, err := filepath.Abs(st); err == nil {
					st = abs
				}
			}
			params["stationPath"] = st
		}
		if strings.TrimSpace(*propTargetStr) != "" {
			pt, err := parseFloatList(strings.TrimSpace(*propTargetStr))
			if err != nil || len(pt) != 3 {
				return fmt.Errorf("motion audit-glb --prop-target must be x,y,z (got %q)", *propTargetStr)
			}
			params["propTarget"] = pt
		}
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "motion.auditGlb", params, &out); err != nil {
			return err
		}
		if *asJSON {
			if err := writeJSON(out); err != nil {
				return err
			}
		} else {
			printMotionAuditGlb(out)
		}
		if ok, _ := out["ok"].(bool); !ok {
			os.Exit(1)
		}
		return nil

	case "sequence":
		flags, pos := splitFlagsAndPositionals(subArgs, map[string]bool{
			"--out": true, "-out": true, "--glb": true, "-glb": true,
		})
		fs := flag.NewFlagSet("motion sequence", flag.ExitOnError)
		glb := fs.String("glb", "", "Source pack, overrides the file named in the sequence")
		out := fs.String("out", "", "Destination GLB with the assembled action")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) != 1 || *out == "" {
			return fmt.Errorf("usage: studio motion sequence sequence.json [--glb source.glb] --out out.glb")
		}
		params := map[string]any{}
		for key, file := range map[string]string{"sequence": pos[0], "inGlb": *glb, "out": *out} {
			if file == "" {
				continue
			}
			abs, err := filepath.Abs(file)
			if err != nil {
				return err
			}
			params[key] = abs
		}
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var report map[string]any
		if err := worker.Call(ctx, "motion.sequence", params, &report); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(report)
		}
		fmt.Printf("%v  %v tracks, maximum wrist target error %.2f mm -> %v\n", report["clip"], report["tracks"], report["maxTargetErrorMm"], report["out"])
		return nil
	case "hands":
		takes := map[string]bool{}
		for _, k := range []string{"clip", "layer", "out", "as"} {
			takes["--"+k], takes["-"+k] = true, true
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion hands", flag.ExitOnError)
		clip := fs.String("clip", "", "Source animation name")
		layer := fs.String("layer", "", "hand-layer/1 JSON")
		out := fs.String("out", "", "Destination GLB")
		as := fs.String("as", "", "Add a variant with this name instead of editing the selected clip")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		// Guessing the clip in a packed character can animate the wrong action.
		if len(pos) != 1 || *layer == "" || *clip == "" || *out == "" {
			return fmt.Errorf("usage: studio motion hands in.glb --clip NAME --layer gesture.hand.json --out out.glb [--as NAME]")
		}
		params := map[string]any{"clip": *clip, "as": *as}
		for key, file := range map[string]string{"inGlb": pos[0], "layer": *layer, "out": *out} {
			abs, err := filepath.Abs(file)
			if err != nil {
				return err
			}
			params[key] = abs
		}
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var report map[string]any
		if err := worker.Call(ctx, "motion.hands", params, &report); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(report)
		}
		fmt.Printf("%v  %v finger tracks -> %v\n", report["clip"], report["tracks"], report["out"])
		return nil

	case "finish":
		takes := map[string]bool{}
		for _, k := range []string{
			"out", "clip", "rename", "reference-rig", "rig",
			"loop-blend-sec", "loop-travel", "hub-in", "hub-out", "hub-blend-sec",
			"hand-pin", "two-hand-lock", "prop-carry", "root-offset", "finger-rig", "finger-rig-l", "weapon-rig", "weapon-rig-l", "station", "marks", "fps",
		} {
			takes["--"+k], takes["-"+k] = true, true
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion finish", flag.ExitOnError)
		outPath := fs.String("out", "", "Finished output GLB path (required)")
		clipName := fs.String("clip", "", "Single clip name to finish (default: all clips)")
		rename := fs.String("rename", "", "Optional output clip name override")
		refRig := fs.String("reference-rig", "", "Fitted skinned Parahuman GLB (provides exact sole geometry & inverse binds)")
		rigProfile := fs.String("rig", "ue5-core-82", "Target skeleton profile (ue5-core-82|ue5-fps-72|mpfb-123|mpfb-57-fps|mixamo-22)")
		loop := fs.Bool("loop", false, "Apply seamless C0/C1 Hermite loop closure")
		loopBlendSec := fs.Float64("loop-blend-sec", 0, "Loop boundary blend window in seconds")
		loopTravel := fs.String("loop-travel", "auto", "Loop root mode: auto | in_place | locomotion")
		hubIn := fs.String("hub-in", "", "Snap frame 0 to canonical hub stance (stand_neutral|stand_carry_2h|sit_chair|kneel_work|combat_guard)")
		hubOut := fs.String("hub-out", "", "Snap final frame to canonical hub stance")
		hubBlendSec := fs.Float64("hub-blend-sec", 0.26, "Hub stance transition window in seconds")
		hubSnapFingers := fs.Bool("hub-snap-fingers", false, "Also blend fingers into hub stance (default keeps relaxed/grip fingers)")
		hubSnapLegs := fs.Bool("hub-snap-legs", false, "Also blend legs on standing hub snaps (default keeps planted boots grounded)")
		noPinFeet := fs.Bool("no-pin-feet", false, "Disable rolling-contact foot pinning & sole grounding")
		useMarksContacts := fs.Bool("use-marks-contacts", false, "Use footContacts intervals from .marks.json for foot locks")
		var handPins multiStringFlag
		fs.Var(&handPins, "hand-pin", "Soft position-only arm IK pin: R@0.58:x,y,z[|tip=tx,ty,tz][|in=0.22][|hold=0.04][|out=0.24] (repeatable)")
		twoHandLock := fs.String("two-hand-lock", "", "Lock off-hand relative to primary hand: R:0.72..1.80[|ref=0.80][|blend=0.14]")
		propCarry := fs.String("prop-carry", "", "Rigid two-hand box carry solver: [box:w,h,d@x,y,z|]grab=0.78|lift=0.94..1.66|carry=0,0.92,0.34[|pad=0.035]")
		rootOffset := fs.String("root-offset", "", "Optional constant world root translation offset x,y,z in metres (e.g. 0,0,0.16)")
		fingerRig := fs.String("finger-rig", "", "Optional weapon-rig/1 JSON(s) (comma-separated) whose fingerQuaternions stay locked")
		fingerRigL := fs.String("finger-rig-l", "", "Optional secondary/left-hand weapon-rig/1 JSON whose fingerQuaternions stay locked")
		weaponRig := fs.String("weapon-rig", "", "Optional primary weapon-rig/1 JSON for --hand-pin tip/face/shaft orientation & prop audit")
		weaponRigL := fs.String("weapon-rig-l", "", "Optional left-hand weapon-rig/1 JSON for --hand-pin tip/face/shaft orientation & prop audit")
		station := fs.String("station", "", "Optional station-spec/1 path or built-in ID")
		marks := fs.String("marks", "", "Optional input motion-marks/1 JSON path")
		upperBody := fs.Bool("upper-body", false, "Clip is upper-body only (skip foot pinning & pelvis loop closure)")
		fps := fs.Float64("fps", 30, "Target FPS")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		if len(pos) != 1 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("usage: studio motion finish <in.glb> --out <out.glb> [--reference-rig char.glb] [--loop] [--hub-in stand_neutral] [--hub-out stand_neutral] [--hand-pin R@0.58:x,y,z] [--two-hand-lock R:0.72..1.80] [--json]")
		}
		inAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(*outPath)
		if err != nil {
			return err
		}
		params := map[string]any{
			"inGlb":            inAbs,
			"out":              outAbs,
			"rig":              *rigProfile,
			"fps":              *fps,
			"loop":             *loop,
			"loopTravelMode":   *loopTravel,
			"pinFeet":          !*noPinFeet,
			"useMarksContacts": *useMarksContacts,
			"hubSnapFingers":   *hubSnapFingers,
			"hubSnapLegs":      *hubSnapLegs,
			"upperBody":        *upperBody,
		}
		if *clipName != "" {
			params["clip"] = *clipName
		}
		if *rename != "" {
			params["rename"] = *rename
		}
		if *loopBlendSec > 0 {
			params["loopBlendSec"] = *loopBlendSec
		}
		if *hubIn != "" {
			params["hubIn"] = *hubIn
		}
		if *hubOut != "" {
			params["hubOut"] = *hubOut
		}
		if *hubBlendSec > 0 {
			params["hubBlendSec"] = *hubBlendSec
		}
		if len(handPins) > 0 {
			params["handPins"] = []string(handPins)
		}
		if *twoHandLock != "" {
			params["twoHandLock"] = *twoHandLock
		}
		if *propCarry != "" {
			params["propCarry"] = *propCarry
		}
		if *rootOffset != "" {
			params["rootOffset"] = *rootOffset
		}
		if *refRig != "" {
			abs, err := filepath.Abs(*refRig)
			if err != nil {
				return err
			}
			params["referenceRig"] = abs
		}
		if *fingerRig != "" {
			var resolved []string
			for _, part := range strings.Split(*fingerRig, ",") {
				p := strings.TrimSpace(part)
				if p == "" {
					continue
				}
				abs, err := filepath.Abs(p)
				if err != nil {
					return err
				}
				resolved = append(resolved, abs)
			}
			if len(resolved) > 0 {
				params["fingerRigPath"] = strings.Join(resolved, ",")
			}
		}
		if *fingerRigL != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*fingerRigL))
			if err != nil {
				return err
			}
			params["fingerRigLPath"] = abs
		}
		if *weaponRig != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*weaponRig))
			if err != nil {
				return err
			}
			params["weaponRigPath"] = abs
		}
		if *weaponRigL != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*weaponRigL))
			if err != nil {
				return err
			}
			params["weaponRigLPath"] = abs
		}
		if *station != "" {
			if _, stErr := os.Stat(*station); stErr == nil {
				abs, _ := filepath.Abs(*station)
				params["stationPath"] = abs
			} else {
				params["stationPath"] = *station
			}
		}
		if *marks != "" {
			abs, err := filepath.Abs(*marks)
			if err != nil {
				return err
			}
			params["marksPath"] = abs
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var report map[string]any
		if err := worker.Call(ctx, "motion.finish", params, &report); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(report)
		}
		fmt.Printf("OK  motion finish -> %v (%v bytes)\n", report["out"], report["bytes"])
		if sums, ok := report["summaries"].([]any); ok {
			for _, raw := range sums {
				if sm, ok := raw.(map[string]any); ok {
					fmt.Printf("    clip=%-28v loop=%-5v pinFeet=%-5v notes=%v\n", sm["clipName"], sm["loopClosed"], sm["footPinningApplied"], sm["notes"])
				}
			}
		}
		return nil

	case "merge":
		takes := map[string]bool{}
		for _, k := range []string{"out", "reference-rig", "rig", "fps"} {
			takes["--"+k], takes["-"+k] = true, true
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion merge", flag.ExitOnError)
		outPath := fs.String("out", "", "Output merged multi-clip GLB path (required)")
		refRig := fs.String("reference-rig", "", "Optional fitted reference GLB skeleton")
		rigProfile := fs.String("rig", "ue5-core-82", "Target skeleton profile (ue5-core-82|fp-view-68|ue5-fps-72|mpfb-123)")
		fps := fs.Float64("fps", 30, "Target FPS")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)
		if len(pos) == 0 || strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("usage: studio motion merge <a.glb[=NameA]> <b.glb[=NameB]> ... --out <pack.glb> [--reference-rig char.glb] [--json]")
		}
		resolvedInputs := make([]string, 0, len(pos))
		for _, p := range pos {
			if eq := strings.LastIndex(p, "="); eq > 0 {
				if _, err := os.Stat(p); err != nil {
					abs, _ := filepath.Abs(p[:eq])
					resolvedInputs = append(resolvedInputs, abs+"="+p[eq+1:])
					continue
				}
			}
			abs, err := filepath.Abs(p)
			if err != nil {
				return err
			}
			resolvedInputs = append(resolvedInputs, abs)
		}
		outAbs, err := filepath.Abs(*outPath)
		if err != nil {
			return err
		}
		params := map[string]any{
			"inputs": resolvedInputs,
			"out":    outAbs,
			"rig":    *rigProfile,
			"fps":    *fps,
		}
		if *refRig != "" {
			abs, err := filepath.Abs(*refRig)
			if err != nil {
				return err
			}
			params["referenceRig"] = abs
		}
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var report map[string]any
		if err := worker.Call(ctx, "motion.merge", params, &report); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(report)
		}
		fmt.Printf("OK  motion merge -> %v (%v bytes, %d clips)\n", report["out"], report["bytes"], len(resolvedInputs))
		return nil

	case "convert-rig":
		takes := map[string]bool{
			"--out": true, "-out": true, "-o": true,
			"--rig": true, "-rig": true,
			"--eye-anchor": true, "-eye-anchor": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion convert-rig", flag.ExitOnError)
		outPath := fs.String("out", "", "Output converted GLB path (required)")
		outShort := fs.String("o", "", "Alias for --out")
		rigProfile := fs.String("rig", "ue5-core-82", "Target canonical profile (ue5-core-82|fp-view-68|ue5-fps-72)")
		eyeAnchor := fs.String("eye-anchor", "", "fp-view-68 only: the character's eye point x,y,z in metres (default: found from its joints)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		effOut := strings.TrimSpace(*outPath)
		if effOut == "" {
			effOut = strings.TrimSpace(*outShort)
		}
		if len(pos) != 1 || effOut == "" {
			return fmt.Errorf("usage: studio motion convert-rig <in.glb> --out <out.glb> [--rig ue5-core-82|fp-view-68|ue5-fps-72] [--eye-anchor x,y,z] [--json]")
		}
		inAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(effOut)
		if err != nil {
			return err
		}
		params := map[string]any{
			"inGlb": inAbs,
			"out":   outAbs,
			"rig":   strings.TrimSpace(*rigProfile),
		}
		if strings.TrimSpace(*eyeAnchor) != "" {
			eye, err := parseFloatList(*eyeAnchor)
			if err != nil || len(eye) != 3 {
				return fmt.Errorf("motion convert-rig --eye-anchor must be x,y,z (got %q)", *eyeAnchor)
			}
			params["eyeAnchorM"] = eye
		}
		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
		defer cancel()
		var report map[string]any
		if err := worker.Call(ctx, "motion.convertRig", params, &report); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(report)
		}
		bytesVal, _ := report["bytes"].(float64)
		fmt.Printf("OK  motion convert-rig (%v) -> %v (%.1f KB)\n", report["profile"], report["out"], bytesVal/1024.0)
		fmt.Printf("    joints: %v -> %v  meshes: %v  maxRestDrift: %v mm  legacyMpfb: %v\n",
			report["sourceJointCount"], report["targetJointCount"], report["convertedMeshes"],
			report["maxRestVertexDriftMm"], report["sourceWasLegacyMpfb"])
		if ins, ok := report["jointsInserted"].([]any); ok && len(ins) > 0 {
			fmt.Printf("    inserted: %v\n", ins)
		}
		if socks, ok := report["preservedSockets"].([]any); ok && len(socks) > 0 {
			fmt.Printf("    sockets:  %v\n", socks)
		}
		if stripped, ok := report["strippedAnimations"].([]any); ok && len(stripped) > 0 {
			fmt.Printf("    stripped legacy animations: %v\n", stripped)
		}
		return nil

	case "retarget":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--clip": true, "-clip": true,
			"--clips": true, "-clips": true,
			"--rig": true, "-rig": true,
			"--target-rig": true, "-target-rig": true,
			"--reference-rig": true, "-reference-rig": true,
			"--source-convention": true, "-source-convention": true,
			"--foot-style": true, "-foot-style": true,
			"--plants-feet": true, "-plants-feet": true,
			"--clip-speed": true, "-clip-speed": true,
			"--source-eye": true, "-source-eye": true,
			"--source-forward": true, "-source-forward": true,
			"--target-eye": true, "-target-eye": true,
			"--weapon-glb": true, "-weapon-glb": true,
			"--weapon-rig": true, "-weapon-rig": true,
			"--out-weapon-rig": true, "-out-weapon-rig": true,
			"--grip-reference": true, "-grip-reference": true,
			"--support-release": true, "-support-release": true,
			"--tolerance": true, "-tolerance": true,
			"--additive-spec": true, "-additive-spec": true,
			"--station": true, "-station": true,
			"--finger-rig": true, "-finger-rig": true,
			"--hand-pose": true, "-hand-pose": true,
			"--dual-mixamo": true, "-dual-mixamo": true,
			"--emit-soma-seed": true, "-emit-soma-seed": true,
			"--seed-start": true, "-seed-start": true,
			"--seed-end": true, "-seed-end": true,
			"--seed-center-xz": true, "-seed-center-xz": true,
			"--fps": true, "-fps": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion retarget", flag.ExitOnError)
		additiveSpec := fs.String("additive-spec", "", "Optional motion-spec/1 JSON composed strictly as non-destructive additive deltas")
		stationArg := fs.String("station", "", "Optional station-spec/1 path or built-in ID (anvil_work|chair_table|crate_2h|workbench_standing)")
		fingerRig := fs.String("finger-rig", "", "Optional weapon-rig/1 JSON whose fingerQuaternions stay locked across SOMA-30/tool retargets")
		handPose := fs.String("hand-pose", "auto", "Finger policy: auto (animated source or relaxed default) | relaxed | source | neutral")
		dualMixamo := fs.String("dual-mixamo", "", "Optional secondary Mixamo-22 GLB path baked from the same master with runtime drift attribution")
		emitSomaSeed := fs.String("emit-soma-seed", "", "Optional compact soma-motion/1 JSON Golden Seed output path (~40-90 KB)")
		seedStart := fs.Float64("seed-start", 0, "Optional start trim time (s) for --emit-soma-seed")
		seedEnd := fs.Float64("seed-end", 0, "Optional end trim time (s) for --emit-soma-seed (0 = full clip)")
		seedCenterXZ := fs.String("seed-center-xz", "none", "Horizontal centering for --emit-soma-seed (none|mean|initial)")
		seedAlignFacing := fs.Bool("seed-align-facing", false, "Align mean torso facing to +Z for --emit-soma-seed")
		seedInPlace := fs.Bool("seed-in-place", false, "Strip linear XZ root travel for in-place loop --emit-soma-seed")
		seedKeepFingers := fs.Bool("seed-keep-fingers", false, "Keep distal finger bones in --emit-soma-seed")
		upperBody := fs.Bool("upper-body", false, "Mask output clip to upper-body tracks (spine_01 up) for dialogue/carry overlays")
		writeMarks := fs.Bool("write-marks", false, "Write extended motion-marks/1 sidecar (.marks.json) beside --out")
		canonical := fs.Bool("canonical", false, "Force canonical SOMA/SMPL-X/humanoid world-delta retargeter to mpfb-123")
		weapon := fs.String("weapon-glb", "", "Fit this weapon to the target arms for the selected first-person clips")
		sourceRig := fs.String("weapon-rig", "", "Weapon-rig sidecar used on the source arms")
		fittedRig := fs.String("out-weapon-rig", "", "Target weapon rig (default beside the output GLB with .fitted.weapon-rig.json)")
		release := fs.String("support-release", "", "Author an off-hand release and regrip on a named clip (clip,start,end in seconds)")
		ready := fs.String("grip-reference", "", "Source ready clip for finger deltas and releases (default selected Idle or first selected clip)")
		firstPerson := fs.Bool("first-person", false, "First-person arms: keep each hand, finger and forearm where the camera sees it, and let the elbow and shoulder move")
		sourceForward := fs.String("source-forward", "-Z", "Source camera forward axis (-Z or +Z for Parahuman exports)")
		sourceEye := fs.String("source-eye", "0,0,0", "With --first-person: the camera in the source model (x,y,z)")
		targetEye := fs.String("target-eye", "", "With --first-person: the camera in the reference rig's rest pose, which faces +Z (x,y,z)")
		tolerance := fs.Float64("tolerance", 0.05, "With --first-person: how far dropped keys may stray (degrees, millimetres)")
		outPath := fs.String("out", "", "Output skeleton-only GLB path (required)")
		clipName := fs.String("clip", "", "Single clip name to retarget (default: first clip)")
		clipsArg := fs.String("clips", "", "Comma-separated clip names to retarget into one pack")
		allClips := fs.Bool("all-clips", false, "Retarget every clip in the input GLB")
		rigProfile := fs.String("rig", "ue5-core-82", "Target skeleton profile (ue5-core-82|fp-view-68|ue5-fps-72|mixamo-22|mpfb-57-fps|mpfb-123|creature-v1|quad-v1|avian-v1|flyer-v1|serpent-v1|arachnid-v1|tripod-v1|polypod-v1)")
		targetRigAlias := fs.String("target-rig", "", "Alias for --rig")
		referenceRig := fs.String("reference-rig", "", "Optional reference GLB bind pose")
		sourceConvention := fs.String("source-convention", "", "Optional creature source bone-map convention (e.g. mesh2motion/fox, mesh2motion/horse, creature-v1)")
		footStyle := fs.String("foot-style", "", "Creature foot style override (digitigrade|unguligrade|plantigrade|graviportal)")
		noReplantFeet := fs.Bool("no-replant-feet", false, "Disable 2-bone contract leg IK foot re-planting on creature retargets")
		plantsFeet := fs.String("plants-feet", "auto", "Creature foot-planting mode override (auto|true|false)")
		clipSpeed := fs.Float64("clip-speed", 0, "Optional creature forward locomotion speed (m/s) for in-place foot re-planting")
		loopCheck := fs.Bool("loop", false, "Treat clip(s) as seamless loops during retargeting and audit")
		keepDigitsNeutral := fs.Bool("keep-digits-neutral", false, "Strip digit bone tracks")
		fps := fs.Float64("fps", 30, "Target sample FPS")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		if len(pos) != 1 {
			return fmt.Errorf("motion retarget: expected one input GLB path")
		}
		if strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("motion retarget: --out FILE.glb is required")
		}
		inAbs, err := filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		outAbs, err := filepath.Abs(*outPath)
		if err != nil {
			return err
		}
		rigVal := *rigProfile
		if strings.TrimSpace(*targetRigAlias) != "" {
			rigVal = strings.TrimSpace(*targetRigAlias)
		}
		params := map[string]any{
			"inGlb":             inAbs,
			"out":               outAbs,
			"rig":               rigVal,
			"targetRig":         rigVal,
			"allClips":          *allClips,
			"keepDigitsNeutral": *keepDigitsNeutral,
			"fps":               *fps,
		}
		if *weapon != "" || *sourceRig != "" || *fittedRig != "" || *ready != "" || *release != "" {
			// Otherwise we would silently ship an ordinary arms transfer with a stale weapon mount.
			if !*firstPerson || *weapon == "" || *sourceRig == "" {
				return fmt.Errorf("motion retarget: fitting needs --first-person, --weapon-glb and --weapon-rig together")
			}
			for key, value := range map[string]string{"weaponGlb": *weapon, "weaponRigPath": *sourceRig, "outWeaponRig": *fittedRig} {
				if value != "" {
					abs, err := filepath.Abs(value)
					if err != nil {
						return err
					}
					params[key] = abs
				}
			}
			params["gripReference"] = *ready
			if *release != "" {
				name, timing, _ := strings.Cut(*release, ",")
				interval, err := parseFloatList(timing)
				if err != nil || len(interval) != 2 || interval[0] < 0 || interval[1] <= interval[0] {
					return fmt.Errorf("motion retarget: --support-release needs clip,start,end with a positive duration")
				}
				params["supportRelease"] = map[string]any{"clip": strings.TrimSpace(name), "start": interval[0], "end": interval[1]}
			}
		}
		if *firstPerson {
			params["firstPerson"] = true
			params["sourceForward"] = strings.ToUpper(*sourceForward)
			params["tolerance"] = *tolerance
			for name, value := range map[string]string{"sourceEye": *sourceEye, "targetEye": *targetEye} {
				if strings.TrimSpace(value) == "" {
					continue
				}
				point := make([]float64, 0, 3)
				for _, part := range strings.Split(value, ",") {
					v, err := strconv.ParseFloat(strings.TrimSpace(part), 64)
					if err != nil {
						return fmt.Errorf("motion retarget: %s %q is not x,y,z", name, value)
					}
					point = append(point, v)
				}
				params[name] = point
			}
		}
		if strings.TrimSpace(*handPose) != "" {
			params["handMode"] = strings.TrimSpace(*handPose)
		}
		if *noReplantFeet {
			params["replantFeet"] = false
		}
		if strings.TrimSpace(*additiveSpec) != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*additiveSpec))
			if err != nil {
				return err
			}
			params["additiveSpecPath"] = abs
		}
		if strings.TrimSpace(*stationArg) != "" {
			st := strings.TrimSpace(*stationArg)
			if _, err := os.Stat(st); err == nil {
				abs, err := filepath.Abs(st)
				if err != nil {
					return err
				}
				params["stationPath"] = abs
			} else {
				params["stationPath"] = st
			}
		}
		if strings.TrimSpace(*fingerRig) != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*fingerRig))
			if err != nil {
				return err
			}
			params["fingerRigPath"] = abs
		}
		if strings.TrimSpace(*dualMixamo) != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*dualMixamo))
			if err != nil {
				return err
			}
			params["dualMixamoOut"] = abs
		}
		if strings.TrimSpace(*emitSomaSeed) != "" {
			abs, err := filepath.Abs(strings.TrimSpace(*emitSomaSeed))
			if err != nil {
				return err
			}
			params["emitSomaSeed"] = abs
			if *seedStart > 0 {
				params["seedStartSec"] = *seedStart
			}
			if *seedEnd > *seedStart {
				params["seedEndSec"] = *seedEnd
			}
			if strings.TrimSpace(*seedCenterXZ) != "" {
				params["seedCenterXZ"] = strings.TrimSpace(*seedCenterXZ)
			}
			if *seedAlignFacing {
				params["seedAlignFacing"] = true
			}
			if *seedInPlace {
				params["seedInPlace"] = true
			}
			if *seedKeepFingers {
				params["seedKeepFingers"] = true
			}
		}
		if *upperBody {
			params["upperBody"] = true
		}
		if *writeMarks {
			params["writeMarks"] = true
		}
		if *canonical {
			params["canonical"] = true
		}
		if *loopCheck {
			params["loop"] = true
		}
		if strings.TrimSpace(*sourceConvention) != "" {
			params["sourceConvention"] = strings.TrimSpace(*sourceConvention)
		}
		if strings.TrimSpace(*footStyle) != "" {
			params["footStyle"] = strings.TrimSpace(*footStyle)
		}
		switch strings.ToLower(strings.TrimSpace(*plantsFeet)) {
		case "true", "1", "yes":
			params["plantsFeet"] = true
		case "false", "0", "no":
			params["plantsFeet"] = false
		}
		if *clipSpeed > 0 {
			params["clipSpeedMps"] = *clipSpeed
		}
		if strings.TrimSpace(*clipName) != "" {
			params["clip"] = strings.TrimSpace(*clipName)
		}
		if strings.TrimSpace(*clipsArg) != "" {
			var list []string
			for _, c := range strings.Split(*clipsArg, ",") {
				if s := strings.TrimSpace(c); s != "" {
					list = append(list, s)
				}
			}
			params["clips"] = list
		}
		if strings.TrimSpace(*referenceRig) != "" {
			refAbs, err := filepath.Abs(strings.TrimSpace(*referenceRig))
			if err != nil {
				return err
			}
			params["referenceRig"] = refAbs
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "motion.retarget", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		clipsList, _ := out["clips"].([]any)
		fmt.Printf("Retargeted %d clip(s) -> %s (rig %v, %.1f KB)\n",
			len(clipsList), out["out"], out["rig"], out["bytes"].(float64)/1024.0)
		if ret, ok := out["retarget"].(map[string]any); ok {
			fmt.Printf("  creature retarget: source=%v footStyle=%v bones=%v\n",
				ret["sourceConvention"], ret["footStyle"], ret["boneCount"])
			if rClips, ok := ret["clips"].([]any); ok {
				for _, rci := range rClips {
					rc, ok := rci.(map[string]any)
					if !ok {
						continue
					}
					before, _ := rc["footSlideBefore"].(map[string]any)
					after, _ := rc["footSlideAfter"].(map[string]any)
					if before != nil && after != nil {
						fmt.Printf("  foot slide %-20q before=%v%% S (mean %v%%) -> after=%v%% S (mean %v%%) @ %vm/s replanted=%v\n",
							rc["name"], before["slideMaxPctS"], before["slideMeanPctS"],
							after["slideMaxPctS"], after["slideMeanPctS"], after["slideFreeSpeedMps"], rc["replanted"])
					}
					if resamps, ok := rc["chainResamplings"].([]any); ok && len(resamps) > 0 {
						parts := make([]string, 0, len(resamps))
						for _, ri := range resamps {
							if rm, ok := ri.(map[string]any); ok {
								parts = append(parts, fmt.Sprintf("%v(%v->%v)", rm["chain"], rm["sourceCount"], rm["targetCount"]))
							}
						}
						if len(parts) > 0 {
							fmt.Printf("  resampled chains: %s\n", strings.Join(parts, ", "))
						}
					}
				}
			}
		}
		if aud, ok := out["audit"].(map[string]any); ok {
			printMotionAuditGlb(aud)
		}
		return nil

	case "creature-describe":
		fs := flag.NewFlagSet("motion creature-describe", flag.ExitOnError)
		backend := fs.String("backend", "", "Filter by generator backend ID (procedural-animals|declarative-gait)")
		family := fs.String("family", "", "Filter by creature-v1 family (quad-v1|avian-v1|flyer-v1|serpent-v1|arachnid-v1|tripod-v1|polypod-v1)")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(subArgs)
		params := map[string]any{}
		if strings.TrimSpace(*backend) != "" {
			params["backend"] = strings.TrimSpace(*backend)
		}
		if strings.TrimSpace(*family) != "" {
			params["family"] = strings.TrimSpace(*family)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "motion.creatureDescribe", params, &out); err != nil {
			return err
		}
		if *asJSON {
			return writeJSON(out)
		}
		fmt.Printf("Paracritter Clip Authoring Backends (schema: %v)\n", out["schema"])
		if backends, ok := out["backends"].([]any); ok {
			for _, bi := range backends {
				bm, ok := bi.(map[string]any)
				if !ok {
					continue
				}
				fams, _ := bm["supportedFamilies"].([]any)
				famStrs := make([]string, 0, len(fams))
				for _, f := range fams {
					famStrs = append(famStrs, fmt.Sprint(f))
				}
				fmt.Printf("\n  [%v] %v\n", bm["id"], bm["label"])
				fmt.Printf("    families: %s\n", strings.Join(famStrs, ", "))
				if attr, ok := bm["attribution"].(string); ok && attr != "" {
					fmt.Printf("    source:   %s\n", attr)
				}
				if presets, ok := bm["speciesPresets"].([]any); ok {
					ids := make([]string, 0, len(presets))
					for _, pi := range presets {
						if pm, ok := pi.(map[string]any); ok {
							ids = append(ids, fmt.Sprintf("%v(%v/%v)", pm["id"], pm["family"], pm["footStyle"]))
						}
					}
					fmt.Printf("    species (%d): %s\n", len(ids), strings.Join(ids, ", "))
				}
				if acts, ok := bm["supportedActions"].([]any); ok {
					actStrs := make([]string, 0, len(acts))
					for _, a := range acts {
						actStrs = append(actStrs, fmt.Sprint(a))
					}
					fmt.Printf("    actions:  %s\n", strings.Join(actStrs, ", "))
				}
			}
		}
		return nil

	case "creature-bake":
		takes := map[string]bool{
			"--out": true, "-out": true,
			"--manifest-out": true, "-manifest-out": true,
			"--backend": true, "-backend": true,
			"--family": true, "-family": true,
			"--species": true, "-species": true,
			"--clips": true, "-clips": true,
			"--foot-style": true, "-foot-style": true,
			"--size-scale": true, "-size-scale": true,
			"--fps": true, "-fps": true,
			"--seed": true, "-seed": true,
			"--reference-rig": true, "-reference-rig": true,
		}
		flags, pos := splitFlagsAndPositionals(subArgs, takes)
		fs := flag.NewFlagSet("motion creature-bake", flag.ExitOnError)
		outPath := fs.String("out", "", "Output binary GLB path (required)")
		manifestOut := fs.String("manifest-out", "", "Optional paracritter-manifest/1 JSON path (defaults to <out>.manifest.json)")
		backend := fs.String("backend", "", "Generator backend ID (procedural-animals|declarative-gait)")
		family := fs.String("family", "", "Creature family (quad-v1|avian-v1|flyer-v1|serpent-v1|arachnid-v1|tripod-v1|polypod-v1)")
		species := fs.String("species", "", "Species preset ID (e.g. wolf, horse, hipparion, axe-beak, channel-sifter, brood-bearer, root-adder, streamer, orb-weaver)")
		clipsArg := fs.String("clips", "", "Comma-separated clip IDs to bake (default: idle,walk)")
		footStyle := fs.String("foot-style", "", "Optional foot style override (digitigrade|unguligrade|plantigrade|graviportal)")
		sizeScale := fs.Float64("size-scale", 0, "Optional uniform size scale multiplier")
		fps := fs.Float64("fps", 30, "Sample rate in FPS")
		seed := fs.Int("seed", 1, "Deterministic RNG seed")
		keepBreathingScale := fs.Bool("keep-breathing-scale", false, "Emit torso breathing/compression .scale tracks instead of stripping them")
		referenceRig := fs.String("reference-rig", "", "Optional conformant #11905 creature GLB skeleton to bake directly onto")
		runAudit := fs.Bool("audit", false, "Run B1 auditGlbAnimation on every baked clip and fail non-zero on error")
		asJSON := fs.Bool("json", false, "Emit JSON output")
		_ = fs.Parse(flags)

		visited := map[string]bool{}
		fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

		if strings.TrimSpace(*outPath) == "" {
			return fmt.Errorf("motion creature-bake: --out FILE.glb is required")
		}
		outAbs, err := filepath.Abs(strings.TrimSpace(*outPath))
		if err != nil {
			return err
		}
		params := map[string]any{
			"out":   outAbs,
			"audit": *runAudit,
		}
		// Only forward CLI overrides when explicitly provided so spec-file fps, seed, and
		// stripBreathingScale choices are never silently overwritten by CLI defaults.
		if visited["fps"] {
			params["fps"] = *fps
		}
		if visited["seed"] {
			params["seed"] = *seed
		}
		if visited["keep-breathing-scale"] {
			params["stripBreathingScale"] = !*keepBreathingScale
		}
		if len(pos) == 1 {
			specAbs, err := filepath.Abs(pos[0])
			if err != nil {
				return err
			}
			sp, err := readMotionSpec(specAbs)
			if err != nil {
				return err
			}
			params["spec"] = sp
			params["specPath"] = specAbs
		} else if len(pos) > 1 {
			return fmt.Errorf("motion creature-bake: expected at most one creature-clip-spec/1 file")
		}
		if strings.TrimSpace(*manifestOut) != "" {
			mAbs, err := filepath.Abs(strings.TrimSpace(*manifestOut))
			if err != nil {
				return err
			}
			if mAbs == outAbs {
				return fmt.Errorf("motion creature-bake: --manifest-out (%s) must differ from --out (%s)", mAbs, outAbs)
			}
			params["manifestOut"] = mAbs
		}
		if strings.TrimSpace(*backend) != "" {
			params["backend"] = strings.TrimSpace(*backend)
		}
		if strings.TrimSpace(*family) != "" {
			params["family"] = strings.TrimSpace(*family)
		}
		if strings.TrimSpace(*species) != "" {
			params["species"] = strings.TrimSpace(*species)
		}
		if strings.TrimSpace(*clipsArg) != "" {
			var list []string
			for _, c := range strings.Split(*clipsArg, ",") {
				if s := strings.TrimSpace(c); s != "" {
					list = append(list, s)
				}
			}
			params["clips"] = list
		}
		if strings.TrimSpace(*footStyle) != "" {
			params["footStyle"] = strings.TrimSpace(*footStyle)
		}
		if *sizeScale > 0 {
			params["sizeScale"] = *sizeScale
		}
		if strings.TrimSpace(*referenceRig) != "" {
			refAbs, err := filepath.Abs(strings.TrimSpace(*referenceRig))
			if err != nil {
				return err
			}
			params["referenceRig"] = refAbs
		}
		ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
		defer cancel()
		var out map[string]any
		if err := worker.Call(ctx, "motion.creatureBake", params, &out); err != nil {
			return err
		}
		if *asJSON {
			if err := writeJSON(out); err != nil {
				return err
			}
		} else {
			if errs, ok := out["errors"].([]any); ok && len(errs) > 0 {
				for _, e := range errs {
					fmt.Printf("ERR: %v\n", e)
				}
			} else {
				bytesVal, _ := out["bytes"].(float64)
				fmt.Printf("Baked %v / %v (%v, %v) -> %v (%.1f KB, %v bones)\n",
					out["backend"], out["species"], out["family"], out["footStyle"],
					out["out"], bytesVal/1024.0, out["boneCount"])
				if sup, ok := out["support"].(map[string]any); ok {
					fmt.Printf("  body: supportH=%vm  S(meanLeg)=%vm  fore=%vm  hind=%vm  originZMid=%vm\n",
						sup["supportHeightMetres"], sup["meanLegLengthMetres"], sup["foreMetres"], sup["hindMetres"], sup["originZMidMetres"])
				}
				fmt.Printf("  manifest: %v\n", out["manifestOut"])
				if clipsList, ok := out["clips"].([]any); ok {
					for _, ci := range clipsList {
						cm, ok := ci.(map[string]any)
						if !ok {
							continue
						}
						fmt.Printf("  clip %-12q dur=%vs  v=%vm/s  loops=%v  plants=%v  tracks=%v\n",
							cm["id"], cm["seconds"], cm["speed"], cm["loops"], cm["plantsFeet"], cm["tracks"])
					}
				}
				if audits, ok := out["audits"].([]any); ok && len(audits) > 0 {
					fmt.Println("  B1 audit:")
					for _, ai := range audits {
						am, ok := ai.(map[string]any)
						if !ok {
							continue
						}
						tag := "PASS"
						if okv, _ := am["ok"].(bool); !okv {
							tag = "FAIL"
						} else if wc, _ := am["warnCount"].(float64); wc > 0 {
							tag = "WARN"
						}
						slideStr := "n/a"
						if sv, ok := am["slideMaxPctS"].(float64); ok {
							slideStr = fmt.Sprintf("%v%%S", sv)
						}
						fmt.Printf("    [%s] %-12q slide=%s  pen=%vmm  sweep=%v  ik=%v\n",
							tag, am["clip"], slideStr, am["penetrationMm"], am["stanceSweep"], am["ikBend"])
					}
				}
			}
		}
		if okv, _ := out["ok"].(bool); !okv {
			os.Exit(1)
		}
		return nil

	default:
		return fmt.Errorf("unknown motion subcommand %q\n\n%s", sub, usage)
	}
}

func readMotionSpec(path string) (map[string]any, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var spec map[string]any
	if err := json.Unmarshal(raw, &spec); err != nil {
		return nil, fmt.Errorf("%s: invalid JSON: %w", path, err)
	}
	return spec, nil
}

type motionControl struct {
	ID          string   `json:"id"`
	Label       string   `json:"label"`
	Group       string   `json:"group"`
	Side        string   `json:"side,omitempty"`
	Unit        string   `json:"unit"`
	Min         float64  `json:"min"`
	Max         float64  `json:"max"`
	Neutral     *float64 `json:"neutral,omitempty"`
	Positive    string   `json:"positive,omitempty"`
	Description string   `json:"description,omitempty"`
}

type motionCoupling struct {
	Control string `json:"control"`
	By      string `json:"by"`
	Min     any    `json:"min,omitempty"`
	Max     any    `json:"max,omitempty"`
	Note    string `json:"note,omitempty"`
}

type motionPrimitive struct {
	ID          string         `json:"id"`
	Kind        string         `json:"kind"`
	Description string         `json:"description,omitempty"`
	Sided       bool           `json:"sided"`
	Params      map[string]any `json:"params,omitempty"`
}

type motionDescription struct {
	ID         string                        `json:"id"`
	Label      string                        `json:"label"`
	Rig        string                        `json:"rig"`
	Controls   []motionControl               `json:"controls"`
	Couplings  []motionCoupling              `json:"couplings"`
	Stances    map[string]map[string]float64 `json:"stances"`
	Primitives []motionPrimitive             `json:"primitives"`
}

func fmtNum(v float64) string {
	s := fmt.Sprintf("%.3f", v)
	s = strings.TrimRight(strings.TrimRight(s, "0"), ".")
	if s == "-0" {
		return "0"
	}
	return s
}

func printMotionDescription(d motionDescription) {
	fmt.Printf("Profile: %s (%s)  rig: %s\n", d.ID, d.Label, d.Rig)
	fmt.Println("Controls ({S} = L/R pairs listed per side; values are clamped to ranges and couplings):")
	group := ""
	for _, c := range d.Controls {
		if c.Group != group {
			group = c.Group
			fmt.Printf("\n  [%s]\n", group)
		}
		neutral := ""
		if c.Neutral != nil {
			neutral = " neutral " + fmtNum(*c.Neutral)
		}
		pos := ""
		if c.Positive != "" {
			pos = "  +: " + c.Positive
		}
		fmt.Printf("    %-24s %8s .. %-8s %-4s%s%s\n", c.ID, fmtNum(c.Min), fmtNum(c.Max), c.Unit, neutral, pos)
	}
	if len(d.Couplings) > 0 {
		fmt.Println("\nCouplings:")
		for _, c := range d.Couplings {
			note := ""
			if c.Note != "" {
				note = "  (" + c.Note + ")"
			}
			fmt.Printf("  %s depends on %s%s\n", c.Control, c.By, note)
		}
	}
	if len(d.Stances) > 0 {
		names := make([]string, 0, len(d.Stances))
		for n := range d.Stances {
			names = append(names, n)
		}
		sort.Strings(names)
		fmt.Printf("\nStances: %s\n", strings.Join(names, ", "))
	}
	if len(d.Primitives) > 0 {
		fmt.Println("\nPrimitives:")
		for _, p := range d.Primitives {
			sided := ""
			if p.Sided {
				sided = " (side L|R|both)"
			}
			keys := make([]string, 0, len(p.Params))
			for k := range p.Params {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			fmt.Printf("  %-14s %-10s%s  %s\n", p.ID, p.Kind, sided, p.Description)
			if len(keys) > 0 {
				fmt.Printf("  %-14s params: %s\n", "", strings.Join(keys, ", "))
			}
		}
	}
}

type motionClamp struct {
	Control string  `json:"control"`
	Reason  string  `json:"reason"`
	By      string  `json:"by,omitempty"`
	From    float64 `json:"from"`
	To      float64 `json:"to"`
	Frames  int     `json:"frames"`
	Worst   struct {
		Time      float64 `json:"time"`
		Requested float64 `json:"requested"`
		Applied   float64 `json:"applied"`
	} `json:"worst"`
}

type motionCollision struct {
	A      string  `json:"a"`
	B      string  `json:"b"`
	From   float64 `json:"from"`
	To     float64 `json:"to"`
	Frames int     `json:"frames"`
	Worst  struct {
		Time  float64 `json:"time"`
		Depth float64 `json:"depth"`
	} `json:"worst"`
}

type motionReport struct {
	OK         bool              `json:"ok"`
	ID         string            `json:"id"`
	Name       string            `json:"name"`
	Rig        string            `json:"rig"`
	FPS        float64           `json:"fps"`
	Duration   float64           `json:"duration"`
	Frames     int               `json:"frames"`
	Errors     []string          `json:"errors"`
	Warnings   []string          `json:"warnings"`
	Clamps     []motionClamp     `json:"clamps"`
	Collisions []motionCollision `json:"collisions"`
	WeaponIk   *struct {
		Frames               int     `json:"frames"`
		MaxPosErrorMm        float64 `json:"maxPosErrorMm"`
		MaxRotErrorDeg       float64 `json:"maxRotErrorDeg"`
		MaxOffHandPosErrorMm float64 `json:"maxOffHandPosErrorMm,omitempty"`
		WorstTime            float64 `json:"worstTime"`
	} `json:"weaponIk,omitempty"`
	Diagnostics json.RawMessage `json:"diagnostics,omitempty"`
}

type motionFpsValidation struct {
	OK                         bool    `json:"ok"`
	Frames                     int     `json:"frames"`
	MinClearanceM              float64 `json:"minClearanceM"`
	MinClearancePart           string  `json:"minClearancePart"`
	MinClearanceTime           float64 `json:"minClearanceTime"`
	NearClipCount              int     `json:"nearClipCount"`
	ProximityWarnCount         int     `json:"proximityWarnCount"`
	CrosshairObstructionFrames int     `json:"crosshairObstructionFrames"`
	Issues                     []struct {
		Severity  string  `json:"severity"`
		Part      string  `json:"part"`
		Time      float64 `json:"time"`
		DistanceM float64 `json:"distanceM"`
		Message   string  `json:"message"`
	} `json:"issues"`
	HandR struct {
		OnScreenPct         float64 `json:"onScreenPct"`
		MeanBearingRightDeg float64 `json:"meanBearingRightDeg"`
		MeanBearingUpDeg    float64 `json:"meanBearingUpDeg"`
	} `json:"handR"`
	HandL struct {
		OnScreenPct         float64 `json:"onScreenPct"`
		MeanBearingRightDeg float64 `json:"meanBearingRightDeg"`
		MeanBearingUpDeg    float64 `json:"meanBearingUpDeg"`
	} `json:"handL"`
	WeaponAim *struct {
		MeanAimYawDeg   float64   `json:"meanAimYawDeg"`
		MeanAimPitchDeg float64   `json:"meanAimPitchDeg"`
		MeanAimErrorDeg float64   `json:"meanAimErrorDeg"`
		MaxAimErrorDeg  float64   `json:"maxAimErrorDeg"`
		MeanRollDeg     float64   `json:"meanRollDeg"`
		MaxAbsRollDeg   float64   `json:"maxAbsRollDeg"`
		MeanFarNdc      []float64 `json:"meanFarNdc"`
	} `json:"weaponAim,omitempty"`
	MeshCoverage *struct {
		MeanScreenCoveragePct    float64 `json:"meanScreenCoveragePct"`
		MaxScreenCoveragePct     float64 `json:"maxScreenCoveragePct"`
		MaxWeaponCoveragePct     float64 `json:"maxWeaponCoveragePct"`
		CenterConeOccludedFrames int     `json:"centerConeOccludedFrames"`
		CenterConeOccluder       string  `json:"centerConeOccluder"`
		MeshNearClipFrames       int     `json:"meshNearClipFrames"`
		MeshMinClearanceM        float64 `json:"meshMinClearanceM"`
		MeshMinClearancePart     string  `json:"meshMinClearancePart"`
	} `json:"meshCoverage,omitempty"`
	ViewFraming *struct {
		Family            string          `json:"family"`
		Ready             fpsFramingFrame `json:"ready"`
		Strike            json.RawMessage `json:"strike,omitempty"`
		StrikeSize        *float64        `json:"strikeSize,omitempty"`
		Sweep             *float64        `json:"sweep,omitempty"`
		ParkedOnCrosshair *float64        `json:"parkedOnCrosshair,omitempty"`
		FinishHeld        *float64        `json:"finishHeld,omitempty"`
		NearestReference  json.RawMessage `json:"nearestReference,omitempty"`
		Notes             []string        `json:"notes"`
	} `json:"viewFraming,omitempty"`
	GripClosure *struct {
		GapsMm        map[string][]float64 `json:"gapsMm"`
		WrapDeg       map[string]float64   `json:"wrapDeg"`
		Open          []string             `json:"open"`
		PenetrationMm float64              `json:"penetrationMm"`
	} `json:"gripClosure,omitempty"`
}

// fpsFramingFrame is what the player sees in one frame, as viewport fractions and percentages.
type fpsFramingFrame struct {
	Time           float64            `json:"time"`
	WeaponBox      []float64          `json:"weaponBox"`
	WeaponEdges    []string           `json:"weaponEdges"`
	CoveragePct    map[string]float64 `json:"coveragePct"`
	WeaponSharePct float64            `json:"weaponSharePct"`
	WeaponLeanDeg  *float64           `json:"weaponLeanDeg"`
	TipNdc         []float64          `json:"tipNdc,omitempty"`
	CentreCovered  bool               `json:"centreCovered"`
}

type motionRunOutput struct {
	Report       motionReport         `json:"report"`
	FpsReport    *motionFpsValidation `json:"fpsReport,omitempty"`
	SpecPath     string               `json:"specPath,omitempty"`
	Out          string               `json:"out,omitempty"`
	SpecOut      string               `json:"specOut,omitempty"`
	MarksOut     string               `json:"marksOut,omitempty"`
	SkeletonOnly bool                 `json:"skeletonOnly,omitempty"`
	Rig          string               `json:"rig,omitempty"`
	Bytes        int                  `json:"bytes,omitempty"`
	Clip         *struct {
		Name     string  `json:"name"`
		Duration float64 `json:"duration"`
		Tracks   int     `json:"tracks"`
	} `json:"clip,omitempty"`
	Clips []struct {
		ID       string  `json:"id"`
		Name     string  `json:"name"`
		Duration float64 `json:"duration"`
		Tracks   int     `json:"tracks"`
	} `json:"clips,omitempty"`
}

func printMotionReport(o motionRunOutput) {
	r := o.Report
	status := "OK"
	if !r.OK {
		status = "FAIL"
	}
	fmt.Printf("%s  %s (%s)  rig %s  %ss @ %s fps, %d frames\n", status, r.ID, r.Name, r.Rig, fmtNum(r.Duration), fmtNum(r.FPS), r.Frames)
	for _, e := range r.Errors {
		fmt.Printf("  error: %s\n", e)
	}
	for _, w := range r.Warnings {
		fmt.Printf("  warning: %s\n", w)
	}
	for _, c := range r.Clamps {
		by := ""
		if c.By != "" {
			by = " by " + c.By
		}
		fmt.Printf("  clamp: %s (%s%s) %ss-%ss, %d frames; worst t=%ss asked %s got %s\n",
			c.Control, c.Reason, by, fmtNum(c.From), fmtNum(c.To), c.Frames,
			fmtNum(c.Worst.Time), fmtNum(c.Worst.Requested), fmtNum(c.Worst.Applied))
	}
	for _, c := range r.Collisions {
		fmt.Printf("  overlap: %s x %s %ss-%ss, %d frames; worst t=%ss depth %smm\n",
			c.A, c.B, fmtNum(c.From), fmtNum(c.To), c.Frames, fmtNum(c.Worst.Time), fmtNum(c.Worst.Depth*1000))
	}
	if r.WeaponIk != nil {
		offStr := ""
		if r.WeaponIk.MaxOffHandPosErrorMm > 0 {
			offStr = fmt.Sprintf("  off-hand max %.1fmm", r.WeaponIk.MaxOffHandPosErrorMm)
		}
		fmt.Printf("  weaponIk: %d frames  max pos err %.1fmm  max rot err %.1f° (worst t=%ss)%s\n",
			r.WeaponIk.Frames, r.WeaponIk.MaxPosErrorMm, r.WeaponIk.MaxRotErrorDeg, fmtNum(r.WeaponIk.WorstTime), offStr)
	}
	if o.FpsReport != nil {
		f := o.FpsReport
		fmt.Printf("  fps: ok=%v  min clearance %.1fcm (%s at t=%ss)  R-hand on-screen %.0f%% (%.1f°, %.1f°)  L-hand on-screen %.0f%% (%.1f°, %.1f°)\n",
			f.OK, f.MinClearanceM*100, f.MinClearancePart, fmtNum(f.MinClearanceTime),
			f.HandR.OnScreenPct, f.HandR.MeanBearingRightDeg, f.HandR.MeanBearingUpDeg,
			f.HandL.OnScreenPct, f.HandL.MeanBearingRightDeg, f.HandL.MeanBearingUpDeg)
		if v := f.ViewFraming; v != nil {
			fmt.Printf("  fps view (%s): ready weapon box %v, %.0f%% of the foreground", v.Family, v.Ready.WeaponBox, v.Ready.WeaponSharePct)
			if v.StrikeSize != nil && v.Sweep != nil {
				fmt.Printf("; strike at %.0f%% of ready size, sweeps %.0f%% of the frame", *v.StrikeSize*100, *v.Sweep*100)
			}
			fmt.Println()
		}
		// A blade has no barrel to line up, so its aim numbers mean nothing.
		if f.WeaponAim != nil && (f.ViewFraming == nil || f.ViewFraming.Family != "melee") {
			a := f.WeaponAim
			fmt.Printf("  fps aim: yaw %+.1f°  pitch %+.1f°  err %.1f° (max %.1f°)  roll %+.1f° (max %.1f°)\n",
				a.MeanAimYawDeg, a.MeanAimPitchDeg, a.MeanAimErrorDeg, a.MaxAimErrorDeg, a.MeanRollDeg, a.MaxAbsRollDeg)
		}
		if f.MeshCoverage != nil {
			m := f.MeshCoverage
			occ := "clear"
			if m.CenterConeOccludedFrames > 0 {
				occ = fmt.Sprintf("OCCLUDED %d/%d (%s)", m.CenterConeOccludedFrames, f.Frames, m.CenterConeOccluder)
			}
			fmt.Printf("  fps mesh: coverage mean %.1f%% / max %.1f%% (weapon %.1f%%)  reticle %s  mesh min %.1fcm (%s)\n",
				m.MeanScreenCoveragePct, m.MaxScreenCoveragePct, m.MaxWeaponCoveragePct, occ, m.MeshMinClearanceM*100, m.MeshMinClearancePart)
		}
		for _, iss := range f.Issues {
			fmt.Printf("  fps %s: %s\n", iss.Severity, iss.Message)
		}
	}
	if o.Out != "" {
		fmt.Printf("  wrote %s (%d bytes", o.Out, o.Bytes)
		if o.SkeletonOnly {
			fmt.Printf(", skeleton-only %s", o.Rig)
		}
		if len(o.Clips) > 1 {
			fmt.Printf(", %d clips", len(o.Clips))
		} else if o.Clip != nil {
			fmt.Printf(", clip %q %ss, %d tracks", o.Clip.Name, fmtNum(o.Clip.Duration), o.Clip.Tracks)
		}
		fmt.Println(")")
	}
	if o.MarksOut != "" {
		fmt.Printf("  wrote %s\n", o.MarksOut)
	}
	if o.SpecOut != "" && o.SpecOut != o.SpecPath {
		fmt.Printf("  wrote %s\n", o.SpecOut)
	}
}

type motionBoneError struct {
	MeanMm    float64 `json:"meanMm"`
	MaxMm     float64 `json:"maxMm"`
	WorstTime float64 `json:"worstTime"`
}

type motionControlDiff struct {
	Control     string  `json:"control"`
	Unit        string  `json:"unit"`
	RMS         float64 `json:"rms"`
	Max         float64 `json:"max"`
	WorstTime   float64 `json:"worstTime"`
	RefAtWorst  float64 `json:"refAtWorst"`
	SpecAtWorst float64 `json:"specAtWorst"`
}

type motionWorstFrame struct {
	Time    float64            `json:"time"`
	MaxMm   float64            `json:"maxMm"`
	Bone    string             `json:"bone"`
	BonesMm map[string]float64 `json:"bonesMm"`
}

type motionComparison struct {
	FPS             float64                    `json:"fps"`
	Duration        float64                    `json:"duration"`
	Frames          int                        `json:"frames"`
	MeanErrorMm     float64                    `json:"meanErrorMm"`
	MaxErrorMm      float64                    `json:"maxErrorMm"`
	MaxErrorBone    string                     `json:"maxErrorBone"`
	MaxErrorTime    float64                    `json:"maxErrorTime"`
	PerBone         map[string]motionBoneError `json:"perBone"`
	WorstFrames     []motionWorstFrame         `json:"worstFrames"`
	TopControlDiffs []motionControlDiff        `json:"topControlDiffs"`
	Report          motionReport               `json:"report"`
}

type motionExtractOutput struct {
	OK             bool     `json:"ok"`
	GLBPath        string   `json:"glbPath"`
	Out            string   `json:"out,omitempty"`
	SourceClip     string   `json:"sourceClip"`
	AvailableClips []string `json:"availableClips,omitempty"`
	Retargeted     bool     `json:"retargeted"`
	MappingSummary string   `json:"mappingSummary"`
	Stats          struct {
		SampledFrames int `json:"sampledFrames"`
		ActiveTracks  int `json:"activeTracks"`
		DroppedTracks int `json:"droppedTracks"`
		TotalKeys     int `json:"totalKeys"`
	} `json:"stats"`
	Comparison motionComparison `json:"comparison"`
	Spec       json.RawMessage  `json:"spec"`
}

type motionCompareOutput struct {
	OK             bool             `json:"ok"`
	SpecPath       string           `json:"specPath,omitempty"`
	RefPath        string           `json:"refPath"`
	SourceClip     string           `json:"sourceClip"`
	AvailableClips []string         `json:"availableClips,omitempty"`
	Retargeted     bool             `json:"retargeted"`
	MappingSummary string           `json:"mappingSummary"`
	Comparison     motionComparison `json:"comparison"`
}

func printMotionExtract(o motionExtractOutput) {
	status := "OK"
	if !o.OK {
		status = "FAIL"
	}
	fmt.Printf("%s  extracted %q (%s) -> %d active tracks, %d keys (from %d frames)\n",
		status, o.SourceClip, o.MappingSummary, o.Stats.ActiveTracks, o.Stats.TotalKeys, o.Stats.SampledFrames)
	if o.Out != "" {
		fmt.Printf("  wrote %s\n", o.Out)
	}
	printMotionComparison(o.SourceClip, o.MappingSummary, o.Comparison)
}

func printMotionComparison(sourceClip, mapping string, c motionComparison) {
	fmt.Printf("Compare vs %q (%s)  %ss @ %s fps, %d frames\n", sourceClip, mapping, fmtNum(c.Duration), fmtNum(c.FPS), c.Frames)
	fmt.Printf("  end-effector drift: mean %smm, max %smm (%s at t=%ss)\n",
		fmtNum(c.MeanErrorMm), fmtNum(c.MaxErrorMm), c.MaxErrorBone, fmtNum(c.MaxErrorTime))
	if len(c.WorstFrames) > 0 {
		parts := make([]string, 0, len(c.WorstFrames))
		for _, w := range c.WorstFrames {
			parts = append(parts, fmt.Sprintf("t=%ss (%s %smm)", fmtNum(w.Time), w.Bone, fmtNum(w.MaxMm)))
		}
		fmt.Printf("  worst frames: %s\n", strings.Join(parts, ", "))
	}
	for i, d := range c.TopControlDiffs {
		if i >= 5 {
			break
		}
		fmt.Printf("  control diff: %-18s rms %s%s, max %s%s at t=%ss (ref %s vs spec %s)\n",
			d.Control, fmtNum(d.RMS), d.Unit, fmtNum(d.Max), d.Unit, fmtNum(d.WorstTime), fmtNum(d.RefAtWorst), fmtNum(d.SpecAtWorst))
	}
	if len(c.Report.Clamps) > 0 {
		fmt.Printf("  clamps: %d control(s) clamped to anatomical limits\n", len(c.Report.Clamps))
	}
	if len(c.Report.Collisions) > 0 {
		fmt.Printf("  overlaps: %d body overlap(s) detected\n", len(c.Report.Collisions))
	}
}

func printMotionAuditGlb(out map[string]any) {
	status := strings.ToUpper(fmt.Sprint(out["status"]))
	if status == "" || status == "<NIL>" {
		status = "OK"
	}
	targetRig := fmt.Sprint(out["targetRig"])
	fmt.Printf("%s  audit-glb (target %s)\n", status, targetRig)
	if j, ok := out["joints"].(map[string]any); ok {
		fmt.Printf("  joints: %.0f/%.0f matched (%.0f exact names, %.0f extra)\n",
			j["matchedCount"], j["expectedCount"], j["exactNameCount"], j["extraJointCount"])
	}
	if a, ok := out["armature"].(map[string]any); ok {
		fmt.Printf("  armature: root=%v scale=%v rot=%.1fdeg hipsY=%vm facingZ=%v\n",
			a["rootBoneName"], a["rootScale"], a["rootRotationDeg"], a["hipsRestY"], a["facingDotZ"])
	}
	if r, ok := out["restPose"].(map[string]any); ok {
		dirJoint := ""
		if s, ok := r["worstDirectionJoint"].(string); ok && s != "" {
			dirJoint = " (" + s + ")"
		}
		quatJoint := ""
		if s, ok := r["worstQuatJoint"].(string); ok && s != "" {
			quatJoint = " (" + s + ")"
		}
		fmt.Printf("  rest pose: max dir delta %.1fdeg%s · max quat delta %.1fdeg%s\n",
			r["maxDirectionDeltaDeg"], dirJoint, r["maxQuatDeltaDeg"], quatJoint)
	}
	if cr, ok := out["creature"].(map[string]any); ok {
		zStr := "n/a"
		if zm, ok := cr["originZMidM"].(float64); ok {
			zStr = fmt.Sprintf("%.1fmm", zm*1000.0)
		}
		fmt.Printf("  creature: family=%v footStyle=%v scaleS=%vm originZMid=%s\n",
			cr["family"], cr["footStyle"], cr["bodyScaleM"], zStr)
	}
	if clips, ok := out["clips"].([]any); ok {
		for _, ci := range clips {
			c, ok := ci.(map[string]any)
			if !ok {
				continue
			}
			loopStr := ""
			if checked, _ := c["loopChecked"].(bool); checked {
				loopStr = fmt.Sprintf(" · loop %vdeg/%vcm", c["loopMaxJointDeltaDeg"], c["loopHipsJumpCm"])
			}
			fmt.Printf("  clip %-24q %.2fs (%v tracks) · hipsY=[%v,%v]m drift=%vm · minFootY=%vm · maxSpike=%vdeg%s\n",
				c["name"], c["duration"], c["trackCount"], c["hipsMinY"], c["hipsMaxY"],
				c["hipsHorizontalDriftM"], c["minFootY"], c["maxFrameSpikeDeg"], loopStr)
			if hm, ok := c["humanoid"].(map[string]any); ok {
				footMap, _ := hm["foot"].(map[string]any)
				lcMap, _ := hm["loopContinuity"].(map[string]any)
				smMap, _ := hm["smoothness"].(map[string]any)
				parts := []string{}
				if footMap != nil {
					parts = append(parts, fmt.Sprintf("foot[%v]=%vmm(%v.%v) slide=%vmm/s@%vm/s",
						footMap["measurementSource"], footMap["minFootYMm"],
						footMap["worstPenetrationSide"], footMap["worstPenetrationZone"],
						footMap["maxFootSlideMmPerSec"], footMap["travelSpeedMps"]))
				}
				if lcMap != nil {
					if chk, _ := lcMap["checked"].(bool); chk {
						parts = append(parts, fmt.Sprintf("C1-cliff=%vm/s(%v)", lcMap["maxVelocityCliffMps"], lcMap["worstVelocityJoint"]))
					}
				}
				if smMap != nil {
					parts = append(parts, fmt.Sprintf("jerk=%v hf=%v rev=%vdeg",
						smMap["maxLogDimensionlessJerk"], smMap["maxHighFreqEnergyRatio"], smMap["maxReversalDeg"]))
				}
				if len(parts) > 0 {
					fmt.Printf("       humanoid: %s\n", strings.Join(parts, " · "))
				}
			}
			if propsList, ok := c["props"].([]any); ok && len(propsList) > 0 {
				for _, pi := range propsList {
					pm, ok := pi.(map[string]any)
					if !ok {
						continue
					}
					segs := []string{fmt.Sprintf("%v(%v,%v)", pm["id"], pm["side"], pm["role"])}
					if v, ok := pm["worstFaceAngleDeg"].(float64); ok {
						segs = append(segs, fmt.Sprintf("faceErr=%.1fdeg", v))
					}
					if v, ok := pm["worstImpactShaftPitchDeg"].(float64); ok {
						segs = append(segs, fmt.Sprintf("shaftPitch=%.1fdeg", v))
					}
					if v, ok := pm["holdAimAngleDeg"].(float64); ok {
						segs = append(segs, fmt.Sprintf("aimErr=%.1fdeg", v))
					}
					if v, ok := pm["maxStationClipMm"].(float64); ok && v > 0 {
						segs = append(segs, fmt.Sprintf("stationClip=%.1fmm(%v)", v, pm["worstStationClipProxy"]))
					}
					if v, ok := pm["minHeadClearanceCm"].(float64); ok {
						segs = append(segs, fmt.Sprintf("headClr=%.1fcm", v))
					}
					fmt.Printf("           prop: %s\n", strings.Join(segs, " · "))
				}
			}
			if cc, ok := c["creature"].(map[string]any); ok {
				fsMap, _ := cc["footSlide"].(map[string]any)
				penMap, _ := cc["penetration"].(map[string]any)
				jpMap, _ := cc["jitterPops"].(map[string]any)
				swMap, _ := cc["stanceSweep"].(map[string]any)
				ikMap, _ := cc["ikBend"].(map[string]any)
				stMap, _ := cc["stretch"].(map[string]any)
				parts := []string{}
				if fsMap != nil {
					parts = append(parts, fmt.Sprintf("slide=%v%%S@%vm/s[%v]", fsMap["slideMaxPctS"], cc["slideFreeSpeedMps"], fsMap["status"]))
				}
				if penMap != nil {
					vStr := "n/a"
					if vp, ok := penMap["vertsMaxPctS"].(float64); ok {
						vStr = fmt.Sprintf("%v%%S", vp)
					}
					parts = append(parts, fmt.Sprintf("pen=j:%v%%S/v:%s[%v]", penMap["jointsMaxPctS"], vStr, penMap["status"]))
				}
				if jpMap != nil {
					parts = append(parts, fmt.Sprintf("jit=%v%%S pop=%v@%vHz[%v]", jpMap["jitterMaxPctS"], jpMap["popAngAcc"], jpMap["sampleHz"], jpMap["status"]))
				}
				if swMap != nil {
					parts = append(parts, fmt.Sprintf("sweep=%v[%v]", swMap["backwardRatio"], swMap["status"]))
				}
				if ikMap != nil {
					parts = append(parts, fmt.Sprintf("ik=%v", ikMap["status"]))
				}
				if stMap != nil {
					parts = append(parts, fmt.Sprintf("stretch15=%v%%[%v]", stMap["stretch15Pct"], stMap["status"]))
				}
				if len(parts) > 0 {
					fmt.Printf("    creature: %s\n", strings.Join(parts, " · "))
				}
			}
		}
	}
	if issues, ok := out["issues"].([]any); ok && len(issues) > 0 {
		for _, ii := range issues {
			iss, ok := ii.(map[string]any)
			if !ok {
				continue
			}
			prefix := strings.ToUpper(fmt.Sprint(iss["severity"]))
			clipTag := ""
			if cn, ok := iss["clip"].(string); ok && cn != "" {
				clipTag = " [" + cn + "]"
			}
			fmt.Printf("  %s%s (%v): %v\n", prefix, clipTag, iss["code"], iss["message"])
		}
	}
}
