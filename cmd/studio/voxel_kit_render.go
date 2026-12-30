package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

// voxelKitProofJob is what `renderProof` of @asset-studio/editor-voxel-kit is asked for.
type voxelKitProofJob struct {
	Files    []voxelKitJobFile  `json:"files"`
	Textures map[string]string  `json:"textures"`
	Images   map[string]string  `json:"images"`
	Kit      string             `json:"kit,omitempty"`
	Set      string             `json:"set,omitempty"`
	Model    string             `json:"model,omitempty"`
	Relief   string             `json:"relief,omitempty"`
	Piece         string             `json:"piece,omitempty"`
	Style         string             `json:"style,omitempty"`
	Surface       string             `json:"surface,omitempty"`
	Floor         string             `json:"floor,omitempty"`
	VoxelCm       float64            `json:"voxelCm,omitempty"`
	CellSize      float64            `json:"cellSize,omitempty"`
	DisplayHeight int                `json:"displayHeight,omitempty"`
	PointLight    bool               `json:"pointLight,omitempty"`
	Seed          int                `json:"seed"`
	Title    string             `json:"title,omitempty"`
	Worn     bool               `json:"worn"`
	Bare     bool               `json:"bare,omitempty"` // without the overlays of models
	Light    map[string]float64 `json:"light,omitempty"`

	// The prefabs that models have as overlays, by the files these name from the folder of the main one.
	Prefabs map[string]voxelKitJobPrefabs `json:"prefabs,omitempty"`

	// Where the reference art of each view is served.
	References map[string]string `json:"references,omitempty"`
	// Standalone .glb proofing & alpha/silhouette proofing options.
	GLB        string `json:"glb,omitempty"`
	GLBName    string `json:"glbName,omitempty"`
	AlphaProof bool   `json:"alphaProof,omitempty"`
	Sky        string `json:"sky,omitempty"`

	glbPath            string
	azimuth, elevation *float64
	references         map[string][]byte // PNGs
}

type voxelKitJobFile struct {
	Path string `json:"path"`
	Text string `json:"text"`
}

type voxelKitJobPrefabs struct {
	Definitions []voxelKitJobPrefab `json:"definitions"`
}

type voxelKitJobPrefab struct {
	Folder string         `json:"folder"`
	Spec   map[string]any `json:"spec"`
}

type voxelKitProofResult struct {
	OK        bool     `json:"ok"`
	Error     string   `json:"error"`
	PNG       []byte   `json:"pngBase64"`
	RenderPNG []byte   `json:"renderPngBase64"`
	Width         int      `json:"width"`
	Height        int      `json:"height"`
	Kind          string   `json:"kind"`
	Kit           string   `json:"kit,omitempty"`
	Subject       string   `json:"subject"`
	Surface       string   `json:"surface"`
	Floor         string   `json:"floor,omitempty"`
	VoxelCm       float64  `json:"voxelCm,omitempty"`
	DisplayHeight int      `json:"displayHeight,omitempty"`
	ReliefReachM  float64  `json:"reliefReachM,omitempty"`
	Notes         []string `json:"notes"`
}

const voxelKitProofPage = `<!doctype html>
<meta charset="utf-8"><title>Voxel kit proof</title>
<script type="module">
let result;
try {
  const { runProof } = await import('/embed/voxel-kit-lab.bundle.mjs');
  result = await runProof('/job.json');
} catch (error) {
  result = { ok: false, error: String(error?.stack ?? error) };
}
await fetch('/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(result) });
</script>
`

// addPrefabs adds what the overlays of the models are of, and the meshes and images they show to those that are served. One
// that cannot be read is left out: the check of the file has told of it, and the sheet does too.
func (job *voxelKitProofJob) addPrefabs(doc *voxelkit.Document, images map[string]string) {
	dir := filepath.Dir(doc.Files[0].Path)
	named := func(path string) string {
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return ""
		}
		return filepath.ToSlash(rel)
	}
	job.Prefabs = map[string]voxelKitJobPrefabs{}
	for _, path := range doc.OverlayFiles() {
		read, err := doc.Prefabs(path)
		if err != nil {
			continue
		}
		out := voxelKitJobPrefabs{Definitions: []voxelKitJobPrefab{}} // a list on the page too where there are none
		for _, one := range read.Definitions {
			out.Definitions = append(out.Definitions, voxelKitJobPrefab{Folder: named(one.Folder), Spec: one.JSON})
		}
		job.Prefabs[named(path)] = out
		for _, file := range read.Files() {
			if info, err := os.Stat(file); err == nil && info.Mode().IsRegular() {
				images[named(file)] = file
			}
		}
	}
}

