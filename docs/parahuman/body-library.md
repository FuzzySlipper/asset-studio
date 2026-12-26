# Project body libraries

Use **Universal Editors → Body Library** in Asset Studio to choose which bodies a game can use. The shared [body catalog](../../packages/parahuman-data/sources/bodies.json) pairs 18 MetaHuman frames with Original and eight configured physiques. A project can use these 162 bodies, select a subset or save its own variations.

## Choose the bodies for one game

1. Select the game in the Studio project picker. Open **Body Library → Manage approvals**.
2. To start with an empty set, leave the filters blank and choose **Clear shown**. Filter by name, key, frame or physique. Click individual cards or **Select shown**. The checkmarks are pending changes. The counter shows the total across all filters.
3. Choose **Apply**. The **Approved** gallery, project picker, default CLI listing and batch export now use exactly that set. **Cancel** discards pending changes.
4. To remove a body, uncheck it and apply. You can restore it later in **Manage approvals**, including a custom body. A project with zero approvals stays empty.

Before the first edit, a game inherits the shared set. Its first approval change or save writes `parahuman-bodies.json` in the game root, next to `asset-studio.json` when present. **Commit this file with the game.** It records the ordered list of approved keys and the full controls of custom bodies. Newly added shared keys stay out of a saved selection. Removing a key leaves the shared catalog and other games untouched. Deleting the file also loses the custom definitions, so use the selection commands to change membership.

## Save a configured body

Pick an approved body or open **Explore all presets** to experiment with the full set. Adjust the frame, physique or tissue controls on the right. **Pin left** keeps a reference for comparison. The project labels edits as unsaved until you use **Save body**. Give the body a display name and a stable game key such as `dockhand`. **Save and approve** makes it available in this project. When editing an existing custom body, keep the key to update it or give it a new key to save a copy. Shared keys are reserved.

**Export skin GLB** downloads one approved body. The preview pose, bands and change overlay are display options. The resulting GLB has a single rest skin, UVs, a uniform material and a 342-joint bind skeleton. It carries no sliders, simulation, animation, DNA drivers or clothing. The [offline anatomy viewer](../../packages/parahuman/studies/gnm-anatomy/README.md) remains useful for standalone exploration and downloads. Project saves live in Studio.

## CLI

Run from the game root or pass `--project DIR` to any command. All commands accept `--json`. Listing and saving recipes work without a running server. The body keys combine the source frame and physique, for example `f_tal_nrw-sprinter`.

```bash
studio parahuman bodies list
studio parahuman bodies list --all
studio parahuman bodies show m_med_nrw-heavy --json
studio parahuman bodies select f_tal_nrw-sprinter m_med_nrw-heavy
studio parahuman bodies save dockhand --name "Dock hand" --from m_med_nrw-heavy \
  --set support=0.4 --set pattern=lower --set traps=0.65
studio parahuman bodies save dockhand --replace --set forearm=1.1
studio parahuman bodies remove m_med_nrw-heavy
studio parahuman bodies export --out build/bodies --json
```

This exports two bodies, `f_tal_nrw-sprinter` and `dockhand`. To start from an unedited frame use `save my-key --frame f_srt_unw`. Keys allow lowercase letters, digits, dashes and underscores, starting with a letter or digit. Run `show KEY --json` for the complete editable recipe. Each `--set` changes one control. A value of `0.65` is 65% on a tissue slider. The catalog lists numeric ranges. Use `gravity=true` or `false` and `pattern=front`, `lower`, `flanks` or `even`. The `litres` control ranges from zero to four at 1.70 m. The viewer scales that target by the cube of the stature ratio.

### Example with exactly 30 approvals

This example uses `jq` to choose the 18 original shapes and the 12 short or medium Sprinter builds. You can instead write any reviewed keys to a plain text file, one per line.

```bash
studio parahuman bodies list --all --json |
  jq -r '.bodies[] | select(.custom != true) | .key |
    select(endswith("-original") or test("_(srt|med)_.*-sprinter$"))' > chosen.txt
studio parahuman bodies select --file chosen.txt
studio parahuman bodies list --json | jq '.approved | length'
studio parahuman bodies export --out build/bodies
```

| Command | Effect on this game |
| --- | --- |
| `select KEY...` or `select --file chosen.txt` | Replace the selection in the supplied order. Duplicate keys collapse. An unknown key leaves the prior selection intact. |
| `select --none` | Explicitly approve zero bodies. |
| `add KEY...` or `remove KEY...` | Edit membership. Both also take `--file`. |
| `reset` | Select the current shared defaults. Custom configurations remain available for reapproval. |
| `save KEY --from SOURCE` | Snapshot, name and approve a new variation. Add `--replace` to edit an existing custom key. |
| `export --out DIR` | Rebuild the approved meshes and the game's index. |

## Ship the approved set

Read `build/bodies/index.json` (format `parahuman-body-library/1`) and load each `mesh` relative to it. Use `key` for saved characters and choose random bodies only from `bodies`. An empty array means no bodies are available. Re-export after editing the selection. Export to a dedicated game directory. Re-exporting there removes retired GLBs owned by the previous index and preserves unrelated files. These are full-detail LOD0 masters. Games can reduce them downstream.

The body library is independent of the general Parahuman character presets, wardrobe, and procedural archetype rolls. Existing games must use the exported index for the approval rules to govern their spawns. No game needs the authoring responses at runtime.

## Install the authoring data on a Studio host

The regular `pnpm build` and Go build include the editor and batch worker. The common recipes are tracked. Large locally extracted meshes and simulated responses stay on the Studio host in `packages/parahuman-data/.bodies/`. Install them once from the repository root with one of these commands.

```bash
# Reuse an existing full study build, including its inputs/ and cards/ folders.
./bin/studio parahuman bodies prepare --from workspace/metahuman-anatomy

# Or build from installed UE FixedCompatibility DNA and a hardware WebGPU adapter.
./bin/studio parahuman bodies prepare
```

A fresh solve uses the [local MetaHuman extractor](body-kernels.md#metahuman-base-extraction-local-ue-install) and downloads the muscle atlas on first use. Set `METAHUMAN_FIXED_DIR` if automatic discovery misses the DNA directory. The portable HTML or GLB download alone does not contain the build folder. To check availability, run `studio parahuman bodies list --json | jq .ready`. After preparation the editor and exports use the saved responses, with no live NeDO solve or running Unreal Editor.
