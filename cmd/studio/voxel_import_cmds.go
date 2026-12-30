package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/voxelexport"
	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

// voxelViews are the ways a thing is drawn from.
var voxelViews = []string{"front", "side", "back", "top"}

// voxelImage is an image that is named on the command line, or a part of one.
type voxelImage struct {
	path   string
	img    image.Image
	region []int // left, top, width, height from the image's corner, or nil for all of it
}

var (
	voxelFrame = regexp.MustCompile(`^(.+)#(\d+)/(\d+)$`)
	voxelPart  = regexp.MustCompile(`^(.+)@(\d+),(\d+),(\d+),(\d+)$`)
)

// readVoxelImage reads PATH, PATH#N/COUNT for one of the frames that stand beside each other, or PATH@X,Y,W,H for a part in pixels.
func readVoxelImage(command, given string) (*voxelImage, error) {
	path, frame, part := given, voxelFrame.FindStringSubmatch(given), voxelPart.FindStringSubmatch(given)
	if info, err := os.Stat(given); err == nil && !info.IsDir() {
		frame, part = nil, nil // a file that is called so
	}
	numbers := func(from []string) []int {
		out := make([]int, len(from))
		for i, one := range from {
			out[i], _ = strconv.Atoi(one)
		}
		return out
	}
	if frame != nil {
		path = frame[1]
	} else if part != nil {
		path = part[1]
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	img, err := voxelexport.ReadImage(abs)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", command, err)
	}
	size := img.Bounds().Size()
	out := &voxelImage{path: abs, img: img}
	switch {
	case frame != nil:
		at := numbers(frame[2:])
		if at[0] < 1 || at[0] > at[1] || at[1] > size.X {
			return nil, fmt.Errorf("%s: %s: frames count from 1 up to how many there are, and are a pixel wide or more", command, given)
		}
		edge := func(n int) int { return int(math.Round(float64(n) * float64(size.X) / float64(at[1]))) }
		out.region = []int{edge(at[0] - 1), 0, edge(at[0]) - edge(at[0]-1), size.Y}
	case part != nil:
		out.region = numbers(part[2:])
	}
	if r := out.region; r != nil && (r[2] < 1 || r[3] < 1 || r[0]+r[2] > size.X || r[1]+r[3] > size.Y) {
		return nil, fmt.Errorf("%s: %s lies outside the image, which is %d by %d", command, given, size.X, size.Y)
	}
	return out, nil
}

// sent is the image as the worker takes it, called as a file in folder has to call it.
func (v *voxelImage) sent(folder string, flip bool) (map[string]any, error) {
	rel, err := filepath.Rel(folder, v.path)
	if err != nil {
		return nil, err
	}
	pixels := voxelexport.PixelsOf(v.img)
	out := map[string]any{"width": pixels.Width, "height": pixels.Height, "rgba": pixels.RGBA, "image": filepath.ToSlash(rel)}
	if v.region != nil {
		out["region"] = v.region
	}
	if flip {
		out["flip"] = true
	}
	return out, nil
}

// png is the part that is meant, as a file of its own.
func (v *voxelImage) png(flip bool) ([]byte, error) {
	bounds := v.img.Bounds()
	region := v.region
	if region == nil {
		region = []int{0, 0, bounds.Dx(), bounds.Dy()}
	}
	out := image.NewNRGBA(image.Rect(0, 0, region[2], region[3]))
	for y := range region[3] {
		for x := range region[2] {
			at := x
			if flip {
				at = region[2] - 1 - x
			}
			out.Set(x, y, v.img.At(bounds.Min.X+region[0]+at, bounds.Min.Y+region[1]+y))
		}
	}
	var buffer bytes.Buffer
	err := png.Encode(&buffer, out)
	return buffer.Bytes(), err
}