// resolveRenderKit resolves the target voxel_kit ID for `studio voxel render` when --piece or --style is given.
// If --kit is omitted across a multi-kit document, it auto-selects the unique kit defining the requested piece/style
// (or returns a clear error naming matching/available kit IDs with a `--kit <id>` hint).
func resolveRenderKit(doc *voxelkit.Document, kitID, pieceID, styleID string) (string, error) {
	if doc == nil || (pieceID == "" && styleID == "") || len(doc.Kits) == 0 {
		return kitID, nil
	}
	kitHas := func(k voxelkit.Definition, section, key string) bool {
		whole := doc.Whole(k)
		m, _ := whole[section].(map[string]any)
		_, ok := m[key]
		return ok
	}
	sortedKeys := func(k voxelkit.Definition, section string) string {
		whole := doc.Whole(k)
		m, _ := whole[section].(map[string]any)
		if len(m) == 0 {
			return "none"
		}
		keys := make([]string, 0, len(m))
		for name := range m {
			keys = append(keys, name)
		}
		for i := 1; i < len(keys); i++ {
			for j := i; j > 0 && keys[j] < keys[j-1]; j-- {
				keys[j], keys[j-1] = keys[j-1], keys[j]
			}
		}
		return strings.Join(keys, ", ")
	}
	allKitIDs := make([]string, len(doc.Kits))
	for i, k := range doc.Kits {
		allKitIDs[i] = k.ID
	}

	if kitID != "" {
		var chosen *voxelkit.Definition
		for i := range doc.Kits {
			if doc.Kits[i].ID == kitID {
				chosen = &doc.Kits[i]
				break
			}
		}
		if chosen == nil {
			return "", fmt.Errorf("render: no voxel_kit %q; the file has %s", kitID, strings.Join(allKitIDs, ", "))
		}
		checkTarget := func(what, section, want string) error {
			if want == "" || kitHas(*chosen, section, want) {
				return nil
			}
			own := sortedKeys(*chosen, section)
			if len(doc.Kits) <= 1 {
				return fmt.Errorf("render: no %s %q; the file has %s", what, want, own)
			}
			var others []string
			for _, k := range doc.Kits {
				if k.ID != chosen.ID && kitHas(k, section, want) {
					others = append(others, k.ID)
				}
			}
			if len(others) > 0 {
				return fmt.Errorf("render: no %s %q in voxel_kit %q (it has %s); defined in %s — pass --kit %s",
					what, want, chosen.ID, own, strings.Join(others, ", "), others[0])
			}
			return fmt.Errorf("render: no %s %q in voxel_kit %q (it has %s); pass --kit <id> to choose another kit (%s)",
				what, want, chosen.ID, own, strings.Join(allKitIDs, ", "))
		}
		if err := checkTarget("piece", "pieces", pieceID); err != nil {
			return "", err
		}
		if err := checkTarget("style", "styles", styleID); err != nil {
			return "", err
		}
		return kitID, nil
	}

	if pieceID != "" {
		var matches []voxelkit.Definition
		for _, k := range doc.Kits {
			if kitHas(k, "pieces", pieceID) {
				matches = append(matches, k)
			}
		}
		if len(matches) == 1 {
			if styleID != "" && !kitHas(matches[0], "styles", styleID) {
				return "", fmt.Errorf("render: no style %q in voxel_kit %q (it has %s)", styleID, matches[0].ID, sortedKeys(matches[0], "styles"))
			}
			return matches[0].ID, nil
		}
		if len(matches) > 1 {
			if styleID != "" {
				var both []voxelkit.Definition
				for _, k := range matches {
					if kitHas(k, "styles", styleID) {
						both = append(both, k)
					}
				}
				if len(both) == 1 {
					return both[0].ID, nil
				}
			}
			ids := make([]string, len(matches))
			for i, k := range matches {
				ids[i] = k.ID
			}
			return "", fmt.Errorf("render: piece %q is defined in multiple kits (%s); pass --kit <id> to choose one", pieceID, strings.Join(ids, ", "))
		}
		if len(doc.Kits) > 1 {
			parts := make([]string, len(doc.Kits))
			for i, k := range doc.Kits {
				parts[i] = fmt.Sprintf("%s: %s", k.ID, sortedKeys(k, "pieces"))
			}
			return "", fmt.Errorf("render: no piece %q in any voxel_kit (%s); pass --kit <id> to target a specific kit", pieceID, strings.Join(parts, "; "))
		}
		return doc.Kits[0].ID, nil
	}

	// styleID != "" (and pieceID == "")
	var matches []voxelkit.Definition
	for _, k := range doc.Kits {
		if kitHas(k, "styles", styleID) {
			matches = append(matches, k)
		}
	}
	if len(matches) == 1 {
		return matches[0].ID, nil
	}
	if len(matches) > 1 {
		ids := make([]string, len(matches))
		for i, k := range matches {
			ids[i] = k.ID
		}
		return "", fmt.Errorf("render: style %q is defined in multiple kits (%s); pass --kit <id> to choose one", styleID, strings.Join(ids, ", "))
	}
	if len(doc.Kits) > 1 {
		parts := make([]string, len(doc.Kits))
		for i, k := range doc.Kits {
			parts[i] = fmt.Sprintf("%s: %s", k.ID, sortedKeys(k, "styles"))
		}
		return "", fmt.Errorf("render: no style %q in any voxel_kit (%s); pass --kit <id> to target a specific kit", styleID, strings.Join(parts, "; "))
	}
	return doc.Kits[0].ID, nil
}

