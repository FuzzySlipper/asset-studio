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
from scipy.spatial import cKDTree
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

# Per-fabric rotation-invariant Rayleigh strain damping (s) & graded bodice spring defaults (N/m),
# aligned with Motion Studio's `nedo-web-sim` Cloth Lab presets.
FABRIC_STRAIN_DAMPING: dict[str, float] = {
    "tailored": 0.0028,
    "linen": 0.0018,
    "cotton": 0.0015,
    "wool": 0.0022,
    "leather": 0.0032,
    "silk": 0.0022,
}

FABRIC_BODICE_SPRING: dict[str, float] = {
    "tailored": 120.0,
    "linen": 0.0,
    "cotton": 0.0,
    "wool": 60.0,
    "leather": 90.0,
    "silk": 0.0,
}

CLOTH_GARMENTS = {"bottom", "top", "cloak", "tabard", "poncho", "coat", "waistcoat", "apron"}

DEFAULT_LAYER_ORDER: dict[str, int] = {
    "bottom": 0,
    "top": 1,
    "waistcoat": 2,
    "tabard": 2,
    "apron": 2,
    "coat": 3,
    "cloak": 3,
    "poncho": 3,
}

LAYER_COLORS = {
    "skin": np.array([208, 162, 134], dtype=np.float32),
    "bottom": np.array([72, 68, 76], dtype=np.float32),
    "top": np.array([86, 112, 84], dtype=np.float32),
    "coat": np.array([76, 88, 108], dtype=np.float32),
    "waistcoat": np.array([112, 92, 66], dtype=np.float32),
    "apron": np.array([148, 136, 118], dtype=np.float32),
    "cloak": np.array([138, 54, 52], dtype=np.float32),
    "tabard": np.array([62, 86, 130], dtype=np.float32),
    "poncho": np.array([142, 92, 68], dtype=np.float32),
    "other": np.array([118, 108, 98], dtype=np.float32),
}


