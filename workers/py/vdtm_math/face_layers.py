#!/usr/bin/env python3
"""Canonical-UV Parahuman Face & Skin Layer Extractor and Compositor.

Authors pixel-locked, tone-adaptive facial feature stamps in MPFB2 canonical [0,1]^2 skin UV space
by rendering a high-resolution zoomed face-only 2x2 clay grid (with real 3D eyeballs visible so
Nano Banana 3 locks lashes and lips onto the exact 3D eyelids/mouth geometry), baking into canonical
MPFB2 UVs, and decomposing into mix-and-match transparent RGBA layers:

  packages/parahuman-data/faces/
    index.json
    eyes/<id>.png         (eyelid crease, lash line, socket contour — tone-adaptive)
    brows/<id>.png        (alpha-masked brow strokes — tintable by brow/hair color)
    lips/<id>.png         (lip vermilion & lip line locked to 3D lips — tintable)
    nose/<id>.png         (bridge/tip/nostril shading — neutral-128 ratio multiply)
    complexion/<id>.png   (cheek blush, ear shading, freckles, scars, war paint)
    irises/<id>.png       (128x128 radial iris textures for 3D iris.L / iris.R)

Every stamp works identically live in Parahuman Studio (while all head/face/body sliders remain
interactive) and at $0 API cost during final GLB composition (`compose` subcommand).
"""
from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image
from scipy.ndimage import binary_dilation, distance_transform_edt, gaussian_filter

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from orbit_guide import load_glb_full, make_ortho_camera, rasterize_ortho
from layer_texture import _call_nb3_paint, _replace_glb_base_color_png


FACE_YAWS = [0.0, 32.0, -32.0, 68.0]
FACE_PITCHES = [0.0, 2.0, 2.0, 0.0]


def _parse_hex_rgb(hex_str: str, fallback: tuple[int, int, int] = (128, 128, 128)) -> np.ndarray:
    s = hex_str.strip().lstrip("#")
    if len(s) == 6:
        try:
            return np.array([int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)], dtype=np.float32)
        except ValueError:
            pass
    return np.array(fallback, dtype=np.float32)


def _extract_head_context(asset_dir: Path) -> dict[str, Any]:
    """Load body.skin + 3D eye parts from proxy.glb and compute canonical MPFB2 skin UVs."""
    parts_doc = json.loads((asset_dir / "orbit" / "vdtm" / "parametric_parts.json").read_text(encoding="utf-8"))
    mesh = load_glb_full(asset_dir / "orbit" / "vdtm" / "proxy.glb")
    pos = mesh["positions"].astype(np.float32)
    nrm = mesh["normals"].astype(np.float32)
    uv = mesh["uvs"].astype(np.float32)
    faces = mesh["indices"].reshape(-1, 3).astype(np.int64)

    by_name = {pr["name"]: pr for pr in parts_doc["part_ranges"]}
    skin_pr = by_name["body.skin"]
    svs, svc = int(skin_pr["vertStart"]), int(skin_pr["vertCount"])
    sts, stc = int(skin_pr["triStart"]), int(skin_pr["triCount"])
    u0, v0, u1, v1 = [float(x) for x in skin_pr["uvRect"]]
    su0, sv0, su1, sv1 = [float(x) for x in skin_pr.get("uvSource", [0.0, 0.0, 1.0, 1.0])]

    skin_pos = pos[svs : svs + svc]
    skin_nrm = nrm[svs : svs + svc]
    skin_uv_atlas = uv[svs : svs + svc]
    # Invert atlas packing back to canonical MPFB2 [0,1]^2 UV space
    skin_uv = np.zeros_like(skin_uv_atlas)
    skin_uv[:, 0] = su0 + (skin_uv_atlas[:, 0] - u0) / max(u1 - u0, 1e-8) * (su1 - su0)
    skin_uv[:, 1] = sv0 + (skin_uv_atlas[:, 1] - v0) / max(v1 - v0, 1e-8) * (sv1 - sv0)
    skin_faces = faces[sts : sts + stc] - svs

    # Eye landmark centers from actual 3D eyeball meshes
    def part_center(name: str, default: list[float]) -> np.ndarray:
        pr = by_name.get(name)
        if not pr or int(pr["vertCount"]) == 0:
            return np.asarray(default, dtype=np.float32)
        vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
        return pos[vs : vs + vc].mean(axis=0).astype(np.float32)

    head_j = np.asarray(parts_doc["joints"].get("head", [0.0, 1.50, 0.0]), dtype=np.float32)
    eye_l = part_center("iris.L", [0.031, head_j[1] + 0.078, 0.129])
    eye_r = part_center("iris.R", [-0.031, head_j[1] + 0.078, 0.129])
    eye_y = 0.5 * (float(eye_l[1]) + float(eye_r[1]))
    eye_x = 0.5 * (abs(float(eye_l[0])) + abs(float(eye_r[0])))

    # Assemble combined render mesh (head+neck skin + 3D sclera/iris/pupil) for crisp clay guidance
    head_cut_y = float(head_j[1]) - 0.12
    keep_skin_f = (skin_pos[skin_faces[:, 0], 1] > head_cut_y) | (skin_pos[skin_faces[:, 1], 1] > head_cut_y) | (skin_pos[skin_faces[:, 2], 1] > head_cut_y)
    comb_pos = [skin_pos]
    comb_nrm = [skin_nrm]
    comb_col = [np.full((len(skin_pos), 3), 0.77, dtype=np.float32)]
    comb_idx = [skin_faces[keep_skin_f]]
    v_off = len(skin_pos)

    eye_colors = {
        "sclera.L": (0.96, 0.96, 0.97),
        "sclera.R": (0.96, 0.96, 0.97),
        "iris.L": (0.34, 0.44, 0.58),
        "iris.R": (0.34, 0.44, 0.58),
        "pupil.L": (0.06, 0.06, 0.08),
        "pupil.R": (0.06, 0.06, 0.08),
    }
    for ename, rgb in eye_colors.items():
        pr = by_name.get(ename)
        if not pr or int(pr["triCount"]) == 0:
            continue
        vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
        ts, tc = int(pr["triStart"]), int(pr["triCount"])
        comb_pos.append(pos[vs : vs + vc])
        comb_nrm.append(nrm[vs : vs + vc])
        comb_col.append(np.tile(np.asarray(rgb, dtype=np.float32), (vc, 1)))
        comb_idx.append((faces[ts : ts + tc] - vs) + v_off)
        v_off += vc

    head_top_y = float(skin_pos[skin_pos[:, 1] > head_cut_y, 1].max())
    target = np.array([0.0, eye_y - 0.018, 0.032], dtype=np.float32)
    ortho_scale = max(0.24, (head_top_y - (eye_y - 0.145)) * 1.18)

    return {
        "parts_doc": parts_doc,
        "skin_pos": skin_pos,
        "skin_nrm": skin_nrm,
        "skin_uv": skin_uv,
        "skin_faces": skin_faces,
        "head_faces": skin_faces[keep_skin_f],
        "comb_pos": np.concatenate(comb_pos, axis=0),
        "comb_nrm": np.concatenate(comb_nrm, axis=0),
        "comb_col": np.concatenate(comb_col, axis=0),
        "comb_idx": np.concatenate(comb_idx, axis=0),
        "head_j": head_j,
        "eye_l": eye_l,
        "eye_r": eye_r,
        "eye_y": eye_y,
        "eye_x": eye_x,
        "target": target,
        "ortho_scale": ortho_scale,
    }


