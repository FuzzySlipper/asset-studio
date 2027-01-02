package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/voxelexport"
	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

// takesValues are flags that are followed by a value, for splitFlagsAndPositionals.
func takesValues(names ...string) map[string]bool {
	takes := map[string]bool{}
	for _, name := range names {
		takes["--"+name], takes["-"+name] = true, true
	}
	return takes
}

// voxelPictures are the pixels of a document's textures. One that can't be read is left out, with a word on stderr.
func voxelPictures(doc *voxelkit.Document) map[string]voxelexport.Pixels {
	return voxelexport.Pictures(doc, func(id string, err error) { fmt.Fprintf(os.Stderr, "warning: texture %s: %v\n", id, err) })
}

// voxelImages are the pixels of what a document's models show in their places for pictures.
func voxelImages(doc *voxelkit.Document) map[string]voxelexport.Pixels {
	return voxelexport.Images(doc, func(path string, err error) { fmt.Fprintf(os.Stderr, "warning: image %s: %v\n", path, err) })
}

// callVoxelWorker runs one of the lab's exporters in Node.
func callVoxelWorker(method string, doc *voxelkit.Document, params map[string]any, out any) error {
	return voxelexport.Call(context.Background(), findRepoRoot(), method, doc, params, out)
}

// loadVoxelSubject reads a file and refuses to go on where what is wanted of it has problems.
func loadVoxelSubject(command, path, surfaces, subject string) (*voxelkit.Document, error) {
	doc, err := voxelkit.LoadWith(path, voxelkit.Options{Surfaces: surfaces})
	if err != nil {
		return nil, err
	}
	problems := doc.ProblemsOf(subject)
	for _, problem := range problems {
		fmt.Fprintf(os.Stderr, "problem %s %s: %s\n", filepath.Base(problem.File), problem.Path, problem.Message)
	}
	if len(problems) > 0 {
		return nil, fmt.Errorf("%s: %s is not sound", command, path)
	}
	return doc, nil
}

func outPath(command, given string) (string, error) {
	if given == "" {
		return "", fmt.Errorf("%s: --out FILE is required", command)
	}
	abs, err := filepath.Abs(given)
	if err != nil {
		return "", err
	}
	return abs, os.MkdirAll(filepath.Dir(abs), 0o755)
}

type voxelGlbResult struct {
	Subject      string            `json:"subject"`
	Bytes        int               `json:"bytes"`
	Cubes        int               `json:"cubes"`
	Grid         [3]int            `json:"grid"`
	Cube         float64           `json:"cube"`
	Rigged       bool              `json:"rigged"`
	Triangles    int               `json:"triangles"`
	Vertices     int               `json:"vertices"`
	Primitives   int               `json:"primitives"`
	Materials    []string          `json:"materials"`
	Joints       []string          `json:"joints"`
	Clips        []json.RawMessage `json:"clips"`
	Atlas        [2]int            `json:"atlas"`
	Size         [3]float64        `json:"size"`
	PrunedVoxels int               `json:"prunedVoxels,omitempty"`
	FoliageCards int               `json:"foliageCards,omitempty"`
	SlopedCubes  int               `json:"slopedCubes,omitempty"`
	Asset        json.RawMessage   `json:"asset"`
	Notes        []string          `json:"notes"`
}

