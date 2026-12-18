#!/usr/bin/env python3
"""Standard 3DGS .ply / .npz I/O, coordinate alignment, camera Sim(3) alignment, and budget pruning.

Shared utilities for license-unlocked SOTA splat trials (#11892):
  - Pure-numpy binary_little_endian & ASCII 3DGS .ply reader/writer (zero plyfile dependency).
  - Exact Sim(3) rigid+scale Gaussian transform (means, log_scale, wxyz quats).
  - Auto-orientation check against canonical front portrait (eliminates Y-up/Z-up/yaw guesswork).
  - Umeyama Sim(3) camera-set alignment for multi-view feed-forward models (WorldMirror 2.0).
  - Importance-based budget pruning (opacity * effective area/volume) to compare SOTA models fairly
    at our runtime 16k / 32k primitive budgets as well as native dense output.
"""
import math
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation as Rot

C0 = 0.28209479177387814

_PLY_DTYPE = {
    'char': 'i1', 'int8': 'i1',
    'uchar': 'u1', 'uint8': 'u1',
    'short': '<i2', 'int16': '<i2',
    'ushort': '<u2', 'uint16': '<u2',
    'int': '<i4', 'int32': '<i4',
    'uint': '<u4', 'uint32': '<u4',
    'float': '<f4', 'float32': '<f4',
    'double': '<f8', 'float64': '<f8',
}


def read_3dgs_ply(path):
    """Read a standard Inria/TripoSplat/WorldMirror/Sharp 3DGS .ply into canonical splat.npz dict."""
    raw = Path(path).read_bytes()
    end_marker = b'end_header\n'
    idx = raw.find(end_marker)
    if idx < 0:
        end_marker = b'end_header\r\n'
        idx = raw.find(end_marker)
    if idx < 0:
        raise ValueError(f'malformed PLY header in {path}')

    header = raw[:idx].decode('ascii', errors='replace').splitlines()
    body = raw[idx + len(end_marker):]

    fmt = None
    in_vertex = False
    n_verts = 0
    props = []
    for line in header:
        toks = line.strip().split()
        if not toks:
            continue
        if toks[0] == 'format':
            fmt = toks[1]
        elif toks[0] == 'element':
            in_vertex = (toks[1] == 'vertex')
            if in_vertex:
                n_verts = int(toks[2])
        elif toks[0] == 'property' and in_vertex:
            if toks[1] == 'list':
                raise ValueError(f'unsupported list property in vertex element: {line}')
            props.append((toks[2], toks[1]))

    if n_verts <= 0 or not props:
        raise ValueError(f'no vertex properties found in {path}')

    if fmt == 'binary_little_endian':
        dt = np.dtype([(name, _PLY_DTYPE[ptype]) for name, ptype in props])
        arr = np.frombuffer(body, dtype=dt, count=n_verts)
    elif fmt == 'ascii':
        lines = body.decode('ascii', errors='replace').splitlines()[:n_verts]
        mat = np.loadtxt(lines, dtype=np.float64)
        if mat.ndim == 1:
            mat = mat[None, :]
        arr = {name: mat[:, i] for i, (name, _) in enumerate(props)}
    else:
        raise ValueError(f'unsupported PLY format {fmt!r} in {path}')

    names = {name for name, _ in props}
    get = lambda k: np.asarray(arr[k], dtype=np.float64)

    means = np.stack([get('x'), get('y'), get('z')], axis=-1)

    if {'scale_0', 'scale_1', 'scale_2'} <= names:
        log_scales = np.stack([get('scale_0'), get('scale_1'), get('scale_2')], axis=-1)
    else:
        log_scales = np.full((n_verts, 3), -5.0, dtype=np.float64)

    if {'rot_0', 'rot_1', 'rot_2', 'rot_3'} <= names:
        quats = np.stack([get('rot_0'), get('rot_1'), get('rot_2'), get('rot_3')], axis=-1)
    else:
        quats = np.tile(np.array([1.0, 0.0, 0.0, 0.0]), (n_verts, 1))
    qnorm = np.linalg.norm(quats, axis=1, keepdims=True)
    quats = np.where(qnorm > 1e-12, quats / np.maximum(qnorm, 1e-12), np.array([1.0, 0.0, 0.0, 0.0]))

    if 'opacity' in names:
        op_logit = get('opacity').reshape(-1)
    else:
        op_logit = np.full((n_verts,), 2.0, dtype=np.float64)

    if {'f_dc_0', 'f_dc_1', 'f_dc_2'} <= names:
        fdc = np.stack([get('f_dc_0'), get('f_dc_1'), get('f_dc_2')], axis=-1)
        rgb = np.clip(fdc * C0 + 0.5, 0.0, 1.0)
    elif {'red', 'green', 'blue'} <= names:
        rgb = np.stack([get('red'), get('green'), get('blue')], axis=-1)
        if rgb.max() > 1.5:
            rgb = rgb / 255.0
        rgb = np.clip(rgb, 0.0, 1.0)
    else:
        rgb = np.full((n_verts, 3), 0.5, dtype=np.float64)

    # Drop any non-finite rows cleanly
    finite = (
        np.isfinite(means).all(axis=1)
        & np.isfinite(log_scales).all(axis=1)
        & np.isfinite(quats).all(axis=1)
        & np.isfinite(op_logit)
        & np.isfinite(rgb).all(axis=1)
    )
    if not finite.all():
        means, log_scales, quats, op_logit, rgb = (
            means[finite], log_scales[finite], quats[finite], op_logit[finite], rgb[finite]
        )

    return {
        'means': means.astype(np.float32),
        'scales': np.clip(log_scales, -14.0, 4.0).astype(np.float32),
        'quats': quats.astype(np.float32),
        'opacities': np.clip(op_logit, -20.0, 20.0).astype(np.float32),
        'rgb': rgb.astype(np.float32),
    }


