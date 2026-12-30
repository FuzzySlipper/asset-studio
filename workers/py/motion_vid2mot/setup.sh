#!/usr/bin/env bash
# Idempotent setup for GVHMR (`zju3dv/GVHMR`) video-to-motion capture on Google Colab,
# gpu-lab (RTX 5090), or local CUDA Linux workstations.
#
# Uses pure-PyTorch rotation shims in `run_job.py` when `pytorch3d` wheels are absent,
# and GVHMR's static-camera / SimpleVO paths so zero C++/CUDA extensions (DPVO/pytorch3d)
# need to be compiled.
set -euo pipefail

DEFAULT_ROOT="${VID2MOT_ROOT:-}"
if [[ -z "$DEFAULT_ROOT" ]]; then
  if [[ -d "/mnt/den-nas-dev/gpu-lab" ]]; then
    DEFAULT_ROOT="/mnt/den-nas-dev/gpu-lab/gvhmr"
  else
    DEFAULT_ROOT="${HOME}/.cache/asset-studio/gvhmr"
  fi
fi

mkdir -p "$DEFAULT_ROOT" "$DEFAULT_ROOT/cache/hf" "$DEFAULT_ROOT/cache/torch"
export HF_HOME="$DEFAULT_ROOT/cache/hf"
export TORCH_HOME="$DEFAULT_ROOT/cache/torch"

REPO_DIR="$DEFAULT_ROOT/repo"
VENV_DIR="$DEFAULT_ROOT/.venv"

if [[ ! -d "$REPO_DIR/.git" ]]; then
  git -c core.fsync=none clone --depth 1 https://github.com/zju3dv/GVHMR.git "$REPO_DIR"
fi

# Reuse existing CUDA PyTorch environment (Colab system python or gpu-lab venv) so we never
# overwrite CUDA 12.x/13.x PyTorch wheels.
BASE_PY="${VID2MOT_BASE_PYTHON:-}"
if [[ -z "$BASE_PY" && -x "/opt/gpu-lab-venv/bin/python3" ]]; then
  BASE_PY="/opt/gpu-lab-venv/bin/python3"
elif [[ -z "$BASE_PY" ]]; then
  BASE_PY="$(command -v python3)"
fi

if [[ "${VID2MOT_USE_SYSTEM_PYTHON:-0}" == "1" ]]; then
  PY_BIN="$BASE_PY"
  PIP_CMD=("$PY_BIN" -m pip)
else
  if [[ ! -x "$VENV_DIR/bin/python" ]]; then
    if command -v uv >/dev/null 2>&1; then
      uv venv --system-site-packages --python "$BASE_PY" "$VENV_DIR"
    else
      "$BASE_PY" -m venv --system-site-packages "$VENV_DIR"
    fi
  fi
  PY_BIN="$VENV_DIR/bin/python"
  if command -v uv >/dev/null 2>&1; then
    PIP_CMD=(uv pip --python "$PY_BIN")
  else
    PIP_CMD=("$PY_BIN" -m pip)
  fi
fi

echo "[vid2mot] Using python: $PY_BIN"

# Install lightweight GVHMR inference dependencies without touching torch/torchvision/pytorch3d.
DEPS=(
  "hydra-core>=1.3"
  "hydra-zen"
  "hydra_colorlog"
  "omegaconf"
  "lightning>=2.2"
  "pytorch-lightning>=2.2"
  "timm>=0.9.12"
  "einops"
  "smplx"
  "ultralytics>=8.2"
  "av"
  "ffmpeg-python"
  "imageio>=2.31"
  "imageio-ffmpeg"
  "opencv-python-headless"
  "scikit-image"
  "scipy"
  "termcolor"
  "rich"
  "joblib"
  "trimesh"
  "lapx"
  "yacs"
  "loguru"
  "huggingface_hub>=0.23"
)

if [[ "${PIP_CMD[0]}" == "uv" ]]; then
  "${PIP_CMD[@]}" install "${DEPS[@]}"
  "${PIP_CMD[@]}" install --no-deps -e "$REPO_DIR"
else
  "${PIP_CMD[@]}" install -q "${DEPS[@]}"
  "${PIP_CMD[@]}" install -q --no-deps -e "$REPO_DIR"
fi

# Download public GVHMR + SMPL-X checkpoints via HuggingFace into $REPO_DIR/inputs/checkpoints
CKPT_DIR="$REPO_DIR/inputs/checkpoints"
mkdir -p "$CKPT_DIR/gvhmr" "$CKPT_DIR/hmr2" "$CKPT_DIR/vitpose" "$CKPT_DIR/yolo" \
         "$CKPT_DIR/body_models/smplx" "$CKPT_DIR/body_models/smpl"

"$PY_BIN" - "$CKPT_DIR" <<'PY'
import os, shutil, sys
from pathlib import Path
from huggingface_hub import hf_hub_download

ckpt_dir = Path(sys.argv[1])
downloads = [
    ("camenduru/GVHMR", "gvhmr/gvhmr_siga24_release.ckpt", "gvhmr/gvhmr_siga24_release.ckpt"),
    ("camenduru/GVHMR", "hmr2/epoch=10-step=25000.ckpt", "hmr2/epoch=10-step=25000.ckpt"),
    ("camenduru/GVHMR", "vitpose/vitpose-h-multi-coco.pth", "vitpose/vitpose-h-multi-coco.pth"),
    ("camenduru/GVHMR", "yolo/yolov8x.pt", "yolo/yolov8x.pt"),
    ("camenduru/SMPLer-X", "SMPLX_NEUTRAL.npz", "body_models/smplx/SMPLX_NEUTRAL.npz"),
    ("camenduru/SMPLer-X", "SMPL_NEUTRAL.pkl", "body_models/smpl/SMPL_NEUTRAL.pkl"),
]

for repo_id, remote_file, local_rel in downloads:
    dst = ckpt_dir / local_rel
    if dst.is_file() and dst.stat().st_size > 1024:
        print(f"  [ok] {local_rel} ({dst.stat().st_size // (1024*1024)} MB)")
        continue
    print(f"  [dl] {repo_id}:{remote_file} -> {dst}")
    src = hf_hub_download(repo_id=repo_id, filename=remote_file)
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    try:
        os.symlink(src, dst)
    except OSError:
        shutil.copy2(src, dst)
    print(f"  [ok] {local_rel}")
PY

echo "OK  GVHMR environment ready at $DEFAULT_ROOT"
echo "    REPO_DIR=$REPO_DIR"
echo "    PYTHON=$PY_BIN"
