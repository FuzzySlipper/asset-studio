"""Build script for clean-room _bbsplat_gsplat_C CUDA / ROCm-HIP extension."""
import os
from pathlib import Path
from setuptools import find_packages, setup
import torch
from torch.utils.cpp_extension import BuildExtension, CUDAExtension

ROOT = Path(__file__).resolve().parent
CSRC = ROOT / "csrc"

is_rocm = bool(getattr(torch.version, "hip", None))

cxx_flags = ["-O3", "-std=c++20", "-Wno-sign-compare"]
if is_rocm:
    # Match tools/strix-gpu/gsplat-1.5.3-rocm-gfx1151.patch for ROCm 10.1 / torch 2.14
    nvcc_flags = ["-O3", "-std=c++20", "-U_GLIBCXX_ASSERTIONS"]
    define_macros = [("USE_ROCM", "1")]
else:
    nvcc_flags = ["-O3", "-std=c++20", "--expt-relaxed-constexpr"]
    # Keep IEEE NaN/inf semantics in our NaN/bounds guards (do NOT pass --use_fast_math)
    define_macros = []

if os.environ.get("BBSPLAT_LINEINFO", "0") == "1":
    nvcc_flags.append("-lineinfo")

ext_modules = [
    CUDAExtension(
        name="bbsplat_gsplat._C",
        sources=[
            "csrc/bindings.cpp",
            "csrc/rasterize_bbsplat_fwd.cu",
            "csrc/rasterize_bbsplat_bwd.cu",
        ],
        include_dirs=[str(CSRC)],
        define_macros=define_macros,
        extra_compile_args={
            "cxx": cxx_flags,
            "nvcc": nvcc_flags,
        },
    )
]

setup(
    name="bbsplat-gsplat",
    version="0.1.0",
    packages=find_packages(include=["bbsplat_gsplat*"]),
    ext_modules=ext_modules,
    cmdclass={"build_ext": BuildExtension.with_options(no_python_abi_suffix=False)},
)
