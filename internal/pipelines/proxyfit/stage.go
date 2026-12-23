package proxyfit

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/formats/glb"
	"github.com/FuzzySlipper/asset-studio/internal/formats/imgops"
	"github.com/FuzzySlipper/asset-studio/internal/workers/nodeworker"
)

// Config configures one run of the proxy-fit stage.
type Config struct {
	RepoRoot string
	AssetDir string
	Apply    bool // replace the asset's proxy, recipe and guide depth with the fitted ones
	Options  Options
}

// alphaThreshold is the 8-bit alpha above which a turnaround pixel counts as figure.
const alphaThreshold = 96

type recipe struct {
	raw         map[string]any
	preset      string
	quality     string
	surface     string
	pose        any
	mittenHands bool
	wig         string
	params      map[string]any
}

// posePrefix marks the fitted values that are portrait-stance angles and not parahuman sliders:
// "pose.arms" is the stance's `arms` angle. They travel in the request's pose, not its params.
const posePrefix = "pose."

// stanceRanges are the stance angles the fit may move and how far, in degrees. Both spread a limb
// away from the body when they grow; the stock portrait stance is arms -5, forearms 0.
var stanceRanges = map[string]Range{
	"arms":     {Min: -20, Max: 10},
	"forearms": {Min: -15, Max: 15},
}

// poseWith returns the recipe's pose with any stance angles in values laid over it. A pose named by
// a string becomes a spec built on the portrait stance, which is only correct for "portrait": the
// stage offers stance angles for fitting only when the worker says the pose is built on that stance.
func (r *recipe) poseWith(values map[string]float64) any {
	angles := map[string]any{}
	for id, v := range values {
		if key, ok := strings.CutPrefix(id, posePrefix); ok {
			angles[key] = v
		}
	}
	if len(angles) == 0 {
		return r.pose
	}
	spec := map[string]any{}
	if m, ok := r.pose.(map[string]any); ok {
		for k, v := range m {
			spec[k] = v
		}
	}
	portrait := map[string]any{}
	if m, ok := spec["portrait"].(map[string]any); ok {
		for k, v := range m {
			portrait[k] = v
		}
	}
	for k, v := range angles {
		portrait[k] = v
	}
	spec["portrait"] = portrait
	return spec
}

func loadRecipe(assetDir string) (*recipe, error) {
	path := filepath.Join(assetDir, "parahuman.json")
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("proxy-fit needs %s (the preset and params the proxy was exported with): %w", path, err)
	}
	r := &recipe{preset: "mpfb-wayfarer", quality: "medium", surface: "styled", pose: "portrait", params: map[string]any{}}
	if err := json.Unmarshal(data, &r.raw); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	if s, ok := r.raw["preset"].(string); ok && s != "" {
		r.preset = s
	}
	if s, ok := r.raw["quality"].(string); ok && s != "" {
		r.quality = s
	}
	if s, ok := r.raw["surface"].(string); ok && s != "" {
		r.surface = s
	}
	if p, ok := r.raw["pose"]; ok && p != nil {
		r.pose = p
	}
	if b, ok := r.raw["mittenHands"].(bool); ok {
		r.mittenHands = b
	}
	if s, ok := r.raw["wig"].(string); ok {
		r.wig = s
	}
	if pm, ok := r.raw["params"].(map[string]any); ok {
		r.params = pm
	}
	return r, nil
}

// absorb writes a fit's changes into the recipe document: sliders into its params, stance angles into
// its pose. A recipe the fit moved no angle on keeps its pose exactly as written.
func (r *recipe) absorb(changed []Change) {
	angles := map[string]float64{}
	for _, c := range changed {
		if strings.HasPrefix(c.ID, posePrefix) {
			angles[c.ID] = c.Fitted
		} else {
			r.params[c.ID] = c.Fitted
		}
	}
	r.raw["params"] = r.params
	if len(angles) > 0 {
		r.pose = r.poseWith(angles)
		r.raw["pose"] = r.pose
	}
}

