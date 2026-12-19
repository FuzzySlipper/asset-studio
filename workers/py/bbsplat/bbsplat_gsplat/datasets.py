"""Dual dataset loader supporting:
  1. NeRF synthetic format (`transforms_train.json`, `transforms_test.json`, `points3d.ply`).
  2. Direct multi-view / `painted_views.py` / bound-splat format (`views.json`, `cameras.npz`,
     `init_points.npz`, optional `ignore/`), with foreground bbox computation, optional resizing,
     and automatic close-up face/head view detection & upweighting.
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import List, Optional, Tuple

import numpy as np
from PIL import Image


def compute_foreground_bbox(alpha_u8: np.ndarray, pad: int = 24, thresh: int = 16) -> Tuple[int, int, int, int]:
    """Return tight padded foreground bounding box (y0, y1, x0, x1) for an alpha mask [H, W]."""
    H, W = alpha_u8.shape[:2]
    ys, xs = np.nonzero(alpha_u8 > thresh)
    if len(ys) < 16:
        return 0, H, 0, W
    y0 = max(0, int(ys.min()) - pad)
    y1 = min(H, int(ys.max()) + 1 + pad)
    x0 = max(0, int(xs.min()) - pad)
    x1 = min(W, int(xs.max()) + 1 + pad)
    if y1 - y0 < 32:
        cy = (y0 + y1) // 2
        y0, y1 = max(0, cy - 16), min(H, cy + 16)
    if x1 - x0 < 32:
        cx = (x0 + x1) // 2
        x0, x1 = max(0, cx - 16), min(W, cx + 16)
    return y0, y1, x0, x1


@dataclass
class ViewItem:
    name: str
    role: str              # "train" | "test"
    viewmat: np.ndarray    # [4, 4] OpenCV world-to-camera float32
    K: np.ndarray          # [3, 3] float32
    rgba: np.ndarray       # [H, W, 4] uint8
    bbox: Tuple[int, int, int, int] = (0, 0, 0, 0)
    weight: float = 1.0
    loss_scale: float = 1.0
    is_closeup: bool = False
    ignore_mask: Optional[np.ndarray] = None  # [H, W] bool (True = ignore)


@dataclass
class SplatDataset:
    format: str            # "nerf" | "bound"
    train_views: List[ViewItem]
    test_views: List[ViewItem]
    init_points: np.ndarray  # [N, 3] float32
    init_colors: np.ndarray  # [N, 3] float32 in [0, 1]
    width: int
    height: int
    default_bg: Tuple[float, float, float] = (0.14, 0.15, 0.17)


def read_ply_xyz_rgb(path: str | Path) -> Tuple[np.ndarray, np.ndarray]:
    """Zero-dependency binary little-endian (or ASCII) PLY reader for x,y,z + red,green,blue."""
    path = Path(path)
    type_map = {
        "float": "<f4", "float32": "<f4",
        "double": "<f8", "float64": "<f8",
        "uchar": "u1", "uint8": "u1",
        "char": "i1", "int8": "i1",
        "short": "<i2", "ushort": "<u2",
        "int": "<i4", "uint": "<u4",
    }
    props = []
    n_verts = 0
    is_ascii = False
    with path.open("rb") as f:
        while True:
            line = f.readline().decode("ascii").strip()
            if line.startswith("format ascii"):
                is_ascii = True
            elif line.startswith("element vertex "):
                n_verts = int(line.split()[-1])
            elif line.startswith("property ") and not line.startswith("property list"):
                parts = line.split()
                props.append((parts[2], type_map[parts[1]]))
            elif line == "end_header":
                break
        if is_ascii:
            rows = [f.readline().decode("ascii").split() for _ in range(n_verts)]
            names = [p[0] for p in props]
            arr = np.array([[float(v) for v in r] for r in rows], dtype=np.float64)
            xyz = np.stack([arr[:, names.index(c)] for c in ("x", "y", "z")], axis=1).astype(np.float32)
            if "red" in names:
                rgb = np.stack([arr[:, names.index(c)] for c in ("red", "green", "blue")], axis=1).astype(np.float32)
                if rgb.max() > 1.5:
                    rgb /= 255.0
            else:
                rgb = np.full_like(xyz, 0.5)
            return xyz, np.clip(rgb, 0.0, 1.0)
        dt = np.dtype(props)
        data = np.frombuffer(f.read(n_verts * dt.itemsize), dtype=dt)

    xyz = np.stack([data["x"], data["y"], data["z"]], axis=1).astype(np.float32)
    names = data.dtype.names or ()
    if "red" in names:
        rgb = np.stack([data["red"], data["green"], data["blue"]], axis=1).astype(np.float32)
        if data["red"].dtype == np.uint8 or rgb.max() > 1.5:
            rgb /= 255.0
    else:
        rgb = np.full_like(xyz, 0.5)
    return xyz, np.clip(rgb, 0.0, 1.0)


def _load_nerf_split(
    data_dir: Path,
    json_path: Path,
    role: str,
    face_view_mult: float = 1.0,
    base_view_count: int = 96,
) -> Tuple[List[ViewItem], int, int]:
    meta = json.loads(json_path.read_text())
    fov_x = float(meta["camera_angle_x"])
    views: List[ViewItem] = []
    width = height = 0

    for idx, fr in enumerate(meta["frames"]):
        rel = fr["file_path"]
        img_path = data_dir / (rel if rel.endswith(".png") else rel + ".png")
        rgba = np.array(Image.open(img_path).convert("RGBA"), dtype=np.uint8, copy=True)
        h, w = rgba.shape[:2]
        width, height = w, h

        fx = 0.5 * w / math.tan(0.5 * fov_x)
        fy = fx
        K = np.array([[fx, 0.0, 0.5 * w], [0.0, fy, 0.5 * h], [0.0, 0.0, 1.0]], dtype=np.float32)

        c2w_gl = np.asarray(fr["transform_matrix"], dtype=np.float64)
        c2w_cv = c2w_gl.copy()
        c2w_cv[:3, 1] *= -1.0
        c2w_cv[:3, 2] *= -1.0
        w2c = np.linalg.inv(c2w_cv).astype(np.float32)

        is_closeup = (role == "train") and (idx >= base_view_count)
        weight = float(face_view_mult) if (is_closeup and face_view_mult > 1.0) else 1.0

        views.append(
            ViewItem(
                name=Path(rel).name,
                role=role,
                viewmat=w2c,
                K=K,
                rgba=rgba,
                bbox=compute_foreground_bbox(rgba[..., 3], pad=24),
                weight=weight,
                is_closeup=is_closeup,
            )
        )
    return views, width, height


def load_nerf_dataset(
    data_dir: Path,
    init_ply: Optional[Path] = None,
    face_view_mult: float = 3.0,
    base_view_count: int = 96,
) -> SplatDataset:
    train_views, w, h = _load_nerf_split(
        data_dir,
        data_dir / "transforms_train.json",
        role="train",
        face_view_mult=face_view_mult,
        base_view_count=base_view_count,
    )
    test_views: List[ViewItem] = []
    test_json = data_dir / "transforms_test.json"
    if test_json.exists():
        test_views, _, _ = _load_nerf_split(data_dir, test_json, role="test")

    ply_path = init_ply if init_ply is not None else (data_dir / "points3d.ply")
    if not ply_path.exists():
        raise FileNotFoundError(f"Initial point cloud not found: {ply_path}")
    pts, cols = read_ply_xyz_rgb(ply_path)

    return SplatDataset(
        format="nerf",
        train_views=train_views,
        test_views=test_views,
        init_points=pts,
        init_colors=cols,
        width=w,
        height=h,
        default_bg=(1.0, 1.0, 1.0),
    )


def load_bound_dataset(
    data_dir: Path,
    anchor_weight: float = 3.0,
    face_view_weight: float = 2.5,
    max_image_size: int = 0,
    init_npz: Optional[Path] = None,
    allow_missing_init: bool = False,
) -> SplatDataset:
    """Load direct painted_views.py / bound / r1-data dataset (views.json + cameras.npz)."""
    meta = json.loads((data_dir / "views.json").read_text())
    cams = np.load(data_dir / "cameras.npz")
    viewmats = cams["viewmats"].astype(np.float32)
    Ks = cams["Ks"].astype(np.float32)

    img_dir = data_dir / "images"
    files = sorted([p.name for p in img_dir.iterdir() if p.is_file()], key=lambda f: (len(f), f))
    ignore_dir = data_dir / "ignore"

    roles = [v["role"] for v in meta["views"]]
    n_anchors = sum(1 for r in roles if r == "anchor")
    n_rings = sum(1 for r in roles if r == "ring")

    # Detect close-up face/head views by camera distance (< 55% of median distance) or view name
    cam_dists = [float(np.linalg.norm(-viewmats[i, :3, :3].T @ viewmats[i, :3, 3])) for i in range(len(files))]
    med_dist = float(np.median(cam_dists)) if cam_dists else 2.5

    train_views: List[ViewItem] = []
    test_views: List[ViewItem] = []
    width = height = 0

    for i, fname in enumerate(files):
        vmeta = meta["views"][i]
        role = vmeta["role"]
        im = Image.open(img_dir / fname).convert("RGBA")
        ow, oh = im.size
        K_i = Ks[i].copy()
        if max_image_size and ow > max_image_size:
            tsz = int(max_image_size)
            im = im.resize((tsz, tsz), Image.Resampling.LANCZOS)
            K_i[0, :] *= tsz / ow
            K_i[1, :] *= tsz / oh
        rgba = np.array(im, dtype=np.uint8, copy=True)
        height, width = rgba.shape[:2]

        ign = None
        if ignore_dir.is_dir() and (ignore_dir / fname).exists():
            ig_im = Image.open(ignore_dir / fname).convert("L")
            if ig_im.size != (width, height):
                ig_im = ig_im.resize((width, height), Image.Resampling.NEAREST)
            ign = np.asarray(ig_im) > 127

        vweight = float(vmeta.get("weight", 1.0))
        vscale = float(vmeta.get("loss_scale", 1.0))
        vname = str(vmeta.get("name", fname))
        name_l = vname.lower()
        is_closeup = (cam_dists[i] < 0.55 * med_dist) or ("face" in name_l) or ("head" in name_l)
        bbox = compute_foreground_bbox(rgba[..., 3], pad=24)

        if role in ("anchor", "ring"):
            w = (anchor_weight if role == "anchor" else 1.0) * vweight
            if n_rings > 0 and role == "anchor":
                w *= max(1.0, n_rings / max(n_anchors, 1) / 4.0)
            if is_closeup and face_view_weight > 1.0:
                w *= float(face_view_weight)
            train_views.append(
                ViewItem(
                    name=vname,
                    role="train",
                    viewmat=viewmats[i],
                    K=K_i,
                    rgba=rgba,
                    bbox=bbox,
                    weight=w,
                    loss_scale=vscale,
                    is_closeup=is_closeup,
                    ignore_mask=ign,
                )
            )
        elif role in ("exact", "heldout"):
            test_views.append(
                ViewItem(
                    name=vname,
                    role="test",
                    viewmat=viewmats[i],
                    K=K_i,
                    rgba=rgba,
                    bbox=bbox,
                    weight=1.0,
                    loss_scale=vscale,
                    is_closeup=is_closeup,
                    ignore_mask=ign,
                )
            )

    # Resolve init_points.npz (check sibling bound/bound-data for painted_views pv-data)
    init_path = init_npz if init_npz is not None else (data_dir / "init_points.npz")
    if not init_path.exists():
        for cand in (
            data_dir.parent.parent / "bound/bound-data/init_points.npz",
            data_dir.parent / "r1-data/init_points.npz",
            data_dir.parent / "data/init_points.npz",
        ):
            if cand.exists():
                init_path = cand
                break
    if init_path.exists():
        init = np.load(init_path)
        pts = init["points"].astype(np.float32)
        cols = np.clip(init["colors"].astype(np.float32), 0.0, 1.0)
    elif allow_missing_init:
        pts = np.zeros((0, 3), dtype=np.float32)
        cols = np.zeros((0, 3), dtype=np.float32)
    else:
        raise FileNotFoundError(f"Initial point cloud not found: {init_path}")

    bg_raw = meta["views"][0].get("background", [122, 122, 122]) if meta.get("views") else [122, 122, 122]
    default_bg = tuple(float(c) / 255.0 for c in bg_raw[:3])

    return SplatDataset(
        format="bound",
        train_views=train_views,
        test_views=test_views,
        init_points=pts,
        init_colors=cols,
        width=width,
        height=height,
        default_bg=default_bg,
    )


def load_dataset(
    data_dir: str | Path,
    init_points_path: Optional[str | Path] = None,
    face_view_mult: float = 3.0,
    base_view_count: int = 96,
    anchor_weight: float = 3.0,
    face_view_weight: float = 2.5,
    max_image_size: int = 0,
    allow_missing_init: bool = False,
) -> SplatDataset:
    """Auto-detect NeRF vs direct painted_views / bound dataset format."""
    d = Path(data_dir)
    if (d / "transforms_train.json").exists():
        return load_nerf_dataset(
            d,
            init_ply=Path(init_points_path) if init_points_path else None,
            face_view_mult=face_view_mult,
            base_view_count=base_view_count,
        )
    if (d / "views.json").exists() and (d / "cameras.npz").exists():
        return load_bound_dataset(
            d,
            anchor_weight=anchor_weight,
            face_view_weight=face_view_weight,
            max_image_size=max_image_size,
            init_npz=Path(init_points_path) if init_points_path else None,
            allow_missing_init=allow_missing_init,
        )
    raise ValueError(f"Unrecognized dataset layout in {d} (expected transforms_train.json or views.json+cameras.npz)")
