package wardrobe

import (
	"context"
	"encoding/json"
	"fmt"
	"image/color"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/providers/comfy"
)

const (
	IndexSchema = "parahuman-wardrobe-index/1"
	PieceSchema = "parahuman-wardrobe-piece/1"
)

// ValidSlots lists the built-in wardrobe equipment slots (custom product-defined slots
// using lowercase slug names are also accepted by IsValidSlot).
var ValidSlots = []string{
	"boots", "pauldrons", "bracers", "belt", "helmet", "hat", "horns", "hair", "beard",
	"neck", "pack", "satchel", "bandolier", "wings", "tail",
}

// ValidBackends lists every supported local ComfyUI 3D generation backend for `studio wardrobe generate`.
var ValidBackends = []string{"blip3d", "pixal3d-mv", "hunyuan-mv"}

// IsValidBackend reports whether backend is a supported wardrobe 3D generation backend.
func IsValidBackend(backend string) bool {
	for _, b := range ValidBackends {
		if b == backend {
			return true
		}
	}
	return false
}

// IsValidSlot reports whether slot is a valid wardrobe slot slug (built-in or product-defined).
func IsValidSlot(slot string) bool {
	if len(slot) == 0 || len(slot) > 48 {
		return false
	}
	for i := 0; i < len(slot); i++ {
		c := slot[i]
		isLower := c >= 'a' && c <= 'z'
		isDigit := c >= '0' && c <= '9'
		if i == 0 && !isLower && !isDigit {
			return false
		}
		if !isLower && !isDigit && c != '-' && c != '_' {
			return false
		}
	}
	return true
}

// PieceEntry is one catalog record in wardrobe/index.json.
type PieceEntry struct {
	ID        string   `json:"id"`
	Slot      string   `json:"slot"`
	Label     string   `json:"label"`
	Tags      []string `json:"tags,omitempty"`
	File      string   `json:"file"`
	Meta      string   `json:"meta"`
	Mirror    bool     `json:"mirror"`
	Tris      int      `json:"tris"`
	UVIslands int      `json:"uvIslands"`
	GLBBytes  int64    `json:"glbBytes"`
	Source    string   `json:"source,omitempty"`
	UpdatedAt string   `json:"updatedAt,omitempty"`
	SourceDir string   `json:"sourceDir,omitempty"`
}

// Index is the top-level packages/parahuman-data/wardrobe/index.json document.
type Index struct {
	Schema string       `json:"schema"`
	Dir    string       `json:"dir,omitempty"`
	Pieces []PieceEntry `json:"pieces"`
}

// ResolveDir locates the shared wardrobe library directory.
func ResolveDir(repoRoot string) string {
	if env := strings.TrimSpace(os.Getenv("PARAHUMAN_WARDROBE_DIR")); env != "" {
		return env
	}
	return filepath.Join(repoRoot, "packages", "parahuman-data", "wardrobe")
}

// LoadIndex reads wardrobe/index.json, returning an empty index if not initialized yet.
func LoadIndex(wardrobeDir string) (Index, error) {
	idx := Index{Schema: IndexSchema, Dir: wardrobeDir, Pieces: []PieceEntry{}}
	raw, err := os.ReadFile(filepath.Join(wardrobeDir, "index.json"))
	if os.IsNotExist(err) {
		return idx, nil
	}
	if err != nil {
		return idx, err
	}
	if err := json.Unmarshal(raw, &idx); err != nil {
		return idx, fmt.Errorf("parse wardrobe index.json: %w", err)
	}
	idx.Dir = wardrobeDir
	if idx.Pieces == nil {
		idx.Pieces = []PieceEntry{}
	}
	for i := range idx.Pieces {
		if idx.Pieces[i].SourceDir == "" {
			idx.Pieces[i].SourceDir = wardrobeDir
		}
	}
	return idx, nil
}

