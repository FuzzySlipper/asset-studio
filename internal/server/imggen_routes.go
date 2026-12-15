package server

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/catalog"
	"github.com/FuzzySlipper/asset-studio/internal/imggen"
	"github.com/FuzzySlipper/asset-studio/internal/novelist"
	"github.com/FuzzySlipper/asset-studio/internal/store"
)

type imggenEvent struct {
	Kind       string `json:"kind"` // workflow | version | link | run | training | dataset
	Project    string `json:"project"`
	WorkflowID string `json:"workflowId,omitempty"`
	ID         string `json:"id,omitempty"`
	Timestamp  string `json:"timestamp"`
}

type imggenEventHub struct {
	mu   sync.Mutex
	subs map[chan imggenEvent]struct{}
}

func newImageGenEventHub() *imggenEventHub {
	return &imggenEventHub{subs: make(map[chan imggenEvent]struct{})}
}

func (h *imggenEventHub) publish(ev imggenEvent) {
	if h == nil {
		return
	}
	if ev.Timestamp == "" {
		ev.Timestamp = time.Now().UTC().Format(time.RFC3339)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		select {
		case ch <- ev:
		default:
		}
	}
}

func (h *imggenEventHub) subscribe() (chan imggenEvent, func()) {
	ch := make(chan imggenEvent, 32)
	h.mu.Lock()
	h.subs[ch] = struct{}{}
	h.mu.Unlock()
	return ch, func() {
		h.mu.Lock()
		delete(h.subs, ch)
		h.mu.Unlock()
	}
}

func writeImageGenErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, imggen.ErrNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, imggen.ErrExists):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, imggen.ErrInvalid) || errors.Is(err, store.ErrInvalid):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, err.Error())
	}
}

type enrichedImageGenLink struct {
	store.ImageGenLink
	ImageURL      string                    `json:"imageUrl,omitempty"`
	WorkflowName  string                    `json:"workflowName,omitempty"`
	ActiveVersion int                       `json:"activeVersion,omitempty"`
	IsOutdated    bool                      `json:"isOutdated,omitempty"`
	ConceptStale  bool                      `json:"conceptStale,omitempty"`
	StaleConcepts []imggen.StaleConceptInfo `json:"staleConcepts,omitempty"`
}

func storeConceptRefsToImggen(in []store.ConceptRef) []imggen.ConceptRef {
	if len(in) == 0 {
		return nil
	}
	out := make([]imggen.ConceptRef, len(in))
	for i, r := range in {
		out[i] = imggen.ConceptRef{ID: r.ID, Path: r.Path, Title: r.Title, SHA256: r.SHA256}
	}
	return out
}

func imggenConceptRefsToStore(in []imggen.ConceptRef) []store.ConceptRef {
	if len(in) == 0 {
		return nil
	}
	out := make([]store.ConceptRef, len(in))
	for i, r := range in {
		out[i] = store.ConceptRef{ID: r.ID, Path: r.Path, Title: r.Title, SHA256: r.SHA256}
	}
	return out
}

func (s *Server) enrichImageGenLink(rt *ProjectRuntime, l store.ImageGenLink, snap *catalog.Snapshot) enrichedImageGenLink {
	el := enrichedImageGenLink{
		ImageGenLink: l,
		ImageURL:     s.resolveLinkImageURL(rt, l, snap),
	}
	if rt.ImageGen != nil {
		if wf, err := rt.ImageGen.GetWorkflow(l.WorkflowID); err == nil && wf != nil {
			el.WorkflowName = wf.Name
			el.ActiveVersion = wf.ActiveVersion
			el.IsOutdated = l.WorkflowVersion < wf.ActiveVersion
		}
	}
	if rt.Docs != nil && len(l.ConceptRefs) > 0 {
		stale := imggen.CheckConceptStaleness(storeConceptRefsToImggen(l.ConceptRefs), rt.Docs)
		if len(stale) > 0 {
			el.ConceptStale = true
			el.StaleConcepts = stale
		}
	}
	return el
}

func (s *Server) resolveLinkImageURL(rt *ProjectRuntime, link store.ImageGenLink, snap *catalog.Snapshot) string {
	pid := url.PathEscape(rt.Config.Project)
	switch link.TargetKind {
	case "example":
		if link.FilePath != "" {
			return fmt.Sprintf("/api/v1/p/%s/imggen/examples-media/%s", pid, url.PathEscape(filepath.Base(link.FilePath)))
		}
		return fmt.Sprintf("/api/v1/p/%s/imggen/examples-media/%s", pid, url.PathEscape(link.TargetRef))
	case "concept_candidate":
		if link.FilePath != "" {
			return fmt.Sprintf("/api/v1/p/%s/concept-images/%s", pid, url.PathEscape(filepath.Base(link.FilePath)))
		}
	case "review_batch_item":
		parts := strings.SplitN(link.TargetRef, "/", 2)
		if len(parts) == 2 {
			return fmt.Sprintf("/api/v1/review-batches/%s/media/%s", url.PathEscape(parts[0]), url.PathEscape(parts[1]))
		}
	case "catalog_asset":
		if snap != nil {
			for _, rec := range snap.Records {
				if rec.ID == link.TargetRef || (link.FilePath != "" && rec.PrimaryFile != nil && rec.PrimaryFile.Path == link.FilePath) {
					f := rec.ThumbnailFile
					if f == nil && rec.PrimaryFile != nil && rec.PrimaryFile.Kind == "image" {
						f = rec.PrimaryFile
					}
					if f != nil && f.Mount != "" {
						return fmt.Sprintf("/api/v1/p/%s/media/%s/%s", pid, url.PathEscape(f.Mount), escapePathSegments(f.MountPath))
					}
				}
			}
		}
		if link.FilePath != "" {
			// Try resolving filePath inside any project mount
			abs := rt.Config.ResolvePath(link.FilePath)
			for name, mc := range rt.Config.Mounts {
				mRoot := rt.Config.ResolvePath(mc.Path)
				rel, err := filepath.Rel(mRoot, abs)
				if err == nil && !strings.HasPrefix(rel, "..") {
					return fmt.Sprintf("/api/v1/p/%s/media/%s/%s", pid, url.PathEscape(name), escapePathSegments(filepath.ToSlash(rel)))
				}
			}
		}
	}
	return ""
}

