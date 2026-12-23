#!/usr/bin/env python3
"""Border-flood-key uniform #7A7A7A grey painted 2x2 grids to clean RGBA PNGs for painted_views.py."""
import argparse
from collections import deque
from pathlib import Path
import numpy as np
from PIL import Image


def key_grid_to_rgba(src: Path, dst: Path, clay_path: Path = None):
    im = Image.open(src).convert("RGB")
    if clay_path and clay_path.exists():
        cw, ch = Image.open(clay_path).size
        if im.size != (cw, ch):
            im = im.resize((cw, ch), Image.Resampling.LANCZOS)
    arr = np.asarray(im, dtype=np.float32)
    H, W, _ = arr.shape
    bg_samples = []
    for qy in (0, H // 2):
        for qx in (0, W // 2):
            for dy in (4, H // 2 - 5):
                for dx in (4, W // 2 - 5):
                    bg_samples.append(arr[qy + dy, qx + dx])
    bg = np.median(bg_samples, axis=0)
    dist = np.linalg.norm(arr - bg[None, None, :], axis=2)

    bg_mask = np.zeros((H, W), dtype=bool)
    qh, qw = H // 2, W // 2
    for qy in (0, qh):
        for qx in (0, qw):
            y0, y1 = qy, qy + qh
            x0, x1 = qx, qx + qw
            q = deque()
            for x in range(x0, x1):
                for y in (y0, y1 - 1):
                    if dist[y, x] < 24.0 and not bg_mask[y, x]:
                        bg_mask[y, x] = True
                        q.append((y, x))
            for y in range(y0, y1):
                for x in (x0, x1 - 1):
                    if dist[y, x] < 24.0 and not bg_mask[y, x]:
                        bg_mask[y, x] = True
                        q.append((y, x))
            while q:
                cy, cx = q.popleft()
                for ny, nx in ((cy - 1, cx), (cy + 1, cx), (cy, cx - 1), (cy, cx + 1)):
                    if y0 <= ny < y1 and x0 <= nx < x1 and not bg_mask[ny, nx] and dist[ny, nx] < 20.0:
                        bg_mask[ny, nx] = True
                        q.append((ny, nx))

    alpha = np.where(bg_mask, 0, 255).astype(np.uint8)
    rgba = np.dstack([arr.astype(np.uint8), alpha])
    dst.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba, "RGBA").save(dst)
    fg_pct = 100.0 * (1.0 - bg_mask.mean())
    print(f"Keyed {src.name} -> {dst.name} ({W}x{H}, bg={bg.round(1).tolist()}, fg={fg_pct:.1f}%)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--painted-root", type=Path, required=True, help="Path to RUN/painted directory (contains clay/ and painted/)")
    ap.add_argument("pairs", nargs="+", help="grid_name=/path/to/image.jpg")
    args = ap.parse_args()
    clay_dir = args.painted_root / "clay"
    paint_dir = args.painted_root / "painted"
    for pair in args.pairs:
        grid_name, src_path = pair.split("=", 1)
        key_grid_to_rgba(Path(src_path), paint_dir / f"grid-{grid_name}.png", clay_dir / f"grid-{grid_name}.png")


if __name__ == "__main__":
    main()