// LoadMergedIndex loads a base wardrobe directory plus zero or more product overlay directories.
// Later overlays override earlier entries with the same `slot/id`.
func LoadMergedIndex(dirs ...string) (Index, error) {
	merged := map[string]PieceEntry{}
	var baseDir string
	for _, dir := range dirs {
		d := strings.TrimSpace(dir)
		if d == "" {
			continue
		}
		if baseDir == "" {
			baseDir = d
		}
		idx, err := LoadIndex(d)
		if err != nil {
			return Index{}, err
		}
		for _, p := range idx.Pieces {
			p.SourceDir = d
			merged[p.Slot+"/"+p.ID] = p
		}
	}
	pieces := make([]PieceEntry, 0, len(merged))
	for _, p := range merged {
		pieces = append(pieces, p)
	}
	sort.Slice(pieces, func(i, j int) bool {
		if pieces[i].Slot != pieces[j].Slot {
			return pieces[i].Slot < pieces[j].Slot
		}
		return pieces[i].ID < pieces[j].ID
	})
	return Index{Schema: IndexSchema, Dir: baseDir, Pieces: pieces}, nil
}

// ResolvePieceDir locates the highest-priority directory (overlay last-wins) containing `<slot>/<id>.glb`.
func ResolvePieceDir(dirs []string, slot, id string) (string, bool) {
	for i := len(dirs) - 1; i >= 0; i-- {
		d := strings.TrimSpace(dirs[i])
		if d == "" {
			continue
		}
		if _, err := os.Stat(filepath.Join(d, slot, id+".glb")); err == nil {
			return d, true
		}
	}
	return "", false
}

// FilterBySlot returns entries matching slot (or all entries if slot == "").
func FilterBySlot(pieces []PieceEntry, slot string) []PieceEntry {
	if slot == "" {
		return pieces
	}
	out := make([]PieceEntry, 0, len(pieces))
	for _, p := range pieces {
		if p.Slot == slot {
			out = append(out, p)
		}
	}
	return out
}

// ReadAssetWardrobe extracts the optional `"wardrobe": { slot: id }` map from parahuman.json.
func ReadAssetWardrobe(assetDir string) (map[string]string, error) {
	raw, err := os.ReadFile(filepath.Join(assetDir, "parahuman.json"))
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var cfg map[string]any
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, fmt.Errorf("parse parahuman.json: %w", err)
	}
	wm, ok := cfg["wardrobe"].(map[string]any)
	if !ok || len(wm) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(wm))
	for k, v := range wm {
		s, _ := v.(string)
		s = strings.TrimSpace(s)
		if s == "" || strings.EqualFold(s, "none") || strings.EqualFold(s, "procedural") {
			continue
		}
		if !IsValidSlot(k) {
			return nil, fmt.Errorf("parahuman.json wardrobe has unknown slot %q (valid: %s)", k, strings.Join(ValidSlots, ", "))
		}
		out[k] = s
	}
	return out, nil
}

// ImportOptions configures `wardrobe.Import` (headless Blender decimate + Smart UV + EMIT bake).
type ImportOptions struct {
	RepoRoot   string
	WardrobeDir string
	SrcPath    string
	Slot       string
	ID         string
	Label      string
	Tags       string
	Source     string
	Prompt     string
	TargetTris int
	VoxelSize  float64
	UVAngle    float64
	TexSize    int
	NoRemesh   bool
	NoBake     bool
	RotX       *float64
	RotY       *float64
	RotZ       *float64
	ScaleX     *float64
	ScaleY     *float64
	ScaleZ     *float64
	OffsetX    *float64
	OffsetY    *float64
	OffsetZ    *float64
}

