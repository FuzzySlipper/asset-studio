#!/usr/bin/env python3
"""Pack a trained bbsplat-gsplat model into a runtime RGBA8/F16 atlas + skinned quad table.

Handles arbitrary character scaffolds (generic rig-name lookup for Head/loose bones,
optional transform.json conversion from bake units back to scaffold metres, and
optional rigid face box override).
"""
from __future__ import annotations

import argparse
import json
import math
import struct
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
from PIL import Image
from scipy.spatial import cKDTree

from . import SH_C0


def choose_atlas_grid(n: int) -> Tuple[int, int]:
    if n <= 4096:
        return 64, 64   # 1024 x 1024 for 16x16 tiles
    if n <= 6144:
        return 96, 64   # 1536 x 1024 for 16x16 tiles
    g = int(math.ceil(math.sqrt(n)))
    return g, g


def quat_to_rotmat_np(q: np.ndarray) -> np.ndarray:
    """(w, x, y, z) -> [N, 3, 3] rotation matrix matching gsplat & compare_bbsplat."""
    q = q.astype(np.float64)
    q = q / np.maximum(np.linalg.norm(q, axis=1, keepdims=True), 1e-12)
    w, x, y, z = q[:, 0], q[:, 1], q[:, 2], q[:, 3]
    R = np.empty((len(q), 3, 3), dtype=np.float32)
    R[:, 0, 0] = 1.0 - 2.0 * (y * y + z * z)
    R[:, 1, 0] = 2.0 * (x * y + w * z)
    R[:, 2, 0] = 2.0 * (x * z - w * y)
    R[:, 0, 1] = 2.0 * (x * y - w * z)
    R[:, 1, 1] = 1.0 - 2.0 * (x * x + z * z)
    R[:, 2, 1] = 2.0 * (y * z + w * x)
    R[:, 0, 2] = 2.0 * (x * z + w * y)
    R[:, 1, 2] = 2.0 * (y * z - w * x)
    R[:, 2, 2] = 1.0 - 2.0 * (x * x + y * y)
    return R


def read_scaffold_skin(scaffold_glb: Path) -> Tuple[np.ndarray, np.ndarray, np.ndarray, List[str]]:
    """Read (positions, joints_0, weights_0, joint_names) from a rigged scaffold GLB."""
    raw = scaffold_glb.read_bytes()
    jl = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + jl])
    blob = raw[20 + jl + 8 :]

    ct_map = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
    nc_map = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}

    def acc(i: int) -> np.ndarray:
        ac = doc["accessors"][i]
        bv = doc["bufferViews"][ac["bufferView"]]
        n = nc_map[ac["type"]]
        dt = np.dtype(ct_map[ac["componentType"]])
        off = bv.get("byteOffset", 0) + ac.get("byteOffset", 0)
        stride = bv.get("byteStride") or n * dt.itemsize
        if stride == n * dt.itemsize:
            arr = np.frombuffer(blob, dt, ac["count"] * n, off).reshape(ac["count"], n)
        else:
            arr = np.stack([np.frombuffer(blob, dt, n, off + k * stride) for k in range(ac["count"])])
        if ac.get("normalized"):
            arr = arr.astype(np.float32) / np.iinfo(dt).max
        return arr

    prim = doc["meshes"][0]["primitives"][0]
    pos = acc(prim["attributes"]["POSITION"]).astype(np.float64)
    jnt = acc(prim["attributes"]["JOINTS_0"]).astype(np.int32)
    wgt = acc(prim["attributes"]["WEIGHTS_0"]).astype(np.float32)
    skin = doc["skins"][0]
    joint_names = [doc["nodes"][ni].get("name", f"joint_{k}") for k, ni in enumerate(skin["joints"])]
    return pos, jnt, wgt, joint_names


