"""Anatomical Face + Ear Landmark Anchoring & Thin-Plate Spline (TPS) UV Warp.

Locks 2D art features (detected via SAM 3.1 text-prompted masks: `eyes`, `eyebrows`,
`nose`, `mouth`, `ears`) directly onto Parahuman's canonical 3D anatomical anchors:

  1. `extract_parahuman_3d_anchors(pos, parts_doc)`:
     Derives 26 canonical 3D head/face/ear anchors directly from Parahuman's fixed
     MPFB2 mesh & sub-parts (`sclera/iris`, `hair.eyebrows`, nose ridge/tip/wings,
     lips/corners, left/right ear helix/lobe/back, crown, chin). Automatically
     tracks all Parahuman morph & head-shape sliders.
  2. `match_sam3_view_anchors(masks_512, crop_box, anchors_3d, cam, img_size)`:
     Maps SAM 3.1 2D masks back to full image coordinates, pairs left/right
     components to the closest projected 3D anchors, and returns exact
     `(mesh_xy, art_xy, labels)` correspondences.
  3. `fit_tps_warp(mesh_xy, art_xy, head_center_xy, img_size)`:
     Fits a regularized Thin-Plate Spline (`scipy.interpolate.RBFInterpolator`)
     with zero-displacement boundary pins outside the head so eyes, brows, nose,
     lips, and ears snap to sub-pixel precision while warping decays smoothly to
     zero on the neck/shoulders — evaluated directly in UV projection coordinates
     (single resample, zero extra blur!).
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw
from scipy.interpolate import RBFInterpolator
from scipy.ndimage import label as cc_label


def extract_parahuman_3d_anchors(pos: np.ndarray, parts_doc: dict[str, Any]) -> dict[str, np.ndarray]:
    """Extract 26 canonical 3D face & ear anchors from a Parahuman mesh + parts JSON."""
    pos64 = pos.astype(np.float64)

    def part_pts(name: str) -> np.ndarray | None:
        for pr in parts_doc.get("part_ranges", []):
            if pr.get("name") == name:
                vs, vc = int(pr["vertStart"]), int(pr["vertCount"])
                if vc > 0:
                    return pos64[vs : vs + vc]
        return None

    iris_l = part_pts("iris.L")
    iris_r = part_pts("iris.R")
    brows = part_pts("hair.eyebrows")
    skin = part_pts("body.skin")
    if skin is None:
        skin = pos64

    head_y = float(parts_doc.get("joints", {}).get("head", [0.0, 1.48, 0.0])[1])
    h_pts = skin[skin[:, 1] > head_y - 0.04]

    eye_l_ctr = iris_l.mean(axis=0) if iris_l is not None else np.array([0.031, head_y + 0.078, 0.14])
    eye_r_ctr = iris_r.mean(axis=0) if iris_r is not None else np.array([-0.031, head_y + 0.078, 0.14])
    eye_y = 0.5 * (eye_l_ctr[1] + eye_r_ctr[1])
    eye_z = 0.5 * (eye_l_ctr[2] + eye_r_ctr[2])

    anchors: dict[str, np.ndarray] = {
        "eye_l_ctr": eye_l_ctr,
        "eye_r_ctr": eye_r_ctr,
    }

    if brows is not None and len(brows) >= 8:
        bl = brows[brows[:, 0] > 0.0]
        br = brows[brows[:, 0] < 0.0]
        if len(bl):
            anchors["brow_l_ctr"] = bl.mean(axis=0)
            anchors["brow_l_in"] = bl[np.argmin(bl[:, 0])]
            anchors["brow_l_out"] = bl[np.argmax(bl[:, 0])]
        if len(br):
            anchors["brow_r_ctr"] = br.mean(axis=0)
            anchors["brow_r_in"] = br[np.argmax(br[:, 0])]
            anchors["brow_r_out"] = br[np.argmin(br[:, 0])]

    # Nose bridge (nasion, between eyes), tip, and nostril alar wings
    nose_zone = h_pts[(np.abs(h_pts[:, 0]) < 0.022) & (h_pts[:, 1] > eye_y - 0.055) & (h_pts[:, 1] < eye_y + 0.005) & (h_pts[:, 2] > eye_z)]
    if len(nose_zone):
        nose_tip = nose_zone[np.argmax(nose_zone[:, 2])]
        anchors["nose_tip"] = nose_tip
        nb_zone = h_pts[
            (np.abs(h_pts[:, 0]) < 0.008)
            & (h_pts[:, 1] > eye_y - 0.006)
            & (h_pts[:, 1] < eye_y + 0.012)
            & (h_pts[:, 2] > eye_z - 0.01)
        ]
        if len(nb_zone):
            # Pick frontmost point near eye_y (nasion / top of nose bridge)
            nose_bridge = nb_zone[np.argmin(np.abs(nb_zone[:, 1] - (eye_y + 0.002)) - 0.25 * nb_zone[:, 2])]
        else:
            nose_bridge = nose_tip + np.array([0.0, 0.036, -0.018])
        anchors["nose_bridge"] = nose_bridge
        anchors["nose_ctr"] = 0.5 * (nose_bridge + nose_tip)
        # Nostril wings stick forward relative to cheeks (within 13mm Z of nose tip)
        nw_zone = h_pts[
            (np.abs(h_pts[:, 0]) < 0.022)
            & (h_pts[:, 1] > nose_tip[1] - 0.012)
            & (h_pts[:, 1] < nose_tip[1] + 0.004)
            & (h_pts[:, 2] > nose_tip[2] - 0.013)
        ]
        if len(nw_zone) >= 4:
            anchors["nose_wing_l"] = nw_zone[np.argmax(nw_zone[:, 0])]
            anchors["nose_wing_r"] = nw_zone[np.argmin(nw_zone[:, 0])]

    # Mouth center & corners + chin + crown
    chin_cand = h_pts[(np.abs(h_pts[:, 0]) < 0.02) & (h_pts[:, 2] > eye_z - 0.04)]
    if len(chin_cand):
        chin_bot = chin_cand[np.argmin(chin_cand[:, 1])]
        anchors["chin_bot"] = chin_bot
        if "nose_tip" in anchors:
            m_zone = h_pts[
                (np.abs(h_pts[:, 0]) < 0.032)
                & (h_pts[:, 1] >= chin_bot[1] + 0.025)
                & (h_pts[:, 1] <= anchors["nose_tip"][1] - 0.018)
                & (h_pts[:, 2] > eye_z - 0.015)
            ]
            if len(m_zone):
                lip_front = m_zone[np.argmax(m_zone[:, 2])]
                mouth_ctr = np.array([0.0, lip_front[1] - 0.004, lip_front[2]], dtype=np.float64)
                anchors["mouth_ctr"] = mouth_ctr
                ml_z = h_pts[(h_pts[:, 0] > 0.016) & (h_pts[:, 0] < 0.030) & (np.abs(h_pts[:, 1] - mouth_ctr[1]) < 0.006) & (h_pts[:, 2] > eye_z - 0.02)]
                mr_z = h_pts[(h_pts[:, 0] < -0.016) & (h_pts[:, 0] > -0.030) & (np.abs(h_pts[:, 1] - mouth_ctr[1]) < 0.006) & (h_pts[:, 2] > eye_z - 0.02)]
                if len(ml_z):
                    anchors["mouth_l"] = ml_z.mean(axis=0)
                if len(mr_z):
                    anchors["mouth_r"] = mr_z.mean(axis=0)

    anchors["crown_top"] = h_pts[np.argmax(h_pts[:, 1])]

    # Left & Right Ears (protruding past maximum skull parietal half-width, excluding temple/occiput)
    skull_band = h_pts[(h_pts[:, 1] > eye_y + 0.025) & (h_pts[:, 1] < eye_y + 0.065)]
    if len(skull_band):
        skull_hw = float(np.max(np.abs(skull_band[:, 0])))
        for side, sgn in (("l", 1.0), ("r", -1.0)):
            ez = h_pts[
                (h_pts[:, 0] * sgn > skull_hw * 1.02)
                & (h_pts[:, 1] > eye_y - 0.065)
                & (h_pts[:, 1] < eye_y + 0.020)
                & (h_pts[:, 2] < eye_z - 0.040)
            ]
            if len(ez) >= 12:
                anchors[f"ear_{side}_ctr"] = ez.mean(axis=0)
                anchors[f"ear_{side}_top"] = ez[np.argmax(ez[:, 1])]
                anchors[f"ear_{side}_bot"] = ez[np.argmin(ez[:, 1])]
                anchors[f"ear_{side}_back"] = ez[np.argmin(ez[:, 2])]

    return anchors


def project_3d_anchors_ortho(
    anchors_3d: dict[str, np.ndarray],
    cam: dict[str, Any],
    img_size: int = 1024,
) -> dict[str, np.ndarray]:
    """Project 3D anchors into full-image pixel coordinates (x, y) for an ortho camera."""
    right = np.asarray(cam["right"], dtype=np.float64)
    up = np.asarray(cam["up"], dtype=np.float64)
    loc = np.asarray(cam["location"], dtype=np.float64)
    ortho = float(cam["ortho_scale"])
    loc_r = float(loc @ right)
    loc_u = float(loc @ up)
    out: dict[str, np.ndarray] = {}
    for name, p in anchors_3d.items():
        u = ((float(p @ right) - loc_r) / ortho + 0.5) * float(img_size)
        v = (0.5 - (float(p @ up) - loc_u) / ortho) * float(img_size)
        out[name] = np.array([u, v], dtype=np.float64)
    return out


def _mask_components(mask_bool: np.ndarray, min_px: int = 20) -> list[np.ndarray]:
    """Return list of boolean masks for each connected component >= min_px."""
    lbl, n = cc_label(mask_bool)
    comps = []
    for k in range(1, n + 1):
        cm = lbl == k
        if int(cm.sum()) >= min_px:
            comps.append(cm)
    comps.sort(key=lambda c: int(c.sum()), reverse=True)
    return comps


def _crop_pt_to_full(x_c: float, y_c: float, crop_box: tuple[int, int, int, int], crop_res: int = 512) -> np.ndarray:
    x0, y0, x1, y1 = crop_box
    fx = x0 + (x_c / float(crop_res)) * float(x1 - x0)
    fy = y0 + (y_c / float(crop_res)) * float(y1 - y0)
    return np.array([fx, fy], dtype=np.float64)


def _comp_stats_full(comp: np.ndarray, crop_box: tuple[int, int, int, int]) -> dict[str, np.ndarray]:
    ch, cw = comp.shape
    ys, xs = np.nonzero(comp)
    cx, cy = float(xs.mean()), float(ys.mean())
    x_min, x_max = float(np.percentile(xs, 3)), float(np.percentile(xs, 97))
    y_min, y_max = float(np.percentile(ys, 3)), float(np.percentile(ys, 97))
    # Find points at top, bottom, left, right extremes
    top_x = float(xs[ys <= y_min + 2].mean())
    bot_x = float(xs[ys >= y_max - 2].mean())
    left_y = float(ys[xs <= x_min + 2].mean())
    right_y = float(ys[xs >= x_max - 2].mean())
    return {
        "ctr": _crop_pt_to_full(cx, cy, crop_box, cw),
        "top": _crop_pt_to_full(top_x, y_min, crop_box, cw),
        "bot": _crop_pt_to_full(bot_x, y_max, crop_box, cw),
        "left": _crop_pt_to_full(x_min, left_y, crop_box, cw),
        "right": _crop_pt_to_full(x_max, right_y, crop_box, cw),
    }


def match_sam3_view_anchors(
    masks_512: dict[str, np.ndarray],
    crop_box: tuple[int, int, int, int],
    anchors_3d: dict[str, np.ndarray],
    cam: dict[str, Any],
    yaw_deg: float,
    img_size: int = 1024,
    max_match_px: float = 28.0,
) -> tuple[np.ndarray, np.ndarray, list[str]]:
    """Pair SAM 3.1 2D masks with projected 3D Parahuman anchors for a given view.

    Returns:
      mesh_xy: (K, 2) projected 3D Parahuman anchor coords in full 1024px image space
      art_xy:  (K, 2) matched 2D SAM 3.1 art anchor coords in full 1024px image space
      labels:  list of anchor names
    """
    proj = project_3d_anchors_ortho(anchors_3d, cam, img_size=img_size)
    # Normalize yaw to [-180, +180]: +90 = subject facing viewer-left (character's L ear visible!), -90 = facing viewer-right (R ear visible!)
    yaw_s = ((yaw_deg + 180.0) % 360.0) - 180.0
    is_frontish = abs(yaw_s) <= 50.0
    is_side_l = yaw_s > 25.0    # character's LEFT side (+X) clearly visible
    is_side_r = yaw_s < -25.0   # character's RIGHT side (-X) clearly visible

    mesh_pts: list[np.ndarray] = []
    art_pts: list[np.ndarray] = []
    labels: list[str] = []

    def try_add(key: str, art_p: np.ndarray, max_d: float = max_match_px) -> None:
        if key not in proj:
            return
        mp = proj[key]
        if float(np.linalg.norm(art_p - mp)) <= max_d:
            mesh_pts.append(mp)
            art_pts.append(art_p)
            labels.append(key)

    # 1. EYES (match each detected eye component to closest visible eye_l_ctr / eye_r_ctr)
    if "eyes" in masks_512:
        comps = _mask_components(masks_512["eyes"] > 127, min_px=25)[:2]
        used: set[str] = set()
        for c in comps:
            st = _comp_stats_full(c, crop_box)
            cands = [k for k in ("eye_l_ctr", "eye_r_ctr") if k in proj and k not in used]
            if not cands:
                continue
            best = min(cands, key=lambda k: float(np.linalg.norm(st["ctr"] - proj[k])))
            if float(np.linalg.norm(st["ctr"] - proj[best])) <= max_match_px:
                try_add(best, st["ctr"])
                used.add(best)

    # 2. EYEBROWS (centroid + outer tip on front/3-4)
    if "eyebrows" in masks_512:
        comps = _mask_components(masks_512["eyebrows"] > 127, min_px=30)[:2]
        used = set()
        for c in comps:
            st = _comp_stats_full(c, crop_box)
            cands = [k for k in ("brow_l_ctr", "brow_r_ctr") if k in proj and k not in used]
            if not cands:
                continue
            best = min(cands, key=lambda k: float(np.linalg.norm(st["ctr"] - proj[k])))
            if float(np.linalg.norm(st["ctr"] - proj[best])) <= max_match_px:
                try_add(best, st["ctr"])
                used.add(best)
                if is_frontish:
                    side = "l" if best == "brow_l_ctr" else "r"
                    # Match left/right extremes to inner/outer brow points
                    for ext in (st["left"], st["right"]):
                        ek = min((f"brow_{side}_in", f"brow_{side}_out"), key=lambda k: float(np.linalg.norm(ext - proj[k])))
                        if ek not in labels:
                            try_add(ek, ext, max_d=max_match_px * 0.85)

    # 3. NOSE (bridge top + center + tip/wings on front/3-4; silhouette tip on side profile)
    if "nose" in masks_512:
        comps = _mask_components(masks_512["nose"] > 127, min_px=60)
        if comps:
            st = _comp_stats_full(comps[0], crop_box)
            if is_frontish:
                try_add("nose_bridge", st["top"])
                try_add("nose_ctr", st["ctr"])
                try_add("nose_tip", 0.35 * st["ctr"] + 0.65 * st["bot"])
                # Left/right wings on frontish view
                if abs(yaw_s) <= 35.0:
                    if "nose_wing_l" in proj and "nose_wing_r" in proj:
                        if proj["nose_wing_l"][0] > proj["nose_wing_r"][0]:
                            try_add("nose_wing_l", st["right"], max_d=20.0)
                            try_add("nose_wing_r", st["left"], max_d=20.0)
                        else:
                            try_add("nose_wing_l", st["left"], max_d=20.0)
                            try_add("nose_wing_r", st["right"], max_d=20.0)
            else:
                # Side profile: frontmost nose tip is leftmost (yaw>0) or rightmost (yaw<0)
                tip_pt = st["left"] if yaw_s > 0 else st["right"]
                try_add("nose_tip", tip_pt)

    # 4. MOUTH (center + corners on frontish)
    if "mouth" in masks_512:
        comps = _mask_components(masks_512["mouth"] > 127, min_px=25)
        if comps:
            st = _comp_stats_full(comps[0], crop_box)
            try_add("mouth_ctr", st["ctr"])
            if abs(yaw_s) <= 35.0 and "mouth_l" in proj and "mouth_r" in proj:
                if proj["mouth_l"][0] > proj["mouth_r"][0]:
                    try_add("mouth_l", st["right"], max_d=20.0)
                    try_add("mouth_r", st["left"], max_d=20.0)
                else:
                    try_add("mouth_l", st["left"], max_d=20.0)
                    try_add("mouth_r", st["right"], max_d=20.0)

    # 5. EARS (huge win for side & 3/4 alignment: ctr + top helix + bottom lobe + outer back!)
    if "ears" in masks_512:
        comps = _mask_components(masks_512["ears"] > 127, min_px=60)[:2]
        used = set()
        for c in comps:
            st = _comp_stats_full(c, crop_box)
            cands = []
            if (is_side_l or is_frontish) and "ear_l_ctr" in proj and "ear_l_ctr" not in used:
                cands.append("ear_l_ctr")
            if (is_side_r or is_frontish) and "ear_r_ctr" in proj and "ear_r_ctr" not in used:
                cands.append("ear_r_ctr")
            if not cands:
                continue
            best = min(cands, key=lambda k: float(np.linalg.norm(st["ctr"] - proj[k])))
            if float(np.linalg.norm(st["ctr"] - proj[best])) <= max_match_px:
                side = "l" if best == "ear_l_ctr" else "r"
                try_add(f"ear_{side}_ctr", st["ctr"])
                try_add(f"ear_{side}_top", st["top"])
                try_add(f"ear_{side}_bot", st["bot"])
                if not is_frontish and abs(yaw_s) <= 105.0:
                    back_pt = st["right"] if yaw_s > 0 else st["left"]
                    try_add(f"ear_{side}_back", back_pt)
                used.add(best)

    if not mesh_pts:
        return np.zeros((0, 2), dtype=np.float64), np.zeros((0, 2), dtype=np.float64), []
    return np.stack(mesh_pts, axis=0), np.stack(art_pts, axis=0), labels


class TPSLandmarkWarp:
    """Smooth Thin-Plate Spline 2D warp mapping projected 3D mesh pixel coords -> 2D art pixel coords."""

    def __init__(
        self,
        mesh_xy: np.ndarray,
        art_xy: np.ndarray,
        img_size: int = 1024,
        smoothing: float = 8.0,
        pin_radius_px: float = 155.0,
    ) -> None:
        self.img_size = float(img_size)
        self.active = len(mesh_xy) >= 3
        self.before_err_px = 0.0
        self.after_err_px = 0.0
        if not self.active:
            self.rbf = None
            return

        delta = art_xy - mesh_xy
        self.before_err_px = float(np.linalg.norm(delta, axis=1).mean())

        # Add zero-displacement boundary pins around the head + image corners so warp decays smoothly
        # to exact identity on the shoulders, torso, and limbs!
        ctr = mesh_xy.mean(axis=0)
        angles = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False)
        ring = np.stack([ctr[0] + pin_radius_px * np.cos(angles), ctr[1] + pin_radius_px * np.sin(angles)], axis=1)
        corners = np.array([[0.0, 0.0], [img_size, 0.0], [0.0, img_size], [img_size, img_size]], dtype=np.float64)
        pins = np.concatenate([ring, corners], axis=0)

        src_all = np.concatenate([mesh_xy, pins], axis=0)
        d_all = np.concatenate([delta, np.zeros_like(pins)], axis=0)

        self.rbf = RBFInterpolator(src_all, d_all, kernel="thin_plate_spline", smoothing=smoothing)
        pred = self.rbf(mesh_xy)
        self.after_err_px = float(np.linalg.norm(delta - pred, axis=1).mean())

    def warp_uv(self, u: np.ndarray, v: np.ndarray, max_shift_px: float = 18.0) -> tuple[np.ndarray, np.ndarray]:
        """Warp normalized [0..1] mesh projection coords (u, v) -> landmark-locked art coords."""
        if not self.active or self.rbf is None or len(u) == 0:
            return u, v
        pts = np.stack([u * self.img_size, v * self.img_size], axis=1).astype(np.float64)
        d = self.rbf(pts)
        # Safety clamp displacement magnitude
        dlen = np.linalg.norm(d, axis=1, keepdims=True)
        scale = np.minimum(1.0, max_shift_px / np.maximum(dlen, 1e-8))
        d = d * scale
        u_out = np.clip((pts[:, 0] + d[:, 0]) / self.img_size, 0.001, 0.999).astype(np.float32)
        v_out = np.clip((pts[:, 1] + d[:, 1]) / self.img_size, 0.001, 0.999).astype(np.float32)
        return u_out, v_out


def match_sam3_portrait_anchors(
    masks: dict[str, np.ndarray],
    anchors_3d: dict[str, np.ndarray],
    cam: dict[str, Any],
    mesh_img_size: int = 1024,
) -> tuple[np.ndarray, np.ndarray, list[str]]:
    """Topologically pair SAM 3.1 masks from an ARBITRARY front portrait (any crop/zoom/tilt)
    with projected 3D Parahuman front anchors.

    Returns:
      mesh_xy: (K, 2) projected 3D Parahuman coords in `mesh_img_size` space
      art_xy:  (K, 2) detected SAM 3.1 coords in the portrait's native pixel space
      labels:  list of matched anchor names
    """
    proj = project_3d_anchors_ortho(anchors_3d, cam, img_size=mesh_img_size)
    # Determine portrait size from first mask
    first_m = next(iter(masks.values()))
    ph, pw = first_m.shape[:2]
    full_box = (0, 0, pw, ph)

    mesh_pts: list[np.ndarray] = []
    art_pts: list[np.ndarray] = []
    labels: list[str] = []

    def add(key: str, pt: np.ndarray) -> None:
        if key in proj:
            mesh_pts.append(proj[key])
            art_pts.append(pt)
            labels.append(key)

    eye_r_x, eye_l_x = None, None
    eye_mid_y, inter_eye = None, None
    # 1. Eyes (viewer-left = character right eye, viewer-right = character left eye)
    if "eyes" in masks:
        comps = _mask_components(masks["eyes"] > 127, min_px=25)[:2]
        if len(comps) == 2:
            stats = sorted((_comp_stats_full(c, full_box) for c in comps), key=lambda s: s["ctr"][0])
            add("eye_r_ctr", stats[0]["ctr"])
            add("eye_l_ctr", stats[1]["ctr"])
            eye_r_x, eye_l_x = stats[0]["ctr"][0], stats[1]["ctr"][0]
            eye_mid_y = 0.5 * (stats[0]["ctr"][1] + stats[1]["ctr"][1])
            inter_eye = float(np.linalg.norm(stats[1]["ctr"] - stats[0]["ctr"]))

    # 2. Eyebrows
    if "eyebrows" in masks:
        comps = _mask_components(masks["eyebrows"] > 127, min_px=30)[:2]
        if len(comps) == 2:
            stats = sorted((_comp_stats_full(c, full_box) for c in comps), key=lambda s: s["ctr"][0])
            add("brow_r_ctr", stats[0]["ctr"])
            add("brow_r_out", stats[0]["left"])
            add("brow_r_in", stats[0]["right"])
            add("brow_l_ctr", stats[1]["ctr"])
            add("brow_l_in", stats[1]["left"])
            add("brow_l_out", stats[1]["right"])

    # 3. Nose (guard nose_bridge against paint/glasses occluding upper bridge)
    if "nose" in masks:
        comps = _mask_components(masks["nose"] > 127, min_px=60)
        if comps:
            st = _comp_stats_full(comps[0], full_box)
            bridge_ok = True
            if eye_mid_y is not None and inter_eye is not None and inter_eye > 1.0:
                # Upper nose bridge must sit near eye height, not halfway down the nose!
                if (st["top"][1] - eye_mid_y) > 0.25 * inter_eye:
                    bridge_ok = False
            if bridge_ok:
                add("nose_bridge", st["top"])
                add("nose_ctr", st["ctr"])
            add("nose_tip", 0.35 * st["ctr"] + 0.65 * st["bot"])
            add("nose_wing_r", st["left"])
            add("nose_wing_l", st["right"])

    # 4. Mouth
    if "mouth" in masks:
        comps = _mask_components(masks["mouth"] > 127, min_px=25)
        if comps:
            st = _comp_stats_full(comps[0], full_box)
            add("mouth_ctr", st["ctr"])
            add("mouth_r", st["left"])
            add("mouth_l", st["right"])

    # 5. Ears (classify left vs right relative to face horizontal center)
    if "ears" in masks:
        comps = _mask_components(masks["ears"] > 127, min_px=60)[:2]
        face_cx = 0.5 * (eye_r_x + eye_l_x) if (eye_r_x is not None and eye_l_x is not None) else pw * 0.5
        for c in comps:
            st = _comp_stats_full(c, full_box)
            side = "r" if st["ctr"][0] < face_cx else "l"
            if f"ear_{side}_ctr" not in labels:
                add(f"ear_{side}_ctr", st["ctr"])
                add(f"ear_{side}_top", st["top"])
                add(f"ear_{side}_bot", st["bot"])

    if not mesh_pts:
        return np.zeros((0, 2), dtype=np.float64), np.zeros((0, 2), dtype=np.float64), []
    return np.stack(mesh_pts, axis=0), np.stack(art_pts, axis=0), labels


class SimilarityTPSWarp:
    """Global 2D Similarity (scale + rotation + translation) + local residual TPS warp.

    Maps projected 3D Parahuman pixel coords -> arbitrary target portrait pixel coords
    (handles arbitrary zoom, framing offset, head tilt, and local anatomical morph differences).
    """

    def __init__(
        self,
        mesh_xy: np.ndarray,
        art_xy: np.ndarray,
        mesh_img_size: int = 1024,
        art_w: int = 512,
        art_h: int = 512,
        smoothing: float = 12.0,
        pin_radius_px: float = 155.0,
    ) -> None:
        self.mesh_img_size = float(mesh_img_size)
        self.art_w = float(art_w)
        self.art_h = float(art_h)
        self.active = len(mesh_xy) >= 3
        self.scale = 1.0
        self.angle_deg = 0.0
        self.sim_err_px = 0.0
        self.after_err_px = 0.0
        if not self.active:
            self.rbf = None
            return

        # 1. Closed-form 2D Procrustes / Similarity fit: art ≈ scale * (mesh - mu_m) @ R.T + mu_a
        mu_m = mesh_xy.mean(axis=0)
        mu_a = art_xy.mean(axis=0)
        xm = mesh_xy - mu_m
        xa = art_xy - mu_a
        cov = xm.T @ xa
        U, S, Vt = np.linalg.svd(cov)
        R = Vt.T @ U.T
        if np.linalg.det(R) < 0:
            Vt[-1, :] *= -1.0
            R = Vt.T @ U.T
        denom = float((xm ** 2).sum())
        scale = float(np.trace(np.diag(S)) / max(denom, 1e-8))
        # Ensure orientation-preserving trace when det flipped
        scale = float(np.sum((xm @ R.T) * xa) / max(denom, 1e-8))

        self.mu_m = mu_m
        self.mu_a = mu_a
        self.R = R
        self.scale = scale
        self.angle_deg = float(np.rad2deg(np.arctan2(R[1, 0], R[0, 0])))

        pred_sim = self._apply_sim(mesh_xy)
        res = art_xy - pred_sim
        self.sim_err_px = float(np.linalg.norm(res, axis=1).mean())

        # 2. Residual TPS with zero-residual pins around the head so outer skin follows clean similarity
        angles = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False)
        ring = np.stack([mu_m[0] + pin_radius_px * np.cos(angles), mu_m[1] + pin_radius_px * np.sin(angles)], axis=1)
        src_all = np.concatenate([mesh_xy, ring], axis=0)
        res_all = np.concatenate([res, np.zeros_like(ring)], axis=0)
        self.rbf = RBFInterpolator(src_all, res_all, kernel="thin_plate_spline", smoothing=smoothing)

        pred_full = pred_sim + self.rbf(mesh_xy)
        self.after_err_px = float(np.linalg.norm(art_xy - pred_full, axis=1).mean())

    def _apply_sim(self, pts_mesh: np.ndarray) -> np.ndarray:
        return self.scale * ((pts_mesh - self.mu_m) @ self.R.T) + self.mu_a

    def warp_uv_to_art_uv(self, u: np.ndarray, v: np.ndarray, max_residual_px: float = 32.0) -> tuple[np.ndarray, np.ndarray]:
        """Map normalized [0..1] Parahuman camera coords -> normalized [0..1] portrait art coords."""
        pts = np.stack([u * self.mesh_img_size, v * self.mesh_img_size], axis=1).astype(np.float64)
        sim_pts = self._apply_sim(pts)
        if self.rbf is not None:
            d = self.rbf(pts)
            dlen = np.linalg.norm(d, axis=1, keepdims=True)
            d = d * np.minimum(1.0, max_residual_px / np.maximum(dlen, 1e-8))
            art_pts = sim_pts + d
        else:
            art_pts = sim_pts
        u_art = (art_pts[:, 0] / self.art_w).astype(np.float32)
        v_art = (art_pts[:, 1] / self.art_h).astype(np.float32)
        return u_art, v_art


def extract_parahuman_ear_tris(
    pos: np.ndarray,
    faces: np.ndarray,
    parts_doc: dict[str, Any],
) -> np.ndarray:
    """Return boolean (F,) mask of triangles belonging to Parahuman's left & right 3D ears (pinna + concha)."""
    pos64 = pos.astype(np.float64)

    def part_range(name: str) -> dict[str, Any] | None:
        for pr in parts_doc.get("part_ranges", []):
            if pr.get("name") == name:
                return pr
        return None

    skin_pr = part_range("body.skin")
    if skin_pr is None:
        return np.zeros(len(faces), dtype=bool)
    vs, vc = int(skin_pr["vertStart"]), int(skin_pr["vertCount"])
    skin_pts = pos64[vs : vs + vc]

    iris_l_pr = part_range("iris.L")
    iris_r_pr = part_range("iris.R")
    head_y = float(parts_doc.get("joints", {}).get("head", [0.0, 1.48, 0.0])[1])
    eye_l = pos64[int(iris_l_pr["vertStart"]) : int(iris_l_pr["vertStart"]) + int(iris_l_pr["vertCount"])].mean(axis=0) if iris_l_pr else np.array([0.031, head_y + 0.078, 0.14])
    eye_r = pos64[int(iris_r_pr["vertStart"]) : int(iris_r_pr["vertStart"]) + int(iris_r_pr["vertCount"])].mean(axis=0) if iris_r_pr else np.array([-0.031, head_y + 0.078, 0.14])
    eye_y = 0.5 * (eye_l[1] + eye_r[1])
    eye_z = 0.5 * (eye_l[2] + eye_r[2])

    h_pts = skin_pts[skin_pts[:, 1] > head_y - 0.04]
    skull_band = h_pts[(h_pts[:, 1] > eye_y + 0.025) & (h_pts[:, 1] < eye_y + 0.065)]
    if len(skull_band) == 0:
        return np.zeros(len(faces), dtype=bool)
    skull_hw = float(np.max(np.abs(skull_band[:, 0])))

    ear_v = np.zeros(len(pos64), dtype=bool)
    ear_v[vs : vs + vc] = (
        (np.abs(skin_pts[:, 0]) > skull_hw * 0.985)
        & (skin_pts[:, 1] > eye_y - 0.062)
        & (skin_pts[:, 1] < eye_y + 0.012)
        & (skin_pts[:, 2] < eye_z - 0.042)
    )
    return ear_v[faces].all(axis=1)


