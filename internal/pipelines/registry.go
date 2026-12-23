package pipelines

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/jobs"
	"github.com/FuzzySlipper/asset-studio/internal/pipeline"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/clothdrape"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/facelandmarks"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/proxyfit"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/skinbase"
	"github.com/FuzzySlipper/asset-studio/internal/pipelines/sprite"
	"github.com/FuzzySlipper/asset-studio/internal/providers/comfy"
	"github.com/FuzzySlipper/asset-studio/internal/wardrobe"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// Runner coordinates executing canonical pipeline.Manifest stages via the shared jobs.Scheduler.
type Runner struct {
	RepoRoot  string
	Scheduler *jobs.Scheduler
}

// NewRunner creates a unified stage runner bound to repoRoot and sched.
func NewRunner(repoRoot string, sched *jobs.Scheduler) *Runner {
	return &Runner{RepoRoot: repoRoot, Scheduler: sched}
}

// RunStageRequest configures a stage execution.
type RunStageRequest struct {
	Project   string         `json:"project"`
	AssetDir  string         `json:"assetDir"`
	StageID   string         `json:"stageId"`
	Args      map[string]any `json:"args,omitempty"`
	ExtraArgs []string       `json:"extraArgs,omitempty"`
}

// SubmitStage validates stageID and submits an async job that executes the stage and refreshes pipeline.json.
func (r *Runner) SubmitStage(req RunStageRequest) (jobs.JobRecord, error) {
	def, ok := pipeline.StageByID(req.StageID)
	if !ok {
		return jobs.JobRecord{}, fmt.Errorf("unknown pipeline stage %q", req.StageID)
	}
	absAsset, err := filepath.Abs(req.AssetDir)
	if err != nil {
		return jobs.JobRecord{}, err
	}
	assetID := filepath.Base(absAsset)
	logDir := filepath.Join(absAsset, "runs")

	onDone := func(rec jobs.JobRecord) {
		m, adoptErr := pipeline.Adopt(absAsset)
		if adoptErr != nil {
			return
		}
		if st := m.Stages[req.StageID]; st != nil {
			st.StartedAt = rec.StartedAt
			st.FinishedAt = rec.FinishedAt
			st.DurationS = rec.DurationS
			st.LogPath = rec.LogPath
			st.Host = rec.Host
			st.Command = rec.Command
			if rec.Metrics != nil {
				st.Metrics = rec.Metrics
			}
			switch rec.Status {
			case jobs.StatusDone:
				st.Status = pipeline.StatusDone
				st.Error = ""
				st.InputHash = pipeline.ComputeStageInputHash(m, req.StageID)
			case jobs.StatusCanceled:
				st.Status = pipeline.StatusWarn
				st.Error = "canceled"
			default:
				st.Status = pipeline.StatusFailed
				st.Error = rec.Error
			}
			st.History = append(st.History, pipeline.RunRecord{
				RunID:      rec.ID,
				StartedAt:  rec.StartedAt,
				FinishedAt: rec.FinishedAt,
				DurationS:  rec.DurationS,
				Status:     st.Status,
				Host:       rec.Host,
				Command:    rec.Command,
				LogPath:    rec.LogPath,
				Metrics:    rec.Metrics,
				Error:      rec.Error,
			})
		}
		pipeline.RefreshStaleness(absAsset, m)
		_ = pipeline.Save(absAsset, m)
	}

	switch req.StageID {
	case "reference":
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "gpu-lab",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				comfyURL := resolveComfyURL(req.Args)
				prompt, seed := loadConceptPromptSeed(absAsset, req.Args)
				frontGuide := filepath.Join(absAsset, "orbit", "guide", "front_shaded.png")
				if _, err := os.Stat(frontGuide); err != nil {
					return nil, fmt.Errorf("reference stage requires %s (run orbit-guide first): %w", frontGuide, err)
				}
				client := comfy.NewClient(comfyURL)
				emit.Progress(0.15, "uploading front proxy guide to ComfyUI "+comfyURL)
				initName, err := client.UploadImage(ctx, frontGuide, 3)
				if err != nil {
					return nil, err
				}
				opts := comfy.DefaultConceptEditOptions(prompt, seed)
				graph := comfy.BuildConceptEditGraph(initName, opts)
				outPath := filepath.Join(absAsset, "source.png")
				emit.Progress(0.4, fmt.Sprintf("painting pose-locked concept (seed=%d) via %s", seed, opts.UNet))
				if _, err := client.RunGraph(ctx, graph, outPath); err != nil {
					return nil, err
				}
				emit.Progress(1.0, "saved "+outPath)
				return map[string]any{"source": "source.png", "seed": seed, "comfyUrl": comfyURL}, nil
			},
			OnComplete: onDone,
		})

	case "orbit-bank":
		backend, nb3Opts := parseOrbitBankBackend(req.Args, req.ExtraArgs)
		if backend == "nb3-clay" {
			return r.Scheduler.SubmitFunc(jobs.FuncSpec{
				Project: req.Project,
				AssetID: assetID,
				Stage:   req.StageID,
				Label:   def.Label + " (NB3 Clay-Grid)",
				Host:    "local",
				LogDir:  logDir,
				Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
					return r.runNB3ClayOrbitBank(ctx, emit, absAsset, nb3Opts)
				},
				OnComplete: onDone,
			})
		}
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "gpu-lab",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				comfyURL := resolveComfyURL(req.Args)
				prompt, seed := loadConceptPromptSeed(absAsset, req.Args)
				srcImg := filepath.Join(absAsset, "source.png")
				depthMp4 := filepath.Join(absAsset, "orbit", "guide", "guide_depth.mp4")
				guideJSONPath := filepath.Join(absAsset, "orbit", "guide", "guide.json")
				for _, p := range []string{srcImg, depthMp4, guideJSONPath} {
					if _, err := os.Stat(p); err != nil {
						return nil, fmt.Errorf("orbit-bank missing prerequisite %s: %w", p, err)
					}
				}
				client := comfy.NewClient(comfyURL)
				emit.Progress(0.1, "uploading source concept & depth guide video to ComfyUI")
				refName, err := client.UploadImage(ctx, srcImg, 3)
				if err != nil {
					return nil, err
				}
				vidName, err := client.UploadImage(ctx, depthMp4, 3)
				if err != nil {
					return nil, err
				}

				opts := comfy.DefaultH3OrbitOptions(prompt, seed)
				if strings.EqualFold(stringArg(req.Args, "mode", ""), "slow") {
					opts.FastLoRA = ""
					opts.Steps = 20
					opts.CFG = 4.0
					opts.ControlStrength = 0.94
				}
				if sz, ok := req.Args["size"].(float64); ok && sz >= 512 {
					opts.Width = int(sz)
					opts.Height = int(sz)
				}
				graph := comfy.BuildH3OrbitGraph(refName, vidName, opts)
				bankDir := filepath.Join(absAsset, "orbit", "bank")
				rawDir := filepath.Join(bankDir, "raw")
				viewsDir := filepath.Join(bankDir, "views")
				emit.Progress(0.3, fmt.Sprintf("running MiniMax H3 REF2VA orbit (%dx%d, %d frames, %d steps)", opts.Width, opts.Height, opts.Length, opts.Steps))
				rawPaths, err := client.RunGraphAll(ctx, graph, rawDir, "r", 24)
				if err != nil {
					return nil, err
				}
				emit.Progress(0.85, fmt.Sprintf("cutting out %d orbit views via native Go FloodCutout", len(rawPaths)))
				saved := make([]string, 0, len(rawPaths))
				for i, rp := range rawPaths {
					im, rErr := imgops.ReadPNG(rp)
					if rErr != nil {
						return nil, rErr
					}
					cut := imgops.Despeckle(imgops.FloodCutout(im, 18), 2)
					vp := filepath.Join(viewsDir, fmt.Sprintf("v_%03d.png", i))
					if wErr := imgops.WritePNG(vp, cut); wErr != nil {
						return nil, wErr
					}
					saved = append(saved, vp)
				}

				// Match saved frames back to guide.json cameras (stride = SelectEveryNth)
				rawGuide, err := os.ReadFile(guideJSONPath)
				if err != nil {
					return nil, err
				}
				var guideDoc struct {
					Cameras []struct {
						Frame  int     `json:"frame"`
						YawDeg float64 `json:"yaw_deg"`
					} `json:"cameras"`
				}
				if err := json.Unmarshal(rawGuide, &guideDoc); err != nil {
					return nil, err
				}
				type bankView struct {
					Frame  int     `json:"frame"`
					YawDeg float64 `json:"yaw_deg"`
					File   string  `json:"file"`
				}
				var views []bankView
				var previewImgs []image.Image
				for i, p := range saved {
					fi := i * opts.SelectEveryNth
					yaw := float64(fi) * 5.0
					if fi < len(guideDoc.Cameras) {
						yaw = guideDoc.Cameras[fi].YawDeg
					}
					views = append(views, bankView{
						Frame:  fi,
						YawDeg: yaw,
						File:   "views/" + filepath.Base(p),
					})
					if i%3 == 0 && len(previewImgs) < 8 {
						if im, rErr := imgops.ReadPNG(p); rErr == nil {
							previewImgs = append(previewImgs, im)
						}
					}
				}
				if len(previewImgs) > 0 {
					sheet := imgops.ContactSheet(previewImgs, 8, 256, 256, 4)
					_ = imgops.WritePNG(filepath.Join(bankDir, "contact_sheet.png"), sheet)
				}
				manifestBytes, _ := json.MarshalIndent(map[string]any{
					"schema":  "asset-studio/orbit-bank/1",
					"seed":    seed,
					"stride":  opts.SelectEveryNth,
					"views":   views,
					"comfyUrl": comfyURL,
				}, "", "  ")
				if err := os.WriteFile(filepath.Join(bankDir, "manifest.json"), append(manifestBytes, '\n'), 0o644); err != nil {
					return nil, err
				}
				// Generate fast silhouette-overlay + magenta cutout audit sheet (< 1s)
				auditScript := filepath.Join(r.RepoRoot, "workers", "py", "vdtm_math", "audit_sheets.py")
				auditCmd := exec.CommandContext(ctx, "python3", auditScript, "orbit-audit", "--asset-dir", absAsset)
				auditMetrics := map[string]any{"views": len(views), "seed": seed}
				if outBytes, aErr := auditCmd.Output(); aErr == nil {
					var parsed map[string]any
					if json.Unmarshal(outBytes, &parsed) == nil {
						if fp, ok := parsed["face_px"]; ok {
							auditMetrics["face_px"] = fp
						}
					}
				}
				emit.Progress(1.0, fmt.Sprintf("saved %d cutout orbit views + align/cutout audit sheet", len(views)))
				return auditMetrics, nil
			},
			OnComplete: onDone,
		})

	case "proxy-fit":
		cfg := proxyfit.Config{RepoRoot: r.RepoRoot, AssetDir: absAsset, Options: proxyfit.DefaultOptions()}
		if b, ok := req.Args["apply"].(bool); ok {
			cfg.Apply = b
		}
		if v, ok := req.Args["reg"].(float64); ok && v >= 0 {
			cfg.Options.Reg = v
		}
		for i := 0; i < len(req.ExtraArgs); i++ {
			switch arg := req.ExtraArgs[i]; {
			case arg == "--apply":
				cfg.Apply = true
			case arg == "--reg" && i+1 < len(req.ExtraArgs):
				v, err := strconv.ParseFloat(req.ExtraArgs[i+1], 64)
				if err != nil || v < 0 {
					return jobs.JobRecord{}, fmt.Errorf("proxy-fit: --reg needs a non-negative number, got %q", req.ExtraArgs[i+1])
				}
				cfg.Options.Reg = v
				i++
			default:
				return jobs.JobRecord{}, fmt.Errorf("proxy-fit: unknown argument %q (expected --apply, --reg N)", arg)
			}
		}
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "local",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				return proxyfit.Run(ctx, cfg, emit.Progress)
			},
			OnComplete: onDone,
		})

	case "face-landmarks":
		cfg := facelandmarks.Config{AssetDir: absAsset, ComfyURL: resolveComfyURL(req.Args)}
		for i := 0; i < len(req.ExtraArgs); i++ {
			arg := req.ExtraArgs[i]
			if i+1 >= len(req.ExtraArgs) {
				return jobs.JobRecord{}, fmt.Errorf("face-landmarks: %s needs a value (expected --crop x0,y0,x1,y1, --threshold N, --comfy-url URL)", arg)
			}
			val := req.ExtraArgs[i+1]
			i++
			switch arg {
			case "--crop":
				parts := strings.Split(val, ",")
				if len(parts) != 4 {
					return jobs.JobRecord{}, fmt.Errorf("face-landmarks: --crop needs x0,y0,x1,y1, got %q", val)
				}
				for k, p := range parts {
					n, err := strconv.Atoi(strings.TrimSpace(p))
					if err != nil {
						return jobs.JobRecord{}, fmt.Errorf("face-landmarks: --crop needs whole numbers, got %q", val)
					}
					cfg.Crop[k] = n
				}
			case "--threshold":
				v, err := strconv.ParseFloat(val, 64)
				if err != nil || v <= 0 || v >= 1 {
					return jobs.JobRecord{}, fmt.Errorf("face-landmarks: --threshold needs a number between 0 and 1, got %q", val)
				}
				cfg.Threshold = v
			case "--comfy-url":
				cfg.ComfyURL = val
			default:
				return jobs.JobRecord{}, fmt.Errorf("face-landmarks: unknown argument %q (expected --crop x0,y0,x1,y1, --threshold N, --comfy-url URL)", arg)
			}
		}
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "gpu-lab",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				return facelandmarks.Run(ctx, cfg, emit.Progress)
			},
			OnComplete: onDone,
		})

	case "cloth-drape":
		cfg := clothdrape.Config{
			RepoRoot: r.RepoRoot,
			AssetDir: absAsset,
			Fabric:   "linen",
			Steps:    120,
			Iters:    12,
			Damping:  2.0,
		}
		for i := 0; i < len(req.ExtraArgs); i++ {
			arg := req.ExtraArgs[i]
			switch arg {
			case "--no-collider":
				cfg.NoCollider = true
				continue
			case "--no-proof":
				cfg.NoProof = true
				continue
			}
			if i+1 >= len(req.ExtraArgs) {
				return jobs.JobRecord{}, fmt.Errorf("cloth-drape: %s needs a value (expected --fabric tailored|linen|cotton|wool|leather|silk, --steps N, --iters N, --damping F, --strain-damping F, --bodice-spring F, --bodice-feather F, --no-collider, --no-proof)", arg)
			}
			val := req.ExtraArgs[i+1]
			i++
			switch arg {
			case "--fabric":
				if !clothdrape.ValidFabric(val) {
					return jobs.JobRecord{}, fmt.Errorf("cloth-drape: unknown fabric %q (expected tailored, linen, cotton, wool, leather or silk)", val)
				}
				cfg.Fabric = val
			case "--steps":
				n, err := strconv.Atoi(val)
				if err != nil || n <= 0 {
					return jobs.JobRecord{}, fmt.Errorf("cloth-drape: --steps needs a positive integer, got %q", val)
				}
				cfg.Steps = n
			case "--iters":
				n, err := strconv.Atoi(val)
				if err != nil || n <= 0 {
					return jobs.JobRecord{}, fmt.Errorf("cloth-drape: --iters needs a positive integer, got %q", val)
				}
				cfg.Iters = n
			case "--damping":
				f, err := strconv.ParseFloat(val, 64)
				if err != nil || f < 0 {
					return jobs.JobRecord{}, fmt.Errorf("cloth-drape: --damping needs a non-negative number, got %q", val)
				}
				cfg.Damping = f
			case "--strain-damping":
				f, err := strconv.ParseFloat(val, 64)
				if err != nil || f < 0 {
					return jobs.JobRecord{}, fmt.Errorf("cloth-drape: --strain-damping needs a non-negative number, got %q", val)
				}
				cfg.StrainDamping = &f
			case "--bodice-spring":
				f, err := strconv.ParseFloat(val, 64)
				if err != nil || f < 0 {
					return jobs.JobRecord{}, fmt.Errorf("cloth-drape: --bodice-spring needs a non-negative number, got %q", val)
				}
				cfg.BodiceSpring = &f
			case "--bodice-feather":
				f, err := strconv.ParseFloat(val, 64)
				if err != nil || f <= 0 || f > 1 {
					return jobs.JobRecord{}, fmt.Errorf("cloth-drape: --bodice-feather needs a number in (0, 1], got %q", val)
				}
				cfg.BodiceFeather = f
			default:
				return jobs.JobRecord{}, fmt.Errorf("cloth-drape: unknown argument %q (expected --fabric, --steps, --iters, --damping, --strain-damping, --bodice-spring, --bodice-feather, --no-collider, --no-proof)", arg)
			}
		}
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "local",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				return clothdrape.Run(ctx, cfg, emit.Progress)
			},
			OnComplete: onDone,
		})

	case "skin-base":
		cfg := skinbase.Config{RepoRoot: r.RepoRoot, AssetDir: absAsset, Seed: 1}
		for i := 0; i < len(req.ExtraArgs); i++ {
			arg := req.ExtraArgs[i]
			if i+1 >= len(req.ExtraArgs) {
				return jobs.JobRecord{}, fmt.Errorf("skin-base: %s needs a value (expected --seed N, --size N, --underwear briefs|briefs+top|none, --tone art|style, --lines FILE|none, --style FILE, --lift-lines FILE)", arg)
			}
			val := req.ExtraArgs[i+1]
			i++
			switch arg {
			case "--seed", "--size":
				n, err := strconv.Atoi(val)
				if err != nil || n < 0 {
					return jobs.JobRecord{}, fmt.Errorf("skin-base: %s needs a whole number, got %q", arg, val)
				}
				if arg == "--seed" {
					cfg.Seed = n
				} else {
					cfg.Size = n
				}
			case "--underwear":
				if !skinbase.ValidUnderwear(val) {
					return jobs.JobRecord{}, fmt.Errorf("skin-base: unknown underwear %q (expected briefs, briefs+top or none)", val)
				}
				cfg.Underwear = val
			case "--tone":
				if !skinbase.ValidTone(val) {
					return jobs.JobRecord{}, fmt.Errorf("skin-base: unknown tone source %q (expected art or style)", val)
				}
				cfg.Tone = val
			case "--lines":
				cfg.Lines = val
			case "--style":
				cfg.Style = val
			case "--lift-lines":
				cfg.LiftLines = val
			default:
				return jobs.JobRecord{}, fmt.Errorf("skin-base: unknown argument %q (expected --seed N, --size N, --underwear briefs|briefs+top|none, --tone art|style, --lines FILE|none, --style FILE, --lift-lines FILE)", arg)
			}
		}
		// File arguments are resolved here, against the caller's directory, not the worker's.
		for _, f := range []*string{&cfg.Lines, &cfg.Style, &cfg.LiftLines} {
			if *f != "" && *f != "none" {
				abs, err := filepath.Abs(*f)
				if err != nil {
					return jobs.JobRecord{}, err
				}
				*f = abs
			}
		}
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "local",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				return skinbase.Run(ctx, cfg, emit.Progress)
			},
			OnComplete: onDone,
		})

	case "parahuman-proxy":
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "local",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				emit.Progress(0.1, "starting warm Node compute worker")
				w := nodeworker.New(r.RepoRoot)
				defer func() { _ = w.Close() }()

				preset := stringArg(req.Args, "preset", "mpfb-wayfarer")
				quality := stringArg(req.Args, "quality", "medium")
				clothQuality := stringArg(req.Args, "clothQuality", "")
				surface := stringArg(req.Args, "surface", "styled")
				pose := stringArg(req.Args, "pose", "portrait")
				var customParams map[string]any
				var nedoDrape any
				var customPose any = pose
				var mittenHands bool
				var bakeHelmet bool
				var bakeHat bool
				var bakeHair bool
				var extraOverlayDirs []string
				gender := stringArg(req.Args, "gender", "")
				var allowGenderGradient bool
				wig := stringArg(req.Args, "wig", "")
				if rawCfg, readErr := os.ReadFile(filepath.Join(absAsset, "parahuman.json")); readErr == nil {
					var cfg map[string]any
					if json.Unmarshal(rawCfg, &cfg) == nil {
						if s, ok := cfg["preset"].(string); ok && s != "" && req.Args["preset"] == nil {
							preset = s
						}
						if s, ok := cfg["gender"].(string); ok && s != "" && gender == "" {
							gender = s
						}
						if ag, ok := cfg["allowGenderGradient"].(bool); ok {
							allowGenderGradient = ag
						}
						if bh, ok := cfg["bakeHelmet"].(bool); ok {
							bakeHelmet = bh
						}
						if bht, ok := cfg["bakeHat"].(bool); ok {
							bakeHat = bht
						}
						if bhr, ok := cfg["bakeHair"].(bool); ok {
							bakeHair = bhr
						}
						if s, ok := cfg["quality"].(string); ok && s != "" && req.Args["quality"] == nil {
							quality = s
						}
						if s, ok := cfg["clothQuality"].(string); ok && s != "" && req.Args["clothQuality"] == nil {
							clothQuality = s
						}
						if s, ok := cfg["surface"].(string); ok && s != "" && req.Args["surface"] == nil {
							surface = s
						}
						if p, ok := cfg["pose"]; ok && p != nil && req.Args["pose"] == nil {
							customPose = p
						}
						nedoDrape = cfg["nedoDrape"]
						if pm, ok := cfg["params"].(map[string]any); ok {
							customParams = pm
						}
						if mh, ok := cfg["mittenHands"].(bool); ok {
							mittenHands = mh
						}
						if wStr, ok := cfg["wig"].(string); ok && wStr != "" && wig == "" {
							wig = wStr
						}
					}
				}
				for i := 0; i < len(req.ExtraArgs); i++ {
					switch req.ExtraArgs[i] {
					case "--quality":
						if i+1 < len(req.ExtraArgs) {
							quality = req.ExtraArgs[i+1]
							i++
						}
					case "--cloth-quality":
						if i+1 < len(req.ExtraArgs) {
							clothQuality = req.ExtraArgs[i+1]
							i++
						}
					case "--gender":
						if i+1 < len(req.ExtraArgs) {
							gender = req.ExtraArgs[i+1]
							i++
						}
					case "--bake-helmet":
						bakeHelmet = true
					case "--bake-hat":
						bakeHat = true
					case "--bake-hair":
						bakeHair = true
					case "--overlay-dir":
						if i+1 < len(req.ExtraArgs) {
							extraOverlayDirs = append(extraOverlayDirs, req.ExtraArgs[i+1])
							i++
						}
					}
				}
				outGLB := filepath.Join(absAsset, "orbit", "vdtm", "proxy.glb")
				outParts := filepath.Join(absAsset, "orbit", "vdtm", "parametric_parts.json")

				effClothQ := clothQuality
				if effClothQ == "" {
					effClothQ = quality
				}
				emit.Progress(0.35, fmt.Sprintf("exporting MPFB2 preset=%s quality=%s clothQuality=%s -> %s", preset, quality, effClothQ, outGLB))
				rpcParams := map[string]any{
					"assetDir":    absAsset,
					"nedoDrape":   nedoDrape,
					"preset":      preset,
					"quality":     quality,
					"surface":     surface,
					"pose":        customPose,
					"mittenHands": mittenHands,
					"out":         outGLB,
					"partsOut":    outParts,
				}
				if clothQuality != "" {
					rpcParams["clothQuality"] = clothQuality
				}
				if gender != "" {
					rpcParams["gender"] = gender
				}
				if allowGenderGradient {
					rpcParams["allowGenderGradient"] = true
				}
				if !bakeHair {
					// Hold hair off the texturing proxy by default so forehead, temples, ears and
					// jawline bake 100% cleanly without bangs shadows; attach sculpted wig post-bake.
					if customParams == nil {
						customParams = map[string]any{}
					}
					if curHair, _ := customParams["style.hairStyle"].(string); curHair != "bald" {
						emit.Progress(0.32, "holding hair off proxy during texturing (keeps forehead/temples unobstructed)")
					}
					customParams["style.hairStyle"] = "bald"
					wig = ""
				}
				if wig != "" {
					rpcParams["wig"] = wig
				}
				if customParams != nil {
					rpcParams["params"] = customParams
				}
				var out map[string]any
				err := w.Call(ctx, "parahuman.export_vdtm", rpcParams, &out)
				if err != nil {
					return nil, err
				}
				if wSlots, wErr := wardrobe.ReadAssetWardrobe(absAsset); wErr != nil {
					return nil, wErr
				} else if len(wSlots) > 0 {
					if hid, hasHelmet := wSlots["helmet"]; hasHelmet && !bakeHelmet {
						emit.Progress(0.80, fmt.Sprintf("holding helmet %q off proxy during texturing (keeps face/cheeks unobstructed)", hid))
						delete(wSlots, "helmet")
					}
					if hatID, hasHat := wSlots["hat"]; hasHat && !bakeHat {
						emit.Progress(0.805, fmt.Sprintf("holding hat %q off proxy during texturing (keeps forehead/hairline unobstructed)", hatID))
						delete(wSlots, "hat")
					}
					if hairID, hasHair := wSlots["hair"]; hasHair && !bakeHair {
						emit.Progress(0.81, fmt.Sprintf("holding hair wig %q off proxy during texturing (keeps forehead/temples unobstructed)", hairID))
						delete(wSlots, "hair")
					}
					if beardID, hasBeard := wSlots["beard"]; hasBeard {
						emit.Progress(0.815, fmt.Sprintf("holding sculpted beard %q off proxy during texturing (keeps mouth/chin unobstructed)", beardID))
						delete(wSlots, "beard")
					}
					if len(wSlots) > 0 {
						overlayDirs := append(config.DiscoverProjectOverlayWardrobeDirs(absAsset), extraOverlayDirs...)
						emit.Progress(0.82, fmt.Sprintf("fitting reusable wardrobe pieces: %v", wSlots))
						wRes, aErr := wardrobe.Apply(ctx, wardrobe.ApplyOptions{
							RepoRoot:    r.RepoRoot,
							OverlayDirs: overlayDirs,
							AssetDir:    absAsset,
							Slots:       wSlots,
						})
						if aErr != nil {
							return nil, fmt.Errorf("apply wardrobe pieces: %w", aErr)
						}
						if out == nil {
							out = map[string]any{}
						}
						out["wardrobe"] = wRes["applied"]
						if tris, ok := wRes["tris"]; ok {
							out["triangles"] = tris
						}
						if gb, ok := wRes["glbBytes"]; ok {
							out["glbBytes"] = gb
						}
					}
				}
				emit.Progress(1.0, "parahuman proxy export complete")
				return out, nil
			},
			OnComplete: onDone,
		})

	case "batch-postprocess":
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "local",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				rawDir := filepath.Join(absAsset, "raw")
				outDir := filepath.Join(absAsset, "processed")
				entries, err := os.ReadDir(rawDir)
				if err != nil {
					return nil, fmt.Errorf("read raw dir %s: %w", rawDir, err)
				}
				var pngs []string
				for _, e := range entries {
					if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".png") {
						pngs = append(pngs, e.Name())
					}
				}
				sort.Strings(pngs)
				if len(pngs) == 0 {
					return nil, fmt.Errorf("no PNG files found in %s", rawDir)
				}
				for i, name := range pngs {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					im, err := imgops.ReadPNG(filepath.Join(rawDir, name))
					if err != nil {
						return nil, err
					}
					cut := imgops.Despeckle(imgops.FloodCutout(im, 12), 2)
					if err := imgops.WritePNG(filepath.Join(outDir, name), cut); err != nil {
						return nil, err
					}
					emit.Progress(float64(i+1)/float64(len(pngs)), "cutout + despeckle "+name)
				}
				return map[string]any{"processed": len(pngs)}, nil
			},
			OnComplete: onDone,
		})

	case "batch-sheet":
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "local",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				srcDir := filepath.Join(absAsset, "processed")
				if _, err := os.Stat(srcDir); err != nil {
					srcDir = filepath.Join(absAsset, "raw")
				}
				entries, err := os.ReadDir(srcDir)
				if err != nil {
					return nil, err
				}
				var names []string
				var imgs []image.Image
				for _, e := range entries {
					if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".png") {
						im, err := imgops.ReadPNG(filepath.Join(srcDir, e.Name()))
						if err != nil {
							return nil, err
						}
						names = append(names, strings.TrimSuffix(e.Name(), filepath.Ext(e.Name())))
						imgs = append(imgs, im)
					}
				}
				if len(imgs) == 0 {
					return nil, fmt.Errorf("no PNG frames found in %s", srcDir)
				}
				emit.Progress(0.4, fmt.Sprintf("packing %d frames into tight-union sprite sheet", len(imgs)))
				sheet, atlas, err := imgops.PackSpriteSheet(names, imgs, 0, 2, "sheet.png")
				if err != nil {
					return nil, err
				}
				if err := imgops.WritePNG(filepath.Join(absAsset, "sheet.png"), sheet); err != nil {
					return nil, err
				}
				rawAtlas, _ := json.MarshalIndent(atlas, "", "  ")
				_ = os.WriteFile(filepath.Join(absAsset, "sheet.json"), append(rawAtlas, '\n'), 0o644)

				emit.Progress(0.8, "generating contact sheet montage")
				montage := imgops.ContactSheet(imgs, 0, 128, 128, 8)
				if err := imgops.WritePNG(filepath.Join(absAsset, "contact_sheet.png"), montage); err != nil {
					return nil, err
				}
				return map[string]any{
					"frames": len(imgs),
					"cellW":  atlas.Meta.CellW,
					"cellH":  atlas.Meta.CellH,
				}, nil
			},
			OnComplete: onDone,
		})

	case "orbit-guide":
		pyScript := filepath.Join(r.RepoRoot, "workers", "py", "vdtm_math", "orbit_guide.py")
		cmd := append([]string{"python3", pyScript, "--asset-dir", absAsset}, req.ExtraArgs...)
		return r.Scheduler.SubmitCommand(jobs.CommandSpec{
			Project:    req.Project,
			AssetID:    assetID,
			Stage:      req.StageID,
			Label:      def.Label,
			Host:       "local",
			WorkDir:    absAsset,
			LogDir:     logDir,
			Command:    cmd,
			OnComplete: onDone,
		})

	case "rig":
		pyScript := filepath.Join(r.RepoRoot, "workers", "py", "vdtm_math", "laplacian_skin.py")
		cmd := append([]string{"python3", pyScript, "--asset-dir", absAsset}, req.ExtraArgs...)
		return r.Scheduler.SubmitCommand(jobs.CommandSpec{
			Project:    req.Project,
			AssetID:    assetID,
			Stage:      req.StageID,
			Label:      def.Label,
			Host:       "local",
			WorkDir:    absAsset,
			LogDir:     logDir,
			Command:    cmd,
			OnComplete: onDone,
		})

	case "vdtm-pack":
		pyScript := filepath.Join(r.RepoRoot, "workers", "py", "vdtm_math", "pack_rvdtm.py")
		cmd := append([]string{"python3", pyScript, "--asset-dir", absAsset}, req.ExtraArgs...)
		return r.Scheduler.SubmitCommand(jobs.CommandSpec{
			Project:    req.Project,
			AssetID:    assetID,
			Stage:      req.StageID,
			Label:      def.Label,
			Host:       "local",
			WorkDir:    absAsset,
			LogDir:     logDir,
			Command:    cmd,
			OnComplete: onDone,
		})

	case "vdtm-texture":
		pyScript := filepath.Join(r.RepoRoot, "workers", "py", "vdtm_math", "uv_texture_bake.py")
		cmd := append([]string{"python3", pyScript, "--asset-dir", absAsset}, req.ExtraArgs...)
		return r.Scheduler.SubmitCommand(jobs.CommandSpec{
			Project:    req.Project,
			AssetID:    assetID,
			Stage:      req.StageID,
			Label:      def.Label,
			Host:       "local",
			WorkDir:    absAsset,
			LogDir:     logDir,
			Command:    cmd,
			OnComplete: onDone,
		})

	case "paracritter-texture":
		pyScript := filepath.Join(r.RepoRoot, "workers", "py", "vdtm_math", "critter_texture_bake.py")
		cmd := append([]string{"python3", pyScript, "--asset-dir", absAsset}, req.ExtraArgs...)
		return r.Scheduler.SubmitCommand(jobs.CommandSpec{
			Project:    req.Project,
			AssetID:    assetID,
			Stage:      req.StageID,
			Label:      def.Label,
			Host:       "local",
			WorkDir:    absAsset,
			LogDir:     logDir,
			Command:    cmd,
			OnComplete: onDone,
		})

	case "splat-prep", "splat-export":
		action := strings.TrimPrefix(req.StageID, "splat-")
		pyScript := filepath.Join(r.RepoRoot, "workers", "py", "vdtm_math", "stage4_splat.py")
		cmd := append([]string{"python3", pyScript, action, "--asset-dir", absAsset}, req.ExtraArgs...)
		return r.Scheduler.SubmitCommand(jobs.CommandSpec{
			Project:    req.Project,
			AssetID:    assetID,
			Stage:      req.StageID,
			Label:      def.Label,
			Host:       "local",
			WorkDir:    absAsset,
			LogDir:     logDir,
			Command:    cmd,
			OnComplete: onDone,
		})

	case "splat-bake":
		forceCPU := false
		for _, a := range req.ExtraArgs {
			if a == "--cpu" {
				forceCPU = true
			}
		}
		if strings.EqualFold(stringArg(req.Args, "mode", ""), "cpu") {
			forceCPU = true
		}
		pyScript := filepath.Join(r.RepoRoot, "workers", "py", "vdtm_math", "stage4_splat.py")
		homeDir, _ := os.UserHomeDir()
		gpuLabDir := filepath.Join(homeDir, "server-access", "gpu-lab")
		_, hasGpuLab := os.Stat(filepath.Join(gpuLabDir, "config"))
		if forceCPU || hasGpuLab != nil {
			cmd := []string{"python3", pyScript, "bake", "--asset-dir", absAsset}
			return r.Scheduler.SubmitCommand(jobs.CommandSpec{
				Project:    req.Project,
				AssetID:    assetID,
				Stage:      req.StageID,
				Label:      def.Label + " (CPU)",
				Host:       "local",
				WorkDir:    absAsset,
				LogDir:     logDir,
				Command:    cmd,
				OnComplete: onDone,
			})
		}

		comfyURL := resolveComfyURL(req.Args)
		steps := 10000
		if v, ok := req.Args["steps"].(float64); ok && v > 0 {
			steps = int(v)
		}
		capSplats := 100000
		if v, ok := req.Args["cap"].(float64); ok && v > 0 {
			capSplats = int(v)
		}
		shellReach := 0.012
		if v, ok := req.Args["shellReach"].(float64); ok && v > 0 {
			shellReach = v
		}
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label + " (ComfyUI CUDA)",
			Host:    "gpu-lab",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				emit.Progress(0.05, "preparing CUDA 3DGS dataset and scaffold shell")
				prepCmd := exec.CommandContext(ctx, "python3", pyScript, "prep-cuda", "--asset-dir", absAsset)
				prepCmd.Dir = absAsset
				if out, err := prepCmd.CombinedOutput(); err != nil {
					return nil, fmt.Errorf("prep-cuda failed: %w\n%s", err, strings.TrimSpace(string(out)))
				} else {
					emit.Log("prep-cuda: %s", strings.TrimSpace(string(out)))
				}

				sshSpec := fmt.Sprintf("ssh -F %s -i %s -o UserKnownHostsFile=%s",
					filepath.Join(gpuLabDir, "config"),
					filepath.Join(gpuLabDir, "identity"),
					filepath.Join(gpuLabDir, "known_hosts"),
				)
				safeID := strings.Map(func(r rune) rune {
					if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
						return r
					}
					return '_'
				}, assetID)
				workRel := "asset-studio-splats/" + safeID
				remoteWork := "/srv/gpu-lab/workspace/" + workRel
				localWork := filepath.Join(absAsset, "orbit", "splat", "cuda_work")

				emit.Progress(0.15, "staging dataset and trainer to gpu-lab")
				mkdirCmd := exec.CommandContext(ctx, filepath.Join(gpuLabDir, "connect"),
					fmt.Sprintf("mkdir -p %s /srv/gpu-lab/workspace/splat-stages-tools", remoteWork))
				if out, err := mkdirCmd.CombinedOutput(); err != nil {
					return nil, fmt.Errorf("gpu-lab mkdir failed: %w\n%s", err, strings.TrimSpace(string(out)))
				}
				trainerSrc := filepath.Join(r.RepoRoot, "workers", "py", "gsplat", "train_loop_splat.py")
				syncTrainer := exec.CommandContext(ctx, "rsync", "-az", "-e", sshSpec,
					trainerSrc, "target:/srv/gpu-lab/workspace/splat-stages-tools/train_loop_splat.py")
				if out, err := syncTrainer.CombinedOutput(); err != nil {
					return nil, fmt.Errorf("rsync trainer failed: %w\n%s", err, strings.TrimSpace(string(out)))
				}
				syncData := exec.CommandContext(ctx, "rsync", "-az", "--delete", "--exclude", "out/", "-e", sshSpec,
					localWork+"/", "target:"+remoteWork+"/")
				if out, err := syncData.CombinedOutput(); err != nil {
					return nil, fmt.Errorf("rsync cuda_work push failed: %w\n%s", err, strings.TrimSpace(string(out)))
				}

				client := comfy.NewClient(comfyURL)
				emit.Progress(0.25, "freeing ComfyUI models via SplatFreeMemory")
				if freeID, err := client.QueuePrompt(ctx, comfy.BuildSplatFreeMemoryWorkflow()); err == nil {
					if texts, werr := client.WaitForTextOutputs(ctx, freeID); werr == nil && len(texts) > 0 {
						emit.Log("SplatFreeMemory: %s", texts[0])
					}
				}

				extraArgs := fmt.Sprintf("--scale-reg 0.02 --firm 0.008 --firm-from 0.55 --shell bound.npz --shell-reach %.4f", shellReach)
				emit.Progress(0.35, fmt.Sprintf("running ComfyUI SplatTrainRound (%d steps, cap %d, pose_lr=2e-5) on gpu-lab", steps, capSplats))
				trainGraph := comfy.BuildSplatTrainRoundWorkflow(comfy.SplatTrainRoundOpts{
					WorkDir:         workRel,
					Data:            "data",
					Out:             "out",
					Steps:           steps,
					Cap:             capSplats,
					Ring:            0,
					PoseLR:          2e-5,
					OpacityReg:      0.0,
					AnchorWeight:    3.0,
					Seed:            42,
					ExtraArgs:       extraArgs,
					TimeoutMinutes:  15,
					FreeComfyModels: true,
				})
				trainID, err := client.QueuePrompt(ctx, trainGraph)
				if err != nil {
					return nil, fmt.Errorf("queue SplatTrainRound failed: %w", err)
				}
				texts, err := client.WaitForTextOutputs(ctx, trainID)
				if err != nil {
					return nil, fmt.Errorf("SplatTrainRound failed: %w", err)
				}
				if len(texts) > 0 {
					emit.Log("SplatTrainRound: %s", texts[0])
				}

				emit.Progress(0.85, "pulling trained splat.npz from gpu-lab")
				localOut := filepath.Join(localWork, "out")
				_ = os.MkdirAll(localOut, 0o755)
				pullCmd := exec.CommandContext(ctx, "rsync", "-az", "-e", sshSpec,
					"target:"+remoteWork+"/out/", localOut+"/")
				if out, err := pullCmd.CombinedOutput(); err != nil {
					return nil, fmt.Errorf("rsync cuda_work pull failed: %w\n%s", err, strings.TrimSpace(string(out)))
				}

				emit.Progress(0.92, "binding CUDA splat back to Stage 3 14-bone skeleton")
				ingestCmd := exec.CommandContext(ctx, "python3", pyScript, "ingest-cuda", "--asset-dir", absAsset)
				ingestCmd.Dir = absAsset
				ingestOut, err := ingestCmd.CombinedOutput()
				if err != nil {
					return nil, fmt.Errorf("ingest-cuda failed: %w\n%s", err, strings.TrimSpace(string(ingestOut)))
				}
				emit.Log("ingest-cuda: %s", strings.TrimSpace(string(ingestOut)))

				result := map[string]any{"mode": "comfy-cuda-gsplat", "workDir": workRel, "steps": steps, "cap": capSplats}
				if len(texts) > 0 {
					result["comfyStatus"] = texts[0]
				}
				return result, nil
			},
			OnComplete: onDone,
		})

	case "sprite-poses":
		opts := sprite.ParsePosesArgs(req.Args, req.ExtraArgs)
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "local",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				return sprite.RunPoses(ctx, absAsset, opts, emit.Progress)
			},
			OnComplete: onDone,
		})

	case "sprite-align":
		opts := sprite.ParseAlignArgs(req.Args, req.ExtraArgs)
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "local",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				return sprite.RunAlign(ctx, absAsset, opts, emit.Progress)
			},
			OnComplete: onDone,
		})

	case "sprite-export":
		opts := sprite.ParseExportArgs(req.Args, req.ExtraArgs)
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label,
			Host:    "local",
			LogDir:  logDir,
			Fn: func(ctx context.Context, emit *jobs.Emitter) (map[string]any, error) {
				return sprite.RunExport(ctx, absAsset, opts, emit.Progress)
			},
			OnComplete: onDone,
		})

	default:
		// Adopt / refresh stage state on disk as a fast native verification job
		return r.Scheduler.SubmitFunc(jobs.FuncSpec{
			Project: req.Project,
			AssetID: assetID,
			Stage:   req.StageID,
			Label:   def.Label + " (refresh)",
			Host:    "local",
			LogDir:  logDir,
			Fn: func(_ context.Context, emit *jobs.Emitter) (map[string]any, error) {
				emit.Log("refreshing pipeline manifest for %s stage %s", assetID, req.StageID)
				m, err := pipeline.Adopt(absAsset)
				if err != nil {
					return nil, err
				}
				if err := pipeline.Save(absAsset, m); err != nil {
					return nil, err
				}
				return map[string]any{"stage": req.StageID, "kind": m.Kind}, nil
			},
		})
	}
}

