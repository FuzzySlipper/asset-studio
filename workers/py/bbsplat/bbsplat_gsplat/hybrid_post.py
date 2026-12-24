#!/usr/bin/env python3
"""Post-rig utilities for finalized Selective Hybrid (`.bbsplat.json` + `_core.glb` + `.bbbin`) bundles:

1. `scale_hybrid_bundle`: Uniformly rescales mesh, skeleton joints, inverse-bind matrices,
   animation clip translations, and `.bbbin` accent cards together onto `y = 0` at exact
   `target_height_m` (default `1.80 m`) with zero skinning or foot-plant distortion (#12171).
2. `detect_face_eyes_from_glb`: Ortho-rasterizes a character's front face from `_core.glb`
   and locates exact 3D iris surface centers `(eye_r, eye_l)` + eye widths, with optional
   debug overlay rendering for human/agent verification.
3. `add_eyelid_blinks_to_bundle`: Adds conforming curved eyelid shutter shells on dedicated
   `Eyelid_R` / `Eyelid_L` joints parented to `head` (pure glTF rotation + translation — zero
   skin stretching, zero gap when shut, 100% tucked behind the brow when open, textured from
   each character's own upper-eyelid skin + natural lash line), and injects natural seeded
   blinks into `Standing-Idle`, seamlessly 4x-tiled `Meshy-Walk` / `Walk`, and 6x-tiled
   `Meshy-Run` (#12170).
"""
from __future__ import annotations

import copy
import io
import json
import math
import struct
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image, ImageDraw
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation

from .attach_weapon import _read_acc, _read_glb, _write_glb
from .export_atlas import BBBIN_DTYPE
from .seated_rig import _eye_pair_frame, generate_blink_curve


# ---------------------------------------------------------------------------
# glTF helpers
# ---------------------------------------------------------------------------

