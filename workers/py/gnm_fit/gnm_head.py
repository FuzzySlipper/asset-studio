"""Shared GNM v4 bind-space head transfer for fitting and packing."""
from pathlib import Path

import numpy as np
from scipy.spatial import cKDTree

DEFAULT_SKULL_PRIOR = 0.8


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
    with np.load(body_npz_path, allow_pickle=True) as body, np.load(head_npz_path, allow_pickle=True) as head:
        return _head_transfer(body, head, id_head)


def _head_transfer(hb, hh, id_head: np.ndarray) -> dict:
    Vb = hb["template_vertex_positions"].astype(np.float32)
    Vh = hh["template_vertex_positions"].astype(np.float32)
    vg_b = {str(n): i for i, n in enumerate(hb["vertex_group_names"])}
    vg_h = {str(n): i for i, n in enumerate(hh["vertex_group_names"])}

    body_groups = hb["vertex_groups"]
    off = (
        Vb[body_groups[vg_b["nose_region"]] > 0.5].mean(0)
        - Vh[hh["vertex_groups"][vg_h["nose_region"]] > 0.5].mean(0)
    )
    tree = cKDTree(Vh + off)

    # Full GMR head delta (identity only, neutral expression & neutral pose!)
    dV_head_all = np.tensordot(id_head, hh["vertex_identity_basis"].astype(np.float32), axes=(0, 0))

    # 1. Exact 5,646 face+ears correspondence for PyTorch optimization loss
    b_face_idx = np.flatnonzero(
        (body_groups[vg_b["hockey_mask"]] > 0.5) | (body_groups[vg_b["ears"]] > 0.5)
    )
    _, nn_face = tree.query(Vb[b_face_idx], k=1)
    dV_face_raw = dV_head_all[nn_face]
    face_mean = dV_face_raw.mean(axis=0, keepdims=True)
    dV_face_target = (dV_face_raw - face_mean).astype(np.float32)

    # 2. Seamless full-head + neck-collar transfer (1.0 on head/face/eyes/teeth/ears, smooth cosine falloff on neck)
    b_head_all = np.flatnonzero(body_groups[vg_b["head"]] > 0.5)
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
        (body_groups[vg_b["eyes"], b_head_all] > 0.5)
        | (body_groups[vg_b["teeth"], b_head_all] > 0.5)
        | (body_groups[vg_b["gums"], b_head_all] > 0.5)
        | (body_groups[vg_b["tongue"], b_head_all] > 0.5)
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


def _smoothstep(x: np.ndarray) -> np.ndarray:
    t = np.clip(x, 0.0, 1.0)
    return t * t * (3 - 2 * t)


def _blend_collar(template: np.ndarray, triangles: np.ndarray, delta: np.ndarray) -> None:
    """Smooth displacement (never the skin) where the two neck topologies diverge."""
    y = template[:, 1]
    collar = (y > 1.38) & (y < 1.49)
    edges = np.vstack((triangles[:, [0, 1]], triangles[:, [1, 2]], triangles[:, [2, 0]]))
    i, j = edges[collar[edges[:, 0]]].T
    count = np.bincount(i, minlength=len(y))
    active = count > 0
    for _ in range(6):
        total = np.zeros_like(delta)
        np.add.at(total, i, delta[j])
        delta[active] = 0.5 * (delta[active] + total[active] / count[active, None])


def fitted_head_delta(
    template: np.ndarray,
    bind: np.ndarray,
    body_face_delta: np.ndarray,
    eyes: np.ndarray,
    triangles: np.ndarray,
    transfer: dict | None,
    strength: float = DEFAULT_SKULL_PRIOR,
) -> tuple[np.ndarray, dict]:
    """Preserve facial identity and softly bias the hidden vault towards the v4 mean.

    Dimensions are model-space metres. The brow line and transition distances
    refer to the fixed v4 template. No per-character hard clip or rejection.
    """
    delta = np.zeros_like(bind)
    if transfer is not None:
        w = transfer["w_body_full"][:, None]
        centered = body_face_delta - body_face_delta[transfer["b_face_idx"]].mean(0)
        # The target is already weighted once at the neck. Subtract the body
        # contribution there with the same falloff, then blend the collar.
        delta = transfer["dV_body_full"] - centered * w
        _blend_collar(template, triangles, delta)

    strength = float(np.clip(strength, 0.0, 1.0))
    eye = template[eyes].mean(0)
    above_eye = template[:, 1] - eye[1]
    # Start above the brows in front. On the back and temples blend from
    # below the ear line so the occiput cannot bulge beneath a smaller cap.
    forehead = _smoothstep((above_eye - 0.018) / 0.043)
    posterior = _smoothstep((0.085 - template[:, 2]) / 0.09)
    rear = posterior * _smoothstep((above_eye + 0.067) / 0.089)
    blend = (1 - (1 - forehead) * (1 - rear)) * (above_eye > -0.07)
    blend[eyes] = 0
    scalp = above_eye > 0.018
    p = bind + delta
    eye_fitted = p[eyes].mean(0)

    def dimensions(points: np.ndarray) -> dict:
        cap = points[scalp]
        values = (cap[:, 1].max() - eye_fitted[1], np.ptp(cap[:, 0]), np.ptp(cap[:, 2]))
        return {k: round(float(v) * 1000, 2) for k, v in zip(("eyeToCrownMm", "breadthMm", "depthMm"), values)}

    # Translate the mean into the fitted head's frame. Track the eyes in Y,
    # while locating the vault in X/Z independently of nose or eye projection.
    offset = (p[scalp] - template[scalp]).mean(0)
    offset[1] = eye_fitted[1] - eye[1]
    displacement = p - template - offset
    # Retain small individual offsets. Smoothly attenuate excursions larger
    # than a few mm in the unseen scalp without flattening the brow.
    band = np.array([0.003, 0.002, 0.004], dtype=bind.dtype)
    delta -= strength * blend[:, None] * (displacement - band * np.tanh(displacement / band))
    return delta, {"prior": strength, "before": dimensions(p), "after": dimensions(bind + delta)}
