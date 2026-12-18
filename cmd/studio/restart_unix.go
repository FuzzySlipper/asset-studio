//go:build !windows

package main

import (
	"fmt"
	"os"
	"syscall"
)

// reexecSelf replaces the current process image in-place with a fresh instance of the same executable
// and arguments. Under systemd this preserves Main PID and exits with zero failure state.
func reexecSelf() error {
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve executable for restart: %w", err)
	}
	return syscall.Exec(exe, os.Args, os.Environ())
}
