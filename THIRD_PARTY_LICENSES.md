# Third-Party Licenses

This file consolidates third-party code, assets, and data licenses used or adapted in Asset Studio.

---

## Mesh2Motion (`mesh2motion-app`)

Portions of `packages/motion` (auto-skinning solvers, weight painting engine,
universal bone auto-mapper, swing-twist human retargeting engine, upper/lower
clip composer, octahedral skeleton helper, and GLB export cleanup services) are
adapted from [Mesh2Motion](https://github.com/Mesh2Motion/mesh2motion-app).

Optional Mesh2Motion rig skeletons and animation packs fetched via
`scripts/fetch-motion-pack.mjs` into gitignored `packages/motion-data/packs/mesh2motion/`
are distributed by Mesh2Motion under **CC0-1.0**.

```text
MIT License

Copyright (c) 2025 Scott Petrovic

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## `threejs-procedural-animals`

Adapted in:
- `packages/motion/src/authoring/creature-clip/backends/procedural-animals/` (`common.ts`, `actions.ts`, `quadruped.ts`, `species-tables.json`)
- `packages/motion/src/authoring/creature-audit.ts` (creature motion audit thresholds & metrics)
- `packages/paracritter/src/coat/coat-kit.ts` (from `src/core/build/coatKit.js`)
- `packages/paracritter/src/warp/spatial-warp.ts` (from `warp.js`)

Source: [majidmanzarpour/threejs-procedural-animals](https://github.com/majidmanzarpour/threejs-procedural-animals) (pinned upstream commit `c95ae49346aa8e140a924376cec6cf0073d99512`). Full copy also kept at `packages/motion/src/authoring/creature-clip/backends/procedural-animals/LICENSE.MIT`.

```text
MIT License

Copyright (c) 2026 Majid Manzarpour and procedural-animals contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## MeshTailor

The 121-bone MakeHuman game skeleton, weights, and twist/helper bone rules in
`packages/parahuman-data/sources/meshtailor/` (`game_skeleton.js`,
`skeleton_rules.json`, `SKELETON.md`), as well as adapted garment/rigging
helpers in `packages/parahuman/src/kernel/` (`cover.ts`, `drape.ts`,
`garments.ts`, `pattern-garments.ts`, `rules-solver.ts`), are from MeshTailor
under the **MIT License**.

---

## MakeHuman / MPFB2 System Assets (`proxymeshes`)

Low-poly proxy bodies (`male1591` and `female1605`, `.obj` topology and `.proxy`
bindings) in `packages/parahuman-data/sources/proxymeshes/` are from
`makehuman_system_assets_cc0.zip` ([MakeHuman Community](http://www.makehumancommunity.org)),
released under **CC0-1.0** in September 2020.

Copyright holders at the point of release to CC0:
- Copyright (C) 2020 Data Collection AB (`https://www.datacollection.se`)
- Copyright (C) 2020 Joel Palmius
- Copyright (C) 2020 Jonas Hauquier

Optional MPFB2 base mesh and morph targets extracted via `--mpfb` are likewise
**CC0-1.0** (not copied into this repository).

---

## `human-muscle-rig` & BodyParts3D

Used by the anatomy and character studies in
`packages/parahuman/studies/gnm-anatomy/` and
`packages/parahuman/studies/metahuman-faces/` (atlas downloaded at bake time).

- Muscle fields adapted from [human-muscle-rig](https://github.com/robin38n/human-muscle-rig) © 2026 Robin Neubauer
- Adapted from [BodyParts3D](https://dbarchive.biosciencedbc.jp/en/bodyparts3d/) © The Database Center for Life Science
- License: **[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)**

---

## `nedo-web-sim` (NeDO-Web-Sim)

Used by `packages/parahuman/src/cloth/` (and Cloth Lab) for WebGPU cloth
settlement (`nedo-web-sim` package).

- Source: [scottstts/NeDO-Web-Sim](https://github.com/scottstts/NeDO-Web-Sim)
- License: **Apache License 2.0**

---

## `gsplat` & BBSplat (`workers/py/bbsplat/`)

`workers/py/bbsplat/` is licensed under the **Apache License 2.0** (see
`workers/py/bbsplat/LICENSE`):

- Tile-based 2D ray-splat rasterization kernel structure and projective
  backward chain rule follow `gsplat` 1.5.3 2DGS (Copyright 2024 the Nerfstudio
  Team, **Apache License 2.0**).
- Textured alpha-masked planar billboard formulation follows the BBSplat method
  (David Svitov et al., **BSD 3-Clause License**).

---

## ContactPose Derived Grasp Statistics

Anatomical hand-pose reference tables and grasp curl statistics in
`packages/motion/src/authoring/grip-reference.ts` include derived tables
adapted from ContactPose (Brahmbhatt et al., ECCV 2020) under the **MIT License**.

---

## Optional External ML / Motion Tooling (`workers/py/motion_kimodo/`)

Not vendored in this repository; installed optionally on GPU hosts for generative
motion workflows (`studio motion generate`):

- **`nv-tlabs/kimodo`** code: **Apache License 2.0**
- **`Kimodo-SOMA-RP-v1`** weights: **NVIDIA Open Model License Agreement**
- **`Kimodo-SOMA-SEED-v1`** weights: **Open BONES-SEED**
- **`Meta-Llama-3-8B-Instruct`** text encoder (via LLM2Vec): **Meta Llama 3 Community License**