def bind_billboards_to_scaffold(
    xyz: np.ndarray,
    scaffold_glb: Path,
    k: int = 4,
    rigid_head_above_joint: bool = True,
) -> Dict[str, object]:
    """Smooth k=4 IDW bone-weight transfer from scaffold.glb using dynamic rig joint names."""
    sv, sb, sw, joint_names = read_scaffold_skin(scaffold_glb)
    n_bones = len(joint_names)

    dists, nn = cKDTree(sv).query(xyz.astype(np.float64), k=k)
    inv_w = 1.0 / np.maximum(dists, 1e-4)
    inv_w /= inv_w.sum(axis=1, keepdims=True)

    dense = np.zeros((len(xyz), n_bones), dtype=np.float64)
    idx_all = np.arange(len(xyz))
    for ki in range(k):
        idx_k = nn[:, ki]
        wk = inv_w[:, ki]
        for slot in range(4):
            np.add.at(dense, (idx_all, sb[idx_k, slot]), wk * sw[idx_k, slot])

    top4 = np.argsort(-dense, axis=1)[:, :4].astype(np.int32)
    w4 = np.take_along_axis(dense, top4, axis=1).astype(np.float32)
    w4 /= np.maximum(w4.sum(axis=1, keepdims=True), 1e-8)

    head_rigid_count = 0
    if rigid_head_above_joint:
        head_idx = next((i for i, n in enumerate(joint_names) if n in ("Head", "mixamorig:Head")), None)
        if head_idx is not None:
            # Find vertices predominantly weighted to Head to infer the character's head region dynamically
            head_verts = sv[(sb[:, 0] == head_idx) & (sw[:, 0] > 0.7)]
            if len(head_verts) > 0:
                hy_min = float(np.percentile(head_verts[:, 1], 15))
                hx_rad = float(np.percentile(np.abs(head_verts[:, 0]), 90))
                hz_min = float(np.percentile(head_verts[:, 2], 25))
                face_rigid = (xyz[:, 1] > hy_min) & (np.abs(xyz[:, 0]) < hx_rad) & (xyz[:, 2] > hz_min)
                top4[face_rigid] = 0
                top4[face_rigid, 0] = head_idx
                w4[face_rigid] = 0.0
                w4[face_rigid, 0] = 1.0
                head_rigid_count = int(face_rigid.sum())

    return {
        "bones": top4,
        "weights": w4,
        "joint_names": joint_names,
        "head_rigid_count": head_rigid_count,
    }


BBBIN_MAGIC = b"BBSP"
BBBIN_VERSION = 1
BBBIN_DTYPE = np.dtype([
    ("xyz", "<f4", (3,)),
    ("tu", "<f4", (3,)),
    ("tv", "<f4", (3,)),
    ("tile_xy", "<u2", (2,)),
    ("bones", "u1", (4,)),
    ("weights", "u1", (4,)),
])


def _quantize_weights_u8(weights: np.ndarray) -> np.ndarray:
    """Largest-remainder quantization of [N, 4] float weights to uint8 rows summing to 255."""
    w = np.clip(np.asarray(weights, dtype=np.float64), 0.0, None)
    row_sum = w.sum(axis=1, keepdims=True)
    valid = row_sum[:, 0] > 1e-8
    w_norm = np.zeros_like(w)
    w_norm[valid] = w[valid] / row_sum[valid]
    w_norm[~valid, 0] = 1.0

    scaled = w_norm * 255.0
    floored = np.floor(scaled).astype(np.int32)
    frac = scaled - floored
    rem = 255 - floored.sum(axis=1)
    order = np.argsort(-frac, axis=1)
    for k in range(4):
        bump = k < rem
        if np.any(bump):
            rows = np.flatnonzero(bump)
            floored[rows, order[rows, k]] += 1
    return floored.astype(np.uint8)


