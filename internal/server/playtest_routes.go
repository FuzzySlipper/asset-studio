package server

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/playtest"
)

const playtestInstanceCookie = "as_playtest_instance"

func (s *Server) registerPlaytestRoutes() {
	s.mux.HandleFunc("/api/v1/playtest/status", s.handlePlaytestStatus)
	s.mux.HandleFunc("/api/v1/playtest/start", s.handlePlaytestStart)
	s.mux.HandleFunc("/api/v1/playtest/reload", s.handlePlaytestReload)
	s.mux.HandleFunc("/api/v1/playtest/stop", s.handlePlaytestStop)
	s.mux.HandleFunc("/api/v1/playtest/cmd", s.handlePlaytestCmd)
	s.mux.HandleFunc("/api/v1/playtest/stage", s.handlePlaytestStage)
	s.mux.HandleFunc("/playtest-stream/", s.handlePlaytestStream)
	s.mux.HandleFunc("/__rusty/", s.handlePlaytestRootRuntimeFallback)
}

func (s *Server) projectPlaytestInfo(projectID string) *playtest.ProjectPlaytestInfo {
	projectID = strings.TrimSpace(projectID)
	if projectID == "" {
		return nil
	}
	rt, ok := s.getProject(projectID)
	if !ok || rt == nil {
		return nil
	}
	info := playtest.DetectProject(rt.Config.RootDir)
	return &info
}

func (s *Server) handlePlaytestStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "GET required")
		return
	}
	projectID := strings.TrimSpace(r.URL.Query().Get("project"))
	if projectID == "" {
		projectID = strings.TrimSpace(r.URL.Query().Get("p"))
	}
	instance := strings.TrimSpace(r.URL.Query().Get("instance"))
	var projInfo *playtest.ProjectPlaytestInfo
	if projectID != "" {
		projInfo = s.projectPlaytestInfo(projectID)
	}
	status := s.playtest.Status(projInfo, instance)
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handlePlaytestStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "POST required")
		return
	}
	var req playtest.StartRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil && err != io.EOF {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if req.ProjectID != "" {
		if rt, ok := s.getProject(req.ProjectID); ok {
			if req.ProjectTitle == "" {
				req.ProjectTitle = rt.Config.Title
			}
			info := playtest.DetectProject(rt.Config.RootDir)
			if req.WorkspaceRoot == "" && info.WorkspaceRoot != "" {
				req.WorkspaceRoot = info.WorkspaceRoot
			}
			if req.Campaign == "" && !req.SkipAutoStart && info.DefaultCampaign != "" {
				req.Campaign = info.DefaultCampaign
			}
		}
	}
	res, err := s.playtest.StartOrSwitch(r.Context(), req)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handlePlaytestReload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "POST required")
		return
	}
	var body struct {
		Instance string `json:"instance"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body)
	res, err := s.playtest.Reload(body.Instance)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handlePlaytestStop(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "POST required")
		return
	}
	var body struct {
		Instance string `json:"instance"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body)
	inst := strings.TrimSpace(body.Instance)
	if inst == "" {
		inst = playtest.WarmInstanceName
	}
	if err := s.playtest.Stop(inst); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "instance": inst})
}

