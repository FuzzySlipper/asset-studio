#!/usr/bin/env python3
"""Export a seated/clutter/prop-coupled Selective Hybrid character (e.g. seated scholar
reading a book on a stool, lute player on a bench, blacksmith at an anvil) as either:

  - `seated-idle` (default): lightweight 3-bone (`Root` -> `Torso` -> `Head`) or 5-bone
    (`Root` -> `Torso` -> `Head` -> `Eyelid_R`, `Eyelid_L` when `--eye-centers` is given)
    hierarchical rig with smoothstep anatomical weighting (bolting the stool/legs/prop base
    rigidly to the floor while giving the upper body a gentle breathing rise/sway, the
    head/hair/beard a calm reading scan/nod, and optional irregular procedural eye blinks),
    driving BOTH the 2K 50K body mesh and the 3K BBSplat accents!
  - `static`: unrigged static 2K 50K body mesh + 3K BBSplat accents (for rigid props/statues).

Produces a standard Asset Studio Hub (`viewer-splat`) and engine-ready `.bbsplat.json` bundle:
  - `<stem>_core.glb`      glTF 2.0 body mesh (2K albedo, optional seated-idle skin + clip)
  - `<stem>.bbbin`         BBSplat accent cards (skinned to the same rig in `seated-idle` mode)
  - `<stem>_atlas.png`     Packed RGBA8 billboard texture atlas
  - `<stem>.bbsplat.json`  Live WebGL2 preview manifest
"""
from __future__ import annotations

import argparse
import json
import struct
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

import numpy as np

from .export_atlas import export_atlas, write_billboard_bin
from .rig_hybrid import _bake_to_scaffold_metres