func stringArg(m map[string]any, key, fallback string) string {
	if m == nil {
		return fallback
	}
	if s, ok := m[key].(string); ok && s != "" {
		return s
	}
	return fallback
}

func resolveComfyURL(args map[string]any) string {
	if u := stringArg(args, "comfyUrl", ""); u != "" {
		return u
	}
	if env := strings.TrimSpace(os.Getenv("ASSET_STUDIO_COMFY_URL")); env != "" {
		return env
	}
	return "http://192.168.1.20:8188"
}

func loadConceptPromptSeed(assetDir string, args map[string]any) (string, int64) {
	prompt := stringArg(args, "prompt", "")
	var seed int64 = 42071
	if raw, err := os.ReadFile(filepath.Join(assetDir, "generation.json")); err == nil {
		var doc map[string]any
		if json.Unmarshal(raw, &doc) == nil {
			if prompt == "" {
				if p, ok := doc["prompt"].(string); ok && p != "" {
					prompt = p
				}
			}
			if s, ok := doc["seed"].(float64); ok && s != 0 {
				seed = int64(s)
			}
		}
	}
	if prompt == "" {
		prompt = "Stylized hand-painted fantasy RPG adventurer, crisp painterly brushwork, warm storybook illustration style"
	}
	return prompt, seed
}
