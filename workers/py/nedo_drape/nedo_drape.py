"""Stateless NeDO (Neural Deformable Optimizer) multi-layer cloth draping kernel.

Reads a Parahuman `proxy.glb` + `parametric_parts.json` + un-culled posed `cloth_collider.glb`,
runs coupled multi-layer cloth physics on GPU (ROCm/HIP via AMD Warp or CUDA via NVIDIA Warp)
using flat 2D sewing-panel rest metrics (`TEXCOORD_0`) and exact `StitchEnergy` seam welding,
and writes refined cloth positions + recomputed welded normals directly back into `proxy.glb`
(preserving all UVs, 123-bone skinning weights, skeleton, and non-cloth parts).
"""
from __future__ import annotations

import argparse
import json
import shutil
import struct
import sys
import time
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw
import torch

SCRIPT_DIR = Path(__file__).resolve().parent
VENDOR_NEDO = SCRIPT_DIR / "vendor" / "nedo"
VDTM_MATH_DIR = SCRIPT_DIR.parent / "vdtm_math"

if str(VENDOR_NEDO) not in sys.path:
    sys.path.insert(0, str(VENDOR_NEDO))
if str(VDTM_MATH_DIR) not in sys.path:
    sys.path.insert(0, str(VDTM_MATH_DIR))

from orbit_guide import load_glb_full, make_ortho_camera

# Fabric material presets tuned for physical StVK + isometric bending in NeDO.
FABRIC_PRESETS: dict[str, dict[str, float]] = {
    "tailored": {
        "density": 0.36,
        "tri_ke": 42.0,
        "tri_ka": 84.0,
        "edge_ke": 1.0e-3,
        "friction": 0.65,
        "cloth_friction": 0.58,
    },
    "linen": {
        "density": 0.20,
        "tri_ke": 26.0,
        "tri_ka": 52.0,
        "edge_ke": 1.6e-4,
        "friction": 0.55,
        "cloth_friction": 0.50,
    },
    "cotton": {
        "density": 0.18,
        "tri_ke": 22.0,
        "tri_ka": 44.0,
        "edge_ke": 1.2e-4,
        "friction": 0.55,
        "cloth_friction": 0.48,
    },
    "wool": {
        "density": 0.30,
        "tri_ke": 30.0,
        "tri_ka": 60.0,
        "edge_ke": 4.2e-4,
        "friction": 0.65,
        "cloth_friction": 0.60,
    },
    "leather": {
        "density": 0.42,
        "tri_ke": 45.0,
        "tri_ka": 90.0,
        "edge_ke": 1.4e-3,
        "friction": 0.65,
        "cloth_friction": 0.55,
    },
    "silk": {
        "density": 0.11,
        "tri_ke": 18.0,
        "tri_ka": 36.0,
        "edge_ke": 3.5e-5,
        "friction": 0.35,
        "cloth_friction": 0.30,
    },
}

CLOTH_GARMENTS = {"bottom", "top", "cloak", "tabard"}

LAYER_COLORS = {
    "skin": np.array([208, 162, 134], dtype=np.float32),
    "bottom": np.array([72, 68, 76], dtype=np.float32),
    "top": np.array([86, 112, 84], dtype=np.float32),
    "cloak": np.array([138, 54, 52], dtype=np.float32),
    "tabard": np.array([62, 86, 130], dtype=np.float32),
    "other": np.array([118, 108, 98], dtype=np.float32),
}


