"""Limb-Isolated 4-Direction Base-Skin UV Baker for Bare Parahuman Meshes.

Paints a coherent, high-detail base skin UV texture map onto an un-culled bare
Parahuman body mesh (`bare_proxy.glb` + `bare_parts.json`) from 4 cardinal QMA views
(`front 0°`, `right 90°`, `back 180°`, `left 270°`) decomposed by `SeeThrough`:

  1. Exact 6-Region Anatomical Mesh Partitioning (from 14-bone Parahuman skin weights):
     `head` (head/neck + eyes + eyebrows), `torso` (pelvis/spine/chest),
     `arm_l`, `arm_r`, `leg_l`, `leg_r`.
  2. Automatic Limb-Split of SeeThrough Layers:
     - `head`:  `neck + ears + face + nose + mouth + eyewhite + irides + eyelash + eyebrow`
     - `torso`: `topwear + bottomwear` (with arms REMOVED by SeeThrough on side profiles!)
     - `arm_l` / `arm_r`: `handwear-l` / `handwear-r` matched by 2D centroid to projected 3D arm
     - `leg_l` / `leg_r`: `legwear + footwear` split into left/right legs by horizontal midline
       on Front/Back and matched to the near leg on Right/Left side views!
  3. Per-View Skin Exposure Harmonization:
     Matches median linear skin RGB of Right/Back/Left views to the bright Front anchor
     so front/side/back transitions are completely seamless.
  4. Per-Limb 2D Silhouette Alignment (BBox + Centroid + Optional In-Plane Arm Rotation):
     Snaps each isolated limb RGBA directly onto that limb's exact 3D Parahuman silhouette
     in every view (even when QMA's side arm hangs slightly straighter than Parahuman's A-pose!),
     then paints each limb with its own isolated depth buffer (so arms never block the ribcage
     and legs never block each other!).
  5. Seamless 4-Direction Cosine Blending + Per-Part Inpaint + SH1 Delighting + Animated GLB:
     Outputs `bare_texture.png` (2048px), `bare_orm.png`, `bare_textured.glb` (rigged with
     idle/walk/jog), and a 10-panel visual audit sheet `bare_skin_proof.png`.
"""
from __future__ import annotations

import argparse
import io
import json
import math
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import (
    affine_transform,
    binary_dilation,
    binary_erosion,
    distance_transform_edt,
    gaussian_filter,
    label as cc_label,
    maximum_filter,
)

from orbit_guide import load_glb_full, make_ortho_camera
from uv_texture_bake import (
    _bilinear_sample,
    _rasterize_textured_ortho,
    assemble_textured_glb,
    build_orm_atlas,
    delight_sh1_per_part,
    dilate_rgb_with_mask,
    inpaint_unseen_per_part,
    linear_to_srgb,
    rasterize_uv_gbuffer,
    srgb_to_linear,
)

# 6 anatomical limb regions
R_HEAD = 0
R_TORSO = 1
R_ARM_L = 2
R_ARM_R = 3
R_LEG_L = 4
R_LEG_R = 5

REGION_NAMES = {
    R_HEAD: "head",
    R_TORSO: "torso",
    R_ARM_L: "arm_l",
    R_ARM_R: "arm_r",
    R_LEG_L: "leg_l",
    R_LEG_R: "leg_r",
}

HEAD_ST_FILES = [
    "neck", "ears", "ears-r", "ears-l", "face", "nose", "mouth",
    "eyewhite", "eyewhite-r", "eyewhite-l", "irides", "irides-r", "irides-l",
    "eyelash", "eyelash-r", "eyelash-l", "eyebrow", "eyebrow-r", "eyebrow-l",
]


def _classify_bare_body_regions(
    pos: np.ndarray,
    faces: np.ndarray,
    joints_u16: np.ndarray | None,
    weights_f32: np.ndarray | None,
    bone_names: list[str],
    part_ranges: list[dict[str, Any]],
    part_map: np.ndarray,
    world_pos: np.ndarray,
    valid: np.ndarray,
    joints_dict: dict[str, Any],
) -> tuple[np.ndarray, np.ndarray]:
    """Partition bare Parahuman mesh triangles and UV texels into 6 anatomical limb regions."""
    # Map 14-bone indices to anatomical regions
    bone_to_reg = np.full(max(len(bone_names), 14), R_TORSO, dtype=np.int16)
    for bi, bname in enumerate(bone_names):
        bl = bname.lower()
        if "head" in bl or "neck" in bl:
            bone_to_reg[bi] = R_HEAD
        elif "l_upperarm" in bl or "l_forearm" in bl or "l_hand" in bl or "l_shoulder" in bl or "arm_l" in bl:
            bone_to_reg[bi] = R_ARM_L
        elif "r_upperarm" in bl or "r_forearm" in bl or "r_hand" in bl or "r_shoulder" in bl or "arm_r" in bl:
            bone_to_reg[bi] = R_ARM_R
        elif "l_thigh" in bl or "l_calf" in bl or "l_foot" in bl or "l_leg" in bl or "leg_l" in bl or "l_shin" in bl:
            bone_to_reg[bi] = R_LEG_L
        elif "r_thigh" in bl or "r_calf" in bl or "r_foot" in bl or "r_leg" in bl or "leg_r" in bl or "r_shin" in bl:
            bone_to_reg[bi] = R_LEG_R
        else:
            bone_to_reg[bi] = R_TORSO

    # Dominant bone per vertex -> dominant region per vertex
    if joints_u16 is not None and weights_f32 is not None and len(joints_u16) == len(pos):
        dom_slot = np.argmax(weights_f32, axis=1)
        dom_bone = joints_u16[np.arange(len(pos)), dom_slot]
        vert_reg = bone_to_reg[np.clip(dom_bone, 0, len(bone_to_reg) - 1)]
    else:
        # Geometric fallback if skinning attributes aren't loaded
        vert_reg = np.full(len(pos), R_TORSO, dtype=np.int16)
        head_y = float(joints_dict.get("head", [0.0, 1.48, 0.0])[1])
        pelvis_y = float(joints_dict.get("pelvis", [0.0, 0.90, 0.0])[1])
        sh_x = abs(float(joints_dict.get("l_shoulder", [0.18, 1.38, 0.0])[0]))
        vert_reg[pos[:, 1] >= head_y - 0.12] = R_HEAD
        vert_reg[(pos[:, 1] < pelvis_y - 0.06) & (pos[:, 0] >= 0.0)] = R_LEG_L
        vert_reg[(pos[:, 1] < pelvis_y - 0.06) & (pos[:, 0] < 0.0)] = R_LEG_R
        vert_reg[(pos[:, 1] >= pelvis_y - 0.04) & (pos[:, 1] < head_y - 0.05) & (pos[:, 0] > sh_x * 0.92)] = R_ARM_L
        vert_reg[(pos[:, 1] >= pelvis_y - 0.04) & (pos[:, 1] < head_y - 0.05) & (pos[:, 0] < -sh_x * 0.92)] = R_ARM_R

    # Override eyes & eyebrows strictly to R_HEAD
    for pr in part_ranges:
        gn = str(pr.get("garmentName", ""))
        pn = str(pr.get("name", ""))
        if gn == "eyes" or "eyebrow" in pn:
            vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
            vert_reg[vs : vs + vc] = R_HEAD

    # Refine shoulder/hip cuts cleanly with world coordinates so torso doesn't bleed into upper bicep/thigh
    l_sh = np.asarray(joints_dict.get("l_shoulder", [0.18, 1.38, 0.0]), dtype=np.float32)
    r_sh = np.asarray(joints_dict.get("r_shoulder", [-0.18, 1.38, 0.0]), dtype=np.float32)
    head_y = float(joints_dict.get("head", [0.0, 1.48, 0.0])[1])
    pelvis_y = float(joints_dict.get("pelvis", [0.0, 0.90, 0.0])[1])

    # Triangle region by majority vote of its 3 vertices
    v0r = vert_reg[faces[:, 0]]
    v1r = vert_reg[faces[:, 1]]
    v2r = vert_reg[faces[:, 2]]
    tri_reg = np.where((v1r == v2r), v1r, v0r).astype(np.int16)

    # Texel region from nearest/geometric classification matching joints
    tex_reg = np.full(valid.shape, -1, dtype=np.int16)
    ys, xs = np.nonzero(valid)
    P = world_pos[ys, xs]
    # Fast nearest-vertex lookup to inherit exact skinned vertex region onto every UV texel!
    from scipy.spatial import cKDTree
    tree = cKDTree(pos)
    _, nn = tree.query(P, k=1, workers=-1)
    tr_flat = vert_reg[nn]
    # Force eyes/eyebrows parts to R_HEAD
    for pid, pr in enumerate(part_ranges):
        gn = str(pr.get("garmentName", ""))
        pn = str(pr.get("name", ""))
        if gn == "eyes" or "eyebrow" in pn:
            pm_flat = part_map[ys, xs] == pid
            tr_flat[pm_flat] = R_HEAD
    tex_reg[ys, xs] = tr_flat

    return tri_reg, tex_reg


