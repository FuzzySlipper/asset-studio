# `@asset-studio/paracritter-data` — Creature Rig Contract Data

Canonical, versioned rig contract data for Asset Studio's Paracritter creature framework (`creature-v1`, Den `#11905` / `#11829`).

This directory contains **pure contract data and JSON schemas** (no runtime code and no sibling-repository path dependencies). Runtime code in `@asset-studio/motion` and `@asset-studio/paracritter` loads these files as the single source of truth for rig profiles, adapters, creature audits, clip generators, ragdolls, and tack slots.

## Files

| File | Schema | Purpose |
|---|---|---|
| [`rig-contract.json`](./rig-contract.json) | `paracritter-rig-contract/1` | Canonical axes, units, bone local frame, naming rules, canonical slots, declared-length chains, optional joints, foot-style dual-IK profiles, landmark tack/rider anchors, and universal ragdoll slot table. |
| [`families.json`](./families.json) | `paracritter-families/1` | Versioned body-plan family profiles (`quad-v1`, `avian-v1`, `flyer-v1`, `serpent-v1`, `arachnid-v1`, `tripod-v1`, `polypod-v1`). |
| [`bone-maps.json`](./bone-maps.json) | `paracritter-bone-maps/1` | Machine-readable convention mappings (plus axis transforms, chain-resampling rules, and explicit unmapped lists) for all five surveyed conventions (`rusty-wandering`, `asset-pipeline-anymove`, `rusty-dagger-horse`, `mesh2motion`, `threejs-procedural-animals`). |
| [`schemas/creature-manifest.schema.json`](./schemas/creature-manifest.schema.json) | JSON Schema 2020-12 | Formal schema for `paracritter-manifest/1`, a backwards-compatible superset of Rusty Engine / `rusty-wandering`'s `CreatureManifest`. |
| [`examples/`](./examples/) | `paracritter-manifest/1` | Worked on-paper species contract examples: digitigrade wolf, unguligrade horse (with hoof bone & full tack/rider anchors), plantigrade bear, and winged quadruped dragon. |

## Specification

Read [`docs/paracritter/rig-contract.md`](../../docs/paracritter/rig-contract.md) for the full 5-convention anatomical survey, architectural decisions, mapping tables, and unmapped-bone disclosures.