def load_view_ear_masks(
    masks_dir: Path,
    guide: dict[str, Any],
    bank: dict[str, Any],
    crop_box: tuple[int, int, int, int] = (384, 16, 640, 272),
    img_size: int = 1024,
) -> dict[int, np.ndarray]:
    """Load SAM 3.1 `v{vi:03d}_ears.png` masks mapped into full `img_size x img_size` view coordinates, keyed by frame index."""
    cams_by_frame = {int(c["frame"]): c for c in guide.get("cameras", [])}
    x0, y0, x1, y1 = crop_box
    cw, ch = x1 - x0, y1 - y0
    out: dict[int, np.ndarray] = {}
    for vi, bv in enumerate(bank.get("views", [])):
        fi = int(bv["frame"])
        if fi not in cams_by_frame:
            continue
        mp = masks_dir / f"v{vi:03d}_ears.png"
        if not mp.is_file():
            continue
        m_crop = Image.open(mp).convert("L").resize((cw, ch), Image.Resampling.BILINEAR)
        full = np.zeros((img_size, img_size), dtype=bool)
        full[y0:y1, x0:x1] = np.asarray(m_crop, dtype=np.uint8) > 127
        if np.any(full):
            out[fi] = full
    return out


def load_view_landmark_warps(
    masks_dir: Path,
    pos: np.ndarray,
    parts_doc: dict[str, Any],
    guide: dict[str, Any],
    bank: dict[str, Any],
    crop_box: tuple[int, int, int, int] = (384, 16, 640, 272),
    img_size: int = 1024,
    smoothing: float = 8.0,
) -> tuple[dict[int, TPSLandmarkWarp], dict[str, Any]]:
    """Fit per-view TPSLandmarkWarp objects from a directory of SAM 3.1 masks (`v{vi:03d}_{prompt}.png`).

    Returns `(warps_by_frame, summary_meta)` keyed by guide camera frame index.
    """
    anchors_3d = extract_parahuman_3d_anchors(pos, parts_doc)
    cams_by_frame = {int(c["frame"]): c for c in guide.get("cameras", [])}
    warps_by_frame: dict[int, TPSLandmarkWarp] = {}
    before_errs: list[float] = []
    after_errs: list[float] = []
    anchor_counts: list[int] = []

    for vi, bv in enumerate(bank.get("views", [])):
        fi = int(bv["frame"])
        cam = cams_by_frame.get(fi)
        if cam is None:
            continue
        masks: dict[str, np.ndarray] = {}
        for prompt in ("eyes", "eyebrows", "nose", "mouth", "ears"):
            mp = masks_dir / f"v{vi:03d}_{prompt}.png"
            if mp.is_file():
                masks[prompt] = np.asarray(Image.open(mp).convert("L"), dtype=np.uint8)
        if not masks:
            continue
        yaw = float(cam.get("yaw_deg", 0.0))
        m_xy, a_xy, labels = match_sam3_view_anchors(masks, crop_box, anchors_3d, cam, yaw, img_size=img_size)
        warp = TPSLandmarkWarp(m_xy, a_xy, img_size=img_size, smoothing=smoothing)
        if warp.active:
            warps_by_frame[fi] = warp
            before_errs.append(warp.before_err_px)
            after_errs.append(warp.after_err_px)
            anchor_counts.append(len(labels))

    meta: dict[str, Any] = {
        "views_warped": len(warps_by_frame),
        "avg_anchors": round(float(np.mean(anchor_counts)), 1) if anchor_counts else 0.0,
        "mean_before_px": round(float(np.mean(before_errs)), 2) if before_errs else 0.0,
        "mean_after_px": round(float(np.mean(after_errs)), 2) if after_errs else 0.0,
        "masks_dir": str(masks_dir),
    }
    return warps_by_frame, meta