def _rasterize_region_depth_mask(
    pos: np.ndarray,
    faces: np.ndarray,
    tri_reg: np.ndarray,
    cam: dict[str, Any],
    allowed_regions: set[int] | None,
    size: int = 512,
) -> tuple[np.ndarray, np.ndarray]:
    """Rasterize ortho depth buffer & binary mask for a region subset."""
    loc = np.asarray(cam["location"], dtype=np.float32)
    target = np.asarray(cam["target"], dtype=np.float32)
    right = np.asarray(cam["right"], dtype=np.float32)
    up = np.asarray(cam["up"], dtype=np.float32)
    v_to_cam = np.asarray(cam["v_to_cam"], dtype=np.float32)
    ortho = float(cam["ortho_scale"])

    u = ((pos @ right) - float(loc @ right)) / ortho + 0.5
    v = 0.5 - ((pos @ up) - float(loc @ up)) / ortho
    z = (pos @ v_to_cam) - float(target @ v_to_cam)
    px = u * (size - 1.0)
    py = v * (size - 1.0)

    i0, i1, i2 = faces[:, 0], faces[:, 1], faces[:, 2]
    x0, y0, z0 = px[i0], py[i0], z[i0]
    x1, y1, z1 = px[i1], py[i1], z[i1]
    x2, y2, z2 = px[i2], py[i2], z[i2]
    area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
    fn = np.cross(pos[i1] - pos[i0], pos[i2] - pos[i0])
    front = (np.abs(area) > 1e-4) & ((fn @ v_to_cam) > 0.0)
    if allowed_regions is not None:
        front = front & np.isin(tri_reg, list(allowed_regions))

    mnx = np.maximum(0, np.floor(np.minimum(np.minimum(x0, x1), x2)).astype(np.int32))
    mxx = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(x0, x1), x2)).astype(np.int32))
    mny = np.maximum(0, np.floor(np.minimum(np.minimum(y0, y1), y2)).astype(np.int32))
    mxy = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(y0, y1), y2)).astype(np.int32))

    zbuf = np.full((size, size), -1e6, dtype=np.float32)
    for t in np.nonzero(front & (mnx <= mxx) & (mny <= mxy))[0]:
        mx0, mx1, my0, my1 = int(mnx[t]), int(mxx[t]), int(mny[t]), int(mxy[t])
        xs = np.arange(mx0, mx1 + 1, dtype=np.float32)[None, :]
        ys = np.arange(my0, my1 + 1, dtype=np.float32)[:, None]
        ia = 1.0 / float(area[t])
        w0 = ((x1[t] - xs) * (y2[t] - ys) - (y1[t] - ys) * (x2[t] - xs)) * ia
        w1 = ((x2[t] - xs) * (y0[t] - ys) - (y2[t] - ys) * (x0[t] - xs)) * ia
        ins = (w0 >= -1e-4) & (w1 >= -1e-4) & (1.0 - w0 - w1 >= -1e-4)
        if not np.any(ins):
            continue
        zt = w0 * z0[t] + w1 * z1[t] + (1.0 - w0 - w1) * z2[t]
        sub_z = zbuf[my0 : my1 + 1, mx0 : mx1 + 1]
        upd = ins & (zt > sub_z)
        if np.any(upd):
            sub_z[upd] = zt[upd]

    return zbuf, (zbuf > -1e5)


def _comp_st_layers(st_dir: Path, names: list[str], size: tuple[int, int]) -> np.ndarray | None:
    """Composite named full_*.png SeeThrough files into one RGBA uint8 image."""
    base = Image.new("RGBA", size, (0, 0, 0, 0))
    found = 0
    for n in names:
        p = st_dir / f"full_{n}.png"
        if p.is_file():
            im = Image.open(p).convert("RGBA")
            if im.size != size:
                im = im.resize(size, Image.Resampling.LANCZOS)
            base = Image.alpha_composite(base, im)
            found += 1
    if found == 0:
        return None
    arr = np.asarray(base, dtype=np.uint8)
    if int((arr[:, :, 3] > 64).sum()) < 40:
        return None
    return arr


def _split_left_right_rgba(rgba: np.ndarray, split_x: int) -> tuple[np.ndarray, np.ndarray]:
    """Split a symmetric RGBA layer (e.g. legwear+footwear) cleanly into viewer-left (x < split_x) and viewer-right (x >= split_x)."""
    left_img = rgba.copy()
    right_img = rgba.copy()
    left_img[:, split_x:, 3] = 0
    right_img[:, :split_x, 3] = 0
    return left_img, right_img


def _principal_angle_deg(mask: np.ndarray) -> float:
    """Compute dominant elongation axis angle (degrees) of a binary mask (for side-arm alignment)."""
    ys, xs = np.nonzero(mask)
    if len(ys) < 40:
        return 0.0
    pts = np.stack([xs - xs.mean(), ys - ys.mean()], axis=1).astype(np.float64)
    cov = (pts.T @ pts) / float(len(pts))
    vals, vecs = np.linalg.eigh(cov)
    v = vecs[:, 1]  # major eigenvector
    if v[1] < 0:
        v = -v
    return math.degrees(math.atan2(v[0], v[1]))