def write_billboard_bin(
    path: Path,
    xyz: np.ndarray,
    tu: np.ndarray,
    tv: np.ndarray,
    tile_origins: np.ndarray,
    tile_px: int,
    atlas_wh: Tuple[int, int],
    bones: Optional[np.ndarray] = None,
    weights: Optional[np.ndarray] = None,
    joint_names: Optional[List[str]] = None,
) -> Path:
    """Write compact browser-ready .bbbin (32B header + aligned joint JSON + N*48B records)."""
    n = int(len(xyz))
    has_skin = bones is not None and weights is not None
    flags = 1 if has_skin else 0
    if has_skin and joint_names is not None:
        names_bytes = json.dumps(list(joint_names), separators=(",", ":")).encode("utf-8")
        pad = (-len(names_bytes)) % 4
        if pad:
            names_bytes += b" " * pad
    else:
        names_bytes = b""

    records = np.zeros(n, dtype=BBBIN_DTYPE)
    records["xyz"] = np.asarray(xyz, dtype=np.float32)
    records["tu"] = np.asarray(tu, dtype=np.float32)
    records["tv"] = np.asarray(tv, dtype=np.float32)
    records["tile_xy"] = np.asarray(tile_origins, dtype=np.uint16)
    if has_skin:
        b_arr = np.asarray(bones, dtype=np.int32)
        if np.any((b_arr < 0) | (b_arr > 255)):
            raise ValueError("Joint indices in .bbbin must fit in uint8 [0, 255].")
        records["bones"] = b_arr.astype(np.uint8)
        records["weights"] = _quantize_weights_u8(weights)
    else:
        records["weights"][:, 0] = 255

    header = struct.pack(
        "<4s7I",
        BBBIN_MAGIC,
        BBBIN_VERSION,
        n,
        int(tile_px),
        int(atlas_wh[0]),
        int(atlas_wh[1]),
        flags,
        len(names_bytes),
    )
    with path.open("wb") as f:
        f.write(header)
        if names_bytes:
            f.write(names_bytes)
        f.write(records.tobytes())
    return path