def save_splat_npz(sp, path):
    """Save canonical bake-frame splat.npz (means, scales=log_scale, quats=wxyz, opacities=logit, rgb=0..1)."""
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(
        out,
        means=np.asarray(sp['means'], dtype=np.float32),
        scales=np.asarray(sp['scales'], dtype=np.float32),
        quats=np.asarray(sp['quats'], dtype=np.float32),
        opacities=np.asarray(sp['opacities'], dtype=np.float32),
        rgb=np.clip(np.asarray(sp['rgb'], dtype=np.float32), 0.0, 1.0),
    )
    return out


def filter_splat(sp, mask):
    """Subset all splat arrays by a boolean mask or integer index array."""
    return {
        'means': sp['means'][mask].astype(np.float32),
        'scales': sp['scales'][mask].astype(np.float32),
        'quats': sp['quats'][mask].astype(np.float32),
        'opacities': sp['opacities'][mask].astype(np.float32),
        'rgb': sp['rgb'][mask].astype(np.float32),
    }


def transform_splat(sp, R, scale=1.0, translation=(0.0, 0.0, 0.0)):
    """Apply similarity transform p' = scale * (p @ R.T) + translation to all Gaussians.

    Requires proper rotation matrix R (det(R) = +1) so Gaussian orientations stay right-handed.
    """
    Rm = np.asarray(R, dtype=np.float64)
    det = float(np.linalg.det(Rm))
    if abs(det - 1.0) > 1e-3:
        raise ValueError(f'transform_splat requires proper rotation det=+1, got det={det:.4f}')
    s = float(scale)
    t = np.asarray(translation, dtype=np.float64)

    means = s * (sp['means'].astype(np.float64) @ Rm.T) + t[None, :]
    log_scales = sp['scales'].astype(np.float64) + math.log(max(s, 1e-12))

    q_xyzw = sp['quats'].astype(np.float64)[:, [1, 2, 3, 0]]
    q_rot = (Rot.from_matrix(Rm) * Rot.from_quat(q_xyzw)).as_quat()
    quats_wxyz = q_rot[:, [3, 0, 1, 2]]
    quats_wxyz /= np.maximum(np.linalg.norm(quats_wxyz, axis=1, keepdims=True), 1e-12)

    return {
        'means': means.astype(np.float32),
        'scales': log_scales.astype(np.float32),
        'quats': quats_wxyz.astype(np.float32),
        'opacities': sp['opacities'].astype(np.float32).copy(),
        'rgb': sp['rgb'].astype(np.float32).copy(),
    }


def normalize_unit_height(sp, target_height=1.0, target_center=(0.0, 0.0, 0.0), op_thresh=0.05):
    """Center and scale a Y-up splat to target_height using opaque foreground percentiles (1%..99%)."""
    alpha = 1.0 / (1.0 + np.exp(-np.clip(sp['opacities'].astype(np.float64), -20, 20)))
    pts = sp['means'][alpha > op_thresh]
    if len(pts) < 16:
        pts = sp['means']
    lo = np.percentile(pts, 1.0, axis=0)
    hi = np.percentile(pts, 99.0, axis=0)
    H = max(float(hi[1] - lo[1]), 1e-4)
    s = float(target_height) / H
    ctr = 0.5 * (lo + hi)
    tc = np.asarray(target_center, dtype=np.float64)
    t = tc - s * ctr
    return transform_splat(sp, np.eye(3), scale=s, translation=t)


