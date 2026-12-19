package server

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

const (
	defaultCrewBoardUpstream  = "http://127.0.0.1:8795"
	defaultCrewBoardPublicURL = "https://board.dragonden.stream"
	crewBoardProxyPrefix      = "/crew-board"
)

type crewBoardLinkInfo struct {
	Board             string `json:"board,omitempty"`
	Thread            string `json:"thread,omitempty"`
	FeedbackThread    string `json:"feedbackThread,omitempty"`
	EmbedPath         string `json:"embedPath,omitempty"`
	BoardEmbedPath    string `json:"boardEmbedPath,omitempty"`
	ThreadEmbedPath   string `json:"threadEmbedPath,omitempty"`
	FeedbackEmbedPath string `json:"feedbackEmbedPath,omitempty"`
	ExternalURL       string `json:"externalUrl,omitempty"`
	BoardExternalURL  string `json:"boardExternalUrl,omitempty"`
	ThreadExternalURL string `json:"threadExternalUrl,omitempty"`
}

func (s *Server) crewBoardUpstreamURL() string {
	if s.hubConfig != nil && strings.TrimSpace(s.hubConfig.CrewBoardURL) != "" {
		return strings.TrimRight(strings.TrimSpace(s.hubConfig.CrewBoardURL), "/")
	}
	if v := strings.TrimSpace(os.Getenv("ASSET_STUDIO_CREW_BOARD_URL")); v != "" {
		return strings.TrimRight(v, "/")
	}
	return defaultCrewBoardUpstream
}

func (s *Server) crewBoardPublicBaseURL() string {
	if s.hubConfig != nil && strings.TrimSpace(s.hubConfig.CrewBoardPublicURL) != "" {
		return strings.TrimRight(strings.TrimSpace(s.hubConfig.CrewBoardPublicURL), "/")
	}
	if v := strings.TrimSpace(os.Getenv("ASSET_STUDIO_CREW_BOARD_PUBLIC_URL")); v != "" {
		return strings.TrimRight(v, "/")
	}
	return defaultCrewBoardPublicURL
}

func (s *Server) crewBoardInfoFor(cfg *config.ProjectConfig) *crewBoardLinkInfo {
	if cfg == nil || cfg.ProjectManagement == nil || cfg.ProjectManagement.Crew == nil {
		return nil
	}
	c := cfg.ProjectManagement.Crew
	board := strings.TrimSpace(c.Board)
	thread := strings.TrimSpace(c.Thread)
	feedback := strings.TrimSpace(c.FeedbackThread)
	if board == "" && thread == "" && feedback == "" {
		return nil
	}
	pubBase := strings.TrimRight(strings.TrimSpace(c.BoardURL), "/")
	if pubBase == "" {
		pubBase = s.crewBoardPublicBaseURL()
	}

	info := &crewBoardLinkInfo{
		Board:          board,
		Thread:         thread,
		FeedbackThread: feedback,
	}
	if board != "" {
		info.BoardEmbedPath = crewBoardProxyPrefix + "/b/" + url.PathEscape(board)
		info.BoardExternalURL = pubBase + "/b/" + url.PathEscape(board)
	}
	if thread != "" {
		info.ThreadEmbedPath = crewBoardProxyPrefix + "/t/" + url.PathEscape(thread)
		info.ThreadExternalURL = pubBase + "/t/" + url.PathEscape(thread)
	}
	if feedback != "" {
		info.FeedbackEmbedPath = crewBoardProxyPrefix + "/t/" + url.PathEscape(feedback)
	} else if thread != "" {
		info.FeedbackEmbedPath = info.ThreadEmbedPath
	}

	// Default landing target prefers board (full project board view), falling back to thread or feedbackThread.
	switch {
	case info.BoardEmbedPath != "":
		info.EmbedPath = info.BoardEmbedPath
		info.ExternalURL = info.BoardExternalURL
	case info.ThreadEmbedPath != "":
		info.EmbedPath = info.ThreadEmbedPath
		info.ExternalURL = info.ThreadExternalURL
	case info.FeedbackEmbedPath != "":
		info.EmbedPath = info.FeedbackEmbedPath
		info.ExternalURL = pubBase + "/t/" + url.PathEscape(feedback)
	}
	return info
}