// voxelReferences are the pictures to show beside the views of a proof sheet: those that are given, over those that the file has kept.
func voxelReferences(doc *voxelkit.Document, given map[string]*string, kept bool, model, kit, piece string) (map[string][]byte, error) {
	out := map[string][]byte{}
	asked := kept
	for _, path := range given {
		asked = asked || *path != ""
	}
	if asked && model == "" && piece == "" {
		return nil, fmt.Errorf("render: reference art goes with --model or --piece")
	}
	if kept {
		if piece != "" {
			if kit == "" && len(doc.Kits) > 0 {
				kit = doc.Kits[0].ID
			}
			piece = kit + "/" + piece
		}
		references := doc.ReferencesOf(model, piece)
		if len(references) == 0 {
			return nil, fmt.Errorf("render: the file has kept no references of it whose images are there")
		}
		for view, one := range references {
			img, err := voxelexport.ReadImage(one.Path)
			if err != nil {
				return nil, fmt.Errorf("render: %w", err)
			}
			size := img.Bounds().Size()
			region := one.Region
			if region != nil && (region[0] < 0 || region[1] < 0 || region[2] < 1 || region[3] < 1 || region[0]+region[2] > size.X || region[1]+region[3] > size.Y) {
				return nil, fmt.Errorf("render: the %s's part of %s lies outside of it", view, one.Path)
			}
			if out[view], err = (&voxelImage{img: img, region: region}).png(one.Flip); err != nil {
				return nil, err
			}
		}
	}
	for view, path := range given {
		if *path == "" {
			continue
		}
		img, err := readVoxelImage("render", *path)
		if err != nil {
			return nil, err
		}
		if out[view], err = img.png(false); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// voxelMatching are the flags of how pictures become surfaces.
type voxelMatching struct {
	only, ignore *string
	most         *int
	solid        *float64
}

var voxelMatchingValues = []string{"only", "ignore", "most", "solid"}

func voxelMatchingFlags(set *flag.FlagSet) voxelMatching {
	return voxelMatching{
		only:   set.String("only", "", "Surfaces to choose from, with commas between them (default: all that are no state of another)"),
		ignore: set.String("ignore", "", "Colours that are no part of it where they lie outside, such as a shadow: #RRGGBB, with commas between them"),
		most:   set.Int("most", 8, "Surfaces it is made of at the most; 0 for as many as there are"),
		solid:  set.Float64("solid", 0.5, "How much of a cube the picture has to fill, above 0 and up to 1"),
	}
}

func voxelList(given string) []string {
	out := []string{}
	for _, one := range strings.Split(given, ",") {
		if one = strings.TrimSpace(one); one != "" {
			out = append(out, one)
		}
	}
	return out
}

var voxelHex = regexp.MustCompile(`^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$`)

func voxelIgnored(command, given string) ([]string, error) {
	colors := voxelList(given)
	for _, one := range colors {
		if !voxelHex.MatchString(one) {
			return nil, fmt.Errorf("%s: --ignore takes colours as #RRGGBB, not %q", command, one)
		}
	}
	return colors, nil
}

func (m voxelMatching) options(command string) (map[string]any, error) {
	if !(*m.solid > 0 && *m.solid <= 1) {
		return nil, fmt.Errorf("%s: --solid is above 0 and at most 1, not %g", command, *m.solid)
	}
	if *m.most < 0 {
		return nil, fmt.Errorf("%s: --most is 0 or more, not %d", command, *m.most)
	}
	colors, err := voxelIgnored(command, *m.ignore)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"solid": *m.solid, "ignore": colors}
	if *m.most > 0 {
		out["most"] = *m.most
	}
	if only := voxelList(*m.only); len(only) > 0 {
		out["only"] = only
	}
	return out, nil
}

// voxelEdges reads cubes along some sides, where 0 or nothing is for the pictures to say.
func voxelEdges(command, given, sides string, most int) ([]int, error) {
	edges := make([]int, strings.Count(sides, ",")+1)
	if strings.TrimSpace(given) == "" {
		return edges, nil
	}
	parts := strings.Split(given, ",")
	ok := len(parts) == len(edges)
	for i := range edges {
		if ok && strings.TrimSpace(parts[i]) != "" {
			var err error
			edges[i], err = strconv.Atoi(strings.TrimSpace(parts[i]))
			ok = err == nil && edges[i] >= 0 && edges[i] <= most
		}
	}
	if !ok {
		return nil, fmt.Errorf("%s: --size is %s in cubes, each up to %d and 0 where the picture says it, not %q", command, sides, most, given)
	}
	return edges, nil
}

// voxelMade is a file that the worker made.
type voxelMade struct {
	Path   string `json:"path"`
	Text   string `json:"text"`
	Base64 []byte `json:"base64"`
}

// writeNewVoxelFiles writes files that are not there yet, all or none.
func writeNewVoxelFiles(command string, files map[string][]byte) error {
	return writeVoxelFiles(command, files, false)
}

// writeVoxelFiles writes files, refusing existing files unless force is true.
func writeVoxelFiles(command string, files map[string][]byte, force bool) error {
	if !force {
		for path := range files {
			if _, err := os.Lstat(path); err == nil {
				return fmt.Errorf("%s: %s is there already; give another --out or --id, or pass --force", command, path)
			} else if !errors.Is(err, fs.ErrNotExist) {
				return err
			}
		}
	}
	for path, data := range files {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		if force {
			if err := os.WriteFile(path, data, 0o644); err != nil {
				return err
			}
			continue
		}
		file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if err != nil {
			return err
		}
		_, err = file.Write(data)
		if err := errors.Join(err, file.Close()); err != nil {
			return err
		}
	}
	return nil
}

func sortedPaths(files map[string][]byte) []string {
	out := []string{}
	for path := range files {
		out = append(out, path)
	}
	slices.Sort(out)
	return out
}

func runVoxelImportViews(args []string) error {
	const command = "import-views"
	flags, pos := splitFlagsAndPositionals(args, takesValues(append(voxelMatchingValues, "front", "side", "back", "top", "surfaces", "set", "id", "out", "size", "cube", "flip")...))
	set := flag.NewFlagSet("voxel import-views", flag.ExitOnError)
	given := map[string]*string{}
	for _, view := range voxelViews {
		given[view] = set.String(view, "", "Picture of its "+view+": PATH, PATH#N/COUNT or PATH@X,Y,W,H")
	}
	lathe := set.Bool("lathe", false, "Turn the front about its middle, for what is round")
	surfaces := set.String("surfaces", "", "File with the surface set (required)")
	setID := set.String("set", "", "surface_set to use where the file has several")
	id := set.String("id", "", "Id of the model (default: the front's name)")
	out := set.String("out", "", "Model file to write (required)")
	size := set.String("size", "", "Cubes EAST,SOUTH,UP; 0 for what the pictures' shapes give (default: 32 along the longest)")
	cube := set.Float64("cube", 1.0/voxelkit.DefaultResolution, "Metres across a cube")
	flip := set.String("flip", "", "Views to mirror, such as side for one that is drawn from the west")
	loose := set.Bool("loose", false, "Leave cubes that hang on nothing as they are")
	laid := set.Bool("pictures", false, "Lay the pictures themselves over the cubes, as images beside the model")
	matching := voxelMatchingFlags(set)
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) == 1 && *given["front"] == "" {
		*given["front"], pos = pos[0], nil
	}
	if len(pos) != 0 {
		return fmt.Errorf("%s: give the pictures as --front, --side, --back and --top", command)
	}
	if *given["front"] == "" || *surfaces == "" {
		return fmt.Errorf("%s: --front IMAGE and --surfaces FILE are required", command)
	}
	if !(*cube > 0 && *cube <= 1) {
		return fmt.Errorf("%s: --cube is above 0 and at most 1 metre, not %g", command, *cube)
	}
	options, err := matching.options(command)
	if err != nil {
		return err
	}
	edges, err := voxelEdges(command, *size, "EAST,SOUTH,UP", voxelkit.MaxModel)
	if err != nil {
		return err
	}
	options["size"], options["lathe"], options["loose"] = edges, *lathe, *loose
	outAbs, err := outPath(command, *out)
	if err != nil {
		return err
	}
	folder := filepath.Dir(outAbs)
	flips := voxelList(*flip)
	for _, one := range flips {
		if view, known := given[one]; !known || *view == "" {
			return fmt.Errorf("%s: --flip %s is not a view that is given", command, one)
		}
	}
	views := map[string]any{}
	name := *id
	for view, path := range given {
		if *path == "" {
			continue
		}
		img, err := readVoxelImage(command, *path)
		if err != nil {
			return err
		}
		if views[view], err = img.sent(folder, slices.Contains(flips, view)); err != nil {
			return err
		}
		if view == "front" {
			if name, err = voxelIDOf(command, *id, img.path); err != nil {
				return err
			}
		}
	}
	doc, chosen, err := loadVoxelSurfaces(command, *surfaces, *setID)
	if err != nil {
		return err
	}
	params := map[string]any{"views": views, "id": name, "surfaces": chosen, "cube": *cube, "options": options, "pictures": voxelPictures(doc)}
	if file, err := surfacesFileFor(outAbs, doc.FileOf(chosen)); err != nil {
		return err
	} else if file != "" {
		params["surfacesFile"] = file
	}
	if *laid {
		params["laid"] = "pictures/" + name + "_"
	}
	var result struct {
		Cubes   int             `json:"cubes"`
		Grid    [3]int          `json:"grid"`
		Colors  []voxelColor    `json:"colors"`
		Dropped int             `json:"dropped"`
		Bridged int             `json:"bridged"`
		Notes   []string        `json:"notes"`
		Text    string          `json:"text"`
		Files   []voxelMade     `json:"files"`
		Model   json.RawMessage `json:"model"`
	}
	if err := callVoxelWorker("voxel.importViews", doc, params, &result); err != nil {
		return err
	}
	files := map[string][]byte{outAbs: []byte(result.Text)}
	for _, one := range result.Files {
		files[filepath.Join(folder, filepath.FromSlash(one.Path))] = one.Base64
	}
	if err := writeNewVoxelFiles(command, files); err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(map[string]any{
			"ok": true, "out": outAbs, "id": name, "cubes": result.Cubes, "size": result.Grid, "surfaces": result.Colors,
			"dropped": result.Dropped, "bridged": result.Bridged, "notes": append([]string{}, result.Notes...), "files": sortedPaths(files),
		})
	}
	tellVoxelImport(result.Colors, result.Notes)
	if result.Dropped+result.Bridged > 0 {
		fmt.Printf("%d loose cubes left out, %d put in to hold others; --loose leaves them\n", result.Dropped, result.Bridged)
	}
	fmt.Printf("%s -> %s: %d cubes, %d by %d by %d\n", name, outAbs, result.Cubes, result.Grid[0], result.Grid[1], result.Grid[2])
	return nil
}

