#!/usr/bin/env python3
"""
Differentiable Concept-Art-to-GNM-Body Fitter (PyTorch / Apache-2.0 GNM Body v4.0).

Fits a full 37,105-vertex, 64-joint GNM Body directly in its 352-dim decoupled latent
space (61 skeletal axial lengths + 100 soft-tissue body PCA + 100 face PCA + 8 hand PCA)
from a standing front concept and optional side view. In a single view shoulder span,
sleeve width and upper-body coverage inform soft priors for the parts hidden by clothing.
Depth is inferred unless a profile is supplied.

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
import struct
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage
from scipy.spatial import cKDTree
import torch
import torch.nn.functional as F


DEFAULT_GNM_NPZ = Path.home() / ".cache" / "gnm" / "models" / "v4_0" / "gnm_body.npz"
DEFAULT_GNM_HEAD_NPZ = Path.home() / ".cache" / "gnm" / "models" / "v4_0" / "gnm_head.npz"
DEFAULT_GLR_TFLITE = Path.home() / ".cache" / "gnm" / "prediction" / "v4_0" / "landmarks" / "head" / "edge_xxs" / "model.tflite"
DEFAULT_GMR_TFLITE = Path.home() / ".cache" / "gnm" / "prediction" / "v4_0" / "gmr" / "head" / "vit_large" / "model.tflite"
GARMENT_MARGIN = {"tight": 0.004, "tunic": 0.012, "skirt": 0.008, "cloak": 0.018}


def crop_square_replicate(rgb: np.ndarray, cx: float, cy: float, side: float, out_size: int) -> np.ndarray:
    """Extract a square crop centered at (cx, cy) with replicate border padding, resized to out_size."""
    h, w, _ = rgb.shape
    half = max(4.0, side * 0.5)
    x0 = int(round(cx - half))
    y0 = int(round(cy - half))
    x1 = int(round(cx + half))
    y1 = int(round(cy + half))
    pad_l = max(0, -x0)
    pad_t = max(0, -y0)
    pad_r = max(0, x1 - w)
    pad_b = max(0, y1 - h)
    if pad_l or pad_t or pad_r or pad_b:
        padded = np.pad(rgb, ((pad_t, pad_b), (pad_l, pad_r), (0, 0)), mode="edge")
        patch = padded[y0 + pad_t : y1 + pad_t, x0 + pad_l : x1 + pad_l]
    else:
        patch = rgb[y0:y1, x0:x1]
    return np.asarray(Image.fromarray(patch).resize((out_size, out_size), Image.BILINEAR), dtype=np.uint8)


def predict_gmr_head_identity(
    rgb: np.ndarray,
    mask: np.ndarray,
    glr_tflite: Path = DEFAULT_GLR_TFLITE,
    gmr_tflite: Path = DEFAULT_GMR_TFLITE,
    face_image_path: Path | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Run Apache-2.0 Google GNM Head Prediction (GLR edge_xxs -> GMR vit_large) on a concept portrait.
    Returns `(id_head_253, gmr_crop_252_rgb)`.
    """
    from ai_edge_litert.interpreter import Interpreter

    if face_image_path is not None:
        face_rgb = np.asarray(Image.open(face_image_path).convert("RGB"), dtype=np.uint8)
        fh, fw, _ = face_rgb.shape
        init_cx, init_cy, init_side = fw * 0.5, fh * 0.5, float(max(fw, fh))
        src_rgb = face_rgb
    else:
        ys, xs = np.nonzero(mask)
        y_top, y_bot = int(ys.min()), int(ys.max())
        mh = max(1, y_bot - y_top)
        # Measure horizontal head center in top 15% of foreground mask
        head_rows = ys <= (y_top + int(0.16 * mh))
        h_xs = xs[head_rows] if head_rows.any() else xs
        init_cx = float(np.median(h_xs))
        init_cy = float(y_top + 0.085 * mh)
        init_side = float(max(0.24 * mh, (h_xs.max() - h_xs.min()) * 1.45))
        src_rgb = rgb

    # Stage A: Refine exact face ROI using GLR 729-landmark detector (expansion_factor = 0.20)
    cx, cy, side = init_cx, init_cy, init_side
    if glr_tflite.is_file():
        glr_crop = crop_square_replicate(src_rgb, cx, cy, side, 448)
        glr = Interpreter(model_path=str(glr_tflite))
        r_glr = glr.get_signature_runner("serving_default")
        out_glr = r_glr(image=glr_crop[None])
        lm = out_glr["landmarks_pixel"][0]  # (729, 2) in [0, 448]
        # Keep confident landmarks (lowest 85% variance) for robust ROI centering
        var = out_glr["landmarks_variances"][0, :, 0]
        good = var <= np.percentile(var, 85)
        lm_g = lm[good] if good.sum() >= 50 else lm
        lx0, ly0 = float(lm_g[:, 0].min()), float(lm_g[:, 1].min())
        lx1, ly1 = float(lm_g[:, 0].max()), float(lm_g[:, 1].max())
        l_cx = 0.5 * (lx0 + lx1)
        l_cy = 0.5 * (ly0 + ly1)
        l_side = max(lx1 - lx0, ly1 - ly0) * (1.0 + 2.0 * 0.20)
        # Map ROI center & size back to src_rgb pixel coords
        scale = side / 448.0
        cx = (cx - 0.5 * side) + l_cx * scale
        cy = (cy - 0.5 * side) + l_cy * scale
        side = l_side * scale

    # Stage B: Run GMR vit_large 3D head identity regressor on 252x252 aligned crop
    gmr_crop = crop_square_replicate(src_rgb, cx, cy, side, 252)
    gmr = Interpreter(model_path=str(gmr_tflite))
    r_gmr = gmr.get_signature_runner("inference")
    out_gmr = r_gmr(color_image=gmr_crop[None])
    id_head = out_gmr["identity.coefficients"][0].astype(np.float32)
    return id_head, gmr_crop


