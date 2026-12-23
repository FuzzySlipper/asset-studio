#!/usr/bin/env python3
"""Body-mesh accent partitioning, 2K multi-view texture baking, and mipmapped mesh rasterizer
for Selective Hybrid (PBR Mesh Body + Targeted BBSplat Accents) (asset-studio #11893).

Handles BOTH:
  - Multi-primitive UV'd Parahuman GLBs (`synthetic-gt`: packs per-material UVs into a clean
    guttered atlas and separates `hair/*` primitives as BBSplat accents over the real inner scalp).
  - Monolithic UV-less Meshy GLBs (`454`, `npc-022`: unwraps clean non-overlapping UVs via
    headless Blender Smart UV Project with a pure-NumPy box-chart fallback, partitions hair /
    fur-mantle / cloak-hem accents by 3D anatomical zone, and recesses accent vertices slightly
    on the opaque backing mesh so outer BBSplat cards composite cleanly with zero pinholes).

All baked textures are projected STRICTLY from the supplied training views (never reading embedded
GT textures from `scaffold.glb`) so benchmark evaluations on `synthetic-gt-jittered` remain 100%
non-circular and apples-to-apples against Full-Body BBSplat and 3DGS.
"""
from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage


ACCENT_MAT_KEYWORDS = ("hair", "fur", "feather", "mane", "beard", "fluff", "plume", "fringe", "tail")


def _srgb_to_linear(x: np.ndarray) -> np.ndarray:
    x = np.clip(np.asarray(x, dtype=np.float32), 0.0, 1.0)
    return np.where(x <= 0.04045, x / 12.92, np.power((x + 0.055) / 1.055, 2.4)).astype(np.float32)


def _linear_to_srgb(x: np.ndarray) -> np.ndarray:
    x = np.clip(np.asarray(x, dtype=np.float32), 0.0, 1.0)
    return np.where(x <= 0.0031308, x * 12.92, 1.055 * np.power(np.maximum(x, 1e-12), 1.0 / 2.4) - 0.055).astype(
        np.float32
    )


def _clean_view_rim(rgba: np.ndarray, erode_px: int = 2, alpha_thresh: int = 96):
    arr = np.asarray(rgba, dtype=np.uint8)
    alpha = arr[..., 3]
    solid = alpha > int(alpha_thresh)
    if not np.any(solid):
        return np.zeros((arr.shape[0], arr.shape[1], 3), dtype=np.float32), solid, np.zeros(alpha.shape, dtype=np.float32)
    clean = ndimage.binary_erosion(solid, iterations=int(erode_px)) if erode_px > 0 else solid
    if not np.any(clean):
        clean = solid
    dist_in = ndimage.distance_transform_edt(solid).astype(np.float32)
    rgb = arr[..., :3].copy()
    replace = ~clean
    if np.any(replace):
        _, donor = ndimage.distance_transform_edt(~clean, return_indices=True)
        rgb[replace] = arr[donor[0][replace], donor[1][replace], :3]
    return _srgb_to_linear(rgb.astype(np.float32) / 255.0), solid, dist_in


def _bilinear_px(img: np.ndarray, x: np.ndarray, y: np.ndarray) -> np.ndarray:
    h, w = img.shape[0], img.shape[1]
    fx = np.clip(x, 0.0, max(w - 1.001, 0.0))
    fy = np.clip(y, 0.0, max(h - 1.001, 0.0))
    x0 = fx.astype(np.int32)
    y0 = fy.astype(np.int32)
    x1 = np.minimum(x0 + 1, w - 1)
    y1 = np.minimum(y0 + 1, h - 1)
    tx = (fx - x0)[..., None]
    ty = (fy - y0)[..., None]
    return (
        (img[y0, x0] * (1.0 - tx) + img[y0, x1] * tx) * (1.0 - ty)
        + (img[y1, x0] * (1.0 - tx) + img[y1, x1] * tx) * ty
    )


def vertex_normals(V: np.ndarray, F: np.ndarray) -> np.ndarray:
    p64 = np.asarray(V, dtype=np.float64)
    f64 = np.asarray(F, dtype=np.int64)
    fn = np.cross(p64[f64[:, 1]] - p64[f64[:, 0]], p64[f64[:, 2]] - p64[f64[:, 0]])
    n = np.zeros_like(p64)
    for k in range(3):
        np.add.at(n, f64[:, k], fn)
    return (n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)).astype(np.float32)


# ── 1. Multi-primitive GLB loader (pure NumPy + struct) ──────────────────────

def read_glb_geometry(glb_path: Path, transform_json: Optional[Path] = None) -> Dict[str, Any]:
    """Read vertices, normals, faces, TEXCOORD_0, material IDs & names from any GLB in bake frame."""
    raw = Path(glb_path).read_bytes()
    jlen = struct.unpack_from("<I", raw, 12)[0]
    g = json.loads(raw[20 : 20 + jlen])
    boff = 20 + jlen + 8
    blob = raw[boff:]

    comp_dt = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
    type_cnt = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}

    def acc(i: int) -> np.ndarray:
        a = g["accessors"][i]
        bv = g["bufferViews"][a["bufferView"]]
        dt = comp_dt[a["componentType"]]
        k = type_cnt[a["type"]]
        off = bv.get("byteOffset", 0) + a.get("byteOffset", 0)
        stride = bv.get("byteStride")
        n = a["count"]
        item_sz = np.dtype(dt).itemsize * k
        if stride and stride != item_sz:
            arr = np.empty((n, k), dtype=dt)
            for r in range(n):
                arr[r] = np.frombuffer(blob, dtype=dt, count=k, offset=off + r * stride)
            return arr[:, 0] if k == 1 else arr
        arr = np.frombuffer(blob, dtype=dt, count=n * k, offset=off)
        return arr.reshape(n, k) if k > 1 else arr

    raw_mat_names = [str(m.get("name") or "") for m in (g.get("materials") or [])]
    mat_names: List[str] = []
    mat_key_to_id: Dict[Tuple[int, str], int] = {}

    def resolve_mat_id(raw_mid: int, node_name: str, mesh_name: str) -> int:
        m_name = raw_mat_names[raw_mid] if 0 <= raw_mid < len(raw_mat_names) else ""
        label = m_name or mesh_name or node_name or f"mat_{raw_mid}"
        key = (raw_mid, label)
        if key not in mat_key_to_id:
            mat_key_to_id[key] = len(mat_names)
            mat_names.append(label)
        return mat_key_to_id[key]

    def node_mat(nd: dict) -> np.ndarray:
        if "matrix" in nd:
            return np.asarray(nd["matrix"], dtype=np.float64).reshape(4, 4).T
        M = np.eye(4, dtype=np.float64)
        if "scale" in nd:
            s = nd["scale"]
            M = M @ np.diag([s[0], s[1], s[2], 1.0])
        if "rotation" in nd:
            x, y, z, w = nd["rotation"]
            R = np.array([
                [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
            ], dtype=np.float64)
            Rm = np.eye(4, dtype=np.float64)
            Rm[:3, :3] = R
            M = Rm @ M
        if "translation" in nd:
            t = nd["translation"]
            Tm = np.eye(4, dtype=np.float64)
            Tm[:3, 3] = t
            M = Tm @ M
        return M

    V_all, N_all, UV_all, F_all, MID_all = [], [], [], [], []
    has_uv = True
    base = 0

    def walk(ni: int, parent_M: np.ndarray) -> None:
        nonlocal base, has_uv
        nd = g["nodes"][ni]
        M = parent_M @ node_mat(nd)
        if "mesh" in nd:
            skinned = "skin" in nd
            R_n = np.linalg.inv(M[:3, :3]).T if not skinned else np.eye(3)
            mesh_obj = g["meshes"][nd["mesh"]]
            nd_name = str(nd.get("name") or "")
            ms_name = str(mesh_obj.get("name") or "")
            for pr in mesh_obj["primitives"]:
                at = pr["attributes"]
                v = acc(at["POSITION"]).astype(np.float64)
                n = acc(at["NORMAL"]).astype(np.float64) if "NORMAL" in at else np.zeros_like(v)
                if not skinned:
                    v = v @ M[:3, :3].T + M[:3, 3]
                    n = n @ R_n.T
                n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
                if "TEXCOORD_0" in at:
                    uv = acc(at["TEXCOORD_0"]).astype(np.float64)
                else:
                    has_uv = False
                    uv = np.zeros((len(v), 2), dtype=np.float64)
                f = (
                    acc(pr["indices"]).astype(np.int64).reshape(-1, 3) + base
                    if "indices" in pr
                    else np.arange(len(v), dtype=np.int64).reshape(-1, 3) + base
                )
                raw_mid = int(pr.get("material", 0)) if pr.get("material") is not None else 0
                mid = resolve_mat_id(raw_mid, nd_name, ms_name)
                V_all.append(v)
                N_all.append(n)
                UV_all.append(uv)
                F_all.append(f)
                MID_all.append(np.full(len(f), mid, dtype=np.int32))
                base += len(v)
        for ch in nd.get("children", []):
            walk(ch, M)

    for root in g["scenes"][g.get("scene", 0)]["nodes"]:
        walk(root, np.eye(4))

    V = np.concatenate(V_all, axis=0)
    N = np.concatenate(N_all, axis=0)
    F = np.concatenate(F_all, axis=0)
    UV = np.concatenate(UV_all, axis=0)
    MID = np.concatenate(MID_all, axis=0)

    # Auto-recover Parahuman semantic part IDs & unpacked UVs from parametric_parts.json when
    # reading a merged `vdtm.outer_shell` GLB (produced by `parahuman-proxy` + `cloth-drape` + `attach_helmet.py`).
    if mat_names and (mat_names[0] in ("vdtm.outer_shell", "mat_0", "default")):
        glb_p = Path(glb_path).resolve()
        parts_cand = next(
            (p for p in (
                glb_p.parent / "parametric_parts.json",
                glb_p.parents[2] / "orbit/vdtm/parametric_parts.json" if len(glb_p.parents) > 2 else glb_p.parent / "_none",
            ) if p.exists()),
            None,
        )
        if parts_cand is not None:
            pmeta = json.loads(parts_cand.read_text())
            pranges = pmeta.get("part_ranges") or []
            p0_tris = int((MID == 0).sum())
            expected_tris = sum(int(pr.get("triCount", 0)) for pr in pranges)
            if pranges and expected_tris == p0_tris:
                # Preserve any extra primitives attached after primitive 0 (e.g. hair, beard, hat)
                new_names: List[str] = []
                name_to_id: Dict[str, int] = {}

                def _gid(lbl: str) -> int:
                    if lbl not in name_to_id:
                        name_to_id[lbl] = len(new_names)
                        new_names.append(lbl)
                    return name_to_id[lbl]

                new_MID = np.empty_like(MID)
                # Map primitive 0 triangles via part_ranges (group tiny eye/cap pieces cleanly)
                for pr in pranges:
                    nm = str(pr["name"])
                    if nm in ("body.skin", "hair.eyebrows"):
                        lbl = "skin"
                    elif nm.startswith(("sclera.", "iris.", "pupil.", "mouth.")):
                        lbl = "eyes"
                    elif nm.endswith(".cap"):
                        lbl = nm[:-4]
                    else:
                        lbl = nm
                    ts, tc = int(pr["triStart"]), int(pr["triCount"])
                    new_MID[ts : ts + tc] = _gid(lbl)
                    uvr = pr.get("uvRect")
                    if uvr and nm in ("body.skin", "garment.trousers", "garment.shirt", "garment.tunic",
                                      "garment.waistcoat", "garment.coat", "garment.poncho", "garment.cloak",
                                      "garment.boots", "wardrobe.neck", "wardrobe.boots"):
                        u0, v0, u1, v1 = [float(x) for x in uvr]
                        vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
                        UV[vs : vs + vc, 0] = np.clip((UV[vs : vs + vc, 0] - u0) / max(u1 - u0, 1e-4), 0.0, 1.0)
                        UV[vs : vs + vc, 1] = np.clip((UV[vs : vs + vc, 1] - v0) / max(v1 - v0, 1e-4), 0.0, 1.0)
                # Re-map any attached primitives after primitive 0
                if p0_tris < len(MID):
                    for old_mid in range(1, len(mat_names)):
                        m_old = MID == old_mid
                        if np.any(m_old):
                            new_MID[m_old] = _gid(mat_names[old_mid])
                MID = new_MID
                mat_names = new_names

    if transform_json is not None and Path(transform_json).exists():
        T = json.loads(Path(transform_json).read_text())
        s = float(T["scale"])
        R = np.asarray(T["rotation"], dtype=np.float64)
        t = np.asarray(T["translation"], dtype=np.float64)
        V = s * (V @ R.T) + t[None, :]
        if float(np.linalg.norm(N, axis=1).mean()) < 0.5:
            N = vertex_normals(V, F)
        else:
            N = N @ R.T
            N /= np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-12)
    else:
        N = vertex_normals(V, F)

    return {
        "V": V.astype(np.float32),
        "N": N.astype(np.float32),
        "F": F.astype(np.int64),
        "UV": UV.astype(np.float32),
        "mat_ids": MID.astype(np.int32),
        "mat_names": mat_names,
        "has_uv": bool(has_uv),
    }


