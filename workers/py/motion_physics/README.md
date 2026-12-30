# Motion Physics Worker (`workers/py/motion_physics`)

Stateless, typed-I/O compute kernels for **Motion Foundry Step 3**:

1. **`inv_dynamics.py` (`physics-audit/1`)**: Pure-CPU MuJoCo inverse-dynamics (`mj_inverse`) diagnostic locator on a Parahuman-matched 23-body humanoid MJCF (Winter 2009 segment masses, contact-disabled Newton-Euler decomposition).
   - Evaluates:
     - **Airborne root residual wrench (`%BW` / `N`)** across sustained flight phases (`>= 3` frames) to catch floating / moon-gravity / impossible mid-air turns.
     - **Grounded friction-cone excess (`%BW` / `N`)** relative to Coulomb friction $\mu$ to catch ice-skating & impossible horizontal pivots.
     - **Zero-Moment Point (ZMP) outside foot support polygon (`mm`)** to catch floating off-balance leans.
     - **Peak internal joint torques (`N·m`)** to catch impossible limb whip-snaps.
   - Station- and impact-window-aware (`--station anvil_work|chair_table|crate_2h|workbench_standing`, `--impact-times`) so seated pelvis support and hammer strikes are annotated as station-explained external loads rather than false errors.

2. **`track_physics.py` (`motion-physics/1`)**: Controlled closed-loop physics tracking with articulated finger re-composition.
   - `--mode protomotions` (primary): converts Y-up SOMA-77 / SOMA-23 clips via exact analytical `canonical_soma_poses` + `hinge_seed` into `anatomic_soma` (52 serial hinges), runs NVIDIA's MuJoCo-verified `anatomic_soma_bones_fsq` PPO/FSQ tracker inside CPU MuJoCo 3.x, transforms simulated poses back with exact machine-precision inverse to Y-up SOMA-23, and splices original Kimodo SOMA-77 articulated finger tracks back onto `LeftHand` / `RightHand`.
   - `--mode mujoco-pd` (fallback): lightweight pure-MuJoCo 3.x PD contact stabilization without pretrained weights.

## Setup

```bash
bash workers/py/motion_physics/setup.sh
```

Installs into `~/.cache/asset-studio/motion-physics/.venv` (or `/mnt/den-nas-dev/gpu-lab/motion-physics/.venv` when local free space is tight), with a targeted Git LFS pull for only `anatomic_soma_bones_fsq` (~110 MB) and SOMA MJCF XMLs.

## CLI Entry Points

```bash
# Diagnostic inverse-dynamics audit (pure CPU, ~20 ms per clip)
./bin/studio motion physics-audit clip.glb --station anvil_work --impact-times 0.45,1.25 --json

# Controlled A/B physics experiment (BEFORE vs AFTER audit-glb + physics-audit + 2x2 MP4s)
./bin/studio motion physics candidate.npz --source-bvh candidate.bvh \
  --reference-rig man.glb --station anvil_work --out tracked.glb \
  --ab-report --critique-out ./ab_videos
```
