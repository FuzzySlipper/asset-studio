package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/config"
	"github.com/FuzzySlipper/asset-studio/internal/voxelexport"
	"github.com/FuzzySlipper/asset-studio/internal/voxelkit"
)

const voxelKitTestKit = `[{"type": "voxel_kit", "id": "kit", "surfaces": "set",
  "pieces": {"kerb": {"rows": ["#"], "legend": {"#": [{"from": 0, "to": 1, "surface": "stone"}]}}}, "styles": {}}]
`

const voxelKitTestSet = `[
  {"type": "asset", "id": "wall", "file": "textures/wall.png", "sampling": "nearest"},
  {"type": "surface_set", "id": "set", "surfaces": {"stone": {"texture": "wall"}}}
]
`

type voxelKitClient struct {
	t    *testing.T
	base string
}

func (c voxelKitClient) call(method, path string, body any, header ...string) (int, map[string]any) {
	c.t.Helper()
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequest(method, c.base+path, bytes.NewReader(raw))
	for i := 0; i+1 < len(header); i += 2 {
		req.Header.Set(header[i], header[i+1])
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	var out map[string]any
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		c.t.Fatal(err)
	}
	return res.StatusCode, out
}

func serveVoxelKit(t *testing.T, mount, extra string) (string, voxelKitClient) {
	t.Helper()
	return serveVoxelKitWith(t, mount, extra, `"art/kit.json"`)
}