func escapePathSegments(p string) string {
	parts := strings.Split(filepath.ToSlash(p), "/")
	for i, seg := range parts {
		parts[i] = url.PathEscape(seg)
	}
	return strings.Join(parts, "/")
}

func (s *Server) dispatchImageGenRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	if !strings.HasPrefix(sub, "imggen/") && sub != "imggen" {
		return false
	}
	rest := strings.TrimPrefix(sub, "imggen/")

	switch {
	// --- SSE Live Activity Stream ---
	case rest == "events" && r.Method == http.MethodGet:
		s.handleImageGenSSE(rt, w, r)
		return true

	// --- Read-Only ComfyUI Host Telemetry ---
	case rest == "hosts" && r.Method == http.MethodGet:
		s.handleImageGenHosts(rt, w, r)
		return true

	// --- Workflows Collection ---
	case rest == "workflows" && r.Method == http.MethodGet:
		s.handleListWorkflows(rt, w, r)
		return true
	case rest == "workflows" && r.Method == http.MethodPost:
		s.handleCreateWorkflow(rt, w, r)
		return true
	case rest == "workflows/fork-shared" && r.Method == http.MethodPost:
		s.handleForkSharedWorkflow(rt, w, r)
		return true

	// --- Workflow Detail / Versions / Diff / Render / Examples ---
	case strings.HasPrefix(rest, "workflows/"):
		s.handleWorkflowSubroute(rt, strings.TrimPrefix(rest, "workflows/"), w, r)
		return true

	// --- Links & Scan ---
	case rest == "links" && r.Method == http.MethodGet:
		s.handleListImageGenLinks(rt, w, r)
		return true
	case rest == "links" && r.Method == http.MethodPost:
		s.handleCreateImageGenLink(rt, w, r)
		return true
	case rest == "links/by-asset" && r.Method == http.MethodGet:
		s.handleLinksByAsset(rt, w, r)
		return true
	case strings.HasPrefix(rest, "links/"):
		s.handleLinkByID(rt, strings.TrimPrefix(rest, "links/"), w, r)
		return true
	case rest == "scan" && r.Method == http.MethodPost:
		s.handleImageGenScan(rt, w, r)
		return true

	// --- Local Examples & Workflow Auxiliary Asset Media ---
	case strings.HasPrefix(rest, "examples-media/") && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		rel := strings.TrimPrefix(rest, "examples-media/")
		serveConfinedFile(w, r, rt.Config.ResolvePath(rt.Config.ImageGen.ExamplesDir), rel)
		return true
	case strings.HasPrefix(rest, "workflow-assets/") && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		parts := strings.SplitN(strings.TrimPrefix(rest, "workflow-assets/"), "/", 2)
		if len(parts) != 2 {
			writeError(w, http.StatusBadRequest, "expected workflow-assets/<id>/<rel>")
			return true
		}
		assetRoot := rt.ImageGen.WorkflowAssetsDir(parts[0])
		serveConfinedFile(w, r, assetRoot, parts[1])
		return true

	// --- Observable Runs ---
	case rest == "runs" && r.Method == http.MethodGet:
		s.handleListImageGenRuns(rt, w, r)
		return true
	case rest == "runs" && r.Method == http.MethodPost:
		s.handleRecordImageGenRun(rt, w, r)
		return true

	// --- Training: Datasets & LoRA Models ---
	case strings.HasPrefix(rest, "training/"):
		s.handleTrainingSubroute(rt, strings.TrimPrefix(rest, "training/"), w, r)
		return true

	default:
		writeError(w, http.StatusNotFound, "unknown imggen route: "+rest)
		return true
	}
}

func (s *Server) handleImageGenSSE(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	_, _ = fmt.Fprintf(w, "event: ready\ndata: {\"project\":%q}\n\n", rt.Config.Project)
	flusher.Flush()

	ch, unsub := s.imggenHub.subscribe()
	defer unsub()

	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			_, _ = fmt.Fprint(w, ": keepalive\n\n")
			flusher.Flush()
		case ev := <-ch:
			if ev.Project != "" && ev.Project != rt.Config.Project {
				continue
			}
			raw, _ := json.Marshal(ev)
			_, _ = fmt.Fprintf(w, "event: imggen\ndata: %s\n\n", raw)
			flusher.Flush()
		}
	}
}

func (s *Server) handleImageGenHosts(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	hosts := imggen.ResolveHosts(rt.Config)
	var checkLoRAs []string
	if wfID := strings.TrimSpace(r.URL.Query().Get("workflowId")); wfID != "" {
		verNum, _ := strconv.Atoi(r.URL.Query().Get("version"))
		if ver, err := rt.ImageGen.GetVersion(wfID, verNum); err == nil {
			for _, l := range ver.Summary.LoRAs {
				checkLoRAs = append(checkLoRAs, l.Name)
			}
		}
	}
	if rawLoras := strings.TrimSpace(r.URL.Query().Get("loras")); rawLoras != "" {
		for _, part := range strings.Split(rawLoras, ",") {
			if p := strings.TrimSpace(part); p != "" {
				checkLoRAs = append(checkLoRAs, p)
			}
		}
	}
	statuses := imggen.PollHosts(r.Context(), hosts, checkLoRAs)
	writeJSON(w, http.StatusOK, map[string]any{
		"hosts": statuses,
	})
}