// rpcParams builds the worker request for this recipe with slider values laid over its params.
func (r *recipe) rpcParams(values map[string]float64) map[string]any {
	params := make(map[string]any, len(r.params)+len(values))
	for k, v := range r.params {
		params[k] = v
	}
	for k, v := range values {
		if !strings.HasPrefix(k, posePrefix) {
			params[k] = v
		}
	}
	out := map[string]any{
		"preset": r.preset, "quality": r.quality, "surface": r.surface, "pose": r.poseWith(values),
		"mittenHands": r.mittenHands, "params": params,
	}
	if r.wig != "" {
		out["wig"] = r.wig
	}
	return out
}

type partsDoc struct {
	Joints     map[string][]float64 `json:"joints"`
	BoneNames  []string             `json:"bone_names"`
	BoneIDs    string               `json:"vertex_bone_ids_b64"`
	BoneWeight string               `json:"vertex_bone_weights_b64"`
}

// armTriangles flags the triangles that have a vertex whose strongest bone is an arm bone.
// Hands are skinned to the forearms, so they are included.
func armTriangles(parts *partsDoc, mesh *glb.Mesh) ([]bool, error) {
	ids, err := base64.StdEncoding.DecodeString(parts.BoneIDs)
	if err != nil {
		return nil, fmt.Errorf("decode vertex bone ids: %w", err)
	}
	weights, err := base64.StdEncoding.DecodeString(parts.BoneWeight)
	if err != nil {
		return nil, fmt.Errorf("decode vertex bone weights: %w", err)
	}
	nv := mesh.VertexCount()
	if len(ids) != nv*4 || len(weights) != nv*16 {
		return nil, fmt.Errorf("skin weights cover %d vertices but the proxy has %d", len(ids)/4, nv)
	}
	armBone := make([]bool, len(parts.BoneNames))
	for i, name := range parts.BoneNames {
		armBone[i] = strings.Contains(name, "arm")
	}
	armVert := make([]bool, nv)
	for v := 0; v < nv; v++ {
		best, bestW := 0, float32(-1)
		for k := 0; k < 4; k++ {
			if w := math.Float32frombits(binary.LittleEndian.Uint32(weights[v*16+k*4:])); w > bestW {
				best, bestW = k, w
			}
		}
		if id := int(ids[v*4+best]); id < len(armBone) {
			armVert[v] = armBone[id]
		}
	}
	tris := make([]bool, mesh.TriangleCount())
	for t := range tris {
		tris[t] = armVert[mesh.Indices[t*3]] || armVert[mesh.Indices[t*3+1]] || armVert[mesh.Indices[t*3+2]]
	}
	return tris, nil
}

// loadArtMask reads a turnaround cutout and reduces its alpha silhouette to a Mask: each mask pixel
// takes the majority of nine samples spread over the area it covers.
func loadArtMask(path string) (*Mask, error) {
	img, err := imgops.ReadPNG(path)
	if err != nil {
		return nil, err
	}
	b := img.Bounds()
	if b.Dx() != b.Dy() || b.Dx() < Size {
		return nil, fmt.Errorf("%s is %dx%d; turnaround views must be square and at least %d px", path, b.Dx(), b.Dy(), Size)
	}
	alpha := func(x, y int) bool {
		_, _, _, a := img.At(b.Min.X+x, b.Min.Y+y).RGBA()
		return a>>8 > alphaThreshold
	}
	if n, ok := img.(*image.NRGBA); ok {
		alpha = func(x, y int) bool { return n.Pix[y*n.Stride+x*4+3] > alphaThreshold }
	}
	scale := float64(b.Dx()) / Size
	m := &Mask{}
	for y := 0; y < Size; y++ {
		for x := 0; x < Size; x++ {
			hits := 0
			for sy := 0; sy < 3; sy++ {
				for sx := 0; sx < 3; sx++ {
					px := min(int((float64(x)+(float64(sx)+0.5)/3)*scale), b.Dx()-1)
					py := min(int((float64(y)+(float64(sy)+0.5)/3)*scale), b.Dy()-1)
					if alpha(px, py) {
						hits++
					}
				}
			}
			if hits >= 5 {
				m.Set(x, y)
			}
		}
	}
	return m, nil
}