# ── 2. UV unwrapping & clean atlas packing ───────────────────────────────────

def inspect_uv_quality(
    UV: np.ndarray,
    F: np.ndarray,
    mat_ids: Optional[np.ndarray] = None,
    *,
    grid_res: int = 128,
) -> Dict[str, Any]:
    """Detect tiled, out-of-range, or overlapping UV islands within any material slot.

    Uses pure vectorized NumPy (<10 ms for 60K tris). A valid non-overlapping UV layout
    packed in [0, 1]^2 has `total_uv_area <= 1.0` per material and `overlap_ratio <= ~1.15`.
    Multi-garment meshes joined into one primitive commonly have `total_uv_area >> 1.15`
    or `overlap_ratio > 1.35`, which silently corrupts multi-view albedo baking (-10 dB PSNR)
    unless auto-repacked.
    """
    if len(F) == 0 or len(UV) == 0:
        return {
            "needs_unwrap": True,
            "reason": "empty_mesh",
            "out_of_range_frac": 0.0,
            "max_mat_uv_area": 0.0,
            "max_overlap_ratio": 0.0,
        }

    uv = np.asarray(UV, dtype=np.float64)
    if not np.all(np.isfinite(uv)):
        return {
            "needs_unwrap": True,
            "reason": "non_finite_uv",
            "out_of_range_frac": 1.0,
            "max_mat_uv_area": 0.0,
            "max_overlap_ratio": 0.0,
        }

    oob = (uv[:, 0] < -0.05) | (uv[:, 0] > 1.05) | (uv[:, 1] < -0.05) | (uv[:, 1] > 1.05)
    out_of_range_frac = float(np.mean(oob))

    if mat_ids is None or len(mat_ids) != len(F):
        mids = np.zeros(len(F), dtype=np.int32)
    else:
        mids = np.asarray(mat_ids, dtype=np.int32)

    max_mat_area = 0.0
    max_overlap_ratio = 0.0
    degenerate_mats = 0
    checked_mats = 0

    for mid in np.unique(mids):
        fm = F[mids == mid]
        if len(fm) < 16:
            continue
        checked_mats += 1
        p0 = uv[fm[:, 0]]
        p1 = uv[fm[:, 1]]
        p2 = uv[fm[:, 2]]
        # 2D unsigned triangle area in UV space
        tri_area = 0.5 * np.abs(
            (p1[:, 0] - p0[:, 0]) * (p2[:, 1] - p0[:, 1])
            - (p2[:, 0] - p0[:, 0]) * (p1[:, 1] - p0[:, 1])
        )
        total_area = float(tri_area.sum())
        max_mat_area = max(max_mat_area, total_area)
        if total_area < 1e-4:
            degenerate_mats += 1
            continue

        # Exact occupied UV area on a grid_res x grid_res binary mask via C-accelerated
        # polygon rasterization (accurate for both huge coarse quads and 60K-tri meshes).
        from PIL import ImageDraw
        occ = Image.new("L", (grid_res, grid_res), 0)
        draw = ImageDraw.Draw(occ)
        q0 = np.clip(np.round(p0 * (grid_res - 1)).astype(np.int32), 0, grid_res - 1)
        q1 = np.clip(np.round(p1 * (grid_res - 1)).astype(np.int32), 0, grid_res - 1)
        q2 = np.clip(np.round(p2 * (grid_res - 1)).astype(np.int32), 0, grid_res - 1)
        # Keep in-bounds tris; for very dense meshes, rasterize all tris (fast in C)
        inb = (
            (p0[:, 0] >= -0.02) & (p0[:, 0] <= 1.02) & (p0[:, 1] >= -0.02) & (p0[:, 1] <= 1.02)
            & (p1[:, 0] >= -0.02) & (p1[:, 0] <= 1.02) & (p1[:, 1] >= -0.02) & (p1[:, 1] <= 1.02)
            & (p2[:, 0] >= -0.02) & (p2[:, 0] <= 1.02) & (p2[:, 1] >= -0.02) & (p2[:, 1] <= 1.02)
        )
        idxs = np.flatnonzero(inb)
        for ti in idxs:
            draw.polygon(
                [
                    (int(q0[ti, 0]), int(q0[ti, 1])),
                    (int(q1[ti, 0]), int(q1[ti, 1])),
                    (int(q2[ti, 0]), int(q2[ti, 1])),
                ],
                fill=255,
            )
        unique_area = float(np.mean(np.asarray(occ, dtype=np.uint8) > 0))
        if unique_area > 1e-4:
            inb_area = float(tri_area[inb].sum())
            ratio = inb_area / unique_area
            max_overlap_ratio = max(max_overlap_ratio, ratio)

    reason = "ok"
    needs_unwrap = False
    if checked_mats > 0 and degenerate_mats == checked_mats:
        needs_unwrap = True
        reason = "degenerate_uv_area"
    elif out_of_range_frac > 0.05:
        needs_unwrap = True
        reason = f"tiled_or_oob_uv({out_of_range_frac:.3f})"
    elif max_mat_area > 1.15:
        needs_unwrap = True
        reason = f"uv_area_overflow({max_mat_area:.2f})"
    elif max_overlap_ratio > 1.45:
        needs_unwrap = True
        reason = f"uv_overlap({max_overlap_ratio:.2f}x)"

    return {
        "needs_unwrap": needs_unwrap,
        "reason": reason,
        "out_of_range_frac": round(out_of_range_frac, 4),
        "max_mat_uv_area": round(max_mat_area, 4),
        "max_overlap_ratio": round(max_overlap_ratio, 4),
    }


def unwrap_glb_with_blender(
    glb_path: Path,
    out_glb: Path,
    angle_limit_deg: float = 84.0,
    island_margin: float = 0.0006,
    weld_dist: float = 0.0004,
    strip_tiny_floaters: bool = True,
) -> bool:
    """Use headless Blender seam-weld + Smart UV Project (and optional micro-floater strip) for crisp UV packing."""
    blender = shutil.which("blender")
    if not blender:
        return False
    out_glb.parent.mkdir(parents=True, exist_ok=True)
    script = f"""
import bpy, bmesh, math
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath={str(glb_path)!r})
for obj in list(bpy.context.scene.objects):
    if obj.type == 'MESH' and len(obj.data.polygons) < 200:
        bpy.data.objects.remove(obj, do_unlink=True)
for obj in bpy.context.scene.objects:
    if obj.type == 'MESH':
        bpy.ops.object.select_all(action='DESELECT')
        obj.select_set(True)
        bpy.context.view_layer.objects.active = obj
        if {bool(strip_tiny_floaters)!r} and len(obj.data.polygons) > 500:
            bm = bmesh.new()
            bm.from_mesh(obj.data)
            bm.verts.ensure_lookup_table()
            visited = set()
            drop_verts = []
            for v in bm.verts:
                if v.index in visited:
                    continue
                stack = [v]
                comp = []
                visited.add(v.index)
                while stack:
                    cur = stack.pop()
                    comp.append(cur)
                    for e in cur.link_edges:
                        o = e.other_vert(cur)
                        if o.index not in visited:
                            visited.add(o.index)
                            stack.append(o)
                if len(comp) < 28:
                    drop_verts.extend(comp)
            if drop_verts and len(drop_verts) < int(0.05 * len(bm.verts)):
                bmesh.ops.delete(bm, geom=drop_verts, context='VERTS')
                bm.to_mesh(obj.data)
            bm.free()
        while len(obj.data.uv_layers) > 0:
            obj.data.uv_layers.remove(obj.data.uv_layers[0])
        obj.data.uv_layers.new(name='UVMap')
        bpy.ops.object.mode_set(mode='EDIT')
        bpy.ops.mesh.select_all(action='SELECT')
        bpy.ops.mesh.remove_doubles(threshold={float(weld_dist)})
        bpy.ops.uv.smart_project(
            angle_limit=math.radians({float(angle_limit_deg)}),
            island_margin={float(island_margin)},
            area_weight=1.0,
            correct_aspect=True,
            scale_to_bounds=True,
        )
        bpy.ops.object.mode_set(mode='OBJECT')
bpy.ops.export_scene.gltf(filepath={str(out_glb)!r}, export_format='GLB', export_texcoords=True, export_normals=True)
"""
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False) as tf:
        tf.write(script)
        py_path = Path(tf.name)
    try:
        res = subprocess.run([blender, "--background", "--python", str(py_path)], capture_output=True, text=True, timeout=180)
        return res.returncode == 0 and out_glb.exists()
    finally:
        py_path.unlink(missing_ok=True)