// handleCrewBoardProxy exposes crew-board on a same-origin prefix (/crew-board/...) so Asset Studio
// can embed it cleanly inside an <iframe> without triggering crew-board's `frame-ancestors 'none'` CSP.
func (s *Server) handleCrewBoardProxy(w http.ResponseWriter, r *http.Request) {
	rawTarget := s.crewBoardUpstreamURL()
	target, err := url.Parse(rawTarget)
	if err != nil || target.Scheme == "" || target.Host == "" {
		writeError(w, http.StatusBadGateway, "invalid crewBoardUrl configuration")
		return
	}

	// Strip /crew-board prefix before forwarding upstream.
	subPath := strings.TrimPrefix(r.URL.Path, crewBoardProxyPrefix)
	if subPath == "" {
		subPath = "/"
	}

	proxy := httputil.NewSingleHostReverseProxy(target)
	origDirector := proxy.Director
	proxy.Director = func(req *http.Request) {
		origDirector(req)
		req.URL.Path = subPath
		req.URL.RawPath = ""
		req.Host = target.Host
		// Ask upstream for uncompressed HTML so ModifyResponse can rewrite root-relative links cleanly.
		req.Header.Del("Accept-Encoding")
	}

	proxy.ModifyResponse = func(resp *http.Response) error {
		// Allow same-origin framing inside Asset Studio.
		if csp := resp.Header.Get("Content-Security-Policy"); csp != "" {
			csp = strings.ReplaceAll(csp, "frame-ancestors 'none'", "frame-ancestors 'self'")
			resp.Header.Set("Content-Security-Policy", csp)
		}
		resp.Header.Del("X-Frame-Options")

		// Rewrite root-relative redirects so navigation stays inside /crew-board/.
		if loc := resp.Header.Get("Location"); strings.HasPrefix(loc, "/") && !strings.HasPrefix(loc, crewBoardProxyPrefix+"/") && loc != crewBoardProxyPrefix {
			resp.Header.Set("Location", crewBoardProxyPrefix+loc)
		}

		ct := strings.ToLower(resp.Header.Get("Content-Type"))
		if strings.Contains(ct, "text/html") && resp.Body != nil {
			body, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr != nil {
				return readErr
			}
			rewritten := rewriteCrewBoardHTML(body)
			resp.Body = io.NopCloser(bytes.NewReader(rewritten))
			resp.ContentLength = int64(len(rewritten))
			resp.Header.Set("Content-Length", strconv.Itoa(len(rewritten)))
			resp.Header.Del("Content-Encoding")
		}
		return nil
	}

	proxy.ErrorHandler = func(rw http.ResponseWriter, _ *http.Request, proxyErr error) {
		writeError(rw, http.StatusBadGateway, "crew-board proxy unreachable ("+rawTarget+"): "+proxyErr.Error())
	}

	proxy.ServeHTTP(w, r)
}

func rewriteCrewBoardHTML(html []byte) []byte {
	s := string(html)
	// Prefix root-relative links, assets, forms, and the /who "next" redirect target.
	// Avoid double-prefixing if anything already starts with /crew-board/.
	replacer := strings.NewReplacer(
		`href="/`, `href="`+crewBoardProxyPrefix+`/`,
		`src="/`, `src="`+crewBoardProxyPrefix+`/`,
		`action="/`, `action="`+crewBoardProxyPrefix+`/`,
	)
	s = replacer.Replace(s)
	// Collapse any accidental double prefix (e.g. if a link already started with /crew-board/).
	s = strings.ReplaceAll(s, crewBoardProxyPrefix+crewBoardProxyPrefix+"/", crewBoardProxyPrefix+"/")
	return []byte(s)
}