func tellVoxelImport(colors []voxelColor, notes []string) {
	for _, note := range notes {
		fmt.Fprintln(os.Stderr, "note:", note)
	}
	for _, one := range colors {
		fmt.Printf("%6d cubes of %s\n", one.Cubes, one.Surface)
	}
}

// loadVoxelSurfaces reads the file with the surface set that pictures are taken to.
func loadVoxelSurfaces(command, path, id string) (*voxelkit.Document, string, error) {
	doc, err := voxelkit.Load(path)
	if err != nil {
		return nil, "", err
	}
	chosen, err := voxelSetOf(command, doc, id)
	return doc, chosen, err
}

// surfacesFileFor is how a file names the one with its surface set, or blank where that lies beside it and is found by itself.
func surfacesFileFor(path, surfaces string) (string, error) {
	abs, err := filepath.Abs(surfaces)
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(filepath.Dir(path), abs)
	if err != nil || filepath.Dir(rel) == "." {
		return "", err
	}
	return filepath.ToSlash(rel), nil
}

func runVoxelImportPiece(args []string) error {
	const command = "import-piece"
	flags, pos := splitFlagsAndPositionals(args, takesValues(append(voxelMatchingValues, "into", "kit", "surfaces", "set", "id", "out", "size", "depth", "depth-mask", "foot", "cell", "resolution")...))
	set := flag.NewFlagSet("voxel import-piece", flag.ExitOnError)
	into := set.String("into", "", "Kit file to add the piece to")
	kit := set.String("kit", "", "voxel_kit to add it to where the file has several")
	surfaces := set.String("surfaces", "", "File with the surface set, for a file of its own, or where the kit does not lead to it")
	setID := set.String("set", "", "surface_set to use where the file has several")
	id := set.String("id", "", "Id of the piece (default: the picture's name)")
	out := set.String("out", "", "New kit file to write, with nothing but the piece")
	size := set.String("size", "", "Cubes WIDE,HIGH; 0 for what the picture's shape gives (default: a cell along the longer)")
	depth := set.Int("depth", 1, "Cubes it stands out of the wall, below 0 how far it is cut into it, or 0 to colour the wall")
	mask := set.String("depth-mask", "", "Picture of the same size: white is as deep as --depth, black level with the wall")
	texture := set.Bool("texture", false, "Show the picture itself on the foremost cubes, as a texture and a surface of its own")
	foot := set.Int("foot", 0, "With --texture, how many cubes above the floor its foot is placed")
	cell := set.Float64("cell", 1, "With --texture, metres across a cell")
	resolution := set.Int("resolution", voxelkit.DefaultResolution, "Cubes across a cell, for a file of its own")
	force := set.Bool("force", false, "Overwrite existing output texture/kit files and replace existing piece/surface definitions in place")
	matching := voxelMatchingFlags(set)
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("%s: expected one picture", command)
	}
	if (*into == "") == (*out == "") {
		return fmt.Errorf("%s: give --into with the kit file to add it to, or --out with a new file and --surfaces", command)
	}
	if *out != "" && *surfaces == "" {
		return fmt.Errorf("%s: --out needs --surfaces, the file with the surface_set", command)
	}
	if *depth < -64 || *depth > 64 || *foot < 0 || *foot > 1024 || *resolution < 1 || *resolution > 128 || !(*cell > 0) {
		return fmt.Errorf("%s: --depth runs from -64 to 64 cubes, --foot is up to 1024, --resolution 1 to 128, and --cell above 0", command)
	}
	options, err := matching.options(command)
	if err != nil {
		return err
	}
	edges, err := voxelEdges(command, *size, "WIDE,HIGH", 256)
	if err != nil {
		return err
	}
	options["size"], options["depth"], options["resolution"] = edges, *depth, *resolution
	picture, err := readVoxelImage(command, pos[0])
	if err != nil {
		return err
	}
	name, err := voxelIDOf(command, *id, picture.path)
	if err != nil {
		return err
	}
	var doc *voxelkit.Document
	var chosen, target string
	if *into != "" {
		if doc, err = voxelkit.LoadWith(*into, voxelkit.Options{Surfaces: *surfaces}); err != nil {
			return err
		}
		target = doc.Files[0].Path
		for i := range doc.Kits {
			if *kit != "" && doc.Kits[i].ID != *kit {
				continue
			}
			if found := doc.SetOf(doc.Kits[i]); found != nil && *setID == "" {
				chosen = found.ID
			}
			break
		}
		if chosen == "" {
			if chosen, err = voxelSetOf(command, doc, *setID); err != nil {
				return err
			}
		}
	} else {
		if target, err = outPath(command, *out); err != nil {
			return err
		}
		if doc, chosen, err = loadVoxelSurfaces(command, *surfaces, *setID); err != nil {
			return err
		}
	}
	folder := filepath.Dir(target)
	source, err := picture.sent(folder, false)
	if err != nil {
		return err
	}
	params := map[string]any{"source": source, "id": name, "surfaces": chosen, "options": options, "pictures": voxelPictures(doc), "into": *into != "", "kit": *kit, "force": *force}
	if *mask != "" {
		deeper, err := readVoxelImage(command, *mask)
		if err != nil {
			return err
		}
		params["mask"] = voxelexport.PixelsOf(deeper.img)
	}
	// An image goes beside the file whose entry names it: the set's own, or the new one.
	textureFile := "surfaces/" + name + ".png"
	texturePath := filepath.Join(folder, "surfaces", name+".png")
	if *into != "" {
		texturePath = filepath.Join(filepath.Dir(doc.FileOf(chosen)), "surfaces", name+".png")
	}
	if *texture {
		params["texture"] = map[string]any{"surface": name, "asset": name + "_picture", "file": textureFile, "height": *foot, "cell": *cell}
	}
	var result struct {
		Size       [2]int       `json:"size"`
		Kit        string       `json:"kit"`
		Colors     []voxelColor `json:"colors"`
		Notes      []string     `json:"notes"`
		Text       string       `json:"text"`
		References string       `json:"references"`
		Files      []voxelMade  `json:"files"`
		Texture    *struct {
			Base64 []byte `json:"base64"`
			Width  int    `json:"width"`
			Height int    `json:"height"`
		} `json:"texture"`
	}
	if err := callVoxelWorker("voxel.importPiece", doc, params, &result); err != nil {
		return err
	}
	files := map[string][]byte{}
	if result.Texture != nil {
		files[texturePath] = result.Texture.Base64
	}
	if *into == "" {
		files[target], files[voxelkit.ReferencesFile(target)] = []byte(result.Text), []byte(result.References)
	}
	if err := writeVoxelFiles(command, files, *force); err != nil {
		return err
	}
	changed := sortedPaths(files)
	for _, one := range result.Files {
		if err := replaceVoxelFile(doc, one.Path, one.Text); err != nil {
			return err
		}
		changed = append(changed, one.Path)
	}
	if *into == "" && surfacesFileNeeded(doc, target) {
		result.Notes = append(result.Notes, fmt.Sprintf("Its surface set is in %s; give validate and render --surfaces with that file, or move the piece to a kit of its module.", doc.FileOf(chosen)))
	}
	if *asJSON {
		answer := map[string]any{"ok": true, "out": target, "kit": result.Kit, "id": name, "size": result.Size, "surfaces": result.Colors, "notes": append([]string{}, result.Notes...), "files": changed}
		if result.Texture != nil {
			answer["texture"] = map[string]any{"path": texturePath, "surface": name, "width": result.Texture.Width, "height": result.Texture.Height}
		}
		return writeJSON(answer)
	}
	tellVoxelImport(result.Colors, result.Notes)
	fmt.Printf("%s -> %s of %s: %d by %d cubes\n", name, target, result.Kit, result.Size[0], result.Size[1])
	return nil
}