def build_box_atlas_uvs(V: np.ndarray, F: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Pure-NumPy fallback 6-face orthographic box-chart UV unwrapper (split per-triangle vertices).

    Zero overlap between front/back/left/right/top/bottom charts — guarantees tests & headless runs
    always succeed even without Blender.
    """
    v0, v1, v2 = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    fn /= np.maximum(np.linalg.norm(fn, axis=1, keepdims=True), 1e-9)
    abs_n = np.abs(fn)
    dom = np.argmax(abs_n, axis=1)  # 0=x, 1=y, 2=z
    sign = np.where(fn[np.arange(len(fn)), dom] >= 0, 0, 1)
    chart = dom * 2 + sign  # 0..5 -> pack into 3x2 grid

    lo, hi = V.min(axis=0), V.max(axis=0)
    span = np.maximum(hi - lo, 1e-4)
    vn = (V - lo[None, :]) / span[None, :]

    # Split vertices per triangle corner so chart seams never stretch
    new_V = V[F.reshape(-1)].astype(np.float32)
    new_F = np.arange(len(new_V), dtype=np.int64).reshape(-1, 3)
    uv = np.zeros((len(new_V), 2), dtype=np.float32)
    margin = 0.03

    for ch in range(6):
        mask = chart == ch
        if not np.any(mask):
            continue
        tri_idx = np.flatnonzero(mask)
        corners = (tri_idx[:, None] * 3 + np.arange(3)[None, :]).reshape(-1)
        pts = vn[F[tri_idx].reshape(-1)]
        if ch in (0, 1):      # +/-X -> (z, y)
            lu, lv = pts[:, 2], 1.0 - pts[:, 1]
        elif ch in (2, 3):    # +/-Y -> (x, z)
            lu, lv = pts[:, 0], pts[:, 2]
        else:                 # +/-Z -> (x, y)
            lu, lv = pts[:, 0], 1.0 - pts[:, 1]
        col, row = ch % 3, ch // 3
        uv[corners, 0] = (col + margin + (1.0 - 2.0 * margin) * np.clip(lu, 0.0, 1.0)) / 3.0
        uv[corners, 1] = (row + margin + (1.0 - 2.0 * margin) * np.clip(lv, 0.0, 1.0)) / 2.0

    return new_V, new_F, uv


def _treemap_partition(
    items: List[Tuple[int, float]],
    x0: float,
    y0: float,
    w: float,
    h: float,
) -> Dict[int, Tuple[float, float, float, float]]:
    """Deterministic binary-split area-weighted rectangle packer (zero overlap, 100% fill)."""
    if not items:
        return {}
    if len(items) == 1:
        return {items[0][0]: (x0, y0, w, h)}
    items_s = sorted(items, key=lambda kv: -kv[1])
    total = sum(max(wt, 1e-6) for _, wt in items_s)
    acc = 0.0
    split = 1
    best_diff = 1e9
    for idx in range(1, len(items_s)):
        acc += max(items_s[idx - 1][1], 1e-6)
        diff = abs(acc - 0.5 * total)
        if diff < best_diff:
            best_diff = diff
            split = idx
    left, right = items_s[:split], items_s[split:]
    frac = sum(max(wt, 1e-6) for _, wt in left) / max(total, 1e-6)
    frac = max(0.08, min(0.92, frac))
    out: Dict[int, Tuple[float, float, float, float]] = {}
    if w >= h:
        w1 = w * frac
        out.update(_treemap_partition(left, x0, y0, w1, h))
        out.update(_treemap_partition(right, x0 + w1, y0, w - w1, h))
    else:
        h1 = h * frac
        out.update(_treemap_partition(left, x0, y0, w, h1))
        out.update(_treemap_partition(right, x0, y0 + h1, w, h - h1))
    return out


def compute_visible_triangle_mask(
    body_V: np.ndarray,
    body_F: np.ndarray,
    full_V: np.ndarray,
    full_F: np.ndarray,
    views: Sequence[Dict[str, Any]],
    *,
    probe_size: int = 256,
    tol_frac: float = 0.004,
) -> np.ndarray:
    """Return boolean mask [len(body_F)] of body triangles visible in >=1 training camera (with 1-ring safety margin).

    Permanently occluded interior triangles (e.g. inner torso skin buried under shirt+coat) are routed to a
    compact 3% fallback corner during UV packing rather than deleted, keeping animated meshes 100% watertight
    while dedicating ~97% of the 2K atlas strictly to visible outer surfaces.
    """
    import open3d as o3d

    if len(body_F) == 0 or not views:
        return np.ones(len(body_F), dtype=bool)

    H = max(float(full_V[:, 1].max() - full_V[:, 1].min()), 1e-3)
    tol = tol_frac * H

    body_scene = o3d.t.geometry.RaycastingScene()
    body_scene.add_triangles(o3d.core.Tensor(body_V.astype(np.float32)), o3d.core.Tensor(body_F.astype(np.uint32)))
    full_scene = o3d.t.geometry.RaycastingScene()
    full_scene.add_triangles(o3d.core.Tensor(full_V.astype(np.float32)), o3d.core.Tensor(full_F.astype(np.uint32)))

    vis = np.zeros(len(body_F), dtype=bool)
    u = np.arange(probe_size, dtype=np.float64) + 0.5
    for vw in views:
        vm = np.asarray(vw["viewmat"], dtype=np.float64)
        K_orig = np.asarray(vw["K"], dtype=np.float64)
        orig_sz = max(int(vw["rgba"].shape[0]), 1)
        sc = probe_size / float(orig_sz)
        K = K_orig.copy()
        K[0, :] *= sc
        K[1, :] *= sc
        R, t = vm[:3, :3], vm[:3, 3]
        cam = -R.T @ t
        x = (u - K[0, 2]) / K[0, 0]
        y = (u - K[1, 2]) / K[1, 1]
        d = np.stack(np.broadcast_arrays(x[None, :], y[:, None], np.ones((probe_size, probe_size))), axis=-1) @ R
        d /= np.maximum(np.linalg.norm(d, axis=-1, keepdims=True), 1e-9)
        rays = o3d.core.Tensor(np.concatenate([np.broadcast_to(cam, d.shape), d], axis=-1).astype(np.float32))
        ans_b = body_scene.cast_rays(rays)
        th_b = ans_b["t_hit"].numpy()
        hit_b = np.isfinite(th_b)
        if not np.any(hit_b):
            continue
        ans_f = full_scene.cast_rays(rays)
        th_f = ans_f["t_hit"].numpy()
        # Keep triangle if body hit isn't deeply buried behind another opaque garment
        ok = hit_b & (th_b <= th_f + tol)
        if np.any(ok):
            pids = ans_b["primitive_ids"].numpy()[ok]
            pids = pids[(pids >= 0) & (pids < len(body_F))]
            vis[pids] = True

    # Expand by 1-ring vertex adjacency so grazing silhouette edges stay crisp
    if vis.any() and not vis.all():
        vis_verts = np.zeros(len(body_V), dtype=bool)
        vis_verts[body_F[vis].reshape(-1)] = True
        vis = vis | vis_verts[body_F].any(axis=1)
    return vis


def pack_multimaterial_uvs(
    V: np.ndarray,
    N: np.ndarray,
    F: np.ndarray,
    UV: np.ndarray,
    mat_ids: np.ndarray,
    mat_names: Optional[Sequence[str]] = None,
    visible_tri_mask: Optional[np.ndarray] = None,
    tight_crop_uv: bool = False,
    return_tri_mat_ids: bool = False,
    return_tri_perm: bool = False,
):
    """Pack multi-material overlapping [0,1]^2 UVs into one clean non-overlapping area-weighted atlas.

    - When a `skin` material is present alongside >=2 other materials, allocates `skin` a dedicated
      2x2 quadrant (`[0, 0.5] x [0, 0.5]`, i.e. 1024x1024 on a 2K atlas) for razor-sharp close-up faces.
    - Packs all remaining materials into the other 75% of the atlas via deterministic area-weighted
      treemap partitioning (zero dead grid cells!).
    - When `visible_tri_mask` is supplied, permanently occluded interior triangles are packed into a
      compact 3% fallback strip so visible garments & skin maximize texel density without deleting geometry.
    """
    occ_mask = (~visible_tri_mask) if (visible_tri_mask is not None and (~visible_tri_mask).any() and visible_tri_mask.any()) else None
    eff_mat_ids = mat_ids.astype(np.int32).copy()
    occ_mid = None
    if occ_mask is not None:
        occ_mid = int(eff_mat_ids.max()) + 1
        eff_mat_ids[occ_mask] = occ_mid

    uniq = sorted(int(m) for m in np.unique(eff_mat_ids))
    if len(uniq) <= 1:
        u = np.where((UV[:, 0] >= 0.0) & (UV[:, 0] <= 1.0), UV[:, 0], np.mod(UV[:, 0], 1.0))
        v = np.where((UV[:, 1] >= 0.0) & (UV[:, 1] <= 1.0), UV[:, 1], np.mod(UV[:, 1], 1.0))
        res: Tuple[Any, ...] = (V.copy(), N.copy(), F.copy(), np.stack([u, v], axis=-1).astype(np.float32))
        if return_tri_mat_ids:
            res = (*res, mat_ids.astype(np.int32).copy())
        if return_tri_perm:
            res = (*res, np.arange(len(F), dtype=np.int64))
        return res

    skin_mid = None
    if mat_names:
        for mid in uniq:
            if mid != occ_mid and 0 <= mid < len(mat_names):
                nm = str(mat_names[mid]).lower()
                if nm == "skin" or "body.skin" in nm or nm.startswith("skin"):
                    skin_mid = mid
                    break

    # Compute 3D surface area per material for area-weighted packing
    tri_areas = 0.5 * np.linalg.norm(
        np.cross(V[F[:, 1]].astype(np.float64) - V[F[:, 0]].astype(np.float64),
                 V[F[:, 2]].astype(np.float64) - V[F[:, 0]].astype(np.float64)),
        axis=1,
    )
    mat_area: Dict[int, float] = {}
    for mid in uniq:
        a = float(tri_areas[eff_mat_ids == mid].sum())
        # Keep tiny eye/mouth materials compact so major garments get maximum texels
        nm = str(mat_names[mid]).lower() if (mat_names and mid != occ_mid and 0 <= mid < len(mat_names)) else ""
        if any(k in nm for k in ("eye", "sclera", "iris", "pupil", "mouth")):
            a = max(a, 1e-4) * 0.45
        mat_area[mid] = max(a, 1e-4)

    boxes: Dict[int, Tuple[float, float, float, float]] = {}
    margin = 0.012
    vis_uniq = [m for m in uniq if m != occ_mid]

    # Reserve tiny right-bottom corner [0.85..1.0, 0.85..1.0] (~2.25%) only if occluded tris exist,
    # or pack occluded inside treemap with tiny weight (2.5% of total non-skin area)
    if skin_mid is not None and len(vis_uniq) >= 3:
        boxes[skin_mid] = (0.0, 0.0, 0.5, 0.5)
        others = [m for m in vis_uniq if m != skin_mid]
        other_items = [(m, mat_area[m]) for m in others]
        if occ_mid is not None:
            tot_o = sum(w for _, w in other_items)
            other_items.append((occ_mid, max(tot_o * 0.025, 1e-4)))
        # Split other_items between right-top quadrant [0.5..1.0, 0..0.5] (1/3 of remaining area)
        # and bottom half [0..1.0, 0.5..1.0] (2/3 of remaining area) greedily by weight!
        other_sorted = sorted(other_items, key=lambda kv: -kv[1])
        tot_w = sum(w for _, w in other_sorted)
        target_rt = tot_w / 3.0
        rt_items, bot_items = [], []
        rt_w = 0.0
        for item in other_sorted:
            if not rt_items or (rt_w + item[1] <= target_rt * 1.25 and len(other_sorted) - len(rt_items) > 1):
                rt_items.append(item)
                rt_w += item[1]
            else:
                bot_items.append(item)
        if not bot_items and len(rt_items) > 1:
            bot_items.append(rt_items.pop())
        boxes.update(_treemap_partition(rt_items, 0.5, 0.0, 0.5, 0.5))
        boxes.update(_treemap_partition(bot_items, 0.0, 0.5, 1.0, 0.5))
    else:
        all_items = [(m, mat_area[m] * (2.5 if m == skin_mid else 1.0)) for m in vis_uniq]
        if occ_mid is not None:
            tot_a = sum(w for _, w in all_items)
            all_items.append((occ_mid, max(tot_a * 0.025, 1e-4)))
        boxes.update(_treemap_partition(all_items, 0.0, 0.0, 1.0, 1.0))

    V_out, N_out, F_out, UV_out, MID_out, PERM_out = [], [], [], [], [], []
    base = 0
    for mid in uniq:
        mask_m = eff_mat_ids == mid
        fm = F[mask_m]
        used_v, inv = np.unique(fm.reshape(-1), return_inverse=True)
        sub_V = V[used_v]
        sub_N = N[used_v]
        sub_UV = UV[used_v].copy()
        u = np.where((sub_UV[:, 0] >= 0.0) & (sub_UV[:, 0] <= 1.0), sub_UV[:, 0], np.mod(sub_UV[:, 0], 1.0))
        v = np.where((sub_UV[:, 1] >= 0.0) & (sub_UV[:, 1] <= 1.0), sub_UV[:, 1], np.mod(sub_UV[:, 1], 1.0))
        if tight_crop_uv and mid != occ_mid and len(u) > 3:
            # Re-normalize visible material UVs to fill its allocated rectangle tightly (eliminates empty skin torso margin!)
            u_min, u_max = float(u.min()), float(u.max())
            v_min, v_max = float(v.min()), float(v.max())
            if (u_max - u_min) > 1e-3 and (u_max - u_min) < 0.92:
                u = (u - u_min) / (u_max - u_min)
            if (v_max - v_min) > 1e-3 and (v_max - v_min) < 0.92:
                v = (v - v_min) / (v_max - v_min)
        u0, v0, du, dv = boxes[mid]
        packed_u = u0 + du * (margin + (1.0 - 2.0 * margin) * u)
        packed_v = v0 + dv * (margin + (1.0 - 2.0 * margin) * v)
        V_out.append(sub_V)
        N_out.append(sub_N)
        UV_out.append(np.stack([packed_u, packed_v], axis=-1).astype(np.float32))
        F_out.append(inv.reshape(-1, 3).astype(np.int64) + base)
        MID_out.append(mat_ids[mask_m].astype(np.int32))
        PERM_out.append(np.flatnonzero(mask_m).astype(np.int64))
        base += len(used_v)

    res: Tuple[Any, ...] = (
        np.concatenate(V_out, axis=0),
        np.concatenate(N_out, axis=0),
        np.concatenate(F_out, axis=0),
        np.concatenate(UV_out, axis=0),
    )
    if return_tri_mat_ids:
        res = (*res, np.concatenate(MID_out, axis=0))
    if return_tri_perm:
        res = (*res, np.concatenate(PERM_out, axis=0))
    return res


# ── 3. Principled Body vs Accent Partitioning ────────────────────────────────

def partition_body_and_accent(
    V: np.ndarray,
    F: np.ndarray,
    N: np.ndarray,
    mat_ids: np.ndarray,
    mat_names: Sequence[str],
    *,
    preset: str = "auto",
    accent_parts: Optional[Sequence[str]] = None,
) -> Tuple[np.ndarray, str, Dict[str, Any]]:
    """Partition scaffold triangles into solid PBR body vs targeted BBSplat accents.

    Returns:
        accent_tri_mask: (len(F),) bool mask (True = targeted BBSplat accent, False = opaque body mesh).
        recess_mode:     'drop' (Parahuman multi-primitive with real inner scalp),
                         'recess' (monolithic shell: recess accent verts inward by ~5mm), or
                         'mixed' (drop hair/beard primitives, recess fur/coat-trim zones inward so
                         the underlying body stays sealed with zero alpha holes).
        info:            summary dict (includes optional '_drop_mask' & '_recess_mask' when mixed).
    """
    n_tris = len(F)
    centers = V[F].mean(axis=1)  # [T, 3]
    lo, hi = V.min(axis=0), V.max(axis=0)
    H = max(float(hi[1] - lo[1]), 1e-3)

    # Explicit semantic accent parts selector (e.g. ["hair", "beard", "neck", "coat-trim"])
    parts_clean = [p.strip().lower() for p in (accent_parts or []) if p and p.strip()]
    if parts_clean:
        drop_mask = np.zeros(n_tris, dtype=bool)
        recess_mask = np.zeros(n_tris, dtype=bool)
        matched_mats: List[str] = []
        matched_zones: List[str] = []

        drop_keywords = ("hair", "beard", "wig", "mustache", "brow", "eyelash")
        for token in parts_clean:
            if token in ("coat-trim", "coat-hem", "hem", "coat_trim", "coat_hem"):
                # Select bottom ~14% ragged hem band + narrow front opening edges of outer coat/waistcoat/cloak/tunic.
                # Match on whole word/path tokens (NOT substring!) so "robe" never matches "wardrobe_hat_*"!
                coat_tokens = {"waistcoat", "coat", "cloak", "tunic", "robe", "tabard", "poncho", "overcoat", "trench"}
                coat_mids = [
                    mid for mid, mn in enumerate(mat_names)
                    if bool(set(re.split(r"[^a-z0-9]+", mn.lower())) & coat_tokens)
                ]
                if coat_mids:
                    is_coat = np.isin(mat_ids, coat_mids)
                    coat_v = V[np.unique(F[is_coat].reshape(-1))]
                    c_ymin = float(coat_v[:, 1].min())
                    c_ymax = float(coat_v[:, 1].max())
                    c_h = max(c_ymax - c_ymin, 1e-3)
                    c_cx = float(0.5 * (coat_v[:, 0].min() + coat_v[:, 0].max()))
                    c_cz = float(0.5 * (coat_v[:, 2].min() + coat_v[:, 2].max()))
                    hem_band = is_coat & (centers[:, 1] <= c_ymin + 0.14 * c_h)
                    front_slit = is_coat & (centers[:, 2] >= c_cz + 0.02 * H) & (np.abs(centers[:, 0] - c_cx) <= 0.042 * H)
                    recess_mask |= hem_band | front_slit
                    matched_zones.append(token)
                continue

            if token in ("fur", "neck", "capelet", "mantle", "collar"):
                kws = ("neck", "fur", "capelet", "mantle", "collar", "shawl")
                for mid, mn in enumerate(mat_names):
                    if any(k in mn.lower() for k in kws):
                        recess_mask |= mat_ids == mid
                        if mn not in matched_mats:
                            matched_mats.append(mn)
                continue

            # Generic material substring match (hair/beard -> drop; cloth/armor/other -> recess)
            for mid, mn in enumerate(mat_names):
                low = mn.lower()
                if token in low:
                    if any(dk in low for dk in drop_keywords):
                        drop_mask |= mat_ids == mid
                    else:
                        recess_mask |= mat_ids == mid
                    if mn not in matched_mats:
                        matched_mats.append(mn)

        recess_mask &= ~drop_mask
        accent = drop_mask | recess_mask
        mode_str = "mixed" if (drop_mask.any() and recess_mask.any()) else ("drop" if drop_mask.any() else "recess")
        return accent, mode_str, {
            "mode": "accent_parts",
            "accent_parts": parts_clean,
            "matched_materials": matched_mats,
            "matched_zones": matched_zones,
            "drop_tris": int(drop_mask.sum()),
            "recess_tris": int(recess_mask.sum()),
            "accent_tri_frac": round(float(accent.mean()), 4),
            "accent_tris": int(accent.sum()),
            "body_tris": int((~drop_mask).sum()),
            "_drop_mask": drop_mask,
            "_recess_mask": recess_mask,
        }

    mat_accent = np.zeros(n_tris, dtype=bool)
    matched_mats: List[str] = []
    if len(mat_names) > 1:
        for mid, mname in enumerate(mat_names):
            low = mname.lower()
            if any(kw in low for kw in ACCENT_MAT_KEYWORDS):
                mat_accent |= mat_ids == mid
                matched_mats.append(mname)

    if preset == "material" or (preset == "auto" and mat_accent.any()):
        return mat_accent, "drop", {
            "mode": "material",
            "matched_materials": matched_mats,
            "accent_tri_frac": round(float(mat_accent.mean()), 4),
            "accent_tris": int(mat_accent.sum()),
            "body_tris": int((~mat_accent).sum()),
        }

    # Geometric anatomical zone partition for monolithic UV-less Meshy scaffolds
    yn = (centers[:, 1] - lo[1]) / H
    cx = float(0.5 * (lo[0] + hi[0]))
    cz = float(0.5 * (lo[2] + hi[2]))
    dx = centers[:, 0] - cx
    dz = centers[:, 2] - cz
    r_xz = np.sqrt(dx * dx + dz * dz)

    # Locate head X/Z center from top 10% crown vertices (immune to outstretched trays/staves/shields!)
    crown_v = V[(V[:, 1] - lo[1]) / H > 0.90]
    head_v = V[(V[:, 1] - lo[1]) / H > 0.85]
    x_head_mid = float(np.median(crown_v[:, 0])) if len(crown_v) else cx
    if len(head_v):
        # Filter head_v to within 0.14*H of crown X so tall held props (e.g. tray bottles/staves) don't skew Z
        head_near = head_v[np.abs(head_v[:, 0] - x_head_mid) <= 0.14 * H]
        if len(head_near) >= 8:
            head_v = head_near
    z_head_mid = float(np.median(head_v[:, 2])) if len(head_v) else cz
    z_head_max = float(np.percentile(head_v[:, 2], 96)) if len(head_v) else cz + 0.06 * H
    z_face_cut = z_head_mid + 0.20 * (z_head_max - z_head_mid)
    dx_head = centers[:, 0] - x_head_mid
    dz_head = centers[:, 2] - z_head_mid
    r_head_xz = np.sqrt(dx_head * dx_head + dz_head * dz_head)

    # Protected crisp-face front window (eyes, brows, nose, mouth stay on crisp 2K body mesh!)
    is_face_front = (
        (yn >= 0.855)
        & (yn <= 0.942)
        & (centers[:, 2] >= z_face_cut)
        & (np.abs(dx_head) <= 0.062 * H)
    )

    if preset in ("seated-fur-beard", "seated-fur"):
        # Seated scholar/clutter figure (e.g. npc-161): face sits around yn in [0.76..0.94];
        # protect the crisp 2K eyes/nose/brow window while routing wispy white hair, full beard
        # below mouth/chin, and fluffy fur collar/shoulder trim to 3K volumetric BBSplat cards!
        is_seated_face = (
            (yn >= 0.805)
            & (yn <= 0.935)
            & (centers[:, 2] >= z_face_cut)
            & (np.abs(dx_head) <= 0.085 * H)
        )
        hair_crown = (yn >= 0.925) | ((yn >= 0.785) & (r_head_xz <= 0.165 * H) & (~is_seated_face))
        beard = (yn >= 0.725) & (yn <= 0.825) & (centers[:, 2] >= z_head_mid) & (np.abs(dx_head) <= 0.105 * H)
        fur_collar = (yn >= 0.675) & (yn <= 0.805) & (r_head_xz >= 0.100 * H) & (r_head_xz <= 0.285 * H)
        accent = (hair_crown | beard | fur_collar) & (~is_seated_face)
        used = "seated-fur-beard"
    elif preset in ("knight-fur-cloak", "fur-cloak", "npc-022"):
        # Wavy hair crown/back + thick russet fur shoulder mantle + ragged lower dark-red cloak hem
        hair = (yn >= 0.940) | ((yn >= 0.875) & (r_head_xz <= 0.11 * H) & (~is_face_front))
        fur_front = (yn >= 0.760) & (yn <= 0.868) & (r_head_xz >= 0.110 * H)
        fur_back = (yn >= 0.715) & (yn <= 0.868) & (centers[:, 2] < z_head_mid - 0.015 * H)
        cloak_hem = (yn >= 0.125) & (yn <= 0.345) & (centers[:, 2] < cz - 0.042 * H)
        accent = (hair | fur_front | fur_back | cloak_hem) & (~is_face_front)
        used = "knight-fur-cloak"
    elif preset in ("hair-only", "head-only"):
        # Smooth-hem garments (tailored leather/wool coats, pleated skirts): keep 100% of hem/skirt
        # on crisp 2K PBR mesh and focus all volumetric BBSplat accents strictly on hair/hat/head.
        hair = (yn >= 0.935) | ((yn >= 0.848) & (r_head_xz <= 0.115 * H) & ((centers[:, 2] < z_face_cut) | (yn >= 0.885)))
        accent = hair & (~is_face_front)
        used = "hair-only"
    else:
        # Default humanoid hair + low ponytail (tight around head/neck) + outer flared skirt/tunic hem
        hair = (yn >= 0.935) | ((yn >= 0.848) & (r_head_xz <= 0.115 * H) & ((centers[:, 2] < z_face_cut) | (yn >= 0.885)))
        hem = (yn >= 0.145) & (yn <= 0.215) & (r_xz >= 0.115 * H)
        accent = (hair | hem) & (~is_face_front)
        used = "hair-and-hem"

    return accent, "recess", {
        "mode": "zone",
        "preset": used,
        "accent_tri_frac": round(float(accent.mean()), 4),
        "accent_tris": int(accent.sum()),
        "body_tris": int((~accent).sum()),
    }


# ── 4. 2K Multi-View Body Texture Baker ──────────────────────────────────────

def _rasterize_uv_geometry(
    V: np.ndarray,
    N: np.ndarray,
    F: np.ndarray,
    UV: np.ndarray,
    tex_size: int = 2048,
    recessed_tri_mask: Optional[np.ndarray] = None,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Rasterize mesh triangles into (tex_size, tex_size) world pos, normal, valid, recessed, tri_idx & bary maps."""
    S = int(tex_size)
    world_pos = np.zeros((S, S, 3), dtype=np.float32)
    world_nrm = np.zeros((S, S, 3), dtype=np.float32)
    valid = np.zeros((S, S), dtype=bool)
    recessed = np.zeros((S, S), dtype=bool)
    tri_idx = np.full((S, S), -1, dtype=np.int32)
    bary = np.zeros((S, S, 2), dtype=np.float32)
    has_rec = recessed_tri_mask is not None and len(recessed_tri_mask) == len(F)

    u = np.clip(UV[:, 0], 0.0, 1.0) * (S - 1.0)
    v = np.clip(UV[:, 1], 0.0, 1.0) * (S - 1.0)

    u0, v0 = u[F[:, 0]], v[F[:, 0]]
    u1, v1 = u[F[:, 1]], v[F[:, 1]]
    u2, v2 = u[F[:, 2]], v[F[:, 2]]
    p0, p1, p2 = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
    n0, n1, n2 = N[F[:, 0]], N[F[:, 1]], N[F[:, 2]]

    den = (v1 - v2) * (u0 - u2) + (u2 - u1) * (v0 - v2)
    min_x = np.maximum(0, np.floor(np.minimum(np.minimum(u0, u1), u2)).astype(np.int32))
    max_x = np.minimum(S - 1, np.ceil(np.maximum(np.maximum(u0, u1), u2)).astype(np.int32))
    min_y = np.maximum(0, np.floor(np.minimum(np.minimum(v0, v1), v2)).astype(np.int32))
    max_y = np.minimum(S - 1, np.ceil(np.maximum(np.maximum(v0, v1), v2)).astype(np.int32))

    for t in range(len(F)):
        d = float(den[t])
        if abs(d) < 1e-8:
            continue
        x0, x1 = int(min_x[t]), int(max_x[t])
        y0, y1 = int(min_y[t]), int(max_y[t])
        if x1 < x0 or y1 < y0:
            continue
        xs = np.arange(x0, x1 + 1, dtype=np.float32)
        ys = np.arange(y0, y1 + 1, dtype=np.float32)
        gx, gy = np.meshgrid(xs, ys)
        w0 = ((v1[t] - v2[t]) * (gx - u2[t]) + (u2[t] - u1[t]) * (gy - v2[t])) / d
        w1 = ((v2[t] - v0[t]) * (gx - u2[t]) + (u0[t] - u2[t]) * (gy - v2[t])) / d
        w2 = 1.0 - w0 - w1
        inside = (w0 >= -0.02) & (w1 >= -0.02) & (w2 >= -0.02)
        if not np.any(inside):
            continue
        iy, ix = np.nonzero(inside)
        cw0 = np.clip(w0[iy, ix], 0.0, 1.0)
        cw1 = np.clip(w1[iy, ix], 0.0, 1.0)
        cw2 = np.clip(w2[iy, ix], 0.0, 1.0)
        cs = np.maximum(cw0 + cw1 + cw2, 1e-6)
        bw0 = cw0 / cs
        bw1 = cw1 / cs
        bw2 = cw2 / cs
        pos = bw0[:, None] * p0[t] + bw1[:, None] * p1[t] + bw2[:, None] * p2[t]
        nrm = bw0[:, None] * n0[t] + bw1[:, None] * n1[t] + bw2[:, None] * n2[t]
        nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-6)
        world_pos[y0 + iy, x0 + ix] = pos
        world_nrm[y0 + iy, x0 + ix] = nrm
        valid[y0 + iy, x0 + ix] = True
        tri_idx[y0 + iy, x0 + ix] = t
        bary[y0 + iy, x0 + ix, 0] = bw0
        bary[y0 + iy, x0 + ix, 1] = bw1
        if has_rec and recessed_tri_mask[t]:
            recessed[y0 + iy, x0 + ix] = True

    return world_pos, world_nrm, valid, recessed, tri_idx, bary


