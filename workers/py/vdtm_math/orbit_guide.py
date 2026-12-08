"""Stateless orthographic orbit guide & 16-bit rest-depth rasterizer (numpy + PIL).

Reads a Y-up, +Z-facing GLB (`orbit/vdtm/proxy.glb`) and renders calibrated orthographic
turntable frames using the exact camera basis of `crates/rvdtm/src/renderer.rs`:
  - `shaded/f_NNN.png`: clean lit clay/vertex-color turntable on neutral grey (#808080)
  - `depth/f_NNN.png`:  8-bit depth control frames (white near, black far, black bg) for H3 Fun ControlNet
  - `depth16/d_NNN.png`: 16-bit Luma16 rest-depth PNGs encoded over `[z_min, z_max]` (0 = bg) for `.rvdtm`
  - `guide.json`: exact camera calibration matching `RvdtmView`
  - `guide_depth.mp4`, `guide_shaded.mp4`, `contact_sheet.png`
"""
from __future__ import annotations

import argparse
import json
import math
import shutil
import struct
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image


def load_glb_full(path: Path) -> dict[str, np.ndarray]:
    """Load POSITION, NORMAL, COLOR_0 (optional), and indices from the first triangle primitive of a GLB."""
    raw = path.read_bytes()
    if len(raw) < 20 or raw[:4] != b"glTF":
        raise ValueError(f"Not a valid GLB file: {path}")
    json_len = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    bin_off = 20 + json_len
    bin_chunk = b""
    if bin_off + 8 <= len(raw):
        bin_len = struct.unpack_from("<I", raw, bin_off)[0]
        bin_chunk = raw[bin_off + 8 : bin_off + 8 + bin_len]

    comp_map = {
        5120: np.int8,
        5121: np.uint8,
        5122: np.int16,
        5123: np.uint16,
        5125: np.uint32,
        5126: np.float32,
    }
    type_dims = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}

    def read_acc(idx: int) -> np.ndarray:
        acc = doc["accessors"][idx]
        bv = doc["bufferViews"][acc["bufferView"]]
        offset = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
        count = acc["count"]
        dt = np.dtype(comp_map[acc["componentType"]])
        dims = type_dims[acc["type"]]
        stride = bv.get("byteStride", 0)
        elem_bytes = dt.itemsize * dims
        if stride and stride != elem_bytes:
            out = np.empty((count, dims), dtype=dt)
            for i in range(count):
                o = offset + i * stride
                out[i] = np.frombuffer(bin_chunk, dtype=dt, count=dims, offset=o)
            return out if dims > 1 else out[:, 0]
        arr = np.frombuffer(bin_chunk, dtype=dt, count=count * dims, offset=offset).copy()
        return arr.reshape((count, dims)) if dims > 1 else arr

    prim = doc["meshes"][0]["primitives"][0]
    attrs = prim["attributes"]
    pos = read_acc(attrs["POSITION"]).astype(np.float32)
    if "indices" in prim:
        idx = read_acc(prim["indices"]).astype(np.int32).reshape(-1, 3)
    else:
        idx = np.arange(len(pos), dtype=np.int32).reshape(-1, 3)

    if "NORMAL" in attrs:
        norm = read_acc(attrs["NORMAL"]).astype(np.float32)
    else:
        norm = compute_vertex_normals(pos, idx)

    if "COLOR_0" in attrs:
        col = read_acc(attrs["COLOR_0"]).astype(np.float32)
        if col.max() > 1.5:
            col = col / 255.0
        col = col[:, :3]
    else:
        col = np.full((len(pos), 3), 0.72, dtype=np.float32)

    uvs = read_acc(attrs["TEXCOORD_0"]).astype(np.float32) if "TEXCOORD_0" in attrs else None

    return {"positions": pos, "normals": norm, "colors": col, "indices": idx, "uvs": uvs}