def _signed_yaw(yaw_deg: float) -> float:
    y = float(yaw_deg) % 360.0
    return y - 360.0 if y > 180.0 else y


def match_sam3_portrait_anchors_yaw(
    masks: dict[str, np.ndarray],
    anchors_3d: dict[str, np.ndarray],
    cam: dict[str, Any],
    portrait_fg: np.ndarray | None = None,
    mesh_img_size: int = 1024,
) -> tuple[np.ndarray, np.ndarray, list[str]]:
    """Pair SAM 3.1 masks from a portrait painted from `cam`'s yaw with projected 3D anchors.

    Yaw > 0 looks at the character's left side (nose toward image left). Near-front cameras use
    the frontal matcher. Otherwise pairs only what a turned head shows unambiguously: eyes and
    brows by left-to-right order (one component = the near one), the nose's top / tip extreme,
    the mouth centre, the largest ear component as the near ear, and, given the portrait's
    foreground, the crown top.
    """
    yaw = _signed_yaw(float(cam.get("yaw_deg", 0.0)))
    if abs(yaw) < 20.0:
        m, a, l = match_sam3_portrait_anchors(masks, anchors_3d, cam, mesh_img_size=mesh_img_size)
    else:
        proj = project_3d_anchors_ortho(anchors_3d, cam, img_size=mesh_img_size)
        first_m = next(iter(masks.values()))
        ph, pw = first_m.shape[:2]
        box = (0, 0, pw, ph)
        near = "l" if yaw > 0 else "r"
        side_on = abs(yaw) >= 60.0
        mp_: list[np.ndarray] = []
        ap_: list[np.ndarray] = []
        l: list[str] = []

        def add(key: str, pt: np.ndarray) -> None:
            if key in proj and key not in l:
                mp_.append(proj[key])
                ap_.append(np.asarray(pt, dtype=np.float64))
                l.append(key)

        for prompt, base, min_px in (("eyes", "eye", 25), ("eyebrows", "brow", 30)):
            if prompt not in masks:
                continue
            comps = _mask_components(masks[prompt] > 127, min_px=min_px)[:2]  # largest first
            if len(comps) == 2 and not side_on:
                # A turn short of profile keeps the frontal left-to-right order.
                stats = sorted((_comp_stats_full(c, box) for c in comps), key=lambda t: t["ctr"][0])
                add(f"{base}_r_ctr", stats[0]["ctr"])
                add(f"{base}_l_ctr", stats[1]["ctr"])
            elif comps:
                # One component, or a profile: the near one is the larger.
                add(f"{base}_{near}_ctr", _comp_stats_full(comps[0], box)["ctr"])
        if "nose" in masks:
            comps = _mask_components(masks["nose"] > 127, min_px=60)
            if comps:
                st = _comp_stats_full(comps[0], box)
                add("nose_bridge", st["top"])
                if side_on:
                    add("nose_tip", st["left"] if yaw > 0 else st["right"])
                else:
                    add("nose_ctr", st["ctr"])
                    add("nose_tip", 0.35 * st["ctr"] + 0.65 * st["bot"])
        if "mouth" in masks:
            comps = _mask_components(masks["mouth"] > 127, min_px=25)
            if comps:
                add("mouth_ctr", _comp_stats_full(comps[0], box)["ctr"])
        if "ears" in masks:
            comps = _mask_components(masks["ears"] > 127, min_px=60)
            if comps:
                st = _comp_stats_full(comps[0], box)
                add(f"ear_{near}_ctr", st["ctr"])
                add(f"ear_{near}_top", st["top"])
                add(f"ear_{near}_bot", st["bot"])
                if side_on:
                    add(f"ear_{near}_back", st["right"] if yaw > 0 else st["left"])
        m = np.stack(mp_, axis=0) if mp_ else np.zeros((0, 2))
        a = np.stack(ap_, axis=0) if ap_ else np.zeros((0, 2))
    if portrait_fg is not None and "crown_top" in anchors_3d and len(l) >= 3:
        ys_fg, xs_fg = np.nonzero(portrait_fg)
        if len(ys_fg):
            # Topmost foreground row near the face's horizontal centre (not a stray shoulder).
            top = int(ys_fg.min())
            row = xs_fg[ys_fg <= top + 2]
            crown = np.array([float(row.mean()), float(top)], dtype=np.float64)
            proj_c = project_3d_anchors_ortho({"crown_top": anchors_3d["crown_top"]}, cam, img_size=mesh_img_size)["crown_top"]
            m = np.concatenate([m, proj_c[None]], axis=0)
            a = np.concatenate([a, crown[None]], axis=0)
            l = list(l) + ["crown_top"]
    return m, a, list(l)


