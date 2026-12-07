package nodeworker

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
)

type rpcRequest struct {
	ID     int64          `json:"id"`
	Method string         `json:"method"`
	Params map[string]any `json:"params,omitempty"`
}

type rpcResponse struct {
	ID     int64           `json:"id"`
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  string          `json:"error,omitempty"`
}

// Client manages a persistent warm Node.js JSON-RPC stdio compute worker
// (`apps/node-worker/dist/main.js`) so repeated parahuman/proc-mesh calls avoid cold-start overhead.
type Client struct {
	repoRoot   string
	workerPath string
	nodeBin    string

	mu     sync.Mutex
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout *bufio.Scanner
	nextID atomic.Int64
}

// New creates a new lazy-started Node compute worker client rooted at repoRoot.
func New(repoRoot string) *Client {
	return &Client{
		repoRoot:   repoRoot,
		workerPath: filepath.Join(repoRoot, "apps", "node-worker", "dist", "main.js"),
		nodeBin:    "node",
	}
}

func (c *Client) ensureRunningLocked() error {
	if c.cmd != nil && c.cmd.ProcessState == nil {
		return nil
	}
	if _, err := os.Stat(c.workerPath); err != nil {
		return fmt.Errorf("node worker not built at %s (run `pnpm build` first): %w", c.workerPath, err)
	}
	cmd := exec.Command(c.nodeBin, c.workerPath)
	cmd.Dir = c.repoRoot
	cmd.Stderr = os.Stderr

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return err
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return err
	}

	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)

	c.cmd = cmd
	c.stdin = stdin
	c.stdout = sc
	return nil
}

// Call invokes a typed JSON-RPC method on the warm Node compute worker and unmarshals result into out (if non-nil).
func (c *Client) Call(ctx context.Context, method string, params map[string]any, out any) error {
	c.mu.Lock()
	defer c.mu.Unlock()

	if err := c.ensureRunningLocked(); err != nil {
		return err
	}

	id := c.nextID.Add(1)
	req := rpcRequest{ID: id, Method: method, Params: params}
	line, err := json.Marshal(req)
	if err != nil {
		return err
	}
	line = append(line, '\n')

	type callResult struct {
		resp rpcResponse
		err  error
	}
	done := make(chan callResult, 1)
	go func() {
		if _, werr := c.stdin.Write(line); werr != nil {
			done <- callResult{err: werr}
			return
		}
		if !c.stdout.Scan() {
			serr := c.stdout.Err()
			if serr == nil {
				serr = io.EOF
			}
			done <- callResult{err: serr}
			return
		}
		var resp rpcResponse
		if uerr := json.Unmarshal(c.stdout.Bytes(), &resp); uerr != nil {
			done <- callResult{err: fmt.Errorf("invalid worker response: %w", uerr)}
			return
		}
		done <- callResult{resp: resp}
	}()

	select {
	case <-ctx.Done():
		c.resetLocked()
		return ctx.Err()
	case r := <-done:
		if r.err != nil {
			c.resetLocked()
			return fmt.Errorf("node-worker %s: %w", method, r.err)
		}
		if !r.resp.OK {
			if r.resp.Error == "" {
				return errors.New("node-worker returned error")
			}
			return errors.New(r.resp.Error)
		}
		if out != nil && len(r.resp.Result) > 0 {
			if err := json.Unmarshal(r.resp.Result, out); err != nil {
				return fmt.Errorf("decode %s result: %w", method, err)
			}
		}
		return nil
	}
}

func (c *Client) resetLocked() {
	if c.stdin != nil {
		_ = c.stdin.Close()
		c.stdin = nil
	}
	if c.cmd != nil {
		if c.cmd.Process != nil {
			_ = c.cmd.Process.Kill()
		}
		_ = c.cmd.Wait()
		c.cmd = nil
	}
	c.stdout = nil
}

// Close shuts down the persistent Node worker cleanly.
func (c *Client) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cmd == nil {
		return nil
	}
	if c.stdin != nil {
		_, _ = c.stdin.Write([]byte(`{"method":"quit"}` + "\n"))
		_ = c.stdin.Close()
	}
	_ = c.cmd.Wait()
	c.cmd = nil
	c.stdin = nil
	c.stdout = nil
	return nil
}