def export_atlas(
    model_exact_npz: Path,
    out_dir: Path,
    scaffold_glb: Optional[Path] = None,
    transform_json: Optional[Path] = None,
    save_f16: bool = False,
) -> Dict[str, object]:
    out_dir.mkdir(parents=True, exist_ok=True)
    z = np.load(model_exact_npz)
    xyz = z["xyz"].astype(np.float32)
    f_dc = z["f_dc"].astype(np.float32).reshape(-1, 3)
    scales = z["scales"].astype(np.float32)
    quats = z["quats"].astype(np.float32)
    tex_alpha = z["tex_alpha"].astype(np.float32)
    tex_color = z["tex_color"].astype(np.float32)

    R_q = quat_to_rotmat_np(quats)
    tu = R_q[:, :, 0] * scales[:, 0:1]
    tv = R_q[:, :, 1] * scales[:, 1:2]

    # Optional inverse transform from bake units back to scaffold metres
    if transform_json is not None:
        tf = json.loads(transform_json.read_text())
        s = float(tf["scale"])
        R_tf = np.asarray(tf["rotation"], dtype=np.float64)
        t_tf = np.asarray(tf["translation"], dtype=np.float64)
        xyz = ((xyz.astype(np.float64) - t_tf) @ R_tf / s).astype(np.float32)
        tu = ((tu.astype(np.float64) @ R_tf) / s).astype(np.float32)
        tv = ((tv.astype(np.float64) @ R_tf) / s).astype(np.float32)
        scales = (scales / s).astype(np.float32)

    N = len(xyz)
    tile_px = int(tex_alpha.shape[-1])
    gx, gy = choose_atlas_grid(N)
    atlas_w, atlas_h = gx * tile_px, gy * tile_px

    base_rgb = np.maximum(0.0, SH_C0 * f_dc + 0.5)
    tile_rgb = base_rgb[:, None, None, :] + np.transpose(tex_color, (0, 2, 3, 1))
    tile_alpha = np.minimum(0.99, tex_alpha)

    atlas_f32 = np.zeros((atlas_h, atlas_w, 4), dtype=np.float32)
    tile_origins = np.zeros((N, 2), dtype=np.float32)
    for i in range(N):
        tx = i % gx
        ty = i // gx
        tile_origins[i] = (tx, ty)
        y0, x0 = ty * tile_px, tx * tile_px
        atlas_f32[y0 : y0 + tile_px, x0 : x0 + tile_px, :3] = tile_rgb[i]
        atlas_f32[y0 : y0 + tile_px, x0 : x0 + tile_px, 3] = tile_alpha[i]

    atlas_u8 = np.rint(np.clip(atlas_f32, 0.0, 1.0) * 255.0).astype(np.uint8)
    Image.fromarray(atlas_u8, "RGBA").save(out_dir / "atlas_rgba8.png")
    if save_f16:
        np.savez_compressed(out_dir / "atlas_f16.npz", atlas=atlas_f32.astype(np.float16))

    payload: Dict[str, np.ndarray] = {
        "xyz": xyz,
        "tu": tu.astype(np.float32),
        "tv": tv.astype(np.float32),
        "scales": scales,
        "tile_origins": tile_origins,
        "atlas_wh": np.array([atlas_w, atlas_h], dtype=np.int32),
        "tile_px": np.array([tile_px], dtype=np.int32),
    }

    meta: Dict[str, object] = {
        "num_billboards": int(N),
        "tile_px": tile_px,
        "grid_wh": [gx, gy],
        "atlas_wh": [atlas_w, atlas_h],
        "atlas_rgba8": "atlas_rgba8.png",
        "uv_convention": "atlas_uv = (tile_xy * tile_px + 0.5 + (corner + 1) * 0.5 * (tile_px - 1)) / atlas_wh",
        "pct_rgb_over_1": round(float(100.0 * (tile_rgb > 1.0).mean()), 3),
    }

    bind = None
    if scaffold_glb is not None:
        bind = bind_billboards_to_scaffold(xyz, scaffold_glb)
        payload["bones"] = bind["bones"]
        payload["weights"] = bind["weights"]
        np.savez_compressed(out_dir / "binding.npz", bones=bind["bones"], weights=bind["weights"])
        meta["scaffold"] = str(scaffold_glb)
        meta["joint_names"] = bind["joint_names"]
        meta["head_rigid_count"] = bind["head_rigid_count"]

    write_billboard_bin(
        out_dir / "billboards.bbbin",
        xyz=xyz,
        tu=tu,
        tv=tv,
        tile_origins=tile_origins,
        tile_px=tile_px,
        atlas_wh=(atlas_w, atlas_h),
        bones=bind["bones"] if bind is not None else None,
        weights=bind["weights"] if bind is not None else None,
        joint_names=bind["joint_names"] if bind is not None else None,
    )
    meta["billboards_bin"] = "billboards.bbbin"

    np.savez_compressed(out_dir / "billboards.npz", **payload)
    (out_dir / "atlas_meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    return meta


def main() -> None:
    ap = argparse.ArgumentParser(description="Pack trained billboards into RGBA8 atlas + skinned quad table.")
    ap.add_argument("model_npz", type=Path, help="Trained model_exact.npz")
    ap.add_argument("out_dir", type=Path, help="Output directory")
    ap.add_argument("--scaffold", type=Path, default=None, help="Optional scaffold.glb for k=4 IDW skinning")
    ap.add_argument("--transform", type=Path, default=None, help="Optional transform.json if trained in bake units")
    ap.add_argument("--save-f16", action="store_true", help="Also write lossless float16 atlas_f16.npz")
    args = ap.parse_args()
    meta = export_atlas(args.model_npz, args.out_dir, args.scaffold, args.transform, args.save_f16)
    print(json.dumps(meta, indent=2))


if __name__ == "__main__":
    main()