def _fit_portrait_warp(
    mesh_xy: np.ndarray, art_xy: np.ndarray, labels: list[str], art_w: int, art_h: int
) -> tuple[SimilarityTPSWarp, list[str]]:
    """SimilarityTPSWarp with one round of outlier rejection on the similarity residual."""
    warp = SimilarityTPSWarp(mesh_xy, art_xy, mesh_img_size=1024, art_w=art_w, art_h=art_h, smoothing=12.0)
    if not warp.active or len(labels) < 5:
        return warp, labels
    res = np.linalg.norm(art_xy - warp._apply_sim(mesh_xy), axis=1)
    keep = res <= max(3.0 * float(np.median(res)), 0.04 * max(art_w, art_h))
    if keep.all() or keep.sum() < 4:
        return warp, labels
    return (
        SimilarityTPSWarp(mesh_xy[keep], art_xy[keep], mesh_img_size=1024, art_w=art_w, art_h=art_h, smoothing=12.0),
        [lb for lb, k in zip(labels, keep) if k],
    )


def _project_facepaint_view(
    world_pos: np.ndarray,
    world_nrm: np.ndarray,
    valid: np.ndarray,
    anchors_3d: dict[str, np.ndarray],
    head_y: float,
    guide: dict[str, Any],
    guide_dir: Path,
    facepaint_image: Path,
    facepaint_masks_dir: Path,
    yaw_hint: float,
    yaw_search_deg: float,
    srgb_to_linear_fn,
    bilinear_sample_fn,
    mask_prefix: str,
    edge_feather_px: float,
    neck_fade_m: float = 0.045,
) -> dict[str, Any]:
    """Pin one portrait from the guide camera that best explains its landmarks.

    Returns the atlas texels it covers (`flat` indices into valid's nonzeros), their colours,
    alpha and facing toward that camera, plus metadata.
    """
    from scipy.ndimage import binary_erosion, distance_transform_edt, maximum_filter

    wp_img = np.asarray(Image.open(facepaint_image).convert("RGB"), dtype=np.uint8)
    art_h, art_w = wp_img.shape[:2]
    wp_lin = srgb_to_linear_fn(wp_img.astype(np.float32) / 255.0)

    # Estimate flat background from corners for clean alpha feathering
    corners = np.stack([wp_img[0, 0], wp_img[0, -1], wp_img[-1, 0], wp_img[-1, -1]], axis=0).astype(np.float32)
    bg_rgb = np.median(corners, axis=0)
    bg_dist = np.abs(wp_img.astype(np.float32) - bg_rgb[None, None, :]).max(axis=2)
    wp_fg = binary_erosion(bg_dist > 10.0, iterations=3)
    wp_dist = distance_transform_edt(wp_fg)

    masks: dict[str, np.ndarray] = {}
    for prompt in ("eyes", "eyebrows", "nose", "mouth", "ears"):
        candidates = [
            facepaint_masks_dir / f"{mask_prefix}{prompt}.png",
            facepaint_masks_dir / f"wp_sam3_{prompt}.png",
            facepaint_masks_dir / f"{prompt}.png",
        ]
        for mp in candidates:
            if mp.is_file():
                masks[prompt] = np.asarray(Image.open(mp).convert("L"), dtype=np.uint8)
                break
    meta: dict[str, Any] = {"image": str(facepaint_image), "yaw_hint": yaw_hint, "active": False}
    if not masks:
        return {"meta": meta}

    def depth_rel(cam: dict[str, Any]) -> str:
        return cam.get("depth16_file") or cam.get("depth16") or f"depth16/d_{int(cam['frame']):03d}.png"

    # Pick the camera whose projected anchors a similarity explains best (scale-normalised).
    # Only cameras with a depth map can be occlusion-tested (the guide renders one every 15 deg).
    best = None
    for cam in guide["cameras"]:
        if not (guide_dir / depth_rel(cam)).is_file():
            continue
        cy = _signed_yaw(float(cam.get("yaw_deg", 0.0)))
        if abs(cy - yaw_hint) > yaw_search_deg + 1e-6 or float(cam.get("yaw_deg", 0.0)) >= 360.0:
            continue
        fg = wp_fg if abs(yaw_hint) >= 20.0 else None
        m_xy, a_xy, labels = match_sam3_portrait_anchors_yaw(masks, anchors_3d, cam, portrait_fg=fg)
        if len(labels) < 4:
            continue
        warp, kept = _fit_portrait_warp(m_xy, a_xy, labels, art_w, art_h)
        if not warp.active:
            continue
        score = warp.sim_err_px / max(abs(warp.scale), 1e-6)
        if best is None or score < best[0]:
            best = (score, cam, warp, kept)
    if best is None:
        return {"meta": meta}
    _, cam0, warp, labels = best

    d16 = np.asarray(Image.open(guide_dir / depth_rel(cam0)), dtype=np.uint16)
    z_min, z_max = float(guide["z_min"]), float(guide["z_max"])
    z_span = max(z_max - z_min, 1e-4)
    z_map = np.where(d16 > 0, z_min + (d16.astype(np.float32) / 65535.0) * z_span, -1e6)
    z_max3 = maximum_filter(z_map, size=3)

    right = np.asarray(cam0["right"], dtype=np.float32)
    up = np.asarray(cam0["up"], dtype=np.float32)
    v_dir = np.asarray(cam0["v_to_cam"], dtype=np.float32)
    loc = np.asarray(cam0["location"], dtype=np.float32)
    tgt = np.asarray(cam0["target"], dtype=np.float32)
    ortho = float(cam0["ortho_scale"])
    loc_r, loc_u, tgt_v = float(loc @ right), float(loc @ up), float(tgt @ v_dir)

    ys, xs = np.nonzero(valid)
    P, N = world_pos[ys, xs], world_nrm[ys, xs]
    facing = N @ v_dir
    neck_lo = head_y - 0.035 - neck_fade_m
    in_head = (P[:, 1] > neck_lo) & (facing > 0.22)
    idx = np.nonzero(in_head)[0]

    Pk, fk = P[idx], facing[idx]
    u_full = ((Pk @ right) - loc_r) / ortho + 0.5
    v_full = 0.5 - ((Pk @ up) - loc_u) / ortho
    in_b = (u_full >= 0.30) & (u_full <= 0.70) & (v_full >= 0.01) & (v_full <= 0.30)
    idx, Pk, fk, u_full, v_full = idx[in_b], Pk[in_b], fk[in_b], u_full[in_b], v_full[in_b]

    dh, dw = z_map.shape
    dx = np.clip(np.rint(u_full * (dw - 1.0)).astype(np.int32), 0, dw - 1)
    dy = np.clip(np.rint(v_full * (dh - 1.0)).astype(np.int32), 0, dh - 1)
    z_proj = (Pk @ v_dir) - tgt_v
    z_ref = z_map[dy, dx]
    z_nb = z_max3[dy, dx]
    unocc = (z_ref > -1e5) & (z_proj >= z_ref - 0.022) & ((z_nb - z_proj) <= 0.055)
    idx, Pk, fk, u_full, v_full = idx[unocc], Pk[unocc], fk[unocc], u_full[unocc], v_full[unocc]

    u_art, v_art = warp.warp_uv_to_art_uv(u_full, v_full, max_residual_px=32.0)
    in_art = (u_art >= 0.005) & (u_art <= 0.995) & (v_art >= 0.005) & (v_art <= 0.995)
    idx, Pk, fk, u_art, v_art = idx[in_art], Pk[in_art], fk[in_art], u_art[in_art], v_art[in_art]

    ax = np.clip(np.rint(u_art * (art_w - 1.0)).astype(np.int32), 0, art_w - 1)
    ay = np.clip(np.rint(v_art * (art_h - 1.0)).astype(np.int32), 0, art_h - 1)
    ok = wp_fg[ay, ax]
    idx, Pk, fk, u_art, v_art, ax, ay = idx[ok], Pk[ok], fk[ok], u_art[ok], v_art[ok], ax[ok], ay[ok]

    sampled = bilinear_sample_fn(wp_lin, u_art, v_art).astype(np.float32) if len(idx) else np.zeros((0, 3), np.float32)
    w_face = np.clip((fk - 0.25) / 0.35, 0.0, 1.0)
    w_edge = np.clip(wp_dist[ay, ax] / max(edge_feather_px, 1.0), 0.0, 1.0)
    w_edge = w_edge * w_edge * (3.0 - 2.0 * w_edge)
    w_neck = np.clip((Pk[:, 1] - neck_lo) / max(neck_fade_m, 1e-3), 0.0, 1.0)
    w_neck = w_neck * w_neck * (3.0 - 2.0 * w_neck)
    alpha = (w_face * w_edge * w_neck).astype(np.float32)
    meta.update(
        {
            "active": True,
            "camera_yaw": _signed_yaw(float(cam0.get("yaw_deg", 0.0))),
            "anchors": len(labels),
            "labels": labels,
            "scale": round(warp.scale, 3),
            "angle_deg": round(warp.angle_deg, 2),
            "sim_err_px": round(warp.sim_err_px, 2),
            "tps_err_px": round(warp.after_err_px, 2),
            "pixels": int(len(idx)),
        }
    )
    return {"meta": meta, "flat": idx, "sampled": sampled, "alpha": alpha, "facing": fk.astype(np.float32)}


