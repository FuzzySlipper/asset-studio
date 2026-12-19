#!/usr/bin/env python3
"""Instant (<2s CPU) Selective Hybrid accent slicer from an existing trained BBSplat model.

Given an already-trained Full-Body BBSplat checkpoint (`model_exact.npz`) and a character
scaffold, filters cards by 3D surface proximity to any requested semantic accent parts
(e.g. `hair,beard,neck,coat-trim`) so artists can toggle which parts receive soft splat
cards instantaneously without re-baking on GPU.
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from scipy.spatial import cKDTree

from . import body_mesh_bake as BMB


def _sample_surface_points(V: np.ndarray, F: np.ndarray, count: int = 24000, seed: int = 0) -> np.ndarray:
    """Area-weighted deterministic point sampling on a triangle mesh."""
    if len(F) == 0:
        return np.zeros((0, 3), dtype=np.float32)
    v0, v1, v2 = V[F[:, 0]].astype(np.float64), V[F[:, 1]].astype(np.float64), V[F[:, 2]].astype(np.float64)
    areas = 0.5 * np.linalg.norm(np.cross(v1 - v0, v2 - v0), axis=1)
    tot = float(areas.sum())
    if tot <= 1e-12:
        return V[np.unique(F.reshape(-1))].astype(np.float32)
    rng = np.random.default_rng(seed)
    cdf = np.cumsum(areas / tot)
    u = rng.random(count)
    tri = np.clip(np.searchsorted(cdf, u), 0, len(F) - 1)
    r1 = np.sqrt(rng.random(count))[:, None]
    r2 = rng.random(count)[:, None]
    pts = (1.0 - r1) * v0[tri] + (r1 * (1.0 - r2)) * v1[tri] + (r1 * r2) * v2[tri]
    return pts.astype(np.float32)


def _load_scale_from_transform(transform_json: Optional[Path]) -> float:
    if transform_json is not None and transform_json.exists():
        T = json.loads(transform_json.read_text())
        return float(T.get("scale", 1.0))
    return 1.0


def slice_bbsplat_accents(
    source_npz: Path,
    scaffold_glb: Path,
    *,
    transform_json: Optional[Path] = None,
    accent_parts: Sequence[str] = ("hair", "beard", "neck", "coat-trim"),
    margin_m: float = 0.022,
    seam_overlap_m: float = 0.007,
    outward_push_m: float = 0.0,
    min_alpha: float = 0.08,
    max_cards: int = 4096,
    base_accent_npz: Optional[Path] = None,
) -> Tuple[Dict[str, np.ndarray], Dict[str, Any]]:
    """Filter BBSplat cards from `source_npz` near the selected `accent_parts` triangles.

    When `base_accent_npz` is provided (e.g. an existing dedicated hair+beard accent model),
    only cards from `source_npz` outside `base_accent_npz`'s immediate neighbourhood are
    appended so crisp dedicated cards are preserved while adding new parts like `neck` or
    `coat-trim` without re-baking.
    """
    t0 = time.perf_counter()
    geom = BMB.read_glb_geometry(scaffold_glb, transform_json=transform_json)
    V, N, F, mat_ids, mat_names = geom["V"], geom["N"], geom["F"], geom["mat_ids"], geom["mat_names"]

    acc_mask, mode, part_info = BMB.partition_body_and_accent(
        V, F, N, mat_ids, mat_names, accent_parts=list(accent_parts)
    )
    if not np.any(acc_mask):
        raise ValueError(f"accent_parts={list(accent_parts)} matched 0 triangles in {scaffold_glb}")

    scale = _load_scale_from_transform(transform_json)
    margin_b = float(margin_m) * scale
    overlap_b = float(seam_overlap_m) * scale
    push_b = float(outward_push_m) * scale

    acc_pts = _sample_surface_points(V, F[acc_mask], count=32000, seed=0)
    body_mask = ~acc_mask
    body_pts = _sample_surface_points(V, F[body_mask], count=32000, seed=1) if np.any(body_mask) else np.zeros((0, 3), np.float32)

    src = np.load(source_npz)
    xyz = src["xyz"].astype(np.float32)
    tex_alpha = src["tex_alpha"].astype(np.float32)
    # Peak card opacity (sigmoid if logit-stored, else raw [0,1])
    if tex_alpha.min() < -0.05 or tex_alpha.max() > 1.05:
        peak_a = 1.0 / (1.0 + np.exp(-np.clip(tex_alpha.max(axis=(1, 2)), -20.0, 20.0)))
    else:
        peak_a = tex_alpha.max(axis=(1, 2))

    acc_tree = cKDTree(acc_pts)
    d_acc, _ = acc_tree.query(xyz, k=1)

    keep = (d_acc <= margin_b) & (peak_a >= float(min_alpha))
    if len(body_pts) > 0:
        body_tree = cKDTree(body_pts)
        d_body, _ = body_tree.query(xyz, k=1)
        # Keep cards on the accent side of the seam (with a small overlap allowance so fur/hem fringes feather cleanly)
        keep &= d_acc <= (d_body + overlap_b)

    # Strictly exclude cards belonging to non-accent rigid headwear (hat/helm) so hat-brim cards never
    # leak into the hair slice and float above a re-seated hat mesh.
    hat_mids = [
        mid for mid, mn in enumerate(mat_names)
        if any(k in mn.lower() for k in ("hat", "helm", "helmet", "cap", "crown"))
    ]
    if hat_mids:
        hat_body_mask = np.isin(mat_ids, hat_mids) & (~acc_mask)
        if np.any(hat_body_mask):
            hat_pts = _sample_surface_points(V, F[hat_body_mask], count=16000, seed=2)
            hat_tree = cKDTree(hat_pts)
            d_hat, _ = hat_tree.query(xyz, k=1)
            # Drop any card closer to the hat surface than to hair/accent (or within 8mm of hat brim)
            keep &= (d_acc + 0.004 * scale) < d_hat

    keys = [k for k in ("xyz", "f_dc", "scales", "quats", "normals", "tex_alpha", "tex_color") if k in src.files]
    sliced = {k: src[k][keep].copy() for k in keys}
    n_from_source = int(keep.sum())

    if push_b != 0.0 and "normals" in sliced and len(sliced["xyz"]) > 0:
        nrm = sliced["normals"].astype(np.float64)
        nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-9)
        sliced["xyz"] = (sliced["xyz"].astype(np.float64) + nrm * push_b).astype(np.float32)

    n_from_base = 0
    if base_accent_npz is not None and base_accent_npz.exists():
        base = np.load(base_accent_npz)
        b_xyz = base["xyz"].astype(np.float32)
        n_from_base = len(b_xyz)
        # Drop any source card that sits right on top of existing base accent cards (< 10 mm)
        if len(sliced["xyz"]) > 0 and n_from_base > 0:
            bt = cKDTree(b_xyz)
            db, _ = bt.query(sliced["xyz"], k=1)
            novel = db > (0.010 * scale)
            sliced = {k: v[novel] for k, v in sliced.items()}
            n_from_source = int(novel.sum())
        merged = {k: np.concatenate([base[k], sliced[k]], axis=0) for k in keys if k in base.files}
        sliced = merged

    # Enforce max_cards cap deterministically by highest visual importance (peak_alpha * quad area)
    total_cards = len(sliced["xyz"])
    if max_cards > 0 and total_cards > max_cards:
        ta = sliced["tex_alpha"]
        pa = (1.0 / (1.0 + np.exp(-np.clip(ta.max(axis=(1, 2)), -20.0, 20.0)))) if (ta.min() < -0.05 or ta.max() > 1.05) else ta.max(axis=(1, 2))
        area = np.exp(np.clip(sliced["scales"][:, 0], -10.0, 2.0)) * np.exp(np.clip(sliced["scales"][:, 1], -10.0, 2.0))
        score = pa * np.sqrt(np.maximum(area, 1e-10))
        top_idx = np.argsort(-score)[:max_cards]
        top_idx.sort()
        sliced = {k: v[top_idx] for k, v in sliced.items()}
        total_cards = int(max_cards)

    stats = {
        "source_npz": str(source_npz),
        "base_accent_npz": str(base_accent_npz) if base_accent_npz else None,
        "accent_parts": list(accent_parts),
        "partition_mode": mode,
        "matched_materials": part_info.get("matched_materials", []),
        "matched_zones": part_info.get("matched_zones", []),
        "source_total_cards": int(len(xyz)),
        "cards_from_base": int(n_from_base),
        "cards_from_source": int(n_from_source),
        "final_cards": int(total_cards),
        "margin_m": float(margin_m),
        "seam_overlap_m": float(seam_overlap_m),
        "outward_push_m": float(outward_push_m),
        "elapsed_sec": round(time.perf_counter() - t0, 3),
    }
    return sliced, stats


def main(argv: Optional[Sequence[str]] = None) -> None:
    ap = argparse.ArgumentParser(description="Instant CPU Selective Hybrid accent slicer from an existing BBSplat model.")
    ap.add_argument("--source-npz", required=True, type=Path, help="Existing Full-Body BBSplat model_exact.npz")
    ap.add_argument("--scaffold", required=True, type=Path, help="Character scaffold.glb")
    ap.add_argument("--transform", type=Path, default=None, help="Bake transform.json")
    ap.add_argument("--accent-parts", default="hair,beard,neck,coat-trim", help="Comma-separated accent parts")
    ap.add_argument("--base-accent-npz", type=Path, default=None, help="Optional existing dedicated accent_model_exact.npz to preserve & extend")
    ap.add_argument("--margin-m", type=float, default=0.022, help="Max 3D distance (metres) from accent mesh surface")
    ap.add_argument("--seam-overlap-m", type=float, default=0.007, help="Seam overlap allowance (metres) across body/accent boundary")
    ap.add_argument("--outward-push-m", type=float, default=0.0, help="Optional outward normal offset (metres)")
    ap.add_argument("--max-cards", type=int, default=4096, help="Max accent cards in output (4096 fits 1024x1024 atlas)")
    ap.add_argument("--out-npz", required=True, type=Path, help="Output sliced accent_model_exact.npz path")
    args = ap.parse_args(argv)

    parts = [p.strip() for p in args.accent_parts.split(",") if p.strip()]
    sliced, stats = slice_bbsplat_accents(
        args.source_npz,
        args.scaffold,
        transform_json=args.transform,
        accent_parts=parts,
        margin_m=args.margin_m,
        seam_overlap_m=args.seam_overlap_m,
        outward_push_m=args.outward_push_m,
        max_cards=args.max_cards,
        base_accent_npz=args.base_accent_npz,
    )
    args.out_npz.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(args.out_npz, **sliced)
    (args.out_npz.parent / "slice_stats.json").write_text(json.dumps(stats, indent=2) + "\n")
    print("SLICE_HYBRID_OK", json.dumps(stats))


if __name__ == "__main__":
    main()
