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
  git -c core.fsync=none clone --depth 1 https://github.com/nv-tlabs/kimodo.git "$REPO_DIR"
fi

# Prefer reusing an existing Blackwell/CUDA system venv when available (e.g. /opt/gpu-lab-venv)
# so we don't overwrite CUDA 13.x PyTorch wheels.
BASE_PY="${KIMODO_BASE_PYTHON:-}"
if [[ -z "$BASE_PY" && -x "/opt/gpu-lab-venv/bin/python3" ]]; then
  BASE_PY="/opt/gpu-lab-venv/bin/python3"
fi

if command -v uv >/dev/null 2>&1; then
  if [[ -n "$BASE_PY" ]]; then
    uv venv --system-site-packages --python "$BASE_PY" "$VENV_DIR"
  else
    uv venv --python 3.12 "$VENV_DIR"
  fi
  uv pip install --python "$VENV_DIR/bin/python" --no-deps -e "$REPO_DIR"
  "$VENV_DIR/bin/python" - "$REPO_DIR/pyproject.toml" "$VENV_DIR/bin/python" <<'PY'
import subprocess, sys, tomllib
with open(sys.argv[1], "rb") as f:
    deps = tomllib.load(f).get("project", {}).get("dependencies", [])
filtered = [d for d in deps if not d.lower().startswith(("torch", "torchvision", "torchaudio"))]
if filtered:
    subprocess.run(["uv", "pip", "install", "--python", sys.argv[2], *filtered], check=True)
PY
else
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --upgrade pip
  "$VENV_DIR/bin/pip" install -e "$REPO_DIR"
fi

echo "OK  Kimodo environment ready at $VENV_DIR"
echo "    HF_HOME=$HF_HOME"
echo "    Note: Kimodo's text encoder requires HuggingFace access to meta-llama/Meta-Llama-3-8B-Instruct."
echo "    Test: $VENV_DIR/bin/python workers/py/motion_kimodo/run_job.py --help"
