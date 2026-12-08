# hosts/comfy: the bake's GPU stages as ComfyUI queue jobs

Since 2026-11-28 a bake's GPU stages on a Strix Halo (`GPU=den-m5` or `GPU=den-nimo`: `r0`, `r1`, `cams`, `rings`,
`final`, `resid`) run as jobs in that Halo's ComfyUI queue. Patch decided the switch: "bake.sh should switch to queue
nodes". ComfyUI runs one prompt at a time. A stage therefore waits for the VACE ring, BiRefNet mask or clip ahead of it, and
the next ComfyUI prompt waits for the stage. Before the switch, a stage shared the GPU with whatever ComfyUI was running.

| File | What it is |
| --- | --- |
| `splat-stages/` | the ComfyUI node package (source). `publish.sh` copies it to `git://192.168.1.9/comfy-splat-stages.git`, the repository the Halos' ComfyUI spec installs from |
| `gpu-stage.sh HOST WORK_DIR STAGE` | what bake.sh's `lab()` calls for a non-lab GPU host. It runs the staged `lab-STAGE.sh` through the queue, or over ssh |
| `splat_comfy_client.py` | submits one stage (or a train round) to a ComfyUI URL and waits for it (stdlib only) |
| `publish.sh` | publishes `splat-stages/` to the install repository |

## Routes

`gpu-stage.sh` picks the route:

- **The queue,** when `http://HOST-IP:8188/object_info/SplatBakeStage` answers. The client first queues `Splat free ComfyUI
  memory`, which unloads ComfyUI's models and drops its cache between prompts, then `Splat bake stage script` on the work
  folder. The client prints the queue position and the trainer's step lines, and then the stage's own output
  (`comfy-STAGE.log`, fetched back with the rest).
- **ssh, as before,** when no node answers (ComfyUI down or not installed), with a line on stderr. Also always for `runpod*`
  and `colab*` hosts, which have no ComfyUI, and with `VIA_COMFY=0`.
- **`VIA_COMFY=1`** means the queue or nothing: exit 10 when no node answers.

Staging, the per-Halo flock, `asset-resources run`, the fetch and bake.sh's `need` checks are the same on both routes. The
child process gets `oom_score_adj` 1000, `nice` 5 and `OMP_NUM_THREADS` 8, as the ssh route did.

**Exit codes:** the stage's own. Through the queue there are also 3 (ComfyUI refused or failed the job), 4 (interrupted from
ComfyUI's UI or API) and 5 (the job vanished: ComfyUI restarted or crashed mid-stage, which takes the stage's process with
it). Stopping the bake (SIGTERM, SIGINT or SIGHUP to the client) cancels both prompts on ComfyUI first, so a dead chain
leaves no job behind.

**The GPU lab is not on this route.** The lab is ComfyUI-only for now (Patch 2026-11-28) and keeps bake.sh's own
`gpu-lab exec` route. Its ComfyUI has the node installed (`/workspace/comfy/custom_nodes/splat-stages`, lab `config.json`).
Queueing splat stages there competes with clips for its memory, and it waits for Patch's OK.

## The nodes

| Node | Runs |
| --- | --- |
| `SplatBakeStage` "Splat bake stage script" | `bash lab-STAGE.sh` already staged in the work folder (`stage` must match `[a-z0-9_-]+`) |
| `SplatTrainRound` "Splat train round" | `train_loop_splat.py DATA OUT --steps ...` from the config's `tools_dir`, for the UI or a one-off round |
| `SplatFreeMemory` "Splat free ComfyUI memory" | sets the worker's `unload_models` and `free_memory` flags |

A prompt names only a work folder and options. The work folder must lie under a configured work root. The interpreter,
Solv3R paths, environment and niceness come from `config.json` beside the node, or else from the shipped
`config.default.json` (the Halo values). A prompt cannot choose a program. The node uses only the standard library and
ComfyUI's own modules: gsplat stays in `~/.local/state/asset-gpu/venv` (`hosts/strix-gpu/setup.sh`), so a ComfyUI torch bump
cannot break it. Progress follows the trainer's `step N` lines (from the script's `> X.log`). Cancel kills the child's process
group, with SIGTERM and then SIGKILL. `GET /splat-stages/status` reports the last line for each work folder.

## Changing the node

1. Edit `splat-stages/`, commit, then run `hosts/comfy/publish.sh`, which prints the new commit.
2. In `~/server-access/strix-halo/comfy/installs/main.lock.json`, set `git://192.168.1.9/comfy-splat-stages.git` to that
   commit. `den-comfy lock main` also does this, but it moves every other node to its latest revision as well. Commit and
   push server-access.
3. At an idle point (both Halos' queues empty, no bake chain in a GPU stage), run `~/server-access/strix-halo/provision
   den-nimo den-m5`. It restarts each Halo's ComfyUI only if its install changed.

`gpu-stage.sh` and the client run on den-agents from the repository, and need no publish.

## Measured (2026-11-28)

- **Matches a direct run.** These rounds used the prototype (asset-pipeline `tools/comfy-nodes/splat-stages/README.md`
  has the tables). A 1500-step 395-A round 0 through a den-m5 queue scored 31.012 / 30.994 dB (anchor / held-out), against
  31.011 / 30.971 for the ssh route. Both logged `step 1000 loss 0.0134` at 256 s, and both took 956 s. A creature-036
  round 0 through the GPU lab's queue was within 0.015 dB of a direct run, and two direct runs differed by 0.004 dB.
- **This route, on den-m5's main ComfyUI (spec install).** A probe stage reported `nice` 5, `oom_score_adj` 1000 and
  `OMP_NUM_THREADS` 8, and its exit code 7 came back through `lab()`. With `VIA_COMFY=0`, and with no node answering
  (a wrong port), the stage ran over ssh. A 500-step 395-A round 0 through bake.sh's `lab()` (lock, `asset-resources run`,
  queue, fetch) scored 28.912 / 29.129 dB in 672 s. The same round through the prototype trial queue scored
  28.912 / 29.128.

## Crash risk

On a Halo, the queue removes overlap: a stage no longer trains while VACE or a clip runs, and ComfyUI's models are
unloaded first. A fault in gsplat or the driver on an idle GPU is not affected; that happens the same way on either route.
On the lab, the same applies: the queue would make "ComfyUI still full when the round starts" and "a clip starts
mid-round" impossible, but it does nothing for a round that crashes an idle lab. The test that would tell those cases
apart is creature-036's full 15,000-step round 0 through the lab queue on an idle lab, and it needs Patch's OK.
