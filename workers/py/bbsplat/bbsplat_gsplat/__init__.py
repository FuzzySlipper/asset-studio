"""Clean-room textured 2D billboards on unmodified Apache-2.0 gsplat 1.5.3.

GPU modules (rasterize, model, mcmc, train) are imported lazily so CPU-only tools
(`shell_clamp build`, `export_atlas`) run cleanly in Open3D / NumPy environments
without requiring PyTorch or CUDA/ROCm.
"""
from __future__ import annotations

SH_C0 = 0.28209479177387814


def __getattr__(name: str):
    if name in ("rasterize_billboards", "render_billboards"):
        from . import rasterize
        return getattr(rasterize, name)
    if name == "BillboardModel":
        from .model import BillboardModel
        return BillboardModel
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    "BillboardModel",
    "SH_C0",
    "rasterize_billboards",
    "render_billboards",
]