func runVoxelExportGlb(args []string) error {
	flags, pos := splitFlagsAndPositionals(args, takesValues(
		"out", "model", "shape", "scale", "texels", "surfaces", "file",
		"outward-normals", "foliage-atlas", "foliage-grid", "foliage-style", "seed",
	))
	set := flag.NewFlagSet("voxel export-glb", flag.ExitOnError)
	out := set.String("out", "", "GLB to write (required)")
	model := set.String("model", "", "voxel_model or prop to export (default: the first of the file)")
	set.StringVar(model, "shape", "", "The same as --model")
	rigged := set.Bool("rigged", false, "With a skin and the model's clips, for media \"model\"; a static mesh without")
	scale := set.Float64("scale", 0, "Metres across a cube (default: the model's own)")
	texels := set.Int("texels", 0, "Pixels across a cube, 1 to 32 (default 4, or as many as its pictures need up to 16)")
	surfaces := set.String("surfaces", "", "File with the surface set, where it is not found by itself")
	file := set.String("file", "", "Where the module will have the GLB, for the printed asset entry")
	pruneFloating := set.Bool("prune-floating", false, "Prune disconnected floating voxels before meshing")
	outwardNormals := set.Float64("outward-normals", -1, "Blend wood face normals with radial outward normal (e.g. 0.55)")
	foliageAtlas := set.String("foliage-atlas", "", "Optional pixel-art leaf-spray atlas PNG to export as foliage-card Primitive 1")
	foliageGrid := set.String("foliage-grid", "2x2", "Foliage atlas cell grid CxR (default 2x2)")
	foliageStyle := set.String("foliage-style", "", "Foliage card style: cascading or domed")
	groundSkirt := set.Bool("ground-skirt", false, "Include organic radial root-shadow/wildflower ground skirt (Primitive 2)")
	seed := set.Int("seed", 1, "Deterministic seed for foliage card and ground skirt placement")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	explicit := flagSetExplicit(set)
	if len(pos) != 1 {
		return fmt.Errorf("export-glb: expected one file")
	}
	if explicit["foliage-style"] && *foliageStyle != "cascading" && *foliageStyle != "domed" {
		return fmt.Errorf("export-glb: --foliage-style must be cascading or domed, not %q", *foliageStyle)
	}
	if *scale < 0 || *scale > 1 {
		return fmt.Errorf("export-glb: --scale is metres across a cube, above 0 and at most 1, not %g", *scale)
	}
	if *texels < 0 || *texels > 32 {
		return fmt.Errorf("export-glb: --texels runs from 1 to 32, not %d", *texels)
	}
	outAbs, err := outPath("export-glb", *out)
	if err != nil {
		return err
	}
	doc, err := loadVoxelSubject("export-glb", pos[0], *surfaces, *model)
	if err != nil {
		return err
	}
	hasModelFoliage, hasModelSkirt := modelHasTreeLayers(doc, *model)
	params := map[string]any{"pictures": voxelPictures(doc), "images": voxelImages(doc), "subject": *model, "out": outAbs, "rigged": *rigged}
	if *scale > 0 {
		params["cube"] = *scale
	}
	if *texels > 0 {
		params["texels"] = *texels
	}
	if *file != "" {
		params["file"] = *file
	}
	wood := map[string]any{}
	if explicit["prune-floating"] {
		wood["prune_floating"] = *pruneFloating
	}
	if explicit["outward-normals"] && *outwardNormals >= 0 {
		wood["outward_normal_blend"] = *outwardNormals
	}
	if len(wood) > 0 {
		params["wood"] = wood
	}
	fSpec := map[string]any{}
	if explicit["foliage-grid"] {
		cols, rows, err := parseAtlasGrid(*foliageGrid)
		if err != nil {
			return fmt.Errorf("export-glb --foliage-grid: %w", err)
		}
		fSpec["grid"] = []int{cols, rows}
	}
	if explicit["foliage-style"] {
		fSpec["style"] = *foliageStyle
	}
	if explicit["seed"] && (*foliageAtlas != "" || hasModelFoliage) {
		fSpec["seed"] = *seed
	}
	if *foliageAtlas != "" {
		img, err := voxelexport.ReadImage(*foliageAtlas)
		if err != nil {
			return fmt.Errorf("export-glb --foliage-atlas: %w", err)
		}
		fSpec["atlas"] = filepath.Base(*foliageAtlas)
		params["foliageAtlas"] = voxelexport.PixelsOf(img)
	}
	if len(fSpec) > 0 && (*foliageAtlas != "" || hasModelFoliage) {
		params["foliage"] = fSpec
	}
	skirt := map[string]any{}
	if explicit["ground-skirt"] {
		skirt["enabled"] = *groundSkirt
	}
	if explicit["seed"] && (*groundSkirt || hasModelSkirt) {
		skirt["seed"] = *seed
	}
	if len(skirt) > 0 && (*groundSkirt || hasModelSkirt) {
		params["groundSkirt"] = skirt
	}
	var result voxelGlbResult
	if err := callVoxelWorker("voxel.exportGlb", doc, params, &result); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(struct {
			OK  bool   `json:"ok"`
			Out string `json:"out"`
			voxelGlbResult
		}{true, outAbs, result})
	}
	for _, note := range result.Notes {
		fmt.Fprintln(os.Stderr, "note:", note)
	}
	var extras []string
	if result.SlopedCubes > 0 {
		extras = append(extras, fmt.Sprintf("%d sloped", result.SlopedCubes))
	}
	if result.FoliageCards > 0 || result.PrunedVoxels > 0 {
		extras = append(extras, fmt.Sprintf("%d primitives, %d foliage cards, %d pruned", result.Primitives, result.FoliageCards, result.PrunedVoxels))
	}
	extra := ""
	if len(extras) > 0 {
		extra = ", " + strings.Join(extras, ", ")
	}
	fmt.Printf("%s -> %s: %d cubes, %d triangles, %d materials%s, %dx%d picture, %.1f kB, %.3f m high\n",
		result.Subject, outAbs, result.Cubes, result.Triangles, len(result.Materials), extra, result.Atlas[0], result.Atlas[1], float64(result.Bytes)/1000, result.Size[2])
	fmt.Println(string(result.Asset))
	return nil
}

