package plugins

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

type sidecar struct {
	cfg     config.PluginConfig
	rootDir string

	mu     sync.Mutex
	cmd    *exec.Cmd
	target *url.URL
	proxy  *httputil.ReverseProxy
}

// Manager lazily starts and same-origin reverse-proxies project plugin sidecars
// (e.g. GoldenSeed.dll, rusty-tales playtest stream, Daggerfall pack APIs).
type Manager struct {
	rootDir  string
	sidecars map[string]*sidecar
}

func NewManager(rootDir string, plugins []config.PluginConfig) *Manager {
	m := &Manager{
		rootDir:  rootDir,
		sidecars: make(map[string]*sidecar),
	}
	for _, p := range plugins {
		if p.APIProxy != nil {
			m.sidecars[p.ID] = &sidecar{cfg: p, rootDir: rootDir}
		}
	}
	return m
}

// ServePlugin proxies `/api/ext/<pluginId>/<rest>` to the plugin's static TargetURL or lazy-started sidecar.
func (m *Manager) ServePlugin(pluginID, subPath string, w http.ResponseWriter, r *http.Request) {
	sc, ok := m.sidecars[pluginID]
	if !ok {
		http.Error(w, fmt.Sprintf("unknown plugin %q", pluginID), http.StatusNotFound)
		return
	}
	proxy, err := sc.ensureProxy()
	if err != nil {
		http.Error(w, fmt.Sprintf("plugin %q unavailable: %v", pluginID, err), http.StatusBadGateway)
		return
	}
	r2 := r.Clone(r.Context())
	if !strings.HasPrefix(subPath, "/") {
		subPath = "/" + subPath
	}
	r2.URL.Path = subPath
	proxy.ServeHTTP(w, r2)
}

func (s *sidecar) ensureProxy() (*httputil.ReverseProxy, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.proxy != nil && (s.cmd == nil || s.cmd.ProcessState == nil) {
		return s.proxy, nil
	}
	pCfg := s.cfg.APIProxy
	if pCfg.TargetURL != "" {
		u, err := url.Parse(pCfg.TargetURL)
		if err != nil {
			return nil, err
		}
		s.target = u
		s.proxy = httputil.NewSingleHostReverseProxy(u)
		return s.proxy, nil
	}
	if len(pCfg.Command) == 0 {
		return nil, fmt.Errorf("plugin %q has neither targetUrl nor command", s.cfg.ID)
	}

	port, err := pickFreePort()
	if err != nil {
		return nil, err
	}
	args := make([]string, len(pCfg.Command))
	for i, a := range pCfg.Command {
		args[i] = strings.ReplaceAll(a, "{port}", strconv.Itoa(port))
	}
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Dir = s.rootDir
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start plugin sidecar: %w", err)
	}

	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	healthPath := pCfg.HealthPath
	if healthPath == "" {
		healthPath = "/health"
	}
	if err := waitReady(baseURL+healthPath, 12*time.Second); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, err
	}

	u, _ := url.Parse(baseURL)
	s.cmd = cmd
	s.target = u
	s.proxy = httputil.NewSingleHostReverseProxy(u)
	return s.proxy, nil
}

// Close terminates all spawned plugin sidecar child processes cleanly.
func (m *Manager) Close() {
	for _, sc := range m.sidecars {
		sc.mu.Lock()
		if sc.cmd != nil && sc.cmd.Process != nil {
			_ = sc.cmd.Process.Kill()
			_ = sc.cmd.Wait()
			sc.cmd = nil
		}
		sc.proxy = nil
		sc.mu.Unlock()
	}
}

func pickFreePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func waitReady(healthURL string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 500 * time.Millisecond}
	for time.Now().Before(deadline) {
		resp, err := client.Get(healthURL)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode < 500 {
				return nil
			}
		}
		time.Sleep(150 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for plugin sidecar %s", healthURL)
}
