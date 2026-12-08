"""Layer-Isolated ("Airbrush Stencil") Multi-View UV Painter with SeeThrough Hybrid Blending.

Combines the razor-sharp original 1024px orbit art with SeeThrough semantic layer
decomposition and per-layer isolated 3D depth passes:

  1. Original Crisp Pixels Where Visible + SeeThrough Pixels Where Occluded:
     For every semantic layer `G` on a SeeThrough-decomposed view:
       - Inside `G`'s exact SeeThrough alpha mask where NO upper occluder layer covers it:
         uses 100% original unmodified 1024px `v_vi.png` pixels (zero VAE softening on eyes,
         nose, lips, armor scratches, or leather stitching!).
       - Where an upper occluder layer DOES cover `G` (e.g. `front_hair` over forehead/brow,
         `handwear`/pauldrons over tunic shoulders, `topwear`/`bottomwear` over upper thighs,
         head over `back_hair`): smoothly fills from SeeThrough's inpainted underneath layer!
  2. Per-Layer Isolated Depth Buffers:
     Each layer paints with its own isolated depth pass (`wig` hidden during `head_face`,
     `armor` hidden during `tunic` & `arm_skin`, `tunic` hidden during `trousers`, etc.)
     so occluding meshes never block painting underneath them.
  3. Airbrush Stencil Masking Across All 24 Orbit Views:
     Erodes each layer's mask away from neighbor boundaries and dilates clean interior donor
     pixels outward across the rim so adjacent layers NEVER bleed across seams.
"""
from __future__ import annotations

import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image
from scipy.ndimage import binary_dilation, binary_erosion, distance_transform_edt, gaussian_filter, maximum_filter


# Paint group IDs
G_HEAD_FACE = 0   # head/neck skin + eyes + eyebrows
G_HAIR = 1        # wig
G_TUNIC = 2       # jerkin / top (+ cap)
G_BELT = 3        # belt
G_TROUSERS = 4    # trousers / bottom (+ cap)
G_BOOTS = 5       # boots (+ cap)
G_ARMOR = 6       # pauldrons + bracers
G_ARM_SKIN = 7    # torso/arms/hands skin below neck

GROUP_NAMES = {
    G_HEAD_FACE: "head_face",
    G_HAIR: "hair",
    G_TUNIC: "tunic",
    G_BELT: "belt",
    G_TROUSERS: "trousers",
    G_BOOTS: "boots",
    G_ARMOR: "armor",
    G_ARM_SKIN: "arm_skin",
}

# SeeThrough full_*.png files composing each group's isolated RGBA layer
SEETHROUGH_GROUP_SOURCES: dict[int, list[str]] = {
    G_HEAD_FACE: [
        "neck", "ears", "ears-r", "ears-l", "face", "nose", "mouth",
        "eyewhite-r", "eyewhite-l", "irides-r", "irides-l",
        "eyelash-r", "eyelash-l", "eyebrow-r", "eyebrow-l",
    ],
    G_HAIR: ["back_hair", "front_hair"],
    G_TUNIC: ["bottomwear", "topwear"],
    G_BELT: ["bottomwear", "topwear"],
    G_TROUSERS: ["legwear"],
    G_BOOTS: ["footwear"],
    G_ARMOR: ["handwear-r", "handwear-l"],
    G_ARM_SKIN: ["handwear-r", "handwear-l"],
}

# Which upper SeeThrough layers occlude each group in the composite image
# (pixels covered by these layers pull from SeeThrough's inpainted underneath art instead of raw v_vi.png!)
SEETHROUGH_UPPER_OCCLUDERS: dict[int, list[str]] = {
    G_HEAD_FACE: ["front_hair", "back_hair", "topwear"],
    G_HAIR: [],  # front hair is on top; for back_hair behind face, face occludes back_hair (handled below)
    G_TUNIC: ["handwear-r", "handwear-l", "front_hair", "back_hair"],
    G_BELT: ["handwear-r", "handwear-l"],
    G_TROUSERS: ["topwear", "bottomwear", "footwear"],
    G_BOOTS: [],
    G_ARMOR: ["front_hair", "back_hair"],
    G_ARM_SKIN: ["topwear", "bottomwear"],
}


