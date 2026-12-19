package main

import (
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/FuzzySlipper/asset-studio/internal/config"
)

const defaultCrewBoardPublicBase = "https://board.dragonden.stream"

func runCrew(args []string) error {
	const usage = "usage: studio crew <info|thread|board> [--project DIR] [--feedback] [--json]"
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		fmt.Println(usage)
		fmt.Println(`
Subcommands:
  info     Print the project's linked crew scope, board, thread, feedbackThread, and web URLs (--json)
  thread   Print the linked crew-board thread ID (use --feedback to prefer feedbackThread over thread)
  board    Print the linked crew-board board slug`)
		return nil
	}
	sub := args[0]
	fs := flag.NewFlagSet("crew "+sub, flag.ExitOnError)
	projectDir := fs.String("project", ".", "Project directory")
	asJSON := fs.Bool("json", false, "Emit JSON output")
	preferFeedback := fs.Bool("feedback", false, "Prefer feedbackThread (falling back to thread)")
	flagArgs, posArgs := splitFlagsAndPositionals(args[1:], map[string]bool{"--project": true, "-project": true})
	_ = fs.Parse(flagArgs)
	if len(posArgs) > 0 && *projectDir == "." {
		*projectDir = posArgs[0]
	}

	cfg, err := config.LoadProject(*projectDir)
	if err != nil {
		return err
	}

	var crewCfg config.CrewConfig
	if cfg.ProjectManagement != nil && cfg.ProjectManagement.Crew != nil {
		crewCfg = *cfg.ProjectManagement.Crew
	}

	baseURL := strings.TrimRight(strings.TrimSpace(crewCfg.BoardURL), "/")
	if baseURL == "" {
		if envURL := strings.TrimRight(strings.TrimSpace(os.Getenv("ASSET_STUDIO_CREW_BOARD_PUBLIC_URL")), "/"); envURL != "" {
			baseURL = envURL
		} else {
			baseURL = defaultCrewBoardPublicBase
		}
	}

	board := strings.TrimSpace(crewCfg.Board)
	thread := strings.TrimSpace(crewCfg.Thread)
	feedbackThread := strings.TrimSpace(crewCfg.FeedbackThread)
	effectiveFeedback := feedbackThread
	if effectiveFeedback == "" {
		effectiveFeedback = thread
	}
	scope := strings.TrimSpace(crewCfg.Scope)

	var boardURL, threadURL, feedbackURL string
	if board != "" {
		boardURL = baseURL + "/b/" + url.PathEscape(board)
	}
	if thread != "" {
		threadURL = baseURL + "/t/" + url.PathEscape(thread)
	}
	if effectiveFeedback != "" {
		feedbackURL = baseURL + "/t/" + url.PathEscape(effectiveFeedback)
	}

	switch sub {
	case "info":
		payload := map[string]any{
			"project":                 cfg.Project,
			"title":                   cfg.Title,
			"enabled":                 crewCfg.Enabled,
			"scope":                   scope,
			"board":                   board,
			"thread":                  thread,
			"feedbackThread":          feedbackThread,
			"effectiveFeedbackThread": effectiveFeedback,
			"boardUrl":                boardURL,
			"threadUrl":               threadURL,
			"feedbackThreadUrl":       feedbackURL,
		}
		if *asJSON {
			return writeJSON(payload)
		}
		fmt.Printf("Project: %s (%s)\n", cfg.Project, cfg.Title)
		if scope != "" {
			fmt.Printf("Scope:   %s (enabled=%v)\n", scope, crewCfg.Enabled)
		}
		if board != "" {
			fmt.Printf("Board:   %s (%s)\n", board, boardURL)
		} else {
			fmt.Println("Board:   (not configured)")
		}
		if thread != "" {
			fmt.Printf("Thread:  %s (%s)\n", thread, threadURL)
		} else {
			fmt.Println("Thread:  (not configured)")
		}
		if feedbackThread != "" {
			fmt.Printf("Feedback: %s (%s)\n", feedbackThread, feedbackURL)
		}
		return nil

	case "thread":
		chosen := thread
		if *preferFeedback || chosen == "" {
			chosen = effectiveFeedback
		}
		if chosen == "" {
			return errors.New("no crew-board thread configured (set projectManagement.crew.thread or feedbackThread in asset-studio.json)")
		}
		if *asJSON {
			return writeJSON(map[string]any{
				"project":   cfg.Project,
				"board":     board,
				"thread":    chosen,
				"threadUrl": baseURL + "/t/" + url.PathEscape(chosen),
			})
		}
		fmt.Println(chosen)
		return nil

	case "board":
		if board == "" {
			return errors.New("no crew-board board configured (set projectManagement.crew.board in asset-studio.json)")
		}
		if *asJSON {
			return writeJSON(map[string]any{
				"project":  cfg.Project,
				"board":    board,
				"boardUrl": boardURL,
			})
		}
		fmt.Println(board)
		return nil

	default:
		return fmt.Errorf("unknown crew subcommand %q (%s)", sub, usage)
	}
}