def umeyama_sim3(src_pts, dst_pts, with_scale=True):
    """Solve dst ≈ scale * (src @ R.T) + t with proper rotation det(R)=+1 (Umeyama 1991)."""
    X = np.asarray(src_pts, dtype=np.float64)
    Y = np.asarray(dst_pts, dtype=np.float64)
    if len(X) < 3:
        raise ValueError(f'need at least 3 correspondences for Sim(3), got {len(X)}')
    mu_x = X.mean(axis=0)
    mu_y = Y.mean(axis=0)
    Xc = X - mu_x
    Yc = Y - mu_y
    cov = (Yc.T @ Xc) / len(X)
    U, D, Vt = np.linalg.svd(cov)
    S = np.eye(3)
    if np.linalg.det(U) * np.linalg.det(Vt) < 0:
        S[2, 2] = -1.0
    R = U @ S @ Vt
    if with_scale:
        var_x = float(np.mean(np.sum(Xc ** 2, axis=1)))
        scale = float(np.trace(np.diag(D) @ S)) / max(var_x, 1e-12)
    else:
        scale = 1.0
    t = mu_y - scale * (R @ mu_x)
    return R, scale, t


def align_by_camera_centers(sp, pred_c2w, gt_c2w):
    """Align a multi-view splat from predicted camera world frame to GT bake world frame via Sim(3).

    Uses both camera centers and camera forward/up anchor points so even planar camera rings
    cannot mirror-flip along the ring normal.
    """
    pred = np.asarray(pred_c2w, dtype=np.float64)
    gt = np.asarray(gt_c2w, dtype=np.float64)
    # Build 3 points per camera (center, center + 0.1*up, center + 0.1*fwd) to prevent planar degeneracy
    p_c = pred[:, :3, 3]
    g_c = gt[:, :3, 3]
    scale_est = max(float(np.linalg.norm(g_c - g_c.mean(0), axis=1).mean()), 1e-3)
    p_scale = max(float(np.linalg.norm(p_c - p_c.mean(0), axis=1).mean()), 1e-3)
    dp = 0.2 * p_scale
    dg = 0.2 * scale_est
    # OpenCV camera axes: col 1 = down (-up), col 2 = forward
    src = np.concatenate([p_c, p_c - dp * pred[:, :3, 1], p_c + dp * pred[:, :3, 2]], axis=0)
    dst = np.concatenate([g_c, g_c - dg * gt[:, :3, 1], g_c + dg * gt[:, :3, 2]], axis=0)
    R, s, t = umeyama_sim3(src, dst, with_scale=True)
    aligned = transform_splat(sp, R, scale=s, translation=t)
    # Measure residual camera-center error in bake units
    pred_mapped = s * (p_c @ R.T) + t[None, :]
    cam_err = float(np.linalg.norm(pred_mapped - g_c, axis=1).mean())
    return aligned, {'scale': float(s), 'cam_center_err': round(cam_err, 5), 'R': R.tolist(), 't': t.tolist()}


def crop_studio_foreground(sp, box_half=0.68, min_opacity=0.03, bg_rgb=None, bg_dist=0.045):
    """Strip studio background Gaussians outside the normalized character bounding box.

    Every character in the bake frame is unit height ([-0.5, +0.5] in Y) centered at origin.
    Multi-view predictors (WorldMirror 2.0, Sharp) emit Gaussians on grey backdrop planes;
    cropping to [-box_half, +box_half]^3 and removing low-opacity haze isolates the character cleanly.
    """
    m = sp['means']
    alpha = 1.0 / (1.0 + np.exp(-np.clip(sp['opacities'].astype(np.float64), -20, 20)))
    keep = (
        (alpha >= min_opacity)
        & (np.abs(m[:, 0]) <= box_half)
        & (np.abs(m[:, 1]) <= box_half)
        & (np.abs(m[:, 2]) <= box_half)
    )
    if bg_rgb is not None:
        # Remove flat backdrop splats lying near the outer shell that match the studio grey color
        bg = np.asarray(bg_rgb, dtype=np.float32)[None, :]
        col_dist = np.linalg.norm(sp['rgb'] - bg, axis=1)
        r_xz = np.hypot(m[:, 0], m[:, 2])
        near_outer = (r_xz > 0.42) | (np.abs(m[:, 1]) > 0.56)
        keep &= ~(near_outer & (col_dist < bg_dist))
    if keep.sum() < 256:
        # Fallback: keep nearest points to origin if box crop was too tight
        d2 = np.sum(m ** 2, axis=1)
        order = np.argsort(d2)[:min(len(m), 32768)]
        return filter_splat(sp, order)
    return filter_splat(sp, keep)