def _srgb_to_linear(c: np.ndarray) -> np.ndarray:
    c = np.clip(c, 0.0, 1.0)
    return np.where(c <= 0.04045, c / 12.92, np.power((c + 0.055) / 1.055, 2.4))


def classify_triangles_and_texels(
    pos: np.ndarray,
    faces: np.ndarray,
    part_ranges: list[dict[str, Any]],
    part_map: np.ndarray,
    world_pos: np.ndarray,
    valid: np.ndarray,
    joints: dict[str, Any],
) -> tuple[np.ndarray, np.ndarray]:
    """Assign every mesh triangle and every valid UV texel to one of the 8 semantic paint groups."""
    head_y = float(joints.get("head", [0.0, 1.48, 0.0])[1])
    neck_cut_y = head_y - 0.12

    part_to_base_group: dict[int, int] = {}
    for pid, pr in enumerate(part_ranges):
        gname = str(pr.get("garmentName", ""))
        pname = str(pr.get("name", ""))
        if gname in ("eyes", "skin_head") or "eyebrow" in pname:
            part_to_base_group[pid] = G_HEAD_FACE
        elif gname == "hair":
            part_to_base_group[pid] = G_HAIR
        elif gname == "top" or "jerkin" in pname:
            part_to_base_group[pid] = G_TUNIC
        elif gname == "belt":
            part_to_base_group[pid] = G_BELT
        elif gname == "bottom" or "trousers" in pname:
            part_to_base_group[pid] = G_TROUSERS
        elif gname == "boots" or "boots" in pname:
            part_to_base_group[pid] = G_BOOTS
        elif gname == "armor":
            part_to_base_group[pid] = G_ARMOR
        elif gname in ("skin_body", "skin_hand_l", "skin_hand_r"):
            part_to_base_group[pid] = G_ARM_SKIN
        else:
            part_to_base_group[pid] = G_TUNIC

    tri_group = np.full(len(faces), -1, dtype=np.int16)
    tri_cy = pos[faces, 1].mean(axis=1)
    for pid, pr in enumerate(part_ranges):
        ts, tc = int(pr["triStart"]), int(pr["triCount"])
        if tc <= 0:
            continue
        bg = part_to_base_group[pid]
        if bg == G_ARM_SKIN:
            sub_y = tri_cy[ts : ts + tc]
            tri_group[ts : ts + tc] = np.where(sub_y >= neck_cut_y, G_HEAD_FACE, G_ARM_SKIN)
        else:
            tri_group[ts : ts + tc] = bg

    texel_group = np.full(valid.shape, -1, dtype=np.int16)
    for pid, bg in part_to_base_group.items():
        pm = valid & (part_map == pid)
        if not np.any(pm):
            continue
        if bg == G_ARM_SKIN:
            is_head = world_pos[:, :, 1] >= neck_cut_y
            texel_group[pm & is_head] = G_HEAD_FACE
            texel_group[pm & (~is_head)] = G_ARM_SKIN
        else:
            texel_group[pm] = bg

    return tri_group, texel_group


