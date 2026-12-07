package pipelines

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/jobs"
	"github.com/FuzzySlipper/asset-studio/internal/pipeline"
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
				surface := stringArg(req.Args, "surface", "styled")
				pose := stringArg(req.Args, "pose", "portrait")
				outGLB := filepath.Join(absAsset, "orbit", "vdtm", "proxy.glb")
				outParts := filepath.Join(absAsset, "orbit", "vdtm", "parametric_parts.json")

				emit.Progress(0.35, fmt.Sprintf("exporting MPFB2 preset=%s quality=%s -> %s", preset, quality, outGLB))
				var out map[string]any
				err := w.Call(ctx, "parahuman.export_vdtm", map[string]any{
					"preset":   preset,
					"quality":  quality,
					"surface":  surface,
					"pose":     pose,
					"out":      outGLB,
					"partsOut": outParts,
				}, &out)
				if err != nil {
					return nil, err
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