def prune_to_budget(sp, max_gaussians, face_boost=2.5, head_frac=0.18):
    """Prune a dense splat down to max_gaussians by visual contribution (opacity * 2D area proxy).

    Gives Gaussians in the head/face region (top head_frac of Y height) a configurable priority
    multiplier so budget-matched comparisons preserve eyes and facial details rather than spending
    all primitives on broad torso fabric.
    """
    n = len(sp['means'])
    if n <= max_gaussians:
        return sp
    alpha = 1.0 / (1.0 + np.exp(-np.clip(sp['opacities'].astype(np.float64), -20, 20)))
    sig = np.exp(np.clip(sp['scales'].astype(np.float64), -12.0, 2.0))
    sig_sorted = np.sort(sig, axis=1)
    # Visual footprint proxy: opacity * (two largest axes area)^0.65 (balances big coverage + fine detail)
    score = alpha * ((sig_sorted[:, 1] * sig_sorted[:, 2]) ** 0.65)

    if face_boost > 1.0:
        pts = sp['means']
        y_lo, y_hi = np.percentile(pts[:, 1], 1.0), np.percentile(pts[:, 1], 99.0)
        head_cut = y_hi - head_frac * max(float(y_hi - y_lo), 0.1)
        score = np.where(pts[:, 1] >= head_cut, score * face_boost, score)

    idx = np.argpartition(-score, max_gaussians)[:max_gaussians]
    return filter_splat(sp, idx)


def auto_orient_to_front(sp, front_image_path, renderer_cls, size=128, candidate_rotations=None):
    """Pick the upright + yaw proper rotation whose Front (0°) render best matches canonical front_image_path.

    Eliminates coordinate-frame guesswork across external .ply generators (OpenCV Y-down, Blender Z-up,
    OpenGL Y-up, +Z vs -Z vs +X front). Evaluates 8 canonical proper rotations (Y-up & Y-down x 4 yaws,
    plus Z-up x 4 yaws if candidate_rotations is None).
    """
    from PIL import Image
    import sys

    bench_dir = Path(__file__).resolve().parents[1] / 'bench'
    painted_dir = Path(__file__).resolve().parents[1] / 'painted'
    for p in (bench_dir, painted_dir):
        if str(p) not in sys.path:
            sys.path.insert(0, str(p))
    import painted_views as PV  # noqa: E402

    ref_im = Image.open(front_image_path).convert('RGBA').resize((size, size), Image.Resampling.LANCZOS)
    ref_arr = np.asarray(ref_im, dtype=np.float32) / 255.0
    bg = np.array([122 / 255.0, 122 / 255.0, 122 / 255.0], dtype=np.float32)
    ref_a = ref_arr[..., 3]
    ref_rgb = ref_arr[..., :3] * ref_a[..., None] + bg[None, None, :] * (1.0 - ref_a[..., None])

    if candidate_rotations is None:
        # Base upright candidates: (1) already Y-up, (2) OpenCV Y-down -> flip 180° around X,
        # (3) Blender/TripoSplat Z-up -> -90° around X, (4) Z-down -> +90° around X
        bases = [
            ('yup', np.eye(3)),
            ('opencv_ydown', Rot.from_euler('x', 180, degrees=True).as_matrix()),
            ('zup', Rot.from_euler('x', -90, degrees=True).as_matrix()),
            ('zdown', Rot.from_euler('x', 90, degrees=True).as_matrix()),
        ]
        candidate_rotations = []
        for bname, Rb in bases:
            for yaw in (0, 90, 180, 270):
                Ry = Rot.from_euler('y', yaw, degrees=True).as_matrix()
                candidate_rotations.append((f'{bname}_yaw{yaw}', Ry @ Rb))

    # Subsample huge splats to 32k for fast orientation search
    sp_probe = prune_to_budget(sp, 32768, face_boost=1.0)
    best = None
    for name, R in candidate_rotations:
        cand = normalize_unit_height(transform_splat(sp_probe, R))
        vm, K = PV.camera(0, 3, 2.55, 27, [0.0, 0.0, 0.0], size=size)
        ren = renderer_cls(cand, cpu_ok=True)
        rgb, a, _ = ren.render(vm, K, size, size, bg=tuple(bg.tolist()))
        # Silhouette IoU + foreground RGB MSE (robust against mild scale differences)
        m_ref = ref_a > 0.3
        m_pr = a > 0.3
        union = m_ref | m_pr
        iou = float((m_ref & m_pr).sum()) / max(float(union.sum()), 1.0)
        mse = float(np.mean((rgb[union] - ref_rgb[union]) ** 2)) if union.any() else 1.0
        # Also penalize wide-aspect silhouettes when front should be upright
        score = mse - 0.15 * iou
        if best is None or score < best[0]:
            best = (score, name, R, iou, mse)

    _, best_name, best_R, best_iou, best_mse = best
    aligned = normalize_unit_height(transform_splat(sp, best_R))
    return aligned, {'orientation': best_name, 'front_iou': round(best_iou, 4), 'front_mse': round(best_mse, 5)}
