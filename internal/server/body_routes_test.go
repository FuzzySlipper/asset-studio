package server

import (
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/FuzzySlipper/asset-studio/internal/bodylibrary"
	"github.com/FuzzySlipper/asset-studio/internal/config"
)

func TestProjectBodyApprovals(t *testing.T) {
	a, err := config.LoadProject(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	b, err := config.LoadProject(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a.Project, b.Project = "a", "b"
	root, _ := filepath.Abs("../..")
	srv, err := New(Options{Projects: []*config.ProjectConfig{a, b}, HubMode: true, RepoRoot: root})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	call := func(method, project, tail, payload string, code int) bodylibrary.List {
		t.Helper()
		req := httptest.NewRequest(method, "/api/v1/p/"+project+"/parahuman-bodies"+tail, strings.NewReader(payload))
		res := httptest.NewRecorder()
		srv.Handler().ServeHTTP(res, req)
		if res.Code != code {
			t.Fatalf("%s %s returned %d: %.160s", method, tail, res.Code, res.Body.String())
		}
		var list bodylibrary.List
		if code == 200 {
			if err := json.Unmarshal(res.Body.Bytes(), &list); err != nil {
				t.Fatal(err)
			}
		}
		return list
	}
	call("PUT", "a", "/approved", `{"keys":[]}`, 200)
	call("POST", "a", "/save", `{"key":"runner","name":"Runner","from":"f_srt_nrw-sprinter","recipe":{"traps":0.3}}`, 200)
	call("PUT", "a", "/approved", `{}`, 400)
	call("PUT", "a", "/approved", `{"keys":["unlisted"]}`, 400)
	list := call("GET", "a", "", "", 200)
	if len(list.Bodies) != 1 || list.Bodies[0].Key != "runner" || list.Bodies[0].Recipe["traps"] != 0.3 {
		t.Fatal("game should see its sole approved body")
	}
	if len(call("GET", "a", "/catalog", "", 200).Bodies) != 163 {
		t.Fatal("management needs access to removed defaults")
	}
	if len(call("GET", "b", "", "", 200).Bodies) != 162 {
		t.Fatal("approval changes leaked into another project")
	}
}
