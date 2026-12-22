#!/usr/bin/env python3
"""
Differentiable Concept-Art-to-GNM-Body Fitter (PyTorch / Apache-2.0 GNM Body v4.0).

Fits a full 37,105-vertex, 64-joint GNM Body directly in its 352-dim decoupled latent
space (61 skeletal axial lengths + 100 soft-tissue body PCA + 100 face PCA + 8 hand PCA)
from 1+ concept art image(s) while jointly solving standing pose alignment (yaw + arm/leg
relaxation from A-pose) so pose differences never distort anatomical proportions.

Usage:
  workers/py/nedo_drape/.venv/bin/python workers/py/gnm_fit/fit_gnm_body.py \
      --image /path/to/source.png \
      --out-dir /path/to/out \
      --garment-slack tight|tunic|skirt|cloak \
      --target-height 1.78
"""
from __future__ import annotations

import argparse
import json
import math
import os
import struct
import time
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage
import torch
import torch.nn.functional as F


DEFAULT_GNM_NPZ = Path.home() / ".cache" / "gnm" / "models" / "v4_0" / "gnm_body.npz"


def rodrigues(axis_angle: torch.Tensor, eps: float = 1e-8) -> torch.Tensor:
    """Convert (..., 3) axis-angle vectors (radians) into (..., 3, 3) rotation matrices."""
    sq = (axis_angle * axis_angle).sum(dim=-1, keepdim=True)
    angle = torch.sqrt(torch.clamp(sq, min=eps))
    axis = axis_angle / angle
    s = torch.sin(angle)[..., None]
    c = torch.cos(angle)[..., None]
    ax, ay, az = axis[..., 0], axis[..., 1], axis[..., 2]
    z = torch.zeros_like(ax)
    K = torch.stack(
        [
            torch.stack([z, -az, ay], dim=-1),
            torch.stack([az, z, -ax], dim=-1),
            torch.stack([-ay, ax, z], dim=-1),
        ],
        dim=-2,
    )
    I = torch.eye(3, dtype=axis_angle.dtype, device=axis_angle.device).expand_as(K)
    return I + s * K + (1.0 - c) * (K @ K)