func (s *Server) handleListWorkflows(rt *ProjectRuntime, w http.ResponseWriter, _ *http.Request) {
	items, err := rt.ImageGen.ListWorkflows()
	if err != nil {
		writeImageGenErr(w, err)
		return
	}
	stats, _ := rt.Store.CountImageGenLinksByWorkflow()
	snap, _ := rt.Indexer.Build()

	type wfRow struct {
		imggen.WorkflowListItem
		ExampleCount int                    `json:"exampleCount"`
		ByVersion    map[int]int            `json:"byVersion,omitempty"`
		PreviewLinks []enrichedImageGenLink `json:"previewLinks,omitempty"`
	}
	rows := make([]wfRow, 0, len(items))
	for _, it := range items {
		row := wfRow{WorkflowListItem: it}
		if st, ok := stats[it.ID]; ok {
			row.ExampleCount = st.Total
			row.ByVersion = st.ByVersion
			for _, l := range st.LatestLinks {
				row.PreviewLinks = append(row.PreviewLinks, enrichedImageGenLink{
					ImageGenLink: l,
					ImageURL:     s.resolveLinkImageURL(rt, l, snap),
				})
			}
		}
		rows = append(rows, row)
	}

	var shared []imggen.WorkflowListItem
	hubDir := ""
	if h := rt.ImageGen.Hub(); h != nil {
		shared, _ = h.ListWorkflows()
		hubDir = h.RootDir()
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"dir":       rt.ImageGen.BaseRel(),
		"hubDir":    hubDir,
		"workflows": rows,
		"shared":    shared,
		"hosts":     imggen.ResolveHosts(rt.Config),
	})
}

func (s *Server) handleCreateWorkflow(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		imggen.CreateWorkflowInput
		PNGBase64 string `json:"pngBase64,omitempty"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	if strings.TrimSpace(body.PNGBase64) != "" {
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(body.PNGBase64))
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid pngBase64: "+err.Error())
			return
		}
		if prov := imggen.ExtractPNGProvenance(raw); prov != nil {
			if body.APIGraph == nil && prov.APIGraph != nil {
				body.APIGraph = prov.APIGraph
			}
			if body.UIGraph == nil && prov.UIGraph != nil {
				body.UIGraph = prov.UIGraph
			}
			if len(body.PromptTemplate.Sections) == 0 && prov.Prompt != "" {
				body.PromptTemplate.Sections = []imggen.PromptSection{
					{ID: "style", Label: "Base Prompt", Role: "generic", Text: prov.Prompt},
				}
			}
			if body.PromptTemplate.NegativePrompt == "" && prov.NegativePrompt != "" {
				body.PromptTemplate.NegativePrompt = prov.NegativePrompt
			}
		}
	}

	wf, ver, err := rt.ImageGen.CreateWorkflow(body.CreateWorkflowInput)
	if err != nil {
		writeImageGenErr(w, err)
		return
	}
	s.imggenHub.publish(imggenEvent{Kind: "workflow", Project: rt.Config.Project, WorkflowID: wf.ID})
	writeJSON(w, http.StatusCreated, map[string]any{"workflow": wf, "version": ver})
}

func (s *Server) handleForkSharedWorkflow(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	hub := rt.ImageGen.Hub()
	if hub == nil {
		writeError(w, http.StatusServiceUnavailable, "shared hub library unavailable")
		return
	}
	var body struct {
		SharedID string `json:"sharedId"`
		TargetID string `json:"targetId,omitempty"`
		Name     string `json:"name,omitempty"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	srcWF, err := hub.GetWorkflow(body.SharedID)
	if err != nil {
		writeImageGenErr(w, err)
		return
	}
	srcVer, err := hub.GetVersion(body.SharedID, srcWF.ActiveVersion)
	if err != nil {
		writeImageGenErr(w, err)
		return
	}
	apiGraph, _ := hub.GetAPIGraph(body.SharedID, srcVer.Version)
	uiGraph, _ := hub.GetUIGraph(body.SharedID, srcVer.Version)
	targetID := strings.TrimSpace(body.TargetID)
	if targetID == "" {
		targetID = srcWF.ID
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		name = srcWF.Name
	}
	wf, ver, err := rt.ImageGen.CreateWorkflow(imggen.CreateWorkflowInput{
		ID:             targetID,
		Name:           name,
		Description:    srcWF.Description,
		Category:       srcWF.Category,
		Engine:         srcWF.Engine,
		Tags:           srcWF.Tags,
		ForkedFrom:     fmt.Sprintf("shared/%s@v%d", srcWF.ID, srcVer.Version),
		Label:          srcVer.Label,
		Changelog:      fmt.Sprintf("Forked from shared/%s@v%d", srcWF.ID, srcVer.Version),
		PromptTemplate: srcVer.PromptTemplate,
		APIGraph:       apiGraph,
		UIGraph:        uiGraph,
		Notes:          srcVer.Notes,
		PreferredHosts: srcVer.PreferredHosts,
		Provider:       srcVer.Summary.Provider,
	})
	if err != nil {
		writeImageGenErr(w, err)
		return
	}
	s.imggenHub.publish(imggenEvent{Kind: "workflow", Project: rt.Config.Project, WorkflowID: wf.ID})
	writeJSON(w, http.StatusCreated, map[string]any{"workflow": wf, "version": ver})
}