func (s *Server) handlePlaytestCmd(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "POST required")
		return
	}
	var body struct {
		Instance string `json:"instance"`
		Command  string `json:"command"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	res, err := s.playtest.ExecuteCommand(body.Instance, body.Command)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, res)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handlePlaytestStage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeError(w, http.StatusMethodNotAllowed, "POST required")
		return
	}
	stage, output, err := s.playtest.RefreshStage(r.Context())
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{
			"ok":     false,
			"error":  err.Error(),
			"output": output,
			"stage":  stage,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":     true,
		"output": output,
		"stage":  stage,
	})
}

// handlePlaytestStream reverse-proxies `/playtest-stream/<instance>/<rest>` to the live
// `rusty-product-host` loopback origin so the game canvas, audio stream, SSE outputs,
// and live-debug panel all run same-origin over HTTPS with zero mixed-content issues.
func (s *Server) handlePlaytestStream(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/playtest-stream/")
	if trimmed == "" {
		http.Error(w, "playtest instance required", http.StatusNotFound)
		return
	}

	slashIdx := strings.IndexByte(trimmed, '/')
	if slashIdx < 0 {
		// Redirect `/playtest-stream/<instance>` -> `/playtest-stream/<instance>/`
		// so relative assets (`./main.js`, `product-bootstrap.json`, `./ui/...`) resolve cleanly.
		target := "/playtest-stream/" + trimmed + "/"
		if r.URL.RawQuery != "" {
			target += "?" + r.URL.RawQuery
		}
		http.Redirect(w, r, target, http.StatusFound)
		return
	}

	rawInstance := trimmed[:slashIdx]
	instance, err := url.PathUnescape(rawInstance)
	if err != nil || strings.TrimSpace(instance) == "" {
		http.Error(w, "invalid playtest instance", http.StatusBadRequest)
		return
	}
	upstreamPath := trimmed[slashIdx:] // starts with "/"

	origin, ok := s.playtest.ResolveInstanceURL(instance)
	if !ok {
		http.Error(w, "playtest session not running: "+instance, http.StatusServiceUnavailable)
		return
	}

	s.proxyPlaytestRequest(w, r, instance, origin, upstreamPath, true)
}

var refererPlaytestInstanceRe = regexp.MustCompile(`/playtest-stream/([^/?#]+)/`)

// handlePlaytestRootRuntimeFallback proxies any root-absolute `/__rusty/...` requests that
// weren't rewritten (e.g. dynamically constructed paths), inferring the target instance from
// Referer, cookie, or the active warm hub session.
func (s *Server) handlePlaytestRootRuntimeFallback(w http.ResponseWriter, r *http.Request) {
	instance := ""
	if ref := r.Referer(); ref != "" {
		if m := refererPlaytestInstanceRe.FindStringSubmatch(ref); len(m) == 2 {
			if unesc, err := url.PathUnescape(m[1]); err == nil {
				instance = unesc
			}
		}
	}
	if instance == "" {
		if c, err := r.Cookie(playtestInstanceCookie); err == nil && strings.TrimSpace(c.Value) != "" {
			instance = strings.TrimSpace(c.Value)
		}
	}
	if instance == "" {
		instance = playtest.WarmInstanceName
	}

	origin, ok := s.playtest.ResolveInstanceURL(instance)
	if !ok {
		http.Error(w, "no active playtest session for "+r.URL.Path, http.StatusServiceUnavailable)
		return
	}
	s.proxyPlaytestRequest(w, r, instance, origin, r.URL.Path, false)
}

var playtestStreamTransport = &http.Transport{
	Proxy:                 nil, // always loopback
	DisableCompression:    true,
	MaxIdleConnsPerHost:   32,
	IdleConnTimeout:       90 * time.Second,
	ResponseHeaderTimeout: 0, // allow long-lived SSE / frame / audio streams
}

func (s *Server) proxyPlaytestRequest(
	w http.ResponseWriter,
	r *http.Request,
	instance, origin, upstreamPath string,
	rewriteEngineJS bool,
) {
	targetURL, err := url.Parse(origin)
	if err != nil {
		http.Error(w, "invalid upstream playtest origin", http.StatusBadGateway)
		return
	}

	prefix := "/playtest-stream/" + url.PathEscape(instance)
	proxy := &httputil.ReverseProxy{
		Director: func(req *http.Request) {
			req.URL.Scheme = targetURL.Scheme
			req.URL.Host = targetURL.Host
			req.URL.Path = upstreamPath
			req.URL.RawPath = ""
			if upstreamPath == "/" {
				// rusty-product-host rejects unexpected query strings on "/" with 404.
				req.URL.RawQuery = ""
			}
			req.Host = targetURL.Host
			// rusty-product-host enforces strict origin matching against its own loopback origin
			// (PRODUCT_HOST_ORIGIN). Rewrite browser Origin/Referer headers to the upstream origin
			// when Asset Studio reverse-proxies the stream same-origin over HTTPS.
			upstreamOrigin := targetURL.Scheme + "://" + targetURL.Host
			if req.Header.Get("Origin") != "" {
				req.Header.Set("Origin", upstreamOrigin)
			}
			if req.Header.Get("Referer") != "" {
				req.Header.Set("Referer", upstreamOrigin+"/")
			}
			// Ask upstream for uncompressed JS so we can safely rewrite `/__rusty/product/runtime`.
			if rewriteEngineJS && isJSPath(upstreamPath) {
				req.Header.Del("Accept-Encoding")
			}
		},
		Transport:     playtestStreamTransport,
		FlushInterval: -1, // flush SSE, frame stream, and audio stream immediately
		ModifyResponse: func(resp *http.Response) error {
			// Ensure reverse-proxied SSE/streams aren't buffered by upstream proxies (e.g. nginx/caddy/cloudflare).
			ct := strings.ToLower(resp.Header.Get("Content-Type"))
			if strings.Contains(ct, "text/event-stream") ||
				strings.HasPrefix(upstreamPath, "/__rusty/product/runtime/frames") ||
				strings.HasPrefix(upstreamPath, "/__rusty/product/runtime/audio") {
				resp.Header.Set("X-Accel-Buffering", "no")
				resp.Header.Set("Cache-Control", "no-cache, no-store")
			}
			// Set instance hint cookie on the shell HTML response.
			if upstreamPath == "/" || strings.Contains(ct, "text/html") {
				resp.Header.Add("Set-Cookie", (&http.Cookie{
					Name:     playtestInstanceCookie,
					Value:    instance,
					Path:     "/",
					SameSite: http.SameSiteLaxMode,
				}).String())
			}
			// Rewrite root-absolute `/__rusty/product/runtime` strings inside the Engine browser
			// shell JS modules so multiple concurrent playtest tabs stay 100% isolated by prefix.
			if rewriteEngineJS && (isJSPath(upstreamPath) || strings.Contains(ct, "javascript")) && resp.Header.Get("Content-Encoding") == "" {
				raw, err := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if err != nil {
					return err
				}
				if bytes.Contains(raw, []byte("/__rusty/product/runtime")) {
					raw = bytes.ReplaceAll(raw, []byte(`"/__rusty/product/runtime`), []byte(`"`+prefix+`/__rusty/product/runtime`))
					raw = bytes.ReplaceAll(raw, []byte(`'/__rusty/product/runtime`), []byte(`'`+prefix+`/__rusty/product/runtime`))
				}
				resp.Body = io.NopCloser(bytes.NewReader(raw))
				resp.ContentLength = int64(len(raw))
				resp.Header.Set("Content-Length", strconv.Itoa(len(raw)))
				resp.Header.Set("Cache-Control", "no-cache")
			}
			return nil
		},
		ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, proxyErr error) {
			http.Error(rw, "playtest stream upstream unavailable: "+proxyErr.Error(), http.StatusBadGateway)
		},
	}

	proxy.ServeHTTP(w, r)
}

func isJSPath(p string) bool {
	lower := strings.ToLower(p)
	return strings.HasSuffix(lower, ".js") || strings.HasSuffix(lower, ".mjs")
}
