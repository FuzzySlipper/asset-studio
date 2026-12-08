"""Non-destructive, replayable texture edit stack (`orbit/vdtm/texture_edits.json`) and view-space editing kernel.

Every manual fix (local smooth, harmonic erase, wet-tissue feature decal, view-space re-projection,
or local color grade) is recorded as a declarative op in `orbit/vdtm/texture_edits.json` with its
referenced masks/decals copied under `orbit/vdtm/edits/`. Re-running `uv_texture_bake.py` after a
`proxy-fit` or re-bake automatically replays all enabled ops in order.

CLI subcommands (invoked directly or via `studio texture ...`):
  - `render-view`:  Render calibrated ortho view PNG + `.cam.json` from textured GLB
  - `project-view`: Project an edited 2D view-space image back into UV + record `view_project` op
  - `stamp-decal`:  Drape an RGBA decal onto a canonical Parahuman 3D anchor + record `decal` op
  - `smooth`:       Locally smooth inside a UV/review mask (Blue=smooth, Green=protect) + record `smooth` op
  - `erase`:        Harmonically erase inside a UV mask + record `erase` op
  - `apply`:        Replay all enabled ops from `texture_edits.json` onto `texture_base.png` -> `textured.glb`
  - `list` / `pop` / `toggle`: Inspect or modify the edit stack and replay
"""
from __future__ import annotations

import argparse
import io
import json
import shutil
import struct
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image
from scipy.ndimage import (
    binary_dilation,
    binary_erosion,
    binary_fill_holes,
    distance_transform_edt,
    gaussian_filter,
    maximum_filter,
)

from landmark_anchor import (
    extract_parahuman_3d_anchors,
    extract_parahuman_ear_tris,
    project_3d_anchors_ortho,
)
from orbit_guide import load_glb_full, make_ortho_camera

EDITS_SCHEMA = "texture-edits/1"
EDITS_FILENAME = "texture_edits.json"
EDITS_SUBDIR = "edits"
BASE_TEX_FILENAME = "texture_base.png"


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _bilinear_scalar(img: np.ndarray, u: np.ndarray, v: np.ndarray) -> np.ndarray:
    h, w = img.shape[:2]
    x = np.clip(u * (w - 1.0), 0.0, w - 1.001)
    y = np.clip(v * (h - 1.0), 0.0, h - 1.001)
    x0, y0 = x.astype(np.int32), y.astype(np.int32)
    fx, fy = (x - x0).astype(np.float32), (y - y0).astype(np.float32)
    return (
        img[y0, x0] * (1.0 - fx) * (1.0 - fy)
        + img[y0, x0 + 1] * fx * (1.0 - fy)
        + img[y0 + 1, x0] * (1.0 - fx) * fy
        + img[y0 + 1, x0 + 1] * fx * fy
    )


def _decal_bbox_norm(alpha: np.ndarray, thresh: float = 0.14) -> tuple[float, float, float, float]:
    h, w = alpha.shape
    ys, xs = np.nonzero(alpha >= thresh)
    if len(xs) == 0:
        return 0.0, 0.0, 1.0, 1.0
    return (
        float(xs.min()) / float(w),
        float(ys.min()) / float(h),
        float(xs.max() + 1) / float(w),
        float(ys.max() + 1) / float(h),
    )


def _load_mask_channels(
    mask_path: Path,
    target_size: int,
    channel: str = "blue",
) -> tuple[np.ndarray, np.ndarray]:
    """Load an edit/review mask -> `(active_weight float32 [0..1], protect_weight float32 [0..1])`.

    Review masks from Studio Hub encode:
      R = Fix/Flag, G = Protect/Lock, B = Smooth/Blend (alpha > 0 where painted).
    Grayscale masks (R≈G≈B) work seamlessly with `channel="all"` or `channel="luma"`.
    """
    im = Image.open(mask_path).convert("RGBA").resize((target_size, target_size), Image.Resampling.BILINEAR)
    arr = np.asarray(im, dtype=np.float32) / 255.0
    r, g, b, a = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2], arr[:, :, 3]
    ch = channel.lower()
    if ch == "blue":
        # Pure blue review strokes have high B relative to R/G; also accept pure grayscale if no color diff
        is_gray = (np.abs(r - g).max() < 0.05) and (np.abs(g - b).max() < 0.05)
        active = (b * a) if is_gray else (np.clip((b - np.maximum(r, g)) / 0.45, 0.0, 1.0) * a)
        protect = np.zeros_like(active) if is_gray else (np.clip((g - np.maximum(r, b)) / 0.45, 0.0, 1.0) * a)
    elif ch == "red":
        active = np.clip((r - np.maximum(g, b)) / 0.45, 0.0, 1.0) * a
        protect = np.clip((g - np.maximum(r, b)) / 0.45, 0.0, 1.0) * a
    elif ch == "green":
        active = np.clip((g - np.maximum(r, b)) / 0.45, 0.0, 1.0) * a
        protect = np.zeros_like(active)
    elif ch == "alpha":
        active = a
        protect = np.zeros_like(active)
    else:
        luma = 0.2126 * r + 0.7152 * g + 0.0722 * b
        active = luma * a
        protect = np.zeros_like(active)
    # Protected pixels suppress active edit weight
    active = np.clip(active * (1.0 - np.clip(protect * 1.5, 0.0, 1.0)), 0.0, 1.0)
    return active.astype(np.float32), protect.astype(np.float32)


def _harmonic_fill(atlas_lin: np.ndarray, valid: np.ndarray, hole_mask: np.ndarray, iters: int = 80) -> np.ndarray:
    """Coarse-to-fine harmonic Laplace fill inside `hole_mask`, holding surrounding `valid & ~hole_mask` fixed."""
    out = atlas_lin.copy()
    hole = hole_mask & valid
    if not np.any(hole):
        return out
    keep = valid & (~hole)
    if not np.any(keep):
        return out
    ry, rx = np.nonzero(binary_dilation(hole, iterations=12) & valid)
    y0, y1 = max(0, int(ry.min()) - 2), min(valid.shape[0], int(ry.max()) + 3)
    x0, x1 = max(0, int(rx.min()) - 2), min(valid.shape[1], int(rx.max()) + 3)
    sub_v = valid[y0:y1, x0:x1]
    sub_h = hole[y0:y1, x0:x1]
    sub_k = keep[y0:y1, x0:x1]
    dist, idx = distance_transform_edt(~sub_k, return_indices=True)
    work = out[y0:y1, x0:x1].copy()
    work[sub_h] = work[idx[0][sub_h], idx[1][sub_h]]
    blur_w = np.stack([gaussian_filter(work[:, :, c], sigma=12.0) for c in range(3)], axis=-1)
    ww = np.clip((dist[sub_h] - 2.0) / 10.0, 0.0, 1.0)[:, None].astype(np.float32)
    work[sub_h] = work[sub_h] * (1.0 - ww) + blur_w[sub_h] * ww
    hy, hx = np.nonzero(sub_h)
    sh, sw = sub_v.shape
    for _ in range(iters):
        acc = np.zeros((len(hy), 3), dtype=np.float32)
        cnt = np.zeros((len(hy), 1), dtype=np.float32)
        for dy_n, dx_n in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            ny = np.clip(hy + dy_n, 0, sh - 1)
            nx = np.clip(hx + dx_n, 0, sw - 1)
            ok = sub_v[ny, nx]
            acc[ok] += work[ny[ok], nx[ok]]
            cnt[ok] += 1.0
        has = cnt[:, 0] > 0
        work[hy[has], hx[has]] = acc[has] / cnt[has]
    out[y0:y1, x0:x1][sub_h] = work[sub_h]
    return out


