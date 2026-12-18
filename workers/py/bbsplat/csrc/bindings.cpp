#include <torch/extension.h>
#include "rasterize_bbsplat.h"

PYBIND11_MODULE(TORCH_EXTENSION_NAME, m) {
    m.def(
        "rasterize_bbsplat_fwd",
        &bbsplat::rasterize_bbsplat_fwd_tensor,
        "Forward textured-billboard rasterization kernel"
    );
    m.def(
        "rasterize_bbsplat_bwd",
        &bbsplat::rasterize_bbsplat_bwd_tensor,
        "Backward textured-billboard rasterization kernel"
    );
}