def _weld_mesh_vertices(V: np.ndarray, tol: float = 1e-5) -> Tuple[np.ndarray, int]:
    """Weld UV-seam-duplicated vertices at identical 3D positions into topological vertex IDs."""
    q = np.rint(np.asarray(V, dtype=np.float64) / max(tol, 1e-9)).astype(np.int64)
    _, inv = np.unique(q, axis=0, return_inverse=True)
    inv = inv.astype(np.int32)
    return inv, int(inv.max()) + 1 if len(inv) else 0


def _geodesic_harmonic_fill(
    V: np.ndarray,
    N: np.ndarray,
    F: np.ndarray,
    anchor_rgb: np.ndarray,
    anchor_weight: np.ndarray,
    *,
    smooth_low_conf_mask: Optional[np.ndarray] = None,
    smooth_lambda: float = 0.35,
    normal_power: float = 2.0,
) -> np.ndarray:
    """Solve smooth, UV-seam-crossing geodesic harmonic color diffusion on welded 3D mesh topology.

    Unlike Euclidean 3D kNN (which jumps across air gaps like inner arm <-> torso or shawl <-> gown),
    this solves strictly along connected mesh edges with normal-consistency weights so unseen or
    occluder-masked creases inherit smoothly from their own limb/garment surface.
    """
    from scipy import sparse
    from scipy.sparse.linalg import spsolve
    from scipy.spatial import cKDTree

    weld_id, n_w = _weld_mesh_vertices(V, tol=1e-5)
    if n_w == 0:
        return np.zeros((len(V), 3), dtype=np.float32)

    # Aggregate per-vertex positions, normals, and anchor colors onto welded topology
    w_cnt = np.bincount(weld_id, minlength=n_w).astype(np.float64)
    w_pos = np.zeros((n_w, 3), dtype=np.float64)
    w_nrm = np.zeros((n_w, 3), dtype=np.float64)
    w_col_sum = np.zeros((n_w, 3), dtype=np.float64)
    w_anc_w = np.zeros(n_w, dtype=np.float64)
    for c in range(3):
        np.add.at(w_pos[:, c], weld_id, V[:, c])
        np.add.at(w_nrm[:, c], weld_id, N[:, c])
        np.add.at(w_col_sum[:, c], weld_id, anchor_rgb[:, c] * anchor_weight)
    np.add.at(w_anc_w, weld_id, anchor_weight)
    w_pos /= np.maximum(w_cnt[:, None], 1.0)
    w_nrm /= np.maximum(np.linalg.norm(w_nrm, axis=1, keepdims=True), 1e-8)

    w_seen = w_anc_w > 1e-8
    w_rgb_in = np.zeros((n_w, 3), dtype=np.float64)
    if np.any(w_seen):
        w_rgb_in[w_seen] = w_col_sum[w_seen] / w_anc_w[w_seen, None]

    # Build welded triangle edge adjacency graph
    wf = weld_id[F]
    e0 = np.concatenate([wf[:, 0], wf[:, 1], wf[:, 2]])
    e1 = np.concatenate([wf[:, 1], wf[:, 2], wf[:, 0]])
    valid_e = e0 != e1
    e0, e1 = e0[valid_e], e1[valid_e]
    # Undirected symmetric edge list
    u = np.concatenate([e0, e1])
    v = np.concatenate([e1, e0])
    diff = w_pos[u] - w_pos[v]
    elen = np.linalg.norm(diff, axis=1)
    med_e = float(np.median(elen)) if len(elen) else 1e-3
    ndot = np.clip((w_nrm[u] * w_nrm[v]).sum(axis=1), 0.0, 1.0)
    # Normal-aware inverse-length weight (strongly prefers smooth surface continuation over sharp bends)
    ew = (med_e / np.maximum(elen, med_e * 0.1)) * np.maximum(0.06, np.power(ndot, normal_power))

    W_mat = sparse.coo_matrix((ew, (u, v)), shape=(n_w, n_w)).tocsr()
    deg = np.asarray(W_mat.sum(axis=1)).ravel()
    L_mat = sparse.diags(deg) - W_mat

    # Handle completely disconnected components with zero seen vertices via normal-consistent k=8 fallback
    n_comp, comp_labels = sparse.csgraph.connected_components(W_mat, directed=False)
    comp_has_seen = np.zeros(n_comp, dtype=bool)
    if np.any(w_seen):
        comp_has_seen[comp_labels[w_seen]] = True
        orphan_mask = ~comp_has_seen[comp_labels]
        if np.any(orphan_mask):
            seen_idx = np.flatnonzero(w_seen)
            tree = cKDTree(w_pos[seen_idx])
            k = min(8, len(seen_idx))
            dists, nns = tree.query(w_pos[orphan_mask], k=k)
            if k == 1:
                dists = dists[:, None]
                nns = nns[:, None]
            oidx = np.flatnonzero(orphan_mask)
            for li, oi in enumerate(oidx):
                cands = seen_idx[nns[li]]
                nsim = np.maximum(0.05, (w_nrm[cands] * w_nrm[oi][None, :]).sum(axis=1))
                kw = nsim / np.maximum(dists[li], 1e-4)
                w_rgb_in[oi] = (w_rgb_in[cands] * kw[:, None]).sum(axis=0) / max(float(kw.sum()), 1e-8)
                w_seen[oi] = True

    # Anchor diagonal: strong pin on clean-seen vertices, gentle pin on low-conf smoothed vertices, 0 on unseen
    diag_pin = np.zeros(n_w, dtype=np.float64)
    if np.any(w_seen):
        med_deg = float(np.median(deg[deg > 0])) if np.any(deg > 0) else 1.0
        strong_pin = med_deg * 40.0
        diag_pin[w_seen] = strong_pin
        if smooth_low_conf_mask is not None:
            w_low = np.zeros(n_w, dtype=bool)
            np.logical_or.at(w_low, weld_id, smooth_low_conf_mask)
            soft = w_seen & w_low
            diag_pin[soft] = med_deg / max(float(smooth_lambda), 1e-3)
        # Tiny ridge on isolated zero-degree vertices so matrix is strictly SPD
        diag_pin[(deg <= 0) & (~w_seen)] = 1.0

        A = (L_mat + sparse.diags(diag_pin)).tocsc()
        solved = np.zeros((n_w, 3), dtype=np.float64)
        for c in range(3):
            rhs = diag_pin * w_rgb_in[:, c]
            solved[:, c] = spsolve(A, rhs)
        solved = np.clip(solved, 0.0, 1.0).astype(np.float32)
    else:
        solved = np.zeros((n_w, 3), dtype=np.float32)

    return solved[weld_id]