// surfacesFileNeeded is whether a new file does not lie beside the ones it takes its surfaces from.
func surfacesFileNeeded(doc *voxelkit.Document, target string) bool {
	return filepath.Dir(doc.Files[0].Path) != filepath.Dir(target)
}

// replaceVoxelFile writes a file of a document anew, unless somebody else has changed it since it was read.
func replaceVoxelFile(doc *voxelkit.Document, path, text string) error {
	for _, file := range doc.Files {
		if file.Path != path {
			continue
		}
		now, err := os.ReadFile(path)
		if err != nil && !(file.New && errors.Is(err, fs.ErrNotExist)) {
			return err
		}
		if err == nil && !bytes.Equal(now, file.Text) {
			return fmt.Errorf("%s changed while it was worked on; try again", path)
		}
		mode := fs.FileMode(0o644)
		if info, err := os.Stat(path); err == nil {
			mode = info.Mode().Perm()
		}
		temporary := path + ".new"
		if err := os.WriteFile(temporary, []byte(text), mode); err != nil {
			return err
		}
		return os.Rename(temporary, path)
	}
	return fmt.Errorf("%s is no file that was read", path)
}

func runVoxelCutPictures(args []string) error {
	const command = "cut-pictures"
	flags, pos := splitFlagsAndPositionals(args, takesValues("model", "folder", "surfaces", "picture-bg"))
	set := flag.NewFlagSet("voxel cut-pictures", flag.ExitOnError)
	model := set.String("model", "", "voxel_model whose pictures to cut (default: the first of the file)")
	folder := set.String("folder", "pictures", "Folder for the images, from the file's own")
	surfaces := set.String("surfaces", "", "File with the surface set, where it is not found by itself")
	pictureBg := set.String("picture-bg", "", "Hex background (#RRGGBB or #RGB) to composite transparent pixels over (default: underlying voxel surface/texture colour)")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("%s: expected one file", command)
	}
	if *pictureBg != "" && !voxelHex.MatchString(*pictureBg) {
		return fmt.Errorf("%s: --picture-bg takes a hex colour as #RGB or #RRGGBB, not %q", command, *pictureBg)
	}
	to := filepath.ToSlash(filepath.Clean(*folder))
	if filepath.IsAbs(*folder) {
		return fmt.Errorf("%s: --folder is counted from the folder of the file", command)
	}
	doc, err := loadVoxelSubject(command, pos[0], *surfaces, *model)
	if err != nil {
		return err
	}
	if to == "." {
		to = ""
	}
	var result struct {
		ID    string      `json:"id"`
		Cut   []string    `json:"cut"`
		Text  string      `json:"text"`
		Files []voxelMade `json:"files"`
	}
	params := map[string]any{"subject": *model, "folder": to, "images": voxelImages(doc), "pictures": voxelPictures(doc)}
	if *pictureBg != "" {
		params["pictureBg"] = *pictureBg
	}
	if err := callVoxelWorker("voxel.cutPictures", doc, params, &result); err != nil {
		return err
	}
	files := map[string][]byte{}
	for _, one := range result.Files {
		files[filepath.Join(filepath.Dir(doc.Files[0].Path), filepath.FromSlash(one.Path))] = one.Base64
	}
	if err := writeNewVoxelFiles(command, files); err != nil {
		return err
	}
	if len(result.Cut) > 0 {
		if err := replaceVoxelFile(doc, doc.Files[0].Path, result.Text); err != nil {
			return err
		}
	}
	if *asJSON {
		return writeJSON(map[string]any{"ok": true, "id": result.ID, "cut": append([]string{}, result.Cut...), "files": sortedPaths(files)})
	}
	if len(result.Cut) == 0 {
		fmt.Printf("%s: every picture is an image of its own already\n", result.ID)
	}
	for _, path := range sortedPaths(files) {
		fmt.Println(path)
	}
	return nil
}