func readJSON(path string, out any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(data, out); err != nil {
		return fmt.Errorf("parse %s: %w", path, err)
	}
	return nil
}

func copyFile(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

// overlaySheet draws before (top row) and after (bottom row) for up to eight evenly spaced views:
// grey where art and proxy agree, red where only the art is, blue where only the proxy is.
func overlaySheet(views []*View, before, after []*Mask) *image.NRGBA {
	cols := min(len(views), 8)
	sheet := image.NewNRGBA(image.Rect(0, 0, cols*Size, 2*Size))
	both, artOnly, meshOnly, bg := color.NRGBA{150, 150, 150, 255}, color.NRGBA{230, 80, 70, 255}, color.NRGBA{70, 130, 240, 255}, color.NRGBA{24, 28, 36, 255}
	for c := 0; c < cols; c++ {
		vi := c * len(views) / cols
		for row, mesh := range []*Mask{before[vi], after[vi]} {
			for y := 0; y < Size; y++ {
				for x := 0; x < Size; x++ {
					a, m := views[vi].Art.Get(x, y), mesh.Get(x, y)
					px := bg
					switch {
					case a && m:
						px = both
					case a:
						px = artOnly
					case m:
						px = meshOnly
					}
					sheet.SetNRGBA(c*Size+x, row*Size+y, px)
				}
			}
		}
	}
	return sheet
}

// Run fits the asset's parahuman recipe to its turnaround and writes orbit/fit/.
// emit reports progress in [0, 1].
func Run(ctx context.Context, cfg Config, emit func(frac float64, msg string)) (map[string]any, error) {
	t0 := time.Now()
	asset := cfg.AssetDir
	rec, err := loadRecipe(asset)
	if err != nil {
		return nil, err
	}
	var guide struct {
		Cameras []Camera `json:"cameras"`
	}
	if err := readJSON(filepath.Join(asset, "orbit", "guide", "guide.json"), &guide); err != nil {
		return nil, fmt.Errorf("proxy-fit needs the orbit guide (run orbit-guide first): %w", err)
	}
	var bank struct {
		Views []struct {
			Frame int    `json:"frame"`
			File  string `json:"file"`
		} `json:"views"`
	}
	if err := readJSON(filepath.Join(asset, "orbit", "bank", "manifest.json"), &bank); err != nil {
		return nil, fmt.Errorf("proxy-fit needs the turnaround (run orbit-bank first): %w", err)
	}
	if len(bank.Views) == 0 {
		return nil, errors.New("proxy-fit: orbit/bank/manifest.json lists no views")
	}
	camByFrame := map[int]Camera{}
	for _, c := range guide.Cameras {
		camByFrame[c.Frame] = c
	}

	w := nodeworker.New(cfg.RepoRoot)
	defer func() { _ = w.Close() }()
	var resolved struct {
		Params map[string]any        `json:"params"`
		Ranges map[string][2]float64 `json:"ranges"`
		Stance map[string]float64    `json:"stance"` // absent when the pose is not built on the portrait stance
	}
	if err := w.Call(ctx, "parahuman.params", rec.rpcParams(nil), &resolved); err != nil {
		return nil, err
	}
	if len(resolved.Ranges) == 0 {
		return nil, errors.New("proxy-fit: the node worker did not report slider ranges; rebuild it with `pnpm build`")
	}
	start := map[string]float64{}
	ranges := map[string]Range{}
	for id, r := range resolved.Ranges {
		if v, ok := resolved.Params[id].(float64); ok {
			start[id] = v
			ranges[id] = Range{Min: r[0], Max: r[1]}
		}
	}
	for key, r := range stanceRanges {
		if v, ok := resolved.Stance[key]; ok {
			start[posePrefix+key] = v
			ranges[posePrefix+key] = Range{Min: min(r.Min, v), Max: max(r.Max, v)}
		}
	}

	tmp, err := os.MkdirTemp("", "proxyfit-")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(tmp) }()
	export := func(values map[string]float64, glbPath, partsPath string) (*glb.Mesh, error) {
		params := rec.rpcParams(values)
		params["assetDir"] = asset
		params["out"], params["partsOut"] = glbPath, partsPath
		if err := w.Call(ctx, "parahuman.export_vdtm", params, nil); err != nil {
			return nil, err
		}
		return glb.ReadMeshFile(glbPath)
	}

	emit(0.02, fmt.Sprintf("exporting starting proxy (preset=%s quality=%s)", rec.preset, rec.quality))
	tmpGLB, tmpParts := filepath.Join(tmp, "candidate.glb"), filepath.Join(tmp, "candidate.json")
	mesh0, err := export(nil, tmpGLB, tmpParts)
	if err != nil {
		return nil, err
	}
	var parts partsDoc
	if err := readJSON(tmpParts, &parts); err != nil {
		return nil, err
	}
	armTris, err := armTriangles(&parts, mesh0)
	if err != nil {
		return nil, err
	}
	head, lHip, rHip := parts.Joints["head"], parts.Joints["l_hip"], parts.Joints["r_hip"]
	if len(head) != 3 || len(lHip) != 3 || len(rHip) != 3 {
		return nil, errors.New("proxy-fit: parametric_parts.json has no head / l_hip / r_hip joints")
	}

	emit(0.05, fmt.Sprintf("reading %d turnaround views", len(bank.Views)))
	scorer := &Scorer{}
	before := make([]*Mask, 0, len(bank.Views))
	for _, bv := range bank.Views {
		cam, ok := camByFrame[bv.Frame]
		if !ok {
			return nil, fmt.Errorf("proxy-fit: turnaround view %s uses frame %d, which the guide does not have", bv.File, bv.Frame)
		}
		art, err := loadArtMask(filepath.Join(asset, "orbit", "bank", filepath.FromSlash(bv.File)))
		if err != nil {
			return nil, err
		}
		armZone := Silhouette(mesh0.Positions, mesh0.Indices, &cam, armTris).Dilate(int(math.Round(0.04 * Size)))
		_, chin := cam.project(head[0], head[1]-0.04, head[2])
		_, hip := cam.project((lHip[0]+rHip[0])/2, (lHip[1]+rHip[1])/2, (lHip[2]+rHip[2])/2)
		scorer.Views = append(scorer.Views, NewView(cam, art, armZone, int(math.Ceil(chin)), int(math.Ceil(hip))))
		before = append(before, Silhouette(mesh0.Positions, mesh0.Indices, &cam, nil))
	}

	eval := func(ctx context.Context, values map[string]float64) (Terms, Overlap, error) {
		mesh, err := export(values, tmpGLB, tmpParts)
		if err != nil {
			return Terms{}, Overlap{}, err
		}
		t, o := scorer.Score(mesh.Positions, mesh.Indices)
		return t, o, nil
	}
	res, err := Fit(ctx, eval, start, ranges, cfg.Options, func(frac float64, msg string) { emit(0.05+0.85*frac, msg) })
	if err != nil {
		return nil, err
	}

	fitDir := filepath.Join(asset, "orbit", "fit")
	if err := os.MkdirAll(fitDir, 0o755); err != nil {
		return nil, err
	}
	fitGLB, fitParts := filepath.Join(fitDir, "proxy.glb"), filepath.Join(fitDir, "parametric_parts.json")
	fitted, err := export(res.Fitted, fitGLB, fitParts)
	if err != nil {
		return nil, err
	}
	after := make([]*Mask, len(scorer.Views))
	for i, v := range scorer.Views {
		after[i] = Silhouette(fitted.Positions, fitted.Indices, &v.Cam, nil)
	}
	if err := imgops.WritePNG(filepath.Join(fitDir, "fit_overlay.png"), overlaySheet(scorer.Views, before, after)); err != nil {
		return nil, err
	}

	if cfg.Apply {
		emit(0.93, "applying fitted proxy and re-rendering guide depth at the existing cameras")
		if err := apply(ctx, cfg.RepoRoot, asset, rec, res, fitGLB, fitParts); err != nil {
			return nil, err
		}
	}

	report := map[string]any{
		"schema":    "asset-studio/proxy-fit/1",
		"preset":    rec.preset,
		"views":     len(scorer.Views),
		"mask_size": Size,
		"reg":       cfg.Options.Reg,
		"steps":     cfg.Options.Steps,
		"applied":   cfg.Apply,
		"elapsed_s": math.Round(time.Since(t0).Seconds()*10) / 10,
		"result":    res,
	}
	data, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(filepath.Join(fitDir, "fit.json"), append(data, '\n'), 0o644); err != nil {
		return nil, err
	}
	emit(1.0, fmt.Sprintf("fit moved %d sliders: unshifted IoU %.3f -> %.3f, art off mesh %.1f%% -> %.1f%%",
		len(res.Changed), res.OverlapBefore.IoU, res.OverlapAfter.IoU, 100*res.OverlapBefore.ArtOffMesh, 100*res.OverlapAfter.ArtOffMesh))
	return map[string]any{
		"changed":             len(res.Changed),
		"evaluations":         res.Evaluations,
		"iou_before":          res.OverlapBefore.IoU,
		"iou_after":           res.OverlapAfter.IoU,
		"art_off_mesh_before": res.OverlapBefore.ArtOffMesh,
		"art_off_mesh_after":  res.OverlapAfter.ArtOffMesh,
		"applied":             cfg.Apply,
		"fit_json":            "orbit/fit/fit.json",
	}, nil
}