// runVoxelBuildTree exports a hybrid micro-voxel wood + cascading/domed pixel-art foliage-card + optional ground-skirt GLB.
func runVoxelBuildTree(args []string) error {
	const command = "build-tree"
	flags, pos := splitFlagsAndPositionals(args, takesValues(
		"out", "model", "shape", "surfaces", "scale", "texels", "file",
		"foliage-atlas", "foliage-grid", "style", "card-size", "cards-per-clump",
		"ao-gradient", "outward-normals", "root-heel-ao", "under-canopy-ao",
		"wildflowers", "skirt-radius", "skirt-texture", "seed",
	))
	fs := flag.NewFlagSet("voxel build-tree", flag.ExitOnError)
	out := fs.String("out", "", "Output multi-primitive .glb path (required)")
	model := fs.String("model", "", "voxel_model id (default: first model in file)")
	fs.StringVar(model, "shape", "", "Alias for --model")
	surfaces := fs.String("surfaces", "", "File with the surface set, where it is not found by itself")
	scale := fs.Float64("scale", 0, "Optional metres across a cube override")
	texels := fs.Int("texels", 0, "Pixels across a wood cube, 1..32")
	file := fs.String("file", "", "Asset file path for printed Rusty Tales asset entry")
	foliageAtlas := fs.String("foliage-atlas", "", "Pixel-art leaf-spray atlas PNG (required unless declared in model.foliage.atlas)")
	foliageGrid := fs.String("foliage-grid", "2x2", "Foliage atlas cell grid CxR (default 2x2)")
	style := fs.String("style", "cascading", "Foliage card style: cascading (flat-topped horizontal sprays) or domed")
	cardSize := fs.String("card-size", "", "Foliage card W,H in metres (e.g. 0.44,0.34)")
	cardsPerClump := fs.Int("cards-per-clump", 0, "Cards per foliage clump (default 14)")
	aoGradient := fs.String("ao-gradient", "", "Vertical canopy AO gradient BOTTOM,TOP (e.g. 0.58,1.0)")
	outwardNormals := fs.Float64("outward-normals", 0.55, "Wood outward normal blend factor: normalize(face_n + outward * blend)")
	rootHeelAO := fs.Float64("root-heel-ao", 0.68, "Wood root-heel vertex AO at y=0 [0..1]")
	underCanopyAO := fs.Float64("under-canopy-ao", 0.62, "Wood under-canopy vertex AO [0..1]")
	noPrune := fs.Bool("no-prune-floating", false, "Disable automatic disconnected floating-voxel pruning")
	groundSkirt := fs.Bool("ground-skirt", false, "Include organic radial root-shadow / wildflower ground skirt (Primitive 2)")
	skirtRadius := fs.Float64("skirt-radius", 0.85, "Ground skirt outer radius in metres")
	skirtTexture := fs.String("skirt-texture", "", "Optional custom RGBA PNG for ground skirt")
	wildflowers := fs.String("wildflowers", "#e8d054,#e8eef5", "Comma-separated wildflower hex colors for ground skirt tufts (empty disables)")
	seed := fs.Int("seed", 1, "Deterministic placement seed")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	explicit := flagSetExplicit(fs)
	if len(pos) != 1 {
		return fmt.Errorf("%s: expected one model JSON file", command)
	}
	if *style != "cascading" && *style != "domed" {
		return fmt.Errorf("%s: --style must be cascading or domed, not %q", command, *style)
	}
	outAbs, err := outPath(command, *out)
	if err != nil {
		return err
	}
	doc, err := loadVoxelSubject(command, pos[0], *surfaces, *model)
	if err != nil {
		return err
	}
	hasModelFoliage, hasModelSkirt := modelHasTreeLayers(doc, *model)
	params := map[string]any{
		"pictures": voxelPictures(doc),
		"images":   voxelImages(doc),
		"subject":  *model,
		"out":      outAbs,
		"rigged":   false,
		"treeMode": true,
	}
	wood := map[string]any{}
	if explicit["no-prune-floating"] {
		wood["prune_floating"] = !*noPrune
	}
	if explicit["outward-normals"] {
		wood["outward_normal_blend"] = *outwardNormals
	}
	if explicit["root-heel-ao"] {
		wood["root_heel_ao"] = *rootHeelAO
	}
	if explicit["under-canopy-ao"] {
		wood["under_canopy_ao"] = *underCanopyAO
	}
	if len(wood) > 0 {
		params["wood"] = wood
	}
	if *scale > 0 {
		params["cube"] = *scale
	}
	if *texels > 0 {
		params["texels"] = *texels
	}
	if *file != "" {
		params["file"] = *file
	}

	foliage := map[string]any{}
	if explicit["style"] {
		foliage["style"] = *style
	}
	if explicit["seed"] {
		foliage["seed"] = *seed
	}
	if explicit["foliage-grid"] {
		cols, rows, err := parseAtlasGrid(*foliageGrid)
		if err != nil {
			return fmt.Errorf("%s --foliage-grid: %w", command, err)
		}
		foliage["grid"] = []int{cols, rows}
	}
	if *foliageAtlas != "" {
		img, err := voxelexport.ReadImage(*foliageAtlas)
		if err != nil {
			return fmt.Errorf("%s --foliage-atlas: %w", command, err)
		}
		foliage["atlas"] = filepath.Base(*foliageAtlas)
		params["foliageAtlas"] = voxelexport.PixelsOf(img)
	}
	if *cardSize != "" {
		parts := strings.Split(*cardSize, ",")
		if len(parts) != 2 {
			return fmt.Errorf("%s: --card-size must be W,H in metres", command)
		}
		w, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
		h, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
		if err1 != nil || err2 != nil || w <= 0 || h <= 0 {
			return fmt.Errorf("%s: invalid --card-size %q", command, *cardSize)
		}
		foliage["card_size"] = []float64{w, h}
	}
	if explicit["cards-per-clump"] && *cardsPerClump > 0 {
		foliage["cards_per_clump"] = *cardsPerClump
	}
	if *aoGradient != "" {
		parts := strings.Split(*aoGradient, ",")
		if len(parts) != 2 {
			return fmt.Errorf("%s: --ao-gradient must be BOTTOM,TOP in [0..1]", command)
		}
		lo, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
		hi, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
		if err1 != nil || err2 != nil || lo < 0 || hi > 1 {
			return fmt.Errorf("%s: invalid --ao-gradient %q", command, *aoGradient)
		}
		foliage["ao_gradient"] = []float64{lo, hi}
	}
	if len(foliage) > 0 && (*foliageAtlas != "" || hasModelFoliage) {
		params["foliage"] = foliage
	}

	skirtActive := *groundSkirt || *skirtTexture != "" || hasModelSkirt
	if skirtActive {
		skirt := map[string]any{}
		if explicit["ground-skirt"] {
			skirt["enabled"] = *groundSkirt
		}
		if explicit["skirt-radius"] {
			skirt["radius"] = *skirtRadius
		}
		if explicit["seed"] {
			skirt["seed"] = *seed
		}
		if explicit["wildflowers"] {
			skirt["wildflower_colors"] = voxelList(*wildflowers)
		}
		if *skirtTexture != "" {
			img, err := voxelexport.ReadImage(*skirtTexture)
			if err != nil {
				return fmt.Errorf("%s --skirt-texture: %w", command, err)
			}
			skirt["enabled"] = true
			skirt["texture"] = filepath.Base(*skirtTexture)
			params["groundSkirtTexture"] = voxelexport.PixelsOf(img)
		}
		if len(skirt) > 0 {
			params["groundSkirt"] = skirt
		}
	}

	var result voxelGlbResult
	if err := callVoxelWorker("voxel.exportGlb", doc, params, &result); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(struct {
			OK  bool   `json:"ok"`
			Out string `json:"out"`
			voxelGlbResult
		}{true, outAbs, result})
	}
	for _, note := range result.Notes {
		fmt.Fprintln(os.Stderr, "note:", note)
	}
	fmt.Printf("%s -> %s: %d primitives (%d cubes, %d pruned, %d foliage cards), %d tris, materials=%v, %.1f kB\n",
		result.Subject, outAbs, result.Primitives, result.Cubes, result.PrunedVoxels, result.FoliageCards, result.Triangles, result.Materials, float64(result.Bytes)/1000)
	fmt.Println(string(result.Asset))
	return nil
}

