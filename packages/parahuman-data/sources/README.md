# Parahuman pack sources

Third-party inputs the extractors in `packages/parahuman/scripts/` read. They are
kept here so the `.aspack` files can be rebuilt from this repository plus an MPFB2
checkout.

| Directory | What it is | Licence |
|---|---|---|
| `meshtailor/` | MeshTailor game skeleton: 121 bones, eight weights per vertex on the 13,380-vertex MakeHuman body (`game_skeleton.js`), and the twist and helper bone rules (`skeleton_rules.json`). `SKELETON.md` is its own documentation. | MIT (MeshTailor) |
| `proxymeshes/` | MakeHuman low-poly proxy bodies `male1591` and `female1605` (`.obj` topology and `.proxy` binding), from `makehuman_system_assets_cc0.zip`. | CC0-1.0 (MakeHuman team; see the header of each `.proxy`) |

The MPFB2 base mesh and morph targets are not copied here. Clone
`makehumancommunity/mpfb2` and pass its `src/mpfb/data` directory to the extractors
with `--mpfb` or `MPFB2_DATA_DIR`.