def _eye_pair_frame(eye_r: np.ndarray, eye_l: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Orthonormal facial frame `(u_eye, u_up, u_fwd)` from right->left eye centers.

    Reduces identically to `(X, Y, Z)` for straight `+Z`-facing heads, and automatically aligns
    eyelid weights and blink travel for yawed or tilted heads.
    """
    u_eye = np.asarray(eye_l, dtype=np.float64) - np.asarray(eye_r, dtype=np.float64)
    n = float(np.linalg.norm(u_eye))
    if n < 1e-6:
        return np.array([1.0, 0.0, 0.0]), np.array([0.0, 1.0, 0.0]), np.array([0.0, 0.0, 1.0])
    u_eye /= n
    u_fwd = np.cross(np.array([0.0, 1.0, 0.0], dtype=np.float64), u_eye)
    fn = float(np.linalg.norm(u_fwd))
    if fn < 1e-6:
        return np.array([1.0, 0.0, 0.0]), np.array([0.0, 1.0, 0.0]), np.array([0.0, 0.0, 1.0])
    u_fwd /= fn
    if u_fwd[2] < 0.0:
        u_fwd = -u_fwd
    u_up = np.cross(u_eye, u_fwd)
    u_up /= max(float(np.linalg.norm(u_up)), 1e-9)
    if u_up[1] < 0.0:
        u_up = -u_up
    return u_eye, u_up, u_fwd


def _smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / max(edge1 - edge0, 1e-6), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def parse_eye_centers(spec: Optional[str]) -> Optional[Tuple[np.ndarray, np.ndarray]]:
    """Parse `--eye-centers "xR,yR,zR;xL,yL,zL"` (metres, scaffold space) into `(right, left)`."""
    if not spec:
        return None
    parts = [p.strip() for p in spec.split(";") if p.strip()]
    if len(parts) != 2:
        raise ValueError(f"Expected 2 semicolon-separated 3D eye centers ('xR,yR,zR;xL,yL,zL'), got: {spec!r}")
    pts = []
    for p in parts:
        vals = [float(x.strip()) for x in p.split(",")]
        if len(vals) != 3:
            raise ValueError(f"Each eye center must have 3 floats (x,y,z), got: {p!r}")
        pts.append(np.array(vals, dtype=np.float64))
    return pts[0], pts[1]


def subdivide_mesh_near_points(
    v_m: np.ndarray,
    n_m: np.ndarray,
    uv: np.ndarray,
    faces: np.ndarray,
    centers: Sequence[np.ndarray],
    radii: Sequence[float] = (0.022, 0.017),
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Watertight local midpoint subdivision near `centers` (handles UV-seam split vertices).

    For each pass radius, every triangle touching any sphere `(center, radius)` marks its
    geometric edges (keyed by quantized 3D coordinates so UV-seam twins split identically)
    for midpoint splitting. Adjacent neighbor triangles with 1 or 2 split edges are fanned
    into 2 or 3 triangles, keeping the entire mesh 100% watertight with zero T-junctions
    while linearly interpolating `V`, normalized `N`, and `UV` (no texture rebake required).
    """
    V = np.asarray(v_m, dtype=np.float32)
    N = np.asarray(n_m, dtype=np.float32)
    UV = np.asarray(uv, dtype=np.float32)
    F = np.asarray(faces, dtype=np.uint32)
    ctrs = [np.asarray(c, dtype=np.float64) for c in centers]

    for rad in radii:
        rad2 = float(rad) ** 2
        near_v = np.zeros(len(V), dtype=bool)
        for c in ctrs:
            d2 = np.sum((V.astype(np.float64) - c[None, :]) ** 2, axis=1)
            near_v |= d2 <= rad2
        tri_hit = np.any(near_v[F], axis=1)
        if not np.any(tri_hit):
            continue

        # Quantize 3D positions to 0.01mm so UV-seam duplicate vertices share geometric edge IDs.
        qpos = np.round(V.astype(np.float64) * 1e5).astype(np.int64)
        qkeys = [tuple(row) for row in qpos.tolist()]

        def geo_edge(i: int, j: int) -> Tuple[Tuple[int, int, int], Tuple[int, int, int]]:
            ki, kj = qkeys[i], qkeys[j]
            return (ki, kj) if ki <= kj else (kj, ki)

        split_geo_edges = set()
        for a, b, c in F[tri_hit].tolist():
            split_geo_edges.add(geo_edge(a, b))
            split_geo_edges.add(geo_edge(b, c))
            split_geo_edges.add(geo_edge(c, a))

        new_v_list = list(V)
        new_n_list = list(N)
        new_uv_list = list(UV)
        edge_mid: Dict[Tuple[int, int], int] = {}

        def get_mid(i: int, j: int) -> int:
            key = (i, j) if i < j else (j, i)
            idx = edge_mid.get(key)
            if idx is not None:
                return idx
            idx = len(new_v_list)
            mv = 0.5 * (new_v_list[i] + new_v_list[j])
            mn = 0.5 * (new_n_list[i] + new_n_list[j])
            mn_len = float(np.linalg.norm(mn))
            if mn_len > 1e-8:
                mn = mn / mn_len
            muv = 0.5 * (new_uv_list[i] + new_uv_list[j])
            new_v_list.append(mv.astype(np.float32))
            new_n_list.append(mn.astype(np.float32))
            new_uv_list.append(muv.astype(np.float32))
            edge_mid[key] = idx
            return idx

        new_faces: List[Tuple[int, int, int]] = []
        for a, b, c in F.tolist():
            s0 = geo_edge(a, b) in split_geo_edges
            s1 = geo_edge(b, c) in split_geo_edges
            s2 = geo_edge(c, a) in split_geo_edges
            n_split = int(s0) + int(s1) + int(s2)
            if n_split == 0:
                new_faces.append((a, b, c))
            elif n_split == 3:
                m0 = get_mid(a, b)
                m1 = get_mid(b, c)
                m2 = get_mid(c, a)
                new_faces.append((a, m0, m2))
                new_faces.append((m0, b, m1))
                new_faces.append((m2, m1, c))
                new_faces.append((m0, m1, m2))
            elif n_split == 1:
                if s0:
                    m = get_mid(a, b)
                    new_faces.append((a, m, c))
                    new_faces.append((m, b, c))
                elif s1:
                    m = get_mid(b, c)
                    new_faces.append((a, b, m))
                    new_faces.append((a, m, c))
                else:
                    m = get_mid(c, a)
                    new_faces.append((a, b, m))
                    new_faces.append((m, b, c))
            else:
                # Rotate triangle so the 2 split edges meet at vertex `p` (`pq` and `rp`).
                if not s1:
                    p, q, r = a, b, c
                elif not s2:
                    p, q, r = b, c, a
                else:
                    p, q, r = c, a, b
                mpq = get_mid(p, q)
                mrp = get_mid(r, p)
                new_faces.append((p, mpq, mrp))
                # Split remaining quad (mpq, q, r, mrp) along shorter diagonal.
                d_diag1 = float(np.sum((new_v_list[mpq] - new_v_list[r]) ** 2))
                d_diag2 = float(np.sum((new_v_list[mrp] - new_v_list[q]) ** 2))
                if d_diag1 <= d_diag2:
                    new_faces.append((mpq, q, r))
                    new_faces.append((mpq, r, mrp))
                else:
                    new_faces.append((mpq, q, mrp))
                    new_faces.append((mrp, q, r))

        V = np.asarray(new_v_list, dtype=np.float32)
        N = np.asarray(new_n_list, dtype=np.float32)
        UV = np.asarray(new_uv_list, dtype=np.float32)
        F = np.asarray(new_faces, dtype=np.uint32)

    return V, N, UV, F


def _euler_xyz_to_quat(rx: float, ry: float, rz: float) -> np.ndarray:
    """Return unit quaternion [x, y, z, w] for intrinsic/extrinsic small Euler angles (rad)."""
    cx, sx = np.cos(rx * 0.5), np.sin(rx * 0.5)
    cy, sy = np.cos(ry * 0.5), np.sin(ry * 0.5)
    cz, sz = np.cos(rz * 0.5), np.sin(rz * 0.5)
    w = cx * cy * cz + sx * sy * sz
    x = sx * cy * cz - cx * sy * sz
    y = cx * sy * cz + sx * cy * sz
    z = cx * cy * sz - sx * sy * cz
    q = np.array([x, y, z, w], dtype=np.float32)
    q /= max(float(np.linalg.norm(q)), 1e-8)
    return q


def compute_seated_rig_layout(
    v_m: np.ndarray,
    eye_centers: Optional[Tuple[np.ndarray, np.ndarray]] = None,
    *,
    stance: str = "seated",
) -> dict:
    """Derive 3-bone (`Root`, `Torso`, `Head`) or 5-bone (`+ Eyelid_R, Eyelid_L`) joint pivots.

    `stance`:
      - `"seated"` (default): torso pivot ~46% height, neck/head pivot ~76% height.
      - `"standing"`: torso/waist pivot ~58% height, neck/head pivot ~85% height (keeps
        long skirts/boots bolted to the floor while letting upper torso/head/eyes animate).
    """
    if stance not in ("seated", "standing"):
        raise ValueError(f"Unsupported stance {stance!r}; expected 'seated' or 'standing'")
    y0 = float(v_m[:, 1].min())
    y1 = float(v_m[:, 1].max())
    h = max(y1 - y0, 1e-4)

    if stance == "standing":
        torso_frac, head_frac = 0.58, 0.85
        torso_band = v_m[(v_m[:, 1] >= y0 + 0.52 * h) & (v_m[:, 1] <= y0 + 0.66 * h)]
        head_band = v_m[v_m[:, 1] >= y0 + 0.86 * h]
    else:
        torso_frac, head_frac = 0.46, 0.76
        torso_band = v_m[(v_m[:, 1] >= y0 + 0.40 * h) & (v_m[:, 1] <= y0 + 0.56 * h)]
        head_band = v_m[v_m[:, 1] >= y0 + 0.78 * h]

    z_torso = float(np.median(torso_band[:, 2])) if len(torso_band) >= 8 else float(np.median(v_m[:, 2]))
    x_torso = float(np.median(torso_band[:, 0])) if len(torso_band) >= 8 else 0.0
    x_head = float(np.median(head_band[:, 0])) if len(head_band) >= 8 else x_torso
    z_head = float(np.median(head_band[:, 2])) if len(head_band) >= 8 else z_torso

    root_pos = np.array([0.0, y0, 0.0], dtype=np.float64)
    torso_pos = np.array([x_torso, y0 + torso_frac * h, z_torso], dtype=np.float64)
    head_pos = np.array([x_head, y0 + head_frac * h, z_head], dtype=np.float64)

    joint_names = ["Root", "Torso", "Head"]
    positions = [root_pos, torso_pos, head_pos]
    parents = [-1, 0, 1]
    eye_tuple: Optional[Tuple[np.ndarray, np.ndarray]] = None
    if eye_centers is not None:
        eye_r = np.asarray(eye_centers[0], dtype=np.float64)
        eye_l = np.asarray(eye_centers[1], dtype=np.float64)
        eye_tuple = (eye_r, eye_l)
        joint_names.extend(["Eyelid_R", "Eyelid_L"])
        positions.extend([eye_r, eye_l])
        parents.extend([2, 2])

    return {
        "y0": y0,
        "height": h,
        "stance": stance,
        "joint_names": joint_names,
        "parents": parents,
        "positions": np.stack(positions, axis=0),
        "eye_centers": eye_tuple,
    }


def compute_seated_weights(
    pts: np.ndarray,
    layout: dict,
    *,
    apply_eyelids: bool = True,
) -> Tuple[np.ndarray, np.ndarray]:
    """Compute smoothstep weights for 3-bone (`Root, Torso, Head`) or 5-bone (`+ Eyelid_R/L`).

    - Below `0.40 h`: 100% `Root` (stool/barrel, boots, shins, thighs stay bolted to the floor).
    - `0.40 h .. 0.58 h`: smooth blend from `Root` -> `Torso` (lower robe/lap transitions cleanly).
    - `0.71 h .. 0.82 h` inside the head/beard radial envelope (`r_xz <= 0.32 h`): smooth blend
      from `Torso` -> `Head` so the skull, flowing hair, and beard follow head nods/scans while
      wide shoulder drapery remains smoothly attached to `Torso`.
    - When `eye_centers` are present and `apply_eyelids=True`: smoothly transfers upper-eyelid
      skin vertices (above the curved upper lash line, below the eyebrow ridge) from `Head` to
      `Eyelid_R` (joint 3) or `Eyelid_L` (joint 4), keeping the iris/sclera/lower lid locked to
      `Head` so blinks drape the upper eyelid cleanly down across the eye opening.
    """
    y0 = float(layout["y0"])
    h = float(layout["height"])
    stance = layout.get("stance", "seated")
    head_pos = layout["positions"][2]

    yn = (pts[:, 1].astype(np.float64) - y0) / max(h, 1e-6)
    if stance == "standing":
        w_upper = _smoothstep(0.50, 0.65, yn)
        head_y = _smoothstep(0.82, 0.88, yn)
        head_r_in, head_r_out = 0.085, 0.145
    else:
        w_upper = _smoothstep(0.40, 0.58, yn)
        head_y = _smoothstep(0.71, 0.82, yn)
        head_r_in, head_r_out = 0.20, 0.32

    # Head/hair/beard radial envelope centered on the neck/head axis
    dx = pts[:, 0].astype(np.float64) - float(head_pos[0])
    dz = pts[:, 2].astype(np.float64) - float(head_pos[2])
    r_xz = np.hypot(dx, dz) / max(h, 1e-6)
    head_r = 1.0 - _smoothstep(head_r_in, head_r_out, r_xz)
    w_head = w_upper * head_y * head_r

    # Rigid face/jaw/beard/skull lock: when eye_centers are known, guarantee that the entire face,
    # cheeks, jaw, hanging beard, and cranium move 100% rigidly with `Head` so lower-face/beard
    # vertices NEVER split across Head/Torso or stay static behind head turns!
    eye_centers = layout.get("eye_centers")
    if eye_centers is not None:
        eye_mid = 0.5 * (np.asarray(eye_centers[0], dtype=np.float64) + np.asarray(eye_centers[1], dtype=np.float64))
        u_eye_f, u_up_f, u_fwd_f = _eye_pair_frame(eye_centers[0], eye_centers[1])
        pts64_f = pts.astype(np.float64)
        rel_f = pts64_f - eye_mid[None, :]
        lat_f = np.abs(rel_f @ u_eye_f)
        fwd_f = rel_f @ u_fwd_f
        # Full cranium/cheeks/upper-jaw lock around eye_mid
        y_face = _smoothstep(float(eye_mid[1]) - 0.135, float(eye_mid[1]) - 0.085, pts64_f[:, 1])
        d_eye_xz = np.hypot(pts64_f[:, 0] - float(eye_mid[0]), pts64_f[:, 2] - float(eye_mid[2]))
        r_face = 1.0 - _smoothstep(0.18, 0.28, d_eye_xz)
        # Forward chin & hanging beard lock: extends further down in front of the neck/collar
        # (from eye_mid.y - 0.185 .. -0.155) without grabbing back-of-neck or wide shoulder fur.
        y_beard = _smoothstep(float(eye_mid[1]) - 0.185, float(eye_mid[1]) - 0.155, pts64_f[:, 1])
        lat_beard = 1.0 - _smoothstep(0.085, 0.125, lat_f)
        fwd_beard = _smoothstep(-0.075, -0.025, fwd_f)
        w_beard = y_beard * lat_beard * fwd_beard
        # Also keep wide hat brims / hair above eyes rigid with Head
        y_hat = _smoothstep(float(eye_mid[1]) + 0.015, float(eye_mid[1]) + 0.055, pts64_f[:, 1])
        w_head = np.maximum(w_head, np.maximum(np.maximum(y_face * r_face, w_beard), y_hat))
        w_upper = np.maximum(w_upper, w_head)

    w_torso = np.clip(w_upper - w_head, 0.0, 1.0)
    w_root = np.clip(1.0 - w_torso - w_head, 0.0, 1.0)

    j_lid = np.zeros(len(pts), dtype=np.uint16)
    w_lid = np.zeros(len(pts), dtype=np.float64)

    if apply_eyelids and eye_centers is not None:
        # Scale eyelid envelope gently with character height (1.32m seated -> 1.0x, 1.66m standing -> ~1.25x)
        eye_scale = float(np.clip(h / 1.32, 1.0, 1.35))
        u_eye, u_up, u_fwd = _eye_pair_frame(eye_centers[0], eye_centers[1])
        pts64 = pts.astype(np.float64)
        for j_idx, eye_c in ((3, eye_centers[0]), (4, eye_centers[1])):
            rel = pts64 - np.asarray(eye_c, dtype=np.float64)[None, :]
            lx = rel @ u_eye
            ly = rel @ u_up
            lz = rel @ u_fwd
            # Curved upper lash profile matching almond eye aperture
            u_norm = np.clip(lx / (0.0112 * eye_scale), -1.5, 1.5)
            arch = np.maximum(0.0, 1.0 - u_norm ** 2)
            y_lash = 0.0033 * eye_scale * (arch ** 0.85)
            ly_rel = ly - y_lash

            wx = 1.0 - _smoothstep(0.0065 * eye_scale, 0.0145 * eye_scale, np.abs(lx))
            wy_rise = _smoothstep(-0.0014 * eye_scale, 0.0004 * eye_scale, ly_rel)
            wy_fall = 1.0 - _smoothstep(0.0028 * eye_scale, 0.0082 * eye_scale, ly_rel)
            wz = _smoothstep(-0.015 * eye_scale, -0.005 * eye_scale, lz)
            wl = wx * wy_rise * wy_fall * wz * w_head
            take = wl > w_lid
            w_lid = np.where(take, wl, w_lid)
            j_lid = np.where(take, np.uint16(j_idx), j_lid)

        w_head = np.clip(w_head - w_lid, 0.0, 1.0)

    w_mat = np.stack([w_root, w_torso, w_head, w_lid], axis=1).astype(np.float32)
    w_sum = np.maximum(w_mat.sum(axis=1, keepdims=True), 1e-8)
    w_mat /= w_sum

    j_mat = np.zeros((len(pts), 4), dtype=np.uint16)
    j_mat[:, 0] = 0
    j_mat[:, 1] = 1
    j_mat[:, 2] = 2
    j_mat[:, 3] = j_lid
    return j_mat, w_mat


def generate_blink_curve(
    times: np.ndarray,
    duration_s: float,
    *,
    blink_seed: int = 161,
) -> np.ndarray:
    """Generate a natural, non-metronomic irregular blink curve in `[0, 1]` that loops seamlessly.

    Uses a deterministic PRNG (`blink_seed`) to place irregular single blinks and an occasional
    natural double-blink (spacing ~2.4..4.4s) with asymmetric human eyelid timing (fast ~65ms
    snap-close, ~35ms hold, ~115ms smooth re-open), padded from `0` and `duration_s` so the
    loop boundary has exact zero displacement.
    """
    rng = np.random.default_rng(int(blink_seed))
    margin = 0.75
    events: List[float] = []
    t = float(rng.uniform(1.4, 2.3))
    while t < duration_s - margin:
        events.append(t)
        # ~35% chance of a realistic reading double-blink
        if rng.random() < 0.35 and (t + 0.44) < (duration_s - margin):
            events.append(t + float(rng.uniform(0.38, 0.48)))
            t += float(rng.uniform(3.2, 4.4))
        else:
            t += float(rng.uniform(2.5, 4.1))
    if not events and duration_s > 1.2:
        events.append(0.5 * duration_s)

    curve = np.zeros_like(times, dtype=np.float32)
    t_close = 0.065
    t_hold = 0.035
    t_open = 0.115
    for t0 in events:
        dt = times - float(t0)
        b = np.zeros_like(times, dtype=np.float32)
        m_close = (dt >= -t_close) & (dt < 0.0)
        if np.any(m_close):
            u = (dt[m_close] + t_close) / t_close
            b[m_close] = u * u * (3.0 - 2.0 * u)
        m_hold = (dt >= 0.0) & (dt <= t_hold)
        b[m_hold] = 1.0
        m_open = (dt > t_hold) & (dt <= t_hold + t_open)
        if np.any(m_open):
            u = 1.0 - (dt[m_open] - t_hold) / t_open
            b[m_open] = u * u * (3.0 - 2.0 * u)
        curve = np.maximum(curve, b)
    # Guarantee exact zero at seamless loop boundaries
    curve[0] = 0.0
    curve[-1] = 0.0
    return curve


def build_seated_idle_clips(
    layout: dict,
    duration_s: Optional[float] = None,
    fps: int = 30,
    *,
    blink_seed: int = 161,
    torso_scale: float = 1.0,
) -> List[dict]:
    """Generate seamless looping idle clip (breathing + reading/glance head scan + optional blinks)."""
    has_eyelids = layout.get("eye_centers") is not None
    stance = layout.get("stance", "seated")
    if duration_s is None:
        duration_s = 12.0 if has_eyelids else 8.0

    n_frames = int(round(duration_s * fps)) + 1
    times = np.linspace(0.0, duration_s, n_frames, dtype=np.float32)
    phase = 2.0 * np.pi * (times / duration_s)

    h = float(layout["height"])
    pos = layout["positions"]
    torso_local_t = (pos[1] - pos[0]).astype(np.float32)

    # Calm ~4s breath period: 3 breaths per 12s loop or 2 breaths per 8s loop
    n_breaths = max(1, int(round(duration_s / 4.0)))
    breath = 0.5 * (1.0 - np.cos(float(n_breaths) * phase))
    sway = np.sin(phase)
    ts = float(torso_scale)
    torso_t = np.tile(torso_local_t[None, :], (n_frames, 1))
    torso_t[:, 1] += (0.0045 * ts * h * breath).astype(np.float32)

    torso_q = np.zeros((n_frames, 4), dtype=np.float32)
    head_q = np.zeros((n_frames, 4), dtype=np.float32)
    for i in range(n_frames):
        th = float(phase[i])
        br = float(breath[i])
        sw = float(sway[i])
        torso_rx = np.radians(-1.1 * ts * br)
        torso_ry = np.radians(0.7 * ts * sw)
        torso_rz = np.radians(0.45 * ts * sw)
        torso_q[i] = _euler_xyz_to_quat(torso_rx, torso_ry, torso_rz)

        head_yaw = np.radians(4.2 * np.sin(th) + 1.6 * np.sin(2.0 * th))
        head_pitch = np.radians(2.2 * np.sin(2.0 * th - 0.5) - 1.5 * np.sin(th))
        head_roll = np.radians(1.1 * np.sin(th + 0.6))
        head_q[i] = _euler_xyz_to_quat(head_pitch, head_yaw, head_roll)

    for arr in (torso_q, head_q):
        for i in range(1, len(arr)):
            if float(np.dot(arr[i - 1], arr[i])) < 0.0:
                arr[i] = -arr[i]

    channels = [
        {"node": 1, "path": "translation", "times": times, "values": torso_t},
        {"node": 1, "path": "rotation", "times": times, "values": torso_q},
        {"node": 2, "path": "rotation", "times": times, "values": head_q},
    ]

    if has_eyelids:
        eye_scale = float(np.clip(h / 1.32, 1.0, 1.35))
        blink = generate_blink_curve(times, duration_s, blink_seed=blink_seed)
        _, u_up, u_fwd = _eye_pair_frame(layout["eye_centers"][0], layout["eye_centers"][1])
        # Sweep upper eyelid smoothly down (along -u_up) and slightly forward (along +u_fwd) over cornea
        delta = (
            (-0.0080 * eye_scale * blink)[:, None] * u_up[None, :]
            + (+0.0026 * eye_scale * blink)[:, None] * u_fwd[None, :]
        ).astype(np.float32)
        for j_idx in (3, 4):
            base_t = (pos[j_idx] - pos[2]).astype(np.float32)
            lid_t = base_t[None, :] + delta
            channels.append({"node": j_idx, "path": "translation", "times": times, "values": lid_t})

    clip_name = "Standing-Idle" if stance == "standing" else "Seated-Idle"
    idle_clip = {
        "name": clip_name,
        "channels": channels,
    }
    return [idle_clip]


def export_seated_selective_hybrid(
    body_dir: Path,
    accent_npz: Path,
    transform_json: Optional[Path],
    out_dir: Path,
    stem: str,
    display_name: str,
    *,
    static_only: bool = False,
    eye_centers: Optional[Tuple[np.ndarray, np.ndarray]] = None,
    blink_seed: int = 161,
    stance: str = "seated",
    torso_scale: float = 1.0,
) -> dict:
    """Export a seated/standing-idle (3-bone or 5-bone with blinks) or static Selective Hybrid bundle."""
    out_dir.mkdir(parents=True, exist_ok=True)
    d = np.load(body_dir / "body_mesh.npz")
    v_m, n_m = _bake_to_scaffold_metres(d["body_V"], d["body_N"], transform_json)
    v_m = v_m.astype(np.float32)
    n_m = n_m.astype(np.float32)
    F = d["body_F"].astype(np.uint32)
    UV = d["body_UV"].astype(np.float32)
    tex_bytes = (body_dir / "body_albedo.png").read_bytes()

    if (not static_only) and (eye_centers is not None):
        h_est = max(float(v_m[:, 1].max() - v_m[:, 1].min()), 1e-4)
        eye_scale = float(np.clip(h_est / 1.32, 1.0, 1.35))
        v_m, n_m, UV, F = subdivide_mesh_near_points(
            v_m, n_m, UV, F, eye_centers, radii=(0.022 * eye_scale, 0.017 * eye_scale)
        )

    layout = compute_seated_rig_layout(
        v_m,
        eye_centers=None if static_only else eye_centers,
        stance=stance,
    )
    pos = layout["positions"]
    n_joints = len(layout["joint_names"])

    parts: List[bytes] = []
    buffer_views: List[dict] = []
    accessors: List[dict] = []
    offset = 0

    def add_view(data: bytes, target: Optional[int] = None) -> int:
        nonlocal offset
        pad = (4 - (len(data) % 4)) % 4
        idx = len(buffer_views)
        bv = {"buffer": 0, "byteOffset": offset, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        buffer_views.append(bv)
        parts.append(data + b"\x00" * pad)
        offset += len(data) + pad
        return idx

    def add_acc(arr: np.ndarray, comp_type: int, acc_type: str, target=None, with_minmax: bool = False) -> int:
        bv_i = add_view(np.ascontiguousarray(arr).tobytes(), target=target)
        ac: dict = {"bufferView": bv_i, "componentType": comp_type, "count": int(arr.shape[0]), "type": acc_type}
        if with_minmax:
            ac["min"] = [float(arr.min())] if arr.ndim == 1 else [float(x) for x in arr.min(axis=0)]
            ac["max"] = [float(arr.max())] if arr.ndim == 1 else [float(x) for x in arr.max(axis=0)]
        idx = len(accessors)
        accessors.append(ac)
        return idx

    acc_pos = add_acc(v_m, 5126, "VEC3", target=34962, with_minmax=True)
    acc_nrm = add_acc(n_m, 5126, "VEC3", target=34962)
    acc_uv = add_acc(UV, 5126, "VEC2", target=34962)
    acc_idx = add_acc(F.reshape(-1), 5125, "SCALAR", target=34963)
    bv_img = add_view(tex_bytes, target=None)

    attrs: Dict[str, int] = {"POSITION": acc_pos, "NORMAL": acc_nrm, "TEXCOORD_0": acc_uv}
    skins: List[dict] = []
    animations: List[dict] = []
    clip_names: List[str] = []

    if static_only:
        nodes = [{"name": "selective_hybrid_body", "mesh": 0}]
        scene_nodes = [0]
    else:
        j_u16, w_f32 = compute_seated_weights(v_m, layout, apply_eyelids=True)
        attrs["JOINTS_0"] = add_acc(j_u16, 5123, "VEC4", target=34962)
        attrs["WEIGHTS_0"] = add_acc(w_f32, 5126, "VEC4", target=34962)

        # Column-major inverse bind matrices (pure translation -pos[k])
        ibms = []
        for k in range(n_joints):
            M = np.eye(4, dtype=np.float32)
            M[:3, 3] = -pos[k].astype(np.float32)
            ibms.append(M.T)
        acc_ibm = add_acc(np.stack(ibms, axis=0), 5126, "MAT4")

        mesh_node_idx = n_joints
        head_children = [3, 4] if n_joints == 5 else []
        nodes = [
            {"name": "Root", "translation": [float(x) for x in pos[0]], "children": [1, mesh_node_idx]},
            {"name": "Torso", "translation": [float(x) for x in (pos[1] - pos[0])], "children": [2]},
            {"name": "Head", "translation": [float(x) for x in (pos[2] - pos[1])]},
        ]
        if head_children:
            nodes[2]["children"] = head_children
            nodes.append({"name": "Eyelid_R", "translation": [float(x) for x in (pos[3] - pos[2])]})
            nodes.append({"name": "Eyelid_L", "translation": [float(x) for x in (pos[4] - pos[2])]})
        nodes.append({"name": "selective_hybrid_body", "mesh": 0, "skin": 0})

        scene_nodes = [0]
        skins = [{
            "name": "SeatedIdle",
            "joints": list(range(n_joints)),
            "inverseBindMatrices": acc_ibm,
            "skeleton": 0,
        }]

        for clip in build_seated_idle_clips(layout, blink_seed=blink_seed, torso_scale=torso_scale):
            samplers, channels = [], []
            for ch in clip["channels"]:
                t_acc = add_acc(ch["times"].astype(np.float32), 5126, "SCALAR", with_minmax=True)
                v = ch["values"].astype(np.float32)
                v_type = "VEC4" if ch["path"] == "rotation" else "VEC3"
                v_acc = add_acc(v, 5126, v_type)
                s_idx = len(samplers)
                samplers.append({"input": t_acc, "output": v_acc, "interpolation": "LINEAR"})
                channels.append({"sampler": s_idx, "target": {"node": int(ch["node"]), "path": ch["path"]}})
            animations.append({"name": clip["name"], "samplers": samplers, "channels": channels})
            clip_names.append(clip["name"])

    bin_blob = b"".join(parts)
    gltf: dict = {
        "asset": {"version": "2.0", "generator": "asset-studio-seated-hybrid"},
        "scene": 0,
        "scenes": [{"name": "Scene", "nodes": scene_nodes}],
        "nodes": nodes,
        "meshes": [{
            "name": "selective_hybrid_body",
            "primitives": [{"attributes": attrs, "indices": acc_idx, "material": 0}],
        }],
        "materials": [{
            "name": "body_albedo",
            "pbrMetallicRoughness": {
                "baseColorTexture": {"index": 0},
                "metallicFactor": 0.0,
                "roughnessFactor": 0.88,
            },
            "doubleSided": True,
        }],
        "textures": [{"sampler": 0, "source": 0}],
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 33071, "wrapT": 33071}],
        "images": [{"bufferView": bv_img, "mimeType": "image/png"}],
        "accessors": accessors,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(bin_blob)}],
    }
    if skins:
        gltf["skins"] = skins
    if animations:
        gltf["animations"] = animations

    jbytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    jbytes += b" " * ((4 - len(jbytes) % 4) % 4)
    bpad = b"\x00" * ((4 - len(bin_blob) % 4) % 4)
    bin_chunk = bin_blob + bpad
    total_len = 12 + 8 + len(jbytes) + 8 + len(bin_chunk)
    glb = (
        struct.pack("<4sII", b"glTF", 2, total_len)
        + struct.pack("<I4s", len(jbytes), b"JSON") + jbytes
        + struct.pack("<I4s", len(bin_chunk), b"BIN\x00") + bin_chunk
    )
    core_name = f"{stem}_core.glb"
    (out_dir / core_name).write_bytes(glb)

    # Export RGBA8 atlas + seated-idle (or static) .bbbin accent cards
    tmp_bb = out_dir / "_bb_tmp"
    bb_meta = export_atlas(accent_npz, tmp_bb, scaffold_glb=None, transform_json=transform_json, save_f16=False)
    raw_bin = (tmp_bb / "billboards.bbbin").read_bytes()
    header = struct.unpack_from("<4s7I", raw_bin, 0)
    _magic, _ver, n_bb, tile_px, aw, ah, _flags, jlen = header
    from .export_atlas import BBBIN_DTYPE
    recs = np.frombuffer(raw_bin, dtype=BBBIN_DTYPE, count=n_bb, offset=32 + jlen)
    xyz_m = recs["xyz"].astype(np.float64)
    tu_m = recs["tu"].astype(np.float64)
    tv_m = recs["tv"].astype(np.float64)
    tile_xy = recs["tile_xy"].copy()

    body_bin_name = f"{stem}.bbbin"
    atlas_name = f"{stem}_atlas.png"
    if static_only:
        write_billboard_bin(
            out_dir / body_bin_name,
            xyz_m.astype(np.float32),
            tu_m.astype(np.float32),
            tv_m.astype(np.float32),
            tile_xy,
            tile_px=tile_px,
            atlas_wh=(aw, ah),
        )
    else:
        # Accent cards live on hair/beard/fur, never on eyelids, so keep them on Root/Torso/Head.
        bb_j, bb_w = compute_seated_weights(xyz_m, layout, apply_eyelids=False)
        write_billboard_bin(
            out_dir / body_bin_name,
            xyz_m.astype(np.float32),
            tu_m.astype(np.float32),
            tv_m.astype(np.float32),
            tile_xy,
            tile_px=tile_px,
            atlas_wh=(aw, ah),
            bones=bb_j,
            weights=bb_w,
            joint_names=layout["joint_names"],
        )
    (tmp_bb / "atlas_rgba8.png").replace(out_dir / atlas_name)
    for leftover in tmp_bb.iterdir():
        leftover.unlink()
    tmp_bb.rmdir()

    skel_tag = "static" if static_only else f"{stance}-idle-{n_joints}"
    manifest = {
        "format": "bbsplat-preview-v1",
        "name": display_name,
        "body": body_bin_name,
        "atlas": atlas_name,
        "tile_px": int(tile_px),
        "grid_wh": list(bb_meta["grid_wh"]),
        "core": core_name,
        "rigged": not static_only,
        "skeleton": skel_tag,
        "joints": 0 if static_only else n_joints,
        "clips": clip_names,
    }
    manifest_name = f"{stem}.bbsplat.json"
    (out_dir / manifest_name).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    return {
        "manifest": str(out_dir / manifest_name),
        "core_glb": str(out_dir / core_name),
        "bytes": len(glb),
        "skeleton": manifest["skeleton"],
        "joints": manifest["joints"],
        "triangles": int(len(F)),
        "clips": clip_names,
        "height_m": round(float(layout["height"]), 4),
        "billboards": {"num_billboards": int(n_bb), "skinned": not static_only},
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Export a seated-idle (3/5-bone) or static Selective Hybrid bundle")
    ap.add_argument("--body-dir", type=Path, required=True)
    ap.add_argument("--accent-npz", type=Path, required=True)
    ap.add_argument("--transform", type=Path, default=None)
    ap.add_argument("--out-dir", type=Path, required=True)
    ap.add_argument("--stem", default="character-seated")
    ap.add_argument("--name", default="Seated Selective Hybrid (3-Bone Idle)")
    ap.add_argument("--static", action="store_true", help="Export unrigged static bundle instead of seated-idle")
    ap.add_argument(
        "--eye-centers",
        default=None,
        help="Optional semicolon-separated 3D eye centers 'xR,yR,zR;xL,yL,zL' (metres) to enable 5-bone procedural eye blinks",
    )
    ap.add_argument("--blink-seed", type=int, default=161, help="Deterministic PRNG seed for irregular blink timing")
    ap.add_argument("--stance", choices=("seated", "standing"), default="seated", help="Pivot ratios for seated vs standing idle")
    ap.add_argument("--torso-scale", type=float, default=1.0, help="Scale torso breathing/sway amplitude (e.g. 0.35 for tray-bearing NPCs)")
    ap.add_argument("--target-height-m", type=float, default=None, help="Optional standing height in metres (defaults to 1.80 m for --stance standing, 0 disables)")
    args = ap.parse_args()

    res = export_seated_selective_hybrid(
        body_dir=args.body_dir,
        accent_npz=args.accent_npz,
        transform_json=args.transform,
        out_dir=args.out_dir,
        stem=args.stem,
        display_name=args.name,
        static_only=args.static,
        eye_centers=parse_eye_centers(args.eye_centers),
        blink_seed=args.blink_seed,
        stance=args.stance,
        torso_scale=args.torso_scale,
    )
    th = args.target_height_m
    if th is None and args.stance == "standing":
        th = 1.80
    if th and th > 0.0:
        from .hybrid_post import scale_hybrid_bundle
        res["height_scale"] = scale_hybrid_bundle(Path(res["manifest"]), target_height_m=float(th))
        res["height_m"] = res["height_scale"]["new_height_m"]
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
