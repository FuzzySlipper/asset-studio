# Migrating existing image generation into `studio imggen`

This is the guide for agents converting a project's existing image-gen setup (ComfyUI graphs, prompt recipes,
`runs.jsonl` / `*.graph.json` / `sources.json` provenance, LoRA datasets and training logs) into Asset Studio's
Image Gen registry. Everything here is CLI (`studio imggen ...`, every command takes `--json`); the web UI under
**🪄 Image Gen** only views what you record.

Read sections 1–3 before touching anything, then follow the checklist in section 4.

---

## 1. The model in one page

| Concept | What it is | Where it lives |
| --- | --- | --- |
| **Workflow** | One named, reusable recipe: a ComfyUI graph (or an external-tool prompt spec) plus its prompt template. *A clear name that stays the same entry forever.* | `<imggen.dir>/workflows/<id>/workflow.json` (git-tracked) |
| **Version** | An immutable revision of a workflow (`v1`, `v2`, …). Changing a LoRA weight, swapping a model, adding a stage or rewording the style prompt is a **new version of the same workflow**, never a new workflow. | `workflows/<id>/versions/vN.json` + `vN.api.json` (+ `vN.ui.json`) |
| **Prompt template** | The prompt split into **generic** sections (house style, stance, art direction – the parts reused for every image) and **variable** sections with `{{slots}}` (the per-image brief). | inside each version |
| **Link / example** | "This image was made by `<id>@vN` (seed, vars, prompt)". Catalog assets, concept candidates, review-batch items and loose example files can all be linked. | project SQLite (`stores.sqlite`, gitignored) |
| **Run** | One observable generation (host, prompt id, seeds, outputs, timing, error). | project SQLite |
| **Dataset** | Versioned LoRA training set: folder of image + same-name `.txt` captions, trigger token, caption rules, holdout prompts. | `<imggen.dir>/training/datasets/<id>/` |
| **Training model** | A LoRA family with training runs (segments/checkpoints), eval verdicts and the promoted checkpoint. | `<imggen.dir>/training/models/<id>/` |
| **Hub** | A central library every project can use. A project entry can be promoted into it and keep its ID, links and history (section 7). | `~/.local/share/asset-studio/imggen-hub` by default |

`<imggen.dir>` defaults to `source/imggen`. Repos that keep tracked tooling under `authoring/` should set
`"imggen": {"dir": "authoring/imggen"}` in `asset-studio.json` (section 4, step 0).

**Rule of thumb:** if two files differ only by being an older/newer attempt at the *same* deliverable
(`front-template.graph.json` vs `front-template.graph1.json`, `rrink_zimage_v4` vs `v5` recipes, `spec.txt` vs
`spec-2.txt`), they are versions of one workflow. If they produce *different deliverables* (front painting vs back
painting vs item icon vs tileable floor), they are different workflows.

---

## 2. Mapping what you have today