// apply makes the fitted proxy the asset's proxy: it saves the originals under orbit/fit/prefit/ (once),
// writes the fitted slider values into parahuman.json, replaces orbit/vdtm/proxy.glb and
// parametric_parts.json, and re-renders the guide's depth at the cameras the turnaround was made with.
func apply(ctx context.Context, repoRoot, asset string, rec *recipe, res *Result, fitGLB, fitParts string) error {
	prefit := filepath.Join(asset, "orbit", "fit", "prefit")
	backups := [][2]string{
		{filepath.Join(asset, "parahuman.json"), filepath.Join(prefit, "parahuman.json")},
		{filepath.Join(asset, "orbit", "vdtm", "proxy.glb"), filepath.Join(prefit, "proxy.glb")},
		{filepath.Join(asset, "orbit", "vdtm", "parametric_parts.json"), filepath.Join(prefit, "parametric_parts.json")},
	}
	for _, b := range backups {
		if _, err := os.Stat(b[1]); err == nil {
			continue // keep the first backup: it is the un-fitted original
		}
		if _, err := os.Stat(b[0]); err != nil {
			continue
		}
		if err := copyFile(b[0], b[1]); err != nil {
			return err
		}
	}

	rec.absorb(res.Changed)
	data, err := json.MarshalIndent(rec.raw, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(asset, "parahuman.json"), append(data, '\n'), 0o644); err != nil {
		return err
	}
	if err := copyFile(fitGLB, filepath.Join(asset, "orbit", "vdtm", "proxy.glb")); err != nil {
		return err
	}
	if err := copyFile(fitParts, filepath.Join(asset, "orbit", "vdtm", "parametric_parts.json")); err != nil {
		return err
	}

	script := filepath.Join(repoRoot, "workers", "py", "vdtm_math", "orbit_guide.py")
	cmd := exec.CommandContext(ctx, "python3", script, "--asset-dir", asset, "--reuse-cameras")
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("re-render guide depth: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}
