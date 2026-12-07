"""Stateless UV texture dilation & border inpainting kernel (scipy.ndimage).

Fills uncovered UV atlas gutter texels cleanly using exact Euclidean distance transform
(`scipy.ndimage.distance_transform_edt`) so baked textures never bleed dark seams across mipmaps.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt


def dilate_atlas_rgba(rgba: np.ndarray, max_radius: int = 32) -> tuple[np.ndarray, float]:
    """Fill transparent gutter pixels with nearest opaque texel color within max_radius."""
    alpha = rgba[:, :, 3]
    valid = alpha > 16
    coverage = float(valid.mean()) if valid.size else 0.0
    if not np.any(valid) or np.all(valid):
        return rgba.copy(), coverage

    dist, indices = distance_transform_edt(~valid, return_indices=True)
    out = rgba.copy()
    fill_mask = (~valid) & (dist <= float(max_radius))
    ny, nx = indices[0][fill_mask], indices[1][fill_mask]
    out[fill_mask, :3] = rgba[ny, nx, :3]
    out[fill_mask, 3] = 255
    return out, coverage


def main() -> None:
    p = argparse.ArgumentParser(description="Stateless scipy UV texture border dilation kernel")
    p.add_argument("--in", dest="in_path", help="Input RGBA UV atlas PNG")
    p.add_argument("--out", dest="out_path", help="Output dilated PNG")
    p.add_argument("--asset-dir", help="Optional asset dir (uses orbit/vdtm/baked_raw.png -> baked.png)")
    p.add_argument("--radius", type=int, default=32)
    args = p.parse_args()

    asset_dir = Path(args.asset_dir) if args.asset_dir else Path(".")
    in_path = Path(args.in_path) if args.in_path else asset_dir / "orbit" / "vdtm" / "baked_raw.png"
    out_path = Path(args.out_path) if args.out_path else asset_dir / "orbit" / "vdtm" / "baked.png"

    img = Image.open(in_path).convert("RGBA")
    arr = np.asarray(img, dtype=np.uint8)
    dilated, coverage = dilate_atlas_rgba(arr, max_radius=args.radius)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(dilated, mode="RGBA").save(out_path)
    print(json.dumps({"in": str(in_path), "out": str(out_path), "coverage": round(coverage, 4)}))


if __name__ == "__main__":
    main()