def _render_view_depth_map(
    scene: Any,
    vm: np.ndarray,
    Km: np.ndarray,
    vh: int,
    vw: int,
    ds: int = 4,
) -> np.ndarray:
    """Fast 1/ds-resolution Open3D raycast depth map of the full scaffold for screen-space occluder guarding."""
    import open3d as o3d

    dh, dw = max(1, vh // ds), max(1, vw // ds)
    R, t = vm[:3, :3], vm[:3, 3]
    cam_pos = (-R.T @ t).astype(np.float32)

    # Pixel centers at ds-strided full-res coordinates
    xs = (np.arange(dw, dtype=np.float64) + 0.5) * ds
    ys = (np.arange(dh, dtype=np.float64) + 0.5) * ds
    gx, gy = np.meshgrid(xs, ys)
    fx, fy, cx, cy = float(Km[0, 0]), float(Km[1, 1]), float(Km[0, 2]), float(Km[1, 2])
    dir_cam = np.stack([(gx - cx) / fx, (gy - cy) / fy, np.ones_like(gx)], axis=-1)
    dir_cam /= np.maximum(np.linalg.norm(dir_cam, axis=-1, keepdims=True), 1e-9)
    # Camera-to-world direction = dir_cam @ R (since p_cam = p_w @ R.T + t)
    dir_w = (dir_cam.reshape(-1, 3) @ R).astype(np.float32)
    orig = np.broadcast_to(cam_pos[None, :], dir_w.shape)
    rays = np.concatenate([orig, dir_w], axis=1)
    th = scene.cast_rays(o3d.core.Tensor(rays))["t_hit"].numpy().reshape(dh, dw)
    return np.where(np.isfinite(th), th, np.inf).astype(np.float32)


def bake_body_albedo_atlas(
    body_V: np.ndarray,
    body_F: np.ndarray,
    body_N: np.ndarray,
    body_UV: np.ndarray,
    full_V: np.ndarray,
    full_F: np.ndarray,
    train_views: Sequence[Dict[str, Any]],
    *,
    tex_size: int = 2048,
    body_blend_power: float = 18.0,
    face_blend_power: float = 14.0,
    bleed_px: int = 12,
    vis_tol_frac: float = 0.0025,
    recessed_tri_mask: Optional[np.ndarray] = None,
    recess_vis_tol_frac: Optional[float] = None,
    occ_margin_px: int = 12,
    occ_depth_drop_frac: float = 0.013,
    geodesic_fill: bool = True,
) -> Tuple[np.ndarray, Dict[str, Any]]:
    """Bake a crisp 2K multi-view albedo atlas strictly from training views via Open3D ray-visibility.

    Systemic inner-limb / crease / behind-prop bleed guards:
    1. Screen-space foreground-occluder depth-discontinuity guard (`occ_margin_px`, `occ_depth_drop_frac`):
       detects pixels sitting near a closer foreground silhouette (arm in front of torso, shawl in front of
       gown, fingers in front of dress, chin over neck) and isolates them into a fallback buffer so unobstructed
       views win cleanly with zero silhouette-drift color smear.
    2. Welded topological geodesic mesh-surface harmonic diffusion (`geodesic_fill`): fills unseen or
       occluder-only creases smoothly along the connected 3D mesh surface (crossing UV seams, never jumping
       across empty air gaps like inner arm <-> shirt or shawl <-> gown), eliminating jagged k=1 Voronoi patches.
    3. Moderate view feathering (`body_blend_power=18`) + gentle normal-aware smoothing on low-confidence
       grazing creases only (preserving razor-sharp face/detail regions untouched).
    """
    import open3d as o3d

    # Visibility scene uses the FULL scaffold so occlusion matches training renders accurately
    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(
        o3d.core.Tensor(np.asarray(full_V, dtype=np.float32)),
        o3d.core.Tensor(np.asarray(full_F, dtype=np.uint32)),
    )

    world_pos, world_nrm, valid, recessed_map, tri_idx_map, bary_map = _rasterize_uv_geometry(
        body_V, body_N, body_F, body_UV, tex_size=tex_size, recessed_tri_mask=recessed_tri_mask
    )
    vy, vx = np.nonzero(valid)
    pts = world_pos[vy, vx].astype(np.float64)
    nrm = world_nrm[vy, vx].astype(np.float64)
    is_rec = recessed_map[vy, vx]
    t_ids = tri_idx_map[vy, vx]
    bw0 = bary_map[vy, vx, 0].astype(np.float64)
    bw1 = bary_map[vy, vx, 1].astype(np.float64)
    bw2 = np.clip(1.0 - bw0 - bw1, 0.0, 1.0)
    n_tex = len(vy)

    lo, hi = full_V.min(axis=0), full_V.max(axis=0)
    H = max(float(hi[1] - lo[1]), 1e-3)
    rec_tol_f = float(recess_vis_tol_frac) if recess_vis_tol_frac is not None else float(vis_tol_frac)
    tol_per_tex = np.where(is_rec, rec_tol_f * H, float(vis_tol_frac) * H)
    occ_drop_m = float(occ_depth_drop_frac) * H
    head_y_lo = float(hi[1] - 0.18 * H)
    head_y_hi = float(hi[1] - 0.11 * H)
    t_head = np.clip((pts[:, 1] - head_y_lo) / max(head_y_hi - head_y_lo, 1e-4), 0.0, 1.0)
    power = (body_blend_power * (1.0 - t_head) + face_blend_power * t_head).astype(np.float32)

    # Two-tier accumulation:
    # - clean: unobstructed (no closer foreground occluder within occ_margin_px), non-grazing (cos >= 0.30), interior (din >= 4)
    # - fallback: grazing / near-occluder samples used only if a texel has zero clean views AND isn't severe bleed
    rgb_clean = np.zeros((n_tex, 3), dtype=np.float64)
    w_clean = np.zeros(n_tex, dtype=np.float64)
    rgb_fb = np.zeros((n_tex, 3), dtype=np.float64)
    w_fb = np.zeros(n_tex, dtype=np.float64)
    max_cos_clean = np.zeros(n_tex, dtype=np.float32)
    occ_rejected_samples = 0
    total_vis_samples = 0

    chunk = 200_000
    depth_ds = 4
    occ_filter_size = max(3, 2 * int(round(max(occ_margin_px, 0) / float(depth_ds))) + 1)

    for view in train_views:
        lin_rgb, solid, dist_in = _clean_view_rim(view["rgba"], erode_px=2)
        vh, vw = lin_rgb.shape[:2]
        vm = np.asarray(view["viewmat"], dtype=np.float64)
        Km = np.asarray(view["K"], dtype=np.float64)
        R, t = vm[:3, :3], vm[:3, 3]
        cam_pos = -R.T @ t

        # Screen-space foreground-occluder depth map (1/4 res, ~0.04s/view)
        z_min_local = None
        if occ_margin_px > 0 and occ_drop_m > 0:
            z_map = _render_view_depth_map(scene, vm, Km, vh, vw, ds=depth_ds)
            z_min_local = ndimage.minimum_filter(z_map, size=occ_filter_size)

        v_name = str(view.get("name", "")).lower()
        v_weight = 2.0 if any(k in v_name for k in ("face", "head", "upper")) else 1.0

        to_cam = cam_pos[None, :] - pts
        dist = np.linalg.norm(to_cam, axis=1)
        v_dir = to_cam / np.maximum(dist[:, None], 1e-9)
        cos_ang = (nrm * v_dir).sum(axis=1)
        p_cam = pts @ R.T + t[None, :]
        z = p_cam[:, 2]

        ok = (cos_ang > 0.22) & (z > 1e-4)
        if not np.any(ok):
            continue
        idx = np.flatnonzero(ok)
        inv_z = 1.0 / z[idx]
        ux = Km[0, 0] * p_cam[idx, 0] * inv_z + Km[0, 2] - 0.5
        uy = Km[1, 1] * p_cam[idx, 1] * inv_z + Km[1, 2] - 0.5
        in_b = (ux >= 1.5) & (ux <= vw - 2.5) & (uy >= 1.5) & (uy <= vh - 2.5)
        if not np.any(in_b):
            continue
        idx, ux, uy = idx[in_b], ux[in_b], uy[in_b]

        ix = np.clip(np.rint(ux).astype(np.int32), 0, vw - 1)
        iy = np.clip(np.rint(uy).astype(np.int32), 0, vh - 1)
        din = dist_in[iy, ix]
        fg = solid[iy, ix] & (din >= 2.0)
        if not np.any(fg):
            continue
        idx, ux, uy, din = idx[fg], ux[fg], uy[fg], din[fg]

        # Open3D ray-cast visibility in chunks
        vis = np.zeros(len(idx), dtype=bool)
        for s0 in range(0, len(idx), chunk):
            s1 = min(len(idx), s0 + chunk)
            sub_idx = idx[s0:s1]
            r_dir = (pts[sub_idx] - cam_pos[None, :]) / np.maximum(dist[sub_idx, None], 1e-9)
            orig = np.broadcast_to(cam_pos.astype(np.float32), (len(sub_idx), 3))
            rays = np.concatenate([orig, r_dir.astype(np.float32)], axis=1)
            th = scene.cast_rays(o3d.core.Tensor(rays))["t_hit"].numpy()
            vis[s0:s1] = np.isfinite(th) & (th >= dist[sub_idx] - tol_per_tex[sub_idx])

        if not np.any(vis):
            continue
        idx, ux, uy, din = idx[vis], ux[vis], uy[vis], din[vis]
        total_vis_samples += len(idx)

        # Check foreground-occluder proximity in screen space
        near_occ = np.zeros(len(idx), dtype=bool)
        if z_min_local is not None:
            dh, dw = z_min_local.shape
            dx_q = np.clip((ux / float(depth_ds)).astype(np.int32), 0, dw - 1)
            dy_q = np.clip((uy / float(depth_ds)).astype(np.int32), 0, dh - 1)
            z_near = z_min_local[dy_q, dx_q]
            near_occ = np.isfinite(z_near) & ((dist[idx] - z_near) > occ_drop_m)
            occ_rejected_samples += int(near_occ.sum())

        col = _bilinear_px(lin_rgb, ux, uy)
        px_density = float(Km[0, 0] / max(float(np.median(dist[idx])), 0.2)) / 2000.0
        edge_w = np.clip((din - 2.0) / 5.0, 0.15, 1.0)
        c_ang = np.maximum(cos_ang[idx], 1e-4)
        w = v_weight * max(px_density, 0.5) * np.power(c_ang, power[idx]) * edge_w

        # Clean tier: away from foreground occluder discontinuity, non-grazing, away from outer silhouette rim
        is_clean = (~near_occ) & (c_ang >= 0.30) & (din >= 4.0)
        if np.any(is_clean):
            ci = idx[is_clean]
            cw = w[is_clean]
            rgb_clean[ci] += col[is_clean] * cw[:, None]
            w_clean[ci] += cw
            max_cos_clean[ci] = np.maximum(max_cos_clean[ci], c_ang[is_clean].astype(np.float32))

        # Fallback tier: non-occluder grazing/rim samples (strictly exclude near_occ so shawl/shirt bleed never leaks!)
        is_fb = (~near_occ) & (~is_clean)
        if np.any(is_fb):
            fi = idx[is_fb]
            fw = w[is_fb]
            rgb_fb[fi] += col[is_fb] * fw[:, None]
            w_fb[fi] += fw

    seen_clean = w_clean > 1e-8
    seen_fb = (~seen_clean) & (w_fb > 1e-8)
    seen = seen_clean | seen_fb

    tex_rgb = np.zeros((n_tex, 3), dtype=np.float32)
    if np.any(seen_clean):
        tex_rgb[seen_clean] = (rgb_clean[seen_clean] / w_clean[seen_clean, None]).astype(np.float32)
    if np.any(seen_fb):
        tex_rgb[seen_fb] = (rgb_fb[seen_fb] / w_fb[seen_fb, None]).astype(np.float32)

    atlas_lin = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    seen_map = np.zeros((tex_size, tex_size), dtype=bool)
    if np.any(seen):
        atlas_lin[vy[seen], vx[seen]] = tex_rgb[seen]
        seen_map[vy[seen], vx[seen]] = True

    # Geodesic mesh-surface harmonic fill + subtle low-confidence crease smoothing
    if np.any(seen):
        unseen_mask_1d = ~seen
        if geodesic_fill and len(body_F) > 0:
            # Map clean/seen texel colors onto mesh vertices for topological geodesic solve
            n_v = len(body_V)
            v_col_sum = np.zeros((n_v, 3), dtype=np.float64)
            v_w_sum = np.zeros(n_v, dtype=np.float64)
            v_clean_w = np.zeros(n_v, dtype=np.float64)

            s_idx = np.flatnonzero(seen)
            st = t_ids[s_idx]
            ok_t = st >= 0
            s_idx, st = s_idx[ok_t], st[ok_t]
            # Weight clean texels much higher than fallback grazing texels
            tw = np.where(seen_clean[s_idx], 1.0, 0.25)
            f0, f1, f2 = body_F[st, 0], body_F[st, 1], body_F[st, 2]
            b0, b1, b2 = bw0[s_idx] * tw, bw1[s_idx] * tw, bw2[s_idx] * tw
            sc = tex_rgb[s_idx].astype(np.float64)
            for fv, bv in ((f0, b0), (f1, b1), (f2, b2)):
                np.add.at(v_w_sum, fv, bv)
                for c in range(3):
                    np.add.at(v_col_sum[:, c], fv, sc[:, c] * bv)
                np.add.at(v_clean_w, fv, np.where(seen_clean[s_idx], bv, 0.0))

            v_seen = v_w_sum > 1e-8
            v_rgb_anchor = np.zeros((n_v, 3), dtype=np.float64)
            v_rgb_anchor[v_seen] = v_col_sum[v_seen] / v_w_sum[v_seen, None]

            # Identify grazing/fallback-only low-confidence vertices for subtle surface smoothing
            # (never smooth well-seen frontal areas like face, eyes, belt buckles!)
            low_conf_v = (~v_seen) | (v_clean_w < 0.15 * np.maximum(v_w_sum, 1e-8))
            solved_v_rgb = _geodesic_harmonic_fill(
                body_V, body_N, body_F, v_rgb_anchor, v_w_sum,
                smooth_low_conf_mask=low_conf_v, smooth_lambda=0.45,
            )

            # Fill every unseen texel via smooth barycentric interpolation of geodesic vertex solution
            if np.any(unseen_mask_1d):
                u_idx = np.flatnonzero(unseen_mask_1d)
                ut = t_ids[u_idx]
                ok_u = ut >= 0
                if np.any(ok_u):
                    u_ok = u_idx[ok_u]
                    ut_ok = ut[ok_u]
                    c_fill = (
                        bw0[u_ok, None] * solved_v_rgb[body_F[ut_ok, 0]]
                        + bw1[u_ok, None] * solved_v_rgb[body_F[ut_ok, 1]]
                        + bw2[u_ok, None] * solved_v_rgb[body_F[ut_ok, 2]]
                    )
                    atlas_lin[vy[u_ok], vx[u_ok]] = np.clip(c_fill * 0.96, 0.0, 1.0).astype(np.float32)

            # Softly blend fallback-only (grazing) texels 50% toward the smooth geodesic surface to eliminate sawtooth edges
            if np.any(seen_fb):
                fb_idx = np.flatnonzero(seen_fb)
                ft = t_ids[fb_idx]
                ok_f = ft >= 0
                if np.any(ok_f):
                    f_ok = fb_idx[ok_f]
                    ft_ok = ft[ok_f]
                    c_geo = (
                        bw0[f_ok, None] * solved_v_rgb[body_F[ft_ok, 0]]
                        + bw1[f_ok, None] * solved_v_rgb[body_F[ft_ok, 1]]
                        + bw2[f_ok, None] * solved_v_rgb[body_F[ft_ok, 2]]
                    )
                    atlas_lin[vy[f_ok], vx[f_ok]] = np.clip(
                        0.50 * atlas_lin[vy[f_ok], vx[f_ok]] + 0.50 * c_geo, 0.0, 1.0
                    ).astype(np.float32)
        elif np.any(unseen_mask_1d):
            from scipy.spatial import cKDTree
            seen_xyz = pts[seen].astype(np.float64)
            tree_3d = cKDTree(seen_xyz)
            _, nn_3d = tree_3d.query(pts[unseen_mask_1d].astype(np.float64), k=1)
            atlas_lin[vy[unseen_mask_1d], vx[unseen_mask_1d]] = tex_rgb[seen][nn_3d] * 0.94

        gutter = ~valid
        if np.any(gutter):
            # Full-atlas Voronoi pull from nearest valid texel (eliminates black mip/seam cracks)
            _, g_donor = ndimage.distance_transform_edt(~valid, return_indices=True)
            atlas_lin[gutter] = atlas_lin[g_donor[0][gutter], g_donor[1][gutter]]

    atlas_u8 = np.clip(np.rint(_linear_to_srgb(atlas_lin) * 255.0), 0, 255).astype(np.uint8)
    stats = {
        "tex_size": int(tex_size),
        "valid_texels": int(n_tex),
        "seen_frac": round(float(seen.mean()), 4) if n_tex else 0.0,
        "clean_seen_frac": round(float(seen_clean.mean()), 4) if n_tex else 0.0,
        "occ_guard_rejected_frac": round(float(occ_rejected_samples / max(total_vis_samples, 1)), 4),
        "geodesic_fill": bool(geodesic_fill),
        "views_baked": int(len(train_views)),
    }
    return atlas_u8, stats


# ── 5. Accent point seeding & full bundle preparation ────────────────────────

def _sample_accent_points(
    V: np.ndarray,
    F: np.ndarray,
    N: np.ndarray,
    accent_tri_mask: np.ndarray,
    train_views: Sequence[Dict[str, Any]],
    count: int = 8192,
    seed: int = 0,
) -> Tuple[np.ndarray, np.ndarray]:
    """Sample dense initial 3D points + average training RGB strictly on the accent surface."""
    import open3d as o3d

    af = F[accent_tri_mask]
    if len(af) == 0:
        return np.zeros((0, 3), dtype=np.float32), np.zeros((0, 3), dtype=np.float32)

    p64 = V.astype(np.float64)
    v0, v1, v2 = p64[af[:, 0]], p64[af[:, 1]], p64[af[:, 2]]
    areas = 0.5 * np.linalg.norm(np.cross(v1 - v0, v2 - v0), axis=1)
    probs = areas / max(float(areas.sum()), 1e-12)
    rng = np.random.default_rng(seed)
    ti = rng.choice(len(af), size=count, replace=True, p=probs)
    r1 = np.sqrt(rng.random(count))
    r2 = rng.random(count)
    b0, b1, b2 = 1.0 - r1, r1 * (1.0 - r2), r1 * r2
    tri = af[ti]
    pts = (b0[:, None] * p64[tri[:, 0]] + b1[:, None] * p64[tri[:, 1]] + b2[:, None] * p64[tri[:, 2]]).astype(np.float32)
    nrm = (b0[:, None] * N[tri[:, 0]] + b1[:, None] * N[tri[:, 1]] + b2[:, None] * N[tri[:, 2]]).astype(np.float32)
    nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-9)

    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(V.astype(np.float32)), o3d.core.Tensor(F.astype(np.uint32)))
    H = max(float(V[:, 1].max() - V[:, 1].min()), 1e-3)

    rgb_sum = np.zeros((count, 3), dtype=np.float64)
    w_sum = np.zeros(count, dtype=np.float64)
    for view in train_views[::2]:  # fast stride-2 color init across all angles
        lin_rgb, solid, _ = _clean_view_rim(view["rgba"], erode_px=1)
        vh, vw = lin_rgb.shape[:2]
        vm = np.asarray(view["viewmat"], dtype=np.float64)
        Km = np.asarray(view["K"], dtype=np.float64)
        R, t = vm[:3, :3], vm[:3, 3]
        cam_pos = -R.T @ t
        to_cam = cam_pos[None, :] - pts
        dist = np.linalg.norm(to_cam, axis=1)
        cos_ang = (nrm * (to_cam / np.maximum(dist[:, None], 1e-9))).sum(axis=1)
        p_cam = pts @ R.T + t[None, :]
        ok = (cos_ang > 0.1) & (p_cam[:, 2] > 1e-4)
        if not np.any(ok):
            continue
        idx = np.flatnonzero(ok)
        ux = Km[0, 0] * p_cam[idx, 0] / p_cam[idx, 2] + Km[0, 2] - 0.5
        uy = Km[1, 1] * p_cam[idx, 1] / p_cam[idx, 2] + Km[1, 2] - 0.5
        in_b = (ux >= 1) & (ux <= vw - 2) & (uy >= 1) & (uy <= vh - 2)
        idx, ux, uy = idx[in_b], ux[in_b], uy[in_b]
        if len(idx) == 0:
            continue
        r_dir = (pts[idx] - cam_pos[None, :]) / np.maximum(dist[idx, None], 1e-9)
        orig = np.broadcast_to(cam_pos.astype(np.float32), (len(idx), 3))
        th = scene.cast_rays(o3d.core.Tensor(np.concatenate([orig, r_dir.astype(np.float32)], axis=1)))["t_hit"].numpy()
        vis = np.isfinite(th) & (th >= dist[idx] - 0.015 * H)
        idx, ux, uy = idx[vis], ux[vis], uy[vis]
        if len(idx) == 0:
            continue
        ix = np.clip(np.rint(ux).astype(np.int32), 0, vw - 1)
        iy = np.clip(np.rint(uy).astype(np.int32), 0, vh - 1)
        fg = solid[iy, ix]
        idx, ux, uy = idx[fg], ux[fg], uy[fg]
        if len(idx) == 0:
            continue
        col = _linear_to_srgb(_bilinear_px(lin_rgb, ux, uy))
        w = np.maximum(cos_ang[idx], 0.1)
        rgb_sum[idx] += col * w[:, None]
        w_sum[idx] += w

    cols = np.full((count, 3), 0.35, dtype=np.float32)
    seen = w_sum > 1e-6
    if np.any(seen):
        cols[seen] = np.clip(rgb_sum[seen] / w_sum[seen, None], 0.0, 1.0).astype(np.float32)
    return pts, cols