def _masked_blur_rgb(img: np.ndarray, mask: np.ndarray, sigma: float) -> np.ndarray:
    from scipy.ndimage import gaussian_filter

    m = mask.astype(np.float32)
    den = gaussian_filter(m, sigma)
    num = np.stack([gaussian_filter(img[..., c] * m, sigma) for c in range(3)], axis=-1)
    return num / np.maximum(den, 1e-6)[..., None]


def skin_tone_gain(
    base: np.ndarray,
    paint: np.ndarray,
    fit_mask: np.ndarray,
    valid_skin: np.ndarray,
    sigma: float = 24.0,
    hue_tolerance: float = 0.45,
) -> tuple[np.ndarray, np.ndarray]:
    """Per-texel gain that takes the baked skin's low-frequency tone to the painted skin's tone.

    The target is the median blurred colour of the painted skin (`fit_mask`). The bank's skin is
    blurred by `sigma` texels within the skin, so the gain evens out its baked highlights and
    blotches while its fine detail passes through. Returns (gain image, target colour).
    """
    target = np.median(_masked_blur_rgb(paint, fit_mask, 6.0)[fit_mask], axis=0)
    low = _masked_blur_rgb(base, valid_skin, sigma)
    log_gain = np.log(np.maximum(target, 1e-3))[None, None, :] - np.log(np.maximum(low, 1e-3))
    # Trust the correction by how skin-like the texel's hue already is: a brightness difference
    # (all channels shifting together) is corrected, a hue difference (cloth the bank painted
    # onto skin, such as a longer sleeve than the garment) is left alone.
    hue_off = np.linalg.norm(log_gain - log_gain.mean(axis=2, keepdims=True), axis=2)
    trust = np.exp(-((hue_off / hue_tolerance) ** 2))[..., None]
    gain = np.exp(np.clip(trust * log_gain, np.log(0.5), np.log(2.0))).astype(np.float32)
    return gain, target


