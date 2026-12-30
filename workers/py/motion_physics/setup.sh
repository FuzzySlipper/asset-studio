#!/usr/bin/env bash
# Idempotent setup for the Motion Foundry Step 3 Physics Lab:
#   - MuJoCo 3.x (CPU inverse-dynamics audit + closed-loop physics tracking)
#   - NVlabs/ProtoMotions (`[mujoco]`) + targeted Git LFS pull for the MuJoCo-verified
#     `anatomic_soma_bones_fsq` anatomical SOMA tracker and MJCF assets.
#
# Stores repo & venv in /mnt/den-nas-dev/gpu-lab/motion-physics on gpu-lab or
# ~/.cache/asset-studio/motion-physics locally (zero sibling-repo paths).
set -euo pipefail

DEFAULT_ROOT="${MOTION_PHYSICS_ROOT:-}"
if [[ -z "$DEFAULT_ROOT" ]]; then
  HOME_AVAIL_KB="$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2{print $4}' || echo 0)"
  if [[ "${HOME_AVAIL_KB:-0}" -lt 52428800 && -d "/mnt/den-nas-dev/gpu-lab" ]]; then
    DEFAULT_ROOT="/mnt/den-nas-dev/gpu-lab/motion-physics"
  else
    DEFAULT_ROOT="${HOME}/.cache/asset-studio/motion-physics"
  fi
fi

mkdir -p "$DEFAULT_ROOT"
REPO_DIR="$DEFAULT_ROOT/ProtoMotions"
VENV_DIR="$DEFAULT_ROOT/.venv"

# Pick Python 3.12 / 3.11 (ProtoMotions + MuJoCo wheels target <=3.12)
PY_BIN="${MOTION_PHYSICS_PYTHON:-}"
if [[ -z "$PY_BIN" ]]; then
  for cand in "${HOME}/.local/bin/python3.12" python3.12 "${HOME}/.local/bin/python3.11" python3.11 python3; do
    if command -v "$cand" >/dev/null 2>&1; then
      PY_BIN="$(command -v "$cand")"
      break
    fi
  done
fi
echo "[motion_physics] Using Python: $PY_BIN ($("$PY_BIN" --version))"
echo "[motion_physics] Root: $DEFAULT_ROOT"

if [[ ! -d "$REPO_DIR/.git" ]]; then
  echo "[motion_physics] Shallow-cloning NVlabs/ProtoMotions (LFS smudge skipped)..."
  GIT_LFS_SKIP_SMUDGE=1 git -c core.fsync=none clone --depth 1 https://github.com/NVlabs/ProtoMotions.git "$REPO_DIR"
fi

if command -v git-lfs >/dev/null 2>&1; then
  echo "[motion_physics] Pulling targeted SOMA anatomical tracker + MJCF LFS objects..."
  (
    cd "$REPO_DIR"
    git lfs pull \
      --include="data/pretrained_models/motion_tracker/anatomic_soma_bones_fsq/*,protomotions/data/assets/mjcf/*,data/soma/*,data/soma-kimodo-generated/*,data/motion_for_trackers/anatomic_soma_bones_seed_mini.pt"
  )
else
  echo "[motion_physics] WARNING: git-lfs not installed; pretrained ProtoMotions checkpoints will not be hydrated." >&2
fi

if [[ ! -x "$VENV_DIR/bin/python" ]]; then
  if command -v uv >/dev/null 2>&1; then
    uv venv --python "$PY_BIN" "$VENV_DIR"
  else
    "$PY_BIN" -m venv "$VENV_DIR"
  fi
fi

# Install CPU PyTorch unless CUDA is explicitly requested (MuJoCo tracker runs on CPU)
TORCH_INDEX_URL="${MOTION_PHYSICS_TORCH_INDEX:-https://download.pytorch.org/whl/cpu}"
if command -v uv >/dev/null 2>&1; then
  uv pip install --python "$VENV_DIR/bin/python" --index-url "$TORCH_INDEX_URL" torch
  uv pip install --python "$VENV_DIR/bin/python" "mujoco>=3.2,<4" "dm-control==1.0.37" scipy numpy typer pygltflib
  uv pip install --python "$VENV_DIR/bin/python" --no-deps -e "$REPO_DIR"
  uv pip install --python "$VENV_DIR/bin/python" "easydict>=1.10" "lightning>=2.3,<2.6" "omegaconf==2.3.0" "PyYAML>=6" "rich>=13" "tensordict==0.9.0" "termcolor>=1.1" "trimesh>=4.4" "onnxruntime>=1.17" "tensorboardX>=2.6" "scikit-image>=0.19" "matplotlib>=3.6" "rtree>=1.2,<2" "wandb==0.23.0"
else
  "$VENV_DIR/bin/pip" install -q --upgrade pip
  "$VENV_DIR/bin/pip" install -q --index-url "$TORCH_INDEX_URL" torch
  "$VENV_DIR/bin/pip" install -q "mujoco>=3.2,<4" "dm-control==1.0.37" scipy numpy typer pygltflib
  "$VENV_DIR/bin/pip" install -q --no-deps -e "$REPO_DIR"
  "$VENV_DIR/bin/pip" install -q "easydict>=1.10" "lightning>=2.3,<2.6" "omegaconf==2.3.0" "PyYAML>=6" "rich>=13" "tensordict==0.9.0" "termcolor>=1.1" "trimesh>=4.4" "onnxruntime>=1.17" "tensorboardX>=2.6" "scikit-image>=0.19" "matplotlib>=3.6" "rtree>=1.2,<2" "wandb==0.23.0"
fi

"$VENV_DIR/bin/python" -c "import mujoco, torch, protomotions; print('OK mujoco=', mujoco.__version__, 'torch=', torch.__version__)"
echo "OK  Motion Physics environment ready at $VENV_DIR"
echo "    PROTOMOTIONS_REPO=$REPO_DIR"