def _border_match_gain(
    rgb_s: np.ndarray,
    base_rgb: np.ndarray,
    alpha_s: np.ndarray,
    mode: str = "luminance",
) -> np.ndarray:
    """Compute gentle border skin-tone gain matching a decal/projection rim to underlying base skin."""
    if mode == "none" or len(rgb_s) == 0:
        return np.ones(3, dtype=np.float32)
    rim = (alpha_s > 0.08) & (alpha_s < 0.72) & (rgb_s.min(axis=1) > 0.04) & (base_rgb.min(axis=1) > 0.04)
    if int(rim.sum()) < 40:
        rim = (alpha_s > 0.10) & (rgb_s.min(axis=1) > 0.05) & (base_rgb.min(axis=1) > 0.04)
    if int(rim.sum()) < 20:
        return np.ones(3, dtype=np.float32)
    med_d = np.median(rgb_s[rim], axis=0)
    med_b = np.median(base_rgb[rim], axis=0)
    lum_d = float(0.2126 * med_d[0] + 0.7152 * med_d[1] + 0.0722 * med_d[2])
    lum_b = float(0.2126 * med_b[0] + 0.7152 * med_b[1] + 0.0722 * med_b[2])
    g_lum = float(np.clip(lum_b / max(lum_d, 1e-4), 0.84, 1.22))
    if mode == "rgb":
        g_rgb = np.clip(med_b / np.maximum(med_d, 1e-4), 0.84, 1.22).astype(np.float32)
        return (0.25 * g_lum + 0.75 * g_rgb).astype(np.float32)
    # Default "luminance": preserves natural hue while matching exposure
    g_rgb = np.clip(med_b / np.maximum(med_d, 1e-4), 0.88, 1.15).astype(np.float32)
    return (0.80 * g_lum + 0.20 * g_rgb).astype(np.float32)


def _rasterize_ortho_depth(
    pos: np.ndarray,
    faces: np.ndarray,
    cam: dict[str, Any],
    size: int = 512,
) -> np.ndarray:
    """Fast orthographic Z-buffer in camera-relative z_proj units for accurate view-space occlusion."""
    loc = np.asarray(cam["location"], dtype=np.float32)
    tgt = np.asarray(cam["target"], dtype=np.float32)
    right = np.asarray(cam["right"], dtype=np.float32)
    up = np.asarray(cam["up"], dtype=np.float32)
    v_dir = np.asarray(cam["v_to_cam"], dtype=np.float32)
    ortho = float(cam["ortho_scale"])

    px = (((pos @ right) - float(loc @ right)) / ortho + 0.5) * size - 0.5
    py = (0.5 - ((pos @ up) - float(loc @ up)) / ortho) * size - 0.5
    pz = (pos @ v_dir) - float(tgt @ v_dir)

    i0, i1, i2 = faces[:, 0], faces[:, 1], faces[:, 2]
    x0, y0, z0 = px[i0], py[i0], pz[i0]
    x1, y1, z1 = px[i1], py[i1], pz[i1]
    x2, y2, z2 = px[i2], py[i2], pz[i2]
    area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
    fn = np.cross(pos[i1] - pos[i0], pos[i2] - pos[i0])
    front = (np.abs(area) > 1e-4) & ((fn @ v_dir) > 0.0)

    min_x = np.maximum(0, np.floor(np.minimum(np.minimum(x0, x1), x2)).astype(np.int32))
    max_x = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(x0, x1), x2)).astype(np.int32))
    min_y = np.maximum(0, np.floor(np.minimum(np.minimum(y0, y1), y2)).astype(np.int32))
    max_y = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(y0, y1), y2)).astype(np.int32))
    tris = np.nonzero(front & (min_x <= max_x) & (min_y <= max_y))[0]

    zbuf = np.full((size, size), -1e6, dtype=np.float32)
    for t in tris:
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
        sub = zbuf[my0 : my1 + 1, mx0 : mx1 + 1]
        upd = ins & (zt > sub)
        if np.any(upd):
            sub[upd] = zt[upd]
    return zbuf


def load_edits_doc(vdtm_dir: Path) -> dict[str, Any]:
    path = vdtm_dir / EDITS_FILENAME
    if not path.is_file():
        return {"schema": EDITS_SCHEMA, "ops": []}
    doc = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(doc, dict):
        return {"schema": EDITS_SCHEMA, "ops": []}
    doc.setdefault("schema", EDITS_SCHEMA)
    doc.setdefault("ops", [])
    return doc


def save_edits_doc(vdtm_dir: Path, doc: dict[str, Any]) -> Path:
    path = vdtm_dir / EDITS_FILENAME
    doc["schema"] = EDITS_SCHEMA
    doc["updated_at"] = _now_iso()
    path.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    return path


def _copy_edit_asset(vdtm_dir: Path, src: Path, prefix: str) -> str:
    """Copy a referenced mask/decal PNG into `orbit/vdtm/edits/` and return its vdtm-relative POSIX path."""
    edits_dir = vdtm_dir / EDITS_SUBDIR
    edits_dir.mkdir(parents=True, exist_ok=True)
    # If already inside edits_dir, reuse relative path directly
    try:
        rel = src.resolve().relative_to(vdtm_dir.resolve())
        if str(rel).startswith(EDITS_SUBDIR + "/"):
            return rel.as_posix()
    except ValueError:
        pass
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    ext = src.suffix.lower() or ".png"
    dst = edits_dir / f"{prefix}_{stamp}{ext}"
    idx = 1
    while dst.exists():
        dst = edits_dir / f"{prefix}_{stamp}_{idx}{ext}"
        idx += 1
    shutil.copy2(src, dst)
    return f"{EDITS_SUBDIR}/{dst.name}"