class GnmBodyModel:
    """Pure-PyTorch differentiable GNM Body v4.0 (37,105 verts, 64 control joints, 352 identity dims)."""

    def __init__(self, npz_path: Path, device: torch.device):
        data = np.load(str(npz_path), allow_pickle=True)
        self.device = device
        self.joint_names = [str(n) for n in data["joint_names"]]
        self.joint_idx = {n: i for i, n in enumerate(self.joint_names)}
        self.parents = [int(p) for p in data["joint_parent_indices"]]
        self.triangles_np = data["triangles"].astype(np.uint32)
        self.vertex_group_names = [str(n) for n in data["vertex_group_names"]]
        self.vg_idx = {n: i for i, n in enumerate(self.vertex_group_names)}
        self.vertex_groups_np = data["vertex_groups"].astype(np.float32)

        # Skin exterior subset for fast silhouette projection (still full 37k mesh on export!)
        skin_mask = self.vertex_groups_np[self.vg_idx["skin"]] > 0.5
        self.skin_mask_np = skin_mask
        self.head_mask_np = self.vertex_groups_np[self.vg_idx["head"]] > 0.5
        self.eye_mask_np = self.vertex_groups_np[self.vg_idx["eyes"]] > 0.5
        self.iris_mask_np = self.vertex_groups_np[self.vg_idx["irises"]] > 0.5
        self.pupil_mask_np = self.vertex_groups_np[self.vg_idx["pupils"]] > 0.5
        self.teeth_mask_np = self.vertex_groups_np[self.vg_idx["teeth"]] > 0.5
        self.gums_mask_np = self.vertex_groups_np[self.vg_idx["gums"]] > 0.5
        self.tongue_mask_np = self.vertex_groups_np[self.vg_idx["tongue"]] > 0.5

        # Uniform subsample of ~4,500 exterior skin vertices for blazing-fast silhouette fitting
        skin_indices = np.flatnonzero(skin_mask)
        step = max(1, len(skin_indices) // 4500)
        self.fit_vidx_np = skin_indices[::step]

        # Build vertex-normal triangle incidence on fit vertices? Even faster: precompute rest-pose
        # vertex normals and rotate by skinning transforms, OR compute face normals on skin tris!
        self.V0 = torch.from_numpy(data["template_vertex_positions"].astype(np.float32)).to(device)
        self.J0 = torch.from_numpy(data["template_joint_positions"].astype(np.float32)).to(device)
        self.V_basis = torch.from_numpy(data["vertex_identity_basis"].astype(np.float32)).to(device)
        self.J_basis = torch.from_numpy(data["joint_identity_basis"].astype(np.float32)).to(device)
        self.skel_pca = torch.from_numpy(data["skeletal_pca_mapping"].astype(np.float32)).to(device)  # (61, 61)
        self.skel_std = torch.linalg.norm(self.skel_pca, dim=0)  # (61,)
        self.W = torch.from_numpy(data["skinning_weights"].astype(np.float32)).to(device)  # (64, V)

        # Subset tensors for ultra-fast fitting forward pass (~4.5k verts instead of 37k)
        self.fit_vidx = torch.from_numpy(self.fit_vidx_np.astype(np.int64)).to(device)
        self.V0_fit = self.V0[self.fit_vidx]
        self.V_basis_fit = self.V_basis[:, self.fit_vidx, :]  # (352, Vf, 3)
        self.W_fit = self.W[:, self.fit_vidx]  # (64, Vf)

        # Compute approximate rest outward normals for the fit vertices (used to pick silhouette rim)
        V_np = data["template_vertex_positions"].astype(np.float32)
        T = self.triangles_np
        v0, v1, v2 = V_np[T[:, 0]], V_np[T[:, 1]], V_np[T[:, 2]]
        fn = np.cross(v1 - v0, v2 - v0)
        vn = np.zeros_like(V_np)
        np.add.at(vn, T[:, 0], fn)
        np.add.at(vn, T[:, 1], fn)
        np.add.at(vn, T[:, 2], fn)
        vn /= np.maximum(1e-8, np.linalg.norm(vn, axis=1, keepdims=True))
        self.N0_fit = torch.from_numpy(vn[self.fit_vidx_np].astype(np.float32)).to(device)

        # Region tags on fit vertices (head vs torso/arms/legs)
        self.fit_is_head = torch.from_numpy(self.head_mask_np[self.fit_vidx_np]).to(device)

        # Build mirror pairs for skeletal bones so left/right limbs stay strictly symmetric
        self.identity_names = [str(n) for n in data["identity_names"]]
        self.skel_mirror_pairs: list[tuple[int, int]] = []
        name_to_id = {n: i for i, n in enumerate(self.identity_names[:61])}
        for n, i in name_to_id.items():
            if "left_" in n:
                rname = n.replace("left_", "right_")
                if rname in name_to_id:
                    self.skel_mirror_pairs.append((i, name_to_id[rname]))

    def make_identity(
        self,
        z_skel: torch.Tensor,
        delta_skel: torch.Tensor,
        z_body: torch.Tensor,
        z_face: torch.Tensor,
        z_hand: torch.Tensor,
    ) -> torch.Tensor:
        # Enforce strict left/right bone symmetry on direct skeletal deltas
        sym_delta = delta_skel.clone()
        for li, ri in self.skel_mirror_pairs:
            avg = 0.5 * (delta_skel[li] + delta_skel[ri])
            sym_delta[li] = avg
            sym_delta[ri] = avg
        skel = z_skel @ self.skel_pca + sym_delta * self.skel_std
        # Also symmetrize final skel output so left/right limbs are bit-identical in length
        skel_sym = skel.clone()
        for li, ri in self.skel_mirror_pairs:
            avg = 0.5 * (skel[li] + skel[ri])
            skel_sym[li] = avg
            skel_sym[ri] = avg
        z_teeth = torch.zeros(80, dtype=z_body.dtype, device=z_body.device)
        z_eyes = torch.zeros(3, dtype=z_body.dtype, device=z_body.device)
        return torch.cat([skel_sym, z_body, z_face, z_teeth, z_hand, z_eyes], dim=0)

    def forward_lbs(
        self,
        identity: torch.Tensor,
        rotations_world: torch.Tensor,
        fit_subset: bool = True,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        """Evaluate bind-pose + world-aligned LBS skinning. Returns (V_world, J_world, R_skin_vert_z)."""
        J_bind = self.J0 + torch.einsum("i,ijc->jc", identity, self.J_basis)
        if fit_subset:
            V_bind = self.V0_fit + torch.einsum("i,ivc->vc", identity, self.V_basis_fit)
            W = self.W_fit
        else:
            V_bind = self.V0 + torch.einsum("i,ivc->vc", identity, self.V_basis)
            W = self.W

        # Forward kinematics over 64 joints (topologically ordered: parent < child)
        R_loc = rodrigues(rotations_world)  # (64, 3, 3)
        R_world: list[torch.Tensor] = []
        t_world: list[torch.Tensor] = []
        for j in range(64):
            p = self.parents[j]
            if p < 0:
                R_world.append(R_loc[j])
                t_world.append(J_bind[j])
            else:
                Rp = R_world[p]
                tp = t_world[p]
                rel = J_bind[j] - J_bind[p]
                R_world.append(Rp @ R_loc[j])
                t_world.append(tp + Rp @ rel)

        Rw = torch.stack(R_world, dim=0)  # (64, 3, 3)
        tw = torch.stack(t_world, dim=0)  # (64, 3)
        # Skinning transform per joint: v' = Rw[j] @ (v - J_bind[j]) + tw[j] = Rw[j] @ v + (tw[j] - Rw[j] @ J_bind[j])
        t_skin = tw - torch.einsum("jcd,jd->jc", Rw, J_bind)  # (64, 3)

        # Blend 64 joint transforms per vertex
        # R_v: (V, 3, 3), t_v: (V, 3)
        R_v = torch.einsum("jv,jcd->vcd", W, Rw)
        t_v = torch.einsum("jv,jc->vc", W, t_skin)
        V_world = torch.einsum("vcd,vd->vc", R_v, V_bind) + t_v

        if fit_subset:
            N_world = torch.einsum("vcd,vd->vc", R_v, self.N0_fit)
            N_world = F.normalize(N_world, dim=-1)
        else:
            N_world = torch.zeros_like(V_world)
        return V_world, tw, N_world


def extract_concept_mask(img_path: Path) -> tuple[np.ndarray, np.ndarray]:
    """Extract clean foreground mask (H, W) bool from solid/studio-backdrop concept art."""
    im = Image.open(img_path).convert("RGBA")
    arr = np.asarray(im, dtype=np.float32)
    h, w, _ = arr.shape
    alpha = arr[:, :, 3]
    if (alpha < 200).mean() > 0.08:
        mask = alpha > 128
    else:
        rgb = arr[:, :, :3]
        # Sample border median color & flood-fill background cleanly
        border = np.concatenate([rgb[0, :], rgb[-1, :], rgb[:, 0], rgb[:, -1]], axis=0)
        bg = np.median(border, axis=0)
        dist = np.linalg.norm(rgb - bg[None, None, :], axis=-1)
        bg_seed = dist < 24.0
        # Flood fill from image border only so grey clothing inside silhouette is preserved!
        border_seeds = np.zeros((h, w), dtype=bool)
        border_seeds[0, :] = bg_seed[0, :]
        border_seeds[-1, :] = bg_seed[-1, :]
        border_seeds[:, 0] = bg_seed[:, 0]
        border_seeds[:, -1] = bg_seed[:, -1]
        bg_conn = ndimage.binary_propagation(border_seeds, mask=bg_seed)
        mask = ~bg_conn
        # Remove tiny isolated specks and keep main connected figure
        labeled, n_cc = ndimage.label(mask)
        if n_cc > 1:
            sizes = ndimage.sum(mask, labeled, range(1, n_cc + 1))
            best = int(np.argmax(sizes)) + 1
            mask = labeled == best
        mask = ndimage.binary_fill_holes(mask)
    return mask, arr[:, :, :3].astype(np.uint8)


def prepare_silhouette_targets(
    mask: np.ndarray,
    garment_slack: str = "tight",
    cloth_margin: float | None = None,
) -> dict:
    """
    Build normalized [-1, 1] vertical-height-aligned silhouette fields & contour samples.
    Normalized coordinates:
      y_norm = 0.0 at bottom of feet (mask max_row), y_norm = 1.0 at top of crown (mask min_row)
      x_norm = (col - cx) / mask_height  (same isotropic metric scale as y_norm!)
    """
    ys, xs = np.nonzero(mask)
    y_top, y_bot = int(ys.min()), int(ys.max())
    x_min, x_max = int(xs.min()), int(xs.max())
    mh = max(1, y_bot - y_top)
    cx = float(np.median(xs))

    # Crop to padded square around character in isotropic pixel coords
    pad = int(mh * 0.28)
    grid_h = mh + 2 * pad
    grid_w = mh + 2 * pad
    cropped = np.zeros((grid_h, grid_w), dtype=bool)
    c_y0 = pad
    c_x0 = grid_w // 2 - int(round(cx))
    # Blit mask into centered canvas
    src_y0 = max(0, y_top)
    src_y1 = min(mask.shape[0], y_bot + 1)
    dst_y0 = c_y0 + (src_y0 - y_top)
    dst_y1 = dst_y0 + (src_y1 - src_y0)

    src_x0 = max(0, x_min)
    src_x1 = min(mask.shape[1], x_max + 1)
    dst_x0 = max(0, c_x0 + src_x0)
    dst_x1 = min(grid_w, c_x0 + src_x1)
    src_x0 = dst_x0 - c_x0
    src_x1 = dst_x1 - c_x0
    cropped[dst_y0:dst_y1, dst_x0:dst_x1] = mask[src_y0:src_y1, src_x0:src_x1]

    # Resample cropped mask to fixed 256x256 for fast GPU grid_sample
    RES = 256
    pil_m = Image.fromarray((cropped.astype(np.uint8) * 255)).resize((RES, RES), Image.NEAREST)
    m256_raw = np.asarray(pil_m) > 127

    y_top_256 = (pad / grid_h) * RES
    y_bot_256 = ((pad + mh) / grid_h) * RES
    x_ctr_256 = 0.5 * RES
    h_256 = max(1.0, y_bot_256 - y_top_256)

    # Apply garment-thickness inward erosion on clothed regions (torso/arms/cloak/apron) while
    # preserving bare head & feet silhouette so loose coats/fur capes don't inflate body fat!
    default_margin = {"tight": 0.004, "tunic": 0.020, "skirt": 0.014, "cloak": 0.036}.get(garment_slack, 0.01)
    margin = default_margin if cloth_margin is None else cloth_margin
    if margin > 1e-4:
        erode_px = max(1, int(round(margin * h_256)))
        dist_in_px = ndimage.distance_transform_edt(m256_raw)
        rows = np.arange(RES)[:, None]
        yn_rows = (y_bot_256 - rows) / h_256
        # Full garment thickness on torso/cloak band (0.20..0.82), zero erosion on head (>0.86) and soles (<0.08)
        band_scale = np.clip((0.86 - yn_rows) / 0.10, 0.0, 1.0) * np.clip((yn_rows - 0.08) / 0.12, 0.0, 1.0)
        m256 = m256_raw & (dist_in_px >= (erode_px * band_scale))
    else:
        m256 = m256_raw

    # Outside distance field in normalized height units (mh maps to 1.0)
    scale_px_per_h = RES / (grid_h / float(mh))
    dist_out = ndimage.distance_transform_edt(~m256).astype(np.float32) / scale_px_per_h

    # Boundary contour pixels on m256
    eroded = ndimage.binary_erosion(m256)
    boundary = m256 & (~eroded)
    by, bx = np.nonzero(boundary)

    contour_x = (bx.astype(np.float32) - x_ctr_256) / h_256
    contour_y = (y_bot_256 - by.astype(np.float32)) / h_256

    # Subsample contour evenly to ~420 points
    if len(contour_x) > 420:
        idx = np.linspace(0, len(contour_x) - 1, 420).astype(int)
        contour_x = contour_x[idx]
        contour_y = contour_y[idx]

    # Per-contour-point region weights accounting for garment bulk!
    # Head (y > 0.84), shoulders/upper torso (0.64..0.84), waist/hips (0.44..0.64), legs (0.04..0.44)
    cw = np.ones_like(contour_y, dtype=np.float32)
    # Slightly discount hairstyle/ponytail spikes above top 5% or asymmetric hair wisps
    cw[contour_y > 0.94] *= 0.65
    if garment_slack == "skirt":
        # Wide ankle/knee skirt hides true thigh/calf silhouette: keep body INSIDE skirt (dist_out)
        # without inflating legs to fill the entire skirt hem!
        skirt_band = (contour_y >= 0.14) & (contour_y <= 0.56)
        cw[skirt_band] *= 0.06
        # Also give modest slack on puffy sleeves
        cw[(contour_y >= 0.56) & (contour_y <= 0.78)] *= 0.72
    elif garment_slack == "tunic":
        # Apron / long tunic / fur cloak hides crotch gap & adds ~15% shoulder/hem bulk
        apron_band = (contour_y >= 0.26) & (contour_y <= 0.55)
        cw[apron_band] *= 0.25
        cw[(contour_y >= 0.66) & (contour_y <= 0.85)] *= 0.75
    elif garment_slack == "cloak":
        # Heavy fur/shoulder cloak adds outer shoulder & back bulk
        cw[(contour_y >= 0.28) & (contour_y <= 0.84)] *= 0.22
    else:  # tight
        cw *= 1.0

    # Measure horizontal width profile at 48 vertical slices (y_norm in 0.04..0.96)
    slice_ys = np.linspace(0.04, 0.96, 48, dtype=np.float32)
    slice_x_min = np.zeros(48, dtype=np.float32)
    slice_x_max = np.zeros(48, dtype=np.float32)
    slice_valid = np.zeros(48, dtype=np.float32)
    for i, yn in enumerate(slice_ys):
        row = int(round(y_bot_256 - yn * h_256))
        if 0 <= row < RES:
            cols = np.flatnonzero(m256[row])
            if len(cols) >= 3:
                slice_x_min[i] = (cols.min() - x_ctr_256) / h_256
                slice_x_max[i] = (cols.max() - x_ctr_256) / h_256
                w_val = 1.0
                if garment_slack == "skirt" and 0.14 <= yn <= 0.56:
                    w_val = 0.05
                elif garment_slack == "tunic" and 0.26 <= yn <= 0.55:
                    w_val = 0.25
                elif garment_slack == "cloak" and 0.28 <= yn <= 0.84:
                    w_val = 0.18
                slice_valid[i] = w_val

    return {
        "mask_256": m256,
        "dist_out": dist_out,
        "contour_xy": np.stack([contour_x, contour_y], axis=-1),
        "contour_w": cw,
        "slice_ys": slice_ys,
        "slice_xmin": slice_x_min,
        "slice_xmax": slice_x_max,
        "slice_w": slice_valid,
        "y_top_256": y_top_256,
        "y_bot_256": y_bot_256,
        "x_ctr_256": x_ctr_256,
        "h_256": h_256,
        "res": RES,
        "bbox_aspect": float((x_max - x_min) / mh),
    }


def write_glb_mesh(
    out_path: Path,
    positions: np.ndarray,
    triangles: np.ndarray,
    vertex_colors: np.ndarray,
    name: str = "gnm_body",
) -> None:
    """Write a self-contained binary glTF 2.0 (.glb) with smooth normals & vertex colors."""
    pos = np.ascontiguousarray(positions, dtype=np.float32)
    idx = np.ascontiguousarray(triangles.reshape(-1), dtype=np.uint32)
    col = np.ascontiguousarray(vertex_colors, dtype=np.float32)

    # Smooth vertex normals
    v0 = pos[triangles[:, 0]]
    v1 = pos[triangles[:, 1]]
    v2 = pos[triangles[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    nrm = np.zeros_like(pos)
    np.add.at(nrm, triangles[:, 0], fn)
    np.add.at(nrm, triangles[:, 1], fn)
    np.add.at(nrm, triangles[:, 2], fn)
    nrm /= np.maximum(1e-8, np.linalg.norm(nrm, axis=1, keepdims=True))
    nrm = np.ascontiguousarray(nrm, dtype=np.float32)

    chunks: list[bytes] = []
    views: list[dict] = []
    cursor = 0

    def push(raw: bytes, target: int | None = None) -> int:
        nonlocal cursor
        pad = (4 - (cursor % 4)) % 4
        if pad:
            chunks.append(b"\x00" * pad)
            cursor += pad
        vi = len(views)
        bv = {"buffer": 0, "byteOffset": cursor, "byteLength": len(raw)}
        if target is not None:
            bv["target"] = target
        views.append(bv)
        chunks.append(raw)
        cursor += len(raw)
        return vi

    bv_pos = push(pos.tobytes(), 34962)
    bv_nrm = push(nrm.tobytes(), 34962)
    bv_col = push(col.tobytes(), 34962)
    bv_idx = push(idx.tobytes(), 34963)
    pad = (4 - (cursor % 4)) % 4
    if pad:
        chunks.append(b"\x00" * pad)
        cursor += pad
    bin_blob = b"".join(chunks)

    vc = int(pos.shape[0])
    doc = {
        "asset": {"version": "2.0", "generator": "asset-studio gnm_fit/1"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": name, "mesh": 0}],
        "meshes": [
            {
                "name": name,
                "primitives": [
                    {
                        "attributes": {"POSITION": 0, "NORMAL": 1, "COLOR_0": 2},
                        "indices": 3,
                        "material": 0,
                    }
                ],
            }
        ],
        "materials": [
            {
                "name": f"{name}_mat",
                "pbrMetallicRoughness": {
                    "baseColorFactor": [1.0, 1.0, 1.0, 1.0],
                    "metallicFactor": 0.0,
                    "roughnessFactor": 0.62,
                },
            }
        ],
        "accessors": [
            {
                "bufferView": bv_pos,
                "componentType": 5126,
                "count": vc,
                "type": "VEC3",
                "min": [float(x) for x in pos.min(0)],
                "max": [float(x) for x in pos.max(0)],
            },
            {"bufferView": bv_nrm, "componentType": 5126, "count": vc, "type": "VEC3"},
            {"bufferView": bv_col, "componentType": 5126, "count": vc, "type": "VEC3"},
            {"bufferView": bv_idx, "componentType": 5125, "count": int(idx.size), "type": "SCALAR"},
        ],
        "bufferViews": views,
        "buffers": [{"byteLength": len(bin_blob)}],
    }

    json_bytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    jpad = (4 - (len(json_bytes) % 4)) % 4
    json_bytes += b" " * jpad

    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_blob)
    header = struct.pack("<3I", 0x46546C67, 2, total_len)
    jhdr = struct.pack("<2I", len(json_bytes), 0x4E4F534A)
    bhdr = struct.pack("<2I", len(bin_blob), 0x004E4942)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(header + jhdr + json_bytes + bhdr + bin_blob)


def fit_gnm_to_concept(
    model: GnmBodyModel,
    image_path: Path,
    garment_slack: str = "tight",
    gender: str = "neutral",
    cloth_margin: float | None = None,
    target_height_m: float | None = None,
    side_image_path: Path | None = None,
    side_facing: str = "left",
    ortho: bool = False,
    steps_stage1: int = 120,
    steps_stage2: int = 220,
) -> dict:
    t0 = time.perf_counter()
    device = model.device
    mask, _ = extract_concept_mask(image_path)
    tgt = prepare_silhouette_targets(mask, garment_slack=garment_slack, cloth_margin=cloth_margin)

    dist_out_t = torch.from_numpy(tgt["dist_out"]).to(device)[None, None, :, :]  # (1, 1, H, W)
    contour_xy = torch.from_numpy(tgt["contour_xy"]).to(device)  # (K, 2)
    contour_w = torch.from_numpy(tgt["contour_w"]).to(device)  # (K,)
    slice_ys = torch.from_numpy(tgt["slice_ys"]).to(device)
    slice_xmin = torch.from_numpy(tgt["slice_xmin"]).to(device)
    slice_xmax = torch.from_numpy(tgt["slice_xmax"]).to(device)
    slice_w = torch.from_numpy(tgt["slice_w"]).to(device)

    side_tensors = None
    if side_image_path is not None:
        smask, _ = extract_concept_mask(side_image_path)
        stgt = prepare_silhouette_targets(smask, garment_slack=garment_slack, cloth_margin=cloth_margin)
        side_tensors = {
            "dist_out": torch.from_numpy(stgt["dist_out"]).to(device)[None, None, :, :],
            "contour_xy": torch.from_numpy(stgt["contour_xy"]).to(device),
            "contour_w": torch.from_numpy(stgt["contour_w"]).to(device),
            "slice_ys": torch.from_numpy(stgt["slice_ys"]).to(device),
            "slice_xmin": torch.from_numpy(stgt["slice_xmin"]).to(device),
            "slice_xmax": torch.from_numpy(stgt["slice_xmax"]).to(device),
            "slice_w": torch.from_numpy(stgt["slice_w"]).to(device),
            "res": float(stgt["res"]),
            "y_bot_256": float(stgt["y_bot_256"]),
            "x_ctr_256": float(stgt["x_ctr_256"]),
            "h_256": float(stgt["h_256"]),
        }

    res = float(tgt["res"])
    y_bot_256 = float(tgt["y_bot_256"])
    x_ctr_256 = float(tgt["x_ctr_256"])
    h_256 = float(tgt["h_256"])

    # Latent identity parameters (strictly correlated skeletal PCA — zero mutant independent bone stretches!)
    z_skel_init = torch.zeros(61, device=device)
    z_body_init = torch.zeros(100, device=device)
    if gender == "male":
        z_skel_init[1] = 1.2
        z_body_init[1] = -2.0
    elif gender == "female":
        z_skel_init[1] = -0.5
        z_skel_init[4] = 0.6
        z_body_init[1] = 1.5

    z_skel = z_skel_init.clone().detach().requires_grad_(True)
    delta_skel = torch.zeros(61, device=device, requires_grad=False)
    z_body = z_body_init.clone().detach().requires_grad_(True)
    z_face = torch.zeros(100, device=device, requires_grad=True)
    z_hand = torch.zeros(8, device=device, requires_grad=True)

    # Progressive PCA prior weights: macro modes (0..15) stay free to express true builds,
    # while high-order micro modes (16..99) are heavily regularized so silhouette noise never creates mutant bulges!
    idx_s = torch.arange(61, dtype=torch.float32, device=device)
    idx_b = torch.arange(100, dtype=torch.float32, device=device)
    idx_f = torch.arange(100, dtype=torch.float32, device=device)
    skel_reg = torch.where(idx_s < 12, 1.0 + 0.15 * idx_s, 4.0 + 0.65 * idx_s)
    body_reg = torch.where(idx_b < 14, 1.0 + 0.12 * idx_b, 5.0 + 0.80 * idx_b)
    face_reg = 2.0 + 0.25 * idx_f

    # Pose params: [yaw, arm_drop, arm_fwd, elbow_b, leg_sp, front_x_off, scale, side_z_off]
    pose_init = torch.tensor(
        [0.0, 0.0 if side_image_path else 0.42, 0.0, 0.08, 0.0, 0.0, 1.0, 0.0],
        dtype=torch.float32,
        device=device,
    )

    ji = model.joint_idx
    j_hips = ji["hips"]
    j_larm, j_rarm = ji["left_arm"], ji["right_arm"]
    j_lelbow, j_relbow = ji["left_elbow"], ji["right_elbow"]
    j_lleg, j_rleg = ji["left_leg"], ji["right_leg"]

    def build_rotations(pp: torch.Tensor) -> torch.Tensor:
        rot = torch.zeros((64, 3), dtype=pp.dtype, device=pp.device)
        yaw = torch.tensor(0.0, device=pp.device) if side_image_path is not None else torch.clamp(pp[0], -0.34, 0.34)
        arm_drop = torch.clamp(pp[1], -0.45, 0.68)
        arm_fwd = torch.clamp(pp[2], -0.55, 0.35)
        elbow_b = torch.clamp(pp[3], 0.0, 0.65)
        leg_sp = torch.clamp(pp[4], -0.22, 0.22)

        rot[j_hips, 1] = yaw
        rot[j_larm, 2] = -arm_drop
        rot[j_rarm, 2] = arm_drop
        rot[j_larm, 1] = arm_fwd
        rot[j_rarm, 1] = -arm_fwd
        rot[j_lelbow, 2] = elbow_b * 0.25
        rot[j_relbow, 2] = -elbow_b * 0.25
        rot[j_lelbow, 0] = -elbow_b * 0.40
        rot[j_relbow, 0] = -elbow_b * 0.40
        rot[j_lleg, 2] = leg_sp
        rot[j_rleg, 2] = -leg_sp
        return rot

    def project_norm(V: torch.Tensor, pp: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        y_min = V[:, 1].min()
        y_max = V[:, 1].max()
        h = torch.clamp(y_max - y_min, min=0.5)
        x_off = torch.clamp(pp[5], -0.08, 0.08)
        y_scale = torch.tensor(1.0, device=pp.device) if ortho else torch.clamp(pp[6], 0.94, 1.06)
        if ortho:
            xn = (V[:, 0] / h) * y_scale + x_off
        else:
            z_rel = V[:, 2] - V[:, 2].mean()
            persp = 1.0 / (1.0 - 0.10 * z_rel)
            xn = (V[:, 0] * persp) / h * y_scale + x_off
        yn = (V[:, 1] - y_min) / h * y_scale
        return xn, yn, h

    # Stage 0a: Coarse grid search over (arm_drop, leg_sp) on Front, then (arm_fwd, elbow_b) on Side!
    with torch.no_grad():
        init_ident = model.make_identity(z_skel, delta_skel, z_body, z_face, z_hand)
        best_score = 1e9
        best_ad, best_ls = float(pose_init[1].item()), 0.0
        for ad in [-0.20, -0.05, 0.05, 0.18, 0.35, 0.52, 0.65]:
            for ls in [-0.08, 0.0, 0.08]:
                cand = pose_init.clone()
                cand[1] = ad
                cand[4] = ls
                Vc, _, Nc = model.forward_lbs(init_ident, build_rotations(cand), fit_subset=True)
                xnc, ync, _ = project_norm(Vc, cand)
                rim = Nc[:, 2].abs() < 0.72
                pts = torch.stack([xnc[rim], ync[rim]], dim=-1)
                d2 = torch.cdist(contour_xy, pts, p=2.0).pow(2)
                c2m = (d2.min(dim=1).values * contour_w).sum() / (contour_w.sum() + 1e-6)
                m2c = d2.min(dim=0).values.mean()
                sc = float((c2m + 0.45 * m2c).item())
                if sc < best_score:
                    best_score = sc
                    best_ad, best_ls = ad, ls
        pose_init[1] = best_ad
        pose_init[4] = best_ls

        if side_tensors is not None:
            z_sign = -1.0 if side_facing == "left" else 1.0
            best_s = 1e9
            best_af, best_eb = 0.0, 0.08
            for af in [-0.45, -0.25, -0.10, 0.0, 0.15]:
                for eb in [0.0, 0.20, 0.42]:
                    cand = pose_init.clone()
                    cand[2] = af
                    cand[3] = eb
                    Vc, _, Nc = model.forward_lbs(init_ident, build_rotations(cand), fit_subset=True)
                    _, ync, hc = project_norm(Vc, cand)
                    znc = z_sign * (Vc[:, 2] - Vc[:, 2].mean()) / hc
                    rim = Nc[:, 0].abs() < 0.72
                    pts = torch.stack([znc[rim], ync[rim]], dim=-1)
                    d2 = torch.cdist(side_tensors["contour_xy"], pts, p=2.0).pow(2)
                    c2m = (d2.min(dim=1).values * side_tensors["contour_w"]).sum() / (side_tensors["contour_w"].sum() + 1e-6)
                    m2c = d2.min(dim=0).values.mean()
                    sc = float((c2m + 0.45 * m2c).item())
                    if sc < best_s:
                        best_s = sc
                        best_af, best_eb = af, eb
            pose_init[2] = best_af
            pose_init[3] = best_eb

    pose_params = pose_init.clone().detach().requires_grad_(True)
    pose_anchor_ad = best_ad

    def view_silhouette_loss(
        u_proj: torch.Tensor,
        v_proj: torch.Tensor,
        n_view_z: torch.Tensor,
        d_out_img: torch.Tensor,
        c_xy: torch.Tensor,
        c_w: torch.Tensor,
        s_ys: torch.Tensor,
        s_xmin: torch.Tensor,
        s_xmax: torch.Tensor,
        s_w: torch.Tensor,
        v_res: float,
        v_ybot: float,
        v_xctr: float,
        v_h256: float,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        px = v_xctr + u_proj * v_h256
        py = v_ybot - v_proj * v_h256
        gx = (px / (v_res - 1.0)) * 2.0 - 1.0
        gy = (py / (v_res - 1.0)) * 2.0 - 1.0
        grid = torch.stack([gx, gy], dim=-1)[None, None, :, :]
        d_out = F.grid_sample(d_out_img, grid, mode="bilinear", padding_mode="border", align_corners=True).view(-1)
        l_out = (d_out * d_out).mean() * 28.0

        # Bidirectional rim-to-contour Chamfer: snaps BOTH outer silhouette AND inner waist/thigh/arm contours!
        rim_mask = n_view_z.abs() < 0.68
        if rim_mask.sum() < 200:
            rim_mask = torch.ones_like(rim_mask)
        pts_rim = torch.stack([u_proj[rim_mask], v_proj[rim_mask]], dim=-1)
        d2 = torch.cdist(c_xy, pts_rim, p=2.0).pow(2)
        min_c2m = d2.min(dim=1).values
        min_m2c = d2.min(dim=0).values
        l_cnt = (
            (min_c2m * c_w).sum() / (c_w.sum() + 1e-6) * 44.0
            + min_m2c.mean() * 14.0
        )

        band_half = 0.020
        temp = 75.0
        dy = (v_proj[None, :] - s_ys[:, None]).abs()
        in_band = dy < band_half
        large_neg = torch.full_like(dy, -1e4)
        u_exp = u_proj[None, :].expand_as(dy)
        pred_umax = torch.logsumexp(torch.where(in_band, u_exp, large_neg) * temp, dim=1) / temp
        pred_umin = -torch.logsumexp(torch.where(in_band, -u_exp, large_neg) * temp, dim=1) / temp
        eff_w = s_w * in_band.any(dim=1).float()
        if eff_w.sum() > 1e-4:
            l_prof = (((pred_umin - s_xmin).pow(2) + (pred_umax - s_xmax).pow(2)) * eff_w).sum() / (eff_w.sum() + 1e-6) * 12.0
        else:
            l_prof = torch.tensor(0.0, device=device)
        return l_out, l_cnt, l_prof

    def compute_loss(stage: int) -> tuple[torch.Tensor, dict]:
        identity = model.make_identity(z_skel, delta_skel, z_body, z_face, z_hand)
        rot = build_rotations(pose_params)
        V, _, N = model.forward_lbs(identity, rot, fit_subset=True)
        xn, yn, h_m = project_norm(V, pose_params)

        loss_out, loss_contour, loss_prof = view_silhouette_loss(
            xn, yn, N[:, 2], dist_out_t, contour_xy, contour_w,
            slice_ys, slice_xmin, slice_xmax, slice_w, res, y_bot_256, x_ctr_256, h_256,
        )

        # Optional Side Profile View (camera at +X looking toward -X sees +Z nose pointing LEFT; -X sees RIGHT)
        loss_side = torch.tensor(0.0, device=device)
        if side_tensors is not None:
            z_off = torch.clamp(pose_params[7], -0.10, 0.10)
            z_sign = -1.0 if side_facing == "left" else 1.0
            zn = (z_sign * (V[:, 2] - V[:, 2].mean()) / h_m) + z_off
            s_out, s_cnt, s_prof = view_silhouette_loss(
                zn, yn, N[:, 0],
                side_tensors["dist_out"], side_tensors["contour_xy"], side_tensors["contour_w"],
                side_tensors["slice_ys"], side_tensors["slice_xmin"], side_tensors["slice_xmax"], side_tensors["slice_w"],
                side_tensors["res"], side_tensors["y_bot_256"], side_tensors["x_ctr_256"], side_tensors["h_256"],
            )
            loss_side = (s_out + s_cnt + s_prof) * 0.90

        # Anatomical gender prior
        loss_gender = torch.tensor(0.0, device=device)
        if gender == "male":
            loss_gender = (
                F.relu(z_body[1] + 1.2).pow(2) * 0.25
                + F.relu(z_body[4] - 0.3).pow(2) * 0.10
                + F.relu(-z_skel[1] + 0.4).pow(2) * 0.08
                + F.relu(z_skel[4] - 0.2).pow(2) * 0.08
            )
        elif gender == "female":
            loss_gender = (
                F.relu(0.8 - z_body[1]).pow(2) * 0.20
                + F.relu(z_skel[1] - 0.5).pow(2) * 0.06
            )

        # Keep arm_drop anchored near coarse pose solution so arms never sneak into torso
        loss_pose_reg = 0.04 * (pose_params[1] - pose_anchor_ad).pow(2)

        # Lighter PCA prior on macro modes when 2 views constrain X & Z, strong damping on micro modes!
        base_prior = 0.0055 if side_tensors is not None else 0.014
        prior_w = base_prior * (1.4 if stage == 1 else 1.0)
        loss_prior = (
            prior_w * ((z_skel.pow(2) * skel_reg).mean() * 0.9)
            + prior_w * ((z_body.pow(2) * body_reg).mean() * 1.1)
            + prior_w * ((z_face.pow(2) * face_reg).mean() * 2.0)
            + prior_w * (z_hand.pow(2).mean() * 1.6)
            + 0.025 * (pose_params[6] - 1.0).pow(2)
            + 0.020 * pose_params[5].pow(2)
            + loss_pose_reg
        )

        loss_h = torch.tensor(0.0, device=device)
        if target_height_m is not None:
            loss_h = ((h_m - target_height_m) ** 2) * 10.0

        total = loss_out + loss_contour + loss_prof + loss_side + loss_gender + loss_prior + loss_h
        stats = {
            "total": float(total.item()),
            "out": float(loss_out.item()),
            "contour": float(loss_contour.item()),
            "prof": float(loss_prof.item()),
            "side": float(loss_side.item()),
            "gender": float(loss_gender.item()),
            "prior": float(loss_prior.item()),
            "height_m": float(h_m.item()),
        }
        return total, stats

    # Stage 0b: Pose-only alignment (45 steps) before unlocking body identity!
    opt0 = torch.optim.Adam([pose_params], lr=0.025)
    for step in range(45):
        opt0.zero_grad()
        loss, _ = compute_loss(stage=0)
        loss.backward()
        opt0.step()

    # Stage 1: Pose + Correlated Skeletal Proportions + Macro Body Build
    opt1 = torch.optim.Adam(
        [
            {"params": [z_skel, z_body], "lr": 0.055},
            {"params": [pose_params], "lr": 0.015},
        ]
    )
    for step in range(steps_stage1):
        opt1.zero_grad()
        loss, _ = compute_loss(stage=1)
        loss.backward()
        opt1.step()
        with torch.no_grad():
            z_skel[:12].clamp_(-3.3, 3.3)
            z_skel[12:].clamp_(-1.4, 1.4)
            z_body[:14].clamp_(-3.5, 3.5)
            z_body[14:].clamp_(-1.2, 1.2)

    # Stage 2: Fine 352-dim Latent Refinement
    opt2 = torch.optim.Adam(
        [
            {"params": [z_skel, z_body], "lr": 0.024},
            {"params": [z_face, z_hand], "lr": 0.012},
            {"params": [pose_params], "lr": 0.010},
        ]
    )
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt2, T_max=steps_stage2, eta_min=0.002)
    final_stats = {}
    for step in range(steps_stage2):
        opt2.zero_grad()
        loss, final_stats = compute_loss(stage=2)
        loss.backward()
        opt2.step()
        sched.step()
        with torch.no_grad():
            z_skel[:12].clamp_(-3.5, 3.5)
            z_skel[12:].clamp_(-1.4, 1.4)
            z_body[:14].clamp_(-3.6, 3.6)
            z_body[14:].clamp_(-1.2, 1.2)
            z_face.clamp_(-1.8, 1.8)
            z_hand.clamp_(-1.8, 1.8)

    # Evaluate final full-resolution 37,105-vert meshes (A-pose + Posed)
    with torch.no_grad():
        identity = model.make_identity(z_skel, delta_skel, z_body, z_face, z_hand)
        zero_rot = torch.zeros((64, 3), dtype=torch.float32, device=device)
        posed_rot = build_rotations(pose_params)

        V_apose, J_apose, _ = model.forward_lbs(identity, zero_rot, fit_subset=False)
        V_posed, J_posed, _ = model.forward_lbs(identity, posed_rot, fit_subset=False)

        # Ground both meshes cleanly at Y = 0
        V_apose_np = V_apose.cpu().numpy()
        V_apose_np[:, 1] -= V_apose_np[:, 1].min()
        V_posed_np = V_posed.cpu().numpy()
        V_posed_np[:, 1] -= V_posed_np[:, 1].min()

        # Optional exact target-height scale if requested
        raw_h = float(V_apose_np[:, 1].max() - V_apose_np[:, 1].min())
        if target_height_m is not None and raw_h > 0.4:
            sc = target_height_m / raw_h
            V_apose_np *= sc
            V_posed_np *= sc
            raw_h = target_height_m

        # Compute 2D silhouette IoU on posed mesh for quantitative reporting
        xn_p, yn_p, _ = project_norm(V_posed[model.fit_vidx], pose_params)
        px = np.clip(np.round((x_ctr_256 + xn_p.cpu().numpy() * h_256)).astype(int), 0, int(res) - 1)
        py = np.clip(np.round((y_bot_256 - yn_p.cpu().numpy() * h_256)).astype(int), 0, int(res) - 1)
        pred_mask = np.zeros_like(tgt["mask_256"])
        pred_mask[py, px] = True
        pred_mask = ndimage.binary_dilation(pred_mask, iterations=3)
        pred_mask = ndimage.binary_fill_holes(pred_mask)
        inter = float(np.logical_and(pred_mask, tgt["mask_256"]).sum())
        union = float(np.logical_or(pred_mask, tgt["mask_256"]).sum())
        iou = inter / max(1.0, union)

        # Clean warm sculptural clay vertex colors (avoids washed-out white blowouts under studio lighting)
        vcol = np.full((V_apose_np.shape[0], 3), [0.56, 0.44, 0.37], dtype=np.float32)
        vcol[model.eye_mask_np] = [0.92, 0.90, 0.87]
        vcol[model.iris_mask_np] = [0.24, 0.34, 0.44]
        vcol[model.pupil_mask_np] = [0.05, 0.05, 0.06]
        vcol[model.teeth_mask_np] = [0.92, 0.89, 0.82]
        vcol[model.gums_mask_np] = [0.65, 0.36, 0.36]
        vcol[model.tongue_mask_np] = [0.62, 0.34, 0.36]

    elapsed_s = time.perf_counter() - t0
    return {
        "V_apose": V_apose_np,
        "V_posed": V_posed_np,
        "vcol": vcol,
        "identity": identity.detach().cpu().numpy().tolist(),
        "z_skel": z_skel.detach().cpu().numpy().tolist(),
        "z_body": z_body.detach().cpu().numpy().tolist(),
        "z_face": z_face.detach().cpu().numpy().tolist(),
        "pose_params": pose_params.detach().cpu().numpy().tolist(),
        "height_m": raw_h,
        "silhouette_iou": round(iou, 4),
        "elapsed_s": round(elapsed_s, 2),
        "stats": final_stats,
        "pred_mask_256": pred_mask,
        "target_mask_256": tgt["mask_256"],
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Fit Apache-2.0 GNM Body v4.0 directly to concept art.")
    ap.add_argument("--image", required=True, help="Front concept art / turnaround image path")
    ap.add_argument("--side-image", default=None, help="Optional side-profile turnaround image path")
    ap.add_argument("--side-facing", choices=["left", "right"], default="left", help="Which way the nose faces in --side-image")
    ap.add_argument("--ortho", action="store_true", help="Use orthographic projection (for orthographic turnarounds)")
    ap.add_argument("--out-dir", required=True, help="Output directory for fitted GLBs & JSON")
    ap.add_argument("--gnm-npz", default=str(DEFAULT_GNM_NPZ), help="Path to gnm_body.npz")
    ap.add_argument("--garment-slack", choices=["tight", "tunic", "skirt", "cloak"], default="tight")
    ap.add_argument("--gender", choices=["neutral", "male", "female"], default="neutral")
    ap.add_argument("--cloth-margin", type=float, default=None, help="Optional inward garment-thickness margin (fraction of height)")
    ap.add_argument("--target-height", type=float, default=None, help="Optional target stature in metres")
    ap.add_argument("--device", default="auto", choices=["auto", "cuda", "cpu"])
    ap.add_argument("--name", default="gnm_fit", help="Output stem name")
    args = ap.parse_args()

    if args.device == "auto":
        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    else:
        device = torch.device(args.device)

    model = GnmBodyModel(Path(args.gnm_npz), device=device)
    res = fit_gnm_to_concept(
        model,
        Path(args.image),
        garment_slack=args.garment_slack,
        gender=args.gender,
        cloth_margin=args.cloth_margin,
        target_height_m=args.target_height,
        side_image_path=Path(args.side_image) if args.side_image else None,
        side_facing=args.side_facing,
        ortho=args.ortho,
    )

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    apose_glb = out_dir / f"{args.name}_apose.glb"
    posed_glb = out_dir / f"{args.name}_posed.glb"
    write_glb_mesh(apose_glb, res["V_apose"], model.triangles_np, res["vcol"], name=f"{args.name}_apose")
    write_glb_mesh(posed_glb, res["V_posed"], model.triangles_np, res["vcol"], name=f"{args.name}_posed")

    # Save silhouette overlay diagnostic PNG (green=overlap, red=concept-only, blue=gnm-only)
    tm = res["target_mask_256"]
    pm = res["pred_mask_256"]
    diag = np.full((tm.shape[0], tm.shape[1], 3), 24, dtype=np.uint8)
    diag[tm & pm] = [70, 215, 115]
    diag[tm & ~pm] = [225, 85, 75]
    diag[~tm & pm] = [80, 145, 240]
    Image.fromarray(diag).save(out_dir / f"{args.name}_silhouette_diag.png")

    meta = {
        "schema": "parahuman-gnm-fit/1",
        "name": args.name,
        "image": str(args.image),
        "garmentSlack": args.garment_slack,
        "device": str(device),
        "heightM": round(res["height_m"], 4),
        "silhouetteIoU": res["silhouette_iou"],
        "elapsedS": res["elapsed_s"],
        "stats": res["stats"],
        "aposeGlb": str(apose_glb),
        "posedGlb": str(posed_glb),
        "gnmIdentity": [round(float(x), 5) for x in res["identity"]],
        "poseParams": [round(float(x), 5) for x in res["pose_params"]],
    }
    meta_path = out_dir / f"{args.name}_fit.json"
    meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(json.dumps({k: v for k, v in meta.items() if k != "gnmIdentity"}, indent=2))


if __name__ == "__main__":
    main()
