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

- [vdtm-texture.md](vdtm-texture.md) — Stage 3 canonical-UV baking, SAM 3.1 + Parahuman TPS landmark anchoring, face-paint transfer, layer-isolated SeeThrough airbrush, and Stage 3+ splat reconciliation.
- [orbit-bank.md](orbit-bank.md) — Stage 2 multi-view orbit turnaround (24-view 6-step H3 vs 4-view QMA), bare base-body generation, and proven Qwen 2.1 i2i ComfyUI wiring.
- [face-landmarks.md](face-landmarks.md) — Optional SAM 3.1 masks of eyes, brows, nose, mouth and ears per turnaround view (`--crop`, `--threshold`); `vdtm-texture` anchors the face with them automatically.
- [proxy-fit.md](proxy-fit.md) — Optional fit of parahuman body sliders to the turnaround's silhouettes (`--apply`, `--reg`), what the score does and does not measure, and bare-body measurements.
- [skin-base.md](skin-base.md) — Optional rule-based skin: anatomy fields, rules, styles and line sets (`--seed`, `--underwear`, `--lines`, `--style`, `--lift-lines`), what is measured and what it does not do yet.
- [parahuman-proxy.md](parahuman-proxy.md) — Parahuman MPFB2 proxy export, pack-rebuild commands after slider/target changes, canonical sub-parts, and animation retargeting notes.
- [cloth-drape.md](cloth-drape.md) — Coupled multi-layer GPU cloth simulation (NeDO on RX 9070 / CUDA) and decoupled `clothQuality` body/cloth LODs.
- [wardrobe.md](wardrobe.md) — Reusable 3D wardrobe library (`studio wardrobe`), BLIP-3D generation, headless Blender remesh/decimate/Smart-UV cleanup, and automatic `parahuman.json` `"wardrobe"` fitting.
