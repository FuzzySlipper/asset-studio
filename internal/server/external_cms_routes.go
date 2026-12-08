package server

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"
)

// dispatchExternalCMSRoutes serves optional read-only proxy views of an authoritative
// external game CMS (e.g. Rusty Dagger's CMS SQLite reviews & concepts with alias inheritance).
func (s *Server) dispatchExternalCMSRoutes(rt *ProjectRuntime, sub string, w http.ResponseWriter, r *http.Request) bool {
	if !strings.HasPrefix(sub, "external-cms/") {
		return false
	}
	if r.Method != http.MethodGet {
		writeError(w, http.StatusMethodNotAllowed, "external-cms bridge is read-only (GET only)")
		return true
	}
	cms := rt.Config.ExternalCMS
	if cms == nil || strings.TrimSpace(cms.BaseURL) == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"configured": false,
			"reachable":  false,
		})
		return true
	}

	base := strings.TrimRight(strings.TrimSpace(cms.BaseURL), "/")
	var targetPath string
	switch sub {
	case "external-cms/status":
		writeJSON(w, http.StatusOK, map[string]any{
			"configured":       true,
			"baseUrl":          base,
			"label":            cms.Label,
			"readOnly":         true,
			"reviewsEndpoint":  cmsEndpoint(cms.ReviewsEndpoint, "/api/reviews"),
			"conceptsEndpoint": cmsEndpoint(cms.ConceptsEndpoint, "/api/concepts"),
		})
		return true
	case "external-cms/reviews":
		targetPath = cmsEndpoint(cms.ReviewsEndpoint, "/api/reviews")
	case "external-cms/concepts":
		targetPath = cmsEndpoint(cms.ConceptsEndpoint, "/api/concepts")
	default:
		return false
	}

	upstreamURL := base + targetPath
	if r.URL.RawQuery != "" {
		upstreamURL += "?" + r.URL.RawQuery
	}

	client := &http.Client{Timeout: 5 * time.Second}
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, upstreamURL, nil)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"configured": true,
			"reachable":  false,
			"baseUrl":    base,
			"error":      err.Error(),
		})
		return true
	}
	resp, err := client.Do(req)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"configured": true,
			"reachable":  false,
			"baseUrl":    base,
			"error":      err.Error(),
		})
		return true
	}
	defer resp.Body.Close()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"configured": true,
			"reachable":  false,
			"baseUrl":    base,
			"error":      err.Error(),
		})
		return true
	}
	var parsed any
	if json.Unmarshal(raw, &parsed) != nil {
		parsed = string(raw)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"configured": true,
		"reachable":  resp.StatusCode >= 200 && resp.StatusCode < 300,
		"status":     resp.StatusCode,
		"baseUrl":    base,
		"label":      cms.Label,
		"data":       parsed,
	})
	return true
}

func cmsEndpoint(configured, fallback string) string {
	s := strings.TrimSpace(configured)
	if s == "" {
		return fallback
	}
	if !strings.HasPrefix(s, "/") {
		return "/" + s
	}
	return s
}
