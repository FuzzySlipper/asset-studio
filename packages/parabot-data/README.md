# `@asset-studio/parabot-data` — Modular Robot & Exoskeleton Bug Contract Data

Canonical, versioned contract data and JSON Schemas for Asset Studio's Parabot segmented rigid-shell & socket-assembled character framework (`parabot-v1`, Den `#11940` / `#11931`).

This directory contains **pure contract data, JSON Schemas, and validated worked samples** (no runtime code and no sibling-repository path dependencies). Runtime code in `@asset-studio/parabot`, `workers/py/blender/compile_sand3d_part.py`, and downstream engine consumers load these files as the single source of truth.

## Files

| File | Schema | Purpose |
|---|---|---|
| [`families.json`](./families.json) | `parabot-families/1` | Body-family definitions (`biped-bot`, `biped-bug`, `hexapod-bug`, `arachnid-bug`, `reverse-joint-mech`, `quad-walker`) mapped onto existing `@asset-studio/motion` rig profiles (`mixamo-22`, `arachnid-v1`, `avian-v1`, `quad-v1`), socket graphs, bone bindings, and pass-through bone rules. |
| [`joints.json`](./joints.json) | `parabot-joints/1` | Machine-readable specifications for all 8 two-half rigid overlapping joint hardware styles (5 robot, 3 bug/exoskeleton), enforcing 100% 1-bone rigid weight purity. |
| [`material-zones.json`](./material-zones.json) | `parabot-material-zones/1` | Canonical PBR material zones, `sand3d` material-slot naming (`zone:<name>`), vertex-color wear conventions, and starter colorway presets for robots and bugs. |
| [`schemas/parabot-part.schema.json`](./schemas/parabot-part.schema.json) | JSON Schema 2020-12 | Unified `parabot-part/1` part definition shared by `sand3d`-compiled GLBs, imported sculpted/Dust GLBs, and `@asset-studio/proc-mesh` parts. |
| [`schemas/parabot-recipe.schema.json`](./schemas/parabot-recipe.schema.json) | JSON Schema 2020-12 | Deterministic 4-stream locked RNG assembly recipe (`parabot-recipe/1`: `frame`, `parts`, `joints`, `finish`) with native per-slot L/R asymmetry. |
| [`schemas/parabot-manifest.schema.json`](./schemas/parabot-manifest.schema.json) | JSON Schema 2020-12 | Crowd-fast runtime export manifest (`parabot-manifest/1`) with `_PARABOT_PART_ID`, 64-bit `initialVisMask`, multi-bucket contiguous `slices[]`, `packed-zone-lut` consolidation, recessed stumps, `protectedBy` weakpoints, bone-local colliders & `debrisPivotLocal`, and `animation` manifest reference. |
| [`samples/`](./samples/) | `parabot-part/1`, `parabot-recipe/1`, `parabot-manifest/1` | Worked on-paper examples covering `sand3d` parts, imported GLB parts, `biped-bot` (`mixamo-22`), and `hexapod-bug` (`arachnid-v1` 3-pair). |

## Specification

Read [`docs/parabot/contract.md`](../../docs/parabot/contract.md) for the full design rationale, naming rules, rig derivation math, crowd masking protocol, and `sand3d` part-authoring contract.