def _next_op_id(doc: dict[str, Any]) -> str:
    n = len(doc.get("ops", [])) + 1
    existing = {str(op.get("id", "")) for op in doc.get("ops", [])}
    while f"op-{n:03d}" in existing:
        n += 1
    return f"op-{n:03d}"


def resolve_named_target(
    target_spec: str,
    pos: np.ndarray,
    parts_doc: dict[str, Any],
) -> tuple[np.ndarray, float, float]:
    """Resolve a semantic target (`face`, `head`, `nose`, `mouth`, `ear_l`, `ear_r`, `body`, or `x,y,z`)
    into `(target_xyz, default_yaw_deg, default_ortho_scale)`."""
    t = target_spec.strip().lower()
    head_y = float(parts_doc.get("joints", {}).get("head", [0.0, 1.48, 0.0])[1])
    if "," in t:
        vals = [float(v.strip()) for v in t.split(",")]
        if len(vals) == 3:
            return np.array(vals, dtype=np.float32), 0.0, 0.30
    a3 = extract_parahuman_3d_anchors(pos, parts_doc)
    if t == "face":
        return np.array([0.0, head_y + 0.055, 0.08], dtype=np.float32), 0.0, 0.28
    if t == "head":
        return np.array([0.0, head_y + 0.06, 0.03], dtype=np.float32), 0.0, 0.36
    if t == "nose" and "nose_tip" in a3:
        return a3["nose_tip"].astype(np.float32), 0.0, 0.14
    if t == "mouth" and "mouth_ctr" in a3:
        return a3["mouth_ctr"].astype(np.float32), 0.0, 0.14
    if t == "ear_l" and "ear_l_ctr" in a3:
        return a3["ear_l_ctr"].astype(np.float32), 90.0, 0.18
    if t == "ear_r" and "ear_r_ctr" in a3:
        return a3["ear_r_ctr"].astype(np.float32), -90.0, 0.18
    # Default full body
    lo, hi = pos.min(axis=0), pos.max(axis=0)
    ctr = 0.5 * (lo + hi)
    span = float(max(hi[1] - lo[1], hi[0] - lo[0])) * 1.12
    return ctr.astype(np.float32), 0.0, span


