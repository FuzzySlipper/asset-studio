#!/usr/bin/env python3
"""Stateless validation gate & alignment audit sheet generator for Parahuman wardrobe pieces.

Checks every piece against hard geometric gates (topology, 3D aspect ratio, centerline alignment,
ground seating, clearance/poke-through) against a real MPFB2 reference character and renders a
5-panel visual audit PNG (Front, Side, Back, X-Ray Ghost, and Top-Down Cross-Section Slice).
"""
import argparse
import json
import math
import pathlib
import sys
import numpy as np
from PIL import Image, ImageDraw
from scipy.spatial import cKDTree

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import fit_wardrobe as fw

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "vdtm_math"))
import orbit_guide


def render_mesh_view(
    pos_list: list[tuple[np.ndarray, np.ndarray, np.ndarray, tuple[float, float, float], float]],
    yaw_deg: float,
    pitch_deg: float,
    center: np.ndarray,
    half_h: float,
    res: int = 380,
) -> Image.Image:
    """Render layered meshes: merges all opaque meshes into a single z-sorted pass for true
    inter-mesh occlusion (e.g., face inside open helmet, tunic inside hollow belt), then composites
    translucent X-Ray layers on top."""
    R = fw.rot_x(pitch_deg) @ fw.rot_y(yaw_deg)
    scale = (res * 0.44) / max(half_h, 1e-4)
    L1 = np.array([0.4, 0.6, 0.68], np.float32); L1 /= np.linalg.norm(L1)
    L2 = np.array([-0.5, 0.2, 0.5], np.float32); L2 /= np.linalg.norm(L2)

    def prep_tris(p_arr, n_arr, f_arr, base_rgb):
        P = (p_arr - center) @ R.T
        N = n_arr @ R.T
        v0, v1, v2 = P[f_arr[:, 0]], P[f_arr[:, 1]], P[f_arr[:, 2]]
        fn = np.cross(v1 - v0, v2 - v0)
        keep = fn[:, 2] > 0
        if not np.any(keep):
            return None
        fk = f_arr[keep]; v0, v1, v2 = v0[keep], v1[keep], v2[keep]
        z = (v0[:, 2] + v1[:, 2] + v2[:, 2]) / 3.0
        nv = (N[fk[:, 0]] + N[fk[:, 1]] + N[fk[:, 2]]) / 3.0
        nv /= np.maximum(np.linalg.norm(nv, axis=1, keepdims=True), 1e-6)
        lit = (0.34 + 0.62 * np.clip((nv * L1).sum(1), 0, 1) + 0.20 * np.clip((nv * L2).sum(1), 0, 1))
        col = np.clip(np.outer(lit, np.array(base_rgb, np.float32)) * 255.0, 0, 255).astype(np.uint8)
        sx, sy = P[:, 0] * scale + res * 0.5, -P[:, 1] * scale + res * 0.5
        return z, sx[fk[:, 0]], sy[fk[:, 0]], sx[fk[:, 1]], sy[fk[:, 1]], sx[fk[:, 2]], sy[fk[:, 2]], col

    img = Image.new("RGBA", (res, res), (24, 28, 36, 255))

    # 1) Jointly z-sort all opaque layers together for accurate occlusion
    op_chunks = []
    trans_layers = []
    for item in pos_list:
        if item[4] >= 0.99:
            chunk = prep_tris(*item[:4])
            if chunk is not None:
                op_chunks.append(chunk)
        else:
            trans_layers.append(item)

    if op_chunks:
        z = np.concatenate([c[0] for c in op_chunks])
        x0 = np.concatenate([c[1] for c in op_chunks])
        y0 = np.concatenate([c[2] for c in op_chunks])
        x1 = np.concatenate([c[3] for c in op_chunks])
        y1 = np.concatenate([c[4] for c in op_chunks])
        x2 = np.concatenate([c[5] for c in op_chunks])
        y2 = np.concatenate([c[6] for c in op_chunks])
        col = np.concatenate([c[7] for c in op_chunks], axis=0)
        order = np.argsort(z)
        d = ImageDraw.Draw(img)
        for i in order:
            d.polygon(
                [(float(x0[i]), float(y0[i])), (float(x1[i]), float(y1[i])), (float(x2[i]), float(y2[i]))],
                fill=(int(col[i, 0]), int(col[i, 1]), int(col[i, 2]), 255),
            )

    # 2) Composite translucent layers (e.g. X-Ray overlay) in list order
    for p_arr, n_arr, f_arr, base_rgb, alpha in trans_layers:
        chunk = prep_tris(p_arr, n_arr, f_arr, base_rgb)
        if chunk is None:
            continue
        z, x0, y0, x1, y1, x2, y2, col = chunk
        order = np.argsort(z)
        a_u8 = int(round(alpha * 255))
        layer = Image.new("RGBA", (res, res), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        for i in order:
            d.polygon(
                [(float(x0[i]), float(y0[i])), (float(x1[i]), float(y1[i])), (float(x2[i]), float(y2[i]))],
                fill=(int(col[i, 0]), int(col[i, 1]), int(col[i, 2]), a_u8),
            )
        img = Image.alpha_composite(img, layer)
    return img.convert("RGB")


def render_slice_panel(
    body_pts: np.ndarray,
    piece_pts: np.ndarray,
    body_center_xz: np.ndarray,
    piece_center_xz: np.ndarray,
    title: str,
    res: int = 380,
) -> Image.Image:
    """Top-down 2D XZ cross-section plot comparing leg/body ring (cyan) vs wardrobe piece ring (amber)."""
    img = Image.new("RGB", (res, res), (18, 22, 28))
    d = ImageDraw.Draw(img)
    mid = 0.5 * (body_center_xz + piece_center_xz)
    # Determine span
    all_xz = np.vstack([body_pts[:, [0, 2]], piece_pts[:, [0, 2]]]) if len(body_pts) > 0 else piece_pts[:, [0, 2]]
    span = float(max(np.abs(all_xz - mid).max() * 1.45, 0.09))
    scale = (res * 0.42) / span

    def to_px(x: float, z: float) -> tuple[float, float]:
        return (res * 0.5 + (x - float(mid[0])) * scale, res * 0.5 - (z - float(mid[1])) * scale)

    # Grid rings (every 2 cm)
    for cm in (2, 4, 6, 8, 10):
        r_px = (cm * 0.01) * scale
        cx, cy = res * 0.5, res * 0.5
        d.ellipse([cx - r_px, cy - r_px, cx + r_px, cy + r_px], outline=(38, 46, 58), width=1)
    d.line([(0, res * 0.5), (res, res * 0.5)], fill=(38, 46, 58), width=1)
    d.line([(res * 0.5, 0), (res * 0.5, res)], fill=(38, 46, 58), width=1)

    for p in body_pts:
        px, py = to_px(float(p[0]), float(p[2]))
        d.ellipse([px - 2.5, py - 2.5, px + 2.5, py + 2.5], fill=(56, 189, 248))
    for p in piece_pts:
        px, py = to_px(float(p[0]), float(p[2]))
        d.ellipse([px - 2.0, py - 2.0, px + 2.0, py + 2.0], fill=(245, 158, 11))

    # Crosshairs for body center (cyan) & piece center (amber)
    bcx, bcy = to_px(float(body_center_xz[0]), float(body_center_xz[1]))
    pcx, pcy = to_px(float(piece_center_xz[0]), float(piece_center_xz[1]))
    d.line([(bcx - 8, bcy), (bcx + 8, bcy)], fill=(56, 189, 248), width=2)
    d.line([(bcx, bcy - 8), (bcx, bcy + 8)], fill=(56, 189, 248), width=2)
    d.line([(pcx - 6, pcy - 6), (pcx + 6, pcy + 6)], fill=(245, 158, 11), width=2)
    d.line([(pcx - 6, pcy + 6), (pcx + 6, pcy - 6)], fill=(245, 158, 11), width=2)
    d.line([(bcx, bcy), (pcx, pcy)], fill=(248, 113, 113), width=2)

    off_mm = float(np.linalg.norm(piece_center_xz - body_center_xz) * 1000.0)
    d.text((8, 6), f"{title} | offset={off_mm:.1f}mm", fill=(235, 240, 248))
    d.text((8, res - 18), "cyan=leg/body  amber=piece  rings=2cm  +Z up", fill=(148, 163, 184))
    return img


def validate_piece(wardrobe_dir: pathlib.Path, slot: str, piece_id: str, ref_asset: pathlib.Path, audit_out: pathlib.Path | None) -> dict:
    meta, pm = fw.load_piece(wardrobe_dir, slot, piece_id)
    fit = meta.get("fit", {})
    p_pos = pm["positions"]
    p_faces = pm["indices"].reshape(-1, 3).astype(np.uint32)
    p_uv = pm["uvs"]
    ext = p_pos.max(0) - p_pos.min(0)
    aspect_ratio = float(ext.min() / max(float(ext.max()), 1e-6))
    n_tris = int(len(p_faces))
    uv_finite = bool(np.all(np.isfinite(p_uv)))
    uv_in_range = bool(uv_finite and p_uv.min() >= -0.05 and p_uv.max() <= 1.05)

    gates: list[dict] = []

    def add_gate(name: str, passed: bool, value: str, threshold: str):
        gates.append({"gate": name, "pass": bool(passed), "value": value, "threshold": threshold})

    # Gate 1: Mesh & Topology
    add_gate("tri_budget", n_tris <= 4000, f"{n_tris} tris", "<= 4000 tris")
    add_gate("non_flat_3d", aspect_ratio >= 0.12, f"min/max={aspect_ratio:.3f}", ">= 0.12 (catches flat cards)")
    add_gate("valid_uvs", uv_in_range, f"range=[{float(p_uv.min()):.2f},{float(p_uv.max()):.2f}]", "finite in [0,1]")

    # Load reference asset (prefer pre-wardrobe backup so we test against untouched procedural ref)
    vdtm_dir = ref_asset / "orbit/vdtm"
    src_glb = vdtm_dir / "proxy_pre_wardrobe.glb"
    src_parts = vdtm_dir / "parametric_parts_pre_wardrobe.json"
    if not src_glb.exists() or not src_parts.exists():
        src_glb = vdtm_dir / "proxy.glb"
        src_parts = vdtm_dir / "parametric_parts.json"
    ref_mesh = fw.read_glb_with_skin(src_glb)
    ref_doc = json.loads(src_parts.read_text(encoding="utf-8"))
    ref_pos = ref_mesh["positions"]
    ref_norm = ref_mesh["normals"]
    ref_faces = ref_mesh["indices"]
    by_name = {pr["name"]: pr for pr in ref_doc["part_ranges"]}

    height_m = float(ref_doc.get("height_m", 1.68))
    height_scale = height_m / 1.68
    l_ankle = np.asarray(ref_doc["joints"]["l_ankle"], dtype=np.float32)
    l_knee = np.asarray(ref_doc["joints"]["l_knee"], dtype=np.float32)
    l_shoulder = np.asarray(ref_doc["joints"]["l_shoulder"], dtype=np.float32)

    # Also load un-culled cloth_collider.glb if present for true bare-body clearance checks
    col_glb = vdtm_dir / "cloth_collider.glb"
    col_mesh = orbit_guide.load_glb_full(col_glb) if col_glb.exists() else None

    def get_part(name: str):
        pr = by_name.get(name)
        if not pr:
            return None
        vs, vc = pr["vertStart"], pr["vertCount"]
        ts, tc = pr["triStart"], pr["triCount"]
        return ref_pos[vs : vs + vc], ref_norm[vs : vs + vc], ref_faces[ts : ts + tc] - vs

    skin_p = get_part("body.skin")
    tr_p = get_part("garment.trousers")
    jk_p = get_part("garment.jerkin") or get_part("garment.tunic")

    # Apply sourceSide pre-mirror if configured
    src_pos = p_pos.copy()
    src_faces = p_faces.copy()
    if str(fit.get("sourceSide", "L")).upper() == "R":
        src_pos, src_faces = fw.mirror_x(src_pos, src_faces)

    metrics: dict = {"tris": n_tris, "aspectRatio": round(aspect_ratio, 3), "sourceSide": fit.get("sourceSide", "L")}

    if slot == "boots":
        proc_b = get_part("garment.boots")
        proc_l = proc_b[0][proc_b[0][:, 0] > 0] if proc_b else None
        foot_yaw = fw.measure_foot_yaw(proc_l)
        target_h = float(fit.get("targetHeightM", 0.375)) * height_scale
        tr_l = tr_p[0][tr_p[0][:, 0] > 0.02] if tr_p else None
        bare_l = col_mesh["positions"][col_mesh["positions"][:, 0] > 0.02] if col_mesh is not None else (skin_p[0][skin_p[0][:, 0] > 0.02] if skin_p else None)

        leg_cuff_xz = fw.measure_leg_ring_center(tr_l, target_h - 0.03 * height_scale, target_h + 0.04 * height_scale)
        if leg_cuff_xz is None:
            leg_cuff_xz = fw.measure_leg_ring_center(bare_l, target_h - 0.03 * height_scale, target_h + 0.04 * height_scale)
        leg_ankle_xz = fw.measure_leg_ring_center(bare_l, 0.065 * height_scale, 0.11 * height_scale)

        boot_l_pos, fit_info = fw.fit_left_boot(
            src_pos, fit, height_scale, l_ankle, l_knee, foot_yaw,
            leg_cuff_xz=leg_cuff_xz, leg_ankle_xz=leg_ankle_xz,
        )
        boot_l_norm = fw.recompute_normals(boot_l_pos, src_faces)
        metrics.update(fit_info)

        # Cuff radius vs trouser radius clearance at top rim
        cuff_band = (boot_l_pos[:, 1] >= target_h - 0.05 * height_scale) & (boot_l_pos[:, 1] <= target_h + 0.01 * height_scale)
        boot_cuff_pts = boot_l_pos[cuff_band]
        bc_xz = boot_cuff_pts[:, [0, 2]].mean(0)
        boot_cuff_r = float(np.percentile(np.hypot(boot_cuff_pts[:, 0] - bc_xz[0], boot_cuff_pts[:, 2] - bc_xz[1]), 50))

        leg_band_src = tr_l if tr_l is not None else bare_l
        leg_cuff_pts = leg_band_src[(leg_band_src[:, 1] >= target_h - 0.03 * height_scale) & (leg_band_src[:, 1] <= target_h + 0.04 * height_scale)]
        lc_xz = leg_cuff_pts[:, [0, 2]].mean(0)
        leg_cuff_r = float(np.percentile(np.hypot(leg_cuff_pts[:, 0] - lc_xz[0], leg_cuff_pts[:, 2] - lc_xz[1]), 75))
        cuff_clear_mm = (boot_cuff_r - leg_cuff_r) * 1000.0
        metrics["cuffClearanceMm"] = round(cuff_clear_mm, 2)

        # Un-culled bare skin culling count
        if col_mesh is not None:
            culled_tris = int((((col_mesh["positions"][col_mesh["indices"].reshape(-1, 3), 1].mean(axis=1)) < (target_h - 0.025 * height_scale)).sum()))
            metrics["occludedBodyTrisToCull"] = culled_tris

        add_gate("cuff_centerline", fit_info["cuffOffsetMm"] <= 6.0, f"{fit_info['cuffOffsetMm']:.1f} mm", "<= 6.0 mm")
        add_gate("ankle_centerline", fit_info["ankleOffsetMm"] <= 8.0, f"{fit_info['ankleOffsetMm']:.1f} mm", "<= 8.0 mm")
        add_gate("sole_grounded", abs(fit_info["soleMinYMm"]) <= 3.0, f"{fit_info['soleMinYMm']:.1f} mm", "|Y| <= 3.0 mm")
        add_gate("cuff_clearance", cuff_clear_mm >= -8.0, f"{cuff_clear_mm:+.1f} mm (boot_r={boot_cuff_r*1000:.0f}mm vs leg_r={leg_cuff_r*1000:.0f}mm)", ">= -8 mm (tuckable)")

        if audit_out is not None:
            # Render 5-panel audit sheet!
            tucked_tr = fw.tuck_inside_boots(
                tr_p[0], fit, height_scale,
                np.asarray(fit_info["targetAnkleXZ"], np.float32),
                np.asarray(fit_info["targetCuffXZ"], np.float32),
            ) if tr_p else None
            tucked_tr_n = fw.recompute_normals(tucked_tr, tr_p[2]) if tucked_tr is not None else None
            # Culled skin for normal views, un-culled bare collider for X-ray ghost view
            skin_f_culled, _ = fw.cull_part_faces_below_y(skin_p[0], skin_p[2], target_h - 0.025 * height_scale)
            layers_solid = [(skin_p[0], skin_p[1], skin_f_culled, (0.78, 0.66, 0.56), 1.0)]
            if tucked_tr is not None:
                layers_solid.append((tucked_tr, tucked_tr_n, tr_p[2], (0.38, 0.36, 0.35), 1.0))
            layers_solid.append((boot_l_pos, boot_l_norm, src_faces, (0.78, 0.45, 0.22), 1.0))
            boot_r_pos, boot_r_faces = fw.mirror_x(boot_l_pos, src_faces)
            layers_solid.append((boot_r_pos, fw.recompute_normals(boot_r_pos, boot_r_faces), boot_r_faces, (0.78, 0.45, 0.22), 1.0))

            layers_xray = []
            if col_mesh is not None:
                cf = col_mesh["indices"].reshape(-1, 3)
                layers_xray.append((col_mesh["positions"], col_mesh["normals"], cf, (0.35, 0.78, 0.95), 1.0))
            layers_xray.append((boot_l_pos, boot_l_norm, src_faces, (0.95, 0.62, 0.18), 0.42))

            ctr_l = np.array([float(lc_xz[0]), target_h * 0.58, float(lc_xz[1])], np.float32)
            ctr_both = np.array([0.0, target_h * 0.62, 0.03], np.float32)
            res = 360
            p1 = render_mesh_view(layers_solid, 0, -6, ctr_both, 0.34, res)
            p2 = render_mesh_view(layers_solid, 85, -6, ctr_l, 0.28, res)
            p3 = render_mesh_view(layers_solid, 180, -6, ctr_both, 0.34, res)
            p4 = render_mesh_view(layers_xray, 55, -8, ctr_l, 0.27, res)
            p5 = render_slice_panel(leg_cuff_pts, boot_cuff_pts, lc_xz, bc_xz, f"Cuff Slice (Y={target_h:.2f}m)", res)

            sheet = Image.new("RGB", (res * 5, res + 48), (18, 21, 27))
            d = ImageDraw.Draw(sheet)
            ok_all = all(g["pass"] for g in gates)
            status_str = "PASS" if ok_all else "FAIL"
            hdr_col = (74, 222, 128) if ok_all else (248, 113, 113)
            d.text((10, 6), f"WARDROBE VALIDATE [{status_str}] {slot}/{piece_id} (sourceSide={fit.get('sourceSide','L')}) | tris={n_tris} | cuff_off={fit_info['cuffOffsetMm']:.1f}mm | ankle_off={fit_info['ankleOffsetMm']:.1f}mm | sole_y={fit_info['soleMinYMm']:.1f}mm", fill=hdr_col)
            titles = ["1. Front (Culled Skin)", "2. Left Boot Side", "3. Back (Calf Check)", "4. X-Ray Bare Leg Inside", "5. Cuff Cross-Section"]
            for i, (im, t) in enumerate(zip([p1, p2, p3, p4, p5], titles)):
                sheet.paste(im, (i * res, 48))
                d.text((i * res + 8, 28), t, fill=(210, 220, 232))
            audit_out.parent.mkdir(parents=True, exist_ok=True)
            sheet.save(audit_out)
    elif slot == "bracers":
        l_elbow = np.asarray(ref_doc["joints"]["l_elbow"], dtype=np.float32)
        l_wrist = np.asarray(ref_doc["joints"]["l_wrist"], dtype=np.float32)
        bare_pts = col_mesh["positions"] if col_mesh is not None else (skin_p[0] if skin_p else None)

        fitted_l, binfo = fw.fit_left_bracer(src_pos, fit, height_scale, l_elbow, l_wrist, skin_pts=bare_pts)
        fitted_l_n = fw.recompute_normals(fitted_l, src_faces)
        metrics.update(binfo)

        max_off_mm = max(float(binfo["proxOffsetMm"]), float(binfo["distOffsetMm"]))
        clear_mm = float(binfo["radialClearanceMm"])
        gap_mm = 0.0
        if bare_pts is not None:
            tree = cKDTree(bare_pts)
            dists, _ = tree.query(fitted_l, k=1)
            gap_mm = float(np.percentile(dists, 25) * 1000.0)
        metrics["bodyClearanceP25Mm"] = round(gap_mm, 2)

        add_gate("forearm_centerline", max_off_mm <= 6.0, f"prox={binfo['proxOffsetMm']:.1f}mm dist={binfo['distOffsetMm']:.1f}mm", "<= 6.0 mm")
        add_gate("radial_clearance", clear_mm >= 2.0, f"{clear_mm:+.1f} mm over bare forearm", ">= +2.0 mm (no poke-through)")
        add_gate("seated_not_floating", gap_mm <= 30.0, f"p25_gap={gap_mm:.1f} mm", "<= 30.0 mm")

        if audit_out is not None:
            layers_solid = [(skin_p[0], skin_p[1], skin_p[2], (0.78, 0.66, 0.56), 1.0)]
            if jk_p is not None:
                layers_solid.append((jk_p[0], jk_p[1], jk_p[2], (0.34, 0.48, 0.36), 1.0))
            layers_solid.append((fitted_l, fitted_l_n, src_faces, (0.62, 0.46, 0.32), 1.0))
            fr_p, fr_f = fw.mirror_x(fitted_l, src_faces)
            layers_solid.append((fr_p, fw.recompute_normals(fr_p, fr_f), fr_f, (0.62, 0.46, 0.32), 1.0))

            layers_xray = []
            if col_mesh is not None:
                layers_xray.append((col_mesh["positions"], col_mesh["normals"], col_mesh["indices"].reshape(-1, 3), (0.35, 0.78, 0.95), 1.0))
            layers_xray.append((fitted_l, fitted_l_n, src_faces, (0.95, 0.62, 0.18), 0.45))

            f_ctr = np.asarray(binfo["forearmCenter"], dtype=np.float32)
            ex = np.asarray(binfo["frameX"], dtype=np.float32)
            ey = np.asarray(binfo["frameY"], dtype=np.float32)
            ez = np.asarray(binfo["frameZ"], dtype=np.float32)

            # Project mid-forearm skin & bracer points into forearm's orthogonal cross-section plane (ex, ez)
            rel_br = fitted_l - f_ctr
            bm_mid = np.abs(rel_br @ ey) < 0.045 * height_scale
            br_2d = np.column_stack([rel_br[bm_mid] @ ex, np.zeros(int(bm_mid.sum())), rel_br[bm_mid] @ ez])

            rel_sk = bare_pts - f_ctr
            sk_y = rel_sk @ ey
            sk_r = np.hypot(rel_sk @ ex, rel_sk @ ez)
            sm_mid = (np.abs(sk_y) < 0.045 * height_scale) & (sk_r < 0.085)
            sk_2d = np.column_stack([rel_sk[sm_mid] @ ex, np.zeros(int(sm_mid.sum())), rel_sk[sm_mid] @ ez])
            sk_c2 = sk_2d[:, [0, 2]].mean(0) if len(sk_2d) else np.zeros(2)
            br_c2 = br_2d[:, [0, 2]].mean(0) if len(br_2d) else np.zeros(2)

            res = 360
            p1 = render_mesh_view(layers_solid, 0, -6, np.array([0.0, float(f_ctr[1]) + 0.05, 0.0], np.float32), 0.42, res)
            p2 = render_mesh_view(layers_solid, 55, -10, f_ctr, 0.19, res)
            p3 = render_mesh_view(layers_solid, 210, -8, f_ctr, 0.19, res)
            p4 = render_mesh_view(layers_xray, 55, -10, f_ctr, 0.19, res)
            p5 = render_slice_panel(sk_2d, br_2d, sk_c2, br_c2, "Forearm Cross-Section", res)

            sheet = Image.new("RGB", (res * 5, res + 48), (18, 21, 27))
            d = ImageDraw.Draw(sheet)
            ok_all = all(g["pass"] for g in gates)
            status_str = "PASS" if ok_all else "FAIL"
            hdr_col = (74, 222, 128) if ok_all else (248, 113, 113)
            d.text((10, 6), f"WARDROBE VALIDATE [{status_str}] {slot}/{piece_id} | tris={n_tris} | axis_off={max_off_mm:.1f}mm | clear={clear_mm:+.1f}mm | p25_gap={gap_mm:.1f}mm", fill=hdr_col)
            titles = ["1. Front Both Arms", "2. Left Outer Plates", "3. Left Inner Buckles", "4. X-Ray Bare Forearm", "5. Forearm Cross-Section"]
            for i, (im, t) in enumerate(zip([p1, p2, p3, p4, p5], titles)):
                sheet.paste(im, (i * res, 48))
                d.text((i * res + 8, 28), t, fill=(210, 220, 232))
            audit_out.parent.mkdir(parents=True, exist_ok=True)
            sheet.save(audit_out)
    else:
        # Pauldrons / Belt / Helmet
        if slot == "helmet":
            head_j = np.asarray(ref_doc["joints"].get("head", [0.0, height_m * 0.89, 0.0]), np.float32)
            tmin = head_j + np.array([-0.105, -0.038, -0.115], np.float32) * height_scale
            tmax = head_j + np.array([+0.105, +0.188, +0.115], np.float32) * height_scale
        else:
            ref_part_name = {
                "pauldrons": "armor.pauldron.L",
                "belt": "garment.belt",
            }.get(slot, "armor.pauldron.L")
            rp = get_part(ref_part_name)
            if rp is not None:
                tmin, tmax = rp[0].min(0), rp[0].max(0)
            else:
                tmin = l_shoulder + np.array([-0.095, -0.04, -0.095], np.float32) * height_scale
                tmax = l_shoulder + np.array([+0.105, +0.085, +0.095], np.float32) * height_scale

        fitted_l = fw.fit_to_target_bounds(src_pos, fit, tmin, tmax, height_scale)
        fitted_l_n = fw.recompute_normals(fitted_l, src_faces)
        t_ctr = 0.5 * (tmin + tmax)
        f_ctr = 0.5 * (fitted_l.min(0) + fitted_l.max(0))
        ctr_off_mm = float(np.linalg.norm(f_ctr - t_ctr) * 1000.0)

        # Clearance vs un-culled body collider (or worn jerkin/tunic for belts, which sit over top garments)
        gap_mm = 0.0
        clearance_ref = jk_p[0] if (slot == "belt" and jk_p is not None) else (col_mesh["positions"] if col_mesh is not None else None)
        if clearance_ref is not None:
            tree = cKDTree(clearance_ref)
            dists, _ = tree.query(fitted_l, k=1)
            gap_mm = float(np.percentile(dists, 25) * 1000.0)
        metrics["centroidOffsetMm"] = round(ctr_off_mm, 2)
        metrics["bodyClearanceP25Mm"] = round(gap_mm, 2)

        add_gate("target_alignment", ctr_off_mm <= 15.0, f"{ctr_off_mm:.1f} mm", "<= 15.0 mm")
        add_gate("seated_not_floating", gap_mm <= 35.0, f"p25_gap={gap_mm:.1f} mm", "<= 35.0 mm")

        if audit_out is not None:
            layers_solid = [(skin_p[0], skin_p[1], skin_p[2], (0.78, 0.66, 0.56), 1.0)]
            if jk_p is not None:
                layers_solid.append((jk_p[0], jk_p[1], jk_p[2], (0.34, 0.48, 0.36), 1.0))
            layers_solid.append((fitted_l, fitted_l_n, src_faces, (0.42, 0.65, 0.88), 1.0))
            if meta.get("mirror", slot in ("pauldrons", "bracers")):
                fr_p, fr_f = fw.mirror_x(fitted_l, src_faces)
                layers_solid.append((fr_p, fw.recompute_normals(fr_p, fr_f), fr_f, (0.42, 0.65, 0.88), 1.0))

            layers_xray = []
            if col_mesh is not None:
                layers_xray.append((col_mesh["positions"], col_mesh["normals"], col_mesh["indices"].reshape(-1, 3), (0.35, 0.78, 0.95), 1.0))
            layers_xray.append((fitted_l, fitted_l_n, src_faces, (0.95, 0.62, 0.18), 0.45))

            res = 360
            p1 = render_mesh_view(layers_solid, 0, -6, np.array([0.0, float(f_ctr[1]), 0.0], np.float32), 0.32, res)
            p2 = render_mesh_view(layers_solid, 40, -10, f_ctr, 0.22, res)
            p3 = render_mesh_view(layers_solid, 180, -6, np.array([0.0, float(f_ctr[1]), 0.0], np.float32), 0.32, res)
            p4 = render_mesh_view(layers_xray, 40, -10, f_ctr, 0.22, res)
            # Top-down slice around f_ctr Y
            body_src = col_mesh["positions"] if col_mesh is not None else skin_p[0]
            b_near = body_src[(np.abs(body_src[:, 1] - f_ctr[1]) < 0.06) & (np.abs(body_src[:, 0] - f_ctr[0]) < 0.16)]
            p5 = render_slice_panel(b_near, fitted_l, t_ctr[[0, 2]], f_ctr[[0, 2]], f"Top-Down Slice (Y={f_ctr[1]:.2f}m)", res)

            sheet = Image.new("RGB", (res * 5, res + 48), (18, 21, 27))
            d = ImageDraw.Draw(sheet)
            ok_all = all(g["pass"] for g in gates)
            status_str = "PASS" if ok_all else "FAIL"
            hdr_col = (74, 222, 128) if ok_all else (248, 113, 113)
            d.text((10, 6), f"WARDROBE VALIDATE [{status_str}] {slot}/{piece_id} | tris={n_tris} | ctr_off={ctr_off_mm:.1f}mm | p25_gap={gap_mm:.1f}mm", fill=hdr_col)
            titles = ["1. Front", "2. 3/4 Closeup", "3. Back", "4. X-Ray Bare Body", "5. Top-Down Slice"]
            for i, (im, t) in enumerate(zip([p1, p2, p3, p4, p5], titles)):
                sheet.paste(im, (i * res, 48))
                d.text((i * res + 8, 28), t, fill=(210, 220, 232))
            audit_out.parent.mkdir(parents=True, exist_ok=True)
            sheet.save(audit_out)

    passed = all(g["pass"] for g in gates)
    return {
        "ok": passed,
        "slot": slot,
        "id": piece_id,
        "gates": gates,
        "metrics": metrics,
        "auditPng": str(audit_out) if audit_out else "",
    }


def main():
    p = argparse.ArgumentParser(description="Validate wardrobe piece alignment & topology gates")
    p.add_argument("--wardrobe-dir", required=True)
    p.add_argument("--ref-asset", required=True, help="Reference character asset dir containing orbit/vdtm/proxy.glb")
    p.add_argument("--slot", default="")
    p.add_argument("--id", default="")
    p.add_argument("--all", action="store_true")
    p.add_argument("--out", default="", help="Optional output PNG path for single-piece audit")
    args = p.parse_args()

    w_dir = pathlib.Path(args.wardrobe_dir).resolve()
    ref_asset = pathlib.Path(args.ref_asset).resolve()
    audits_dir = w_dir / "audits"

    if args.all:
        idx = json.loads((w_dir / "index.json").read_text(encoding="utf-8"))
        results = []
        for entry in idx.get("pieces", []):
            sl, pid = entry["slot"], entry["id"]
            out_png = audits_dir / f"{sl}_{pid}_audit.png"
            results.append(validate_piece(w_dir, sl, pid, ref_asset, out_png))
        all_ok = all(r["ok"] for r in results)
        print(json.dumps({"ok": all_ok, "count": len(results), "results": results}))
        sys.exit(0 if all_ok else 1)

    if not args.slot or not args.id:
        raise SystemExit("Specify --slot <slot> --id <id> or --all")
    out_png = pathlib.Path(args.out).resolve() if args.out else (audits_dir / f"{args.slot}_{args.id}_audit.png")
    res = validate_piece(w_dir, args.slot, args.id, ref_asset, out_png)
    print(json.dumps(res))
    sys.exit(0 if res["ok"] else 1)


if __name__ == "__main__":
    main()