def _node_local_matrix(node: dict) -> np.ndarray:
    if "matrix" in node:
        return np.asarray(node["matrix"], dtype=np.float64).reshape(4, 4).T
    t = np.asarray(node.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
    q = np.asarray(node.get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=np.float64)
    s = np.asarray(node.get("scale", [1.0, 1.0, 1.0]), dtype=np.float64)
    R = Rotation.from_quat(q).as_matrix()
    M = np.eye(4, dtype=np.float64)
    M[:3, :3] = R * s[None, :]
    M[:3, 3] = t
    return M


def _compute_world_matrices(gltf: dict) -> Tuple[List[np.ndarray], Dict[int, int]]:
    nodes = gltf["nodes"]
    parent: Dict[int, int] = {}
    for pi, pn in enumerate(nodes):
        for ci in pn.get("children", []):
            parent[ci] = pi
    memo: Dict[int, np.ndarray] = {}

    def world(idx: int) -> np.ndarray:
        if idx not in memo:
            M = _node_local_matrix(nodes[idx])
            if idx in parent:
                M = world(parent[idx]) @ M
            memo[idx] = M
        return memo[idx]

    return [world(i) for i in range(len(nodes))], parent


def _write_acc_inplace(gltf: dict, buf: bytearray, acc_idx: int, arr: np.ndarray, *, update_minmax: bool = False) -> None:
    acc = gltf["accessors"][acc_idx]
    bv = gltf["bufferViews"][acc["bufferView"]]
    off = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    raw = np.ascontiguousarray(arr).tobytes()
    assert len(raw) <= bv["byteLength"] - acc.get("byteOffset", 0), (
        f"Accessor {acc_idx} write overflow ({len(raw)} > {bv['byteLength']})"
    )
    buf[off : off + len(raw)] = raw
    if update_minmax:
        a = np.asarray(arr)
        if a.ndim == 1:
            acc["min"] = [float(a.min())]
            acc["max"] = [float(a.max())]
        else:
            acc["min"] = [float(x) for x in a.min(axis=0)]
            acc["max"] = [float(x) for x in a.max(axis=0)]


def _append_buffer_view(gltf: dict, buf: bytearray, data: bytes, target: Optional[int] = None) -> int:
    while len(buf) % 4:
        buf.append(0)
    off = len(buf)
    buf.extend(data)
    idx = len(gltf["bufferViews"])
    bv = {"buffer": 0, "byteOffset": off, "byteLength": len(data)}
    if target is not None:
        bv["target"] = target
    gltf["bufferViews"].append(bv)
    return idx


def _append_accessor(
    gltf: dict,
    buf: bytearray,
    arr: np.ndarray,
    ctype: int,
    atype: str,
    *,
    target: Optional[int] = None,
    minmax: bool = False,
) -> int:
    a = np.ascontiguousarray(arr)
    bvi = _append_buffer_view(gltf, buf, a.tobytes(), target=target)
    acc: dict = {
        "bufferView": bvi,
        "componentType": ctype,
        "count": int(len(a)),
        "type": atype,
    }
    if minmax:
        if a.ndim == 1:
            acc["min"] = [float(a.min())]
            acc["max"] = [float(a.max())]
        else:
            acc["min"] = [float(x) for x in a.min(axis=0)]
            acc["max"] = [float(x) for x in a.max(axis=0)]
    idx = len(gltf["accessors"])
    gltf["accessors"].append(acc)
    return idx


def _read_bbbin(path: Path) -> Tuple[Tuple, bytes, np.ndarray]:
    raw = path.read_bytes()
    hdr = struct.unpack_from("<4s7I", raw, 0)
    _magic, _ver, n_bb, _tile_px, _aw, _ah, _flags, jlen = hdr
    jbytes = raw[32 : 32 + jlen]
    recs = np.frombuffer(raw, dtype=BBBIN_DTYPE, count=n_bb, offset=32 + jlen).copy()
    return hdr, jbytes, recs


def _write_bbbin(path: Path, hdr: Tuple, jbytes: bytes, recs: np.ndarray) -> None:
    magic, ver, _n_bb, tile_px, aw, ah, flags, _jlen = hdr
    out_hdr = struct.pack("<4s7I", magic, ver, len(recs), tile_px, aw, ah, flags, len(jbytes))
    path.write_bytes(out_hdr + jbytes + recs.tobytes())


# ---------------------------------------------------------------------------
# 1. Uniform Height Scaling (#12171)
# ---------------------------------------------------------------------------

def scale_hybrid_bundle(
    manifest_path: Path,
    target_height_m: float = 1.80,
    *,
    out_dir: Optional[Path] = None,
) -> dict:
    """Uniformly scale a finalized `.bbsplat.json` + `_core.glb` + `.bbbin` bundle to `target_height_m`.

    Scales mesh primitives, skeleton node translations, inverse bind matrices, animation
    translation channels, skirt metadata (if any), and `.bbbin` cards together while grounding
    feet exactly on `y = 0.0`.
    """
    manifest_path = Path(manifest_path)
    src_dir = manifest_path.parent
    dst_dir = Path(out_dir) if out_dir is not None else src_dir
    dst_dir.mkdir(parents=True, exist_ok=True)

    man = json.loads(manifest_path.read_text())
    core_name = man["core"]
    bb_name = man["body"]
    atlas_name = man["atlas"]

    core_src = src_dir / core_name
    bb_src = src_dir / bb_name
    atlas_src = src_dir / atlas_name

    gltf, blob = _read_glb(core_src)
    buf = bytearray(blob)

    # Measure current height from primary body primitive (primitive 0)
    pos0 = _read_acc(gltf, blob, gltf["meshes"][0]["primitives"][0]["attributes"]["POSITION"]).astype(np.float64)
    y_min = float(pos0[:, 1].min())
    y_max = float(pos0[:, 1].max())
    old_h = max(y_max - y_min, 1e-4)
    scale = float(target_height_m) / old_h

    # 1. Scale ALL mesh primitive positions around y_min -> 0
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            p_acc = prim["attributes"]["POSITION"]
            p = _read_acc(gltf, blob, p_acc).astype(np.float64)
            p_new = p.copy()
            p_new[:, 0] *= scale
            p_new[:, 1] = (p[:, 1] - y_min) * scale
            p_new[:, 2] *= scale
            _write_acc_inplace(gltf, buf, p_acc, p_new.astype(np.float32), update_minmax=True)

    # 2. Scale ALL node translations (adjusting root/unparented nodes by -y_min*scale in Y)
    _, parent = _compute_world_matrices(gltf)
    for ni, node in enumerate(gltf.get("nodes", [])):
        if "matrix" in node:
            M = np.asarray(node["matrix"], dtype=np.float64).reshape(4, 4).T
            M[0, 3] *= scale
            M[1, 3] = (M[1, 3] - (y_min if ni not in parent else 0.0)) * scale
            M[2, 3] *= scale
            node["matrix"] = [float(x) for x in M.T.reshape(-1)]
        elif "translation" in node or (ni not in parent and abs(y_min) > 1e-6):
            t = list(node.get("translation", [0.0, 0.0, 0.0]))
            t[0] = float(t[0]) * scale
            t[1] = (float(t[1]) - (y_min if ni not in parent else 0.0)) * scale
            t[2] = float(t[2]) * scale
            node["translation"] = t

    # 3. Recompute exact inverseBindMatrices for every skin from the scaled rest world matrices
    worlds_new, _ = _compute_world_matrices(gltf)
    for skin in gltf.get("skins", []):
        ibm_acc = skin["inverseBindMatrices"]
        ibms = np.zeros((len(skin["joints"]), 4, 4), dtype=np.float32)
        for ji, ni in enumerate(skin["joints"]):
            inv = np.linalg.inv(worlds_new[ni])
            # glTF stores column-major matrices (row-major transpose)
            ibms[ji] = inv.T.astype(np.float32)
        _write_acc_inplace(gltf, buf, ibm_acc, ibms.reshape(-1, 16), update_minmax=False)

    # 4. Scale ALL animation translation channels (careful to scale each shared output accessor once!)
    scaled_accs: set[int] = set()
    for anim in gltf.get("animations", []):
        for ch in anim.get("channels", []):
            if ch["target"].get("path") != "translation":
                continue
            ni = ch["target"]["node"]
            samp = anim["samplers"][ch["sampler"]]
            out_acc = samp["output"]
            if out_acc in scaled_accs:
                continue
            scaled_accs.add(out_acc)
            vals = _read_acc(gltf, blob, out_acc).astype(np.float64)
            v_new = vals.copy()
            v_new[:, 0] *= scale
            v_new[:, 1] = (vals[:, 1] - (y_min if ni not in parent else 0.0)) * scale
            v_new[:, 2] *= scale
            _write_acc_inplace(gltf, buf, out_acc, v_new.astype(np.float32), update_minmax=True)

    # 5. Scale any skirt extras if present
    skirt_meta = gltf.get("asset", {}).get("extras", {}).get("skirt")
    if isinstance(skirt_meta, dict):
        for k in ("waistY", "hemY", "length", "radius"):
            if k in skirt_meta and isinstance(skirt_meta[k], (int, float)):
                val = float(skirt_meta[k])
                skirt_meta[k] = round((val - y_min) * scale if k.endswith("Y") else val * scale, 5)

    _write_glb(dst_dir / core_name, gltf, bytes(buf))

    # 6. Scale .bbbin cards (xyz, tu, tv)
    hdr, jbytes, recs = _read_bbbin(bb_src)
    recs["xyz"][:, 0] *= scale
    recs["xyz"][:, 1] = (recs["xyz"][:, 1] - y_min) * scale
    recs["xyz"][:, 2] *= scale
    recs["tu"] *= scale
    recs["tv"] *= scale
    _write_bbbin(dst_dir / bb_name, hdr, jbytes, recs)

    if dst_dir.resolve() != src_dir.resolve():
        if atlas_src.exists():
            (dst_dir / atlas_name).write_bytes(atlas_src.read_bytes())
        (dst_dir / manifest_path.name).write_text(json.dumps(man, indent=2) + "\n")

    # Verify post-scale bounds
    j_chk, b_chk = _read_glb(dst_dir / core_name)
    p_chk = _read_acc(j_chk, b_chk, j_chk["meshes"][0]["primitives"][0]["attributes"]["POSITION"])
    return {
        "manifest": str(dst_dir / manifest_path.name),
        "old_height_m": round(old_h, 4),
        "new_height_m": round(float(p_chk[:, 1].max() - p_chk[:, 1].min()), 4),
        "y_min": round(float(p_chk[:, 1].min()), 5),
        "y_max": round(float(p_chk[:, 1].max()), 5),
        "scale": round(scale, 6),
        "cards": int(len(recs)),
    }


# ---------------------------------------------------------------------------
# 2. Front-Face Ortho Renderer & 3D Eye Detector
# ---------------------------------------------------------------------------

def _extract_primary_albedo(gltf: dict, blob: bytes) -> np.ndarray:
    prim = gltf["meshes"][0]["primitives"][0]
    mat = gltf["materials"][prim.get("material", 0)]
    ti = mat["pbrMetallicRoughness"]["baseColorTexture"]["index"]
    img_idx = gltf["textures"][ti]["source"]
    bv = gltf["bufferViews"][gltf["images"][img_idx]["bufferView"]]
    off = bv.get("byteOffset", 0)
    return np.array(Image.open(io.BytesIO(blob[off : off + bv["byteLength"]])).convert("RGB"))


def _rasterize_front_face_ortho(
    V: np.ndarray,
    F: np.ndarray,
    UV: np.ndarray,
    tex: np.ndarray,
    cx: float,
    cy: float,
    half: float,
    size: int = 320,
) -> Tuple[np.ndarray, np.ndarray]:
    """Orthographic +Z front-face rasterizer returning `(rgb_u8, zbuf_f64)`."""
    th, tw = tex.shape[:2]
    v0, v1, v2 = V[F[:, 0]], V[F[:, 1]], V[F[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    in_box = (
        (np.maximum(np.maximum(v0[:, 0], v1[:, 0]), v2[:, 0]) >= cx - half)
        & (np.minimum(np.minimum(v0[:, 0], v1[:, 0]), v2[:, 0]) <= cx + half)
        & (np.maximum(np.maximum(v0[:, 1], v1[:, 1]), v2[:, 1]) >= cy - half)
        & (np.minimum(np.minimum(v0[:, 1], v1[:, 1]), v2[:, 1]) <= cy + half)
        & (fn[:, 2] > 0.0)
    )
    img = np.full((size, size, 3), 36, dtype=np.uint8)
    zbuf = np.full((size, size), -1e9, dtype=np.float64)
    inv_span = (size - 1) / (2.0 * half)

    for fi in np.where(in_box)[0]:
        i0, i1, i2 = F[fi]
        p0, p1, p2 = V[i0], V[i1], V[i2]
        x0, y0 = (p0[0] - (cx - half)) * inv_span, ((cy + half) - p0[1]) * inv_span
        x1, y1 = (p1[0] - (cx - half)) * inv_span, ((cy + half) - p1[1]) * inv_span
        x2, y2 = (p2[0] - (cx - half)) * inv_span, ((cy + half) - p2[1]) * inv_span
        xmin = max(0, int(math.floor(min(x0, x1, x2))))
        xmax = min(size - 1, int(math.ceil(max(x0, x1, x2))))
        ymin = max(0, int(math.floor(min(y0, y1, y2))))
        ymax = min(size - 1, int(math.ceil(max(y0, y1, y2))))
        if xmin > xmax or ymin > ymax:
            continue
        denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(denom) < 1e-8:
            continue
        xs, ys = np.meshgrid(np.arange(xmin, xmax + 1), np.arange(ymin, ymax + 1))
        w0 = ((y1 - y2) * (xs - x2) + (x2 - x1) * (ys - y2)) / denom
        w1 = ((y2 - y0) * (xs - x2) + (x0 - x2) * (ys - y2)) / denom
        w2 = 1.0 - w0 - w1
        inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
        if not inside.any():
            continue
        zz = w0 * p0[2] + w1 * p1[2] + w2 * p2[2]
        my, mx = np.where(inside)
        py_i, px_i = ymin + my, xmin + mx
        zz_i = zz[my, mx]
        better = zz_i > zbuf[py_i, px_i]
        if not better.any():
            continue
        py_i, px_i, zz_i = py_i[better], px_i[better], zz_i[better]
        wb0, wb1, wb2 = w0[my, mx][better], w1[my, mx][better], w2[my, mx][better]
        uv0, uv1, uv2 = UV[i0], UV[i1], UV[i2]
        uu = wb0 * uv0[0] + wb1 * uv1[0] + wb2 * uv2[0]
        vv = wb0 * uv0[1] + wb1 * uv1[1] + wb2 * uv2[1]
        tx = np.clip((uu * (tw - 1)).astype(int), 0, tw - 1)
        ty = np.clip((vv * (th - 1)).astype(int), 0, th - 1)
        zbuf[py_i, px_i] = zz_i
        img[py_i, px_i] = tex[ty, tx]

    return img, zbuf


def detect_face_eyes_from_glb(
    core_glb: Path,
    *,
    size: int = 320,
    half: float = 0.095,
    eye_xy_override: Optional[Tuple[Tuple[float, float], Tuple[float, float]]] = None,
) -> dict:
    """Locate 3D iris surface centers `(eye_r, eye_l)` on a Parahuman `_core.glb`.

    Uses bilateral symmetric dark-iris + sclera-ring scoring inside the face ortho projection
    (with an optional explicit `(eye_r_xy, eye_l_xy)` override in world metres `(x, y)`),
    lifting the detected pixels straight onto the character's exact 3D mesh surface via `zbuf`.
    """
    gltf, blob = _read_glb(core_glb)
    worlds, _ = _compute_world_matrices(gltf)
    name2idx = {n.get("name", ""): i for i, n in enumerate(gltf["nodes"])}
    eye_l_j = worlds[name2idx["eye.L"]][:3, 3] if "eye.L" in name2idx else None
    eye_r_j = worlds[name2idx["eye.R"]][:3, 3] if "eye.R" in name2idx else None
    head_j = worlds[name2idx["head"]][:3, 3]

    if eye_l_j is not None and eye_r_j is not None:
        cx = float(0.5 * (eye_l_j[0] + eye_r_j[0]))
        cy = float(0.5 * (eye_l_j[1] + eye_r_j[1])) - 0.015
    else:
        cx = float(head_j[0])
        cy = float(head_j[1]) + 0.09

    prim = gltf["meshes"][0]["primitives"][0]
    V = _read_acc(gltf, blob, prim["attributes"]["POSITION"]).astype(np.float64)
    UV = _read_acc(gltf, blob, prim["attributes"]["TEXCOORD_0"]).astype(np.float64)
    F = _read_acc(gltf, blob, prim["indices"]).reshape(-1, 3)
    tex = _extract_primary_albedo(gltf, blob)

    rgb, zbuf = _rasterize_front_face_ortho(V, F, UV, tex, cx, cy, half, size=size)
    inv_span = (size - 1) / (2.0 * half)

    def px_to_xy(px: float, py: float) -> Tuple[float, float]:
        return (cx - half) + px / inv_span, (cy + half) - py / inv_span

    def xy_to_px(x: float, y: float) -> Tuple[float, float]:
        return (x - (cx - half)) * inv_span, ((cy + half) - y) * inv_span

    def z_at_xy(x: float, y: float, r_px: int = 2) -> float:
        px, py = xy_to_px(x, y)
        ix, iy = int(round(px)), int(round(py))
        patch = zbuf[max(0, iy - r_px) : min(size, iy + r_px + 1), max(0, ix - r_px) : min(size, ix + r_px + 1)]
        valid = patch[patch > -1e8]
        return float(np.median(valid)) if len(valid) else 0.0

    if eye_xy_override is not None:
        (xr, yr), (xl, yl) = eye_xy_override
        eye_r = np.array([xr, yr, z_at_xy(xr, yr)], dtype=np.float64)
        eye_l = np.array([xl, yl, z_at_xy(xl, yl)], dtype=np.float64)
    else:
        # Bilateral symmetric iris detector:
        # An eye has a small dark circular pupil/iris (r ~ 3-5mm) flanked horizontally by
        # brighter less-saturated sclera/eyelid (at ±7-11mm), sitting inside the recessed orbital
        # socket (z slightly behind the nose bridge at x=cx, y=eye_y) and below the eyebrow!
        luma = 0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]
        sat = rgb.max(axis=2).astype(np.float64) - rgb.min(axis=2).astype(np.float64)
        px_per_m = inv_span
        r_iris = max(2, int(round(0.0042 * px_per_m)))
        d_sclera = max(4, int(round(0.0085 * px_per_m)))
        d_brow = max(4, int(round(0.011 * px_per_m)))
        d_cheek = max(5, int(round(0.016 * px_per_m)))

        best_score = -1e9
        best_pair = None
        # Search eye_y in [cy - 0.044, cy + 0.026], adult half-IPD in [0.029, 0.038] (58..76mm IPD)
        for y_off in np.linspace(-0.044, 0.026, 36):
            ey = cy + y_off
            _, py_f = xy_to_px(cx, ey)
            py = int(round(py_f))
            if py < d_brow + r_iris + 2 or py >= size - d_cheek - 2:
                continue
            z_nose = z_at_xy(cx, ey - 0.005, r_px=3)
            for half_ipd in np.linspace(0.029, 0.037, 17):
                xr, xl = cx - half_ipd, cx + half_ipd
                pxr_f, _ = xy_to_px(xr, ey)
                pxl_f, _ = xy_to_px(xl, ey)
                pxr, pxl = int(round(pxr_f)), int(round(pxl_f))
                if pxr < d_sclera + 4 or pxl >= size - d_sclera - 4:
                    continue
                zr, zl = zbuf[py, pxr], zbuf[py, pxl]
                if zr < -1e8 or zl < -1e8:
                    continue
                # Eyes sit in recessed orbital sockets (behind nose bridge by 3..28mm)
                if (z_nose - zr) < 0.003 or (z_nose - zl) < 0.003:
                    continue
                s_total = 0.0
                ok = True
                for px_c in (pxr, pxl):
                    iris_l = luma[py - r_iris : py + r_iris + 1, px_c - r_iris : px_c + r_iris + 1].mean()
                    # Horizontal sclera neighbors (±6..10mm): bright AND lower saturation than skin/brow!
                    sc_l_l = luma[py - 2 : py + 3, px_c - d_sclera - 2 : px_c - d_sclera + 3].mean()
                    sc_l_r = luma[py - 2 : py + 3, px_c + d_sclera - 2 : px_c + d_sclera + 3].mean()
                    sc_sat = 0.5 * (
                        sat[py - 2 : py + 3, px_c - d_sclera - 2 : px_c - d_sclera + 3].mean()
                        + sat[py - 2 : py + 3, px_c + d_sclera - 2 : px_c + d_sclera + 3].mean()
                    )
                    sc_l = 0.5 * (sc_l_l + sc_l_r)
                    # Cheek below eye must be warm skin (R > B + 14)
                    chk_rgb = rgb[py + d_cheek - 2 : py + d_cheek + 3, px_c - 3 : px_c + 4].mean(axis=(0, 1))
                    if chk_rgb[0] - chk_rgb[2] < 14.0 or chk_rgb[0] < 65.0:
                        ok = False
                        break
                    # Must NOT be a continuous dark eyebrow bar (brow has dark pixels at BOTH ±d_sclera and bright skin right below at +6mm)
                    below_l = luma[py + r_iris + 2 : py + r_iris + 6, px_c - 3 : px_c + 4].mean()
                    above_l = luma[py - d_brow - 1 : py - d_brow + 2, px_c - 4 : px_c + 5].mean()
                    # True iris has bright sclera on at least one flank (sc_l > iris_l + 8) and low sclera saturation
                    s_eye = (
                        (sc_l - iris_l) * 2.0
                        + max(sc_l_l, sc_l_r) * 0.35
                        - sc_sat * 0.45
                        + (chk_rgb.mean() - iris_l) * 0.45
                    )
                    # Strong penalty if there is a dark eyebrow right below us (meaning we're above the eye!)
                    if below_l < iris_l - 8.0:
                        s_eye -= 45.0
                    # Penalty if both horizontal flanks are as dark as center (solid eyebrow/hood edge!)
                    if sc_l_l < iris_l + 5.0 and sc_l_r < iris_l + 5.0:
                        s_eye -= 50.0
                    # Gentle preference for having a darker brow band ~11mm ABOVE the iris!
                    if above_l < chk_rgb.mean() - 10.0:
                        s_eye += 12.0
                    s_total += s_eye
                if ok and s_total > best_score:
                    best_score = s_total
                    best_pair = ((xr, ey, zr), (xl, ey, zl))

        if best_pair is None:
            # Fallback to donor eye joints lifted to mesh surface
            xr = float(eye_r_j[0]) if eye_r_j is not None else cx - 0.031
            xl = float(eye_l_j[0]) if eye_l_j is not None else cx + 0.031
            ey = float(eye_r_j[1]) - 0.015 if eye_r_j is not None else cy
            eye_r = np.array([xr, ey, z_at_xy(xr, ey)], dtype=np.float64)
            eye_l = np.array([xl, ey, z_at_xy(xl, ey)], dtype=np.float64)
        else:
            eye_r = np.array(best_pair[0], dtype=np.float64)
            eye_l = np.array(best_pair[1], dtype=np.float64)

    return {
        "eye_r": eye_r,
        "eye_l": eye_l,
        "rgb": rgb,
        "zbuf": zbuf,
        "cx": cx,
        "cy": cy,
        "half": half,
        "size": size,
    }


# ---------------------------------------------------------------------------
# 3. Conforming Curved Eyelid Shutter Caps & Blink Clips (#12170)
# ---------------------------------------------------------------------------

def _paint_eyelid_texture_from_face(
    rgb: np.ndarray,
    cx: float,
    cy: float,
    half: float,
    eye_r: np.ndarray,
    eye_l: np.ndarray,
    rx: float,
    h_top: float = 0.0072,
    h_bot: float = 0.0062,
    tile_w: int = 64,
    tile_h: int = 64,
) -> Tuple[bytes, List[int], List[int]]:
    """Paint a painterly 128x64 OPAQUE eyelid texture by sampling the EXACT face texture around
    each eyelid's top/inner/outer/bottom perimeter (filtering out dark lash/iris pixels) and
    harmonically diffusing across the lid interior. The shut lid matches the surrounding skin
    pixel-for-pixel along every edge with zero dark outline and zero flat brown oval look.
    """
    size = rgb.shape[0]
    inv_span = (size - 1) / (2.0 * half)
    img = np.zeros((tile_h, tile_w * 2, 3), dtype=np.uint8)
    us = np.linspace(-1.0, 1.0, tile_w, dtype=np.float64)
    vs = np.linspace(0.0, 1.0, tile_h, dtype=np.float64)
    mean_skins: List[List[int]] = []

    def _orbital_skin(arr: np.ndarray, ref_lum_v: Optional[float] = None) -> Optional[np.ndarray]:
        if len(arr) == 0:
            return None
        lum = arr @ np.array([0.299, 0.587, 0.114])
        sat = arr[:, 0] - arr[:, 2]
        # Reject ONLY pure-black brow/lash hairs and bright low-saturation white sclera;
        # keep ALL genuine orbital-socket shadow tones (including dark skin & hat-shadowed sockets!).
        if ref_lum_v is not None and ref_lum_v > 10.0:
            m = (lum >= 0.52 * ref_lum_v) & ~((sat < 6.0) & (lum > 1.18 * ref_lum_v))
        else:
            p25, p85 = np.percentile(lum, [25.0, 85.0])
            m = (lum >= max(18.0, 0.65 * p25)) & ~((sat < 6.0) & (lum > p85))
        pool = arr[m] if m.sum() >= 3 else arr
        # True 50th-percentile median (NEVER 70th pct highlight!) so baked orbital shading is preserved
        return np.median(pool, axis=0)

    def _sample_patch(px_f: float, py_f: float, rad: int = 3, ref_lum_v: Optional[float] = None) -> Optional[np.ndarray]:
        ix, iy = int(round(px_f)), int(round(py_f))
        x0, x1 = max(0, ix - rad), min(size, ix + rad + 1)
        y0, y1 = max(0, iy - rad), min(size, iy + rad + 1)
        return _orbital_skin(rgb[y0:y1, x0:x1].reshape(-1, 3).astype(np.float64), ref_lum_v=ref_lum_v)

    for idx, eye_pt in enumerate((eye_r, eye_l)):
        px_c = (eye_pt[0] - (cx - half)) * inv_span
        py_c = ((cy + half) - eye_pt[1]) * inv_span

        r_px = max(4, int(round(rx * 0.90 * inv_span)))
        # Sample directly along the clean skin JUST outside upper lid fold (h_top+0.5..3.0mm)
        # and JUST below lower rim (h_bot+0.5..3.0mm) — never dipping down into painted eyelashes!
        y_up0 = max(0, int(round(py_c - (h_top + 0.0032) * inv_span)))
        y_up1 = max(y_up0 + 2, int(round(py_c - (h_top + 0.0005) * inv_span)))
        y_dn0 = min(size - 2, int(round(py_c + (h_bot + 0.0005) * inv_span)))
        y_dn1 = min(size, int(round(py_c + (h_bot + 0.0032) * inv_span)))
        x0 = max(0, int(round(px_c - r_px)))
        x1 = min(size, int(round(px_c + r_px + 1)))

        dn_med = _orbital_skin(rgb[y_dn0:y_dn1, x0:x1].reshape(-1, 3).astype(np.float64))
        dn_lum = float(dn_med @ np.array([0.299, 0.587, 0.114])) if dn_med is not None else None
        up_med = _orbital_skin(rgb[y_up0:y_up1, x0:x1].reshape(-1, 3).astype(np.float64), ref_lum_v=dn_lum)
        if up_med is None and dn_med is None:
            ref_skin = np.array([150.0, 108.0, 84.0])
        elif up_med is None:
            ref_skin = dn_med
        elif dn_med is None:
            ref_skin = up_med
        else:
            # Blend upper orbital skin with lower orbital rim; if thick brows/eyeshadow darken the
            # upper band well below the lower lid rim, lean toward the clean orbital skin tone so
            # shut lids never turn into a dark brown oval on fair-skinned faces (while dark/shadowed
            # faces whose lower rim is ALSO dark stay authentically shadowed!).
            up_lum = float(up_med @ np.array([0.299, 0.587, 0.114]))
            if dn_lum is not None and up_lum < 0.86 * dn_lum:
                ref_skin = 0.35 * up_med + 0.65 * dn_med
            else:
                ref_skin = 0.58 * up_med + 0.42 * dn_med
        mean_skins.append([int(round(c)) for c in ref_skin])
        ref_lum = float(ref_skin @ np.array([0.299, 0.587, 0.114]))

        # Sample perimeter colors right outside the eyelid-to-face meeting seam (1.1mm outside,
        # clearing upper lashes & lower waterline while staying inside the orbital socket!)
        top_row = np.zeros((tile_w, 3), dtype=np.float64)
        bot_row = np.zeros((tile_w, 3), dtype=np.float64)
        for ci, u in enumerate(us):
            arch_t = max(0.0, 1.0 - 0.85 * u * u) ** 0.55
            arch_b = max(0.0, 1.0 - 0.92 * u * u) ** 0.65
            sx = px_c + u * rx * inv_span
            sy_t = py_c - (h_top * arch_t + 0.0012) * inv_span
            sy_b = py_c + (h_bot * arch_b + 0.0011) * inv_span
            ct = _sample_patch(sx, sy_t, rad=3, ref_lum_v=ref_lum)
            cb = _sample_patch(sx, sy_b, rad=3, ref_lum_v=ref_lum)
            # Reject brow-hair / eyeshadow spikes (< 0.72 * ref_lum) or bright sclera (> 1.24 * ref_lum)
            if ct is not None:
                lt = float(ct @ np.array([0.299, 0.587, 0.114]))
                top_row[ci] = ct if (0.72 * ref_lum <= lt <= 1.24 * ref_lum) else ref_skin
            else:
                top_row[ci] = ref_skin
            if cb is not None:
                lb = float(cb @ np.array([0.299, 0.587, 0.114]))
                bot_row[ci] = cb if (0.72 * ref_lum <= lb <= 1.24 * ref_lum) else ref_skin
            else:
                bot_row[ci] = ref_skin

        # Smooth perimeter gently horizontally while preserving exact left-to-right orbital lighting
        k_sm = np.array([1, 2, 4, 6, 8, 6, 4, 2, 1], dtype=np.float64)
        k_sm /= k_sm.sum()
        for ch in range(3):
            top_row[:, ch] = np.convolve(np.pad(top_row[:, ch], 4, mode="edge"), k_sm, mode="valid")
            bot_row[:, ch] = np.convolve(np.pad(bot_row[:, ch], 4, mode="edge"), k_sm, mode="valid")

        # Also sample inner & outer eye-corner skin right at u = +-1.04 so corners blend seamlessly!
        c_left = _sample_patch(px_c - rx * 1.04 * inv_span, py_c, rad=3, ref_lum_v=ref_lum)
        c_right = _sample_patch(px_c + rx * 1.04 * inv_span, py_c, rad=3, ref_lum_v=ref_lum)
        if c_left is None or not (0.55 * ref_lum <= float(c_left @ np.array([0.299, 0.587, 0.114])) <= 1.30 * ref_lum):
            c_left = 0.5 * (top_row[0] + bot_row[0])
        if c_right is None or not (0.55 * ref_lum <= float(c_right @ np.array([0.299, 0.587, 0.114])) <= 1.30 * ref_lum):
            c_right = 0.5 * (top_row[-1] + bot_row[-1])

        left_col = np.zeros((tile_h, 3), dtype=np.float64)
        right_col = np.zeros((tile_h, 3), dtype=np.float64)
        for ri, v in enumerate(vs):
            w_mid = math.sin(math.pi * v)
            lin_l = (1.0 - v) * top_row[0] + v * bot_row[0]
            lin_r = (1.0 - v) * top_row[-1] + v * bot_row[-1]
            left_col[ri] = (1.0 - 0.55 * w_mid) * lin_l + 0.55 * w_mid * c_left
            right_col[ri] = (1.0 - 0.55 * w_mid) * lin_r + 0.55 * w_mid * c_right

        # Coons-patch interpolation from all 4 exact orbital perimeter edges (NO brightening!)
        V_g = vs[:, None, None]
        U_g = (0.5 * (us + 1.0))[None, :, None]
        c00, c01, c10, c11 = top_row[0], top_row[-1], bot_row[0], bot_row[-1]
        bilin = (
            (1.0 - U_g) * (1.0 - V_g) * c00
            + U_g * (1.0 - V_g) * c01
            + (1.0 - U_g) * V_g * c10
            + U_g * V_g * c11
        )
        col = (
            (1.0 - V_g) * top_row[None, :, :]
            + V_g * bot_row[None, :, :]
            + (1.0 - U_g) * left_col[:, None, :]
            + U_g * right_col[:, None, :]
            - bilin
        )

        # Whisper-soft anatomical eyelid-meeting crease ONLY on central lower 10% (max 14% warm shade,
        # zero dark outline, zero corner darkening) so closed eye reads naturally without looking pasted on!
        lash_w = (
            (np.clip((vs[:, None] - 0.88) / 0.10, 0.0, 1.0) ** 1.4)
            * np.clip((1.0 - vs[:, None]) / 0.04, 0.35, 1.0)
            * np.maximum(0.0, 1.0 - (us[None, :] / 0.72) ** 2)
            * 0.16
        )
        col = col * (1.0 - lash_w[:, :, None]) + (col * 0.55) * lash_w[:, :, None]

        img[:, idx * tile_w : (idx + 1) * tile_w] = np.clip(np.rint(col), 0, 255).astype(np.uint8)

    bio = io.BytesIO()
    Image.fromarray(img, "RGB").save(bio, format="PNG")
    return bio.getvalue(), mean_skins[0], mean_skins[1]


def _bilinear_sample_rgb(arr: np.ndarray, px: np.ndarray, py: np.ndarray) -> np.ndarray:
    h, w = arr.shape[:2]
    fx = np.clip(px, 0.0, w - 1.0)
    fy = np.clip(py, 0.0, h - 1.0)
    x0 = np.floor(fx).astype(np.int32)
    y0 = np.floor(fy).astype(np.int32)
    x1 = np.minimum(x0 + 1, w - 1)
    y1 = np.minimum(y0 + 1, h - 1)
    dx = (fx - x0)[..., None]
    dy = (fy - y0)[..., None]
    return (
        (1.0 - dx) * (1.0 - dy) * arr[y0, x0]
        + dx * (1.0 - dy) * arr[y0, x1]
        + (1.0 - dx) * dy * arr[y1, x0]
        + dx * dy * arr[y1, x1]
    )


def _harmonic_fill_from_boundary(delta_edge: np.ndarray, iters: int = 200) -> np.ndarray:
    """Solve 2D Laplace equation on (H, W, 3) keeping all 4 border edges fixed to `delta_edge`."""
    h, w, _ = delta_edge.shape
    vs = np.linspace(0.0, 1.0, h)[:, None, None]
    us = np.linspace(0.0, 1.0, w)[None, :, None]
    c00, c01, c10, c11 = delta_edge[0, 0], delta_edge[0, -1], delta_edge[-1, 0], delta_edge[-1, -1]
    bilin = (1.0 - us) * (1.0 - vs) * c00 + us * (1.0 - vs) * c01 + (1.0 - us) * vs * c10 + us * vs * c11
    u = (
        (1.0 - vs) * delta_edge[0:1, :, :]
        + vs * delta_edge[-1:, :, :]
        + (1.0 - us) * delta_edge[:, 0:1, :]
        + us * delta_edge[:, -1:, :]
        - bilin
    )
    b_top = delta_edge[0, :].copy()
    b_bot = delta_edge[-1, :].copy()
    b_lft = delta_edge[:, 0].copy()
    b_rgt = delta_edge[:, -1].copy()
    for _ in range(iters):
        u[1:-1, 1:-1] = 0.25 * (u[:-2, 1:-1] + u[2:, 1:-1] + u[1:-1, :-2] + u[1:-1, 2:])
        u[0, :] = b_top
        u[-1, :] = b_bot
        u[:, 0] = b_lft
        u[:, -1] = b_rgt
    return u


def render_front_head_ortho(
    core_glb: Path,
    *,
    eye_xy_override: Optional[Tuple[Tuple[float, float], Tuple[float, float]]] = None,
    half_m: float = 0.115,
    size: int = 768,
) -> Tuple[Image.Image, dict]:
    """Render an unlit orthographic front head painting of primitive 0 (open eyes, no eyelid mesh)
    centered on the character's verified eye midpoint, for closed-eye image-edit projection."""
    core_glb = Path(core_glb)
    gltf, blob = _read_glb(core_glb)
    name2idx = {n.get("name", ""): i for i, n in enumerate(gltf["nodes"])}
    eff_override = eye_xy_override
    if eff_override is None and "Eyelid_R" in name2idx and "Eyelid_L" in name2idx:
        nr_old = gltf["nodes"][name2idx["Eyelid_R"]]
        nl_old = gltf["nodes"][name2idx["Eyelid_L"]]
        er_ext = (nr_old.get("extras") or {}).get("eyelid_eye_center")
        el_ext = (nl_old.get("extras") or {}).get("eyelid_eye_center")
        if er_ext is not None and el_ext is not None:
            eff_override = ((float(er_ext[0]), float(er_ext[1])), (float(el_ext[0]), float(el_ext[1])))
        else:
            worlds, _ = _compute_world_matrices(gltf)
            pr_old = worlds[name2idx["Eyelid_R"]][:3, 3]
            pl_old = worlds[name2idx["Eyelid_L"]][:3, 3]
            eff_override = ((float(pr_old[0]), float(pr_old[1])), (float(pl_old[0]), float(pl_old[1])))

    eye_info = detect_face_eyes_from_glb(core_glb, eye_xy_override=eff_override)
    eye_r = np.asarray(eye_info["eye_r"], dtype=np.float64)
    eye_l = np.asarray(eye_info["eye_l"], dtype=np.float64)
    eye_mid = 0.5 * (eye_r + eye_l)
    cx, cy = float(eye_mid[0]), float(eye_mid[1]) - 0.015

    prim = gltf["meshes"][0]["primitives"][0]
    V = _read_acc(gltf, blob, prim["attributes"]["POSITION"]).astype(np.float64)
    UV = _read_acc(gltf, blob, prim["attributes"]["TEXCOORD_0"]).astype(np.float64)
    F = _read_acc(gltf, blob, prim["indices"]).reshape(-1, 3).astype(np.int32)

    mat = gltf["materials"][prim.get("material", 0)]
    ti = mat["pbrMetallicRoughness"]["baseColorTexture"]["index"]
    ii = gltf["textures"][ti]["source"]
    bv = gltf["bufferViews"][gltf["images"][ii]["bufferView"]]
    off = bv.get("byteOffset", 0)
    tex_arr = np.asarray(Image.open(io.BytesIO(blob[off : off + bv["byteLength"]])).convert("RGB"), dtype=np.float32)
    th, tw = tex_arr.shape[:2]

    xs = (V[:, 0] - (cx - half_m)) / (2.0 * half_m) * (size - 1)
    ys = ((cy + half_m) - V[:, 1]) / (2.0 * half_m) * (size - 1)
    zs = V[:, 2]

    tri_x, tri_y = xs[F], ys[F]
    vis = np.where(
        (tri_x.max(axis=1) >= 0)
        & (tri_x.min(axis=1) <= size - 1)
        & (tri_y.max(axis=1) >= 0)
        & (tri_y.min(axis=1) <= size - 1)
    )[0]

    zbuf = np.full((size, size), -1e9, dtype=np.float32)
    cbuf = np.full((size, size, 3), 26, dtype=np.uint8)
    for ti_idx in vis:
        i0, i1, i2 = F[ti_idx]
        x0, y0, z0 = xs[i0], ys[i0], zs[i0]
        x1, y1, z1 = xs[i1], ys[i1], zs[i1]
        x2, y2, z2 = xs[i2], ys[i2], zs[i2]
        area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
        if abs(area) < 1e-6:
            continue
        if np.cross(V[i1] - V[i0], V[i2] - V[i0])[2] < 0.0:
            continue
        bx0, bx1 = max(0, int(math.floor(min(x0, x1, x2)))), min(size - 1, int(math.ceil(max(x0, x1, x2))))
        by0, by1 = max(0, int(math.floor(min(y0, y1, y2)))), min(size - 1, int(math.ceil(max(y0, y1, y2))))
        if bx1 < bx0 or by1 < by0:
            continue
        px = np.arange(bx0, bx1 + 1, dtype=np.float64)[None, :] + 0.5
        py = np.arange(by0, by1 + 1, dtype=np.float64)[:, None] + 0.5
        w0 = ((x1 - px) * (y2 - py) - (x2 - px) * (y1 - py)) / area
        w1 = ((x2 - px) * (y0 - py) - (x0 - px) * (y2 - py)) / area
        w2 = 1.0 - w0 - w1
        inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
        if not np.any(inside):
            continue
        zz = (w0 * z0 + w1 * z1 + w2 * z2).astype(np.float32)
        sub_z = zbuf[by0 : by1 + 1, bx0 : bx1 + 1]
        hit = inside & (zz > sub_z)
        if not np.any(hit):
            continue
        sub_z[hit] = zz[hit]
        u = w0[hit] * UV[i0, 0] + w1[hit] * UV[i1, 0] + w2[hit] * UV[i2, 0]
        v = w0[hit] * UV[i0, 1] + w1[hit] * UV[i1, 1] + w2[hit] * UV[i2, 1]
        rgb_s = _bilinear_sample_rgb(tex_arr, np.clip(u, 0.0, 1.0) * (tw - 1), np.clip(v, 0.0, 1.0) * (th - 1))
        cbuf[by0 : by1 + 1, bx0 : bx1 + 1][hit] = np.clip(np.rint(rgb_s), 0, 255).astype(np.uint8)

    meta = {
        "cx": cx,
        "cy": cy,
        "half_m": half_m,
        "size": size,
        "eye_r": eye_r.tolist(),
        "eye_l": eye_l.tolist(),
    }
    return Image.fromarray(cbuf), meta


def verify_closed_eye_face_preservation(
    open_arr: np.ndarray,
    closed_arr: np.ndarray,
    meta: dict,
    eye_r: np.ndarray,
    eye_l: np.ndarray,
    *,
    max_outside_mad: float = 12.0,
) -> dict:
    """Verify that the painted closed-eye front image kept the rest of the face unchanged outside
    the two eye regions (returns metrics and raises ValueError if face drifted beyond threshold)."""
    cx, cy, half_m, size = meta["cx"], meta["cy"], meta["half_m"], meta["size"]
    inv_span = (size - 1) / (2.0 * half_m)
    yy, xx = np.mgrid[0:size, 0:size]
    # Foreground face region (exclude solid background RGB ~26)
    fg = np.max(np.abs(open_arr - 26.0), axis=2) > 8.0
    eye_mask = np.zeros((size, size), dtype=bool)
    for ep in (eye_r, eye_l):
        px_c = (ep[0] - (cx - half_m)) * inv_span
        py_c = ((cy + half_m) - ep[1]) * inv_span
        rx_p = 0.024 * inv_span
        ry_p = 0.014 * inv_span
        eye_mask |= (((xx - px_c) / rx_p) ** 2 + ((yy - py_c) / ry_p) ** 2) <= 1.0

    outside = fg & ~eye_mask
    inside = fg & eye_mask
    diff = np.abs(closed_arr - open_arr).mean(axis=2)
    out_mad = float(diff[outside].mean()) if outside.any() else 0.0
    out_p95 = float(np.percentile(diff[outside], 95.0)) if outside.any() else 0.0
    in_mad = float(diff[inside].mean()) if inside.any() else 0.0
    passed = out_mad <= float(max_outside_mad) and in_mad >= 3.0
    res = {
        "outside_face_mad": round(out_mad, 2),
        "outside_face_p95": round(out_p95, 2),
        "inside_eye_mad": round(in_mad, 2),
        "passed": passed,
    }
    if not passed:
        raise ValueError(
            f"Closed-eye face preservation check failed: outside_mad={out_mad:.2f} (max {max_outside_mad}), "
            f"inside_eye_mad={in_mad:.2f} (need >= 3.0)"
        )
    return res


def _rasterize_prim0_zbuf(
    gltf: dict,
    blob: bytes,
    cx: float,
    cy: float,
    half_m: float,
    size: int = 512,
) -> np.ndarray:
    """Fast exact orthographic front-triangle Z-buffer of primitive 0 (open face mesh)."""
    prim = gltf["meshes"][0]["primitives"][0]
    V = _read_acc(gltf, blob, prim["attributes"]["POSITION"]).astype(np.float64)
    F = _read_acc(gltf, blob, prim["indices"]).reshape(-1, 3).astype(np.int32)
    xs = (V[:, 0] - (cx - half_m)) / (2.0 * half_m) * (size - 1)
    ys = ((cy + half_m) - V[:, 1]) / (2.0 * half_m) * (size - 1)
    zs = V[:, 2]
    tri_x, tri_y = xs[F], ys[F]
    vis = np.where(
        (tri_x.max(axis=1) >= 0)
        & (tri_x.min(axis=1) <= size - 1)
        & (tri_y.max(axis=1) >= 0)
        & (tri_y.min(axis=1) <= size - 1)
    )[0]
    zbuf = np.full((size, size), -1e9, dtype=np.float32)
    for ti_idx in vis:
        i0, i1, i2 = F[ti_idx]
        x0, y0, z0 = xs[i0], ys[i0], zs[i0]
        x1, y1, z1 = xs[i1], ys[i1], zs[i1]
        x2, y2, z2 = xs[i2], ys[i2], zs[i2]
        area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
        if abs(area) < 1e-6 or np.cross(V[i1] - V[i0], V[i2] - V[i0])[2] < 0.0:
            continue
        bx0, bx1 = max(0, int(math.floor(min(x0, x1, x2)))), min(size - 1, int(math.ceil(max(x0, x1, x2))))
        by0, by1 = max(0, int(math.floor(min(y0, y1, y2)))), min(size - 1, int(math.ceil(max(y0, y1, y2))))
        if bx1 < bx0 or by1 < by0:
            continue
        px = np.arange(bx0, bx1 + 1, dtype=np.float64)[None, :] + 0.5
        py = np.arange(by0, by1 + 1, dtype=np.float64)[:, None] + 0.5
        w0 = ((x1 - px) * (y2 - py) - (x2 - px) * (y1 - py)) / area
        w1 = ((x2 - px) * (y0 - py) - (x0 - px) * (y2 - py)) / area
        w2 = 1.0 - w0 - w1
        inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
        if not np.any(inside):
            continue
        zz = (w0 * z0 + w1 * z1 + w2 * z2).astype(np.float32)
        sub_z = zbuf[by0 : by1 + 1, bx0 : bx1 + 1]
        hit = inside & (zz > sub_z)
        sub_z[hit] = zz[hit]
    return zbuf


def _measure_eye_box_from_diff(
    open_arr: np.ndarray,
    closed_arr: np.ndarray,
    meta: dict,
    eye_pt: np.ndarray,
    ipd: float,
    *,
    is_left: Optional[bool] = None,
    eye_mid_x: Optional[float] = None,
) -> Tuple[float, float, float, float, float]:
    """Measure the exact closed-eye box `(rx, h_top, h_bot, dx_center, dy_center)` directly from
    `open_arr` vs `closed_arr` so the lid ALWAYS:
    1. Covers 100% of what changed inside the eye (no open pupil/iris/sclera peeking above or beside it),
    2. Extends >= 2.2mm BELOW the painted dark lash line in `closed_arr` so the entire lash curve sits
       cleanly inside the lid texture and is never cut off or bleached by boundary matching,
    3. Reaches cleanly past both inner and outer corners without crossing the nose bridge or steel helmet rim.
    """
    from scipy.ndimage import binary_dilation, label

    cx, cy, half_m, size = meta["cx"], meta["cy"], meta["half_m"], meta["size"]
    inv_span = (size - 1) / (2.0 * half_m)
    px_c = (eye_pt[0] - (cx - half_m)) * inv_span
    py_c = ((cy + half_m) - eye_pt[1]) * inv_span

    diff_full = np.linalg.norm(closed_arr - open_arr, axis=2)
    luma_op = open_arr @ np.array([0.299, 0.587, 0.114])
    luma_cl = closed_arr @ np.array([0.299, 0.587, 0.114])
    # Mask out neutral-grey steel helmet metal (low chroma R-B < 12 and luma > 68) so helmet shading
    # changes never hijack the eye bounding box on helmeted fighters!
    chroma_op = open_arr[..., 0] - open_arr[..., 2]
    chroma_cl = closed_arr[..., 0] - closed_arr[..., 2]
    is_metal = (np.abs(chroma_op) < 11.0) & (np.abs(chroma_cl) < 11.0) & (luma_op > 68.0) & (luma_cl > 68.0)

    rx_s, ry_s = int(round(0.026 * inv_span)), int(round(0.022 * inv_span))
    x0, x1 = max(0, int(round(px_c)) - rx_s), min(size, int(round(px_c)) + rx_s + 1)
    y0, y1 = max(0, int(round(py_c)) - ry_s), min(size, int(round(py_c)) + ry_s + 1)
    if is_left is not None and eye_mid_x is not None:
        mid_px = int(round((eye_mid_x - (cx - half_m)) * inv_span))
        margin = int(round(0.006 * inv_span))
        if is_left:
            x0 = max(x0, mid_px + margin)
        else:
            x1 = min(x1, mid_px - margin)

    sub_d = diff_full[y0:y1, x0:x1].copy()
    sub_d[is_metal[y0:y1, x0:x1]] = 0.0
    if sub_d.size == 0 or sub_d.max() < 16.0:
        return (float(np.clip(0.27 * ipd, 0.0155, 0.0190)), 0.0075, 0.0080, 0.0, 0.0)

    # Locate the main connected eye-edit cluster (strongest total diff around the painted eye)
    th = max(20.0, float(np.percentile(sub_d, 98.5)) * 0.30)
    m = binary_dilation(sub_d >= th, iterations=2)
    lbl, n_cc = label(m)
    best_cc, best_sc = 0, -1.0
    for cid in range(1, n_cc + 1):
        cm = lbl == cid
        if cm.sum() < 35:
            continue
        sc = float(sub_d[cm].sum())
        if sc > best_sc:
            best_sc, best_cc = sc, cid
    cm = (lbl == best_cc) if best_cc > 0 else (sub_d >= th)
    ys_m, xs_m = np.where(cm)
    if len(xs_m) < 20:
        return (float(np.clip(0.27 * ipd, 0.0155, 0.0190)), 0.0075, 0.0080, 0.0, 0.0)

    # Tight percentiles on the actual eye-edit cluster
    bx0 = x0 + float(np.percentile(xs_m, 1.0))
    bx1 = x0 + float(np.percentile(xs_m, 99.0))
    by_top = y0 + float(np.percentile(ys_m, 1.5))
    by_bot = y0 + float(np.percentile(ys_m, 98.5))

    # ALSO scan closed_arr inside [bx0..bx1] from center downward to locate the painted dark lash line!
    # Guarantee by_bot extends at least 2.2mm BELOW the darkest lash arc so lashes are 100% inside the lid!
    lx0 = max(0, int(round(bx0 + 0.15 * (bx1 - bx0))))
    lx1 = min(size, int(round(bx1 - 0.15 * (bx1 - bx0))))
    scan_y0 = max(0, int(round(0.5 * (by_top + by_bot) - 0.002 * inv_span)))
    scan_y1 = min(size, int(round(by_bot + 0.0045 * inv_span)))
    if lx1 > lx0 + 4 and scan_y1 > scan_y0 + 3:
        band_l = luma_cl[scan_y0:scan_y1, lx0:lx1]
        # Darkest row per column = exact painted closed lash line!
        lash_ys = scan_y0 + np.argmin(band_l, axis=0)
        lash_bot_px = float(np.percentile(lash_ys, 85.0))
        by_bot = max(by_bot, lash_bot_px + 0.0022 * inv_span)

    # Pad cleanly past both eye corners (+1.8mm), above upper crease (+1.8mm), and below lashes (+1.6mm)
    bx0 -= 0.0018 * inv_span
    bx1 += 0.0018 * inv_span
    by_top -= 0.0018 * inv_span
    by_bot += 0.0016 * inv_span
    if is_left is not None and eye_mid_x is not None:
        mid_px = (eye_mid_x - (cx - half_m)) * inv_span
        margin = 0.0045 * inv_span
        if is_left:
            bx0 = max(bx0, mid_px + margin)
        else:
            bx1 = min(bx1, mid_px - margin)

    cx_box_px = 0.5 * (bx0 + bx1)
    cy_box_px = 0.5 * (by_top + by_bot)
    dx_c = float(np.clip((cx_box_px - px_c) / inv_span, -0.015, 0.015))
    dy_c = float(np.clip((py_c - cy_box_px) / inv_span, -0.016, 0.010))

    rx = float(np.clip(0.5 * (bx1 - bx0) / inv_span, 0.0145, min(0.0200, 0.305 * ipd)))
    h_top = float(np.clip((cy_box_px - by_top) / inv_span, 0.0062, 0.0100))
    h_bot = float(np.clip((by_bot - cy_box_px) / inv_span, 0.0065, 0.0105))
    return rx, h_top, h_bot, dx_c, dy_c


def _project_qwen_eyelid_texture(
    open_arr: np.ndarray,
    closed_arr: np.ndarray,
    meta: dict,
    eye_specs: List[Tuple[np.ndarray, float, float, float]],
    u_eye: np.ndarray,
    u_up: np.ndarray,
    *,
    tile_w: int = 128,
    tile_h: int = 128,
    lash_soften: float = 0.0,
) -> Tuple[bytes, List[int], List[int]]:
    """Project a painted closed-eye front head image onto the OPAQUE eyelid atlas with clamped 2D
    harmonic boundary matching (matches surrounding skin seamlessly without ever bleaching dark lashes!)
    and automatic green hood-spill lash cleanup."""
    cx, cy, half_m, size = meta["cx"], meta["cy"], meta["half_m"], meta["size"]
    inv_span = (size - 1) / (2.0 * half_m)

    us = np.linspace(-1.0, 1.0, tile_w, dtype=np.float64)
    vs = np.linspace(0.0, 1.0, tile_h, dtype=np.float64)
    U, V = np.meshgrid(us, vs)

    atlas = np.zeros((tile_h, tile_w * 2, 3), dtype=np.uint8)
    mean_skins: List[List[int]] = []
    for idx, (eye_c, rx, h_top, h_bot) in enumerate(eye_specs):
        arch_t = np.maximum(0.0, 1.0 - 0.72 * U * U) ** 0.45
        arch_b = np.maximum(0.0, 1.0 - 0.75 * U * U) ** 0.45
        lx = U * rx
        ly = (h_top * arch_t) * (1.0 - V) + (-h_bot * arch_b) * V

        pts = eye_c[None, None, :] + lx[..., None] * u_eye[None, None, :] + ly[..., None] * u_up[None, None, :]
        px = (pts[..., 0] - (cx - half_m)) * inv_span
        py = ((cy + half_m) - pts[..., 1]) * inv_span

        c_open = _bilinear_sample_rgb(open_arr, px, py)
        c_closed = _bilinear_sample_rgb(closed_arr, px, py)

        # Clamp boundary delta to [-16, +16] RGB so unchanged surrounding skin matches pixel-for-pixel
        # while a lash tip or cheek highlight near the edge can NEVER bleach the painted lash line!
        delta_clamped = np.clip(c_open - c_closed, -16.0, 16.0)
        delta_h = _harmonic_fill_from_boundary(delta_clamped, iters=200)
        c_lid = np.clip(c_closed + delta_h, 0.0, 255.0)

        # Clean any stray green hood-reflected pixels among the lower lashes (e.g. green-hooded faces)
        green_mask = (V >= 0.50) & (c_lid[..., 1] > c_lid[..., 0] + 4.0) & (c_lid[..., 1] > c_lid[..., 2] + 4.0)
        if np.any(green_mask):
            rb_avg = 0.5 * (c_lid[..., 0] + c_lid[..., 2])
            c_lid[green_mask, 1] = np.minimum(c_lid[green_mask, 1], rb_avg[green_mask] * 0.92)
            # Also gently darken overly bright green-yellow lash tips back to natural dark lash tone
            bright_g = green_mask & ((c_lid @ np.array([0.299, 0.587, 0.114])) > 95.0)
            if np.any(bright_g):
                c_lid[bright_g] *= 0.55

        if lash_soften > 0.0:
            mid_skin = np.median(c_lid[int(0.25 * tile_h) : int(0.55 * tile_h), int(0.20 * tile_w) : int(0.80 * tile_w)].reshape(-1, 3), axis=0)
            mid_lum = float(mid_skin @ np.array([0.299, 0.587, 0.114]))
            pix_lum = c_lid @ np.array([0.299, 0.587, 0.114])
            v_gate = np.clip((V - 0.50) / 0.12, 0.0, 1.0)
            darkness = np.clip((0.58 * mid_lum - pix_lum) / max(12.0, 0.48 * mid_lum), 0.0, 1.0)
            w_soft = float(lash_soften) * v_gate * darkness
            target_tone = 0.72 * mid_skin[None, None, :]
            c_lid = c_lid * (1.0 - w_soft[..., None]) + target_tone * w_soft[..., None]

        mean_skins.append([int(round(x)) for x in np.median(c_lid[int(0.25 * tile_h) : int(0.65 * tile_h)].reshape(-1, 3), axis=0)])
        atlas[:, idx * tile_w : (idx + 1) * tile_w] = np.clip(np.rint(c_lid), 0, 255).astype(np.uint8)

    bio = io.BytesIO()
    Image.fromarray(atlas, "RGB").save(bio, format="PNG")
    return bio.getvalue(), mean_skins[0], mean_skins[1]


def _build_conforming_eyelid_cap(
    eye_c: np.ndarray,
    u_eye: np.ndarray,
    u_up: np.ndarray,
    u_fwd: np.ndarray,
    head_V: np.ndarray,
    head_tree: cKDTree,
    *,
    rx: float,
    h_top: float,
    h_bot: float,
    r_ball: float,
    theta_open_rad: float,
    retreat_open_m: float,
    uv_x0: float,
    uv_x1: float,
    nu: int = 23,
    nv: int = 17,
    s_min: float = 0.08,
    s_x_min: float = 0.15,
    zbuf_info: Optional[Tuple[np.ndarray, float, float, float]] = None,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, float, float, np.ndarray]:
    """Build one conforming OPAQUE upper-eyelid curtain anchored at the upper eyelid crease.

    When `zbuf_info = (zbuf_face, cx, cy, half_m)` is provided, conforms directly to the exact
    front-triangle Z-buffer of the open face (excluding protruding helmet/hood overhangs > +7.5mm
    in front of eye center), eliminating jagged seams, grid aliasing, and eyeball poke-through.
    """
    us = np.linspace(-1.0, 1.0, nu, dtype=np.float64)
    vs = np.linspace(0.0, 1.0, nv, dtype=np.float64)

    rel_h = head_V - eye_c[None, :]
    hx = rel_h @ u_eye
    hy = rel_h @ u_up
    hz = rel_h @ u_fwd
    xy_tree = cKDTree(np.column_stack([hx, hy]))

    z_eye_ref = float(eye_c @ u_fwd)

    def _surf_stats(lx_s: float, ly_s: float, rad: float = 0.0028) -> Tuple[float, float, float]:
        if zbuf_info is not None:
            zb, z_cx, z_cy, z_hm = zbuf_info
            z_sz = zb.shape[0]
            z_inv = (z_sz - 1) / (2.0 * z_hm)
            pt_w = eye_c + lx_s * u_eye + ly_s * u_up
            px_f = (pt_w[0] - (z_cx - z_hm)) * z_inv
            py_f = ((z_cy + z_hm) - pt_w[1]) * z_inv
            rp = max(2, int(round(rad * z_inv)))
            ix, iy = int(round(px_f)), int(round(py_f))
            x0, x1 = max(0, ix - rp), min(z_sz, ix + rp + 1)
            y0, y1 = max(0, iy - rp), min(z_sz, iy + rp + 1)
            patch = zb[y0:y1, x0:x1]
            # Convert world Z to local fwd offset relative to eye_c; ignore background & protruding helmet/hood (> +7.5mm)!
            valid = patch[patch > -1e6] - z_eye_ref
            if valid.size >= 3:
                face_only = valid[valid <= 0.0075]
                pool = face_only if face_only.size >= 3 else np.minimum(valid, 0.0075)
                return float(np.median(pool)), float(np.max(pool)), float(np.min(pool))
        idxs = xy_tree.query_ball_point([lx_s, ly_s], r=rad)
        if len(idxs) < 5:
            _, idxs = xy_tree.query([lx_s, ly_s], k=min(8, len(head_V)))
            idxs = list(np.atleast_1d(idxs))
        cx_c, cy_c, cz_c = hx[idxs], hy[idxs], hz[idxs]
        face_c = cz_c[cz_c <= 0.0075]
        if face_c.size >= 3:
            cz_c = face_c
        return float(np.median(cz_c)), float(np.max(cz_c)), float(np.min(cz_c))

    z_top_mid, _, _ = _surf_stats(0.0, h_top)
    piv_world = eye_c + h_top * u_up + z_top_mid * u_fwd
    R_eye = np.column_stack([u_eye, u_up, u_fwd])

    lxs = np.zeros((nv, nu), dtype=np.float64)
    lys = np.zeros((nv, nu), dtype=np.float64)
    z_idws = np.zeros((nv, nu), dtype=np.float64)
    z_maxs = np.zeros((nv, nu), dtype=np.float64)
    uvs = np.zeros((nv, nu, 2), dtype=np.float64)

    for j, v in enumerate(vs):
        for i, u in enumerate(us):
            lx = u * rx
            arch_top = max(0.0, 1.0 - 0.72 * u * u) ** 0.45
            arch_bot = max(0.0, 1.0 - 0.75 * u * u) ** 0.45
            ly = (h_top * arch_top) * (1.0 - v) + (-h_bot * arch_bot) * v
            lxs[j, i] = lx
            lys[j, i] = ly
            zi, zmx, _ = _surf_stats(lx, ly, rad=0.0022)
            z_idws[j, i] = zi
            z_maxs[j, i] = zmx
            uvs[j, i] = [uv_x0 + (uv_x1 - uv_x0) * (0.5 * (u + 1.0)), v]

    # Running max of exact face-triangle Z from top crease downward guarantees ZERO eyeball poke-through
    # and ZERO jagged seam at 25/50/75/100%, while staying cleanly BEHIND any steel helmet rim!
    z_sweep_max = np.maximum.accumulate(z_maxs, axis=0)

    pts_shut = np.zeros((nv, nu, 3), dtype=np.float64)
    n_smooth = np.zeros((nv, nu, 3), dtype=np.float64)
    for j, v in enumerate(vs):
        for i, u in enumerate(us):
            edge_u = max(0.0, 1.0 - (u * u) ** 5.0)
            vt = float(np.clip(v / 0.09, 0.0, 1.0))
            edge_v_top = vt * vt * (3.0 - 2.0 * vt)
            edge_v_bot = 1.0 - 0.12 * float(np.clip((v - 0.92) / 0.08, 0.0, 1.0))
            w_in = edge_u * edge_v_top
            z_env = min(z_sweep_max[j, i], z_idws[j, i] + 0.0085)
            z_base = z_idws[j, i] * (1.0 - w_in) + z_env * w_in
            # Perimeter (v=0 or |u|=1) tucks -0.5mm into surrounding skin; full interior clears
            # every eyeball triangle cleanly by +2.8mm (never poking through helmet rim > +7.5mm!)
            dz = -0.0005 + 0.0033 * (edge_u * edge_v_top * edge_v_bot)
            pts_shut[j, i] = eye_c + lxs[j, i] * u_eye + lys[j, i] * u_up + (z_base + dz) * u_fwd
            ns = u_fwd + 0.16 * u * u_eye + 0.14 * (1.0 - 2.0 * v) * u_up
            n_smooth[j, i] = ns / max(1e-8, float(np.linalg.norm(ns)))

    tris = []
    for j in range(nv - 1):
        for i in range(nu - 1):
            a = j * nu + i
            b = a + 1
            c = a + nu
            d = c + 1
            tris.append([a, c, b])
            tris.append([b, c, d])
    F = np.asarray(tris, dtype=np.uint32)

    V_shut = pts_shut.reshape(-1, 3)
    N_geom = np.zeros_like(V_shut)
    for t0, t1, t2 in F:
        fn = np.cross(V_shut[t1] - V_shut[t0], V_shut[t2] - V_shut[t0])
        N_geom[t0] += fn
        N_geom[t1] += fn
        N_geom[t2] += fn
    N_geom /= np.maximum(np.linalg.norm(N_geom, axis=1, keepdims=True), 1e-8)
    N_shut = 0.15 * N_geom + 0.85 * n_smooth.reshape(-1, 3)
    N_shut /= np.maximum(np.linalg.norm(N_shut, axis=1, keepdims=True), 1e-8)

    loc_shut = (V_shut - piv_world[None, :]) @ R_eye
    loc_open = loc_shut.copy()
    loc_open[:, 0] *= float(s_x_min)
    loc_open[:, 1] *= float(s_min)
    V_comp = loc_open @ R_eye.T + piv_world[None, :]

    rel_comp = V_comp - eye_c[None, :]
    comp_lx = rel_comp @ u_eye
    comp_ly = rel_comp @ u_up
    comp_lz = rel_comp @ u_fwd
    surf_min_open = np.array([_surf_stats(float(x), float(y), rad=0.0035)[2] for x, y in zip(comp_lx, comp_ly)], dtype=np.float64)
    raw_prot = float(np.max(comp_lz - surf_min_open))
    eff_retreat = max(float(retreat_open_m), 0.0200, raw_prot + 0.0100)
    V_open = V_comp - eff_retreat * u_fwd[None, :]
    max_prot = float(np.max((comp_lz - eff_retreat) - surf_min_open))

    N_loc = N_shut @ R_eye
    N_loc[:, 0] /= float(s_x_min)
    N_loc[:, 1] /= float(s_min)
    N_loc /= np.maximum(np.linalg.norm(N_loc, axis=1, keepdims=True), 1e-8)
    N_open = N_loc @ R_eye.T

    return (
        V_open.astype(np.float32),
        N_open.astype(np.float32),
        uvs.reshape(-1, 2).astype(np.float32),
        F,
        max_prot,
        eff_retreat,
        piv_world,
    )


def _tile_animation_clip(gltf: dict, blob: bytes, buf: bytearray, anim: dict, repeats: int) -> Tuple[float, np.ndarray]:
    """Seamlessly tile all existing channels of a cyclic animation clip `repeats` times.

    Returns `(new_duration_s, new_blink_times_30fps)`.
    """
    if repeats <= 1:
        dur = max(float(_read_acc(gltf, blob, s["input"]).max()) for s in anim["samplers"])
        n_f = max(2, int(round(dur * 30.0)) + 1)
        return dur, np.linspace(0.0, dur, n_f, dtype=np.float32)

    base_dur = max(float(_read_acc(gltf, blob, s["input"]).max()) for s in anim["samplers"])
    new_samplers = []
    for samp in anim["samplers"]:
        t_in = _read_acc(gltf, blob, samp["input"]).astype(np.float32).reshape(-1)
        v_out = _read_acc(gltf, blob, samp["output"]).astype(np.float32)
        if len(t_in) <= 1:
            t_new = np.array([0.0, base_dur * repeats], dtype=np.float32)
            v_new = np.repeat(v_out[:1], 2, axis=0)
        else:
            # Drop the closing duplicate frame of each cycle except the final cycle
            t_chunks = [t_in[:-1] + k * base_dur for k in range(repeats)]
            t_chunks.append(np.array([base_dur * repeats], dtype=np.float32))
            t_new = np.concatenate(t_chunks, axis=0).astype(np.float32)

            v_chunks = [v_out[:-1] for _ in range(repeats)]
            v_chunks.append(v_out[-1:])
            v_new = np.concatenate(v_chunks, axis=0).astype(np.float32)

        in_acc = _append_accessor(gltf, buf, t_new, 5126, "SCALAR", minmax=True)
        atype = gltf["accessors"][samp["output"]]["type"]
        out_acc = _append_accessor(gltf, buf, v_new, 5126, atype, minmax=False)
        ns = dict(samp)
        ns["input"] = in_acc
        ns["output"] = out_acc
        new_samplers.append(ns)

    anim["samplers"] = new_samplers
    new_dur = base_dur * repeats
    n_f = max(2, int(round(new_dur * 30.0)) + 1)
    return new_dur, np.linspace(0.0, new_dur, n_f, dtype=np.float32)


def add_eyelid_blinks_to_bundle(
    manifest_path: Path,
    *,
    eye_xy_override: Optional[Tuple[Tuple[float, float], Tuple[float, float]]] = None,
    blink_seed: int = 156,
    rx_m: Optional[float] = None,
    h_top_m: float = 0.0062,
    h_bot_m: float = 0.0054,
    r_ball_m: float = 0.014,
    theta_open_deg: float = -58.0,
    retreat_open_m: float = 0.0200,
    s_min: float = 0.08,
    s_x_min: float = 0.15,
    closed_eye_front_png: Optional[Path] = None,
    open_eye_front_png: Optional[Path] = None,
    projection_meta: Optional[dict] = None,
    lash_soften: float = 0.0,
    max_outside_face_mad: float = 12.0,
    add_blink_test_clip: bool = False,
    replace_existing: bool = False,
    out_dir: Optional[Path] = None,
) -> dict:
    """Add (or replace) conforming OPAQUE `Eyelid_R`/`Eyelid_L` upper-crease curtain meshes +
    smooth linear-descent blink animation channels on a full-skeleton bundle.

    Does not touch any vertex of the primary body mesh, cloth bones, weapons, or `.bbbin` cards.
    """
    manifest_path = Path(manifest_path)
    src_dir = manifest_path.parent
    dst_dir = Path(out_dir) if out_dir is not None else src_dir
    dst_dir.mkdir(parents=True, exist_ok=True)

    man = json.loads(manifest_path.read_text())
    core_name = man["core"]
    bb_name = man["body"]
    atlas_name = man["atlas"]
    core_src = src_dir / core_name

    gltf, blob = _read_glb(core_src)
    buf = bytearray(blob)
    name2idx = {n.get("name", ""): i for i, n in enumerate(gltf["nodes"])}
    has_existing = ("Eyelid_R" in name2idx) or ("Eyelid_L" in name2idx)
    if has_existing and not replace_existing:
        raise ValueError(f"{core_src} already has Eyelid_R/Eyelid_L joints (pass replace_existing=True to upgrade)")
    if "head" not in name2idx:
        raise ValueError(f"{core_src} has no 'head' joint")

    head_ni = name2idx["head"]
    worlds, _ = _compute_world_matrices(gltf)
    M_head = worlds[head_ni]
    R_head = M_head[:3, :3]
    p_head = M_head[:3, 3]

    # When replacing existing verified eyelids (e.g. upgrading the 8 filed bodies), preserve the
    # exact verified 3D eye centers from the existing Eyelid_R/Eyelid_L joints so eye placement
    # never drifts on shadowed or hooded faces!
    eff_override = eye_xy_override
    if has_existing and eff_override is None and "Eyelid_R" in name2idx and "Eyelid_L" in name2idx:
        nr_old = gltf["nodes"][name2idx["Eyelid_R"]]
        nl_old = gltf["nodes"][name2idx["Eyelid_L"]]
        er_ext = (nr_old.get("extras") or {}).get("eyelid_eye_center")
        el_ext = (nl_old.get("extras") or {}).get("eyelid_eye_center")
        if er_ext is not None and el_ext is not None:
            eff_override = ((float(er_ext[0]), float(er_ext[1])), (float(el_ext[0]), float(el_ext[1])))
        else:
            pr_old = worlds[name2idx["Eyelid_R"]][:3, 3]
            pl_old = worlds[name2idx["Eyelid_L"]][:3, 3]
            eff_override = ((float(pr_old[0]), float(pr_old[1])), (float(pl_old[0]), float(pl_old[1])))

    # 1. Detect/sample exact 3D eye surface centers & build OPAQUE eyelid texture
    eye_info = detect_face_eyes_from_glb(core_src, eye_xy_override=eff_override)
    eye_r = np.asarray(eye_info["eye_r"], dtype=np.float64)
    eye_l = np.asarray(eye_info["eye_l"], dtype=np.float64)
    ipd = float(np.linalg.norm(eye_l - eye_r))
    u_eye, u_up, u_fwd = _eye_pair_frame(eye_r, eye_l)

    face_pres_check: Optional[dict] = None
    if closed_eye_front_png is not None:
        closed_arr = np.asarray(Image.open(closed_eye_front_png).convert("RGB"), dtype=np.float64)
        if open_eye_front_png is not None and projection_meta is not None:
            open_arr = np.asarray(Image.open(open_eye_front_png).convert("RGB"), dtype=np.float64)
            meta = dict(projection_meta)
        else:
            im_open, meta = render_front_head_ortho(core_src, eye_xy_override=eff_override, size=closed_arr.shape[0])
            open_arr = np.asarray(im_open, dtype=np.float64)
        eye_r0 = np.asarray(meta["eye_r"], dtype=np.float64)
        eye_l0 = np.asarray(meta["eye_l"], dtype=np.float64)
        u_eye, u_up, u_fwd = _eye_pair_frame(eye_r0, eye_l0)
        ipd = float(np.linalg.norm(eye_l0 - eye_r0))
        face_pres_check = verify_closed_eye_face_preservation(
            open_arr, closed_arr, meta, eye_r0, eye_l0, max_outside_mad=max_outside_face_mad
        )
        mid_x0 = float(0.5 * (eye_r0[0] + eye_l0[0]))
        rx_r, ht_r, hb_r, dx_r, dy_r = _measure_eye_box_from_diff(
            open_arr, closed_arr, meta, eye_r0, ipd, is_left=False, eye_mid_x=mid_x0
        )
        rx_l, ht_l, hb_l, dx_l, dy_l = _measure_eye_box_from_diff(
            open_arr, closed_arr, meta, eye_l0, ipd, is_left=True, eye_mid_x=mid_x0
        )
        # Bilateral eye symmetry: if one side's edit cluster spilled upward into an eyebrow or helmet
        # rim shadow (putting its center higher than the clean side), align both eyes to the lower
        # (non-spilled) vertical center and take the fuller bottom lash clearance!
        cy_r = float(eye_r0[1] + dy_r)
        cy_l = float(eye_l0[1] + dy_l)
        if abs(cy_r - cy_l) > 0.0015:
            cy_clean = min(cy_r, cy_l)
            dy_r = cy_clean - float(eye_r0[1])
            dy_l = cy_clean - float(eye_l0[1])
            # Also cap h_top to the cleaner (non-spilled) side and ensure both cover full lash depth
            ht_clean = min(ht_r, ht_l)
            hb_full = max(hb_r, hb_l)
            ht_r = ht_l = max(ht_clean, 0.0068)
            hb_r = hb_l = max(hb_full, 0.0072)
        if rx_m is not None:
            rx_r = rx_l = float(rx_m)
        eye_r_xy = (float(eye_r0[0] + dx_r), float(eye_r0[1] + dy_r))
        eye_l_xy = (float(eye_l0[0] + dx_l), float(eye_l0[1] + dy_l))
        if abs(dx_r) > 0.0015 or abs(dy_r) > 0.0015 or abs(dx_l) > 0.0015 or abs(dy_l) > 0.0015:
            ref_info = detect_face_eyes_from_glb(core_src, eye_xy_override=(eye_r_xy, eye_l_xy))
            eye_r = np.asarray(ref_info["eye_r"], dtype=np.float64)
            eye_l = np.asarray(ref_info["eye_l"], dtype=np.float64)
            u_eye, u_up, u_fwd = _eye_pair_frame(eye_r, eye_l)
            ipd = float(np.linalg.norm(eye_l - eye_r))
        else:
            eye_r = eye_r0 + dx_r * u_eye + dy_r * u_up
            eye_l = eye_l0 + dx_l * u_eye + dy_l * u_up
        rx = 0.5 * (rx_r + rx_l)
        lid_png, skin_r, skin_l = _project_qwen_eyelid_texture(
            open_arr,
            closed_arr,
            meta,
            [(eye_r, rx_r, ht_r, hb_r), (eye_l, rx_l, ht_l, hb_l)],
            u_eye,
            u_up,
            tile_w=128,
            tile_h=128,
            lash_soften=lash_soften,
        )
        uv_bounds = ((0.0, 0.5), (0.5, 1.0))
    else:
        rx = float(rx_m) if rx_m is not None else float(np.clip(0.255 * ipd, 0.0138, 0.0160))
        rx_r = rx_l = rx
        ht_r = ht_l = h_top_m
        hb_r = hb_l = h_bot_m
        lid_png, skin_r, skin_l = _paint_eyelid_texture_from_face(
            eye_info["rgb"], eye_info["cx"], eye_info["cy"], eye_info["half"],
            eye_r, eye_l, rx, h_top=h_top_m, h_bot=h_bot_m,
        )
        uv_bounds = ((0.02, 0.48), (0.52, 0.98))

    # Collect front-facing head vertices (excluding protruding hoods, hat brims, or helmet crests!)
    prim0 = gltf["meshes"][0]["primitives"][0]
    V_all = _read_acc(gltf, blob, prim0["attributes"]["POSITION"]).astype(np.float64)
    eye_mid = 0.5 * (eye_r + eye_l)
    z_rel_eye = (V_all - eye_mid[None, :]) @ u_fwd
    head_mask = (
        (np.abs(V_all[:, 0] - eye_mid[0]) < 0.085)
        & (np.abs(V_all[:, 1] - eye_mid[1]) < 0.075)
        & (z_rel_eye > -0.045)
        & (z_rel_eye < 0.022)
    )
    head_V = V_all[head_mask]
    head_tree = cKDTree(head_V)

    theta_open_rad = math.radians(theta_open_deg)

    # Exact orthographic front-triangle Z-buffer around the eye band (eliminates noisy kNN depth &
    # helmet-rim interference so lids sit cleanly in front of eyeballs and behind steel helmets!)
    zbuf_half = 0.090
    zbuf_face = _rasterize_prim0_zbuf(gltf, blob, float(eye_mid[0]), float(eye_mid[1]), zbuf_half, size=384)
    zbuf_info = (zbuf_face, float(eye_mid[0]), float(eye_mid[1]), zbuf_half)

    # 2. Build both conforming OPAQUE upper-crease curtain caps in OPEN bind pose
    V_r, N_r, UV_r, F_r, prot_r, eff_ret_r, piv_r = _build_conforming_eyelid_cap(
        eye_r, u_eye, u_up, u_fwd, head_V, head_tree,
        rx=rx_r, h_top=ht_r, h_bot=hb_r, r_ball=r_ball_m,
        theta_open_rad=theta_open_rad, retreat_open_m=retreat_open_m,
        uv_x0=uv_bounds[0][0], uv_x1=uv_bounds[0][1], s_min=s_min, s_x_min=s_x_min,
        zbuf_info=zbuf_info,
    )
    V_l, N_l, UV_l, F_l, prot_l, eff_ret_l, piv_l = _build_conforming_eyelid_cap(
        eye_l, u_eye, u_up, u_fwd, head_V, head_tree,
        rx=rx_l, h_top=ht_l, h_bot=hb_l, r_ball=r_ball_m,
        theta_open_rad=theta_open_rad, retreat_open_m=retreat_open_m,
        uv_x0=uv_bounds[1][0], uv_x1=uv_bounds[1][1], s_min=s_min, s_x_min=s_x_min,
        zbuf_info=zbuf_info,
    )
    eff_retreats = [eff_ret_r, eff_ret_l]

    # 3. Create or update Eyelid_R and Eyelid_L joints under `head`, oriented with world frame
    #    R_eye = [u_eye, u_up, u_fwd] so local Y is strictly vertical (`u_up`) for uniform scale_y descent!
    skin = gltf["skins"][0]
    R_head_inv = np.linalg.inv(R_head)
    R_eye = np.column_stack([u_eye, u_up, u_fwd])
    q_to_eye = Rotation.from_matrix(R_head_inv @ R_eye).as_quat()  # xyzw

    new_joint_nodes: List[int] = []
    new_ibms: List[np.ndarray] = []
    base_local_ts: Dict[int, np.ndarray] = {}

    old_ibms = _read_acc(gltf, blob, skin["inverseBindMatrices"]).reshape(-1, 4, 4).astype(np.float32)

    if has_existing:
        ni_r = name2idx["Eyelid_R"]
        ni_l = name2idx["Eyelid_L"]
        j_idx_r = skin["joints"].index(ni_r)
        j_idx_l = skin["joints"].index(ni_l)
        ext_ibms = old_ibms.copy()
        for ni, j_idx, piv_w, eye_c_w in ((ni_r, j_idx_r, piv_r, eye_r), (ni_l, j_idx_l, piv_l, eye_l)):
            t_loc = R_head_inv @ (piv_w - p_head)
            gltf["nodes"][ni]["translation"] = [float(x) for x in t_loc]
            gltf["nodes"][ni]["rotation"] = [float(x) for x in q_to_eye]
            gltf["nodes"][ni]["scale"] = [1.0, 1.0, 1.0]
            gltf["nodes"][ni].setdefault("extras", {})["eyelid_eye_center"] = [float(x) for x in eye_c_w]
            new_joint_nodes.append(ni)
            base_local_ts[ni] = t_loc.copy()
            M_w = np.eye(4, dtype=np.float64)
            M_w[:3, :3] = R_eye
            M_w[:3, 3] = piv_w
            ext_ibms[j_idx] = np.linalg.inv(M_w).T.astype(np.float32)
        skin["inverseBindMatrices"] = _append_accessor(gltf, buf, ext_ibms.reshape(-1, 16), 5126, "MAT4")
    else:
        j_idx_r = len(skin["joints"])
        j_idx_l = j_idx_r + 1
        for jname, piv_w, eye_c_w in (("Eyelid_R", piv_r, eye_r), ("Eyelid_L", piv_l, eye_l)):
            t_loc = R_head_inv @ (piv_w - p_head)
            ni = len(gltf["nodes"])
            gltf["nodes"].append({
                "name": jname,
                "translation": [float(x) for x in t_loc],
                "rotation": [float(x) for x in q_to_eye],
                "scale": [1.0, 1.0, 1.0],
                "extras": {"eyelid_eye_center": [float(x) for x in eye_c_w]},
            })
            gltf["nodes"][head_ni].setdefault("children", []).append(ni)
            skin["joints"].append(ni)
            new_joint_nodes.append(ni)
            base_local_ts[ni] = t_loc.copy()
            M_w = np.eye(4, dtype=np.float64)
            M_w[:3, :3] = R_eye
            M_w[:3, 3] = piv_w
            new_ibms.append(np.linalg.inv(M_w).T.astype(np.float32))
        ext_ibms = np.concatenate([old_ibms, np.stack(new_ibms, axis=0)], axis=0)
        skin["inverseBindMatrices"] = _append_accessor(gltf, buf, ext_ibms.reshape(-1, 16), 5126, "MAT4")

    # 4. Append skinned eyelid primitive + matte PBR texture to meshes[0]
    V_lid = np.concatenate([V_r, V_l], axis=0)
    N_lid = np.concatenate([N_r, N_l], axis=0)
    UV_lid = np.concatenate([UV_r, UV_l], axis=0)
    F_lid = np.concatenate([F_r, F_l + len(V_r)], axis=0).astype(np.uint16)

    n_r, n_l = len(V_r), len(V_l)
    J_lid = np.zeros((n_r + n_l, 4), dtype=np.uint16)
    J_lid[:n_r, 0] = j_idx_r
    J_lid[n_r:, 0] = j_idx_l
    W_lid = np.zeros((n_r + n_l, 4), dtype=np.float32)
    W_lid[:, 0] = 1.0

    # Match JOINTS_0 / WEIGHTS_0 component types of primitive 0 for Engine compatibility
    j0_ctype = gltf["accessors"][prim0["attributes"]["JOINTS_0"]]["componentType"]
    w0_ctype = gltf["accessors"][prim0["attributes"]["WEIGHTS_0"]]["componentType"]
    if j0_ctype == 5121 and j_idx_l < 256:
        J_arr = J_lid.astype(np.uint8)
        j_acc = _append_accessor(gltf, buf, J_arr, 5121, "VEC4", target=34962)
    else:
        j_acc = _append_accessor(gltf, buf, J_lid.astype(np.uint16), 5123, "VEC4", target=34962)

    if w0_ctype == 5121:
        W_arr = np.zeros((n_r + n_l, 4), dtype=np.uint8)
        W_arr[:, 0] = 255
        w_acc = _append_accessor(gltf, buf, W_arr, 5121, "VEC4", target=34962)
        gltf["accessors"][w_acc]["normalized"] = True
    else:
        w_acc = _append_accessor(gltf, buf, W_lid, 5126, "VEC4", target=34962)

    p_acc = _append_accessor(gltf, buf, V_lid, 5126, "VEC3", target=34962, minmax=True)
    n_acc = _append_accessor(gltf, buf, N_lid, 5126, "VEC3", target=34962)
    uv_acc = _append_accessor(gltf, buf, UV_lid, 5126, "VEC2", target=34962)
    i_acc = _append_accessor(gltf, buf, F_lid.reshape(-1), 5123, "SCALAR", target=34963)

    img_bvi = _append_buffer_view(gltf, buf, lid_png)
    img_idx = len(gltf.setdefault("images", []))
    gltf["images"].append({"bufferView": img_bvi, "mimeType": "image/png", "name": "eyelids_albedo"})
    tex_idx = len(gltf.setdefault("textures", []))
    sampler_idx = gltf["textures"][0].get("sampler", 0) if gltf.get("textures") else 0
    gltf["textures"].append({"sampler": sampler_idx, "source": img_idx})
    # Match the primary body material's exact PBR roughness/metallic finish so the closed eyelids
    # catch scene light identically to the surrounding face skin!
    base_mat = gltf.get("materials", [{}])[prim0.get("material", 0)]
    base_pbr = base_mat.get("pbrMetallicRoughness", {})
    new_mat_def = {
        "name": "eyelids_mat",
        "doubleSided": True,
        "pbrMetallicRoughness": {
            "baseColorTexture": {"index": tex_idx},
            "metallicFactor": float(base_pbr.get("metallicFactor", 0.0)),
            "roughnessFactor": float(base_pbr.get("roughnessFactor", 0.85)),
        },
    }
    existing_mat_idx = next(
        (mi for mi, m in enumerate(gltf.setdefault("materials", [])) if m.get("name") == "eyelids_mat"),
        None,
    )
    if has_existing and existing_mat_idx is not None:
        mat_idx = existing_mat_idx
        gltf["materials"][mat_idx] = new_mat_def
    else:
        mat_idx = len(gltf["materials"])
        gltf["materials"].append(new_mat_def)
    new_lid_prim = {
        "attributes": {
            "POSITION": p_acc,
            "NORMAL": n_acc,
            "TEXCOORD_0": uv_acc,
            "JOINTS_0": j_acc,
            "WEIGHTS_0": w_acc,
        },
        "indices": i_acc,
        "material": mat_idx,
        "mode": 4,
    }
    if has_existing:
        # Replace existing eyelids_mat primitive in place
        replaced_prim = False
        for pi_e, pr_e in enumerate(gltf["meshes"][0]["primitives"]):
            mi_e = pr_e.get("material")
            if mi_e is not None and gltf["materials"][mi_e].get("name") == "eyelids_mat":
                gltf["meshes"][0]["primitives"][pi_e] = new_lid_prim
                replaced_prim = True
                break
        if not replaced_prim:
            gltf["meshes"][0]["primitives"].append(new_lid_prim)
    else:
        gltf["meshes"][0]["primitives"].append(new_lid_prim)

    # 5. Inject smooth linear-descent eyelid blink channels (translation + scale_x/scale_y)!
    u_fwd_head_loc = R_head_inv @ u_fwd
    s_full = 1.0 / float(s_min)
    sx_full = 1.0 / float(s_x_min)

    def build_lid_tracks(times: np.ndarray, blink_curve: np.ndarray, ret_m: float) -> Tuple[np.ndarray, np.ndarray]:
        """Convert blink curve `b in [0, 1]` into `(scales_vec3, delta_t_head_loc)` for Eyelid_R/L.

        At `b = 0`: `scale = [1, 1, 1]`, `dt = 0` -> lid is compressed to `s_x_min x s_min` deeply
        inside center of eye socket (0 visible pixels even beside curved hoods or helmets).
        Over `b in [0..0.12]`: lid expands X to full eye width (`1 -> 1/s_x_min`) and slides forward `+ret_m`.
        Over `b in [0..1.0]`: `scale_y` grows linearly from `1.0 -> 1.0/s_min` for even 25/50/75/100% descent.
        """
        b = np.clip(blink_curve.astype(np.float64), 0.0, 1.0)
        # Stay 100% hidden until b >= 0.08, then emerge cleanly so at 25% a full readable eyelid
        # band descends (no tiny inner-corner flecks!) and reaches 100% smoothly at shut.
        s_adv = np.clip((b - 0.08) / 0.14, 0.0, 1.0)
        s_adv = s_adv * s_adv * (3.0 - 2.0 * s_adv)
        y_frac = np.where(b <= 0.0, 0.0, np.power(b, 0.78))
        sx = 1.0 + (sx_full - 1.0) * s_adv
        sy = 1.0 + (s_full - 1.0) * y_frac

        scales = np.ones((len(times), 3), dtype=np.float32)
        scales[:, 0] = sx.astype(np.float32)
        scales[:, 1] = sy.astype(np.float32)
        dt = (s_adv[:, None] * ret_m * u_fwd_head_loc[None, :]).astype(np.float32)
        return scales, dt

    def add_lid_channels(anim: dict, times: np.ndarray, blink_curve: np.ndarray) -> None:
        # Remove any stale eyelid channels first when upgrading existing clips
        lid_set = set(new_joint_nodes)
        anim["channels"] = [ch for ch in anim.get("channels", []) if ch.get("target", {}).get("node") not in lid_set]
        t_acc = _append_accessor(gltf, buf, times.astype(np.float32), 5126, "SCALAR", minmax=True)
        for ni, ret_m in zip(new_joint_nodes, eff_retreats):
            scales, dt = build_lid_tracks(times, blink_curve, ret_m)
            s_acc = _append_accessor(gltf, buf, scales, 5126, "VEC3")
            s_scl = len(anim["samplers"])
            anim["samplers"].append({"input": t_acc, "output": s_acc, "interpolation": "LINEAR"})
            anim["channels"].append({"sampler": s_scl, "target": {"node": ni, "path": "scale"}})

            ts = (base_local_ts[ni][None, :] + dt).astype(np.float32)
            tr_acc = _append_accessor(gltf, buf, ts, 5126, "VEC3")
            s_tr = len(anim["samplers"])
            anim["samplers"].append({"input": t_acc, "output": tr_acc, "interpolation": "LINEAR"})
            anim["channels"].append({"sampler": s_tr, "target": {"node": ni, "path": "translation"}})

    clips_summary: List[dict] = []
    for ci, anim in enumerate(gltf.get("animations", [])):
        aname = anim.get("name", f"clip_{ci}")
        raw_dur = max(float(_read_acc(gltf, blob, s["input"]).max()) for s in anim["samplers"])
        repeats = 1
        if not has_existing:
            if aname in ("Walk", "Meshy-Walk") and raw_dur < 2.2:
                repeats = 4
            elif aname in ("Run", "Meshy-Run") and raw_dur < 1.8:
                repeats = 6

        dur, times = _tile_animation_clip(gltf, blob, buf, anim, repeats)

        aname_l = aname.lower()
        if any(k in aname_l for k in ("idle", "walk", "run", "wave")):
            seed_clip = int(blink_seed) * 31 + (sum(ord(c) for c in aname) % 97)
            if dur >= 5.0:
                curve = generate_blink_curve(times, dur, blink_seed=seed_clip)
            else:
                # 1 natural asymmetric blink centered at a character-seeded offset in [0.30*dur, 0.72*dur]
                rng = np.random.default_rng(seed_clip)
                t0 = float(rng.uniform(0.30 * dur, 0.72 * dur))
                curve = np.zeros_like(times, dtype=np.float32)
                t_close, t_hold, t_open = 0.065, 0.045, 0.115
                dt_arr = times - t0
                mc = (dt_arr >= -t_close) & (dt_arr < 0.0)
                if mc.any():
                    u = (dt_arr[mc] + t_close) / t_close
                    curve[mc] = u * u * (3.0 - 2.0 * u)
                curve[(dt_arr >= 0.0) & (dt_arr <= t_hold)] = 1.0
                mo = (dt_arr > t_hold) & (dt_arr <= t_hold + t_open)
                if mo.any():
                    u = 1.0 - (dt_arr[mo] - t_hold) / t_open
                    curve[mo] = u * u * (3.0 - 2.0 * u)
                curve[0] = 0.0
                curve[-1] = 0.0
            add_lid_channels(anim, times, curve)
            n_blinks = int(np.sum((curve[:-1] < 0.9) & (curve[1:] >= 0.9)))
        else:
            # Keep eyes cleanly open
            t_hold = np.array([0.0, max(dur, 0.1)], dtype=np.float32)
            add_lid_channels(anim, t_hold, np.zeros(2, dtype=np.float32))
            n_blinks = 0

        clips_summary.append({"name": aname, "duration_s": round(dur, 3), "repeats": repeats, "blinks": n_blinks})

    if add_blink_test_clip:
        # 2.4s close-up review clip: open (0..0.4s) -> slow close -> hold shut (0.8..1.6s) -> open (2.0..2.4s)
        t_test = np.linspace(0.0, 2.4, 73, dtype=np.float32)
        c_test = np.zeros_like(t_test)
        for k, tk in enumerate(t_test):
            if 0.4 <= tk < 0.8:
                u = (tk - 0.4) / 0.4
                c_test[k] = u * u * (3.0 - 2.0 * u)
            elif 0.8 <= tk <= 1.6:
                c_test[k] = 1.0
            elif 1.6 < tk <= 2.0:
                u = 1.0 - (tk - 1.6) / 0.4
                c_test[k] = u * u * (3.0 - 2.0 * u)
        test_anim = {"name": "Blink-Inspect", "samplers": [], "channels": []}
        add_lid_channels(test_anim, t_test, c_test)
        gltf.setdefault("animations", []).append(test_anim)
        clips_summary.append({"name": "Blink-Inspect", "duration_s": 2.4, "repeats": 1, "blinks": 1})

    _write_glb(dst_dir / core_name, gltf, bytes(buf))

    if dst_dir.resolve() != src_dir.resolve():
        for fname in (bb_name, atlas_name):
            if (src_dir / fname).exists():
                (dst_dir / fname).write_bytes((src_dir / fname).read_bytes())

    # Update manifest metadata cleanly (joint count & clip list)
    man["joints"] = len(skin["joints"])
    if "clips" in man:
        man["clips"] = [a["name"] for a in gltf.get("animations", [])]
    (dst_dir / manifest_path.name).write_text(json.dumps(man, indent=2) + "\n")

    return {
        "manifest": str(dst_dir / manifest_path.name),
        "joints": len(skin["joints"]),
        "eye_r": [round(float(x), 4) for x in eye_r],
        "eye_l": [round(float(x), 4) for x in eye_l],
        "ipd_mm": round(ipd * 1000.0, 1),
        "rx_mm": round(rx * 1000.0, 1),
        "skin_r": [int(round(x)) for x in skin_r],
        "skin_l": [int(round(x)) for x in skin_l],
        "max_open_protrusion_mm": round(max(prot_r, prot_l) * 1000.0, 2),
        "face_preservation": face_pres_check,
        "clips": clips_summary,
    }


# ---------------------------------------------------------------------------
# 4. World-Space Mixamo -> Parahuman Combat Clip Retargeter (Fighters)
# ---------------------------------------------------------------------------

_MIXAMO_TO_PARAHUMAN_EXACT: Dict[str, str] = {
    "Hips": "pelvis",
    "Spine": "spine_01",
    "Spine1": "spine_02",
    "Spine01": "spine_02",
    "Spine2": "spine_03",
    "Spine02": "spine_03",
    "Neck": "neck_01",
    "neck": "neck_01",
    "Head": "head",
    "LeftShoulder": "clavicle_l",
    "LeftArm": "upperarm_l",
    "LeftForeArm": "lowerarm_l",
    "LeftHand": "hand_l",
    "RightShoulder": "clavicle_r",
    "RightArm": "upperarm_r",
    "RightForeArm": "lowerarm_r",
    "RightHand": "hand_r",
    "LeftUpLeg": "thigh_l",
    "LeftLeg": "calf_l",
    "LeftFoot": "foot_l",
    "LeftToeBase": "ball_l",
    "RightUpLeg": "thigh_r",
    "RightLeg": "calf_r",
    "RightFoot": "foot_r",
    "RightToeBase": "ball_r",
}

# Child bone defining each major limb's anatomical bone direction (for exact T-pose -> A-pose alignment!)
_BONE_DIRECTION_CHILD: Dict[str, str] = {
    "upperarm_l": "lowerarm_l",
    "lowerarm_l": "hand_l",
    "upperarm_r": "lowerarm_r",
    "lowerarm_r": "hand_r",
    "thigh_l": "calf_l",
    "calf_l": "foot_l",
    "thigh_r": "calf_r",
    "calf_r": "foot_r",
}


def _strip_mixamo_prefix(name: str) -> str:
    if ":" in name:
        name = name.split(":", 1)[1]
    if name.startswith("mixamorig"):
        name = name[len("mixamorig") :].lstrip("_:")
    return name


def _rotation_between_vectors(v_from: np.ndarray, v_to: np.ndarray) -> np.ndarray:
    """Minimal 3x3 rotation matrix mapping unit vector `v_from` -> `v_to`."""
    a = v_from / max(float(np.linalg.norm(v_from)), 1e-8)
    b = v_to / max(float(np.linalg.norm(v_to)), 1e-8)
    dot = float(np.clip(np.dot(a, b), -1.0, 1.0))
    if dot > 1.0 - 1e-7:
        return np.eye(3, dtype=np.float64)
    if dot < -1.0 + 1e-7:
        axis = np.array([0.0, 0.0, 1.0]) if abs(a[2]) < 0.9 else np.array([1.0, 0.0, 0.0])
        axis = np.cross(a, axis)
        axis /= max(float(np.linalg.norm(axis)), 1e-8)
        return Rotation.from_rotvec(math.pi * axis).as_matrix()
    axis = np.cross(a, b)
    s = float(np.linalg.norm(axis))
    axis /= max(s, 1e-8)
    angle = math.atan2(s, dot)
    return Rotation.from_rotvec(angle * axis).as_matrix()


def _sample_channel_linear(times: np.ndarray, vals: np.ndarray, at: np.ndarray, is_quat: bool) -> np.ndarray:
    if len(times) <= 1:
        return np.repeat(vals[:1], len(at), axis=0)
    idx = np.clip(np.searchsorted(times, at) - 1, 0, len(times) - 2)
    t0, t1 = times[idx], times[idx + 1]
    f = np.clip((at - t0) / np.maximum(t1 - t0, 1e-9), 0.0, 1.0)[:, None]
    a, b = vals[idx].astype(np.float64), vals[idx + 1].astype(np.float64)
    if is_quat:
        flip = np.sum(a * b, axis=1) < 0.0
        b = np.where(flip[:, None], -b, b)
        q = a * (1.0 - f) + b * f
        q /= np.maximum(np.linalg.norm(q, axis=1, keepdims=True), 1e-8)
        return q
    return a * (1.0 - f) + b * f


def retarget_mixamo_clips_to_bundle(
    manifest_path: Path,
    clip_specs: Sequence[Tuple[str, Path]],
    *,
    fps: float = 30.0,
    out_dir: Optional[Path] = None,
) -> dict:
    """Retarget one or more Mixamo GLB combat clips (e.g. `attack-sword`, `combat-idle`, `hurt`, `death`)
    onto a finalized Parahuman-125/127 Selective Hybrid bundle using world-space FK retargeting with
    exact T-pose -> A-pose limb alignment and floor-planted pelvis calibration.
    """
    manifest_path = Path(manifest_path)
    src_dir = manifest_path.parent
    dst_dir = Path(out_dir) if out_dir is not None else src_dir
    dst_dir.mkdir(parents=True, exist_ok=True)

    man = json.loads(manifest_path.read_text())
    core_name = man["core"]
    bb_name = man["body"]
    atlas_name = man["atlas"]
    core_src = src_dir / core_name

    gltf, blob = _read_glb(core_src)
    buf = bytearray(blob)
    nodes = gltf["nodes"]
    dst_worlds, dst_parent = _compute_world_matrices(gltf)
    dst_name2ni = {n.get("name", ""): i for i, n in enumerate(nodes)}
    skin_joints = set(gltf["skins"][0]["joints"])

    # Compute rest world rotation & position for every destination node
    dst_rest_R = [M[:3, :3].copy() for M in dst_worlds]
    dst_rest_p = [M[:3, 3].copy() for M in dst_worlds]
    dst_pelvis_ni = dst_name2ni["pelvis"]
    dst_pelvis_y = float(dst_rest_p[dst_pelvis_ni][1])

    # Determine topological order of destination skeleton nodes
    depth_cache: Dict[int, int] = {}
    def get_depth(ni: int) -> int:
        if ni not in depth_cache:
            depth_cache[ni] = 0 if ni not in dst_parent else 1 + get_depth(dst_parent[ni])
        return depth_cache[ni]

    topo_nodes = sorted(range(len(nodes)), key=get_depth)

    # Remove any existing animations with the same target clip names so re-runs are idempotent
    incoming_names = {cname for cname, _ in clip_specs}
    gltf["animations"] = [a for a in gltf.get("animations", []) if a.get("name") not in incoming_names]

    results = []
    for clip_name, clip_path in clip_specs:
        sj, sb = _read_glb(Path(clip_path))
        if not sj.get("animations"):
            raise ValueError(f"{clip_path} has no animations")
        sanim = sj["animations"][0]
        snodes = sj["nodes"]
        src_worlds, src_parent = _compute_world_matrices(sj)
        src_rest_R = [M[:3, :3].copy() for M in src_worlds]
        src_rest_p = [M[:3, 3].copy() for M in src_worlds]

        # Map canonical Parahuman joint name -> source node index
        p_to_src: Dict[str, int] = {}
        for si, sn in enumerate(snodes):
            clean = _strip_mixamo_prefix(sn.get("name", ""))
            pname = _MIXAMO_TO_PARAHUMAN_EXACT.get(clean)
            if pname and pname in dst_name2ni and pname not in p_to_src:
                p_to_src[pname] = si

        # Compute exact T-pose -> A-pose alignment matrix R_align for each mapped bone!
        # R_align maps destination limb vector -> source limb vector in world space.
        # Note: hands inherit their forearm's T->A alignment cleanly (so weapon grip orientation stays natural!).
        r_align_by_p: Dict[str, np.ndarray] = {}
        for pname, si in p_to_src.items():
            child_p = _BONE_DIRECTION_CHILD.get(pname)
            if child_p and child_p in p_to_src and child_p in dst_name2ni:
                v_src = src_rest_p[p_to_src[child_p]] - src_rest_p[si]
                v_dst = dst_rest_p[dst_name2ni[child_p]] - dst_rest_p[dst_name2ni[pname]]
                if np.linalg.norm(v_src) > 1e-4 and np.linalg.norm(v_dst) > 1e-4:
                    r_align_by_p[pname] = _rotation_between_vectors(v_dst, v_src)
                    continue
            r_align_by_p[pname] = np.eye(3, dtype=np.float64)
        # Propagate forearm T->A alignment to hands so wrist/weapon stays aligned with forearm!
        for hand_p, fore_p in (("hand_l", "lowerarm_l"), ("hand_r", "lowerarm_r")):
            if fore_p in r_align_by_p:
                r_align_by_p[hand_p] = r_align_by_p[fore_p]

        # Sample source animation at uniform `fps`
        dur = max(float(_read_acc(sj, sb, s["input"]).max()) for s in sanim["samplers"])
        n_f = max(2, int(round(dur * fps)) + 1)
        at = np.linspace(0.0, dur, n_f, dtype=np.float32)

        src_local_r = {
            si: np.repeat(np.asarray([sn.get("rotation", [0.0, 0.0, 0.0, 1.0])], dtype=np.float64), n_f, axis=0)
            for si, sn in enumerate(snodes)
        }
        src_local_t = {
            si: np.repeat(np.asarray([sn.get("translation", [0.0, 0.0, 0.0])], dtype=np.float64), n_f, axis=0)
            for si, sn in enumerate(snodes)
        }
        for ch in sanim["channels"]:
            si = ch["target"].get("node")
            path = ch["target"].get("path")
            if si is None or path not in ("rotation", "translation"):
                continue
            samp = sanim["samplers"][ch["sampler"]]
            ts = _read_acc(sj, sb, samp["input"]).reshape(-1)
            vs = _read_acc(sj, sb, samp["output"])
            if path == "rotation":
                src_local_r[si] = _sample_channel_linear(ts, vs, at, is_quat=True)
            else:
                src_local_t[si] = _sample_channel_linear(ts, vs, at, is_quat=False)

        # Solve source world rotation & position at every frame
        src_w_cache: Dict[int, Tuple[np.ndarray, np.ndarray]] = {}
        def solve_src(si: int) -> Tuple[np.ndarray, np.ndarray]:
            if si not in src_w_cache:
                Rm = Rotation.from_quat(src_local_r[si]).as_matrix()  # [n_f, 3, 3]
                tm = src_local_t[si]  # [n_f, 3]
                s_sc = np.asarray(snodes[si].get("scale", [1.0, 1.0, 1.0]), dtype=np.float64)
                if si in src_parent:
                    pR, pt = solve_src(src_parent[si])
                    Rm = np.einsum("nij,njk->nik", pR, Rm * s_sc[None, None, :])
                    tm = pt + np.einsum("nij,nj->ni", pR, tm)
                else:
                    Rm = Rm * s_sc[None, None, :]
                # Orthonormalize rotation part cleanly
                u_s, _, vt_s = np.linalg.svd(Rm)
                Rm = np.einsum("nij,njk->nik", u_s, vt_s)
                src_w_cache[si] = (Rm, tm)
            return src_w_cache[si]

        src_pelvis_si = p_to_src["pelvis"]
        _, src_pelvis_w = solve_src(src_pelvis_si)
        src_pelvis_y = max(float(src_rest_p[src_pelvis_si][1]), 0.3)
        h_ratio = dst_pelvis_y / src_pelvis_y

        # Compute target world rotation for every destination node at every frame, then recover local rotations!
        # Start with destination rest local rotations/translations for unmapped nodes (fingers, cloth, eyelids, twists)
        dst_w_R: Dict[int, np.ndarray] = {}
        dst_w_p: Dict[int, np.ndarray] = {}
        dst_loc_q: Dict[int, np.ndarray] = {}
        dst_loc_t: Dict[int, np.ndarray] = {}

        # Compute pelvis root world delta scaled by h_ratio!
        # Zero out horizontal X/Z drift for cyclic in-place clips (combat-idle, run-sword); keep natural combat step for strikes/death!
        src_pelvis_delta = (src_pelvis_w - src_rest_p[src_pelvis_si][None, :]) * h_ratio
        if clip_name in ("combat-idle", "mage-idle", "run", "run-sword", "walk"):
            src_pelvis_delta[:, 0] = 0.0
            src_pelvis_delta[:, 2] = 0.0
        elif clip_name in ("attack-sword", "attack-sword-2", "attack-melee", "attack-melee-2", "hurt"):
            # Anchor start frame at (0, *, 0) so combat strike never teleports horizontally on clip entry!
            src_pelvis_delta[:, 0] -= src_pelvis_delta[0, 0]
            src_pelvis_delta[:, 2] -= src_pelvis_delta[0, 2]

        for ni in topo_nodes:
            nm = nodes[ni].get("name", "")
            loc_t0 = np.asarray(nodes[ni].get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
            loc_q0 = np.asarray(nodes[ni].get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=np.float64)
            loc_R0 = Rotation.from_quat(loc_q0).as_matrix()

            if ni in dst_parent:
                pR, pp = dst_w_R[dst_parent[ni]], dst_w_p[dst_parent[ni]]
            else:
                pR = np.repeat(np.eye(3, dtype=np.float64)[None, :, :], n_f, axis=0)
                pp = np.zeros((n_f, 3), dtype=np.float64)

            if nm in p_to_src:
                si = p_to_src[nm]
                sR, _ = solve_src(si)
                # R_world_delta(t) = sR(t) @ src_rest_R[si]^T
                R_delta = np.einsum("nij,jk->nik", sR, src_rest_R[si].T)
                # Target world rotation = R_delta(t) @ R_align @ dst_rest_R[ni]
                R_base = r_align_by_p[nm] @ dst_rest_R[ni]
                wR = np.einsum("nij,jk->nik", R_delta, R_base)
                # Recover exact parent-relative local rotation: lR = pR^T @ wR
                lR = np.einsum("nji,njk->nik", pR, wR)
                q_arr = Rotation.from_matrix(lR).as_quat()
                for k in range(1, n_f):
                    if float(np.dot(q_arr[k - 1], q_arr[k])) < 0.0:
                        q_arr[k] = -q_arr[k]
                dst_loc_q[ni] = q_arr.astype(np.float32)
                dst_w_R[ni] = wR

                if ni == dst_pelvis_ni:
                    wp = dst_rest_p[ni][None, :] + src_pelvis_delta
                    lt = np.einsum("nji,nj->ni", pR, wp - pp)
                    dst_loc_t[ni] = lt.astype(np.float32)
                    dst_w_p[ni] = wp
                else:
                    dst_w_p[ni] = pp + np.einsum("nij,j->ni", pR, loc_t0)
            else:
                dst_w_R[ni] = np.einsum("nij,jk->nik", pR, loc_R0)
                dst_w_p[ni] = pp + np.einsum("nij,j->ni", pR, loc_t0)

        # Floor-plant calibration: shift pelvis Y uniformly so lowest planted foot sits cleanly on y = 0!
        foot_nis = [dst_name2ni[fn] for fn in ("ball_l", "ball_r", "foot_l", "foot_r") if fn in dst_name2ni]
        if foot_nis:
            # Measure rest foot Y offset (ankle/ball joint height above sole y=0)
            rest_foot_min = min(float(dst_rest_p[fni][1]) for fni in foot_nis)
            if clip_name == "death":
                # Keep frame 0 planted at rest height so character collapses onto y=0
                cur_foot_min = min(float(dst_w_p[fni][0, 1]) for fni in foot_nis)
            else:
                cur_foot_min = min(float(dst_w_p[fni][:, 1].min()) for fni in foot_nis)
            dy_floor = rest_foot_min - cur_foot_min
            if abs(dy_floor) > 1e-4 and abs(dy_floor) < 0.35:
                # Adjust pelvis local translation along parent's inverse Y axis
                pR_pel = dst_w_R[dst_parent[dst_pelvis_ni]] if dst_pelvis_ni in dst_parent else np.repeat(np.eye(3)[None, :, :], n_f, axis=0)
                d_world = np.array([0.0, dy_floor, 0.0], dtype=np.float64)
                d_loc = np.einsum("nji,j->ni", pR_pel, d_world)
                dst_loc_t[dst_pelvis_ni] = (dst_loc_t[dst_pelvis_ni].astype(np.float64) + d_loc).astype(np.float32)

        # Build glTF animation entry cleanly
        t_acc = _append_accessor(gltf, buf, at, 5126, "SCALAR", minmax=True)
        samplers: List[dict] = []
        channels: List[dict] = []
        for ni, q_arr in dst_loc_q.items():
            q_acc = _append_accessor(gltf, buf, q_arr, 5126, "VEC4")
            s_idx = len(samplers)
            samplers.append({"input": t_acc, "output": q_acc, "interpolation": "LINEAR"})
            channels.append({"sampler": s_idx, "target": {"node": ni, "path": "rotation"}})
        for ni, t_arr in dst_loc_t.items():
            tr_acc = _append_accessor(gltf, buf, t_arr, 5126, "VEC3")
            s_idx = len(samplers)
            samplers.append({"input": t_acc, "output": tr_acc, "interpolation": "LINEAR"})
            channels.append({"sampler": s_idx, "target": {"node": ni, "path": "translation"}})

        # Hold Eyelid_R / Eyelid_L open cleanly (if present on this bundle)
        for ename in ("Eyelid_R", "Eyelid_L"):
            if ename in dst_name2ni:
                eni = dst_name2ni[ename]
                t2 = _append_accessor(gltf, buf, np.array([0.0, dur], dtype=np.float32), 5126, "SCALAR", minmax=True)
                q0 = np.asarray(nodes[eni].get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=np.float32)
                q2 = _append_accessor(gltf, buf, np.stack([q0, q0], axis=0), 5126, "VEC4")
                s_idx = len(samplers)
                samplers.append({"input": t2, "output": q2, "interpolation": "LINEAR"})
                channels.append({"sampler": s_idx, "target": {"node": eni, "path": "rotation"}})

        # Preserve any solved Studio grip finger rotations into newly retargeted clips
        finger_prefixes = ("thumb_", "index_", "middle_", "ring_", "pinky_")
        posed_fingers = [
            (fn, dst_name2ni[fn])
            for fn in dst_name2ni
            if fn.startswith(finger_prefixes)
            and fn not in p_to_src
            and np.linalg.norm(np.asarray(nodes[dst_name2ni[fn]].get("rotation", [0, 0, 0, 1]), dtype=np.float64) - np.array([0.0, 0.0, 0.0, 1.0])) > 1e-4
        ]
        if posed_fingers:
            t2f = _append_accessor(gltf, buf, np.array([0.0, dur], dtype=np.float32), 5126, "SCALAR", minmax=True)
            for _, fni in posed_fingers:
                q0 = np.asarray(nodes[fni].get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=np.float32)
                q0 /= max(float(np.linalg.norm(q0)), 1e-8)
                q2 = _append_accessor(gltf, buf, np.stack([q0, q0], axis=0), 5126, "VEC4")
                s_idx = len(samplers)
                samplers.append({"input": t2f, "output": q2, "interpolation": "LINEAR"})
                channels.append({"sampler": s_idx, "target": {"node": fni, "path": "rotation"}})

        gltf.setdefault("animations", []).append({
            "name": clip_name,
            "samplers": samplers,
            "channels": channels,
        })
        results.append({"name": clip_name, "duration_s": round(dur, 3), "frames": n_f, "mapped_bones": len(dst_loc_q)})

    _write_glb(dst_dir / core_name, gltf, bytes(buf))
    if dst_dir.resolve() != src_dir.resolve():
        for fname in (bb_name, atlas_name):
            if (src_dir / fname).exists():
                (dst_dir / fname).write_bytes((src_dir / fname).read_bytes())

    man["clips"] = [a["name"] for a in gltf.get("animations", [])]
    (dst_dir / manifest_path.name).write_text(json.dumps(man, indent=2) + "\n")
    return {"manifest": str(dst_dir / manifest_path.name), "added_clips": results}


# ---------------------------------------------------------------------------
# 5. Automated 5-Finger Hand Geometry Gate (Pre-Bake Meshy & Post-Rig Check)
# ---------------------------------------------------------------------------

def _weld_mesh_positions(V: np.ndarray, F: np.ndarray, decimals: int = 4) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Weld UV-seam duplicate vertices by rounded 3D position so topological operations see closed surfaces."""
    keys = np.round(V.astype(np.float64), decimals)
    _, inv = np.unique(keys, axis=0, return_inverse=True)
    n_u = int(inv.max()) + 1
    Vw = np.zeros((n_u, 3), dtype=np.float64)
    Vw[inv] = V
    return Vw, inv[F], inv


def find_topological_digits(
    Vw: np.ndarray,
    Fw: np.ndarray,
    wrist_pt: np.ndarray,
    fore_dir: np.ndarray,
    *,
    hand_radius_m: float = 0.30,
    min_prominence_m: float = 0.022,
) -> Tuple[List[dict], np.ndarray, np.ndarray, np.ndarray]:
    """Find genuine protruding digit branches on a hand mesh using exact 0D superlevel-set
    persistence (Union-Find merge tree) of geodesic distance from the wrist cuff.

    Returns `(digits, sub_v_ids, dgeo_sub, digit_vertex_sets)` where each entry in `digits`
    records tip position, geodesic length, saddle height, prominence, and the welded vertex
    indices belonging strictly to that digit branch above its saddle.
    """
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import dijkstra

    fore_dir = np.asarray(fore_dir, dtype=np.float64)
    fore_dir = fore_dir / max(float(np.linalg.norm(fore_dir)), 1e-8)
    wrist_pt = np.asarray(wrist_pt, dtype=np.float64)

    rel = Vw - wrist_pt[None, :]
    along = rel @ fore_dir
    dist = np.linalg.norm(rel, axis=1)
    keep = (dist < hand_radius_m) & (along > -0.04)
    v_ids = np.where(keep)[0]
    if len(v_ids) < 10:
        return [], v_ids, np.zeros(len(v_ids)), np.full(len(v_ids), -1, dtype=np.int32)

    remap = np.full(len(Vw), -1, dtype=np.int32)
    remap[v_ids] = np.arange(len(v_ids), dtype=np.int32)
    F_sub = remap[Fw]
    F_sub = F_sub[(F_sub >= 0).all(axis=1)]
    Vs = Vw[v_ids]
    n = len(Vs)
    if len(F_sub) == 0:
        return [], v_ids, np.zeros(n), np.full(n, -1, dtype=np.int32)

    e01 = np.linalg.norm(Vs[F_sub[:, 1]] - Vs[F_sub[:, 0]], axis=1)
    e12 = np.linalg.norm(Vs[F_sub[:, 2]] - Vs[F_sub[:, 1]], axis=1)
    e20 = np.linalg.norm(Vs[F_sub[:, 0]] - Vs[F_sub[:, 2]], axis=1)
    rows = np.concatenate([F_sub[:, 0], F_sub[:, 1], F_sub[:, 1], F_sub[:, 2], F_sub[:, 2], F_sub[:, 0]])
    cols = np.concatenate([F_sub[:, 1], F_sub[:, 0], F_sub[:, 2], F_sub[:, 1], F_sub[:, 0], F_sub[:, 2]])
    lens = np.concatenate([e01, e01, e12, e12, e20, e20])
    G = csr_matrix((lens, (rows, cols)), shape=(n, n))

    nbrs: List[List[int]] = [[] for _ in range(n)]
    for u, v in zip(rows.tolist(), cols.tolist()):
        nbrs[u].append(v)

    al_s = (Vs - wrist_pt[None, :]) @ fore_dir
    d_s = np.linalg.norm(Vs - wrist_pt[None, :], axis=1)
    seeds = np.where((np.abs(al_s) < 0.025) & (d_s < 0.09))[0]
    if len(seeds) == 0:
        seeds = np.array([int(np.argmin(d_s))])
    dgeo = dijkstra(G, directed=False, indices=seeds, min_only=True)

    valid = np.isfinite(dgeo)
    v_ord = np.where(valid)[0]
    v_ord = v_ord[np.argsort(-dgeo[v_ord])]
    parent = np.arange(n, dtype=np.int32)
    peak_v = np.arange(n, dtype=np.int32)
    comp_members: Dict[int, List[int]] = {int(v): [int(v)] for v in v_ord}
    active = np.zeros(n, dtype=bool)

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    branches: List[dict] = []
    top_v = int(v_ord[0]) if len(v_ord) > 0 else -1
    top_sub_verts: Optional[List[int]] = None
    for v in v_ord.tolist():
        active[v] = True
        act_roots = set()
        for nb in nbrs[v]:
            if active[nb]:
                act_roots.add(find(nb))
        if not act_roots:
            continue
        roots_sorted = sorted(act_roots, key=lambda r: -dgeo[peak_v[r]])
        winner = roots_sorted[0]
        parent[v] = winner
        comp_members[winner].append(v)
        for loser in roots_sorted[1:]:
            prom = float(dgeo[peak_v[loser]] - dgeo[v])
            if prom >= min_prominence_m and al_s[peak_v[loser]] > 0.03:
                if top_sub_verts is None and peak_v[winner] == top_v:
                    top_sub_verts = list(comp_members[winner])
                branches.append({
                    "tip_sub": int(peak_v[loser]),
                    "tip_world": Vs[peak_v[loser]].copy(),
                    "tip_rel_cm": np.round((Vs[peak_v[loser]] - wrist_pt) * 100.0, 1).tolist(),
                    "dgeo_cm": round(float(dgeo[peak_v[loser]] * 100.0), 1),
                    "saddle_cm": round(float(dgeo[v] * 100.0), 1),
                    "prom_cm": round(prom * 100.0, 1),
                    "sub_verts": list(comp_members[loser]),
                })
            comp_members[winner].extend(comp_members[loser])
            del comp_members[loser]
            parent[loser] = winner

    if len(v_ord) > 0:
        if al_s[top_v] > 0.03:
            if top_sub_verts is None:
                top_sub_verts = list(comp_members.get(find(top_v), []))
            branches.append({
                "tip_sub": top_v,
                "tip_world": Vs[top_v].copy(),
                "tip_rel_cm": np.round((Vs[top_v] - wrist_pt) * 100.0, 1).tolist(),
                "dgeo_cm": round(float(dgeo[top_v] * 100.0), 1),
                "saddle_cm": 0.0,
                "prom_cm": round(float(dgeo[top_v] * 100.0), 1),
                "sub_verts": top_sub_verts,
            })

    branches.sort(key=lambda d: -d["prom_cm"])
    digit_labels = np.full(n, -1, dtype=np.int32)
    for di, br in enumerate(branches):
        for sv in br["sub_verts"]:
            if digit_labels[sv] < 0:
                digit_labels[sv] = di
    return branches, v_ids, dgeo, digit_labels


def _locate_wrists_from_glb(gltf: dict, V: np.ndarray) -> Dict[str, Tuple[np.ndarray, np.ndarray]]:
    """Return `{'hand_r': (wrist_pt, fore_dir), 'hand_l': (wrist_pt, fore_dir)}` for either a
    rigged Parahuman/Mixamo GLB or an unrigged raw Meshy A-pose GLB."""
    if gltf.get("skins"):
        worlds, _ = _compute_world_matrices(gltf)
        nmd = {n.get("name", ""): i for i, n in enumerate(gltf["nodes"])}
        out: Dict[str, Tuple[np.ndarray, np.ndarray]] = {}
        for side, h_cands, f_cands in (
            ("hand_r", ("hand_r", "mixamorig:RightHand", "RightHand"), ("lowerarm_r", "mixamorig:RightForeArm", "RightForeArm")),
            ("hand_l", ("hand_l", "mixamorig:LeftHand", "LeftHand"), ("lowerarm_l", "mixamorig:LeftForeArm", "LeftForeArm")),
        ):
            hi = next((nmd[c] for c in h_cands if c in nmd), None)
            fi = next((nmd[c] for c in f_cands if c in nmd), None)
            if hi is not None and fi is not None:
                hp = worlds[hi][:3, 3]
                fp = worlds[fi][:3, 3]
                u = hp - fp
                u /= max(float(np.linalg.norm(u)), 1e-8)
                out[side] = (hp, u)
        if len(out) == 2:
            return out

    # Unrigged raw A-pose mesh (e.g. 02-meshy/model.glb): locate extreme lateral arm tips!
    y_min, y_max = float(V[:, 1].min()), float(V[:, 1].max())
    h = max(y_max - y_min, 0.5)
    mid_band = (V[:, 1] >= y_min + 0.30 * h) & (V[:, 1] <= y_min + 0.72 * h)
    Vm = V[mid_band] if np.any(mid_band) else V
    out = {}
    for side, sgn in (("hand_r", -1.0), ("hand_l", +1.0)):
        # Outermost vertices along sgn * X
        sx = sgn * Vm[:, 0]
        x_tip = float(np.percentile(sx, 99.8))
        tip_pts = Vm[sx >= x_tip - 0.06]
        tip_c = tip_pts.mean(axis=0)
        # Arm direction: from approximate elbow (~16cm medially & upward toward shoulder) -> tip
        arm_band = Vm[(sx >= x_tip - 0.28) & (sx <= x_tip - 0.14) & (np.abs(Vm[:, 1] - (tip_c[1] + 0.14)) < 0.18)]
        if len(arm_band) >= 10:
            elbow_c = arm_band.mean(axis=0)
        else:
            elbow_c = tip_c + np.array([-sgn * 0.18, 0.18, 0.0])
        u = tip_c - elbow_c
        u /= max(float(np.linalg.norm(u)), 1e-8)
        wrist_pt = tip_c - 0.16 * u
        out[side] = (wrist_pt, u)
    return out


def check_mesh_hands(
    glb_path: Path,
    *,
    max_digits: int = 5,
    min_prominence_m: float = 0.022,
    out_sheet_path: Optional[Path] = None,
) -> dict:
    """Automated hand geometry gate for raw Meshy meshes (`02-meshy/model.glb`) and rigged
    `_core.glb` files:
      1. Counts topological digit branches via 0D geodesic persistence (`<= 5` digits).
      2. Checks wrist continuity: verifies zero open/jagged boundary edges exposed on bare hands
         outside the forearm cuff (catches unclosed wrist seams or loose cut triangles).
      3. When a weapon primitive is attached, verifies that curled hand skin encloses the weapon
         handle axis (`>= 210 deg` angular coverage within `4.5 cm` of the grip centerline).
    """
    glb_path = Path(glb_path)
    gltf, blob = _read_glb(glb_path)
    # Track primary joint index per vertex (when rigged) so we can verify topological forearm->hand/thumb
    # stitching (a pasted/detached hand or thumb not joined to the body/palm fails immediately!).
    v_parts, f_parts, j_parts = [], [], []
    wpn_v_parts = []
    v_off = 0
    jnames = [gltf["nodes"][ni].get("name", "") for ni in gltf["skins"][0]["joints"]] if gltf.get("skins") else []
    hand_jis = {jnames.index(hn) for hn in ("hand_r", "hand_l") if hn in jnames}
    # Precompute LBS skinning matrices for rest pose so weapon-gripping hands whose finger
    # rotations live on the 15 Parahuman finger bones are evaluated in their ACTUAL curled pose!
    skin_mats: Optional[np.ndarray] = None
    if gltf.get("skins") and "inverseBindMatrices" in gltf["skins"][0]:
        skin0 = gltf["skins"][0]
        ibms = _read_acc(gltf, blob, skin0["inverseBindMatrices"]).astype(np.float64).reshape(-1, 4, 4).transpose(0, 2, 1)
        worlds_rest, _ = _compute_world_matrices(gltf)
        sm_list = []
        any_non_id = False
        for ji, ni in enumerate(skin0["joints"]):
            M_j = worlds_rest[ni] @ ibms[ji]
            if np.max(np.abs(M_j - np.eye(4))) > 1e-4:
                any_non_id = True
            sm_list.append(M_j)
        if any_non_id:
            skin_mats = np.stack(sm_list, axis=0)

    def _eval_lbs_rest(vp_in: np.ndarray, prim_d: dict) -> np.ndarray:
        if skin_mats is None or "JOINTS_0" not in prim_d["attributes"] or "WEIGHTS_0" not in prim_d["attributes"]:
            return vp_in
        jj = _read_acc(gltf, blob, prim_d["attributes"]["JOINTS_0"]).astype(np.int64)
        ww = _read_acc(gltf, blob, prim_d["attributes"]["WEIGHTS_0"])
        if ww.dtype == np.uint8:
            ww = ww.astype(np.float64) / 255.0
        else:
            ww = ww.astype(np.float64)
        wsum = ww.sum(axis=1, keepdims=True)
        ww = np.where(wsum > 1e-8, ww / np.maximum(wsum, 1e-8), ww)
        out_v = np.zeros_like(vp_in, dtype=np.float64)
        for k in range(4):
            wk = ww[:, k : k + 1]
            if not np.any(wk > 1e-6):
                continue
            M = skin_mats[jj[:, k]]
            out_v += wk * (np.einsum("nij,nj->ni", M[:, :3, :3], vp_in) + M[:, :3, 3])
        return out_v

    for pi, prim in enumerate(gltf["meshes"][0]["primitives"]):
        if prim.get("mode", 4) != 4 or "indices" not in prim or "POSITION" not in prim.get("attributes", {}):
            continue
        mat_name = gltf.get("materials", [{}])[prim.get("material", 0)].get("name", "").lower()
        if "eyelid" in mat_name:
            continue
        vp = _eval_lbs_rest(_read_acc(gltf, blob, prim["attributes"]["POSITION"]).astype(np.float64), prim)
        fp = _read_acc(gltf, blob, prim["indices"]).reshape(-1, 3).astype(np.int64)
        jp = _read_acc(gltf, blob, prim["attributes"]["JOINTS_0"])[:, 0] if "JOINTS_0" in prim["attributes"] else np.full(len(vp), -1, dtype=np.int32)
        is_weapon = any(k in mat_name for k in ("weapon", "sword", "dagger", "hammer", "axe", "mace", "staff"))
        if not is_weapon and pi > 0 and "painted_hands" not in mat_name and "JOINTS_0" in prim["attributes"]:
            uniq_j = set(np.unique(jp).tolist())
            if len(uniq_j) == 1 and next(iter(uniq_j)) in hand_jis:
                is_weapon = True
        if is_weapon:
            # Densify long low-poly weapon triangles (e.g. 60-vert octagonal wooden axe hafts
            # that have vertices only at the butt and socket) so the grip-zone surface inside
            # the hand is sampled uniformly at <= 1.5 cm spacing!
            v0, v1, v2 = vp[fp[:, 0]], vp[fp[:, 1]], vp[fp[:, 2]]
            e_max = np.maximum.reduce([
                np.linalg.norm(v1 - v0, axis=1),
                np.linalg.norm(v2 - v1, axis=1),
                np.linalg.norm(v0 - v2, axis=1),
            ])
            wpn_v_parts.append(vp)
            long_idx = np.where(e_max > 0.025)[0]
            if len(long_idx) > 0:
                sampled_pts = []
                for ti in long_idx:
                    n_sub = int(min(32, max(2, math.ceil(float(e_max[ti]) / 0.015))))
                    a_, b_, c_ = v0[ti], v1[ti], v2[ti]
                    for ii in range(n_sub + 1):
                        for jj in range(n_sub + 1 - ii):
                            u_ = ii / n_sub
                            v_ = jj / n_sub
                            w_ = 1.0 - u_ - v_
                            sampled_pts.append(w_ * a_ + u_ * b_ + v_ * c_)
                if sampled_pts:
                    wpn_v_parts.append(np.asarray(sampled_pts, dtype=np.float64))
            continue
        v_parts.append(vp)
        f_parts.append(fp + v_off)
        j_parts.append(jp)
        v_off += len(vp)
    V = np.concatenate(v_parts, axis=0)
    F = np.concatenate(f_parts, axis=0)
    J_all = np.concatenate(j_parts, axis=0)
    Vw, Fw, inv = _weld_mesh_positions(V, F, decimals=4)
    wrists = _locate_wrists_from_glb(gltf, Vw)

    # Connected components of the welded body+hand mesh: every hand & thumb MUST belong to the
    # main forearm/body mesh component (catches detached transplanted hands / separated thumbs!).
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import connected_components

    r_cc = np.concatenate([Fw[:, 0], Fw[:, 1], Fw[:, 1], Fw[:, 2], Fw[:, 2], Fw[:, 0]])
    c_cc = np.concatenate([Fw[:, 1], Fw[:, 0], Fw[:, 2], Fw[:, 1], Fw[:, 0], Fw[:, 2]])
    _, cc_labels = connected_components(csr_matrix((np.ones(len(r_cc)), (r_cc, c_cc)), shape=(len(Vw), len(Vw))), directed=False)
    body_cc = int(np.argmax(np.bincount(cc_labels)))

    # Compute welded open boundary edges on the hand/body mesh (decimals=3 -> 1mm weld so
    # float32 UV-seam quantization noise never triggers false slits while real open rims fail!)
    Vw_oe, Fw_oe, _ = _weld_mesh_positions(V, F, decimals=3)
    edge_cnt: Dict[Tuple[int, int], int] = {}
    for a, b_i, c in Fw_oe.tolist():
        if a == b_i or b_i == c or c == a:
            continue
        for e0, e1 in ((a, b_i), (b_i, c), (c, a)):
            ek = (e0, e1) if e0 < e1 else (e1, e0)
            edge_cnt[ek] = edge_cnt.get(ek, 0) + 1
    open_edges = [ek for ek, cnt in edge_cnt.items() if cnt == 1]
    open_mids = np.array([0.5 * (Vw_oe[a] + Vw_oe[b_i]) for a, b_i in open_edges], dtype=np.float64) if open_edges else np.zeros((0, 3))

    wpn_V = np.concatenate(wpn_v_parts, axis=0) if wpn_v_parts else None

    report_hands: Dict[str, dict] = {}
    passed = True
    for side in ("hand_r", "hand_l"):
        wp, u = wrists[side]
        digs, sub_v_ids, dgeo_sub, _ = find_topological_digits(Vw, Fw, wp, u, min_prominence_m=min_prominence_m)
        ok_digits = len(digs) <= max_digits

        # Check topological wrist/palm/thumb stitching to the main body mesh (>= 95% of distal hand
        # vertices must belong to the same connected component as the forearm/body!).
        if side in jnames:
            sfx_s = "_r" if side.endswith("_r") else "_l"
            side_jis_s = {jnames.index(side)}
            for fn_s in ("thumb", "index", "middle", "ring", "pinky"):
                for k_s in (1, 2, 3):
                    bn_s = f"{fn_s}_0{k_s}{sfx_s}"
                    if bn_s in jnames:
                        side_jis_s.add(jnames.index(bn_s))
            hw_ids = np.unique(inv[np.isin(J_all, list(side_jis_s))])
            dist_hw = hw_ids[((Vw[hw_ids] - wp[None, :]) @ u) > 0.03]
        else:
            rel_all = Vw - wp[None, :]
            dist_hw = np.where((np.linalg.norm(rel_all, axis=1) < 0.24) & ((rel_all @ u) > 0.03))[0]
        body_connected_frac = float((cc_labels[dist_hw] == body_cc).mean()) if len(dist_hw) else 1.0
        ok_connected = body_connected_frac >= 0.95

        # Check for exposed open wrist/hand edges distal to the forearm cuff (al in [2.5cm, 16cm])
        exposed_open = 0
        if len(open_mids) > 0:
            rel_o = open_mids - wp[None, :]
            al_o = rel_o @ u
            d_o = np.linalg.norm(rel_o, axis=1)
            exposed_open = int(((d_o < 0.22) & (al_o > 0.025) & (al_o < 0.16)).sum())
        ok_wrist = exposed_open <= 2

        # Check weapon handle enclosure + finger-curl alignment + blade direction + over-curl spike!
        enclosure_deg = None
        ok_grip = True
        overcurl_spike = False
        max_hook_up_dot = 0.0
        max_finger_curl_dist_mm = None
        min_finger_wrap_span_deg = None
        blade_forward_z = None
        if wpn_V is not None:
            # Uniformly voxel-downsample the weapon mesh (1.5 cm grid) before grip/axis SVD so
            # high-poly axe/warhammer heads (e.g. 5k-vert blade vs 60-vert wooden haft) never
            # outweigh the haft and tilt the grip centerline off the handle!
            wpn_vq = np.unique(np.round(wpn_V / 0.015), axis=0) * 0.015
            if len(wpn_vq) < 12:
                wpn_vq = wpn_V
            d_w = np.linalg.norm(wpn_vq - wp[None, :], axis=1)
            near_w = wpn_vq[d_w < 0.26]
            if len(near_w) < 8:
                near_w = wpn_V[np.linalg.norm(wpn_V - wp[None, :], axis=1) < 0.26]
            if len(near_w) >= 8:
                hand_pts = Vw[np.linalg.norm(Vw - wp[None, :], axis=1) < 0.24]
                h_ctr = hand_pts.mean(axis=0) if len(hand_pts) else wp
                dw_h = np.linalg.norm(near_w - h_ctr[None, :], axis=1)
                grip_pts = near_w[dw_h <= float(np.percentile(dw_h, 35))]
                g_ctr = grip_pts.mean(axis=0)
                # Use the spatially-uniform full weapon's principal axis (blade-to-pommel) so
                # neither wide broadsword crossguards nor high-poly axe heads skew the shaft axis!
                _, _, vt_w = np.linalg.svd(wpn_vq - wpn_vq.mean(axis=0, keepdims=True), full_matrices=False)
                g_axis = vt_w[0] / max(float(np.linalg.norm(vt_w[0])), 1e-8)
                # Orient g_axis from grip toward the furthest blade/head tip
                proj_w = (wpn_vq - g_ctr[None, :]) @ g_axis
                if abs(float(proj_w.min())) > abs(float(proj_w.max())):
                    g_axis = -g_axis
                ref = np.array([1.0, 0.0, 0.0]) if abs(g_axis[0]) < 0.8 else np.array([0.0, 1.0, 0.0])
                e1 = np.cross(g_axis, ref); e1 /= np.linalg.norm(e1)
                e2 = np.cross(g_axis, e1)
                rel_h = Vw - g_ctr[None, :]
                pk = rel_h @ g_axis
                rv = rel_h - pk[:, None] * g_axis[None, :]
                rl = np.linalg.norm(rv, axis=1)
                ring_h = (np.abs(pk) < 0.055) & (rl > 0.006) & (rl < 0.048)
                if np.any(ring_h):
                    ang = np.arctan2(rv[ring_h] @ e2, rv[ring_h] @ e1)
                    bins = np.floor(((ang + math.pi) / (2.0 * math.pi)) * 12).astype(int) % 12
                    enclosure_deg = float(len(set(bins.tolist())) * 30.0)
                    ok_grip = enclosure_deg >= 210.0

                # Verify the handle centerline actually runs INSIDE the curl of all 4 fingers AND
                # the blade points predominantly forward (+Z) rather than sideways out of the fist
                # (catches twisted portrait-pose hand_r frames like npc-460 v2-bad where the hilt
                # sat on top of the thumb while fingers curled shut underneath around empty air!).
                sfx_g = "_r" if side.endswith("_r") else "_l"
                nmd_g = {n.get("name", ""): i for i, n in enumerate(gltf.get("nodes", []))}
                f_names_g = ("index", "middle", "ring", "pinky")
                if gltf.get("skins") and all(f"{fn}_0{k}{sfx_g}" in nmd_g for fn in f_names_g for k in (1, 2, 3)):
                    worlds_g, _ = _compute_world_matrices(gltf)
                    f_ctrs_g = [
                        0.5 * (worlds_g[nmd_g[f"{fn}_01{sfx_g}"]][:3, 3] + worlds_g[nmd_g[f"{fn}_03{sfx_g}"]][:3, 3])
                        for fn in f_names_g
                    ]
                    palm_curl_c = np.mean(f_ctrs_g, axis=0)
                    d_pc = np.linalg.norm(wpn_vq - palm_curl_c[None, :], axis=1)
                    w_near_c = wpn_vq[d_pc <= float(np.percentile(d_pc, 15))]
                    hc_ref = np.median(w_near_c, axis=0)
                    curl_ds, wrap_spans = [], []
                    for fn in f_names_g:
                        p1 = worlds_g[nmd_g[f"{fn}_01{sfx_g}"]][:3, 3]
                        p2 = worlds_g[nmd_g[f"{fn}_02{sfx_g}"]][:3, 3]
                        p3 = worlds_g[nmd_g[f"{fn}_03{sfx_g}"]][:3, 3]
                        cc = 0.5 * (p1 + p3)
                        hc = hc_ref + float(np.dot(cc - hc_ref, g_axis)) * g_axis
                        curl_ds.append(float(np.linalg.norm((cc - hc) - np.dot(cc - hc, g_axis) * g_axis)) * 1000.0)
                        u1 = p1 - hc; u1 -= np.dot(u1, g_axis) * g_axis; u1 /= max(float(np.linalg.norm(u1)), 1e-6)
                        u2 = p2 - hc; u2 -= np.dot(u2, g_axis) * g_axis; u2 /= max(float(np.linalg.norm(u2)), 1e-6)
                        u3 = p3 - hc; u3 -= np.dot(u3, g_axis) * g_axis; u3 /= max(float(np.linalg.norm(u3)), 1e-6)
                        wrap_spans.append(max(
                            float(np.degrees(np.arccos(np.clip(np.dot(a_, b_), -1.0, 1.0))))
                            for a_, b_ in ((u1, u2), (u2, u3), (u1, u3))
                        ))
                    max_finger_curl_dist_mm = round(max(curl_ds), 1)
                    min_finger_wrap_span_deg = round(min(wrap_spans), 1)
                    blade_forward_z = round(float(g_axis[2]), 3)
                    ok_curl_align = (
                        max_finger_curl_dist_mm <= 40.0
                        and min_finger_wrap_span_deg >= 60.0
                        and float(g_axis[2]) >= 0.65
                        and abs(float(g_axis[0])) <= 0.55
                    )
                    ok_grip = ok_grip and ok_curl_align

                # Detect over-curled upward finger spike (a prominent curled finger branch whose
                # distal tip loops past 180° and points sharply upward + backward toward the wrist!)
                for d in digs:
                    if d["prom_cm"] < 4.0 or len(d["sub_verts"]) < 6:
                        continue
                    pts_b = Vw[sub_v_ids[d["sub_verts"]]]
                    dg_b = dgeo_sub[d["sub_verts"]]
                    dg_max = float(dg_b.max())
                    near_base = pts_b[(dg_b >= dg_max - 0.035) & (dg_b <= dg_max - 0.012)]
                    if len(near_base) < 2:
                        continue
                    u_tip = d["tip_world"] - near_base.mean(axis=0)
                    u_tip /= max(float(np.linalg.norm(u_tip)), 1e-8)
                    up_dot = float(u_tip[1])
                    back_dot = float(np.dot(u_tip, -u))
                    if back_dot > 0.65:
                        max_hook_up_dot = max(max_hook_up_dot, up_dot)
                    if up_dot > 0.72 and back_dot > 0.65:
                        overcurl_spike = True

        # Check BOTH rest pose AND key frames of embedded clips for stretched/torn skin triangles
        # on BOTH weapon hands and open off-hands, PLUS torn forearm/wrist armour across ALL
        # combat & locomotion clips (catches bracer cuff cliffs like npc469_torn_bracer_attack_melee!).
        max_clip_stretch = 1.0
        worst_clip_name = ""
        max_forearm_stretch = 1.0
        max_forearm_edge_cm = 0.0
        worst_forearm_clip = ""
        distal_cross_finger_edges = 0
        if gltf.get("skins") and "inverseBindMatrices" in gltf["skins"][0]:
            prim0_g = gltf["meshes"][0]["primitives"][0]
            if "JOINTS_0" in prim0_g["attributes"] and "WEIGHTS_0" in prim0_g["attributes"]:
                from scipy.spatial.transform import Rotation as _Rot

                v_bind_p0 = _read_acc(gltf, blob, prim0_g["attributes"]["POSITION"]).astype(np.float64)
                f_p0 = _read_acc(gltf, blob, prim0_g["indices"]).reshape(-1, 3).astype(np.int64)
                j_p0 = _read_acc(gltf, blob, prim0_g["attributes"]["JOINTS_0"]).astype(np.int64)
                w_p0 = _read_acc(gltf, blob, prim0_g["attributes"]["WEIGHTS_0"])
                w_p0 = (w_p0.astype(np.float64) / 255.0) if w_p0.dtype == np.uint8 else w_p0.astype(np.float64)
                ws_p0 = w_p0.sum(axis=1, keepdims=True)
                w_p0 = np.where(ws_p0 > 1e-8, w_p0 / np.maximum(ws_p0, 1e-8), w_p0)

                sfx_c = "_r" if side.endswith("_r") else "_l"
                side_jis_c = {jnames.index(side)} if side in jnames else set()
                for fn_c in ("thumb", "index", "middle", "ring", "pinky"):
                    for k_c in (1, 2, 3):
                        bn_c = f"{fn_c}_0{k_c}{sfx_c}"
                        if bn_c in jnames:
                            side_jis_c.add(jnames.index(bn_c))
                forearm_jis_c = set(side_jis_c)
                for fn_fa in (f"lowerarm{sfx_c}", f"lowerarm_twist_01{sfx_c}", f"lowerarm_twist_02{sfx_c}"):
                    if fn_fa in jnames:
                        forearm_jis_c.add(jnames.index(fn_fa))

                # Detect skin sheet joining neighbouring fingertips on a gripped hand:
                # weld vertices by 3D position and count edges bridging two different fingers
                # (index/middle/ring/pinky) past the proximal 45% knuckle-web zone.
                if enclosure_deg is not None:
                    dom_ji_p0 = j_p0[np.arange(len(j_p0)), np.argmax(w_p0, axis=1)]
                    four_map: Dict[int, str] = {}
                    for fn_f in ("index", "middle", "ring", "pinky"):
                        for k_f in (1, 2, 3):
                            bn_f = f"{fn_f}_0{k_f}{sfx_c}"
                            if bn_f in jnames:
                                four_map[jnames.index(bn_f)] = fn_f
                    if four_map:
                        _, inv_f = np.unique(np.round(v_bind_p0 * 1e4).astype(np.int64), axis=0, return_inverse=True)
                        nw_f = int(inv_f.max()) + 1
                        fg_w = np.full(nw_f, "", dtype=object)
                        vw_f = np.zeros((nw_f, 3), dtype=np.float64)
                        for vi_f in range(len(v_bind_p0)):
                            wi_f = int(inv_f[vi_f])
                            vw_f[wi_f] = v_bind_p0[vi_f]
                            fn_hit = four_map.get(int(dom_ji_p0[vi_f]), "")
                            if fn_hit:
                                fg_w[wi_f] = fn_hit
                        dw_f = np.linalg.norm(vw_f - wp[None, :], axis=1)
                        frac_w = np.zeros(nw_f, dtype=np.float64)
                        for fn_f in ("index", "middle", "ring", "pinky"):
                            mf = fg_w == fn_f
                            if np.any(mf):
                                dlo, dhi = float(dw_f[mf].min()), float(dw_f[mf].max())
                                frac_w[mf] = (dw_f[mf] - dlo) / max(dhi - dlo, 1e-4)
                        fw_f = inv_f[f_p0]
                        ew_f = np.vstack([fw_f[:, [0, 1]], fw_f[:, [1, 2]], fw_f[:, [2, 0]]])
                        ew_f = np.unique(np.sort(ew_f, axis=1), axis=0)
                        ew_f = ew_f[ew_f[:, 0] != ew_f[:, 1]]
                        cross_f = (
                            (fg_w[ew_f[:, 0]] != "")
                            & (fg_w[ew_f[:, 1]] != "")
                            & (fg_w[ew_f[:, 0]] != fg_w[ew_f[:, 1]])
                            & (frac_w[ew_f[:, 0]] > 0.65)
                            & (frac_w[ew_f[:, 1]] > 0.65)
                        )
                        distal_cross_finger_edges = int(np.sum(cross_f))

                if gltf.get("animations"):
                    along_p0 = (v_bind_p0 - wp[None, :]) @ u
                    rad_p0 = np.linalg.norm((v_bind_p0 - wp[None, :]) - along_p0[:, None] * u[None, :], axis=1)
                    w_side_p0 = np.where(np.isin(j_p0, list(side_jis_c)), w_p0, 0.0).sum(axis=1)
                    w_arm_p0 = np.where(np.isin(j_p0, list(forearm_jis_c)), w_p0, 0.0).sum(axis=1)
                    hand_v_mask = (w_side_p0 > 0.5) & (along_p0 > 0.02)
                    arm_v_mask = (w_arm_p0 > 0.5) & (along_p0 > -0.18) & (along_p0 < 0.32) & (rad_p0 < 0.14)
                    arm_tri_mask = arm_v_mask[f_p0].all(axis=1)
                    if np.any(arm_tri_mask):
                        af = f_p0[arm_tri_mask]
                        a_verts = np.unique(af.reshape(-1))
                        a_map = np.full(len(v_bind_p0), -1, dtype=np.int64)
                        a_map[a_verts] = np.arange(len(a_verts))
                        af_loc = a_map[af]
                        vb_h = v_bind_p0[a_verts]
                        jb_h = j_p0[a_verts]
                        wb_h = w_p0[a_verts]
                        is_hand_loc = hand_v_mask[a_verts]
                        # Forearm / wrist bracer zone (strictly distal to elbow crease so normal 120-deg elbow bends don't false-trigger!)
                        is_fa_loc = (along_p0[a_verts] >= -0.16) & (along_p0[a_verts] <= 0.04)
                        e_pairs = np.vstack([af_loc[:, [0, 1]], af_loc[:, [1, 2]], af_loc[:, [2, 0]]])
                        bind_el = np.linalg.norm(vb_h[e_pairs[:, 0]] - vb_h[e_pairs[:, 1]], axis=1)
                        valid_e = bind_el >= 0.0025
                        e_pairs = e_pairs[valid_e]
                        bind_el = bind_el[valid_e]
                        e_is_hand = is_hand_loc[e_pairs[:, 0]] & is_hand_loc[e_pairs[:, 1]]
                        e_is_fa = is_fa_loc[e_pairs[:, 0]] | is_fa_loc[e_pairs[:, 1]]

                        if len(e_pairs) > 0:
                            skin_c = gltf["skins"][0]
                            ibms_c = _read_acc(gltf, blob, skin_c["inverseBindMatrices"]).astype(np.float64).reshape(-1, 4, 4).transpose(0, 2, 1)
                            nodes_c = gltf["nodes"]
                            par_c = [-1] * len(nodes_c)
                            for pi_c, nd_c in enumerate(nodes_c):
                                for ch_c in nd_c.get("children", []):
                                    par_c[ch_c] = pi_c
                            # Check ALL canonical combat & locomotion clips across 3 frames (25%, 50%, 75%)
                            check_anims = [
                                a for a in gltf["animations"]
                                if a.get("name") in (
                                    "Standing-Idle", "Walk", "combat-idle",
                                    "attack-sword", "attack-sword-2", "attack-melee",
                                    "hurt", "death",
                                )
                            ] or gltf["animations"][:4]
                            for anim_c in check_anims:
                                t_tr_c, r_tr_c = {}, {}
                                tmax_c = 0.0
                                for ch_c in anim_c.get("channels", []):
                                    tgt_c = ch_c.get("target", {})
                                    if "node" not in tgt_c:
                                        continue
                                    ni_c = tgt_c["node"]
                                    smp_c = anim_c["samplers"][ch_c["sampler"]]
                                    ts_c = _read_acc(gltf, blob, smp_c["input"]).astype(np.float64).reshape(-1)
                                    vs_c = _read_acc(gltf, blob, smp_c["output"]).astype(np.float64)
                                    if len(ts_c):
                                        tmax_c = max(tmax_c, float(ts_c[-1]))
                                    if tgt_c.get("path") == "translation":
                                        t_tr_c[ni_c] = (ts_c, vs_c)
                                    elif tgt_c.get("path") == "rotation":
                                        r_tr_c[ni_c] = (ts_c, vs_c)
                                for frac_c in (0.25, 0.50, 0.75):
                                    t_eval = frac_c * tmax_c
                                    loc_m_c = []
                                    for ni_c, nd_c in enumerate(nodes_c):
                                        if "matrix" in nd_c and ni_c not in t_tr_c and ni_c not in r_tr_c:
                                            loc_m_c.append(np.array(nd_c["matrix"], np.float64).reshape(4, 4).T)
                                            continue
                                        tr_c = np.asarray(nd_c.get("translation", [0.0, 0.0, 0.0]), np.float64)
                                        rq_c = np.asarray(nd_c.get("rotation", [0.0, 0.0, 0.0, 1.0]), np.float64)
                                        sc_c = np.asarray(nd_c.get("scale", [1.0, 1.0, 1.0]), np.float64)
                                        if ni_c in t_tr_c:
                                            ts_c, vs_c = t_tr_c[ni_c]
                                            if len(ts_c) == 1 or t_eval <= ts_c[0]:
                                                tr_c = vs_c[0]
                                            elif t_eval >= ts_c[-1]:
                                                tr_c = vs_c[-1]
                                            else:
                                                ii_c = max(0, min(int(np.searchsorted(ts_c, t_eval)) - 1, len(ts_c) - 2))
                                                aa_c = (t_eval - ts_c[ii_c]) / max(ts_c[ii_c + 1] - ts_c[ii_c], 1e-9)
                                                tr_c = (1.0 - aa_c) * vs_c[ii_c] + aa_c * vs_c[ii_c + 1]
                                        if ni_c in r_tr_c:
                                            ts_c, vs_c = r_tr_c[ni_c]
                                            if len(ts_c) == 1 or t_eval <= ts_c[0]:
                                                rq_c = vs_c[0]
                                            elif t_eval >= ts_c[-1]:
                                                rq_c = vs_c[-1]
                                            else:
                                                ii_c = max(0, min(int(np.searchsorted(ts_c, t_eval)) - 1, len(ts_c) - 2))
                                                aa_c = (t_eval - ts_c[ii_c]) / max(ts_c[ii_c + 1] - ts_c[ii_c], 1e-9)
                                                q0_c, q1_c = vs_c[ii_c], vs_c[ii_c + 1]
                                                if np.dot(q0_c, q1_c) < 0:
                                                    q1_c = -q1_c
                                                rq_c = (1.0 - aa_c) * q0_c + aa_c * q1_c
                                        rq_c /= max(float(np.linalg.norm(rq_c)), 1e-9)
                                        M_c = np.eye(4)
                                        M_c[:3, :3] = _Rot.from_quat(rq_c).as_matrix() * sc_c[None, :]
                                        M_c[:3, 3] = tr_c
                                        loc_m_c.append(M_c)
                                    W_c = [None] * len(nodes_c)

                                    def _gw_c(idx_n: int):
                                        if W_c[idx_n] is None:
                                            W_c[idx_n] = _gw_c(par_c[idx_n]) @ loc_m_c[idx_n] if par_c[idx_n] >= 0 else loc_m_c[idx_n]
                                        return W_c[idx_n]

                                    for idx_n in range(len(nodes_c)):
                                        _gw_c(idx_n)
                                    Ms_c = np.stack([W_c[ni_j] @ ibms_c[ji_j] for ji_j, ni_j in enumerate(skin_c["joints"])], axis=0)
                                    vp_h = np.zeros_like(vb_h)
                                    for kk in range(4):
                                        wkk = wb_h[:, kk : kk + 1]
                                        if not np.any(wkk > 1e-6):
                                            continue
                                        Mkk = Ms_c[jb_h[:, kk]]
                                        vp_h += wkk * (np.einsum("nij,nj->ni", Mkk[:, :3, :3], vb_h) + Mkk[:, :3, 3])
                                    posed_el = np.linalg.norm(vp_h[e_pairs[:, 0]] - vp_h[e_pairs[:, 1]], axis=1)
                                    ratios_e = posed_el / bind_el
                                    # 1. Hand / finger tear check
                                    tear_mask = e_is_hand & ((posed_el >= 0.022) | (ratios_e > 3.5))
                                    ratio_c = float(ratios_e[tear_mask].max()) if np.any(tear_mask) else 1.0
                                    if ratio_c > max_clip_stretch:
                                        max_clip_stretch = ratio_c
                                        worst_clip_name = anim_c.get("name", "")
                                    # 2. Forearm / bracer armor tear check across ALL clips
                                    fa_tear_mask = e_is_fa & (posed_el >= 0.022)
                                    if np.any(fa_tear_mask):
                                        idx_fa = int(np.argmax(ratios_e[fa_tear_mask]))
                                        r_fa = float(ratios_e[fa_tear_mask][idx_fa])
                                        cm_fa = float(posed_el[fa_tear_mask][idx_fa] * 100.0)
                                        if r_fa > max_forearm_stretch:
                                            max_forearm_stretch = r_fa
                                            max_forearm_edge_cm = cm_fa
                                            worst_forearm_clip = anim_c.get("name", "")
        ok_stretch = max_clip_stretch <= 2.6
        forearm_armor_tear = (max_forearm_stretch > 4.0) and (max_forearm_edge_cm >= 3.0)
        webbed_fingertips = distal_cross_finger_edges > 8

        # Detect lateral/outer knuckle-height extra stub (e.g., Meshy dual-thumb artifact when
        # back.png shows splayed palm-backward hands vs palm-inward front.png: a short stub sticks
        # horizontally off the outer radial knuckle at dy > -10 cm with outward lat/|down| >= 1.45,
        # which geodesic persistence can miss when the 4 real fingers sit close together).
        sgn_side = -1.0 if side == "hand_r" else 1.0
        outer_knuckle_stub = False
        for d in digs:
            dx_c, dy_c, _dz_c = d["tip_rel_cm"]
            lat_out = sgn_side * float(dx_c)
            lat_down = lat_out / max(abs(float(dy_c)), 1.0)
            if float(d["prom_cm"]) >= 3.0 and lat_out >= 9.0 and float(dy_c) > -10.0 and lat_down >= 1.45:
                outer_knuckle_stub = True

        ok = (
            ok_digits
            and ok_connected
            and ok_wrist
            and ok_grip
            and (not overcurl_spike)
            and (not outer_knuckle_stub)
            and ok_stretch
            and (not forearm_armor_tear)
            and (not webbed_fingertips)
        )
        if not ok:
            passed = False
        report_hands[side] = {
            "digit_count": len(digs),
            "outer_knuckle_stub": outer_knuckle_stub,
            "body_connected_frac": round(body_connected_frac, 4),
            "exposed_open_edges": exposed_open,
            "weapon_enclosure_deg": enclosure_deg,
            "max_finger_curl_dist_mm": max_finger_curl_dist_mm,
            "min_finger_wrap_span_deg": min_finger_wrap_span_deg,
            "blade_forward_z": blade_forward_z,
            "overcurl_spike": overcurl_spike,
            "max_hook_up_dot": round(max_hook_up_dot, 3),
            "max_clip_edge_stretch": round(max_clip_stretch, 2),
            "worst_clip": worst_clip_name,
            "forearm_armor_tear": forearm_armor_tear,
            "max_forearm_clip_stretch": round(max_forearm_stretch, 2),
            "max_forearm_edge_cm": round(max_forearm_edge_cm, 2),
            "worst_forearm_clip": worst_forearm_clip,
            "webbed_fingertips": webbed_fingertips,
            "distal_cross_finger_edges": distal_cross_finger_edges,
            "passed": ok,
            "wrist_m": [round(float(x), 4) for x in wp],
            "digits": [
                {"prom_cm": d["prom_cm"], "dgeo_cm": d["dgeo_cm"], "tip_rel_cm": d["tip_rel_cm"]}
                for d in digs
            ],
        }

    if out_sheet_path is not None:
        from PIL import Image, ImageDraw

        def _render_clay(center: np.ndarray, view: str, half_m: float = 0.16, size: int = 280) -> Image.Image:
            rel = V - center[None, :]
            if view == "front":
                px, py, pz = rel[:, 0], rel[:, 1], rel[:, 2]
            elif view == "back":
                px, py, pz = -rel[:, 0], rel[:, 1], -rel[:, 2]
            elif view == "outer_r":
                px, py, pz = rel[:, 2], rel[:, 1], -rel[:, 0]
            else:
                px, py, pz = -rel[:, 2], rel[:, 1], rel[:, 0]
            in_b = (np.abs(px) < half_m * 1.4) & (np.abs(py) < half_m * 1.4) & (np.abs(pz) < half_m * 2.0)
            F_s = F[in_b[F].any(axis=1)]
            img = np.full((size, size, 3), 38, dtype=np.uint8)
            zbuf = np.full((size, size), -1e9, dtype=np.float64)
            sx = (px / (2.0 * half_m) + 0.5) * (size - 1)
            sy = (0.5 - py / (2.0 * half_m)) * (size - 1)
            for t in F_s:
                x0, y0, z0 = sx[t[0]], sy[t[0]], pz[t[0]]
                x1, y1, z1 = sx[t[1]], sy[t[1]], pz[t[1]]
                x2, y2, z2 = sx[t[2]], sy[t[2]], pz[t[2]]
                mnx, mxx = max(0, int(math.floor(min(x0, x1, x2)))), min(size - 1, int(math.ceil(max(x0, x1, x2))))
                mny, mxy = max(0, int(math.floor(min(y0, y1, y2)))), min(size - 1, int(math.ceil(max(y0, y1, y2))))
                if mnx > mxx or mny > mxy:
                    continue
                den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
                if abs(den) < 1e-8:
                    continue
                xs = np.arange(mnx, mxx + 1)[None, :]
                ys = np.arange(mny, mxy + 1)[:, None]
                w0 = ((y1 - y2) * (xs - x2) + (x2 - x1) * (ys - y2)) / den
                w1 = ((y2 - y0) * (xs - x2) + (x0 - x2) * (ys - y2)) / den
                w2 = 1.0 - w0 - w1
                ins = (w0 >= 0.0) & (w1 >= 0.0) & (w2 >= 0.0)
                if not ins.any():
                    continue
                zz = w0 * z0 + w1 * z1 + w2 * z2
                sz = zbuf[mny : mxy + 1, mnx : mxx + 1]
                hit = ins & (zz > sz)
                if not hit.any():
                    continue
                sz[hit] = zz[hit]
                fn = np.cross(V[t[1]] - V[t[0]], V[t[2]] - V[t[0]])
                fn /= max(float(np.linalg.norm(fn)), 1e-8)
                sh = int(np.clip(220.0 * (0.45 + 0.55 * abs(float(np.dot(fn, [0.2, 0.35, 0.92])))), 0, 255))
                img[mny : mxy + 1, mnx : mxx + 1][hit] = sh
            return Image.fromarray(img)

        sheet = Image.new("RGB", (280 * 6, 304), (25, 25, 30))
        draw = ImageDraw.Draw(sheet)
        panels = [
            ("hand_r front", wrists["hand_r"][0] + 0.11 * wrists["hand_r"][1], "front", report_hands["hand_r"]),
            ("hand_r back", wrists["hand_r"][0] + 0.11 * wrists["hand_r"][1], "back", report_hands["hand_r"]),
            ("hand_r outer", wrists["hand_r"][0] + 0.11 * wrists["hand_r"][1], "outer_r", report_hands["hand_r"]),
            ("hand_l front", wrists["hand_l"][0] + 0.11 * wrists["hand_l"][1], "front", report_hands["hand_l"]),
            ("hand_l back", wrists["hand_l"][0] + 0.11 * wrists["hand_l"][1], "back", report_hands["hand_l"]),
            ("hand_l outer", wrists["hand_l"][0] + 0.11 * wrists["hand_l"][1], "outer_l", report_hands["hand_l"]),
        ]
        for ci, (lbl, ctr, vw, info) in enumerate(panels):
            sheet.paste(_render_clay(ctr, vw), (ci * 280, 24))
            color = (120, 240, 140) if info["passed"] else (255, 100, 100)
            draw.text((ci * 280 + 6, 5), f"{lbl}: {info['digit_count']} digits ({'OK' if info['passed'] else 'FAIL'})", fill=color)
        Path(out_sheet_path).parent.mkdir(parents=True, exist_ok=True)
        sheet.save(out_sheet_path)

    return {
        "glb": str(glb_path),
        "passed": passed,
        "max_digits": max_digits,
        "hands": report_hands,
    }


def fit_and_skin_parahuman_fingers(
    glb_path: Path,
    out_glb_path: Optional[Path] = None,
) -> dict:
    """Fit the 15 Parahuman finger bones (`thumb_01..pinky_03` on `_r` and `_l`) onto a
    rigged character's actual painted 5-finger hand geometry using 0D geodesic digit
    segmentation, update their `inverseBindMatrices`, and smoothly LBS-skin all hand vertices
    across `(hand, f_01, f_02, f_03)` with zero cross-finger bleed.

    This enables `studio motion grip --rig-glb` to run its full L-BFGS surface contact solver
    (`surfaceFit: true`) directly against the character's real painted hand mesh.
    """
    from .attach_weapon import _world_mats

    def _sm(lo: float, hi: float, x: float) -> float:
        t = float(np.clip((x - lo) / max(hi - lo, 1e-6), 0.0, 1.0))
        return t * t * (3.0 - 2.0 * t)

    glb_path = Path(glb_path)
    out_path = Path(out_glb_path) if out_glb_path is not None else glb_path
    j, b = _read_glb(glb_path)
    bb = bytearray(b)
    W = _world_mats(j)
    skin = j["skins"][0]
    jnames = [j["nodes"][ni].get("name", "") for ni in skin["joints"]]
    nmd = {n.get("name", ""): i for i, n in enumerate(j["nodes"])}

    prim0 = j["meshes"][0]["primitives"][0]
    V = _read_acc(j, b, prim0["attributes"]["POSITION"]).astype(np.float64)
    F = _read_acc(j, b, prim0["indices"]).reshape(-1, 3).astype(np.int64)
    J0 = _read_acc(j, b, prim0["attributes"]["JOINTS_0"]).copy()
    W0_raw = _read_acc(j, b, prim0["attributes"]["WEIGHTS_0"]).copy()
    w_is_u8 = W0_raw.dtype == np.uint8
    W0 = (W0_raw.astype(np.float64) / 255.0) if w_is_u8 else W0_raw.astype(np.float64)

    Vw, Fw, inv = _weld_mesh_positions(V, F, decimals=4)
    summary: Dict[str, dict] = {}
    min_four_len = {"index": 0.074, "middle": 0.080, "ring": 0.074, "pinky": 0.060}

    for side, sfx, sgn in (("hand_r", "_r", 1.0), ("hand_l", "_l", -1.0)):
        if side not in jnames or f"thumb_01{sfx}" not in jnames:
            continue
        hand_ji = jnames.index(side)
        fore_ji = jnames.index(f"lowerarm{sfx}")
        hp = W[skin["joints"][hand_ji]][:3, 3]
        fp = W[skin["joints"][fore_ji]][:3, 3]
        u_fore = hp - fp
        u_fore /= max(float(np.linalg.norm(u_fore)), 1e-6)

        side_jis = {hand_ji}
        for fn in ("thumb", "index", "middle", "ring", "pinky"):
            for k in (1, 2, 3):
                bn = f"{fn}_0{k}{sfx}"
                if bn in jnames:
                    side_jis.add(jnames.index(bn))

        hand_owned_w = np.zeros(len(Vw), dtype=bool)
        w_side_v = np.where(np.isin(J0, list(side_jis)), W0, 0.0).sum(axis=1)
        is_side_v = w_side_v > 0.50
        hand_owned_w[inv[is_side_v]] = True

        digs, sub_v_ids, dgeo_sub, _ = find_topological_digits(
            Vw, Fw, hp, u_fore, hand_radius_m=0.34, min_prominence_m=0.015
        )
        hw_pts = Vw[hand_owned_w]
        joint_world_pos: Dict[str, np.ndarray] = {}
        digit_meta: Dict[str, dict] = {}
        if len(digs) < 2:
            summary[side] = {"skinned": False, "digits": len(digs)}
            continue
        if len(digs) >= 5:
            digs = digs[:5]

            medial_scores = [sgn * float(d["tip_world"][0]) for d in digs]
            th_i = max(range(5), key=lambda i: medial_scores[i])
            four_idx = [i for i in range(5) if i != th_i]

            four_tips = np.stack([digs[i]["tip_world"] for i in four_idx], axis=0)
            u_hand = four_tips.mean(axis=0) - hp
            u_hand /= max(float(np.linalg.norm(u_hand)), 1e-6)
            # Compute knuckle-base centroids of all 5 digits and order the 4 fingers along
            # the 1st SVD axis of the 4 knuckle bases (exact radial-to-ulnar knuckle line,
            # immune to palm pronation AND thumb abduction out of the knuckle plane), signed
            # toward the thumb base so index -> middle -> ring -> pinky is strictly monotonic.
            digit_bases: Dict[int, np.ndarray] = {}
            for i_d in range(5):
                sv_d = sub_v_ids[np.asarray(digs[i_d]["sub_verts"], dtype=np.int32)]
                dg_d = dgeo_sub[np.asarray(digs[i_d]["sub_verts"], dtype=np.int32)]
                pts_d = Vw[sv_d]
                bp_d = pts_d[dg_d <= float(dg_d.min()) + 0.016]
                digit_bases[i_d] = bp_d.mean(axis=0) if len(bp_d) >= 2 else pts_d[np.argmin(dg_d)]
            four_bases = np.stack([digit_bases[i] for i in four_idx], axis=0)
            cb = four_bases - four_bases.mean(axis=0, keepdims=True)
            cb_perp = cb - np.outer(cb @ u_hand, u_hand)
            _, _, vt = np.linalg.svd(cb_perp, full_matrices=False)
            u_rad = vt[0]
            th_base_vec = digit_bases[th_i] - four_bases.mean(axis=0)
            if float(np.dot(u_rad, th_base_vec)) < 0.0:
                u_rad = -u_rad
            four_idx.sort(key=lambda i: -float(np.dot(digit_bases[i], u_rad)))
            labeled = {
                "thumb": digs[th_i],
                "index": digs[four_idx[0]],
                "middle": digs[four_idx[1]],
                "ring": digs[four_idx[2]],
                "pinky": digs[four_idx[3]],
            }
        else:
            # Clean 5-finger hand whose gently curled fingers sit close together so 0D
            # persistence merges 2..4 fingers into 1..3 peaks (e.g. npc-470): keep the real
            # topological thumb and partition the distal non-thumb finger fan along its
            # radial spread axis (+Z index -> -Z pinky) into 4 anatomical finger bands!
            medial_scores = [sgn * float(d["tip_world"][0]) for d in digs]
            th_i = max(range(len(digs)), key=lambda i: medial_scores[i])
            th_d = digs[th_i]
            th_sv = set(sub_v_ids[np.asarray(th_d["sub_verts"], dtype=np.int32)].tolist())
            hw_ids_all = np.where(hand_owned_w)[0]
            non_th_mask = np.array([int(wi) not in th_sv for wi in hw_ids_all], dtype=bool)
            non_th_ids = hw_ids_all[non_th_mask]
            non_th_pts = Vw[non_th_ids]
            al_nt = (non_th_pts - hp[None, :]) @ u_fore
            dist_mask = al_nt > max(0.095, float(np.percentile(al_nt, 55)))
            f_ids = non_th_ids[dist_mask]
            f_pts = Vw[f_ids]
            u_hand = f_pts.mean(axis=0) - hp
            u_hand /= max(float(np.linalg.norm(u_hand)), 1e-6)
            cf = f_pts - f_pts.mean(axis=0, keepdims=True)
            cf_perp = cf - np.outer(cf @ u_hand, u_hand)
            _, _, vt = np.linalg.svd(cf_perp, full_matrices=False)
            u_rad = vt[0]
            if u_rad[2] < 0.0:
                u_rad = -u_rad
            rad_vals = f_pts @ u_rad
            r_lo, r_hi = float(np.percentile(rad_vals, 3)), float(np.percentile(rad_vals, 97))
            r_span = max(r_hi - r_lo, 0.04)
            # 4 anatomical radial bands from index (+u_rad) to pinky (-u_rad)
            band_defs = [
                ("index", 0.72, 1.05),
                ("middle", 0.46, 0.72),
                ("ring", 0.22, 0.46),
                ("pinky", -0.05, 0.22),
            ]
            labeled = {"thumb": th_d}
            al_f = (f_pts - hp[None, :]) @ u_hand
            for fn_b, t0, t1 in band_defs:
                in_b = (rad_vals >= r_lo + t0 * r_span) & (rad_vals <= r_lo + t1 * r_span)
                b_idx = np.where(in_b)[0]
                if len(b_idx) < 3:
                    mid_r = r_lo + 0.5 * (t0 + t1) * r_span
                    b_idx = np.argsort(np.abs(rad_vals - mid_r))[:12]
                b_pts = f_pts[b_idx]
                b_al = al_f[b_idx]
                top_k = b_pts[np.argsort(-b_al)[: max(3, min(6, len(b_pts)))]]
                tip_b = top_k.mean(axis=0)
                labeled[fn_b] = {
                    "tip_world": tip_b,
                    "sub_verts": np.array([], dtype=np.int32),
                    "band_wids": f_ids[b_idx],
                }

        for fn, d in labeled.items():
            if len(d.get("sub_verts", ())) > 0:
                sv = sub_v_ids[np.asarray(d["sub_verts"], dtype=np.int32)]
                dg = dgeo_sub[np.asarray(d["sub_verts"], dtype=np.int32)]
                pts = Vw[sv]
                tip_pt = d["tip_world"].copy()
                dg_min = float(dg.min())
                base_pts = pts[dg <= dg_min + 0.016]
                base_c = base_pts.mean(axis=0) if len(base_pts) >= 2 else pts[np.argmin(dg)]
            else:
                sv = np.asarray(d.get("band_wids", []), dtype=np.int32)
                pts = Vw[sv] if len(sv) else hw_pts
                tip_pt = d["tip_world"].copy()
                al_p = (pts - hp[None, :]) @ u_hand
                base_pts = pts[al_p <= float(np.percentile(al_p, 25))]
                base_c = base_pts.mean(axis=0) if len(base_pts) >= 2 else (tip_pt - min_four_len[fn] * u_hand)
            dir_f = tip_pt - base_c
            seg_len = float(np.linalg.norm(dir_f))
            dir_f = (dir_f / seg_len) if seg_len >= 0.02 else u_hand.copy()

            if fn == "thumb":
                p01 = base_c - 0.010 * dir_f
                fracs = (0.40, 0.72)
            else:
                dir_f = 0.75 * dir_f + 0.25 * u_hand
                dir_f /= np.linalg.norm(dir_f)
                full_len = max(seg_len + 0.014, min_four_len[fn])
                p01_raw = tip_pt - full_len * dir_f
                rel_all = hw_pts - p01_raw[None, :]
                s_all = rel_all @ dir_f
                lat_all = np.linalg.norm(rel_all - np.outer(s_all, dir_f), axis=1)
                near_kn = hw_pts[(np.abs(s_all) < 0.014) & (lat_all < 0.020)]
                if len(near_kn) >= 3:
                    c_kn = near_kn.mean(axis=0)
                    p01 = c_kn + float((p01_raw - c_kn) @ dir_f) * dir_f
                else:
                    p01 = p01_raw
                fracs = (0.45, 0.75)

            dir_f = tip_pt - p01
            full_len = float(np.linalg.norm(dir_f))
            dir_f /= max(full_len, 1e-6)

            def _sample_center(frac: float) -> np.ndarray:
                target_s = frac * full_len
                p_est = p01 + target_s * dir_f
                src_pts = pts if fn == "thumb" else hw_pts
                rel_p = src_pts - p_est[None, :]
                sp = rel_p @ dir_f
                lp = np.linalg.norm(rel_p - np.outer(sp, dir_f), axis=1)
                band = src_pts[(np.abs(sp) < 0.012) & (lp < 0.016)]
                if len(band) >= 3:
                    c = band.mean(axis=0)
                    return c + (target_s - float((c - p01) @ dir_f)) * dir_f
                return p_est

            p02 = _sample_center(fracs[0])
            p03 = _sample_center(fracs[1])
            joint_world_pos[f"{fn}_01{sfx}"] = p01
            joint_world_pos[f"{fn}_02{sfx}"] = p02
            joint_world_pos[f"{fn}_03{sfx}"] = p03
            digit_meta[fn] = {
                "sv": set(sv.tolist()) if len(d.get("sub_verts", ())) > 0 else set(),
                "p01": p01,
                "p02": p02,
                "p03": p03,
                "tip": tip_pt,
                "dir": dir_f,
                "s1": float(np.linalg.norm(p02 - p01)),
                "s2": float(np.linalg.norm(p02 - p01) + np.linalg.norm(p03 - p02)),
                "len": full_len,
            }

        for fn in ("thumb", "index", "middle", "ring", "pinky"):
            parent_name = side
            for k in (1, 2, 3):
                bn = f"{fn}_0{k}{sfx}"
                ni = nmd[bn]
                pni = nmd[parent_name]
                W = _world_mats(j)
                p_loc = np.linalg.inv(W[pni]) @ np.append(joint_world_pos[bn], 1.0)
                j["nodes"][ni]["translation"] = [float(x) for x in p_loc[:3]]
                j["nodes"][ni]["rotation"] = [0.0, 0.0, 0.0, 1.0]
                j["nodes"][ni].pop("matrix", None)
                parent_name = bn

        W = _world_mats(j)
        ibm_acc = j["accessors"][skin["inverseBindMatrices"]]
        ibm_bv = j["bufferViews"][ibm_acc["bufferView"]]
        ibm_off = ibm_bv.get("byteOffset", 0) + ibm_acc.get("byteOffset", 0)
        ibms = _read_acc(j, bytes(bb), skin["inverseBindMatrices"]).astype(np.float32).reshape(-1, 4, 4).copy()
        for fn in ("thumb", "index", "middle", "ring", "pinky"):
            for k in (1, 2, 3):
                bn = f"{fn}_0{k}{sfx}"
                ji = jnames.index(bn)
                ni = nmd[bn]
                ibms[ji] = np.linalg.inv(W[ni]).T.astype(np.float32)
        raw_ibm = np.ascontiguousarray(ibms.reshape(-1, 16), dtype=np.float32).tobytes()
        bb[ibm_off : ibm_off + len(raw_ibm)] = raw_ibm

        v_to_digit = {wi: fn for fn, dm in digit_meta.items() for wi in dm["sv"]}
        four_items = [(k, v) for k, v in digit_meta.items() if k != "thumb"]
        counts = {f"{fn}_0{k}{sfx}": 0 for fn in ("thumb", "index", "middle", "ring", "pinky") for k in (1, 2, 3)}
        counts[side] = 0

        # Build welded mesh adjacency on the hand first so proximal finger/webbing ownership
        # follows true mesh topology (multi-source Dijkstra from digit seeds) rather than
        # Euclidean cylinder proximity, preventing adjacent fingers from grabbing each other's edges!
        hand_tris_w = Fw[hand_owned_w[Fw].all(axis=1)]
        h_adj: Dict[int, set] = {}
        for ta, tb, tc in hand_tris_w.tolist():
            h_adj.setdefault(ta, set()).update((tb, tc))
            h_adj.setdefault(tb, set()).update((ta, tc))
            h_adj.setdefault(tc, set()).update((ta, tb))

        import heapq

        prox_digit: Dict[int, str] = dict(v_to_digit)
        pq_d: List[Tuple[float, int, str]] = []
        best_dist_d: Dict[int, float] = {}
        for wi_seed, fn_seed in v_to_digit.items():
            if fn_seed == "thumb":
                continue
            best_dist_d[wi_seed] = 0.0
            heapq.heappush(pq_d, (0.0, wi_seed, fn_seed))
        # Also seed thumb + all 4 fingers' phalanx cores when strictly nearest to that digit's
        # fitted bone axis (covers both persistence-detected 5-digit hands and donor-aligned
        # fallback hands where sv is empty!).
        hand_w_arr = np.where(hand_owned_w)[0]
        all_digit_items = list(digit_meta.items())
        for fn_p, dm_p in all_digit_items:
            p01_p = dm_p["p01"]
            dir_p = dm_p["dir"]
            s1_p, s2_p, ln_p = dm_p["s1"], dm_p["s2"], dm_p["len"]
            seg_specs = [
                (-0.002, s1_p + 0.002, 0.5 * (dm_p["p01"] + dm_p["p02"])),
                (s1_p - 0.002, s2_p + 0.004, 0.5 * (dm_p["p02"] + dm_p["p03"])),
            ]
            if not dm_p["sv"]:
                seg_specs.append((s2_p - 0.002, ln_p + 0.012, 0.5 * (dm_p["p03"] + dm_p["tip"])))
            for s_lo, s_hi, seg_mid in seg_specs:
                cands_p = []
                for wi_c in hand_w_arr.tolist():
                    rel_c = Vw[wi_c] - p01_p
                    s_c = float(np.dot(rel_c, dir_p))
                    if not (s_lo <= s_c <= s_hi):
                        continue
                    lat_c = float(np.linalg.norm(rel_c - s_c * dir_p))
                    if lat_c > (0.022 if fn_p == "thumb" else 0.016):
                        continue
                    closer_other = False
                    for fn_o, dm_o in all_digit_items:
                        if fn_o == fn_p:
                            continue
                        rel_o = Vw[wi_c] - dm_o["p01"]
                        s_o = float(np.dot(rel_o, dm_o["dir"]))
                        if -0.010 <= s_o <= dm_o["len"] + 0.012:
                            lat_o = float(np.linalg.norm(rel_o - s_o * dm_o["dir"]))
                            if lat_o < lat_c:
                                closer_other = True
                                break
                    if not closer_other:
                        cands_p.append((float(np.linalg.norm(Vw[wi_c] - seg_mid)), wi_c))
                cands_p.sort(key=lambda kv: kv[0])
                for _, wi_s in cands_p[:8]:
                    best_dist_d[wi_s] = 0.0
                    prox_digit[wi_s] = fn_p
                    if fn_p != "thumb" or not dm_p["sv"]:
                        heapq.heappush(pq_d, (0.0, wi_s, fn_p))
        max_dijk = 0.14 if not v_to_digit else 0.065
        while pq_d:
            dd, cur_w, cur_fn = heapq.heappop(pq_d)
            if dd > best_dist_d.get(cur_w, 1e9) + 1e-9:
                continue
            dm_c = digit_meta[cur_fn]
            for nb in h_adj.get(cur_w, ()):
                if nb in v_to_digit:
                    continue
                s_nb = float(np.dot(Vw[nb] - dm_c["p01"], dm_c["dir"]))
                if s_nb < -0.014:
                    continue
                nd = dd + float(np.linalg.norm(Vw[nb] - Vw[cur_w]))
                if nd < max_dijk and nd < best_dist_d.get(nb, 1e9):
                    best_dist_d[nb] = nd
                    prox_digit[nb] = cur_fn
                    heapq.heappush(pq_d, (nd, nb, cur_fn))

        w_new_j: Dict[int, List[int]] = {}
        w_new_w: Dict[int, List[float]] = {}
        for wi in np.where(hand_owned_w)[0].tolist():
            pt = Vw[wi]
            fn = prox_digit.get(wi)
            if fn is None:
                is_distal = float(np.dot(pt - hp, u_fore)) > 0.065
                best_fn, best_d = None, (0.08 if is_distal else 0.022)
                for cand_fn, dm in all_digit_items:
                    rel = pt - dm["p01"]
                    s = float(np.dot(rel, dm["dir"]))
                    s_clamp = float(np.clip(s, 0.0, dm["len"]))
                    d_seg = float(np.linalg.norm(rel - s_clamp * dm["dir"]))
                    if (is_distal or (-0.010 <= s <= dm["len"] + 0.012)) and d_seg < best_d:
                        best_d = d_seg
                        best_fn = cand_fn
                fn = best_fn

            if fn is None:
                w_new_j[wi] = [hand_ji, 0, 0, 0]
                w_new_w[wi] = [1.0, 0.0, 0.0, 0.0]
                counts[side] += 1
                continue

            dm = digit_meta[fn]
            s = float(np.dot(pt - dm["p01"], dm["dir"]))
            s1, s2 = dm["s1"], dm["s2"]
            h = 0.010
            u1 = _sm(-0.016, 0.016, s)
            u2 = _sm(s1 - h, s1 + h, s)
            u3 = _sm(s2 - h, s2 + h, s)
            wh = 1.0 - u1
            w1 = u1 * (1.0 - u2)
            w2 = u1 * u2 * (1.0 - u3)
            w3 = u1 * u2 * u3
            j1 = jnames.index(f"{fn}_01{sfx}")
            j2 = jnames.index(f"{fn}_02{sfx}")
            j3 = jnames.index(f"{fn}_03{sfx}")
            pairs = sorted([(hand_ji, wh), (j1, w1), (j2, w2), (j3, w3)], key=lambda kv: -kv[1])
            tot = sum(w for _, w in pairs) or 1.0
            w_new_j[wi] = [ji for ji, _ in pairs]
            w_new_w[wi] = [w / tot for _, w in pairs]
            counts[jnames[pairs[0][0]]] += 1

        # Smooth inter-digit webbing borders (1-ring) AND any sharp knuckle step (hand_r <-> f_01
        # where hand weight jumps > 0.30 across a single edge) while keeping bone_core_pins +
        # distal fingertip cores intact so curl enclosure stays >= 300 deg and edges stay <= 2.5x!
        cross_digit_border = set()
        for wi, nbs in h_adj.items():
            d_wi = prox_digit.get(wi)
            for nb in nbs:
                d_nb = prox_digit.get(nb)
                if d_wi is not None and d_nb is not None and d_wi != d_nb:
                    cross_digit_border.add(wi)
                    break
        cross_1ring = set(cross_digit_border)
        for wi in cross_digit_border:
            cross_1ring.update(h_adj.get(wi, ()))
        knuckle_step = set()
        for wi, nbs in h_adj.items():
            if wi not in w_new_j:
                continue
            wh_wi = sum(wv for ji, wv in zip(w_new_j[wi], w_new_w[wi]) if ji == hand_ji)
            for nb in nbs:
                if nb not in w_new_j:
                    continue
                wh_nb = sum(wv for ji, wv in zip(w_new_j[nb], w_new_w[nb]) if ji == hand_ji)
                if abs(wh_wi - wh_nb) > 0.30:
                    knuckle_step.add(wi)
                    break
        bone_core_pins = set()
        for fn_c, dm_c in digit_meta.items():
            mids_c = [
                0.5 * (dm_c["p01"] + dm_c["p02"]),
                0.5 * (dm_c["p02"] + dm_c["p03"]),
                0.5 * (dm_c["p03"] + dm_c["tip"]),
            ]
            for k_c, mp_c in enumerate(mids_c, start=1):
                ji_c = jnames.index(f"{fn_c}_0{k_c}{sfx}")
                cands_c = [wi for wi in w_new_j if w_new_j[wi][0] == ji_c]
                if cands_c:
                    interior_c = [wi for wi in cands_c if wi not in cross_1ring and wi not in knuckle_step]
                    pool_c = interior_c if len(interior_c) >= 3 else cands_c
                    pool_c.sort(key=lambda wi: float(np.linalg.norm(Vw[wi] - mp_c)))
                    bone_core_pins.update(pool_c[:3])
        smooth_set = cross_1ring | knuckle_step
        pinned_w = bone_core_pins | {
            wi for wi in w_new_j
            if wi not in smooth_set and w_new_j[wi][0] != hand_ji and w_new_w[wi][0] >= 0.75
        }
        for _ in range(5):
            nxt_j, nxt_w = {}, {}
            for wi in w_new_j:
                if wi in pinned_w or wi not in h_adj:
                    nxt_j[wi], nxt_w[wi] = w_new_j[wi], w_new_w[wi]
                    continue
                acc_w: Dict[int, float] = {}
                for ji_k, wv_k in zip(w_new_j[wi], w_new_w[wi]):
                    if wv_k > 0:
                        acc_w[ji_k] = acc_w.get(ji_k, 0.0) + 0.60 * wv_k
                nbs = [nb for nb in h_adj[wi] if nb in w_new_j]
                if nbs:
                    share = 0.40 / len(nbs)
                    for nb in nbs:
                        for ji_k, wv_k in zip(w_new_j[nb], w_new_w[nb]):
                            if wv_k > 0:
                                acc_w[ji_k] = acc_w.get(ji_k, 0.0) + share * wv_k
                top4 = sorted(acc_w.items(), key=lambda kv: -kv[1])[:4]
                while len(top4) < 4:
                    top4.append((hand_ji, 0.0))
                tot4 = sum(w for _, w in top4) or 1.0
                nxt_j[wi] = [ji for ji, _ in top4]
                nxt_w[wi] = [w / tot4 for _, w in top4]
            w_new_j, w_new_w = nxt_j, nxt_w

        # Recompute lead counts after smoothing
        counts = {k_c: 0 for k_c in counts}
        for wi in w_new_j:
            counts[jnames[w_new_j[wi][0]]] += 1

        # Strip stale MPFB2-frame finger rotation/translation/scale channels on refitted finger bones
        # from ALL embedded clips! Because refitted finger bones now use updated rest translations and
        # identity local rest frame aligned to the painted Meshy mesh, applying old MPFB2 authored
        # finger quaternions OR stale pre-refit translations (e.g. in Concept-Pose) twists thumbs
        # inside-out and implodes/folds the palm into inverted triangles.
        refit_nis = {
            nmd[f"{fn}_0{k}{sfx}"]
            for fn in ("thumb", "index", "middle", "ring", "pinky")
            for k in (1, 2, 3)
            if f"{fn}_0{k}{sfx}" in nmd
        }
        for anim in j.get("animations", []):
            anim["channels"] = [
                ch for ch in anim.get("channels", [])
                if not (
                    ch.get("target", {}).get("path") in ("rotation", "translation", "scale")
                    and ch.get("target", {}).get("node") in refit_nis
                )
            ]

        for vi in np.where(is_side_v)[0].tolist():
            wi = int(inv[vi])
            if wi in w_new_j:
                # Preserve any non-hand (forearm / twist) weight fraction verbatim so flared
                # wrist bracers never develop a hard weight cliff across the wrist crease!
                acc_v: Dict[int, float] = {}
                w_keep_hand = 0.0
                for k_v in range(4):
                    jk = int(J0[vi, k_v])
                    wk = float(W0[vi, k_v])
                    if wk <= 1e-6:
                        continue
                    if jk in side_jis:
                        w_keep_hand += wk
                    else:
                        acc_v[jk] = acc_v.get(jk, 0.0) + wk
                if w_keep_hand > 0.0:
                    for jk, wk in zip(w_new_j[wi], w_new_w[wi]):
                        if wk > 1e-6:
                            acc_v[int(jk)] = acc_v.get(int(jk), 0.0) + w_keep_hand * float(wk)
                top4_v = sorted(acc_v.items(), key=lambda kv: -kv[1])[:4]
                while len(top4_v) < 4:
                    top4_v.append((hand_ji, 0.0))
                tot_v = sum(w for _, w in top4_v) or 1.0
                J0[vi] = [ji for ji, _ in top4_v]
                W0[vi] = [w / tot_v for _, w in top4_v]
        summary[side] = {"skinned": True, "digits": 5, "lead_counts": counts}

    j_acc = j["accessors"][prim0["attributes"]["JOINTS_0"]]
    j_bv = j["bufferViews"][j_acc["bufferView"]]
    j_off = j_bv.get("byteOffset", 0) + j_acc.get("byteOffset", 0)
    bb[j_off : j_off + len(J0.tobytes())] = np.ascontiguousarray(J0).tobytes()

    w_acc = j["accessors"][prim0["attributes"]["WEIGHTS_0"]]
    w_bv = j["bufferViews"][w_acc["bufferView"]]
    w_off = w_bv.get("byteOffset", 0) + w_acc.get("byteOffset", 0)
    if w_is_u8:
        q = np.floor(W0 * 255.0 + 0.5).astype(np.int32)
        diff = 255 - q.sum(axis=1)
        q[:, 0] += diff
        W_out = np.clip(q, 0, 255).astype(np.uint8)
    else:
        W_out = W0.astype(np.float32)
    bb[w_off : w_off + len(W_out.tobytes())] = np.ascontiguousarray(W_out).tobytes()

    _write_glb(out_path, j, bytes(bb))
    return {"glb": str(out_path), "hands": summary}


def check_raised_arms_torso_solid(
    glb_path: Path,
    *,
    max_hole_px: int = 8,
    max_torso_open_edges: int = 4,
    out_sheet_path: Optional[Path] = None,
) -> dict:
    """Adversarial raised-arm & forward-arm torso solidity gate (`#12345`).

    Poses a rigged Parahuman/Mixamo body GLB with BOTH arms raised overhead (+120 deg) and
    extended forward (+85 deg), renders torso+armpit silhouettes from right-side, left-side,
    front, and back, and FAILS if:
      1. Any enclosed background hole (`>= max_hole_px` pixels) shows straight through the torso
         in any posed view (catches uncapped armpit slits like `npc-466` v1!), OR
      2. The armpit/lateral-torso zone (`|x| in [0.08, 0.28]`, `y in [1.05, 1.55]`) has
         `> max_torso_open_edges` open welded boundary edges.
    """
    from collections import deque
    from scipy.spatial.transform import Rotation

    glb_path = Path(glb_path)
    gltf, blob = _read_glb(glb_path)
    prim0 = gltf["meshes"][0]["primitives"][0]
    V = _read_acc(gltf, blob, prim0["attributes"]["POSITION"]).astype(np.float64)
    F = _read_acc(gltf, blob, prim0["indices"]).reshape(-1, 3).astype(np.int64)

    # 1. Check open welded boundary edges in lateral torso / armpit band
    Vw, Fw, _ = _weld_mesh_positions(V, F, decimals=3)
    ec: Dict[Tuple[int, int], int] = {}
    for a, bi, c in Fw.tolist():
        if a == bi or bi == c or c == a:
            continue
        for e0, e1 in ((a, bi), (bi, c), (c, a)):
            ek = (e0, e1) if e0 < e1 else (e1, e0)
            ec[ek] = ec.get(ek, 0) + 1
    open_e = [ek for ek, cnt in ec.items() if cnt == 1]
    armpit_open_edges = 0
    if open_e:
        mids = np.array([0.5 * (Vw[a] + Vw[bi]) for a, bi in open_e], dtype=np.float64)
        h_all = float(V[:, 1].max() - V[:, 1].min())
        y0 = float(V[:, 1].min())
        # Relative armpit / lateral-torso band: 56%..81% of body height (below hood/neck collar), lateral |x| >= 0.08m
        in_armpit = (
            (np.abs(mids[:, 0]) >= 0.08)
            & (np.abs(mids[:, 0]) <= 0.30)
            & (mids[:, 1] >= y0 + 0.56 * h_all)
            & (mids[:, 1] <= y0 + 0.81 * h_all)
        )
        armpit_open_edges = int(in_armpit.sum())

    if not gltf.get("skins") or "JOINTS_0" not in prim0["attributes"]:
        # Unrigged mesh (e.g. raw Meshy 02-meshy/model.glb): check raw watertightness in torso/armpit band
        passed_raw = armpit_open_edges <= max_torso_open_edges
        return {
            "glb": str(glb_path),
            "rigged": False,
            "passed": passed_raw,
            "armpit_open_edges": armpit_open_edges,
            "max_enclosed_hole_px": 0,
            "views": {},
        }

    skin = gltf["skins"][0]
    joints = skin["joints"]
    nodes = gltf["nodes"]
    n_nodes = len(nodes)
    jnames = [nodes[ni].get("name", "") for ni in joints]
    nmd = {nd.get("name", ""): i for i, nd in enumerate(nodes)}
    parent = [-1] * n_nodes
    for pi, nd in enumerate(nodes):
        for ch in nd.get("children", []):
            parent[ch] = pi

    ibms = _read_acc(gltf, blob, skin["inverseBindMatrices"]).astype(np.float64).reshape(-1, 4, 4).transpose(0, 2, 1)
    JJ = _read_acc(gltf, blob, prim0["attributes"]["JOINTS_0"]).astype(np.int64)
    WW = _read_acc(gltf, blob, prim0["attributes"]["WEIGHTS_0"])
    WW = (WW.astype(np.float64) / 255.0) if WW.dtype == np.uint8 else WW.astype(np.float64)
    ws = WW.sum(axis=1, keepdims=True)
    WW = np.where(ws > 1e-8, WW / np.maximum(ws, 1e-8), WW)

    worlds_rest, _ = _compute_world_matrices(gltf)

    def _pose_with_world_deltas(world_delta_by_name: Dict[str, np.ndarray]) -> np.ndarray:
        """Apply world-space delta rotations to named shoulder/upperarm bones and return LBS-skinned V."""
        W_out: List[Optional[np.ndarray]] = [None] * n_nodes

        def _loc(i: int) -> np.ndarray:
            nd = nodes[i]
            if "matrix" in nd:
                return np.array(nd["matrix"], np.float64).reshape(4, 4).T
            M = np.eye(4, dtype=np.float64)
            tr = np.asarray(nd.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
            rq = np.asarray(nd.get("rotation", [0.0, 0.0, 0.0, 1.0]), dtype=np.float64)
            sc = np.asarray(nd.get("scale", [1.0, 1.0, 1.0]), dtype=np.float64)
            M[:3, :3] = Rotation.from_quat(rq).as_matrix() * sc[None, :]
            M[:3, 3] = tr
            return M

        def _gw(i: int) -> np.ndarray:
            if W_out[i] is not None:
                return W_out[i]
            M_l = _loc(i)
            M_w = (_gw(parent[i]) @ M_l) if parent[i] >= 0 else M_l
            nm = nodes[i].get("name", "")
            if nm in world_delta_by_name:
                # Rotate around joint world pivot by world_delta_by_name[nm]
                Rd = world_delta_by_name[nm]
                M_rot = M_w.copy()
                M_rot[:3, :3] = Rd @ M_w[:3, :3]
                M_w = M_rot
            W_out[i] = M_w
            return M_w

        for i in range(n_nodes):
            _gw(i)
        M_skin = np.stack([W_out[ni] @ ibms[ji] for ji, ni in enumerate(joints)], axis=0)
        V_p = np.zeros_like(V)
        for k in range(4):
            wk = WW[:, k : k + 1]
            if not np.any(wk > 1e-6):
                continue
            M = M_skin[JJ[:, k]]
            V_p += wk * (np.einsum("nij,nj->ni", M[:, :3, :3], V) + M[:, :3, 3])
        return V_p

    # Support both Parahuman (`upperarm_r/l`) and Mixamo (`RightArm/LeftArm`) bone names
    ua_r = next((n for n in ("upperarm_r", "RightArm", "mixamorig:RightArm") if n in nmd), None)
    ua_l = next((n for n in ("upperarm_l", "LeftArm", "mixamorig:LeftArm") if n in nmd), None)
    poses: Dict[str, Dict[str, np.ndarray]] = {"arms_raised": {}, "arms_forward": {}}
    if ua_r:
        # Right arm sits along (-X, -Y): rotating around +Z by -120 deg lifts it overhead;
        # rotating around +X by -85 deg extends it straight forward (+Z) without crossing the belly!
        poses["arms_raised"][ua_r] = Rotation.from_euler("z", -120.0, degrees=True).as_matrix()
        poses["arms_forward"][ua_r] = Rotation.from_euler("x", -85.0, degrees=True).as_matrix()
    if ua_l:
        poses["arms_raised"][ua_l] = Rotation.from_euler("z", +120.0, degrees=True).as_matrix()
        poses["arms_forward"][ua_l] = Rotation.from_euler("x", -85.0, degrees=True).as_matrix()

    # Torso bounding center for orthographic close-up silhouette check
    y_min_v, y_max_v = float(V[:, 1].min()), float(V[:, 1].max())
    h_v = max(y_max_v - y_min_v, 0.5)
    y_ctr = y_min_v + 0.72 * h_v
    half_m = 0.36 * h_v
    size = 240

    def _raster_sil_and_holes(V_p: np.ndarray, view: str) -> Tuple[np.ndarray, int, np.ndarray]:
        rel = V_p - np.array([0.0, y_ctr, 0.0])[None, :]
        if view == "r_side":
            px, py, pz = rel[:, 2], rel[:, 1], -rel[:, 0]
        elif view == "l_side":
            px, py, pz = -rel[:, 2], rel[:, 1], rel[:, 0]
        elif view == "front":
            px, py, pz = rel[:, 0], rel[:, 1], rel[:, 2]
        else:  # back
            px, py, pz = -rel[:, 0], rel[:, 1], -rel[:, 2]

        sx = (px / (2.0 * half_m) + 0.5) * (size - 1)
        sy = (0.5 - py / (2.0 * half_m)) * (size - 1)
        cov = np.zeros((size, size), dtype=bool)
        zbuf = np.full((size, size), -1e9, dtype=np.float64)
        img = np.full((size, size, 3), 34, dtype=np.uint8)

        fx, fy = sx[F], sy[F]
        vis = (fx.max(axis=1) >= 0) & (fx.min(axis=1) < size) & (fy.max(axis=1) >= 0) & (fy.min(axis=1) < size)
        for ti in np.where(vis)[0]:
            i0, i1, i2 = F[ti]
            x0, y0, z0 = sx[i0], sy[i0], pz[i0]
            x1, y1, z1 = sx[i1], sy[i1], pz[i1]
            x2, y2, z2 = sx[i2], sy[i2], pz[i2]
            mnx, mxx = max(0, int(math.floor(min(x0, x1, x2)))), min(size - 1, int(math.ceil(max(x0, x1, x2))))
            mny, mxy = max(0, int(math.floor(min(y0, y1, y2)))), min(size - 1, int(math.ceil(max(y0, y1, y2))))
            if mnx > mxx or mny > mxy:
                continue
            den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
            if abs(den) < 1e-8:
                continue
            xs = np.arange(mnx, mxx + 1)[None, :]
            ys = np.arange(mny, mxy + 1)[:, None]
            w0 = ((y1 - y2) * (xs - x2) + (x2 - x1) * (ys - y2)) / den
            w1 = ((y2 - y0) * (xs - x2) + (x0 - x2) * (ys - y2)) / den
            w2 = 1.0 - w0 - w1
            ins = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
            if not ins.any():
                continue
            cov[mny : mxy + 1, mnx : mxx + 1] |= ins
            zz = w0 * z0 + w1 * z1 + w2 * z2
            sz = zbuf[mny : mxy + 1, mnx : mxx + 1]
            hit = ins & (zz > sz)
            if hit.any():
                sz[hit] = zz[hit]
                fn = np.cross(V_p[i1] - V_p[i0], V_p[i2] - V_p[i0])
                fn /= max(float(np.linalg.norm(fn)), 1e-8)
                sh = int(np.clip(215.0 * (0.45 + 0.55 * abs(float(np.dot(fn, [0.25, 0.35, 0.90])))), 0, 255))
                img[mny : mxy + 1, mnx : mxx + 1][hit] = sh

        # 4-connected flood fill from image border on ~cov to find strictly enclosed background holes!
        ext = np.zeros((size, size), dtype=bool)
        q = deque()
        for x in range(size):
            if not cov[0, x]:
                ext[0, x] = True; q.append((0, x))
            if not cov[size - 1, x]:
                ext[size - 1, x] = True; q.append((size - 1, x))
        for y in range(size):
            if not cov[y, 0] and not ext[y, 0]:
                ext[y, 0] = True; q.append((y, 0))
            if not cov[y, size - 1] and not ext[y, size - 1]:
                ext[y, size - 1] = True; q.append((y, size - 1))
        while q:
            cy_i, cx_i = q.popleft()
            for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                ny, nx = cy_i + dy, cx_i + dx
                if 0 <= ny < size and 0 <= nx < size and not ext[ny, nx] and not cov[ny, nx]:
                    ext[ny, nx] = True
                    q.append((ny, nx))
        holes = (~cov) & (~ext)
        # Only count holes inside the central torso/armpit vertical band (ignore tiny gaps between raised arms/head)
        y_lo_px = int((0.5 - (y_min_v + 0.86 * h_v - y_ctr) / (2.0 * half_m)) * (size - 1))
        y_hi_px = int((0.5 - (y_min_v + 0.54 * h_v - y_ctr) / (2.0 * half_m)) * (size - 1))
        torso_holes = np.zeros_like(holes)
        torso_holes[max(0, y_lo_px) : min(size, y_hi_px), :] = holes[max(0, y_lo_px) : min(size, y_hi_px), :]
        hole_px = int(torso_holes.sum())
        if hole_px > 0:
            img[torso_holes] = [255, 40, 220]
        return img, hole_px, torso_holes

    view_reports: Dict[str, int] = {}
    max_hole = 0
    panels = []
    for pname, deltas in poses.items():
        V_p = _pose_with_world_deltas(deltas)
        for vw in ("r_side", "l_side", "front", "back"):
            im, hpx, _ = _raster_sil_and_holes(V_p, vw)
            key = f"{pname}:{vw}"
            view_reports[key] = hpx
            max_hole = max(max_hole, hpx)
            panels.append((key, im, hpx))

    # 2. Check for atlas-spanning garbage-UV triangles (e.g. closing caps sharing vertices across UV seams!)
    bad_uv_tris = 0
    max_uv_edge = 0.0
    if "TEXCOORD_0" in prim0["attributes"]:
        UV_p0 = _read_acc(gltf, blob, prim0["attributes"]["TEXCOORD_0"]).astype(np.float64)
        ue = np.maximum(
            np.maximum(
                np.linalg.norm(UV_p0[F[:, 1]] - UV_p0[F[:, 0]], axis=1),
                np.linalg.norm(UV_p0[F[:, 2]] - UV_p0[F[:, 1]], axis=1),
            ),
            np.linalg.norm(UV_p0[F[:, 0]] - UV_p0[F[:, 2]], axis=1),
        )
        max_uv_edge = float(ue.max()) if len(ue) else 0.0
        bad_uv_tris = int((ue > 0.25).sum())

    # 3. Check for arm/sleeve detached splinter vertices across embedded clips (catches vertices left
    #    behind on torso/upperarm when an arm/bracer moves, e.g. hand_r<->upperarm_twist 16-23cm spikes!)
    arm_splinter_edges = 0
    max_arm_splinter_cm = 0.0
    worst_splinter_clip = ""
    if gltf.get("animations"):
        hand_set = {i for i, n in enumerate(jnames) if n in ("hand_r", "hand_l") or any(n.startswith(p) for p in ("thumb_", "index_", "middle_", "ring_", "pinky_"))}
        upper_arm_set = {i for i, n in enumerate(jnames) if n.startswith("upperarm_")}
        lower_arm_set = {i for i, n in enumerate(jnames) if n.startswith("lowerarm_")}
        torso_set = {i for i, n in enumerate(jnames) if n.startswith("spine_") or n in ("pelvis", "clavicle_r", "clavicle_l")}
        ep_all = np.vstack([F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 0]]])
        el_bind = np.linalg.norm(V[ep_all[:, 0]] - V[ep_all[:, 1]], axis=1)
        j0_a = JJ[ep_all[:, 0], 0]
        j0_b = JJ[ep_all[:, 1], 0]
        # Flag edges connecting non-adjacent limb segments (hand<->upperarm, hand<->torso, lowerarm<->torso)
        non_adj = (
            (np.isin(j0_a, list(hand_set)) & np.isin(j0_b, list(upper_arm_set | torso_set)))
            | (np.isin(j0_b, list(hand_set)) & np.isin(j0_a, list(upper_arm_set | torso_set)))
            | (np.isin(j0_a, list(lower_arm_set)) & np.isin(j0_b, list(torso_set)))
            | (np.isin(j0_b, list(lower_arm_set)) & np.isin(j0_a, list(torso_set)))
        ) & (el_bind >= 0.0025)
        if np.any(non_adj):
            ep_sp = ep_all[non_adj]
            el_sp_b = el_bind[non_adj]
            sp_anims = [
                a for a in gltf["animations"]
                if a.get("name") in ("Standing-Idle", "combat-idle", "attack-sword", "attack-melee")
            ] or gltf["animations"][:3]
            for anim_s in sp_anims:
                t_tr_s, r_tr_s = {}, {}
                tmax_s = 0.0
                for ch_s in anim_s.get("channels", []):
                    tgt_s = ch_s.get("target", {})
                    if "node" not in tgt_s:
                        continue
                    ni_s = tgt_s["node"]
                    smp_s = anim_s["samplers"][ch_s["sampler"]]
                    ts_s = _read_acc(gltf, blob, smp_s["input"]).astype(np.float64).reshape(-1)
                    vs_s = _read_acc(gltf, blob, smp_s["output"]).astype(np.float64)
                    if len(ts_s):
                        tmax_s = max(tmax_s, float(ts_s[-1]))
                    if tgt_s.get("path") == "translation":
                        t_tr_s[ni_s] = (ts_s, vs_s)
                    elif tgt_s.get("path") == "rotation":
                        r_tr_s[ni_s] = (ts_s, vs_s)
                t_ev = 0.35 * tmax_s
                loc_s = []
                for ni_s, nd_s in enumerate(nodes):
                    if "matrix" in nd_s and ni_s not in t_tr_s and ni_s not in r_tr_s:
                        loc_s.append(np.array(nd_s["matrix"], np.float64).reshape(4, 4).T)
                        continue
                    tr_s = np.asarray(nd_s.get("translation", [0.0, 0.0, 0.0]), np.float64)
                    rq_s = np.asarray(nd_s.get("rotation", [0.0, 0.0, 0.0, 1.0]), np.float64)
                    sc_s = np.asarray(nd_s.get("scale", [1.0, 1.0, 1.0]), np.float64)
                    if ni_s in t_tr_s:
                        ts_s, vs_s = t_tr_s[ni_s]
                        ii_s = max(0, min(int(np.searchsorted(ts_s, t_ev)) - 1, len(ts_s) - 2)) if len(ts_s) > 1 else 0
                        aa_s = (t_ev - ts_s[ii_s]) / max(ts_s[ii_s + 1] - ts_s[ii_s], 1e-9) if len(ts_s) > 1 else 0.0
                        tr_s = (1.0 - aa_s) * vs_s[ii_s] + aa_s * vs_s[min(ii_s + 1, len(ts_s) - 1)]
                    if ni_s in r_tr_s:
                        ts_s, vs_s = r_tr_s[ni_s]
                        ii_s = max(0, min(int(np.searchsorted(ts_s, t_ev)) - 1, len(ts_s) - 2)) if len(ts_s) > 1 else 0
                        aa_s = (t_ev - ts_s[ii_s]) / max(ts_s[ii_s + 1] - ts_s[ii_s], 1e-9) if len(ts_s) > 1 else 0.0
                        q0_s, q1_s = vs_s[ii_s], vs_s[min(ii_s + 1, len(ts_s) - 1)]
                        if np.dot(q0_s, q1_s) < 0:
                            q1_s = -q1_s
                        rq_s = (1.0 - aa_s) * q0_s + aa_s * q1_s
                    rq_s /= max(float(np.linalg.norm(rq_s)), 1e-9)
                    Ms_l = np.eye(4)
                    Ms_l[:3, :3] = Rotation.from_quat(rq_s).as_matrix() * sc_s[None, :]
                    Ms_l[:3, 3] = tr_s
                    loc_s.append(Ms_l)
                Ws = [None] * n_nodes
                def _gws(idx_n: int):
                    if Ws[idx_n] is None:
                        Ws[idx_n] = _gws(parent[idx_n]) @ loc_s[idx_n] if parent[idx_n] >= 0 else loc_s[idx_n]
                    return Ws[idx_n]
                for idx_n in range(n_nodes):
                    _gws(idx_n)
                M_sk = np.stack([Ws[ni_j] @ ibms[ji_j] for ji_j, ni_j in enumerate(joints)], axis=0)
                u_vs = np.unique(ep_sp.reshape(-1))
                u_map = np.full(len(V), -1, dtype=np.int64)
                u_map[u_vs] = np.arange(len(u_vs))
                vp_u = np.zeros((len(u_vs), 3), dtype=np.float64)
                vu = V[u_vs]; ju = JJ[u_vs]; wu = WW[u_vs]
                for kk in range(4):
                    wkk = wu[:, kk : kk + 1]
                    if not np.any(wkk > 1e-6):
                        continue
                    Mkk = M_sk[ju[:, kk]]
                    vp_u += wkk * (np.einsum("nij,nj->ni", Mkk[:, :3, :3], vu) + Mkk[:, :3, 3])
                el_sp_p = np.linalg.norm(vp_u[u_map[ep_sp[:, 0]]] - vp_u[u_map[ep_sp[:, 1]]], axis=1)
                rat_sp = el_sp_p / el_sp_b
                bad_sp = (rat_sp > 4.0) & (el_sp_p >= 0.06)
                cnt_sp = int(bad_sp.sum())
                if cnt_sp > arm_splinter_edges:
                    arm_splinter_edges = cnt_sp
                    worst_splinter_clip = anim_s.get("name", "")
                if len(el_sp_p):
                    max_arm_splinter_cm = max(max_arm_splinter_cm, float(el_sp_p.max() * 100.0))

    passed = (
        (max_hole < max_hole_px)
        and (armpit_open_edges <= max_torso_open_edges)
        and (bad_uv_tris == 0)
        and (arm_splinter_edges == 0)
    )

    if out_sheet_path is not None:
        from PIL import Image, ImageDraw

        sheet = Image.new("RGB", (size * 4, (size + 24) * 2), (22, 24, 28))
        draw = ImageDraw.Draw(sheet)
        for idx_p, (lbl, im_arr, hpx) in enumerate(panels):
            col_i, row_i = idx_p % 4, idx_p // 4
            ox, oy = col_i * size, row_i * (size + 24)
            sheet.paste(Image.fromarray(im_arr), (ox, oy + 24))
            c = (120, 240, 140) if hpx < max_hole_px else (255, 90, 90)
            draw.text((ox + 6, oy + 5), f"{lbl}: hole={hpx}px", fill=c)
        Path(out_sheet_path).parent.mkdir(parents=True, exist_ok=True)
        sheet.save(out_sheet_path)

    return {
        "glb": str(glb_path),
        "rigged": True,
        "passed": passed,
        "armpit_open_edges": armpit_open_edges,
        "max_enclosed_hole_px": max_hole,
        "bad_uv_tris": bad_uv_tris,
        "max_uv_edge": round(max_uv_edge, 4),
        "arm_splinter_edges": arm_splinter_edges,
        "max_arm_splinter_cm": round(max_arm_splinter_cm, 2),
        "worst_splinter_clip": worst_splinter_clip,
        "views": view_reports,
    }


if __name__ == "__main__":
    import argparse
    import sys

    ap = argparse.ArgumentParser(description="Hybrid post-processing & quality gates.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p_chk = sub.add_parser("check-hands", help="Run automated 5-finger hand gate on a Meshy or rigged GLB.")
    p_chk.add_argument("glb", type=Path)
    p_chk.add_argument("--max-digits", type=int, default=5)
    p_chk.add_argument("--out-sheet", type=Path, default=None)
    p_sf = sub.add_parser("skin-fingers", help="Fit & LBS-skin the 15 Parahuman finger bones onto painted 5-finger hands.")
    p_sf.add_argument("glb", type=Path)
    p_sf.add_argument("--out", type=Path, default=None)
    p_tr = sub.add_parser("check-torso", help="Pose arms raised & forward and fail if background shows through torso/armpits.")
    p_tr.add_argument("glb", type=Path)
    p_tr.add_argument("--out-sheet", type=Path, default=None)
    args = ap.parse_args()
    if args.cmd == "check-hands":
        res = check_mesh_hands(args.glb, max_digits=args.max_digits, out_sheet_path=args.out_sheet)
        print(json.dumps(res, indent=2))
        sys.exit(0 if res["passed"] else 2)
    if args.cmd == "skin-fingers":
        res = fit_and_skin_parahuman_fingers(args.glb, out_glb_path=args.out)
        print(json.dumps(res, indent=2))
    if args.cmd == "check-torso":
        res = check_raised_arms_torso_solid(args.glb, out_sheet_path=args.out_sheet)
        print(json.dumps(res, indent=2))
        sys.exit(0 if res["passed"] else 2)