def apply_texture_edits(
    lin_atlas: np.ndarray,
    world_pos: np.ndarray,
    world_nrm: np.ndarray,
    part_map: np.ndarray,
    valid: np.ndarray,
    pos: np.ndarray,
    faces: np.ndarray,
    uv: np.ndarray,
    parts_doc: dict[str, Any],
    vdtm_dir: Path,
    edits_doc: dict[str, Any] | None = None,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Replay all enabled ops in `texture_edits.json` onto a linear RGB UV atlas.

    Returns `(edited_lin_atlas, summary_meta)`.
    """
    from uv_texture_bake import _bilinear_sample, rasterize_uv_gbuffer, srgb_to_linear

    doc = edits_doc if edits_doc is not None else load_edits_doc(vdtm_dir)
    ops = [op for op in doc.get("ops", []) if op.get("enabled", True)]
    if not ops:
        return lin_atlas, {"applied": 0, "total": len(doc.get("ops", []))}

    H, W = lin_atlas.shape[:2]
    out = lin_atlas.copy().astype(np.float32)
    part_ranges = parts_doc.get("part_ranges", [])
    skin_pid = next((i for i, pr in enumerate(part_ranges) if pr.get("name") == "body.skin"), -1)
    skin_mask = (part_map == skin_pid) & valid if skin_pid >= 0 else valid

    # Lazily cached 3D anchors & ear UV masks
    anchors_3d: dict[str, np.ndarray] | None = None
    ear_uv_cache: dict[str, np.ndarray] = {}

    def get_anchors() -> dict[str, np.ndarray]:
        nonlocal anchors_3d
        if anchors_3d is None:
            anchors_3d = extract_parahuman_3d_anchors(pos, parts_doc)
        return anchors_3d

    def get_ear_uv(side: str) -> np.ndarray:
        if side not in ear_uv_cache:
            ear_tris = extract_parahuman_ear_tris(pos, faces, parts_doc)
            if side == "l":
                st = ear_tris & (pos[faces[:, 0], 0] > 0.0)
            else:
                st = ear_tris & (pos[faces[:, 0], 0] < 0.0)
            if np.any(st):
                _, _, _, ev = rasterize_uv_gbuffer(pos, np.zeros_like(pos), uv, faces[st], np.zeros(int(st.sum()), np.int32), H)
                ear_uv_cache[side] = binary_fill_holes(ev) & valid
            else:
                ear_uv_cache[side] = np.zeros((H, W), dtype=bool)
        return ear_uv_cache[side]

    applied_log: list[dict[str, Any]] = []
    for op in ops:
        otype = str(op.get("type", "")).lower()
        op_id = str(op.get("id", "?"))

        if otype == "smooth":
            mrel = op.get("mask", "")
            mpath = (vdtm_dir / mrel) if mrel else None
            if mpath is None or not mpath.is_file():
                continue
            ch = str(op.get("channel", "blue"))
            mode = str(op.get("mode", "harmonic")).lower()
            strength = float(np.clip(op.get("strength", 0.85), 0.0, 1.0))
            radius = float(max(op.get("radius", 6.0), 1.0))
            act, _prot = _load_mask_channels(mpath, H, channel=ch)
            # Soft feather mask edges so smoothed zone melts invisibly into surrounding skin
            act_soft = np.clip(gaussian_filter(act, sigma=max(radius * 0.4, 1.5)), 0.0, 1.0)
            sel = (act_soft > 0.03) & valid
            if not np.any(sel):
                continue
            if mode == "harmonic":
                # Smooth by blending toward harmonic fill of core + Gaussian bilateral smooth
                core = (act > 0.25) & valid
                harm = _harmonic_fill(out, valid, core, iters=60) if np.any(core) else out
                sm = np.stack([gaussian_filter(harm[:, :, c], sigma=radius * 0.65) for c in range(3)], axis=-1)
                target_rgb = 0.65 * harm + 0.35 * sm
            else:
                target_rgb = np.stack([gaussian_filter(out[:, :, c], sigma=radius) for c in range(3)], axis=-1)
            w_m = (act_soft[sel] * strength)[:, None].astype(np.float32)
            out[sel] = out[sel] * (1.0 - w_m) + target_rgb[sel] * w_m
            applied_log.append({"id": op_id, "type": otype, "texels": int(sel.sum())})

        elif otype == "erase":
            mrel = op.get("mask", "")
            mpath = (vdtm_dir / mrel) if mrel else None
            if mpath is None or not mpath.is_file():
                continue
            ch = str(op.get("channel", "all"))
            act, _ = _load_mask_channels(mpath, H, channel=ch)
            hole = (act > 0.25) & valid
            if np.any(hole):
                out = _harmonic_fill(out, valid, hole, iters=int(op.get("iters", 80)))
                applied_log.append({"id": op_id, "type": otype, "texels": int(hole.sum())})

        elif otype == "color_grade":
            mrel = op.get("mask", "")
            mpath = (vdtm_dir / mrel) if mrel else None
            if mpath is None or not mpath.is_file():
                continue
            ch = str(op.get("channel", "all"))
            gain = np.asarray(op.get("gain", [1.0, 1.0, 1.0]), dtype=np.float32)
            act, _ = _load_mask_channels(mpath, H, channel=ch)
            act_soft = np.clip(gaussian_filter(act, sigma=3.0), 0.0, 1.0)
            sel = (act_soft > 0.02) & valid
            if np.any(sel):
                w_m = act_soft[sel][:, None]
                out[sel] = np.clip(out[sel] * (1.0 - w_m + w_m * gain[None, :]), 0.0, 4.0)
                applied_log.append({"id": op_id, "type": otype, "texels": int(sel.sum())})

        elif otype == "view_project":
            irel = op.get("image", "")
            ipath = (vdtm_dir / irel) if irel else None
            if ipath is None or not ipath.is_file():
                continue
            cam_spec = op.get("camera", {})
            if "location" in cam_spec and "right" in cam_spec and "v_to_cam" in cam_spec:
                cam = cam_spec
            else:
                tgt = np.asarray(cam_spec.get("target", [0.0, 1.5, 0.0]), dtype=np.float32)
                cam = make_ortho_camera(
                    yaw_deg=float(cam_spec.get("yaw_deg", 0.0)),
                    pitch_deg=float(cam_spec.get("pitch_deg", 0.0)),
                    target=tgt,
                    ortho_scale=float(cam_spec.get("ortho_scale", 0.30)),
                )
            rgba = np.asarray(Image.open(ipath).convert("RGBA"), dtype=np.uint8)
            vh, vw = rgba.shape[:2]
            img_lin = srgb_to_linear(rgba[:, :, :3].astype(np.float32) / 255.0).astype(np.float32)
            alpha_img = rgba[:, :, 3].astype(np.float32) / 255.0

            mrel = op.get("mask", "")
            if mrel and (vdtm_dir / mrel).is_file():
                m_im = Image.open(vdtm_dir / mrel).convert("L").resize((vw, vh), Image.Resampling.BILINEAR)
                alpha_img = alpha_img * (np.asarray(m_im, dtype=np.float32) / 255.0)

            feather_px = float(op.get("feather_px", 4.0))
            if feather_px > 0.5:
                alpha_img = np.clip(gaussian_filter(alpha_img, sigma=feather_px * 0.5), 0.0, 1.0)

            # Fast occlusion Z-buffer for this exact camera
            z_res = min(512, max(vw, vh))
            z_map = _rasterize_ortho_depth(pos, faces, cam, size=z_res)
            z_max3 = maximum_filter(z_map, size=3)

            right = np.asarray(cam["right"], dtype=np.float32)
            up = np.asarray(cam["up"], dtype=np.float32)
            v_dir = np.asarray(cam["v_to_cam"], dtype=np.float32)
            loc = np.asarray(cam["location"], dtype=np.float32)
            tgt_v = float(np.asarray(cam["target"], dtype=np.float32) @ v_dir)
            ortho = float(cam["ortho_scale"])
            facing_lo = float(op.get("facing_lo", 0.22))
            facing_hi = float(op.get("facing_hi", 0.55))

            ys, xs = np.nonzero(valid)
            P, N = world_pos[ys, xs], world_nrm[ys, xs]
            fk = N @ v_dir
            keep = fk > facing_lo
            ys, xs, P, fk = ys[keep], xs[keep], P[keep], fk[keep]
            u_c = ((P @ right) - float(loc @ right)) / ortho + 0.5
            v_c = 0.5 - ((P @ up) - float(loc @ up)) / ortho
            in_b = (u_c >= 0.002) & (u_c <= 0.998) & (v_c >= 0.002) & (v_c <= 0.998)
            ys, xs, P, fk, u_c, v_c = ys[in_b], xs[in_b], P[in_b], fk[in_b], u_c[in_b], v_c[in_b]

            dx = np.clip(np.rint(u_c * (z_res - 1.0)).astype(np.int32), 0, z_res - 1)
            dy = np.clip(np.rint(v_c * (z_res - 1.0)).astype(np.int32), 0, z_res - 1)
            z_proj = (P @ v_dir) - tgt_v
            unocc = (z_map[dy, dx] > -1e5) & (z_proj >= z_map[dy, dx] - 0.020) & ((z_max3[dy, dx] - z_proj) <= 0.055)
            ys, xs, fk, u_c, v_c = ys[unocc], xs[unocc], fk[unocc], u_c[unocc], v_c[unocc]

            a_s = _bilinear_scalar(alpha_img, u_c, v_c) * float(op.get("opacity", 1.0))
            has_a = a_s > 0.01
            ys, xs, fk, u_c, v_c, a_s = ys[has_a], xs[has_a], fk[has_a], u_c[has_a], v_c[has_a], a_s[has_a]
            if len(ys) > 0:
                rgb_s = _bilinear_sample(img_lin, u_c, v_c).astype(np.float32)
                base_rgb = out[ys, xs]
                gain = _border_match_gain(rgb_s, base_rgb, a_s, mode=str(op.get("border_match", "luminance")))
                w_face = np.clip((fk - facing_lo) / max(facing_hi - facing_lo, 1e-4), 0.0, 1.0).astype(np.float32)
                eff_a = np.clip(a_s * w_face, 0.0, 1.0)[:, None]
                out[ys, xs] = base_rgb * (1.0 - eff_a) + (rgb_s * gain[None, :]) * eff_a
            applied_log.append({"id": op_id, "type": otype, "texels": int(len(ys))})

        elif otype == "decal":
            irel = op.get("image", "")
            ipath = (vdtm_dir / irel) if irel else None
            if ipath is None or not ipath.is_file():
                continue
            anchor = str(op.get("anchor", "mouth")).lower()
            mirror_both = bool(op.get("mirror", False))
            scale = float(op.get("scale", 1.0))
            off_px = op.get("offset_px", [0.0, 0.0])
            off_x, off_y = float(off_px[0]), float(off_px[1])
            bmatch = str(op.get("border_match", "luminance"))
            a_floor = int(op.get("alpha_floor", 10))
            opacity = float(op.get("opacity", 1.0))

            arr = np.asarray(Image.open(ipath).convert("RGBA"), dtype=np.uint8)
            dec_lin = srgb_to_linear(arr[:, :, :3].astype(np.float32) / 255.0).astype(np.float32)
            dec_a = np.clip((arr[:, :, 3].astype(np.float32) - a_floor) / (255.0 - a_floor), 0.0, 1.0)
            if anchor in ("ear_l", "ear_r"):
                dec_a = np.minimum(dec_a, gaussian_filter(binary_erosion(dec_a > 0.25, iterations=2).astype(np.float32), sigma=2.0))
            else:
                dec_a = np.clip(gaussian_filter(dec_a, sigma=1.2), 0.0, 1.0)
            du0, dv0, du1, dv1 = _decal_bbox_norm(dec_a, 0.14)
            aspect = max(dv1 - dv0, 1e-4) / max(du1 - du0, 1e-4)

            a3 = get_anchors()
            head_y = float(parts_doc.get("joints", {}).get("head", [0.0, 1.48, 0.0])[1])
            cam0 = make_ortho_camera(yaw_deg=0.0, pitch_deg=0.0, target=np.array([0.0, head_y + 0.05, 0.0], np.float32), ortho_scale=1.84)
            p0 = project_3d_anchors_ortho(a3, cam0, img_size=1024)

            targets_to_stamp: list[tuple[str, bool]] = [(anchor, False)]
            if mirror_both and anchor.endswith("_l"):
                targets_to_stamp.append((anchor[:-2] + "_r", True))
            elif mirror_both and anchor.endswith("_r"):
                targets_to_stamp.append((anchor[:-2] + "_l", True))

            total_tx = 0
            for tgt_anchor, do_mirror in targets_to_stamp:
                if tgt_anchor in ("ear_l", "ear_r"):
                    side = "l" if tgt_anchor == "ear_l" else "r"
                    yaw_side = 90.0 if side == "l" else 270.0
                    cam_s = make_ortho_camera(yaw_deg=yaw_side, pitch_deg=0.0, target=np.array([0.0, head_y + 0.05, 0.0], np.float32), ortho_scale=1.84)
                    ps = project_3d_anchors_ortho(a3, cam_s, img_size=1024)
                    pts = [ps[k] for k in (f"ear_{side}_top", f"ear_{side}_bot", f"ear_{side}_back", f"ear_{side}_ctr") if k in ps]
                    if len(pts) < 3:
                        continue
                    ctr_x = float(ps[f"ear_{side}_ctr"][0])
                    back_dx = abs(float(ps[f"ear_{side}_back"][0]) - ctr_x)
                    xs_p, ys_p = [p[0] for p in pts], [p[1] for p in pts]
                    x_lo = min(min(xs_p), ctr_x - back_dx * 0.90)
                    x_hi = max(max(xs_p), ctr_x + back_dx * 0.90)
                    cx, cy = 0.5 * (x_lo + x_hi) + off_x, 0.5 * (min(ys_p) + max(ys_p)) + off_y
                    bw, bh = (x_hi - x_lo) * scale, (max(ys_p) - min(ys_p) + 3.0) * scale
                    mesh_box = ((cx - 0.5 * bw) / 1024.0, (cy - 0.5 * bh) / 1024.0, (cx + 0.5 * bw) / 1024.0, (cy + 0.5 * bh) / 1024.0)
                    tmask = get_ear_uv(side)
                    flo, fhi = float(op.get("facing_lo", 0.05)), float(op.get("facing_hi", 0.35))
                    if op.get("erase_first", True):
                        out = _harmonic_fill(out, skin_mask, tmask, iters=45)
                else:
                    cam_s = cam0
                    flo, fhi = float(op.get("facing_lo", 0.20)), float(op.get("facing_hi", 0.50))
                    tmask = skin_mask
                    if tgt_anchor in ("eye_l", "eye_r"):
                        side = "l" if tgt_anchor == "eye_l" else "r"
                        eye_pids = [i for i, pr in enumerate(part_ranges) if pr.get("name") in (f"sclera.{side.upper()}", f"iris.{side.upper()}", f"pupil.{side.upper()}")]
                        tmask = (skin_mask | np.isin(part_map, eye_pids)) & valid
                        inter = float(np.linalg.norm(p0["eye_l_ctr"] - p0["eye_r_ctr"]))
                        bw = inter * 0.72 * scale
                        bh = bw * aspect
                        cx, cy = float(p0[f"eye_{side}_ctr"][0]) + off_x, float(p0[f"eye_{side}_ctr"][1]) - 1.5 + off_y
                        mesh_box = ((cx - 0.5 * bw) / 1024.0, (cy - 0.5 * bh) / 1024.0, (cx + 0.5 * bw) / 1024.0, (cy + 0.5 * bh) / 1024.0)
                    elif tgt_anchor in ("brow_l", "brow_r"):
                        side = "l" if tgt_anchor == "brow_l" else "r"
                        bw = (abs(float(p0[f"brow_{side}_out"][0] - p0[f"brow_{side}_in"][0])) + 2.0) * scale
                        bh = bw * aspect
                        cx, cy = float(p0[f"brow_{side}_ctr"][0]) + off_x, float(p0[f"brow_{side}_ctr"][1]) + 1.5 + off_y
                        mesh_box = ((cx - 0.5 * bw) / 1024.0, (cy - 0.5 * bh) / 1024.0, (cx + 0.5 * bw) / 1024.0, (cy + 0.5 * bh) / 1024.0)
                    elif tgt_anchor == "nose":
                        x_lo = min(p0["nose_wing_r"][0], p0["nose_wing_l"][0]) - 3.0
                        x_hi = max(p0["nose_wing_r"][0], p0["nose_wing_l"][0]) + 3.0
                        y_lo = p0["nose_bridge"][1] - 1.0
                        y_hi = p0["nose_tip"][1] + 5.0
                        cx, cy = 0.5 * (x_lo + x_hi) + off_x, 0.5 * (y_lo + y_hi) + off_y
                        bw, bh = (x_hi - x_lo) * scale, (y_hi - y_lo) * scale
                        mesh_box = ((cx - 0.5 * bw) / 1024.0, (cy - 0.5 * bh) / 1024.0, (cx + 0.5 * bw) / 1024.0, (cy + 0.5 * bh) / 1024.0)
                        flo, fhi = float(op.get("facing_lo", 0.30)), float(op.get("facing_hi", 0.65))
                    else:  # mouth
                        x_lo = min(p0["mouth_r"][0], p0["mouth_l"][0]) - 1.5
                        x_hi = max(p0["mouth_r"][0], p0["mouth_l"][0]) + 1.5
                        cx, cy = 0.5 * (x_lo + x_hi) + off_x, float(p0["mouth_ctr"][1]) + off_y
                        bw = (x_hi - x_lo) * scale
                        bh = max(bw * aspect, 8.4 * scale)
                        mesh_box = ((cx - 0.5 * bw) / 1024.0, (cy - 0.5 * bh) / 1024.0, (cx + 0.5 * bw) / 1024.0, (cy + 0.5 * bh) / 1024.0)

                ys, xs = np.nonzero(valid & tmask)
                if len(ys) == 0:
                    continue
                P, N = world_pos[ys, xs], world_nrm[ys, xs]
                right_s = np.asarray(cam_s["right"], dtype=np.float32)
                up_s = np.asarray(cam_s["up"], dtype=np.float32)
                vdir_s = np.asarray(cam_s["v_to_cam"], dtype=np.float32)
                loc_s = np.asarray(cam_s["location"], dtype=np.float32)
                ortho_s = float(cam_s["ortho_scale"])
                fk = N @ vdir_s
                keep = fk > flo
                ys, xs, P, fk = ys[keep], xs[keep], P[keep], fk[keep]
                u_c = ((P @ right_s) - float(loc_s @ right_s)) / ortho_s + 0.5
                v_c = 0.5 - ((P @ up_s) - float(loc_s @ up_s)) / ortho_s
                mu0, mv0, mu1, mv1 = mesh_box
                lu = (u_c - mu0) / max(mu1 - mu0, 1e-6)
                lv = (v_c - mv0) / max(mv1 - mv0, 1e-6)
                in_b = (lu >= -0.2) & (lu <= 1.2) & (lv >= -0.2) & (lv <= 1.2)
                ys, xs, fk, lu, lv = ys[in_b], xs[in_b], fk[in_b], lu[in_b], lv[in_b]
                if do_mirror:
                    lu = 1.0 - lu
                ud = du0 + lu * (du1 - du0)
                vd = dv0 + lv * (dv1 - dv0)
                in_d = (ud >= 0.002) & (ud <= 0.998) & (vd >= 0.002) & (vd <= 0.998)
                ys, xs, fk, ud, vd = ys[in_d], xs[in_d], fk[in_d], ud[in_d], vd[in_d]
                a_s = np.clip(_bilinear_scalar(dec_a, ud, vd) * opacity, 0.0, 1.0)
                has_a = a_s > 0.015
                ys, xs, fk, ud, vd, a_s = ys[has_a], xs[has_a], fk[has_a], ud[has_a], vd[has_a], a_s[has_a]
                if len(ys) > 0:
                    rgb_s = _bilinear_sample(dec_lin, ud, vd).astype(np.float32)
                    base_rgb = out[ys, xs]
                    gain = _border_match_gain(rgb_s, base_rgb, a_s, mode=bmatch)
                    w_face = np.clip((fk - flo) / max(fhi - flo, 1e-4), 0.0, 1.0).astype(np.float32)
                    eff_a = np.clip(a_s * w_face, 0.0, 1.0)[:, None]
                    out[ys, xs] = base_rgb * (1.0 - eff_a) + (rgb_s * gain[None, :]) * eff_a
                    total_tx += len(ys)

                if tgt_anchor in ("ear_l", "ear_r"):
                    ear_e = tmask ^ binary_erosion(tmask, iterations=1)
                    sband = binary_dilation(ear_e, iterations=3) & valid
                    if np.any(sband):
                        sd = distance_transform_edt(~ear_e)
                        ws = np.clip(1.0 - sd[sband] / 4.0, 0.0, 1.0)[:, None].astype(np.float32) * 0.75
                        bl = np.stack([gaussian_filter(out[:, :, c], sigma=2.2) for c in range(3)], axis=-1)
                        out[sband] = out[sband] * (1.0 - ws) + bl[sband] * ws

            applied_log.append({"id": op_id, "type": otype, "anchor": anchor, "mirror": mirror_both, "texels": total_tx})

    return out, {"applied": len(applied_log), "total": len(doc.get("ops", [])), "ops": applied_log}


def _resolve_target_files(asset_dir: Path, glb_name: str = "") -> tuple[Path, Path, Path, Path, Path]:
    """Resolve `(vdtm_dir, target_glb, target_tex, base_tex, target_orm)` supporting `textured.glb` and `bare_base_body.glb`."""
    vdtm_dir = asset_dir / "orbit" / "vdtm"
    if glb_name == "bare_base_body.glb":
        return (
            vdtm_dir,
            vdtm_dir / "bare_base_body.glb",
            vdtm_dir / "bare_base_skin.png",
            vdtm_dir / "bare_base_skin_base.png",
            vdtm_dir / "bare_base_orm.png",
        )
    return (
        vdtm_dir,
        vdtm_dir / "textured.glb",
        vdtm_dir / "texture.png",
        vdtm_dir / BASE_TEX_FILENAME,
        vdtm_dir / "orm.png",
    )


def _repack_glb_images(
    src_glb: Path,
    albedo_png_bytes: bytes,
    out_glb: Path,
    orm_png_bytes: bytes | None = None,
) -> int:
    """Replace embedded albedo (and optional ORM) bufferView bytes in-place without duplicating geometry/animations.

    Returns output byte size, or -1 if `src_glb` does not already embed a baseColor image.
    """
    raw = src_glb.read_bytes()
    if len(raw) < 20 or raw[:4] != b"glTF":
        return -1
    json_len = struct.unpack_from("<I", raw, 12)[0]
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    images = doc.get("images", [])
    if not images or "bufferView" not in images[0]:
        return -1
    bin_off = 20 + json_len
    if bin_off + 8 > len(raw):
        return -1
    bin_len = struct.unpack_from("<I", raw, bin_off)[0]
    old_bin = raw[bin_off + 8 : bin_off + 8 + bin_len]

    albedo_bv = int(images[0]["bufferView"])
    orm_bv = int(images[1]["bufferView"]) if (orm_png_bytes is not None and len(images) >= 2 and "bufferView" in images[1]) else -1

    new_bin = bytearray()
    for idx, bv in enumerate(doc.get("bufferViews", [])):
        rem = len(new_bin) % 4
        if rem:
            new_bin.extend(b"\x00" * (4 - rem))
        new_off = len(new_bin)
        if idx == albedo_bv:
            chunk = albedo_png_bytes
        elif idx == orm_bv and orm_png_bytes is not None:
            chunk = orm_png_bytes
        else:
            old_off = int(bv.get("byteOffset", 0))
            old_len = int(bv["byteLength"])
            chunk = old_bin[old_off : old_off + old_len]
        new_bin.extend(chunk)
        bv["byteOffset"] = new_off
        bv["byteLength"] = len(chunk)

    rem = len(new_bin) % 4
    if rem:
        new_bin.extend(b"\x00" * (4 - rem))
    if doc.get("buffers"):
        doc["buffers"][0]["byteLength"] = len(new_bin)

    json_bytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    j_rem = len(json_bytes) % 4
    if j_rem:
        json_bytes += b" " * (4 - j_rem)

    total_len = 12 + 8 + len(json_bytes) + 8 + len(new_bin)
    out = bytearray()
    out.extend(struct.pack("<4sII", b"glTF", 2, total_len))
    out.extend(struct.pack("<I4s", len(json_bytes), b"JSON"))
    out.extend(json_bytes)
    out.extend(struct.pack("<I4s", len(new_bin), b"BIN\x00"))
    out.extend(new_bin)

    tmp_glb = out_glb.with_suffix(".glb.tmp")
    tmp_glb.write_bytes(out)
    tmp_glb.replace(out_glb)
    return len(out)


def replay_and_repack(asset_dir: Path, glb_name: str = "") -> dict[str, Any]:
    """Replay `texture_edits.json` onto `texture_base.png` and repack the target GLB (~2-4s)."""
    from uv_texture_bake import (
        assemble_textured_glb,
        dilate_rgb_with_mask,
        linear_to_srgb,
        rasterize_uv_gbuffer,
        srgb_to_linear,
    )

    t0 = time.perf_counter()
    vdtm_dir, target_glb, target_tex, base_tex, orm_path = _resolve_target_files(asset_dir, glb_name)
    proxy_path = vdtm_dir / "proxy.glb"
    parts_path = vdtm_dir / "parametric_parts.json"

    # Snapshot pristine base texture once before first edit so edits stay 100% reversible
    if not base_tex.is_file():
        if not target_tex.is_file():
            raise FileNotFoundError(f"Missing texture {target_tex}")
        shutil.copy2(target_tex, base_tex)

    src_glb = target_glb if target_glb.is_file() else proxy_path
    mesh = load_glb_full(src_glb)
    pos = mesh["positions"].astype(np.float32)
    norm = mesh["normals"].astype(np.float32)
    uv = mesh["uvs"].astype(np.float32)
    faces = mesh["indices"].astype(np.int32)
    parts_doc = json.loads(parts_path.read_text(encoding="utf-8")) if parts_path.is_file() else {"part_ranges": [], "joints": {}}
    part_ranges = parts_doc.get("part_ranges", [])

    # Map triangles to part_ranges (safely clamped if parts were dropped in target_glb)
    tri_part_idx = np.full(len(faces), -1, dtype=np.int32)
    if len(faces) == sum(int(pr.get("triCount", 0)) for pr in part_ranges):
        for pid, pr in enumerate(part_ranges):
            ts, tc = int(pr["triStart"]), int(pr["triCount"])
            if tc > 0:
                tri_part_idx[ts : ts + tc] = pid
    else:
        skin_pid = next((i for i, pr in enumerate(part_ranges) if pr.get("name") == "body.skin"), 0)
        tri_part_idx[:] = skin_pid

    base_srgb = np.asarray(Image.open(base_tex).convert("RGB"), dtype=np.uint8)
    tex_size = base_srgb.shape[0]
    base_lin = srgb_to_linear(base_srgb.astype(np.float32) / 255.0).astype(np.float32)
    world_pos, world_nrm, part_map, valid = rasterize_uv_gbuffer(pos, norm, uv, faces, tri_part_idx, size=tex_size)

    edited_lin, meta = apply_texture_edits(
        base_lin, world_pos, world_nrm, part_map, valid, pos, faces, uv, parts_doc, vdtm_dir
    )
    dil = dilate_rgb_with_mask(edited_lin, valid, max_radius=40)
    srgb_u8 = np.clip(np.rint(linear_to_srgb(dil) * 255.0), 0, 255).astype(np.uint8)

    bio = io.BytesIO()
    Image.fromarray(srgb_u8, mode="RGB").save(bio, format="PNG", optimize=True)
    png_bytes = bio.getvalue()
    target_tex.write_bytes(png_bytes)

    # Prefer in-place image replacement so geometry/animations never duplicate and target ORM stays intact
    explicit_orm = orm_path.read_bytes() if orm_path.is_file() else None
    glb_bytes = _repack_glb_images(src_glb, png_bytes, target_glb, orm_png_bytes=explicit_orm)
    if glb_bytes < 0:
        fallback_orm = explicit_orm if explicit_orm is not None else png_bytes
        glb_bytes = assemble_textured_glb(src_glb, png_bytes, fallback_orm, target_glb, parts_doc)

    return {
        "ok": True,
        "texture": str(target_tex),
        "glb": str(target_glb),
        "glb_bytes": glb_bytes,
        "edits": meta,
        "elapsed_s": round(time.perf_counter() - t0, 2),
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Non-destructive texture edit stack and view-space editing kernel")
    sub = p.add_subparsers(dest="action", required=True)

    rv = sub.add_parser("render-view")
    rv.add_argument("--asset-dir", required=True)
    rv.add_argument("--glb", default="")
    rv.add_argument("--target", default="face")
    rv.add_argument("--yaw", type=float, default=None)
    rv.add_argument("--pitch", type=float, default=0.0)
    rv.add_argument("--ortho", type=float, default=None)
    rv.add_argument("--size", type=int, default=768)
    rv.add_argument("--out", required=True)

    pv = sub.add_parser("project-view")
    pv.add_argument("--asset-dir", required=True)
    pv.add_argument("--glb", default="")
    pv.add_argument("--image", required=True)
    pv.add_argument("--cam", required=True)
    pv.add_argument("--mask", default="")
    pv.add_argument("--feather", type=float, default=6.0)
    pv.add_argument("--border-match", default="luminance", choices=["luminance", "rgb", "none"])
    pv.add_argument("--opacity", type=float, default=1.0)
    pv.add_argument("--note", default="")

    sd = sub.add_parser("stamp-decal")
    sd.add_argument("--asset-dir", required=True)
    sd.add_argument("--glb", default="")
    sd.add_argument("--image", required=True)
    sd.add_argument("--anchor", required=True, choices=["eye_l", "eye_r", "brow_l", "brow_r", "nose", "mouth", "ear_l", "ear_r"])
    sd.add_argument("--mirror", action="store_true")
    sd.add_argument("--scale", type=float, default=1.0)
    sd.add_argument("--offset-px", default="0,0")
    sd.add_argument("--border-match", default="luminance", choices=["luminance", "rgb", "none"])
    sd.add_argument("--opacity", type=float, default=1.0)
    sd.add_argument("--note", default="")

    sm = sub.add_parser("smooth")
    sm.add_argument("--asset-dir", required=True)
    sm.add_argument("--glb", default="")
    sm.add_argument("--mask", required=True)
    sm.add_argument("--channel", default="blue", choices=["blue", "red", "green", "alpha", "all"])
    sm.add_argument("--mode", default="harmonic", choices=["harmonic", "bilateral"])
    sm.add_argument("--strength", type=float, default=0.85)
    sm.add_argument("--radius", type=float, default=6.0)
    sm.add_argument("--note", default="")

    er = sub.add_parser("erase")
    er.add_argument("--asset-dir", required=True)
    er.add_argument("--glb", default="")
    er.add_argument("--mask", required=True)
    er.add_argument("--channel", default="all")
    er.add_argument("--note", default="")

    ap = sub.add_parser("apply")
    ap.add_argument("--asset-dir", required=True)
    ap.add_argument("--glb", default="")

    ls = sub.add_parser("list")
    ls.add_argument("--asset-dir", required=True)

    pp = sub.add_parser("pop")
    pp.add_argument("--asset-dir", required=True)
    pp.add_argument("--glb", default="")

    tg = sub.add_parser("toggle")
    tg.add_argument("--asset-dir", required=True)
    tg.add_argument("--glb", default="")
    tg.add_argument("--id", required=True)

    args = p.parse_args()
    asset_dir = Path(args.asset_dir)
    vdtm_dir = asset_dir / "orbit" / "vdtm"

    if args.action == "render-view":
        from uv_texture_bake import _rasterize_textured_ortho

        _, target_glb, target_tex, _, _ = _resolve_target_files(asset_dir, args.glb)
        mesh = load_glb_full(target_glb if target_glb.is_file() else (vdtm_dir / "proxy.glb"))
        parts_doc = json.loads((vdtm_dir / "parametric_parts.json").read_text(encoding="utf-8"))
        tgt, def_yaw, def_ortho = resolve_named_target(args.target, mesh["positions"], parts_doc)
        yaw = def_yaw if args.yaw is None else args.yaw
        ortho = def_ortho if args.ortho is None else args.ortho
        cam = make_ortho_camera(yaw_deg=yaw, pitch_deg=args.pitch, target=tgt, ortho_scale=ortho)
        tex_u8 = np.asarray(Image.open(target_tex).convert("RGB"), dtype=np.uint8)
        img_u8 = _rasterize_textured_ortho(
            mesh["positions"], mesh["normals"], mesh["uvs"], mesh["indices"], tex_u8, cam, args.size
        )
        out_p = Path(args.out)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        Image.fromarray(img_u8, mode="RGB").save(out_p)
        cam_p = out_p.with_suffix(".cam.json")
        cam_json = {k: (v.tolist() if hasattr(v, "tolist") else v) for k, v in cam.items()}
        cam_json["target_name"] = args.target
        cam_json["size"] = args.size
        cam_p.write_text(json.dumps(cam_json, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({"ok": True, "image": str(out_p), "camera": str(cam_p), "yaw_deg": yaw, "pitch_deg": args.pitch, "ortho_scale": ortho}))
        return

    if args.action == "list":
        doc = load_edits_doc(vdtm_dir)
        print(json.dumps({"ok": True, "path": str(vdtm_dir / EDITS_FILENAME), "schema": doc["schema"], "ops": doc["ops"]}))
        return

    if args.action == "apply":
        print(json.dumps(replay_and_repack(asset_dir, args.glb)))
        return

    if args.action == "pop":
        doc = load_edits_doc(vdtm_dir)
        removed = doc["ops"].pop() if doc["ops"] else None
        save_edits_doc(vdtm_dir, doc)
        res = replay_and_repack(asset_dir, args.glb)
        res["removed"] = removed
        print(json.dumps(res))
        return

    if args.action == "toggle":
        doc = load_edits_doc(vdtm_dir)
        toggled = None
        for op in doc["ops"]:
            if op.get("id") == args.id:
                op["enabled"] = not op.get("enabled", True)
                toggled = op
                break
        if toggled is None:
            raise SystemExit(f"op id not found: {args.id}")
        save_edits_doc(vdtm_dir, doc)
        res = replay_and_repack(asset_dir, args.glb)
        res["toggled"] = toggled
        print(json.dumps(res))
        return

    doc = load_edits_doc(vdtm_dir)
    op_id = _next_op_id(doc)
    if args.action == "smooth":
        act_check, _ = _load_mask_channels(Path(args.mask), 512, channel=args.channel)
        if float(act_check.max()) < 0.03:
            raise SystemExit(f"No painted strokes found in '{args.channel}' channel of {args.mask}")
        m_rel = _copy_edit_asset(vdtm_dir, Path(args.mask), f"{op_id}_smooth")
        op = {
            "id": op_id,
            "type": "smooth",
            "enabled": True,
            "created_at": _now_iso(),
            "mask": m_rel,
            "channel": args.channel,
            "mode": args.mode,
            "strength": args.strength,
            "radius": args.radius,
            "note": args.note,
        }
    elif args.action == "erase":
        m_rel = _copy_edit_asset(vdtm_dir, Path(args.mask), f"{op_id}_erase")
        op = {
            "id": op_id,
            "type": "erase",
            "enabled": True,
            "created_at": _now_iso(),
            "mask": m_rel,
            "channel": args.channel,
            "note": args.note,
        }
    elif args.action == "project-view":
        i_rel = _copy_edit_asset(vdtm_dir, Path(args.image), f"{op_id}_view")
        cam_doc = json.loads(Path(args.cam).read_text(encoding="utf-8"))
        m_rel = _copy_edit_asset(vdtm_dir, Path(args.mask), f"{op_id}_vmask") if args.mask else ""
        op = {
            "id": op_id,
            "type": "view_project",
            "enabled": True,
            "created_at": _now_iso(),
            "image": i_rel,
            "camera": cam_doc,
            "mask": m_rel,
            "feather_px": args.feather,
            "border_match": args.border_match,
            "opacity": args.opacity,
            "note": args.note,
        }
    elif args.action == "stamp-decal":
        i_rel = _copy_edit_asset(vdtm_dir, Path(args.image), f"{op_id}_{args.anchor}")
        offs = [float(v.strip()) for v in args.offset_px.split(",")]
        op = {
            "id": op_id,
            "type": "decal",
            "enabled": True,
            "created_at": _now_iso(),
            "image": i_rel,
            "anchor": args.anchor,
            "mirror": bool(args.mirror),
            "scale": args.scale,
            "offset_px": [offs[0], offs[1]] if len(offs) == 2 else [0.0, 0.0],
            "border_match": args.border_match,
            "opacity": args.opacity,
            "note": args.note,
        }
    else:
        raise SystemExit(f"unknown action: {args.action}")

    doc["ops"].append(op)
    save_edits_doc(vdtm_dir, doc)
    res = replay_and_repack(asset_dir, args.glb)
    res["added"] = op
    print(json.dumps(res))


if __name__ == "__main__":
    main()