def weld_mesh(v: np.ndarray, f: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Weld coincident UV-split vertices so NeDO's winding-number BVH collider is strictly watertight."""
    used = np.unique(f)
    remap: dict[tuple[int, int, int], int] = {}
    new_v: list[np.ndarray] = []
    idx_map = np.empty(len(v), dtype=np.int64)
    for old_i in used:
        p = v[int(old_i)]
        k = (int(round(float(p[0]) * 10000)), int(round(float(p[1]) * 10000)), int(round(float(p[2]) * 10000)))
        if k not in remap:
            remap[k] = len(new_v)
            new_v.append(p)
        idx_map[int(old_i)] = remap[k]
    return np.asarray(new_v, dtype=np.float32), idx_map[f]


def compute_welded_normals(pos: np.ndarray, faces: np.ndarray) -> np.ndarray:
    """Compute smooth vertex normals, averaging across coincident UV-split seam vertices."""
    n = np.zeros_like(pos, dtype=np.float32)
    v0, v1, v2 = pos[faces[:, 0]], pos[faces[:, 1]], pos[faces[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    np.add.at(n, faces[:, 0], fn)
    np.add.at(n, faces[:, 1], fn)
    np.add.at(n, faces[:, 2], fn)

    # Weld normals across coincident 3D vertices so UV seam lines never create shading creases
    buckets: dict[tuple[int, int, int], list[int]] = {}
    for vi in range(len(pos)):
        k = (int(round(float(pos[vi, 0]) * 5000)), int(round(float(pos[vi, 1]) * 5000)), int(round(float(pos[vi, 2]) * 5000)))
        buckets.setdefault(k, []).append(vi)
    for idxs in buckets.values():
        if len(idxs) > 1:
            avg = n[idxs].sum(axis=0)
            n[idxs] = avg

    lens = np.linalg.norm(n, axis=1, keepdims=True)
    return (n / np.maximum(lens, 1e-8)).astype(np.float32)


def update_glb_positions_normals_inplace(
    src_glb: Path,
    out_glb: Path,
    new_positions: np.ndarray,
    new_normals: np.ndarray,
) -> int:
    """Overwrite mesh[0].primitives[0] POSITION & NORMAL buffers in-place without duplicating any other GLB data."""
    raw = src_glb.read_bytes()
    if len(raw) < 20 or raw[:4] != b"glTF":
        raise ValueError(f"Invalid GLB: {src_glb}")
    json_len = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    bin_off = 20 + json_len
    bin_len = struct.unpack_from("<I", raw, bin_off)[0]
    bin_buf = bytearray(raw[bin_off + 8 : bin_off + 8 + bin_len])

    prim = doc["meshes"][0]["primitives"][0]
    attrs = prim["attributes"]

    def write_vec3_accessor(acc_idx: int, arr: np.ndarray, update_minmax: bool) -> None:
        acc = doc["accessors"][acc_idx]
        bv = doc["bufferViews"][acc["bufferView"]]
        offset = int(bv.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
        stride = int(bv.get("byteStride", 12))
        arr_f32 = np.ascontiguousarray(arr, dtype=np.float32)
        if len(arr_f32) != int(acc["count"]):
            raise ValueError(f"Accessor {acc_idx} count mismatch: {len(arr_f32)} vs {acc['count']}")
        if stride == 12:
            raw_bytes = arr_f32.tobytes()
            bin_buf[offset : offset + len(raw_bytes)] = raw_bytes
        else:
            for i in range(len(arr_f32)):
                pos_off = offset + i * stride
                bin_buf[pos_off : pos_off + 12] = arr_f32[i].tobytes()
        if update_minmax:
            acc["min"] = [float(x) for x in arr_f32.min(axis=0)]
            acc["max"] = [float(x) for x in arr_f32.max(axis=0)]

    write_vec3_accessor(int(attrs["POSITION"]), new_positions, update_minmax=True)
    if "NORMAL" in attrs:
        write_vec3_accessor(int(attrs["NORMAL"]), new_normals, update_minmax=False)

    rem = len(bin_buf) % 4
    if rem:
        bin_buf.extend(b"\x00" * (4 - rem))
    doc["buffers"][0]["byteLength"] = len(bin_buf)

    json_bytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    j_rem = len(json_bytes) % 4
    if j_rem:
        json_bytes += b" " * (4 - j_rem)

    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_buf)
    out = bytearray()
    out.extend(struct.pack("<4sII", b"glTF", 2, total_len))
    out.extend(struct.pack("<I4s", len(json_bytes), b"JSON"))
    out.extend(json_bytes)
    out.extend(struct.pack("<I4s", len(bin_buf), b"BIN\x00"))
    out.extend(bin_buf)

    tmp = out_glb.with_suffix(".glb.tmp")
    tmp.write_bytes(out)
    tmp.replace(out_glb)
    return len(out)


def _render_proof(
    before_pos: np.ndarray,
    after_pos: np.ndarray,
    faces: np.ndarray,
    part_ranges: list[dict[str, Any]],
    out_path: Path,
    header_text: str,
) -> None:
    """Render a 2x4 side-by-side shaded 3D proof comparing pre-NeDO vs post-NeDO cloth folds."""
    def render_view(pos: np.ndarray, cam: dict[str, Any], size: int = 380) -> np.ndarray:
        loc = np.asarray(cam["location"], dtype=np.float32)
        tgt = np.asarray(cam["target"], dtype=np.float32)
        right = np.asarray(cam["right"], dtype=np.float32)
        up = np.asarray(cam["up"], dtype=np.float32)
        v_dir = np.asarray(cam["v_to_cam"], dtype=np.float32)
        ortho = float(cam["ortho_scale"])
        cam_key = 0.45 * right + 0.72 * up + 0.53 * v_dir
        cam_key /= np.linalg.norm(cam_key)
        cam_fill = -0.65 * right + 0.25 * up + 0.72 * v_dir
        cam_fill /= np.linalg.norm(cam_fill)

        img = np.full((size, size, 3), np.array([22, 26, 34], np.float32), dtype=np.float32)
        zbuf = np.full((size, size), -1e6, dtype=np.float32)

        for pr in part_ranges:
            ts, tc = int(pr["triStart"]), int(pr["triCount"])
            if tc <= 0:
                continue
            gname = str(pr.get("garmentName", ""))
            if gname.startswith("skin"):
                col, dbl = LAYER_COLORS["skin"], False
            elif gname in LAYER_COLORS:
                col, dbl = LAYER_COLORS[gname], True
            else:
                col, dbl = LAYER_COLORS["other"], gname in ("garment_cap", "hair")
            tri = faces[ts : ts + tc]
            nrm = compute_welded_normals(pos, tri)
            px = (((pos @ right) - float(loc @ right)) / ortho + 0.5) * size - 0.5
            py = (0.5 - ((pos @ up) - float(loc @ up)) / ortho) * size - 0.5
            pz = (pos @ v_dir) - float(tgt @ v_dir)
            i0, i1, i2 = tri[:, 0], tri[:, 1], tri[:, 2]
            x0, y0, z0 = px[i0], py[i0], pz[i0]
            x1, y1, z1 = px[i1], py[i1], pz[i1]
            x2, y2, z2 = px[i2], py[i2], pz[i2]
            area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
            fn = np.cross(pos[i1] - pos[i0], pos[i2] - pos[i0])
            facing = fn @ v_dir
            keep = (np.abs(area) > 1e-4) & (True if dbl else (facing > 0.0))
            min_x = np.maximum(0, np.floor(np.minimum(np.minimum(x0, x1), x2)).astype(np.int32))
            max_x = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(x0, x1), x2)).astype(np.int32))
            min_y = np.maximum(0, np.floor(np.minimum(np.minimum(y0, y1), y2)).astype(np.int32))
            max_y = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(y0, y1), y2)).astype(np.int32))
            idxs = np.nonzero(keep & (min_x <= max_x) & (min_y <= max_y))[0]
            n0, n1, n2 = nrm[i0], nrm[i1], nrm[i2]
            for t in idxs:
                mx0, mx1 = int(min_x[t]), int(max_x[t])
                my0, my1 = int(min_y[t]), int(max_y[t])
                xs = np.arange(mx0, mx1 + 1, dtype=np.float32)[None, :]
                ys = np.arange(my0, my1 + 1, dtype=np.float32)[:, None]
                ia = float(1.0 / area[t])
                w0 = ((x1[t] - xs) * (y2[t] - ys) - (y1[t] - ys) * (x2[t] - xs)) * ia
                w1 = ((x2[t] - xs) * (y0[t] - ys) - (y2[t] - ys) * (x0[t] - xs)) * ia
                w2 = 1.0 - w0 - w1
                ins = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
                if not np.any(ins):
                    continue
                zt = w0 * z0[t] + w1 * z1[t] + w2 * z2[t]
                sub_z = zbuf[my0 : my1 + 1, mx0 : mx1 + 1]
                upd = ins & (zt > sub_z)
                if not np.any(upd):
                    continue
                sub_z[upd] = zt[upd]
                nx = w0[upd] * n0[t, 0] + w1[upd] * n1[t, 0] + w2[upd] * n2[t, 0]
                ny = w0[upd] * n0[t, 1] + w1[upd] * n1[t, 1] + w2[upd] * n2[t, 1]
                nz = w0[upd] * n0[t, 2] + w1[upd] * n1[t, 2] + w2[upd] * n2[t, 2]
                nl = np.sqrt(nx * nx + ny * ny + nz * nz) + 1e-8
                nx, ny, nz = nx / nl, ny / nl, nz / nl
                if dbl and facing[t] < 0:
                    nx, ny, nz = -nx, -ny, -nz
                kd = np.clip(nx * cam_key[0] + ny * cam_key[1] + nz * cam_key[2], 0.0, 1.0)
                fd = np.clip(nx * cam_fill[0] + ny * cam_fill[1] + nz * cam_fill[2], 0.0, 1.0)
                shade = 0.28 + 0.72 * kd + 0.25 * fd
                img[my0 : my1 + 1, mx0 : mx1 + 1][upd] = np.clip(col[None, :] * shade[:, None], 0, 255)
        return img.astype(np.uint8)

    lo, hi = before_pos.min(axis=0), before_pos.max(axis=0)
    ctr = 0.5 * (lo + hi)
    span = float(hi[1] - lo[1]) * 1.06
    views = [
        ("Front", make_ortho_camera(yaw_deg=0.0, pitch_deg=0.0, target=ctr, ortho_scale=span)),
        ("Back", make_ortho_camera(yaw_deg=180.0, pitch_deg=0.0, target=ctr, ortho_scale=span)),
        ("3/4 Front", make_ortho_camera(yaw_deg=35.0, pitch_deg=-4.0, target=np.array([0.0, float(ctr[1]) + 0.18, 0.0], np.float32), ortho_scale=0.86)),
        ("3/4 Back", make_ortho_camera(yaw_deg=145.0, pitch_deg=-4.0, target=np.array([0.0, float(ctr[1]) + 0.10, 0.0], np.float32), ortho_scale=0.92)),
    ]
    sz = 380
    sheet = Image.new("RGB", (sz * 4, sz * 2 + 52), (18, 22, 29))
    draw = ImageDraw.Draw(sheet)
    draw.text((12, 8), header_text, fill=(235, 240, 248))
    for i, (lbl, cam) in enumerate(views):
        sheet.paste(Image.fromarray(render_view(before_pos, cam, sz)), (i * sz, 32))
        sheet.paste(Image.fromarray(render_view(after_pos, cam, sz)), (i * sz, 32 + sz + 20))
        draw.text((i * sz + 8, 38), f"Before (TS XPBD) — {lbl}", fill=(255, 225, 140))
        draw.text((i * sz + 8, 32 + sz + 26), f"After (NeDO GPU) — {lbl}", fill=(140, 235, 255))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path)