func (s *Server) handleWorkflowSubroute(rt *ProjectRuntime, tail string, w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(tail, "/")
	wfID := parts[0]
	if wfID == "" {
		writeError(w, http.StatusBadRequest, "workflow id required")
		return
	}

	switch {
	case len(parts) == 1 && r.Method == http.MethodGet:
		detail, err := rt.ImageGen.GetWorkflowDetail(wfID)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		verNum, _ := strconv.Atoi(r.URL.Query().Get("version"))
		if verNum <= 0 {
			verNum = detail.ActiveVersion
		}
		apiGraph, _ := rt.ImageGen.GetAPIGraph(wfID, verNum)
		uiGraph, _ := rt.ImageGen.GetUIGraph(wfID, verNum)
		links, _ := rt.Store.ListImageGenLinks(store.ImageGenLinkFilter{WorkflowID: wfID, Limit: 500})
		snap, _ := rt.Indexer.Build()
		enriched := make([]enrichedImageGenLink, 0, len(links))
		for _, l := range links {
			enriched = append(enriched, enrichedImageGenLink{
				ImageGenLink:  l,
				ImageURL:      s.resolveLinkImageURL(rt, l, snap),
				WorkflowName:  detail.Name,
				ActiveVersion: detail.ActiveVersion,
				IsOutdated:    l.WorkflowVersion < detail.ActiveVersion,
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"workflow":        detail.Workflow,
			"versions":        detail.Versions,
			"selectedVersion": verNum,
			"apiGraph":        apiGraph,
			"uiGraph":         uiGraph,
			"examples":        enriched,
		})

	case len(parts) == 1 && (r.Method == http.MethodPatch || r.Method == http.MethodPut):
		var patch imggen.WorkflowMetaPatch
		if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&patch); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		wf, err := rt.ImageGen.UpdateWorkflowMeta(wfID, patch)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		s.imggenHub.publish(imggenEvent{Kind: "workflow", Project: rt.Config.Project, WorkflowID: wf.ID})
		writeJSON(w, http.StatusOK, map[string]any{"workflow": wf})

	case len(parts) == 2 && parts[1] == "versions" && r.Method == http.MethodPost:
		var body struct {
			imggen.CreateVersionInput
			PNGBase64 string `json:"pngBase64,omitempty"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 32<<20)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		if strings.TrimSpace(body.PNGBase64) != "" {
			raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(body.PNGBase64))
			if err != nil {
				writeError(w, http.StatusBadRequest, "invalid pngBase64: "+err.Error())
				return
			}
			if prov := imggen.ExtractPNGProvenance(raw); prov != nil {
				if body.APIGraph == nil && prov.APIGraph != nil {
					body.APIGraph = prov.APIGraph
				}
				if body.UIGraph == nil && prov.UIGraph != nil {
					body.UIGraph = prov.UIGraph
				}
			}
		}
		wf, ver, err := rt.ImageGen.CreateVersion(wfID, body.CreateVersionInput)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		s.imggenHub.publish(imggenEvent{Kind: "version", Project: rt.Config.Project, WorkflowID: wf.ID, ID: fmt.Sprintf("v%d", ver.Version)})
		writeJSON(w, http.StatusCreated, map[string]any{"workflow": wf, "version": ver})

	case len(parts) == 3 && parts[1] == "versions" && r.Method == http.MethodGet:
		vNum, err := strconv.Atoi(strings.TrimPrefix(parts[2], "v"))
		if err != nil || vNum <= 0 {
			writeError(w, http.StatusBadRequest, "invalid version number")
			return
		}
		ver, err := rt.ImageGen.GetVersion(wfID, vNum)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		apiGraph, _ := rt.ImageGen.GetAPIGraph(wfID, vNum)
		uiGraph, _ := rt.ImageGen.GetUIGraph(wfID, vNum)
		writeJSON(w, http.StatusOK, map[string]any{
			"version":  ver,
			"apiGraph": apiGraph,
			"uiGraph":  uiGraph,
		})

	case len(parts) == 4 && parts[1] == "versions" && parts[3] == "render" && r.Method == http.MethodPost:
		vNum, err := strconv.Atoi(strings.TrimPrefix(parts[2], "v"))
		if err != nil || vNum <= 0 {
			writeError(w, http.StatusBadRequest, "invalid version number")
			return
		}
		var body struct {
			Vars      map[string]any `json:"vars"`
			Concepts  []string       `json:"concepts,omitempty"`
			Book      string         `json:"book,omitempty"`
			CanonAt   string         `json:"canonAt,omitempty"`
			Seed      *int64         `json:"seed,omitempty"`
			Overrides map[string]any `json:"overrides,omitempty"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 512<<10)).Decode(&body)
		ver, err := rt.ImageGen.GetVersion(wfID, vNum)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		apiGraph, _ := rt.ImageGen.GetAPIGraph(wfID, vNum)
		mergedVars, conceptRefs, unresolvedConcepts := imggen.ResolveConceptVars(ver.PromptTemplate, body.Vars, body.Concepts, rt.Docs)

		// Optional novelist sidecar enrichment: inject {{canon.state}}, {{canon.voice}}, {{canon.<id>.state}}
		var canonRev string
		if targetID, ok := findNovelistTarget(rt); ok {
			wantsCanon := strings.TrimSpace(body.CanonAt) != "" || strings.TrimSpace(body.Book) != "" || templateUsesCanonPlaceholder(ver.PromptTemplate, mergedVars)
			if wantsCanon {
				client := novelist.NewSidecarClient(targetID, rt.Plugins.CallJSON)
				book := strings.TrimSpace(body.Book)
				if book == "" {
					if books, berr := client.Books(r.Context()); berr == nil && len(books) > 0 {
						book = books[0].Name
					}
				}
				if book != "" {
					primaryID := ""
					if len(conceptRefs) > 0 {
						primaryID = conceptRefs[0].ID
					} else if len(body.Concepts) > 0 {
						primaryID = strings.TrimSpace(body.Concepts[0])
					}
					if ents, eerr := client.Entities(r.Context(), book, "", primaryID, strings.TrimSpace(body.CanonAt), "HEAD"); eerr == nil && ents != nil {
						canonRev = ents.Canon
						for i, ent := range ents.Entities {
							stateText := novelist.FormatEntityState(ent.State)
							if ent.ID != "" {
								if stateText != "" {
									mergedVars["canon."+ent.ID+".state"] = stateText
								}
								if ent.Voice != "" {
									mergedVars["canon."+ent.ID+".voice"] = ent.Voice
								}
								if ent.Summary != "" {
									mergedVars["canon."+ent.ID+".summary"] = ent.Summary
								}
							}
							if i == 0 {
								if stateText != "" {
									mergedVars["canon.state"] = stateText
								}
								if ent.Voice != "" {
									mergedVars["canon.voice"] = ent.Voice
								}
							}
						}
					}
				}
			}
		}

		full, neg, byTarget, missing := imggen.RenderPrompt(ver.PromptTemplate, mergedVars)
		resp := map[string]any{
			"workflowId":         wfID,
			"version":            ver.Version,
			"renderedPrompt":     full,
			"negativePrompt":     neg,
			"byTarget":           byTarget,
			"missingVars":        missing,
			"conceptRefs":        conceptRefs,
			"unresolvedConcepts": unresolvedConcepts,
		}
		if canonRev != "" {
			resp["canonRev"] = canonRev
		}
		if len(apiGraph) > 0 && len(missing) == 0 {
			hubRef := ""
			if wf, werr := rt.ImageGen.GetWorkflow(wfID); werr == nil {
				hubRef = wf.HubRef
			}
			rendered, _, _, extra, rerr := imggen.RenderGraph(apiGraph, ver, mergedVars, body.Seed, body.Overrides, &imggen.PNGTag{
				Schema:      1,
				Project:     rt.Config.Project,
				Workflow:    wfID,
				Version:     ver.Version,
				VersionHash: ver.ContentHash,
				Hub:         hubRef,
				Vars:        body.Vars,
				Concepts:    conceptRefs,
			})
			if rerr == nil {
				resp["apiGraph"] = rendered
				resp["extraPngInfo"] = extra
			}
		}
		writeJSON(w, http.StatusOK, resp)

	case len(parts) == 2 && parts[1] == "diff" && r.Method == http.MethodGet:
		fromV, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Query().Get("from"), "v"))
		toV, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Query().Get("to"), "v"))
		if fromV <= 0 || toV <= 0 {
			writeError(w, http.StatusBadRequest, "query params from and to must be positive version numbers")
			return
		}
		va, err := rt.ImageGen.GetVersion(wfID, fromV)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		vb, err := rt.ImageGen.GetVersion(wfID, toV)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"diff": imggen.DiffVersions(va, vb)})

	case len(parts) == 2 && parts[1] == "examples" && r.Method == http.MethodGet:
		vNum, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Query().Get("version"), "v"))
		featuredOnly := r.URL.Query().Get("featured") == "true" || r.URL.Query().Get("featured") == "1"
		targetKind := strings.TrimSpace(r.URL.Query().Get("targetKind"))
		links, err := rt.Store.ListImageGenLinks(store.ImageGenLinkFilter{
			WorkflowID:   wfID,
			Version:      vNum,
			TargetKind:   targetKind,
			FeaturedOnly: featuredOnly,
		})
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		wf, _ := rt.ImageGen.GetWorkflow(wfID)
		snap, _ := rt.Indexer.Build()
		out := make([]enrichedImageGenLink, 0, len(links))
		for _, l := range links {
			el := s.enrichImageGenLink(rt, l, snap)
			if wf != nil {
				el.WorkflowName = wf.Name
				el.ActiveVersion = wf.ActiveVersion
				el.IsOutdated = l.WorkflowVersion < wf.ActiveVersion
			}
			out = append(out, el)
		}
		writeJSON(w, http.StatusOK, map[string]any{"examples": out})

	default:
		writeError(w, http.StatusNotFound, "unknown workflow subroute: "+tail)
	}
}