func runVoxelExportProps(args []string) error {
	flags, pos := splitFlagsAndPositionals(args, takesValues("out", "model", "shape", "name", "cell", "resolution", "surfaces"))
	set := flag.NewFlagSet("voxel export-props", flag.ExitOnError)
	out := set.String("out", "", "JSON to write (required)")
	model := set.String("model", "", "voxel_model or prop to export (default: the first of the file)")
	set.StringVar(model, "shape", "", "The same as --model")
	name := set.String("name", "", "Name of the prop (default: the model's id)")
	cell := set.Float64("cell", 1, "Metres across a cell of the area")
	resolution := set.Int("resolution", voxelkit.DefaultResolution, "Cubes across a cell of the area (its resolution times its detail)")
	surfaces := set.String("surfaces", "", "File with the surface set, where it is not found by itself")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("export-props: expected one file")
	}
	if !(*cell > 0) || *resolution < 1 {
		return fmt.Errorf("export-props: --cell and --resolution are above 0")
	}
	outAbs, err := outPath("export-props", *out)
	if err != nil {
		return err
	}
	doc, err := loadVoxelSubject("export-props", pos[0], *surfaces, *model)
	if err != nil {
		return err
	}
	var result struct {
		Subject string            `json:"subject"`
		Name    string            `json:"name"`
		Cubes   int               `json:"cubes"`
		Boxes   []json.RawMessage `json:"boxes"`
		Notes   []string          `json:"notes"`
		// Cubes across a cell that the boxes need, which is what was asked for if they fit it.
		Resolution int `json:"resolution"`
	}
	params := map[string]any{"subject": *model, "cellMetres": *cell, "resolution": *resolution}
	if *name != "" {
		params["name"] = *name
	}
	if err := callVoxelWorker("voxel.exportProps", doc, params, &result); err != nil {
		return err
	}
	if result.Resolution < 1 {
		return fmt.Errorf("export-props: the Node worker is older than this studio; build it with pnpm --filter @asset-studio/node-worker build")
	}
	// A box to a line, under the name an area has them by, with what the area would say of its cubes.
	var text strings.Builder
	key, _ := json.Marshal(result.Name)
	fmt.Fprintf(&text, "{\n  \"resolution\": %d,\n  \"cell_size\": %g,\n  \"prop_shapes\": {\n    %s: [", result.Resolution, *cell, key)
	for i, box := range result.Boxes {
		if i > 0 {
			text.WriteByte(',')
		}
		fmt.Fprintf(&text, "\n      %s", box)
	}
	text.WriteString("\n    ]\n  }\n}\n")
	if err := os.WriteFile(outAbs, []byte(text.String()), 0o644); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(map[string]any{
			"ok": true, "out": outAbs, "subject": result.Subject, "name": result.Name, "cubes": result.Cubes,
			"boxes": len(result.Boxes), "resolution": result.Resolution, "cell_size": *cell, "prop_shapes": map[string]any{result.Name: result.Boxes}, "notes": result.Notes,
		})
	}
	for _, note := range result.Notes {
		fmt.Fprintln(os.Stderr, "note:", note)
	}
	fmt.Printf("%s -> %s: %d cubes in %d boxes\n", result.Subject, outAbs, result.Cubes, len(result.Boxes))
	return nil
}