def run_drape(
    glb_path: Path,
    parts_path: Path,
    out_glb: Path,
    collider_glb: Path | None = None,
    fabric: str = "linen",
    steps: int = 120,
    iters: int = 12,
    dt: float = 1.0 / 150.0,
    damping: float = 2.0,
    proof_out: Path | None = None,
    weights_path: Path | None = None,
) -> dict[str, Any]:
    from nedo.config import load_checkpoint, load_config, resolve_device
    from nedo.energy import StitchEnergy
    from nedo.model import ModelBuilder
    from nedo.nn.network import LearnedOptimizer
    from nedo.solver.solver import Solver
    from nedo.state import Control, State

    t_start = time.perf_counter()
    if fabric not in FABRIC_PRESETS:
        raise ValueError(f"Unknown fabric {fabric!r} (expected one of {', '.join(FABRIC_PRESETS)})")

    # Preserve pristine pre-NeDO snapshot so repeated runs are idempotent.
    # Refresh snapshot automatically if proxy.glb was regenerated with different geometry
    # (e.g. after swapping wardrobe pieces or changing clothQuality).
    parts_doc = json.loads(parts_path.read_text(encoding="utf-8"))
    part_ranges = parts_doc.get("part_ranges", [])
    expected_verts = max((int(pr["vertStart"]) + int(pr["vertCount"]) for pr in part_ranges), default=0)
    backup_glb = glb_path.with_name(glb_path.stem + "_pre_nedo.glb")
    if glb_path == out_glb:
        need_backup = not backup_glb.is_file()
        if not need_backup and expected_verts > 0:
            try:
                b_mesh = load_glb_full(backup_glb)
                if len(b_mesh["positions"]) != expected_verts:
                    need_backup = True
            except Exception:
                need_backup = True
        if need_backup:
            shutil.copy2(glb_path, backup_glb)
        src_glb = backup_glb
    else:
        src_glb = glb_path

    mesh = load_glb_full(src_glb)
    pos_all = mesh["positions"].astype(np.float32)
    uv_all = mesh["uvs"].astype(np.float32)
    faces_all = mesh["indices"].astype(np.int64)

    # Identify cloth parts, belt/boots/armor reference bounds, and cap parts
    cloth_parts = [pr for pr in part_ranges if str(pr.get("garmentName", "")) in CLOTH_GARMENTS and int(pr.get("triCount", 0)) > 0]
    if not cloth_parts:
        return {"ok": True, "skipped": True, "reason": "No soft cloth parts found in proxy.glb", "parts": []}

    # Load un-culled posed body collider (prefer cloth_collider.glb; fallback to body.skin in proxy.glb)
    if collider_glb is not None and collider_glb.is_file():
        col_mesh = load_glb_full(collider_glb)
        body_v = col_mesh["positions"].astype(np.float32)
        body_f = col_mesh["indices"].astype(np.int64)
        # Keep only body.skin faces if cloth_collider.glb also has eyes/brows
        col_parts_p = collider_glb.with_suffix(".parts.json")
        if col_parts_p.is_file():
            c_doc = json.loads(col_parts_p.read_text(encoding="utf-8"))
            skin_r = [r for r in c_doc.get("part_ranges", []) if r.get("name") == "body.skin"]
            if skin_r:
                sr = skin_r[0]
                ts, tc = int(sr["triStart"]), int(sr["triCount"])
                body_f = body_f[ts : ts + tc]
        collider_source = str(collider_glb)
    else:
        skin_r = [r for r in part_ranges if r.get("name") == "body.skin"]
        if not skin_r:
            raise ValueError("No body.skin part found and no --collider provided")
        sr = skin_r[0]
        body_v = pos_all
        body_f = faces_all[int(sr["triStart"]) : int(sr["triStart"]) + int(sr["triCount"])]
        collider_source = "proxy.glb:body.skin"

    # Weld UV-split seams on the body collider so NeDO's winding-number sign queries are watertight.
    # Keep the BVH collider strictly a single watertight body manifold (overlapping belt/armor shells
    # flip winding-number signs); outer cloak/tabard clearance over belt/pauldrons is applied post-solve.
    body_v, body_f = weld_mesh(body_v, body_f)

    # Optional belt & boots geometry bounds for smart waist/tucked-cuff anchoring
    belt_bounds_y: tuple[float, float] | None = None
    boot_verts: np.ndarray | None = None
    for pr in part_ranges:
        gn = str(pr.get("garmentName", ""))
        vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
        if vc <= 0:
            continue
        if gn == "belt":
            ys = pos_all[vs : vs + vc, 1]
            belt_bounds_y = (float(ys.min()), float(ys.max()))
        elif gn == "boots":
            boot_verts = pos_all[vs : vs + vc]

    # Assemble multi-layer cloth tensors
    all_rest: list[np.ndarray] = []
    all_pos: list[np.ndarray] = []
    all_faces: list[np.ndarray] = []
    all_comp: list[np.ndarray] = []
    all_pins: list[np.ndarray] = []
    stitch_pairs: list[list[int]] = []
    cloth_map: list[dict[str, Any]] = []

    v_off = 0
    for gi, pr in enumerate(cloth_parts):
        vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
        ts, tc = int(pr["triStart"]), int(pr["triCount"])
        gname = str(pr.get("garmentName", ""))
        pname = str(pr.get("name", gname))

        g_pos = pos_all[vs : vs + vc].copy()
        g_uv = uv_all[vs : vs + vc].copy()
        g_faces = faces_all[ts : ts + tc] - vs
        if g_faces.min() < 0 or g_faces.max() >= vc:
            raise ValueError(f"Part {pname} face indices out of vertex range [{vs}, {vs + vc})")

        # Reconstruct distortion-free flat 2D rest metric from packed TEXCOORD_0
        e3d = np.linalg.norm(g_pos[g_faces[:, 1]] - g_pos[g_faces[:, 0]], axis=1)
        euv = np.linalg.norm(g_uv[g_faces[:, 1]] - g_uv[g_faces[:, 0]], axis=1)
        valid_e = (euv > 1e-6) & (e3d > 1e-6)
        uv_to_m = float(np.median(e3d[valid_e] / euv[valid_e])) if np.any(valid_e) else 1.0
        rest = np.zeros((vc, 3), dtype=np.float32)
        if fabric == "tailored":
            rest_scale = 0.97 if gname == "top" else (0.94 if gname == "bottom" else 1.0)
        else:
            rest_scale = 1.0
        rest[:, 0] = (g_uv[:, 0] - float(g_uv[:, 0].min())) * uv_to_m * rest_scale + gi * 4.0
        rest[:, 1] = (g_uv[:, 1] - float(g_uv[:, 1].min())) * uv_to_m

        # Weld coincident 3D vertices across UV panel seams via StitchEnergy
        keys: dict[tuple[int, int, int], int] = {}
        g_stitches = 0
        for vi in range(vc):
            k = (int(round(float(g_pos[vi, 0]) * 5000)), int(round(float(g_pos[vi, 1]) * 5000)), int(round(float(g_pos[vi, 2]) * 5000)))
            if k in keys:
                stitch_pairs.append([v_off + vi, v_off + keys[k], v_off + keys[k]])
                g_stitches += 1
            else:
                keys[k] = vi

        # Garment-aware pins
        pin = np.zeros(vc, dtype=bool)
        if gname == "bottom":
            pin |= g_pos[:, 1] >= (float(g_pos[:, 1].max()) - 0.018)
            if boot_verts is not None and len(boot_verts) > 0:
                boot_top = float(boot_verts[:, 1].max())
                pin |= g_pos[:, 1] <= (boot_top - 0.015)
        elif gname == "top":
            pin |= g_pos[:, 1] >= (float(g_pos[:, 1].max()) - 0.020)
            if belt_bounds_y is not None:
                y0, y1 = belt_bounds_y
                y_mid = 0.5 * (y0 + y1)
                # Pin only a narrow waist-seam ring at belt midline so cloth immediately below
                # the belt falls smoothly over the stomach instead of buckling into a shelf fold.
                pin |= np.abs(g_pos[:, 1] - y_mid) <= 0.008
        elif gname == "cloak":
            pin |= g_pos[:, 1] >= (float(g_pos[:, 1].max()) - 0.025)
        elif gname == "tabard":
            pin |= g_pos[:, 1] >= (float(g_pos[:, 1].max()) - 0.025)
            if belt_bounds_y is not None:
                y0, y1 = belt_bounds_y
                pin |= (g_pos[:, 1] >= y0 - 0.008) & (g_pos[:, 1] <= y1 + 0.008)

        all_rest.append(rest)
        all_pos.append(g_pos)
        all_faces.append(g_faces + v_off)
        all_comp.append(np.full(vc, gi, dtype=np.int32))
        all_pins.append(pin)
        cloth_map.append({
            "name": pname,
            "garmentName": gname,
            "vertStart": vs,
            "vertCount": vc,
            "triStart": ts,
            "triCount": tc,
            "simStart": v_off,
            "simEnd": v_off + vc,
            "stitches": g_stitches,
            "pinned": int(pin.sum()),
        })
        v_off += vc

    rest_np = np.concatenate(all_rest, axis=0)
    pos_np = np.concatenate(all_pos, axis=0)
    faces_np = np.concatenate(all_faces, axis=0)
    comp_np = np.concatenate(all_comp, axis=0)
    pin_np = np.concatenate(all_pins, axis=0)
    stitch_np = np.asarray(stitch_pairs, dtype=np.int64) if stitch_pairs else np.zeros((0, 3), dtype=np.int64)

    # Configure & run NeDO on GPU
    device = resolve_device()
    mat_spec = FABRIC_PRESETS[fabric]
    cfg = load_config(VENDOR_NEDO / "config.yaml")
    cfg = replace(
        cfg,
        material=replace(cfg.material, **mat_spec),
        physics=replace(
            cfg.physics,
            dt=dt,
            damping_rate=damping,
            body_contact_radius=0.004,
            body_contact_stiffness=2500.0,
            cloth_contact_radius=0.0025,
            cloth_contact_stiffness=1500.0,
        ),
        solver=replace(
            cfg.solver,
            iterations=iters,
            cuda_graph=False,
            dat=True,
            query_radius=0.012,
            filter_rings=1,
        ),
    )

    rest_t = torch.as_tensor(rest_np, dtype=torch.float32, device=device)
    pos_t = torch.as_tensor(pos_np, dtype=torch.float32, device=device)
    vel_t = torch.zeros_like(pos_t)
    faces_t = torch.as_tensor(faces_np, dtype=torch.long, device=device)
    body_v_t = torch.as_tensor(body_v, dtype=torch.float32, device=device)
    body_f_t = torch.as_tensor(body_f, dtype=torch.long, device=device)
    pin_t = torch.as_tensor(pin_np, dtype=torch.bool, device=device)
    pin_targets = pos_t[pin_t].clone()
    stitch_idx_t = torch.as_tensor(stitch_np, dtype=torch.long, device=device)
    stitch_rat_t = torch.zeros(len(stitch_np), dtype=torch.float32, device=device)

    ckpt_file = weights_path if weights_path is not None else (VENDOR_NEDO / "checkpoints" / "2026-12-05.pt")
    ckpt = load_checkpoint(ckpt_file)
    net = LearnedOptimizer(**ckpt["config"]["network"]).to(device).eval()
    net.load_state_dict(ckpt["network"])

    model = ModelBuilder(
        rest_t, faces_t, pinned=pin_t, stitches=(stitch_idx_t, stitch_rat_t)
    ).build(cfg.material, cfg.physics, filter_rings=cfg.solver.filter_rings)
    solver = Solver(model, net, body_f_t, config=cfg.solver)
    if len(stitch_np) > 0:
        solver.energy = StitchEnergy(
            solver.energy,
            stitch_idx_t,
            stitch_rat_t,
            stiffness=250.0,
            attachment_ids=torch.zeros(0, dtype=torch.long, device=device),
            attachment_stiffness=0.0,
        )

    state = State(positions=pos_t.clone(), velocity=vel_t, previous_velocity=vel_t.clone(), frame=0)
    torch.cuda.synchronize()
    t_sim0 = time.perf_counter()
    controls = [Control(body_current=body_v_t, body_next=body_v_t, pin_targets=pin_targets) for _ in range(steps)]
    terms = solver.step_many(state, controls, compute_last_energy=True)
    torch.cuda.synchronize()
    sim_s = time.perf_counter() - t_sim0

    # Metrics before vs after
    before_ratio = model.edge_ratios(pos_t)
    after_ratio = model.edge_ratios(state.positions)
    after_contact = solver.body_query.query(state.positions, body_v_t)
    after_gap = ((state.positions[:, None] - after_contact.collision_points) * after_contact.collision_normals).sum(-1)
    free_mask = ~pin_t
    if free_mask.any():
        body_max_depth_mm = float((-after_gap[free_mask]).clamp_min(0).max() * 1000.0)
    else:
        body_max_depth_mm = float((-after_gap).clamp_min(0).max() * 1000.0)

    # Write refined cloth positions & welded normals back into full mesh
    new_pos_all = pos_all.copy()
    new_nrm_all = mesh["normals"].astype(np.float32).copy()
    sim_out = state.positions.cpu().numpy()

    # Collect rigid outer-hardware vertices (belt + pauldrons) for smooth post-solve cloak clearance
    rigid_hw_pts: list[np.ndarray] = []
    for pr in part_ranges:
        gn = str(pr.get("garmentName", ""))
        pn = str(pr.get("name", ""))
        vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
        if vc > 0 and (gn == "belt" or (gn == "armor" and "pauldron" in pn.lower())):
            rigid_hw_pts.append(pos_all[vs : vs + vc])
    rigid_hw = np.concatenate(rigid_hw_pts, axis=0) if rigid_hw_pts else None

    part_disps: dict[str, tuple[np.ndarray, np.ndarray]] = {}
    for cm in cloth_map:
        vs, vc = cm["vertStart"], cm["vertCount"]
        ts, tc = cm["triStart"], cm["triCount"]
        old_p = pos_all[vs : vs + vc]
        new_p = sim_out[cm["simStart"] : cm["simEnd"]].copy()
        local_faces = faces_all[ts : ts + tc] - vs
        # Gentle Taubin crease-relaxation for heavy tailored fabrics (preserves silhouette volume & pinned/seam/hem verts)
        if fabric == "tailored" and cm["garmentName"] in ("top", "bottom"):
            local_pin = pin_np[cm["simStart"] : cm["simEnd"]].copy()
            # Keep boundary/hem/seam vertices anchored so hems stay crisp and seams never crack
            edge_cnt: dict[tuple[int, int], int] = {}
            for a, b, c in local_faces:
                for u, v in ((int(a), int(b)), (int(b), int(c)), (int(c), int(a))):
                    k = (u, v) if u < v else (v, u)
                    edge_cnt[k] = edge_cnt.get(k, 0) + 1
            for (u, v), cnt in edge_cnt.items():
                if cnt == 1:
                    local_pin[u] = True
                    local_pin[v] = True
            free_v = ~local_pin
            for _ in range(2):
                for lam in (0.28, -0.24):
                    acc = np.zeros_like(new_p)
                    cnt = np.zeros(vc, dtype=np.float32)
                    for a, b in ((0, 1), (1, 2), (2, 0)):
                        np.add.at(acc, local_faces[:, a], new_p[local_faces[:, b]])
                        np.add.at(cnt, local_faces[:, a], 1.0)
                        np.add.at(acc, local_faces[:, b], new_p[local_faces[:, a]])
                        np.add.at(cnt, local_faces[:, b], 1.0)
                    avg = acc / np.maximum(cnt[:, None], 1.0)
                    new_p[free_v] = new_p[free_v] + lam * (avg[free_v] - new_p[free_v])
        # Ensure outer cloaks/tabards clear rigid belt & pauldron hardware smoothly without grazing
        if cm["garmentName"] in ("cloak", "tabard") and rigid_hw is not None and len(rigid_hw) > 0:
            # Radial clearance from spine (0, y, 0): cloak must sit >= 8mm outside any nearby rigid belt/pauldron vertex
            d2 = ((new_p[:, None, :] - rigid_hw[None, :, :]) ** 2).sum(axis=2)
            nearest = np.argmin(d2, axis=1)
            dist = np.sqrt(d2[np.arange(vc), nearest])
            hit = dist < 0.030
            if np.any(hit):
                hw_p = rigid_hw[nearest]
                r_p = np.hypot(new_p[:, 0], new_p[:, 2])
                r_h = np.hypot(hw_p[:, 0], hw_p[:, 2])
                need = np.where(hit, np.maximum(0.0, (r_h + 0.010) - r_p), 0.0).astype(np.float32)
                if float(need.max()) > 1e-4:
                    # Smoothly propagate radial lift outward without shrinking the peak clearance!
                    lift = need.copy()
                    for _ in range(4):
                        acc = lift.copy()
                        cnt = np.ones(vc, dtype=np.float32)
                        for a, b in ((0, 1), (1, 2), (2, 0)):
                            np.add.at(acc, local_faces[:, a], lift[local_faces[:, b]])
                            np.add.at(cnt, local_faces[:, a], 1.0)
                            np.add.at(acc, local_faces[:, b], lift[local_faces[:, a]])
                            np.add.at(cnt, local_faces[:, b], 1.0)
                        lift = np.maximum(need, acc / cnt)
                    rad_dir = np.stack([new_p[:, 0], np.zeros(vc, np.float32), new_p[:, 2]], axis=1)
                    rad_dir /= np.maximum(r_p[:, None], 1e-6)
                    new_p = new_p + rad_dir * lift[:, None]
        new_pos_all[vs : vs + vc] = new_p
        new_nrm_all[vs : vs + vc] = compute_welded_normals(new_p, local_faces)
        part_disps[cm["name"]] = (old_p, new_p - old_p)

    # Layer-order clearance: keep outer top/tunic smoothly >= 10mm outside inner trousers/bottom
    # using a propagated radial lift + light Taubin pass + final hard floor so stomach folds lay smooth with ZERO poke-through.
    bottom_cms = [c for c in cloth_map if c["garmentName"] == "bottom"]
    top_cms = [c for c in cloth_map if c["garmentName"] == "top"]
    if bottom_cms and top_cms:
        # First, gently tuck hidden upper-trouser waist/hip vertices strictly covered by the tunic hem
        # 5mm inward toward the spine so they never push outward into tunic stomach folds.
        top_y_min = min(float(new_pos_all[c["vertStart"] : c["vertStart"] + c["vertCount"], 1].min()) for c in top_cms)
        top_y_max = max(float(new_pos_all[c["vertStart"] : c["vertStart"] + c["vertCount"], 1].max()) for c in top_cms)
        for bc in bottom_cms:
            bvs, bvc = bc["vertStart"], bc["vertCount"]
            bts, btc = bc["triStart"], bc["triCount"]
            bp_all = new_pos_all[bvs : bvs + bvc].copy()
            # Ramp smoothly from 0 at tunic hem up to 5mm tuck 4cm above the tunic hem
            t_cov = np.clip((bp_all[:, 1] - (top_y_min + 0.015)) / 0.045, 0.0, 1.0) * (bp_all[:, 1] <= top_y_max)
            if np.any(t_cov > 0):
                rb = np.hypot(bp_all[:, 0], bp_all[:, 2])
                inward_b = np.stack([-bp_all[:, 0], np.zeros(bvc, np.float32), -bp_all[:, 2]], axis=1)
                inward_b /= np.maximum(rb[:, None], 1e-6)
                bp_all = bp_all + inward_b * (0.006 * t_cov[:, None]).astype(np.float32)
                new_pos_all[bvs : bvs + bvc] = bp_all
                new_nrm_all[bvs : bvs + bvc] = compute_welded_normals(bp_all, faces_all[bts : bts + btc] - bvs)
                old_b, _ = part_disps[bc["name"]]
                part_disps[bc["name"]] = (old_b, bp_all - old_b)

        bot_pts = np.concatenate([new_pos_all[c["vertStart"] : c["vertStart"] + c["vertCount"]] for c in bottom_cms], axis=0)
        for tc in top_cms:
            vs, vc = tc["vertStart"], tc["vertCount"]
            ts_t, tc_t = tc["triStart"], tc["triCount"]
            local_f = faces_all[ts_t : ts_t + tc_t] - vs
            tp = new_pos_all[vs : vs + vc].copy()
            d2 = ((tp[:, None, :] - bot_pts[None, :, :]) ** 2).sum(axis=2)
            nn = np.argmin(d2, axis=1)
            dist = np.sqrt(d2[np.arange(vc), nn])
            near = dist < 0.036
            if np.any(near):
                bp = bot_pts[nn]
                r_t = np.hypot(tp[:, 0], tp[:, 2])
                r_b = np.hypot(bp[:, 0], bp[:, 2])
                need = np.where(near, np.maximum(0.0, (r_b + 0.010) - r_t), 0.0).astype(np.float32)
                if float(need.max()) > 1e-4:
                    # Smoothly propagate radial lift across neighboring rings so no sharp stomach bump forms
                    lift = need.copy()
                    for _ in range(5):
                        acc = lift.copy()
                        cnt = np.ones(vc, dtype=np.float32)
                        for a, b in ((0, 1), (1, 2), (2, 0)):
                            np.add.at(acc, local_f[:, a], lift[local_f[:, b]])
                            np.add.at(cnt, local_f[:, a], 1.0)
                            np.add.at(acc, local_f[:, b], lift[local_f[:, a]])
                            np.add.at(cnt, local_f[:, b], 1.0)
                        lift = np.maximum(need, acc / cnt)
                    rad_dir = np.stack([tp[:, 0], np.zeros(vc, np.float32), tp[:, 2]], axis=1)
                    rad_dir /= np.maximum(r_t[:, None], 1e-6)
                    tp = tp + rad_dir * lift[:, None]
                    # 2 gentle Taubin relaxation passes on lifted vertices
                    lifted_mask = lift > 1e-4
                    for _ in range(2):
                        for lam in (0.30, -0.26):
                            acc_p = np.zeros_like(tp)
                            cnt_p = np.zeros(vc, dtype=np.float32)
                            for a, b in ((0, 1), (1, 2), (2, 0)):
                                np.add.at(acc_p, local_f[:, a], tp[local_f[:, b]])
                                np.add.at(cnt_p, local_f[:, a], 1.0)
                                np.add.at(acc_p, local_f[:, b], tp[local_f[:, a]])
                                np.add.at(cnt_p, local_f[:, b], 1.0)
                            avg_p = acc_p / np.maximum(cnt_p[:, None], 1.0)
                            tp[lifted_mask] = tp[lifted_mask] + lam * (avg_p[lifted_mask] - tp[lifted_mask])
                    # Final hard clearance clamp so Taubin never pulls a vertex back behind the trousers
                    d2_post = ((tp[:, None, :] - bot_pts[None, :, :]) ** 2).sum(axis=2)
                    nn_post = np.argmin(d2_post, axis=1)
                    dist_post = np.sqrt(d2_post[np.arange(vc), nn_post])
                    r_t2 = np.hypot(tp[:, 0], tp[:, 2])
                    r_b2 = np.hypot(bot_pts[nn_post, 0], bot_pts[nn_post, 2])
                    need2 = np.where(dist_post < 0.032, np.maximum(0.0, (r_b2 + 0.008) - r_t2), 0.0).astype(np.float32)
                    if float(need2.max()) > 1e-5:
                        rad2 = np.stack([tp[:, 0], np.zeros(vc, np.float32), tp[:, 2]], axis=1)
                        rad2 /= np.maximum(r_t2[:, None], 1e-6)
                        tp = tp + rad2 * need2[:, None]
                    new_pos_all[vs : vs + vc] = tp
                    new_nrm_all[vs : vs + vc] = compute_welded_normals(tp, local_f)
                    old_p, _ = part_disps[tc["name"]]
                    part_disps[tc["name"]] = (old_p, tp - old_p)

    # Hard-weld every UV-split sewing seam pair back to its exact shared midpoint
    # (NeDO StitchEnergy is a soft spring that can stretch 3-6mm open under tailored tension).
    for cm in cloth_map:
        vs, vc = cm["vertStart"], cm["vertCount"]
        ts, tc = cm["triStart"], cm["triCount"]
        old_p = pos_all[vs : vs + vc]
        cur_p = new_pos_all[vs : vs + vc].copy()
        groups: dict[tuple[int, int, int], list[int]] = {}
        for vi in range(vc):
            k = (int(round(float(old_p[vi, 0]) * 5000)), int(round(float(old_p[vi, 1]) * 5000)), int(round(float(old_p[vi, 2]) * 5000)))
            groups.setdefault(k, []).append(vi)
        welded_any = False
        for idxs in groups.values():
            if len(idxs) > 1:
                mid = cur_p[idxs].mean(axis=0)
                cur_p[idxs] = mid
                welded_any = True
        if welded_any:
            new_pos_all[vs : vs + vc] = cur_p
            new_nrm_all[vs : vs + vc] = compute_welded_normals(cur_p, faces_all[ts : ts + tc] - vs)
            part_disps[cm["name"]] = (old_p, cur_p - old_p)

    # Follow-along displacement for `garment.<name>.cap` thickness rim parts so hems/cuffs stay closed
    caps_updated = 0
    for pr in part_ranges:
        if str(pr.get("garmentName", "")) != "garment_cap":
            continue
        cname = str(pr.get("name", ""))
        parent_name = cname[:-4] if cname.endswith(".cap") else ""
        if parent_name not in part_disps:
            continue
        vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
        ts, tc = int(pr["triStart"]), int(pr["triCount"])
        cap_old = pos_all[vs : vs + vc]
        par_old, par_disp = part_disps[parent_name]
        # Nearest parent vertex displacement per cap vertex
        d2 = ((cap_old[:, None, :] - par_old[None, :, :]) ** 2).sum(axis=2)
        nn = np.argmin(d2, axis=1)
        min_dist = np.sqrt(d2[np.arange(vc), nn])
        cap_new = cap_old + par_disp[nn]
        # Keep recessed inner lining vertices strictly inside the draped outer shell
        # (rim vertices flush with the hem have min_dist ~ 0 and stay welded to the edge).
        inner = min_dist > 0.004
        if np.any(inner):
            r = np.hypot(cap_new[:, 0], cap_new[:, 2])
            inward = np.stack([-cap_new[:, 0], np.zeros(vc, np.float32), -cap_new[:, 2]], axis=1)
            inward /= np.maximum(r[:, None], 1e-6)
            # Ramp smoothly from 0 at rim up to 16mm inward on deep lining vertices
            t_in = np.clip((min_dist - 0.003) / 0.012, 0.0, 1.0).astype(np.float32)
            cap_new = cap_new + inward * (0.016 * t_in[:, None])
        new_pos_all[vs : vs + vc] = cap_new
        if tc > 0:
            new_nrm_all[vs : vs + vc] = compute_welded_normals(new_pos_all[vs : vs + vc], faces_all[ts : ts + tc] - vs)
        caps_updated += 1

    glb_bytes = update_glb_positions_normals_inplace(src_glb, out_glb, new_pos_all, new_nrm_all)

    if proof_out is not None:
        hdr = (
            f"NeDO Cloth Drape ({fabric}, {steps} steps, {sim_s:.2f}s GPU) — "
            f"edge_p99 {float(torch.quantile(before_ratio, 0.99)):.3f} -> {float(torch.quantile(after_ratio, 0.99)):.3f}, "
            f"body_depth={body_max_depth_mm:.2f}mm"
        )
        _render_proof(pos_all, new_pos_all, faces_all, part_ranges, proof_out, hdr)

    return {
        "ok": True,
        "device": torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu",
        "fabric": fabric,
        "steps": steps,
        "iterations": iters,
        "clothVerts": int(len(pos_np)),
        "clothTris": int(len(faces_np)),
        "stitches": int(len(stitch_np)),
        "capsUpdated": caps_updated,
        "collider": collider_source,
        "parts": [
            {"name": c["name"], "garmentName": c["garmentName"], "verts": c["vertCount"], "tris": c["triCount"], "stitches": c["stitches"], "pinned": c["pinned"]}
            for c in cloth_map
        ],
        "simSeconds": round(sim_s, 3),
        "msPerStep": round(sim_s / max(steps, 1) * 1000.0, 2),
        "totalSeconds": round(time.perf_counter() - t_start, 3),
        "edgeP99Before": round(float(torch.quantile(before_ratio, 0.99)), 4),
        "edgeP99After": round(float(torch.quantile(after_ratio, 0.99)), 4),
        "bodyMaxDepthMm": round(body_max_depth_mm, 3),
        "energies": {k: round(float(v), 5) for k, v in terms.items()},
        "outGlb": str(out_glb),
        "glbBytes": glb_bytes,
        "backupGlb": str(backup_glb) if glb_path == out_glb else "",
        "proofOut": str(proof_out) if proof_out is not None else "",
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Coupled multi-layer NeDO GPU cloth draping kernel for Parahuman proxy GLBs")
    p.add_argument("--asset-dir", default="", help="Asset directory containing orbit/vdtm/proxy.glb + parametric_parts.json")
    p.add_argument("--glb", default="", help="Explicit input proxy GLB path (defaults to <asset-dir>/orbit/vdtm/proxy.glb)")
    p.add_argument("--parts", default="", help="Explicit parametric_parts.json path")
    p.add_argument("--collider", default="", help="Optional un-culled posed body collider GLB path")
    p.add_argument("--out-glb", default="", help="Output GLB path (defaults to in-place update of --glb with _pre_nedo backup)")
    p.add_argument("--fabric", default="linen", choices=sorted(FABRIC_PRESETS.keys()))
    p.add_argument("--steps", type=int, default=120)
    p.add_argument("--iters", type=int, default=12)
    p.add_argument("--dt", type=float, default=1.0 / 150.0)
    p.add_argument("--damping", type=float, default=2.0)
    p.add_argument("--proof-out", default="", help="Optional path to save before/after 3D proof PNG")
    p.add_argument("--weights", default="", help="Optional NeDO checkpoint path")
    args = p.parse_args()

    vdtm = Path(args.asset_dir) / "orbit" / "vdtm" if args.asset_dir else None
    glb_p = Path(args.glb) if args.glb else (vdtm / "proxy.glb" if vdtm else None)
    parts_p = Path(args.parts) if args.parts else (vdtm / "parametric_parts.json" if vdtm else None)
    if glb_p is None or parts_p is None:
        raise SystemExit("Provide --asset-dir or both --glb and --parts")

    out_glb = Path(args.out_glb) if args.out_glb else glb_p
    collider_p = Path(args.collider) if args.collider else (vdtm / "cloth_collider.glb" if vdtm and (vdtm / "cloth_collider.glb").is_file() else None)
    proof_p = Path(args.proof_out) if args.proof_out else None
    weights_p = Path(args.weights) if args.weights else None

    res = run_drape(
        glb_path=glb_p,
        parts_path=parts_p,
        out_glb=out_glb,
        collider_glb=collider_p,
        fabric=args.fabric,
        steps=args.steps,
        iters=args.iters,
        dt=args.dt,
        damping=args.damping,
        proof_out=proof_p,
        weights_path=weights_p,
    )
    print(json.dumps(res))


if __name__ == "__main__":
    main()
