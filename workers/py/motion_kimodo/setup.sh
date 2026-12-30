#!/usr/bin/env bash
# Idempotent setup for NVIDIA Kimodo (`nv-tlabs/kimodo`) on gpu-lab or Google Colab.
# Stores venv and HuggingFace caches on /mnt/den-nas-dev/gpu-lab/kimodo when available
# so local root disks stay clean.
set -euo pipefail

DEFAULT_ROOT="${KIMODO_ROOT:-}"
if [[ -z "$DEFAULT_ROOT" ]]; then
  if [[ -d "/mnt/den-nas-dev/gpu-lab" ]]; then
    DEFAULT_ROOT="/mnt/den-nas-dev/gpu-lab/kimodo"
  else
    DEFAULT_ROOT="${HOME}/.cache/asset-studio/kimodo"
  fi
fi

mkdir -p "$DEFAULT_ROOT" "$DEFAULT_ROOT/cache/hf" "$DEFAULT_ROOT/cache/torch"
export HF_HOME="$DEFAULT_ROOT/cache/hf"
export TORCH_HOME="$DEFAULT_ROOT/cache/torch"

REPO_DIR="$DEFAULT_ROOT/repo"
VENV_DIR="$DEFAULT_ROOT/.venv"

if [[ ! -d "$REPO_DIR/.git" ]]; then
  git clone --depth 1 https://github.com/nv-tlabs/kimodo.git "$REPO_DIR"
fi

if command -v uv >/dev/null 2>&1; then
  uv venv --python 3.12 "$VENV_DIR"
  uv pip install --python "$VENV_DIR/bin/python" -e "$REPO_DIR"
else
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --upgrade pip
  "$VENV_DIR/bin/pip" install -e "$REPO_DIR"
fi

echo "OK  Kimodo environment ready at $VENV_DIR"
echo "    HF_HOME=$HF_HOME"
echo "    Test: $VENV_DIR/bin/python workers/py/motion_kimodo/run_job.py --help"