def _rasterize_ortho_id_and_depth(
    pos: np.ndarray,
    faces: np.ndarray,
    tri_group: np.ndarray,
    cam: dict[str, Any],
    size: int = 512,
    allowed_groups: set[int] | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Fast vectorized software ortho rasterizer returning (zbuf, idbuf) for a subset of layers."""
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
    if allowed_groups is not None:
        front = front & np.isin(tri_group, list(allowed_groups))

    min_x = np.maximum(0, np.floor(np.minimum(np.minimum(x0, x1), x2)).astype(np.int32))
    max_x = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(x0, x1), x2)).astype(np.int32))
    min_y = np.maximum(0, np.floor(np.minimum(np.minimum(y0, y1), y2)).astype(np.int32))
    max_y = np.minimum(size - 1, np.ceil(np.maximum(np.maximum(y0, y1), y2)).astype(np.int32))
    tris = np.nonzero(front & (min_x <= max_x) & (min_y <= max_y))[0]

    zbuf = np.full((size, size), -1e6, dtype=np.float32)
    idbuf = np.full((size, size), -1, dtype=np.int16)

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
        sub_z = zbuf[my0 : my1 + 1, mx0 : mx1 + 1]
        upd = ins & (zt > sub_z)
        if not np.any(upd):
            continue
        sub_z[upd] = zt[upd]
        idbuf[my0 : my1 + 1, mx0 : mx1 + 1][upd] = tri_group[t]

    return zbuf, idbuf


def _clean_layer_image(
    rgb_u8: np.ndarray,
    layer_mask: np.ndarray,
    erode_px: int = 2,
    dilate_max_px: int = 12,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Airbrush stencil cleaner: keep interior pixels of `layer_mask` and dilate clean donors outward."""
    if not np.any(layer_mask):
        h, w = layer_mask.shape
        return (
            np.zeros((h, w, 3), dtype=np.float32),
            np.zeros((h, w), dtype=bool),
            np.zeros((h, w), dtype=np.float32),
        )

    clean = binary_erosion(layer_mask, iterations=erode_px) if erode_px > 0 else layer_mask
    if int(clean.sum()) < 16:
        clean = layer_mask

    dist_in = distance_transform_edt(layer_mask).astype(np.float32)
    dist_out, donor_idx = distance_transform_edt(~clean, return_indices=True)

    rgb = rgb_u8.copy()
    replace = ~clean
    rgb[replace] = rgb_u8[donor_idx[0][replace], donor_idx[1][replace]]

    valid_mask = layer_mask | (dist_out <= float(min(dilate_max_px, 6)))
    lin_rgb = _srgb_to_linear(rgb.astype(np.float32) / 255.0).astype(np.float32)
    return lin_rgb, valid_mask, dist_in


def _load_seethrough_alpha(st_dir: Path, names: list[str], size: tuple[int, int]) -> np.ndarray:
    """Return union alpha mask (bool, HxW) of named SeeThrough layers."""
    h, w = size[1], size[0]
    mask = np.zeros((h, w), dtype=bool)
    for n in names:
        p = st_dir / f"full_{n}.png"
        if p.is_file():
            im = Image.open(p).convert("RGBA")
            if im.size != size:
                im = im.resize(size, Image.Resampling.LANCZOS)
            mask |= np.asarray(im, dtype=np.uint8)[:, :, 3] > 56
    return mask


def _load_seethrough_group_hybrid_rgb(
    st_dir: Path,
    group_id: int,
    orig_rgb: np.ndarray,
    orig_alpha: np.ndarray,
    size: tuple[int, int],
) -> tuple[np.ndarray, np.ndarray] | None:
    """Build hybrid RGB + alpha mask for `group_id`:
      - 100% original crisp `v_vi.png` pixels where this layer is directly visible (not occluded)
      - SeeThrough inpainted underneath pixels where an upper layer occludes this layer!
    """
    names = SEETHROUGH_GROUP_SOURCES.get(group_id, [])
    base = Image.new("RGBA", size, (0, 0, 0, 0))
    found = 0
    for n in names:
        p = st_dir / f"full_{n}.png"
        if p.is_file():
            layer = Image.open(p).convert("RGBA")
            if layer.size != size:
                layer = layer.resize(size, Image.Resampling.LANCZOS)
            base = Image.alpha_composite(base, layer)
            found += 1
    if found == 0:
        return None

    st_arr = np.asarray(base, dtype=np.uint8)
    st_alpha = st_arr[:, :, 3] > 88
    if int(st_alpha.sum()) < 40:
        return None
    st_rgb = st_arr[:, :, :3].astype(np.float32)

    # Determine which pixels of this layer were OCCLUDED in the original composite image
    occ_names = SEETHROUGH_UPPER_OCCLUDERS.get(group_id, [])
    if group_id == G_HAIR:
        # For hair, front_hair is on top of face; only back_hair pixels behind face/neck are occluded!
        fh_mask = _load_seethrough_alpha(st_dir, ["front_hair"], size)
        face_mask = _load_seethrough_alpha(st_dir, ["face", "neck", "ears", "ears-l", "ears-r"], size)
        occ_mask = face_mask & (~fh_mask)
    elif occ_names:
        occ_mask = _load_seethrough_alpha(st_dir, occ_names, size)
    else:
        occ_mask = np.zeros(st_alpha.shape, dtype=bool)

    # Dilate occluder mask by 2px so hairline / strap / cuff transition fringe cleanly pulls from SeeThrough
    if np.any(occ_mask):
        occ_dil = binary_dilation(occ_mask, iterations=2)
        # Soft 1.5px feather between original crisp pixels (where unoccluded) and SeeThrough (where occluded)
        use_st_f = gaussian_filter(occ_dil.astype(np.float32), sigma=1.5)
        use_st_f = np.where(occ_mask, 1.0, use_st_f)
    else:
        use_st_f = np.zeros(st_alpha.shape, dtype=np.float32)

    # Anywhere outside original silhouette also pulls from SeeThrough
    use_st_f = np.where(orig_alpha, use_st_f, 1.0)
    hybrid = orig_rgb.astype(np.float32) * (1.0 - use_st_f[:, :, None]) + st_rgb * use_st_f[:, :, None]
    hybrid_u8 = np.clip(np.rint(hybrid), 0, 255).astype(np.uint8)
    return hybrid_u8, st_alpha


def accumulate_layer_isolated_albedo(
    pos: np.ndarray,
    faces: np.ndarray,
    world_pos: np.ndarray,
    world_nrm: np.ndarray,
    part_map: np.ndarray,
    valid: np.ndarray,
    part_ranges: list[dict[str, Any]],
    joints: dict[str, Any],
    guide: dict[str, Any],
    bank: dict[str, Any],
    bank_dir: Path,
    seethrough_dirs_by_view: dict[int, Path],
    bilinear_sample_fn: Any,
    z_res: int = 512,
    depth_tol: float = 0.024,
) -> tuple[np.ndarray, np.ndarray, dict[str, Any]]:
    """Paint each semantic layer of `proxy.glb` in isolation (airbrush stencil + SeeThrough hybrid)."""
    t0 = time.perf_counter()
    tri_group, texel_group = classify_triangles_and_texels(
        pos, faces, part_ranges, part_map, world_pos, valid, joints
    )

    depth_occluders: dict[int, set[int]] = {
        G_HEAD_FACE: {G_HEAD_FACE},
        G_HAIR: {G_HAIR, G_HEAD_FACE},
        G_TUNIC: {G_TUNIC, G_BELT},
        G_BELT: {G_BELT, G_TUNIC},
        G_TROUSERS: {G_TROUSERS},
        G_BOOTS: {G_BOOTS},
        G_ARMOR: {G_ARMOR, G_ARM_SKIN, G_TUNIC},
        G_ARM_SKIN: {G_ARM_SKIN, G_HEAD_FACE},
    }
    subsplit_groups = {G_ARMOR, G_ARM_SKIN, G_BELT}

    group_indices: dict[int, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
    group_acc: dict[int, dict[str, np.ndarray]] = {}
    for gid in GROUP_NAMES:
        gm = valid & (texel_group == gid)
        if not np.any(gm):
            continue
        gy, gx = np.nonzero(gm)
        M = len(gy)
        group_indices[gid] = (gy, gx, world_pos[gy, gx], world_nrm[gy, gx])
        group_acc[gid] = {
            "b1_rgb": np.zeros((M, 3), dtype=np.float32),
            "b1_w": np.zeros((M,), dtype=np.float64),
            "b2_rgb": np.zeros((M, 3), dtype=np.float32),
            "b2_w": np.zeros((M,), dtype=np.float64),
        }

    cams_by_frame = {int(c["frame"]): c for c in guide["cameras"]}
    st_views_used = 0
    views_used = 0

    for vi, bv in enumerate(bank["views"]):
        fi = int(bv["frame"])
        cam = cams_by_frame.get(fi)
        if cam is None:
            continue
        v_path = bank_dir / bv["file"]
        if not v_path.is_file():
            continue

        rgba_full = np.asarray(Image.open(v_path).convert("RGBA"), dtype=np.uint8)
        vh, vw = rgba_full.shape[0], rgba_full.shape[1]
        rgb_full = rgba_full[:, :, :3]
        alpha_full = rgba_full[:, :, 3] > 96

        z_full_z, id_full_z = _rasterize_ortho_id_and_depth(pos, faces, tri_group, cam, size=z_res, allowed_groups=None)
        z_full_max3 = maximum_filter(z_full_z, size=3)
        sy = np.clip((np.arange(vh) * z_res) // vh, 0, z_res - 1)
        sx = np.clip((np.arange(vw) * z_res) // vw, 0, z_res - 1)
        id_full_px = id_full_z[sy[:, None], sx[None, :]]

        st_dir = seethrough_dirs_by_view.get(vi)
        has_st = st_dir is not None and st_dir.is_dir()
        if has_st:
            st_views_used += 1
        views_used += 1

        right = np.asarray(cam["right"], dtype=np.float32)
        up = np.asarray(cam["up"], dtype=np.float32)
        v_dir = np.asarray(cam["v_to_cam"], dtype=np.float32)
        loc = np.asarray(cam["location"], dtype=np.float32)
        tgt = np.asarray(cam["target"], dtype=np.float32)
        ortho = float(cam["ortho_scale"])
        yaw = float(cam.get("yaw_deg", 0.0))
        yaw_abs = abs(((yaw + 180.0) % 360.0) - 180.0)
        # Strong front anchor boost so dead-on crisp v_000 eyes/face dominate over 3/4 views
        front_boost = 1.65 if yaw_abs < 1.5 else (1.20 if yaw_abs > 178.5 else 1.0)

        loc_r = float(loc @ right)
        loc_u = float(loc @ up)
        tgt_v = float(tgt @ v_dir)

        for gid, (gy, gx, P, N) in group_indices.items():
            st_pair = _load_seethrough_group_hybrid_rgb(st_dir, gid, rgb_full, alpha_full, (vw, vh)) if has_st else None

            if st_pair is not None:
                st_rgb, st_alpha = st_pair
                if gid in subsplit_groups:
                    mesh_g_tol = binary_dilation(id_full_px == gid, iterations=2)
                    layer_mask = st_alpha & mesh_g_tol
                    erode_px = 2
                else:
                    if gid == G_TUNIC and yaw_abs > 10.0 and yaw_abs < 170.0:
                        # On oblique 3/4 views where SeeThrough kept pauldrons on topwear, exclude armor stencil cleanly
                        armor_px = binary_dilation(id_full_px == G_ARMOR, iterations=5)
                        layer_mask = st_alpha & (~armor_px)
                    else:
                        layer_mask = st_alpha
                    erode_px = 1 if gid == G_HEAD_FACE else 2

                lin_img, valid_img_mask, dist_in = _clean_layer_image(
                    st_rgb, layer_mask, erode_px=erode_px, dilate_max_px=12
                )
                st_boost = 4.0 if gid in (G_HEAD_FACE, G_HAIR, G_TROUSERS, G_BOOTS, G_TUNIC) else 2.0
                z_map, _ = _rasterize_ortho_id_and_depth(
                    pos, faces, tri_group, cam, size=z_res, allowed_groups=depth_occluders[gid]
                )
                z_max3 = maximum_filter(z_map, size=3)
            else:
                mesh_g = (id_full_px == gid) & alpha_full
                if int(mesh_g.sum()) < 24:
                    continue
                lin_img, valid_img_mask, dist_in = _clean_layer_image(
                    rgb_full, mesh_g, erode_px=2, dilate_max_px=8
                )
                st_boost = 1.0
                z_map = z_full_z
                z_max3 = z_full_max3

            if not np.any(valid_img_mask):
                continue

            facing = N @ v_dir
            keep = facing > 0.16
            if not np.any(keep):
                continue

            idx_k = np.nonzero(keep)[0]
            Pk = P[idx_k]
            fk = facing[idx_k]

            u_full = ((Pk @ right) - loc_r) / ortho + 0.5
            v_full = 0.5 - ((Pk @ up) - loc_u) / ortho
            in_b = (u_full >= 0.002) & (u_full <= 0.998) & (v_full >= 0.002) & (v_full <= 0.998)
            if not np.any(in_b):
                continue

            idx_k = idx_k[in_b]
            Pk = Pk[in_b]
            fk = fk[in_b]
            u_full = u_full[in_b]
            v_full = v_full[in_b]

            dx = np.clip(np.rint(u_full * (z_res - 1.0)).astype(np.int32), 0, z_res - 1)
            dy = np.clip(np.rint(v_full * (z_res - 1.0)).astype(np.int32), 0, z_res - 1)
            z_proj = (Pk @ v_dir) - tgt_v
            z_ref = z_map[dy, dx]
            z_nb = z_max3[dy, dx]

            unocc = (z_ref > -1e5) & (z_proj >= z_ref - depth_tol) & ((z_nb - z_proj) <= 0.055)
            if not np.any(unocc):
                continue

            idx_k = idx_k[unocc]
            fk = fk[unocc]
            u_full = u_full[unocc]
            v_full = v_full[unocc]

            vx = np.clip(np.rint(u_full * (vw - 1.0)).astype(np.int32), 0, vw - 1)
            vy = np.clip(np.rint(v_full * (vh - 1.0)).astype(np.int32), 0, vh - 1)
            in_m = valid_img_mask[vy, vx]
            if not np.any(in_m):
                continue

            idx_k = idx_k[in_m]
            fk = fk[in_m]
            u_full = u_full[in_m]
            v_full = v_full[in_m]
            vx = vx[in_m]
            vy = vy[in_m]

            edge_w = np.clip((dist_in[vy, vx] - 0.5) / 3.0, 0.08, 1.0)
            w = (fk.astype(np.float64) ** 12) * edge_w.astype(np.float64) * front_boost * st_boost
            rgb_s = bilinear_sample_fn(lin_img, u_full, v_full).astype(np.float32)

            acc = group_acc[gid]
            b1_w, b1_rgb = acc["b1_w"], acc["b1_rgb"]
            b2_w, b2_rgb = acc["b2_w"], acc["b2_rgb"]

            gt1 = w > b1_w[idx_k]
            if np.any(gt1):
                g1 = idx_k[gt1]
                b2_w[g1] = b1_w[g1]
                b2_rgb[g1] = b1_rgb[g1]
                b1_w[g1] = w[gt1]
                b1_rgb[g1] = rgb_s[gt1]
            rem = ~gt1
            if np.any(rem):
                gr = idx_k[rem]
                wr = w[rem]
                gt2 = wr > b2_w[gr]
                if np.any(gt2):
                    g2 = gr[gt2]
                    b2_w[g2] = wr[gt2]
                    b2_rgb[g2] = rgb_s[rem][gt2]

    H, W = valid.shape
    lin_atlas = np.zeros((H, W, 3), dtype=np.float32)
    seen_mask = np.zeros((H, W), dtype=bool)
    per_layer_cov: dict[str, float] = {}

    for gid, (gy, gx, _, _) in group_indices.items():
        acc = group_acc[gid]
        b1_w, b1_rgb = acc["b1_w"], acc["b1_rgb"]
        b2_w, b2_rgb = acc["b2_w"], acc["b2_rgb"]
        has = b1_w > 1e-12
        if np.any(has):
            w1 = b1_w[has]
            w2 = np.where(b2_w[has] >= 0.25 * w1, b2_w[has], 0.0)
            wsum = np.maximum(w1 + w2, 1e-12)
            avg = (
                (w1[:, None] * b1_rgb[has].astype(np.float64) + w2[:, None] * b2_rgb[has].astype(np.float64))
                / wsum[:, None]
            ).astype(np.float32)
            lin_atlas[gy[has], gx[has]] = avg
            seen_mask[gy[has], gx[has]] = True
        per_layer_cov[GROUP_NAMES[gid]] = round(float(has.mean()), 4) if len(gy) else 0.0

    elapsed = time.perf_counter() - t0
    meta = {
        "mode": "layer-isolated-airbrush",
        "views_used": views_used,
        "seethrough_views_used": st_views_used,
        "per_layer_coverage": per_layer_cov,
        "elapsed_s": round(elapsed, 2),
    }
    return lin_atlas, seen_mask, meta