func runVoxelExportPropSet(args []string) error {
	flags, pos := splitFlagsAndPositionals(args, takesValues("output", "set", "surfaces", "rusty", "picture-bg"))
	set := flag.NewFlagSet("voxel export-prop-set", flag.ExitOnError)
	output := set.String("output", "", "Folder of the module to write to (required)")
	id := set.String("set", "", "prop_set to export (default: the only one of the file)")
	surfaces := set.String("surfaces", "", "File with the surface set, where it is not found by itself")
	rusty := set.String("rusty", "", "The Engine's command that packs cube objects (default: STUDIO_RUSTY, the one on PATH, or the newest installed)")
	pictureBg := set.String("picture-bg", "", "Hex background (#RRGGBB or #RGB) to composite transparent pixels in model pictures over (default: underlying voxel surface/texture colour)")
	force := set.Bool("force", false, "Write over a file that holds other definitions")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("export-prop-set: expected one file")
	}
	if *output == "" {
		return fmt.Errorf("export-prop-set: --output FOLDER is required")
	}
	if *pictureBg != "" && !voxelHex.MatchString(*pictureBg) {
		return fmt.Errorf("export-prop-set: --picture-bg takes a hex colour as #RGB or #RRGGBB, not %q", *pictureBg)
	}
	folder, err := filepath.Abs(*output)
	if err != nil {
		return err
	}
	doc, err := voxelkit.LoadWith(pos[0], voxelkit.Options{Surfaces: *surfaces})
	if err != nil {
		return err
	}
	made, err := voxelexport.MakePropSet(context.Background(), doc, voxelexport.Options{RepoRoot: findRepoRoot(), Set: *id, Folder: folder, Rusty: *rusty, Force: *force, PictureBg: *pictureBg})
	if err != nil {
		return fmt.Errorf("export-prop-set: %w", err)
	}
	if err := made.Write(folder); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(struct {
			OK     bool     `json:"ok"`
			Output string   `json:"output"`
			Files  []string `json:"files"`
			*voxelexport.PropSet
		}{true, folder, made.Paths(), made})
	}
	for _, warning := range made.Warnings {
		fmt.Fprintln(os.Stderr, "warning:", warning)
	}
	fmt.Printf("%s -> %s: %d breakable objects, %d meshes, %d pictures\n", made.ID, folder, len(made.Objects), len(made.Meshes), len(made.Images))
	for _, path := range made.Paths() {
		fmt.Println("  " + path)
	}
	if len(made.Removed) > 0 {
		fmt.Println("removed from the export before: " + strings.Join(made.Removed, ", "))
	}
	if len(made.Elsewhere) > 0 {
		fmt.Println("made elsewhere: " + strings.Join(made.Elsewhere, ", "))
	}
	return nil
}

// writeVoxelModel writes a new file with one model, or refuses where there is one already.
func writeVoxelModel(path string, model map[string]any, surfacesFile string) error {
	if surfacesFile != "" {
		abs, err := filepath.Abs(surfacesFile)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(filepath.Dir(path), abs)
		if err != nil {
			return err
		}
		if filepath.Dir(rel) != "." { // one beside it is found by itself
			model["surfaces_file"] = filepath.ToSlash(rel)
		}
	}
	var text strings.Builder
	text.WriteString("[\n  {")
	first := true
	for _, field := range []string{"type", "id", "name", "surfaces", "surfaces_file", "cube", "size", "min", "legend", "layers"} {
		value, there := model[field]
		if !there {
			continue
		}
		if !first {
			text.WriteByte(',')
		}
		first = false
		raw, err := json.MarshalIndent(value, "    ", "  ")
		if field == "size" || field == "min" {
			raw, err = json.Marshal(value)
		}
		if err != nil {
			return err
		}
		fmt.Fprintf(&text, "\n    %q: %s", field, raw)
	}
	text.WriteString("\n  }\n]\n")
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if errors.Is(err, fs.ErrExist) {
		return fmt.Errorf("%s is there already; give another --out, or add to it in the lab", path)
	}
	if err != nil {
		return err
	}
	_, err = file.WriteString(text.String())
	return errors.Join(err, file.Close())
}

var voxelID = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)

func voxelIDOf(command, given, path string) (string, error) {
	id := strings.TrimSpace(given)
	if id == "" {
		id = voxelkit.ReliefID(strings.TrimSuffix(filepath.Base(path), filepath.Ext(path)))
	}
	if !voxelID.MatchString(id) {
		return "", fmt.Errorf("%s: '%s' is not an id: small letters, digits and underscores, a letter first", command, id)
	}
	return id, nil
}

func runVoxelImportProps(args []string) error {
	flags, pos := splitFlagsAndPositionals(args, takesValues("out", "model", "shape", "id", "resolution", "surfaces"))
	set := flag.NewFlagSet("voxel import-props", flag.ExitOnError)
	out := set.String("out", "", "Model file to write (required)")
	shape := set.String("model", "", "Prop to import (default: the first of the file)")
	set.StringVar(shape, "shape", "", "The same as --model")
	id := set.String("id", "", "Id of the model (default: the prop's name)")
	resolution := set.Int("resolution", 0, "Cubes across a cell (default: the area's)")
	surfaces := set.String("surfaces", "", "File with the surface set, where it is not found by itself")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("import-props: expected one file")
	}
	outAbs, err := outPath("import-props", *out)
	if err != nil {
		return err
	}
	doc, err := loadVoxelSubject("import-props", pos[0], *surfaces, *shape)
	if err != nil {
		return err
	}
	if len(doc.Sets) == 0 {
		return fmt.Errorf("import-props: the surface set is not found; give the file it is in as --surfaces")
	}
	params := map[string]any{"subject": *shape, "surfaces": doc.Sets[0].ID}
	if *id != "" {
		if _, err := voxelIDOf("import-props", *id, ""); err != nil {
			return err
		}
		params["id"] = *id
	}
	if *resolution > 0 {
		params["resolution"] = *resolution
	}
	var result struct {
		Cubes int            `json:"cubes"`
		Grid  [3]int         `json:"grid"`
		Model map[string]any `json:"model"`
	}
	if err := callVoxelWorker("voxel.importProps", doc, params, &result); err != nil {
		return err
	}
	return finishVoxelImport(doc, outAbs, result.Model, result.Cubes, result.Grid, nil, *asJSON)
}