def build_head_to_body_transfer(
    body_npz_path: Path,
    head_npz_path: Path,
    id_head: np.ndarray,
) -> dict:
    """
    Compute exact vertex-level GMR Head -> GNM Body facial displacement transfer:
      - `b_face_idx`: 5,646 face+ears vertices (0.000000m template match!) for 3D optimization loss
      - `dV_face_target`: (5646, 3) mean-centered facial displacement from GMR Head
      - `dV_body_head_full`: (37105, 3) neck-blended GMR facial displacement for seamless final sculpt
    """
    hb = np.load(str(body_npz_path), allow_pickle=True)
    hh = np.load(str(head_npz_path), allow_pickle=True)
    Vb = hb["template_vertex_positions"].astype(np.float32)
    Vh = hh["template_vertex_positions"].astype(np.float32)
    vg_b = {str(n): i for i, n in enumerate(hb["vertex_group_names"])}
    vg_h = {str(n): i for i, n in enumerate(hh["vertex_group_names"])}

    off = (
        Vb[hb["vertex_groups"][vg_b["nose_region"]] > 0.5].mean(0)
        - Vh[hh["vertex_groups"][vg_h["nose_region"]] > 0.5].mean(0)
    )
    tree = cKDTree(Vh + off)

    # Full GMR head delta (identity only, neutral expression & neutral pose!)
    dV_head_all = np.tensordot(id_head, hh["vertex_identity_basis"].astype(np.float32), axes=(0, 0))

    # 1. Exact 5,646 face+ears correspondence for PyTorch optimization loss
    b_face_idx = np.flatnonzero(
        (hb["vertex_groups"][vg_b["hockey_mask"]] > 0.5) | (hb["vertex_groups"][vg_b["ears"]] > 0.5)
    )
    _, nn_face = tree.query(Vb[b_face_idx], k=1)
    dV_face_raw = dV_head_all[nn_face]
    face_mean = dV_face_raw.mean(axis=0, keepdims=True)
    dV_face_target = (dV_face_raw - face_mean).astype(np.float32)

    # 2. Seamless full-head + neck-collar transfer (1.0 on head/face/eyes/teeth/ears, smooth cosine falloff on neck)
    b_head_all = np.flatnonzero(hb["vertex_groups"][vg_b["head"]] > 0.5)
    dists_h, nn_h = tree.query(Vb[b_head_all], k=1)
    dV_head_mapped = (dV_head_all[nn_h] - face_mean).astype(np.float32)

    # Smooth cosine falloff across neck collar so head merges into shoulders with ZERO seam!
    neck_y = float(hb["template_joint_positions"][list(hb["joint_names"]).index("neck")][1])
    y_lo = neck_y - 0.015
    y_hi = neck_y + 0.085
    vy = Vb[b_head_all, 1]
    t = np.clip((vy - y_lo) / max(1e-4, y_hi - y_lo), 0.0, 1.0)
    w_neck = 0.5 - 0.5 * np.cos(np.pi * t)
    # Keep eyes/teeth/gums/tongue at full 1.0 weight inside skull
    interior = (
        (hb["vertex_groups"][vg_b["eyes"], b_head_all] > 0.5)
        | (hb["vertex_groups"][vg_b["teeth"], b_head_all] > 0.5)
        | (hb["vertex_groups"][vg_b["gums"], b_head_all] > 0.5)
        | (hb["vertex_groups"][vg_b["tongue"], b_head_all] > 0.5)
    )
    w_neck = np.where(interior, 1.0, w_neck)
    # Also taper any distant collar verts (>4mm from gnm_head template) cleanly to zero
    w_dist = np.clip(1.0 - np.maximum(0.0, dists_h - 0.002) / 0.005, 0.0, 1.0)
    w_total = (w_neck * w_dist)[:, None].astype(np.float32)

    dV_body_full = np.zeros_like(Vb)
    dV_body_full[b_head_all] = dV_head_mapped * w_total
    w_body_full = np.zeros(len(Vb), dtype=np.float32)
    w_body_full[b_head_all] = w_total[:, 0]

    return {
        "b_face_idx": b_face_idx,
        "dV_face_target": dV_face_target,
        "dV_body_full": dV_body_full,
        "w_body_full": w_body_full,
    }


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

        # Tie mirrored bone lengths. Allow one extra coordinated adjustment of
        # the lumbar/thoracic chain so shortening it needn't narrow the clavicles.
        self.identity_names = [str(n) for n in data["identity_names"]]
        name_to_id = {n: i for i, n in enumerate(self.identity_names[:61])}
        mirror = list(range(61))
        for n, i in name_to_id.items():
            if "left_" in n:
                rname = n.replace("left_", "right_")
                if rname in name_to_id:
                    j = name_to_id[rname]
                    mirror[i], mirror[j] = j, i
        self.skel_mirror = torch.tensor(mirror, device=device)
        self.spine = torch.zeros_like(self.skel_std)
        for name in ("skel_spine_1", "skel_spine_2", "skel_spine_3"):
            self.spine[name_to_id[name]] = 1.0
        self.measurement_base, self.measurement_basis = self._upper_body_measurements()

    def _upper_body_measurements(self) -> tuple[torch.Tensor, torch.Tensor]:
        """Linear bind-space measurements in metres, independent of camera and arm pose.

        Select surface patches once on the v4 template. Averaging their basis rows
        lets the optimizer measure the same points on each candidate without
        evaluating or skinning the full mesh.
        """
        v = self.V0
        shoulder = self.J0[self.joint_idx["left_arm"]]
        upper_arm = self.J0[self.joint_idx["left_elbow"]] - shoulder
        along = (v - shoulder) @ upper_arm / upper_arm.square().sum()
        arm = (self.W.argmax(dim=0) == self.joint_idx["left_arm"]) & ((along - 0.5).abs() < 0.13)
        across = F.normalize(torch.stack([-upper_arm[1], upper_arm[0], v.new_zeros(())]), dim=0)
        # v4 is a 1.708 m Y-up A-pose. Keep the arms out of the two trunk bands.
        trunk = v[:, 0].abs() < 0.20
        chest = trunk & (v[:, 1] > 1.21) & (v[:, 1] < 1.32)
        waist = trunk & (v[:, 1] > 1.04) & (v[:, 1] < 1.14)
        front = v.new_tensor([0., 0., 1.])
        right = v.new_tensor([1., 0., 0.])

        def patch(region: torch.Tensor, direction: torch.Tensor) -> torch.Tensor:
            return (v @ direction).masked_fill(~region, -torch.inf).topk(16).indices

        def distance(a: torch.Tensor, b: torch.Tensor, axis: torch.Tensor) -> torch.Tensor:
            base = (v[a].mean(0) - v[b].mean(0)) @ axis
            basis = (self.V_basis[:, a].mean(1) - self.V_basis[:, b].mean(1)) @ axis
            return torch.cat([base.view(1), basis])

        measures = torch.stack([
            distance(patch(arm, across), patch(arm, -across), across),
            distance(patch(waist, right), patch(waist, -right), right),
            distance(patch(chest, front), patch(waist, front), front),
        ])
        return measures[:, 0], measures[:, 1:]

    def make_identity(
        self,
        z_skel: torch.Tensor,
        delta_skel: torch.Tensor,
        z_body: torch.Tensor,
        z_face: torch.Tensor,
        z_hand: torch.Tensor,
    ) -> torch.Tensor:
        skel = z_skel @ self.skel_pca + delta_skel * self.skel_std
        skel_sym = 0.5 * (skel + skel[self.skel_mirror])
        z_teeth = torch.zeros(80, dtype=z_body.dtype, device=z_body.device)
        z_eyes = torch.zeros(3, dtype=z_body.dtype, device=z_body.device)
        return torch.cat([skel_sym, z_body, z_face, z_teeth, z_hand, z_eyes], dim=0)

    def forward_lbs(
        self,
        identity: torch.Tensor,
        rotations_world: torch.Tensor,
        fit_subset: bool = True,
        extra_bind_delta: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        """Evaluate bind-pose + world-aligned LBS skinning. Returns (V_world, J_world, R_skin_vert_z)."""
        J_bind = self.J0 + torch.einsum("i,ijc->jc", identity, self.J_basis)
        if fit_subset:
            V_bind = self.V0_fit + torch.einsum("i,ivc->vc", identity, self.V_basis_fit)
            W = self.W_fit
        else:
            V_bind = self.V0 + torch.einsum("i,ivc->vc", identity, self.V_basis)
            if extra_bind_delta is not None:
                V_bind = V_bind + extra_bind_delta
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


def read_concept(img_path: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Return the main silhouette, RGB and a second mask retaining enclosed gaps."""
    im = Image.open(img_path).convert("RGBA")
    arr = np.asarray(im, dtype=np.float32)
    h, w, _ = arr.shape
    alpha = arr[:, :, 3]
    if (alpha < 200).mean() > 0.08:
        mask = alpha > 128
        detail = mask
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
        # Flood fill can't reach the background between a sleeve and a skirt.
        # Only use near-exact backdrop matches inside the figure as gap hints.
        detail = mask & (dist > 10.0)
    return mask, arr[:, :, :3].astype(np.uint8), detail


def extract_concept_mask(img_path: Path) -> tuple[np.ndarray, np.ndarray]:
    mask, rgb, _ = read_concept(img_path)
    return mask, rgb


@dataclass(frozen=True)
class FrontBuild:
    """Soft single-view targets in fractions of stature, except for the PCA weight."""

    shoulders: float
    arm: float
    waist: float | None
    chest_projection: float
    tissue: float


def front_build_targets(
    mask: np.ndarray, detail: np.ndarray, gender: str, garment_slack: str, margin: float,
) -> FrontBuild:
    """Estimate build above the belt before garment erosion or downsampling."""
    rows = np.flatnonzero(mask.any(axis=1))
    height = max(1, rows[-1] - rows[0])
    y = (rows[-1] - np.arange(len(mask))) / height
    upper = (y >= 0.60) & (y <= 0.80)
    y = y[upper]
    outline = mask[upper]
    # Close hairline breaks in the cloth. Look for sustained runs of two
    # comparable sleeves on either side of a wider, contiguous torso.
    kernel = np.ones((1, max(1, int(0.006 * height))), dtype=bool)
    filled = ndimage.binary_closing(detail[upper], structure=kernel)
    sections = []
    for row in filled[(y > 0.61) & (y < 0.71)]:
        edges = np.flatnonzero(np.diff(row, prepend=False, append=False))
        widths = (edges[1::2] - edges[::2]) / height
        widths = widths[widths > 0.018]
        if len(widths) == 3:
            left, middle, right = widths
            if (0.10 < middle < 0.26 and 0.025 < min(left, right)
                    and max(left, right) < 0.12 and 0.6 < left / right < 1.67):
                sections.append((middle, (left + right) / 2))

    # Calibrated against the v4 adult template and its male/female starting
    # shapes. The outer shoulder band includes deltoids and part of each arm,
    # so only a fraction of the width difference belongs to the skeleton.
    outer, joints, projection = {
        "neutral": (0.264, 0.207, 0.003),
        "male": (0.274, 0.224, -0.008),
        "female": (0.254, 0.192, 0.015),
    }[gender]
    padding = max(0.0, margin - GARMENT_MARGIN["tight"])
    shoulder_rows = outline[(y > 0.75) & (y < 0.79)]
    span = shoulder_rows.shape[1] - shoulder_rows.argmax(1) - shoulder_rows[:, ::-1].argmax(1)
    shoulder_width = np.median(span) / height if len(span) else outer
    extra = float(np.clip(shoulder_width - padding - outer, -0.055, 0.065))
    arm = 0.060 + 0.145 * extra
    waist = None
    if len(sections) > 0.01 * height:
        waist, sleeve = np.median(sections, axis=0)
        arm = 0.4 * arm + 0.6 * (0.88 * sleeve - 0.5 * padding)

    # Occupied width excludes air between the arms and trunk. On the v4
    # template one unit of body_000 adds roughly .03 stature across this band.
    # A cloak hides the gaps and the chest, leaving only the shoulder cue.
    chest = filled[(y > 0.68) & (y < 0.745)]
    tissue = 22 * extra
    if garment_slack != "cloak" and len(chest):
        occupied = np.median(chest.sum(1)) / height
        tissue = 30 * np.clip(occupied - padding - outer - 0.03, -0.065, 0.06)
    return FrontBuild(joints + 0.48 * extra, float(arm), waist, projection, float(tissue))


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
    margin = GARMENT_MARGIN[garment_slack] if cloth_margin is None else cloth_margin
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
        skirt_band = (contour_y >= 0.075) & (contour_y <= 0.56)
        cw[skirt_band] *= 0.01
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
                if garment_slack == "skirt" and 0.075 <= yn <= 0.56:
                    w_val = 0.01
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


def rasterize_silhouette(
    u: torch.Tensor, v: torch.Tensor, triangles: np.ndarray, target: dict,
) -> np.ndarray:
    """Project the exported triangles on the same pixel grid as the target."""
    # Dilation of sparse vertex samples added ~3 cm per side at this resolution
    # and filled gaps between sleeves and waist. Supersample to resolve thin gaps.
    res = target["res"]
    x = target["x_ctr_256"] + u * target["h_256"]
    y = target["y_bot_256"] - v * target["h_256"]
    xy = (4 * torch.stack([x, y], dim=1)).round().int().cpu().numpy()
    silhouette = Image.new("L", (4 * res, 4 * res))
    draw = ImageDraw.Draw(silhouette)
    for face in xy[triangles].reshape(-1, 6).tolist():
        draw.polygon(face, fill=255)
    return np.asarray(silhouette.resize((res, res), Image.Resampling.BOX)) >= 128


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


def profile_loss(
    u: torch.Tensor, v: torch.Tensor, heights: torch.Tensor,
    left: torch.Tensor, right: torch.Tensor, weights: torch.Tensor,
) -> torch.Tensor:
    """Squared horizontal edge error for slices covered by the projected mesh."""
    # An unnormalised logsumexp moves each edge out by log(N)/temperature
    # for N coincident samples. Actual extrema are independent of mesh density.
    inside = (v[None, :] - heights[:, None]).abs() < 0.011
    valid = inside.any(dim=1)
    lo = u.masked_fill(~inside, torch.inf).amin(dim=1)
    hi = u.masked_fill(~inside, -torch.inf).amax(dim=1)
    dl = torch.where(valid, lo - left, 0.0)
    dr = torch.where(valid, hi - right, 0.0)
    w = weights * valid
    return ((dl.square() + dr.square()) * w).sum() / w.sum().clamp_min(1e-6)


def front_build_loss(
    model: GnmBodyModel, target: FrontBuild, identity: torch.Tensor,
    joints: torch.Tensor, height: torch.Tensor,
) -> torch.Tensor:
    """Disambiguate a clothed outline using lengths on the underlying body."""
    left = joints[model.joint_idx["left_arm"]]
    right = joints[model.joint_idx["right_arm"]]
    shoulders = torch.linalg.norm(left - right) / height
    pelvis = torch.linalg.norm(joints[model.joint_idx["left_leg"]] - joints[model.joint_idx["right_leg"]]) / height
    torso = ((left[1] + right[1]) * 0.5 - joints[model.joint_idx["hips"], 1]) / height
    arm, waist, projection = (model.measurement_base + model.measurement_basis @ identity) / height
    # The waistband can sit well above the pelvis. Use a soft shoulder-to-hips
    # proportion. Discourage paying for broader shoulders by widening the
    # pelvic bones through the same PCA modes. Soft-tissue width stays free.
    loss = (
        15.0 * (torso - 0.248).square()
        + 26.0 * F.relu(pelvis - 0.106).square()
        + 24.0 * (shoulders - target.shoulders).square()
        + 100.0 * (arm - target.arm).square()
        + 3.5 * (projection - target.chest_projection).square()
        + 0.003 * (identity[61] - target.tissue).square()
    )
    if target.waist is not None:
        loss = loss + 4.0 * (waist - target.waist).square()
    return loss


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
    fit_face: bool = True,
    face_image_path: Path | None = None,
    gnm_npz_path: Path = DEFAULT_GNM_NPZ,
    gnm_head_npz_path: Path = DEFAULT_GNM_HEAD_NPZ,
    steps_stage1: int = 120,
    steps_stage2: int = 220,
) -> dict:
    t0 = time.perf_counter()
    device = model.device
    mask, rgb, detail = read_concept(image_path)
    tgt = prepare_silhouette_targets(mask, garment_slack=garment_slack, cloth_margin=cloth_margin)
    build = None
    if side_image_path is None:
        margin = GARMENT_MARGIN[garment_slack] if cloth_margin is None else cloth_margin
        build = front_build_targets(mask, detail, gender, garment_slack, margin)

    # Optional Stage 0: GNM Head Prediction (GLR -> GMR vit_large) for true 3D facial likeness!
    gmr_id_head: np.ndarray | None = None
    gmr_crop_rgb: np.ndarray | None = None
    head_xfer: dict | None = None
    face_vidx_t: torch.Tensor | None = None
    face_dV_target_t: torch.Tensor | None = None
    V_basis_face_t: torch.Tensor | None = None
    if fit_face and gnm_head_npz_path.is_file() and DEFAULT_GMR_TFLITE.is_file():
        gmr_id_head, gmr_crop_rgb = predict_gmr_head_identity(
            rgb, mask, face_image_path=face_image_path
        )
        head_xfer = build_head_to_body_transfer(gnm_npz_path, gnm_head_npz_path, gmr_id_head)
        # Subsample every 4th face vertex (~1,411 verts) for blazing-fast 3D face loss during GPU opt
        sub_idx = head_xfer["b_face_idx"][::4]
        face_vidx_t = torch.from_numpy(sub_idx.astype(np.int64)).to(device)
        face_dV_target_t = torch.from_numpy(head_xfer["dV_face_target"][::4]).to(device)
        V_basis_face_t = model.V_basis[61:261, face_vidx_t, :]  # (200, Nf, 3): body + face PCA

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

    # Correlated skeletal PCA plus a shared spine length adjustment.
    z_skel_init = torch.zeros(61, device=device)
    z_body_init = torch.zeros(100, device=device)
    if gender == "male":
        z_skel_init[1] = 1.2
        z_body_init[1] = -2.0
    elif gender == "female":
        z_skel_init[1] = -0.5
        z_skel_init[4] = 0.6
        z_body_init[1] = 1.95 if build is not None else 1.5

    z_skel = z_skel_init.clone().detach().requires_grad_(True)
    spine_length = torch.zeros((), device=device, requires_grad=True)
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

    # Project after each step so parameters can move back off their limits.
    # Clamping inside the forward pass stranded elbows and arm swing outside
    # the valid range with zero gradient, and saved a different pose to JSON.
    pose_min = pose_init.new_tensor([-0.34, -0.45, -0.55, 0.0, -0.22, -0.08, 0.94, -0.10])
    pose_max = pose_init.new_tensor([0.34, 0.68, 0.35, 0.65, 0.22, 0.08, 1.06, 0.10])
    if side_image_path is not None:
        pose_min[0] = pose_max[0] = 0.
    if ortho:
        pose_min[6] = pose_max[6] = 1.

    ji = model.joint_idx
    j_hips = ji["hips"]
    j_larm, j_rarm = ji["left_arm"], ji["right_arm"]
    j_lelbow, j_relbow = ji["left_elbow"], ji["right_elbow"]
    j_lleg, j_rleg = ji["left_leg"], ji["right_leg"]

    def build_rotations(pp: torch.Tensor) -> torch.Tensor:
        rot = torch.zeros((64, 3), dtype=pp.dtype, device=pp.device)
        yaw, arm_drop, arm_fwd, elbow_b, leg_sp = pp[:5]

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
        x_off, y_scale = pp[5:7]
        if ortho:
            xn = (V[:, 0] / h) * y_scale + x_off
        else:
            z_rel = V[:, 2] - V[:, 2].mean()
            persp = 1.0 / (1.0 - 0.10 * z_rel)
            xn = (V[:, 0] * persp) / h * y_scale + x_off
        yn = (V[:, 1] - y_min) / h * y_scale
        return xn, yn, h

    def current_identity() -> torch.Tensor:
        return model.make_identity(z_skel, model.spine * spine_length, z_body, z_face, z_hand)

    # Stage 0a: Coarse grid search over (arm_drop, leg_sp) on Front, then (arm_fwd, elbow_b) on Side!
    with torch.no_grad():
        init_ident = current_identity()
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
                sc = float(c2m.item())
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
                    sc = float(c2m.item())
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

        # A rim facing away from the camera may be hidden behind an arm or
        # inside a skirt. Pulling every such point to the outline inflates the
        # trunk. Score observed edges towards the mesh, and overflow via d_out.
        rim_mask = n_view_z.abs() < 0.68
        if rim_mask.sum() < 200:
            rim_mask = torch.ones_like(rim_mask)
        pts_rim = torch.stack([u_proj[rim_mask], v_proj[rim_mask]], dim=-1)
        d2 = torch.cdist(c_xy, pts_rim, p=2.0).pow(2)
        min_c2m = d2.min(dim=1).values
        l_cnt = (min_c2m * c_w).sum() / (c_w.sum() + 1e-6) * 44.0
        l_prof = profile_loss(u_proj, v_proj, s_ys, s_xmin, s_xmax, s_w) * 24.0
        return l_out, l_cnt, l_prof

    def compute_loss(stage: int) -> tuple[torch.Tensor, dict]:
        identity = current_identity()
        rot = build_rotations(pose_params)
        V, joints, N = model.forward_lbs(identity, rot, fit_subset=True)
        xn, yn, h_m = project_norm(V, pose_params)

        loss_out, loss_contour, loss_prof = view_silhouette_loss(
            xn, yn, N[:, 2], dist_out_t, contour_xy, contour_w,
            slice_ys, slice_xmin, slice_xmax, slice_w, res, y_bot_256, x_ctr_256, h_256,
        )

        # Optional Side Profile View (camera at +X looking toward -X sees +Z nose pointing LEFT; -X sees RIGHT)
        loss_side = torch.tensor(0.0, device=device)
        if side_tensors is not None:
            z_off = pose_params[7]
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

        # A single view can't distinguish a slimmer body from a turn or arms
        # swung towards the camera. Let an actual profile supersede these priors.
        loss_pose_reg = 0.006 * (pose_params[1] - pose_anchor_ad).square()
        loss_build = spine_length.square() * 0.0007
        if build is not None:
            loss_pose_reg = loss_pose_reg + 0.05 * pose_params[2].square() + 0.03 * pose_params[0].square()
            loss_build = (
                loss_build + front_build_loss(model, build, identity, joints, h_m)
                + 0.0015 * (z_body[1] - z_body_init[1]).square()
                + 0.0007 * (z_skel[1] - z_skel_init[1]).square()
            )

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

        # Body modes also move the cheeks. Account for that displacement in
        # the face solve without letting a portrait change the entire build.
        loss_face = torch.tensor(0.0, device=device)
        if face_dV_target_t is not None and V_basis_face_t is not None:
            z_bf = torch.cat([z_body.detach(), z_face], dim=0)
            pred_dV = torch.einsum("i,ivc->vc", z_bf, V_basis_face_t)
            pred_dV = pred_dV - pred_dV.mean(dim=0, keepdim=True)
            loss_face = (pred_dV - face_dV_target_t).pow(2).sum(dim=-1).mean() * 900.0

        total = loss_out + loss_contour + loss_prof + loss_side + loss_gender + loss_prior + loss_h + loss_face + loss_build
        stats = {
            "total": float(total.item()),
            "out": float(loss_out.item()),
            "contour": float(loss_contour.item()),
            "prof": float(loss_prof.item()),
            "side": float(loss_side.item()),
            "build": float(loss_build.item()),
            "face3d": float(loss_face.item()),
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
        with torch.no_grad():
            pose_params.clamp_(pose_min, pose_max)

    # Stage 1: Pose + Correlated Skeletal Proportions + Macro Body Build
    opt1 = torch.optim.Adam(
        [
            {"params": [z_skel, z_body, spine_length], "lr": 0.055},
            {"params": [pose_params], "lr": 0.015},
        ]
    )
    for step in range(steps_stage1):
        opt1.zero_grad()
        loss, _ = compute_loss(stage=1)
        loss.backward()
        opt1.step()
        with torch.no_grad():
            pose_params.clamp_(pose_min, pose_max)
            spine_length.clamp_(-1.8, 1.8)
            z_skel[:12].clamp_(-3.3, 3.3)
            z_skel[12:].clamp_(-1.4, 1.4)
            z_body[:14].clamp_(-3.5, 3.5)
            z_body[14:].clamp_(-1.2, 1.2)

    # Stage 2: Fine 352-dim Latent Refinement
    opt2 = torch.optim.Adam(
        [
            {"params": [z_skel, z_body, spine_length], "lr": 0.024},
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
            pose_params.clamp_(pose_min, pose_max)
            spine_length.clamp_(-1.8, 1.8)
            z_skel[:12].clamp_(-3.5, 3.5)
            z_skel[12:].clamp_(-1.4, 1.4)
            z_body[:14].clamp_(-3.6, 3.6)
            z_body[14:].clamp_(-1.2, 1.2)
            z_face.clamp_(-1.8, 1.8)
            z_hand.clamp_(-1.8, 1.8)

    # Evaluate final full-resolution 37,105-vert meshes (A-pose + Posed)
    with torch.no_grad():
        identity = current_identity()
        zero_rot = torch.zeros((64, 3), dtype=torch.float32, device=device)
        posed_rot = build_rotations(pose_params)

        # Evaluate final full-resolution 37,105-vert meshes (A-pose + Posed)
        # Apply seamless neck-blended GMR facial residual so 100% of predicted facial likeness lands on head!
        extra_bind_t = None
        if head_xfer is not None:
            V_bf_delta = torch.einsum("i,ivc->vc", identity[61:261], model.V_basis[61:261])
            b_face_all = torch.from_numpy(head_xfer["b_face_idx"].astype(np.int64)).to(device)
            bf_mean = V_bf_delta[b_face_all].mean(dim=0, keepdim=True)
            V_bf_centered = V_bf_delta - bf_mean
            dV_target_full = torch.from_numpy(head_xfer["dV_body_full"]).to(device)
            w_full = torch.from_numpy(head_xfer["w_body_full"]).to(device)[:, None]
            # Transfer remaining GMR facial residual smoothly onto face/ears/eyes/skull (0 across body/shoulders)
            extra_bind_t = (dV_target_full - V_bf_centered * w_full) * w_full

        V_apose, J_apose, _ = model.forward_lbs(identity, zero_rot, fit_subset=False, extra_bind_delta=extra_bind_t)
        V_posed, J_posed, _ = model.forward_lbs(identity, posed_rot, fit_subset=False, extra_bind_delta=extra_bind_t)

        # Score the full surface before grounding and rescaling the CPU arrays.
        xn_p, yn_p, _ = project_norm(V_posed, pose_params)
        pred_mask = rasterize_silhouette(xn_p, yn_p, model.triangles_np, tgt)
        inter = float(np.logical_and(pred_mask, tgt["mask_256"]).sum())
        union = float(np.logical_or(pred_mask, tgt["mask_256"]).sum())
        iou = inter / max(1.0, union)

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
        "gmr_head_identity": gmr_id_head.tolist() if gmr_id_head is not None else None,
        "gmr_crop_rgb": gmr_crop_rgb,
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
    ap.add_argument("--gnm-head-npz", default=str(DEFAULT_GNM_HEAD_NPZ), help="Path to gnm_head.npz")
    ap.add_argument("--face-image", default=None, help="Optional separate portrait image for GMR face matching")
    ap.add_argument("--no-face", action="store_true", help="Disable GLR+GMR 3D facial likeness prediction")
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
        fit_face=not args.no_face,
        face_image_path=Path(args.face_image) if args.face_image else None,
        gnm_npz_path=Path(args.gnm_npz),
        gnm_head_npz_path=Path(args.gnm_head_npz),
    )

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    if res["gmr_crop_rgb"] is not None:
        Image.fromarray(res["gmr_crop_rgb"]).save(out_dir / f"{args.name}_face_crop.png")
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
        "sideImage": args.side_image,
        "sideFacing": args.side_facing if args.side_image else None,
        "ortho": args.ortho,
        "gender": args.gender,
        "garmentSlack": args.garment_slack,
        "clothMargin": GARMENT_MARGIN[args.garment_slack] if args.cloth_margin is None else args.cloth_margin,
        "device": str(device),
        "heightM": round(res["height_m"], 4),
        "silhouetteIoU": res["silhouette_iou"],
        "elapsedS": res["elapsed_s"],
        "stats": res["stats"],
        "aposeGlb": str(apose_glb),
        "posedGlb": str(posed_glb),
        "gnmIdentity": [round(float(x), 5) for x in res["identity"]],
        "gmrHeadIdentity": [round(float(x), 5) for x in res["gmr_head_identity"]] if res["gmr_head_identity"] is not None else None,
        "poseParams": [round(float(x), 5) for x in res["pose_params"]],
    }
    meta_path = out_dir / f"{args.name}_fit.json"
    meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(json.dumps({k: v for k, v in meta.items() if k not in ("gnmIdentity", "gmrHeadIdentity")}, indent=2))


if __name__ == "__main__":
    main()