func runVoxelSamplePalette(args []string) error {
	const command = "sample-palette"
	flags, pos := splitFlagsAndPositionals(args, takesValues("colors", "texture", "surfaces", "neutral", "ignore"))
	set := flag.NewFlagSet("voxel sample-palette", flag.ExitOnError)
	count := set.Int("colors", 6, "How many colours, 1 to 32")
	texture := set.String("texture", "", "Texture asset under them, which --surfaces leads to")
	surfaces := set.String("surfaces", "", "File with the surface set whose texture it is")
	neutral := set.String("neutral", "", "PNG to write a pale grey, slightly mottled texture to, for all of them")
	ignore := set.String("ignore", "", "Colours to leave out where they lie outside: #RRGGBB, with commas between them")
	asJSON := set.Bool("json", false, "Emit JSON output")
	_ = set.Parse(flags)
	if len(pos) != 1 {
		return fmt.Errorf("%s: expected one picture", command)
	}
	if *count < 1 || *count > 32 {
		return fmt.Errorf("%s: --colors runs from 1 to 32, not %d", command, *count)
	}
	if *texture != "" && *neutral != "" || (*texture != "") != (*surfaces != "") {
		return fmt.Errorf("%s: give --texture with --surfaces, or --neutral, or neither", command)
	}
	colors, err := voxelIgnored(command, *ignore)
	if err != nil {
		return err
	}
	picture, err := readVoxelImage(command, pos[0])
	if err != nil {
		return err
	}
	source, err := picture.sent(filepath.Dir(picture.path), false)
	if err != nil {
		return err
	}
	params := map[string]any{"source": source, "colors": *count, "ignore": colors}
	var asset map[string]any
	doc := &voxelkit.Document{Files: []voxelkit.File{{Path: "none.json", Text: []byte("[]")}}}
	if *texture != "" {
		if doc, err = voxelkit.Load(*surfaces); err != nil {
			return err
		}
		found, there := doc.Textures[*texture]
		if !there {
			return fmt.Errorf("%s: no texture %q beside %s", command, *texture, *surfaces)
		}
		img, err := voxelexport.ReadImage(found.Path)
		if err != nil {
			return err
		}
		params["texture"] = map[string]any{"id": *texture, "picture": voxelexport.PixelsOf(img)}
	}
	if *neutral != "" {
		path, err := filepath.Abs(*neutral)
		if err != nil {
			return err
		}
		id, err := voxelIDOf(command, "", path)
		if err != nil {
			return err
		}
		img := neutralTexture()
		var buffer bytes.Buffer
		if err := png.Encode(&buffer, img); err != nil {
			return err
		}
		if err := writeNewVoxelFiles(command, map[string][]byte{path: buffer.Bytes()}); err != nil {
			return err
		}
		asset = map[string]any{"type": "asset", "id": id, "media": "image", "file": filepath.Base(path), "meta": map[string]any{"slot": "surface"}}
		params["texture"] = map[string]any{"id": id, "picture": voxelexport.PixelsOf(img)}
	}
	var result struct {
		Colors []struct {
			Name    string         `json:"name"`
			Color   string         `json:"color"`
			Share   float64        `json:"share"`
			Clipped bool           `json:"clipped,omitempty"`
			Surface map[string]any `json:"surface"`
		} `json:"colors"`
	}
	if err := callVoxelWorker("voxel.palette", doc, params, &result); err != nil {
		return err
	}
	made := map[string]any{}
	for _, one := range result.Colors {
		made[one.Name] = one.Surface
	}
	if *asJSON {
		answer := map[string]any{"ok": true, "colors": result.Colors, "surfaces": made}
		if asset != nil {
			answer["asset"] = asset
		}
		return writeJSON(answer)
	}
	for i, one := range result.Colors {
		entry, err := json.Marshal(one.Surface)
		if err != nil {
			return err
		}
		comma := ","
		if i == len(result.Colors)-1 {
			comma = ""
		}
		fmt.Printf("%q: %s%s\n", one.Name, entry, comma)
		if one.Clipped {
			fmt.Fprintf(os.Stderr, "note: %s is %s in the picture, brighter than its texture can show; take a paler one\n", one.Name, one.Color)
		}
	}
	if asset != nil {
		entry, err := json.Marshal(asset)
		if err != nil {
			return err
		}
		fmt.Printf("\nand for its texture, with \"file\" from the folder of the definitions:\n%s\n", entry)
	}
	return nil
}

