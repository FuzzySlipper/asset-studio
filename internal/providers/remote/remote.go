package remote

import (
	"context"
	"fmt"
	"os/exec"
	"strings"
)

// Runner executes remote commands and rsync transfers over SSH, wrapping host-level
// `asset-resources` locking when present on PATH.
type Runner struct {
	Host             string
	UseAssetResources bool
}

// NewRunner returns a Runner targeting an SSH host alias (e.g. "gpu-lab", "den-m5", "den-nimo").
func NewRunner(host string) *Runner {
	return &Runner{
		Host:             host,
		UseAssetResources: true,
	}
}

// HasAssetResources reports whether the host-level `asset-resources` CLI is available on PATH.
func HasAssetResources() bool {
	_, err := exec.LookPath("asset-resources")
	return err == nil
}

// BuildSSHCommand builds an ssh command slice (optionally wrapped with `asset-resources run`).
func (r *Runner) BuildSSHCommand(remoteCmd string) []string {
	base := []string{"ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", r.Host, remoteCmd}
	if r.UseAssetResources && r.Host != "" && r.Host != "local" {
		if ar, err := exec.LookPath("asset-resources"); err == nil {
			return append([]string{ar, "run", "--host", r.Host, "--"}, base...)
		}
	}
	return base
}

// Exec runs remoteCmd on r.Host and returns combined output.
func (r *Runner) Exec(ctx context.Context, remoteCmd string) (string, error) {
	args := r.BuildSSHCommand(remoteCmd)
	cmd := exec.CommandContext(ctx, args[0], args[1:]...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("ssh %s failed: %w\n%s", r.Host, err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

// SyncTo pushes a local directory or file to remotePath via rsync -az.
func (r *Runner) SyncTo(ctx context.Context, localPath, remotePath string) error {
	cmd := exec.CommandContext(ctx, "rsync", "-az", "--mkpath", localPath, fmt.Sprintf("%s:%s", r.Host, remotePath))
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("rsync push to %s:%s failed: %w\n%s", r.Host, remotePath, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// SyncFrom pulls remotePath to localPath via rsync -az.
func (r *Runner) SyncFrom(ctx context.Context, remotePath, localPath string) error {
	cmd := exec.CommandContext(ctx, "rsync", "-az", fmt.Sprintf("%s:%s", r.Host, remotePath), localPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("rsync pull from %s:%s failed: %w\n%s", r.Host, remotePath, err, strings.TrimSpace(string(out)))
	}
	return nil
}
