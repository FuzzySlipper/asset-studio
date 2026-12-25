#!/usr/bin/env bash
# Create workers/py/gnm_fit/.venv for the GNM body fit and packer. The CPU build of PyTorch is enough.
# For a graphics card: GNM_TORCH_INDEX=https://download.pytorch.org/whl/cu130 workers/py/gnm_fit/setup.sh
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PYTHON="${GNM_PYTHON:-$(command -v python3.12 || command -v python3)}"

[ -d "$DIR/.venv" ] || "$PYTHON" -m venv "$DIR/.venv"
"$DIR/.venv/bin/pip" install -q --index-url "${GNM_TORCH_INDEX:-https://download.pytorch.org/whl/cpu}" torch
"$DIR/.venv/bin/pip" install -q numpy scipy pillow ai-edge-litert==2.5.0
"$DIR/.venv/bin/python" -c 'import torch, numpy, scipy, PIL, ai_edge_litert; print("GNM fit environment ready: torch", torch.__version__)'
