# Asset Studio Pipeline Playbooks

Stage-keyed operational notes, CLI flags, proven remote ComfyUI wirings, measured benchmarks, and chronological dev logs.

## CLI Integration

Every playbook is directly queryable and updatable from the `studio` CLI (with `--json` support):

```bash
# List all stages and available playbooks
studio pipeline describe

# Read stage metadata, kernel path, CLI flags, and full playbook
studio pipeline describe vdtm-texture
studio pipeline describe orbit-bank --json

# Append a dated dev note / benchmark result to a stage's Dev Log
studio pipeline note vdtm-texture "Wired --landmark-anchor SAM 3.1 TPS warp (-15.1% head RGB std)"
```

## Available Playbooks

### Canonical Character Splat Pipeline (Green Happy Path)
- [splat-prep.md](splat-prep.md) — **Green Path Part 1:** Approved concept fetch, A-pose (animated) vs in-pose (static/props), 4-view NB3 clay (`<= 6%` spread), Meshy 50K scaffold, 44-view L2 3D-projected NB3 paint, mandatory `#30343b` RGBA cutout gate, and 2-second local 2K body face check.
- [splat-bake.md](splat-bake.md) — **Green Path Part 2:** Selective Hybrid (`2K` PBR 50K body + `3,072×16×16` direct-trained BBSplat accents on Colab T4, zero halo) plus Route 2 (`6,144×16×16` Direct BBSplat for creatures).
- [splat-export.md](splat-export.md) — **Green Path Part 3:** Canonical 125-bone Parahuman rig transfer (`Standing-Idle`, `Walk`, `Wave`, `Jump`, `Meshy-Walk`, `Meshy-Run`) or Static/Prop 5-bone Idle + 12s procedural blinks, live `1920×1080` Chrome QA, and 3D Mark Defect 2-second local polish loop.

### Parametric, VDTM, Cloth, Motion & Sprite Playbooks
- [vdtm-texture.md](vdtm-texture.md) — Stage 3 canonical-UV baking, SAM 3.1 + Parahuman TPS landmark anchoring, face-paint transfer, layer-isolated SeeThrough airbrush, and Stage 3+ splat reconciliation.
- [orbit-bank.md](orbit-bank.md) — Stage 2 multi-view orbit turnaround (24-view 6-step H3 vs 4-view QMA), bare base-body generation, and proven Qwen 2.1 i2i ComfyUI wiring.
- [face-landmarks.md](face-landmarks.md) — Optional SAM 3.1 masks of eyes, brows, nose, mouth and ears per turnaround view (`--crop`, `--threshold`); `vdtm-texture` anchors the face with them automatically.
- [proxy-fit.md](proxy-fit.md) — Optional fit of parahuman body sliders to the turnaround's silhouettes (`--apply`, `--reg`), what the score does and does not measure, and bare-body measurements.
- [brushwork.md](brushwork.md) — Not a stage: the Paint tab in the Parahuman editor and the `paint` settings in `parahuman.json`. Brush strokes placed by rule on skin, faces, cloth, leather and metal, on any body.
- [light-copy.md](light-copy.md) — Not a stage: `studio parahuman light-copy`, a crowd version of any finished figure with its clips and moving face (`--triangles`, `--picture`).
- [skin-base.md](skin-base.md) — Optional rule-based skin: anatomy fields, rules, styles and line sets (`--seed`, `--underwear`, `--lines`, `--style`, `--lift-lines`), what is measured and what it does not do yet.
- [parahuman-proxy.md](parahuman-proxy.md) — Parahuman MPFB2 proxy export, pack-rebuild commands after slider/target changes, canonical sub-parts, and animation retargeting notes.
- [cloth-drape.md](cloth-drape.md) — Coupled multi-layer GPU cloth simulation (NeDO on RX 9070 / CUDA) and decoupled `clothQuality` body/cloth LODs.
- [wardrobe.md](wardrobe.md) — Reusable 3D wardrobe library (`studio wardrobe`), BLIP-3D generation, headless Blender remesh/decimate/Smart-UV cleanup, and automatic `parahuman.json` `"wardrobe"` fitting.
