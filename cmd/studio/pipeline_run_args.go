package main

import "strings"

// splitRunArgs separates `studio pipeline run` arguments into those for the command itself and those
// for the stage. Everything after `<asset-dir> <stage-id>` is the stage's, flags included (for example
// `--landmark-anchor` or `--apply`), except `--json`, which always belongs to the command.
func splitRunArgs(args []string) (own, stage []string) {
	positionals := 0
	for _, a := range args {
		switch {
		case a == "--json" || a == "-json":
			own = append(own, a)
		case positionals < 2:
			own = append(own, a)
			if !strings.HasPrefix(a, "-") {
				positionals++
			}
		default:
			stage = append(stage, a)
		}
	}
	return own, stage
}
