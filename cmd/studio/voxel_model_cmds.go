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
	Subject   string            `json:"subject"`
	Bytes     int               `json:"bytes"`
	Cubes     int               `json:"cubes"`
	Grid      [3]int            `json:"grid"`
	Cube      float64           `json:"cube"`
	Rigged    bool              `json:"rigged"`
	Triangles int               `json:"triangles"`
	Vertices  int               `json:"vertices"`
	Materials []string          `json:"materials"`
	Joints    []string          `json:"joints"`
	Clips     []json.RawMessage `json:"clips"`
	Atlas     [2]int            `json:"atlas"`
	Size      [3]float64        `json:"size"`
	Asset     json.RawMessage   `json:"asset"`
	Notes     []string          `json:"notes"`
}

func runVoxelExportGlb(args []string) error {
	flags, pos := splitFlagsAndPositionals(args, takesValues("out", "model", "shape", "scale", "texels", "surfaces", "file"))
	set := flag.NewFlagSet("voxel export-glb", flag.ExitOnError)
	out := set.String("out", "", "GLB to write (required)")
	model := set.String("model", "", "voxel_model or prop to export (default: the first of the file)")
	set.StringVar(model, "shape", "", "The same as --model")
	rigged := set.Bool("rigged", false, "With a skin and the model's clips, for media \"model\"; a static mesh without")
	scale := set.Float64("scale", 0, "Metres across a cube (default: the model's own)")
	texels := set.Int("texels", 0, "Pixels across a cube, 1 to 32 (default 4, or as many as its pictures need up to 16)")
	surfaces := set.String("surfaces", "", "File with the surface set, where it is not found by itself")
	file := set.String("file", "", "Where the module will have the GLB, for the printed asset entry")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("export-glb: expected one file")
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
	fmt.Printf("%s -> %s: %d cubes, %d triangles, %d materials, %dx%d picture, %.1f kB, %.3f m high\n",
		result.Subject, outAbs, result.Cubes, result.Triangles, len(result.Materials), result.Atlas[0], result.Atlas[1], float64(result.Bytes)/1000, result.Size[2])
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
	flags, pos := splitFlagsAndPositionals(args, takesValues("output", "set", "surfaces", "rusty"))
	set := flag.NewFlagSet("voxel export-prop-set", flag.ExitOnError)
	output := set.String("output", "", "Folder of the module to write to (required)")
	id := set.String("set", "", "prop_set to export (default: the only one of the file)")
	surfaces := set.String("surfaces", "", "File with the surface set, where it is not found by itself")
	rusty := set.String("rusty", "", "The Engine's command that packs cube objects (default: STUDIO_RUSTY, the one on PATH, or the newest installed)")
	force := set.Bool("force", false, "Write over a file that holds other definitions")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("export-prop-set: expected one file")
	}
	if *output == "" {
		return fmt.Errorf("export-prop-set: --output FOLDER is required")
	}
	folder, err := filepath.Abs(*output)
	if err != nil {
		return err
	}
	doc, err := voxelkit.LoadWith(pos[0], voxelkit.Options{Surfaces: *surfaces})
	if err != nil {
		return err
	}
	made, err := voxelexport.MakePropSet(context.Background(), doc, voxelexport.Options{RepoRoot: findRepoRoot(), Set: *id, Folder: folder, Rusty: *rusty, Force: *force})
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
	flags, pos := splitFlagsAndPositionals(args, takesValues("id", "size", "cube", "set", "surfaces", "surface"))
	set := flag.NewFlagSet("voxel new", flag.ExitOnError)
	id := set.String("id", "", "Id of the first model (default: the file's name)")
	size := set.String("size", "16,16,16", "Cubes to the east, the south and up")
	cube := set.Float64("cube", 1.0/voxelkit.DefaultResolution, "Metres across a cube: 0.0625, or 0.03125 for the half cubes of reliefs")
	setID := set.String("set", "", "surface_set to use where the file has several")
	surfaces := set.String("surfaces", "", "File with the surface set (required)")
	surface := set.String("surface", "", "Surface of the block to start from (default: the set's first)")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("new: expected one file to write")
	}
	if *surfaces == "" {
		return fmt.Errorf("new: --surfaces FILE is required, the file with the surface_set the model is made of")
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
	model := map[string]any{"type": "voxel_model", "id": name, "surfaces": chosen, "cube": *cube, "size": edges, "legend": map[string]string{"#": made}, "layers": layers}
	if err := writeVoxelModel(outAbs, model, *surfaces); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(map[string]any{"ok": true, "out": outAbs, "id": name, "size": edges, "cube": *cube, "surfaces": chosen})
	}
	fmt.Printf("%s -> %s: %d by %d by %d cubes of %g m, made of %s\n", name, outAbs, edges[0], edges[1], edges[2], *cube, made)
	return nil
}

func containsText(list []string, sought string) bool {
	for _, one := range list {
		if one == sought {
			return true
		}
	}
	return false
}