def render_partition_preview(
    V: np.ndarray,
    F: np.ndarray,
    N: np.ndarray,
    accent_tri_mask: np.ndarray,
    out_path: Path,
    size: int = 384,
) -> None:
    """Save 4-angle (0/90/180/270) preview showing PBR body (steel-blue) vs BBSplat accents (amber-orange)."""
    import open3d as o3d

    suite = Path(__file__).resolve().parents[2] / "gsplat_suite/painted"
    if str(suite) not in sys.path:
        sys.path.insert(0, str(suite))
    import painted_views as PV

    scene = o3d.t.geometry.RaycastingScene()
    scene.add_triangles(o3d.core.Tensor(V.astype(np.float32)), o3d.core.Tensor(F.astype(np.uint32)))
    lo, hi = V.min(axis=0), V.max(axis=0)
    H = max(float(hi[1] - lo[1]), 0.2)
    body = [float(0.5 * (lo[0] + hi[0])), float(0.5 * (lo[1] + hi[1])), float(0.5 * (lo[2] + hi[2]))]

    canvas = Image.new("RGB", (size * 4, size + 26), (22, 24, 30))
    draw = ImageDraw.Draw(canvas)
    draw.text((8, 6), f"Selective Hybrid Partition | Blue=Opaque PBR Mesh | Orange=BBSplat Accents ({accent_tri_mask.mean()*100:.1f}% tris)", fill=(235, 235, 240))

    for idx, az in enumerate((0, 90, 180, 270)):
        vm, K = PV.camera(az, 4.0, 2.55 * H, 27.0, body, size=size)
        R, t = vm[:3, :3].astype(np.float64), vm[:3, 3].astype(np.float64)
        cam_pos = -R.T @ t
        u = np.arange(size, dtype=np.float64) + 0.5
        x = (u - K[0, 2]) / K[0, 0]
        y = (u - K[1, 2]) / K[1, 1]
        d = np.stack(np.broadcast_arrays(x[None, :], y[:, None], np.ones((size, size))), axis=-1) @ R
        d /= np.maximum(np.linalg.norm(d, axis=-1, keepdims=True), 1e-9)
        rays = np.concatenate([np.broadcast_to(cam_pos, d.shape), d], axis=-1).astype(np.float32)
        ans = scene.cast_rays(o3d.core.Tensor(rays))
        hit = np.isfinite(ans["t_hit"].numpy())
        pid = ans["primitive_ids"].numpy()
        uv = ans["primitive_uvs"].numpy()
        img = np.full((size, size, 3), 36, dtype=np.uint8)
        if np.any(hit):
            hy, hx = np.nonzero(hit)
            pids = pid[hy, hx]
            tri = F[pids]
            b = np.stack([1.0 - uv[hy, hx, 0] - uv[hy, hx, 1], uv[hy, hx, 0], uv[hy, hx, 1]], axis=-1)
            nn = (N[tri] * b[..., None]).sum(axis=1)
            nn /= np.maximum(np.linalg.norm(nn, axis=1, keepdims=True), 1e-9)
            shade = np.clip(0.42 + 0.58 * np.abs((nn * d[hy, hx]).sum(axis=1)), 0.25, 1.0)
            is_acc = accent_tri_mask[pids]
            col = np.where(is_acc[:, None], np.array([[240, 130, 45]], np.float32), np.array([[75, 135, 205]], np.float32))
            img[hy, hx] = np.clip(col * shade[:, None], 0, 255).astype(np.uint8)
        canvas.paste(Image.fromarray(img, "RGB"), (idx * size, 26))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path)