def compute_vertex_normals(pos: np.ndarray, idx: np.ndarray) -> np.ndarray:
    v0, v1, v2 = pos[idx[:, 0]], pos[idx[:, 1]], pos[idx[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    n = np.zeros_like(pos, dtype=np.float32)
    np.add.at(n, idx[:, 0], fn)
    np.add.at(n, idx[:, 1], fn)
    np.add.at(n, idx[:, 2], fn)
    ln = np.linalg.norm(n, axis=1, keepdims=True)
    return n / np.maximum(ln, 1e-8)


def make_ortho_camera(target: np.ndarray, ortho_scale: float, yaw_deg: float, pitch_deg: float, dist: float = 5.0) -> dict[str, Any]:
    """Exact match to `crates/rvdtm/src/renderer.rs::CameraParams::basis_and_proj`."""
    az = math.radians(yaw_deg)
    el = math.radians(pitch_deg)
    v_to_cam = np.array([math.sin(az) * math.cos(el), math.sin(el), math.cos(az) * math.cos(el)], dtype=np.float64)
    v_to_cam /= max(float(np.linalg.norm(v_to_cam)), 1e-12)
    right = np.cross(np.array([0.0, 1.0, 0.0]), v_to_cam)
    right /= max(float(np.linalg.norm(right)), 1e-12)
    up = np.cross(v_to_cam, right)
    up /= max(float(np.linalg.norm(up)), 1e-12)
    loc = target + dist * v_to_cam
    return {
        "yaw_deg": float(yaw_deg),
        "pitch_deg": float(pitch_deg),
        "target": target.tolist(),
        "location": loc.tolist(),
        "right": right.tolist(),
        "up": up.tolist(),
        "v_to_cam": v_to_cam.tolist(),
        "ortho_scale": float(ortho_scale),
    }


def rasterize_ortho(
    pos: np.ndarray,
    norm: np.ndarray,
    col: np.ndarray,
    idx: np.ndarray,
    cam: dict[str, Any],
    size: int,
    z_min: float,
    z_max: float,
    bg_rgb: tuple[int, int, int] = (128, 128, 128),
    highlight_backfaces: bool = False,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Fast scanline-tiled software orthographic rasterizer returning (shaded_rgb_u8, depth_u8, depth_u16)."""
    target = np.asarray(cam["target"], dtype=np.float32)
    loc = np.asarray(cam["location"], dtype=np.float32)
    right = np.asarray(cam["right"], dtype=np.float32)
    up = np.asarray(cam["up"], dtype=np.float32)
    v_to_cam = np.asarray(cam["v_to_cam"], dtype=np.float32)
    ortho = float(cam["ortho_scale"])

    # Project vertices identically to vdtm.wgsl:
    # u_full = (dot(p, right) - dot(loc, right)) / ortho + 0.5
    # v_full = 0.5 - (dot(p, up) - dot(loc, up)) / ortho
    # z_proj = dot(p, v_to_cam) - dot(target, v_to_cam)
    u = ((pos @ right) - float(loc @ right)) / ortho + 0.5
    v = 0.5 - ((pos @ up) - float(loc @ up)) / ortho
    z = (pos @ v_to_cam) - float(target @ v_to_cam)

    px = u * size - 0.5
    py = v * size - 0.5

    # Simple studio 3-point lighting in camera frame (key upper-left-front, fill right, subtle rim)
    key_dir = 0.55 * v_to_cam + 0.55 * up - 0.35 * right
    key_dir /= max(float(np.linalg.norm(key_dir)), 1e-8)
    fill_dir = 0.45 * v_to_cam + 0.15 * up + 0.65 * right
    fill_dir /= max(float(np.linalg.norm(fill_dir)), 1e-8)

    n_dot_key = np.clip(np.abs(norm @ key_dir), 0.0, 1.0)
    n_dot_fill = np.clip(np.abs(norm @ fill_dir), 0.0, 1.0)
    n_dot_cam = np.clip(np.abs(norm @ v_to_cam), 0.0, 1.0)
    lit = 0.28 + 0.56 * n_dot_key + 0.20 * n_dot_fill + 0.08 * (1.0 - n_dot_cam)
    v_rgb = np.clip(col * lit[:, None], 0.0, 1.0)

    # Triangle arrays
    i0, i1, i2 = idx[:, 0], idx[:, 1], idx[:, 2]
    x0, y0, z0 = px[i0], py[i0], z[i0]
    x1, y1, z1 = px[i1], py[i1], z[i1]
    x2, y2, z2 = px[i2], py[i2], z[i2]

    # Signed area in screen space (render double-sided so thin open cloth/hair is solid in guide & depth)
    area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
    valid = np.abs(area) > 1e-4

    face_n = np.cross(pos[i1] - pos[i0], pos[i2] - pos[i0])
    is_backface = ((face_n @ v_to_cam) < -1e-7)[valid]

    x0, y0, z0 = x0[valid], y0[valid], z0[valid]
    x1, y1, z1 = x1[valid], y1[valid], z1[valid]
    x2, y2, z2 = x2[valid], y2[valid], z2[valid]
    c0, c1, c2 = v_rgb[i0[valid]].copy(), v_rgb[i1[valid]].copy(), v_rgb[i2[valid]].copy()
    if highlight_backfaces and np.any(is_backface):
        # Flag any inverted-winding / back-facing triangles in bright neon yellow for Stage 1 audit
        c0[is_backface] = (1.0, 0.92, 0.0)
        c1[is_backface] = (1.0, 0.92, 0.0)
        c2[is_backface] = (1.0, 0.92, 0.0)
    inv_area = 1.0 / area[valid]

    # Bounding boxes clipped to image
    min_x = np.maximum(0, np.floor(np.minimum(np.minimum(x0, x1), x2)).astype(np.int32))
    max_x = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(x0, x1), x2)).astype(np.int32))
    min_y = np.maximum(0, np.floor(np.minimum(np.minimum(y0, y1), y2)).astype(np.int32))
    max_y = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(y0, y1), y2)).astype(np.int32))

    in_img = (min_x <= max_x) & (min_y <= max_y)
    tris = np.nonzero(in_img)[0]

    zbuf = np.full((size, size), -1e9, dtype=np.float32)
    cbuf = np.empty((size, size, 3), dtype=np.float32)
    cbuf[:, :, 0] = bg_rgb[0] / 255.0
    cbuf[:, :, 1] = bg_rgb[1] / 255.0
    cbuf[:, :, 2] = bg_rgb[2] / 255.0

    # Sort back-to-front by centroid depth so vectorized pixel scatters resolve mostly in order,
    # while checking zbuf per triangle bbox for exactness.
    for t in tris:
        mx0, mx1 = int(min_x[t]), int(max_x[t])
        my0, my1 = int(min_y[t]), int(max_y[t])
        xs = np.arange(mx0, mx1 + 1, dtype=np.float32)[None, :]
        ys = np.arange(my0, my1 + 1, dtype=np.float32)[:, None]

        ia = inv_area[t]
        w0 = ((x1[t] - xs) * (y2[t] - ys) - (y1[t] - ys) * (x2[t] - xs)) * ia
        w1 = ((x2[t] - xs) * (y0[t] - ys) - (y2[t] - ys) * (x0[t] - xs)) * ia
        w2 = 1.0 - w0 - w1

        inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
        if not np.any(inside):
            continue

        zt = w0 * z0[t] + w1 * z1[t] + w2 * z2[t]
        sub_z = zbuf[my0 : my1 + 1, mx0 : mx1 + 1]
        upd = inside & (zt > sub_z)
        if not np.any(upd):
            continue

        sub_z[upd] = zt[upd]
        sub_c = cbuf[my0 : my1 + 1, mx0 : mx1 + 1]
        w0u, w1u, w2u = w0[upd, None], w1[upd, None], w2[upd, None]
        sub_c[upd] = w0u * c0[t] + w1u * c1[t] + w2u * c2[t]

    hit = zbuf > -1e8
    z_span = max(z_max - z_min, 1e-4)
    z_norm = np.clip((zbuf - z_min) / z_span, 0.0, 1.0)

    depth_u16 = np.zeros((size, size), dtype=np.uint16)
    depth_u16[hit] = np.clip(np.rint(z_norm[hit] * 65535.0), 1, 65535).astype(np.uint16)

    # ControlNet depth map: bright near, darker far (mapped to [64..255] inside silhouette, 0 background)
    depth_u8 = np.zeros((size, size), dtype=np.uint8)
    if np.any(hit):
        d_lo = float(np.percentile(zbuf[hit], 2))
        d_hi = float(np.percentile(zbuf[hit], 98))
        d_span = max(d_hi - d_lo, 0.15)
        dn = np.clip((zbuf[hit] - d_lo) / d_span, 0.0, 1.0)
        depth_u8[hit] = np.clip(np.rint(72.0 + 183.0 * dn), 72, 255).astype(np.uint8)

    shaded_u8 = np.clip(np.rint(cbuf * 255.0), 0, 255).astype(np.uint8)
    return shaded_u8, depth_u8, depth_u16


def encode_mp4(frame_pattern: str, out_mp4: Path, fps: int = 24) -> bool:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return False
    cmd = [
        ffmpeg,
        "-y",
        "-loglevel",
        "error",
        "-framerate",
        str(fps),
        "-i",
        frame_pattern,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "14",
        str(out_mp4),
    ]
    res = subprocess.run(cmd, check=False)
    return res.returncode == 0


def build_contact_sheet(paths: list[Path], out_path: Path, thumb: int = 256, cols: int = 8) -> None:
    if not paths:
        return
    rows = math.ceil(len(paths) / cols)
    sheet = Image.new("RGB", (cols * thumb, rows * thumb), (24, 24, 28))
    for i, p in enumerate(paths):
        im = Image.open(p).convert("RGB").resize((thumb, thumb), Image.Resampling.LANCZOS)
        sheet.paste(im, ((i % cols) * thumb, (i // cols) * thumb))
    sheet.save(out_path)


def parse_bg_rgb(raw: str | None) -> tuple[int, int, int]:
    if not raw:
        return (128, 128, 128)
    s = raw.strip().lower()
    named = {
        "grey": (128, 128, 128),
        "gray": (128, 128, 128),
        "magenta": (255, 0, 255),
        "green": (0, 255, 0),
        "black": (0, 0, 0),
        "white": (255, 255, 255),
    }
    if s in named:
        return named[s]
    if "," in s:
        parts = [p.strip() for p in s.split(",")]
        if len(parts) == 3:
            try:
                return (max(0, min(255, int(parts[0]))), max(0, min(255, int(parts[1]))), max(0, min(255, int(parts[2]))))
            except ValueError:
                pass
    s = s.lstrip("#")
    if len(s) == 6:
        try:
            return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))
        except ValueError:
            pass
    return (128, 128, 128)


def main() -> None:
    ap = argparse.ArgumentParser(description="Stateless calibrated orthographic orbit guide & depth16 renderer")
    ap.add_argument("--asset-dir", required=True, help="Character asset directory")
    ap.add_argument("--mesh", help="Optional override path to proxy.glb")
    ap.add_argument("--frames", type=int, default=73, help="Number of frames across 0..360 deg (73 = 5 deg/step loop)")
    ap.add_argument("--size", type=int, default=512, help="Render width/height in pixels")
    ap.add_argument("--pitch-deg", type=float, default=8.0, help="Camera elevation pitch in degrees")
    ap.add_argument("--yaw-offset", type=float, default=0.0, help="Starting yaw offset in degrees (e.g. npc.json view_yaw)")
    ap.add_argument("--ortho-pad", type=float, default=1.10, help="Orthographic framing margin")
    ap.add_argument("--fill-frac", type=float, default=0.0, help="Optional target height fill fraction (e.g. 0.8724 for 1675/1920)")
    ap.add_argument("--bg", default="", help="Backdrop colour name or #rrggbb (e.g. magenta, #ff00ff)")
    ap.add_argument("--dagger-guide", action="store_true", help="Write shaded.mp4 & depth.mp4 into 02-guide/wip/orbit-guide/<size>/")
    ap.add_argument("--depth16-stride", type=int, default=3, help="Save 16-bit depth every N frames (3 -> 24 views from 73)")
    ap.add_argument("--reuse-cameras", action="store_true", help="Re-render with the cameras, size and depth range of the existing guide.json instead of re-framing from the mesh (keeps an existing turnaround registered after the proxy changes)")
    args = ap.parse_args()

    asset_dir = Path(args.asset_dir).resolve()
    mesh_path = Path(args.mesh) if args.mesh else asset_dir / "orbit" / "vdtm" / "proxy.glb"
    guide_dir = (asset_dir / "02-guide" / "wip" / "orbit-guide" / str(args.size)) if args.dagger_guide else (asset_dir / "orbit" / "guide")
    shaded_dir = guide_dir / "shaded"
    depth_dir = guide_dir / "depth"
    depth16_dir = guide_dir / "depth16"
    for d in (shaded_dir, depth_dir, depth16_dir):
        d.mkdir(parents=True, exist_ok=True)

    bg_rgb = parse_bg_rgb(args.bg)
    mesh = load_glb_full(mesh_path)
    pos, norm, col, idx = mesh["positions"], mesh["normals"], mesh["colors"], mesh["indices"]

    mins = pos.min(axis=0)
    maxs = pos.max(axis=0)
    target = (mins + maxs) * 0.5
    extents = maxs - mins
    if args.fill_frac and args.fill_frac > 0.05:
        ortho_scale = float(max(extents[1], 0.5) / args.fill_frac)
    else:
        ortho_scale = float(max(extents[0], extents[1], extents[2], 0.5) * args.ortho_pad)

    # Conservative symmetric z bounds around target covering full 360 rotation
    radius = float(np.linalg.norm(pos - target[None, :], axis=1).max())
    z_min = -radius - 0.10
    z_max = +radius + 0.10

    prev_cameras: list[dict[str, Any]] | None = None
    if args.reuse_cameras:
        prev = json.loads((guide_dir / "guide.json").read_text(encoding="utf-8"))
        prev_cameras = prev["cameras"]
        args.frames, args.size = len(prev_cameras), int(prev["size"])
        args.pitch_deg, args.yaw_offset = float(prev.get("pitch_deg", args.pitch_deg)), float(prev.get("yaw_offset", args.yaw_offset))
        ortho_scale, target = float(prev["ortho_scale"]), np.asarray(prev["target"], dtype=np.float64)
        z_min, z_max = float(prev["z_min"]), float(prev["z_max"])
        if not args.bg and len(prev.get("bg_rgb", [])) == 3:
            bg_rgb = (int(prev["bg_rgb"][0]), int(prev["bg_rgb"][1]), int(prev["bg_rgb"][2]))

    n_frames = max(1, args.frames)
    denom = float(n_frames - 1) if n_frames > 1 else 1.0
    cameras: list[dict[str, Any]] = []
    preview_paths: list[Path] = []

    for fi in range(n_frames):
        yaw = args.yaw_offset + ((360.0 * fi) / denom if n_frames > 1 else 0.0)
        cam = make_ortho_camera(target, ortho_scale, yaw, args.pitch_deg)
        if prev_cameras is not None:
            cam = {k: prev_cameras[fi][k] for k in cam}
        shaded_u8, depth_u8, depth_u16 = rasterize_ortho(pos, norm, col, idx, cam, args.size, z_min, z_max, bg_rgb=bg_rgb)

        sp = shaded_dir / f"f_{fi:03d}.png"
        dp = depth_dir / f"f_{fi:03d}.png"
        Image.fromarray(shaded_u8, mode="RGB").save(sp)
        Image.fromarray(depth_u8, mode="L").save(dp)

        entry: dict[str, Any] = {
            "frame": fi,
            **cam,
            "shaded_file": f"shaded/{sp.name}",
            "depth_file": f"depth/{dp.name}",
        }
        wants_depth16 = fi < n_frames - 1 and (fi % max(1, args.depth16_stride) == 0)
        if prev_cameras is not None:
            wants_depth16 = "depth16_file" in prev_cameras[fi]
        if wants_depth16:
            d16p = depth16_dir / f"d_{fi:03d}.png"
            Image.fromarray(depth_u16).save(d16p)
            entry["depth16_file"] = f"depth16/{d16p.name}"
        if fi == 0:
            shutil.copy2(sp, guide_dir / "front_shaded.png")
            shutil.copy2(dp, guide_dir / "front_depth.png")
        if fi in {round(k * (n_frames - 1) / 8) for k in range(8)}:
            preview_paths.append(sp)
        cameras.append(entry)

    guide_mp4 = guide_dir / ("shaded.mp4" if args.dagger_guide else "guide.mp4")
    depth_mp4 = guide_dir / ("depth.mp4" if args.dagger_guide else "guide_depth.mp4")
    encode_mp4(str(shaded_dir / "f_%03d.png"), guide_mp4, fps=24)
    encode_mp4(str(depth_dir / "f_%03d.png"), depth_mp4, fps=24)
    build_contact_sheet(preview_paths[:8], guide_dir / "contact_sheet.png", thumb=256, cols=8)

    manifest = {
        "schema": "asset-studio/orbit-guide/1",
        "mesh": str(mesh_path.relative_to(asset_dir)) if mesh_path.is_relative_to(asset_dir) else str(mesh_path),
        "frames": n_frames,
        "size": args.size,
        "pitch_deg": args.pitch_deg,
        "yaw_offset": args.yaw_offset,
        "bg_rgb": list(bg_rgb),
        "ortho_scale": ortho_scale,
        "target": [round(float(x), 5) for x in target],
        "z_min": round(z_min, 5),
        "z_max": round(z_max, 5),
        "shaded_video": guide_mp4.name if guide_mp4.exists() else "",
        "depth_video": depth_mp4.name if depth_mp4.exists() else "",
        "cameras": cameras,
    }
    (guide_dir / "guide.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    try:
        from audit_sheets import run_proxy_audit
        run_proxy_audit(asset_dir)
    except Exception:
        pass
    print(json.dumps({
        "ok": True,
        "frames": n_frames,
        "size": args.size,
        "ortho_scale": round(ortho_scale, 4),
        "guide_json": str(guide_dir / "guide.json"),
    }))


if __name__ == "__main__":
    main()