// neutralTexture is a pale grey that takes any tint, with a little grain and no seams.
func neutralTexture() image.Image {
	const edge = 64
	chance := func(x, y, seed uint32) float64 {
		h := x*0x9e3779b1 ^ y*0x85ebca77 ^ seed*0xc2b2ae3d
		h = (h ^ h>>15) * 0x2c1b3c6d
		h = (h ^ h>>12) * 0x297a2d39
		return float64((h^h>>15)>>8) / 16777216
	}
	smooth := func(x, y, cells int, seed uint32) float64 {
		u, v := float64(x*cells)/edge, float64(y*cells)/edge
		column, row := int(u), int(v)
		u, v = u-float64(column), v-float64(row)
		u, v = u*u*(3-2*u), v*v*(3-2*v)
		at := func(dx, dy int) float64 {
			return chance(uint32((column+dx)%cells), uint32((row+dy)%cells), seed)
		}
		return (at(0, 0)*(1-u)+at(1, 0)*u)*(1-v) + (at(0, 1)*(1-u)+at(1, 1)*u)*v
	}
	img := image.NewNRGBA(image.Rect(0, 0, edge, edge))
	for y := range edge {
		for x := range edge {
			grey := 226 + 16*(smooth(x, y, 6, 3)-0.5) + 10*(smooth(x, y, 16, 5)-0.5) + 10*(chance(uint32(x), uint32(y), 7)-0.5)
			img.SetNRGBA(x, y, color.NRGBA{uint8(grey), uint8(grey), uint8(grey), 255})
		}
	}
	return img
}
