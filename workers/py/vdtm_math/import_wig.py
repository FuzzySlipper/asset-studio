"""Import an external sculpted or image-to-mesh hair mesh (.glb or .obj) into the shared
Parahuman reference wig wardrobe (`packages/parahuman-data/wigs/`).

Converts the mesh into head-normalized `parahuman-wig/1` coordinates (around `head.center` in
`head.halfWidth / head.height / head.halfDepth` units) with clean UVs and registers it in
`packages/parahuman-data/wigs/index.json` so any character can reference it by ID in `parahuman.json`
via `{"wig": "<id>"}` without duplicating wig geometry inside project folders.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any

import numpy as np

from orbit_guide import load_glb_full


def default_wigs_dir() -> Path:
    return Path(__file__).resolve().parents[3] / "packages" / "parahuman-data" / "wigs"


def _load_obj(path: Path) -> tuple[np.ndarray, np.ndarray, np.ndarray | None]:
    verts: list[list[float]] = []
    uvs_raw: list[list[float]] = []
    out_p: list[list[float]] = []
    out_u: list[list[float]] = []
    out_i: list[int] = []
    vmap: dict[tuple[int, int], int] = {}
    has_uv = False

    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        parts = s.split()
        if parts[0] == "v" and len(parts) >= 4:
            verts.append([float(parts[1]), float(parts[2]), float(parts[3])])
        elif parts[0] == "vt" and len(parts) >= 3:
            uvs_raw.append([float(parts[1]), float(parts[2])])
            has_uv = True
        elif parts[0] == "f" and len(parts) >= 4:
            poly: list[int] = []
            for tok in parts[1:]:
                segs = tok.split("/")
                vi = int(segs[0])
                vi = len(verts) + vi if vi < 0 else vi - 1
                vti = -1
                if len(segs) > 1 and segs[1]:
                    vti = int(segs[1])
                    vti = len(uvs_raw) + vti if vti < 0 else vti - 1
                key = (vi, vti)
                idx = vmap.get(key)
                if idx is None:
                    idx = len(out_p)
                    vmap[key] = idx
                    out_p.append(verts[vi])
                    out_u.append(uvs_raw[vti] if 0 <= vti < len(uvs_raw) else [0.0, 0.0])
                poly.append(idx)
            for k in range(1, len(poly) - 1):
                out_i.extend([poly[0], poly[k], poly[k + 1]])

    P = np.asarray(out_p, dtype=np.float32)
    F = np.asarray(out_i, dtype=np.int32).reshape(-1, 3)
    U = np.asarray(out_u, dtype=np.float32) if has_uv else None
    return P, F, U


def import_wig_asset(
    src_path: Path,
    wig_id: str,
    label: str = "",
    tags: list[str] | None = None,
    wigs_dir: Path | None = None,
    scale: float = 1.0,
    y_offset: float = 0.0,
    z_offset: float = 0.0,
    yaw_deg: float = 0.0,
) -> dict[str, Any]:
    out_dir = wigs_dir or default_wigs_dir()
    out_dir.mkdir(parents=True, exist_ok=True)

    ext = src_path.suffix.lower()
    if ext == ".glb":
        mesh = load_glb_full(src_path)
        P = mesh["positions"].astype(np.float64)
        F = mesh["indices"].astype(np.int32)
        U = mesh.get("uvs")
    elif ext == ".obj":
        P0, F, U = _load_obj(src_path)
        P = P0.astype(np.float64)
    else:
        raise ValueError(f"Unsupported wig mesh format {ext!r} (expected .glb or .obj)")

    if len(P) < 3 or len(F) < 1:
        raise ValueError(f"Wig mesh has insufficient geometry: verts={len(P)} tris={len(F)}")

    # Optional yaw rotation so mesh faces +Z
    if abs(yaw_deg) > 1e-4:
        rad = math.radians(yaw_deg)
        c, s = math.cos(rad), math.sin(rad)
        R = np.array([[c, 0.0, s], [0.0, 1.0, 0.0], [-s, 0.0, c]], dtype=np.float64)
        cen = 0.5 * (P.min(axis=0) + P.max(axis=0))
        P = (P - cen) @ R.T + cen

    # Normalize snugly into parahuman-wig/1 head-space units, erring toward overlapping the skull/hairline
    # rather than floating like an oversized helmet above the forehead and crown.
    p_lo = np.percentile(P, 6, axis=0)
    p_hi = np.percentile(P, 94, axis=0)
    mins, maxs = P.min(axis=0), P.max(axis=0)
    core_span = np.maximum(p_hi - p_lo, 1e-5)
    cx = 0.5 * (p_lo[0] + p_hi[0])
    cz = 0.5 * (p_lo[2] + p_hi[2])
    # Snug hair dome: core spans ~1.92 head half-widths and ~1.78 head half-depths so inner scalp
    # hugs/slightly overlaps the cranium while outer hair clumps add natural ~15-20 mm volume.
    sx = (1.92 / core_span[0]) * float(scale)
    sz = (1.78 / core_span[2]) * float(scale)
    sy = 0.5 * (sx + sz) * 0.36

    norm_p = np.empty_like(P)
    norm_p[:, 0] = (P[:, 0] - cx) * sx
    # Seat crown top right onto the skull (+0.48 head heights => ~18-20 mm hair thickness above skull top)
    norm_p[:, 1] = (0.48 + float(y_offset)) + (P[:, 1] - maxs[1]) * sy
    # Shift slightly back (-0.18 half-depths) so bangs rest directly on the forehead/brow and cover the occiput
    norm_p[:, 2] = (P[:, 2] - cz) * sz + (-0.18 + float(z_offset))

    # Preserve existing valid non-overlapping UVs if present; otherwise build a clean
    # seam-split Front/Back dual-hemisphere UV unwrap (zero ±pi wraparound stretch!).
    if U is not None and len(U) == len(P) and np.all(np.isfinite(U)):
        u_arr = np.asarray(U, dtype=np.float32)
        u_min, u_max = u_arr.min(axis=0), u_arr.max(axis=0)
        u_span = np.maximum(u_max - u_min, 1e-5)
        out_p = norm_p
        out_f = F
        u_norm = (u_arr - u_min) / u_span
    else:
        # Split triangles into Front chart (tri_cz >= 0) and Back chart (tri_cz < 0),
        # duplicating seam vertices cleanly so ZERO triangles ever stretch across a UV seam.
        tri_cz = norm_p[F, 2].mean(axis=1)
        is_front = tri_cz >= 0.0
        # Spherical-projected coordinates give generous area to crown, bangs, sides, and nape
        r_xz = np.maximum(np.hypot(norm_p[:, 0], norm_p[:, 2]), 1e-4)
        az = np.arctan2(norm_p[:, 0], norm_p[:, 2])  # [-pi, pi], 0 = front (+Z)
        az_back = np.arctan2(-norm_p[:, 0], -norm_p[:, 2])  # [-pi, pi], 0 = back (-Z)
        y0, y1 = float(norm_p[:, 1].min()), float(norm_p[:, 1].max())
        v_coord = np.clip((y1 - norm_p[:, 1]) / max(y1 - y0, 1e-4), 0.0, 1.0)
        # Blend elevation slightly near top crown so crown vertices don't collapse onto a line
        crown_u = np.clip(0.5 + norm_p[:, 0] / max(float(np.abs(norm_p[:, 0]).max()) * 2.1, 1e-4), 0.0, 1.0)
        crown_blend = np.clip((norm_p[:, 1] - (y1 - 0.18 * (y1 - y0))) / max(0.18 * (y1 - y0), 1e-4), 0.0, 1.0)

        u_front_raw = np.clip(0.5 + az / math.pi, 0.0, 1.0) * (1.0 - 0.45 * crown_blend) + crown_u * (0.45 * crown_blend)
        u_back_raw = np.clip(0.5 + az_back / math.pi, 0.0, 1.0) * (1.0 - 0.45 * crown_blend) + (1.0 - crown_u) * (0.45 * crown_blend)

        new_p: list[list[float]] = []
        new_u: list[list[float]] = []
        new_f: list[list[int]] = []
        vmap_chart: dict[tuple[int, int], int] = {}

        for ti in range(len(F)):
            chart = 0 if bool(is_front[ti]) else 1
            tri_out: list[int] = []
            for vi in F[ti]:
                vi_i = int(vi)
                key = (chart, vi_i)
                nid = vmap_chart.get(key)
                if nid is None:
                    nid = len(new_p)
                    vmap_chart[key] = nid
                    new_p.append(norm_p[vi_i].tolist())
                    if chart == 0:
                        u_val = 0.02 + 0.46 * float(u_front_raw[vi_i])
                    else:
                        u_val = 0.52 + 0.46 * float(u_back_raw[vi_i])
                    v_val = 0.02 + 0.96 * float(v_coord[vi_i])
                    new_u.append([u_val, v_val])
                tri_out.append(nid)
            new_f.append(tri_out)

        out_p = np.asarray(new_p, dtype=np.float64)
        out_f = np.asarray(new_f, dtype=np.int32)
        u_norm = np.asarray(new_u, dtype=np.float32)

    wig_file = f"{wig_id}.wig.json"
    wig_doc = {
        "schema": "parahuman-wig/1",
        "meta": {
            "id": wig_id,
            "label": label or wig_id.replace("-", " ").title(),
            "tags": tags or [],
            "source": src_path.name,
        },
        "positions": [round(float(v), 5) for v in out_p.reshape(-1)],
        "uvs": [round(float(v), 5) for v in u_norm.reshape(-1)],
        "indices": [int(v) for v in out_f.reshape(-1)],
    }
    out_file = out_dir / wig_file
    out_file.write_text(json.dumps(wig_doc, separators=(",", ":")), encoding="utf-8")

    # Update shared index.json
    index_path = out_dir / "index.json"
    if index_path.is_file():
        idx_doc = json.loads(index_path.read_text(encoding="utf-8"))
    else:
        idx_doc = {"schema": "parahuman-wig-index/1", "wigs": []}
    wigs_list: list[dict[str, Any]] = [e for e in idx_doc.get("wigs", []) if e.get("id") != wig_id]
    wigs_list.append(
        {
            "id": wig_id,
            "label": wig_doc["meta"]["label"],
            "file": wig_file,
            "tags": wig_doc["meta"]["tags"],
            "source": src_path.name,
        }
    )
    wigs_list.sort(key=lambda e: str(e.get("id", "")))
    idx_doc["wigs"] = wigs_list
    index_path.write_text(json.dumps(idx_doc, indent=2) + "\n", encoding="utf-8")

    return {
        "ok": True,
        "id": wig_id,
        "out": str(out_file),
        "verts": int(len(P)),
        "tris": int(len(F)),
        "bytes": out_file.stat().st_size,
    }


def main() -> None:
    p = argparse.ArgumentParser(description="Import an image-to-mesh/sculpted wig into packages/parahuman-data/wigs/")
    p.add_argument("--src", type=Path, required=True, help="Input .glb or .obj hair mesh")
    p.add_argument("--id", required=True, help="Catalog ID (e.g. ranger-shag, elven-braids)")
    p.add_argument("--label", default="", help="Human-readable label")
    p.add_argument("--tags", default="", help="Comma-separated tags (e.g. shaggy,medium,fantasy)")
    p.add_argument("--scale", type=float, default=1.0)
    p.add_argument("--y-offset", type=float, default=0.0)
    p.add_argument("--z-offset", type=float, default=0.0)
    p.add_argument("--yaw-deg", type=float, default=0.0)
    args = p.parse_args()
    tags = [t.strip() for t in args.tags.split(",") if t.strip()]
    print(
        json.dumps(
            import_wig_asset(
                src_path=args.src,
                wig_id=args.id,
                label=args.label,
                tags=tags,
                scale=args.scale,
                y_offset=args.y_offset,
                z_offset=args.z_offset,
                yaw_deg=args.yaw_deg,
            )
        )
    )


if __name__ == "__main__":
    main()
