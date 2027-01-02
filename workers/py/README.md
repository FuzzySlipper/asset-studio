# Quarantined Python Compute Kernels (`workers/py/`)

This directory contains **only** stateless, typed-I/O compute kernels for ML/DCC ecosystems that have no native Go or TypeScript equivalent:

- `workers/py/blender/` — 4 minimal headless `blender -b -P` scripts (`remesh.py`, `rig_scaffold.py`, `uv_bake.py`, `render_orbit.py`).
- `workers/py/vdtm_math/` — Sparse `scipy` Laplacian skinning, cloth chains, and 6-axis UV texture bake kernels.
- `workers/py/fp_arms/` — Cuts, dresses, paints and fits Parahuman bodies into first-person arms (`studio motion arms`).
- `workers/py/gsplat/` — PyTorch/`gsplat`/Solv3R bound 3DGS training, distillation, checks, and the 15 special-handling splat rig/geometry repair scripts.

## Quarantine Rules

1. **Zero orchestration or servers**: No HTTP servers, CMS backends, ComfyUI/Meshy HTTP wrappers, or CLI dispatchers live here — those are native Go in `internal/` and `cmd/studio`.
2. **Zero sibling-repo dependencies**: Every script imports only standard library, installed scientific packages (`numpy`, `scipy`, `torch`, `gsplat`, `bpy`), or sibling modules in its own directory (`Path(__file__).resolve().parent`).
3. **Stateless invocation**: Go (`internal/jobs` + `internal/pipelines`) owns job scheduling, SSE log streaming, host locking (`asset-resources`), and `pipeline.json` updates.