def _align_layer_rgba_to_mesh_mask(
    rgba: np.ndarray,
    mesh_mask_512: np.ndarray,
    allow_rotate: bool = False,
    max_rot_deg: float = 18.0,
    max_scale_dev: float = 0.22,
    anchor_top: bool = False,
) -> tuple[np.ndarray, dict[str, float]]:
    """Warp an isolated 1024px RGBA limb layer so its 2D silhouette snaps onto the 3D mesh's
    projected silhouette (`mesh_mask_512`). Preserves crispness via bilinear warp + clean alpha."""
    H, W = rgba.shape[0], rgba.shape[1]
    art_mask = rgba[:, :, 3] > 80
    if int(art_mask.sum()) < 40 or int(mesh_mask_512.sum()) < 40:
        return rgba, {"sx": 1.0, "sy": 1.0, "tx": 0.0, "ty": 0.0, "rot": 0.0}

    # Upsample mesh mask coords to (H, W) scale
    scale_m = float(H) / float(mesh_mask_512.shape[0])
    my, mx = np.nonzero(mesh_mask_512)
    my_f = my.astype(np.float64) * scale_m
    mx_f = mx.astype(np.float64) * scale_m

    ay, ax = np.nonzero(art_mask)
    ay_f = ay.astype(np.float64)
    ax_f = ax.astype(np.float64)

    # Optional in-plane rotation (super helpful for side-view arms!)
    rot_deg = 0.0
    if allow_rotate:
        a_ang = _principal_angle_deg(art_mask)
        m_ang = _principal_angle_deg(mesh_mask_512)
        rot_deg = float(np.clip(m_ang - a_ang, -max_rot_deg, max_rot_deg))

    rad = math.radians(rot_deg)
    c_r, s_r = math.cos(rad), math.sin(rad)

    # Compute rotated art bbox extents around art centroid
    acx, acy = float(ax_f.mean()), float(ay_f.mean())
    ax_rot = (ax_f - acx) * c_r + (ay_f - acy) * s_r
    ay_rot = -(ax_f - acx) * s_r + (ay_f - acy) * c_r

    # Robust 2nd..98th percentile extents to avoid 1px stray alpha specks distorting scale
    aw = max(float(np.percentile(ax_rot, 98) - np.percentile(ax_rot, 2)), 16.0)
    ah = max(float(np.percentile(ay_rot, 98) - np.percentile(ay_rot, 2)), 16.0)
    mw = max(float(np.percentile(mx_f, 98) - np.percentile(mx_f, 2)), 16.0)
    mh = max(float(np.percentile(my_f, 98) - np.percentile(my_f, 2)), 16.0)

    sx = float(np.clip(mw / aw, 1.0 - max_scale_dev, 1.0 + max_scale_dev))
    sy = float(np.clip(mh / ah, 1.0 - max_scale_dev, 1.0 + max_scale_dev))
    # Keep aspect ratio gently coupled so anatomy isn't squashed unnaturally
    s_iso = 0.5 * (sx + sy)
    sx = 0.65 * sx + 0.35 * s_iso
    sy = 0.65 * sy + 0.35 * s_iso

    mcx, mcy = float(mx_f.mean()), float(my_f.mean())
    if anchor_top:
        # Anchor top of head/shoulder cleanly so crown matches exactly
        a_top = acy + float(np.percentile(ay_rot, 2))
        m_top = float(np.percentile(my_f, 2))
        mcy = m_top + (acy - a_top) * sy

    # Inverse mapping from output (dst_y, dst_x) -> source (src_y, src_x):
    # dst = [mcx, mcy] + diag(sx, sy) @ R(rot) @ (src - [acx, acy])
    # => src = [acx, acy] + R(-rot) @ diag(1/sx, 1/sy) @ (dst - [mcx, mcy])
    # In (y, x) coordinates:
    # dx = (x - mcx) / sx, dy = (y - mcy) / sy
    # src_x = acx + c_r * dx - s_r * dy
    # src_y = acy + s_r * dx + c_r * dy
    M_yx = np.array([
        [c_r / sy, s_r / sx],
        [-s_r / sy, c_r / sx],
    ], dtype=np.float64)
    offset_yx = np.array([acy, acx], dtype=np.float64) - M_yx @ np.array([mcy, mcx], dtype=np.float64)

    out = np.zeros_like(rgba)
    for ch in range(4):
        warped = affine_transform(
            rgba[:, :, ch].astype(np.float32),
            matrix=M_yx,
            offset=offset_yx,
            order=1,
            mode="constant",
            cval=0.0,
        )
        out[:, :, ch] = np.clip(np.rint(warped), 0, 255).astype(np.uint8)

    meta = {
        "sx": round(sx, 3),
        "sy": round(sy, 3),
        "tx": round(mcx - acx, 1),
        "ty": round(mcy - acy, 1),
        "rot": round(rot_deg, 1),
    }
    return out, meta