func (s *Server) handleListImageGenLinks(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	vNum, _ := strconv.Atoi(strings.TrimPrefix(q.Get("version"), "v"))
	staleOnly := q.Get("stale") == "true" || q.Get("stale") == "1"
	links, err := rt.Store.ListImageGenLinks(store.ImageGenLinkFilter{
		WorkflowID:   q.Get("workflowId"),
		Version:      vNum,
		TargetKind:   q.Get("targetKind"),
		TargetRef:    q.Get("targetRef"),
		ConceptRef:   q.Get("concept"),
		FeaturedOnly: q.Get("featured") == "true",
	})
	if err != nil {
		writeImageGenErr(w, err)
		return
	}
	snap, _ := rt.Indexer.Build()
	out := make([]enrichedImageGenLink, 0, len(links))
	for _, l := range links {
		el := s.enrichImageGenLink(rt, l, snap)
		if staleOnly && !el.ConceptStale {
			continue
		}
		out = append(out, el)
	}
	writeJSON(w, http.StatusOK, map[string]any{"links": out})
}

func (s *Server) handleLinksByAsset(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	assetID := strings.TrimSpace(r.URL.Query().Get("assetId"))
	filePath := strings.TrimSpace(r.URL.Query().Get("path"))
	sha := strings.TrimSpace(r.URL.Query().Get("sha256"))
	if assetID == "" && filePath == "" && sha == "" {
		writeError(w, http.StatusBadRequest, "assetId, path, or sha256 query param is required")
		return
	}
	seen := map[string]bool{}
	var merged []store.ImageGenLink
	addAll := func(list []store.ImageGenLink) {
		for _, l := range list {
			if !seen[l.ID] {
				seen[l.ID] = true
				merged = append(merged, l)
			}
		}
	}
	if assetID != "" {
		if l, err := rt.Store.ListImageGenLinks(store.ImageGenLinkFilter{TargetKind: "catalog_asset", TargetRef: assetID}); err == nil {
			addAll(l)
		}
	}
	if filePath != "" {
		if l, err := rt.Store.ListImageGenLinks(store.ImageGenLinkFilter{FilePath: filePath}); err == nil {
			addAll(l)
		}
	}
	if sha != "" {
		if l, err := rt.Store.ListImageGenLinks(store.ImageGenLinkFilter{SHA256: sha}); err == nil {
			addAll(l)
		}
	}

	snap, _ := rt.Indexer.Build()
	out := make([]enrichedImageGenLink, 0, len(merged))
	for _, l := range merged {
		out = append(out, s.enrichImageGenLink(rt, l, snap))
	}
	writeJSON(w, http.StatusOK, map[string]any{"links": out})
}

