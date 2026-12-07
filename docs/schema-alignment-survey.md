# Gate 2.5 — Schema Alignment Survey

**Date:** 2026-12-06  
**Scope:** Field-by-field alignment audit across `rusty-tales`, `rusty-dagger`, `rusty-wandering`, and `puppet-studio` before implementing Phase 3–4 authoring stores and pipelines (per ADR Decision D9).

## Executive Verdict

**Proceed directly with Canonical `asset-studio/1` Schemas + Pluggable Runtime Exporters.**  
Across all shared authoring domains, the existing schemas either already converge naturally or have only one repo defining them today. No high-friction rewrite is required; game-specific runtime packaging (`.rpak`, `daggerfall.art-replacements`, `species.json` Blender surgery) remains cleanly behind project configs and Exporters.

---

## Domain-by-Domain Alignment Matrix

| Asset Domain | Existing Schemas Observed | Alignment Verdict | Canonical Shape / Notes |
| :--- | :--- | :--- | :--- |
| **Style Contract** | `rusty-tales` `source/style.json` (sampling, texel density, pixelation, palette colors + ramps, lighting/bloom, ComfyUI generation params, references); `rusty-wandering` `content/style/palette.json` (`ramps`); `puppet-studio` `styles/*.json` (ComfyUI UNET/CLIP/VAE/LoRAs/prefix/suffix) | **Canonical (`asset-studio/style/1`) — Zero Friction** | `rusty-tales` `style.json` is already a clean superset of both `palette.json` and `puppet-studio/styles/*.json`. All sub-blocks (`palette`, `lighting`, `generation`, `texel_density`) are optional so palette-only or generation-only projects work as-is. |
| **Stateful Prop Prefabs** | `rusty-tales` `DefinitionTypes.Prefab.cs` (`anchor`, `offset`, `scale`, `sprite`\|`mesh`, `fx`, `light`, `sound`, `default_state`, `states[]`) | **Canonical (`asset-studio/prefab/1`) — Direct Adoption** | Adopt `rusty-tales`'s clean JSON schema directly. Game-specific interaction/expression fields (`when`, `event`, `interact`, `label`) pass through cleanly as optional metadata. |
| **Socket Attachments** | `rusty-tales` `DefinitionTypes.Attachment.cs` (`socket`, `sprite`\|`mesh`\|`vdtm`, `offset`, `rotation`, `scale`, `pivot`, `hand_pose`, `tint`, `fx`, `fx_offset`); `puppet-studio` `props/*.prop.json` | **Canonical (`asset-studio/attachment/1`) — Direct Adoption** | Standardizes sockets (`hand_r`, `hand_l`, `back`, `head`, `waist`, `offhand`, `weapon_r`, `weapon_l`) and `hand_pose` (`auto`, `fist`, `open`, `hidden`). |
| **Declarative FX** | `rusty-tales` `DefinitionTypes.Fx.cs` (`duration`, `particles[]`, `sprites[]`, `lights[]`, `decals[]`, `shader`, `sound`) | **Canonical (`asset-studio/fx/1`) — Direct Adoption** | Zero competing schemas in other repos. Supports Three.js browser approximation + pluggable Engine live-stream preview slot. |
| **Sound Banks** | `rusty-tales` `sound_bank` (clips, gain, pitch range, bus, cooldown) | **Canonical (`asset-studio/sound-bank/1`) — Direct Adoption** | Cleanly auditionable in `<as-audio-bank>`. |
| **Reviews & Spatial Annotations** | `rusty-dagger` `reviews.sqlite3` + `ledger/*-notes.json`; `rusty-wandering` `reviews.sqlite3`; `rusty-tales` `.tales/reviews/*.json` + `review-flags.json`; `puppet-studio` splat repair tickets | **Canonical SQLite + JSON Ledger Export** | Unified `(scope, asset_id)` `reviews` table (status, rating, marked, note, **content SHA-256**, `previous_rating`, aliases) + `annotations` table (`bbox_2d`, `mask_3d`, `socket_note`, `general`). Optional `studio review export-ledger` writes canonical `*-notes.json` for promotion gates. |
| **Immutable Concepts** | `rusty-dagger` `concepts.sqlite3` (`candidates`, `approvals` for `front`/`left`/`right`/`back`) | **Canonical SQLite (`concepts`)** | Direct Go port with configurable view slots (`front`, `left`, `right`, `back`, `three_quarter`, etc.) and mandatory prompt + seed + ComfyUI PNG metadata. |
| **Character Pipelines & Mannequin** | `puppet-studio` `pipeline.json`, `mannequin.json`, `rusty_human.json`; `rusty-dagger` `00-brief/npc.json` | **Canonical (`asset-studio/pipeline/2`)** | Generalizes `pipeline.json` to all asset kinds (`character-vdtm`, `character-splat`, `character-parahuman`, `prop-3d`, `art-2d-batch`, `texture-surface`) with nondestructive `adopt` from `00-brief/npc.json` and v1 `pipeline.json`. |
| **Batch 2D Study Specs** | `rusty-dagger` `specs/*.json` (`seed`, `size`, `styles`, `routes[]`, `items[]` with `uncertainty` owner-review sentinel) | **Canonical (`asset-studio/batch-spec/1`)** | Already domain-agnostic; `art_key` patterns become configurable per project. |
| **Catalog & Provenance Layout** | `rusty-wandering` `content/game/` + `*.sources.json`; `rusty-dagger` `local/art/` + `content/worldrpg/packs/`; `rusty-tales` `modules/<id>/` | **Declarative Project Config (`asset-studio.json`)** | Different folder layouts are expressed declaratively via `mounts`, `catalog.categories` glob rules, and `provenanceGlobs` — zero game-specific Go code in core. |
| **Game-Specific Recipes** | `rusty-wandering` `species.json` (Blender creature surgery) & `towns/recipes.json`; `rusty-dagger` `daggerfall.people` / RMB/RDB blocks; `rusty-tales` campaign events/maps | **Stay Project-Owned (Indexed + Plugin Tabs)** | Indexed as authoring files by the catalog and edited via thin project plugins without polluting core schemas. |

## Conclusion

No pivot to per-project schema adapters is needed for shared asset definitions. Proceeding directly into **Phase 3** with canonical `asset-studio/1` stores, `PackStore`, declarative `asset-studio.json` cataloging, universal Prefab/Attachment/FX editors, and the embedded Preact Studio UI.