def _clean_isolated_rgba(rgba: np.ndarray, erode_px: int = 2, dilate_valid_px: int = 10) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Dilate clean interior RGB outward across alpha edges to guarantee zero grey rim halo."""
    alpha = rgba[:, :, 3]
    solid = alpha > 96
    if int(solid.sum()) < 16:
        h, w = solid.shape
        return np.zeros((h, w, 3), dtype=np.float32), np.zeros((h, w), dtype=bool), np.zeros((h, w), dtype=np.float32)

    clean = binary_erosion(solid, iterations=erode_px) if erode_px > 0 else solid
    if int(clean.sum()) < 16:
        clean = solid
    dist_in = distance_transform_edt(solid).astype(np.float32)
    dist_out, donor_idx = distance_transform_edt(~clean, return_indices=True)

    rgb = rgba[:, :, :3].copy()
    rep = ~clean
    rgb[rep] = rgba[donor_idx[0][rep], donor_idx[1][rep], :3]
    valid_mask = solid | (dist_out <= float(dilate_valid_px))
    lin_rgb = srgb_to_linear(rgb.astype(np.float32) / 255.0).astype(np.float32)
    return lin_rgb, valid_mask, dist_in


def _build_hybrid_limb_rgba(
    st_rgba: np.ndarray,
    orig_rgb: np.ndarray,
    orig_alpha: np.ndarray,
    occ_mask: np.ndarray | None = None,
) -> np.ndarray:
    """Keep 100% crisp original QMA pixels inside `st_rgba` where unoccluded; use SeeThrough
    inpainted pixels where occluded (e.g., side ribcage behind the removed near arm!)."""
    st_alpha_u8 = st_rgba[:, :, 3]
    st_rgb_f = st_rgba[:, :, :3].astype(np.float32)
    if occ_mask is not None and np.any(occ_mask):
        occ_dil = binary_dilation(occ_mask, iterations=2)
        use_st = gaussian_filter(occ_dil.astype(np.float32), sigma=1.5)
        use_st = np.where(occ_mask, 1.0, use_st)
    else:
        use_st = np.zeros(st_alpha_u8.shape, dtype=np.float32)
    use_st = np.where(orig_alpha, use_st, 1.0)
    rgb = orig_rgb.astype(np.float32) * (1.0 - use_st[:, :, None]) + st_rgb_f * use_st[:, :, None]
    out = np.empty_like(st_rgba)
    out[:, :, :3] = np.clip(np.rint(rgb), 0, 255).astype(np.uint8)
    out[:, :, 3] = st_alpha_u8
    return out


def _estimate_skin_lit_lin(st_dir: Path, orig_rgb: np.ndarray, orig_alpha: np.ndarray) -> np.ndarray:
    """Estimate 75th-percentile (lit) linear skin RGB from clean bare torso+leg pixels (excluding briefs)."""
    size = (orig_rgb.shape[1], orig_rgb.shape[0])
    skin_rgba = _comp_st_layers(st_dir, ["topwear", "legwear"], size)
    if skin_rgba is None:
        m = orig_alpha
    else:
        m = (skin_rgba[:, :, 3] > 160) & orig_alpha
        briefs = _comp_st_layers(st_dir, ["bottomwear"], size)
        if briefs is not None:
            m &= ~(briefs[:, :, 3] > 80)
    if int(m.sum()) < 200:
        return np.array([0.45, 0.28, 0.18], dtype=np.float32)
    lin = srgb_to_linear(orig_rgb[m].astype(np.float32) / 255.0)
    return np.percentile(lin, 75, axis=0).astype(np.float32)


def _compute_affine_from_masks(
    art_mask: np.ndarray,
    mesh_mask_512: np.ndarray,
    allow_rotate: bool = False,
    max_rot_deg: float = 18.0,
    max_scale_dev: float = 0.20,
    anchor_top: bool = False,
) -> tuple[np.ndarray, np.ndarray, dict[str, float]]:
    """Compute inverse affine (M_yx, offset_yx) aligning `art_mask` (1024px) onto `mesh_mask_512`."""
    H, W = art_mask.shape
    if int(art_mask.sum()) < 40 or int(mesh_mask_512.sum()) < 40:
        return np.eye(2, dtype=np.float64), np.zeros(2, dtype=np.float64), {"sx": 1.0, "sy": 1.0, "tx": 0.0, "ty": 0.0, "rot": 0.0}

    scale_m = float(H) / float(mesh_mask_512.shape[0])
    my, mx = np.nonzero(mesh_mask_512)
    my_f = my.astype(np.float64) * scale_m
    mx_f = mx.astype(np.float64) * scale_m

    ay, ax = np.nonzero(art_mask)
    ay_f = ay.astype(np.float64)
    ax_f = ax.astype(np.float64)

    rot_deg = 0.0
    if allow_rotate:
        a_ang = _principal_angle_deg(art_mask)
        m_ang = _principal_angle_deg(mesh_mask_512)
        rot_deg = float(np.clip(m_ang - a_ang, -max_rot_deg, max_rot_deg))

    rad = math.radians(rot_deg)
    c_r, s_r = math.cos(rad), math.sin(rad)

    acx, acy = float(ax_f.mean()), float(ay_f.mean())
    ax_rot = (ax_f - acx) * c_r + (ay_f - acy) * s_r
    ay_rot = -(ax_f - acx) * s_r + (ay_f - acy) * c_r

    aw = max(float(np.percentile(ax_rot, 99) - np.percentile(ax_rot, 1)), 16.0)
    ah = max(float(np.percentile(ay_rot, 99) - np.percentile(ay_rot, 1)), 16.0)
    mw = max(float(np.percentile(mx_f, 99) - np.percentile(mx_f, 1)), 16.0)
    mh = max(float(np.percentile(my_f, 99) - np.percentile(my_f, 1)), 16.0)

    sx = float(np.clip(mw / aw, 1.0 - max_scale_dev, 1.0 + max_scale_dev))
    sy = float(np.clip(mh / ah, 1.0 - max_scale_dev, 1.0 + max_scale_dev))
    s_iso = 0.5 * (sx + sy)
    sx = 0.50 * sx + 0.50 * s_iso
    sy = 0.50 * sy + 0.50 * s_iso

    mcx, mcy = float(mx_f.mean()), float(my_f.mean())
    if anchor_top:
        a_top = acy + float(np.percentile(ay_rot, 1))
        m_top = float(np.percentile(my_f, 1))
        mcy = m_top + (acy - a_top) * sy

    M_yx = np.array([
        [c_r / sy, s_r / sx],
        [-s_r / sy, c_r / sx],
    ], dtype=np.float64)
    offset_yx = np.array([acy, acx], dtype=np.float64) - M_yx @ np.array([mcy, mcx], dtype=np.float64)
    meta = {
        "sx": round(sx, 3),
        "sy": round(sy, 3),
        "tx": round(mcx - acx, 1),
        "ty": round(mcy - acy, 1),
        "rot": round(rot_deg, 1),
    }
    return M_yx, offset_yx, meta


def _warp_rgba(rgba: np.ndarray, M_yx: np.ndarray, offset_yx: np.ndarray) -> np.ndarray:
    out = np.zeros_like(rgba)
    for ch in range(4):
        warped = affine_transform(
            rgba[:, :, ch].astype(np.float32),
            matrix=M_yx,
            offset=offset_yx,
            order=1,
            mode="constant",
            cval=0.0,
        )
        out[:, :, ch] = np.clip(np.rint(warped), 0, 255).astype(np.uint8)
    return out


def _normalized_mask_blur_rgb(arr: np.ndarray, mask: np.ndarray, sigma: float) -> np.ndarray:
    """Normalized Gaussian blur of (H, W, 3) float32 strictly inside `mask` (zero gutter bleed)."""
    if not np.any(mask) or sigma <= 0.0:
        return arr.copy()
    w = mask.astype(np.float32)
    den = gaussian_filter(w, sigma=sigma, mode="constant", cval=0.0)
    ok = den > 1e-5
    out = np.zeros_like(arr)
    for c in range(3):
        num = gaussian_filter(arr[:, :, c] * w, sigma=sigma, mode="constant", cval=0.0)
        out[:, :, c][ok] = num[ok] / den[ok]
    return out


def _fit_overlap_color_gain(
    src_rgb: np.ndarray,
    ref_rgb: np.ndarray,
    src_mask: np.ndarray,
    ref_mask: np.ndarray,
    region_mask: np.ndarray,
    world_pos: np.ndarray,
    min_gain: float = 0.65,
    max_gain: float = 2.15,
) -> np.ndarray:
    """Compute a smooth per-texel (H, W, 3) linear gain aligning `src_rgb` to `ref_rgb`
    strictly on their shared 3D overlap texels within `region_mask`.

    Fits a smooth vertical (Y) 3-band gain curve inside the region when enough overlap exists
    (e.g., upper chest vs lower torso, thigh vs calf) so lighting gradients match seamlessly!
    """
    H, W = src_mask.shape
    gain_map = np.ones((H, W, 3), dtype=np.float32)
    ov = src_mask & ref_mask & region_mask
    if int(ov.sum()) < 80:
        return gain_map

    # Global robust overlap ratio for this region
    s_med = np.median(src_rgb[ov], axis=0).astype(np.float64)
    r_med = np.median(ref_rgb[ov], axis=0).astype(np.float64)
    raw_g = np.clip(r_med / np.maximum(s_med, 0.025), min_gain, max_gain)
    # 70% luminance-preserving scalar + 30% chromatic balance prevents wild color casts
    lum_g = float(np.median(raw_g))
    g_global = (0.70 * lum_g + 0.30 * raw_g).astype(np.float32)

    # Check if we have enough vertical span in overlap to fit a smooth linear Y-gradient of gain
    ov_y = world_pos[ov, 1]
    y_lo, y_hi = float(np.percentile(ov_y, 10)), float(np.percentile(ov_y, 90))
    reg_px = src_mask & region_mask
    if (y_hi - y_lo) < 0.08 or int(ov.sum()) < 400:
        gain_map[reg_px] = g_global
        return gain_map

    # 3 vertical strata inside the overlap -> smooth linear interpolation along Y
    edges = np.linspace(y_lo, y_hi, 4)
    knots_y = []
    knots_g = []
    for k in range(3):
        band = ov & (world_pos[:, :, 1] >= edges[k]) & (world_pos[:, :, 1] <= edges[k + 1])
        if int(band.sum()) >= 60:
            sb = np.median(src_rgb[band], axis=0).astype(np.float64)
            rb = np.median(ref_rgb[band], axis=0).astype(np.float64)
            gb = np.clip(rb / np.maximum(sb, 0.025), min_gain, max_gain)
            lgb = float(np.median(gb))
            gb = (0.70 * lgb + 0.30 * gb).astype(np.float32)
            # Damp slightly toward regional global gain so noisy tiny knots never swing wildly
            gb = 0.65 * gb + 0.35 * g_global
            knots_y.append(0.5 * (edges[k] + edges[k + 1]))
            knots_g.append(gb)

    if len(knots_y) < 2:
        gain_map[reg_px] = g_global
        return gain_map

    ky = np.asarray(knots_y, dtype=np.float32)
    kg = np.stack(knots_g, axis=0)  # (K, 3)
    py = world_pos[reg_px, 1]
    out_g = np.empty((len(py), 3), dtype=np.float32)
    for c in range(3):
        out_g[:, c] = np.interp(py, ky, kg[:, c])
    gain_map[reg_px] = out_g
    return gain_map


def bake_base_skin_4dir(
    work_dir: Path,
    guide_json_path: Path,
    tex_size: int = 2048,
    orm_size: int = 1024,
    delight_strength: float = 0.65,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    proxy_path = work_dir / "bare_proxy.glb"
    parts_path = work_dir / "bare_parts.json"
    guide = json.loads(guide_json_path.read_text(encoding="utf-8"))
    parts_doc = json.loads(parts_path.read_text(encoding="utf-8"))
    part_ranges = parts_doc.get("part_ranges", [])
    joints_dict = parts_doc.get("joints", {})

    mesh = load_glb_full(proxy_path)
    pos = mesh["positions"].astype(np.float32)
    norm = mesh["normals"].astype(np.float32)
    col = mesh["colors"].astype(np.float32)
    faces = mesh["indices"].astype(np.int32)
    uv = mesh["uvs"].astype(np.float32)
    joints_u16 = mesh.get("joints")
    weights_f32 = mesh.get("weights")
    bone_names = parts_doc.get("bone_names", [
        "pelvis", "spine", "chest", "neck", "head",
        "l_upperarm", "l_forearm", "r_upperarm", "r_forearm",
        "l_thigh", "l_calf", "r_thigh", "r_calf", "root"
    ])

    tri_part_idx = np.full(len(faces), -1, dtype=np.int32)
    for pid, pr in enumerate(part_ranges):
        ts, tc = int(pr["triStart"]), int(pr["triCount"])
        if tc > 0:
            tri_part_idx[ts : ts + tc] = pid

    world_pos, world_nrm, part_map, valid = rasterize_uv_gbuffer(pos, norm, uv, faces, tri_part_idx, size=tex_size)
    tri_reg, tex_reg = _classify_bare_body_regions(
        pos, faces, joints_u16, weights_f32, bone_names, part_ranges, part_map, world_pos, valid, joints_dict
    )

    # Pre-index valid UV texels per anatomical region
    reg_texels: dict[int, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
    for rid in REGION_NAMES:
        rm = valid & (tex_reg == rid)
        if not np.any(rm):
            continue
        ry, rx = np.nonzero(rm)
        reg_texels[rid] = (ry, rx, world_pos[ry, rx], world_nrm[ry, rx])

    cam0 = guide["cameras"][0]
    target = np.asarray(cam0["target"], dtype=np.float64)
    ortho = float(cam0["ortho_scale"])
    pitch_front = float(guide.get("pitch_deg", 8.0))

    view_specs = [
        ("front", 0.0,   pitch_front, work_dir / "bare_front.png", work_dir / "st_front"),
        ("right", 90.0,  0.0,         work_dir / "bare_right.png", work_dir / "st_right"),
        ("back",  180.0, 0.0,         work_dir / "bare_back.png",  work_dir / "st_back"),
        ("left",  270.0, 0.0,         work_dir / "bare_left.png",  work_dir / "st_left"),
    ]

    raw_views: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = {}
    for vname, yaw, pitch, img_p, st_dir in view_specs:
        rgb = np.asarray(Image.open(img_p).convert("RGB"), dtype=np.uint8)
        arr_f = rgb.astype(np.float32)
        bg = np.median(np.concatenate([arr_f[:20,:20].reshape(-1,3), arr_f[:20,-20:].reshape(-1,3)], axis=0), axis=0)
        fg = np.linalg.norm(arr_f - bg[None, None, :], axis=2) > 14.0
        raw_views[vname] = (rgb, fg, bg)

    H_uv, W_uv = valid.shape
    # Per-view UV projections: store raw linear color, seen mask, wide LF weight, sharp HF weight
    view_uv_rgb: dict[str, np.ndarray] = {}
    view_uv_mask: dict[str, np.ndarray] = {}
    view_uv_w_lf: dict[str, np.ndarray] = {}
    view_uv_w_hf: dict[str, np.ndarray] = {}

    z_res = 512
    align_log: dict[str, Any] = {}

    for vname, yaw, pitch, img_p, st_dir in view_specs:
        orig_rgb, orig_fg, _ = raw_views[vname]
        H, W = orig_rgb.shape[:2]
        cam = make_ortho_camera(target, ortho, yaw, pitch)
        right_v = np.asarray(cam["right"], dtype=np.float32)
        up_v = np.asarray(cam["up"], dtype=np.float32)
        v_dir = np.asarray(cam["v_to_cam"], dtype=np.float32)
        loc = np.asarray(cam["location"], dtype=np.float32)
        tgt = np.asarray(cam["target"], dtype=np.float32)
        loc_r = float(loc @ right_v)
        loc_u = float(loc @ up_v)
        tgt_v = float(tgt @ v_dir)

        v_rgb = np.zeros((H_uv, W_uv, 3), dtype=np.float32)
        v_mask = np.zeros((H_uv, W_uv), dtype=bool)
        v_wlf = np.zeros((H_uv, W_uv), dtype=np.float32)
        v_whf = np.zeros((H_uv, W_uv), dtype=np.float32)

        reg_depth: dict[int, np.ndarray] = {}
        reg_mask512: dict[int, np.ndarray] = {}
        for rid in REGION_NAMES:
            zb, mk = _rasterize_region_depth_mask(pos, faces, tri_reg, cam, {rid}, size=z_res)
            reg_depth[rid] = zb
            reg_mask512[rid] = mk

        region_rgba: dict[int, np.ndarray] = {}
        is_side = vname in ("right", "left")

        # 1. HEAD
        head_files = HEAD_ST_FILES + (["front_hair", "back_hair"] if vname == "back" else [])
        head_st = _comp_st_layers(st_dir, head_files, (W, H))
        if head_st is not None:
            region_rgba[R_HEAD] = _build_hybrid_limb_rgba(head_st, orig_rgb, orig_fg, occ_mask=None)

        # 2. TORSO
        torso_st = _comp_st_layers(st_dir, ["topwear", "bottomwear"], (W, H))
        if torso_st is not None:
            if is_side and _comp_st_layers(st_dir, ["bottomwear"], (W, H)) is None:
                lw_st = _comp_st_layers(st_dir, ["legwear"], (W, H))
                if lw_st is not None:
                    ly, _ = np.nonzero(lw_st[:, :, 3] > 80)
                    if len(ly):
                        y_cut = int(ly.min() + 0.18 * (ly.max() - ly.min()))
                        pelv = lw_st.copy()
                        pelv[y_cut:, :, 3] = 0
                        torso_im = Image.alpha_composite(Image.fromarray(pelv, "RGBA"), Image.fromarray(torso_st, "RGBA"))
                        torso_st = np.asarray(torso_im, dtype=np.uint8)
            arm_occ = None
            if is_side:
                near_arm = _comp_st_layers(st_dir, ["handwear-r", "handwear-l"], (W, H))
                if near_arm is not None:
                    arm_occ = near_arm[:, :, 3] > 64
            region_rgba[R_TORSO] = _build_hybrid_limb_rgba(torso_st, orig_rgb, orig_fg, occ_mask=arm_occ)

        # 3. ARMS
        arm_candidates: list[np.ndarray] = []
        for fn in ("handwear-l", "handwear-r"):
            a_st = _comp_st_layers(st_dir, [fn], (W, H))
            if a_st is not None:
                arm_candidates.append(_build_hybrid_limb_rgba(a_st, orig_rgb, orig_fg, occ_mask=None))

        if is_side:
            near_arm_rid = R_ARM_L if vname == "right" else R_ARM_R
            if arm_candidates:
                best_arm = max(arm_candidates, key=lambda a: int((a[:, :, 3] > 80).sum()))
                region_rgba[near_arm_rid] = best_arm
        else:
            arm_rids = [R_ARM_L, R_ARM_R]
            mesh_cx = {}
            for ar in arm_rids:
                _, mx = np.nonzero(reg_mask512[ar])
                mesh_cx[ar] = float(mx.mean()) * (W / float(z_res)) if len(mx) else W * 0.5
            used_rids: set[int] = set()
            for cand in arm_candidates:
                _, ax = np.nonzero(cand[:, :, 3] > 80)
                if len(ax) == 0:
                    continue
                acx = float(ax.mean())
                best_rid = min([r for r in arm_rids if r not in used_rids], key=lambda r: abs(mesh_cx[r] - acx))
                region_rgba[best_rid] = cand
                used_rids.add(best_rid)

        # 4. LEGS
        legs_st = _comp_st_layers(st_dir, ["legwear", "footwear"], (W, H))
        if legs_st is not None:
            legs_hyb = _build_hybrid_limb_rgba(legs_st, orig_rgb, orig_fg, occ_mask=None)
            if is_side:
                near_leg_rid = R_LEG_L if vname == "right" else R_LEG_R
                region_rgba[near_leg_rid] = legs_hyb
            else:
                _, lx = np.nonzero(reg_mask512[R_LEG_L])
                _, rx = np.nonzero(reg_mask512[R_LEG_R])
                cx_l = float(lx.mean()) * (W / float(z_res)) if len(lx) else W * 0.6
                cx_r = float(rx.mean()) * (W / float(z_res)) if len(rx) else W * 0.4
                split_x = int(round(0.5 * (cx_l + cx_r)))
                left_half, right_half = _split_left_right_rgba(legs_hyb, split_x)
                if cx_l < cx_r:
                    region_rgba[R_LEG_L] = left_half
                    region_rgba[R_LEG_R] = right_half
                else:
                    region_rgba[R_LEG_L] = right_half
                    region_rgba[R_LEG_R] = left_half

        # Shared whole-body alignment per view
        _, full_mesh_mask512 = _rasterize_region_depth_mask(
            pos, faces, tri_reg, cam,
            ({R_HEAD, R_TORSO, R_LEG_L, R_LEG_R} if is_side else None),
            size=z_res,
        )
        if vname == "front":
            body_M = np.eye(2, dtype=np.float64)
            body_off = np.zeros(2, dtype=np.float64)
            body_meta = {"sx": 1.0, "sy": 1.0, "tx": 0.0, "ty": 0.0, "rot": 0.0}
        elif is_side:
            art_body_mask = np.zeros((H, W), dtype=bool)
            for rid_b in (R_HEAD, R_TORSO, R_LEG_L, R_LEG_R):
                if rid_b in region_rgba:
                    art_body_mask |= (region_rgba[rid_b][:, :, 3] > 80)
            body_M, body_off, body_meta = _compute_affine_from_masks(
                art_body_mask, full_mesh_mask512, allow_rotate=False, max_scale_dev=0.14, anchor_top=True
            )
        else:
            body_M, body_off, body_meta = _compute_affine_from_masks(
                orig_fg, full_mesh_mask512, allow_rotate=False, max_scale_dev=0.10, anchor_top=True
            )

        align_log[vname] = {"_body": body_meta}
        for rid, raw_rgba in region_rgba.items():
            if rid not in reg_texels:
                continue
            m512 = reg_mask512[rid]
            if int(m512.sum()) < 40:
                continue

            if is_side and rid in (R_ARM_L, R_ARM_R):
                warped_rgba, ameta = _align_layer_rgba_to_mesh_mask(
                    raw_rgba, m512, allow_rotate=True, max_rot_deg=18.0, max_scale_dev=0.22, anchor_top=True,
                )
                align_log[vname][REGION_NAMES[rid]] = ameta
            elif is_side and rid == R_HEAD:
                warped_rgba, ameta = _align_layer_rgba_to_mesh_mask(
                    raw_rgba, m512, allow_rotate=False, max_scale_dev=0.14, anchor_top=True,
                )
                align_log[vname][REGION_NAMES[rid]] = ameta
            else:
                warped_rgba = _warp_rgba(raw_rgba, body_M, body_off)

            erode_p = 3 if rid in (R_ARM_L, R_ARM_R) else 2
            lin_img, valid_img_mask, dist_in = _clean_isolated_rgba(warped_rgba, erode_px=erode_p, dilate_valid_px=12)
            z_map = reg_depth[rid]
            z_max3 = maximum_filter(z_map, size=3)

            ry, rx, P, N = reg_texels[rid]
            facing = N @ v_dir
            if is_side and rid == R_HEAD:
                side_head_ramp = np.clip((0.48 - N[:, 2]) / 0.38, 0.0, 1.0)
                keep = (facing > 0.22) & (side_head_ramp > 0.02)
            else:
                side_head_ramp = None
                keep = facing > 0.10
            if not np.any(keep):
                continue

            idx_k = np.nonzero(keep)[0]
            Pk = P[idx_k]
            fk = facing[idx_k]
            ramp_k = side_head_ramp[idx_k] if side_head_ramp is not None else None

            u_full = ((Pk @ right_v) - loc_r) / ortho + 0.5
            v_full = 0.5 - ((Pk @ up_v) - loc_u) / ortho
            in_b = (u_full >= 0.002) & (u_full <= 0.998) & (v_full >= 0.002) & (v_full <= 0.998)
            if not np.any(in_b):
                continue
            idx_k = idx_k[in_b]; Pk = Pk[in_b]; fk = fk[in_b]; u_full = u_full[in_b]; v_full = v_full[in_b]
            if ramp_k is not None:
                ramp_k = ramp_k[in_b]

            dx = np.clip(np.rint(u_full * (z_res - 1.0)).astype(np.int32), 0, z_res - 1)
            dy = np.clip(np.rint(v_full * (z_res - 1.0)).astype(np.int32), 0, z_res - 1)
            z_proj = (Pk @ v_dir) - tgt_v
            z_ref = z_map[dy, dx]
            z_nb = z_max3[dy, dx]

            unocc = (z_ref > -1e5) & (z_proj >= z_ref - 0.028) & ((z_nb - z_proj) <= 0.065)
            if not np.any(unocc):
                continue
            idx_k = idx_k[unocc]; fk = fk[unocc]; u_full = u_full[unocc]; v_full = v_full[unocc]
            if ramp_k is not None:
                ramp_k = ramp_k[unocc]

            vx = np.clip(np.rint(u_full * (W - 1.0)).astype(np.int32), 0, W - 1)
            vy = np.clip(np.rint(v_full * (H - 1.0)).astype(np.int32), 0, H - 1)
            in_m = valid_img_mask[vy, vx]
            if not np.any(in_m):
                continue
            idx_k = idx_k[in_m]; fk = fk[in_m]; u_full = u_full[in_m]; v_full = v_full[in_m]
            vx = vx[in_m]; vy = vy[in_m]
            if ramp_k is not None:
                ramp_k = ramp_k[in_m]

            edge_w = np.clip((dist_in[vy, vx] + 1.0) / 5.0, 0.10, 1.0)
            rgb_s = _bilinear_sample(lin_img, u_full, v_full).astype(np.float32)

            # Separate weights for Low-Frequency smooth cross-fade vs High-Frequency crisp detail!
            v_boost_hf = 3.5 if (rid == R_HEAD and vname == "front") else (1.30 if vname == "front" else 1.0)
            v_boost_lf = 1.6 if (rid == R_HEAD and vname == "front") else 1.0
            w_lf = (fk.astype(np.float32) ** 1.6) * edge_w.astype(np.float32) * v_boost_lf
            w_hf = (fk.astype(np.float32) ** 6.0) * edge_w.astype(np.float32) * v_boost_hf
            if ramp_k is not None:
                r2 = ramp_k.astype(np.float32) ** 2
                w_lf = w_lf * r2
                w_hf = w_hf * r2

            ty = ry[idx_k]
            tx = rx[idx_k]
            v_rgb[ty, tx] = rgb_s
            v_mask[ty, tx] = True
            v_wlf[ty, tx] = w_lf
            v_whf[ty, tx] = w_hf

        view_uv_rgb[vname] = v_rgb
        view_uv_mask[vname] = v_mask
        view_uv_w_lf[vname] = v_wlf
        view_uv_w_hf[vname] = v_whf

    # ── Step 2: Per-Region Overlap-Zone Chain Calibration (front -> right/left -> back) ──
    overlap_gains_log: dict[str, dict[str, list[float]]] = {}
    # Calibrate right & left directly to front on their 45-deg overlap texels per anatomical region
    for sname in ("right", "left"):
        overlap_gains_log[sname] = {}
        cal_rgb = view_uv_rgb[sname].copy()
        for rid, rname in REGION_NAMES.items():
            rm = valid & (tex_reg == rid)
            gmap = _fit_overlap_color_gain(
                view_uv_rgb[sname], view_uv_rgb["front"],
                view_uv_mask[sname], view_uv_mask["front"],
                rm, world_pos, min_gain=0.72, max_gain=1.65,
            )
            px_r = view_uv_mask[sname] & rm
            if np.any(px_r):
                cal_rgb[px_r] = cal_rgb[px_r] * gmap[px_r]
                overlap_gains_log[sname][rname] = [round(float(x), 3) for x in np.median(gmap[px_r], axis=0)]
        # Soft highlight roll-off to guarantee zero white clip
        hi = cal_rgb > 0.80
        cal_rgb[hi] = 0.80 + (cal_rgb[hi] - 0.80) / (1.0 + (cal_rgb[hi] - 0.80) * 3.5)
        view_uv_rgb[sname] = np.clip(cal_rgb, 0.0, 0.96)

    # Build combined calibrated side+front reference to calibrate back on its 135-deg overlap!
    ref_for_back_sum = np.zeros((H_uv, W_uv, 3), dtype=np.float32)
    ref_for_back_w = np.zeros((H_uv, W_uv), dtype=np.float32)
    for rname_v in ("right", "left", "front"):
        m = view_uv_mask[rname_v]
        w = view_uv_w_lf[rname_v]
        ref_for_back_sum[m] += view_uv_rgb[rname_v][m] * w[m, None]
        ref_for_back_w[m] += w[m]
    ref_back_mask = ref_for_back_w > 1e-5
    ref_back_rgb = np.zeros((H_uv, W_uv, 3), dtype=np.float32)
    ref_back_rgb[ref_back_mask] = ref_for_back_sum[ref_back_mask] / ref_for_back_w[ref_back_mask, None]

    overlap_gains_log["back"] = {}
    back_gmaps: dict[int, np.ndarray] = {}
    for rid, rname in REGION_NAMES.items():
        rm = valid & (tex_reg == rid)
        back_gmaps[rid] = _fit_overlap_color_gain(
            view_uv_rgb["back"], ref_back_rgb,
            view_uv_mask["back"], ref_back_mask,
            rm, world_pos, min_gain=1.15, max_gain=2.05,
        )

    # Enforce bilateral L/R gain symmetry on back arms & legs so both sides of the back match evenly
    for r_a, r_b in ((R_ARM_L, R_ARM_R), (R_LEG_L, R_LEG_R)):
        ma = view_uv_mask["back"] & (tex_reg == r_a)
        mb = view_uv_mask["back"] & (tex_reg == r_b)
        if np.any(ma) and np.any(mb):
            ga = np.median(back_gmaps[r_a][ma], axis=0)
            gb = np.median(back_gmaps[r_b][mb], axis=0)
            g_sym = (0.5 * (ga + gb)).astype(np.float32)
            # Blend 75% symmetric mean + 25% local vertical curve
            back_gmaps[r_a][ma] = 0.75 * g_sym + 0.25 * back_gmaps[r_a][ma]
            back_gmaps[r_b][mb] = 0.75 * g_sym + 0.25 * back_gmaps[r_b][mb]

    cal_back = view_uv_rgb["back"].copy()
    for rid, rname in REGION_NAMES.items():
        rm = valid & (tex_reg == rid)
        px_r = view_uv_mask["back"] & rm
        if np.any(px_r):
            cal_back[px_r] = cal_back[px_r] * back_gmaps[rid][px_r]
            overlap_gains_log["back"][rname] = [round(float(x), 3) for x in np.median(back_gmaps[rid][px_r], axis=0)]
    hi = cal_back > 0.80
    cal_back[hi] = 0.80 + (cal_back[hi] - 0.80) / (1.0 + (cal_back[hi] - 0.80) * 3.5)
    view_uv_rgb["back"] = np.clip(cal_back, 0.0, 0.96)

    # ── Step 3: 2-Band (Burt-Adelson / Laplacian) Multi-Band UV Blending ──
    # Low-Frequency band (sigma=22px) blends with wide UV-feathered weights -> invisible 45/135 deg transitions!
    # High-Frequency band (orig - LF) blends with sharp facing^6 weights -> 100% crisp brushwork & anatomy!
    lf_sum = np.zeros((H_uv, W_uv, 3), dtype=np.float64)
    lf_wsum = np.zeros((H_uv, W_uv), dtype=np.float64)
    hf_sum = np.zeros((H_uv, W_uv, 3), dtype=np.float64)
    hf_wsum = np.zeros((H_uv, W_uv), dtype=np.float64)
    seen_mask = np.zeros((H_uv, W_uv), dtype=bool)

    for vname in ("front", "right", "back", "left"):
        vm = view_uv_mask[vname]
        if not np.any(vm):
            continue
        seen_mask |= vm
        vrgb = view_uv_rgb[vname]
        vlf = _normalized_mask_blur_rgb(vrgb, vm, sigma=22.0)
        vhf = vrgb - vlf

        # Softly feather LF weight inside seen mask so view visibility boundaries cross-fade smoothly over ~25px
        wlf_raw = view_uv_w_lf[vname]
        wlf_sm = gaussian_filter(wlf_raw, sigma=14.0, mode="constant", cval=0.0)
        wlf = np.where(vm, np.maximum(wlf_sm, 1e-4), 0.0).astype(np.float64)
        whf = np.where(vm, np.maximum(view_uv_w_hf[vname], 1e-6), 0.0).astype(np.float64)

        lf_sum[vm] += wlf[vm, None] * vlf[vm].astype(np.float64)
        lf_wsum[vm] += wlf[vm]
        hf_sum[vm] += whf[vm, None] * vhf[vm].astype(np.float64)
        hf_wsum[vm] += whf[vm]

    lin_raw = np.zeros((H_uv, W_uv, 3), dtype=np.float32)
    if np.any(seen_mask):
        c_lf = lf_sum[seen_mask] / np.maximum(lf_wsum[seen_mask, None], 1e-9)
        c_hf = hf_sum[seen_mask] / np.maximum(hf_wsum[seen_mask, None], 1e-9)
        lin_raw[seen_mask] = np.clip(c_lf + c_hf, 0.0, 1.05).astype(np.float32)

    reg_cov: dict[str, float] = {}
    for rid, (ry, rx, _, _) in reg_texels.items():
        reg_cov[REGION_NAMES[rid]] = round(float(seen_mask[ry, rx].mean()), 4)

    # Narrow 5px region-seam feather along bone-partition cuts (neck/shoulder/hip)
    reg_edge = np.zeros((H_uv, W_uv), dtype=bool)
    for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        sh = np.roll(np.roll(tex_reg, dy, axis=0), dx, axis=1)
        reg_edge |= (tex_reg >= 0) & (sh >= 0) & (tex_reg != sh)
    seam_band = binary_dilation(reg_edge, iterations=6) & seen_mask
    if np.any(seam_band):
        sm = _normalized_mask_blur_rgb(lin_raw, seen_mask, sigma=3.0)
        dist_seam = distance_transform_edt(~reg_edge)
        blend = np.clip(1.0 - dist_seam / 6.5, 0.0, 1.0).astype(np.float32)
        lin_raw[seam_band] = (
            lin_raw[seam_band] * (1.0 - blend[seam_band, None]) + sm[seam_band] * blend[seam_band, None]
        )

    view_gains = overlap_gains_log

    seen_ratio = float(seen_mask.sum()) / float(max(int(valid.sum()), 1))
    lin_filled, ao_map = inpaint_unseen_per_part(lin_raw, seen_mask, valid, part_map, part_ranges, col)
    lin_delighted, delight_meta = delight_sh1_per_part(
        lin_filled, world_nrm, seen_mask, valid, part_map, strength=delight_strength
    )
    albedo_dil = dilate_rgb_with_mask(lin_delighted, valid, max_radius=40)
    albedo_u8 = np.clip(np.rint(linear_to_srgb(albedo_dil) * 255.0), 0, 255).astype(np.uint8)
    orm_u8 = build_orm_atlas(part_map, valid, ao_map, part_ranges, out_size=orm_size)

    tex_path = work_dir / "bare_texture.png"
    orm_path = work_dir / "bare_orm.png"
    glb_path = work_dir / "bare_textured.glb"
    proof_path = work_dir / "bare_skin_proof.png"

    abio = io.BytesIO()
    Image.fromarray(albedo_u8, mode="RGB").save(abio, format="PNG", optimize=True)
    tex_path.write_bytes(abio.getvalue())

    obio = io.BytesIO()
    Image.fromarray(orm_u8, mode="RGB").save(obio, format="PNG", optimize=True)
    orm_path.write_bytes(obio.getvalue())

    glb_bytes = assemble_textured_glb(proxy_path, abio.getvalue(), obio.getvalue(), glb_path, parts_doc)

    # Render comprehensive 10-panel Base Skin Audit Sheet!
    mins, maxs = pos.min(axis=0), pos.max(axis=0)
    center = (mins + maxs) * 0.5
    h_m = float(max(maxs[1] - mins[1], 0.5))
    o_full = h_m * 1.12
    head_p = np.asarray(joints_dict.get("head", [0.0, 1.48, 0.0]), dtype=np.float64)
    chest_p = np.asarray(joints_dict.get("chest", [0.0, 1.24, 0.0]), dtype=np.float64)
    sh_l = np.asarray(joints_dict.get("l_shoulder", [0.18, 1.38, 0.0]), dtype=np.float64)
    el_l = np.asarray(joints_dict.get("l_elbow", [0.28, 1.14, 0.0]), dtype=np.float64)
    wr_l = np.asarray(joints_dict.get("l_wrist", [0.36, 0.94, 0.0]), dtype=np.float64)
    legs_p = np.array([0.0, mins[1] + h_m * 0.25, 0.0], dtype=np.float64)

    elapsed = time.perf_counter() - t0
    stats = (
        f"Limb-Isolated 4-Dir Bare Base-Skin Bake | {tex_size}px UV | seen={seen_ratio*100:.1f}% | "
        f"head={reg_cov.get('head',0)*100:.0f}% torso={reg_cov.get('torso',0)*100:.0f}% "
        f"arms={(reg_cov.get('arm_l',0)+reg_cov.get('arm_r',0))*50:.0f}% legs={(reg_cov.get('leg_l',0)+reg_cov.get('leg_r',0))*50:.0f}% | "
        f"glb={glb_bytes/(1024*1024):.2f}MB | {elapsed:.1f}s"
    )

    row1 = [
        ("Delighted Base-Skin UV Atlas", None),
        ("Bare Front (0 deg)", (center, o_full, 0.0, 4.0)),
        ("Bare 3/4 (40 deg)", (center, o_full, 40.0, 6.0)),
        ("Bare Side (90 deg)", (center, o_full, 90.0, 4.0)),
        ("Bare Back (180 deg)", (center, o_full, 180.0, 4.0)),
    ]
    row2 = [
        ("Face Front (1:1)", (head_p + np.array([0.0, 0.04, 0.0]), 0.36, 0.0, 2.0)),
        ("Head Profile / Ear (75 deg)", (head_p + np.array([0.0, 0.04, 0.0]), 0.38, 75.0, 2.0)),
        ("Ribcage / Armpit (65 deg)", (chest_p + np.array([0.04, -0.02, 0.0]), 0.62, 65.0, 4.0)),
        ("Arm & Hand (1:1)", (0.5 * (el_l + wr_l), 0.48, 25.0, 4.0)),
        ("Legs & Feet (35 deg)", (legs_p, 0.86, 35.0, 6.0)),
    ]
    cell, hdr_h, lbl_h = 340, 28, 24
    sheet = Image.new("RGB", (cell * 5, hdr_h + (lbl_h + cell) * 2), (24, 26, 32))
    draw = ImageDraw.Draw(sheet)
    draw.text((10, 7), stats, fill=(180, 235, 255))
    for ri, row in enumerate((row1, row2)):
        y_off = hdr_h + ri * (lbl_h + cell)
        for ci, (label, spec) in enumerate(row):
            draw.text((ci * cell + 8, y_off + 4), label, fill=(240, 230, 200))
            if spec is None:
                sheet.paste(Image.fromarray(albedo_u8).resize((cell, cell), Image.Resampling.LANCZOS), (ci * cell, y_off + lbl_h))
            else:
                tgt_c, o_s, yw, pt = spec
                c_img = _rasterize_textured_ortho(pos, norm, uv, faces, albedo_u8, make_ortho_camera(tgt_c, o_s, yw, pt), cell)
                sheet.paste(Image.fromarray(c_img, mode="RGB"), (ci * cell, y_off + lbl_h))
    sheet.save(proof_path)

    return {
        "ok": True,
        "bare_textured_glb": str(glb_path),
        "bare_texture_png": str(tex_path),
        "bare_skin_proof": str(proof_path),
        "glb_bytes": glb_bytes,
        "seen_coverage": round(seen_ratio, 4),
        "region_coverage": reg_cov,
        "view_gains": view_gains,
        "alignment": align_log,
        "delight": delight_meta,
        "elapsed_s": round(elapsed, 2),
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Limb-isolated 4-direction base-skin UV baker for bare Parahuman mesh")
    p.add_argument("--work-dir", required=True, help="Directory with bare_proxy.glb, bare_parts.json, bare_*.png, st_*/")
    p.add_argument("--guide-json", required=True, help="Reference orbit/guide/guide.json for camera target/ortho_scale")
    p.add_argument("--size", type=int, default=2048)
    args = p.parse_args()
    res = bake_base_skin_4dir(Path(args.work_dir), Path(args.guide_json), tex_size=args.size)
    print(json.dumps(res))


if __name__ == "__main__":
    main()
