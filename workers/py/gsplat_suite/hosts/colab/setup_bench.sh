#!/usr/bin/env bash
# setup_bench.sh <SSH_TARGET> [SSH_OPTS...]: build the splat benchmark GPU env on Colab L4 (24 GB) or T4 (16 GB).
# Extends hosts/runpod/setup.sh with sm_75 (T4) + sm_89 (L4) gsplat 1.5.3, lpips, torchvision, and timm (DINOv2).
set -euo pipefail
if [ $# -lt 1 ]; then
    echo "usage: setup_bench.sh <SSH_TARGET> [SSH_OPTS...]" >&2
    exit 2
fi
TARGET=$1; shift
SSH_OPTS=("$@")

ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" 'set -e
S=/workspace/asset-gpu
mkdir -p "$S/work" "$S/bench"
cd "$S"
export PATH=/usr/local/cuda/bin:$PATH CUDA_HOME=/usr/local/cuda
command -v uv >/dev/null || curl -LsSf https://astral.sh/uv/install.sh | sh
export PATH=$HOME/.local/bin:$PATH UV_HTTP_TIMEOUT=600 UV_CONCURRENT_DOWNLOADS=4
[ -d venv ] || uv venv -q -p 3.12 venv
. venv/bin/activate
CU=$(nvcc --version | sed -n "s/.*release \([0-9]*\)\.\([0-9]*\).*/cu\1\2/p")
case "$CU" in cu12*) CU=cu128 ;; esac
if ! python -c "import torch" 2>/dev/null; then
    uv pip install -q --index-url "https://download.pytorch.org/whl/$CU" torch torchvision
else
    python -c "import torchvision" 2>/dev/null || uv pip install -q --index-url "https://download.pytorch.org/whl/$CU" torchvision
fi
uv pip install -q numpy scipy pillow trimesh ninja setuptools wheel jaxtyping rich lpips timm
if ! python -c "import gsplat" 2>/dev/null; then
    [ -d gsplat ] || git clone -q --recursive --branch v1.5.3 https://github.com/nerfstudio-project/gsplat.git
    cd gsplat
    git checkout -q -- setup.py
    [ "$CU" = cu128 ] || sed -i "s/-std=c++17/-std=c++20/" setup.py
    CAP=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | head -1)
    export TORCH_CUDA_ARCH_LIST="${BENCH_CUDA_ARCH_LIST:-$CAP}" MAX_JOBS=$(nproc)
    uv pip install -q --no-build-isolation .
fi
python -c "import torch, gsplat, lpips, timm; p=torch.cuda.get_device_properties(0); print(\"BENCH_ENV_OK\", torch.cuda.get_device_name(0), f\"{p.total_memory/1e9:.1f}GB\", \"torch\", torch.__version__, \"gsplat\", gsplat.__version__, \"timm\", timm.__version__)"'