func (s *Server) handleCreateImageGenLink(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		store.ImageGenLink
		ImageBase64 string   `json:"imageBase64,omitempty"`
		Filename    string   `json:"filename,omitempty"`
		Concepts    []string `json:"concepts,omitempty"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 32<<20)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	link := body.ImageGenLink

	// Optional PNG upload directly as an example image (auto-extracts metadata if available)
	if strings.TrimSpace(body.ImageBase64) != "" {
		raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(body.ImageBase64))
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid imageBase64: "+err.Error())
			return
		}
		sum := sha256.Sum256(raw)
		sumHex := hex.EncodeToString(sum[:])
		ext := strings.ToLower(filepath.Ext(body.Filename))
		if ext == "" {
			ext = ".png"
		}
		exDir := rt.Config.ResolvePath(rt.Config.ImageGen.ExamplesDir)
		if err := os.MkdirAll(exDir, 0o755); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		storedName := sumHex[:16] + "_" + sanitizeFilename(filepath.Base(body.Filename))
		if !strings.HasSuffix(strings.ToLower(storedName), ext) {
			storedName += ext
		}
		if err := os.WriteFile(filepath.Join(exDir, storedName), raw, 0o644); err != nil {
			writeError(w, http.StatusInternalServerError, err.Error())
			return
		}
		link.TargetKind = "example"
		link.TargetRef = storedName
		link.FilePath = storedName
		link.SHA256 = sumHex

		if prov := imggen.ExtractPNGProvenance(raw); prov != nil {
			if prov.HasAssetStudioTag && prov.Tag != nil {
				if link.WorkflowID == "" {
					if id, v, ok := rt.ImageGen.ResolveTagWorkflow(prov.Tag); ok {
						link.WorkflowID = id
						if link.WorkflowVersion <= 0 {
							link.WorkflowVersion = v
						}
					} else {
						link.WorkflowID = prov.Tag.Workflow
					}
				}
				if link.WorkflowVersion <= 0 {
					link.WorkflowVersion = prov.Tag.Version
				}
				if len(link.Vars) == 0 && len(prov.Tag.Vars) > 0 {
					link.Vars = prov.Tag.Vars
				}
				if len(link.ConceptRefs) == 0 && len(prov.Tag.Concepts) > 0 {
					link.ConceptRefs = imggenConceptRefsToStore(prov.Tag.Concepts)
				}
				if link.MatchSource == "" || link.MatchSource == "manual" {
					link.MatchSource = "png_tag"
				}
			}
			if link.Seed == "" && prov.Seed != "" {
				link.Seed = prov.Seed
			}
			if link.RenderedPrompt == "" && prov.Prompt != "" {
				link.RenderedPrompt = prov.Prompt
			}
			if link.WorkflowID == "" && prov.StructureHash != "" {
				if matches, _ := rt.ImageGen.FindByStructureHash(prov.StructureHash); len(matches) > 0 {
					link.WorkflowID = matches[0].WorkflowID
					link.WorkflowVersion = matches[0].Version
					link.MatchSource = "fingerprint"
				}
			}
		}
	}

	if link.WorkflowID != "" && link.WorkflowVersion <= 0 {
		if wf, err := rt.ImageGen.GetWorkflow(link.WorkflowID); err == nil {
			link.WorkflowVersion = wf.ActiveVersion
		}
	}
	if rt.Docs != nil {
		// Normalize any ConceptRefs missing SHA256/Path and resolve body.Concepts shortcuts
		seen := map[string]bool{}
		var resolved []store.ConceptRef
		addRef := func(ref string, recordedSHA string) {
			ref = strings.TrimSpace(ref)
			if ref == "" {
				return
			}
			if d, err := rt.Docs.Get(ref); err == nil && d != nil {
				if seen[d.Path] {
					return
				}
				seen[d.Path] = true
				sha := recordedSHA
				if sha == "" {
					sha = d.SHA256
				}
				resolved = append(resolved, store.ConceptRef{
					ID:     d.ID,
					Path:   d.Path,
					Title:  d.Title,
					SHA256: sha,
				})
			}
		}
		for _, cr := range link.ConceptRefs {
			key := cr.Path
			if key == "" {
				key = cr.ID
			}
			if cr.SHA256 != "" && cr.Path != "" && cr.ID != "" {
				if !seen[cr.Path] {
					seen[cr.Path] = true
					resolved = append(resolved, cr)
				}
			} else {
				addRef(key, cr.SHA256)
			}
		}
		for _, c := range body.Concepts {
			addRef(c, "")
		}
		if len(resolved) > 0 {
			link.ConceptRefs = resolved
		}
	}

	saved, err := rt.Store.UpsertImageGenLink(link)
	if err != nil {
		writeImageGenErr(w, err)
		return
	}
	snap, _ := rt.Indexer.Build()
	s.imggenHub.publish(imggenEvent{Kind: "link", Project: rt.Config.Project, WorkflowID: saved.WorkflowID, ID: saved.ID})
	writeJSON(w, http.StatusCreated, map[string]any{
		"link": s.enrichImageGenLink(rt, *saved, snap),
	})
}

func (s *Server) handleLinkByID(rt *ProjectRuntime, linkID string, w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodDelete:
		if err := rt.Store.DeleteImageGenLink(linkID); err != nil {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		s.imggenHub.publish(imggenEvent{Kind: "link", Project: rt.Config.Project, ID: linkID})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case http.MethodPatch:
		var body struct {
			Featured *bool `json:"featured"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON")
			return
		}
		if body.Featured != nil {
			if err := rt.Store.SetImageGenLinkFeatured(linkID, *body.Featured); err != nil {
				writeError(w, http.StatusNotFound, err.Error())
				return
			}
		}
		s.imggenHub.publish(imggenEvent{Kind: "link", Project: rt.Config.Project, ID: linkID})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeError(w, http.StatusMethodNotAllowed, "PATCH or DELETE required")
	}
}