| You have | Becomes |
| --- | --- |
| A ComfyUI **API** graph JSON (`{"<node>": {"class_type": …, "inputs": …}}`), e.g. `front-template.graph.json`, `tools/**/workflows/*.json`, `*.graph.json` sidecars | `--api-graph` of a workflow version |
| A ComfyUI **UI** workflow (has `"nodes": [...]`, `"links"`; what you drag into ComfyUI), e.g. `ui-workflows/*.json` | `--ui-graph` (kept for humans; **not executable** by the CLI – it needs the API graph). If you only have the UI graph, export the API format from ComfyUI ("Save (API)") or generate one image and use `--from-png`. |
| A ComfyUI output PNG | `--from-png` (extracts API graph, UI graph, prompt and negative from the PNG's metadata) |
| Python that assembles a prompt from parts (`STYLE + brief + stance + ART`) | A `--prompt-template` file: fixed parts → `generic` sections, per-item parts → `variable` sections with `{{slots}}` (section 3) |
| Python that builds a graph in code (e.g. `generate.py` `zimage()`/`qwen_edit()`) | Run it once with `--print`/dry-run, or capture the graph it submits, and save that JSON as the API graph. One workflow per distinct graph shape (`zimage-base`, `zimage-base --seamless`, `qwen-edit` are separate workflows). |
| `specs/*.json` / `templates/*.json` with `task`, `styles{}`, `collection_rules`, `presentation` | One workflow; `task`/`collection_rules`/`presentation` → generic sections; style choice → an `enum` variable, or one workflow per style if they use different graphs/LoRAs |
| Hand-written prompt specs for an external model (GPT image etc.), e.g. `concept/spec.txt` | `--engine external` workflow, no graph. Shared STYLE / SETTING / PROHIBITIONS blocks → generic sections; the per-creature description → a variable section |
| Prose recipes in a README ("LoRA X @ 0.60, never ≥ 0.80 on int8") | `--notes` on the version (shown in the UI and `workflow show`) |
| `runs.jsonl` lines (image, model, lora, prompt, seed, …) | `imggen link <wf@vN> <image> --seed … --var …` per image (and optionally `imggen runs record`) |
| `*.sources.json` entries naming images + prompts | Same: link the listed images to the matching workflow version |
| A dataset folder of `png + txt` captions | `imggen dataset create --dir … --trigger …` |
| `train.py --record *.jsonl` training logs | `imggen training import-jsonl <model> --jsonl …` |
| A review/blind-test result on a checkpoint ("v5-3000 rejected 0/10") | `imggen training link-eval … --verdict … --note …` |

### Repo-specific notes

- **rusty-dagger** – `authoring/tools/people/concept/`: `front.py` + `front-template.graph.json` is
  `rd-character-front` v1 (worked example in section 3, verified to reproduce `front.py`'s prompt byte-for-byte).
  The `rusty-concept-rd-2stage-*` UI workflows and the README's RD-LoRA recipes are later versions of the same
  workflow if they produce the same front painting; `back_ph3.py` / turnaround scripts are separate workflows.
  `specs/{effects,items}/templates/*.json` → one workflow per template. Pose-lock PNGs
  (`sprite-anchored-wip/pose-lock/*.png`) are workflow **assets** (section 5).
- **rusty-riders** – `authoring/tools/textures/`: each `generate.py --model` route is its own workflow
  (e.g. `rr-floor-zimage-seamless`); the house LoRA lineage v1→v5 is a `training model` (`rrink-zimage`) with the
  review tables from `style-and-judging.md` attached as evals; the Moebius house prompt is the generic section.
  `authoring/assets/textures/lora/ink-toon*` are dataset versions.
- **rusty-wandering** – creature concepts were made with an external model: `--engine external` workflows whose
  generic sections are the shared STYLE / SETTING / PROHIBITIONS text and whose variable section is the creature
  design. `content/*.sources.json` tells you which concept image came from which spec. Training data lives in
  `asset-pipeline/training/wandering-livingworlds-r1/` (dataset + `train_*.jsonl`).
- **asset-pipeline** – `tools/lora-training/generate.py` models → one workflow per model route you actually use;
  `training/rusty-dagger-style-v*` are dataset versions; `training/rd_style_v1_*_train.jsonl` and
  `wandering-livingworlds-r1/train_*.jsonl` import directly. Shared/cross-project recipes belong in the **hub**
  (section 7) rather than any one project.

---

## 3. Writing the prompt template

A prompt template is JSON passed with `--prompt-template file.json` (it replaces the simple
`--style-prompt` / `--subject-template` / `--var` flags, which only cover one style + one subject section).

```json
{
  "joiner": " ",
  "sections": [
    {"id": "style",  "label": "Style line",        "role": "generic",  "text": "Painting style of …"},
    {"id": "brief",  "label": "Costume brief",     "role": "variable", "text": "{{brief}}."},
    {"id": "stance", "label": "Turnaround stance", "role": "generic",  "text": "… {{Possessive}} arms hang … {{pronoun}} is the only person …"}
  ],
  "negativePrompt": "",
  "variables": [
    {"name": "brief",      "type": "string", "required": true, "example": "A medieval townswoman …"},
    {"name": "pronoun",    "type": "enum", "options": ["He", "She"], "required": true},
    {"name": "possessive", "type": "enum", "options": ["his", "her"], "required": true},
    {"name": "Possessive", "type": "enum", "options": ["His", "Her"], "required": true}
  ],
  "targets": [{"nodeId": "text", "input": "text"}]
}
```

Rules:

- **generic vs variable**: anything identical for every image is `generic`. Anything that changes per image is a
  `{{slot}}`, and the section containing it should be `variable`. A generic section may still contain a slot (like
  the pronoun in the stance above); `role` is a label for humans – interpolation happens everywhere.
- **No logic in templates.** Slots are plain substitution and names are case-sensitive. If your script derives
  values (`his`/`her` from `He`/`She`, capitalisation), declare each derived form as its own variable and have
  the caller pass all of them.
- **`joiner`** is placed between non-empty sections. There is one joiner per template; put paragraph breaks
  (`\n\n`) inside a section's text when a script uses different separators in different places.
- **`targets`** say which ComfyUI node input receives the prompt (`nodeId` is the key in the API graph).
  Omit `targets` and the CLI auto-detects the positive (and negative) text inputs feeding each sampler.
  For **multi-stage graphs** where each stage has its own prompt node, give each target a `sectionIds` list:
  `[{"nodeId": "6", "input": "prompt", "sectionIds": ["trigger","brief","stance","style"]},
    {"nodeId": "18", "input": "text", "sectionIds": ["trigger","brief","style"]}]`.
  Add `"isNegative": true` for a target that should receive `negativePrompt`.
- Seeds, width/height, steps, cfg and denoise are bound automatically from the graph's samplers and latent nodes;
  `--seed` on `render`/`run` sets every sampler's seed.

**Always verify** a migrated template reproduces the old prompt before linking images to it:

```bash
studio imggen workflow render rd-character-front --var "brief=…" --var pronoun=She \
  --var possessive=her --var Possessive=Her --seed 1 --json > /tmp/render.json
# compare the target node's text with what the old script produced (e.g. front.py ID --print), e.g.:
python3 -c "import json;print(json.load(open('/tmp/render.json'))['apiGraph']['text']['inputs']['text'])" | diff - old_prompt.txt
```

---

## 4. Migration checklist

Run commands from the project repo root (or pass `--project DIR`). Use the `studio` on `PATH`; if a flag in this
doc is rejected, the installed binary is older than the repo – ask Patch to reinstall, or use
`../asset-studio/bin/studio` after `go build -o bin/studio ./cmd/studio` in asset-studio.

**0. Project setup.**
- The project needs an `asset-studio.json` so the CLI and the Studio Hub server agree on where SQLite lives
  (links and runs written by the CLI go to `stores.sqlite`). Without one, the CLI defaults to
  `.asset-studio/studio.sqlite3` in the repo. Minimal file:
  ```json
  {
    "schema": "asset-studio/1",
    "project": "rusty-riders",
    "title": "Rusty Riders",
    "stores": {"sqlite": "local/authoring/asset-studio/studio.sqlite3", "conceptImages": "local/authoring/asset-studio/concept-images"},
    "imggen": {"dir": "authoring/imggen", "examplesDir": "local/authoring/asset-studio/imggen-examples",
               "hosts": [{"id": "gpu-lab", "url": "http://192.168.1.20:8188", "role": "inference"},
                         {"id": "den-nimo", "url": "http://192.168.1.23:8188", "role": "both"},
                         {"id": "den-m5", "url": "http://192.168.1.24:8188", "role": "both"}]}
  }
  ```
  Keep `stores.*` and `imggen.examplesDir` in a gitignored location; `imggen.dir` is meant to be tracked.
  rusty-dagger already has an `asset-studio.json` – just add the `imggen` block.
- For the project to appear in the web UI it must be listed in the Hub's `~/.config/asset-studio/hub.json`.
  That file is Patch's: ask rather than edit it.

**1. Inventory.** List every graph, prompt script, spec, sidecar and training folder. Group them into
deliverables (→ workflows) and, within each, order the attempts oldest → newest (→ versions). Write the plan down
(workflow ids, which files are v1/v2/…, which images belong to which version) before creating anything; versions
are immutable and numbered in creation order, so create them chronologically.

**2. Name workflows.** Lowercase slug `^[a-z0-9][a-z0-9-_]{0,63}$`, prefixed by project where it helps
(`rd-character-front`, `rr-floor-zimage-seamless`, `rw-creature-turnaround`). Check the hub first
(`studio imggen hub list`) – if an equivalent shared recipe already exists, reference it (section 7) instead of
duplicating it.

**3. Create v1, then add versions in order.**
```bash
studio imggen workflow create rd-character-front \
  --name "Character Concept Front" --category character-concept --tag characters \
  --api-graph authoring/tools/people/concept/front-template.graph.json \
  --prompt-template /tmp/rd-front.pt.json \
  --label "New B (Brom/Elmore/RetroInk)" \
  --changelog "Imported from authoring/tools/people/concept/front.py (2026-11-20 recipe)" \
  --notes "LoRAs Brom 0.35 + Elmore 0.45 + RetroInk 0.45; 832x1216, 8 steps, cfg 1"

studio imggen workflow update rd-character-front \
  --api-graph authoring/tools/people/concept/rd-2stage.api.json \
  --prompt-template /tmp/rd-front-v2.pt.json \
  --label "Dual RD 2-stage" --changelog "Custom rd_gouache LoRAs on Qwen 2.1 (0.55) -> Krea 2 (0.60)"
```
`update` inherits anything you don't pass (graph, template, notes, assets) from the active version. Version
`createdAt` is the import time, so put the original date in `--changelog`. External-tool workflows:
`--engine external` and no graph. Inspect with `workflow show <id>[@vN]` and compare versions with
`workflow diff <id> 1 2` (LoRA/model/sampler/prompt-section deltas).

**4. Verify each version renders** the prompt the old tooling produced (section 3).

**5. Link existing images to the version that made them.**
```bash
studio imggen link rd-character-front@v1 local/art/generated/studies/people-concept/456/front-s1.png \
  --seed 1 --var "brief=…" --var pronoun=She --featured --note "approved front for 456"
```
- Seeds and prompts are read from ComfyUI PNG metadata automatically when present; pass `--seed`/`--var` from
  `runs.jsonl` / `sources.json` / `*.graph.json` sidecars when they are not.
- Files inside a project mount are linked as catalog assets in place; files elsewhere are copied into
  `imggen.examplesDir`. Use `--asset-id <catalog id>` to link to a specific catalog record.
- `studio imggen scan --apply` links every catalog PNG that carries an Asset Studio tag or whose embedded ComfyUI
  graph structurally matches a registered version (prompt/seed/filename differences are ignored, LoRA strengths
  and models are not). Run it after registering versions to pick up matches you missed.
- Link the approved/representative images and a spread from each version, not necessarily every throwaway –
  the gallery is for finding out what a version produces. Use `--featured` for the best ones.

**6. Training.**
```bash
studio imggen dataset create rd-style --name "Rusty Dagger house style" --trigger rd_gouache \
  --dir ../asset-pipeline/training/dataset_ready_v1 \
  --caption-instruction-file caption_instruction.txt --banned-terms "gouache,brushwork,oil painting"
studio imggen dataset validate rd-style            # missing captions / trigger / banned words
studio imggen dataset update rd-style --dir … --changelog "v2: culled 40 off-model images"

studio imggen training create rd-style-krea2 --name "RD style (Krea 2)" --family rd-style \
  --base-model krea2-raw --trigger rd_gouache
studio imggen training import-jsonl rd-style-krea2 --jsonl ../asset-pipeline/training/rd_style_v1_krea2_train.jsonl \
  --dataset rd-style@v1 --run-id 2026-11-30-r1
studio imggen training link-eval rd-style-krea2 2026-11-30-r1 --step 2000 --verdict winner \
  --review-batch <batch id> --note "best brushwork / pose freedom"
studio imggen training promote rd-style-krea2 2026-11-30-r1 --step 2000 \
  --published-name rusty-dagger-style-v1-krea2.safetensors \
  --strength-min 0.55 --strength-max 0.65 --strength-default 0.60 \
  --gotchas "never >= 0.80 on krea2_turbo_fp8_scaled" --synced-hosts nas,gpu-lab,den-nimo,den-m5
```
Datasets outside the repo can be referenced by absolute or relative path; relative paths resolve from the project
root. Workflows whose LoRA filename matches a model's promoted/saved checkpoint are shown as "used by" on that
model automatically.

**7. Wire the old tooling to the registry (optional but preferred).** Either replace the script's generation
with `studio imggen run <id>[@vN] --var … --seeds 1-4 --host gpu-lab --out-dir … --link`, or keep the script and
record what it did with `studio imggen runs record --workflow <id>@vN --prompt-id … --outputs a.png,b.png`.
`run` stamps every output PNG with an `asset_studio` tag (workflow, version, vars, run id), so the images identify
their workflow wherever they are copied later.

**8. Done when:** `studio imggen workflow list` shows every deliverable with the right active version,
`workflow render` reproduces the old prompts, `studio imggen examples <id>` shows the expected images per version,
`dataset validate` is clean (or its issues are known), and the old scripts' README points at the workflow ids.
Don't delete the old scripts/graphs in the same change; leave that to a follow-up once Patch has looked.

---

## 5. Workflow assets (pose maps, masks, reference images)

Static images a graph loads (DWPose skeletons, slate backgrounds, regen masks, style references) belong to the
workflow: copy them to `<imggen.dir>/workflows/<id>/assets/` and reference them from the version's
`graph.auxiliaryAssets` (name, `path: "assets/…"`, role, nodeId, input). `studio imggen run` uploads them to
ComfyUI before queueing, and the web UI serves them. The `LoadImage` node in the API graph should use the same
file name.

---

## 6. Things not to do

- Don't create `my-workflow-v2` as a new workflow – use `workflow update`.
- Don't hand-edit `versions/vN*.json` after creation; `contentHash` and links assume they are immutable. Publish a
  new version instead.
- Don't put per-image text in generic sections, or house style in variables.
- Don't submit training runs from these commands – they only record. Ask Patch before using a GPU host for
  training (the existing `train.py` rules still apply).
- Don't link images to the active version by default – link them to the version that actually produced them.

---

## 7. Project vs hub data

Every project has its own registry; the hub is one central library any project can use.

```bash
studio imggen hub info                         # resolved hub dir, which project entries are hub-backed
studio imggen hub list                         # hub entries + which projects use them
studio imggen hub promote <id> [--kind workflow|dataset|model] [--as hub-id] [--dry-run]
studio imggen hub promote --all [--copy-data] [--dry-run]   # move the whole project setup into the hub
studio imggen hub use <hub-id> [--as local-id] [--pin N]    # reference a hub entry from this project
studio imggen workflow pin <id> <N|0>          # project-level pin (0 = follow hub active version)
studio imggen hub detach <id>                  # turn a reference back into an independent project copy
studio imggen run hub:<hub-id>@vN …            # hub:<id> works wherever a workflow id is expected
```

- **Promote** copies every version (numbers unchanged) and assets into the hub and replaces the project entry with
  a small tracked reference file under the **same id**, so links, runs, PNG tags and galleries recorded in the
  project keep working. New versions published through the reference go to the hub. The project directory loses
  its copies of the version/graph/asset files (they are in git history; `hub detach` restores them).
- Datasets: by default the hub copy points at the project folder's absolute path; `--copy-data` copies the images
  and captions into the hub so the hub stands alone.
- Hub location: `--hub-dir` > `$ASSET_STUDIO_IMGGEN_HUB` > `imggen.hubDir` in `asset-studio.json` >
  `~/.local/share/asset-studio/imggen-hub`.
- Migrate into the project first, then promote what is genuinely shared. Promoting is easy; there is no need to
  decide up front.

---

## 8. Quick reference

```bash
studio imggen workflow list|show|create|update|diff|render|export|pin
studio imggen run <id>[@vN] --var k=v --seeds 1-4 --host <id> --out-dir DIR [--link] [--featured]
studio imggen link <id>[@vN] <file…> [--seed N] [--var k=v] [--asset-id ID] [--featured] [--note …]
studio imggen scan [--apply]
studio imggen examples <id>[@vN] [--featured]
studio imggen runs list|record
studio imggen hosts [--workflow <id>@vN]       # read-only: reachability, queue, missing LoRAs
studio imggen dataset list|show|create|update|validate
studio imggen training list|show|create|import-jsonl|link-eval|promote
studio imggen hub info|list|show|promote|use|detach
```
Add `--json` to any command for machine-readable output, and `--help` to any subcommand for its flags.