// Import runs headless Blender `workers/py/wardrobe/import_piece.py` and returns the saved piece metadata.
func Import(ctx context.Context, opts ImportOptions) (map[string]any, error) {
	if !IsValidSlot(opts.Slot) {
		return nil, fmt.Errorf("invalid wardrobe slot %q (valid: %s)", opts.Slot, strings.Join(ValidSlots, ", "))
	}
	if strings.TrimSpace(opts.ID) == "" {
		return nil, fmt.Errorf("wardrobe import requires non-empty id")
	}
	if strings.TrimSpace(opts.SrcPath) == "" {
		return nil, fmt.Errorf("wardrobe import requires non-empty src path")
	}
	wDir := opts.WardrobeDir
	if wDir == "" {
		wDir = ResolveDir(opts.RepoRoot)
	}
	script := filepath.Join(opts.RepoRoot, "workers", "py", "wardrobe", "import_piece.py")
	args := []string{
		"--background",
		"--python", script,
		"--",
		"--src", opts.SrcPath,
		"--slot", opts.Slot,
		"--id", opts.ID,
		"--out-dir", wDir,
	}
	if opts.Label != "" {
		args = append(args, "--label", opts.Label)
	}
	if opts.Tags != "" {
		args = append(args, "--tags", opts.Tags)
	}
	if opts.Source != "" {
		args = append(args, "--source", opts.Source)
	}
	if opts.Prompt != "" {
		args = append(args, "--prompt", opts.Prompt)
	}
	if opts.TargetTris > 0 {
		args = append(args, "--target-tris", fmt.Sprintf("%d", opts.TargetTris))
	}
	if opts.VoxelSize > 0 {
		args = append(args, "--voxel-size", fmt.Sprintf("%.5f", opts.VoxelSize))
	}
	if opts.UVAngle > 0 {
		args = append(args, "--uv-angle", fmt.Sprintf("%.2f", opts.UVAngle))
	}
	if opts.TexSize > 0 {
		args = append(args, "--tex-size", fmt.Sprintf("%d", opts.TexSize))
	}
	if opts.NoRemesh {
		args = append(args, "--no-remesh")
	}
	if opts.NoBake {
		args = append(args, "--no-bake")
	}
	addOptFloat := func(flagName string, val *float64) {
		if val != nil {
			args = append(args, flagName, fmt.Sprintf("%.4f", *val))
		}
	}
	addOptFloat("--rot-x", opts.RotX)
	addOptFloat("--rot-y", opts.RotY)
	addOptFloat("--rot-z", opts.RotZ)
	addOptFloat("--scale-x", opts.ScaleX)
	addOptFloat("--scale-y", opts.ScaleY)
	addOptFloat("--scale-z", opts.ScaleZ)
	addOptFloat("--offset-x", opts.OffsetX)
	addOptFloat("--offset-y", opts.OffsetY)
	addOptFloat("--offset-z", opts.OffsetZ)

	cmd := exec.CommandContext(ctx, "blender", args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("blender import_piece.py failed: %w\n%s", err, string(out))
	}
	const marker = "WARDROBE_IMPORT_JSON:"
	lines := strings.Split(string(out), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if strings.HasPrefix(line, marker) {
			var res map[string]any
			if jErr := json.Unmarshal([]byte(strings.TrimPrefix(line, marker)), &res); jErr != nil {
				return nil, fmt.Errorf("parse import_piece output JSON: %w", jErr)
			}
			if opts.Slot == "hair" {
				if wigAudit, aErr := AuditWigPiece(wDir, opts.ID); aErr == nil {
					res["wigFit"] = wigAudit
				}
			}
			return res, nil
		}
	}
	return nil, fmt.Errorf("import_piece.py did not emit %s:\n%s", marker, string(out))
}

// GenerateOptions configures local ComfyUI 3D generation (`blip3d`, `pixal3d-mv`, or `hunyuan-mv`)
// followed by headless Blender decimation/UV-unwrap/import.
type GenerateOptions struct {
	ImportOptions
	Backend    string // "blip3d" (default), "pixal3d-mv", or "hunyuan-mv"
	ComfyURL   string
	Seed       int64
	ImagePaths []string
	FrontImage string
	LeftImage  string
	BackImage  string
	RightImage string
	MirrorSide bool // When true and Left is provided without Right, horizontally mirror Left -> Right
}