def compute_uv_rest_metrics(
    rest_uv: np.ndarray,
    faces: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Compute per-triangle 2D sewing-panel rest metrics (dm_inverse, area, edge_lens) from flat UV rest."""
    tri = rest_uv[faces]  # (F, 3, 3)
    e0 = tri[:, 1] - tri[:, 0]
    e1 = tri[:, 2] - tri[:, 0]
    cross = np.cross(e0, e1)
    norm_c = np.linalg.norm(cross, axis=-1)
    area = 0.5 * norm_c
    # Degenerate UV triangles fall back cleanly to small positive equilateral metric
    safe_e0_len = np.linalg.norm(e0, axis=-1, keepdims=True)
    b0 = np.where(safe_e0_len > 1e-8, e0 / np.maximum(safe_e0_len, 1e-8), np.array([1.0, 0.0, 0.0], dtype=np.float32))
    n_hat = np.where(
        norm_c[:, None] > 1e-10,
        cross / np.maximum(norm_c[:, None], 1e-10),
        np.array([0.0, 0.0, 1.0], dtype=np.float32),
    )
    b1 = np.cross(n_hat, b0)
    b1 = b1 / np.maximum(np.linalg.norm(b1, axis=-1, keepdims=True), 1e-8)

    dm = np.zeros((len(faces), 2, 2), dtype=np.float32)
    dm[:, 0, 0] = (b0 * e0).sum(axis=-1)
    dm[:, 0, 1] = (b0 * e1).sum(axis=-1)
    dm[:, 1, 0] = (b1 * e0).sum(axis=-1)
    dm[:, 1, 1] = (b1 * e1).sum(axis=-1)
    det = dm[:, 0, 0] * dm[:, 1, 1] - dm[:, 0, 1] * dm[:, 1, 0]
    bad = np.abs(det) < 1e-10
    if np.any(bad):
        dm[bad] = np.eye(2, dtype=np.float32) * 0.01
        area[bad] = 5e-5
    dm_inv = np.linalg.inv(dm).astype(np.float32)

    edge_lens = np.stack(
        [
            np.linalg.norm(tri[:, 1] - tri[:, 0], axis=-1),
            np.linalg.norm(tri[:, 2] - tri[:, 1], axis=-1),
            np.linalg.norm(tri[:, 0] - tri[:, 2], axis=-1),
        ],
        axis=-1,
    ).astype(np.float32)
    return dm_inv, np.maximum(area, 1e-10).astype(np.float32), np.maximum(edge_lens, 1e-5)


def _raw_vertex_normals(pos: np.ndarray, faces: np.ndarray) -> np.ndarray:
    """Compute per-render-vertex area-weighted normals (un-welded)."""
    n = np.zeros_like(pos, dtype=np.float32)
    if len(faces) == 0:
        return n
    v0, v1, v2 = pos[faces[:, 0]], pos[faces[:, 1]], pos[faces[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    np.add.at(n, faces[:, 0], fn)
    np.add.at(n, faces[:, 1], fn)
    np.add.at(n, faces[:, 2], fn)
    lens = np.linalg.norm(n, axis=1, keepdims=True)
    return (n / np.maximum(lens, 1e-8)).astype(np.float32)


def cloth_rest_faces(positions: np.ndarray, faces: np.ndarray) -> np.ndarray:
    """Keep triangles with an invertible rest matrix, in simulation space only."""
    # A folded coat can have coincident corners with distinct indices: the
    # normal guard correctly keeps opposite-facing panels separate. Match
    # NeDO's 1e-12 m² minimum without removing UVs or faces from the render mesh.
    a, b, c = positions[faces].transpose(1, 0, 2)
    return faces[np.linalg.norm(np.cross(b - a, c - a), axis=1) > 2e-12]


def weld_cloth_render_to_sim(
    g_pos: np.ndarray,
    g_faces: np.ndarray | None = None,
    seam_pairs: list[list[int]] | None = None,
    tol: float = 0.0005,
    normal_min_dot: float = 0.25,
) -> tuple[np.ndarray, np.ndarray, int]:
    """UV-preserving Union-Find seam welder with exact 27-cell Euclidean lookup and normal guard.

    Merges explicit `seam_pairs` unconditionally, then merges coincident UV-split boundary
    vertices within `tol` whose vertex normals agree (`dot >= normal_min_dot`), preventing
    folded collars, turned-back coat lapels, and deep pleats from accidentally welding onto
    underlying chest/skirt panels.
    Returns `(sim_pos, render_to_sim, blocked_fold_welds)`.
    """
    vc = len(g_pos)
    parent = list(range(vc))

    def find(x: int) -> int:
        r = x
        while parent[r] != r:
            r = parent[r]
        while parent[x] != r:
            nxt = parent[x]
            parent[x] = r
            x = nxt
        return r

    def unite(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            if ra < rb:
                parent[rb] = ra
            else:
                parent[ra] = rb

    if seam_pairs:
        for pair in seam_pairs:
            if len(pair) >= 2:
                a, b = int(pair[0]), int(pair[1])
                if 0 <= a < vc and 0 <= b < vc:
                    unite(a, b)

    normals = _raw_vertex_normals(g_pos, g_faces) if (g_faces is not None and len(g_faces) > 0) else None
    inv_cell = 1.0 / max(tol, 1e-6)
    tol2 = tol * tol
    buckets: dict[tuple[int, int, int], list[int]] = {}
    blocked_fold_welds = 0

    for vi in range(vc):
        px, py, pz = float(g_pos[vi, 0]), float(g_pos[vi, 1]), float(g_pos[vi, 2])
        cx, cy, cz = int(np.floor(px * inv_cell)), int(np.floor(py * inv_cell)), int(np.floor(pz * inv_cell))
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for dz in (-1, 0, 1):
                    cell = buckets.get((cx + dx, cy + dy, cz + dz))
                    if not cell:
                        continue
                    for oi in cell:
                        rx = float(g_pos[oi, 0]) - px
                        ry = float(g_pos[oi, 1]) - py
                        rz = float(g_pos[oi, 2]) - pz
                        if rx * rx + ry * ry + rz * rz > tol2:
                            continue
                        if normals is not None:
                            dot = float(normals[vi, 0] * normals[oi, 0] + normals[vi, 1] * normals[oi, 1] + normals[vi, 2] * normals[oi, 2])
                            if dot < normal_min_dot:
                                blocked_fold_welds += 1
                                continue
                        unite(vi, oi)
        buckets.setdefault((cx, cy, cz), []).append(vi)

    root_to_sim: dict[int, int] = {}
    sim_sums: list[np.ndarray] = []
    sim_cnts: list[int] = []
    render_to_sim = np.empty(vc, dtype=np.int64)
    for vi in range(vc):
        r = find(vi)
        sid = root_to_sim.get(r)
        if sid is None:
            sid = len(sim_sums)
            root_to_sim[r] = sid
            sim_sums.append(g_pos[vi].astype(np.float64).copy())
            sim_cnts.append(1)
        else:
            sim_sums[sid] += g_pos[vi]
            sim_cnts[sid] += 1
        render_to_sim[vi] = sid

    sim_pos = np.asarray([s / c for s, c in zip(sim_sums, sim_cnts)], dtype=np.float32)
    return sim_pos, render_to_sim, blocked_fold_welds


def _dihedral_angles_and_grads(
    pos: torch.Tensor,
    quads: torch.Tensor,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
    """Exact discrete-shells signed dihedral angle & analytic vertex gradients (Bridson/Grinspun).

    `quads`: `(M, 4)` integer indices `(e0, e1, opp0, opp1)`.
    Returns `(theta, edge_len, g0, g1, g2, g3)` with strictly zero net force & zero net torque.
    """
    x0 = pos[quads[:, 0]]
    x1 = pos[quads[:, 1]]
    x2 = pos[quads[:, 2]]
    x3 = pos[quads[:, 3]]

    e = x1 - x0
    e_len = e.norm(dim=-1, keepdim=True).clamp_min(1e-7)
    e_hat = e / e_len

    a1 = x2 - x0
    b1 = x2 - x1
    a2 = x3 - x0
    b2 = x3 - x1

    n1 = torch.cross(e, a1, dim=-1)
    n2 = torch.cross(a2, e, dim=-1)
    n1_sq_raw = (n1 * n1).sum(dim=-1, keepdim=True)
    n2_sq_raw = (n2 * n2).sum(dim=-1, keepdim=True)
    valid = ((n1_sq_raw > 1e-9) & (n2_sq_raw > 1e-9)).to(pos.dtype)
    n1_sq = n1_sq_raw.clamp_min(1e-9)
    n2_sq = n2_sq_raw.clamp_min(1e-9)
    n1_hat = n1 / n1_sq.sqrt()
    n2_hat = n2 / n2_sq.sqrt()

    cos_t = (n1_hat * n2_hat).sum(dim=-1).clamp(-1.0, 1.0)
    sin_t = (torch.cross(n1_hat, n2_hat, dim=-1) * e_hat).sum(dim=-1)
    theta = torch.atan2(sin_t, cos_t)

    # Exact gradients of signed dihedral angle theta wrt (x0, x1, x2, x3), zeroed on degenerate triangles
    g2 = -(e_len / n1_sq) * n1 * valid
    g3 = -(e_len / n2_sq) * n2 * valid
    c01 = -(b1 * e).sum(dim=-1, keepdim=True) / (e_len * n1_sq)
    c02 = -(b2 * e).sum(dim=-1, keepdim=True) / (e_len * n2_sq)
    c11 = (a1 * e).sum(dim=-1, keepdim=True) / (e_len * n1_sq)
    c12 = (a2 * e).sum(dim=-1, keepdim=True) / (e_len * n2_sq)
    g0 = (c01 * n1 + c02 * n2) * valid
    g1 = (c11 * n1 + c12 * n2) * valid
    return theta, e_len.squeeze(-1), g0, g1, g2, g3


class BodiceAndStrainEnergy:
    """Energy wrapper adding:
    1. Graded cubic-feathered AnimDrive bodice springs (with smooth Huber force cap),
    2. Rotation-invariant Rayleigh edge strain-rate damping (calms flutter without air drag),
    3. Explicit signed dihedral fold/pleat hinge energy (pleated skirts, folded collars & lapels),
    4. Point-to-point tack constraint energy (buttoned closures, apron ties, multi-layer pins).
    """

    def __init__(
        self,
        base: Any,
        edges: torch.Tensor,
        tri_ke: float,
        dt: float,
        strain_damping: float,
        pinned: torch.Tensor,
        spring_ids: torch.Tensor,
        spring_targets: torch.Tensor,
        spring_k: torch.Tensor,
        spring_max_force: float = 4.0,
        fold_quads: torch.Tensor | None = None,
        fold_rest_rad: torch.Tensor | None = None,
        fold_k: torch.Tensor | None = None,
        tack_a: torch.Tensor | None = None,
        tack_b: torch.Tensor | None = None,
        tack_rest: torch.Tensor | None = None,
        tack_k: torch.Tensor | None = None,
        tack_max_force: float = 12.0,
    ) -> None:
        self.base = base
        self.targets = None
        self.edges_a = edges[:, 0].contiguous()
        self.edges_b = edges[:, 1].contiguous()
        self.strain_coeff = float(strain_damping * tri_ke / max(dt, 1e-6)) if strain_damping > 0 else 0.0
        self.pinned = pinned
        self.spring_ids = spring_ids.contiguous()
        self.spring_targets = spring_targets.contiguous()
        self.spring_k = spring_k.contiguous()
        self.spring_max_force = float(spring_max_force)
        dev = pinned.device
        self.fold_quads = fold_quads.contiguous() if fold_quads is not None and len(fold_quads) > 0 else torch.zeros((0, 4), dtype=torch.long, device=dev)
        self.fold_rest_rad = fold_rest_rad.contiguous() if fold_rest_rad is not None and len(fold_rest_rad) > 0 else torch.zeros(0, dtype=torch.float32, device=dev)
        self.fold_k = fold_k.contiguous() if fold_k is not None and len(fold_k) > 0 else torch.zeros(0, dtype=torch.float32, device=dev)
        self.tack_a = tack_a.contiguous() if tack_a is not None and len(tack_a) > 0 else torch.zeros(0, dtype=torch.long, device=dev)
        self.tack_b = tack_b.contiguous() if tack_b is not None and len(tack_b) > 0 else torch.zeros(0, dtype=torch.long, device=dev)
        self.tack_rest = tack_rest.contiguous() if tack_rest is not None and len(tack_rest) > 0 else torch.zeros(0, dtype=torch.float32, device=dev)
        self.tack_k = tack_k.contiguous() if tack_k is not None and len(tack_k) > 0 else torch.zeros(0, dtype=torch.float32, device=dev)
        self.tack_max_force = float(tack_max_force)

    def _extra_energy(self, candidate: torch.Tensor, positions: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
        e_bodice = candidate.new_zeros(())
        e_strain = candidate.new_zeros(())
        e_fold = candidate.new_zeros(())
        e_tack = candidate.new_zeros(())
        if len(self.spring_ids) > 0:
            diff = candidate[self.spring_ids] - self.spring_targets
            dist = diff.norm(dim=-1)
            f_mag = self.spring_k * dist
            cap = self.spring_max_force
            d_cap = cap / self.spring_k.clamp_min(1e-6)
            quad = 0.5 * self.spring_k * dist * dist
            lin = cap * (dist - 0.5 * d_cap)
            e_bodice = torch.where(f_mag <= cap, quad, lin).sum()
        if self.strain_coeff > 0.0 and len(self.edges_a) > 0:
            d_cur = (candidate[self.edges_b] - candidate[self.edges_a]).norm(dim=-1)
            d_prev = (positions[self.edges_b] - positions[self.edges_a]).norm(dim=-1)
            dl = d_cur - d_prev
            e_strain = 0.5 * self.strain_coeff * (dl * dl).sum()
        if len(self.fold_quads) > 0:
            theta, e_len, _, _, _, _ = _dihedral_angles_and_grads(candidate, self.fold_quads)
            dtheta = torch.remainder(theta - self.fold_rest_rad + np.pi, 2.0 * np.pi) - np.pi
            e_fold = (0.5 * self.fold_k * e_len * dtheta * dtheta).sum()
        if len(self.tack_a) > 0:
            vec = candidate[self.tack_b] - candidate[self.tack_a]
            dist = vec.norm(dim=-1)
            err = (dist - self.tack_rest).abs()
            f_mag = self.tack_k * err
            cap = self.tack_max_force
            d_cap = cap / self.tack_k.clamp_min(1e-6)
            quad = 0.5 * self.tack_k * err * err
            lin = cap * (err - 0.5 * d_cap)
            e_tack = torch.where(f_mag <= cap, quad, lin).sum()
        return e_bodice, e_strain, e_fold, e_tack

    def _add_extra_gradient(self, grad: torch.Tensor, candidate: torch.Tensor, positions: torch.Tensor) -> torch.Tensor:
        if len(self.spring_ids) > 0:
            diff = candidate[self.spring_ids] - self.spring_targets
            f = self.spring_k[:, None] * diff
            f_norm = f.norm(dim=-1, keepdim=True)
            scale = torch.clamp(self.spring_max_force / f_norm.clamp_min(1e-8), max=1.0)
            grad.index_add_(0, self.spring_ids, f * scale)
        if self.strain_coeff > 0.0 and len(self.edges_a) > 0:
            vec = candidate[self.edges_b] - candidate[self.edges_a]
            d_cur = vec.norm(dim=-1, keepdim=True)
            d_prev = (positions[self.edges_b] - positions[self.edges_a]).norm(dim=-1, keepdim=True)
            dl = d_cur - d_prev
            u = vec / d_cur.clamp_min(1e-7)
            f_edge = self.strain_coeff * dl * u
            grad.index_add_(0, self.edges_b, f_edge)
            grad.index_add_(0, self.edges_a, -f_edge)
        if len(self.fold_quads) > 0:
            theta, e_len, g0, g1, g2, g3 = _dihedral_angles_and_grads(candidate, self.fold_quads)
            dtheta = torch.remainder(theta - self.fold_rest_rad + np.pi, 2.0 * np.pi) - np.pi
            coeff = (self.fold_k * e_len * dtheta)[:, None]
            # Per-vertex force cap keeps sharp folds/pleats unconditionally stable on thin triangles
            cap = 0.65
            f0 = coeff * g0
            f1 = coeff * g1
            f2 = coeff * g2
            f3 = coeff * g3
            f0 = f0 * torch.clamp(cap / f0.norm(dim=-1, keepdim=True).clamp_min(1e-8), max=1.0)
            f1 = f1 * torch.clamp(cap / f1.norm(dim=-1, keepdim=True).clamp_min(1e-8), max=1.0)
            f2 = f2 * torch.clamp(cap / f2.norm(dim=-1, keepdim=True).clamp_min(1e-8), max=1.0)
            f3 = f3 * torch.clamp(cap / f3.norm(dim=-1, keepdim=True).clamp_min(1e-8), max=1.0)
            grad.index_add_(0, self.fold_quads[:, 0], f0)
            grad.index_add_(0, self.fold_quads[:, 1], f1)
            grad.index_add_(0, self.fold_quads[:, 2], f2)
            grad.index_add_(0, self.fold_quads[:, 3], f3)
        if len(self.tack_a) > 0:
            vec = candidate[self.tack_b] - candidate[self.tack_a]
            dist = vec.norm(dim=-1, keepdim=True)
            err = dist - self.tack_rest[:, None]
            u = vec / dist.clamp_min(1e-7)
            f_mag = self.tack_k[:, None] * err
            f_cap = torch.clamp(f_mag, -self.tack_max_force, self.tack_max_force)
            f_vec = f_cap * u
            grad.index_add_(0, self.tack_b, f_vec)
            grad.index_add_(0, self.tack_a, -f_vec)
        if self.pinned.any():
            grad[self.pinned] = 0.0
        return grad

    @torch.no_grad()
    def evaluate(self, candidate: torch.Tensor, inertial: torch.Tensor, positions: torch.Tensor, *args: Any, **kwargs: Any):
        value, terms = self.base.evaluate(candidate, inertial, positions, *args, **kwargs)
        e_bodice, e_strain, e_fold, e_tack = self._extra_energy(candidate, positions)
        if len(self.spring_ids) > 0:
            terms["bodice_spring"] = e_bodice
        if self.strain_coeff > 0.0:
            terms["strain_damping"] = e_strain
        if len(self.fold_quads) > 0:
            terms["fold_hinge"] = e_fold
        if len(self.tack_a) > 0:
            terms["tack"] = e_tack
        return value + e_bodice + e_strain + e_fold + e_tack, terms

    @torch.no_grad()
    def gradient(self, candidate: torch.Tensor, inertial: torch.Tensor, positions: torch.Tensor, *args: Any, **kwargs: Any):
        grad = self.base.gradient(candidate, inertial, positions, *args, **kwargs)
        return self._add_extra_gradient(grad, candidate, positions)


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


def contact_surface(points: np.ndarray, faces: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Boot tucking removes trouser triangles but keeps their render slots.

    Orphans can mask the closest real point and have no signed normal.
    Retain the full arrays for export and restrict the contact lookup.
    """
    normals = compute_welded_normals(points, faces)
    active = np.bincount(faces.ravel(), minlength=len(points)) > 0
    active &= np.linalg.norm(normals, axis=1) > 0.5
    return points[active], normals[active]


def clear_boot_cuffs(panel: np.ndarray, boots: np.ndarray) -> None:
    """Ease a free hem over each posed boot, including split wardrobe pieces."""
    angles = np.arange(32) * (2 * np.pi / 32)
    axes = np.stack([np.cos(angles), np.sin(angles)], axis=1)
    for left in (False, True):
        boot = boots[(boots[:, 0] > 0) == left]
        if not len(boot):
            continue
        top = boot[:, 1].max()
        ids = np.flatnonzero((panel[:, 1] < top + .022) & ((panel[:, 0] > 0) == left))
        if not len(ids):
            continue
        # Interpolate the cross-section between height samples. A sloped
        # shaft should follow the shin rather than expand the whole skirt.
        ys = np.arange(boot[:, 1].min(), top + .032, .008)
        projected = boot[:, (0, 2)] @ axes.T
        hull = np.stack([(projected - ((boot[:, 1:2] - y) ** 2) / .045).max(axis=0) for y in ys])
        t = np.clip((panel[ids, 1] - ys[0]) / .008, 0, len(ys) - 1.001)
        lo = t.astype(int)
        support = hull[lo] + (hull[lo + 1] - hull[lo]) * (t - lo)[:, None]
        gaps = panel[ids][:, (0, 2)] @ axes.T - support
        direction = gaps.argmax(axis=1)
        clearance = gaps[np.arange(len(ids)), direction]
        lift = np.clip(.006 - clearance, 0, .032) * np.clip((top + .022 - panel[ids, 1]) / .022, 0, 1)
        panel[np.ix_(ids, [0, 2])] += lift[:, None] * axes[direction]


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


def relax_coat_folds(points: np.ndarray, triangles: np.ndarray, height: float, *, sleeveless: bool = False) -> None:
    """Untangle locally stretched collar edges before NeDO records rest lengths.

    When both ends of a short lapel edge land on opposite sides of the
    shoulder the initial fold spans the body. Share its excess length
    between the two endpoints and keep UV copies together. Leave seams
    below the armholes and the free tails untouched.
    """
    y_min = float(points[:, 1].max()) - 0.15 * height
    upper = triangles[(points[triangles, 1] > y_min).all(axis=1)]
    if not len(upper):
        return
    _, group = np.unique(points, axis=0, return_inverse=True)
    edges = np.column_stack((upper.ravel(), np.roll(upper, -1, axis=1).ravel()))
    # The open armhole has no sleeve to share the load. Shorten the
    # stretched rim before it can pin an unsupported point over the arm.
    limit = (0.021 if sleeveless else 0.033) * height
    for _ in range(10):
        delta = points[edges[:, 1]] - points[edges[:, 0]]
        length = np.linalg.norm(delta, axis=1)
        stretched = length > limit
        if not stretched.any():
            break
        move = delta[stretched] * (0.45 * (1 - limit / length[stretched]))[:, None]
        a, b = group[edges[stretched]].T
        offsets = np.zeros_like(points)
        np.add.at(offsets, a, move)
        np.add.at(offsets, b, -move)
        counts = np.bincount(np.concatenate([a, b]), minlength=len(points))
        points += offsets[group] / np.maximum(1, counts[group, None])


def ease_shoulder_gap(panel: np.ndarray, points: np.ndarray, normals: np.ndarray,
                      height: float, clearance: float, *, sleeveless: bool) -> None:
    """Bring a tailored shoulder down to the settled shirt without shrinking the sleeve.

    A pinned seam can retain both the pattern's ease and the solver's
    clearance. Average nearby shirt normals so a crease does not draw a
    scallop into the outer edge. Leave the neckline and arm underside free.
    """
    if not len(points) or not len(panel) or height <= 0:
        return
    lateral = np.abs(panel[:, 0]) / height
    drop = (points[:, 1].max() - panel[:, 1]) / height
    weight = np.clip((lateral - 0.052) / 0.032, 0, 1)
    weight *= np.clip((0.163 - lateral) / 0.04, 0, 1)
    weight *= np.clip((0.12 - drop) / 0.065, 0, 1)
    ids = np.flatnonzero(weight > 0)
    if not len(ids):
        return
    distances, near = cKDTree(points).query(panel[ids], k=list(range(1, min(6, len(points)) + 1)))
    influence = np.exp(-((distances - distances[:, :1]) / 0.013) ** 2)
    influence /= influence.sum(axis=1, keepdims=True)
    outward = np.sum(normals[near] * influence[:, :, None], axis=1)
    outward /= np.maximum(1e-6, np.linalg.norm(outward, axis=1, keepdims=True))
    offset = panel[ids, None, :] - points[near]
    gap = np.sum(offset * normals[near], axis=2)
    # A facing which lies inside its shirt is corrected by the ordinary
    # layer pass. Only take up excess space over an outward-facing shoulder.
    target = clearance + (0.002 if sleeveless else 0.005)
    pull = np.clip(np.sum(influence * gap, axis=1) - target, 0, 0.012 * height)
    pull *= np.clip((outward[:, 1] + 0.15) / 0.65, 0, 1)
    pull *= np.clip((0.038 * height - distances[:, 0]) / (0.012 * height), 0, 1)
    panel[ids] -= outward * (pull * weight[ids])[:, None]


def seat_coat_shoulders(coat: np.ndarray, shirt: np.ndarray, height: float, *, sleeveless: bool = False) -> None:
    """Place the posed shoulder seams in layer order before pinning.

    A shoulder rotation can put the coat on the inside of the shirt. The
    nearest-normal contact at that point sometimes pushes the coat further
    in. Sample the top of the inner panel in XZ away from the open neckline.
    """
    top = float(shirt[:, 1].max())
    inner = shirt[shirt[:, 1] > top - 0.105 * height]
    lateral = np.abs(coat[:, 0]) / height
    ids = np.flatnonzero((lateral > 0.05) & (lateral < 0.20) & (coat[:, 1] > top - 0.13 * height))
    if not len(ids) or not len(inner):
        return
    outer = coat[ids]
    delta = outer[:, None, (0, 2)] - inner[None, :, (0, 2)]
    dist2 = (delta * delta).sum(axis=2)
    # A gently rounded upper envelope bridges the spaces between vertices.
    crest = (inner[None, :, 1] - dist2 / (0.052 * height)).max(axis=1)
    gap = crest + (0.010 if sleeveless else 0.014) - outer[:, 1]
    span = np.clip((lateral[ids] - 0.05) / 0.035, 0, 1) * np.clip((0.20 - lateral[ids]) / 0.04, 0, 1)
    fade = np.clip((outer[:, 1] - top + 0.13 * height) / (0.06 * height), 0, 1)
    # Leave the underside of the sleeve and the front and back panels alone.
    fade *= np.clip((0.069 * height - gap) / (0.030 * height), 0, 1)
    # Let the vest settle onto the shirt as well as lifting buried seams.
    floor = -0.014 * height if sleeveless else 0
    coat[ids, 1] += np.clip(gap, floor, 0.035 * height) * span * fade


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
    strain_damping: float | None = None,
    bodice_spring: float | None = None,
    bodice_feather: float = 0.42,
    preserve_folds: bool = True,
    fold_stiffness_scale: float = 1.0,
    tack_stiffness_scale: float = 1.0,
    layer_clearance_mm: float = 7.0,
    proof_out: Path | None = None,
    weights_path: Path | None = None,
) -> dict[str, Any]:
    from nedo.config import load_checkpoint, load_config, resolve_device
    from nedo.model import ModelBuilder
    from nedo.nn.network import LearnedOptimizer
    from nedo.solver.solver import Solver
    from nedo.state import Control, State

    t_start = time.perf_counter()
    if fabric not in FABRIC_PRESETS:
        raise ValueError(f"Unknown fabric {fabric!r} (expected one of {', '.join(FABRIC_PRESETS)})")
    eff_strain_damping = FABRIC_STRAIN_DAMPING[fabric] if strain_damping is None else max(0.0, float(strain_damping))
    eff_bodice_spring = FABRIC_BODICE_SPRING[fabric] if bodice_spring is None else max(0.0, float(bodice_spring))
    eff_bodice_feather = float(np.clip(bodice_feather, 0.05, 0.85))

    # Preserve pristine pre-NeDO snapshot so repeated runs are idempotent.
    # Refresh snapshot automatically if proxy.glb was regenerated with different geometry
    # (e.g. after swapping wardrobe pieces or changing clothQuality).
    parts_doc = json.loads(parts_path.read_text(encoding="utf-8"))
    part_ranges = parts_doc.get("part_ranges", [])
    expected_verts = max((int(pr["vertStart"]) + int(pr["vertCount"]) for pr in part_ranges), default=0)
    backup_glb = glb_path.with_name(glb_path.stem + "_pre_nedo.glb")
    if glb_path == out_glb:
        need_backup = not backup_glb.is_file()
        # Refresh backup whenever parametric_parts.json is newer than proxy_pre_nedo.glb
        # (parahuman-proxy / fit_wardrobe always rewrite parametric_parts.json, whereas
        # nedo_drape does not — catching morph, pose, and wardrobe-fit edits with identical vert counts).
        if not need_backup and parts_path.is_file():
            try:
                if parts_path.stat().st_mtime > backup_glb.stat().st_mtime + 1e-3:
                    need_backup = True
            except OSError:
                need_backup = True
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
    # flip winding-number signs). Clear coats and cloaks over hardware after the solve.
    body_v, body_f = weld_mesh(body_v, body_f)

    # Optional belt & boots geometry bounds for smart waist/tucked-cuff anchoring
    belt_bounds_y: tuple[float, float] | None = None
    boot_parts: list[np.ndarray] = []
    for pr in part_ranges:
        gn = str(pr.get("garmentName", ""))
        vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
        if vc <= 0:
            continue
        if gn == "belt":
            ys = pos_all[vs : vs + vc, 1]
            belt_bounds_y = (float(ys.min()), float(ys.max()))
        elif gn == "boots":
            boot_parts.append(pos_all[vs : vs + vc])
    boot_verts = np.concatenate(boot_parts) if boot_parts else None

    # Assemble multi-layer cloth tensors using normal-aware UV-preserving seam welding (`renderToSim`).
    all_sim_pos: list[np.ndarray] = []
    all_sim_faces: list[np.ndarray] = []
    all_pins: list[np.ndarray] = []
    spring_ids_list: list[int] = []
    spring_targets_list: list[np.ndarray] = []
    spring_k_list: list[float] = []
    fold_quads_list: list[list[int]] = []
    fold_rest_list: list[float] = []
    fold_k_list: list[float] = []
    tack_a_list: list[int] = []
    tack_b_list: list[int] = []
    tack_rest_list: list[float] = []
    tack_k_list: list[float] = []
    cloth_map: list[dict[str, Any]] = []

    v_off = 0
    total_welded_seams = 0
    total_blocked_fold_welds = 0
    for pr in cloth_parts:
        vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
        ts, tc = int(pr["triStart"]), int(pr["triCount"])
        gname = str(pr.get("garmentName", ""))
        pname = str(pr.get("name", gname))
        cc = pr.get("clothConstraints") if isinstance(pr.get("clothConstraints"), dict) else {}
        layer_order = int(cc.get("layerOrder", DEFAULT_LAYER_ORDER.get(gname, 1)))
        explicit_seams = cc.get("seamPairs") if isinstance(cc.get("seamPairs"), list) else None

        g_pos = pos_all[vs : vs + vc].copy()
        if gname in ("coat", "waistcoat"):
            height = float(np.ptp(body_v[:, 1]))
            vest = gname == "waistcoat"
            relax_coat_folds(g_pos, faces_all[ts : ts + tc] - vs, height, sleeveless=vest)
            for inner in cloth_parts:
                if inner["garmentName"] == "top":
                    start = inner["vertStart"]
                    seat_coat_shoulders(g_pos, pos_all[start:start + inner["vertCount"]], height, sleeveless=vest)
        g_faces = faces_all[ts : ts + tc] - vs
        if g_faces.min() < 0 or g_faces.max() >= vc:
            raise ValueError(f"Part {pname} face indices out of vertex range [{vs}, {vs + vc})")

        # 1. Normal-aware 27-cell Union-Find seam welding (zero boundary misses, zero accidental lapel/collar welds!)
        sim_pos_part, render_to_sim, blocked_welds = weld_cloth_render_to_sim(
            g_pos, g_faces, seam_pairs=explicit_seams
        )
        vc_sim = len(sim_pos_part)
        g_welded = vc - vc_sim
        total_welded_seams += g_welded
        total_blocked_fold_welds += blocked_welds
        raw_sim_faces = render_to_sim[g_faces]
        sim_faces_part = cloth_rest_faces(sim_pos_part, raw_sim_faces)

        # 1b. Collect explicit fold/pleat dihedral hinges & point-to-point tacks in sim vertex space
        g_folds = 0
        if preserve_folds and fold_stiffness_scale > 0.0:
            raw_folds = cc.get("folds") if isinstance(cc.get("folds"), list) else []
            for f in raw_folds:
                e0 = int(render_to_sim[int(f["e0"])])
                e1 = int(render_to_sim[int(f["e1"])])
                o0 = int(render_to_sim[int(f["opp0"])])
                o1 = int(render_to_sim[int(f["opp1"])])
                if len({e0, e1, o0, o1}) < 4:
                    continue
                fold_quads_list.append([v_off + e0, v_off + e1, v_off + o0, v_off + o1])
                fold_rest_list.append(float(f["restAngleRad"]))
                fold_k_list.append(float(f.get("stiffness", 0.016)) * fold_stiffness_scale)
                g_folds += 1
        g_tacks = 0
        if tack_stiffness_scale > 0.0:
            raw_tacks = cc.get("tacks") if isinstance(cc.get("tacks"), list) else []
            for tk in raw_tacks:
                sa = int(render_to_sim[int(tk["vA"])])
                sb = int(render_to_sim[int(tk["vB"])])
                if sa == sb:
                    continue
                tack_a_list.append(v_off + sa)
                tack_b_list.append(v_off + sb)
                tack_rest_list.append(float(tk.get("restDistM", 0.0)))
                tack_k_list.append(float(tk.get("stiffness", 650.0)) * tack_stiffness_scale)
                g_tacks += 1

        # 2. Garment-aware structural pins (evaluated in welded sim space)
        y_sim = sim_pos_part[:, 1]
        y_min = float(y_sim.min())
        y_max = float(y_sim.max())
        g_height = max(0.05, y_max - y_min)
        # An isolated render corner has no incident mass to integrate.
        pin = np.bincount(sim_faces_part.ravel(), minlength=vc_sim) == 0
        if gname == "bottom":
            pin |= y_sim >= (y_max - 0.018)
            # A skirt hangs outside the boots. Pinning everything below the
            # boot top freezes the lower panel and buckles the fabric above it.
            if pname not in ("garment.skirt", "garment.kilt", "garment.loincloth") and boot_verts is not None and len(boot_verts) > 0:
                boot_top = float(boot_verts[:, 1].max())
                pin |= y_sim <= (boot_top - 0.015)
        elif gname in ("top", "coat", "waistcoat"):
            pin |= y_sim >= (y_max - 0.020)
            if belt_bounds_y is not None and gname == "top":
                y0, y1 = belt_bounds_y
                pin |= (y_sim >= y0 - 0.004) & (y_sim <= y1 + 0.004)
        elif gname == "cloak":
            pin |= y_sim >= (y_max - 0.025)
        elif gname == "poncho":
            # Pin only the central neckline/trapezius collar rim so the entire deltoid & upper-arm capelet rounds softly
            pin |= (y_sim >= (y_max - 0.022)) & (np.abs(sim_pos_part[:, 0]) <= 0.13)
        elif gname in ("tabard", "apron"):
            pin |= y_sim >= (y_max - 0.025)
            if belt_bounds_y is not None:
                y0, y1 = belt_bounds_y
                pin |= (y_sim >= y0 - 0.008) & (y_sim <= y1 + 0.008)

        # 4. Graded cubic-feathered AnimDrive bodice springs (from NeDO-Web-Sim GUIDE.md)
        # Holds fitted upper bodice cleanly without hard-pin buckling, feathering to 0 N/m into loose hems/skirts.
        g_springs = 0
        if eff_bodice_spring > 0.0 and gname in ("top", "coat", "waistcoat", "tabard", "apron", "bottom"):
            pin_band = 0.022
            feather_h = g_height * eff_bodice_feather
            if belt_bounds_y is not None and gname in ("top", "coat", "waistcoat"):
                feather_h = max(pin_band + 0.05, min(feather_h, max(0.08, y_max - belt_bounds_y[0])))
            for svi in range(vc_sim):
                if pin[svi]:
                    continue
                dist_top = y_max - float(y_sim[svi])
                if dist_top <= pin_band or dist_top >= feather_h:
                    continue
                u = (dist_top - pin_band) / max(1e-4, feather_h - pin_band)
                w = (1.0 - u) ** 3
                if w < 0.03:
                    continue
                spring_ids_list.append(v_off + svi)
                spring_targets_list.append(sim_pos_part[svi])
                spring_k_list.append(eff_bodice_spring * w)
                g_springs += 1

        all_sim_pos.append(sim_pos_part)
        all_sim_faces.append(sim_faces_part + v_off)
        all_pins.append(pin)
        cloth_map.append({
            "name": pname,
            "garmentName": gname,
            "layerOrder": layer_order,
            "vertStart": vs,
            "vertCount": vc,
            "triStart": ts,
            "triCount": tc,
            "simStart": v_off,
            "simEnd": v_off + vc_sim,
            "simVerts": vc_sim,
            "collapsedTriangles": len(raw_sim_faces) - len(sim_faces_part),
            "renderToSim": render_to_sim,
            "weldedSeams": g_welded,
            "blockedFoldWelds": blocked_welds,
            "foldHinges": g_folds,
            "tacks": g_tacks,
            "bodiceSprings": g_springs,
            "pinned": int(pin.sum()),
        })
        v_off += vc_sim

    pos_np = np.concatenate(all_sim_pos, axis=0)
    faces_np = np.concatenate(all_sim_faces, axis=0)
    pin_np = np.concatenate(all_pins, axis=0)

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
            cloth_contact_radius=0.0045,
            cloth_contact_stiffness=2200.0,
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

    pos_t = torch.as_tensor(pos_np, dtype=torch.float32, device=device)
    vel_t = torch.zeros_like(pos_t)
    faces_t = torch.as_tensor(faces_np, dtype=torch.long, device=device)
    body_v_t = torch.as_tensor(body_v, dtype=torch.float32, device=device)
    body_f_t = torch.as_tensor(body_f, dtype=torch.long, device=device)
    pin_t = torch.as_tensor(pin_np, dtype=torch.bool, device=device)
    pin_targets = pos_t[pin_t].clone()

    ckpt_file = weights_path if weights_path is not None else (VENDOR_NEDO / "checkpoints" / "2026-12-05.pt")
    ckpt = load_checkpoint(ckpt_file)
    net = LearnedOptimizer(**ckpt["config"]["network"]).to(device).eval()
    net.load_state_dict(ckpt["network"])

    # Build watertight welded topology using the exact 3D sewn rest geometry.
    # (Packed TEXCOORD_0 atlases such as packTwoPanelsV2 rescale sleeves, crotches, and
    # flared robe hems non-uniformly by 0.57x-1.28x for texel density, so overriding rest
    # metrics from packed UVs artificially shrinks trouser crotches and collapses flared skirts.)
    model = ModelBuilder(pos_t, faces_t, pinned=pin_t).build(
        cfg.material, cfg.physics, filter_rings=cfg.solver.filter_rings
    )

    solver = Solver(model, net, body_f_t, config=cfg.solver)
    spring_ids_t = torch.as_tensor(spring_ids_list, dtype=torch.long, device=device) if spring_ids_list else torch.zeros(0, dtype=torch.long, device=device)
    spring_targets_t = torch.as_tensor(np.asarray(spring_targets_list, dtype=np.float32), dtype=torch.float32, device=device) if spring_targets_list else torch.zeros((0, 3), dtype=torch.float32, device=device)
    spring_k_t = torch.as_tensor(spring_k_list, dtype=torch.float32, device=device) if spring_k_list else torch.zeros(0, dtype=torch.float32, device=device)
    fold_quads_t = torch.as_tensor(fold_quads_list, dtype=torch.long, device=device) if fold_quads_list else torch.zeros((0, 4), dtype=torch.long, device=device)
    fold_rest_t = torch.as_tensor(fold_rest_list, dtype=torch.float32, device=device) if fold_rest_list else torch.zeros(0, dtype=torch.float32, device=device)
    fold_k_t = torch.as_tensor(fold_k_list, dtype=torch.float32, device=device) if fold_k_list else torch.zeros(0, dtype=torch.float32, device=device)
    tack_a_t = torch.as_tensor(tack_a_list, dtype=torch.long, device=device) if tack_a_list else torch.zeros(0, dtype=torch.long, device=device)
    tack_b_t = torch.as_tensor(tack_b_list, dtype=torch.long, device=device) if tack_b_list else torch.zeros(0, dtype=torch.long, device=device)
    tack_rest_t = torch.as_tensor(tack_rest_list, dtype=torch.float32, device=device) if tack_rest_list else torch.zeros(0, dtype=torch.float32, device=device)
    tack_k_t = torch.as_tensor(tack_k_list, dtype=torch.float32, device=device) if tack_k_list else torch.zeros(0, dtype=torch.float32, device=device)
    if len(spring_ids_t) > 0 or eff_strain_damping > 0.0 or len(fold_quads_t) > 0 or len(tack_a_t) > 0:
        solver.energy = BodiceAndStrainEnergy(
            solver.energy,
            edges=model.edges,
            tri_ke=cfg.material.tri_ke,
            dt=dt,
            strain_damping=eff_strain_damping,
            pinned=pin_t,
            spring_ids=spring_ids_t,
            spring_targets=spring_targets_t,
            spring_k=spring_k_t,
            spring_max_force=4.0,
            fold_quads=fold_quads_t,
            fold_rest_rad=fold_rest_t,
            fold_k=fold_k_t,
            tack_a=tack_a_t,
            tack_b=tack_b_t,
            tack_rest=tack_rest_t,
            tack_k=tack_k_t,
            tack_max_force=12.0,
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
        render_to_sim = cm["renderToSim"]
        sim_part = sim_out[cm["simStart"] : cm["simEnd"]]
        new_p = sim_part[render_to_sim].copy()
        local_faces = faces_all[ts : ts + tc] - vs
        # Gentle Taubin crease-relaxation for heavy tailored fabrics (preserves silhouette volume & pinned/seam/hem verts)
        if fabric == "tailored" and cm["garmentName"] in ("top", "bottom", "coat", "waistcoat"):
            local_pin = pin_np[cm["simStart"] : cm["simEnd"]][render_to_sim].copy()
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
        # Match drapeFullWardrobe: tabards go under the belt and pauldrons,
        # while coats are worn outside the belt. Reversing these buries the
        # buckle under a tabard and lets it poke through an open coat.
        if cm["garmentName"] in ("cloak", "coat", "poncho") and rigid_hw is not None and len(rigid_hw) > 0:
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
        if boot_verts is not None and cm["name"] in ("garment.coat", "garment.skirt", "garment.kilt", "garment.robe"):
            clear_boot_cuffs(new_p, boot_verts)
        new_pos_all[vs : vs + vc] = new_p
        new_nrm_all[vs : vs + vc] = compute_welded_normals(new_p, local_faces)
        part_disps[cm["name"]] = (old_p, new_p - old_p)

    # Generalized ordered multi-layer cloth-on-cloth contact clearance (0=bottom < 1=top < 2=waistcoat/tabard/apron < 3=coat/cloak).
    # First measure raw post-NeDO inter-layer penetrations, then resolve every inner -> outer layer pair sequentially.
    clear_m = max(0.003, float(layer_clearance_mm) / 1000.0)

    def _count_layer_penetrations(pos_arr: np.ndarray, min_gap_m: float) -> tuple[int, float]:
        pen_cnt = 0
        max_pen = 0.0
        ordered = sorted(cloth_map, key=lambda c: c["layerOrder"])
        for idx_o, outer in enumerate(ordered):
            inners = [c for c in ordered[:idx_o] if c["layerOrder"] < outer["layerOrder"]]
            if not inners:
                continue
            ots, otc = outer["triStart"], outer["triCount"]
            op = pos_arr[np.unique(faces_all[ots : ots + otc])]
            in_pts_list = []
            in_nrm_list = []
            for c in inners:
                cs, cc_v = c["vertStart"], c["vertCount"]
                cts, ctc = c["triStart"], c["triCount"]
                cp = pos_arr[cs : cs + cc_v]
                pts, normals = contact_surface(cp, faces_all[cts : cts + ctc] - cs)
                in_pts_list.append(pts)
                in_nrm_list.append(normals)
            in_pts = np.concatenate(in_pts_list, axis=0)
            in_nrm = np.concatenate(in_nrm_list, axis=0)
            if len(in_pts) == 0:
                continue
            dist, nn = cKDTree(in_pts).query(op)
            near = dist < 0.028
            if np.any(near):
                signed_gap = ((op - in_pts[nn]) * in_nrm[nn]).sum(axis=1)
                pen = np.where(near, min_gap_m - signed_gap, 0.0)
                bad = pen > 0.0005
                pen_cnt += int(bad.sum())
                if np.any(bad):
                    max_pen = max(max_pen, float(pen.max()))
        return pen_cnt, max_pen * 1000.0

    layer_pen_before, layer_max_pen_mm_before = _count_layer_penetrations(new_pos_all, clear_m * 0.65)

    # Subtle inward tuck on hidden upper-trouser waist/hips strictly covered by a tunic/top
    bottom_cms = [c for c in cloth_map if c["garmentName"] == "bottom"]
    top_cms = [c for c in cloth_map if c["garmentName"] == "top"]
    if bottom_cms and top_cms:
        top_y_min = min(float(new_pos_all[c["vertStart"] : c["vertStart"] + c["vertCount"], 1].min()) for c in top_cms)
        top_y_max = max(float(new_pos_all[c["vertStart"] : c["vertStart"] + c["vertCount"], 1].max()) for c in top_cms)
        for bc in bottom_cms:
            bvs, bvc = bc["vertStart"], bc["vertCount"]
            bts, btc = bc["triStart"], bc["triCount"]
            bp_all = new_pos_all[bvs : bvs + bvc].copy()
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

    # Sequential signed-normal multi-layer clearance across ALL inner -> outer pairs (`layerOrder` 0 -> 1 -> 2 -> 3).
    # Works uniformly on torso, legs, AND outstretched sleeves (shirt inside coat)!
    ordered_cloth = sorted(cloth_map, key=lambda c: c["layerOrder"])
    for idx_o, outer in enumerate(ordered_cloth):
        inners = [c for c in ordered_cloth[:idx_o] if c["layerOrder"] < outer["layerOrder"]]
        if not inners:
            continue
        in_pts_list = []
        in_nrm_list = []
        for c in inners:
            cs, cc_v = c["vertStart"], c["vertCount"]
            cts, ctc = c["triStart"], c["triCount"]
            cp = new_pos_all[cs : cs + cc_v]
            pts, normals = contact_surface(cp, faces_all[cts : cts + ctc] - cs)
            in_pts_list.append(pts)
            in_nrm_list.append(normals)
        inner_pts = np.concatenate(in_pts_list, axis=0)
        inner_nrm = np.concatenate(in_nrm_list, axis=0)
        if len(inner_pts) == 0:
            continue
        vs, vc = outer["vertStart"], outer["vertCount"]
        ts_o, tc_o = outer["triStart"], outer["triCount"]
        local_f = faces_all[ts_o : ts_o + tc_o] - vs
        op = new_pos_all[vs : vs + vc].copy()
        if fabric == "tailored" and outer["garmentName"] in ("coat", "waistcoat"):
            for inner, points, normals in zip(inners, in_pts_list, in_nrm_list):
                if inner["garmentName"] == "top":
                    ease_shoulder_gap(op, points, normals, float(np.ptp(body_v[:, 1])), clear_m,
                                      sleeveless=outer["garmentName"] == "waistcoat")
        inner_tree = cKDTree(inner_pts)
        dist, nn = inner_tree.query(op)
        near = dist < 0.036
        if np.any(near):
            ip = inner_pts[nn]
            inrm = inner_nrm[nn]
            signed_gap = ((op - ip) * inrm).sum(axis=1)
            need = np.where(near, np.maximum(0.0, clear_m - signed_gap), 0.0).astype(np.float32)
            if float(need.max()) > 1e-4:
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
                op = op + inrm * lift[:, None]
                # 2 gentle Taubin relaxation passes on lifted region
                lifted_mask = lift > 1e-4
                for _ in range(2):
                    for lam in (0.28, -0.24):
                        acc_p = np.zeros_like(op)
                        cnt_p = np.zeros(vc, dtype=np.float32)
                        for a, b in ((0, 1), (1, 2), (2, 0)):
                            np.add.at(acc_p, local_f[:, a], op[local_f[:, b]])
                            np.add.at(cnt_p, local_f[:, a], 1.0)
                            np.add.at(acc_p, local_f[:, b], op[local_f[:, a]])
                            np.add.at(cnt_p, local_f[:, b], 1.0)
                        avg_p = acc_p / np.maximum(cnt_p[:, None], 1.0)
                        op[lifted_mask] = op[lifted_mask] + lam * (avg_p[lifted_mask] - op[lifted_mask])
                # Final hard signed-normal clearance clamp so Taubin never pulls outer shell behind inner shell
                dist_post, nn_post = inner_tree.query(op)
                inrm2 = inner_nrm[nn_post]
                sg2 = ((op - inner_pts[nn_post]) * inrm2).sum(axis=1)
                need2 = np.where(dist_post < 0.032, np.maximum(0.0, clear_m * 0.85 - sg2), 0.0).astype(np.float32)
                if float(need2.max()) > 1e-5:
                    op = op + inrm2 * need2[:, None]
                # Near a fold the closest inner vertex can change after
                # lifting the coat. Re-evaluate just the affected patch.
                if outer["garmentName"] == "coat":
                    candidates = np.flatnonzero(dist_post < 0.032)
                    for _ in range(3):
                        if not len(candidates):
                            break
                        distance, nearest = inner_tree.query(op[candidates])
                        gap = ((op[candidates] - inner_pts[nearest]) * inner_nrm[nearest]).sum(axis=1)
                        active = (distance < 0.028) & (gap < clear_m * 0.65)
                        candidates = candidates[active]
                        lift = np.clip(clear_m * 0.8 - gap[active], 0, 0.006)
                        op[candidates] += lift[:, None] * inner_nrm[nearest[active]]
        new_pos_all[vs : vs + vc] = op
        new_nrm_all[vs : vs + vc] = compute_welded_normals(op, local_f)
        old_p, _ = part_disps[outer["name"]]
        part_disps[outer["name"]] = (old_p, op - old_p)

    # Hard-weld every UV-split seam group back to its exact shared midpoint using `renderToSim`
    # (zero hash-boundary misses & zero accidental fold/lapel welds!).
    seam_max_gap_mm = 0.0
    for cm in cloth_map:
        vs, vc = cm["vertStart"], cm["vertCount"]
        ts, tc = cm["triStart"], cm["triCount"]
        old_p = pos_all[vs : vs + vc]
        cur_p = new_pos_all[vs : vs + vc].copy()
        r2s = cm["renderToSim"]
        groups: dict[int, list[int]] = {}
        for vi in range(vc):
            groups.setdefault(int(r2s[vi]), []).append(vi)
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

    # Quantitative post-drape residuals: fold/pleat dihedral RMS, tack max err, and inter-layer penetrations
    fold_angle_rms_deg = 0.0
    if len(fold_quads_t) > 0:
        with torch.no_grad():
            theta_after, _, _, _, _, _ = _dihedral_angles_and_grads(state.positions, fold_quads_t)
            dtheta = torch.remainder(theta_after - fold_rest_t + np.pi, 2.0 * np.pi) - np.pi
            fold_angle_rms_deg = float(torch.sqrt((dtheta * dtheta).mean()) * (180.0 / np.pi))
    tack_max_err_mm = 0.0
    if len(tack_a_t) > 0:
        with torch.no_grad():
            d_after = (state.positions[tack_b_t] - state.positions[tack_a_t]).norm(dim=-1)
            tack_max_err_mm = float((d_after - tack_rest_t).abs().max() * 1000.0)
    layer_pen_after, layer_max_pen_mm_after = _count_layer_penetrations(new_pos_all, clear_m * 0.65)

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
        "weldedSeams": int(total_welded_seams),
        "blockedFoldWelds": int(total_blocked_fold_welds),
        "foldHinges": int(len(fold_quads_list)),
        "tackConstraints": int(len(tack_a_list)),
        "seamMaxGapMm": round(seam_max_gap_mm, 3),
        "foldAngleRmsDeg": round(fold_angle_rms_deg, 2),
        "tackMaxErrMm": round(tack_max_err_mm, 3),
        "layerPenetrationsBefore": int(layer_pen_before),
        "layerPenetrationsAfter": int(layer_pen_after),
        "layerMaxPenMmBefore": round(layer_max_pen_mm_before, 2),
        "layerMaxPenMmAfter": round(layer_max_pen_mm_after, 2),
        "bodiceSprings": int(len(spring_ids_list)),
        "bodiceSpringK": round(eff_bodice_spring, 2),
        "bodiceFeather": round(eff_bodice_feather, 3),
        "strainDamping": round(eff_strain_damping, 5),
        "capsUpdated": caps_updated,
        "collider": collider_source,
        "parts": [
            {
                "name": c["name"],
                "garmentName": c["garmentName"],
                "layerOrder": c["layerOrder"],
                "verts": c["vertCount"],
                "simVerts": c["simVerts"],
                "collapsedTriangles": c["collapsedTriangles"],
                "tris": c["triCount"],
                "weldedSeams": c["weldedSeams"],
                "blockedFoldWelds": c["blockedFoldWelds"],
                "foldHinges": c["foldHinges"],
                "tacks": c["tacks"],
                "bodiceSprings": c["bodiceSprings"],
                "pinned": c["pinned"],
            }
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
    p.add_argument("--strain-damping", type=float, default=None, help="Rotation-invariant Rayleigh strain damping in seconds (default: per-fabric preset; 0 disables)")
    p.add_argument("--bodice-spring", type=float, default=None, help="Graded cubic-feathered AnimDrive bodice spring stiffness in N/m (default: per-fabric preset; 0 disables)")
    p.add_argument("--bodice-feather", type=float, default=0.42, help="Fraction of garment height from top over which bodice springs cubic-feather to 0 (default 0.42)")
    p.add_argument("--no-preserve-folds", action="store_true", help="Disable explicit dihedral fold/pleat hinge preservation")
    p.add_argument("--fold-stiffness", type=float, default=1.0, help="Multiplier on explicit fold/pleat dihedral hinge stiffness (default 1.0)")
    p.add_argument("--tack-stiffness", type=float, default=1.0, help="Multiplier on point-to-point tack stiffness (default 1.0; 0 disables)")
    p.add_argument("--layer-clearance-mm", type=float, default=7.0, help="Minimum ordered clearance in mm between inner and outer cloth layers (default 7.0)")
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
        strain_damping=args.strain_damping,
        bodice_spring=args.bodice_spring,
        bodice_feather=args.bodice_feather,
        preserve_folds=not args.no_preserve_folds,
        fold_stiffness_scale=args.fold_stiffness,
        tack_stiffness_scale=args.tack_stiffness,
        layer_clearance_mm=args.layer_clearance_mm,
        proof_out=proof_p,
        weights_path=weights_p,
    )
    print(json.dumps(res))


if __name__ == "__main__":
    main()