def composite_facepaint_onto_atlas(
    lin_atlas: np.ndarray,
    world_pos: np.ndarray,
    world_nrm: np.ndarray,
    valid: np.ndarray,
    pos: np.ndarray,
    parts_doc: dict[str, Any],
    guide: dict[str, Any],
    guide_dir: Path,
    facepaint_image: Path | None,
    facepaint_masks_dir: Path | None,
    srgb_to_linear_fn,
    bilinear_sample_fn,
    mask_prefix: str = "",
    edge_feather_px: float = 120.0,
    extra_views: list[tuple[float, Path, Path]] | None = None,
    view_power: float = 20.0,
    yaw_search_deg: float = 20.0,
    neck_fade_m: float = 0.045,
    skin_mask: np.ndarray | None = None,
    body_grade_fade_m: float = 0.0,
    body_grade_floor: float = 0.0,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Pin painted head portraits onto a UV linear albedo atlas via SAM 3.1 + SimilarityTPSWarp.

    `facepaint_image` is a front portrait, pinned from the yaw-0 camera. `extra_views` adds
    portraits painted from other angles, as (yaw_hint, image, masks_dir); yaw > 0 shows the
    character's left side. Each is pinned from the guide camera within `yaw_search_deg` of its
    hint that best fits its landmarks, since a generator's "45 degrees" is approximate. Where
    portraits overlap, each texel blends them by alpha * facing**view_power toward each one's
    camera, so the most head-on portrait wins and hand-offs are soft.

    `edge_feather_px` is how far inside each portrait's own outline (in portrait pixels) it fades
    in. Where the portrait's head is narrower than the mesh's, that outline lands on the temples,
    and a short fade there reads as a hard seam. `neck_fade_m` is how far down the neck (metres
    below the chin line) the paint fades out.

    With `skin_mask` and `body_grade_fade_m` > 0, the baked skin under and around the paint is
    first pulled to the painted skin's tone (skin_tone_gain, keeping its fine detail): fully
    within 0.2 m of the neck joint, fading over `body_grade_fade_m` to `body_grade_floor` further
    down the body, so the painted head sits on a body of the same skin.
    """
    views: list[tuple[float, Path, Path, float]] = []
    if facepaint_image is not None:
        views.append((0.0, facepaint_image, facepaint_masks_dir or facepaint_image.parent, 0.0))
    for yaw_hint, img, mdir in extra_views or []:
        views.append((float(yaw_hint), img, mdir, yaw_search_deg))
    if not views:
        return lin_atlas, {"active": False}

    anchors_3d = extract_parahuman_3d_anchors(pos, parts_doc)
    head_y = float(parts_doc.get("joints", {}).get("head", [0.0, 1.48, 0.0])[1])
    n_valid = int(valid.sum())
    sum_w = np.zeros(n_valid, dtype=np.float64)
    sum_c = np.zeros((n_valid, 3), dtype=np.float64)
    max_a = np.zeros(n_valid, dtype=np.float32)
    metas: list[dict[str, Any]] = []
    for yaw_hint, img, mdir, search in views:
        r = _project_facepaint_view(
            world_pos, world_nrm, valid, anchors_3d, head_y, guide, guide_dir, img, mdir,
            yaw_hint, search, srgb_to_linear_fn, bilinear_sample_fn, mask_prefix, edge_feather_px,
            neck_fade_m=neck_fade_m,
        )
        metas.append(r["meta"])
        if not r["meta"].get("active") or len(r["flat"]) == 0:
            continue
        f, a = r["flat"], r["alpha"].astype(np.float64)
        w = a * np.power(np.clip(r["facing"], 1e-6, 1.0).astype(np.float64), view_power)
        sum_w[f] += w
        sum_c[f] += w[:, None] * r["sampled"]
        max_a[f] = np.maximum(max_a[f], r["alpha"])

    out = lin_atlas.copy()
    hit = (sum_w > 0.0) & (max_a > 0.0)
    ys, xs = np.nonzero(valid)
    ty, tx = ys[hit], xs[hit]
    col = (sum_c[hit] / sum_w[hit, None]).astype(np.float32)
    alpha = max_a[hit][:, None]

    grade_meta: dict[str, Any] | None = None
    if skin_mask is not None and body_grade_fade_m > 0.0 and len(ty):
        paint_img = np.zeros_like(lin_atlas)
        paint_img[ty, tx] = col
        a_img = np.zeros(valid.shape, dtype=np.float32)
        a_img[ty, tx] = alpha[:, 0]
        vskin = valid & skin_mask
        fit = vskin & (a_img > 0.9)
        if int(fit.sum()) >= 200:
            gain, target = skin_tone_gain(lin_atlas, paint_img, fit, vskin)
            sy, sx = np.nonzero(vskin)
            neck = np.asarray(parts_doc.get("joints", {}).get("neck", [0.0, head_y - 0.1, 0.0]), dtype=np.float32)
            d = np.linalg.norm(world_pos[sy, sx] - neck[None, :], axis=1)
            t = np.clip((d - 0.2) / body_grade_fade_m, 0.0, 1.0)
            t = t * t * (3.0 - 2.0 * t)
            strength = ((1.0 - t) + t * body_grade_floor).astype(np.float32)
            # Blend in the log domain so a half-strength gain is a half-way tone, not a tint.
            out[sy, sx] = out[sy, sx] * np.power(gain[sy, sx], strength[:, None])
            grade_meta = {
                "target_lin": [round(float(v), 3) for v in target],
                "fit_texels": int(fit.sum()),
                "fade_m": body_grade_fade_m,
                "floor": body_grade_floor,
            }

    out[ty, tx] = out[ty, tx] * (1.0 - alpha) + col * alpha

    front = metas[0] if facepaint_image is not None else {}
    meta: dict[str, Any] = {
        "active": any(m.get("active") for m in metas),
        "pixels": int(hit.sum()),
        "edge_feather_px": edge_feather_px,
        "view_power": view_power,
        "neck_fade_m": neck_fade_m,
        "body_grade": grade_meta,
        "views": metas,
    }
    for k in ("anchors", "scale", "angle_deg", "sim_err_px", "tps_err_px", "image"):
        if k in front:
            meta[k] = front[k]
    return out, meta


def draw_anchor_debug_tile(
    rgb_full: np.ndarray,
    crop_box: tuple[int, int, int, int],
    mesh_xy: np.ndarray,
    art_xy: np.ndarray,
    title: str,
    tile_size: int = 400,
) -> Image.Image:
    """Draw zoomed head diagnostic showing green=3D Parahuman anchors, magenta=SAM 3.1 art anchors, yellow=warp vectors."""
    x0, y0, x1, y1 = crop_box
    crop = Image.fromarray(rgb_full, mode="RGB").crop(crop_box).resize((tile_size, tile_size), Image.Resampling.LANCZOS)
    draw = ImageDraw.Draw(crop)
    sx = tile_size / float(x1 - x0)
    sy = tile_size / float(y1 - y0)

    for mp, ap in zip(mesh_xy, art_xy):
        mx, my = (mp[0] - x0) * sx, (mp[1] - y0) * sy
        ax, ay = (ap[0] - x0) * sx, (ap[1] - y0) * sy
        draw.line([(mx, my), (ax, ay)], fill=(255, 230, 50), width=2)
        draw.ellipse([mx - 4, my - 4, mx + 4, my + 4], fill=(40, 255, 130), outline=(0, 60, 20))
        draw.ellipse([ax - 3, ay - 3, ax + 3, ay + 3], fill=(255, 60, 190), outline=(60, 0, 40))

    canvas = Image.new("RGB", (tile_size, tile_size + 24), (24, 26, 32))
    ImageDraw.Draw(canvas).text((8, 4), title, fill=(240, 230, 195))
    canvas.paste(crop, (0, 24))
    return canvas