// renderVoxelKitProof draws a proof sheet in a headless browser that is served nothing but the job.
func renderVoxelKitProof(doc *voxelkit.Document, job voxelKitProofJob, timeout time.Duration) (*voxelKitProofResult, error) {
	embedDir := filepath.Join(findRepoRoot(), "dist", "embed")
	if _, err := os.Stat(filepath.Join(embedDir, "voxel-kit-lab.bundle.mjs")); err != nil {
		return nil, fmt.Errorf("the lab's bundle is not in %s (run `pnpm --filter @asset-studio/embed build`)", embedDir)
	}
	chromium, err := findChromium()
	if err != nil {
		return nil, err
	}

	job.Textures = map[string]string{}
	job.Images = map[string]string{}
	images := map[string]string{}
	if job.glbPath != "" {
		job.GLB = "/model.glb"
	}
	if doc != nil {
		for _, file := range doc.Files {
			job.Files = append(job.Files, voxelKitJobFile{Path: filepath.Base(file.Path), Text: string(file.Text)})
		}
		for id, texture := range doc.Textures {
			if _, err := os.Stat(texture.Path); err == nil {
				job.Textures[id] = "/textures?id=" + url.QueryEscape(id)
			}
		}
		images = doc.Images()
		if !job.Bare {
			job.addPrefabs(doc, images)
		}
		for name := range images {
			job.Images[name] = "/images?name=" + url.QueryEscape(name)
		}
	}
	if len(job.references) > 0 {
		job.References = map[string]string{}
		for view := range job.references {
			job.References[view] = "/references/" + view
		}
	}
	if job.azimuth != nil && job.elevation != nil {
		job.Light = map[string]float64{"azimuthDeg": *job.azimuth, "elevationDeg": *job.elevation}
	}
	jobJSON, err := json.Marshal(job)
	if err != nil {
		return nil, err
	}

	results := make(chan voxelKitProofResult, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(voxelKitProofPage))
	})
	mux.HandleFunc("GET /embed/voxel-kit-lab.bundle.mjs", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		http.ServeFile(w, r, filepath.Join(embedDir, "voxel-kit-lab.bundle.mjs"))
	})
	mux.HandleFunc("GET /job.json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(jobJSON)
	})
	mux.HandleFunc("GET /model.glb", func(w http.ResponseWriter, r *http.Request) {
		if job.glbPath == "" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "model/gltf-binary")
		http.ServeFile(w, r, job.glbPath)
	})
	mux.HandleFunc("GET /textures", func(w http.ResponseWriter, r *http.Request) {
		if doc == nil {
			http.NotFound(w, r)
			return
		}
		texture, ok := doc.Textures[r.URL.Query().Get("id")]
		if !ok {
			http.NotFound(w, r)
			return
		}
		http.ServeFile(w, r, texture.Path)
	})
	mux.HandleFunc("GET /references/{view}", func(w http.ResponseWriter, r *http.Request) {
		picture, ok := job.references[r.PathValue("view")]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(picture)
	})
	mux.HandleFunc("GET /images", func(w http.ResponseWriter, r *http.Request) {
		path, ok := images[r.URL.Query().Get("name")]
		if !ok {
			http.NotFound(w, r)
			return
		}
		http.ServeFile(w, r, path)
	})
	mux.HandleFunc("POST /result", func(w http.ResponseWriter, r *http.Request) {
		var result voxelKitProofResult
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<20)).Decode(&result); err != nil {
			result = voxelKitProofResult{Error: "the page sent no readable result: " + err.Error()}
		}
		w.WriteHeader(http.StatusNoContent)
		select {
		case results <- result:
		default:
		}
	})

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	server := &http.Server{Handler: mux}
	go func() { _ = server.Serve(listener) }()
	defer func() { _ = server.Close() }()

	profile, err := os.MkdirTemp("", "studio-voxel-kit-*")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(profile) }()

	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	browser := exec.CommandContext(ctx, chromium,
		"--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu-sandbox",
		"--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
		"--disable-background-networking", "--no-first-run", "--window-size=1024,768",
		"--user-data-dir="+profile, "http://"+listener.Addr().String()+"/",
	)
	var stderr bytes.Buffer
	browser.Stderr = &stderr
	browser.WaitDelay = 5 * time.Second
	if err := browser.Start(); err != nil {
		return nil, fmt.Errorf("start %s: %w", chromium, err)
	}
	exited := make(chan error, 1)
	go func() { exited <- browser.Wait() }()

	var result voxelKitProofResult
	select {
	case result = <-results:
		cancel()
		<-exited
	case err := <-exited:
		if ctx.Err() != nil {
			return nil, fmt.Errorf("the browser took longer than %s\n%s", timeout, strings.TrimSpace(stderr.String()))
		}
		return nil, fmt.Errorf("the browser ended before it sent a sheet (%v)\n%s", err, strings.TrimSpace(stderr.String()))
	}
	if !result.OK {
		return nil, fmt.Errorf("%s", result.Error)
	}
	return &result, nil
}