// Generate runs the selected local ComfyUI 3D backend (`blip3d`, `pixal3d-mv`, or `hunyuan-mv`),
// downloads the raw GLB to sources/, and imports + decimates it into the wardrobe library.
func Generate(ctx context.Context, opts GenerateOptions) (map[string]any, error) {
	if !IsValidSlot(opts.Slot) {
		return nil, fmt.Errorf("invalid wardrobe slot %q (valid: %s)", opts.Slot, strings.Join(ValidSlots, ", "))
	}
	if strings.TrimSpace(opts.ID) == "" {
		return nil, fmt.Errorf("wardrobe generate requires non-empty id")
	}
	backend := strings.TrimSpace(strings.ToLower(opts.Backend))
	if backend == "" {
		backend = "blip3d"
	}
	if !IsValidBackend(backend) {
		return nil, fmt.Errorf("invalid wardrobe backend %q (valid: %s)", backend, strings.Join(ValidBackends, ", "))
	}
	mv := ResolveMultiviewSet(opts)
	if backend == "blip3d" {
		if strings.TrimSpace(opts.Prompt) == "" && len(opts.ImagePaths) == 0 && mv.NonEmptyCount() == 0 {
			return nil, fmt.Errorf("wardrobe generate (blip3d) requires --prompt and/or --image")
		}
	} else if mv.NonEmptyCount() == 0 {
		return nil, fmt.Errorf("wardrobe generate (%s) requires at least one image via --front/--left/--back/--right or --image", backend)
	}

	wDir := opts.WardrobeDir
	if wDir == "" {
		wDir = ResolveDir(opts.RepoRoot)
	}
	srcDir := filepath.Join(wDir, "sources")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		return nil, err
	}

	comfyURL := opts.ComfyURL
	if comfyURL == "" {
		comfyURL = "http://192.168.1.20:8188"
	}
	client := comfy.NewClient(comfyURL)
	prefix := fmt.Sprintf("wardrobe_%s_%s", opts.Slot, opts.ID)

	var (
		graph       map[string]any
		sourceTag   string
		autoNoRemesh bool
		autoNoBake   bool
	)

	uploadMV := func(prep MVUpload) (MultiviewSet, error) {
		out := MultiviewSet{}
		var err error
		if prep.Front != "" {
			if out.Front, err = client.UploadImage(ctx, prep.Front, 3); err != nil {
				return out, fmt.Errorf("upload front view: %w", err)
			}
		}
		if prep.Left != "" {
			if out.Left, err = client.UploadImage(ctx, prep.Left, 3); err != nil {
				return out, fmt.Errorf("upload left view: %w", err)
			}
		}
		if prep.Back != "" {
			if out.Back, err = client.UploadImage(ctx, prep.Back, 3); err != nil {
				return out, fmt.Errorf("upload back view: %w", err)
			}
		}
		if prep.Right != "" {
			if out.Right, err = client.UploadImage(ctx, prep.Right, 3); err != nil {
				return out, fmt.Errorf("upload right view: %w", err)
			}
		}
		return out, nil
	}

	switch backend {
	case "blip3d":
		imgPaths := opts.ImagePaths
		if len(imgPaths) == 0 && mv.NonEmptyCount() > 0 {
			for _, p := range []string{mv.Front, mv.Left, mv.Back, mv.Right} {
				if p != "" {
					imgPaths = append(imgPaths, p)
				}
			}
		}
		var uploaded []string
		for _, imgPath := range imgPaths {
			up, err := client.UploadImage(ctx, imgPath, 3)
			if err != nil {
				return nil, fmt.Errorf("upload %s to ComfyUI: %w", imgPath, err)
			}
			uploaded = append(uploaded, up)
		}
		graph = comfy.BuildBLIP3DGraph(comfy.BLIP3DOptions{
			Prompt:         opts.Prompt,
			Images:         uploaded,
			Seed:           opts.Seed,
			FilenamePrefix: prefix,
		})
		if len(uploaded) == 0 {
			sourceTag = "blip3d-text"
		} else if len(uploaded) == 1 {
			sourceTag = "blip3d-image"
		} else {
			sourceTag = "blip3d-multiview"
		}

	case "pixal3d-mv":
		prepDir := filepath.Join(srcDir, fmt.Sprintf("%s_%s_prep_pixal3d", opts.Slot, opts.ID))
		prepped, err := PrepareMultiviewImages(mv, prepDir, prefix, color.RGBA{R: 0, G: 0, B: 0, A: 255}, 1.10, opts.MirrorSide)
		if err != nil {
			return nil, fmt.Errorf("prepare pixal3d-mv views: %w", err)
		}
		up, err := uploadMV(MVUpload(prepped))
		if err != nil {
			return nil, err
		}
		graph = comfy.BuildPixal3DMVGraph(comfy.Pixal3DMVOptions{
			Front:          up.Front,
			Left:           up.Left,
			Back:           up.Back,
			Right:          up.Right,
			Seed:           opts.Seed,
			FilenamePrefix: prefix + "_pixal3d",
		})
		sourceTag = "pixal3d-mv"
		// Pixal3D MV already runs watertight RemeshMesh(512, solid); preserve open hollow cuffs/straps
		autoNoRemesh = opts.VoxelSize == 0

	case "hunyuan-mv":
		prepDir := filepath.Join(srcDir, fmt.Sprintf("%s_%s_prep_hunyuan", opts.Slot, opts.ID))
		prepped, err := PrepareMultiviewImages(mv, prepDir, prefix, color.RGBA{R: 255, G: 255, B: 255, A: 255}, 1.15, opts.MirrorSide)
		if err != nil {
			return nil, fmt.Errorf("prepare hunyuan-mv views: %w", err)
		}
		up, err := uploadMV(MVUpload(prepped))
		if err != nil {
			return nil, err
		}
		graph = comfy.BuildHunyuan3DMVGraph(comfy.Hunyuan3DMVOptions{
			Front:          up.Front,
			Left:           up.Left,
			Back:           up.Back,
			Right:          up.Right,
			Seed:           opts.Seed,
			FilenamePrefix: prefix + "_hunyuan",
		})
		sourceTag = "hunyuan3d-v2-mv"
		// Hunyuan3D v2 MV outputs a sharp watertight untextured mesh (ideal for VDTM retexturing)
		autoNoRemesh = opts.VoxelSize == 0
		autoNoBake = true
	}

	pid, err := client.QueuePrompt(ctx, graph)
	if err != nil {
		return nil, fmt.Errorf("queue %s: %w", backend, err)
	}
	outs, err := client.WaitForOutputs(ctx, pid)
	if err != nil {
		return nil, fmt.Errorf("wait %s (%s): %w", backend, pid, err)
	}
	var glbOut *comfy.OutputImage
	for i := range outs {
		if strings.HasSuffix(strings.ToLower(outs[i].Filename), ".glb") {
			glbOut = &outs[i]
			break
		}
	}
	if glbOut == nil && len(outs) > 0 {
		glbOut = &outs[0]
	}
	if glbOut == nil {
		return nil, fmt.Errorf("%s prompt %s produced no GLB output", backend, pid)
	}

	rawGLB := filepath.Join(srcDir, fmt.Sprintf("%s_%s_raw.glb", opts.Slot, opts.ID))
	if err := client.DownloadImage(ctx, *glbOut, rawGLB); err != nil {
		return nil, fmt.Errorf("download %s GLB: %w", backend, err)
	}

	imp := opts.ImportOptions
	imp.WardrobeDir = wDir
	imp.SrcPath = rawGLB
	if imp.Source == "" {
		imp.Source = sourceTag
	}
	if autoNoRemesh {
		imp.NoRemesh = true
	}
	if autoNoBake {
		imp.NoBake = true
	}
	return Import(ctx, imp)
}