def prepare_selective_hybrid_bundle(
    scaffold_glb: Path,
    transform_json: Path,
    train_data_dir: Path,
    out_dir: Path,
    *,
    preset: str = "auto",
    accent_parts: Optional[Sequence[str]] = None,
    tex_size: int = 2048,
    recess_frac: float = 0.0055,
    accent_points: int = 8192,
) -> Dict[str, Any]:
    """Prepare complete `body_mesh.npz` + `body_albedo.png` + `partition_preview.png` for training/eval."""
    out_dir = Path(out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    geom = read_glb_geometry(scaffold_glb, transform_json)
    uv_audit = (
        {"needs_unwrap": True, "reason": "missing_uv"}
        if not geom["has_uv"]
        else inspect_uv_quality(geom["UV"], geom["F"], geom["mat_ids"])
    )
    if uv_audit["needs_unwrap"]:
        print(f"UV_AUTO_REPACK reason={uv_audit['reason']} audit={uv_audit}", flush=True)
        unwrapped = out_dir / "scaffold_uv.glb"
        if unwrap_glb_with_blender(scaffold_glb, unwrapped):
            geom = read_glb_geometry(unwrapped, transform_json)
        else:
            bV, bF, bUV = build_box_atlas_uvs(geom["V"], geom["F"])
            geom["V"] = bV
            geom["F"] = bF
            geom["N"] = vertex_normals(bV, bF)
            geom["UV"] = bUV
            geom["mat_ids"] = np.zeros(len(bF), dtype=np.int32)
            geom["mat_names"] = ["box_atlas"]
            geom["has_uv"] = True

    V, N, F, UV, mat_ids, mat_names = (
        geom["V"], geom["N"], geom["F"], geom["UV"], geom["mat_ids"], geom["mat_names"]
    )
    accent_tri_mask, recess_mode, part_info = partition_body_and_accent(
        V, F, N, mat_ids, mat_names, preset=preset, accent_parts=accent_parts
    )
    drop_mask = part_info.pop("_drop_mask", None)
    recess_mask = part_info.pop("_recess_mask", None)
    render_partition_preview(V, F, N, accent_tri_mask, out_dir / "partition_preview.png")

    # Load training views (strictly non-heldout) FIRST so we can visibility-cull permanently occluded inner
    # garment/skin triangles out of the prime UV budget before packing the 2K atlas!
    meta = json.loads((train_data_dir / "views.json").read_text())
    cams = np.load(train_data_dir / "cameras.npz")
    train_views = []
    for idx, v in enumerate(meta["views"]):
        if v.get("role", "anchor") == "heldout":
            continue
        arr = np.asarray(Image.open(train_data_dir / "images" / f"{idx:03d}.png").convert("RGBA"), dtype=np.uint8)
        train_views.append({
            "name": v.get("name", f"{idx:03d}.png"),
            "viewmat": cams["viewmats"][idx],
            "K": cams["Ks"][idx],
            "rgba": arr,
        })

    # Build opaque body mesh (drop hair/beard primitives; recess fur/coat-trim zones inward so the
    # underlying body stays 100% sealed with zero alpha holes while soft BBSplat cards coat the surface)
    H = max(float(V[:, 1].max() - V[:, 1].min()), 1e-3)
    if recess_mode == "drop":
        body_mask = ~accent_tri_mask
        bF_raw = F[body_mask]
        bMID = mat_ids[body_mask]
        vis_tri_mask = compute_visible_triangle_mask(V, bF_raw, V, F, train_views, tol_frac=0.004)
        bV, bN, bF, bUV, bMID_out, bPerm = pack_multimaterial_uvs(
            V, N, bF_raw, UV, bMID, mat_names=mat_names, visible_tri_mask=vis_tri_mask, tight_crop_uv=True,
            return_tri_mat_ids=True, return_tri_perm=True,
        )
        recessed_bF = np.zeros(len(bF), dtype=bool)
    elif recess_mode == "mixed" and drop_mask is not None and recess_mask is not None:
        keep_mask = ~drop_mask
        bF_raw = F[keep_mask]
        bMID = mat_ids[keep_mask]
        bRec_raw = recess_mask[keep_mask]
        bV_src = V.copy()
        rec_v = np.unique(F[recess_mask].reshape(-1))
        if len(rec_v):
            bV_src[rec_v] = bV_src[rec_v] - N[rec_v] * float(recess_frac * H)
        # Test triangle visibility on UN-recessed V with tight tol_frac=0.004 so thin 2-sided
        # non-recessed shells (e.g. hats) cleanly separate their inner shell into the occluded UV strip!
        vis_tri_mask = compute_visible_triangle_mask(V, bF_raw, V, F, train_views, tol_frac=0.004)
        bV, bN, bF, bUV, bMID_out, bPerm = pack_multimaterial_uvs(
            bV_src, N, bF_raw, UV, bMID, mat_names=mat_names, visible_tri_mask=vis_tri_mask, tight_crop_uv=True,
            return_tri_mat_ids=True, return_tri_perm=True,
        )
        recessed_bF = bRec_raw[bPerm]
    else:
        # Recess vertices belonging purely to accent triangles inward by recess_frac * H
        body_v = np.unique(F[~accent_tri_mask].reshape(-1))
        acc_v = np.unique(F[accent_tri_mask].reshape(-1))
        only_acc = np.setdiff1d(acc_v, body_v, assume_unique=True)
        bV_src = V.copy()
        if len(only_acc):
            bV_src[only_acc] = bV_src[only_acc] - N[only_acc] * float(recess_frac * H)
        bMID = mat_ids
        vis_tri_mask = compute_visible_triangle_mask(bV_src, F, V, F, train_views, tol_frac=float(recess_frac) + 0.004)
        bV, bN, bF, bUV, bMID_out, bPerm = pack_multimaterial_uvs(
            bV_src, N, F, UV, mat_ids, mat_names=mat_names, visible_tri_mask=vis_tri_mask, tight_crop_uv=False,
            return_tri_mat_ids=True, return_tri_perm=True,
        )
        recessed_bF = accent_tri_mask[bPerm]

    atlas_u8, bake_stats = bake_body_albedo_atlas(
        bV, bF, bN, bUV, V, F, train_views, tex_size=tex_size,
        vis_tol_frac=0.0025,
        recessed_tri_mask=recessed_bF,
        recess_vis_tol_frac=float(recess_frac) + 0.003,
    )
    bake_stats["visible_body_tri_frac"] = round(float(vis_tri_mask.mean()), 4)
    Image.fromarray(atlas_u8, "RGB").save(out_dir / "body_albedo.png")

    acc_pts, acc_cols = _sample_accent_points(V, F, N, accent_tri_mask, train_views, count=accent_points, seed=0)

    # Extract outer accent vertices/faces for spatial anchor clamping during BBSplat accent training
    acc_faces = F[accent_tri_mask]
    u_av, inv_af = np.unique(acc_faces.reshape(-1), return_inverse=True)
    acc_V = V[u_av].astype(np.float32)
    acc_N = N[u_av].astype(np.float32)
    acc_F = inv_af.reshape(-1, 3).astype(np.int64)

    bundle_meta = {
        "partition": part_info,
        "recess_mode": recess_mode,
        "recess_frac": float(recess_frac),
        "bake": bake_stats,
        "body_verts": int(len(bV)),
        "body_tris": int(len(bF)),
        "accent_verts": int(len(acc_V)),
        "accent_tris": int(len(acc_F)),
        "accent_init_points": int(len(acc_pts)),
    }
    np.savez_compressed(
        out_dir / "body_mesh.npz",
        body_V=bV.astype(np.float32),
        body_N=bN.astype(np.float32),
        body_F=bF.astype(np.int32),
        body_UV=bUV.astype(np.float32),
        body_tri_mat_ids=bMID_out.astype(np.int32),
        mat_names=np.array(mat_names, dtype=str),
        accent_V=acc_V,
        accent_N=acc_N,
        accent_F=acc_F.astype(np.int32),
        accent_init_pts=acc_pts.astype(np.float32),
        accent_init_cols=acc_cols.astype(np.float32),
        meta_json=np.array(json.dumps(bundle_meta)),
    )
    (out_dir / "bundle_meta.json").write_text(json.dumps(bundle_meta, indent=2) + "\n")
    return bundle_meta


# ── 6. Mipmapped Open3D Body Mesh Renderer (matches hardware trilinear LOD) ─

class MipmappedBodyRenderer:
    """Fast Open3D CPU raycaster with true screen-space UV Jacobian trilinear mipmapping."""

    def __init__(self, body_mesh_npz: Path, body_albedo_png: Path) -> None:
        import open3d as o3d

        z = np.load(body_mesh_npz, allow_pickle=False)
        self.body_V = z["body_V"].astype(np.float32)
        self.body_N = z["body_N"].astype(np.float32)
        self.body_F = z["body_F"].astype(np.int64)
        self.body_UV = z["body_UV"].astype(np.float32)
        self.accent_V = z["accent_V"].astype(np.float32)
        self.accent_F = z["accent_F"].astype(np.int64)
        self.accent_init_pts = z["accent_init_pts"].astype(np.float32)
        self.accent_init_cols = z["accent_init_cols"].astype(np.float32)
        self.meta = json.loads(str(z["meta_json"])) if "meta_json" in z else {}

        self.scene = o3d.t.geometry.RaycastingScene()
        self.scene.add_triangles(
            o3d.core.Tensor(self.body_V),
            o3d.core.Tensor(self.body_F.astype(np.uint32)),
        )
        # Also keep a lightweight accent raycast scene for projected accent-region loss weighting
        self.accent_scene = None
        if len(self.accent_F) > 0:
            self.accent_scene = o3d.t.geometry.RaycastingScene()
            self.accent_scene.add_triangles(
                o3d.core.Tensor(self.accent_V),
                o3d.core.Tensor(self.accent_F.astype(np.uint32)),
            )

        # Build exact linear-space Gaussian mipmap pyramid (trilinear hardware filtering parity!)
        base_img = Image.open(body_albedo_png).convert("RGB")
        base_lin = _srgb_to_linear(np.asarray(base_img, dtype=np.float32) / 255.0)
        self.tex_size = int(base_lin.shape[0])
        self.mips: List[np.ndarray] = [base_lin]
        cur = base_lin
        while cur.shape[0] > 4 and cur.shape[1] > 4:
            nh, nw = cur.shape[0] // 2, cur.shape[1] // 2
            cur = cur[: nh * 2, : nw * 2].reshape(nh, 2, nw, 2, 3).mean(axis=(1, 3)).astype(np.float32)
            self.mips.append(cur)

    def _sample_mip_trilinear(self, u: np.ndarray, v: np.ndarray, lod: np.ndarray) -> np.ndarray:
        """Trilinear sample from linear mip pyramid -> sRGB float32."""
        max_lvl = len(self.mips) - 1
        lod_c = np.clip(lod, 0.0, float(max_lvl))
        l0 = np.floor(lod_c).astype(np.int32)
        l1 = np.minimum(l0 + 1, max_lvl)
        frac = (lod_c - l0).astype(np.float32)

        out = np.zeros((len(u), 3), dtype=np.float32)
        for lvl in range(len(self.mips)):
            m0 = l0 == lvl
            if np.any(m0):
                mip = self.mips[lvl]
                h, w = mip.shape[:2]
                c = _bilinear_px(mip, u[m0] * (w - 1.0), v[m0] * (h - 1.0))
                out[m0] += c * (1.0 - frac[m0, None])
            m1 = l1 == lvl
            if np.any(m1):
                mip = self.mips[lvl]
                h, w = mip.shape[:2]
                c = _bilinear_px(mip, u[m1] * (w - 1.0), v[m1] * (h - 1.0))
                out[m1] += c * frac[m1, None]
        return _linear_to_srgb(out)

    def render(
        self,
        viewmat: np.ndarray,
        K: np.ndarray,
        width: int,
        height: int,
        *,
        with_accent_mask: bool = False,
    ) -> Dict[str, np.ndarray]:
        """Render mipmapped opaque body mesh -> (rgb, alpha, depth_cam_z, normals_w[, accent_mask])."""
        import open3d as o3d

        vm = np.asarray(viewmat, dtype=np.float64)
        Km = np.asarray(K, dtype=np.float64)
        R, t = vm[:3, :3], vm[:3, 3]
        cam_pos = -R.T @ t

        W, H = int(width), int(height)
        ux = np.arange(W, dtype=np.float64) + 0.5
        uy = np.arange(H, dtype=np.float64) + 0.5
        x = (ux - Km[0, 2]) / Km[0, 0]
        y = (uy - Km[1, 2]) / Km[1, 1]
        d_cam = np.stack(np.broadcast_arrays(x[None, :], y[:, None], np.ones((H, W))), axis=-1)
        d_cam_norm = np.linalg.norm(d_cam, axis=-1)
        d = (d_cam / d_cam_norm[..., None]) @ R
        rays = np.concatenate([np.broadcast_to(cam_pos, d.shape), d], axis=-1).astype(np.float32)

        ans = self.scene.cast_rays(o3d.core.Tensor(rays))
        t_hit = ans["t_hit"].numpy()
        hit = np.isfinite(t_hit)
        pid = ans["primitive_ids"].numpy()
        uv_b = ans["primitive_uvs"].numpy()

        rgb = np.zeros((H, W, 3), dtype=np.float32)
        alpha = hit.astype(np.float32)
        depth_z = np.full((H, W), 1e4, dtype=np.float32)
        nrm_w = np.zeros((H, W, 3), dtype=np.float32)

        if np.any(hit):
            hy, hx = np.nonzero(hit)
            tri = self.body_F[pid[hy, hx]]
            u0 = uv_b[hy, hx, 0]
            u1 = uv_b[hy, hx, 1]
            b = np.stack([1.0 - u0 - u1, u0, u1], axis=-1)

            # Exact camera-space Z depth (matches render_billboards depth convention!)
            depth_z[hy, hx] = (t_hit[hy, hx] / d_cam_norm[hy, hx]).astype(np.float32)

            # Outward world normals flipped toward camera ray on double-sided cloth
            nn = (self.body_N[tri] * b[..., None]).sum(axis=1)
            nn /= np.maximum(np.linalg.norm(nn, axis=1, keepdims=True), 1e-9)
            nn = np.where((nn * d[hy, hx]).sum(axis=1, keepdims=True) > 0.0, -nn, nn)
            nrm_w[hy, hx] = nn.astype(np.float32)

            # UV coordinates + screen-space UV Jacobian LOD for trilinear mipmap lookup
            uv_map = np.zeros((H, W, 2), dtype=np.float32)
            uv_hit = (self.body_UV[tri] * b[..., None]).sum(axis=1)
            uv_map[hy, hx] = uv_hit

            du_x = np.abs(np.diff(uv_map[..., 0], axis=1, append=uv_map[:, -1:, 0]))
            dv_x = np.abs(np.diff(uv_map[..., 1], axis=1, append=uv_map[:, -1:, 1]))
            du_y = np.abs(np.diff(uv_map[..., 0], axis=0, append=uv_map[-1:, :, 0]))
            dv_y = np.abs(np.diff(uv_map[..., 1], axis=0, append=uv_map[-1:, :, 1]))
            # Ignore UV seam jumps (> 0.05 UV jump across 1 pixel) so seams stay crisp at mip 0
            rho_x = np.where((du_x < 0.05) & (dv_x < 0.05), np.sqrt(du_x * du_x + dv_x * dv_x), 0.0)
            rho_y = np.where((du_y < 0.05) & (dv_y < 0.05), np.sqrt(du_y * du_y + dv_y * dv_y), 0.0)
            rho = np.maximum(rho_x, rho_y)[hy, hx] * float(self.tex_size)
            lod = np.log2(np.maximum(rho, 1.0))

            rgb[hy, hx] = self._sample_mip_trilinear(uv_hit[:, 0], uv_hit[:, 1], lod)

        out: Dict[str, np.ndarray] = {
            "rgb": rgb,
            "alpha": alpha,
            "depth": depth_z,
            "normals_w": nrm_w,
        }
        if with_accent_mask:
            if self.accent_scene is not None:
                a_ans = self.accent_scene.cast_rays(o3d.core.Tensor(rays))
                a_hit = np.isfinite(a_ans["t_hit"].numpy())
                a_z = np.where(a_hit, a_ans["t_hit"].numpy() / d_cam_norm, 1e4)
                # Accent visible where accent ray hits in front of (or near) opaque body mesh
                a_vis = a_hit & (a_z <= depth_z + 0.015)
                out["accent_mask"] = ndimage.binary_dilation(a_vis, iterations=max(4, W // 128)).astype(np.float32)
            else:
                out["accent_mask"] = np.zeros((H, W), dtype=np.float32)
        return out


def main() -> None:
    ap = argparse.ArgumentParser(description="Bake body PBR mesh + accent partition for Selective Hybrid.")
    ap.add_argument("--scaffold", type=Path, required=True)
    ap.add_argument("--transform", type=Path, required=True)
    ap.add_argument("--data", type=Path, required=True, help="Training views.json + cameras.npz dir")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--preset", default="auto", choices=("auto", "material", "hair-and-hem", "hair-only", "knight-fur-cloak", "seated-fur-beard"))
    ap.add_argument(
        "--accent-parts",
        default="",
        help="Optional comma-separated semantic accent parts (e.g. hair,beard,neck,coat-trim)",
    )
    ap.add_argument("--tex-size", type=int, default=2048)
    args = ap.parse_args()

    accent_parts = [p.strip() for p in args.accent_parts.split(",") if p.strip()] or None
    meta = prepare_selective_hybrid_bundle(
        args.scaffold,
        args.transform,
        args.data,
        args.out,
        preset=args.preset,
        accent_parts=accent_parts,
        tex_size=args.tex_size,
    )
    print("BODY_BUNDLE_OK", json.dumps(meta))


if __name__ == "__main__":
    main()
