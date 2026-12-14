package main

import (
	"flag"
	"fmt"
	"io"
	"os"
	"strings"
)

func runHandoff(args []string) error {
	if len(args) == 0 {
		return runHandoffGet(nil)
	}
	sub := args[0]
	rest := args[1:]
	switch sub {
	case "get", "show":
		return runHandoffGet(rest)
	case "set", "write":
		return runHandoffSet(rest)
	case "clear":
		return runHandoffClear(rest)
	case "help", "-h", "--help":
		printHandoffUsage()
		return nil
	default:
		return fmt.Errorf("unknown handoff subcommand %q (expected get|set|clear)", sub)
	}
}

func printHandoffUsage() {
	fmt.Println(`Read or update the project's pinned Markdown handoff / focus scratchpad

Usage:
  studio handoff get   [--dir .] [--json]
  studio handoff set   [<text...>] [--dir .] [--file path] [--stdin] [--by actor] [--json]
  studio handoff clear [--dir .] [--by actor] [--json]`)
}

func runHandoffGet(args []string) error {
	fs := flag.NewFlagSet("handoff get", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	h, err := st.GetHandoff()
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(h)
	}
	if strings.TrimSpace(h.Content) == "" {
		fmt.Println("(No project handoff note set.)")
		return nil
	}
	if h.UpdatedAt != "" {
		who := ""
		if h.UpdatedBy != "" {
			who = " by " + h.UpdatedBy
		}
		fmt.Printf("--- Updated %s%s ---\n", h.UpdatedAt, who)
	}
	fmt.Print(h.Content)
	if !strings.HasSuffix(h.Content, "\n") {
		fmt.Println()
	}
	return nil
}

func runHandoffSet(args []string) error {
	fs := flag.NewFlagSet("handoff set", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	filePath := fs.String("file", "", "Read Markdown content from a file")
	fromStdin := fs.Bool("stdin", false, "Read Markdown content from stdin")
	updatedBy := fs.String("by", "", "Author / actor label")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	flagArgs, posArgs := splitFlagsAndPositionals(args, map[string]bool{
		"--dir": true, "-dir": true,
		"--file": true, "-file": true,
		"--by": true, "-by": true,
	})
	_ = fs.Parse(flagArgs)
	posArgs = append(posArgs, fs.Args()...)

	var content string
	switch {
	case strings.TrimSpace(*filePath) != "":
		raw, err := os.ReadFile(*filePath)
		if err != nil {
			return fmt.Errorf("read %s: %w", *filePath, err)
		}
		content = string(raw)
	case *fromStdin:
		raw, err := io.ReadAll(os.Stdin)
		if err != nil {
			return fmt.Errorf("read stdin: %w", err)
		}
		content = string(raw)
	case len(posArgs) > 0:
		content = strings.Join(posArgs, " ")
	default:
		return fmt.Errorf("provide handoff text, --file <path>, or --stdin")
	}

	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	h, err := st.SetHandoff(content, *updatedBy)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(h)
	}
	fmt.Printf("Updated project handoff (%d bytes)\n", len(h.Content))
	return nil
}

func runHandoffClear(args []string) error {
	fs := flag.NewFlagSet("handoff clear", flag.ExitOnError)
	projectDir := fs.String("dir", ".", "Project directory")
	updatedBy := fs.String("by", "", "Author / actor label")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	_ = fs.Parse(args)

	_, st, _, err := openProjectStoreForCLI(*projectDir)
	if err != nil {
		return err
	}
	defer func() { _ = st.Close() }()

	h, err := st.SetHandoff("", *updatedBy)
	if err != nil {
		return err
	}
	if *asJSON {
		return writeJSON(h)
	}
	fmt.Println("Cleared project handoff note.")
	return nil
}