// MVUpload aliases MultiviewSet for internal upload helper readability.
type MVUpload = MultiviewSet

// ApplyOptions configures fitting wardrobe pieces onto an asset's orbit/vdtm/proxy.glb.
type ApplyOptions struct {
	RepoRoot    string
	WardrobeDir string
	OverlayDirs []string
	AssetDir    string
	Slots       map[string]string // Optional override; if empty, reads parahuman.json "wardrobe"
	RenderProof bool
}

// Apply fits, mirrors, skins, and UV-packs the chosen wardrobe pieces onto orbit/vdtm/proxy.glb.
func Apply(ctx context.Context, opts ApplyOptions) (map[string]any, error) {
	wDir := opts.WardrobeDir
	if wDir == "" {
		wDir = ResolveDir(opts.RepoRoot)
	}
	searchDirs := append([]string{wDir}, opts.OverlayDirs...)
	slots := opts.Slots
	if len(slots) == 0 {
		var err error
		slots, err = ReadAssetWardrobe(opts.AssetDir)
		if err != nil {
			return nil, err
		}
	}
	if len(slots) == 0 {
		return map[string]any{"ok": true, "skipped": true, "applied": map[string]any{}}, nil
	}
	// Validate every requested slot & verify piece file exists across base + overlay dirs before shelling out
	slotKeys := make([]string, 0, len(slots))
	for k := range slots {
		slotKeys = append(slotKeys, k)
	}
	sort.Strings(slotKeys)
	for _, slot := range slotKeys {
		if !IsValidSlot(slot) {
			return nil, fmt.Errorf("invalid wardrobe slot %q (must be lowercase slug)", slot)
		}
		pieceID := strings.TrimSpace(slots[slot])
		if _, ok := ResolvePieceDir(searchDirs, slot, pieceID); !ok {
			return nil, fmt.Errorf("wardrobe piece %s/%s not found in %v", slot, pieceID, searchDirs)
		}
	}

	wJSON, err := json.Marshal(slots)
	if err != nil {
		return nil, err
	}
	script := filepath.Join(opts.RepoRoot, "workers", "py", "wardrobe", "fit_wardrobe.py")
	args := []string{
		script,
		"--asset-dir", opts.AssetDir,
		"--wardrobe-dir", wDir,
		"--wardrobe-json", string(wJSON),
	}
	for _, od := range opts.OverlayDirs {
		if strings.TrimSpace(od) != "" {
			args = append(args, "--overlay-dir", od)
		}
	}
	if opts.RenderProof {
		args = append(args, "--proof")
	}
	cmd := exec.CommandContext(ctx, "python3", args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("fit_wardrobe.py failed: %w\n%s", err, string(out))
	}
	var res map[string]any
	if err := json.Unmarshal(out, &res); err != nil {
		// Try last non-empty line if there was stderr/stdout chatter
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		if err2 := json.Unmarshal([]byte(lines[len(lines)-1]), &res); err2 != nil {
			return nil, fmt.Errorf("parse fit_wardrobe output: %w\n%s", err, string(out))
		}
	}
	return res, nil
}

