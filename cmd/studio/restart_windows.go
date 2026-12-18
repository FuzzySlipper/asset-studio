//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
)

// reexecSelf launches a fresh detached instance of the same executable and arguments on Windows.
func reexecSelf() error {
	exe, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve executable for restart: %w", err)
	}
	cmd := exec.Command(exe, os.Args[1:]...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.Env = os.Environ()
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("spawn restarted studio process: %w", err)
	}
	return nil
}