func (s *Server) handleImageGenScan(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var body struct {
		Apply bool `json:"apply"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&body)

	snap, err := rt.Indexer.Build()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	type scanMatch struct {
		AssetID     string `json:"assetId"`
		Path        string `json:"path"`
		WorkflowID  string `json:"workflowId"`
		Version     int    `json:"version"`
		MatchSource string `json:"matchSource"`
		Seed        string `json:"seed,omitempty"`
		Linked      bool   `json:"linked"`
	}
	matches := make([]scanMatch, 0)
	scanned := 0

	for _, rec := range snap.Records {
		for _, f := range rec.RuntimeFiles {
			if f.Kind != "image" || !strings.HasSuffix(strings.ToLower(f.Path), ".png") {
				continue
			}
			scanned++
			raw, rerr := os.ReadFile(rt.Config.ResolvePath(f.Path))
			if rerr != nil {
				continue
			}
			prov := imggen.ExtractPNGProvenance(raw)
			if prov == nil {
				continue
			}
			var wfID string
			var verNum int
			var src string
			var vars map[string]any
			if prov.HasAssetStudioTag && prov.Tag != nil {
				if id, v, ok := rt.ImageGen.ResolveTagWorkflow(prov.Tag); ok {
					wfID, verNum = id, v
				} else {
					wfID, verNum = prov.Tag.Workflow, prov.Tag.Version
				}
				vars = prov.Tag.Vars
				src = "png_tag"
			} else if prov.StructureHash != "" {
				if hits, _ := rt.ImageGen.FindByStructureHash(prov.StructureHash); len(hits) > 0 {
					wfID = hits[0].WorkflowID
					verNum = hits[0].Version
					src = "fingerprint"
				}
			}
			if wfID == "" || verNum <= 0 {
				continue
			}
			m := scanMatch{
				AssetID:     rec.ID,
				Path:        f.Path,
				WorkflowID:  wfID,
				Version:     verNum,
				MatchSource: src,
				Seed:        prov.Seed,
			}
			if body.Apply {
				if _, lerr := rt.Store.UpsertImageGenLink(store.ImageGenLink{
					WorkflowID:      wfID,
					WorkflowVersion: verNum,
					TargetKind:      "catalog_asset",
					TargetRef:       rec.ID,
					FilePath:        f.Path,
					SHA256:          f.SHA256,
					Seed:            prov.Seed,
					Vars:            vars,
					RenderedPrompt:  prov.Prompt,
					MatchSource:     src,
				}); lerr == nil {
					m.Linked = true
				}
			}
			matches = append(matches, m)
		}
	}
	if body.Apply && len(matches) > 0 {
		s.imggenHub.publish(imggenEvent{Kind: "link", Project: rt.Config.Project})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"scanned": scanned,
		"matched": len(matches),
		"applied": body.Apply,
		"matches": matches,
	})
}

func (s *Server) handleListImageGenRuns(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	wfID := strings.TrimSpace(r.URL.Query().Get("workflowId"))
	verNum, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Query().Get("version"), "v"))
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	runs, err := rt.Store.ListImageGenRuns(wfID, verNum, limit)
	if err != nil {
		writeImageGenErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"runs": runs})
}

func (s *Server) handleRecordImageGenRun(rt *ProjectRuntime, w http.ResponseWriter, r *http.Request) {
	var run store.ImageGenRun
	if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&run); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}
	saved, err := rt.Store.SaveImageGenRun(run)
	if err != nil {
		writeImageGenErr(w, err)
		return
	}
	s.imggenHub.publish(imggenEvent{Kind: "run", Project: rt.Config.Project, WorkflowID: saved.WorkflowID, ID: saved.ID})
	writeJSON(w, http.StatusCreated, map[string]any{"run": saved})
}

func (s *Server) handleTrainingSubroute(rt *ProjectRuntime, tail string, w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(tail, "/")
	switch {
	// --- Datasets ---
	case tail == "datasets" && r.Method == http.MethodGet:
		list, err := rt.ImageGen.ListDatasets()
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"datasets": list})

	case tail == "datasets" && r.Method == http.MethodPost:
		var in imggen.CreateDatasetInput
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&in); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		ds, ver, err := rt.ImageGen.CreateDataset(in)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		s.imggenHub.publish(imggenEvent{Kind: "dataset", Project: rt.Config.Project, ID: ds.ID})
		writeJSON(w, http.StatusCreated, map[string]any{"dataset": ds, "version": ver})

	case len(parts) == 2 && parts[0] == "datasets" && r.Method == http.MethodGet:
		detail, err := rt.ImageGen.GetDatasetDetail(parts[1])
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"dataset": detail.Dataset, "versions": detail.Versions})

	case len(parts) == 3 && parts[0] == "datasets" && parts[2] == "versions" && r.Method == http.MethodPost:
		var in imggen.CreateDatasetVersionInput
		if err := json.NewDecoder(io.LimitReader(r.Body, 4<<20)).Decode(&in); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		ds, ver, err := rt.ImageGen.CreateDatasetVersion(parts[1], in)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		s.imggenHub.publish(imggenEvent{Kind: "dataset", Project: rt.Config.Project, ID: ds.ID})
		writeJSON(w, http.StatusCreated, map[string]any{"dataset": ds, "version": ver})

	case len(parts) == 3 && parts[0] == "datasets" && parts[2] == "validate" && r.Method == http.MethodGet:
		vNum, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Query().Get("version"), "v"))
		val, err := rt.ImageGen.ValidateDatasetVersion(parts[1], vNum)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		ver, _ := rt.ImageGen.GetDatasetVersion(parts[1], vNum)
		actualV := 1
		if ver != nil {
			actualV = ver.Version
		}
		type itemWithURL struct {
			imggen.DatasetItem
			ImageURL string `json:"imageUrl"`
		}
		items := make([]itemWithURL, 0, len(val.Items))
		pid := url.PathEscape(rt.Config.Project)
		for _, it := range val.Items {
			items = append(items, itemWithURL{
				DatasetItem: it,
				ImageURL:    fmt.Sprintf("/api/v1/p/%s/imggen/training/datasets/%s/media/%s?version=%d", pid, url.PathEscape(parts[1]), escapePathSegments(it.RelPath), actualV),
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      val.OK,
			"dir":     val.Dir,
			"stats":   val.Stats,
			"buckets": val.Buckets,
			"issues":  val.Issues,
			"items":   items,
		})

	case len(parts) >= 4 && parts[0] == "datasets" && parts[2] == "media" && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		vNum, _ := strconv.Atoi(strings.TrimPrefix(r.URL.Query().Get("version"), "v"))
		ver, err := rt.ImageGen.GetDatasetVersion(parts[1], vNum)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		if strings.TrimSpace(ver.Storage.LocalDir) == "" {
			writeError(w, http.StatusNotFound, "dataset version has no localDir")
			return
		}
		rel := strings.Join(parts[3:], "/")
		dataDir, derr := rt.ImageGen.DatasetDataDir(parts[1], ver.Version)
		if derr != nil {
			writeImageGenErr(w, derr)
			return
		}
		serveConfinedFile(w, r, dataDir, rel)

	// --- LoRA / Training Models ---
	case tail == "models" && r.Method == http.MethodGet:
		list, err := rt.ImageGen.ListTrainingModels()
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"models": list})

	case tail == "models" && r.Method == http.MethodPost:
		var in imggen.CreateTrainingModelInput
		if err := json.NewDecoder(io.LimitReader(r.Body, 2<<20)).Decode(&in); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		m, err := rt.ImageGen.CreateTrainingModel(in)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		s.imggenHub.publish(imggenEvent{Kind: "training", Project: rt.Config.Project, ID: m.ID})
		writeJSON(w, http.StatusCreated, map[string]any{"model": m})

	case len(parts) == 2 && parts[0] == "models" && r.Method == http.MethodGet:
		detail, err := rt.ImageGen.GetTrainingModelDetail(parts[1])
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"model":  detail.TrainingModel,
			"runs":   detail.Runs,
			"usedBy": detail.UsedBy,
		})

	case len(parts) == 3 && parts[0] == "models" && parts[2] == "runs" && r.Method == http.MethodPost:
		var body struct {
			Run        *imggen.TrainingRun `json:"run,omitempty"`
			JSONL      string              `json:"jsonl,omitempty"`
			RunID      string              `json:"runId,omitempty"`
			DatasetRef string              `json:"datasetRef,omitempty"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8<<20)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		var saved *imggen.TrainingRun
		var err error
		if strings.TrimSpace(body.JSONL) != "" {
			saved, err = rt.ImageGen.ImportTrainJSONL(parts[1], body.RunID, body.DatasetRef, []byte(body.JSONL))
		} else if body.Run != nil {
			body.Run.ModelID = parts[1]
			saved, err = rt.ImageGen.SaveTrainingRun(*body.Run)
		} else {
			writeError(w, http.StatusBadRequest, "either run or jsonl is required")
			return
		}
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		s.imggenHub.publish(imggenEvent{Kind: "training", Project: rt.Config.Project, ID: parts[1]})
		writeJSON(w, http.StatusCreated, map[string]any{"run": saved})

	case len(parts) == 5 && parts[0] == "models" && parts[2] == "runs" && parts[4] == "evals" && r.Method == http.MethodPost:
		var body struct {
			Step int                   `json:"step"`
			Eval imggen.CheckpointEval `json:"eval"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 512<<10)).Decode(&body); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		run, err := rt.ImageGen.LinkCheckpointEval(parts[1], parts[3], body.Step, body.Eval)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		s.imggenHub.publish(imggenEvent{Kind: "training", Project: rt.Config.Project, ID: parts[1]})
		writeJSON(w, http.StatusOK, map[string]any{"run": run})

	case len(parts) == 3 && parts[0] == "models" && parts[2] == "promote" && r.Method == http.MethodPost:
		var in imggen.PromoteInput
		if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&in); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}
		m, err := rt.ImageGen.PromoteCheckpoint(parts[1], in)
		if err != nil {
			writeImageGenErr(w, err)
			return
		}
		s.imggenHub.publish(imggenEvent{Kind: "training", Project: rt.Config.Project, ID: parts[1]})
		writeJSON(w, http.StatusOK, map[string]any{"model": m})

	default:
		writeError(w, http.StatusNotFound, "unknown training route: "+tail)
	}
}

func sanitizeFilename(name string) string {
	var b strings.Builder
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	res := strings.Trim(b.String(), "._")
	if res == "" {
		return "example.png"
	}
	return res
}
