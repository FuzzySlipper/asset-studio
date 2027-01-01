package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/feed"
	"github.com/FuzzySlipper/asset-studio/internal/server"
)

type secondaryPropJob struct {
	PropPreset string         `json:"propPreset,omitempty"`
	PropURL    string         `json:"propUrl,omitempty"`
	Grip       map[string]any `json:"grip,omitempty"`
	WeaponRig  map[string]any `json:"weaponRig,omitempty"`
	Socket     map[string]any `json:"socket,omitempty"`
	MuzzleAxis []float64      `json:"muzzleAxis,omitempty"`
	Side       string         `json:"side,omitempty"`
}

type motionPreviewJob struct {
	Spec             map[string]any `json:"spec,omitempty"`
	GlbURL           string         `json:"glbUrl,omitempty"`
	ClipsGlbURL      string         `json:"clipsGlbUrl,omitempty"`
	CharacterGlbURL  string         `json:"characterGlbUrl,omitempty"`
	Clip             string         `json:"clip,omitempty"`
	ShowSkeleton     bool           `json:"showSkeleton,omitempty"`
	Label            string         `json:"label,omitempty"`
	RefLabel         string         `json:"refLabel,omitempty"`
	PacksURL         string         `json:"packsUrl,omitempty"`
	ParahumanDataURL string         `json:"parahumanDataUrl,omitempty"`
	Recipe           map[string]any `json:"recipe,omitempty"`
	Headless         *bool          `json:"headless,omitempty"`
	FpsCamera        map[string]any `json:"fpsCamera,omitempty"`
	Preset           string         `json:"preset,omitempty"`
	Surface          string         `json:"surface,omitempty"`
	Quality          string         `json:"quality,omitempty"`
	Times            []float64      `json:"times"`
	Views            []string       `json:"views,omitempty"`
	Azimuth          *float64       `json:"azimuth,omitempty"`
	Elevation        *float64       `json:"elevation,omitempty"`
	CellSize         int            `json:"cellSize,omitempty"`
	Title            string         `json:"title,omitempty"`
	FocusBone        string         `json:"focusBone,omitempty"`
	PropPreset       string            `json:"propPreset,omitempty"`
	PropURL          string            `json:"propUrl,omitempty"`
	Grip             map[string]any    `json:"grip,omitempty"`
	WeaponRig        map[string]any    `json:"weaponRig,omitempty"`
	SecondaryProp    *secondaryPropJob `json:"secondaryProp,omitempty"`
	StationProps     bool              `json:"stationProps,omitempty"`
	ShowWeaponGizmos bool           `json:"showWeaponGizmos,omitempty"`
	Clean              bool           `json:"clean,omitempty"`
	KeepFloorGrid      bool           `json:"keepFloorGrid,omitempty"`
	QuadGrid           bool           `json:"quadGrid,omitempty"`
	Station            map[string]any `json:"station,omitempty"`
	DiagnosticsOverlay bool           `json:"diagnosticsOverlay,omitempty"`
	LoopCycles         int            `json:"loopCycles,omitempty"`
	Sequence           map[string]any `json:"sequence,omitempty"`
	Socket             map[string]any `json:"socket,omitempty"`
	MuzzleAxis       []float64      `json:"muzzleAxis,omitempty"`
	AnchorDoc        map[string]any `json:"anchorDoc,omitempty"`
	AnchorAt         *float64       `json:"anchorAt,omitempty"`
	AnchorAtMark     string         `json:"anchorAtMark,omitempty"`
	VideoMode        bool           `json:"videoMode,omitempty"`
	VideoFPS         int            `json:"videoFps,omitempty"`
	FrameUploadURL   string         `json:"frameUploadUrl,omitempty"`
	RefURL           string         `json:"refUrl,omitempty"`
	RefClip          string         `json:"refClip,omitempty"`
	RefMode          string         `json:"refMode,omitempty"`
	ResultURL        string         `json:"resultUrl"`
}

func resolveSpecAnchorForPreview(spec map[string]any, specPath string) (map[string]any, *float64, string, error) {
	if spec == nil {
		return nil, nil, "", nil
	}
	rawAnchor, ok := spec["anchor"]
	if !ok || rawAnchor == nil {
		return nil, nil, "", nil
	}
	var fileRef string
	var atVal *float64
	var atMark string
	switch v := rawAnchor.(type) {
	case string:
		fileRef = strings.TrimSpace(v)
	case map[string]any:
		if f, ok := v["file"].(string); ok {
			fileRef = strings.TrimSpace(f)
		}
		if a, ok := v["at"].(float64); ok {
			vv := a
			atVal = &vv
		}
		if m, ok := v["atMark"].(string); ok {
			atMark = strings.TrimSpace(m)
		}
	}
	if fileRef == "" {
		return nil, nil, "", nil
	}
	if idx := strings.Index(fileRef, "#"); idx >= 0 {
		if atMark == "" {
			atMark = strings.TrimSpace(fileRef[idx+1:])
		}
		fileRef = strings.TrimSpace(fileRef[:idx])
	}
	if !filepath.IsAbs(fileRef) && specPath != "" {
		fileRef = filepath.Join(filepath.Dir(specPath), fileRef)
	}
	abs, err := filepath.Abs(fileRef)
	if err != nil {
		return nil, nil, "", err
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		return nil, nil, "", fmt.Errorf("read anchor %s: %w", abs, err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, nil, "", fmt.Errorf("parse anchor %s: %w", abs, err)
	}
	return doc, atVal, atMark, nil
}

type fpsContextFile struct {
	Schema       string         `json:"schema"`
	Name         string         `json:"name,omitempty"`
	Rig          string         `json:"rig,omitempty"`
	Camera       map[string]any `json:"camera,omitempty"`
	CharacterGlb string         `json:"characterGlb,omitempty"`
	RecipeJSON   string         `json:"recipeJson,omitempty"`
	Roster       []string       `json:"roster,omitempty"`
	WeaponGlb    string         `json:"weaponGlb,omitempty"`
	WeaponRig    string         `json:"weaponRig,omitempty"`
	Socket       map[string]any `json:"socket,omitempty"`
	Alignment    map[string]any `json:"alignment,omitempty"`
	// ClipOffsets adds `[right, up, forward]` metres to camera.fpsOffset for clips whose name starts with the key.
	ClipOffsets map[string][3]float64 `json:"clipOffsets,omitempty"`
	// ClipTilts tilts the body for clips whose name starts with the key, on top of ClipOffsets.
	ClipTilts map[string]fpsClipTilt `json:"clipTilts,omitempty"`
}

// fpsClipTilt is a tilt a game gives the arms at runtime: PitchDeg up (negative lowers the muzzle) about a point
// `[right, up, forward]` metres from the eye, usually the shoulder, before the clip's offset moves it.
type fpsClipTilt struct {
	PitchDeg float64    `json:"pitchDeg"`
	About    [3]float64 `json:"about"`
}

func resolveContextRelPath(baseDir, raw string) string {
	p := strings.TrimSpace(raw)
	if p == "" || filepath.IsAbs(p) {
		return p
	}
	return filepath.Join(baseDir, p)
}

func loadFpsContextFile(path string) (*fpsContextFile, error) {
	abs, err := filepath.Abs(strings.TrimSpace(path))
	if err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		return nil, fmt.Errorf("read --fps-context %s: %w", abs, err)
	}
	var ctx fpsContextFile
	if err := json.Unmarshal(raw, &ctx); err != nil {
		return nil, fmt.Errorf("parse --fps-context %s: %w", abs, err)
	}
	baseDir := filepath.Dir(abs)
	ctx.CharacterGlb = resolveContextRelPath(baseDir, ctx.CharacterGlb)
	ctx.RecipeJSON = resolveContextRelPath(baseDir, ctx.RecipeJSON)
	if w := strings.TrimSpace(ctx.WeaponGlb); w != "" && (strings.HasSuffix(strings.ToLower(w), ".glb") || strings.HasSuffix(strings.ToLower(w), ".gltf")) {
		ctx.WeaponGlb = resolveContextRelPath(baseDir, w)
	}
	ctx.WeaponRig = resolveContextRelPath(baseDir, ctx.WeaponRig)
	return &ctx, nil
}

