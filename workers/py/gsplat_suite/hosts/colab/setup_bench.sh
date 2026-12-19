#!/usr/bin/env bash
# setup_bench.sh <SSH_TARGET> [SSH_OPTS...]: build the splat benchmark GPU env on Colab L4 (24 GB) or T4 (16 GB).
# Extends hosts/runpod/setup.sh with sm_75 (T4) + sm_89 (L4) gsplat 1.5.3, lpips, torchvision, and timm (DINOv2).
# Automatically caches compiled gsplat CUDA binaries locally under $COLAB_WHEEL_CACHE (keyed by py+torch+sm ABI)
# so repeat Colab sessions restore gsplat in ~1s instead of compiling from source (~7-10 min on T4).
set -euo pipefail
if [ $# -lt 1 ]; then
    echo "usage: setup_bench.sh <SSH_TARGET> [SSH_OPTS...]" >&2
    exit 2
fi
TARGET=$1; shift
SSH_OPTS=("$@")
WHEEL_CACHE="${COLAB_WHEEL_CACHE:-$HOME/.cache/asset-studio/colab-wheels}"

# Phase 1: base venv + torch + pure-python deps, print exact ABI key for wheel caching
ABI=$(ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" 'set -e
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
python -c "import sys, torch; print(f\"cp{sys.version_info.major}{sys.version_info.minor}_torch{torch.__version__}_sm\" + \"\".join(map(str, torch.cuda.get_device_capability())))"' | tail -n 1 | tr -d '[:space:]')

CACHE_DIR="$WHEEL_CACHE/$ABI"
GSPLAT_TAR="$CACHE_DIR/gsplat_1.5.3_sitepkg.tar.gz"
GSPLAT_SO_TAR="$CACHE_DIR/cuda_ext_cache.tar.gz"
mkdir -p "$CACHE_DIR"

# Phase 2: restore cached prebuilt gsplat package (or prebuilt csrc.so) if ABI matches
if [ -f "$GSPLAT_TAR" ]; then
    echo "== restoring cached prebuilt gsplat ($ABI)..."
    scp -q -o BatchMode=yes "${SSH_OPTS[@]}" "$GSPLAT_TAR" "$TARGET:/tmp/gsplat_cache.tar.gz"
    ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" 'set -e
. /workspace/asset-gpu/venv/bin/activate
SP=$(python -c "import site; print(site.getsitepackages()[0])")
tar -xzf /tmp/gsplat_cache.tar.gz -C "$SP"
rm -f /tmp/gsplat_cache.tar.gz'
elif [ -f "$GSPLAT_SO_TAR" ]; then
    echo "== restoring cached gsplat/csrc.so ($ABI) over v1.5.3 pure-python package..."
    scp -q -o BatchMode=yes "${SSH_OPTS[@]}" "$GSPLAT_SO_TAR" "$TARGET:/tmp/gsplat_so_cache.tar.gz"
    ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" 'set -e
cd /workspace/asset-gpu
. venv/bin/activate
SP=$(python -c "import site; print(site.getsitepackages()[0])")
[ -d gsplat ] || git clone -q --depth 1 --branch v1.5.3 https://github.com/nerfstudio-project/gsplat.git
rm -rf "$SP/gsplat"
cp -a gsplat/gsplat "$SP/gsplat"
tar -xzf /tmp/gsplat_so_cache.tar.gz -C "$SP" gsplat/csrc.so
rm -f /tmp/gsplat_so_cache.tar.gz'
fi

NEED_SAVE=$(ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" 'set -e
S=/workspace/asset-gpu
cd "$S"
export PATH=/usr/local/cuda/bin:$HOME/.local/bin:$PATH CUDA_HOME=/usr/local/cuda UV_HTTP_TIMEOUT=600
. venv/bin/activate
CU=$(nvcc --version | sed -n "s/.*release \([0-9]*\)\.\([0-9]*\).*/cu\1\2/p")
case "$CU" in cu12*) CU=cu128 ;; esac
BUILT=0
if ! python -c "import torch, gsplat; import gsplat.csrc" 2>/dev/null; then
    [ -d gsplat ] || git clone -q --recursive --branch v1.5.3 https://github.com/nerfstudio-project/gsplat.git
    cd gsplat
    git checkout -q -- setup.py
    [ "$CU" = cu128 ] || sed -i "s/-std=c++17/-std=c++20/" setup.py
    CAP=$(nvidia-smi --query-gpu=compute_cap --format=csv,noheader | head -1)
    export TORCH_CUDA_ARCH_LIST="${BENCH_CUDA_ARCH_LIST:-$CAP}" MAX_JOBS=$(nproc)
    uv pip install -q --no-build-isolation .
    BUILT=1
fi
python -c "import torch, gsplat, lpips, timm; p=torch.cuda.get_device_properties(0); print(\"BENCH_ENV_OK\", torch.cuda.get_device_name(0), f\"{p.total_memory/1e9:.1f}GB\", \"torch\", torch.__version__, \"gsplat\", gsplat.__version__, \"timm\", timm.__version__)" >&2
echo "$BUILT"' | tail -n 1 | tr -d '[:space:]')

if [ "$NEED_SAVE" = "1" ] || [ ! -f "$GSPLAT_TAR" ]; then
    echo "== caching compiled gsplat -> $GSPLAT_TAR"
    ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" 'set -e
. /workspace/asset-gpu/venv/bin/activate
SP=$(python -c "import site; print(site.getsitepackages()[0])")
cd "$SP"
tar -czf /tmp/gsplat_cache.tar.gz gsplat $(ls -d gsplat-*.dist-info 2>/dev/null || true)'
    scp -q -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET:/tmp/gsplat_cache.tar.gz" "$GSPLAT_TAR"
    ssh -o BatchMode=yes "${SSH_OPTS[@]}" "$TARGET" 'rm -f /tmp/gsplat_cache.tar.gz' || true
fi