type voxelColor struct {
	Color   string `json:"color,omitempty"`
	Surface string `json:"surface"`
	Cubes   int    `json:"cubes"`
}

func finishVoxelImport(doc *voxelkit.Document, out string, model map[string]any, cubes int, grid [3]int, colors []voxelColor, asJSON bool) error {
	if err := writeVoxelModel(out, model, doc.FileOf(fmt.Sprint(model["surfaces"]))); err != nil {
		return err
	}
	if asJSON {
		result := map[string]any{"ok": true, "out": out, "id": model["id"], "cubes": cubes, "size": grid, "legend": model["legend"]}
		if colors != nil {
			result["colors"] = colors
		}
		return writeJSON(result)
	}
	for _, one := range colors {
		fmt.Printf("%s %6d cubes -> %s\n", one.Color, one.Cubes, one.Surface)
	}
	fmt.Printf("%v -> %s: %d cubes, %d by %d by %d\n", model["id"], out, cubes, grid[0], grid[1], grid[2])
	return nil
}

func runVoxelImportVox(args []string) error {
	flags, pos := splitFlagsAndPositionals(args, takesValues("out", "surfaces", "set", "id", "cube", "index"))
	set := flag.NewFlagSet("voxel import-vox", flag.ExitOnError)
	out := set.String("out", "", "Model file to write (required)")
	surfaces := set.String("surfaces", "", "File with the surface set (required)")
	setID := set.String("set", "", "surface_set to use where the file has several")
	id := set.String("id", "", "Id of the model (default: the file's name)")
	cube := set.Float64("cube", 1.0/voxelkit.DefaultResolution, "Metres across a cube")
	index := set.Int("index", 0, "Which of the file's models, from 0")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("import-vox: expected one .vox file")
	}
	if *surfaces == "" {
		return fmt.Errorf("import-vox: --surfaces FILE is required, the file with the surface_set to choose from")
	}
	if !(*cube > 0 && *cube <= 1) {
		return fmt.Errorf("import-vox: --cube is above 0 and at most 1 metre, not %g", *cube)
	}
	outAbs, err := outPath("import-vox", *out)
	if err != nil {
		return err
	}
	name, err := voxelIDOf("import-vox", *id, pos[0])
	if err != nil {
		return err
	}
	raw, err := os.ReadFile(pos[0])
	if err != nil {
		return err
	}
	doc, err := voxelkit.Load(*surfaces)
	if err != nil {
		return err
	}
	chosen, err := voxelSetOf("import-vox", doc, *setID)
	if err != nil {
		return err
	}
	var result struct {
		Cubes  int            `json:"cubes"`
		Grid   [3]int         `json:"grid"`
		Colors []voxelColor   `json:"colors"`
		Model  map[string]any `json:"model"`
	}
	params := map[string]any{"vox": base64.StdEncoding.EncodeToString(raw), "pictures": voxelPictures(doc), "surfaces": chosen, "id": name, "cube": *cube, "index": *index}
	if err := callVoxelWorker("voxel.importVox", doc, params, &result); err != nil {
		return err
	}
	return finishVoxelImport(doc, outAbs, result.Model, result.Cubes, result.Grid, result.Colors, *asJSON)
}

func voxelSetOf(command string, doc *voxelkit.Document, id string) (string, error) {
	var there []string
	for _, one := range doc.Sets {
		if one.ID == id || id == "" {
			return one.ID, nil
		}
		there = append(there, one.ID)
	}
	return "", fmt.Errorf("%s: no surface set %q; the file has %s", command, id, strings.Join(there, ", "))
}

