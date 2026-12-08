"""Fast, non-blocking visual observability audit sheets for Stages 1, 2, and 4 (< 1s each).

Subcommands:
  proxy-audit    Render 5 close-up crops from `proxy.glb` -> `orbit/guide/proxy_audit.png`
  orbit-audit    Overlay cyan Stage-1 proxy silhouette onto Stage-2 H3 views + magenta matte check
                 -> `orbit/bank/align_cutout_audit.png` (with `face_px` metric)
  closeup-proof  Render 4 zoomed 1:1 close-ups from `vdtm.rvdtm` via `vdtm-bake` -> `orbit/vdtm/closeup_proof.png`
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw
from scipy.ndimage import binary_dilation
from scipy.spatial import cKDTree

from orbit_guide import load_glb_full, make_ortho_camera, rasterize_ortho


def _crop_rel(im: Image.Image, box_norm: tuple[float, float, float, float], out_sz: int) -> Image.Image:
    w, h = im.size
    x0 = max(0, min(w - 1, int(round(box_norm[0] * w))))
    y0 = max(0, min(h - 1, int(round(box_norm[1] * h))))
    x1 = max(x0 + 1, min(w, int(round(box_norm[2] * w))))
    y1 = max(y0 + 1, min(h, int(round(box_norm[3] * h))))
    return im.crop((x0, y0, x1, y1)).resize((out_sz, out_sz), Image.Resampling.LANCZOS)


def run_proxy_audit(asset_dir: Path) -> dict[str, Any]:
    """Render 5 close-up panels from proxy.glb on a contrasting magenta-slate bg to catch culling holes & floating armor."""
    proxy_path = asset_dir / "orbit" / "vdtm" / "proxy.glb"
    parts_path = asset_dir / "orbit" / "vdtm" / "parametric_parts.json"
    out_path = asset_dir / "orbit" / "guide" / "proxy_audit.png"
    out_path.parent.mkdir(parents=True, exist_ok=True)

    mesh = load_glb_full(proxy_path)
    pos, norm, col, idx = mesh["positions"], mesh["normals"], mesh["colors"], mesh["indices"]
    mins, maxs = pos.min(axis=0), pos.max(axis=0)
    center = (mins + maxs) * 0.5
    h_m = float(max(maxs[1] - mins[1], 0.5))
    radius = float(np.linalg.norm(pos - center[None, :], axis=1).max())
    z_min, z_max = -radius - 0.1, radius + 0.1

    joints: dict[str, list[float]] = {}
    part_ranges: list[dict[str, Any]] = []
    if parts_path.is_file():
        parts_doc = json.loads(parts_path.read_text(encoding="utf-8"))
        joints = parts_doc.get("joints", {})
        part_ranges = parts_doc.get("part_ranges", [])

    # Measure posed 3D surface gap (mm) from every armor.* vertex to nearest underlying skin/cloth surface
    armor_gaps: dict[str, dict[str, float]] = {}
    base_chunks: list[np.ndarray] = []
    for r in part_ranges:
        if r.get("vertCount", 0) <= 0:
            continue
        if (r["name"].startswith("body.") or r["name"].startswith("garment.")) and not r["name"].endswith(".cap"):
            base_chunks.append(pos[r["vertStart"] : r["vertStart"] + r["vertCount"]])
            tc = r.get("triCount", 0)
            if tc > 0:
                ts = r["triStart"]
                f = idx[ts : ts + tc]
                v0, v1, v2 = pos[f[:, 0]], pos[f[:, 1]], pos[f[:, 2]]
                base_chunks.append((v0 + v1 + v2) / 3.0)
                base_chunks.append(0.5 * (v0 + v1))
                base_chunks.append(0.5 * (v1 + v2))
                base_chunks.append(0.5 * (v2 + v0))
    if base_chunks:
        base_pts = np.concatenate(base_chunks, axis=0)
        tree = cKDTree(base_pts)
        for r in part_ranges:
            if not r["name"].startswith("armor.") or r.get("vertCount", 0) <= 0:
                continue
            apts = pos[r["vertStart"] : r["vertStart"] + r["vertCount"]]
            dists_mm = tree.query(apts, k=1)[0] * 1000.0
            armor_gaps[r["name"]] = {
                "p10_mm": round(float(np.percentile(dists_mm, 10)), 1),
                "p50_mm": round(float(np.percentile(dists_mm, 50)), 1),
                "p95_mm": round(float(np.percentile(dists_mm, 95)), 1),
                "max_mm": round(float(dists_mm.max()), 1),
            }

    # Measure posed 3D wig-to-skull fit (mm) when a custom wig mesh is mounted
    wig_fit: dict[str, float] | None = None
    wig_r = next((r for r in part_ranges if r["name"] == "wig" and r.get("vertCount", 0) > 0), None)
    skin_r = next((r for r in part_ranges if r["name"] == "body.skin" and r.get("vertCount", 0) > 0), None)
    if wig_r is not None and skin_r is not None:
        neck_y_ref = float(joints.get("neck", [0.0, mins[1] + h_m * 0.82, 0.0])[1])
        s_pts = pos[skin_r["vertStart"] : skin_r["vertStart"] + skin_r["vertCount"]]
        h_pts = s_pts[s_pts[:, 1] > neck_y_ref + 0.03]
        w_pts = pos[wig_r["vertStart"] : wig_r["vertStart"] + wig_r["vertCount"]]
        if len(h_pts) > 20 and len(w_pts) > 20:
            crown_gap = float((w_pts[:, 1].max() - h_pts[:, 1].max()) * 1000.0)
            front_excess = float((w_pts[:, 2].max() - h_pts[:, 2].max()) * 1000.0)
            width_excess = float(((w_pts[:, 0].max() - w_pts[:, 0].min()) - (h_pts[:, 0].max() - h_pts[:, 0].min())) * 1000.0)
            w_dists = cKDTree(h_pts).query(w_pts, k=1)[0] * 1000.0
            wig_fit = {
                "crown_gap_mm": round(crown_gap, 1),
                "front_excess_mm": round(front_excess, 1),
                "width_excess_mm": round(width_excess, 1),
                "p50_mm": round(float(np.percentile(w_dists, 50)), 1),
            }

    def jpt(name: str, fallback: list[float]) -> np.ndarray:
        return np.asarray(joints.get(name, fallback), dtype=np.float64)

    sh_l = jpt("l_shoulder", [0.18, mins[1] + h_m * 0.80, 0.0])
    el_l = jpt("l_elbow", [0.28, mins[1] + h_m * 0.64, 0.0])
    wr_l = jpt("l_wrist", [0.34, mins[1] + h_m * 0.50, 0.0])
    chest = jpt("spine2", [0.0, mins[1] + h_m * 0.72, 0.0])
    head = jpt("head", [0.0, mins[1] + h_m * 0.89, 0.0])
    knee = 0.5 * (jpt("l_knee", [0.10, mins[1] + h_m * 0.27, 0.0]) + jpt("r_knee", [-0.10, mins[1] + h_m * 0.27, 0.0]))
    boots_ctr = np.array([knee[0], mins[1] + h_m * 0.20, knee[2]], dtype=np.float64)
    forearm_ctr = 0.5 * (el_l + wr_l)

    # Distinct magenta-slate background + neon-yellow backface highlight so holes AND inverted winding scream immediately
    bg = (190, 48, 140)
    panels = [
        ("Full Front (yellow=backface)", center, h_m * 1.12, 0.0, 4.0),
        ("Pauldron Front (15 deg)", sh_l + np.array([-0.02, 0.01, 0.0]), 0.42, 15.0, 6.0),
        ("Pauldron Side/Gap (65 deg)", sh_l + np.array([-0.01, 0.01, 0.0]), 0.42, 65.0, 10.0),
        ("Chest Profile (85 deg)", chest, 0.56, 85.0, 2.0),
        ("Arm / Bracer / Hand (15 deg)", forearm_ctr, 0.42, 15.0, 4.0),
        ("Boots / Cuff Winding (15 deg)", boots_ctr, 0.68, 15.0, 6.0),
        ("Head / Hair (12 deg)", head + np.array([0.0, 0.03, 0.0]), 0.40, 12.0, 4.0),
        ("Head Underside (-28 deg)", head + np.array([0.0, 0.02, 0.02]), 0.38, 18.0, -28.0),
    ]

    cell = 280
    hdr_h = 28
    lbl_h = 24
    sheet = Image.new("RGB", (cell * len(panels), hdr_h + cell + lbl_h), (24, 26, 32))
    draw = ImageDraw.Draw(sheet)

    header_bits = []
    if armor_gaps:
        parts_txt = []
        for k, v in armor_gaps.items():
            short = k.replace("armor.", "")
            flag = "FLOAT!" if (v["p50_mm"] > 22.0 or v["p95_mm"] > 34.0) else "OK"
            parts_txt.append(f"{short}: p50={v['p50_mm']} p95={v['p95_mm']}mm [{flag}]")
        header_bits.append("Armor -> " + " | ".join(parts_txt))
    if wig_fit:
        wflag = "OVERSIZED!" if (wig_fit["crown_gap_mm"] > 32.0 or wig_fit["front_excess_mm"] > 24.0) else "OK"
        header_bits.append(
            f"Wig -> crown=+{wig_fit['crown_gap_mm']}mm front=+{wig_fit['front_excess_mm']}mm "
            f"w_ex=+{wig_fit['width_excess_mm']}mm p50={wig_fit['p50_mm']}mm [{wflag}]"
        )
    header_str = "  ||  ".join(header_bits) if header_bits else "Stage 1 Proxy Audit"
    draw.text((10, 7), header_str, fill=(255, 220, 140))

    for i, (label, tgt, ortho, yaw, pitch) in enumerate(panels):
        cam = make_ortho_camera(tgt, ortho, yaw, pitch)
        shaded, _, _ = rasterize_ortho(pos, norm, col, idx, cam, cell, z_min, z_max, bg_rgb=bg, highlight_backfaces=True)
        sheet.paste(Image.fromarray(shaded, mode="RGB"), (i * cell, hdr_h + lbl_h))
        draw.text((i * cell + 8, hdr_h + 4), label, fill=(240, 230, 200))

    sheet.save(out_path)
    out_doc: dict[str, Any] = {"ok": True, "out": str(out_path), "panels": len(panels), "armor_gaps": armor_gaps}
    if wig_fit:
        out_doc["wig_fit"] = wig_fit
    return out_doc


def run_orbit_audit(asset_dir: Path) -> dict[str, Any]:
    """Generate cyan-proxy-overlay + bright-magenta cutout audit sheet and report effective face_px."""
    guide_path = asset_dir / "orbit" / "guide" / "guide.json"
    bank_path = asset_dir / "orbit" / "bank" / "manifest.json"
    out_path = asset_dir / "orbit" / "bank" / "align_cutout_audit.png"

    guide = json.loads(guide_path.read_text(encoding="utf-8"))
    bank = json.loads(bank_path.read_text(encoding="utf-8"))
    guide_dir = guide_path.parent
    bank_dir = bank_path.parent
    g_by_frame = {int(c["frame"]): c for c in guide["cameras"]}
    views = bank["views"]
    if not views:
        raise ValueError("orbit bank has no views")

    # Estimate effective face pixel size from front view silhouette height (head ≈ 13% of figure height, face ≈ 9%)
    first_im = Image.open(bank_dir / views[0]["file"]).convert("RGBA")
    vw, vh = first_im.size
    alpha0 = np.asarray(first_im)[:, :, 3] > 96
    ys0, xs0 = np.nonzero(alpha0)
    if len(ys0):
        fig_h = int(ys0.max() - ys0.min() + 1)
        head_top = float(ys0.min()) / vh
        fig_frac = fig_h / vh
    else:
        fig_h = vh
        head_top = 0.05
        fig_frac = 0.85
    face_h_px = max(1, int(round(fig_h * 0.11)))
    face_w_px = max(1, int(round(fig_h * 0.085)))

    def pick_view(target_yaw: float) -> dict[str, Any]:
        return min(views, key=lambda v: min(abs(v["yaw_deg"] - target_yaw), 360.0 - abs(v["yaw_deg"] - target_yaw)))

    def make_overlay(bv: dict[str, Any]) -> Image.Image:
        im = Image.open(bank_dir / bv["file"]).convert("RGBA")
        bg = Image.new("RGBA", im.size, (40, 44, 52, 255))
        bg.alpha_composite(im)
        arr = np.asarray(bg.convert("RGB"), dtype=np.uint8).copy()
        gcam = g_by_frame.get(int(bv["frame"]))
        if gcam and (guide_dir / gcam["depth_file"]).is_file():
            dm = Image.open(guide_dir / gcam["depth_file"]).convert("L").resize(im.size, Image.Resampling.NEAREST)
            mask = np.asarray(dm) > 16
            edge = binary_dilation(mask, iterations=2) ^ mask
            arr[edge] = (0, 240, 255)
        return Image.fromarray(arr, mode="RGB")

    def on_magenta(bv: dict[str, Any]) -> Image.Image:
        im = Image.open(bank_dir / bv["file"]).convert("RGBA")
        bg = Image.new("RGBA", im.size, (255, 0, 204, 255))
        bg.alpha_composite(im)
        return bg.convert("RGB")

    v0 = pick_view(0.0)
    v45 = pick_view(45.0)
    v90 = pick_view(90.0)
    v180 = pick_view(180.0)

    ov0 = make_overlay(v0)
    ov45 = make_overlay(v45)
    ov90 = make_overlay(v90)
    ov180 = make_overlay(v180)
    mg0 = on_magenta(v0)
    mg45 = on_magenta(v45)

    # Smart crop boxes anchored to detected figure bounds
    head_box = (0.34, max(0.0, head_top - 0.02), 0.66, min(1.0, head_top + fig_frac * 0.24))
    sh_box = (0.18, max(0.0, head_top + fig_frac * 0.14), 0.60, min(1.0, head_top + fig_frac * 0.50))
    boot_box = (0.24, max(0.0, head_top + fig_frac * 0.66), 0.76, min(1.0, head_top + fig_frac * 1.03))

    cell = 280
    hdr_h = 30
    lbl_h = 22
    cols = 6
    sheet = Image.new("RGB", (cols * cell, hdr_h + 2 * (cell + lbl_h)), (24, 26, 32))
    draw = ImageDraw.Draw(sheet)

    face_flag = "OK" if face_h_px >= 65 else "LOW-RES FACE"
    draw.text(
        (10, 8),
        f"Stage 2 Audit | view={vw}x{vh} | fig_h={fig_h}px | est face_px={face_w_px}x{face_h_px} ({face_flag}) | cyan=Stage-1 proxy outline",
        fill=(245, 232, 185),
    )

    row1 = [
        ("0 deg Overlay", ov0.resize((cell, cell), Image.Resampling.LANCZOS)),
        ("45 deg Overlay", ov45.resize((cell, cell), Image.Resampling.LANCZOS)),
        ("90 deg Overlay", ov90.resize((cell, cell), Image.Resampling.LANCZOS)),
        ("Face Zoom (Overlay)", _crop_rel(ov0, head_box, cell)),
        ("Shoulder Zoom (Overlay)", _crop_rel(ov0, sh_box, cell)),
        ("Boots Zoom (Overlay)", _crop_rel(ov0, boot_box, cell)),
    ]
    row2 = [
        ("0 deg on Magenta", mg0.resize((cell, cell), Image.Resampling.LANCZOS)),
        ("45 deg on Magenta", mg45.resize((cell, cell), Image.Resampling.LANCZOS)),
        ("180 deg Overlay", ov180.resize((cell, cell), Image.Resampling.LANCZOS)),
        ("Face/Hair Halo Check", _crop_rel(mg0, head_box, cell)),
        ("Shoulder Halo Check", _crop_rel(mg45, sh_box, cell)),
        ("Boots Halo Check", _crop_rel(mg0, boot_box, cell)),
    ]

    for r_idx, row in enumerate((row1, row2)):
        y0 = hdr_h + r_idx * (cell + lbl_h)
        for c_idx, (title, img) in enumerate(row):
            x0 = c_idx * cell
            draw.text((x0 + 6, y0 + 4), title, fill=(210, 215, 225))
            sheet.paste(img, (x0, y0 + lbl_h))

    sheet.save(out_path)
    return {
        "ok": True,
        "out": str(out_path),
        "view_size": [vw, vh],
        "figure_height_px": fig_h,
        "face_px": [face_w_px, face_h_px],
    }


def run_closeup_proof(asset_dir: Path, vdtm_bake_bin: Path | None = None) -> dict[str, Any]:
    """Render 4 zoomed 1:1 close-up panels directly from vdtm.rvdtm via vdtm-bake."""
    rvdtm_path = asset_dir / "orbit" / "vdtm" / "vdtm.rvdtm"
    out_path = asset_dir / "orbit" / "vdtm" / "closeup_proof.png"
    if not rvdtm_path.is_file():
        return {"ok": False, "reason": "missing vdtm.rvdtm"}

    repo_root = Path(__file__).resolve().parents[3]
    candidates = [
        vdtm_bake_bin,
        repo_root / "target" / "release" / "vdtm-bake",
        repo_root / "target" / "debug" / "vdtm-bake",
    ]
    bin_path = next((p for p in candidates if p and p.is_file()), None)
    if bin_path is None:
        which = shutil.which("vdtm-bake")
        bin_path = Path(which) if which else None
    if bin_path is None:
        return {"ok": False, "reason": "vdtm-bake binary not built"}

    tmp_dir = asset_dir / "orbit" / "vdtm" / "_closeup_tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    spec = {
        "size": 1024,
        "assets": {"body": str(rvdtm_path.resolve())},
        "shots": [
            {"out": str((tmp_dir / "front.png").resolve()), "body": "body", "az": 0.0, "pitch": 6.0, "ortho_pad": 1.05},
            {"out": str((tmp_dir / "three_q.png").resolve()), "body": "body", "az": 35.0, "pitch": 8.0, "ortho_pad": 1.05},
            {"out": str((tmp_dir / "walk_q.png").resolve()), "body": "body", "clip": "walk", "time": 0.25, "az": 25.0, "pitch": 8.0, "ortho_pad": 1.12},
            {"out": str((tmp_dir / "back.png").resolve()), "body": "body", "az": 180.0, "pitch": 8.0, "ortho_pad": 1.05},
        ],
    }
    spec_path = tmp_dir / "spec.json"
    spec_path.write_text(json.dumps(spec, indent=2), encoding="utf-8")
    subprocess.run([str(bin_path), "vdtm-batch", "--spec", str(spec_path)], check=True, stdout=subprocess.DEVNULL)

    def load_on_slate(p: Path) -> Image.Image:
        im = Image.open(p).convert("RGBA")
        bg = Image.new("RGBA", im.size, (38, 42, 50, 255))
        bg.alpha_composite(im)
        return bg.convert("RGB")

    im_f = load_on_slate(tmp_dir / "front.png")
    im_q = load_on_slate(tmp_dir / "three_q.png")
    im_w = load_on_slate(tmp_dir / "walk_q.png")
    im_b = load_on_slate(tmp_dir / "back.png")

    cell = 360
    lbl_h = 26
    panels = [
        ("Face Front (1:1 VDTM)", _crop_rel(im_f, (0.36, 0.01, 0.64, 0.29), cell)),
        ("Face 3/4 (1:1 VDTM)", _crop_rel(im_q, (0.36, 0.01, 0.64, 0.29), cell)),
        ("Shoulder / Arm (Walk Mid-Stride)", _crop_rel(im_w, (0.20, 0.14, 0.68, 0.62), cell)),
        ("Boots / Legs (Walk Mid-Stride)", _crop_rel(im_w, (0.24, 0.56, 0.76, 1.00), cell)),
        ("Full Back (180 deg)", im_b.resize((cell, cell), Image.Resampling.LANCZOS)),
    ]
    sheet = Image.new("RGB", (cell * len(panels), cell + lbl_h), (24, 26, 32))
    draw = ImageDraw.Draw(sheet)
    for i, (title, img) in enumerate(panels):
        draw.text((i * cell + 8, 6), title, fill=(240, 230, 200))
        sheet.paste(img, (i * cell, lbl_h))
    sheet.save(out_path)
    shutil.rmtree(tmp_dir, ignore_errors=True)
    return {"ok": True, "out": str(out_path)}


def main() -> None:
    ap = argparse.ArgumentParser(description="Fast visual audit sheets for asset-studio character pipeline")
    ap.add_argument("cmd", choices=["proxy-audit", "orbit-audit", "closeup-proof"])
    ap.add_argument("--asset-dir", required=True)
    args = ap.parse_args()

    asset_dir = Path(args.asset_dir).resolve()
    if args.cmd == "proxy-audit":
        res = run_proxy_audit(asset_dir)
    elif args.cmd == "orbit-audit":
        res = run_orbit_audit(asset_dir)
    else:
        res = run_closeup_proof(asset_dir)
    print(json.dumps(res))


if __name__ == "__main__":
    main()