// ValidateOptions configures running the quantitative wardrobe alignment & topology validation gate.
type ValidateOptions struct {
	RepoRoot    string
	WardrobeDir string
	RefAssetDir string
	Slot        string
	ID          string
	All         bool
	OutPNG      string
}

// Validate runs `workers/py/wardrobe/validate_piece.py` and returns the structured pass/fail report.
func Validate(ctx context.Context, opts ValidateOptions) (map[string]any, error) {
	wDir := opts.WardrobeDir
	if wDir == "" {
		wDir = ResolveDir(opts.RepoRoot)
	}
	refAsset := opts.RefAssetDir
	if refAsset == "" {
		refAsset = filepath.Join(opts.RepoRoot, "workspace", "characters", "vdtm_smoke_ranger")
	}
	script := filepath.Join(opts.RepoRoot, "workers", "py", "wardrobe", "validate_piece.py")
	args := []string{script, "--wardrobe-dir", wDir, "--ref-asset", refAsset}
	if opts.All {
		args = append(args, "--all")
	} else {
		if !IsValidSlot(opts.Slot) {
			return nil, fmt.Errorf("invalid wardrobe slot %q (valid: %s)", opts.Slot, strings.Join(ValidSlots, ", "))
		}
		if strings.TrimSpace(opts.ID) == "" {
			return nil, fmt.Errorf("wardrobe validate requires --id <id> or --all")
		}
		args = append(args, "--slot", opts.Slot, "--id", opts.ID)
		if opts.OutPNG != "" {
			args = append(args, "--out", opts.OutPNG)
		}
	}

	cmd := exec.CommandContext(ctx, "python3", args...)
	out, runErr := cmd.CombinedOutput()
	var res map[string]any
	trimmed := strings.TrimSpace(string(out))
	if err := json.Unmarshal([]byte(trimmed), &res); err != nil {
		lines := strings.Split(trimmed, "\n")
		if len(lines) == 0 || json.Unmarshal([]byte(lines[len(lines)-1]), &res) != nil {
			if runErr != nil {
				return nil, fmt.Errorf("validate_piece.py failed: %w\n%s", runErr, trimmed)
			}
			return nil, fmt.Errorf("parse validate_piece output: %w\n%s", err, trimmed)
		}
	}
	return res, nil
}