func runVoxelNew(args []string) error {
	flags, pos := splitFlagsAndPositionals(args, takesValues("id", "size", "cube", "set", "surfaces", "surface", "slope"))
	set := flag.NewFlagSet("voxel new", flag.ExitOnError)
	id := set.String("id", "", "Id of the first model (default: the file's name)")
	size := set.String("size", "16,16,16", "Cubes to the east, the south and up")
	cube := set.Float64("cube", 1.0/voxelkit.DefaultResolution, "Metres across a cube: 0.0625, or 0.03125 for the half cubes of reliefs")
	setID := set.String("set", "", "surface_set to use where the file has several")
	surfaces := set.String("surfaces", "", "File with the surface set (required)")
	surface := set.String("surface", "", "Surface of the block to start from (default: the set's first)")
	slope := set.String("slope", "", "Optional slope rule for the starter mark (e.g. \"top\", \"top south\", \"top north, top south\")")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("new: expected one file to write")
	}
	if *surfaces == "" {
		return fmt.Errorf("new: --surfaces FILE is required, the file with the surface_set the model is made of")
	}
	var parsedSlope any
	if strings.TrimSpace(*slope) != "" {
		var err error
		if parsedSlope, err = voxelkit.ParseSlopeInput(*slope); err != nil {
			return fmt.Errorf("new: --slope: %w", err)
		}
	}
	var edges [3]int
	parts := strings.Split(*size, ",")
	for i := range edges {
		if len(parts) == 3 {
			edges[i], _ = strconv.Atoi(strings.TrimSpace(parts[i]))
		}
		if edges[i] < 1 || edges[i] > voxelkit.MaxModel {
			return fmt.Errorf("new: --size is EAST,SOUTH,UP, each 1 to %d cubes, not %q", voxelkit.MaxModel, *size)
		}
	}
	if !(*cube > 0 && *cube <= 1) {
		return fmt.Errorf("new: --cube is above 0 and at most 1 metre, not %g", *cube)
	}
	name, err := voxelIDOf("new", *id, pos[0])
	if err != nil {
		return err
	}
	doc, err := voxelkit.Load(*surfaces)
	if err != nil {
		return err
	}
	chosen, err := voxelSetOf("new", doc, *setID)
	if err != nil {
		return err
	}
	var names []string
	for _, one := range doc.Sets {
		if one.ID == chosen {
			names = one.Names("surfaces")
		}
	}
	made := *surface
	for _, one := range names {
		if made == "" || one == made {
			made = one
			break
		}
	}
	if len(names) == 0 || (*surface != "" && !containsText(names, *surface)) {
		return fmt.Errorf("new: %q is not a surface of %s, which has %s", *surface, chosen, strings.Join(names, ", "))
	}
	outAbs, err := outPath("new", pos[0])
	if err != nil {
		return err
	}
	// A block to carve from, a quarter of the way in from the sides.
	rows := make([]string, edges[1])
	inX, inY := edges[0]/4, edges[1]/4
	for i := range rows {
		rows[i] = strings.Repeat(".", edges[0])
		if i >= inY && i < edges[1]-inY {
			rows[i] = strings.Repeat(".", inX) + strings.Repeat("#", edges[0]-2*inX) + strings.Repeat(".", inX)
		}
	}
	high := (edges[2] + 1) / 2
	layers := []any{map[string]any{"times": high, "rows": rows}}
	if high < edges[2] {
		blank := make([]string, edges[1])
		for i := range blank {
			blank[i] = strings.Repeat(".", edges[0])
		}
		layers = append(layers, map[string]any{"times": edges[2] - high, "rows": blank})
	}
	var legend any = map[string]string{"#": made}
	if parsedSlope != nil {
		legend = map[string]any{"#": map[string]any{"surface": made, "slope": parsedSlope}}
	}
	model := map[string]any{"type": "voxel_model", "id": name, "surfaces": chosen, "cube": *cube, "size": edges, "legend": legend, "layers": layers}
	if err := writeVoxelModel(outAbs, model, *surfaces); err != nil {
		return err
	}
	if *asJSON {
		payload := map[string]any{"ok": true, "out": outAbs, "id": name, "size": edges, "cube": *cube, "surfaces": chosen}
		if parsedSlope != nil {
			payload["slope"] = parsedSlope
		}
		return writeJSON(payload)
	}
	extra := ""
	if parsedSlope != nil {
		extra = fmt.Sprintf(", slope %v", parsedSlope)
	}
	fmt.Printf("%s -> %s: %d by %d by %d cubes of %g m, made of %s%s\n", name, outAbs, edges[0], edges[1], edges[2], *cube, made, extra)
	return nil
}

