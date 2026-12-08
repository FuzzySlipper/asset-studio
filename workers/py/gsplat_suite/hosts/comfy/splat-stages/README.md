# splat-stages: splat bake GPU stages as ComfyUI queue jobs

Source: rusty-dagger `authoring/tools/people/splat/hosts/comfy/splat-stages/`. The repository
`git://192.168.1.9/comfy-splat-stages.git` holds published copies for the Strix Halos' ComfyUI
spec; edit the rusty-dagger files and run `hosts/comfy/publish.sh`.

| Node | What it runs |
|---|---|
| Splat bake stage script (`SplatBakeStage`) | `bash lab-STAGE.sh` in a work folder: the script bake.sh stages for r0, r1, cams, rings, final, resid |
| Splat train round (`SplatTrainRound`) | `train_loop_splat.py DATA OUT --steps ...` (for the UI or a one-off round) |
| Splat free ComfyUI memory (`SplatFreeMemory`) | sets the worker's `unload_models` / `free_memory` flags; queued as its own prompt before a stage |

The stage runs as a child process in the host's gsplat environment, with `oom_score_adj` 1000 and
the configured niceness, and holds the queue until it ends. Cancel kills its process group. The
work folder must lie under a configured work root, and the interpreter and tool paths come from
`config.json` beside the node, else `config.default.json` (the Strix Halo values). Progress comes
from the trainer's `step N` lines. `GET /splat-stages/status` returns the last line per work folder.