func serveVoxelKitWith(t *testing.T, mount, extra, file string) (string, voxelKitClient) {
	t.Helper()
	dir := t.TempDir()
	for name, text := range map[string]string{
		"asset-studio.json": `{"schema": "asset-studio/1", "project": "game", "mounts": {"art": {"path": "art"` + mount + `}}` + extra + `,
			"plugins": [
				{"id": "lab", "label": "Lab", "preset": "voxel-kit", "config": {"files": [` + file + `, {"id": "out", "path": "../secret.json"}]}},
				{"id": "other", "label": "Other", "uiModule": "x.mjs", "config": {"files": ["art/kit.json"]}}
			]}`,
		"art/kit.json":      voxelKitTestKit,
		"art/surfaces.json": voxelKitTestSet,
		"art/secret.json":   `[{"type": "asset", "id": "x", "file": "../../outside.png"}]`,
	} {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	cfg, err := config.LoadProject(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}, RepoRoot: dir, HubStoreDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(srv.Close)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return dir, voxelKitClient{t: t, base: ts.URL + "/api/v1/p/game/voxel-kit/"}
}

func TestVoxelKitFilesAreReadCheckedAndSaved(t *testing.T) {
	dir, client := serveVoxelKit(t, "", "")

	status, opened := client.call("GET", "lab/kit", nil)
	if status != http.StatusOK || opened["writable"] != true {
		t.Fatalf("%d %v", status, opened)
	}
	files := opened["files"].([]any)
	if len(files) != 3 || files[2].(map[string]any)["path"] != "art/kit.voxelrefs" {
		t.Fatalf("the set beside the kit is not there: %v", files)
	}
	set := files[1].(map[string]any)
	if set["path"] != "art/surfaces.json" || set["text"] != voxelKitTestSet {
		t.Errorf("set: %v", set)
	}
	textures := opened["textures"].(map[string]any)
	if len(textures) != 1 || textures["wall"].(map[string]any)["path"] != "art/textures/wall.png" {
		t.Errorf("textures, of which none may be outside the project: %v", textures)
	}

	changed := strings.Replace(voxelKitTestSet, `"stone": {`, `"stone": {"relief": "gone", `, 1)
	texts := func(text, hash string) map[string]any {
		return map[string]any{"files": []map[string]any{{"path": "art/surfaces.json", "text": text, "sha256": hash}}}
	}
	status, report := client.call("POST", "lab/kit/validate", texts(changed, ""))
	problems, _ := report["problems"].([]any)
	if status != http.StatusOK || len(problems) != 1 || problems[0].(map[string]any)["file"] != "art/surfaces.json" {
		t.Errorf("%d %v", status, report)
	}

	hash := set["sha256"].(string)
	if status, out := client.call("PUT", "lab/kit", texts("[", hash)); status != http.StatusUnprocessableEntity {
		t.Errorf("text that is not JSON: %d %v", status, out)
	}
	status, saved := client.call("PUT", "lab/kit", texts(changed, hash))
	if status != http.StatusOK {
		t.Fatalf("%d %v", status, saved)
	}
	onDisk := func() string {
		raw, err := os.ReadFile(filepath.Join(dir, "art", "surfaces.json"))
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	if onDisk() != changed {
		t.Errorf("on disk: %s", onDisk())
	}
	if status, out := client.call("PUT", "lab/kit", texts(voxelKitTestSet, hash)); status != http.StatusConflict || onDisk() != changed {
		t.Errorf("a save over somebody else's: %d %v", status, out)
	}
	next := saved["files"].([]any)[0].(map[string]any)["sha256"].(string)
	if status, out := client.call("PUT", "lab/kit", texts(voxelKitTestSet, next)); status != http.StatusOK || onDisk() != voxelKitTestSet {
		t.Errorf("a second save: %d %v", status, out)
	}
}

func TestVoxelKitReferencesOfPiecesAreMadeByTheFirstSave(t *testing.T) {
	dir, client := serveVoxelKit(t, "", "")
	if err := os.WriteFile(filepath.Join(dir, "art", "sprite.png"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if status, out := client.call("GET", "lab/kit/images", nil); status != http.StatusOK || len(out["images"].([]any)) != 1 || out["images"].([]any)[0] != "art/sprite.png" {
		t.Errorf("images: %d %v", status, out)
	}
	_, opened := client.call("GET", "lab/kit", nil)
	blank := opened["files"].([]any)[2].(map[string]any)
	path := filepath.Join(dir, "art", "kit.voxelrefs")
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("it is there before anything is kept in it: %v", err)
	}
	text := `{"type": "voxel_references", "pieces": {"kit/kerb": {"views": {"front": {"image": "sprite.png"}}}}}`
	save := func() (int, map[string]any) {
		return client.call("PUT", "lab/kit", map[string]any{"files": []map[string]any{{"path": blank["path"], "text": text, "sha256": blank["sha256"]}}})
	}
	if status, out := save(); status != http.StatusOK {
		t.Fatalf("%d %v", status, out)
	}
	if raw, err := os.ReadFile(path); err != nil || string(raw) != text {
		t.Errorf("%v %s", err, raw)
	}
	if status, _ := save(); status != http.StatusConflict {
		t.Errorf("a second save from the blank one: %d", status)
	}
}

func TestVoxelKitRoutesReachOnlyWhatThePluginDeclares(t *testing.T) {
	_, client := serveVoxelKit(t, "", "")
	stray := map[string]any{"files": []map[string]any{{"path": "asset-studio.json", "text": "{}", "sha256": ""}}}
	for _, c := range []struct {
		method, path string
		body         any
		status       int
	}{
		{"GET", "lab", nil, http.StatusOK},
		{"GET", "other", nil, http.StatusNotFound},
		{"GET", "lab/secret", nil, http.StatusNotFound},
		{"GET", "lab/out", nil, http.StatusUnprocessableEntity},
		{"DELETE", "lab/kit", nil, http.StatusMethodNotAllowed},
		{"PUT", "lab/kit", map[string]any{}, http.StatusBadRequest},
		{"PUT", "lab/kit", stray, http.StatusForbidden},
	} {
		if status, out := client.call(c.method, c.path, c.body); status != c.status {
			t.Errorf("%s %s: %d, want %d: %v", c.method, c.path, status, c.status, out)
		}
	}
}

func TestVoxelKitSavesKeepToReadOnlyMountsAndMainCheckouts(t *testing.T) {
	save := func(client voxelKitClient, header ...string) (int, map[string]any) {
		_, opened := client.call("GET", "lab/kit", nil)
		return client.call("PUT", "lab/kit", map[string]any{"files": opened["files"]}, header...)
	}
	_, client := serveVoxelKit(t, `, "readonly": true`, "")
	if status, out := save(client, "X-Studio-Allow-Main-Edit", "true"); status != http.StatusForbidden {
		t.Errorf("read-only mount: %d %v", status, out)
	}
	_, client = serveVoxelKit(t, "", `, "worktrees": {"enabled": true}`)
	if status, out := save(client); status != http.StatusForbidden {
		t.Errorf("main checkout: %d %v", status, out)
	}
	if status, out := save(client, "X-Studio-Allow-Main-Edit", "true"); status != http.StatusOK {
		t.Errorf("unlocked main checkout: %d %v", status, out)
	}
}

func TestVoxelKitFilesHaveIDsOfTheirOwn(t *testing.T) {
	refs := voxelKitFiles(config.PluginConfig{Config: map[string]any{"files": []any{
		"a/relief.json", "b/relief.json", map[string]any{"id": "wall/kit", "label": "Walls", "path": "./c/kit.json"}, " ", 7.0,
	}}})
	want := []voxelKitFileRef{
		{ID: "relief", Label: "relief", Path: "a/relief.json"},
		{ID: "relief-2", Label: "relief-2", Path: "b/relief.json"},
		{ID: "wall-kit", Label: "Walls", Path: "c/kit.json"},
	}
	if !reflect.DeepEqual(refs, want) {
		t.Errorf("got %+v", refs)
	}
}

func serveVoxelModels(t *testing.T) (string, voxelKitClient) {
	t.Helper()
	dir, _ := serveVoxelKit(t, "", "")
	write := func(name, text string) {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("asset-studio.json", `{"schema": "asset-studio/1", "project": "game", "mounts": {"art": {"path": "art"}},
		"plugins": [{"id": "lab", "label": "Lab", "preset": "voxel-kit", "config": {"files": [
			{"id": "new", "path": "art/props/new.json", "surfaces": "art/surfaces.json"},
			{"id": "gone", "path": "art/props/gone.json"},
			{"id": "away", "path": "art/props/new.json", "surfaces": "../surfaces.json"}
		]}}]}`)
	cfg, err := config.LoadProject(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Options{Projects: []*config.ProjectConfig{cfg}, RepoRoot: dir, HubStoreDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(srv.Close)
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return dir, voxelKitClient{t: t, base: ts.URL + "/api/v1/p/game/voxel-kit/"}
}

const voxelModelTestFile = `[{"type": "voxel_model", "id": "block", "surfaces": "set", "surfaces_file": "../surfaces.json",
  "size": [1, 1, 1], "legend": {"#": "stone"}, "layers": [{"rows": ["#"]}]}]
`

func TestVoxelModelFilesAreMadeByTheirFirstSave(t *testing.T) {
	dir, client := serveVoxelModels(t)
	status, opened := client.call("GET", "lab/new", nil)
	files, _ := opened["files"].([]any)
	if status != http.StatusOK || opened["writable"] != true || len(files) != 2 {
		t.Fatalf("open: %d %v", status, opened)
	}
	main, set := files[0].(map[string]any), files[1].(map[string]any)
	if main["text"] != "[]\n" || main["readonly"] != nil || set["path"] != "art/surfaces.json" || set["readonly"] != true {
		t.Errorf("files: %v", files)
	}

	set["text"] = "[]"
	if status, out := client.call("PUT", "lab/new", map[string]any{"files": []any{set}}); status != http.StatusForbidden {
		t.Errorf("a set in another folder was written: %d %v", status, out)
	}
	if raw, _ := os.ReadFile(filepath.Join(dir, "art", "surfaces.json")); string(raw) != voxelKitTestSet {
		t.Errorf("the set is now %s", raw)
	}

	main["text"] = voxelModelTestFile
	if status, out := client.call("PUT", "lab/new", map[string]any{"files": []any{main}}); status != http.StatusOK {
		t.Fatalf("save: %d %v", status, out)
	}
	if raw, _ := os.ReadFile(filepath.Join(dir, "art", "props", "new.json")); string(raw) != voxelModelTestFile {
		t.Errorf("saved %s", raw)
	}
	if status, out := client.call("PUT", "lab/new", map[string]any{"files": []any{main}}); status != http.StatusConflict {
		t.Errorf("a save from before the file was there: %d %v", status, out)
	}
}

func TestVoxelModelFilesStayInTheProject(t *testing.T) {
	_, client := serveVoxelModels(t)
	for _, id := range []string{"gone", "away"} {
		if status, out := client.call("GET", "lab/"+id, nil); status == http.StatusOK {
			t.Errorf("%s opened: %v", id, out)
		}
	}
}

func TestVoxelPropSetsAreExportedOnlyWhereThePluginSays(t *testing.T) {
	dir, client := serveVoxelKit(t, "", "")
	if status, said := client.call(http.MethodPost, "lab/kit/export", map[string]any{"set": "things"}); status != http.StatusForbidden || !strings.Contains(said["error"].(string), `"export"`) {
		t.Errorf("without a folder: %d %v", status, said)
	}
	for _, test := range []struct {
		folder, mount, says string
		status              int
	}{
		{"../elsewhere", "", "outside the project", http.StatusForbidden},
		{"art", `, "readonly": true`, "read-only", http.StatusForbidden},
		{"art", "", "no prop_set", http.StatusUnprocessableEntity},
	} {
		dir, client = serveVoxelKitWith(t, test.mount, "", `{"id": "kit", "path": "art/kit.json", "export": "`+test.folder+`"}`)
		status, said := client.call(http.MethodPost, "lab/kit/export", map[string]any{"set": "things"})
		if message, _ := said["error"].(string); status != test.status || !strings.Contains(message, test.says) {
			t.Errorf("%s: %d %v", test.folder, status, said)
		}
		if _, err := os.Stat(filepath.Join(dir, "art", "things.json")); !os.IsNotExist(err) {
			t.Error("it wrote something")
		}
	}
}

func TestVoxelKitPrefabsComeWithWhatTheyShow(t *testing.T) {
	dir, client := serveVoxelModels(t)
	text := `[{"type": "prefab", "id": "quill", "sprite": "sheet"}, {"type": "asset", "id": "sheet", "file": "quill.png", "height": 0.13}, {"type": "asset", "id": "other", "file": "other.png"}]`
	for _, name := range []string{"art/props/prefabs.json", "prefabs.json", "../prefabs.json"} {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if status, out := client.call("GET", "lab/new/prefabs", nil); status != http.StatusOK || !reflect.DeepEqual(out["files"], []any{"art/props/prefabs.json"}) {
		t.Errorf("files: %d %v", status, out)
	}
	status, out := client.call("GET", "lab/new/prefabs?path=art/props/prefabs.json", nil)
	definitions, _ := out["definitions"].([]any)
	if status != http.StatusOK || len(definitions) != 2 {
		t.Fatalf("prefabs: %d %v", status, out)
	}
	if sheet := definitions[1].(map[string]any); sheet["folder"] != "art/props" || sheet["spec"].(map[string]any)["height"] != 0.13 {
		t.Errorf("sheet: %v", sheet)
	}
	for _, path := range []string{"../prefabs.json", "art/../../prefabs.json", "art/props/gone.json", "/etc/passwd"} {
		if status, out := client.call("GET", "lab/new/prefabs?path="+path, nil); status == http.StatusOK {
			t.Errorf("%s was read: %v", path, out)
		}
	}
}

func TestVoxelKitExportNeededAndExportOnSaveConfig(t *testing.T) {
	refs := voxelKitFiles(config.PluginConfig{Config: map[string]any{"files": []any{
		map[string]any{"id": "a", "path": "art/a.json", "export": "art", "export_on_save": true},
		map[string]any{"id": "b", "path": "art/b.json", "export": "art", "exportOnSave": true},
	}}})
	if len(refs) != 2 || !refs[0].ExportOnSave || !refs[1].ExportOnSave {
		t.Fatalf("expected exportOnSave parsed from both keys, got %+v", refs)
	}

	const propSetSource = `[
  {"type": "surface_set", "id": "set", "surfaces": {"stone": {"color": "#888888"}}},
  {"type": "voxel_model", "id": "bench", "surfaces": "set", "size": [1, 1, 1], "legend": {"#": "stone"}, "layers": [{"rows": ["#"]}]},
  {"type": "prop_set", "id": "props", "name": "Props", "surfaces": "set", "props": {"bench": {"mesh": "bench_model"}}}
]
`
	dir, client := serveVoxelKitWith(t, "", "", `{"id": "props", "path": "art/source/props.json", "export": "art/exported", "export_on_save": true}`)
	srcPath := filepath.Join(dir, "art", "source", "props.json")
	if err := os.MkdirAll(filepath.Dir(srcPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(srcPath, []byte(propSetSource), 0o644); err != nil {
		t.Fatal(err)
	}

	// Before any export exists, GET reports exportNeeded["props"] = true.
	status, opened := client.call("GET", "lab/props", nil)
	if status != http.StatusOK {
		t.Fatalf("GET props: %d %v", status, opened)
	}
	needed, _ := opened["exportNeeded"].(map[string]any)
	if needed["props"] != true {
		t.Fatalf("expected exportNeeded.props=true before export, got %v", needed)
	}
	fileRef, _ := opened["file"].(map[string]any)
	if fileRef["exportOnSave"] != true {
		t.Fatalf("expected file.exportOnSave=true, got %v", fileRef)
	}

	// Simulate an up-to-date exported prop_set + mesh asset newer than the source file.
	exportDir := filepath.Join(dir, "art", "exported")
	if err := os.MkdirAll(filepath.Join(exportDir, "meshes", "props"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(exportDir, "meshes", "props", "bench.glb"), []byte("glTF"), 0o644); err != nil {
		t.Fatal(err)
	}
	exportedJSON := `[{"type":"asset","id":"bench_model","media":"mesh","file":"meshes/props/bench.glb"},{"type":"prop_set","id":"props","name":"Props","props":{"bench":{"mesh":"bench_model"}}}]`
	exportedPath := filepath.Join(exportDir, "props.json")
	if err := os.WriteFile(exportedPath, []byte(exportedJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	// Make source strictly older than exported file for cold-mtime check.
	older := os.Chtimes(srcPath, os.FileInfo.ModTime(mustStat(t, exportedPath)).Add(-5*1e9), os.FileInfo.ModTime(mustStat(t, exportedPath)).Add(-5*1e9))
	if older != nil {
		t.Fatal(older)
	}
	status, opened = client.call("GET", "lab/props", nil)
	if status != http.StatusOK {
		t.Fatalf("GET props after export: %d %v", status, opened)
	}
	needed, _ = opened["exportNeeded"].(map[string]any)
	if needed["props"] != false {
		t.Fatalf("expected exportNeeded.props=false when exported output is newer, got %v", needed)
	}

	// Saving an edited source marks exportNeeded.props = true immediately.
	files := opened["files"].([]any)
	mainFile := files[0].(map[string]any)
	edited := strings.Replace(propSetSource, `"Props"`, `"Updated Props"`, 1)
	status, saved := client.call("PUT", "lab/props", map[string]any{
		"files": []map[string]any{{"path": mainFile["path"], "text": edited, "sha256": mainFile["sha256"]}},
	})
	if status != http.StatusOK {
		t.Fatalf("PUT props: %d %v", status, saved)
	}
	needed, _ = saved["exportNeeded"].(map[string]any)
	if needed["props"] != true {
		t.Fatalf("expected exportNeeded.props=true right after save, got %v", needed)
	}
}

func mustStat(t *testing.T, p string) os.FileInfo {
	t.Helper()
	info, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

func TestVoxelKitSaveDuringActiveExportKeepsExportNeeded(t *testing.T) {
	const sourceA = `[
  {"type": "surface_set", "id": "set", "surfaces": {"stone": {"color": "#888888"}}},
  {"type": "voxel_model", "id": "bench", "surfaces": "set", "size": [1, 1, 1], "legend": {"#": "stone"}, "layers": [{"rows": ["#"]}]},
  {"type": "prop_set", "id": "props", "name": "Props A", "surfaces": "set", "props": {"bench": {"mesh": "bench_model"}}}
]
`
	const sourceB = `[
  {"type": "surface_set", "id": "set", "surfaces": {"stone": {"color": "#888888"}}},
  {"type": "voxel_model", "id": "bench", "surfaces": "set", "size": [1, 1, 1], "legend": {"#": "stone"}, "layers": [{"rows": ["#"]}]},
  {"type": "prop_set", "id": "props", "name": "Props B", "surfaces": "set", "props": {"bench": {"mesh": "bench_model"}}}
]
`
	dir, client := serveVoxelKitWith(t, "", "", `{"id": "props", "path": "art/source/props.json", "export": "art/exported", "export_on_save": true}`)
	srcPath := filepath.Join(dir, "art", "source", "props.json")
	if err := os.MkdirAll(filepath.Dir(srcPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(srcPath, []byte(sourceA), 0o644); err != nil {
		t.Fatal(err)
	}
	_, opened := client.call("GET", "lab/props", nil)
	shaA := opened["files"].([]any)[0].(map[string]any)["sha256"].(string)

	origMake := voxelMakePropSet
	t.Cleanup(func() { voxelMakePropSet = origMake })

	exportAStarted := make(chan struct{})
	releaseExportA := make(chan struct{})
	var packedNames []string
	voxelMakePropSet = func(_ context.Context, doc *voxelkit.Document, _ voxelexport.Options) (*voxelexport.PropSet, error) {
		name := "unknown"
		if strings.Contains(string(doc.Files[0].Text), `"Props A"`) {
			name = "Props A"
			close(exportAStarted)
			<-releaseExportA
		} else if strings.Contains(string(doc.Files[0].Text), `"Props B"`) {
			name = "Props B"
		}
		packedNames = append(packedNames, name)
		return &voxelexport.PropSet{
			ID: "props",
			Files: []voxelexport.Output{
				{Path: "props.json", Data: []byte(`[{"type":"prop_set","id":"props","name":"` + name + `","props":{}}]`)},
			},
			Objects:   []string{},
			Meshes:    []string{},
			Images:    []string{},
			Elsewhere: []string{},
			Removed:   []string{},
			Warnings:  []string{},
		}, nil
	}

	// Start delayed export A in a goroutine.
	type resp struct {
		status int
		body   map[string]any
	}
	exportARes := make(chan resp, 1)
	go func() {
		st, body := client.call(http.MethodPost, "lab/props/export", map[string]any{"set": "props"})
		exportARes <- resp{st, body}
	}()
	<-exportAStarted

	// While export A is packing (before voxelKitSaves lock), save edit B.
	stPut, savedB := client.call(http.MethodPut, "lab/props", map[string]any{
		"files": []map[string]any{{"path": "art/source/props.json", "text": sourceB, "sha256": shaA}},
	})
	if stPut != http.StatusOK {
		t.Fatalf("PUT B during export A: %d %v", stPut, savedB)
	}
	if needed, _ := savedB["exportNeeded"].(map[string]any); needed["props"] != true {
		t.Fatalf("expected PUT B exportNeeded.props=true, got %v", needed)
	}

	// Let export A finish: its response and a subsequent GET must STILL report exportNeeded.props=true.
	close(releaseExportA)
	resA := <-exportARes
	if resA.status != http.StatusOK {
		t.Fatalf("POST export A: %d %v", resA.status, resA.body)
	}
	if needed, _ := resA.body["exportNeeded"].(map[string]any); needed["props"] != true {
		t.Fatalf("stale export A cleared exportNeeded for newer save B: %v", resA.body)
	}
	_, afterA := client.call("GET", "lab/props", nil)
	if needed, _ := afterA["exportNeeded"].(map[string]any); needed["props"] != true {
		t.Fatalf("GET after stale export A lost exportNeeded.props=true: %v", needed)
	}

	// Exporting B now clears exportNeeded and writes Props B.
	stB, resB := client.call(http.MethodPost, "lab/props/export", map[string]any{"set": "props"})
	if stB != http.StatusOK {
		t.Fatalf("POST export B: %d %v", stB, resB)
	}
	if needed, _ := resB["exportNeeded"].(map[string]any); needed["props"] != false {
		t.Fatalf("expected exportNeeded.props=false after export B, got %v", needed)
	}
	if !reflect.DeepEqual(packedNames, []string{"Props A", "Props B"}) {
		t.Fatalf("unexpected packed order: %v", packedNames)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "art", "exported", "props.json"))
	if err != nil || !strings.Contains(string(raw), `"Props B"`) {
		t.Fatalf("expected exported props.json to contain Props B, got %q (err=%v)", string(raw), err)
	}
}

func TestVoxelKitStaleExportDoesNotOverwriteNewerExport(t *testing.T) {
	const sourceA = `[
  {"type": "surface_set", "id": "set", "surfaces": {"stone": {"color": "#888888"}}},
  {"type": "prop_set", "id": "props", "name": "Props A", "surfaces": "set", "props": {}}
]
`
	const sourceB = `[
  {"type": "surface_set", "id": "set", "surfaces": {"stone": {"color": "#888888"}}},
  {"type": "prop_set", "id": "props", "name": "Props B", "surfaces": "set", "props": {}}
]
`
	dir, client := serveVoxelKitWith(t, "", "", `{"id": "props", "path": "art/source/props.json", "export": "art/exported"}`)
	srcPath := filepath.Join(dir, "art", "source", "props.json")
	if err := os.MkdirAll(filepath.Dir(srcPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(srcPath, []byte(sourceA), 0o644); err != nil {
		t.Fatal(err)
	}
	_, opened := client.call("GET", "lab/props", nil)
	shaA := opened["files"].([]any)[0].(map[string]any)["sha256"].(string)

	origMake := voxelMakePropSet
	t.Cleanup(func() { voxelMakePropSet = origMake })

	exportAStarted := make(chan struct{})
	releaseExportA := make(chan struct{})
	voxelMakePropSet = func(_ context.Context, doc *voxelkit.Document, _ voxelexport.Options) (*voxelexport.PropSet, error) {
		name := "Props B"
		if strings.Contains(string(doc.Files[0].Text), `"Props A"`) {
			name = "Props A"
			close(exportAStarted)
			<-releaseExportA
		}
		return &voxelexport.PropSet{
			ID:        "props",
			Files:     []voxelexport.Output{{Path: "props.json", Data: []byte(`[{"type":"prop_set","id":"props","name":"` + name + `","props":{}}]`)}},
			Objects:   []string{},
			Meshes:    []string{},
			Images:    []string{},
			Elsewhere: []string{},
			Removed:   []string{},
			Warnings:  []string{},
		}, nil
	}

	exportADone := make(chan map[string]any, 1)
	go func() {
		_, body := client.call(http.MethodPost, "lab/props/export", map[string]any{"set": "props"})
		exportADone <- body
	}()
	<-exportAStarted

	// Save B and finish exporting B BEFORE stale export A completes.
	if st, body := client.call(http.MethodPut, "lab/props", map[string]any{
		"files": []map[string]any{{"path": "art/source/props.json", "text": sourceB, "sha256": shaA}},
	}); st != http.StatusOK {
		t.Fatalf("PUT B: %d %v", st, body)
	}
	if st, body := client.call(http.MethodPost, "lab/props/export", map[string]any{"set": "props"}); st != http.StatusOK {
		t.Fatalf("POST export B: %d %v", st, body)
	}

	close(releaseExportA)
	resA := <-exportADone
	if needed, _ := resA["exportNeeded"].(map[string]any); needed["props"] != false {
		t.Fatalf("superseded export A should keep exportNeeded.props=false, got %v", resA)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "art", "exported", "props.json"))
	if err != nil || !strings.Contains(string(raw), `"Props B"`) {
		t.Fatalf("stale export A overwrote newer export B on disk: %q (err=%v)", string(raw), err)
	}
}