func runVoxelSlope(args []string) error {
	const command = "slope"
	flags, pos := splitFlagsAndPositionals(args, takesValues("model", "mark", "set", "surfaces"))
	fs := flag.NewFlagSet("voxel slope", flag.ExitOnError)
	modelID := fs.String("model", "", "voxel_model to inspect or edit (default: first model in file)")
	mark := fs.String("mark", "", "Legend mark to update when using --set or --clear")
	setSlope := fs.String("set", "", "Slope rule to set (e.g. \"top\", \"top south\", \"top north, top south\")")
	clearSlope := fs.Bool("clear", false, "Clear slope from --mark")
	surfaces := fs.String("surfaces", "", "File with the surface set, where it is not found by itself")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(flags)
	explicit := flagSetExplicit(fs)
	if len(pos) != 1 {
		return fmt.Errorf("%s: expected one voxel_model JSON file", command)
	}
	editing := explicit["set"] || *clearSlope
	if explicit["set"] && *clearSlope {
		return fmt.Errorf("%s: pass either --set or --clear, not both", command)
	}
	if editing && *mark == "" {
		return fmt.Errorf("%s: --mark is required with --set or --clear", command)
	}
	if !editing && *mark != "" {
		return fmt.Errorf("%s: --mark requires --set or --clear", command)
	}
	doc, err := voxelkit.LoadWith(pos[0], voxelkit.Options{Surfaces: *surfaces})
	if err != nil {
		return err
	}
	var target *voxelkit.Definition
	for i := range doc.Models {
		if *modelID == "" || doc.Models[i].ID == *modelID {
			target = &doc.Models[i]
			break
		}
	}
	if target == nil {
		if *modelID != "" {
			return fmt.Errorf("%s: no voxel_model %q in %s", command, *modelID, pos[0])
		}
		return fmt.Errorf("%s: %s has no voxel_model", command, pos[0])
	}
	size := modelSizeOf(target.JSON)
	if editing {
		legend, _ := target.JSON["legend"].(map[string]any)
		rawEntry, ok := legend[*mark]
		if !ok {
			return fmt.Errorf("%s: model %q has no legend mark %q", command, target.ID, *mark)
		}
		var parsed any
		if !*clearSlope {
			parsed, err = voxelkit.ParseSlopeInput(*setSlope)
			if err != nil {
				return fmt.Errorf("%s: --set: %w", command, err)
			}
			if entryMap, isMap := rawEntry.(map[string]any); isMap {
				if vNum, ok := entryMap["variant"].(json.Number); ok {
					if v, err := vNum.Int64(); err == nil && v > voxelkit.MostCutVariant {
						return fmt.Errorf("%s: mark %q has variant %d; sloped cubes support variants 0 to %d", command, *mark, v, voxelkit.MostCutVariant)
					}
				}
			}
			// Check for picture-on-sloped-cube conflict against candidate legend before mutating.
			if pics, _ := target.JSON["pictures"].(map[string]any); len(pics) > 0 {
				candSpec := map[string]any{}
				for k, v := range target.JSON {
					candSpec[k] = v
				}
				candLegend := map[string]any{}
				for k, v := range legend {
					candLegend[k] = v
				}
				candEntry := map[string]any{}
				switch e := rawEntry.(type) {
				case string:
					candEntry["surface"] = e
				case map[string]any:
					for k, v := range e {
						candEntry[k] = v
					}
				}
				candEntry["slope"] = parsed
				candLegend[*mark] = candEntry
				candSpec["legend"] = candLegend
				candAnalysis := voxelkit.ResolveModelSlopes(candSpec, size)
				for picName, rawPic := range pics {
					picMap, _ := rawPic.(map[string]any)
					side, _ := picMap["side"].(string)
					rawMarks, _ := picMap["marks"].([]any)
					var picMarks []string
					for _, rm := range rawMarks {
						if s, ok := rm.(string); ok {
							picMarks = append(picMarks, s)
						}
					}
					if xyz, conflict := candAnalysis.OutermostSloped(side, picMarks); conflict {
						return fmt.Errorf("%s: picture %q lies on the cube at %v, which would have a slope", command, picName, xyz)
					}
				}
			}
		}
		params := map[string]any{"subject": target.ID, "mark": *mark}
		if !*clearSlope {
			params["slope"] = parsed
		}
		var result struct {
			ID    string `json:"id"`
			Mark  string `json:"mark"`
			Slope any    `json:"slope"`
			Text  string `json:"text"`
		}
		if err := callVoxelWorker("voxel.setSlope", doc, params, &result); err != nil {
			return err
		}
		if err := replaceVoxelFile(doc, doc.Files[target.File].Path, result.Text); err != nil {
			return err
		}
		doc, err = voxelkit.LoadWith(pos[0], voxelkit.Options{Surfaces: *surfaces})
		if err != nil {
			return err
		}
		for i := range doc.Models {
			if doc.Models[i].ID == target.ID {
				target = &doc.Models[i]
				break
			}
		}
		size = modelSizeOf(target.JSON)
	}
	analysis := voxelkit.ResolveModelSlopes(target.JSON, size)
	if analysis == nil {
		return fmt.Errorf("%s: model %q has invalid size", command, target.ID)
	}
	if *asJSON {
		payload := map[string]any{
			"ok":          true,
			"id":          target.ID,
			"totalCubes":  analysis.TotalCubes,
			"slopedCubes": analysis.SlopedCubes,
			"marks":       analysis.ByMark,
		}
		if editing {
			payload["editedMark"] = *mark
			payload["cleared"] = *clearSlope
		}
		return writeJSON(payload)
	}
	fmt.Printf("%s: %d/%d cubes sloped\n", target.ID, analysis.SlopedCubes, analysis.TotalCubes)
	for _, rep := range analysis.ByMark {
		if rep.Slope == nil {
			fmt.Printf("  %s (%s): whole (%d cubes)\n", rep.Mark, rep.Surface, rep.Cubes)
			continue
		}
		var parts []string
		for _, name := range voxelkit.SortedShapeNames(rep.Shapes) {
			parts = append(parts, fmt.Sprintf("%s=%d", name, rep.Shapes[name]))
		}
		breakdown := ""
		if len(parts) > 0 {
			breakdown = " [" + strings.Join(parts, ", ") + "]"
		}
		fmt.Printf("  %s (%s): slope %v (%d/%d sloped)%s\n", rep.Mark, rep.Surface, rep.Slope, rep.Sloped, rep.Cubes, breakdown)
	}
	return nil
}

func modelSizeOf(spec map[string]any) [3]int {
	var out [3]int
	list, _ := spec["size"].([]any)
	for i := range 3 {
		if len(list) == 3 {
			if n, ok := list[i].(json.Number); ok {
				if f, err := n.Float64(); err == nil {
					out[i] = int(f)
				}
			}
		}
	}
	return out
}

func containsText(list []string, sought string) bool {
	for _, one := range list {
		if one == sought {
			return true
		}
	}
	return false
}

func flagSetExplicit(fs *flag.FlagSet) map[string]bool {
	set := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { set[f.Name] = true })
	return set
}

func modelHasTreeLayers(doc *voxelkit.Document, modelID string) (hasFoliage, hasSkirt bool) {
	if doc == nil {
		return false, false
	}
	for _, m := range doc.Models {
		if modelID == "" || m.ID == modelID {
			return m.JSON["foliage"] != nil, m.JSON["ground_skirt"] != nil
		}
	}
	return false, false
}
