#!/usr/bin/env bash
# Set up the quarantined NeDO (Neural Deformable Optimizer) ROCm runtime on den-agents (RX 9070 / gfx1201).
# Reuses the host ROCm PyTorch/Triton site-packages via a read-only .pth file without modifying it.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV="$DIR/.venv"
VENDOR="$DIR/vendor/nedo"
ROCM_SITE="${NEDO_ROCM_SITE:-/home/agent/comfyui-den-agents/.venv/lib/python3.12/site-packages}"
PY312="${NEDO_PYTHON:-/home/agent/.local/bin/python3.12}"

if [ ! -x "$PY312" ]; then
  PY312="$(command -v python3)"
fi

mkdir -p "$DIR/vendor"
if [ ! -d "$VENDOR" ]; then
  git clone --depth 1 https://github.com/zhojyu/nedo.git "$VENDOR"
fi

if [ ! -d "$VENV" ]; then
  "$PY312" -m venv "$VENV"
fi

SITE="$("$VENV/bin/python" -c 'import sysconfig; print(sysconfig.get_path("purelib"))')"
if [ -d "$ROCM_SITE" ]; then
  echo "$ROCM_SITE" > "$SITE/host_rocm_torch.pth"
fi

"$VENV/bin/pip" install -q --no-deps \
  "https://github.com/AMD-Ecosystem/warp/releases/download/v1.15.0%2Brocm10.2.0/warp_lang-1.15.0%2Brocm10.2.0-py3-none-manylinux_2_28_x86_64.whl"
"$VENV/bin/pip" install -q trimesh scipy pyyaml pillow

# Apply minimal ROCm 7.1 clang + Triton compatibility shims:
# 1. tile.h: C++11 attribute order (alignas(T) __shared__)
# 2. tile_matmul_mma.h: prefer gfx12 WMMA builtin over gfx11 when both are declared in ROCm 7.1
# 3. nedo/nn/fused.py: backend-agnostic triton.language.extra.libdevice
"$VENV/bin/python" - <<PY
from pathlib import Path

wpn = Path("$SITE") / "warp" / "native"
th = wpn / "tile.h"
if th.is_file():
    th.write_text(th.read_text().replace("__shared__ alignas(T)", "alignas(T) __shared__"))

tm = wpn / "tile_matmul_mma.h"
if tm.is_file():
    s = tm.read_text()
    s = s.replace(
        "#if __has_builtin(__builtin_amdgcn_wmma_f32_16x16x16_f16_w32)\n",
        "#if __has_builtin(__builtin_amdgcn_wmma_f32_16x16x16_f16_w32) && !__has_builtin(__builtin_amdgcn_wmma_f32_16x16x16_f16_w32_gfx12)\n",
    )
    s = s.replace(
        "#if __has_builtin(__builtin_amdgcn_wmma_f32_16x16x16_bf16_w32) && !defined(WP_NO_BFLOAT16)\n",
        "#if __has_builtin(__builtin_amdgcn_wmma_f32_16x16x16_bf16_w32) && !__has_builtin(__builtin_amdgcn_wmma_f32_16x16x16_bf16_w32_gfx12) && !defined(WP_NO_BFLOAT16)\n",
    )
    tm.write_text(s)

fused = Path("$VENDOR") / "nedo" / "nn" / "fused.py"
if fused.is_file():
    fused.write_text(
        fused.read_text().replace(
            "import triton.language.extra.cuda.libdevice as libdevice",
            "from triton.language.extra import libdevice",
        )
    )
print("NeDO ROCm environment ready:", "$VENV")
PY