def _rasterize_uv_surface(
    pos: np.ndarray,
    nrm: np.ndarray,
    uv: np.ndarray,
    faces: np.ndarray,
    tex_size: int,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Rasterize 3D (pos, normal, mask) into canonical MPFB2 [0,1]^2 UV texels."""
    uv_pos = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    uv_nrm = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    uv_mask = np.zeros((tex_size, tex_size), dtype=bool)
    k = float(tex_size - 1)
    u_px = uv[:, 0] * k
    v_px = uv[:, 1] * k

    for tri in faces:
        i0, i1, i2 = int(tri[0]), int(tri[1]), int(tri[2])
        x0, y0 = u_px[i0], v_px[i0]
        x1, y1 = u_px[i1], v_px[i1]
        x2, y2 = u_px[i2], v_px[i2]
        denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
        if abs(denom) < 1e-6:
            continue
        ix0 = max(0, int(math.floor(min(x0, x1, x2))))
        ix1 = min(tex_size - 1, int(math.ceil(max(x0, x1, x2))))
        iy0 = max(0, int(math.floor(min(y0, y1, y2))))
        iy1 = min(tex_size - 1, int(math.ceil(max(y0, y1, y2))))
        if ix1 < ix0 or iy1 < iy0:
            continue
        xs = np.arange(ix0, ix1 + 1, dtype=np.float32)[None, :]
        ys = np.arange(iy0, iy1 + 1, dtype=np.float32)[:, None]
        w0 = ((y1 - y2) * (xs - x2) + (x2 - x1) * (ys - y2)) / denom
        w1 = ((y2 - y0) * (xs - x2) + (x0 - x2) * (ys - y2)) / denom
        w2 = 1.0 - w0 - w1
        inside = (w0 >= -1e-3) & (w1 >= -1e-3) & (w2 >= -1e-3)
        if not np.any(inside):
            continue
        yy, xx = np.where(inside)
        gx, gy = xx + ix0, yy + iy0
        a0, a1, a2 = w0[yy, xx][:, None], w1[yy, xx][:, None], w2[yy, xx][:, None]
        uv_pos[gy, gx] = a0 * pos[i0] + a1 * pos[i1] + a2 * pos[i2]
        nn = a0 * nrm[i0] + a1 * nrm[i1] + a2 * nrm[i2]
        nl = np.maximum(np.linalg.norm(nn, axis=1, keepdims=True), 1e-8)
        uv_nrm[gy, gx] = nn / nl
        uv_mask[gy, gx] = True
    return uv_pos, uv_nrm, uv_mask


def _build_anatomical_uv_masks(
    uv_pos: np.ndarray,
    uv_mask: np.ndarray,
    eye_l: np.ndarray,
    eye_r: np.ndarray,
) -> dict[str, np.ndarray]:
    """Compute exact, smooth anatomical region masks directly from 3D MPFB2 head positions."""
    eye_y = 0.5 * (float(eye_l[1]) + float(eye_r[1]))
    eye_x = 0.5 * (abs(float(eye_l[0])) + abs(float(eye_r[0])))
    eye_z = 0.5 * (float(eye_l[2]) + float(eye_r[2]))
    px, py, pz = uv_pos[:, :, 0], uv_pos[:, :, 1], uv_pos[:, :, 2]

    # Measure nose tip & mouth center from actual 3D face geometry for rock-solid accuracy
    front_mid = uv_mask & (np.abs(px) < 0.014) & (py > eye_y - 0.060) & (py < eye_y + 0.005) & (pz > eye_z - 0.01)
    if np.any(front_mid):
        nose_tip_idx = np.argmax(np.where(front_mid, pz, -9.0))
        nt_y = float(py.flat[nose_tip_idx])
        nt_z = float(pz.flat[nose_tip_idx])
    else:
        nt_y, nt_z = eye_y - 0.036, eye_z + 0.022

    # Mouth lies directly below nose tip by ~0.028m
    mouth_y = nt_y - 0.028

    def smooth_mask(raw: np.ndarray, sigma: float = 3.5) -> np.ndarray:
        m = gaussian_filter((raw & uv_mask).astype(np.float32), sigma=sigma)
        return np.clip(m, 0.0, 1.0) * uv_mask.astype(np.float32)

    # 1. Eyes (upper/lower eyelid rim, lashes, socket crease — excludes brow arch above!)
    el_dx = (px - eye_l[0]) / 0.021
    el_dy = (py - (eye_y + 0.001)) / 0.013
    er_dx = (px - eye_r[0]) / 0.021
    er_dy = (py - (eye_y + 0.001)) / 0.013
    eyes_raw = ((el_dx**2 + el_dy**2 <= 1.0) | (er_dx**2 + er_dy**2 <= 1.0)) & (pz > eye_z - 0.030)

    # 2. Brows (clean brow arch strictly above upper eyelid crease!)
    bl_dx = (px - (eye_x + 0.002)) / 0.024
    bl_dy = (py - (eye_y + 0.022)) / 0.0105
    br_dx = (px + (eye_x + 0.002)) / 0.024
    br_dy = (py - (eye_y + 0.022)) / 0.0105
    brows_raw = ((bl_dx**2 + bl_dy**2 <= 1.0) | (br_dx**2 + br_dy**2 <= 1.0)) & (pz > eye_z - 0.025) & (~eyes_raw)

    # 3. Lips (tight anatomical vermilion ellipse around mouth_y, clear of nose above & chin below)
    lip_dx = px / 0.030
    lip_dy = (py - mouth_y) / 0.0145
    lips_raw = (lip_dx**2 + lip_dy**2 <= 1.0) & (pz > eye_z - 0.020)

    # 4. Nose (bridge + tip + alae/nostrils + upper philtrum)
    nose_bridge = (np.abs(px) < 0.015) & (py > nt_y - 0.010) & (py < eye_y + 0.010) & (pz > eye_z - 0.005)
    nose_tip = ((px / 0.021)**2 + ((py - (nt_y - 0.002)) / 0.015)**2 <= 1.0) & (pz > eye_z - 0.010)
    nose_raw = (nose_bridge | nose_tip) & (~eyes_raw) & (~lips_raw)

    # 5. Complexion (cheeks, temples, jawline, ears — excluding eyes/brows/lips/nose core)
    cheek_l = ((px - 0.044) / 0.028)**2 + ((py - (eye_y - 0.028)) / 0.028)**2 <= 1.0
    cheek_r = ((px + 0.044) / 0.028)**2 + ((py - (eye_y - 0.028)) / 0.028)**2 <= 1.0
    chin = (px / 0.026)**2 + ((py - (mouth_y - 0.024)) / 0.016)**2 <= 1.0
    ears = (np.abs(px) > 0.068) & (py > eye_y - 0.055) & (py < eye_y + 0.025) & (pz < eye_z - 0.035)
    complexion_raw = (cheek_l | cheek_r | chin | ears) & (~eyes_raw) & (~brows_raw) & (~lips_raw)

    # 6. Neutral skin reference sample zone (upper forehead + outer jaw, free of features)
    skin_ref = uv_mask & (np.abs(px) < 0.045) & (py > eye_y + 0.038) & (py < eye_y + 0.072) & (pz > eye_z - 0.02)

    return {
        "eyes": smooth_mask(eyes_raw, sigma=2.8),
        "brows": smooth_mask(brows_raw, sigma=2.2),
        "lips": smooth_mask(lips_raw, sigma=2.6),
        "nose": smooth_mask(nose_raw, sigma=3.5),
        "complexion": smooth_mask(complexion_raw, sigma=5.5),
        "skin_ref": skin_ref,
        "meta": {"eye_y": eye_y, "eye_x": eye_x, "eye_z": eye_z, "nose_tip_y": nt_y, "mouth_y": mouth_y},
    }


def _bake_face_grid_to_canonical_uv(
    ctx: dict[str, Any],
    painted_grid: Image.Image,
    cams: list[dict[str, Any]],
    depth_maps: list[np.ndarray],
    clay_alphas: list[np.ndarray],
    tex_size: int = 1024,
) -> tuple[np.ndarray, np.ndarray, list[float]]:
    """Project 4 painted face quadrants into canonical MPFB2 [0,1]^2 skin UV space."""
    q_size = depth_maps[0].shape[0]
    gw, gh = painted_grid.size
    hqw, hqh = gw // 2, gh // 2
    boxes = [(0, 0, hqw, hqh), (hqw, 0, gw, hqh), (0, hqh, hqw, gh), (hqw, hqh, gw, gh)]

    views_rgb: list[np.ndarray] = []
    ious: list[float] = []
    for box, ca in zip(boxes, clay_alphas):
        q = painted_grid.crop(box).resize((q_size, q_size), Image.LANCZOS).convert("RGBA")
        arr = np.asarray(q, dtype=np.uint8)
        rgb = arr[:, :, :3].astype(np.float32)
        pa = (arr[:, :, 3] > 20) & ~((rgb[:, :, 0] > 246) & (rgb[:, :, 1] > 246) & (rgb[:, :, 2] > 246))
        inter = np.logical_and(pa, ca).sum()
        union = np.logical_or(pa, ca).sum()
        ious.append(round(float(inter / max(union, 1)), 4))
        views_rgb.append(rgb)

    uv_pos, uv_nrm, uv_mask = _rasterize_uv_surface(ctx["skin_pos"], ctx["skin_nrm"], ctx["skin_uv"], ctx["head_faces"], tex_size)
    gy, gx = np.where(uv_mask)
    pts = uv_pos[gy, gx]
    nrms = uv_nrm[gy, gx]

    span = float(ctx["ortho_scale"])
    z_min, z_max = -span * 1.2, span * 1.2
    eps_depth = span * 0.025

    accum = np.zeros((len(pts), 3), dtype=np.float32)
    wsum = np.zeros(len(pts), dtype=np.float32)

    for vi, (cam, v_rgb, d16) in enumerate(zip(cams, views_rgb, depth_maps)):
        target = np.asarray(cam["target"], dtype=np.float32)
        loc = np.asarray(cam["location"], dtype=np.float32)
        right = np.asarray(cam["right"], dtype=np.float32)
        up = np.asarray(cam["up"], dtype=np.float32)
        v_to_cam = np.asarray(cam["v_to_cam"], dtype=np.float32)
        ortho = float(cam["ortho_scale"])

        u = ((pts @ right) - float(loc @ right)) / ortho + 0.5
        v = 0.5 - ((pts @ up) - float(loc @ up)) / ortho
        pz = (pts @ v_to_cam) - float(target @ v_to_cam)
        px_f = u * q_size - 0.5
        py_f = v * q_size - 0.5
        px_i = np.rint(px_f).astype(np.int32)
        py_i = np.rint(py_f).astype(np.int32)
        in_b = (px_i >= 0) & (px_i < q_size) & (py_i >= 0) & (py_i < q_size)
        if not np.any(in_b):
            continue
        idx = np.where(in_b)[0]
        d_raw = d16[py_i[idx], px_i[idx]]
        vis = d_raw > 0
        z_ref = z_min + (d_raw.astype(np.float32) / 65535.0) * (z_max - z_min)
        ndotv = (nrms[idx] @ v_to_cam).astype(np.float32)
        ok = vis & (pz[idx] >= z_ref - eps_depth) & (ndotv > 0.12)
        if not np.any(ok):
            continue
        oidx = idx[ok]
        # Prefer front view (vi==0) strongly on front features for ultra-crisp symmetry/alignment
        view_boost = 1.6 if vi == 0 else 1.0
        w = (ndotv[ok] ** 5.0) * view_boost
        # Bilinear sample from painted view
        x0 = np.clip(np.floor(px_f[oidx]).astype(np.int32), 0, q_size - 1)
        y0 = np.clip(np.floor(py_f[oidx]).astype(np.int32), 0, q_size - 1)
        x1 = np.clip(x0 + 1, 0, q_size - 1)
        y1 = np.clip(y0 + 1, 0, q_size - 1)
        fx = (px_f[oidx] - x0)[:, None]
        fy = (py_f[oidx] - y0)[:, None]
        c = (
            v_rgb[y0, x0] * (1 - fx) * (1 - fy)
            + v_rgb[y0, x1] * fx * (1 - fy)
            + v_rgb[y1, x0] * (1 - fx) * fy
            + v_rgb[y1, x1] * fx * fy
        )
        accum[oidx] += c * w[:, None]
        wsum[oidx] += w

    baked = np.zeros((tex_size, tex_size, 3), dtype=np.float32)
    seen = np.zeros((tex_size, tex_size), dtype=bool)
    good = wsum > 1e-6
    baked[gy[good], gx[good]] = accum[good] / wsum[good, None]
    seen[gy[good], gx[good]] = True

    # Nearest-neighbor fill inside head mask for occluded tiny creases
    if np.any(seen):
        _, (ni, nj) = distance_transform_edt(~seen, return_indices=True)
        fill = uv_mask & (~seen)
        baked[fill] = baked[ni[fill], nj[fill]]
    return baked, uv_pos, uv_mask, ious


def cmd_extract(args: argparse.Namespace) -> None:
    asset_dir = Path(args.asset_dir).resolve()
    faces_dir = Path(args.faces_dir).resolve()
    work_dir = Path(args.work_dir).resolve()
    work_dir.mkdir(parents=True, exist_ok=True)
    for sub in ("eyes", "brows", "lips", "nose", "complexion", "irises"):
        (faces_dir / sub).mkdir(parents=True, exist_ok=True)

    ctx = _extract_head_context(asset_dir)
    q_size = 512
    span = float(ctx["ortho_scale"])
    z_min, z_max = -span * 1.2, span * 1.2

    cams = []
    clay_imgs = []
    depth_maps = []
    clay_alphas = []
    for yaw, pitch in zip(FACE_YAWS, FACE_PITCHES):
        cam = make_ortho_camera(ctx["target"], span, yaw, pitch, dist=1.2)
        rgb, _, d16 = rasterize_ortho(
            ctx["comb_pos"], ctx["comb_nrm"], ctx["comb_col"], ctx["comb_idx"],
            cam, q_size, z_min, z_max, bg_rgb=(255, 255, 255),
        )
        cams.append(cam)
        clay_imgs.append(Image.fromarray(rgb, "RGB"))
        depth_maps.append(d16)
        clay_alphas.append(d16 > 0)

    clay_grid = Image.new("RGB", (q_size * 2, q_size * 2), (255, 255, 255))
    for i, im in enumerate(clay_imgs):
        clay_grid.paste(im, ((i % 2) * q_size, (i // 2) * q_size))
    clay_path = work_dir / "face_clay_2x2.png"
    clay_grid.save(clay_path)

    painted_path = work_dir / "face_painted_2x2.png"
    resp_id = "reused"
    if not (args.reuse_painted and painted_path.is_file()):
        style_refs = [Path(sr).resolve() for sr in args.style_ref]
        clay_idx = 2 + len(style_refs)
        prompt = (
            f"Image 1 is the CHARACTER FACE & STYLE REFERENCE. "
            f"Repaint the 2x2 grid of four zoomed-in BALD 3D clay head closeups in Image {clay_idx} "
            f"(top-left Front 0°, top-right 3/4 Right +32°, bottom-left 3/4 Left -32°, bottom-right Profile +68°) "
            f"as: {args.face_desc}. "
            "CRITICAL ANATOMICAL PIXEL LOCK: Image "
            f"{clay_idx} already shows the EXACT sculpted 3D eyeballs (white sclera, grey iris, black pupil) seated inside the 3D eyelids, "
            "as well as the exact 3D nose bridge, nostrils, and sculpted upper/lower lips. "
            "Paint eyelashes, eyelid creases, eyebrows, nose contour, and lips DIRECTLY ON TOP OF those exact 3D sculpted eyelids, brow ridges, nose, and lips — "
            "DO NOT move, lower, raise, or resize the eyes, nose, or mouth by even 2 pixels! "
            "Keep the head 100% BALD with clean smooth bare skin on the forehead, scalp, temples, and ears (NO painted hair or hair shadows anywhere). "
            "Even flat neutral studio lighting with zero cast shadows, zero grid lines, zero text, on a fully transparent background."
        )
        if args.prompt:
            prompt += " " + args.prompt
        resp_id = _call_nb3_paint(
            Path(args.concept).resolve(),
            clay_path,
            painted_path,
            prompt,
            style_refs=style_refs,
            image_size=args.image_size,
        )

    painted_im = Image.open(painted_path).convert("RGBA")
    tex_size = int(args.tex_size)
    baked, uv_pos, uv_mask, ious = _bake_face_grid_to_canonical_uv(ctx, painted_im, cams, depth_maps, clay_alphas, tex_size=tex_size)

    # Save raw canonical baked face preview for diagnostics
    Image.fromarray(np.clip(baked, 0, 255).astype(np.uint8), "RGB").save(work_dir / "canonical_face_baked.png")

    masks = _build_anatomical_uv_masks(uv_pos, uv_mask, ctx["eye_l"], ctx["eye_r"])
    sref = masks["skin_ref"]
    if np.any(sref):
        base_rgb = np.median(baked[sref], axis=0).astype(np.float32)
    else:
        base_rgb = np.array([218.0, 170.0, 146.0], dtype=np.float32)
    base_rgb = np.maximum(base_rgb, 24.0)

    # Compute relative color delta & ratio against the neutral forehead skin tone
    ratio = np.clip(baked / base_rgb[None, None, :], 0.15, 1.95)
    delta = baked - base_rgb[None, None, :]
    delta_mag = np.linalg.norm(delta, axis=2)

    pack_id = args.id
    label = args.label or pack_id
    saved_entries: list[dict[str, Any]] = []

    def write_layer(slot: str, rgba: np.ndarray, blend_mode: str, default_tint: str = "#ffffff") -> None:
        out_p = faces_dir / slot / f"{pack_id}.png"
        Image.fromarray(np.clip(rgba, 0, 255).astype(np.uint8), "RGBA").save(out_p)
        saved_entries.append({
            "id": pack_id,
            "slot": slot,
            "label": label,
            "file": f"{slot}/{pack_id}.png",
            "blendMode": blend_mode,
            "defaultTint": default_tint,
            "tags": [t.strip() for t in args.tags.split(",") if t.strip()],
            "source": "nb3-face-closeup",
        })

    # 1. EYES (lash line, upper/lower lid crease, socket shading — tone-adaptive alpha where it diverges from base skin)
    m_eyes = masks["eyes"]
    # Keep pixels that are noticeably darker/warmer/cooler than base skin (lashes, crease, socket)
    eye_diff = np.clip((delta_mag - 9.0) / 36.0, 0.0, 1.0)
    eye_a = np.clip(m_eyes * np.maximum(eye_diff, 0.0) * 1.15, 0.0, 1.0)
    # Express color as neutral-128 ratio multiply for seamless cross-skintone blending!
    eye_rgb = np.clip(ratio * 128.0, 0.0, 255.0)
    eye_rgba = np.concatenate([eye_rgb, (eye_a * 255.0)[:, :, None]], axis=2)
    write_layer("eyes", eye_rgba, "shade-ratio")

    # 2. BROWS (pure tintable alpha mask extracted from brow darkness relative to base skin!)
    m_brows = masks["brows"]
    luma_base = float(0.299 * base_rgb[0] + 0.587 * base_rgb[1] + 0.114 * base_rgb[2])
    luma_cur = 0.299 * baked[:, :, 0] + 0.587 * baked[:, :, 1] + 0.114 * baked[:, :, 2]
    darkness = np.clip((luma_base - luma_cur - 10.0) / max(luma_base * 0.52, 24.0), 0.0, 1.0)
    brow_a = np.clip(m_brows * (darkness ** 0.85) * 1.25, 0.0, 1.0)
    # Sample dominant brow color as defaultTint
    if np.any(brow_a > 0.35):
        b_med = np.median(baked[brow_a > 0.35], axis=0)
        brow_hex = "#{:02x}{:02x}{:02x}".format(int(b_med[0]), int(b_med[1]), int(b_med[2]))
    else:
        brow_hex = "#5a3d28"
    brow_rgba = np.zeros((tex_size, tex_size, 4), dtype=np.float32)
    brow_rgba[:, :, :3] = 255.0
    brow_rgba[:, :, 3] = brow_a * 255.0
    write_layer("brows", brow_rgba, "tint-alpha", default_tint=brow_hex)

    # 3. LIPS (vermilion & crease locked to exact MPFB2 lip vertices — direct RGBA with smooth edge fade)
    m_lips = masks["lips"]
    # Emphasize red/dark lip pixels over surrounding skin so feathering stops cleanly at the lip border
    lip_chroma = np.clip((delta[:, :, 0] * 0.5 - delta[:, :, 1] * 0.65 - delta[:, :, 2] * 0.45 + delta_mag * 0.45 - 8.0) / 34.0, 0.0, 1.0)
    lip_a = np.clip(m_lips * np.maximum(lip_chroma, m_lips * 0.55) * 1.1, 0.0, 1.0)
    if np.any(lip_a > 0.4):
        l_med = np.median(baked[lip_a > 0.4], axis=0)
        lip_hex = "#{:02x}{:02x}{:02x}".format(int(l_med[0]), int(l_med[1]), int(l_med[2]))
    else:
        lip_hex = "#b86b5e"
    lip_rgba = np.concatenate([baked, (lip_a * 255.0)[:, :, None]], axis=2)
    write_layer("lips", lip_rgba, "lip-blend", default_tint=lip_hex)

    # 4. NOSE (tone-adaptive neutral-128 ratio shading of bridge highlight, tip, alae & nostrils)
    m_nose = masks["nose"]
    nose_diff = np.clip((delta_mag - 5.0) / 30.0, 0.0, 1.0)
    nose_a = np.clip(m_nose * np.maximum(nose_diff, m_nose * 0.45), 0.0, 1.0)
    nose_rgb = np.clip(ratio * 128.0, 0.0, 255.0)
    nose_rgba = np.concatenate([nose_rgb, (nose_a * 255.0)[:, :, None]], axis=2)
    write_layer("nose", nose_rgba, "shade-ratio")

    # 5. COMPLEXION (cheeks, ears, chin tone-adaptive blush & contour)
    m_comp = masks["complexion"]
    comp_diff = np.clip((delta_mag - 6.0) / 34.0, 0.0, 1.0)
    comp_a = np.clip(m_comp * comp_diff * 0.90, 0.0, 1.0)
    comp_rgb = np.clip(ratio * 128.0, 0.0, 255.0)
    comp_rgba = np.concatenate([comp_rgb, (comp_a * 255.0)[:, :, None]], axis=2)
    write_layer("complexion", comp_rgba, "shade-ratio")

    # Update packages/parahuman-data/faces/index.json
    _upsert_faces_index(faces_dir, saved_entries)
    print(json.dumps({
        "ok": True,
        "mode": "extract",
        "id": pack_id,
        "ious": ious,
        "meanIou": round(float(np.mean(ious)), 4),
        "baseRgb": [round(float(x), 1) for x in base_rgb],
        "layers": [e["file"] for e in saved_entries],
        "responseId": resp_id,
    }))


def _upsert_faces_index(faces_dir: Path, new_entries: list[dict[str, Any]]) -> None:
    idx_path = faces_dir / "index.json"
    if idx_path.is_file():
        doc = json.loads(idx_path.read_text(encoding="utf-8"))
    else:
        doc = {"schema": "parahuman-faces-index/1", "layers": []}
    existing = doc.get("layers", [])
    keys = {(e["slot"], e["id"]) for e in new_entries}
    merged = [e for e in existing if (e["slot"], e["id"]) not in keys] + new_entries
    merged.sort(key=lambda e: (e["slot"], e["id"]))
    doc["layers"] = merged
    idx_path.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")


def cmd_build_procedural(args: argparse.Namespace) -> None:
    """Generate crisp reusable iris textures + procedural complexion extras (freckles, scars, war paint)."""
    asset_dir = Path(args.asset_dir).resolve()
    faces_dir = Path(args.faces_dir).resolve()
    for sub in ("irises", "complexion"):
        (faces_dir / sub).mkdir(parents=True, exist_ok=True)

    entries: list[dict[str, Any]] = []

    # ── 1. Reusable 128x128 Iris textures (mapped around Three.js SphereGeometry front pole u=0.25, v=0.5) ──
    # Note: In buildMpfbEyes, iris is a SphereGeometry flattened in Z, centered in front of sclera (+Z pole is u=0.25, v=0.5).
    # We generate grayscale luminance-normalized iris maps so `eyeColor` tints them cleanly to any color!
    S = 128
    yy, xx = np.mgrid[0:S, 0:S].astype(np.float32)
    u = xx / (S - 1)
    v = yy / (S - 1)
    # Angular distance from +Z pole (theta = 0 at u=0.25, v=0.5)
    lon = (u - 0.25) * 2.0 * math.pi
    lat = (0.5 - v) * math.pi
    # Spherical direction on unit sphere facing +Z
    dx = np.cos(lat) * np.sin(lon)
    dy = np.sin(lat)
    dz = np.cos(lat) * np.cos(lon)
    r_front = np.sqrt(dx**2 + dy**2)
    ang = np.arctan2(dy, dx)

    def save_iris(iid: str, label: str, val: np.ndarray, spec: np.ndarray, tags: list[str]) -> None:
        rgb = np.repeat(np.clip(val[:, :, None] * 255.0, 0, 255), 3, axis=2)
        rgb = np.clip(rgb + spec[:, :, None] * 140.0, 0, 255).astype(np.uint8)
        out_p = faces_dir / "irises" / f"{iid}.png"
        Image.fromarray(rgb, "RGB").save(out_p)
        entries.append({
            "id": iid,
            "slot": "irises",
            "label": label,
            "file": f"irises/{iid}.png",
            "blendMode": "iris-tint",
            "defaultTint": "#4d78b0",
            "tags": tags,
            "source": "procedural-iris",
        })

    # Amiga Crisp Pixel Iris (bold dark limbal ring, rich radial fibers, crisp dark central pupil + white glint)
    fibers = 0.5 + 0.5 * np.cos(ang * 14.0 + np.sin(ang * 5.0) * 0.6)
    base_i = np.where(dz > 0, 0.60 + 0.28 * fibers * (1.0 - np.abs(r_front - 0.56) * 1.3), 0.22)
    limbal = np.clip((0.92 - r_front) / 0.16, 0.16, 1.0)
    inner_ring = 0.82 + 0.22 * np.exp(-((r_front - 0.44) / 0.14) ** 2)
    pupil_mask = np.clip((r_front - 0.24) / 0.06, 0.06, 1.0)
    amiga_val = np.clip(base_i * limbal * inner_ring * pupil_mask, 0.05, 0.90)
    amiga_val = np.round(amiga_val * 6.0) / 6.0
    glint1 = ((dx + 0.24)**2 + (dy - 0.24)**2 < 0.11**2) & (dz > 0)
    glint2 = ((dx - 0.20)**2 + (dy + 0.20)**2 < 0.055**2) & (dz > 0)
    save_iris("amiga-crisp", "Amiga Pixel Iris", amiga_val, (glint1 | glint2).astype(np.float32), ["amiga", "pixel", "crisp"])

    # Painterly Soft Iris (rich radial gradient + warm inner ring + dark pupil + soft glint)
    fibers_s = 0.5 + 0.5 * np.cos(ang * 24.0) * 0.5 + 0.25 * np.cos(ang * 9.0 + 1.1)
    soft_val = np.clip((0.58 + 0.28 * fibers_s) * np.clip((0.96 - r_front) / 0.22, 0.18, 1.0) * pupil_mask, 0.06, 0.88)
    glint_s = np.exp(-(((dx + 0.23)**2 + (dy - 0.23)**2) / (0.10**2))) * (dz > 0)
    save_iris("painterly-soft", "Painterly Detailed Iris", soft_val, glint_s.astype(np.float32), ["painterly", "soft"])

    # Heroic Bright Ring (high-contrast luminous inner ring + dark pupil)
    ring_val = np.clip((0.46 + 0.44 * np.exp(-((r_front - 0.50) / 0.16) ** 2)) * np.clip((0.90 - r_front) / 0.14, 0.14, 1.0) * pupil_mask, 0.05, 0.90)
    save_iris("bright-ring", "Heroic Luminous Ring", ring_val, glint1.astype(np.float32), ["heroic", "luminous"])

    # ── 2. Procedural Complexion Extras in Canonical MPFB2 [0,1]^2 UV Space ──
    ctx = _extract_head_context(asset_dir)
    tex_size = 1024
    uv_pos, _, uv_mask = _rasterize_uv_surface(ctx["skin_pos"], ctx["skin_nrm"], ctx["skin_uv"], ctx["head_faces"], tex_size)
    masks = _build_anatomical_uv_masks(uv_pos, uv_mask, ctx["eye_l"], ctx["eye_r"])
    px, py, pz = uv_pos[:, :, 0], uv_pos[:, :, 1], uv_pos[:, :, 2]
    eye_y = masks["meta"]["eye_y"]
    eye_z = masks["meta"]["eye_z"]
    nt_y = masks["meta"]["nose_tip_y"]

    def save_comp(cid: str, label: str, rgba: np.ndarray, blend_mode: str, tags: list[str], tint: str = "#ffffff") -> None:
        out_p = faces_dir / "complexion" / f"{cid}.png"
        Image.fromarray(np.clip(rgba, 0, 255).astype(np.uint8), "RGBA").save(out_p)
        entries.append({
            "id": cid,
            "slot": "complexion",
            "label": label,
            "file": f"complexion/{cid}.png",
            "blendMode": blend_mode,
            "defaultTint": tint,
            "tags": tags,
            "source": "procedural-canonical",
        })

    # Freckles across nose bridge & upper cheeks
    rng = np.random.default_rng(42)
    f_zone = uv_mask & (np.abs(px) < 0.058) & (py > nt_y - 0.015) & (py < eye_y - 0.008) & (pz > eye_z - 0.025)
    f_pts = np.where(f_zone)
    freck = np.zeros((tex_size, tex_size), dtype=np.float32)
    if len(f_pts[0]) > 0:
        pick = rng.choice(len(f_pts[0]), size=min(140, len(f_pts[0])), replace=False)
        for pi in pick:
            cy, cx = int(f_pts[0][pi]), int(f_pts[1][pi])
            rad = int(rng.integers(1, 3))
            y0, y1 = max(0, cy - rad), min(tex_size, cy + rad + 1)
            x0, x1 = max(0, cx - rad), min(tex_size, cx + rad + 1)
            freck[y0:y1, x0:x1] = np.maximum(freck[y0:y1, x0:x1], float(rng.uniform(0.45, 0.85)))
    freck = gaussian_filter(freck, sigma=0.7) * uv_mask
    freck_rgba = np.zeros((tex_size, tex_size, 4), dtype=np.float32)
    freck_rgba[:, :, 0] = 96.0
    freck_rgba[:, :, 1] = 74.0
    freck_rgba[:, :, 2] = 62.0
    freck_rgba[:, :, 3] = np.clip(freck * 210.0, 0, 255)
    save_comp("freckles", "Nose & Cheek Freckles", freck_rgba, "shade-ratio", ["freckles", "warm"])

    # Battle Scar across left cheek/brow
    # Line from (-0.018, eye_y + 0.015) to (-0.048, nt_y - 0.028)
    ax, ay = -0.020, eye_y + 0.018
    bx, by = -0.046, nt_y - 0.026
    abx, aby = bx - ax, by - ay
    ab2 = abx**2 + aby**2 + 1e-9
    t_s = np.clip(((px - ax) * abx + (py - ay) * aby) / ab2, 0.0, 1.0)
    dist_s = np.hypot(px - (ax + t_s * abx), py - (ay + t_s * aby))
    taper = np.sin(t_s * math.pi)
    scar_w = 0.0024 * np.maximum(taper, 0.15)
    scar_core = np.clip(1.0 - dist_s / np.maximum(scar_w, 1e-5), 0.0, 1.0) * (pz > eye_z - 0.025) * uv_mask
    scar_halo = np.clip(1.0 - np.abs(dist_s - scar_w * 1.1) / (0.0022), 0.0, 1.0) * (pz > eye_z - 0.025) * uv_mask
    scar_rgba = np.zeros((tex_size, tex_size, 4), dtype=np.float32)
    # Pale raised scar center + slightly darker/pink border in neutral-128 ratio space
    scar_rgba[:, :, 0] = 128.0 + scar_core * 42.0 - scar_halo * 16.0
    scar_rgba[:, :, 1] = 128.0 + scar_core * 28.0 - scar_halo * 28.0
    scar_rgba[:, :, 2] = 128.0 + scar_core * 26.0 - scar_halo * 26.0
    scar_rgba[:, :, 3] = np.clip(np.maximum(scar_core, scar_halo * 0.7) * 235.0, 0, 255)
    save_comp("scar-cheek", "Cheek & Brow Battle Scar", scar_rgba, "shade-ratio", ["scar", "veteran", "warrior"])

    # Warm Rosy Cheeks
    c_l = np.exp(-(((px - 0.042) / 0.022)**2 + ((py - (eye_y - 0.024)) / 0.017)**2))
    c_r = np.exp(-(((px + 0.042) / 0.022)**2 + ((py - (eye_y - 0.024)) / 0.017)**2))
    rosy = np.clip((c_l + c_r) * (pz > eye_z - 0.03) * uv_mask, 0.0, 1.0)
    rosy_rgba = np.zeros((tex_size, tex_size, 4), dtype=np.float32)
    rosy_rgba[:, :, 0] = 148.0
    rosy_rgba[:, :, 1] = 104.0
    rosy_rgba[:, :, 2] = 104.0
    rosy_rgba[:, :, 3] = rosy * 155.0
    save_comp("rosy-cheeks", "Rosy Cheek Blush", rosy_rgba, "shade-ratio", ["blush", "warm"])

    # War Paint (bold warrior twin cheek stripes)
    stripe1 = (np.abs(py - (eye_y - 0.020)) < 0.0045) & (np.abs(px) > 0.024) & (np.abs(px) < 0.064) & (pz > eye_z - 0.035)
    stripe2 = (np.abs(py - (eye_y - 0.031)) < 0.0038) & (np.abs(px) > 0.028) & (np.abs(px) < 0.060) & (pz > eye_z - 0.035)
    wp = gaussian_filter(((stripe1 | stripe2) & uv_mask).astype(np.float32), sigma=1.1) * uv_mask
    wp_rgba = np.zeros((tex_size, tex_size, 4), dtype=np.float32)
    wp_rgba[:, :, 0] = 255.0
    wp_rgba[:, :, 1] = 255.0
    wp_rgba[:, :, 2] = 255.0
    wp_rgba[:, :, 3] = np.clip(wp * 235.0, 0, 255)
    save_comp("war-paint", "Warrior Cheek Stripes", wp_rgba, "tint-alpha", ["warpaint", "warrior"], tint="#2b4d6e")

    _upsert_faces_index(faces_dir, entries)
    print(json.dumps({"ok": True, "mode": "build-procedural", "added": [e["file"] for e in entries]}))


def _apply_layer(base: np.ndarray, layer_rgba: np.ndarray, blend_mode: str, tint_hex: str = "#ffffff", opacity: float = 1.0) -> np.ndarray:
    """Composite one canonical-UV face layer onto base RGB (float32 [0..255]) — matches browser TS compositor."""
    if layer_rgba.shape[:2] != base.shape[:2]:
        im = Image.fromarray(np.clip(layer_rgba, 0, 255).astype(np.uint8), "RGBA")
        im = im.resize((base.shape[1], base.shape[0]), Image.NEAREST)
        layer_rgba = np.asarray(im, dtype=np.float32)
    rgb = layer_rgba[:, :, :3]
    a = np.clip((layer_rgba[:, :, 3] / 255.0) * opacity, 0.0, 1.0)[:, :, None]

    if blend_mode == "shade-ratio":
        # Neutral-128 ratio multiply: 128 = 1.0x, <128 darkens, >128 brightens proportionally to skin tone!
        mod = np.clip(base * (rgb / 128.0), 0.0, 255.0)
        return base * (1.0 - a) + mod * a
    if blend_mode == "tint-alpha":
        tint = _parse_hex_rgb(tint_hex, (72, 48, 34))[None, None, :]
        src = tint * (rgb / 255.0)
        return base * (1.0 - a) + src * a
    if blend_mode == "lip-blend":
        tint = _parse_hex_rgb(tint_hex, (255, 255, 255))[None, None, :]
        if tint_hex.lower() != "#ffffff":
            # Shift lip hue softly toward requested lip tint while preserving painted shading/specular
            luma = (0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2])[:, :, None] / 145.0
            src = np.clip(tint * np.clip(luma, 0.35, 1.45), 0.0, 255.0)
        else:
            src = rgb
        return base * (1.0 - a) + src * a
    # Standard alpha-over
    return base * (1.0 - a) + rgb * a


def _quantize_amiga_pixel(rgb: np.ndarray, levels: int = 8) -> np.ndarray:
    """Crisp 4x4 ordered Bayer dithering pass for retro Amiga / VGA pixel-art skin crunch."""
    bayer4 = (np.array([
        [0, 8, 2, 10],
        [12, 4, 14, 6],
        [3, 11, 1, 9],
        [15, 7, 13, 5],
    ], dtype=np.float32) / 16.0 - 0.5)
    h, w = rgb.shape[:2]
    tile = np.tile(bayer4, (h // 4 + 1, w // 4 + 1))[:h, :w, None]
    step = 255.0 / float(levels)
    # Subtle 12-level stepped crunch on skin so it matches crisp pixel-art garments without harsh banding on cheeks
    return np.clip(np.round((rgb + tile * step * 0.45) / step) * step, 0.0, 255.0)


def cmd_compose(args: argparse.Namespace) -> None:
    """Composite procedural skin_base + selected canonical face layers into canonical PNG and/or export atlas."""
    faces_dir = Path(args.faces_dir).resolve()
    idx_doc = json.loads((faces_dir / "index.json").read_text(encoding="utf-8"))
    lookup = {(e["slot"], e["id"]): e for e in idx_doc.get("layers", [])}

    base_im = Image.open(args.skin_base).convert("RGB")
    target_sz = int(args.size) if args.size else base_im.width
    # If skin_base was exported in packed atlas layout (e.g. orbit/skin/skin_base.png with layout="export"),
    # invert the exact (uvRect <-> uvSource) mapping back into canonical MPFB2 [0,1]^2 space so we never
    # double-apply uvSource when patching back into orbit/vdtm/texture.png!
    if args.asset_dir and args.skin_layout != "canonical":
        skin_json_p = Path(args.skin_base).resolve().with_name("skin.json")
        is_packed = args.skin_layout == "export"
        if args.skin_layout == "auto" and skin_json_p.is_file():
            try:
                is_packed = json.loads(skin_json_p.read_text(encoding="utf-8")).get("layout") == "export"
            except Exception:
                pass
        if is_packed:
            parts_doc = json.loads((Path(args.asset_dir).resolve() / "orbit" / "vdtm" / "parametric_parts.json").read_text(encoding="utf-8"))
            pr_skin = next(pr for pr in parts_doc["part_ranges"] if pr["name"] == "body.skin")
            u0, v0, u1, v1 = [float(x) for x in pr_skin["uvRect"]]
            su0, sv0, su1, sv1 = [float(x) for x in pr_skin.get("uvSource", [0.0, 0.0, 1.0, 1.0])]
            bw, bh = base_im.size
            tile = base_im.crop((int(round(u0 * bw)), int(round(v0 * bh)), int(round(u1 * bw)), int(round(v1 * bh))))
            dx0, dy0 = int(round(su0 * target_sz)), int(round(sv0 * target_sz))
            dx1, dy1 = max(dx0 + 1, int(round(su1 * target_sz))), max(dy0 + 1, int(round(sv1 * target_sz)))
            canon = Image.new("RGB", (target_sz, target_sz), (0, 0, 0))
            canon.paste(tile.resize((dx1 - dx0, dy1 - dy0), Image.LANCZOS), (dx0, dy0))
            base_im = canon
    if base_im.size != (target_sz, target_sz):
        base_im = base_im.resize((target_sz, target_sz), Image.LANCZOS)
    canvas = np.asarray(base_im, dtype=np.float32)

    # Dilate painted skin outward into any empty black (0,0,0) UV gutters BEFORE downscaling/quantizing
    # Erode 2px inward first so 1-2px dark anti-aliased fringe texels never get smeared across arm/leg seams.
    from scipy.ndimage import binary_erosion
    valid_skin = canvas.mean(axis=2) > 42.0
    if np.any(valid_skin):
        core_skin = binary_erosion(valid_skin, iterations=2)
        if np.any(core_skin):
            valid_skin = core_skin
    if np.any(valid_skin) and not np.all(valid_skin):
        _, (ni, nj) = distance_transform_edt(~valid_skin, return_indices=True)
        canvas[~valid_skin] = canvas[ni[~valid_skin], nj[~valid_skin]]

    layer_specs = [
        ("complexion", args.complexion, args.complexion_color, 1.0),
        ("facial_hair", args.facial_hair, args.facial_hair_color, 1.0),
        ("nose", args.nose, "#ffffff", 1.0),
        ("eyes", args.eyes, "#ffffff", 1.0),
        ("brows", args.brows, args.brow_color, 1.0),
        ("lips", args.lips, args.lip_color, 1.0),
    ]
    applied: list[str] = []
    for slot, lid, tint, op in layer_specs:
        if not lid or lid == "none":
            continue
        meta = lookup.get((slot, lid))
        if not meta:
            raise ValueError(f"Face layer {slot}/{lid} not found in {faces_dir / 'index.json'}")
        lim = np.asarray(Image.open(faces_dir / meta["file"]).convert("RGBA"), dtype=np.float32)
        eff_tint = tint or meta.get("defaultTint", "#ffffff")
        canvas = _apply_layer(canvas, lim, meta.get("blendMode", "overlay-rgba"), tint_hex=eff_tint, opacity=op)
        applied.append(f"{slot}/{lid}")

    if args.pixel_style == "amiga-pixel":
        # Down-res slightly -> Bayer step -> nearest up-res so skin texels match crisp Amiga pixel density
        h, w = canvas.shape[:2]
        small = np.asarray(
            Image.fromarray(np.clip(canvas, 0, 255).astype(np.uint8), "RGB").resize((w // 2, h // 2), Image.LANCZOS),
            dtype=np.float32,
        )
        small_q = _quantize_amiga_pixel(small, levels=16)
        canvas = np.asarray(
            Image.fromarray(small_q.astype(np.uint8), "RGB").resize((w, h), Image.NEAREST),
            dtype=np.float32,
        )

    out_png = Path(args.out).resolve()
    out_png.parent.mkdir(parents=True, exist_ok=True)
    out_im = Image.fromarray(np.clip(canvas, 0, 255).astype(np.uint8), "RGB")
    out_im.save(out_png)

    patched_glb = None
    if args.asset_dir:
        asset_dir = Path(args.asset_dir).resolve()
        parts_doc = json.loads((asset_dir / "orbit" / "vdtm" / "parametric_parts.json").read_text(encoding="utf-8"))
        by_name = {pr["name"]: pr for pr in parts_doc["part_ranges"]}
        tex_png = asset_dir / "orbit" / "vdtm" / "texture.png"
        tex_glb = asset_dir / "orbit" / "vdtm" / "textured.glb"
        atlas = Image.open(tex_png).convert("RGB")
        aw, ah = atlas.size
        resample = Image.NEAREST if args.pixel_style == "amiga-pixel" else Image.LANCZOS

        # Patch body.skin into its exact packed UV rect
        pr = by_name["body.skin"]
        u0, v0, u1, v1 = [float(x) for x in pr["uvRect"]]
        su0, sv0, su1, sv1 = [float(x) for x in pr.get("uvSource", [0.0, 0.0, 1.0, 1.0])]
        cx0, cy0 = int(round(su0 * out_im.width)), int(round(sv0 * out_im.height))
        cx1, cy1 = max(cx0 + 1, int(round(su1 * out_im.width))), max(cy0 + 1, int(round(sv1 * out_im.height)))
        px0, py0 = int(round(u0 * aw)), int(round(v0 * ah))
        px1, py1 = max(px0 + 1, int(round(u1 * aw))), max(py0 + 1, int(round(v1 * ah)))
        atlas.paste(out_im.crop((cx0, cy0, cx1, cy1)).resize((px1 - px0, py1 - py0), resample), (px0, py0))

        # Patch crisp sclera, pupil, and tinted iris textures onto the real 3D eyeball tiles!
        sclera_rgb = (218, 210, 200) if args.pixel_style == "amiga-pixel" else (242, 240, 238)
        for sname, rgb_fill in (("sclera.L", sclera_rgb), ("sclera.R", sclera_rgb), ("pupil.L", (16, 16, 22)), ("pupil.R", (16, 16, 22))):
            ep = by_name.get(sname)
            if ep:
                eu0, ev0, eu1, ev1 = [float(x) for x in ep["uvRect"]]
                epx0, epy0 = int(round(eu0 * aw)), int(round(ev0 * ah))
                epx1, epy1 = max(epx0 + 1, int(round(eu1 * aw))), max(epy0 + 1, int(round(ev1 * ah)))
                atlas.paste(Image.new("RGB", (epx1 - epx0, epy1 - epy0), rgb_fill), (epx0, epy0))

        iris_id = args.iris or "amiga-crisp"
        iris_meta = lookup.get(("irises", iris_id))
        if iris_meta:
            ir_arr = np.asarray(Image.open(faces_dir / iris_meta["file"]).convert("RGB"), dtype=np.float32) / 255.0
            eye_tint = _parse_hex_rgb(args.eye_color or "#4d78b0", (77, 120, 176))
            # Preserve pure white specular glint (>0.92) while tinting iris body
            is_glint = (ir_arr.mean(axis=2) > 0.92)[:, :, None]
            ir_tinted = np.where(is_glint, np.array([248.0, 250.0, 255.0]), np.clip(ir_arr * eye_tint[None, None, :] * 1.35, 0, 255))
            ir_im = Image.fromarray(ir_tinted.astype(np.uint8), "RGB")
            iris_px = int(args.iris_px) if args.iris_px is not None else (18 if args.pixel_style == "amiga-pixel" else 0)
            if iris_px > 0:
                ir_small = np.asarray(ir_im.resize((iris_px, iris_px), Image.LANCZOS), dtype=np.float32)
                if args.pixel_style == "amiga-pixel":
                    ir_small = _quantize_amiga_pixel(ir_small, levels=16)
                ir_im = Image.fromarray(np.clip(ir_small, 0, 255).astype(np.uint8), "RGB")
            for iname in ("iris.L", "iris.R"):
                ep = by_name.get(iname)
                if ep:
                    eu0, ev0, eu1, ev1 = [float(x) for x in ep["uvRect"]]
                    epx0, epy0 = int(round(eu0 * aw)), int(round(ev0 * ah))
                    epx1, epy1 = max(epx0 + 1, int(round(eu1 * aw))), max(epy0 + 1, int(round(ev1 * ah)))
                    ir_resample = Image.NEAREST if (iris_px > 0 or args.pixel_style == "amiga-pixel") else resample
                    atlas.paste(ir_im.resize((epx1 - epx0, epy1 - epy0), ir_resample), (epx0, epy0))
            applied.append(f"irises/{iris_id}")

        atlas.save(tex_png)
        _replace_glb_base_color_png(tex_glb, tex_glb, tex_png.read_bytes())
        patched_glb = str(tex_glb)

    print(json.dumps({"ok": True, "mode": "compose", "applied": applied, "out": str(out_png), "patchedGlb": patched_glb}))


def main() -> None:
    p = argparse.ArgumentParser(description="Canonical-UV Parahuman face & skin layer extractor and compositor")
    sub = p.add_subparsers(dest="cmd", required=True)

    pe = sub.add_parser("extract")
    pe.add_argument("--asset-dir", required=True)
    pe.add_argument("--id", required=True)
    pe.add_argument("--label", default="")
    pe.add_argument("--face-desc", required=True)
    pe.add_argument("--concept", required=True)
    pe.add_argument("--style-ref", action="append", default=[])
    pe.add_argument("--prompt", default="")
    pe.add_argument("--tags", default="amiga,pixel")
    pe.add_argument("--image-size", default="2K")
    pe.add_argument("--tex-size", type=int, default=1024)
    pe.add_argument("--faces-dir", default="packages/parahuman-data/faces")
    pe.add_argument("--work-dir", required=True)
    pe.add_argument("--reuse-painted", action="store_true")

    pp = sub.add_parser("build-procedural")
    pp.add_argument("--asset-dir", required=True)
    pp.add_argument("--faces-dir", default="packages/parahuman-data/faces")

    pc = sub.add_parser("compose")
    pc.add_argument("--skin-base", required=True)
    pc.add_argument("--out", required=True)
    pc.add_argument("--faces-dir", default="packages/parahuman-data/faces")
    pc.add_argument("--asset-dir", default="")
    pc.add_argument("--size", type=int, default=1024)
    pc.add_argument("--eyes", default="none")
    pc.add_argument("--brows", default="none")
    pc.add_argument("--lips", default="none")
    pc.add_argument("--nose", default="none")
    pc.add_argument("--complexion", default="none")
    pc.add_argument("--facial-hair", default="none")
    pc.add_argument("--iris", default="amiga-crisp")
    pc.add_argument("--brow-color", default="")
    pc.add_argument("--lip-color", default="#ffffff")
    pc.add_argument("--complexion-color", default="#ffffff")
    pc.add_argument("--facial-hair-color", default="")
    pc.add_argument("--eye-color", default="#4d78b0")
    pc.add_argument("--skin-layout", default="auto", choices=["auto", "canonical", "export"])
    pc.add_argument("--pixel-style", default="painterly", choices=["painterly", "amiga-pixel"])
    pc.add_argument("--iris-px", type=int, default=None, help="Downsample iris tile to NxN nearest texels (default: 18 in amiga-pixel mode, 0 = full-res in painterly)")

    args = p.parse_args()
    if args.cmd == "extract":
        cmd_extract(args)
    elif args.cmd == "build-procedural":
        cmd_build_procedural(args)
    elif args.cmd == "compose":
        cmd_compose(args)


if __name__ == "__main__":
    main()