func parseAxisShorthandGo(raw string) ([]float64, error) {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, " ", "")
	switch s {
	case "+x", "x", "right":
		return []float64{1, 0, 0}, nil
	case "-x", "left":
		return []float64{-1, 0, 0}, nil
	case "+y", "y", "up":
		return []float64{0, 1, 0}, nil
	case "-y", "down":
		return []float64{0, -1, 0}, nil
	case "+z", "z", "forward", "fwd":
		return []float64{0, 0, 1}, nil
	case "-z", "back", "backward":
		return []float64{0, 0, -1}, nil
	}
	vec, err := parseFloatList(raw)
	if err != nil || len(vec) != 3 {
		return nil, fmt.Errorf("expected axis shorthand (+X|-X|+Y|-Y|+Z|-Z) or x,y,z (got %q)", raw)
	}
	return vec, nil
}

func parseAspectGo(raw string) (float64, error) {
	s := strings.TrimSpace(raw)
	if strings.Contains(s, ":") || strings.Contains(s, "/") {
		sep := ":"
		if strings.Contains(s, "/") {
			sep = "/"
		}
		parts := strings.Split(s, sep)
		if len(parts) == 2 {
			a, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
			b, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
			if err1 == nil && err2 == nil && a > 0 && b > 0 {
				return a / b, nil
			}
		}
		return 0, fmt.Errorf("invalid aspect ratio %q (use e.g. 16:9 or 1.778)", raw)
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || v <= 0.2 || v >= 10 {
		return 0, fmt.Errorf("invalid aspect ratio %q (use e.g. 16:9 or 1.778)", raw)
	}
	return v, nil
}

type motionPreviewJobResult struct {
	OK         bool               `json:"ok"`
	Error      string             `json:"error,omitempty"`
	PNG        string             `json:"png,omitempty"`
	Width      int                `json:"width,omitempty"`
	Height     int                `json:"height,omitempty"`
	FrameCount int                `json:"frameCount,omitempty"`
	VideoFPS   int                `json:"videoFps,omitempty"`
	Duration   float64            `json:"duration,omitempty"`
	Marks      map[string]float64 `json:"marks,omitempty"`
	Events     []map[string]any   `json:"events,omitempty"`
	Cells      json.RawMessage    `json:"cells,omitempty"`
	Report     *motionReport      `json:"report,omitempty"`
}

type motionPreviewOutput struct {
	OK         bool            `json:"ok"`
	Out        string          `json:"out"`
	Sidecar    string          `json:"sidecar"`
	Width      int             `json:"width"`
	Height     int             `json:"height"`
	Bytes      int             `json:"bytes"`
	Video      bool            `json:"video,omitempty"`
	FrameCount int             `json:"frameCount,omitempty"`
	VideoFPS   int             `json:"videoFps,omitempty"`
	Duration   float64         `json:"duration,omitempty"`
	Cells      json.RawMessage `json:"cells,omitempty"`
	Report     *motionReport   `json:"report,omitempty"`
	FeedURL    string          `json:"feedUrl,omitempty"`
	SpecPath   string          `json:"specPath,omitempty"`
}

const previewIndexHTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Motion Preview</title></head>
<body style="margin:0;background:#16181c;color:#e8eaed;font-family:sans-serif">
<pre id="status">Loading...</pre>
<script type="module">
import { runMotionPreviewFromUrl } from '/embed/motion-preview.bundle.mjs';
const el = document.getElementById('status');
try {
  const res = await runMotionPreviewFromUrl('/job.json');
  el.textContent = res.ok ? 'OK ' + res.width + 'x' + res.height : 'ERROR: ' + (res.error || 'unknown');
} catch (err) {
  el.textContent = 'FATAL: ' + (err && err.stack ? err.stack : String(err));
  try {
    await fetch('/result', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: false, error: String(err && err.stack ? err.stack : err) }),
    });
  } catch {}
}
</script>
</body>
</html>
`

func findChromium() (string, error) {
	if env := strings.TrimSpace(os.Getenv("STUDIO_CHROMIUM")); env != "" {
		if _, err := os.Stat(env); err == nil {
			return env, nil
		}
		return "", fmt.Errorf("STUDIO_CHROMIUM=%q does not exist", env)
	}
	for _, name := range []string{"chromium", "google-chrome", "chromium-browser", "chrome"} {
		if p, err := exec.LookPath(name); err == nil {
			return p, nil
		}
	}
	return "", fmt.Errorf("no Chromium binary found (set STUDIO_CHROMIUM or put chromium on PATH)")
}

func parseFloatList(s string) ([]float64, error) {
	parts := strings.Split(s, ",")
	out := make([]float64, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		v, err := strconv.ParseFloat(p, 64)
		if err != nil {
			return nil, fmt.Errorf("invalid time %q: %w", p, err)
		}
		out = append(out, v)
	}
	return out, nil
}

// holdsAuthoredJSON reports whether path is a spec, weapon rig or other document with a schema. A picture's
// sidecar must not replace one that happens to share its name.
func holdsAuthoredJSON(path string) bool {
	raw, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	var doc struct {
		Schema string `json:"schema"`
	}
	return json.Unmarshal(raw, &doc) == nil && doc.Schema != ""
}

func runMotionPreview(args []string) error {
	takes := map[string]bool{
		"--out": true, "-out": true,
		"--glb": true, "-glb": true,
		"--clips-glb": true, "-clips-glb": true,
		"--character-glb": true, "-character-glb": true,
		"--fps-context": true, "-fps-context": true,
		"--clip": true, "-clip": true,
		"--label": true, "-label": true,
		"--ref-label": true, "-ref-label": true,
		"--at": true, "-at": true,
		"--times": true, "-times": true,
		"--views": true, "-views": true,
		"--azimuth": true, "-azimuth": true,
		"--elevation": true, "-elevation": true,
		"--surface": true, "-surface": true,
		"--preset": true, "-preset": true,
		"--recipe": true, "-recipe": true,
		"--fps-fov": true, "-fps-fov": true,
		"--fps-near": true, "-fps-near": true,
		"--fps-aspect": true, "-fps-aspect": true,
		"--eye-height": true, "-eye-height": true,
		"--eye-offset": true, "-eye-offset": true,
		"--fps-offset": true, "-fps-offset": true,
		"--quality": true, "-quality": true,
		"--size": true, "-size": true,
		"--title": true, "-title": true,
		"--focus": true, "-focus": true,
		"--prop": true, "-prop": true,
		"--grip": true, "-grip": true,
		"--weapon-rig": true, "-weapon-rig": true,
		"--socket-json": true, "-socket-json": true,
		"--muzzle-axis": true, "-muzzle-axis": true,
		"--prop-l": true, "-prop-l": true,
		"--grip-l": true, "-grip-l": true,
		"--weapon-rig-l": true, "-weapon-rig-l": true,
		"--socket-l": true, "-socket-l": true,
		"--muzzle-axis-l": true, "-muzzle-axis-l": true,
		"--ref": true, "-ref": true,
		"--ref-clip": true, "-ref-clip": true,
		"--ref-mode": true, "-ref-mode": true,
		"--packs": true, "-packs": true,
		"--station": true, "-station": true,
		"--sequence": true, "-sequence": true,
		"--loop-cycles": true, "-loop-cycles": true,
		"--timeout": true, "-timeout": true,
		"--video-fps": true, "-video-fps": true,
	}
	flags, pos := splitFlagsAndPositionals(args, takes)
	fs := flag.NewFlagSet("motion preview", flag.ExitOnError)
	outPath := fs.String("out", "", "Output contact sheet .png (or .mp4/.webm with --video) path (required)")
	glbFlag := fs.String("glb", "", "Optional animated/creature GLB path (zero-server GLB preview mode)")
	clipsGlbFlag := fs.String("clips-glb", "", "Optional separate animation clip-pack GLB path (plays clips onto --glb or --character-glb)")
	characterGlbFlag := fs.String("character-glb", "", "Optional target character GLB (e.g. Parabot or exported Parahuman) to retarget a .motion.json spec onto for WYSIWYG preview")
	fpsContextFlag := fs.String("fps-context", "", "Optional per-project fps-context/1 JSON (camera, characterGlb/recipeJson, weaponGlb/weaponRig, socket)")
	clipName := fs.String("clip", "", "Clip name inside --glb (defaults to first animation clip)")
	clean := fs.Bool("clean", false, "Plain frames for a critic: no title, labels, reticle, aim HUD, gizmos or grid (see `studio motion critique`)")
	floorGrid := fs.Bool("floor-grid", false, "Keep the 25 cm floor grid visible even with --clean (for third-person video critique)")
	stationArg := fs.String("station", "", "Optional station-spec/1 JSON path or built-in ID (anvil_work|chair_table|crate_2h|workbench_standing)")
	sequencePath := fs.String("sequence", "", "Optional motion-sequence/1 JSON file to stitch clips in --video mode")
	loopCycles := fs.Int("loop-cycles", 1, "Repeat clip N times sequentially in --video mode (e.g. 3 for loop-seam critique)")
	diagnosticsOverlay := fs.Bool("diagnostics", false, "Author-only overlay: jerk trails, green/red foot contact dots, and CoM plumb-line (never shown in --clean)")
	showSkeleton := fs.Bool("skeleton", false, "Overlay/force articulated bone-capsule rig visualization in GLB preview mode")
	labelFlag := fs.String("label", "", "Optional primary label badge in GLB preview mode")
	refLabelFlag := fs.String("ref-label", "", "Optional reference label badge in GLB preview mode")
	atTime := fs.Float64("at", 0, "Single timestamp in seconds")
	timesStr := fs.String("times", "", "Comma-separated timestamps in seconds (filmstrip)")
	viewsStr := fs.String("views", "", "Comma-separated view names or sets (turnaround, fps, fps+side, grip-proof, 2h-proof, hand-eye, hand-palm, hand-fingers, hand-thumb, hand-back, side, front, right, back, left, three-quarter-left, three-quarter-right, top)")
	azimuth := fs.Float64("azimuth", 0, "Custom camera azimuth in degrees (0 = facing camera, positive = camera moves to character's left)")
	elevation := fs.Float64("elevation", 8, "Camera elevation in degrees above horizon")
	surface := fs.String("surface", "mannequin", "Surface mode (stick|mannequin|blockout|styled)")
	preset := fs.String("preset", "mpfb-wayfarer", "MPFB2 preset ID")
	recipePath := fs.String("recipe", "", "Optional parahuman.json recipe file (loads body/outfit params, wardrobe, and garment textures)")
	headless := fs.Bool("headless", false, "Hide head/neck skin & head wardrobe slots (auto-enabled on fps views)")
	fpsFov := fs.Float64("fps-fov", 75, "Vertical FOV in degrees for fps views")
	fpsNear := fs.Float64("fps-near", 0.05, "Near clip plane in metres for fps views")
	fpsAspect := fs.String("fps-aspect", "", "Viewport aspect ratio for fps views (e.g. 16:9, 21:9)")
	eyeHeight := fs.Float64("eye-height", 0, "Explicit model-space FPS camera eye height in metres (e.g. 1.32)")
	eyeOffsetStr := fs.String("eye-offset", "", "Model-space FPS eye offset in metres: x,y,z")
	fpsOffsetStr := fs.String("fps-offset", "", "Body-to-camera FPS offset in metres: right,up,forward (matches game fps_offset, e.g. 0,-0.4,-0.28)")
	quality := fs.String("quality", "medium", "Mesh quality (low|medium|high)")
	cellSize := fs.Int("size", 384, "Cell size in pixels")
	title := fs.String("title", "", "Optional contact sheet title")
	focusBone := fs.String("focus", "", "Optional bone name to frame closely (e.g. hand_r, head)")
	propArg := fs.String("prop", "", "Optional held weapon proxy preset (sword|pistol|rifle|axe|dagger|hammer|tongs) or .glb path")
	gripPath := fs.String("grip", "", "Optional grip.json socket file from `studio motion grip`")
	weaponRigPath := fs.String("weapon-rig", "", "Optional weapon-rig/1 JSON sidecar (socket + aim axis + off-hand socket + parts + movingParts)")
	propLArg := fs.String("prop-l", "", "Optional secondary/left-hand prop proxy preset (tongs|hammer|dagger|...) or .glb path")
	gripLPath := fs.String("grip-l", "", "Optional left-hand grip.json socket file")
	weaponRigLPath := fs.String("weapon-rig-l", "", "Optional left-hand weapon-rig/1 JSON sidecar")
	socketLPath := fs.String("socket-l", "", "Optional left-hand socket JSON file or inline JSON")
	muzzleAxisLStr := fs.String("muzzle-axis-l", "", "Optional left-hand prop local axis (+Z|-Z|+Y|-Y|+X|-X|x,y,z)")
	stationProps := fs.Bool("station-props", false, "Auto-mount both station.props.R and station.props.L proxies when --station is set")
	weaponGizmos := fs.Bool("weapon-gizmos", false, "Render 3D WeaponRigGizmo overlay (cutting edge, grips, triggers, reload anchors, moving parts) on the mounted weapon")
	socketJSONPath := fs.String("socket-json", "", "Optional game socket JSON file (Tales {offset,rotation}, assets.json, grip.json, or weapon-rig/1)")
	muzzleAxisStr := fs.String("muzzle-axis", "", "Optional weapon-local muzzle/barrel axis (+Z|-Z|+Y|-Y|+X|-X|x,y,z)")
	refPath := fs.String("ref", "", "Optional reference animated GLB for comparison")
	refClip := fs.String("ref-clip", "", "Optional clip name inside --ref GLB")
	refMode := fs.String("ref-mode", "overlay", "Reference comparison mode (overlay|side-by-side)")
	packsDir := fs.String("packs", "", "Optional parahuman-data/packs directory")
	timeoutSec := fs.Int("timeout", 90, "Render timeout in seconds")
	videoFlag := fs.Bool("video", false, "Render looping MP4/WebM video proof instead of a static PNG contact sheet (auto-enabled for .mp4/.webm outputs)")
	videoFPS := fs.Int("video-fps", 30, "Framerate for --video output (10..60, e.g. 30 or 60)")
	audioCues := fs.Bool("audio-cues", false, "Synthesize crisp audio click/ping cues at marks.strike, marks.recover, and events[*].time in --video mode")
	publishFeed := fs.Bool("feed", false, "Publish rendered contact sheet or video to Studio Hub feed")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	quiet := fs.Bool("quiet", false, "Print nothing on success (used when another command renders the proof)")
	_ = fs.Parse(flags)

	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

	if *outPath == "" {
		return fmt.Errorf("motion preview: --out FILE.png is required")
	}

	var specPath string
	var spec map[string]any
	var glbAbs string
	var clipsGlbAbs string
	if strings.TrimSpace(*clipsGlbFlag) != "" {
		var err error
		clipsGlbAbs, err = filepath.Abs(strings.TrimSpace(*clipsGlbFlag))
		if err != nil {
			return err
		}
		if _, err := os.Stat(clipsGlbAbs); err != nil {
			return fmt.Errorf("motion preview: --clips-glb %s: %w", clipsGlbAbs, err)
		}
	}
	if strings.TrimSpace(*glbFlag) != "" {
		var err error
		glbAbs, err = filepath.Abs(strings.TrimSpace(*glbFlag))
		if err != nil {
			return err
		}
		if _, err := os.Stat(glbAbs); err != nil {
			return fmt.Errorf("motion preview: --glb %s: %w", glbAbs, err)
		}
	} else if len(pos) == 1 && (strings.HasSuffix(strings.ToLower(pos[0]), ".glb") || strings.HasSuffix(strings.ToLower(pos[0]), ".gltf")) {
		var err error
		glbAbs, err = filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		if _, err := os.Stat(glbAbs); err != nil {
			return fmt.Errorf("motion preview: %s: %w", glbAbs, err)
		}
	} else if clipsGlbAbs != "" {
		// Direct clip-pack preview mode (`--clips-glb clips.glb --character-glb arms.glb`)
	} else {
		if len(pos) != 1 {
			return fmt.Errorf("motion preview: expected one spec file, --glb FILE.glb, or --clips-glb FILE.glb")
		}
		var err error
		specPath, err = filepath.Abs(pos[0])
		if err != nil {
			return err
		}
		spec, err = readMotionSpec(specPath)
		if err != nil {
			return err
		}
	}

	var times []float64
	if visited["times"] && strings.TrimSpace(*timesStr) != "" {
		var err error
		times, err = parseFloatList(*timesStr)
		if err != nil {
			return err
		}
	} else {
		times = []float64{*atTime}
	}
	if len(times) == 0 {
		times = []float64{0}
	}

	var views []string
	if strings.TrimSpace(*viewsStr) != "" {
		for _, v := range strings.Split(*viewsStr, ",") {
			if v = strings.TrimSpace(v); v != "" {
				views = append(views, v)
			}
		}
	}

	repoRoot := findRepoRoot()
	bundlePath := filepath.Join(repoRoot, "dist", "embed", "motion-preview.bundle.mjs")
	if _, err := os.Stat(bundlePath); err != nil {
		return fmt.Errorf("motion preview bundle not found at %s (run `pnpm --filter @asset-studio/embed build`)", bundlePath)
	}

	pDir := strings.TrimSpace(*packsDir)
	if pDir == "" {
		pDir = filepath.Join(repoRoot, "packages", "parahuman-data", "packs")
	}
	if glbAbs == "" {
		if info, err := os.Stat(pDir); err != nil || !info.IsDir() {
			return fmt.Errorf("parahuman packs dir not found at %s (pass --packs)", pDir)
		}
	}

	chromeBin, err := findChromium()
	if err != nil {
		return err
	}

	var refAbs string
	if strings.TrimSpace(*refPath) != "" {
		refAbs, err = filepath.Abs(*refPath)
		if err != nil {
			return err
		}
		if _, err := os.Stat(refAbs); err != nil {
			return fmt.Errorf("reference GLB not found at %s: %w", refAbs, err)
		}
	}

	var fpsCtx *fpsContextFile
	if strings.TrimSpace(*fpsContextFlag) != "" {
		var err error
		fpsCtx, err = loadFpsContextFile(*fpsContextFlag)
		if err != nil {
			return err
		}
		if glbAbs != "" || clipsGlbAbs != "" {
			fpsCtx.applyClipOffset(*clipName)
		}
		if !visited["character-glb"] && strings.TrimSpace(*characterGlbFlag) == "" && fpsCtx.CharacterGlb != "" {
			*characterGlbFlag = fpsCtx.CharacterGlb
		}
		if !visited["recipe"] && strings.TrimSpace(*recipePath) == "" && fpsCtx.RecipeJSON != "" {
			*recipePath = fpsCtx.RecipeJSON
		}
		if !visited["prop"] && strings.TrimSpace(*propArg) == "" && fpsCtx.WeaponGlb != "" {
			*propArg = fpsCtx.WeaponGlb
		}
		if !visited["weapon-rig"] && strings.TrimSpace(*weaponRigPath) == "" && fpsCtx.WeaponRig != "" {
			*weaponRigPath = fpsCtx.WeaponRig
		}
	}

	var characterGlbAbs string
	if strings.TrimSpace(*characterGlbFlag) != "" {
		var err error
		characterGlbAbs, err = filepath.Abs(strings.TrimSpace(*characterGlbFlag))
		if err != nil {
			return err
		}
		if _, err := os.Stat(characterGlbAbs); err != nil {
			return fmt.Errorf("motion preview: --character-glb %s: %w", characterGlbAbs, err)
		}
	}

	var propAbs string
	propPreset := ""
	if p := strings.TrimSpace(*propArg); p != "" {
		lower := strings.ToLower(p)
		if strings.HasSuffix(lower, ".glb") || strings.HasSuffix(lower, ".gltf") {
			propAbs, err = filepath.Abs(p)
			if err != nil {
				return err
			}
			if _, err := os.Stat(propAbs); err != nil {
				return fmt.Errorf("prop GLB not found at %s: %w", propAbs, err)
			}
		} else {
			propPreset = lower
		}
	}

	var gripDoc map[string]any
	if g := strings.TrimSpace(*gripPath); g != "" {
		gAbs, err := filepath.Abs(g)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(gAbs)
		if err != nil {
			return fmt.Errorf("read --grip %s: %w", gAbs, err)
		}
		if err := json.Unmarshal(raw, &gripDoc); err != nil {
			return fmt.Errorf("parse --grip %s: %w", gAbs, err)
		}
	}

	var weaponRigDoc map[string]any
	if wr := strings.TrimSpace(*weaponRigPath); wr != "" {
		wAbs, err := filepath.Abs(wr)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(wAbs)
		if err != nil {
			return fmt.Errorf("read --weapon-rig %s: %w", wAbs, err)
		}
		if err := json.Unmarshal(raw, &weaponRigDoc); err != nil {
			return fmt.Errorf("parse --weapon-rig %s: %w", wAbs, err)
		}
	}

	var propLAbs string
	propLPreset := ""
	if p := strings.TrimSpace(*propLArg); p != "" {
		lower := strings.ToLower(p)
		if strings.HasSuffix(lower, ".glb") || strings.HasSuffix(lower, ".gltf") {
			propLAbs, err = filepath.Abs(p)
			if err != nil {
				return err
			}
			if _, err := os.Stat(propLAbs); err != nil {
				return fmt.Errorf("left-hand prop GLB not found at %s: %w", propLAbs, err)
			}
		} else {
			propLPreset = lower
		}
	}

	var gripLDoc map[string]any
	if g := strings.TrimSpace(*gripLPath); g != "" {
		gAbs, err := filepath.Abs(g)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(gAbs)
		if err != nil {
			return fmt.Errorf("read --grip-l %s: %w", gAbs, err)
		}
		if err := json.Unmarshal(raw, &gripLDoc); err != nil {
			return fmt.Errorf("parse --grip-l %s: %w", gAbs, err)
		}
	}

	var weaponRigLDoc map[string]any
	if wr := strings.TrimSpace(*weaponRigLPath); wr != "" {
		wAbs, err := filepath.Abs(wr)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(wAbs)
		if err != nil {
			return fmt.Errorf("read --weapon-rig-l %s: %w", wAbs, err)
		}
		if err := json.Unmarshal(raw, &weaponRigLDoc); err != nil {
			return fmt.Errorf("parse --weapon-rig-l %s: %w", wAbs, err)
		}
	}

	var socketLDoc map[string]any
	if sj := strings.TrimSpace(*socketLPath); sj != "" {
		if strings.HasPrefix(sj, "{") {
			if err := json.Unmarshal([]byte(sj), &socketLDoc); err != nil {
				return fmt.Errorf("parse inline --socket-l: %w", err)
			}
		} else {
			sAbs, err := filepath.Abs(sj)
			if err != nil {
				return err
			}
			raw, err := os.ReadFile(sAbs)
			if err != nil {
				return fmt.Errorf("read --socket-l %s: %w", sAbs, err)
			}
			if err := json.Unmarshal(raw, &socketLDoc); err != nil {
				return fmt.Errorf("parse --socket-l %s: %w", sAbs, err)
			}
		}
	}

	var muzzleAxisLVec []float64
	if strings.TrimSpace(*muzzleAxisLStr) != "" {
		muzzleAxisLVec, err = parseAxisShorthandGo(*muzzleAxisLStr)
		if err != nil {
			return fmt.Errorf("motion preview --muzzle-axis-l: %w", err)
		}
	}

	var socketDoc map[string]any
	if fpsCtx != nil && fpsCtx.Socket != nil {
		socketDoc = fpsCtx.Socket
	}
	if sj := strings.TrimSpace(*socketJSONPath); sj != "" {
		if strings.HasPrefix(sj, "{") {
			if err := json.Unmarshal([]byte(sj), &socketDoc); err != nil {
				return fmt.Errorf("parse inline --socket-json: %w", err)
			}
		} else {
			sAbs, err := filepath.Abs(sj)
			if err != nil {
				return err
			}
			raw, err := os.ReadFile(sAbs)
			if err != nil {
				return fmt.Errorf("read --socket-json %s: %w", sAbs, err)
			}
			if err := json.Unmarshal(raw, &socketDoc); err != nil {
				return fmt.Errorf("parse --socket-json %s: %w", sAbs, err)
			}
		}
	}

	var muzzleAxisVec []float64
	if strings.TrimSpace(*muzzleAxisStr) != "" {
		muzzleAxisVec, err = parseAxisShorthandGo(*muzzleAxisStr)
		if err != nil {
			return fmt.Errorf("motion preview --muzzle-axis: %w", err)
		}
	}

	// Start loopback-only HTTP server.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("loopback listen failed: %w", err)
	}
	baseURL := "http://" + ln.Addr().String()

	var recipeDoc map[string]any
	if strings.TrimSpace(*recipePath) != "" {
		rAbs, err := filepath.Abs(*recipePath)
		if err != nil {
			return err
		}
		raw, err := os.ReadFile(rAbs)
		if err != nil {
			return fmt.Errorf("read --recipe %s: %w", rAbs, err)
		}
		if err := json.Unmarshal(raw, &recipeDoc); err != nil {
			return fmt.Errorf("parse --recipe %s: %w", rAbs, err)
		}
		if err := server.LoadGnmIdentity(rAbs, recipeDoc); err != nil {
			return fmt.Errorf("load --recipe %s: %w", rAbs, err)
		}
		if !visited["surface"] {
			*surface = "styled"
		}
	}

	lowerOut := strings.ToLower(strings.TrimSpace(*outPath))
	videoMode := *videoFlag || strings.HasSuffix(lowerOut, ".mp4") || strings.HasSuffix(lowerOut, ".webm")
	if videoMode {
		if !visited["timeout"] && *timeoutSec < 420 {
			*timeoutSec = 420
		}
		if _, err := exec.LookPath("ffmpeg"); err != nil {
			return fmt.Errorf("motion preview --video requires ffmpeg on PATH: %w", err)
		}
	}

	anchorDoc, anchorAt, anchorAtMark, err := resolveSpecAnchorForPreview(spec, specPath)
	if err != nil {
		return err
	}

	framesDir := ""
	if videoMode {
		framesDir, err = os.MkdirTemp("", "studio-motion-frames-*")
		if err != nil {
			return err
		}
		defer func() { _ = os.RemoveAll(framesDir) }()
	}

	var stationDoc map[string]any
	if s := strings.TrimSpace(*stationArg); s != "" {
		if b, err := os.ReadFile(s); err == nil {
			if err := json.Unmarshal(b, &stationDoc); err != nil {
				return fmt.Errorf("motion preview --station %s: %w", s, err)
			}
		} else if builtin := builtinStationSpecMap(s); builtin != nil {
			stationDoc = builtin
		} else {
			return fmt.Errorf("motion preview --station %q: not a file or built-in station (anvil_work|chair_table|crate_2h|workbench_standing)", s)
		}
	}
	var sequenceDoc map[string]any
	if s := strings.TrimSpace(*sequencePath); s != "" {
		b, err := os.ReadFile(s)
		if err != nil {
			return fmt.Errorf("motion preview --sequence %s: %w", s, err)
		}
		if err := json.Unmarshal(b, &sequenceDoc); err != nil {
			return fmt.Errorf("motion preview --sequence %s: %w", s, err)
		}
		if glbAbs == "" {
			if seqGlb, ok := sequenceDoc["glb"].(string); ok && strings.TrimSpace(seqGlb) != "" {
				resolved := seqGlb
				if !filepath.IsAbs(resolved) {
					resolved = filepath.Join(filepath.Dir(s), resolved)
				}
				if abs, err := filepath.Abs(resolved); err == nil {
					glbAbs = abs
				}
			}
		}
	}

	isQuad := false
	for _, v := range views {
		if v == "quad" || v == "quad-2x2" {
			isQuad = true
		}
	}

	dataRoot := filepath.Join(repoRoot, "packages", "parahuman-data")
	job := motionPreviewJob{
		Spec:               spec,
		Clip:               strings.TrimSpace(*clipName),
		ShowSkeleton:       *showSkeleton,
		Label:              strings.TrimSpace(*labelFlag),
		RefLabel:           strings.TrimSpace(*refLabelFlag),
		Recipe:             recipeDoc,
		Preset:             *preset,
		Surface:            *surface,
		Quality:            *quality,
		Times:              times,
		Views:              views,
		CellSize:           *cellSize,
		Title:              *title,
		FocusBone:          *focusBone,
		PropPreset:         propPreset,
		Grip:               gripDoc,
		WeaponRig:          weaponRigDoc,
		StationProps:       *stationProps,
		ShowWeaponGizmos:   *weaponGizmos,
		Clean:              *clean,
		KeepFloorGrid:      *floorGrid,
		QuadGrid:           isQuad,
		Station:            stationDoc,
		DiagnosticsOverlay: *diagnosticsOverlay,
		LoopCycles:         *loopCycles,
		Sequence:           sequenceDoc,
		Socket:             socketDoc,
		MuzzleAxis:         muzzleAxisVec,
		AnchorDoc:          anchorDoc,
		AnchorAt:           anchorAt,
		AnchorAtMark:       anchorAtMark,
		VideoMode:          videoMode,
		VideoFPS:           *videoFPS,
		ResultURL:          baseURL + "/result",
	}
	if videoMode {
		job.FrameUploadURL = baseURL + "/frame"
	}
	if glbAbs != "" {
		job.GlbURL = baseURL + "/model.glb"
	}
	if clipsGlbAbs != "" {
		job.ClipsGlbURL = baseURL + "/clips.glb"
	}
	if glbAbs == "" && clipsGlbAbs == "" {
		job.PacksURL = baseURL + "/packs/"
		job.ParahumanDataURL = baseURL + "/parahuman-data/"
	}
	if characterGlbAbs != "" {
		job.CharacterGlbURL = baseURL + "/character.glb"
	}
	if propAbs != "" {
		job.PropURL = baseURL + "/prop.glb"
	}
	if propLAbs != "" || propLPreset != "" || gripLDoc != nil || weaponRigLDoc != nil || socketLDoc != nil {
		sec := &secondaryPropJob{
			PropPreset: propLPreset,
			Grip:       gripLDoc,
			WeaponRig:  weaponRigLDoc,
			Socket:     socketLDoc,
			MuzzleAxis: muzzleAxisLVec,
			Side:       "L",
		}
		if propLAbs != "" {
			sec.PropURL = baseURL + "/prop-l.glb"
		}
		job.SecondaryProp = sec
	}
	if visited["headless"] {
		h := *headless
		job.Headless = &h
	}
	fpsCamMap := map[string]any{}
	if fpsCtx != nil && fpsCtx.Camera != nil {
		for k, v := range fpsCtx.Camera {
			fpsCamMap[k] = v
		}
	}
	if visited["fps-fov"] {
		fpsCamMap["fovDeg"] = *fpsFov
	}
	if visited["fps-near"] {
		fpsCamMap["nearM"] = *fpsNear
	}
	if strings.TrimSpace(*fpsAspect) != "" {
		asp, err := parseAspectGo(*fpsAspect)
		if err != nil {
			_ = ln.Close()
			return fmt.Errorf("motion preview --fps-aspect: %w", err)
		}
		fpsCamMap["aspect"] = asp
	}
	if visited["eye-height"] {
		fpsCamMap["eyeHeightM"] = *eyeHeight
	}
	if strings.TrimSpace(*eyeOffsetStr) != "" {
		eo, err := parseFloatList(*eyeOffsetStr)
		if err != nil || len(eo) != 3 {
			_ = ln.Close()
			return fmt.Errorf("motion preview --eye-offset must be x,y,z (got %q)", *eyeOffsetStr)
		}
		fpsCamMap["eyeOffset"] = eo
	}
	if strings.TrimSpace(*fpsOffsetStr) != "" {
		fo, err := parseFloatList(*fpsOffsetStr)
		if err != nil || len(fo) != 3 {
			_ = ln.Close()
			return fmt.Errorf("motion preview --fps-offset must be right,up,forward (got %q)", *fpsOffsetStr)
		}
		fpsCamMap["fpsOffset"] = fo
	}
	if len(fpsCamMap) > 0 {
		job.FpsCamera = fpsCamMap
	}
	if refAbs != "" {
		job.RefURL = baseURL + "/ref.glb"
		job.RefClip = *refClip
		job.RefMode = *refMode
	}
	if visited["azimuth"] {
		v := *azimuth
		job.Azimuth = &v
	}
	if visited["elevation"] {
		v := *elevation
		job.Elevation = &v
	}
	jobBytes, err := json.Marshal(job)
	if err != nil {
		_ = ln.Close()
		return err
	}

	resultCh := make(chan motionPreviewJobResult, 1)
	var resultOnce sync.Once

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, previewIndexHTML)
	})
	mux.HandleFunc("/favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/embed/motion-preview.bundle.mjs", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		http.ServeFile(w, r, bundlePath)
	})
	if glbAbs != "" {
		mux.HandleFunc("/model.glb", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "model/gltf-binary")
			http.ServeFile(w, r, glbAbs)
		})
	}
	if clipsGlbAbs != "" {
		mux.HandleFunc("/clips.glb", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "model/gltf-binary")
			http.ServeFile(w, r, clipsGlbAbs)
		})
	}
	if glbAbs == "" && clipsGlbAbs == "" {
		mux.Handle("/packs/", http.StripPrefix("/packs/", http.FileServer(http.Dir(pDir))))
		if info, err := os.Stat(dataRoot); err == nil && info.IsDir() {
			mux.Handle("/parahuman-data/", http.StripPrefix("/parahuman-data/", http.FileServer(http.Dir(dataRoot))))
		}
	}
	if refAbs != "" {
		mux.HandleFunc("/ref.glb", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "model/gltf-binary")
			http.ServeFile(w, r, refAbs)
		})
	}
	if characterGlbAbs != "" {
		mux.HandleFunc("/character.glb", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "model/gltf-binary")
			http.ServeFile(w, r, characterGlbAbs)
		})
	}
	if propAbs != "" {
		mux.HandleFunc("/prop.glb", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "model/gltf-binary")
			http.ServeFile(w, r, propAbs)
		})
	}
	if propLAbs != "" {
		mux.HandleFunc("/prop-l.glb", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "model/gltf-binary")
			http.ServeFile(w, r, propLAbs)
		})
	}
	mux.HandleFunc("/job.json", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(jobBytes)
	})
	if videoMode {
		mux.HandleFunc("/frame", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodPost {
				http.Error(w, "POST only", http.StatusMethodNotAllowed)
				return
			}
			idx, err := strconv.Atoi(r.URL.Query().Get("i"))
			if err != nil || idx < 0 || idx > 100000 {
				http.Error(w, "invalid frame index", http.StatusBadRequest)
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, 32<<20)
			data, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			framePath := filepath.Join(framesDir, fmt.Sprintf("frame_%05d.png", idx))
			if err := os.WriteFile(framePath, data, 0o644); err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		})
	}
	mux.HandleFunc("/result", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "POST only", http.StatusMethodNotAllowed)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 64<<20)
		var res motionPreviewJobResult
		if err := json.NewDecoder(r.Body).Decode(&res); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			resultOnce.Do(func() {
				resultCh <- motionPreviewJobResult{OK: false, Error: "invalid result JSON: " + err.Error()}
			})
			return
		}
		w.WriteHeader(http.StatusNoContent)
		resultOnce.Do(func() {
			resultCh <- res
		})
	})

	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	userDataDir, err := os.MkdirTemp("", "studio-motion-preview-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(userDataDir) }()

	timeout := time.Duration(*timeoutSec) * time.Second
	if timeout < 10*time.Second {
		timeout = 10 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	chromeArgs := []string{
		"--headless=new",
		"--no-sandbox",
		"--disable-dev-shm-usage",
		"--disable-gpu-sandbox",
		"--use-gl=angle",
		"--use-angle=swiftshader",
		"--enable-unsafe-swiftshader",
		"--ignore-gpu-blocklist",
		"--disable-background-networking",
		"--no-first-run",
		"--window-size=1024,768",
		"--user-data-dir=" + userDataDir,
		baseURL + "/",
	}
	cmd := exec.CommandContext(ctx, chromeBin, chromeArgs...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("failed to start chromium (%s): %w", chromeBin, err)
	}
	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()

	var res motionPreviewJobResult
	select {
	case res = <-resultCh:
		cancel()
		<-waitCh
	case err := <-waitCh:
		select {
		case res = <-resultCh:
		default:
			return fmt.Errorf("chromium exited before returning a preview (%v)\n%s", err, strings.TrimSpace(stderr.String()))
		}
	case <-ctx.Done():
		<-waitCh
		return fmt.Errorf("motion preview timed out after %ds\n%s", *timeoutSec, strings.TrimSpace(stderr.String()))
	}

	if !res.OK {
		return fmt.Errorf("preview render failed: %s", res.Error)
	}

	outAbs, err := filepath.Abs(*outPath)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(outAbs), 0o755); err != nil {
		return err
	}

	var outBytes int
	if videoMode {
		if res.FrameCount < 1 {
			return fmt.Errorf("video preview returned 0 frames")
		}
		encFps := res.VideoFPS
		if encFps <= 0 {
			encFps = *videoFPS
		}
		if encFps < 10 {
			encFps = 30
		}
		ffArgs := []string{
			"-y",
			"-framerate", strconv.Itoa(encFps),
			"-i", filepath.Join(framesDir, "frame_%05d.png"),
		}
		hasAudio := false
		if *audioCues {
			// Synthesize crisp audible click/ping markers at marks.strike, marks.recover, and events[*].time
			var terms []string
			if res.Marks != nil {
				if t, ok := res.Marks["strike"]; ok && t >= 0 {
					terms = append(terms, fmt.Sprintf("between(t,%.4f,%.4f)*sin(2*PI*880*t)*0.7", t, t+0.028))
				}
				if t, ok := res.Marks["recover"]; ok && t >= 0 {
					terms = append(terms, fmt.Sprintf("between(t,%.4f,%.4f)*sin(2*PI*520*t)*0.45", t, t+0.022))
				}
			}
			for _, ev := range res.Events {
				if t, ok := ev["time"].(float64); ok && t >= 0 {
					terms = append(terms, fmt.Sprintf("between(t,%.4f,%.4f)*sin(2*PI*1240*t)*0.55", t, t+0.020))
				}
			}
			if len(terms) > 0 {
				durSec := res.Duration
				if durSec <= 0 {
					durSec = float64(res.FrameCount) / float64(encFps)
				}
				expr := strings.Join(terms, "+")
				ffArgs = append(ffArgs, "-f", "lavfi", "-i", fmt.Sprintf("aevalsrc='%s':s=44100:d=%.4f", expr, durSec))
				hasAudio = true
			}
		}
		// Ensure even dimensions for yuv420p H.264/VP9 compatibility
		ffArgs = append(ffArgs, "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2")
		if strings.HasSuffix(strings.ToLower(outAbs), ".webm") {
			ffArgs = append(ffArgs, "-c:v", "libvpx-vp9", "-crf", "28", "-b:v", "0", "-pix_fmt", "yuv420p")
			if hasAudio {
				ffArgs = append(ffArgs, "-c:a", "libopus", "-shortest")
			}
		} else {
			ffArgs = append(ffArgs, "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart")
			if hasAudio {
				ffArgs = append(ffArgs, "-c:a", "aac", "-b:a", "128k", "-shortest")
			}
		}
		ffArgs = append(ffArgs, outAbs)
		ffCmd := exec.Command("ffmpeg", ffArgs...)
		var ffErr bytes.Buffer
		ffCmd.Stderr = &ffErr
		if err := ffCmd.Run(); err != nil {
			return fmt.Errorf("ffmpeg video encode failed: %w\n%s", err, strings.TrimSpace(ffErr.String()))
		}
		st, err := os.Stat(outAbs)
		if err != nil {
			return err
		}
		outBytes = int(st.Size())
	} else {
		const prefix = "data:image/png;base64,"
		if !strings.HasPrefix(res.PNG, prefix) {
			return fmt.Errorf("preview returned unexpected image payload")
		}
		pngBytes, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(res.PNG, prefix))
		if err != nil {
			return fmt.Errorf("decode preview PNG: %w", err)
		}
		if err := os.WriteFile(outAbs, pngBytes, 0o644); err != nil {
			return err
		}
		outBytes = len(pngBytes)
	}

	sidecarPath := strings.TrimSuffix(outAbs, filepath.Ext(outAbs)) + ".json"
	if holdsAuthoredJSON(sidecarPath) {
		sidecarPath = strings.TrimSuffix(outAbs, filepath.Ext(outAbs)) + ".preview.json"
	}
	out := motionPreviewOutput{
		OK:         true,
		Out:        outAbs,
		Sidecar:    sidecarPath,
		Width:      res.Width,
		Height:     res.Height,
		Bytes:      outBytes,
		Video:      videoMode,
		FrameCount: res.FrameCount,
		VideoFPS:   res.VideoFPS,
		Duration:   res.Duration,
		Cells:      res.Cells,
		Report:     res.Report,
		SpecPath:   specPath,
	}
	sidecarBytes, err := json.MarshalIndent(out, "", "  ")
	if err == nil {
		_ = os.WriteFile(sidecarPath, append(sidecarBytes, '\n'), 0o644)
	}

	if *publishFeed {
		feedURL := os.Getenv("ASSET_STUDIO_FEED_URL")
		if feedURL == "" {
			feedURL = defaultHubURL() + "/api/v1/feed"
		}
		dropTitle := *title
		if dropTitle == "" && res.Report != nil && res.Report.Name != "" {
			dropTitle = "Motion Preview: " + res.Report.Name
		}
		if dropTitle == "" {
			dropTitle = "Motion Preview"
		}
		resp, err := feed.Publish(context.Background(), feed.PublishRequest{
			FeedURL: feedURL,
			Title:   dropTitle,
			Note:    fmt.Sprintf("%s (%dx%d)", filepath.Base(specPath), res.Width, res.Height),
			Mode:    "single",
			Files:   []string{outAbs},
		})
		if err != nil {
			return fmt.Errorf("wrote %s, but feed publish failed: %w", outAbs, err)
		}
		if u, ok := resp.Body["url"].(string); ok && u != "" {
			out.FeedURL = u
		} else {
			out.FeedURL = feedURL
		}
	}

	if *quiet {
		return nil
	}
	if *asJSON {
		return writeJSON(out)
	}
	fmt.Printf("OK  wrote %s (%dx%d, %d bytes)\n", out.Out, out.Width, out.Height, out.Bytes)
	fmt.Printf("  sidecar: %s\n", out.Sidecar)
	if out.FeedURL != "" {
		fmt.Printf("  feed: %s\n", out.FeedURL)
	}
	return nil
}
