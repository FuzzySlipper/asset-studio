#!/usr/bin/env python3
"""Stateless compute kernel for Nano Banana 3 Clay-Grid orbit bank generation.

Subcommands:
  render: renders calibrated 1024x1024 studio grey clay views & ground-truth masks from
          `orbit/vdtm/proxy.glb` + `orbit/guide/guide.json` and packs them into 2048x2048 2x2 grids.
  split:  splits painted 2x2 RGBA grids returned by `gemini-api image`, measures per-view alpha IoU,
          centroid shift, and height ratio vs exact clay masks, and writes `orbit/bank_nb3_clay/`.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
from PIL import Image

import orbit_guide

# Canonical 2x2 grid angle batches matching guide.json frames (72 frames = 5 deg steps):
#   Grid 0 (Cardinal):  0°, 90°, 180°, 270°
#   Grid 1 (Diagonal):  45°, 135°, 225°, 315°
#   Grid 2 (Optional):  20°, 110°, 200°, 290° (when --views 12)
GRID_SPECS = [
    ("cardinal", [(0, 0), (18, 90), (36, 180), (54, 270)]),
    ("diagonal", [(9, 45), (27, 135), (45, 225), (63, 315)]),
    ("inbetween", [(4, 20), (22, 110), (40, 200), (58, 290)]),
]


def resolve_camera_for_yaw(cams_by_frame: dict[int, dict], target_frame: int, target_yaw: float) -> tuple[int, dict]:
    if target_frame in cams_by_frame:
        return target_frame, cams_by_frame[target_frame]
    # Fallback: closest camera by angular distance
    best_f, best_c, best_d = None, None, 1e9
    for fid, cam in cams_by_frame.items():
        y = float(cam.get("yaw_deg", 0.0))
        d = abs(((y - target_yaw + 180.0) % 360.0) - 180.0)
        if d < best_d:
            best_f, best_c, best_d = fid, cam, d
    assert best_c is not None and best_f is not None
    return best_f, best_c


def cmd_render(args: argparse.Namespace) -> None:
    asset_dir = Path(args.asset_dir).resolve()
    out_dir = Path(args.out_dir).resolve()
    clay_dir = out_dir / "clay"
    clay_dir.mkdir(parents=True, exist_ok=True)

    guide_path = asset_dir / "orbit" / "guide" / "guide.json"
    proxy_path = asset_dir / "orbit" / "vdtm" / "proxy.glb"
    if not guide_path.is_file():
        raise FileNotFoundError(f"missing {guide_path} (run orbit-guide first)")
    if not proxy_path.is_file():
        raise FileNotFoundError(f"missing {proxy_path} (run parahuman-proxy first)")

    guide = json.loads(guide_path.read_text(encoding="utf-8"))
    cams_by_frame = {int(c["frame"]): c for c in guide["cameras"]}
    z_min, z_max = float(guide["z_min"]), float(guide["z_max"])

    mesh = orbit_guide.load_glb_full(proxy_path)
    pos, norm, idx = mesh["positions"], mesh["normals"], mesh["indices"]
    clay_col = np.full((len(pos), 3), 0.78, dtype=np.float32)

    n_grids = 3 if args.views >= 12 else 2
    tile_sz = int(args.tile_size)
    grid_infos = []

    for gi in range(n_grids):
        gname, pairs = GRID_SPECS[gi]
        grid_img = Image.new("RGB", (tile_sz * 2, tile_sz * 2), (128, 128, 128))
        coords = [(0, 0), (tile_sz, 0), (0, tile_sz), (tile_sz, tile_sz)]
        tiles_meta = []
        for (req_frame, req_yaw), (ox, oy) in zip(pairs, coords):
            fid, cam = resolve_camera_for_yaw(cams_by_frame, req_frame, float(req_yaw))
            yaw = float(cam.get("yaw_deg", req_yaw))
            rgb, _, d16 = orbit_guide.rasterize_ortho(
                pos, norm, clay_col, idx, cam, tile_sz, z_min, z_max, bg_rgb=(128, 128, 128)
            )
            mask = (d16 > 0).astype(np.uint8) * 255
            mask_path = clay_dir / f"mask_g{gi}_f{fid:03d}.png"
            Image.fromarray(mask, "L").save(mask_path)
            grid_img.paste(Image.fromarray(rgb, "RGB"), (ox, oy))
            tiles_meta.append({
                "frame": fid,
                "yaw_deg": yaw,
                "ox": ox,
                "oy": oy,
                "mask": str(mask_path),
                "fg_pct": round(float((mask > 0).mean() * 100.0), 2),
            })
        grid_path = clay_dir / f"grid_{gi}_{gname}.png"
        grid_img.save(grid_path)
        grid_infos.append({
            "index": gi,
            "name": gname,
            "path": str(grid_path),
            "tiles": tiles_meta,
        })

    plan = {"tile_size": tile_sz, "views": n_grids * 4, "grids": grid_infos}
    (clay_dir / "plan.json").write_text(json.dumps(plan, indent=2), encoding="utf-8")
    print(json.dumps(plan))


def cmd_split(args: argparse.Namespace) -> None:
    out_dir = Path(args.out_dir).resolve()
    clay_dir = out_dir / "clay"
    views_dir = out_dir / "views"
    views_dir.mkdir(parents=True, exist_ok=True)

    plan = json.loads((clay_dir / "plan.json").read_text(encoding="utf-8"))
    tile_sz = int(plan["tile_size"])
    painted_paths = [Path(p.strip()).resolve() for p in args.grids.split(",") if p.strip()]
    if len(painted_paths) != len(plan["grids"]):
        raise ValueError(f"expected {len(plan['grids'])} painted grids, got {len(painted_paths)}")

    # Collect all tiles, then sort by yaw_deg for canonical turntable order
    entries = []
    for ginfo, ppath in zip(plan["grids"], painted_paths):
        im = Image.open(ppath).convert("RGBA")
        if im.size != (tile_sz * 2, tile_sz * 2):
            im = im.resize((tile_sz * 2, tile_sz * 2), Image.Resampling.LANCZOS)
        for t in ginfo["tiles"]:
            ox, oy = int(t["ox"]), int(t["oy"])
            tile = im.crop((ox, oy, ox + tile_sz, oy + tile_sz))
            pa = np.array(tile)[:, :, 3] > 128
            gt = np.array(Image.open(t["mask"])) > 128
            iou = float((pa & gt).sum() / max(1, (pa | gt).sum()))
            py, px = np.where(pa)
            gy, gx = np.where(gt)
            dx = float(px.mean() - gx.mean()) if len(px) and len(gx) else 0.0
            dy = float(py.mean() - gy.mean()) if len(py) and len(gy) else 0.0
            h_ratio = float((py.max() - py.min()) / max(1, gy.max() - gy.min())) if len(py) and len(gy) else 0.0
            entries.append({
                "frame": int(t["frame"]),
                "yaw_deg": float(t["yaw_deg"]),
                "tile": tile,
                "iou": round(iou, 4),
                "dx_px": round(dx, 2),
                "dy_px": round(dy, 2),
                "h_ratio": round(h_ratio, 4),
            })

    entries.sort(key=lambda e: e["yaw_deg"])
    manifest_views = []
    stats = []
    preview_tiles = []
    for vi, e in enumerate(entries):
        vrel = f"views/v_{vi:03d}.png"
        e["tile"].save(out_dir / vrel)
        manifest_views.append({
            "frame": e["frame"],
            "yaw_deg": e["yaw_deg"],
            "file": vrel,
        })
        stats.append({
            "view": vrel,
            "frame": e["frame"],
            "yaw_deg": e["yaw_deg"],
            "iou": e["iou"],
            "dx_px": e["dx_px"],
            "dy_px": e["dy_px"],
            "h_ratio": e["h_ratio"],
        })
        # Contact sheet tile on dark grey
        bg = Image.new("RGBA", (256, 256), (48, 52, 60, 255))
        sm = e["tile"].resize((256, 256), Image.Resampling.LANCZOS)
        preview_tiles.append(Image.alpha_composite(bg, sm).convert("RGB"))

    # Write clean 4-column contact sheet
    cols = 4
    rows = (len(preview_tiles) + cols - 1) // cols
    sheet = Image.new("RGB", (cols * 256, rows * 256), (24, 26, 32))
    for i, pt in enumerate(preview_tiles):
        r, c = divmod(i, cols)
        sheet.paste(pt, (c * 256, r * 256))
    sheet.save(out_dir / "contact_sheet.png")

    stride = max(1, round(72 / max(1, len(manifest_views))))
    manifest = {
        "schema": "asset-studio/orbit-bank/1",
        "generator": "gemini-nano-banana-3-clay-2x2",
        "stride": stride,
        "views": manifest_views,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    min_iou = min((s["iou"] for s in stats), default=0.0)
    mean_iou = round(sum(s["iou"] for s in stats) / max(1, len(stats)), 4)
    res = {
        "ok": True,
        "views": len(manifest_views),
        "bank_dir": str(out_dir),
        "min_iou": min_iou,
        "mean_iou": mean_iou,
        "per_view": stats,
    }
    print(json.dumps(res))


def main() -> None:
    p = argparse.ArgumentParser(description="Nano Banana 3 2x2 clay-grid renderer and splitter")
    sub = p.add_subparsers(dest="cmd", required=True)

    pr = sub.add_parser("render")
    pr.add_argument("--asset-dir", required=True)
    pr.add_argument("--out-dir", required=True)
    pr.add_argument("--views", type=int, default=8, choices=(8, 12))
    pr.add_argument("--tile-size", type=int, default=1024)

    ps = sub.add_parser("split")
    ps.add_argument("--out-dir", required=True)
    ps.add_argument("--grids", required=True, help="Comma-separated painted 2x2 grid PNGs in grid index order")

    args = p.parse_args()
    if args.cmd == "render":
        cmd_render(args)
    else:
        cmd_split(args)


if __name__ == "__main__":
    main()
